#!/usr/bin/env node
/**
 * Cutfile (.cut) Standalone Cross-Platform Browser Inspector & Audition Server
 *
 * Zero external dependencies — built purely on Node built-ins (`node:http`, `node:sqlite`)
 * + Cutfile core (`Cutfile`, `resolveFilm`, `compileAudioInRam`).
 *
 * Usage:
 *   node --no-warnings cutfile/web-inspector/serve.ts <file.cut> [--port 4173] [--host 127.0.0.1]
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve as pathResolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { compileAudioInRam } from "../ts/compile-audio.ts";
import { compileVideo } from "../ts/compile-video.ts";
import { generateFontFaceCSS, injectFontCSSIntoHTML } from "../ts/fonts.ts";
import { RationalTime } from "../ts/rational.ts";
import { resolveFilm } from "../ts/resolve.ts";
import { Cutfile } from "../ts/store.ts";
import type { MetaObject, ResolvedNode, ResolveOptions } from "../ts/types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BROWSER_CACHE_DIR =
  process.env.CUTFILE_BROWSER_CACHE_DIR?.trim() || join(homedir(), ".cache", "cutfile-browser-cache");

const VIDEO_EXTS = new Set([".mp4", ".m4v", ".mov", ".mxf", ".mkv", ".avi", ".mts", ".m2ts", ".webm"]);
const BROWSER_SAFE_H264_PIX_FMTS = new Set(["yuv420p", "yuvj420p"]);
const BROWSER_SAFE_AUDIO_CODECS = new Set(["aac", "mp3", "opus", "vorbis", "flac"]);

const probeCompatibilityCache = new Map<string, boolean>();
const inFlightBrowserTranscodes = new Map<string, Promise<string>>();

function isBrowserPlayableVideo(fullPath: string, size: number, mtimeMs: number): boolean {
  const ext = extname(fullPath).toLowerCase();
  if (!VIDEO_EXTS.has(ext)) return true;

  const probeKey = `${fullPath}|${size}|${mtimeMs}`;
  const cached = probeCompatibilityCache.get(probeKey);
  if (cached !== undefined) return cached;

  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_type,codec_name,pix_fmt", "-of", "json", fullPath],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  if (res.status !== 0 || !res.stdout) {
    probeCompatibilityCache.set(probeKey, true);
    return true;
  }

  try {
    const parsed = JSON.parse(res.stdout) as {
      streams?: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string }>;
    };
    const streams = parsed.streams ?? [];
    const video = streams.find((s) => s.codec_type === "video");
    const audio = streams.find((s) => s.codec_type === "audio");

    let videoOk = false;
    if (!video) {
      videoOk = true;
    } else if (ext === ".mp4" || ext === ".m4v") {
      videoOk =
        video.codec_name === "h264" &&
        typeof video.pix_fmt === "string" &&
        BROWSER_SAFE_H264_PIX_FMTS.has(video.pix_fmt);
    } else if (ext === ".webm") {
      videoOk = video.codec_name === "vp8" || video.codec_name === "vp9" || video.codec_name === "av1";
    }

    const audioOk =
      !audio || (typeof audio.codec_name === "string" && BROWSER_SAFE_AUDIO_CODECS.has(audio.codec_name));

    const playable = videoOk && audioOk;
    probeCompatibilityCache.set(probeKey, playable);
    return playable;
  } catch {
    probeCompatibilityCache.set(probeKey, true);
    return true;
  }
}

function runFfmpegAsync(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-400)}`));
    });
  });
}

/**
 * Ensures a video file is playable by HTML5 `<video>` without EVER modifying the `.cut` file.
 * Browser-safe 8-bit H.264 `.mp4` / `.webm` files stream directly from the original path.
 * Camera codecs browsers reject (10-bit 4:2:2, ProRes, MXF, PCM `.mov`, etc.) are transcoded once
 * into `~/.cache/cutfile-browser-cache/` and served from there while `.cut` stays pointed at the source.
 */
