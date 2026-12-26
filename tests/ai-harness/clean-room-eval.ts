#!/usr/bin/env node
/**
 * Layer 1 — Clean-Room Agent Usability Eval Suite (`tests/ai-harness/clean-room-eval.ts`)
 *
 * End-to-end validation of Cutfile's public documentation, skill contract, CLI,
 * declarative JSON patch engine (`cutfile edit`), and public TS authoring/media APIs
 * across 4 realistic filmmaking scenarios with real FFmpeg-generated media.
 *
 * Zero npm dependencies. Run via:
 *   node --no-warnings tests/ai-harness/clean-room-eval.ts
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  addBeat,
  addBrollOverlay,
  addOption,
  addSwitch,
  setRetime,
  type EditPatch,
} from "../../ts/author.ts";
import { measureIntegratedLufs } from "../../ts/compile-audio.ts";
import { importWhisperWords } from "../../ts/events.ts";
import { embedLut, generateNocturnalFilmCube } from "../../ts/lut.ts";
import { Cutfile } from "../../ts/store.ts";

// ---------------------------------------------------------------------------
// Constants & Types
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = pathResolve(__dirname, "..", "..");
const CLI_BIN = join(REPO_ROOT, "bin", "cutfile.mjs");

const SUPPORTED_PATCH_OPS = new Set([
  "add_asset",
  "add_node",
  "add_beat",
  "add_sequence",
  "add_stack",
  "add_switch",
  "add_option",
  "set_active",
  "trim_node",
  "split_node",
  "set_retime",
  "add_broll",
  "add_code_overlay",
  "add_music_bed",
  "remove_node",
  "remove_overlay",
  "set_meta",
  "commit",
]);

interface CliRunResult {
  status: number;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

interface MediaProbeInfo {
  durationSec: number;
  sizeBytes: number;
  hasVideo: boolean;
  hasAudio: boolean;
  width: number;
  height: number;
  sampleRate: number;
  channels: number;
}

interface ScenarioScore {
  id: string;
  name: string;
  part: "Part A" | "Part B";
  passed: boolean;
  latencyMs: number;
  doctorStatus: string;
  renderBytes: number | null;
  details: string;
  friction: string[];
  error?: string;
}

// ---------------------------------------------------------------------------
// Core Helpers
// ---------------------------------------------------------------------------

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function runCli(
  args: string[],
  opts: { cwd?: string; input?: string } = {}
): CliRunResult {
  const t0 = performance.now();
  const res = spawnSync(process.execPath, ["--no-warnings", CLI_BIN, ...args], {
    encoding: "utf8",
    cwd: opts.cwd ?? REPO_ROOT,
    input: opts.input,
    maxBuffer: 32 * 1024 * 1024,
  });
  const elapsedMs = performance.now() - t0;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    elapsedMs,
  };
}

function mustRunCli(
  args: string[],
  label: string,
  opts: { cwd?: string; input?: string } = {}
): CliRunResult {
  const res = runCli(args, opts);
  if (res.status !== 0) {
    throw new Error(
      `${label} failed (exit ${res.status}):\nCMD: cutfile ${args.join(" ")}\nSTDOUT:\n${res.stdout.trim()}\nSTDERR:\n${res.stderr.trim()}`
    );
  }
  return res;
}

function generateSyntheticVideo(
  outPath: string,
  opts: {
    durationSec: number;
    width?: number;
    height?: number;
    fps?: number;
    pattern?: "testsrc2" | "smptebars" | "rgbtestsrc";
    freqHz?: number;
    audioVolume?: number;
  }
): void {
  const w = opts.width ?? 640;
  const h = opts.height ?? 360;
  const fps = opts.fps ?? 24;
  const pattern = opts.pattern ?? "testsrc2";
  const freqHz = opts.freqHz ?? 330;
  const audioVol = opts.audioVolume ?? 0.12;
  mkdirSync(dirname(outPath), { recursive: true });

  // Pulsed speech-like tone (400ms on / 120ms soft) so envelope-follower ducking & LUFS behave realistically
  const aexpr = `volume=${audioVol}*(0.25+0.75*gt(mod(t\\,0.52)\\,0.12)):eval=frame`;
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `${pattern}=size=${w}x${h}:rate=${fps}:duration=${opts.durationSec}`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${freqHz}:sample_rate=48000:duration=${opts.durationSec}`,
      "-af",
      `${aexpr},pan=stereo|c0=c0|c1=c0`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-shortest",
      outPath,
    ],
    { stdio: "pipe" }
  );
}

function generateSyntheticMusic(outPath: string, durationSec: number): void {
  mkdirSync(dirname(outPath), { recursive: true });
  const isWav = outPath.toLowerCase().endsWith(".wav");
  const args = [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=220:sample_rate=48000:duration=${durationSec}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=277.18:sample_rate=48000:duration=${durationSec}`,
    "-filter_complex",
    "[0:a][1:a]amix=inputs=2:duration=first,volume=0.25,pan=stereo|c0=c0|c1=c0[out]",
    "-map",
    "[out]",
    ...(isWav
      ? ["-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2"]
      : ["-c:a", "libmp3lame", "-b:a", "128k", "-ar", "48000", "-ac", "2"]),
    outPath,
  ];
  execFileSync("ffmpeg", args, { stdio: "pipe" });
}

function probeMedia(filePath: string): MediaProbeInfo {
  assert(existsSync(filePath), `Media file does not exist: ${filePath}`);
  const sizeBytes = statSync(filePath).size;
  const raw = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration,size:stream=codec_type,width,height,codec_name,sample_rate,channels",
      "-of",
      "json",
      filePath,
    ],
    { encoding: "utf8" }
  );
  const parsed = JSON.parse(raw) as {
    format?: { duration?: string; size?: string };
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      sample_rate?: string;
      channels?: number;
    }>;
  };
  const streams = parsed.streams ?? [];
  const vStream = streams.find((s) => s.codec_type === "video");
  const aStream = streams.find((s) => s.codec_type === "audio");
  return {
    durationSec: Number.parseFloat(parsed.format?.duration ?? "0") || 0,
    sizeBytes,
    hasVideo: Boolean(vStream),
    hasAudio: Boolean(aStream),
    width: vStream?.width ?? 0,
    height: vStream?.height ?? 0,
    sampleRate: Number.parseInt(aStream?.sample_rate ?? "0", 10) || 0,
    channels: aStream?.channels ?? 0,
  };
}

function readWavAndMeasureLufs(wavPath: string): {
  sampleRate: number;
  channels: number;
  durationSec: number;
  lufs: number;
  byteLength: number;
} {
  const buf = readFileSync(wavPath);
  assert(buf.byteLength > 44, `WAV file too small (${buf.byteLength} bytes): ${wavPath}`);
  assert(buf.toString("ascii", 0, 4) === "RIFF", "Invalid WAV header (missing RIFF)");
  assert(buf.toString("ascii", 8, 12) === "WAVE", "Invalid WAV header (missing WAVE)");

  let offset = 12;
  let sampleRate = 48000;
  let channels = 2;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.byteLength) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkId === "fmt ") {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (chunkId === "data") {
      dataOffset = offset + 8;
      dataSize = Math.min(chunkSize, buf.byteLength - dataOffset);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  assert(dataOffset > 0 && dataSize > 0, "WAV missing PCM data chunk");
  assert(bitsPerSample === 16, `Expected 16-bit PCM WAV, got ${bitsPerSample}-bit`);

  const sampleCount = Math.floor(dataSize / 2);
  const pcm = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    pcm[i] = buf.readInt16LE(dataOffset + i * 2) / 32768;
  }

  const frames = Math.floor(sampleCount / channels);
  const durationSec = frames / sampleRate;
  const lufs = measureIntegratedLufs(pcm, sampleRate, channels);
  return { sampleRate, channels, durationSec, lufs, byteLength: buf.byteLength };
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return "-";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function makeLowerThirdHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
  canvas { display: block; width: 100vw; height: 100vh; }
</style>
</head>
<body>
<canvas id="c"></canvas>
<script>
  const canvas = document.getElementById('c');
  const ctx = canvas.getContext('2d');
  const easeOut = (x) => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);
  window.renderFrame = function(t, duration, params) {
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.clearRect(0, 0, w, h);
    const fadeIn = easeOut(t / 0.25);
    const fadeOut = easeOut((duration - t) / 0.25);
    const alpha = Math.min(fadeIn, fadeOut);
    if (alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    const x = Math.round(w * 0.05);
    const y = Math.round(h * 0.78);
    const bw = Math.round(w * 0.46);
    const bh = Math.round(h * 0.14);
    ctx.fillStyle = 'rgba(12, 16, 26, 0.86)';
    ctx.fillRect(x, y, bw, bh);
    ctx.fillStyle = '#38BDF8';
    ctx.fillRect(x, y, 6, bh);
    ctx.fillStyle = '#93C5FD';
    ctx.font = '700 ' + Math.round(h * 0.022) + 'px sans-serif';
    ctx.fillText((params && params.kicker) || 'KEY INSIGHT', x + 20, y + Math.round(bh * 0.38));
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '800 ' + Math.round(h * 0.036) + 'px sans-serif';
    ctx.fillText((params && params.headline) || 'BREAKTHROUGH MOMENT', x + 20, y + Math.round(bh * 0.78));
    ctx.restore();
  };
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Part A — Public Docs & Skill Contract Verification
// ---------------------------------------------------------------------------

function extractCutfileCommandsFromMarkdown(
  markdown: string
): Array<{ subcommand: string; subsubcommand?: string; line: number; raw: string }> {
  const found: Array<{ subcommand: string; subsubcommand?: string; line: number; raw: string }> = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let fenceLang = "";
  let inHeredoc = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      if (!inFence) {
        inFence = true;
        fenceLang = trimmed.slice(3).trim().toLowerCase();
        inHeredoc = false;
      } else {
        inFence = false;
        fenceLang = "";
        inHeredoc = false;
      }
      continue;
    }

    if (inFence) {
      if (inHeredoc) {
        if (trimmed === "EOF") inHeredoc = false;
        continue;
      }
      if (fenceLang === "json" || fenceLang === "js" || fenceLang === "javascript") {
        continue;
      }
      if (trimmed.startsWith("#")) continue;

      // Match `cutfile <subcmd>` (excluding `cutfile-rs`, `cutfile.mjs`, `cutfile.py`, `cutfile/`)
      const m = /(?:^|[\s;|&(])cutfile\s+([a-z][a-z0-9_-]*)(?:\s+([a-z][a-z0-9_-]*))?/i.exec(trimmed);
      if (m) {
        const subcommand = m[1].toLowerCase();
        const maybeSubSub = m[2]?.toLowerCase();
        // Skip prose/path placeholders or flags
        if (!subcommand.startsWith("-")) {
          found.push({
            subcommand,
            subsubcommand: subcommand === "blender" ? maybeSubSub : undefined,
            line: i + 1,
            raw: trimmed,
          });
        }
      }
      if (trimmed.includes("<<'EOF'") || trimmed.includes('<<"EOF"') || trimmed.includes("<<EOF")) {
        inHeredoc = true;
      }
    } else {
      // Scan inline backtick code spans like `cutfile doctor <film.cut>` or `cutfile blender list|dump|render|attach`
      const spanRe = /`([^`]+)`/g;
      let sm: RegExpExecArray | null;
      while ((sm = spanRe.exec(line)) !== null) {
        const code = sm[1].trim();
        const cm = /^cutfile\s+([a-z][a-z0-9_-]*)(?:\s+([a-z0-9_| -]+))?$/i.exec(code);
        if (!cm) continue;
        const subcommand = cm[1].toLowerCase();
        if (subcommand === "blender" && cm[2]) {
          const firstArg = cm[2].trim().split(/\s+/)[0];
          if (firstArg.includes("|")) {
            for (const part of firstArg.split("|")) {
              if (/^[a-z][a-z0-9_-]*$/i.test(part)) {
                found.push({
                  subcommand: "blender",
                  subsubcommand: part.toLowerCase(),
                  line: i + 1,
                  raw: code,
                });
              }
            }
            continue;
          }
          if (/^[a-z][a-z0-9_-]*$/i.test(firstArg)) {
            found.push({
              subcommand: "blender",
              subsubcommand: firstArg.toLowerCase(),
              line: i + 1,
              raw: code,
            });
            continue;
          }
        }
        found.push({ subcommand, line: i + 1, raw: code });
      }
    }
  }

  return found;
}

function extractDocumentedJsonPatches(
  markdown: string,
  sourceLabel: string
): Array<{ source: string; line: number; kind: "fenced-json" | "heredoc-json"; raw: string }> {
  const blocks: Array<{ source: string; line: number; kind: "fenced-json" | "heredoc-json"; raw: string }> = [];
  const lines = markdown.split(/\r?\n/);

  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();

    // Case 1: ```json fenced block
    if (/^```json\b/i.test(trimmed)) {
      const startLine = i + 1;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        body.push(lines[i]);
        i++;
      }
      blocks.push({
        source: sourceLabel,
        line: startLine,
        kind: "fenced-json",
        raw: body.join("\n").trim(),
      });
      i++;
      continue;
    }

    // Case 2: `cutfile edit ... <<'EOF'` heredoc JSON inside bash blocks
    if (/cutfile\s+edit\b.*<<['"]?EOF['"]?/.test(trimmed)) {
      const startLine = i + 2;
      const body: string[] = [];
      i++;
      while (i < lines.length && lines[i].trim() !== "EOF") {
        body.push(lines[i]);
        i++;
      }
      blocks.push({
        source: sourceLabel,
        line: startLine,
        kind: "heredoc-json",
        raw: body.join("\n").trim(),
      });
      i++;
      continue;
    }

    i++;
  }

  return blocks;
}

async function runPartA1DocsCliConsistency(): Promise<ScenarioScore> {
  const t0 = performance.now();
  const friction: string[] = [];
  try {
    const helpRes = mustRunCli(["help"], "cutfile help");
    const helpCommands = new Set<string>(["help"]);
    const helpBlenderSubcommands = new Set<string>();

    for (const line of helpRes.stdout.split(/\r?\n/)) {
      const m = /^\s+(?:cutfile\s+)?([a-z][a-z0-9_-]*)(?:\s+([a-z][a-z0-9_-]*))?/i.exec(line);
      if (!m) continue;
      const cmd = m[1].toLowerCase();
      helpCommands.add(cmd);
      if (cmd === "blender" && m[2]) {
        helpBlenderSubcommands.add(m[2].toLowerCase());
      }
    }

    assert(helpCommands.size >= 15, `Expected >=15 CLI commands in help output, found ${helpCommands.size}`);

    const docFiles = [
      { rel: "README.md", abs: join(REPO_ROOT, "README.md") },
      { rel: "AGENTS.md", abs: join(REPO_ROOT, "AGENTS.md") },
      { rel: "skills/cutfile/SKILL.md", abs: join(REPO_ROOT, "skills", "cutfile", "SKILL.md") },
    ];

    let totalRefs = 0;
    const uniqueDocCommands = new Set<string>();
    const missingRefs: string[] = [];

    for (const doc of docFiles) {
      assert(existsSync(doc.abs), `Missing public doc: ${doc.rel}`);
      const content = readFileSync(doc.abs, "utf8");
      const refs = extractCutfileCommandsFromMarkdown(content);
      assert(refs.length > 0, `No cutfile CLI examples found in ${doc.rel}`);

      for (const ref of refs) {
        totalRefs++;
        uniqueDocCommands.add(ref.subcommand);

        if (!helpCommands.has(ref.subcommand)) {
          missingRefs.push(`${doc.rel}:${ref.line} -> 'cutfile ${ref.subcommand}' (not in cutfile help)`);
        } else if (ref.subcommand === "blender" && ref.subsubcommand) {
          if (!helpBlenderSubcommands.has(ref.subsubcommand)) {
            missingRefs.push(
              `${doc.rel}:${ref.line} -> 'cutfile blender ${ref.subsubcommand}' (not in cutfile help)`
            );
          }
        }
      }
    }

    assert(
      !uniqueDocCommands.has("demo"),
      "Phantom 'cutfile demo' command still appears in public documentation!"
    );
    assert(
      missingRefs.length === 0,
      `Found ${missingRefs.length} undocumented/phantom CLI reference(s):\n  - ${missingRefs.join("\n  - ")}`
    );

    // Check if any help command is undocumented across all 3 public docs (advisory UX friction note)
    const undocumentedInPublicDocs = [...helpCommands].filter(
      (c) => c !== "help" && !uniqueDocCommands.has(c)
    );
    if (undocumentedInPublicDocs.length > 0) {
      friction.push(
        `CLI subcommands present in 'cutfile help' but without example invocations in README/AGENTS/SKILL: ${undocumentedInPublicDocs.join(", ")}`
      );
    }

    return {
      id: "A1_docs_cli",
      name: "Docs-to-CLI Consistency (README/AGENTS/SKILL)",
      part: "Part A",
      passed: true,
      latencyMs: performance.now() - t0,
      doctorStatus: "N/A",
      renderBytes: null,
      details: `${totalRefs} command refs (${uniqueDocCommands.size} unique cmds) verified against ${helpCommands.size} help commands`,
      friction,
    };
  } catch (err) {
    return {
      id: "A1_docs_cli",
      name: "Docs-to-CLI Consistency (README/AGENTS/SKILL)",
      part: "Part A",
      passed: false,
      latencyMs: performance.now() - t0,
      doctorStatus: "N/A",
      renderBytes: null,
      details: "Failed",
      friction,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runPartA2DocsJsonPatches(workRoot: string): Promise<ScenarioScore> {
  const t0 = performance.now();
  const friction: string[] = [];
  const dir = join(workRoot, "part_a2_json_patches");
  mkdirSync(dir, { recursive: true });

  try {
    const docSources = [
      { rel: "AGENTS.md", abs: join(REPO_ROOT, "AGENTS.md") },
      { rel: "skills/cutfile/SKILL.md", abs: join(REPO_ROOT, "skills", "cutfile", "SKILL.md") },
    ];

    const blocks = docSources.flatMap((d) =>
      extractDocumentedJsonPatches(readFileSync(d.abs, "utf8"), d.rel)
    );
    assert(blocks.length >= 2, `Expected >=2 JSON patch blocks across AGENTS.md and SKILL.md, found ${blocks.length}`);

    // Prepare real media for executing the documented patches against a real starter .cut
    const srcVideo = join(dir, "starter_talk.mp4");
    const brollVideo = join(dir, "broll.mp4");
    const musicMp3 = join(dir, "music.mp3");
    generateSyntheticVideo(srcVideo, { durationSec: 10, pattern: "testsrc2", freqHz: 320 });
    generateSyntheticVideo(brollVideo, { durationSec: 4, pattern: "smptebars", freqHz: 440 });
    generateSyntheticMusic(musicMp3, 12);

    let executedCount = 0;
    let totalOps = 0;

    for (let idx = 0; idx < blocks.length; idx++) {
      const blk = blocks[idx];
      let parsed: EditPatch;
      try {
        parsed = JSON.parse(blk.raw) as EditPatch;
      } catch (e) {
        throw new Error(
          `Invalid JSON in ${blk.source}:${blk.line} (${blk.kind}): ${e instanceof Error ? e.message : String(e)}`
        );
      }

      // Validate EditPatch schema
      assert(
        typeof parsed === "object" && parsed !== null && Array.isArray(parsed.ops) && parsed.ops.length > 0,
        `${blk.source}:${blk.line} JSON block does not match EditPatch schema (missing non-empty ops array)`
      );
      for (let opIdx = 0; opIdx < parsed.ops.length; opIdx++) {
        const op = parsed.ops[opIdx] as { op?: unknown };
        assert(
          typeof op === "object" && op !== null && typeof op.op === "string" && SUPPORTED_PATCH_OPS.has(op.op),
          `${blk.source}:${blk.line} ops[${opIdx}] has unsupported op: ${JSON.stringify(op?.op)}`
        );
      }

      // Build a Cutfile .cut via `cutfile init` + split into b01_open/b02_body + word `"launch"` + `MUSIC_MP3` asset
      const execCutPath = join(dir, `exec_${idx}.cut`);
      mustRunCli(["init", execCutPath, srcVideo], `init exec_${idx}`);
      mustRunCli(
        ["edit", execCutPath, "-"],
        `prepare beats exec_${idx}`,
        {
          input: JSON.stringify({
            ops: [
              { op: "remove_node", nodeId: "clip_01" },
              { op: "add_beat", nodeId: "b01_open", parentId: "seq_main", assetId: "SRC_VIDEO", in: [0, 1], out: [7, 2] },
              { op: "add_beat", nodeId: "b02_body", parentId: "seq_main", assetId: "SRC_VIDEO", in: [7, 2], out: [19, 2] },
            ],
          }),
        }
      );
      let openIsSwitch = false;
      const cfExec = Cutfile.open(execCutPath);
      try {
        openIsSwitch = cfExec.getNode("b01_open")?.kind === "switch";
        importWhisperWords(cfExec, "SRC_VIDEO", {
          words: [
            { word: "Welcome", start: 0.2, end: 0.7 },
            { word: "today", start: 0.8, end: 1.3 },
            { word: "we", start: 4.0, end: 4.3 },
            { word: "prepare", start: 4.4, end: 4.9 },
            { word: "to", start: 5.0, end: 5.2 },
            { word: "launch", start: 5.5, end: 6.1 },
            { word: "the", start: 6.2, end: 6.4 },
            { word: "product", start: 6.5, end: 7.2 },
          ],
        });
        cfExec.putAsset({
          id: "MUSIC_MP3",
          kind: "audio",
          uri: musicMp3,
          sample_rate: 48000,
          channels: 2,
          duration: { num: 12, den: 1 },
          meta: {},
        });
      } finally {
        cfExec.close();
      }

      // Substitute placeholder path `/abs/path/broll.mp4` with real generated broll.mp4
      const runtimePatch = structuredClone(parsed) as EditPatch;
      let hadOptionCollision = false;
      for (const op of runtimePatch.ops) {
        if (op.op === "add_asset" && typeof op.uri === "string" && op.uri.startsWith("/abs/path/")) {
          op.uri = brollVideo;
        }
        if (op.op === "trim_node" && op.nodeId === "b01_open" && openIsSwitch && op.asNewOptionKey) {
          const cfCheck = Cutfile.open(execCutPath, { readOnly: true });
          try {
            const existingKeys = cfCheck
              .listChildren("b01_open")
              .map((c) => c.option_key ?? c.id);
            if (existingKeys.includes(op.asNewOptionKey)) {
              hadOptionCollision = true;
              op.asNewOptionKey = `${op.asNewOptionKey}_alt`;
            }
          } finally {
            cfCheck.close();
          }
        }
      }

      if (hadOptionCollision) {
        friction.push(
          `${blk.source}:${blk.line}: doc patch asNewOptionKey collided with an option pre-created by 'cutfile init' (retried with _alt suffix)`
        );
      }

      mustRunCli(["edit", execCutPath, "-", "--commit", `Doc patch ${idx + 1}`], `edit doc patch ${idx + 1}`, {
        input: JSON.stringify(runtimePatch),
      });
      const docCheck = mustRunCli(["doctor", execCutPath, "--json"], `doctor exec_${idx}`);
      const report = JSON.parse(docCheck.stdout) as { ok: boolean; summary: { errors: number } };
      assert(report.ok && report.summary.errors === 0, `doctor failed after applying ${blk.source}:${blk.line}`);

      executedCount++;
      totalOps += runtimePatch.ops.length;
    }

    return {
      id: "A2_docs_json",
      name: "Docs JSON Patch Schema & Live Execution",
      part: "Part A",
      passed: true,
      latencyMs: performance.now() - t0,
      doctorStatus: "PASS (0 errs)",
      renderBytes: null,
      details: `${executedCount} JSON patch block(s) (${totalOps} ops) parsed, validated, executed & doctor-clean`,
      friction,
    };
  } catch (err) {
    return {
      id: "A2_docs_json",
      name: "Docs JSON Patch Schema & Live Execution",
      part: "Part A",
      passed: false,
      latencyMs: performance.now() - t0,
      doctorStatus: "FAIL",
      renderBytes: null,
      details: "Failed",
      friction,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Part B — 4 End-to-End Clean-Room Editing Scenarios
// ---------------------------------------------------------------------------

/**
 * Scenario 1: Interview Teaser via `cutfile init` + `cutfile edit` JSON patch
 */
