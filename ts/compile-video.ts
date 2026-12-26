import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve as pathResolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { compileAudioInRam } from "./compile-audio.ts";
import { generateFontFaceCSS, injectFontCSSIntoHTML } from "./fonts.ts";
import { RationalTime } from "./rational.ts";
import { ChromiumRendererSession, findChromiumBinary } from "./render-chromium.ts";
import type { Cutfile } from "./store.ts";
import type { Asset, ResolvedNode, ResolvedPlan } from "./types.ts";

export interface VideoCompileOptions {
  baseDir?: string;
  outputPath: string;
  /** 'proxy' uses 720p + proxy_uri when present; 'master' renders at full film output resolution + raw uri. */
  profile?: "proxy" | "master";
  /** 'auto' prefers cross-platform Chromium CDP (Windows/Linux/macOS), falling back to macOS WebKit. */
  codeRenderer?: "auto" | "chromium" | "webkit";
  /** Optional path to compiled CutfileHTMLRenderer binary (macOS WebKit fallback). */
  htmlRendererBin?: string;
  /** Optional BS.1770 loudness normalization toward plan.target_lufs (default false). */
  normalizeLufs?: boolean;
}

export interface VideoCompileResult {
  outputPath: string;
  width: number;
  height: number;
  fps: [number, number];
  durationSeconds: number;
  audioRamMs: number;
  totalCompileMs: number;
  renderedCodeOverlays: number;
  codeRendererUsed: "chromium" | "webkit" | "none";
  /** Everything in the film that was skipped, replaced by a placeholder, or could not be resolved. */
  warnings: string[];
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"]);
const AUDIO_EXTENSIONS = new Set([".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus"]);

function resolveAssetPath(uri: string, baseDir: string): string {
  return isAbsolute(uri) ? uri : pathResolve(baseDir, uri);
}

function escapeDrawtext(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/\n/g, " ");
}

let cachedFfmpegHasDrawtext: boolean | null = null;

