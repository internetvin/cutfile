import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative as pathRelative,
  resolve as pathResolve,
} from "node:path";
import { RationalTime } from "./rational.ts";
import { Cutfile } from "./store.ts";
import type { AssetKind, AssetRecord, MetaObject } from "./types.ts";

const SMALL_AUDIO_COPY_BYTES = 5 * 1024 * 1024; // 5 MB
const FULL_PACK_MAX_BYTES = 20 * 1024 * 1024; // 20 MB
const FULL_PACK_MAX_SECONDS = 60;
const SAFETY_HANDLE_SECONDS = 0.5;
const MAX_HASH_SCAN_BYTES = 200 * 1024 * 1024; // 200 MB cap for fallback extension sha256 scan
const SKIP_DIRS = new Set(["node_modules", ".git", "target", ".build"]);

export interface PackOptions {
  /** Max video width in pixels (aspect-ratio preserved, never upscaled). Default: 960. */
  maxWidth?: number;
  /** Optional target video bitrate (e.g. "1200k"). If omitted, uses CRF 26. */
  bitrate?: string;
  /** Whether to embed audio assets and audio streams in AV assets. Default: true. */
  includeAudio?: boolean;
}

export interface PackedAssetReport {
  assetId: string;
  kind: AssetKind;
  sourcePath: string;
  sourceBytes: number;
  packedBytes: number;
  blobSha256: string;
  mime: string;
  usedRangeSeconds: [number, number] | null;
}

export interface PackResult {
  outputPath: string;
  packedAssets: PackedAssetReport[];
  totalBlobBytes: number;
  outputFileBytes: number;
}

export interface RelinkOptions {
  /** If true, opens the .cut read-only and reports matches without mutating disk. */
  dryRun?: boolean;
}

export interface RelinkedAsset {
  assetId: string;
  oldUri: string;
  newUri: string;
  matchBy: "sha256" | "filename";
}

export interface RelinkResult {
  online: string[];
  relinked: RelinkedAsset[];
  stillMissing: string[];
}

interface ScannedFile {
  fullPath: string;
  baseName: string;
  baseNameLower: string;
  extLower: string;
  size: number;
}

function resolveAssetPath(uri: string, baseDir: string): string {
  return isAbsolute(uri) ? uri : pathResolve(baseDir, uri);
}

function formatStoredUri(matchedFullPath: string, baseDir: string): string {
  const rel = pathRelative(baseDir, matchedFullPath);
  if (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel.split("\\").join("/");
  }
  return matchedFullPath;
}

function isRiffWav(buf: Uint8Array): boolean {
  return (
    buf.byteLength >= 44 &&
    buf[0] === 0x52 && // R
    buf[1] === 0x49 && // I
    buf[2] === 0x46 && // F
    buf[3] === 0x46 && // F
    buf[8] === 0x57 && // W
    buf[9] === 0x41 && // A
    buf[10] === 0x56 && // V
    buf[11] === 0x45 // E
  );
}

function probeDurationSeconds(filePath: string): number | null {
  try {
    const out = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        filePath,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    const val = Number.parseFloat(out);
    return Number.isFinite(val) && val > 0 ? val : null;
  } catch {
    return null;
  }
}

/**
 * Compute the tightest `[minIn, maxOut]` seconds range actually referenced across ALL
 * nodes (including every switch option, stack, sequence, and overlay subtree) for each `asset_id`.
 * If any node references an asset without an explicit out/duration bound, its range is kept `null`
 * so `packFilm` embeds the full asset without trimming needed media.
 */
