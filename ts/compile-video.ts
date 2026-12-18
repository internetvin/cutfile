import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve as pathResolve } from "node:path";
import { performance } from "node:perf_hooks";
import { compileAudioInRam } from "./compile-audio.ts";
import { generateFontFaceCSS, injectFontCSSIntoHTML } from "./fonts.ts";
import { RationalTime } from "./rational.ts";
import { findChromiumBinary, renderCodeWithChromium } from "./render-chromium.ts";
import type { Cutfile } from "./store.ts";
import type { ResolvedNode, ResolvedPlan } from "./types.ts";

export interface VideoCompileOptions {
  baseDir?: string;
  outputPath: string;
  /** 'proxy' uses 720p + proxy_uri when present; 'master' renders at full film output resolution + raw uri. */
  profile?: "proxy" | "master";
  /** 'auto' prefers cross-platform Chromium CDP (Windows/Linux/macOS), falling back to macOS WebKit. */
  codeRenderer?: "auto" | "chromium" | "webkit";
  /** Optional path to compiled CutfileHTMLRenderer binary (macOS WebKit fallback). */
  htmlRendererBin?: string;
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
}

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

function escapeFfmpegFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

interface UnwrappedVisual {
  visual: ResolvedNode;
  /** Color grading ops (`color.lut`, `color.grade`) in inner-to-outer application order. */
  colorOps: ResolvedNode[];
}

function isColorOp(node: ResolvedNode): boolean {
  return node.kind === "op" && (node.op_name === "color.lut" || node.op_name === "color.grade");
}

function unwrapVisualNode(file: Cutfile, node: ResolvedNode): UnwrappedVisual | null {
  if (node.kind === "media" && node.asset_id) {
    const a = file.getAsset(node.asset_id);
    if (a && (a.kind === "video" || a.kind === "av" || a.kind === "image")) {
      return { visual: node, colorOps: [] };
    }
    return null;
  }
  if (node.kind === "card" || node.kind === "code" || node.kind === "3d" || node.kind === "gen") {
    return { visual: node, colorOps: [] };
  }
  if (node.kind === "op" && node.inputs.length > 0) {
    for (const child of node.inputs) {
      const inner = unwrapVisualNode(file, child);
      if (inner) {
        const colorOps = isColorOp(node) ? [...inner.colorOps, node] : inner.colorOps;
        return { visual: inner.visual, colorOps };
      }
    }
  }
  return null;
}

function findVisualNode(file: Cutfile, nodes: ResolvedNode[]): UnwrappedVisual | null {
  for (const n of nodes) {
    const unwrapped = unwrapVisualNode(file, n);
    if (unwrapped) return unwrapped;
  }
  return null;
}