function ffmpegHasDrawtext(): boolean {
  if (cachedFfmpegHasDrawtext !== null) return cachedFfmpegHasDrawtext;
  try {
    const out = execFileSync("ffmpeg", ["-hide_banner", "-filters"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    cachedFfmpegHasDrawtext = /\bdrawtext\b/.test(out);
  } catch {
    cachedFfmpegHasDrawtext = false;
  }
  return cachedFfmpegHasDrawtext;
}

function escapeFfmpegFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

function extensionFromMime(mime: string | undefined | null): string {
  if (!mime) return "";
  const clean = mime.split(";")[0].trim().toLowerCase();
  switch (clean) {
    case "video/mp4":
      return ".mp4";
    case "video/quicktime":
      return ".mov";
    case "video/webm":
      return ".webm";
    case "video/x-matroska":
      return ".mkv";
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "image/bmp":
      return ".bmp";
    case "image/tiff":
      return ".tiff";
    case "audio/wav":
    case "audio/x-wav":
      return ".wav";
    default:
      return "";
  }
}

function isImageFilePath(filePath: string, mime?: string | null): boolean {
  if (mime && mime.toLowerCase().startsWith("image/")) return true;
  return IMAGE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function isAudioOnlyPath(filePath: string, mime?: string | null): boolean {
  if (mime && mime.toLowerCase().startsWith("audio/")) return true;
  return AUDIO_EXTENSIONS.has(extname(filePath).toLowerCase());
}

interface MaterializedBlob {
  path: string;
  mime: string;
}

function materializeBlobFile(
  file: Cutfile,
  blobSha256: string,
  workDir: string,
  blobCache: Map<string, MaterializedBlob>,
  hintUri?: string | null,
  fallbackExt = ".bin"
): MaterializedBlob | null {
  const cached = blobCache.get(blobSha256);
  if (cached) return cached;

  const blob = file.getBlob(blobSha256);
  if (!blob) return null;

  const ext =
    extensionFromMime(blob.mime) ||
    (hintUri ? extname(hintUri).toLowerCase() : "") ||
    fallbackExt;
  const outPath = join(workDir, `blob_${blobCache.size}_${blobSha256.slice(0, 12)}${ext}`);
  writeFileSync(outPath, blob.data);
  const entry: MaterializedBlob = { path: outPath, mime: blob.mime };
  blobCache.set(blobSha256, entry);
  return entry;
}

interface ResolvedMediaSource {
  path: string;
  isImage: boolean;
}

function resolveMediaAssetSource(
  file: Cutfile,
  asset: Asset,
  profile: "proxy" | "master",
  baseDir: string,
  workDir: string,
  blobCache: Map<string, MaterializedBlob>
): ResolvedMediaSource | null {
  const chosenUri = profile === "proxy" && asset.proxy_uri ? asset.proxy_uri : asset.uri;
  if (chosenUri) {
    const resolved = resolveAssetPath(chosenUri, baseDir);
    if (existsSync(resolved)) {
      return { path: resolved, isImage: asset.kind === "image" || isImageFilePath(resolved) };
    }
  }
  if (profile === "proxy" && asset.proxy_uri && asset.uri && asset.uri !== asset.proxy_uri) {
    const rawResolved = resolveAssetPath(asset.uri, baseDir);
    if (existsSync(rawResolved)) {
      return { path: rawResolved, isImage: asset.kind === "image" || isImageFilePath(rawResolved) };
    }
  }
  if (asset.blob_sha256) {
    const fallbackExt = asset.kind === "image" ? ".png" : ".mp4";
    const materialized = materializeBlobFile(
      file,
      asset.blob_sha256,
      workDir,
      blobCache,
      chosenUri ?? asset.uri,
      fallbackExt
    );
    if (materialized) {
      return {
        path: materialized.path,
        isImage: asset.kind === "image" || isImageFilePath(materialized.path, materialized.mime),
      };
    }
  }
  return null;
}

function resolveLockedNodeSource(
  file: Cutfile,
  node: ResolvedNode,
  baseDir: string,
  workDir: string,
  blobCache: Map<string, MaterializedBlob>
): ResolvedMediaSource | null {
  if (!node.lock) return null;
  if (node.lock.cached_uri) {
    const resolved = resolveAssetPath(node.lock.cached_uri, baseDir);
    if (existsSync(resolved)) {
      if (isAudioOnlyPath(resolved)) return null;
      return { path: resolved, isImage: isImageFilePath(resolved) };
    }
  }
  if (node.lock.blob_sha256) {
    const materialized = materializeBlobFile(
      file,
      node.lock.blob_sha256,
      workDir,
      blobCache,
      node.lock.cached_uri,
      ".mp4"
    );
    if (materialized) {
      if (isAudioOnlyPath(materialized.path, materialized.mime)) return null;
      return {
        path: materialized.path,
        isImage: isImageFilePath(materialized.path, materialized.mime),
      };
    }
  }
  return null;
}

interface UnwrappedVisual {
  visual: ResolvedNode;
  /** Effective layer for this visual branch. */
  layer: number;
  /** Color grading ops (`color.lut`, `color.grade`) in inner-to-outer application order. */
  colorOps: ResolvedNode[];
  /** Video ops (`video.transform`, `video.fade`) in inner-to-outer application order. */
  videoOps: ResolvedNode[];
}

function isColorOp(node: ResolvedNode): boolean {
  return node.kind === "op" && (node.op_name === "color.lut" || node.op_name === "color.grade");
}

function isVideoOp(node: ResolvedNode): boolean {
  return node.kind === "op" && (node.op_name === "video.transform" || node.op_name === "video.fade");
}

function unwrapVisualNode(file: Cutfile, node: ResolvedNode): UnwrappedVisual | null {
  if (node.kind === "media" && node.asset_id) {
    const a = file.getAsset(node.asset_id);
    if (a && (a.kind === "video" || a.kind === "av" || a.kind === "image")) {
      return { visual: node, layer: node.layer, colorOps: [], videoOps: [] };
    }
    return null;
  }
  if (node.kind === "card" || node.kind === "code" || node.kind === "3d" || node.kind === "gen") {
    if (node.kind === "gen" && node.asset_id) {
      const a = file.getAsset(node.asset_id);
      if (a && a.kind === "audio") return null;
    }
    if (node.kind === "gen" && !node.asset_id && node.meta?.media_type === "audio") {
      return null;
    }
    return { visual: node, layer: node.layer, colorOps: [], videoOps: [] };
  }
  if (node.kind === "op" && node.children.length > 0) {
    for (const child of node.children) {
      const inner = unwrapVisualNode(file, child);
      if (inner) {
        const colorOps = isColorOp(node) ? [...inner.colorOps, node] : inner.colorOps;
        const videoOps = isVideoOp(node) ? [...inner.videoOps, node] : inner.videoOps;
        return {
          visual: inner.visual,
          layer: Math.max(node.layer, inner.layer),
          colorOps,
          videoOps,
        };
      }
    }
  }
  return null;
}

function collectStandaloneColorOps(node: ResolvedNode): ResolvedNode[] {
  if (!isColorOp(node)) return [];
  const ops: ResolvedNode[] = [];
  for (const child of node.children) {
    ops.push(...collectStandaloneColorOps(child));
  }
  ops.push(node);
  return ops;
}

function collectStandaloneVideoOps(node: ResolvedNode): ResolvedNode[] {
  if (!isVideoOp(node)) return [];
  const ops: ResolvedNode[] = [];
  for (const child of node.children) {
    ops.push(...collectStandaloneVideoOps(child));
  }
  ops.push(node);
  return ops;
}

interface ExtractedVisualSet {
  visuals: UnwrappedVisual[];
  standaloneColorOps: ResolvedNode[];
  standaloneVideoOps: ResolvedNode[];
}

function extractVisualLayerSet(file: Cutfile, nodes: ResolvedNode[]): ExtractedVisualSet {
  const visuals: UnwrappedVisual[] = [];
  const standaloneColorOps: ResolvedNode[] = [];
  const standaloneVideoOps: ResolvedNode[] = [];

  for (const n of nodes) {
    const unwrapped = unwrapVisualNode(file, n);
    if (unwrapped) {
      visuals.push(unwrapped);
      continue;
    }
    if (isColorOp(n)) {
      standaloneColorOps.push(...collectStandaloneColorOps(n));
    } else if (isVideoOp(n)) {
      standaloneVideoOps.push(...collectStandaloneVideoOps(n));
    }
  }

  return { visuals, standaloneColorOps, standaloneVideoOps };
}

interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ParsedVideoOps {
  crops: CropRect[];
  scale: number;
  hasScale: boolean;
  /** Resolved pixel x position when explicitly provided, or null to center on canvas. */
  xPx: number | null;
  /** Resolved pixel y position when explicitly provided, or null to center on canvas. */
  yPx: number | null;
  /** Effective opacity in [0, 1]. */
  opacity: number;
  /** Fade ops in inner-to-outer order. */
  fades: Array<{ inSec: number; outSec: number }>;
}

function parseDurationParam(val: unknown): number {
  if (typeof val === "number") {
    return Number.isFinite(val) && val > 0 ? val : 0;
  }
  if (
    (Array.isArray(val) && val.length === 2) ||
    (typeof val === "object" && val !== null && "num" in val && "den" in val)
  ) {
    try {
      const sec = RationalTime.from(val as [number, number] | { num: number; den: number }).toSeconds();
      return Number.isFinite(sec) && sec > 0 ? sec : 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

/**
 * Resolve `video.transform` x/y coordinate:
 * - If `0 < Math.abs(value) <= 1`, treat as a fraction of the output canvas dimension (`Math.round(value * canvasSize)`).
 * - Otherwise (`0` or `> 1` / `< -1`), treat directly as pixel offset (`Math.round(value)`).
 */
function resolveAxisCoord(value: number, canvasSize: number): number {
  if (Math.abs(value) <= 1 && Math.abs(value) > 0) {
    return Math.round(value * canvasSize);
  }
  return Math.round(value);
}

function parseCropRect(raw: unknown): CropRect | null {
  if (Array.isArray(raw) && raw.length === 4) {
    const [x, y, w, h] = raw.map(Number);
    if (
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(w) &&
      Number.isFinite(h) &&
      w > 0 &&
      h > 0
    ) {
      return { x: Math.max(0, x), y: Math.max(0, y), width: w, height: h };
    }
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const x = typeof obj.x === "number" && Number.isFinite(obj.x) ? obj.x : 0;
  const y = typeof obj.y === "number" && Number.isFinite(obj.y) ? obj.y : 0;
  const w = typeof obj.width === "number" && Number.isFinite(obj.width) ? obj.width : 0;
  const h = typeof obj.height === "number" && Number.isFinite(obj.height) ? obj.height : 0;
  if (w <= 0 || h <= 0) return null;
  return { x: Math.max(0, x), y: Math.max(0, y), width: w, height: h };
}

function buildCropFilter(crop: CropRect): string {
  const wNormalized = crop.width <= 1;
  const hNormalized = crop.height <= 1;
  const xNormalized = crop.x > 0 && (crop.x < 1 || (crop.x === 1 && wNormalized));
  const yNormalized = crop.y > 0 && (crop.y < 1 || (crop.y === 1 && hNormalized));

  const wExpr = wNormalized ? `'max(2,trunc(iw*${crop.width.toFixed(6)}))'` : `${Math.max(2, Math.round(crop.width))}`;
  const hExpr = hNormalized ? `'max(2,trunc(ih*${crop.height.toFixed(6)}))'` : `${Math.max(2, Math.round(crop.height))}`;
  const xExpr = crop.x === 0 ? "0" : xNormalized ? `'trunc(iw*${crop.x.toFixed(6)})'` : `${Math.round(crop.x)}`;
  const yExpr = crop.y === 0 ? "0" : yNormalized ? `'trunc(ih*${crop.y.toFixed(6)})'` : `${Math.round(crop.y)}`;

  return `crop=w=${wExpr}:h=${hExpr}:x=${xExpr}:y=${yExpr}`;
}

function parseVideoOps(ops: ResolvedNode[], canvasWidth: number, canvasHeight: number): ParsedVideoOps {
  const crops: CropRect[] = [];
  let scale = 1;
  let hasScale = false;
  let xPx: number | null = null;
  let yPx: number | null = null;
  let opacity = 1;
  const fades: Array<{ inSec: number; outSec: number }> = [];

  for (const op of ops) {
    if (op.kind !== "op") continue;
    if (op.op_name === "video.transform") {
      const crop = parseCropRect(op.params.crop);
      if (crop) crops.push(crop);

      if (typeof op.params.scale === "number" && Number.isFinite(op.params.scale) && op.params.scale > 0) {
        scale *= op.params.scale;
        hasScale = true;
      }

      if (typeof op.params.x === "number" && Number.isFinite(op.params.x)) {
        const px = resolveAxisCoord(op.params.x, canvasWidth);
        xPx = xPx === null ? px : xPx + px;
      }

      if (typeof op.params.y === "number" && Number.isFinite(op.params.y)) {
        const py = resolveAxisCoord(op.params.y, canvasHeight);
        yPx = yPx === null ? py : yPx + py;
      }

      if (typeof op.params.opacity === "number" && Number.isFinite(op.params.opacity)) {
        opacity *= Math.max(0, Math.min(1, op.params.opacity));
      }
    } else if (op.op_name === "video.fade") {
      const inSec = parseDurationParam(op.params.in);
      const outSec = parseDurationParam(op.params.out);
      if (inSec > 0 || outSec > 0) {
        fades.push({ inSec, outSec });
      }
    }
  }

  return { crops, scale, hasScale, xPx, yPx, opacity, fades };
}

function buildFadeFilters(fades: Array<{ inSec: number; outSec: number }>, durSec: number, alpha: boolean): string[] {
  const filters: string[] = [];
  const alphaSuffix = alpha ? ":alpha=1" : "";
  for (const f of fades) {
    if (f.inSec > 0) {
      filters.push(`fade=t=in:st=0:d=${f.inSec.toFixed(6)}${alphaSuffix}`);
    }
    if (f.outSec > 0) {
      const st = Math.max(0, durSec - f.outSec);
      filters.push(`fade=t=out:st=${st.toFixed(6)}:d=${f.outSec.toFixed(6)}${alphaSuffix}`);
    }
  }
  return filters;
}

function buildImageInputArgs(filePath: string, durSec: number, fpsExpr: string): string[] {
  if (extname(filePath).toLowerCase() === ".gif") {
    return ["-stream_loop", "-1", "-t", durSec.toFixed(6), "-i", filePath];
  }
  return ["-loop", "1", "-framerate", fpsExpr, "-t", durSec.toFixed(6), "-i", filePath];
}

function renderVideoSegment(params: {
  sourceInputArgs: string[];
  sourcePreFilters: string[];
  isAlreadyCanvasSized: boolean;
  colorFilters: string[];
  videoOps: ParsedVideoOps;
  width: number;
  height: number;
  fpsExpr: string;
  durSec: number;
  segPath: string;
}): void {
  const {
    sourceInputArgs,
    sourcePreFilters,
    isAlreadyCanvasSized,
    colorFilters,
    videoOps,
    width,
    height,
    fpsExpr,
    durSec,
    segPath,
  } = params;

  const cropFilters = videoOps.crops.map(buildCropFilter);
  const fadeFilters = buildFadeFilters(videoOps.fades, durSec, false);
  const hasScaleDiff = Math.abs(videoOps.scale - 1) > 1e-6;
  const needsCanvasComposite = hasScaleDiff || videoOps.xPx !== null || videoOps.yPx !== null;

  if (!needsCanvasComposite) {
    const filters: string[] = [...sourcePreFilters, ...cropFilters];
    if (!isAlreadyCanvasSized || cropFilters.length > 0) {
      filters.push(
        `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`
      );
    }
    if (!isAlreadyCanvasSized) {
      filters.push(`fps=${fpsExpr}`);
    }
    filters.push(...colorFilters);
    if (videoOps.opacity < 1) {
      const op = videoOps.opacity.toFixed(4);
      filters.push(`format=rgb24`, `colorchannelmixer=rr=${op}:gg=${op}:bb=${op}`);
    }
    filters.push(...fadeFilters, "format=yuv420p");

    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        ...sourceInputArgs,
        "-an",
        "-vf",
        filters.join(","),
        "-t",
        durSec.toFixed(6),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "18",
        segPath,
      ],
      { stdio: "pipe" }
    );
    return;
  }

  // General canvas composite for scaled/panned/zoomed segments (handles scale < 1, scale > 1, and negative/off-screen offsets safely)
  const targetW = Math.max(2, Math.round(width * videoOps.scale));
  const targetH = Math.max(2, Math.round(height * videoOps.scale));
  const hasSetpts = sourcePreFilters.some((f) => f.startsWith("setpts="));
  const fgFilters: string[] = [
    ...(hasSetpts ? [] : ["setpts=PTS-STARTPTS"]),
    ...sourcePreFilters,
    ...cropFilters,
    `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease`,
    `fps=${fpsExpr}`,
    ...colorFilters,
    "format=rgba",
  ];
  if (videoOps.opacity < 1) {
    fgFilters.push(`colorchannelmixer=aa=${videoOps.opacity.toFixed(4)}`);
  }

  const ox = videoOps.xPx !== null ? String(videoOps.xPx) : "(W-w)/2";
  const oy = videoOps.yPx !== null ? String(videoOps.yPx) : "(H-h)/2";
  const postFilters = [...fadeFilters, "format=yuv420p"];
  const filterComplex = `[1:v]${fgFilters.join(",")}[fg];[0:v][fg]overlay=${ox}:${oy}:eof_action=pass,${postFilters.join(",")}[vout]`;

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=black:s=${width}x${height}:r=${fpsExpr}:d=${durSec.toFixed(6)}`,
      ...sourceInputArgs,
      "-an",
      "-filter_complex",
      filterComplex,
      "-map",
      "[vout]",
      "-t",
      durSec.toFixed(6),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "18",
      segPath,
    ],
    { stdio: "pipe" }
  );
}

function materializeLutFile(
  file: Cutfile,
  assetId: string,
  baseDir: string,
  workDir: string,
  lutCache: Map<string, string>
): string {
  const cached = lutCache.get(assetId);
  if (cached) return cached;

  const asset = file.getAsset(assetId);
  if (!asset) {
    throw new Error(`LUT asset '${assetId}' not found in .cut file`);
  }

  let cubeText: string | null = null;
  if (asset.blob_sha256) {
    const blob = file.getBlob(asset.blob_sha256);
    if (blob) {
      cubeText = Buffer.from(blob.data).toString("utf8");
    }
  } else if (asset.uri) {
    cubeText = readFileSync(resolveAssetPath(asset.uri, baseDir), "utf8");
  }

  if (!cubeText) {
    throw new Error(`LUT asset '${assetId}' has neither an embedded blob nor a readable URI`);
  }

  const safeId = assetId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const lutPath = join(workDir, `lut_${lutCache.size}_${safeId}.cube`);
  writeFileSync(lutPath, cubeText, "utf8");
  lutCache.set(assetId, lutPath);
  return lutPath;
}

function buildColorOpFilter(
  file: Cutfile,
  op: ResolvedNode,
  baseDir: string,
  workDir: string,
  lutCache: Map<string, string>,
  enableExpr?: string
): string | null {
  if (op.kind !== "op") return null;

  if (op.op_name === "color.lut") {
    const assetId =
      op.asset_id ?? (typeof op.params.asset_id === "string" && op.params.asset_id.length > 0 ? op.params.asset_id : null);
    if (!assetId) {
      throw new Error(`color.lut op '${op.id}' is missing asset_id`);
    }
    const lutPath = materializeLutFile(file, assetId, baseDir, workDir, lutCache);
    const escaped = escapeFfmpegFilterPath(lutPath);
    const base = `lut3d=file='${escaped}':interp=trilinear`;
    return enableExpr ? `${base}:enable='${enableExpr}'` : base;
  }

  if (op.op_name === "color.grade") {
    const rawBrightness =
      typeof op.params.brightness === "number"
        ? op.params.brightness
        : typeof op.params.exposure === "number"
          ? op.params.exposure
          : 0;
    const brightness = Math.max(-1, Math.min(1, rawBrightness));
    const contrast = typeof op.params.contrast === "number" ? op.params.contrast : 1;
    const saturation = typeof op.params.saturation === "number" ? op.params.saturation : 1;
    let base = `eq=brightness=${brightness.toFixed(4)}:contrast=${contrast.toFixed(4)}:saturation=${saturation.toFixed(4)}`;
    if (typeof op.params.gamma === "number") {
      const gamma = Math.max(0.1, Math.min(10, op.params.gamma));
      base += `:gamma=${gamma.toFixed(4)}`;
    }
    return enableExpr ? `${base}:enable='${enableExpr}'` : base;
  }

  return null;
}

function buildColorOpFilters(
  file: Cutfile,
  ops: ResolvedNode[],
  baseDir: string,
  workDir: string,
  lutCache: Map<string, string>,
  enableExpr?: string
): string[] {
  const filters: string[] = [];
  for (const op of ops) {
    const f = buildColorOpFilter(file, op, baseDir, workDir, lutCache, enableExpr);
    if (f) filters.push(f);
  }
  return filters;
}

/**
 * Render an HTML/Canvas `code` node into a transparent PNG sequence using our Swift WebKit renderer.
 * Every frame is evaluated deterministically via `window.renderFrame(t, duration, params)`.
 */
function renderCodeOverlayToFrames(
  htmlRendererBin: string,
  htmlContent: string,
  outDir: string,
  width: number,
  height: number,
  fps: RationalTime,
  duration: RationalTime,
  params: Record<string, unknown>
): number {
  mkdirSync(outDir, { recursive: true });
  const htmlPath = join(outDir, "source.html");
  const paramsPath = join(outDir, "params.json");
  writeFileSync(htmlPath, htmlContent, "utf8");
  writeFileSync(paramsPath, JSON.stringify(params), "utf8");

  const frameCount = Math.max(1, duration.toFrames(fps));
  execFileSync(
    htmlRendererBin,
    [
      "--html",
      htmlPath,
      "--params",
      paramsPath,
      "--out-dir",
      outDir,
      "--width",
      String(width),
      "--height",
      String(height),
      "--fps-num",
      String(fps.num),
      "--fps-den",
      String(fps.den),
      "--frames",
      String(frameCount),
      "--duration-num",
      String(duration.num),
      "--duration-den",
      String(duration.den),
    ],
    { stdio: "pipe" }
  );
  return frameCount;
}

interface CompiledVisualOverlay {
  layer: number;
  startSec: number;
  endSec: number;
  durSec: number;
  kind: "png_seq" | "image" | "video";
  inputPath: string;
  inSec: number;
  sourceDurSec: number;
  rateFloat: number;
  colorFilters: string[];
  videoOps: ParsedVideoOps;
}

interface PendingVisualOverlay {
  overlayId: string;
  layer: number;
  start: { num: number; den: number };
  end: { num: number; den: number };
  duration: { num: number; den: number };
  unwrapped: UnwrappedVisual;
}

interface PendingColorOverlay {
  layer: number;
  startSec: number;
  endSec: number;
  ops: ResolvedNode[];
}

/** Operators the bundled audio and video compilers apply. Anything else is reported as ignored. */
const SUPPORTED_OPS = new Set([
  "audio.fade",
  "audio.gain",
  "audio.mix_under_dialogue",
  "color.lut",
  "color.grade",
  "video.transform",
  "video.fade",
]);

/**
 * Check the active film before drawing anything and return a warning for everything that will be left out.
 * Scenes are never judged here: they are run, and real failures are reported (see `describeSceneFailure`).
 */
function auditPlanForRender(file: Cutfile, plan: ResolvedPlan, baseDir: string): string[] {
  const warnings: string[] = [...plan.warnings];
  const hasFile = (uri: string | null | undefined): boolean => !!uri && existsSync(resolveAssetPath(uri, baseDir));
  const hasBlob = (sha: string | null | undefined): boolean => !!sha && file.getBlob(sha) !== null;

  const visit = (node: ResolvedNode, at: string, isOverlay: boolean): void => {
    if (node.kind === "op") {
      if (!node.op_name || !SUPPORTED_OPS.has(node.op_name)) {
        warnings.push(`Effect '${node.op_name ?? ""}' (${node.id}) at ${at} is not supported and was ignored`);
      }
      const visuals = node.children.filter((c) => unwrapVisualNode(file, c) !== null);
      for (const extra of visuals.slice(1)) {
        warnings.push(`'${extra.id}' at ${at} was not drawn: only the first visual inside effect '${node.id}' is used`);
      }
    } else if (node.kind === "gen" || node.kind === "3d") {
      if (!node.lock || !(hasFile(node.lock.cached_uri) || hasBlob(node.lock.blob_sha256))) {
        const what = node.kind === "3d" ? "3D shot" : "Generated media";
        const why = node.lock ? "its saved render is missing" : "it has no saved render";
        const result = isOverlay || node.meta?.media_type === "audio" ? "was left out" : "may show a placeholder";
        warnings.push(`${what} '${node.id}' at ${at} ${result}: ${why}`);
      }
    } else if (node.kind === "media" || node.kind === "code") {
      const what = node.kind === "code" ? "Scene" : "Media";
      const asset = node.asset_id ? file.getAsset(node.asset_id) : null;
      if (!asset) {
        warnings.push(`${what} '${node.id}' at ${at} was left out: asset '${node.asset_id ?? ""}' is not in the film`);
      } else if (!hasFile(asset.uri) && !hasFile(asset.proxy_uri) && !hasBlob(asset.blob_sha256)) {
        warnings.push(`${what} '${node.id}' at ${at} was left out: the file for asset '${asset.id}' is missing`);
      } else if (node.kind === "media" && !["video", "av", "image", "audio"].includes(asset.kind)) {
        warnings.push(`Media '${node.id}' at ${at} was left out: asset '${asset.id}' is a ${asset.kind}, not playable media`);
      }
    }
    for (const child of node.children) visit(child, at, isOverlay);
  };

  for (const seg of plan.segments) {
    for (const node of seg.nodes) visit(node, `${seg.start_seconds.toFixed(3)}s`, false);
  }
  for (const ov of plan.overlays) {
    const at = `${ov.start_seconds.toFixed(3)}s`;
    for (const node of ov.nodes) visit(node, at, true);
    const layers = extractVisualLayerSet(file, ov.nodes);
    if (layers.visuals.length === 0) {
      for (const op of layers.standaloneVideoOps) {
        warnings.push(`Effect '${op.op_name}' (${op.id}) at ${at} was ignored: overlay '${ov.overlay_id}' has nothing for it to change`);
      }
    }
  }

  return [...new Set(warnings)];
}

/** Say which scene failed and when, keeping the original error. */
function describeSceneFailure(sceneId: string, startSec: number, err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`Scene '${sceneId}' at ${startSec.toFixed(3)}s could not be drawn: ${message}`, { cause: err });
}

/**
 * Target B/C: Reference Video Compiler (720p Proxy or Native 4K/Full Master .mp4) — Cutfile.
 * Composites camera media + placeholder cards + locked gen/3d nodes + B-roll/image overlays +
 * deterministic HTML/Canvas code overlays + video.transform/fade/color ops + RAM PCM audio
 * across `plan.segments` and `plan.overlays`.
 */
export async function compileVideo(
  file: Cutfile,
  plan: ResolvedPlan,
  options: VideoCompileOptions
): Promise<VideoCompileResult> {
  const t0 = performance.now();
  const baseDir = options.baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));
  const profile = options.profile ?? "master";
  const warnings = auditPlanForRender(file, plan, baseDir);
  const fps = RationalTime.from(plan.fps);
  const fpsExpr = `${fps.num}/${fps.den}`;

  const width = profile === "proxy" ? Math.min(1280, plan.width) : plan.width;
  const height =
    profile === "proxy"
      ? Math.round((width * plan.height) / plan.width / 2) * 2
      : plan.height;

  const workDir = join(tmpdir(), `cutfile_render_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(workDir, { recursive: true });

  let chromiumSession: ChromiumRendererSession | null = null;

  try {
    // 1. Compile master audio in RAM (<50ms)
    const wavPath = join(workDir, "audio.wav");
    const audioResult = compileAudioInRam(file, plan, {
      baseDir,
      outputPath: wavPath,
      normalizeLufs: options.normalizeLufs,
    });

    // Caches of materialized `.cube` LUT files and embedded media blobs inside `workDir`
    const lutCache = new Map<string, string>();
    const blobCache = new Map<string, MaterializedBlob>();
    const pendingVisualOverlays: PendingVisualOverlay[] = [];
    const pendingColorOverlays: PendingColorOverlay[] = [];

    // 2. Render each primary timeline segment into a normalized video segment
    const segmentPaths: string[] = [];
    for (let i = 0; i < plan.segments.length; i++) {
      const segment = plan.segments[i];
      const durSec = RationalTime.from(segment.duration).toSeconds();
      if (durSec <= 0) continue;

      const segPath = join(workDir, `seg_${String(i).padStart(4, "0")}.mp4`);
      const extracted = extractVisualLayerSet(file, segment.nodes);

      // Primary base visual: first non-code visual node (media, card, gen, 3d).
      // Any additional layered visuals inside a single-beat stack (e.g. a title code node or PiP)
      // are promoted cleanly to visualOverlays for [segment.start, segment.end].
      const primaryIdx = extracted.visuals.findIndex((v) => v.visual.kind !== "code");
      const primary = primaryIdx >= 0 ? extracted.visuals[primaryIdx] : null;
      const vis = primary?.visual ?? null;

      for (let vIdx = 0; vIdx < extracted.visuals.length; vIdx++) {
        if (vIdx === primaryIdx) continue;
        const extra = extracted.visuals[vIdx];
        pendingVisualOverlays.push({
          overlayId: `${segment.segment_id}:${extra.visual.id}`,
          layer: extra.layer > 0 ? extra.layer : 10,
          start: segment.start,
          end: segment.end,
          duration: segment.duration,
          unwrapped: extra,
        });
      }

      const segColorOps = primary
        ? [...primary.colorOps, ...extracted.standaloneColorOps]
        : extracted.standaloneColorOps;
      const segVideoOpsList = primary
        ? [...primary.videoOps, ...extracted.standaloneVideoOps]
        : extracted.standaloneVideoOps;

      const segColorFilters = buildColorOpFilters(file, segColorOps, baseDir, workDir, lutCache);
      const segVideoOps = parseVideoOps(segVideoOpsList, width, height);

      if (vis && vis.kind === "media" && vis.asset_id) {
        const asset = file.getAsset(vis.asset_id);
        if (!asset) {
          throw new Error(`Media asset '${vis.asset_id}' not found in .cut file`);
        }
        const source = resolveMediaAssetSource(file, asset, profile, baseDir, workDir, blobCache);
        if (!source) {
          throw new Error(`Media asset '${vis.asset_id}' missing readable URI and embedded blob`);
        }

        if (source.isImage) {
          renderVideoSegment({
            sourceInputArgs: buildImageInputArgs(source.path, durSec, fpsExpr),
            sourcePreFilters: [],
            isAlreadyCanvasSized: false,
            colorFilters: segColorFilters,
            videoOps: segVideoOps,
            width,
            height,
            fpsExpr,
            durSec,
            segPath,
          });
        } else {
          const inSec = vis.in ? RationalTime.from(vis.in).toSeconds() : 0;
          const rate = vis.rate ? RationalTime.from(vis.rate) : RationalTime.ONE;
          const rateFloat = rate.toSeconds();
          const isRetimed = rateFloat > 0 && Math.abs(rateFloat - 1) > 1e-6;
          const sourceDurSec = isRetimed ? durSec * rateFloat : durSec;
          const sourceInputArgs = ["-ss", inSec.toFixed(6), "-t", sourceDurSec.toFixed(6), "-i", source.path];
          const sourcePreFilters = isRetimed ? [`setpts=(PTS-STARTPTS)/${rateFloat.toFixed(8)}`] : [];

          renderVideoSegment({
            sourceInputArgs,
            sourcePreFilters,
            isAlreadyCanvasSized: false,
            colorFilters: segColorFilters,
            videoOps: segVideoOps,
            width,
            height,
            fpsExpr,
            durSec,
            segPath,
          });
        }
      } else {
        const lockedSource =
          vis && (vis.kind === "gen" || vis.kind === "3d")
            ? resolveLockedNodeSource(file, vis, baseDir, workDir, blobCache)
            : null;

        if (lockedSource) {
          const sourceInputArgs = lockedSource.isImage
            ? buildImageInputArgs(lockedSource.path, durSec, fpsExpr)
            : ["-t", durSec.toFixed(6), "-i", lockedSource.path];
          renderVideoSegment({
            sourceInputArgs,
            sourcePreFilters: [],
            isAlreadyCanvasSized: false,
            colorFilters: segColorFilters,
            videoOps: segVideoOps,
            width,
            height,
            fpsExpr,
            durSec,
            segPath,
          });
        } else if (!vis && extracted.visuals.length > 0) {
          // Code-only segment: render clean black canvas beneath the promoted code overlay
          renderVideoSegment({
            sourceInputArgs: [
              "-f",
              "lavfi",
              "-i",
              `color=c=#000000:s=${width}x${height}:r=${fpsExpr}:d=${durSec.toFixed(6)}`,
            ],
            sourcePreFilters: [],
            isAlreadyCanvasSized: true,
            colorFilters: segColorFilters,
            videoOps: segVideoOps,
            width,
            height,
            fpsExpr,
            durSec,
            segPath,
          });
        } else {
          // Placeholder `card` slate (or unlocked `gen` / `3d` recipe slate)
          const bg = typeof vis?.params.bg === "string" ? vis.params.bg : "#0B0C10";
          const label =
            vis?.kind === "card"
              ? String(vis.params.text ?? `CARD: ${segment.segment_id}`)
              : vis?.kind === "gen"
                ? `GEN [${String(vis.params.model ?? "model")}]: ${String(vis.params.prompt ?? "")}`
                : vis?.kind === "3d"
                  ? `3D RECIPE [${vis.asset_id ?? vis.id}]: render externally with cutfile blender`
                  : segment.segment_id;
          const safeLabel = escapeDrawtext(label);
          const fontSize = Math.max(24, Math.round(height * 0.038));
          const cardPreFilters =
            safeLabel.length > 0 && ffmpegHasDrawtext()
              ? [`drawtext=text='${safeLabel}':fontcolor=white:fontsize=${fontSize}:x=(w-text_w)/2:y=(h-text_h)/2`]
              : [];

          renderVideoSegment({
            sourceInputArgs: [
              "-f",
              "lavfi",
              "-i",
              `color=c=${bg}:s=${width}x${height}:r=${fpsExpr}:d=${durSec.toFixed(6)}`,
            ],
            sourcePreFilters: cardPreFilters,
            isAlreadyCanvasSized: true,
            colorFilters: segColorFilters,
            videoOps: segVideoOps,
            width,
            height,
            fpsExpr,
            durSec,
            segPath,
          });
        }
      }

      segmentPaths.push(segPath);
    }

    // 3. Concatenate base video track (or synthesize a black base track if no visual segments exist)
    const baseVideoPath = join(workDir, "base.mp4");
    if (segmentPaths.length === 0) {
      const fallbackDur = Math.max(1 / Math.max(1, fps.toSeconds()), plan.duration_seconds);
      renderVideoSegment({
        sourceInputArgs: [
          "-f",
          "lavfi",
          "-i",
          `color=c=#000000:s=${width}x${height}:r=${fpsExpr}:d=${fallbackDur.toFixed(6)}`,
        ],
        sourcePreFilters: [],
        isAlreadyCanvasSized: true,
        colorFilters: [],
        videoOps: parseVideoOps([], width, height),
        width,
        height,
        fpsExpr,
        durSec: fallbackDur,
        segPath: baseVideoPath,
      });
    } else {
      const concatListPath = join(workDir, "concat.txt");
      writeFileSync(
        concatListPath,
        segmentPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n") + "\n",
        "utf8"
      );
      execFileSync(
        "ffmpeg",
        ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", concatListPath, "-c", "copy", baseVideoPath],
        { stdio: "pipe" }
      );
    }

    // 4. Collect all visual overlays (media video/image B-roll, locked gen/3d, deterministic HTML/Canvas code)
    //    and standalone color adjustment-layer overlays from `plan.overlays` in exact layer order.
    //    Code overlays share ONE reusable ChromiumRendererSession.
    for (const ov of plan.overlays) {
      const durSec = RationalTime.from(ov.duration).toSeconds();
      if (durSec <= 0) continue;

      const extracted = extractVisualLayerSet(file, ov.nodes);

      // Standalone color adjustment-layer overlays (e.g. film-wide grade switch in root stack) belong in Step 4b
      if (extracted.visuals.length === 0 && extracted.standaloneColorOps.length > 0) {
        pendingColorOverlays.push({
          layer: ov.layer,
          startSec: RationalTime.from(ov.start).toSeconds(),
          endSec: RationalTime.from(ov.end).toSeconds(),
          ops: extracted.standaloneColorOps,
        });
        continue;
      }

      for (const v of extracted.visuals) {
        pendingVisualOverlays.push({
          overlayId: ov.overlay_id,
          layer: ov.layer,
          start: ov.start,
          end: ov.end,
          duration: ov.duration,
          unwrapped: {
            visual: v.visual,
            layer: v.layer,
            colorOps: [...v.colorOps, ...extracted.standaloneColorOps],
            videoOps: [...v.videoOps, ...extracted.standaloneVideoOps],
          },
        });
      }
    }

    // Inject any embedded `.cut` font blobs as @font-face CSS for identical cross-OS typography
    const fontFaceCss = generateFontFaceCSS(file);
    const visualOverlays: CompiledVisualOverlay[] = [];
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const defaultRendererBin = pathResolve(moduleDir, "..", "swift", ".build", "release", "cutfile-html-render");
    const debugRendererBin = pathResolve(moduleDir, "..", "swift", ".build", "debug", "cutfile-html-render");
    const webkitBin =
      options.htmlRendererBin ??
      (existsSync(defaultRendererBin) ? defaultRendererBin : existsSync(debugRendererBin) ? debugRendererBin : null);
    const chromeBin = findChromiumBinary();
    const requestedRenderer = options.codeRenderer ?? "auto";

    let renderedCodeOverlays = 0;
    let codeRendererUsed: "chromium" | "webkit" | "none" = "none";

    const sortedVisualOverlays = [...pendingVisualOverlays].sort((a, b) => a.layer - b.layer);
    try {
      for (let i = 0; i < sortedVisualOverlays.length; i++) {
        const ov = sortedVisualOverlays[i];
        const unwrapped = ov.unwrapped;
        const vis = unwrapped.visual;
        const startSec = RationalTime.from(ov.start).toSeconds();
        const endSec = RationalTime.from(ov.end).toSeconds();
        const durSec = RationalTime.from(ov.duration).toSeconds();
        if (durSec <= 0) continue;

        const ovColorFilters = buildColorOpFilters(file, unwrapped.colorOps, baseDir, workDir, lutCache);
        const ovVideoOps = parseVideoOps(unwrapped.videoOps, width, height);

        if (vis.kind === "media" && vis.asset_id) {
          const asset = file.getAsset(vis.asset_id);
          if (!asset || (asset.kind !== "video" && asset.kind !== "av" && asset.kind !== "image")) continue;
          const source = resolveMediaAssetSource(file, asset, profile, baseDir, workDir, blobCache);
          if (!source) continue;

          if (source.isImage) {
            visualOverlays.push({
              layer: ov.layer,
              startSec,
              endSec,
              durSec,
              kind: "image",
              inputPath: source.path,
              inSec: 0,
              sourceDurSec: durSec,
              rateFloat: 1,
              colorFilters: ovColorFilters,
              videoOps: ovVideoOps,
            });
          } else {
            const inSec = vis.in ? RationalTime.from(vis.in).toSeconds() : 0;
            const rate = vis.rate ? RationalTime.from(vis.rate) : RationalTime.ONE;
            const rateFloat = rate.toSeconds();
            const isRetimed = rateFloat > 0 && Math.abs(rateFloat - 1) > 1e-6;
            const sourceDurSec = isRetimed ? durSec * rateFloat : durSec;

            visualOverlays.push({
              layer: ov.layer,
              startSec,
              endSec,
              durSec,
              kind: "video",
              inputPath: source.path,
              inSec,
              sourceDurSec,
              rateFloat: isRetimed ? rateFloat : 1,
              colorFilters: ovColorFilters,
              videoOps: ovVideoOps,
            });
          }
          continue;
        }

        if (vis.kind === "gen" || vis.kind === "3d") {
          const lockedSource = resolveLockedNodeSource(file, vis, baseDir, workDir, blobCache);
          if (lockedSource) {
            visualOverlays.push({
              layer: ov.layer,
              startSec,
              endSec,
              durSec,
              kind: lockedSource.isImage ? "image" : "video",
              inputPath: lockedSource.path,
              inSec: 0,
              sourceDurSec: durSec,
              rateFloat: 1,
              colorFilters: ovColorFilters,
              videoOps: ovVideoOps,
            });
          }
          continue;
        }

        if (vis.kind !== "code" || !vis.asset_id) continue;

        const asset = file.getAsset(vis.asset_id);
        if (!asset) continue;
        let htmlSource: string | null = null;
        if (asset.blob_sha256) {
          const blob = file.getBlob(asset.blob_sha256);
          if (blob) htmlSource = Buffer.from(blob.data).toString("utf8");
        } else if (asset.uri) {
          htmlSource = readFileSync(resolveAssetPath(asset.uri, baseDir), "utf8");
        }
        if (!htmlSource) continue;

        const ovDir = join(workDir, `code_ov_${i}`);
        const useChromium =
          requestedRenderer === "chromium" || (requestedRenderer === "auto" && chromeBin !== null);

        if (useChromium) {
          if (!chromeBin) {
            throw new Error("Chromium renderer requested, but no Chrome/Chromium/Edge binary was found");
          }
          if (!chromiumSession) {
            chromiumSession = await ChromiumRendererSession.launch({ chromeBin });
          }
          try {
            await chromiumSession.renderOverlay({
              html: htmlSource,
              outDir: ovDir,
              width,
              height,
              fps,
              duration: RationalTime.from(ov.duration),
              params: vis.params,
              fontFaceCss: fontFaceCss || undefined,
            });
          } catch (err) {
            throw describeSceneFailure(vis.id, startSec, err);
          }
          codeRendererUsed = "chromium";
        } else {
          if (!webkitBin || !existsSync(webkitBin)) {
            throw new Error(
              `HTML code overlay '${ov.overlayId}' requires Chromium (Windows/Linux/macOS) or cutfile-html-render (macOS WebKit)`
            );
          }
          const htmlWithFonts = fontFaceCss ? injectFontCSSIntoHTML(htmlSource, fontFaceCss) : htmlSource;
          try {
            renderCodeOverlayToFrames(
              webkitBin,
              htmlWithFonts,
              ovDir,
              width,
              height,
              fps,
              RationalTime.from(ov.duration),
              vis.params
            );
          } catch (err) {
            throw describeSceneFailure(vis.id, startSec, err);
          }
          codeRendererUsed = "webkit";
        }

        visualOverlays.push({
          layer: ov.layer,
          startSec,
          endSec,
          durSec,
          kind: "png_seq",
          inputPath: join(ovDir, "frame_%06d.png"),
          inSec: 0,
          sourceDurSec: durSec,
          rateFloat: 1,
          colorFilters: ovColorFilters,
          videoOps: ovVideoOps,
        });
        renderedCodeOverlays++;
      }
    } finally {
      if (chromiumSession) {
        await chromiumSession.close();
        chromiumSession = null;
      }
    }

    // 4b. Collect standalone global/timed `color.lut` and `color.grade` overlays (applied to base video BEFORE visual overlays
    //     so HTML/Canvas graphics remain crisp Rec.709 and are never double-graded)
    const baseColorFilters: string[] = [];
    const sortedColorOverlays = [...pendingColorOverlays].sort((a, b) => a.layer - b.layer);

    for (const ov of sortedColorOverlays) {
      const spansWholeCut = ov.startSec <= 0.001 && ov.endSec >= plan.duration_seconds - 0.001;
      const enableExpr = spansWholeCut ? undefined : `between(t,${ov.startSec.toFixed(6)},${ov.endSec.toFixed(6)})`;
      baseColorFilters.push(...buildColorOpFilters(file, ov.ops, baseDir, workDir, lutCache, enableExpr));
    }

    // 5. Final composite: base video (+ global/overlay color grade) + alpha-over media/image/gen/3d/code overlays + RAM PCM audio -> .mp4
    const ffmpegArgs: string[] = ["-y", "-loglevel", "error", "-i", baseVideoPath];
    for (const ov of visualOverlays) {
      if (ov.kind === "png_seq") {
        ffmpegArgs.push("-framerate", fpsExpr, "-i", ov.inputPath);
      } else if (ov.kind === "image") {
        ffmpegArgs.push(...buildImageInputArgs(ov.inputPath, ov.durSec, fpsExpr));
      } else {
        if (ov.inSec > 0) {
          ffmpegArgs.push("-ss", ov.inSec.toFixed(6));
        }
        ffmpegArgs.push("-t", ov.sourceDurSec.toFixed(6), "-i", ov.inputPath);
      }
    }
    ffmpegArgs.push("-i", wavPath);
    const audioInputIdx = 1 + visualOverlays.length;

    if (visualOverlays.length === 0) {
      if (baseColorFilters.length > 0) {
        ffmpegArgs.push("-vf", baseColorFilters.join(","));
      }
      ffmpegArgs.push(
        "-map",
        "0:v:0",
        "-map",
        `${audioInputIdx}:a:0`,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
        options.outputPath
      );
    } else {
      const filters: string[] = [];
      let prevLabel = "0:v";
      if (baseColorFilters.length > 0) {
        filters.push(`[0:v]${baseColorFilters.join(",")}[vbase]`);
        prevLabel = "vbase";
      }
      visualOverlays.forEach((ov, idx) => {
        const inIdx = idx + 1;
        const shifted = `ov_s_${idx}`;
        const outLabel = idx === visualOverlays.length - 1 ? "vout" : `v_${idx}`;
        const vops = ov.videoOps;
        const hasScaleDiff = Math.abs(vops.scale - 1) > 1e-6;
        const chain: string[] = [];

        // Normalize / retime local PTS starting at 0 so fades evaluate at overlay-local time [0, durSec]
        if (ov.kind === "video" && Math.abs(ov.rateFloat - 1) > 1e-6) {
          chain.push(`setpts=(PTS-STARTPTS)/${ov.rateFloat.toFixed(8)}`);
        } else {
          chain.push("setpts=PTS-STARTPTS");
        }

        // Apply crops before scaling
        for (const crop of vops.crops) {
          chain.push(buildCropFilter(crop));
        }

        const targetW = Math.max(2, Math.round(width * vops.scale));
        const targetH = Math.max(2, Math.round(height * vops.scale));

        if (ov.kind === "png_seq") {
          if (hasScaleDiff) {
            chain.push(`scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease`);
          }
        } else {
          chain.push(`scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease`);
          chain.push(`fps=${fpsExpr}`);
        }

        // Apply per-overlay color grading ops (if any)
        chain.push(...ov.colorFilters);

        // Ensure RGBA for alpha compositing, opacity modulation, and alpha fades
        chain.push("format=rgba");

        if (vops.opacity < 1) {
          chain.push(`colorchannelmixer=aa=${vops.opacity.toFixed(4)}`);
        }

        chain.push(...buildFadeFilters(vops.fades, ov.durSec, true));

        // Shift PTS into global timeline position [startSec, endSec]
        chain.push(`setpts=PTS-STARTPTS+${ov.startSec.toFixed(6)}/TB`);

        filters.push(`[${inIdx}:v]${chain.join(",")}[${shifted}]`);

        const ox = vops.xPx !== null ? String(vops.xPx) : "(W-w)/2";
        const oy = vops.yPx !== null ? String(vops.yPx) : "(H-h)/2";
        filters.push(
          `[${prevLabel}][${shifted}]overlay=${ox}:${oy}:eof_action=pass:enable='between(t,${ov.startSec.toFixed(6)},${ov.endSec.toFixed(6)})'[${outLabel}]`
        );
        prevLabel = outLabel;
      });

      ffmpegArgs.push(
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[vout]",
        "-map",
        `${audioInputIdx}:a:0`,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
        options.outputPath
      );
    }

    execFileSync("ffmpeg", ffmpegArgs, { stdio: "pipe" });

    return {
      outputPath: options.outputPath,
      width,
      height,
      fps: fps.toTuple(),
      durationSeconds: plan.duration_seconds,
      audioRamMs: audioResult.ramCompileMs,
      totalCompileMs: performance.now() - t0,
      renderedCodeOverlays,
      codeRendererUsed,
      warnings,
    };
  } finally {
    if (chromiumSession) {
      await chromiumSession.close();
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}