function computeUsedAssetRanges(file: Cutfile): Map<string, [number, number] | null> {
  const ranges = new Map<string, [number, number] | null>();
  const unboundedAssets = new Set<string>();

  interface NodeRangeRow {
    id: string;
    parent_id: string | null;
    overlay_id: string | null;
    asset_id: string | null;
    in_num: number | null;
    in_den: number | null;
    out_num: number | null;
    out_den: number | null;
    duration_num: number | null;
    duration_den: number | null;
    rate_num: number;
    rate_den: number;
  }

  const allNodeRows = file.db
    .prepare(`
      SELECT
        id, parent_id, overlay_id, asset_id,
        in_num, in_den,
        out_num, out_den,
        duration_num, duration_den,
        rate_num, rate_den
      FROM nodes
    `)
    .all() as Record<string, unknown>[];

  const nodesById = new Map<string, NodeRangeRow>();
  for (const r of allNodeRows) {
    const row: NodeRangeRow = {
      id: String(r.id),
      parent_id: (r.parent_id as string | null) ?? null,
      overlay_id: (r.overlay_id as string | null) ?? null,
      asset_id: (r.asset_id as string | null) ?? null,
      in_num: r.in_num != null ? Number(r.in_num) : null,
      in_den: r.in_den != null ? Number(r.in_den) : null,
      out_num: r.out_num != null ? Number(r.out_num) : null,
      out_den: r.out_den != null ? Number(r.out_den) : null,
      duration_num: r.duration_num != null ? Number(r.duration_num) : null,
      duration_den: r.duration_den != null ? Number(r.duration_den) : null,
      rate_num: Number(r.rate_num ?? 1),
      rate_den: Number(r.rate_den ?? 1),
    };
    nodesById.set(row.id, row);
  }

  const overlayDurById = new Map<string, number>();
  const overlayRows = file.db
    .prepare(`SELECT id, duration_num, duration_den FROM overlays WHERE duration_num IS NOT NULL AND duration_den IS NOT NULL`)
    .all() as Record<string, unknown>[];
  for (const r of overlayRows) {
    overlayDurById.set(
      String(r.id),
      new RationalTime(Number(r.duration_num), Number(r.duration_den)).toSeconds()
    );
  }

  const resolveInheritedDurationSec = (node: NodeRangeRow): number | null => {
    const visited = new Set<string>();
    let cur: NodeRangeRow | undefined = node;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      if (cur.duration_num != null && cur.duration_den != null) {
        return new RationalTime(cur.duration_num, cur.duration_den).toSeconds();
      }
      if (cur.overlay_id && overlayDurById.has(cur.overlay_id)) {
        return overlayDurById.get(cur.overlay_id)!;
      }
      cur = cur.parent_id ? nodesById.get(cur.parent_id) : undefined;
    }
    return null;
  };

  for (const row of nodesById.values()) {
    if (!row.asset_id) continue;
    const assetId = row.asset_id;
    if (!ranges.has(assetId)) {
      ranges.set(assetId, null);
    }

    const inSec =
      row.in_num != null && row.in_den != null
        ? new RationalTime(row.in_num, row.in_den).toSeconds()
        : 0;
    const rate = new RationalTime(row.rate_num || 1, row.rate_den || 1).toSeconds();

    let outSec: number | null = null;
    if (row.out_num != null && row.out_den != null) {
      outSec = new RationalTime(row.out_num, row.out_den).toSeconds();
    } else {
      const inheritedDur = resolveInheritedDurationSec(row);
      if (inheritedDur !== null) {
        outSec = inSec + inheritedDur * rate;
      }
    }

    if (outSec === null || !Number.isFinite(inSec) || !Number.isFinite(outSec) || outSec < inSec) {
      unboundedAssets.add(assetId);
      ranges.set(assetId, null);
      continue;
    }

    if (!unboundedAssets.has(assetId)) {
      const prev = ranges.get(assetId);
      if (!prev) {
        ranges.set(assetId, [Math.max(0, inSec), outSec]);
      } else {
        ranges.set(assetId, [Math.min(prev[0], Math.max(0, inSec)), Math.max(prev[1], outSec)]);
      }
    }
  }

  return ranges;
}