async function resolveBrowserPlayablePath(fullPath: string): Promise<string> {
  const st = statSync(fullPath);
  if (isBrowserPlayableVideo(fullPath, st.size, st.mtimeMs)) {
    return fullPath;
  }

  const cacheKey = createHash("sha256")
    .update(`${fullPath}|${st.size}|${st.mtimeMs}|v1`)
    .digest("hex")
    .slice(0, 20);
  mkdirSync(BROWSER_CACHE_DIR, { recursive: true });
  const cachedPath = join(BROWSER_CACHE_DIR, `${cacheKey}.mp4`);
  if (existsSync(cachedPath)) {
    return cachedPath;
  }

  const existingJob = inFlightBrowserTranscodes.get(cacheKey);
  if (existingJob) {
    return existingJob;
  }

  const job = (async () => {
    const t0 = performance.now();
    const tmpOut = join(BROWSER_CACHE_DIR, `${cacheKey}.${process.pid}.${Date.now()}.tmp.mp4`);
    console.log(
      `[Cutfile Player] Creating transient browser cache for ${basename(fullPath)} (source .cut untouched)...`
    );

    const commonPre = ["-y", "-loglevel", "error", "-i", fullPath, "-vf", "scale='min(1920,iw)':-2,format=yuv420p"];
    const commonPost = ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", tmpOut];

    try {
      if (process.platform === "darwin") {
        try {
          await runFfmpegAsync([...commonPre, "-c:v", "h264_videotoolbox", "-b:v", "6000k", "-allow_sw", "1", ...commonPost]);
        } catch {
          await runFfmpegAsync([...commonPre, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", ...commonPost]);
        }
      } else {
        await runFfmpegAsync([...commonPre, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", ...commonPost]);
      }

      renameSync(tmpOut, cachedPath);
      console.log(
        `[Cutfile Player] Browser cache ready in ${(performance.now() - t0).toFixed(0)}ms -> ${cachedPath}`
      );
      return cachedPath;
    } catch (err) {
      rmSync(tmpOut, { force: true });
      throw err;
    } finally {
      inFlightBrowserTranscodes.delete(cacheKey);
    }
  })();

  inFlightBrowserTranscodes.set(cacheKey, job);
  return job;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseCliArgs(argv: string[]): { filePath: string; port: number; host: string } {
  let filePath = "";
  let port = 4173;
  let host = "127.0.0.1";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--port" || arg === "-p") && argv[i + 1]) {
      port = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith("--port=")) {
      port = Number.parseInt(arg.slice("--port=".length), 10);
    } else if (arg === "--host" && argv[i + 1]) {
      host = argv[++i];
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    } else if (!arg.startsWith("-") && !filePath) {
      filePath = arg;
    }
  }

  if (!filePath) {
    console.error("Usage: node --no-warnings cutfile/web-inspector/serve.ts <file.cut> [--port 4173] [--host 127.0.0.1]");
    process.exit(1);
  }
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    console.error(`Invalid port: ${port}`);
    process.exit(1);
  }

  return { filePath: pathResolve(process.cwd(), filePath), port, host };
}

function parsePairParam(values: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      let sepIdx = trimmed.indexOf(":");
      if (sepIdx < 0) sepIdx = trimmed.indexOf("=");
      if (sepIdx <= 0) continue;
      const key = trimmed.slice(0, sepIdx).trim();
      const val = trimmed.slice(sepIdx + 1).trim();
      if (key && val) out[key] = val;
    }
  }
  return out;
}

function parseResolveOptions(url: URL): ResolveOptions {
  const takeOverrides = parsePairParam(url.searchParams.getAll("take"));
  const branchOverrides = parsePairParam(url.searchParams.getAll("branch"));
  const nodeOverrides = parsePairParam(url.searchParams.getAll("node"));
  return { takeOverrides, branchOverrides, nodeOverrides };
}