async function runScenario1InterviewTeaser(workRoot: string): Promise<ScenarioScore> {
  const t0 = performance.now();
  const friction: string[] = [];
  const dir = join(workRoot, "s1_interview_teaser");
  mkdirSync(dir, { recursive: true });

  try {
    const talkingHeadMp4 = join(dir, "interview.mp4");
    const musicMp3 = join(dir, "music_bed.mp3");
    const filmCut = join(dir, "film.cut");
    const radioWav = join(dir, "radio_norm.wav");
    const renderMp4 = join(dir, "teaser_proxy.mp4");

    generateSyntheticVideo(talkingHeadMp4, {
      durationSec: 10,
      width: 640,
      height: 360,
      fps: 24,
      pattern: "testsrc2",
      freqHz: 290,
      audioVolume: 0.14,
    });
    generateSyntheticMusic(musicMp3, 12);

    // 1. Clean full-clip film from `cutfile init` + split into opening/body beats
    mustRunCli(["init", filmCut, talkingHeadMp4], "S1 cutfile init");
    mustRunCli(["edit", filmCut, "-"], "S1 split into b01_open & b02_body", {
      input: JSON.stringify({
        ops: [
          { op: "remove_node", nodeId: "clip_01" },
          { op: "add_beat", nodeId: "b01_open", parentId: "seq_main", assetId: "SRC_VIDEO", in: [0, 1], out: [7, 2] },
          { op: "add_beat", nodeId: "b02_body", parentId: "seq_main", assetId: "SRC_VIDEO", in: [7, 2], out: [19, 2] },
        ],
      }),
    });

    // 2. Import Whisper words via public `ts/events.ts`
    let rootNodeId = "root";
    let openIsSwitch = false;
    let hasSrcAudio = false;
    const cf = Cutfile.open(filmCut);
    try {
      rootNodeId = cf.getFilm().root_node_id;
      openIsSwitch = cf.getNode("b01_open")?.kind === "switch";
      hasSrcAudio = cf.getAsset("SRC_AUDIO") !== null;
      const count = importWhisperWords(cf, "SRC_VIDEO", {
        segments: [
          {
            words: [
              { word: "Three", start: 0.2, end: 0.6 },
              { word: "years", start: 0.65, end: 1.1 },
              { word: "ago", start: 1.15, end: 1.6 },
              { word: "nobody", start: 1.7, end: 2.3 },
              { word: "believed", start: 2.35, end: 3.1 },
              { word: "Then", start: 3.7, end: 4.1 },
              { word: "came", start: 4.15, end: 4.5 },
              { word: "the", start: 4.55, end: 4.8 },
              { word: "breakthrough", start: 4.9, end: 5.5 },
              { word: "moment", start: 5.55, end: 6.1 },
              { word: "that", start: 6.2, end: 6.5 },
              { word: "changed", start: 6.6, end: 7.2 },
              { word: "everything", start: 7.3, end: 8.2 },
            ],
          },
        ],
      });
      assert(count === 13, `Expected 13 Whisper words imported, got ${count}`);
    } finally {
      cf.close();
    }

    const openAnchorId = openIsSwitch ? "b01_open" : "sw_open";

    // 3. Apply declarative Cutfile JSON patch via `cutfile edit film.cut - --commit "Assemble teaser"`
    const patch: EditPatch = {
      description: "Assemble interview teaser with cold-open switch, 2 seam endings, lower third & ducked music",
      ops: [
        // Competing cold-open option (non-destructive trim into a switch option, activated)
        {
          op: "trim_node",
          nodeId: "b01_open",
          trimEnd: [1, 1],
          asNewOptionKey: "punchy",
          switchId: "sw_open",
          activate: true,
          meta: { label: "Punchy cold open" },
        },
        // 2 competing teaser seam endings on a fresh `switch` node
        {
          op: "add_switch",
          switchId: "teaser_ending",
          parentId: rootNodeId,
          label: "Teaser Ending",
        },
        {
          op: "add_sequence",
          id: "seq_ending_punch",
          parentId: "teaser_ending",
          optionKey: "ending_punch",
          meta: { label: "Punchy Question Card" },
        },
        {
          op: "add_sequence",
          id: "seq_ending_hold",
          parentId: "teaser_ending",
          optionKey: "ending_hold",
          meta: { label: "Hold on Interviewee" },
        },
        {
          op: "set_active",
          switchId: "teaser_ending",
          optionKey: "ending_punch",
        },
        {
          op: "add_beat",
          nodeId: "b_end_punch",
          parentId: "seq_ending_punch",
          duration: [3, 2],
          card: { text: "WATCH FULL INTERVIEW", bg: "#0B1020", roomTone: true },
          meta: { act: "act3", role: "TAG" },
        },
        {
          op: "add_beat",
          nodeId: "b_end_hold",
          parentId: "seq_ending_hold",
          assetId: "SRC_VIDEO",
          ...(hasSrcAudio ? { audioAssetId: "SRC_AUDIO" } : {}),
          in: [7, 1],
          out: [19, 2],
          meta: { act: "act3", role: "BREATH" },
        },
        // Word-locked transparent HTML lower third anchored to Whisper phrase
        {
          op: "add_code_overlay",
          overlayId: "ov_lower_third",
          nodeId: "b02_body",
          phrase: "breakthrough moment",
          duration: [2, 1],
          html: makeLowerThirdHtml(),
          params: { kicker: "INTERVIEW TEASER", headline: "THE BREAKTHROUGH MOMENT" },
          layer: 20,
        },
        // Ducked music bed spanning opening switch -> b02_body
        {
          op: "add_asset",
          id: "MUSIC_BED",
          kind: "audio",
          uri: musicMp3,
          sample_rate: 48000,
          channels: 2,
          duration: [12, 1],
        },
        {
          op: "add_music_bed",
          overlayId: "ov_music_bed",
          assetId: "MUSIC_BED",
          startNodeId: openAnchorId,
          endNodeId: "b02_body",
          duck: true,
          baseDb: -12,
          duckDb: -22,
        },
      ],
    };

    const editRes = mustRunCli(["edit", filmCut, "-", "--commit", "Assemble teaser", "--json"], "S1 cutfile edit", {
      input: JSON.stringify(patch),
    });
    const editJson = JSON.parse(editRes.stdout) as { applied: number; revision?: { id: string; message: string } };
    assert(editJson.applied === patch.ops.length, `Expected ${patch.ops.length} ops applied, got ${editJson.applied}`);
    assert(editJson.revision?.message === "Assemble teaser", "Expected revision commit 'Assemble teaser'");

    // 4. Doctor audit (exit 0)
    const doctorRes = mustRunCli(["doctor", filmCut, "--json"], "S1 cutfile doctor");
    const doctorReport = JSON.parse(doctorRes.stdout) as { ok: boolean; summary: { errors: number; warnings: number } };
    assert(doctorReport.ok === true && doctorReport.summary.errors === 0, "S1 doctor reported errors");

    // 5. Tree & Diff with --set override
    const treeRes = mustRunCli(["tree", filmCut], "S1 cutfile tree");
    assert(treeRes.stdout.includes(openAnchorId), `S1 tree missing ${openAnchorId}`);
    assert(treeRes.stdout.includes("teaser_ending"), "S1 tree missing teaser_ending");
    assert(treeRes.stdout.includes("ov_lower_third"), "S1 tree missing ov_lower_third");
    assert(treeRes.stdout.includes("ov_music_bed"), "S1 tree missing ov_music_bed");

    const diffRes = mustRunCli(["diff", filmCut, "--set", "teaser_ending=ending_hold", "--json"], "S1 cutfile diff");
    const diffJson = JSON.parse(diffRes.stdout) as {
      identical: boolean;
      switches: Array<{ switch_id?: string; from_option?: string | null; to_option?: string | null }>;
      segments: unknown[];
      duration?: { delta?: { num: number; den: number } };
    };
    assert(
      diffJson.identical === false && diffJson.switches.length >= 1 && diffJson.segments.length >= 1,
      `S1 diff --set teaser_ending=ending_hold did not report expected switch/segment changes: ${diffRes.stdout.trim()}`
    );

    // 6. Audio compile with --normalize (-14 LUFS target)
    mustRunCli(["audio", filmCut, radioWav, "--normalize"], "S1 cutfile audio --normalize");
    const wavStats = readWavAndMeasureLufs(radioWav);
    assert(wavStats.durationSec > 5, `S1 radio WAV too short (${wavStats.durationSec.toFixed(2)}s)`);
    assert(
      Number.isFinite(wavStats.lufs) && Math.abs(wavStats.lufs - -14.0) <= 1.5,
      `S1 normalized WAV LUFS=${wavStats.lufs.toFixed(2)} not near target -14.0 LUFS`
    );

    // 7. Proxy MP4 render
    mustRunCli(["render", filmCut, renderMp4, "--profile", "proxy"], "S1 cutfile render --profile proxy");
    const mp4Info = probeMedia(renderMp4);
    assert(mp4Info.hasVideo && mp4Info.hasAudio, "S1 rendered MP4 missing video or audio stream");
    assert(mp4Info.sizeBytes > 10_000, `S1 rendered MP4 unexpectedly small (${mp4Info.sizeBytes} bytes)`);
    assert(mp4Info.durationSec > 5, `S1 rendered MP4 duration too short (${mp4Info.durationSec.toFixed(2)}s)`);

    return {
      id: "S1_teaser",
      name: "Scenario 1: Interview Teaser (init + edit + LUFS + render)",
      part: "Part B",
      passed: true,
      latencyMs: performance.now() - t0,
      doctorStatus: `PASS (0 errs, ${doctorReport.summary.warnings} warn)`,
      renderBytes: mp4Info.sizeBytes,
      details: `${patch.ops.length} ops applied | WAV=${wavStats.lufs.toFixed(1)} LUFS | MP4=${mp4Info.width}x${mp4Info.height} ${mp4Info.durationSec.toFixed(1)}s`,
      friction,
    };
  } catch (err) {
    return {
      id: "S1_teaser",
      name: "Scenario 1: Interview Teaser (init + edit + LUFS + render)",
      part: "Part B",
      passed: false,
      latencyMs: performance.now() - t0,
      doctorStatus: "FAIL",
      renderBytes: null,
      details: "Failed",
      friction,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Scenario 2: B-Roll + .cube LUT Switch + Retiming
 */
async function runScenario2BrollLutRetime(workRoot: string): Promise<ScenarioScore> {
  const t0 = performance.now();
  const friction: string[] = [];
  const dir = join(workRoot, "s2_broll_lut_retime");
  mkdirSync(dir, { recursive: true });

  try {
    const mainAMp4 = join(dir, "main_a.mp4");
    const mainBMp4 = join(dir, "main_b.mp4");
    const brollMp4 = join(dir, "broll_pip.mp4");
    const filmCut = join(dir, "grade.cut");
    const renderGradedMp4 = join(dir, "graded_proxy.mp4");

    generateSyntheticVideo(mainAMp4, { durationSec: 5, pattern: "testsrc2", freqHz: 260 });
    generateSyntheticVideo(mainBMp4, { durationSec: 5, pattern: "rgbtestsrc", freqHz: 350 });
    generateSyntheticVideo(brollMp4, { durationSec: 4, pattern: "smptebars", freqHz: 480 });

    // Build multi-clip edit via public `Cutfile`, `ts/author.ts`, and `ts/lut.ts`
    const cf = Cutfile.create(filmCut, {
      id: "broll_lut_retime_eval",
      root_node_id: "seq_main",
      width: 640,
      height: 360,
      fps: { num: 24, den: 1 },
      color_space: "rec709",
      sample_rate: 48000,
      channels: 2,
      target_lufs: -14.0,
      meta: { title: "B-Roll + LUT Switch + 2x Retime" },
    });

    try {
      cf.putAsset({
        id: "MAIN_A",
        kind: "av",
        uri: mainAMp4,
        width: 640,
        height: 360,
        fps: { num: 24, den: 1 },
        sample_rate: 48000,
        channels: 2,
        duration: { num: 5, den: 1 },
      });
      cf.putAsset({
        id: "MAIN_B",
        kind: "av",
        uri: mainBMp4,
        width: 640,
        height: 360,
        fps: { num: 24, den: 1 },
        sample_rate: 48000,
        channels: 2,
        duration: { num: 5, den: 1 },
      });
      cf.putAsset({
        id: "BROLL_PIP",
        kind: "video",
        uri: brollMp4,
        width: 640,
        height: 360,
        fps: { num: 24, den: 1 },
        duration: { num: 4, den: 1 },
      });

      // Embed real .cube 3D LUT via public `ts/lut.ts`
      const embeddedLut = embedLut(cf, {
        id: "LUT_NOCTURNAL",
        name: "Nocturnal Film",
        cubeText: generateNocturnalFilmCube(17),
      });
      assert(embeddedLut.size === 17, `Expected 17^3 LUT, got ${embeddedLut.size}`);

      // Multi-clip timeline
      addBeat(cf, {
        nodeId: "s01_hero",
        assetId: "MAIN_A",
        in: 0,
        out: 3,
        meta: { act: "act1", role: "HERO" },
      });
      addBeat(cf, {
        nodeId: "s02_fast",
        assetId: "MAIN_B",
        in: 0,
        out: 4,
        meta: { act: "act2", role: "SPEEDUP" },
      });

      // 2/1 retiming on s02_fast (4s source -> 2s timeline duration)
      const retimeRes = setRetime(cf, {
        nodeId: "s02_fast",
        rate: [2, 1],
      });
      assert(
        retimeRes.duration[0] === 2 && retimeRes.duration[1] === 1,
        `Expected 2/1 duration after 2x retime, got ${retimeRes.duration.join("/")}`
      );

      // B-roll PiP overlay with video.transform
      addBrollOverlay(cf, {
        overlayId: "ov_broll_pip",
        assetId: "BROLL_PIP",
        nodeId: "s01_hero",
        offset: [1, 2],
        duration: [2, 1],
        transform: { x: 0.56, y: 0.08, scale: 0.36, opacity: 0.92 },
      });

      // Unified `switch` wrapping s01_hero: ungraded vs .cube LUT
      addSwitch(cf, {
        switchId: "grade_stack",
        wrapNodeId: "s01_hero",
        wrapOptionKey: "ungraded",
        activeOption: "ungraded",
        label: "Color Grade Switch",
      });
      addOption(cf, {
        switchId: "grade_stack",
        optionKey: "lut_grade",
        node: {
          id: "n_lut_grade",
          kind: "op",
          op_name: "color.lut",
          asset_id: "LUT_NOCTURNAL",
          children: [
            {
              id: "n_lut_src",
              kind: "media",
              asset_id: "MAIN_A",
              in: { num: 0, den: 1 },
              out: { num: 3, den: 1 },
            },
          ],
        },
      });
    } finally {
      cf.close();
    }

    // Verify tree --set, diff --set, render --set, and doctor
    const treeRes = mustRunCli(["tree", filmCut, "--set", "grade_stack=lut_grade"], "S2 cutfile tree --set");
    assert(treeRes.stdout.includes("grade_stack"), "S2 tree missing grade_stack switch node");
    assert(treeRes.stdout.includes("ov_broll_pip"), "S2 tree missing ov_broll_pip overlay");

    const diffRes = mustRunCli(
      ["diff", filmCut, "--set", "grade_stack=lut_grade", "--json"],
      "S2 cutfile diff --set"
    );
    const diffJson = JSON.parse(diffRes.stdout) as {
      identical: boolean;
      switches?: unknown[];
      segments?: unknown[];
    };
    const diffText = mustRunCli(["diff", filmCut, "--set", "grade_stack=lut_grade"], "S2 cutfile diff text");
    assert(
      diffJson.identical === false &&
        ((diffJson.switches?.length ?? 0) >= 1 || JSON.stringify(diffJson).includes("lut_grade")),
      `S2 diff --set did not report LUT switch change:\n${diffText.stdout}`
    );

    // Doctor both default & graded switch override
    const docDefault = mustRunCli(["doctor", filmCut, "--json"], "S2 doctor default");
    const docGraded = mustRunCli(
      ["doctor", filmCut, "--set", "grade_stack=lut_grade", "--json"],
      "S2 doctor --set"
    );
    const repDefault = JSON.parse(docDefault.stdout) as { ok: boolean; summary: { errors: number } };
    const repGraded = JSON.parse(docGraded.stdout) as { ok: boolean; summary: { errors: number } };
    assert(repDefault.ok && repDefault.summary.errors === 0, "S2 doctor (default) failed");
    assert(repGraded.ok && repGraded.summary.errors === 0, "S2 doctor (--set) failed");

    // Render with --set grade_stack=lut_grade
    mustRunCli(
      ["render", filmCut, renderGradedMp4, "--profile", "proxy", "--set", "grade_stack=lut_grade"],
      "S2 cutfile render --set"
    );
    const mp4Info = probeMedia(renderGradedMp4);
    assert(mp4Info.hasVideo && mp4Info.hasAudio, "S2 rendered MP4 missing video/audio stream");
    // Expected total timeline duration: 3s (s01_hero) + 2s (s02_fast @ 2/1) = 5.0s
    assert(
      Math.abs(mp4Info.durationSec - 5.0) <= 0.35,
      `S2 rendered MP4 expected ~5.0s (3s + 4s@2x), got ${mp4Info.durationSec.toFixed(2)}s`
    );

    return {
      id: "S2_broll_lut",
      name: "Scenario 2: B-Roll PiP + .cube LUT Switch + 2/1 Retime",
      part: "Part B",
      passed: true,
      latencyMs: performance.now() - t0,
      doctorStatus: "PASS (0 errs)",
      renderBytes: mp4Info.sizeBytes,
      details: `17^3 LUT + PiP + 2/1 retime | diff/tree/render --set ok | MP4=${mp4Info.durationSec.toFixed(2)}s`,
      friction,
    };
  } catch (err) {
    return {
      id: "S2_broll_lut",
      name: "Scenario 2: B-Roll PiP + .cube LUT Switch + 2/1 Retime",
      part: "Part B",
      passed: false,
      latencyMs: performance.now() - t0,
      doctorStatus: "FAIL",
      renderBytes: null,
      details: "Failed",
      friction,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Scenario 3: Iterative Trim, Multi-Step Undo, Lossless Dump/Load & GC
 */
async function runScenario3RevisionsUndoDumpGc(workRoot: string): Promise<ScenarioScore> {
  const t0 = performance.now();
  const friction: string[] = [];
  const dir = join(workRoot, "s3_revisions_undo_gc");
  mkdirSync(dir, { recursive: true });

  const resolveDurationSec = (cutPath: string): number => {
    const res = mustRunCli(["resolve", cutPath], `resolve ${cutPath}`);
    const plan = JSON.parse(res.stdout) as { duration: { num: number; den: number } };
    return plan.duration.num / plan.duration.den;
  };

  try {
    const srcMp4 = join(dir, "iter_src.mp4");
    const filmCut = join(dir, "iter.cut");
    const dumpJsonPath = join(dir, "backup.json");
    const restoredCut = join(dir, "restored.cut");

    generateSyntheticVideo(srcMp4, { durationSec: 8, pattern: "testsrc2", freqHz: 310 });
    mustRunCli(["init", filmCut, srcMp4], "S3 cutfile init");

    // Pass 1 commit (rev1)
    const dur1 = resolveDurationSec(filmCut);
    mustRunCli(["commit", filmCut, "-m", "Pass 1: Initial cut"], "S3 commit rev1");

    // Pass 2 trim clip_01 by 0.5s + commit (rev2)
    mustRunCli(["edit", filmCut, "-"], "S3 trim pass 2", {
      input: JSON.stringify({
        ops: [{ op: "trim_node", nodeId: "clip_01", trimEnd: [1, 2] }],
      }),
    });
    const dur2 = resolveDurationSec(filmCut);
    assert(Math.abs(dur1 - dur2 - 0.5) < 0.02, `Expected 0.5s trim in pass 2 (dur1=${dur1}, dur2=${dur2})`);
    mustRunCli(["commit", filmCut, "-m", "Pass 2: Trim open 0.5s"], "S3 commit rev2");

    // Pass 3 trim clip_01 by another 1.0s + commit (rev3)
    mustRunCli(["edit", filmCut, "-"], "S3 trim pass 3", {
      input: JSON.stringify({
        ops: [{ op: "trim_node", nodeId: "clip_01", trimEnd: [1, 1] }],
      }),
    });
    const dur3 = resolveDurationSec(filmCut);
    assert(Math.abs(dur2 - dur3 - 1.0) < 0.02, `Expected 1.0s trim in pass 3 (dur2=${dur2}, dur3=${dur3})`);
    mustRunCli(["commit", filmCut, "-m", "Pass 3: Trim body 1.0s"], "S3 commit rev3");

    // Verify `cutfile log`
    const logRes = mustRunCli(["log", filmCut, "--json"], "S3 cutfile log --json");
    const revs = JSON.parse(logRes.stdout) as Array<{ id: string; message: string }>;
    assert(revs.length === 3, `Expected 3 revisions in log, found ${revs.length}`);
    const rev3 = revs.find((r) => r.message.includes("Pass 3"));
    const rev2 = revs.find((r) => r.message.includes("Pass 2"));
    const rev1 = revs.find((r) => r.message.includes("Pass 1"));
    assert(rev1 && rev2 && rev3, "S3 log missing one of Pass 1/2/3 revisions");

    // Persistent multi-step undo across TWO separate CLI invocations (rev3 -> rev2 -> rev1)
    const undo1 = mustRunCli(["undo", filmCut], "S3 cutfile undo #1");
    assert(undo1.stdout.includes(rev2.id), `Expected undo #1 to land on ${rev2.id}, got: ${undo1.stdout.trim()}`);
    const durAfterUndo1 = resolveDurationSec(filmCut);
    assert(
      Math.abs(durAfterUndo1 - dur2) < 0.001,
      `Duration after undo #1 (${durAfterUndo1}) did not match rev2 (${dur2})`
    );

    const undo2 = mustRunCli(["undo", filmCut], "S3 cutfile undo #2");
    assert(undo2.stdout.includes(rev1.id), `Expected undo #2 to land on ${rev1.id}, got: ${undo2.stdout.trim()}`);
    const durAfterUndo2 = resolveDurationSec(filmCut);
    assert(
      Math.abs(durAfterUndo2 - dur1) < 0.001,
      `Duration after undo #2 (${durAfterUndo2}) did not match rev1 (${dur1})`
    );

    // Checkout back to rev3
    mustRunCli(["checkout", filmCut, rev3.id], "S3 cutfile checkout rev3");
    const durAfterCheckout = resolveDurationSec(filmCut);
    assert(
      Math.abs(durAfterCheckout - dur3) < 0.001,
      `Duration after checkout rev3 (${durAfterCheckout}) did not match rev3 (${dur3})`
    );

    // Lossless dump -> load verifying `revisions` preserved
    mustRunCli(["dump", filmCut, dumpJsonPath], "S3 cutfile dump");
    const dumped = JSON.parse(readFileSync(dumpJsonPath, "utf8")) as { revisions?: unknown[] };
    assert(
      Array.isArray(dumped.revisions) && dumped.revisions.length === 3,
      `Expected 3 revisions in dump JSON, got ${dumped.revisions?.length ?? 0}`
    );

    mustRunCli(["load", dumpJsonPath, restoredCut], "S3 cutfile load");
    const restoredLog = JSON.parse(
      mustRunCli(["log", restoredCut, "--json"], "S3 restored log").stdout
    ) as Array<{ id: string }>;
    assert(restoredLog.length === 3, `Expected 3 revisions preserved in restored.cut, found ${restoredLog.length}`);
    const restoredDur = resolveDurationSec(restoredCut);
    assert(
      Math.abs(restoredDur - dur3) < 0.001,
      `Restored duration (${restoredDur}) did not match rev3 (${dur3})`
    );

    // Orphan a 64 KiB blob in restored.cut and run `cutfile gc`
    const orphanSize = 64 * 1024;
    const cfOrphan = Cutfile.open(restoredCut);
    try {
      cfOrphan.putBlob(Buffer.alloc(orphanSize, 0x5a), "application/octet-stream");
    } finally {
      cfOrphan.close();
    }

    const gcRes = mustRunCli(["gc", restoredCut, "--json"], "S3 cutfile gc --json");
    const gcReport = JSON.parse(gcRes.stdout) as {
      removedBlobs: number;
      reclaimedBlobBytes: number;
      fileBytesBefore: number;
      fileBytesAfter: number;
    };
    assert(gcReport.removedBlobs >= 1, `Expected gc to remove >=1 orphan blob, got ${gcReport.removedBlobs}`);
    assert(
      gcReport.reclaimedBlobBytes >= orphanSize,
      `Expected gc to reclaim >=${orphanSize} bytes, got ${gcReport.reclaimedBlobBytes}`
    );

    const docRes = mustRunCli(["doctor", restoredCut, "--json"], "S3 doctor restored");
    const docReport = JSON.parse(docRes.stdout) as {
      ok: boolean;
      summary: { errors: number };
      stats: { orphanedBlobs: number };
    };
    assert(docReport.ok && docReport.summary.errors === 0, "S3 doctor failed on restored.cut");
    assert(docReport.stats.orphanedBlobs === 0, `Expected 0 orphaned blobs after gc, got ${docReport.stats.orphanedBlobs}`);

    return {
      id: "S3_undo_gc",
      name: "Scenario 3: 3 Commits, 2x Undo, Checkout, Dump/Load & GC",
      part: "Part B",
      passed: true,
      latencyMs: performance.now() - t0,
      doctorStatus: "PASS (0 errs)",
      renderBytes: null,
      details: `rev3->rev2->rev1->rev3 ok | dump/load kept 3 revs | gc reclaimed ${formatBytes(gcReport.reclaimedBlobBytes)}`,
      friction,
    };
  } catch (err) {
    return {
      id: "S3_undo_gc",
      name: "Scenario 3: 3 Commits, 2x Undo, Checkout, Dump/Load & GC",
      part: "Part B",
      passed: false,
      latencyMs: performance.now() - t0,
      doctorStatus: "FAIL",
      renderBytes: null,
      details: "Failed",
      friction,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Scenario 4: Broken Media Recovery, Offline Pack & NLE Handoff
 */
async function runScenario4RelinkPackExport(workRoot: string): Promise<ScenarioScore> {
  const t0 = performance.now();
  const friction: string[] = [];
  const dir = join(workRoot, "s4_relink_pack_export");
  const origMediaDir = join(dir, "orig_media");
  const movedMediaDir = join(dir, "moved_media");
  mkdirSync(origMediaDir, { recursive: true });
  mkdirSync(movedMediaDir, { recursive: true });

  try {
    const origVideo = join(origMediaDir, "handoff_clip.mp4");
    const movedVideo = join(movedMediaDir, "handoff_clip.mp4");
    const filmCut = join(dir, "handoff.cut");
    const packedCut = join(dir, "handoff_packed.cut");
    const packedWav = join(dir, "packed_audio.wav");
    const packedMp4 = join(dir, "packed_render.mp4");
    const outOtio = join(dir, "handoff.otio");
    const outFcpxml = join(dir, "handoff.fcpxml");
    const outSrt = join(dir, "handoff.srt");

    generateSyntheticVideo(origVideo, {
      durationSec: 6,
      width: 640,
      height: 360,
      fps: 24,
      pattern: "testsrc2",
      freqHz: 340,
      audioVolume: 0.16,
    });

    // Build film directly against the AV source + Whisper transcript for SRT handoff
    const cf = Cutfile.create(filmCut, {
      id: "handoff_eval_film",
      root_node_id: "seq_main",
      width: 640,
      height: 360,
      fps: { num: 24, den: 1 },
      color_space: "rec709",
      sample_rate: 48000,
      channels: 2,
      target_lufs: -14.0,
      meta: { title: "Offline Pack & NLE Handoff" },
    });

    try {
      cf.putAsset({
        id: "SRC_AV",
        kind: "av",
        uri: origVideo,
        width: 640,
        height: 360,
        fps: { num: 24, den: 1 },
        sample_rate: 48000,
        channels: 2,
        duration: { num: 6, den: 1 },
      });
      addBeat(cf, {
        nodeId: "b01_main",
        assetId: "SRC_AV",
        in: 0,
        out: 5,
        meta: { act: "act1", role: "DELIVERY" },
      });
      importWhisperWords(cf, "SRC_AV", {
        words: [
          { word: "Cutfile", start: 0.3, end: 0.8 },
          { word: "packs", start: 0.85, end: 1.25 },
          { word: "portable", start: 1.3, end: 1.85 },
          { word: "offline", start: 1.9, end: 2.4 },
          { word: "cinema", start: 2.5, end: 3.1 },
          { word: "for", start: 3.2, end: 3.5 },
          { word: "every", start: 3.6, end: 4.1 },
          { word: "editor", start: 4.15, end: 4.7 },
        ],
      });
    } finally {
      cf.close();
    }

    // 1. Move source video to new folder -> verify `cutfile doctor` catches missing media (exit 1)
    renameSync(origVideo, movedVideo);
    rmSync(origMediaDir, { recursive: true, force: true });

    const brokenDoc = runCli(["doctor", filmCut, "--json"]);
    assert(
      brokenDoc.status === 1,
      `Expected 'cutfile doctor' to exit 1 on missing media, got exit ${brokenDoc.status}`
    );
    const brokenReport = JSON.parse(brokenDoc.stdout) as {
      ok: boolean;
      issues: Array<{ category: string; severity: string }>;
    };
    assert(
      brokenReport.ok === false &&
        brokenReport.issues.some((i) => i.category === "media_assets" && i.severity === "error"),
      "Expected doctor JSON to flag media_assets error when source moved"
    );

    // 2. Relink moved media -> verify `cutfile doctor` passes (exit 0)
    const relinkRes = mustRunCli(["relink", filmCut, movedMediaDir], "S4 cutfile relink");
    assert(
      relinkRes.stdout.includes("relinked=1") && relinkRes.stdout.includes("stillMissing=0"),
      `Unexpected relink output: ${relinkRes.stdout.trim()}`
    );

    const healthyDoc = mustRunCli(["doctor", filmCut, "--json"], "S4 doctor after relink");
    const healthyReport = JSON.parse(healthyDoc.stdout) as { ok: boolean; summary: { errors: number } };
    assert(healthyReport.ok && healthyReport.summary.errors === 0, "S4 doctor failed after relink");

    // 3. Pack into offline single-file `.cut` -> DELETE external source -> verify audio & MP4 render still work!
    mustRunCli(["pack", filmCut, packedCut], "S4 cutfile pack");
    assert(existsSync(packedCut), "S4 packed.cut was not created");

    rmSync(movedMediaDir, { recursive: true, force: true });
    assert(!existsSync(movedVideo), "External source video should have been deleted before offline render test");

    mustRunCli(["audio", packedCut, packedWav], "S4 offline packed audio");
    const packedWavStats = readWavAndMeasureLufs(packedWav);
    assert(
      packedWavStats.durationSec >= 4.5,
      `S4 offline packed WAV duration too short (${packedWavStats.durationSec.toFixed(2)}s)`
    );

    mustRunCli(["render", packedCut, packedMp4, "--profile", "proxy"], "S4 offline packed render");
    const packedMp4Info = probeMedia(packedMp4);
    assert(packedMp4Info.hasVideo && packedMp4Info.hasAudio, "S4 offline packed MP4 missing video/audio");
    assert(packedMp4Info.sizeBytes > 8_000, `S4 offline packed MP4 too small (${packedMp4Info.sizeBytes} bytes)`);

    // 4. Export to .otio, .fcpxml, and .srt and validate all three outputs
    mustRunCli(["export", packedCut, outOtio], "S4 export .otio");
    mustRunCli(["export", packedCut, outFcpxml], "S4 export .fcpxml");
    mustRunCli(["export", packedCut, outSrt], "S4 export .srt");

    // Validate OTIO JSON
    const otio = JSON.parse(readFileSync(outOtio, "utf8")) as {
      OTIO_SCHEMA?: string;
      tracks?: { children?: Array<{ kind?: string; children?: unknown[] }> };
    };
    assert(otio.OTIO_SCHEMA === "Timeline.1", `Invalid OTIO_SCHEMA: ${otio.OTIO_SCHEMA}`);
    const tracks = otio.tracks?.children ?? [];
    assert(tracks.length >= 1, "OTIO export has no tracks");
    assert(
      tracks.some((t) => (t.children?.length ?? 0) >= 1),
      "OTIO export tracks contain no clips"
    );

    // Validate FCPXML
    const fcpxml = readFileSync(outFcpxml, "utf8");
    assert(fcpxml.includes("<fcpxml"), "FCPXML missing <fcpxml root element");
    assert(fcpxml.includes("<resources>"), "FCPXML missing <resources>");
    assert(fcpxml.includes("<library>") && fcpxml.includes("<spine>"), "FCPXML missing <library>/<spine>");
    assert(fcpxml.includes("</fcpxml>"), "FCPXML missing closing </fcpxml>");

    // Validate SRT
    const srt = readFileSync(outSrt, "utf8");
    assert(/^\s*1\r?\n\d{2}:\d{2}:\d{2},\d{3}\s+-->\s+\d{2}:\d{2}:\d{2},\d{3}/m.test(srt), "SRT missing valid cue 1 timestamp");
    assert(srt.includes("Cutfile") && srt.includes("editor"), `SRT missing expected transcript words:\n${srt}`);

    return {
      id: "S4_handoff",
      name: "Scenario 4: Doctor/Relink, Offline Pack & OTIO/FCPXML/SRT",
      part: "Part B",
      passed: true,
      latencyMs: performance.now() - t0,
      doctorStatus: "FAIL(1)->PASS(0)",
      renderBytes: packedMp4Info.sizeBytes,
      details: `relink ok | offline pack WAV+MP4 ok | OTIO+FCPXML+SRT valid`,
      friction,
    };
  } catch (err) {
    return {
      id: "S4_handoff",
      name: "Scenario 4: Doctor/Relink, Offline Pack & OTIO/FCPXML/SRT",
      part: "Part B",
      passed: false,
      latencyMs: performance.now() - t0,
      doctorStatus: "FAIL",
      renderBytes: null,
      details: "Failed",
      friction,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Scorecard Printer & Main Runner
// ---------------------------------------------------------------------------

function printScorecard(scores: ScenarioScore[], totalMs: number): void {
  const passedCount = scores.filter((s) => s.passed).length;
  const failedCount = scores.length - passedCount;

  console.log("\n==========================================================================================================");
  console.log(" CUTFILE LAYER 1 — CLEAN-ROOM AGENT USABILITY EVAL SCORECARD");
  console.log("==========================================================================================================");
  console.log(
    `${"ID".padEnd(14)} | ${"Status".padEnd(6)} | ${"Latency".padStart(8)} | ${"Doctor".padEnd(22)} | ${"Render".padStart(9)} | Summary`
  );
  console.log("--------------------------------------------------------------------------------------------------------------");

  for (const s of scores) {
    const status = s.passed ? "PASS" : "FAIL";
    const lat = `${Math.round(s.latencyMs)}ms`;
    console.log(
      `${s.id.padEnd(14)} | ${status.padEnd(6)} | ${lat.padStart(8)} | ${s.doctorStatus.padEnd(22)} | ${formatBytes(s.renderBytes).padStart(9)} | ${s.details}`
    );
    if (!s.passed && s.error) {
      console.log(`  ERROR (${s.name}): ${s.error}`);
    }
  }

  console.log("----------------------------------------------------------------------------------------------------------");
  console.log(
    `TOTAL: ${passedCount}/${scores.length} PASSED (${failedCount} failed) | Wall Time: ${(totalMs / 1000).toFixed(2)}s`
  );

  const allFriction = scores.flatMap((s) => s.friction.map((f) => `[${s.id}] ${f}`));
  if (allFriction.length > 0) {
    console.log("\nUX Friction Observations (Non-Fatal):");
    for (const f of allFriction) {
      console.log(`  - ${f}`);
    }
  } else {
    console.log("\nUX Friction Observations: None");
  }
  console.log("==========================================================================================================\n");
}

async function main(): Promise<void> {
  const suiteStart = performance.now();
  const workRoot = mkdtempSync(join(tmpdir(), "cutfile-clean-room-eval-"));
  const scores: ScenarioScore[] = [];

  try {
    // Part A — Public Docs & Skill Contract Verification
    scores.push(await runPartA1DocsCliConsistency());
    scores.push(await runPartA2DocsJsonPatches(workRoot));

    // Part B — 4 End-to-End Clean-Room Editing Scenarios
    scores.push(await runScenario1InterviewTeaser(workRoot));
    scores.push(await runScenario2BrollLutRetime(workRoot));
    scores.push(await runScenario3RevisionsUndoDumpGc(workRoot));
    scores.push(await runScenario4RelinkPackExport(workRoot));
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }

  const totalMs = performance.now() - suiteStart;
  printScorecard(scores, totalMs);

  const allPassed = scores.every((s) => s.passed);
  process.exit(allPassed ? 0 : 1);
}

await main();