function copyCutfileDatabase(inputCutPath: string, outputCutPath: string): void {
  const absIn = pathResolve(inputCutPath);
  const absOut = pathResolve(outputCutPath);
  mkdirSync(dirname(absOut), { recursive: true });

  // Validate input CUT1 header before copying
  const srcFile = Cutfile.open(absIn, { readOnly: true });
  try {
    if (absIn === absOut) {
      throw new Error(`outputCutPath must differ from inputCutPath ('${absIn}')`);
    }
    if (existsSync(absOut)) {
      rmSync(absOut, { force: true });
    }
    try {
      // VACUUM INTO creates a clean, WAL-safe, defragmented copy of schema + all tables + blobs
      srcFile.db.prepare("VACUUM INTO ?").run(absOut);
    } catch {
      // Fallback to direct file copy if VACUUM INTO is unavailable
      copyFileSync(absIn, absOut);
    }
  } finally {
    srcFile.close();
  }
}

/**
 * Portable Packing (`packFilm`):
 * Copies `inputCutPath` into `outputCutPath` and embeds compact, timestamp-safe blobs
 * for every referenced external `video` / `av` / `audio` asset directly inside the
 * `.cut` SQLite `blobs` table. Preserves original `uri` in `meta.unpacked_uri` and
 * keeps `uri` / `proxy_uri` intact as fallback.
 */