function buildInspectPayload(file: Cutfile) {
  const db = file.db;
  const film = file.getFilm();
  let fileSize = 0;
  if (file.path !== ":memory:") {
    try {
      fileSize = statSync(file.path).size;
    } catch {
      fileSize = 0;
    }
  }

  // Spans + takes
  const spanRows = db.prepare(`SELECT * FROM spans ORDER BY id ASC`).all() as Record<string, unknown>[];
  const takeStmt = db.prepare(`SELECT * FROM takes WHERE span_id = ? ORDER BY id ASC`);
  const takeNodesStmt = db.prepare(
    `SELECT id, kind, layer, asset_id, op_name, params, in_num, in_den, out_num, out_den
     FROM nodes WHERE owner_kind = 'take' AND span_id = ? AND take_id = ? ORDER BY ord ASC`
  );

  const spans = spanRows.map((s) => {
    const spanId = String(s.id);
    const takeRows = takeStmt.all(spanId) as Record<string, unknown>[];
    const takes = takeRows.map((t) => {
      const takeId = String(t.id);
      const dur = new RationalTime(Number(t.duration_num), Number(t.duration_den));
      const nodes = (takeNodesStmt.all(spanId, takeId) as Record<string, unknown>[]).map((n) => ({
        id: String(n.id),
        kind: String(n.kind),
        layer: Number(n.layer ?? 0),
        asset_id: (n.asset_id as string | null) ?? null,
        op_name: (n.op_name as string | null) ?? null,
        params: parseJson<Record<string, unknown>>(n.params, {}),
      }));
      return {
        id: takeId,
        duration: dur.toTuple(),
        duration_seconds: dur.toSeconds(),
        meta: parseJson<MetaObject>(t.meta, {}),
        nodes,
      };
    });

    return {
      id: spanId,
      active_take_id: String(s.active_take_id),
      meta: parseJson<MetaObject>(s.meta, {}),
      takes,
    };
  });

  // Branch points + branches
  const bpRows = db.prepare(`SELECT * FROM branch_points ORDER BY id ASC`).all() as Record<string, unknown>[];
  const branchesStmt = db.prepare(`
    SELECT b.id, b.sequence_id, b.meta, s.meta AS sequence_meta
    FROM branches b
    LEFT JOIN sequences s ON s.id = b.sequence_id
    WHERE b.branch_point_id = ?
    ORDER BY b.id ASC
  `);
  const seqItemsStmt = db.prepare(
    `SELECT item_kind, item_id FROM sequence_items WHERE sequence_id = ? ORDER BY ord ASC`
  );

  const branch_points = bpRows.map((bp) => {
    const bpId = String(bp.id);
    const branchRows = branchesStmt.all(bpId) as Record<string, unknown>[];
    const branches = branchRows.map((b) => {
      const seqId = String(b.sequence_id);
      const items = seqItemsStmt.all(seqId) as { item_kind: string; item_id: string }[];
      return {
        id: String(b.id),
        sequence_id: seqId,
        meta: parseJson<MetaObject>(b.meta, {}),
        sequence_meta: parseJson<MetaObject>(b.sequence_meta, {}),
        items,
      };
    });

    return {
      id: bpId,
      active_branch_id: String(bp.active_branch_id),
      meta: parseJson<MetaObject>(bp.meta, {}),
      branches,
    };
  });

  // Overlay anchor specs (for displaying anchored event labels & offsets in UI)
  const overlayRows = db
    .prepare(`
      SELECT o.*,
             se.label AS start_event_label, se.kind AS start_event_kind,
             ee.label AS end_event_label, ee.kind AS end_event_kind
      FROM overlays o
      LEFT JOIN events se ON se.id = o.start_event_id
      LEFT JOIN events ee ON ee.id = o.end_event_id
      ORDER BY o.layer ASC, o.id ASC
    `)
    .all() as Record<string, unknown>[];

  const overlays_spec = overlayRows.map((o) => {
    const sOff = new RationalTime(Number(o.start_offset_num ?? 0), Number(o.start_offset_den ?? 1));
    const eOff = new RationalTime(Number(o.end_offset_num ?? 0), Number(o.end_offset_den ?? 1));
    return {
      id: String(o.id),
      layer: Number(o.layer ?? 10),
      start_ref_span_id: String(o.start_ref_span_id),
      start_event_id: (o.start_event_id as string | null) ?? null,
      start_event_label: (o.start_event_label as string | null) ?? null,
      start_event_kind: (o.start_event_kind as string | null) ?? null,
      start_edge: String(o.start_edge ?? "start"),
      start_offset: sOff.toTuple(),
      start_offset_seconds: sOff.toSeconds(),
      end_ref_span_id: (o.end_ref_span_id as string | null) ?? null,
      end_event_id: (o.end_event_id as string | null) ?? null,
      end_event_label: (o.end_event_label as string | null) ?? null,
      end_edge: (o.end_edge as string | null) ?? null,
      end_offset: eOff.toTuple(),
      end_offset_seconds: eOff.toSeconds(),
      meta: parseJson<MetaObject>(o.meta, {}),
    };
  });

  // Assets + embedded blob stats
  const assetRows = db
    .prepare(`
      SELECT a.*, b.byte_length AS blob_byte_length, b.mime AS blob_mime
      FROM assets a
      LEFT JOIN blobs b ON b.sha256 = a.blob_sha256
      ORDER BY a.id ASC
    `)
    .all() as Record<string, unknown>[];

  const assets = assetRows.map((a) => ({
    id: String(a.id),
    kind: String(a.kind),
    uri: (a.uri as string | null) ?? null,
    proxy_uri: (a.proxy_uri as string | null) ?? null,
    blob_sha256: (a.blob_sha256 as string | null) ?? null,
    blob_byte_length: a.blob_byte_length != null ? Number(a.blob_byte_length) : null,
    blob_mime: (a.blob_mime as string | null) ?? null,
    sha256: (a.sha256 as string | null) ?? null,
    engine: (a.engine as string | null) ?? null,
    width: a.width != null ? Number(a.width) : null,
    height: a.height != null ? Number(a.height) : null,
    fps: a.fps_num != null && a.fps_den != null ? [Number(a.fps_num), Number(a.fps_den)] : null,
    sample_rate: a.sample_rate != null ? Number(a.sample_rate) : null,
    channels: a.channels != null ? Number(a.channels) : null,
    color_space: (a.color_space as string | null) ?? null,
    duration:
      a.duration_num != null && a.duration_den != null
        ? [Number(a.duration_num), Number(a.duration_den)]
        : null,
    duration_seconds:
      a.duration_num != null && a.duration_den != null
        ? new RationalTime(Number(a.duration_num), Number(a.duration_den)).toSeconds()
        : null,
    start_tc: (a.start_tc as string | null) ?? null,
    meta: parseJson<MetaObject>(a.meta, {}),
  }));

  // Event counts + preview items
  const totalEventsRow = db.prepare(`SELECT COUNT(*) AS count FROM events`).get() as { count: number };
  const byKindRows = db
    .prepare(`SELECT kind, COUNT(*) AS count FROM events GROUP BY kind ORDER BY count DESC, kind ASC`)
    .all() as { kind: string; count: number }[];
  const eventSampleRows = db
    .prepare(`
      SELECT id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta
      FROM events
      ORDER BY asset_id ASC, (CAST(in_num AS REAL) / in_den) ASC
      LIMIT 100
    `)
    .all() as Record<string, unknown>[];

  const by_kind: Record<string, number> = {};
  for (const r of byKindRows) by_kind[String(r.kind)] = Number(r.count);

  const events = {
    total: Number(totalEventsRow.count),
    by_kind,
    items: eventSampleRows.map((e) => {
      const tIn = new RationalTime(Number(e.in_num), Number(e.in_den));
      const tOut = new RationalTime(Number(e.out_num), Number(e.out_den));
      return {
        id: String(e.id),
        asset_id: String(e.asset_id),
        kind: String(e.kind),
        label: String(e.label),
        in: tIn.toTuple(),
        out: tOut.toTuple(),
        in_seconds: tIn.toSeconds(),
        out_seconds: tOut.toSeconds(),
        meta: parseJson<MetaObject>(e.meta, {}),
      };
    }),
  };

  // Locks + generative reproducibility status
  const lockRows = db.prepare(`SELECT * FROM locks ORDER BY locked_at DESC`).all() as Record<string, unknown>[];
  const genNodes = db
    .prepare(`SELECT id, owner_kind, span_id, take_id, overlay_id, params FROM nodes WHERE kind = 'gen' ORDER BY id ASC`)
    .all() as Record<string, unknown>[];

  const lockedNodeIds = new Set(lockRows.map((r) => String(r.node_id)));
  const unlockedGenNodes = genNodes
    .filter((n) => !lockedNodeIds.has(String(n.id)))
    .map((n) => String(n.id));

  const locks = {
    total: lockRows.length,
    total_gen_nodes: genNodes.length,
    locked_gen_nodes: genNodes.length - unlockedGenNodes.length,
    unlocked_gen_nodes: unlockedGenNodes,
    all_gen_locked: unlockedGenNodes.length === 0,
    entries: lockRows.map((r) => ({
      node_id: String(r.node_id),
      input_hash: String(r.input_hash),
      blob_sha256: (r.blob_sha256 as string | null) ?? null,
      cached_uri: (r.cached_uri as string | null) ?? null,
      sha256: String(r.sha256),
      locked_at: String(r.locked_at),
      meta: parseJson<MetaObject>(r.meta, {}),
    })),
  };

  const blobStats = db
    .prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(byte_length), 0) AS total_bytes FROM blobs`)
    .get() as { count: number; total_bytes: number };

  return {
    file: {
      path: file.path,
      basename: basename(file.path),
      size_bytes: fileSize,
    },
    film,
    meta: film.meta,
    spans,
    branch_points,
    overlays_spec,
    assets,
    events,
    locks,
    blobs: {
      count: Number(blobStats.count),
      total_bytes: Number(blobStats.total_bytes),
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload).toString(),
    ...extraHeaders,
  });
  res.end(payload);
}

function readRequestBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const STATIC_ROUTES: Record<string, { file: string; mime: string }> = {
  "/": { file: "index.html", mime: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", mime: "text/html; charset=utf-8" },
  "/styles.css": { file: "styles.css", mime: "text/css; charset=utf-8" },
  "/player.js": { file: "player.js", mime: "application/javascript; charset=utf-8" },
  "/app.js": { file: "app.js", mime: "application/javascript; charset=utf-8" },
  "/live-player.js": { file: "live-player.js", mime: "application/javascript; charset=utf-8" },
};

const { filePath, port, host } = parseCliArgs(process.argv.slice(2));
const rxd = Cutfile.open(filePath, { readOnly: false });
rxd.db.exec("PRAGMA busy_timeout = 5000;");

const server = createServer(async (req, res) => {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${port}`}`);
  const pathname = url.pathname;

  try {
    // Static UI assets
    if (method === "GET" && Object.prototype.hasOwnProperty.call(STATIC_ROUTES, pathname)) {
      const route = STATIC_ROUTES[pathname];
      const content = readFileSync(join(__dirname, route.file));
      res.writeHead(200, {
        "Content-Type": route.mime,
        "Cache-Control": "no-cache",
        "Content-Length": content.byteLength.toString(),
      });
      res.end(content);
      return;
    }

    // GET /api/inspect
    if (method === "GET" && pathname === "/api/inspect") {
      const inspect = buildInspectPayload(rxd);
      sendJson(res, 200, inspect);
      return;
    }

    // GET /api/resolve?take=span:take&branch=bp:branch
    if (method === "GET" && pathname === "/api/resolve") {
      const t0 = performance.now();
      const opts = parseResolveOptions(url);
      const plan = resolveFilm(rxd, opts);
      const resolveMs = performance.now() - t0;
      sendJson(res, 200, plan, {
        "X-Cutfile-Resolve-Ms": resolveMs.toFixed(2),
      });
      return;
    }

    // GET /api/audio?take=span:take&branch=bp:branch
    if ((method === "GET" || method === "HEAD") && pathname === "/api/audio") {
      const opts = parseResolveOptions(url);
      const plan = resolveFilm(rxd, opts);
      const compiled = compileAudioInRam(rxd, plan);
      const wav = compiled.wavBuffer;

      const commonHeaders: Record<string, string> = {
        "Content-Type": "audio/wav",
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "X-Cutfile-Compile-Ms": compiled.ramCompileMs.toFixed(2),
        "X-Cutfile-Duration-Sec": compiled.durationSeconds.toFixed(4),
        "X-Cutfile-Sample-Rate": String(compiled.sampleRate),
        "X-Cutfile-Channels": String(compiled.channels),
      };

      const rangeHeader = req.headers.range;
      if (rangeHeader && rangeHeader.startsWith("bytes=")) {
        const [startStr, endStr] = rangeHeader.slice("bytes=".length).split("-");
        const start = startStr ? Number.parseInt(startStr, 10) : 0;
        const end = endStr ? Math.min(wav.byteLength - 1, Number.parseInt(endStr, 10)) : wav.byteLength - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= wav.byteLength) {
          res.writeHead(416, { "Content-Range": `bytes */${wav.byteLength}` });
          res.end();
          return;
        }
        const slice = wav.subarray(start, end + 1);
        res.writeHead(206, {
          ...commonHeaders,
          "Content-Range": `bytes ${start}-${end}/${wav.byteLength}`,
          "Content-Length": slice.byteLength.toString(),
        });
        res.end(method === "HEAD" ? undefined : slice);
        return;
      }

      res.writeHead(200, {
        ...commonHeaders,
        "Content-Length": wav.byteLength.toString(),
      });
      res.end(method === "HEAD" ? undefined : wav);
      return;
    }

    // GET /api/media/:assetId — zero-copy HTTP Byte-Range streaming from external file OR embedded packed blob
    if ((method === "GET" || method === "HEAD") && pathname.startsWith("/api/media/")) {
      const assetId = decodeURIComponent(pathname.slice("/api/media/".length));
      const asset = rxd.getAsset(assetId);
      if (!asset) {
        sendJson(res, 404, { error: `Media asset not found: ${assetId}` });
        return;
      }
      const chosenUri = asset.proxy_uri || asset.uri;
      const baseDir = dirname(filePath);
      const fullPath = chosenUri ? (isAbsolute(chosenUri) ? chosenUri : pathResolve(baseDir, chosenUri)) : null;

      // Fallback to embedded media blob (created by `cutfile pack`) when external file is absent
      if ((!fullPath || !existsSync(fullPath)) && asset.blob_sha256) {
        const blob = rxd.getBlob(asset.blob_sha256);
        if (blob) {
          const buf = Buffer.from(blob.data);
          const rangeHeader = req.headers.range;
          if (rangeHeader && rangeHeader.startsWith("bytes=")) {
            const [startStr, endStr] = rangeHeader.slice("bytes=".length).split("-");
            const start = startStr ? Number.parseInt(startStr, 10) : 0;
            const end = endStr ? Math.min(buf.byteLength - 1, Number.parseInt(endStr, 10)) : buf.byteLength - 1;
            const slice = buf.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Type": blob.mime || "video/mp4",
              "Accept-Ranges": "bytes",
              "Content-Range": `bytes ${start}-${end}/${buf.byteLength}`,
              "Content-Length": String(slice.byteLength),
              "Cache-Control": "no-cache",
            });
            res.end(method === "HEAD" ? undefined : slice);
            return;
          }
          res.writeHead(200, {
            "Content-Type": blob.mime || "video/mp4",
            "Accept-Ranges": "bytes",
            "Content-Length": String(buf.byteLength),
            "Cache-Control": "no-cache",
          });
          res.end(method === "HEAD" ? undefined : buf);
          return;
        }
      }

      if (!fullPath || !existsSync(fullPath)) {
        sendJson(res, 404, { error: `Media file missing on disk: ${fullPath ?? assetId}` });
        return;
      }
      const streamPath = await resolveBrowserPlayablePath(fullPath);
      const st = statSync(streamPath);
      const ext = extname(streamPath).toLowerCase();
      const contentType =
        ext === ".mp4" || ext === ".m4v"
          ? "video/mp4"
          : ext === ".mov"
            ? "video/quicktime"
            : ext === ".webm"
              ? "video/webm"
              : ext === ".wav"
                ? "audio/wav"
                : "application/octet-stream";

      const rangeHeader = req.headers.range;
      if (rangeHeader && rangeHeader.startsWith("bytes=")) {
        const [startStr, endStr] = rangeHeader.slice("bytes=".length).split("-");
        const start = startStr ? Number.parseInt(startStr, 10) : 0;
        const end = endStr ? Math.min(st.size - 1, Number.parseInt(endStr, 10)) : st.size - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= st.size) {
          res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          "Content-Type": contentType,
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${st.size}`,
          "Content-Length": String(end - start + 1),
          "Cache-Control": "no-cache",
        });
        if (method === "HEAD") {
          res.end();
        } else {
          createReadStream(streamPath, { start, end }).pipe(res);
        }
        return;
      }

      res.writeHead(200, {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Content-Length": String(st.size),
        "Cache-Control": "public, max-age=3600",
      });
      if (method === "HEAD") {
        res.end();
      } else {
        createReadStream(streamPath).pipe(res);
      }
      return;
    }

    // GET /api/blob/:sha256 — serves embedded code/HTML graphics right out of .cut
    if (method === "GET" && pathname.startsWith("/api/blob/")) {
      const sha = decodeURIComponent(pathname.slice("/api/blob/".length));
      const blob = rxd.getBlob(sha);
      if (!blob) {
        sendJson(res, 404, { error: `Blob not found: ${sha}` });
        return;
      }
      let payload: Buffer = Buffer.from(blob.data);
      if (blob.mime.startsWith("text/html")) {
        const fontCss = generateFontFaceCSS(rxd);
        if (fontCss) {
          payload = Buffer.from(injectFontCSSIntoHTML(payload.toString("utf8"), fontCss), "utf8");
        }
      }
      res.writeHead(200, {
        "Content-Type": blob.mime,
        "Content-Length": String(payload.byteLength),
        "Cache-Control": "no-store",
      });
      res.end(payload);
      return;
    }

    // GET /api/captions — real spoken words from .cut events mapped onto active timeline seconds
    if (method === "GET" && pathname === "/api/captions") {
      const opts = parseResolveOptions(url);
      const plan = resolveFilm(rxd, opts);

      const overlayByEvent = new Map<string, string>();
      const ovRows = rxd.db
        .prepare(`SELECT id, start_event_id FROM overlays WHERE start_event_id IS NOT NULL`)
        .all() as { id: string; start_event_id: string }[];
      const activeOvIds = new Set(plan.overlays.map((o) => o.overlay_id));
      for (const r of ovRows) {
        if (activeOvIds.has(r.id)) overlayByEvent.set(r.start_event_id, r.id);
      }

      const collectMedia = (nodes: ResolvedNode[], acc: ResolvedNode[] = []): ResolvedNode[] => {
        for (const n of nodes) {
          if (n.kind === "media" && n.asset_id && n.in) acc.push(n);
          if (n.inputs.length > 0) collectMedia(n.inputs, acc);
        }
        return acc;
      };

      const words: Array<{
        event_id: string;
        span_id: string;
        text: string;
        start: number;
        end: number;
        triggers_overlay: string | null;
      }> = [];

      const evStmt = rxd.db.prepare(
        `SELECT id, label, in_num, in_den, out_num, out_den FROM events WHERE asset_id = ? AND kind = 'word' ORDER BY CAST(in_num AS REAL)/in_den ASC`
      );

      for (const span of plan.spans) {
        const spanStart = RationalTime.from(span.start);
        const spanEnd = RationalTime.from(span.end);
        const mediaNodes = collectMedia(span.nodes);
        for (const mn of mediaNodes) {
          const mIn = RationalTime.from(mn.in!);
          const rate = RationalTime.from(mn.rate);
          const evs = evStmt.all(mn.asset_id!) as Record<string, unknown>[];
          for (const ev of evs) {
            const evIn = new RationalTime(Number(ev.in_num), Number(ev.in_den));
            const evOut = new RationalTime(Number(ev.out_num), Number(ev.out_den));
            const tStart = spanStart.add(evIn.sub(mIn).div(rate));
            const tEnd = spanStart.add(evOut.sub(mIn).div(rate));
            if (tEnd.lte(spanStart) || tStart.gte(spanEnd)) continue;
            const eid = String(ev.id);
            words.push({
              event_id: eid,
              span_id: span.span_id,
              text: String(ev.label),
              start: Math.max(spanStart.toSeconds(), tStart.toSeconds()),
              end: Math.min(spanEnd.toSeconds(), tEnd.toSeconds()),
              triggers_overlay: overlayByEvent.get(eid) ?? null,
            });
          }
        }
      }
      words.sort((a, b) => a.start - b.start);
      sendJson(res, 200, { words });
      return;
    }

    // POST /api/render — compile current cut to real MP4 with Chromium HTML/Canvas overlays burned in
    if (method === "POST" && pathname === "/api/render") {
      const rawBody = await readRequestBody(req);
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const takeOverrides =
        body.takeOverrides && typeof body.takeOverrides === "object" && !Array.isArray(body.takeOverrides)
          ? (body.takeOverrides as Record<string, string>)
          : {};
      const branchOverrides =
        body.branchOverrides && typeof body.branchOverrides === "object" && !Array.isArray(body.branchOverrides)
          ? (body.branchOverrides as Record<string, string>)
          : {};
      const nodeOverrides =
        body.nodeOverrides && typeof body.nodeOverrides === "object" && !Array.isArray(body.nodeOverrides)
          ? (body.nodeOverrides as Record<string, string>)
          : {};
      const profile = body.profile === "master" ? "master" : "proxy";

      const plan = resolveFilm(rxd, { takeOverrides, branchOverrides, nodeOverrides });
      const exportDir = join(tmpdir(), "cutfile-exports");
      mkdirSync(exportDir, { recursive: true });
      const outName = `${plan.film_id}_${profile}_${Date.now()}.mp4`;
      const outPath = join(exportDir, outName);

      const rendered = await compileVideo(rxd, plan, {
        outputPath: outPath,
        profile,
        codeRenderer: "auto",
      });
      sendJson(res, 200, {
        ok: true,
        filename: outName,
        url: `/api/export/${encodeURIComponent(outName)}`,
        width: rendered.width,
        height: rendered.height,
        durationSeconds: rendered.durationSeconds,
        compileMs: Math.round(rendered.totalCompileMs),
        codeRendererUsed: rendered.codeRendererUsed,
      });
      return;
    }

    // GET /api/export/:name — serve exported MP4
    if (method === "GET" && pathname.startsWith("/api/export/")) {
      const name = basename(decodeURIComponent(pathname.slice("/api/export/".length)));
      const fullPath = join(tmpdir(), "cutfile-exports", name);
      if (!existsSync(fullPath)) {
        sendJson(res, 404, { error: "Export not found" });
        return;
      }
      const st = statSync(fullPath);
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": String(st.size),
        "Content-Disposition": `inline; filename="${name}"`,
      });
      createReadStream(fullPath).pipe(res);
      return;
    }

    // POST /api/blob/update { assetId, html } — live-edit an embedded code graphic directly inside .cut
    if (method === "POST" && pathname === "/api/blob/update") {
      const rawBody = await readRequestBody(req);
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const assetId = typeof body.assetId === "string" ? body.assetId : "";
      const html = typeof body.html === "string" ? body.html : "";
      if (!assetId || !html) {
        sendJson(res, 400, { error: "Missing assetId or html" });
        return;
      }
      const existing = rxd.getAsset(assetId);
      if (!existing || existing.kind !== "code") {
        sendJson(res, 404, { error: `Code asset not found: ${assetId}` });
        return;
      }
      const newSha = rxd.putBlob(html, "text/html; charset=utf-8");
      rxd.db.prepare(`UPDATE assets SET blob_sha256 = ?, sha256 = ? WHERE id = ?`).run(newSha, newSha, assetId);
      rxd.commitRevision(`Updated code asset ${assetId} from browser`, "human");
      sendJson(res, 200, {
        ok: true,
        assetId,
        blob_sha256: newSha,
        byte_length: Buffer.byteLength(html, "utf8"),
        inspect: buildInspectPayload(rxd),
      });
      return;
    }

    // POST /api/commit { takeOverrides, branchOverrides }
    if (method === "POST" && pathname === "/api/commit") {
      const rawBody = await readRequestBody(req);
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const takeOverrides =
        body.takeOverrides && typeof body.takeOverrides === "object" && !Array.isArray(body.takeOverrides)
          ? (body.takeOverrides as Record<string, string>)
          : {};
      const branchOverrides =
        body.branchOverrides && typeof body.branchOverrides === "object" && !Array.isArray(body.branchOverrides)
          ? (body.branchOverrides as Record<string, string>)
          : {};
      const nodeOverrides =
        body.nodeOverrides && typeof body.nodeOverrides === "object" && !Array.isArray(body.nodeOverrides)
          ? (body.nodeOverrides as Record<string, string>)
          : {};

      const committedTakes: Record<string, string> = {};
      const committedBranches: Record<string, string> = {};
      const committedNodes: Record<string, string> = {};

      rxd.db.exec("BEGIN IMMEDIATE");
      try {
        for (const [spanId, takeId] of Object.entries(takeOverrides)) {
          if (typeof takeId === "string" && takeId.length > 0) {
            rxd.setActiveTake(spanId, takeId);
            committedTakes[spanId] = takeId;
          }
        }
        for (const [bpId, branchId] of Object.entries(branchOverrides)) {
          if (typeof branchId === "string" && branchId.length > 0) {
            rxd.setActiveBranch(bpId, branchId);
            committedBranches[bpId] = branchId;
          }
        }
        for (const [choiceId, takeNodeId] of Object.entries(nodeOverrides)) {
          if (typeof takeNodeId === "string" && takeNodeId.length > 0) {
            rxd.setActiveNodeTake(choiceId, takeNodeId);
            committedNodes[choiceId] = takeNodeId;
          }
        }
        rxd.db.exec("COMMIT");
      } catch (err) {
        try {
          rxd.db.exec("ROLLBACK");
        } catch {
          // ignore rollback errors
        }
        throw err;
      }

      rxd.commitRevision("Saved live edit from browser", "human");

      const inspect = buildInspectPayload(rxd);
      const plan = resolveFilm(rxd);
      sendJson(res, 200, {
        ok: true,
        committed: {
          takes: committedTakes,
          branches: committedBranches,
          nodes: committedNodes,
        },
        inspect,
        plan,
      });
      return;
    }

    // GET /api/revisions — list saved revision history
    if (method === "GET" && pathname === "/api/revisions") {
      sendJson(res, 200, { revisions: rxd.listRevisions(40) });
      return;
    }

    // POST /api/revisions/commit { message, author } — create a manual revision snapshot
    if (method === "POST" && pathname === "/api/revisions/commit") {
      const rawBody = await readRequestBody(req);
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const message =
        typeof body.message === "string" && body.message.trim().length > 0
          ? body.message.trim()
          : "Manual snapshot";
      const author =
        typeof body.author === "string" && body.author.trim().length > 0
          ? body.author.trim()
          : "human";
      const revision = rxd.commitRevision(message, author);
      sendJson(res, 200, revision);
      return;
    }

    // POST /api/revisions/checkout { id } — restore a specific revision
    if (method === "POST" && pathname === "/api/revisions/checkout") {
      const rawBody = await readRequestBody(req);
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        sendJson(res, 400, { error: "Missing revision id" });
        return;
      }
      const revision = rxd.checkoutRevision(id);
      sendJson(res, 200, {
        ok: true,
        revision,
        inspect: buildInspectPayload(rxd),
        plan: resolveFilm(rxd),
      });
      return;
    }

    // POST /api/revisions/undo — undo to the previous revision
    if (method === "POST" && pathname === "/api/revisions/undo") {
      const revision = rxd.undoRevision();
      if (!revision) {
        sendJson(res, 400, { ok: false, error: "Nothing to undo (no previous revision)" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        revision,
        inspect: buildInspectPayload(rxd),
        plan: resolveFilm(rxd),
      });
      return;
    }

    sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status =
      message.includes("not found") ||
      message.includes("does not exist") ||
      message.includes("No previous") ||
      message.includes("Nothing to undo")
        ? 400
        : 500;
    sendJson(res, status, { error: message });
  }
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[Cutfile Inspector] Received ${signal}, shutting down cleanly...`);
  server.close(() => {
    try {
      rxd.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

server.listen(port, host, () => {
  const film = rxd.getFilm();
  console.log(`[Cutfile Inspector] Serving ${basename(filePath)} (${film.id})`);
  console.log(`[Cutfile Inspector] Open http://${host}:${port}`);
});