function collectOverlayColorOps(node: ResolvedNode): ResolvedNode[] {
  if (!isColorOp(node)) return [];
  const ops: ResolvedNode[] = [];
  for (const child of node.inputs) {
    ops.push(...collectOverlayColorOps(child));
  }
  ops.push(node);
  return ops;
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

/**
 * Target B/C: Reference Video Compiler (720p Proxy or Native 4K/Full Master .mp4).
 * Composites camera media + placeholder cards + locked gen nodes + deterministic HTML/Canvas code overlays + RAM PCM audio.
 */
export async function compileVideo(
  file: Cutfile,
  plan: ResolvedPlan,
  options: VideoCompileOptions
): Promise<VideoCompileResult> {
  const t0 = performance.now();
  const baseDir = options.baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));
  const profile = options.profile ?? "master";
  const fps = RationalTime.from(plan.output.fps);
  const fpsExpr = `${fps.num}/${fps.den}`;
  const fpsFloat = fps.toSeconds();

  const width = profile === "proxy" ? Math.min(1280, plan.output.width) : plan.output.width;
  const height =
    profile === "proxy"
      ? Math.round((width * plan.output.height) / plan.output.width / 2) * 2
      : plan.output.height;

  const workDir = join(tmpdir(), `cutfile_render_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(workDir, { recursive: true });

  try {
    // 1. Compile master audio in RAM (<50ms)
    const wavPath = join(workDir, "audio.wav");
    const audioResult = compileAudioInRam(file, plan, { baseDir, outputPath: wavPath });

    // Cache of materialized `.cube` LUT files inside `workDir`
    const lutCache = new Map<string, string>();

    // 2. Render each primary timeline span into a normalized video segment
    const segmentPaths: string[] = [];
    for (let i = 0; i < plan.spans.length; i++) {
      const span = plan.spans[i];
      const durSec = RationalTime.from(span.duration).toSeconds();
      const segPath = join(workDir, `seg_${String(i).padStart(4, "0")}.mp4`);
      const found = findVisualNode(file, span.nodes);
      const vis = found?.visual ?? null;
      const spanColorFilters = found
        ? buildColorOpFilters(file, found.colorOps, baseDir, workDir, lutCache)
        : [];
      const colorFilterChain = spanColorFilters.length > 0 ? `,${spanColorFilters.join(",")}` : "";

      if (vis && vis.kind === "media" && vis.asset_id) {
        const asset = file.getAsset(vis.asset_id);
        const chosenUri = profile === "proxy" && asset?.proxy_uri ? asset.proxy_uri : asset?.uri;
        if (!chosenUri) {
          throw new Error(`Media asset '${vis.asset_id}' missing URI`);
        }
        const mediaPath = resolveAssetPath(chosenUri, baseDir);
        const inSec = vis.in ? RationalTime.from(vis.in).toSeconds() : 0;
        execFileSync(
          "ffmpeg",
          [
            "-y",
            "-loglevel",
            "error",
            "-ss",
            inSec.toFixed(6),
            "-t",
            durSec.toFixed(6),
            "-i",
            mediaPath,
            "-an",
            "-vf",
            `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fpsExpr}${colorFilterChain},format=yuv420p`,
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
      } else if (
        vis &&
        (vis.kind === "gen" || vis.kind === "3d") &&
        vis.lock?.cached_uri &&
        existsSync(resolveAssetPath(vis.lock.cached_uri, baseDir))
      ) {
        const mediaPath = resolveAssetPath(vis.lock.cached_uri, baseDir);
        execFileSync(
          "ffmpeg",
          [
            "-y",
            "-loglevel",
            "error",
            "-t",
            durSec.toFixed(6),
            "-i",
            mediaPath,
            "-an",
            "-vf",
            `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fpsExpr}${colorFilterChain},format=yuv420p`,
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
      } else {
        // Placeholder `card` slate (or unlocked `gen` / `3d` recipe slate)
        const bg = typeof vis?.params.bg === "string" ? vis.params.bg : "#0B0C10";
        const label =
          vis?.kind === "card"
            ? String(vis.params.text ?? `CARD: ${span.span_id}`)
            : vis?.kind === "gen"
              ? `GEN [${String(vis.params.model ?? "model")}]: ${String(vis.params.prompt ?? "")}`
              : vis?.kind === "3d"
                ? `3D RECIPE [${vis.asset_id ?? vis.id}]: render externally with cutfile blender`
                : span.span_id;
        const safeLabel = escapeDrawtext(label);
        const fontSize = Math.max(24, Math.round(height * 0.038));

        execFileSync(
          "ffmpeg",
          [
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            `color=c=${bg}:s=${width}x${height}:r=${fpsExpr}:d=${durSec.toFixed(6)}`,
            "-vf",
            `drawtext=text='${safeLabel}':fontcolor=white:fontsize=${fontSize}:x=(w-text_w)/2:y=(h-text_h)/2${colorFilterChain},format=yuv420p`,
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

      segmentPaths.push(segPath);
    }

    // 3. Concatenate base video track
    const concatListPath = join(workDir, "concat.txt");
    writeFileSync(
      concatListPath,
      segmentPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n") + "\n",
      "utf8"
    );
    const baseVideoPath = join(workDir, "base.mp4");
    execFileSync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", concatListPath, "-c", "copy", baseVideoPath],
      { stdio: "pipe" }
    );

    // 4. Render deterministic HTML/Canvas `code` overlays (cross-platform Chromium CDP or macOS WebKit)
    //    and collect locked external `3d` (Blender) video overlays in layer order.
    // Inject any embedded `.cut` font blobs as @font-face CSS for identical cross-OS typography
    const fontFaceCss = generateFontFaceCSS(file);
    const visualOverlays: {
      layer: number;
      startSec: number;
      endSec: number;
      kind: "png_seq" | "video";
      inputPath: string;
    }[] = [];
    const defaultRendererBin = pathResolve(
      dirname(new URL(import.meta.url).pathname),
      "..",
      "swift",
      ".build",
      "release",
      "cutfile-html-render"
    );
    const debugRendererBin = pathResolve(
      dirname(new URL(import.meta.url).pathname),
      "..",
      "swift",
      ".build",
      "debug",
      "cutfile-html-render"
    );
    const webkitBin =
      options.htmlRendererBin ??
      (existsSync(defaultRendererBin) ? defaultRendererBin : existsSync(debugRendererBin) ? debugRendererBin : null);
    const chromeBin = findChromiumBinary();
    const requestedRenderer = options.codeRenderer ?? "auto";

    let renderedCodeOverlays = 0;
    let codeRendererUsed: "chromium" | "webkit" | "none" = "none";

    const sortedOverlays = [...plan.overlays].sort((a, b) => a.layer - b.layer);
    for (let i = 0; i < sortedOverlays.length; i++) {
      const ov = sortedOverlays[i];

      if (ov.node.kind === "3d" && ov.node.lock?.cached_uri) {
        const mediaPath = resolveAssetPath(ov.node.lock.cached_uri, baseDir);
        if (existsSync(mediaPath)) {
          visualOverlays.push({
            layer: ov.layer,
            startSec: RationalTime.from(ov.start).toSeconds(),
            endSec: RationalTime.from(ov.end).toSeconds(),
            kind: "video",
            inputPath: mediaPath,
          });
        }
        continue;
      }

      if (ov.node.kind !== "code" || !ov.node.asset_id) continue;

      const asset = file.getAsset(ov.node.asset_id);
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
        await renderCodeWithChromium({
          html: htmlSource,
          outDir: ovDir,
          width,
          height,
          fps,
          duration: RationalTime.from(ov.duration),
          params: ov.node.params,
          fontFaceCss: fontFaceCss || undefined,
          chromeBin,
        });
        codeRendererUsed = "chromium";
      } else {
        if (!webkitBin || !existsSync(webkitBin)) {
          throw new Error(
            `HTML code overlay '${ov.overlay_id}' requires Chromium (Windows/Linux/macOS) or cutfile-html-render (macOS WebKit)`
          );
        }
        const htmlWithFonts = fontFaceCss ? injectFontCSSIntoHTML(htmlSource, fontFaceCss) : htmlSource;
        renderCodeOverlayToFrames(
          webkitBin,
          htmlWithFonts,
          ovDir,
          width,
          height,
          fps,
          RationalTime.from(ov.duration),
          ov.node.params
        );
        codeRendererUsed = "webkit";
      }

      visualOverlays.push({
        layer: ov.layer,
        startSec: RationalTime.from(ov.start).toSeconds(),
        endSec: RationalTime.from(ov.end).toSeconds(),
        kind: "png_seq",
        inputPath: join(ovDir, "frame_%06d.png"),
      });
      renderedCodeOverlays++;
    }

    // 4b. Collect global/timed `color.lut` and `color.grade` overlays (applied to base video BEFORE `code` overlays
    //     so HTML/Canvas graphics remain crisp Rec.709 and are never double-graded)
    const baseColorFilters: string[] = [];
    const colorOverlays = [...plan.overlays]
      .filter((ov) => isColorOp(ov.node))
      .sort((a, b) => a.layer - b.layer);

    for (const ov of colorOverlays) {
      const startSec = RationalTime.from(ov.start).toSeconds();
      const endSec = RationalTime.from(ov.end).toSeconds();
      const spansWholeCut = startSec <= 0.001 && endSec >= plan.duration_seconds - 0.001;
      const enableExpr = spansWholeCut ? undefined : `between(t,${startSec.toFixed(6)},${endSec.toFixed(6)})`;
      const ops = collectOverlayColorOps(ov.node);
      baseColorFilters.push(...buildColorOpFilters(file, ops, baseDir, workDir, lutCache, enableExpr));
    }

    // 5. Final composite: base video (+ global/overlay color grade) + alpha-over code & 3d overlays + RAM PCM audio -> .mp4
    const ffmpegArgs: string[] = ["-y", "-loglevel", "error", "-i", baseVideoPath];
    for (const ov of visualOverlays) {
      if (ov.kind === "png_seq") {
        ffmpegArgs.push("-framerate", String(fpsFloat), "-i", ov.inputPath);
      } else {
        ffmpegArgs.push("-i", ov.inputPath);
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
        if (ov.kind === "video") {
          filters.push(
            `[${inIdx}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,fps=${fpsExpr},format=rgba,setpts=PTS-STARTPTS+${ov.startSec.toFixed(6)}/TB[${shifted}]`
          );
        } else {
          filters.push(`[${inIdx}:v]setpts=PTS-STARTPTS+${ov.startSec.toFixed(6)}/TB[${shifted}]`);
        }
        filters.push(
          `[${prevLabel}][${shifted}]overlay=0:0:eof_action=pass:enable='between(t,${ov.startSec.toFixed(6)},${ov.endSec.toFixed(6)})'[${outLabel}]`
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
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