export function packFilm(
  inputCutPath: string,
  outputCutPath: string,
  opts: PackOptions = {}
): PackResult {
  const absIn = pathResolve(inputCutPath);
  const absOut = pathResolve(outputCutPath);
  const baseDir = dirname(absIn);
  const maxWidth = opts.maxWidth ?? 960;
  const includeAudio = opts.includeAudio ?? true;

  copyCutfileDatabase(absIn, absOut);

  const workDir = join(tmpdir(), `cutfile_pack_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(workDir, { recursive: true });

  const packedAssets: PackedAssetReport[] = [];
  let totalBlobBytes = 0;

  const outFile = Cutfile.open(absOut);
  try {
    const usedRanges = computeUsedAssetRanges(outFile);
    const assetRows = outFile.db
      .prepare(`
        SELECT id FROM assets
        WHERE kind IN ('video', 'av', 'audio')
          AND blob_sha256 IS NULL
          AND (uri IS NOT NULL OR proxy_uri IS NOT NULL)
        ORDER BY id ASC
      `)
      .all() as { id: string }[];

    const pendingUpdates: Array<{
      assetId: string;
      blobSha256: string;
      metaJson: string;
    }> = [];

    for (const row of assetRows) {
      const asset = outFile.getAsset(row.id);
      if (!asset) continue;
      if (!usedRanges.has(asset.id)) continue;
      if (asset.kind === "audio" && !includeAudio) continue;

      const primaryPath = asset.uri ? resolveAssetPath(asset.uri, baseDir) : null;
      const proxyPath = asset.proxy_uri ? resolveAssetPath(asset.proxy_uri, baseDir) : null;
      const sourcePath =
        primaryPath && existsSync(primaryPath)
          ? primaryPath
          : proxyPath && existsSync(proxyPath)
            ? proxyPath
            : null;

      if (!sourcePath) {
        throw new Error(
          `Cannot pack asset '${asset.id}': source file not found at '${asset.uri ?? asset.proxy_uri}' (run relinkFilm first)`
        );
      }

      const sourceBytes = statSync(sourcePath).size;
      const usedRange = usedRanges.get(asset.id) ?? null;
      const durationSec =
        asset.duration != null
          ? RationalTime.from(asset.duration).toSeconds()
          : probeDurationSeconds(sourcePath);

      // Keep t=0 exact (zero timestamp rewriting!). Only trim unused tail beyond maxOut + 0.5s
      // if the source is both long (> 60s) and large (> 20 MB).
      const shouldTrimTail =
        sourceBytes > FULL_PACK_MAX_BYTES &&
        durationSec !== null &&
        durationSec > FULL_PACK_MAX_SECONDS &&
        usedRange !== null &&
        usedRange[1] > 0 &&
        usedRange[1] + SAFETY_HANDLE_SECONDS < durationSec;
      const trimEndSec = shouldTrimTail && usedRange ? usedRange[1] + SAFETY_HANDLE_SECONDS : null;

      let packedBytesBuf: Buffer;
      let mime: string;

      if (asset.kind === "audio") {
        mime = "audio/wav";
        const rawCandidate = sourceBytes <= SMALL_AUDIO_COPY_BYTES ? readFileSync(sourcePath) : null;
        if (rawCandidate && isRiffWav(rawCandidate)) {
          packedBytesBuf = rawCandidate;
        } else {
          const outWav = join(workDir, `${asset.id.replace(/[^a-zA-Z0-9_-]/g, "_")}.wav`);
          const args = ["-y", "-loglevel", "error", "-i", sourcePath];
          if (trimEndSec !== null) {
            args.push("-t", trimEndSec.toFixed(6));
          }
          args.push("-vn", "-c:a", "pcm_s16le", "-f", "wav", outWav);
          execFileSync("ffmpeg", args, { stdio: "pipe" });
          packedBytesBuf = readFileSync(outWav);
        }
      } else {
        mime = "video/mp4";
        const outMp4 = join(workDir, `${asset.id.replace(/[^a-zA-Z0-9_-]/g, "_")}.mp4`);
        const args = ["-y", "-loglevel", "error", "-i", sourcePath];
        if (trimEndSec !== null) {
          args.push("-t", trimEndSec.toFixed(6));
        }
        args.push(
          "-vf",
          `scale='min(${maxWidth},iw)':-2,format=yuv420p`,
          "-c:v",
          "libx264",
          "-preset",
          "fast"
        );
        if (opts.bitrate) {
          args.push("-b:v", opts.bitrate);
        } else {
          args.push("-crf", "26");
        }
        if (asset.kind === "av" && includeAudio) {
          args.push("-c:a", "aac", "-b:a", "128k");
        } else {
          args.push("-an");
        }
        args.push("-movflags", "+faststart", outMp4);
        execFileSync("ffmpeg", args, { stdio: "pipe" });
        packedBytesBuf = readFileSync(outMp4);
      }

      const blobSha256 = outFile.putBlob(packedBytesBuf, mime);
      const nextMeta: MetaObject = {
        ...asset.meta,
        unpacked_uri: asset.uri ?? asset.meta.unpacked_uri ?? null,
        packed: true,
        packed_mime: mime,
        packed_bytes: packedBytesBuf.byteLength,
      };

      pendingUpdates.push({
        assetId: asset.id,
        blobSha256,
        metaJson: JSON.stringify(nextMeta),
      });

      totalBlobBytes += packedBytesBuf.byteLength;
      packedAssets.push({
        assetId: asset.id,
        kind: asset.kind,
        sourcePath,
        sourceBytes,
        packedBytes: packedBytesBuf.byteLength,
        blobSha256,
        mime,
        usedRangeSeconds: usedRange,
      });
    }

    if (pendingUpdates.length > 0) {
      outFile.db.exec("BEGIN IMMEDIATE");
      try {
        const stmt = outFile.db.prepare(
          `UPDATE assets SET blob_sha256 = ?, meta = ? WHERE id = ?`
        );
        for (const u of pendingUpdates) {
          stmt.run(u.blobSha256, u.metaJson, u.assetId);
        }
        outFile.db.exec("COMMIT");
      } catch (err) {
        outFile.db.exec("ROLLBACK");
        throw err;
      }
    }

    // Also embed external gen/lock cached_uri files so packed .cut is 100% self-contained
    const lockRows = outFile.db
      .prepare(`
        SELECT node_id, input_hash, cached_uri, meta FROM locks
        WHERE blob_sha256 IS NULL AND cached_uri IS NOT NULL
      `)
      .all() as Array<{ node_id: string; input_hash: string; cached_uri: string; meta: string }>;

    const lockUpdates: Array<{ nodeId: string; inputHash: string; blobSha256: string; metaJson: string }> = [];
    for (const lr of lockRows) {
      const lockPath = resolveAssetPath(lr.cached_uri, baseDir);
      if (!existsSync(lockPath)) continue;
      const ext = extname(lockPath).toLowerCase();
      if ((ext === ".wav" || ext === ".mp3" || ext === ".m4a" || ext === ".aac" || ext === ".flac") && !includeAudio) {
        continue;
      }
      const raw = readFileSync(lockPath);
      let packedBuf: Buffer = raw;
      let mime = "application/octet-stream";
      if (isRiffWav(raw)) {
        mime = "audio/wav";
      } else if (ext === ".mp4" || ext === ".mov") {
        mime = "video/mp4";
      } else if (ext === ".png") {
        mime = "image/png";
      } else if (ext === ".jpg" || ext === ".jpeg") {
        mime = "image/jpeg";
      } else if (ext === ".mp3" || ext === ".m4a" || ext === ".aac" || ext === ".flac") {
        const outWav = join(workDir, `lock_${lr.node_id.replace(/[^a-zA-Z0-9_-]/g, "_")}.wav`);
        execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", lockPath, "-vn", "-c:a", "pcm_s16le", "-f", "wav", outWav], {
          stdio: "pipe",
        });
        packedBuf = readFileSync(outWav);
        mime = "audio/wav";
      }
      const lockBlobSha = outFile.putBlob(packedBuf, mime);
      const prevMeta = lr.meta ? (JSON.parse(lr.meta) as MetaObject) : {};
      const nextMeta: MetaObject = {
        ...prevMeta,
        unpacked_cached_uri: lr.cached_uri,
        packed: true,
        packed_mime: mime,
        packed_bytes: packedBuf.byteLength,
      };
      totalBlobBytes += packedBuf.byteLength;
      lockUpdates.push({
        nodeId: lr.node_id,
        inputHash: lr.input_hash,
        blobSha256: lockBlobSha,
        metaJson: JSON.stringify(nextMeta),
      });
    }

    if (lockUpdates.length > 0) {
      outFile.db.exec("BEGIN IMMEDIATE");
      try {
        const stmt = outFile.db.prepare(
          `UPDATE locks SET blob_sha256 = ?, meta = ? WHERE node_id = ? AND input_hash = ?`
        );
        for (const lu of lockUpdates) {
          stmt.run(lu.blobSha256, lu.metaJson, lu.nodeId, lu.inputHash);
        }
        outFile.db.exec("COMMIT");
      } catch (err) {
        outFile.db.exec("ROLLBACK");
        throw err;
      }
    }
  } finally {
    outFile.close();
    rmSync(workDir, { recursive: true, force: true });
  }

  const outputFileBytes = statSync(absOut).size;
  return {
    outputPath: absOut,
    packedAssets,
    totalBlobBytes,
    outputFileBytes,
  };
}

function scanSearchDirs(searchDirs: string[]): ScannedFile[] {
  const results: ScannedFile[] = [];
  const visitedDirs = new Set<string>();

  const walk = (dir: string): void => {
    const absDir = pathResolve(dir);
    if (visitedDirs.has(absDir)) return;
    visitedDirs.add(absDir);

    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(absDir, entry.name));
      } else if (entry.isFile()) {
        const fullPath = join(absDir, entry.name);
        let size = 0;
        try {
          size = statSync(fullPath).size;
        } catch {
          continue;
        }
        results.push({
          fullPath,
          baseName: entry.name,
          baseNameLower: entry.name.toLowerCase(),
          extLower: extname(entry.name).toLowerCase(),
          size,
        });
      }
    }
  };

  for (const dir of searchDirs) {
    if (dir && existsSync(dir)) {
      walk(dir);
    }
  }
  return results;
}

function computeFileSha256(filePath: string, cache: Map<string, string>): string | null {
  const cached = cache.get(filePath);
  if (cached !== undefined) return cached;
  try {
    const hash = createHash("sha256").update(readFileSync(filePath)).digest("hex");
    cache.set(filePath, hash);
    return hash;
  } catch {
    return null;
  }
}

function findRelinkMatch(
  targetUri: string,
  expectedSha256: string | null,
  expectedSize: number | null,
  candidates: ScannedFile[],
  shaCache: Map<string, string>
): { fullPath: string; matchBy: "sha256" | "filename" } | null {
  const targetBase = basename(targetUri);
  const targetBaseLower = targetBase.toLowerCase();
  const targetExtLower = extname(targetBase).toLowerCase();

  // 1. Exact sha256 match (when asset has sha256)
  if (expectedSha256) {
    const targetSha = expectedSha256.toLowerCase();
    const checked = new Set<string>();

    // Pass 1a: Candidates matching filename (case-insensitive) or known file size
    for (const cand of candidates) {
      if (cand.baseNameLower === targetBaseLower || (expectedSize !== null && cand.size === expectedSize)) {
        checked.add(cand.fullPath);
        const h = computeFileSha256(cand.fullPath, shaCache);
        if (h === targetSha) {
          return { fullPath: cand.fullPath, matchBy: "sha256" };
        }
      }
    }

    // Pass 1b: Candidates with matching extension (handles renamed files) within size cap
    for (const cand of candidates) {
      if (checked.has(cand.fullPath)) continue;
      if (cand.extLower === targetExtLower && cand.size <= MAX_HASH_SCAN_BYTES) {
        checked.add(cand.fullPath);
        const h = computeFileSha256(cand.fullPath, shaCache);
        if (h === targetSha) {
          return { fullPath: cand.fullPath, matchBy: "sha256" };
        }
      }
    }
  }

  // 2. Exact basename(uri) match (case-sensitive first, then case-insensitive fallback)
  const exactName = candidates.find((c) => c.baseName === targetBase);
  if (exactName) {
    return { fullPath: exactName.fullPath, matchBy: "filename" };
  }

  const ciName = candidates.find((c) => c.baseNameLower === targetBaseLower);
  if (ciName) {
    return { fullPath: ciName.fullPath, matchBy: "filename" };
  }

  return null;
}

/**
 * Smart Media Relinking (`relinkFilm`):
 * Scans external assets (`blob_sha256 IS NULL AND uri IS NOT NULL`) in `cutfilePath`,
 * verifies online files, and relinks missing files from `searchDirs` by exact `sha256`
 * or `basename(uri)` match inside a single `BEGIN IMMEDIATE ... COMMIT` transaction.
 */
export function relinkFilm(
  cutPath: string,
  searchDirs: string[],
  opts: RelinkOptions = {}
): RelinkResult {
  const absCut = pathResolve(cutPath);
  const baseDir = dirname(absCut);
  const dryRun = opts.dryRun ?? false;

  const online: string[] = [];
  const relinked: RelinkedAsset[] = [];
  const stillMissing: string[] = [];

  const file = Cutfile.open(absCut, { readOnly: dryRun });
  try {
    const assetRows = file.db
      .prepare(`
        SELECT id FROM assets
        WHERE blob_sha256 IS NULL AND uri IS NOT NULL
        ORDER BY id ASC
      `)
      .all() as { id: string }[];

    const assets: AssetRecord[] = [];
    let needsScan = false;

    for (const row of assetRows) {
      const asset = file.getAsset(row.id);
      if (!asset || !asset.uri) continue;
      assets.push(asset);

      const uriExists = existsSync(resolveAssetPath(asset.uri, baseDir));
      const proxyMissing = Boolean(asset.proxy_uri && !existsSync(resolveAssetPath(asset.proxy_uri, baseDir)));
      if (!uriExists || proxyMissing) {
        needsScan = true;
      }
    }

    const lockRows = file.db
      .prepare(`
        SELECT node_id, input_hash, cached_uri, sha256 FROM locks
        WHERE blob_sha256 IS NULL AND cached_uri IS NOT NULL
      `)
      .all() as Array<{ node_id: string; input_hash: string; cached_uri: string; sha256: string | null }>;

    for (const lr of lockRows) {
      if (!existsSync(resolveAssetPath(lr.cached_uri, baseDir))) {
        needsScan = true;
      }
    }

    const candidates = needsScan ? scanSearchDirs(searchDirs) : [];
    const shaCache = new Map<string, string>();
    const dbUpdates: Array<{ assetId: string; newUri: string | null; newProxyUri: string | null }> = [];
    const lockUpdates: Array<{ nodeId: string; inputHash: string; newCachedUri: string }> = [];

    for (const asset of assets) {
      const uri = asset.uri!;
      const resolvedUri = resolveAssetPath(uri, baseDir);
      const uriExists = existsSync(resolvedUri);

      let newUri: string | null = null;
      let newProxyUri: string | null = null;

      if (uriExists) {
        online.push(asset.id);
      } else {
        const expectedSize =
          typeof asset.meta.byte_length === "number"
            ? asset.meta.byte_length
            : typeof asset.meta.size === "number"
              ? asset.meta.size
              : null;

        const match = findRelinkMatch(uri, asset.sha256 ?? null, expectedSize, candidates, shaCache);
        if (match) {
          newUri = formatStoredUri(match.fullPath, baseDir);
          relinked.push({
            assetId: asset.id,
            oldUri: uri,
            newUri,
            matchBy: match.matchBy,
          });
        } else {
          stillMissing.push(asset.id);
        }
      }

      if (asset.proxy_uri && !existsSync(resolveAssetPath(asset.proxy_uri, baseDir))) {
        const proxyMatch = findRelinkMatch(asset.proxy_uri, null, null, candidates, shaCache);
        if (proxyMatch) {
          newProxyUri = formatStoredUri(proxyMatch.fullPath, baseDir);
        }
      }

      if (newUri !== null || newProxyUri !== null) {
        dbUpdates.push({ assetId: asset.id, newUri, newProxyUri });
      }
    }

    for (const lr of lockRows) {
      if (!existsSync(resolveAssetPath(lr.cached_uri, baseDir))) {
        const lockMatch = findRelinkMatch(lr.cached_uri, lr.sha256 ?? null, null, candidates, shaCache);
        if (lockMatch) {
          lockUpdates.push({
            nodeId: lr.node_id,
            inputHash: lr.input_hash,
            newCachedUri: formatStoredUri(lockMatch.fullPath, baseDir),
          });
        }
      }
    }

    if (!dryRun && (dbUpdates.length > 0 || lockUpdates.length > 0)) {
      file.db.exec("BEGIN IMMEDIATE");
      try {
        const stmtUri = file.db.prepare(`UPDATE assets SET uri = ? WHERE id = ?`);
        const stmtProxy = file.db.prepare(`UPDATE assets SET proxy_uri = ? WHERE id = ?`);
        for (const u of dbUpdates) {
          if (u.newUri !== null) stmtUri.run(u.newUri, u.assetId);
          if (u.newProxyUri !== null) stmtProxy.run(u.newProxyUri, u.assetId);
        }
        const stmtLock = file.db.prepare(
          `UPDATE locks SET cached_uri = ? WHERE node_id = ? AND input_hash = ?`
        );
        for (const lu of lockUpdates) {
          stmtLock.run(lu.newCachedUri, lu.nodeId, lu.inputHash);
        }
        file.db.exec("COMMIT");
      } catch (err) {
        file.db.exec("ROLLBACK");
        throw err;
      }
    }
  } finally {
    file.close();
  }

  return { online, relinked, stillMissing };
}
