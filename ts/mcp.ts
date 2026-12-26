#!/usr/bin/env node
/**
 * Cutfile (.cut) Model Context Protocol (MCP) Stdio Server.
 *
 * Zero external dependencies. Runs natively on Node.js >= 22.13 using erasable TypeScript.
 * Supports both newline-delimited JSON-RPC 2.0 (standard MCP stdio transport) and
 * Content-Length LSP-style framing automatically, replying in the detected framing.
 *
 * Usage:
 *   node --no-warnings ts/mcp.ts
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve as pathResolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { addBeat, applyEditPatch, setMeta, toRationalTime, type EditPatch, type TimeInput } from "./author.ts";
import { compileAudioInRam } from "./compile-audio.ts";
import { compileVideo } from "./compile-video.ts";
import { diagnoseCutfile, formatDoctorReport, gcCutfile } from "./doctor.ts";
import {
  detectSceneCuts,
  findPhraseEvents,
  generateBeatGrid,
  importSrtSubtitles,
  importWhisperWords,
  type PhraseMatch,
} from "./events.ts";
import { exportFilm, type ExportFormat } from "./export.ts";
import { embedFont } from "./fonts.ts";
import { diffPlans, formatFilmTree, formatPlanDiff, queryStats } from "./inspect.ts";
import { embedLut } from "./lut.ts";
import { packFilm, relinkFilm } from "./pack.ts";
import { RationalTime } from "./rational.ts";
import { resolveRequested as resolveFilm } from "./resolve.ts";
import { Cutfile } from "./store.ts";
import { addComment, resolveComment } from "./comments.ts";
import type { AssetKind, EventInterval, MetaObject, ResolveOverrides } from "./types.ts";

// ---------------------------------------------------------------------------
// Constants & Package Metadata
// ---------------------------------------------------------------------------

const __dirname = dirname(realpathSync(fileURLToPath(import.meta.url)));
const REPO_ROOT = pathResolve(__dirname, "..");

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

function readPackageVersion(): string {
  try {
    const raw = readFileSync(join(REPO_ROOT, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const SERVER_VERSION = readPackageVersion();

// ---------------------------------------------------------------------------
// MCP & JSON-RPC 2.0 Types
// ---------------------------------------------------------------------------

export type FramingMode = "ndjson" | "lsp";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpToolCallResult {
  content: McpTextContent[];
  isError?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpPromptArgument {
  name: string;
  description: string;
  required?: boolean;
}

export interface McpPromptDefinition {
  name: string;
  description: string;
  arguments: McpPromptArgument[];
}

export interface McpPromptMessage {
  role: "user" | "assistant";
  content: McpTextContent;
}

export interface McpPromptGetResult {
  description: string;
  messages: McpPromptMessage[];
}

// ---------------------------------------------------------------------------
// Argument Parsing & Validation Helpers
// ---------------------------------------------------------------------------

type ArgsRecord = Record<string, unknown>;

function isPlainObject(value: unknown): value is ArgsRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, label: string): ArgsRecord {
  if (!isPlainObject(value)) {
    throw new TypeError(`Parameter '${label}' must be an object`);
  }
  return value;
}

function requireString(args: ArgsRecord, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`Parameter '${key}' must be a non-empty string`);
  }
  return value;
}

function optionalString(args: ArgsRecord, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`Parameter '${key}' must be a string`);
  }
  return value;
}

function optionalBoolean(args: ArgsRecord, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new TypeError(`Parameter '${key}' must be a boolean`);
  }
  return value;
}

function optionalNumber(args: ArgsRecord, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`Parameter '${key}' must be a finite number`);
  }
  return value;
}

function optionalInteger(args: ArgsRecord, key: string): number | undefined {
  const value = optionalNumber(args, key);
  if (value === undefined) return undefined;
  if (!Number.isInteger(value)) {
    throw new TypeError(`Parameter '${key}' must be an integer`);
  }
  return value;
}

function optionalSwitches(args: ArgsRecord, key: string): ResolveOverrides | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) {
    throw new TypeError(`Parameter '${key}' must be an object mapping switchId to optionKey strings`);
  }
  const switches: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") {
      throw new TypeError(`Switch override '${key}.${k}' must be a string option key`);
    }
    switches[k] = v;
  }
  return { switches };
}

function optionalStringArray(args: ArgsRecord, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    throw new TypeError(`Parameter '${key}' must be an array of non-empty strings`);
  }
  return value as string[];
}

function resolveFilePath(rawPath: string): string {
  return pathResolve(process.cwd(), rawPath);
}

function ensureFileExists(filePath: string, label = "Cutfile"): string {
  const abs = resolveFilePath(filePath);
  if (!existsSync(abs)) {
    throw new Error(`${label} not found: ${abs}`);
  }
  return abs;
}

function textResult(text: string): McpToolCallResult {
  return { content: [{ type: "text", text }] };
}

function jsonResult(data: unknown): McpToolCallResult {
  return textResult(JSON.stringify(data, null, 2));
}

function errorResult(message: string): McpToolCallResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Media Probing for cutfile_create
// ---------------------------------------------------------------------------

interface ProbedMediaInfo {
  absPath: string;
  kind: AssetKind;
  width: number | null;
  height: number | null;
  fps: { num: number; den: number } | null;
  sampleRate: number | null;
  channels: number | null;
  duration: { num: number; den: number };
  durationSeconds: number;
}

function parseFrameRateRational(raw: unknown): { num: number; den: number } | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const trimmed = raw.trim();
  if (trimmed.includes("/")) {
    const [numStr, denStr] = trimmed.split("/");
    const num = Number.parseInt(numStr, 10);
    const den = Number.parseInt(denStr, 10);
    if (Number.isInteger(num) && Number.isInteger(den) && num > 0 && den > 0) {
      const reduced = new RationalTime(num, den);
      return reduced.toObject();
    }
    return null;
  }
  const parsed = Number.parseFloat(trimmed);
  if (Number.isFinite(parsed) && parsed > 0) {
    return RationalTime.fromSeconds(parsed, 1001).toObject();
  }
  return null;
}

function probeMediaFile(mediaPath: string): ProbedMediaInfo {
  const absPath = ensureFileExists(mediaPath, "Media file");

  let probeRaw: string;
  try {
    probeRaw = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels,duration",
        "-of",
        "json",
        absPath,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`ffprobe failed on '${absPath}': ${msg}`);
  }

  interface FfprobeStream {
    codec_type?: string;
    codec_name?: string;
    width?: number;
    height?: number;
    r_frame_rate?: string;
    avg_frame_rate?: string;
    sample_rate?: string | number;
    channels?: number;
    duration?: string;
  }

  interface FfprobeOutput {
    format?: { duration?: string };
    streams?: FfprobeStream[];
  }

  const probe = JSON.parse(probeRaw) as FfprobeOutput;
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const vStream = streams.find((s) => s.codec_type === "video");
  const aStream = streams.find((s) => s.codec_type === "audio");

  const ext = extname(absPath).toLowerCase();
  const isImageExt = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"]).has(ext);

  let kind: AssetKind;
  if (isImageExt) {
    kind = "image";
  } else if (vStream && aStream) {
    kind = "av";
  } else if (vStream) {
    kind = "video";
  } else if (aStream) {
    kind = "audio";
  } else {
    throw new Error(`No recognizable video or audio streams found in '${absPath}'`);
  }

  const rawDurCandidates = [probe.format?.duration, vStream?.duration, aStream?.duration];
  let durationSeconds = 0;
  for (const cand of rawDurCandidates) {
    if (typeof cand === "string" && cand.length > 0) {
      const parsed = Number.parseFloat(cand);
      if (Number.isFinite(parsed) && parsed > 0) {
        durationSeconds = parsed;
        break;
      }
    }
  }
  if (durationSeconds <= 0) {
    durationSeconds = kind === "image" ? 3 : 1;
  }

  const fps =
    parseFrameRateRational(vStream?.avg_frame_rate) ??
    parseFrameRateRational(vStream?.r_frame_rate) ??
    (kind === "video" || kind === "av" ? { num: 24000, den: 1001 } : null);

  const width = typeof vStream?.width === "number" && vStream.width > 0 ? vStream.width : null;
  const height = typeof vStream?.height === "number" && vStream.height > 0 ? vStream.height : null;

  const sampleRateNum =
    aStream?.sample_rate !== undefined ? Number.parseInt(String(aStream.sample_rate), 10) : NaN;
  const sampleRate = Number.isInteger(sampleRateNum) && sampleRateNum > 0 ? sampleRateNum : null;
  const channels = typeof aStream?.channels === "number" && aStream.channels > 0 ? aStream.channels : null;

  // Quantize duration at 48kHz audio timescale (or integer seconds) so full source length is preserved accurately without truncation
  const duration = RationalTime.fromSeconds(durationSeconds, 48000).toObject();

  return {
    absPath,
    kind,
    width,
    height,
    fps,
    sampleRate,
    channels,
    duration,
    durationSeconds,
  };
}

// ---------------------------------------------------------------------------
// Tool Definitions (20 Cutfile Tools)
// ---------------------------------------------------------------------------

const SWITCHES_SCHEMA = {
  type: "object",
  description:
    "Optional in-memory switch overrides mapping switchId to optionKey (equivalent to --set switch=option) without mutating the .cut file.",
  additionalProperties: { type: "string" },
};

export const TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: "cutfile_create",
    description:
      "Create a new Cutfile (.cut) container — either an empty film or initialized from one or more local media files probed with ffprobe (linking real full-resolution source files without truncating).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Output path for the new .cut SQLite file.",
        },
        id: {
          type: "string",
          description: "Unique film identifier (defaults to sanitized output filename).",
        },
        title: {
          type: "string",
          description: "Human-readable film title stored in film.meta.title.",
        },
        argument: {
          type: "string",
          description: "Editorial thesis / story argument stored in film.meta.argument.",
        },
        width: {
          type: "integer",
          description: "Output canvas width in pixels (defaults to first probed video width or 1920).",
        },
        height: {
          type: "integer",
          description: "Output canvas height in pixels (defaults to first probed video height or 1080).",
        },
        fps: {
          description:
            "Exact rational frame rate as [num, den], { num, den }, or number (defaults to first probed video fps or [24000, 1001]).",
        },
        colorSpace: {
          type: "string",
          description: "Output color space identifier (default: 'rec709').",
        },
        sampleRate: {
          type: "integer",
          description: "Master audio sample rate in Hz (default: 48000).",
        },
        channels: {
          type: "integer",
          description: "Master audio channel count (default: 2).",
        },
        targetLufs: {
          type: "number",
          description: "Target integrated loudness in LUFS (default: -14).",
        },
        rootNodeId: {
          type: "string",
          description: "Root sequence node ID (default: 'root').",
        },
        videoPaths: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of local video/audio/image paths to probe with ffprobe, register as real full-resolution assets, and append as sequential beats.",
        },
        overwrite: {
          type: "boolean",
          description: "If true, replace an existing .cut file at path (default: false).",
        },
        commitMessage: {
          type: "string",
          description: "Optional initial revision commit message to snapshot right after creation.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "cutfile_tree",
    description:
      "Inspect a Cutfile film as a concise ASCII Sequence/Stack/Switch tree with active/alternate options, resolved segment timings, constraint-anchored overlays, and director notes.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        switches: SWITCHES_SCHEMA,
      },
      required: ["path"],
    },
  },
  {
    name: "cutfile_info",
    description:
      "Return structural, media, blob, event, switch, overlay, lock, and revision statistics for a .cut container as JSON.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "cutfile_resolve",
    description:
      "Resolve a Cutfile film into its exact rational ResolvedPlan JSON (segments, switches, overlays, warnings) with optional in-memory switch overrides.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        switches: SWITCHES_SCHEMA,
      },
      required: ["path"],
    },
  },
  {
    name: "cutfile_diff",
    description:
      "Compute an exact rational semantic diff between two .cut files or between two switch combinations of the same .cut file without mutating disk.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the base .cut file (Plan A).",
        },
        otherPath: {
          type: "string",
          description: "Optional path to a second .cut file (Plan B). Omit to compare switch overrides within 'path'.",
        },
        switches: {
          type: "object",
          description: "Switch overrides applied to Plan B (target).",
          additionalProperties: { type: "string" },
        },
        switchesA: {
          type: "object",
          description: "Switch overrides applied to Plan A (base).",
          additionalProperties: { type: "string" },
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description: "Output format: 'text' (default) or 'json'.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "cutfile_edit",
    description:
      "Apply an atomic transactional EditPatch to a .cut file (supports add_asset, add_node, add_beat, add_sequence, add_stack, add_switch, add_option, set_active, trim_node, split_node, set_retime, add_broll, add_code_overlay, add_music_bed, remove_node, remove_overlay, set_meta, commit). Rolls back completely on any error.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file to edit.",
        },
        patch: {
          type: "object",
          description: "Declarative EditPatch object containing an ordered 'ops' array and optional 'description', 'commitMessage', 'author'.",
          properties: {
            description: { type: "string", description: "Optional description of this edit batch." },
            ops: {
              type: "array",
              items: { type: "object" },
              description: "Ordered list of typed EditPatchOp operations.",
            },
            commitMessage: { type: "string", description: "Optional commit message inside patch." },
            author: { type: "string", description: "Optional commit author inside patch." },
          },
          required: ["ops"],
        },
        commitMessage: {
          type: "string",
          description: "Optional revision commit message to snapshot automatically if the patch succeeds.",
        },
        author: {
          type: "string",
          description: "Optional revision author (default: 'agent').",
        },
      },
      required: ["path", "patch"],
    },
  },
  {
    name: "cutfile_notes_list",
    description:
      "List all director feedback notes (meta.human_signal — FIRE, KILL, ALT tags and notes) attached to nodes in a .cut file.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "cutfile_notes_set",
    description:
      "Set or clear a director feedback note (meta.human_signal with tag FIRE | KILL | ALT | null and optional note text) on a specific node.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        nodeId: {
          type: "string",
          description: "ID of the target node in the .cut file.",
        },
        tag: {
          type: ["string", "null"],
          enum: ["FIRE", "KILL", "ALT", null],
          description: "Director feedback tag ('FIRE', 'KILL', 'ALT') or null to clear meta.human_signal.",
        },
        note: {
          type: ["string", "null"],
          description: "Optional free-text director note explaining the feedback.",
        },
      },
      required: ["path", "nodeId"],
    },
  },
  {
    name: "cutfile_events_import",
    description:
      "Import indexed time-interval events into an asset (Whisper word timestamps, SRT captions, exact rational BPM beat grids, or FFmpeg scene shot cuts).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        assetId: {
          type: "string",
          description: "Existing asset ID to attach imported events to.",
        },
        mode: {
          type: "string",
          enum: ["whisper", "srt", "beats", "shots"],
          description: "Import mode: 'whisper', 'srt', 'beats', or 'shots'.",
        },
        whisperJson: {
          description: "Inline Whisper JSON object/array or JSON string (used when mode='whisper').",
        },
        whisperPath: {
          type: "string",
          description: "Path to a Whisper JSON file on disk (used when mode='whisper').",
        },
        srtText: {
          type: "string",
          description: "Inline SRT subtitle text (used when mode='srt').",
        },
        srtPath: {
          type: "string",
          description: "Path to an .srt subtitle file on disk (used when mode='srt').",
        },
        bpm: {
          type: "number",
          description: "Tempo in beats per minute > 0 (used when mode='beats').",
        },
        durationSec: {
          type: "number",
          description: "Beat grid end time in seconds >= 0 (used when mode='beats'; defaults to asset duration).",
        },
        startOffsetSec: {
          type: "number",
          description: "Starting offset of beat 1 in seconds (used when mode='beats', default: 0).",
        },
        beatsPerBar: {
          type: "integer",
          description: "Beats per musical bar/measure (used when mode='beats', default: 4).",
        },
        videoPath: {
          type: "string",
          description: "Optional video file path override for scene detection (mode='shots'; defaults to asset uri).",
        },
        threshold: {
          type: "number",
          description: "FFmpeg scene cut sensitivity threshold in [0, 1] (mode='shots', default: 0.3).",
        },
        prefix: {
          type: "string",
          description: "Optional event ID prefix (defaults to 'w', 'cap', 'beat', or 'shot').",
        },
        timescale: {
          type: "integer",
          description: "Optional rational quantization timescale for mode='whisper' (default: 48000).",
        },
      },
      required: ["path", "assetId", "mode"],
    },
  },
  {
    name: "cutfile_events_search",
    description:
      "Search indexed events in a .cut file — match multi-word spoken phrases/captions via findPhraseEvents or list filtered events by assetId and kind.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        assetId: {
          type: "string",
          description: "Asset ID whose events should be searched.",
        },
        phrase: {
          type: "string",
          description:
            "Optional spoken or caption phrase to match across consecutive events (case-insensitive, punctuation-tolerant).",
        },
        kind: {
          type: "string",
          description: "Optional event kind filter (e.g. 'word', 'caption', 'beat', 'shot').",
        },
        limit: {
          type: "integer",
          description: "Maximum number of events or phrase occurrences to return (default: 50).",
        },
      },
      required: ["path", "assetId"],
    },
  },
  {
    name: "cutfile_doctor",
    description:
      "Audit a .cut container for SQLite integrity, schema validity, resolution health, media availability/hashes, locks, HTML code overlay contract, anchor fallbacks, and orphaned blobs.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        verifyHashes: {
          type: "boolean",
          description: "If true, recompute SHA-256 of external media files that declare asset.sha256 (default: false).",
        },
        switches: SWITCHES_SCHEMA,
        format: {
          type: "string",
          enum: ["text", "json"],
          description: "Output format: 'text' (default) or 'json'.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "cutfile_gc",
    description:
      "Garbage-collect orphaned blobs and optionally prune old revisions from a .cut file, compacting with SQLite VACUUM.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        keepRevisions: {
          type: "integer",
          description: "Optional number of most-recent revisions to keep (prunes older revisions; 0 removes all).",
        },
        includeRevisionBlobs: {
          type: "boolean",
          description: "Preserve blobs referenced by retained revisions (default: true).",
        },
        dryRun: {
          type: "boolean",
          description: "If true, preview reclaimable blobs/revisions without modifying the file (default: false).",
        },
        vacuum: {
          type: "boolean",
          description: "If true, run SQLite VACUUM after deleting rows (default: true).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "cutfile_audio",
    description:
      "Compile an ultra-fast in-RAM PCM radio edit (.wav or .m4a) with fades, gains, room tone, dialogue ducking, and optional BS.1770 LUFS loudness normalization.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        outPath: {
          type: "string",
          description: "Output audio path (.wav written directly from RAM; .m4a encoded via ffmpeg).",
        },
        switches: SWITCHES_SCHEMA,
        normalizeLufs: {
          type: "boolean",
          description: "If true, normalize loudness toward film.target_lufs using BS.1770 integrated measurement (default: false).",
        },
      },
      required: ["path", "outPath"],
    },
  },
  {
    name: "cutfile_render",
    description:
      "Render a finished MP4 video from a .cut film with camera media, cards, B-roll/image overlays, color LUTs, deterministic HTML/Canvas overlays, and mixed audio.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        outPath: {
          type: "string",
          description: "Output .mp4 file path.",
        },
        profile: {
          type: "string",
          enum: ["proxy", "master"],
          description: "Render profile: 'proxy' (720p fast preview) or 'master' (full film resolution, default: 'proxy').",
        },
        switches: SWITCHES_SCHEMA,
        normalizeLufs: {
          type: "boolean",
          description: "If true, apply BS.1770 loudness normalization toward film.target_lufs (default: false).",
        },
        codeRenderer: {
          type: "string",
          enum: ["auto", "chromium", "webkit"],
          description: "HTML/Canvas overlay renderer backend (default: 'auto').",
        },
      },
      required: ["path", "outPath"],
    },
  },
  {
    name: "cutfile_export",
    description:
      "Export a resolved Cutfile timeline to OpenTimelineIO (.otio), Final Cut Pro XML (.fcpxml), or timeline-synced SubRip captions (.srt) — either writing to a file or returning content directly.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        format: {
          type: "string",
          enum: ["otio", "fcpxml", "srt"],
          description: "Target export format: 'otio', 'fcpxml', or 'srt'.",
        },
        outPath: {
          type: "string",
          description: "Optional file path to write the export to. If omitted, returns exported text directly.",
        },
        switches: SWITCHES_SCHEMA,
        useProxy: {
          type: "boolean",
          description: "Prefer proxy_uri over raw uri when exporting NLE media references (default: false).",
        },
        name: {
          type: "string",
          description: "Optional exported timeline/project name override.",
        },
      },
      required: ["path", "format"],
    },
  },
  {
    name: "cutfile_revisions",
    description:
      "Manage built-in Git-like revision history inside a .cut file: commit snapshots, leave or resolve comments pinned to the exact version being discussed, view log (includes comments), checkout a specific revision, or undo to the parent revision.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        action: {
          type: "string",
          enum: ["commit", "comment", "resolve_comment", "log", "checkout", "undo"],
          description: "Revision action to execute.",
        },
        message: {
          type: "string",
          description: "Commit message or comment text (required when action='commit' or 'comment').",
        },
        at: {
          type: "number",
          description: "Film time in seconds the comment is about (action='comment'). Omit for the whole film.",
        },
        switches: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Switch options being watched, if not the defaults (action='comment').",
        },
        author: {
          type: "string",
          description: "Author name (used when action='commit', default: 'agent').",
        },
        revId: {
          type: "string",
          description: "Revision ID to restore (action='checkout') or comment ID to resolve (action='resolve_comment').",
        },
        limit: {
          type: "integer",
          description: "Maximum number of revisions to return (used when action='log', default: 50).",
        },
      },
      required: ["path", "action"],
    },
  },
  {
    name: "cutfile_lut_embed",
    description:
      "Validate and embed a 3D .cube color LUT directly inside a .cut file's content-addressed blobs table and register it as a kind='lut' asset.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        assetId: {
          type: "string",
          description: "Asset ID to register for the embedded LUT.",
        },
        cubePath: {
          type: "string",
          description: "Path to a .cube 3D LUT file on disk.",
        },
        cubeText: {
          type: "string",
          description: "Optional inline .cube LUT text (alternative to cubePath).",
        },
        name: {
          type: "string",
          description: "Optional human-readable LUT name (defaults to filename or assetId).",
        },
      },
      required: ["path", "assetId"],
    },
  },
  {
    name: "cutfile_font_embed",
    description:
      "Embed a .woff2, .ttf, or .otf font binary directly inside a .cut file's blobs table and register it as a kind='font' asset for identical cross-OS HTML/Canvas typography.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        assetId: {
          type: "string",
          description: "Asset ID to register for the embedded font.",
        },
        fontPath: {
          type: "string",
          description: "Path to a .woff2, .ttf, or .otf font file on disk.",
        },
        family: {
          type: "string",
          description: "CSS font-family name (defaults to font filename without extension).",
        },
        weight: {
          type: ["string", "number"],
          description: "CSS font-weight (default: 400).",
        },
        style: {
          type: "string",
          description: "CSS font-style (default: 'normal').",
        },
      },
      required: ["path", "assetId", "fontPath"],
    },
  },
  {
    name: "cutfile_pack",
    description:
      "Pack a .cut file into a compact, self-contained offline .cut copy with referenced external video/audio media embedded as blobs.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the input .cut file.",
        },
        outPath: {
          type: "string",
          description: "Path for the packed output .cut file (must differ from path).",
        },
        maxWidth: {
          type: "integer",
          description: "Maximum packed video width in pixels (default: 960).",
        },
        bitrate: {
          type: "string",
          description: "Optional target video bitrate (e.g. '1200k'); defaults to CRF 26.",
        },
        includeAudio: {
          type: "boolean",
          description: "Whether to embed audio assets and audio streams (default: true).",
        },
      },
      required: ["path", "outPath"],
    },
  },
  {
    name: "cutfile_relink",
    description:
      "Scan external assets in a .cut file and relink moved or offline media by exact SHA-256 hash or filename match across one or more search directories.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the .cut file.",
        },
        searchDirs: {
          type: "array",
          items: { type: "string" },
          description: "One or more directory paths to recursively scan for missing media files.",
        },
        dryRun: {
          type: "boolean",
          description: "If true, report relink matches without modifying the .cut file (default: false).",
        },
      },
      required: ["path", "searchDirs"],
    },
  },
];

// ---------------------------------------------------------------------------
// Resource Definitions
// ---------------------------------------------------------------------------

interface InternalResourceEntry extends McpResourceDefinition {
  filePath: string;
}

const INTERNAL_RESOURCES: readonly InternalResourceEntry[] = [
  {
    uri: "cutfile://spec",
    name: "Cutfile Specification",
    description: "Complete Cutfile (.cut) container specification (SPEC.md).",
    mimeType: "text/markdown",
    filePath: join(REPO_ROOT, "SPEC.md"),
  },
  {
    uri: "cutfile://schema",
    name: "Cutfile SQLite Schema",
    description: "Canonical 8-table Cutfile SQLite schema (schema.sql).",
    mimeType: "application/sql",
    filePath: join(REPO_ROOT, "schema.sql"),
  },
  {
    uri: "cutfile://agents-guide",
    name: "Cutfile AI Agent Guide",
    description: "Authoritative guide for AI agents editing, auditing, and rendering Cutfile films (AGENTS.md).",
    mimeType: "text/markdown",
    filePath: join(REPO_ROOT, "AGENTS.md"),
  },
];

export const RESOURCE_DEFINITIONS: readonly McpResourceDefinition[] = INTERNAL_RESOURCES.map(
  ({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType })
);

// ---------------------------------------------------------------------------
// Prompt Definitions
// ---------------------------------------------------------------------------

export const PROMPT_DEFINITIONS: readonly McpPromptDefinition[] = [
  {
    name: "address_director_notes",
    description:
      "Inspect director feedback notes (meta.human_signal FIRE/KILL/ALT) on a Cutfile film and resolve them non-destructively using switches and atomic edit patches.",
    arguments: [
      {
        name: "path",
        description: "Path to the .cut film file.",
        required: true,
      },
      {
        name: "focus",
        description: "Optional specific signal tag (FIRE, KILL, ALT) or beat node ID to prioritize.",
        required: false,
      },
    ],
  },
  {
    name: "edit_film_workflow",
    description:
      "End-to-end Cutfile computational film editing workflow covering inspection, non-destructive option exploration, event-anchored overlays, health auditing, and export.",
    arguments: [
      {
        name: "path",
        description: "Path to the .cut film file.",
        required: true,
      },
      {
        name: "goal",
        description: "Optional editorial goal or creative brief for this editing pass.",
        required: false,
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Tool Handlers
// ---------------------------------------------------------------------------

function handleCutfileCreate(args: ArgsRecord): McpToolCallResult {
  const outPathRaw = requireString(args, "path");
  const absOut = resolveFilePath(outPathRaw);
  const overwrite = optionalBoolean(args, "overwrite") ?? false;

  if (existsSync(absOut) && !overwrite) {
    throw new Error(`File already exists at '${absOut}'. Pass overwrite=true to replace it.`);
  }

  const videoPaths = optionalStringArray(args, "videoPaths") ?? [];
  const probedList: ProbedMediaInfo[] = videoPaths.map((vp) => probeMediaFile(vp));
  const firstVideo = probedList.find((p) => p.width !== null && p.height !== null);
  const firstAudio = probedList.find((p) => p.sampleRate !== null);

  const defaultId =
    basename(absOut, extname(absOut))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "film";

  const id = optionalString(args, "id") ?? defaultId;
  const title = optionalString(args, "title");
  const argument = optionalString(args, "argument");
  const width = optionalInteger(args, "width") ?? firstVideo?.width ?? 1920;
  const height = optionalInteger(args, "height") ?? firstVideo?.height ?? 1080;
  const colorSpace = optionalString(args, "colorSpace") ?? "rec709";
  const sampleRate = optionalInteger(args, "sampleRate") ?? firstAudio?.sampleRate ?? 48000;
  const channels = optionalInteger(args, "channels") ?? firstAudio?.channels ?? 2;
  const targetLufs = optionalNumber(args, "targetLufs") ?? -14.0;
  const rootNodeId = optionalString(args, "rootNodeId") ?? "root";
  const commitMessage = optionalString(args, "commitMessage");

  let fps: { num: number; den: number };
  if (args.fps !== undefined && args.fps !== null) {
    fps = toRationalTime(args.fps as TimeInput, "fps").toObject();
  } else if (firstVideo?.fps) {
    fps = firstVideo.fps;
  } else {
    fps = { num: 24000, den: 1001 };
  }

  mkdirSync(dirname(absOut), { recursive: true });
  if (existsSync(absOut)) {
    rmSync(absOut, { force: true });
    rmSync(`${absOut}-wal`, { force: true });
    rmSync(`${absOut}-shm`, { force: true });
  }

  const filmMeta: MetaObject = {};
  if (title) filmMeta.title = title;
  if (argument) filmMeta.argument = argument;

  const file = Cutfile.create(absOut, {
    id,
    root_node_id: rootNodeId,
    width,
    height,
    fps,
    color_space: colorSpace,
    sample_rate: sampleRate,
    channels,
    target_lufs: targetLufs,
    meta: filmMeta,
  });

  try {
    const registeredAssets: Array<{
      id: string;
      kind: AssetKind;
      uri: string;
      duration: { num: number; den: number };
      duration_seconds: number;
    }> = [];
    const createdBeats: Array<{ nodeId: string; assetId: string; duration: [number, number] }> = [];

    for (let i = 0; i < probedList.length; i++) {
      const info = probedList[i];
      const idxStr = String(i + 1).padStart(2, "0");
      const assetId = `SRC_${idxStr}`;
      file.putAsset({
        id: assetId,
        kind: info.kind,
        uri: info.absPath,
        proxy_uri: null,
        width: info.width,
        height: info.height,
        fps: info.fps,
        sample_rate: info.sampleRate,
        channels: info.channels,
        color_space: info.kind === "video" || info.kind === "av" ? colorSpace : null,
        duration: info.duration,
        meta: { original_file: basename(info.absPath) },
      });
      registeredAssets.push({
        id: assetId,
        kind: info.kind,
        uri: info.absPath,
        duration: info.duration,
        duration_seconds: info.durationSeconds,
      });

      const beatId = `b${idxStr}`;
      const beatRes = addBeat(file, {
        nodeId: beatId,
        parentId: rootNodeId,
        assetId,
        in: [0, 1],
        out: info.duration,
        meta: { source_file: basename(info.absPath) },
      });
      createdBeats.push({ nodeId: beatRes.nodeId, assetId, duration: beatRes.duration });
    }

    const revision = commitMessage ? file.commitRevision(commitMessage, "agent") : undefined;
    const film = file.getFilm();
    const plan = resolveFilm(file);

    return jsonResult({
      path: absOut,
      film,
      assets: registeredAssets,
      beats: createdBeats,
      resolved_duration: plan.duration,
      resolved_duration_seconds: plan.duration_seconds,
      ...(revision ? { revision } : {}),
    });
  } finally {
    file.close();
  }
}

function handleCutfileTree(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const switches = optionalSwitches(args, "switches");
  const file = Cutfile.open(absPath, { readOnly: true });
  try {
    return textResult(formatFilmTree(file, switches));
  } finally {
    file.close();
  }
}

function handleCutfileInfo(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const file = Cutfile.open(absPath, { readOnly: true });
  try {
    return jsonResult(queryStats(file));
  } finally {
    file.close();
  }
}

function handleCutfileResolve(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const switches = optionalSwitches(args, "switches");
  const file = Cutfile.open(absPath, { readOnly: true });
  try {
    return jsonResult(resolveFilm(file, switches));
  } finally {
    file.close();
  }
}

function handleCutfileDiff(args: ArgsRecord): McpToolCallResult {
  const absPathA = ensureFileExists(requireString(args, "path"));
  const otherPathRaw = optionalString(args, "otherPath");
  const switchesA = optionalSwitches(args, "switchesA");
  const switchesB = optionalSwitches(args, "switches");
  const format = optionalString(args, "format") ?? "text";
  if (format !== "text" && format !== "json") {
    throw new TypeError(`Parameter 'format' must be 'text' or 'json', got '${format}'`);
  }

  const fileA = Cutfile.open(absPathA, { readOnly: true });
  const fileB = otherPathRaw ? Cutfile.open(ensureFileExists(otherPathRaw, "Second Cutfile"), { readOnly: true }) : fileA;
  try {
    const planA = resolveFilm(fileA, switchesA);
    const planB = resolveFilm(fileB, switchesB);
    const diff = diffPlans(planA, planB);
    return format === "json" ? jsonResult(diff) : textResult(formatPlanDiff(diff));
  } finally {
    fileA.close();
    if (fileB !== fileA) fileB.close();
  }
}

function handleCutfileEdit(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const rawPatch = requireObject(args.patch, "patch");
  if (!Array.isArray(rawPatch.ops)) {
    throw new TypeError("Parameter 'patch.ops' must be an array of edit operations");
  }
  const commitMessage = optionalString(args, "commitMessage");
  const author = optionalString(args, "author");

  const patch: EditPatch = {
    ...(rawPatch as unknown as EditPatch),
    ...(commitMessage !== undefined ? { commitMessage } : {}),
    ...(author !== undefined ? { author } : {}),
  };

  const file = Cutfile.open(absPath);
  try {
    const result = applyEditPatch(file, patch);
    return jsonResult(result);
  } finally {
    file.close();
  }
}

function handleCutfileNotesList(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const file = Cutfile.open(absPath, { readOnly: true });
  try {
    const nodes = file.listNodes();
    const notes: Array<{
      nodeId: string;
      kind: string;
      parentId: string | null;
      overlayId: string | null;
      optionKey: string | null;
      tag: string | null;
      note: string | null;
      human_signal: unknown;
      act?: unknown;
      role?: unknown;
    }> = [];

    for (const node of nodes) {
      const hs = node.meta?.human_signal;
      if (hs === undefined || hs === null) continue;

      let tag: string | null = null;
      let note: string | null = null;
      if (typeof hs === "string") {
        tag = hs;
      } else if (isPlainObject(hs)) {
        if (typeof hs.tag === "string") tag = hs.tag;
        if (typeof hs.note === "string") note = hs.note;
      }

      notes.push({
        nodeId: node.id,
        kind: node.kind,
        parentId: node.parent_id,
        overlayId: node.overlay_id,
        optionKey: node.option_key,
        tag,
        note,
        human_signal: hs,
        ...(node.meta.act !== undefined ? { act: node.meta.act } : {}),
        ...(node.meta.role !== undefined ? { role: node.meta.role } : {}),
      });
    }

    return jsonResult({
      path: absPath,
      count: notes.length,
      notes,
    });
  } finally {
    file.close();
  }
}

const VALID_SIGNAL_TAGS = new Set(["FIRE", "KILL", "ALT"]);

function handleCutfileNotesSet(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const nodeId = requireString(args, "nodeId");

  const hasTag = Object.prototype.hasOwnProperty.call(args, "tag");
  const rawTag = args.tag;
  const hasNote = Object.prototype.hasOwnProperty.call(args, "note");
  const rawNote = args.note;

  if (hasTag && rawTag !== null && rawTag !== undefined) {
    if (typeof rawTag !== "string" || !VALID_SIGNAL_TAGS.has(rawTag)) {
      throw new TypeError(`Parameter 'tag' must be 'FIRE', 'KILL', 'ALT', or null`);
    }
  }
  if (hasNote && rawNote !== null && rawNote !== undefined && typeof rawNote !== "string") {
    throw new TypeError("Parameter 'note' must be a string or null");
  }

  const file = Cutfile.open(absPath);
  try {
    const node = file.getNode(nodeId);
    if (!node) {
      throw new Error(`Node '${nodeId}' does not exist in '${absPath}'`);
    }

    const shouldClear = rawTag === null || (!hasTag && rawNote === null);
    if (shouldClear) {
      const nextMeta: MetaObject = { ...node.meta };
      delete nextMeta.human_signal;
      setMeta(file, { target: "node", id: nodeId, meta: nextMeta, merge: false });
      return jsonResult({
        path: absPath,
        nodeId,
        cleared: true,
        human_signal: null,
      });
    }

    const existingSignal = isPlainObject(node.meta.human_signal) ? node.meta.human_signal : {};
    const nextSignal: Record<string, unknown> = { ...existingSignal };

    if (typeof rawTag === "string") {
      nextSignal.tag = rawTag;
    }
    if (rawNote === null) {
      delete nextSignal.note;
    } else if (typeof rawNote === "string") {
      nextSignal.note = rawNote;
    }

    if (nextSignal.tag === undefined && nextSignal.note === undefined) {
      throw new TypeError("Provide at least 'tag' ('FIRE' | 'KILL' | 'ALT' | null) or 'note'");
    }

    setMeta(file, {
      target: "node",
      id: nodeId,
      meta: { human_signal: nextSignal },
      merge: true,
    });

    return jsonResult({
      path: absPath,
      nodeId,
      cleared: false,
      human_signal: nextSignal,
    });
  } finally {
    file.close();
  }
}

function handleCutfileEventsImport(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const assetId = requireString(args, "assetId");
  const mode = requireString(args, "mode");
  const prefix = optionalString(args, "prefix");

  const file = Cutfile.open(absPath);
  try {
    const asset = file.getAsset(assetId);
    if (!asset) {
      throw new Error(`Asset '${assetId}' does not exist in '${absPath}'`);
    }

    let imported = 0;

    if (mode === "whisper") {
      const whisperPath = optionalString(args, "whisperPath");
      const timescale = optionalInteger(args, "timescale");
      let payload: unknown = args.whisperJson;
      if (payload === undefined && whisperPath !== undefined) {
        payload = readFileSync(ensureFileExists(whisperPath, "Whisper JSON file"), "utf8");
      }
      if (payload === undefined) {
        throw new TypeError("mode='whisper' requires either 'whisperJson' or 'whisperPath'");
      }
      imported = importWhisperWords(file, assetId, payload, {
        ...(prefix !== undefined ? { prefix } : {}),
        ...(timescale !== undefined ? { timescale } : {}),
      });
    } else if (mode === "srt") {
      const srtText = optionalString(args, "srtText");
      const srtPath = optionalString(args, "srtPath");
      let text: string;
      if (srtText !== undefined) {
        text = srtText;
      } else if (srtPath !== undefined) {
        text = readFileSync(ensureFileExists(srtPath, "SRT file"), "utf8");
      } else {
        throw new TypeError("mode='srt' requires either 'srtText' or 'srtPath'");
      }
      imported = importSrtSubtitles(file, assetId, text, {
        ...(prefix !== undefined ? { prefix } : {}),
      });
    } else if (mode === "beats") {
      const bpm = optionalNumber(args, "bpm");
      if (bpm === undefined || bpm <= 0) {
        throw new TypeError("mode='beats' requires a positive 'bpm' number");
      }
      const durationSecArg = optionalNumber(args, "durationSec");
      const durationSec =
        durationSecArg !== undefined
          ? durationSecArg
          : asset.duration
            ? RationalTime.from(asset.duration).toSeconds()
            : undefined;
      if (durationSec === undefined) {
        throw new TypeError("mode='beats' requires 'durationSec' when asset has no duration");
      }
      const startOffsetSec = optionalNumber(args, "startOffsetSec");
      const beatsPerBar = optionalInteger(args, "beatsPerBar");
      imported = generateBeatGrid(file, assetId, {
        bpm,
        durationSec,
        ...(startOffsetSec !== undefined ? { startOffsetSec } : {}),
        ...(beatsPerBar !== undefined ? { beatsPerBar } : {}),
        ...(prefix !== undefined ? { prefix } : {}),
      });
    } else if (mode === "shots") {
      const videoPathOverride = optionalString(args, "videoPath");
      const threshold = optionalNumber(args, "threshold");
      const baseDir = dirname(absPath);
      const rawUri = videoPathOverride ?? asset.uri;
      if (!rawUri) {
        throw new Error(`mode='shots' requires 'videoPath' or an asset with a readable 'uri'`);
      }
      const resolvedVideo = isAbsolute(rawUri) ? rawUri : pathResolve(baseDir, rawUri);
      if (!existsSync(resolvedVideo)) {
        throw new Error(`Video file not found for shot detection: ${resolvedVideo}`);
      }
      imported = detectSceneCuts(file, assetId, resolvedVideo, {
        ...(threshold !== undefined ? { threshold } : {}),
        ...(prefix !== undefined ? { prefix } : {}),
      });
    } else {
      throw new TypeError(`Parameter 'mode' must be 'whisper', 'srt', 'beats', or 'shots', got '${mode}'`);
    }

    return jsonResult({
      path: absPath,
      assetId,
      mode,
      imported,
    });
  } finally {
    file.close();
  }
}

function handleCutfileEventsSearch(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const assetId = requireString(args, "assetId");
  const phrase = optionalString(args, "phrase");
  const kind = optionalString(args, "kind");
  const limit = optionalInteger(args, "limit") ?? 50;
  if (limit < 1) {
    throw new RangeError("Parameter 'limit' must be >= 1");
  }

  const file = Cutfile.open(absPath, { readOnly: true });
  try {
    if (phrase !== undefined && phrase.trim().length > 0) {
      const collectMatchesForKind = (searchKind: string): PhraseMatch[] => {
        const found: PhraseMatch[] = [];
        for (let occ = 0; occ < limit; occ++) {
          const m = findPhraseEvents(file, assetId, phrase, { kind: searchKind, occurrence: occ });
          if (!m) break;
          found.push(m);
        }
        return found;
      };

      let searchedKind = kind ?? "word";
      let matches = collectMatchesForKind(searchedKind);

      // If no explicit kind was requested and 'word' yielded nothing, fall back cleanly to 'caption'
      if (kind === undefined && matches.length === 0) {
        const captionMatches = collectMatchesForKind("caption");
        if (captionMatches.length > 0) {
          searchedKind = "caption";
          matches = captionMatches;
        }
      }

      return jsonResult({
        path: absPath,
        assetId,
        phrase,
        kind: searchedKind,
        count: matches.length,
        matches,
      });
    }

    const allEvents: EventInterval[] = file.listEvents({
      asset_id: assetId,
      ...(kind !== undefined ? { kind } : {}),
    });
    const sliced = allEvents.slice(0, limit);
    return jsonResult({
      path: absPath,
      assetId,
      kind: kind ?? null,
      total: allEvents.length,
      returned: sliced.length,
      events: sliced,
    });
  } finally {
    file.close();
  }
}

function handleCutfileDoctor(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const verifyHashes = optionalBoolean(args, "verifyHashes") ?? false;
  const switches = optionalSwitches(args, "switches");
  const format = optionalString(args, "format") ?? "text";
  if (format !== "text" && format !== "json") {
    throw new TypeError(`Parameter 'format' must be 'text' or 'json', got '${format}'`);
  }

  const file = Cutfile.open(absPath, { readOnly: true });
  try {
    const report = diagnoseCutfile(file, {
      verifyHashes,
      ...(switches ? { overrides: switches } : {}),
    });
    return format === "json" ? jsonResult(report) : textResult(formatDoctorReport(report));
  } finally {
    file.close();
  }
}

function handleCutfileGc(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const keepRevisions = optionalInteger(args, "keepRevisions");
  const includeRevisionBlobs = optionalBoolean(args, "includeRevisionBlobs");
  const dryRun = optionalBoolean(args, "dryRun") ?? false;
  const vacuum = optionalBoolean(args, "vacuum");

  if (keepRevisions !== undefined && keepRevisions < 0) {
    throw new RangeError("Parameter 'keepRevisions' must be >= 0");
  }

  const file = Cutfile.open(absPath, { readOnly: dryRun });
  try {
    const report = gcCutfile(file, {
      ...(keepRevisions !== undefined ? { keepRevisions } : {}),
      ...(includeRevisionBlobs !== undefined ? { includeRevisionBlobs } : {}),
      dryRun,
      ...(vacuum !== undefined ? { vacuum } : {}),
    });
    return jsonResult(report);
  } finally {
    file.close();
  }
}

function handleCutfileAudio(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const absOut = resolveFilePath(requireString(args, "outPath"));
  const switches = optionalSwitches(args, "switches");
  const normalizeLufs = optionalBoolean(args, "normalizeLufs") ?? false;

  mkdirSync(dirname(absOut), { recursive: true });
  const file = Cutfile.open(absPath, { readOnly: true });
  try {
    const plan = resolveFilm(file, switches);
    const res = compileAudioInRam(file, plan, {
      outputPath: absOut,
      normalizeLufs,
    });
    return jsonResult({
      outputPath: res.outputPath ?? absOut,
      sampleRate: res.sampleRate,
      channels: res.channels,
      totalFrames: res.totalFrames,
      durationSeconds: res.durationSeconds,
      ramCompileMs: res.ramCompileMs,
      measuredLufs: res.measuredLufs,
      byteLength: res.wavBuffer.byteLength,
    });
  } finally {
    file.close();
  }
}

async function handleCutfileRender(args: ArgsRecord): Promise<McpToolCallResult> {
  const absPath = ensureFileExists(requireString(args, "path"));
  const absOut = resolveFilePath(requireString(args, "outPath"));
  const profile = optionalString(args, "profile") ?? "proxy";
  if (profile !== "proxy" && profile !== "master") {
    throw new TypeError(`Parameter 'profile' must be 'proxy' or 'master', got '${profile}'`);
  }
  const codeRenderer = optionalString(args, "codeRenderer") ?? "auto";
  if (codeRenderer !== "auto" && codeRenderer !== "chromium" && codeRenderer !== "webkit") {
    throw new TypeError(`Parameter 'codeRenderer' must be 'auto', 'chromium', or 'webkit', got '${codeRenderer}'`);
  }
  const switches = optionalSwitches(args, "switches");
  const normalizeLufs = optionalBoolean(args, "normalizeLufs") ?? false;

  mkdirSync(dirname(absOut), { recursive: true });
  const file = Cutfile.open(absPath, { readOnly: true });
  try {
    const plan = resolveFilm(file, switches);
    const res = await compileVideo(file, plan, {
      outputPath: absOut,
      profile,
      normalizeLufs,
      codeRenderer,
    });
    return jsonResult(res);
  } finally {
    file.close();
  }
}

function handleCutfileExport(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const format = requireString(args, "format");
  if (format !== "otio" && format !== "fcpxml" && format !== "srt") {
    throw new TypeError(`Parameter 'format' must be 'otio', 'fcpxml', or 'srt', got '${format}'`);
  }
  const outPathRaw = optionalString(args, "outPath");
  const switches = optionalSwitches(args, "switches");
  const useProxy = optionalBoolean(args, "useProxy");
  const name = optionalString(args, "name");

  const file = Cutfile.open(absPath, { readOnly: true });
  try {
    const plan = resolveFilm(file, switches);
    const exported = exportFilm(file, plan, format as ExportFormat, {
      ...(useProxy !== undefined ? { useProxy } : {}),
      ...(name !== undefined ? { name } : {}),
    });

    if (outPathRaw) {
      const absOut = resolveFilePath(outPathRaw);
      mkdirSync(dirname(absOut), { recursive: true });
      writeFileSync(absOut, exported, "utf8");
      return jsonResult({
        path: absOut,
        format,
        bytes: Buffer.byteLength(exported, "utf8"),
      });
    }
    return textResult(exported);
  } finally {
    file.close();
  }
}

function handleCutfileRevisions(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const action = requireString(args, "action");

  if (action === "log") {
    const limit = optionalInteger(args, "limit") ?? 50;
    if (limit < 1) throw new RangeError("Parameter 'limit' must be >= 1");
    const file = Cutfile.open(absPath, { readOnly: true });
    try {
      return jsonResult({
        path: absPath,
        headRevisionId: file.getHeadRevisionId(),
        revisions: file.listRevisions(limit),
      });
    } finally {
      file.close();
    }
  }

  if (action === "commit") {
    const message = requireString(args, "message");
    const author = optionalString(args, "author") ?? "agent";
    const file = Cutfile.open(absPath);
    try {
      const revision = file.commitRevision(message, author);
      return jsonResult({
        path: absPath,
        action: "commit",
        revision,
      });
    } finally {
      file.close();
    }
  }

  if (action === "comment" || action === "resolve_comment") {
    const file = Cutfile.open(absPath);
    try {
      const comment =
        action === "resolve_comment"
          ? resolveComment(file, requireString(args, "revId"))
          : addComment(file, {
              text: requireString(args, "message"),
              at: args.at as number | undefined,
              switches: args.switches as Record<string, string> | undefined,
              author: optionalString(args, "author") ?? "agent",
            });
      return jsonResult({ path: absPath, action, comment });
    } finally {
      file.close();
    }
  }

  if (action === "checkout") {
    const revId = requireString(args, "revId");
    const file = Cutfile.open(absPath);
    try {
      const revision = file.checkoutRevision(revId);
      return jsonResult({
        path: absPath,
        action: "checkout",
        revision,
      });
    } finally {
      file.close();
    }
  }

  if (action === "undo") {
    const file = Cutfile.open(absPath);
    try {
      const revision = file.undoRevision();
      return jsonResult({
        path: absPath,
        action: "undo",
        undone: revision !== null,
        revision,
        headRevisionId: file.getHeadRevisionId(),
      });
    } finally {
      file.close();
    }
  }

  throw new TypeError(`Parameter 'action' must be 'commit', 'comment', 'resolve_comment', 'log', 'checkout', or 'undo', got '${action}'`);
}

function handleCutfileLutEmbed(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const assetId = requireString(args, "assetId");
  const cubePathRaw = optionalString(args, "cubePath");
  const cubeText = optionalString(args, "cubeText");

  if (!cubePathRaw && cubeText === undefined) {
    throw new TypeError("cutfile_lut_embed requires either 'cubePath' or 'cubeText'");
  }
  const absCube = cubePathRaw ? ensureFileExists(cubePathRaw, "LUT .cube file") : undefined;
  const name =
    optionalString(args, "name") ??
    (absCube ? basename(absCube, extname(absCube)) : assetId);

  const file = Cutfile.open(absPath);
  try {
    const embedded = embedLut(file, {
      id: assetId,
      name,
      ...(absCube !== undefined ? { path: absCube } : {}),
      ...(cubeText !== undefined ? { cubeText } : {}),
    });
    return jsonResult(embedded);
  } finally {
    file.close();
  }
}

function handleCutfileFontEmbed(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const assetId = requireString(args, "assetId");
  const absFont = ensureFileExists(requireString(args, "fontPath"), "Font file");
  const family = optionalString(args, "family") ?? basename(absFont, extname(absFont));
  const style = optionalString(args, "style");
  const rawWeight = args.weight;
  let weight: string | number | undefined;
  if (rawWeight !== undefined && rawWeight !== null) {
    if (typeof rawWeight === "string" || typeof rawWeight === "number") {
      weight = rawWeight;
    } else {
      throw new TypeError("Parameter 'weight' must be a string or number");
    }
  }

  const file = Cutfile.open(absPath);
  try {
    const embedded = embedFont(file, {
      id: assetId,
      family,
      path: absFont,
      ...(weight !== undefined ? { weight } : {}),
      ...(style !== undefined ? { style } : {}),
    });
    return jsonResult(embedded);
  } finally {
    file.close();
  }
}

function handleCutfilePack(args: ArgsRecord): McpToolCallResult {
  const absIn = ensureFileExists(requireString(args, "path"));
  const absOut = resolveFilePath(requireString(args, "outPath"));
  const maxWidth = optionalInteger(args, "maxWidth");
  const bitrate = optionalString(args, "bitrate");
  const includeAudio = optionalBoolean(args, "includeAudio");

  const result = packFilm(absIn, absOut, {
    ...(maxWidth !== undefined ? { maxWidth } : {}),
    ...(bitrate !== undefined ? { bitrate } : {}),
    ...(includeAudio !== undefined ? { includeAudio } : {}),
  });
  return jsonResult(result);
}

function handleCutfileRelink(args: ArgsRecord): McpToolCallResult {
  const absPath = ensureFileExists(requireString(args, "path"));
  const searchDirs = optionalStringArray(args, "searchDirs");
  if (!searchDirs || searchDirs.length === 0) {
    throw new TypeError("Parameter 'searchDirs' must be a non-empty array of directory paths");
  }
  const dryRun = optionalBoolean(args, "dryRun") ?? false;
  const result = relinkFilm(
    absPath,
    searchDirs.map((d) => resolveFilePath(d)),
    { dryRun }
  );
  return jsonResult(result);
}

type ToolHandler = (args: ArgsRecord) => McpToolCallResult | Promise<McpToolCallResult>;

const TOOL_HANDLERS: ReadonlyMap<string, ToolHandler> = new Map<string, ToolHandler>([
  ["cutfile_create", handleCutfileCreate],
  ["cutfile_tree", handleCutfileTree],
  ["cutfile_info", handleCutfileInfo],
  ["cutfile_resolve", handleCutfileResolve],
  ["cutfile_diff", handleCutfileDiff],
  ["cutfile_edit", handleCutfileEdit],
  ["cutfile_notes_list", handleCutfileNotesList],
  ["cutfile_notes_set", handleCutfileNotesSet],
  ["cutfile_events_import", handleCutfileEventsImport],
  ["cutfile_events_search", handleCutfileEventsSearch],
  ["cutfile_doctor", handleCutfileDoctor],
  ["cutfile_gc", handleCutfileGc],
  ["cutfile_audio", handleCutfileAudio],
  ["cutfile_render", handleCutfileRender],
  ["cutfile_export", handleCutfileExport],
  ["cutfile_revisions", handleCutfileRevisions],
  ["cutfile_lut_embed", handleCutfileLutEmbed],
  ["cutfile_font_embed", handleCutfileFontEmbed],
  ["cutfile_pack", handleCutfilePack],
  ["cutfile_relink", handleCutfileRelink],
]);

// ---------------------------------------------------------------------------
// Prompt Builders
// ---------------------------------------------------------------------------

function buildPromptResult(name: string, rawArgs: unknown): McpPromptGetResult {
  const args: ArgsRecord = isPlainObject(rawArgs) ? rawArgs : {};

  if (name === "address_director_notes") {
    const path = typeof args.path === "string" && args.path.trim().length > 0 ? args.path : "<film.cut>";
    const focus = typeof args.focus === "string" && args.focus.trim().length > 0 ? args.focus : null;
    const focusLine = focus ? `\nPrioritize notes matching: ${focus}.` : "";

    return {
      description: "Address director feedback notes (meta.human_signal FIRE/KILL/ALT) non-destructively.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Address the director's feedback notes in the Cutfile film at \`${path}\`.${focusLine}`,
              "",
              "Follow this non-destructive workflow:",
              `1. Call \`cutfile_tree\` and \`cutfile_notes_list\` on \`${path}\` to inspect the current Sequence/Stack/Switch structure and every \`meta.human_signal\` tag (FIRE / KILL / ALT) and note.`,
              "2. Preserve every working beat: for KILL or ALT notes, wrap the target beat in a `switch` (or add a competing option via `add_switch` / `add_option` / `trim_node` with `asNewOptionKey`) instead of deleting the original take.",
              "3. For FIRE notes, protect that beat's core timing and optionally elevate it with event-anchored B-roll, motion graphics, or audio polish.",
              "4. Apply all related changes atomically in a single `cutfile_edit` patch with a clear `commitMessage`.",
              "5. Preview the impact using `cutfile_diff` (comparing before/after switch options) and verify container health with `cutfile_doctor`.",
              "6. Update or clear addressed notes with `cutfile_notes_set` once resolved, and summarize every edit made.",
            ].join("\n"),
          },
        },
      ],
    };
  }

  if (name === "edit_film_workflow") {
    const path = typeof args.path === "string" && args.path.trim().length > 0 ? args.path : "<film.cut>";
    const goal = typeof args.goal === "string" && args.goal.trim().length > 0 ? args.goal : null;
    const goalLine = goal ? `\nCreative goal: ${goal}` : "";

    return {
      description: "Complete Cutfile AI filmmaking and editorial workflow.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Edit the Cutfile computational film at \`${path}\`.${goalLine}`,
              "",
              "Recommended workflow:",
              `1. **Orient**: Run \`cutfile_tree\`, \`cutfile_info\`, and \`cutfile_notes_list\` on \`${path}\` to read the story argument, tree structure, switches, overlays, and director notes.`,
              "2. **Index Events (if needed)**: Use `cutfile_events_import` (Whisper words, SRT captions, BPM beat grid, or FFmpeg shot cuts) and `cutfile_events_search` to locate exact rational timestamps for cuts and word-locked overlays.",
              "3. **Explore Non-Destructively**: Use `cutfile_edit` with atomic transactional patches (`add_beat`, `add_switch`, `add_option`, `trim_node` with `asNewOptionKey`, `split_node`, `set_retime`, `add_broll`, `add_code_overlay`, `add_music_bed`). Always link real full-res source footage in `assets.uri` and keep competing creative choices as live `switch` options.",
              "4. **Compare & Audition**: Run `cutfile_diff` across switch combinations without mutating disk, and compile fast radio edits with `cutfile_audio` (`normalizeLufs: true`).",
              "5. **Checkpoint & Audit**: Commit milestones via `cutfile_revisions` (or `commitMessage` in `cutfile_edit`), run `cutfile_doctor` to verify zero errors, and export to OTIO/FCPXML/SRT (`cutfile_export`) or render MP4 (`cutfile_render`).",
            ].join("\n"),
          },
        },
      ],
    };
  }

  throw new Error(`Unknown prompt: ${name}`);
}

// ---------------------------------------------------------------------------
// Core MCP Protocol Server
// ---------------------------------------------------------------------------

export class CutfileMcpServer {
  private readonly serverName: string;
  private readonly serverVersion: string;

  constructor(options?: { name?: string; version?: string }) {
    this.serverName = options?.name ?? "cutfile";
    this.serverVersion = options?.version ?? SERVER_VERSION;
  }

  async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!isPlainObject(raw) || raw.jsonrpc !== "2.0" || typeof raw.method !== "string") {
      const id =
        isPlainObject(raw) &&
        (typeof raw.id === "string" || typeof raw.id === "number" || raw.id === null)
          ? raw.id
          : null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(raw, "id") && raw.id !== undefined;
    const id = hasId
      ? typeof raw.id === "string" || typeof raw.id === "number" || raw.id === null
        ? raw.id
        : null
      : undefined;
    const method = raw.method;
    const params = raw.params;

    // Notifications (no id) never receive a JSON-RPC response
    if (!hasId) {
      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        return null;
      }
      return null;
    }

    try {
      const result = await this.dispatchRequest(method, params);
      return {
        jsonrpc: "2.0",
        id: id!,
        result,
      };
    } catch (err) {
      const rpcErr = toJsonRpcError(err);
      return {
        jsonrpc: "2.0",
        id: id!,
        error: rpcErr,
      };
    }
  }

  private async dispatchRequest(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const requested =
          isPlainObject(params) && typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
        return {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
          serverInfo: {
            name: this.serverName,
            version: this.serverVersion,
          },
        };
      }

      case "ping":
        return {};

      case "tools/list":
        return { tools: TOOL_DEFINITIONS };

      case "tools/call":
        return await this.handleToolCall(params);

      case "resources/list":
        return { resources: RESOURCE_DEFINITIONS };

      case "resources/read":
        return this.handleResourceRead(params);

      case "prompts/list":
        return { prompts: PROMPT_DEFINITIONS };

      case "prompts/get":
        return this.handlePromptGet(params);

      default:
        throw new JsonRpcMethodError(-32601, `Method not found: ${method}`);
    }
  }

  private async handleToolCall(params: unknown): Promise<McpToolCallResult> {
    if (!isPlainObject(params) || typeof params.name !== "string" || params.name.trim().length === 0) {
      return errorResult("Invalid tools/call parameters: 'name' must be a non-empty string");
    }

    const toolName = params.name;
    const handler = TOOL_HANDLERS.get(toolName);
    if (!handler) {
      return errorResult(`Unknown tool: '${toolName}'`);
    }

    const rawArgs = params.arguments;
    if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
      return errorResult(`Invalid arguments for tool '${toolName}': expected an object`);
    }

    try {
      return await handler((rawArgs as ArgsRecord | undefined) ?? {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(`Tool '${toolName}' failed: ${msg}`);
    }
  }

  private handleResourceRead(params: unknown): {
    contents: Array<{ uri: string; mimeType: string; text: string }>;
  } {
    if (!isPlainObject(params) || typeof params.uri !== "string" || params.uri.trim().length === 0) {
      throw new JsonRpcMethodError(-32602, "Invalid params: 'uri' must be a non-empty string");
    }
    const entry = INTERNAL_RESOURCES.find((r) => r.uri === params.uri);
    if (!entry) {
      throw new JsonRpcMethodError(-32602, `Resource not found: '${params.uri}'`);
    }
    if (!existsSync(entry.filePath)) {
      throw new JsonRpcMethodError(-32603, `Resource backing file missing: ${entry.filePath}`);
    }
    const text = readFileSync(entry.filePath, "utf8");
    return {
      contents: [
        {
          uri: entry.uri,
          mimeType: entry.mimeType,
          text,
        },
      ],
    };
  }

  private handlePromptGet(params: unknown): McpPromptGetResult {
    if (!isPlainObject(params) || typeof params.name !== "string" || params.name.trim().length === 0) {
      throw new JsonRpcMethodError(-32602, "Invalid params: 'name' must be a non-empty string");
    }
    const exists = PROMPT_DEFINITIONS.some((p) => p.name === params.name);
    if (!exists) {
      throw new JsonRpcMethodError(-32602, `Unknown prompt: '${params.name}'`);
    }
    return buildPromptResult(params.name, params.arguments);
  }
}

class JsonRpcMethodError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function toJsonRpcError(err: unknown): JsonRpcErrorObject {
  if (err instanceof JsonRpcMethodError) {
    return { code: err.code, message: err.message };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return { code: -32603, message: msg };
}

// ---------------------------------------------------------------------------
// Dual-Framing Stdio Transport (NDJSON + Content-Length LSP Framing)
// ---------------------------------------------------------------------------

export interface StdioTransportOptions {
  input?: Readable;
  output?: Writable;
  server?: CutfileMcpServer;
  redirectConsoleToStderr?: boolean;
}

interface ParsedFrame {
  framing: FramingMode;
  payload: string;
}

const CONTENT_LENGTH_PREFIX = "content-length:";

function findHeaderTerminator(buf: Buffer): { index: number; sepLen: number } | null {
  const crlf = buf.indexOf("\r\n\r\n");
  const lf = buf.indexOf("\n\n");
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    return { index: crlf, sepLen: 4 };
  }
  if (lf !== -1) {
    return { index: lf, sepLen: 2 };
  }
  return null;
}

export function startStdioServer(options: StdioTransportOptions = {}): {
  server: CutfileMcpServer;
  done: Promise<void>;
} {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const server = options.server ?? new CutfileMcpServer();
  const redirectConsole = options.redirectConsoleToStderr ?? (output === process.stdout);

  if (redirectConsole) {
    const writeStderr = (...args: unknown[]): void => {
      process.stderr.write(`${args.map(String).join(" ")}\n`);
    };
    console.log = writeStderr;
    console.info = writeStderr;
    console.debug = writeStderr;
    console.warn = writeStderr;
  }

  let buffer: Buffer = Buffer.alloc(0);
  let detectedFraming: FramingMode = "ndjson";
  let queue: Promise<void> = Promise.resolve();

  const writeResponse = (response: unknown, framing: FramingMode): void => {
    const json = JSON.stringify(response);
    if (framing === "lsp") {
      const byteLength = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${byteLength}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  };

  const enqueuePayload = (frame: ParsedFrame): void => {
    detectedFraming = frame.framing;
    queue = queue
      .then(async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(frame.payload);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          writeResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: `Parse error: ${msg}` },
            },
            frame.framing
          );
          return;
        }

        if (Array.isArray(parsed)) {
          if (parsed.length === 0) {
            writeResponse(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid Request: empty batch" },
              },
              frame.framing
            );
            return;
          }
          const responses: JsonRpcResponse[] = [];
          for (const item of parsed) {
            const resp = await server.handleMessage(item);
            if (resp !== null) responses.push(resp);
          }
          if (responses.length > 0) {
            writeResponse(responses, frame.framing);
          }
          return;
        }

        const resp = await server.handleMessage(parsed);
        if (resp !== null) {
          writeResponse(resp, frame.framing);
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.stack ?? err.message : String(err);
        process.stderr.write(`[cutfile-mcp] Internal transport error: ${msg}\n`);
      });
  };

  const consumeBuffer = (bytes: number): void => {
    if (bytes >= buffer.length) {
      buffer = Buffer.alloc(0);
    } else {
      const remaining = buffer.subarray(bytes);
      buffer = buffer.byteLength > 65536 && remaining.byteLength < 8192 ? Buffer.from(remaining) : remaining;
    }
  };

  const drainBuffer = (isEndOfStream: boolean): void => {
    while (buffer.length > 0) {
      // Skip leading CR / LF between messages
      let skip = 0;
      while (skip < buffer.length && (buffer[skip] === 0x0d || buffer[skip] === 0x0a)) {
        skip++;
      }
      if (skip > 0) {
        consumeBuffer(skip);
        if (buffer.length === 0) break;
      }

      const firstByte = buffer[0];

      // 1. Newline-delimited JSON-RPC (starts with '{' or '[')
      if (firstByte === 0x7b || firstByte === 0x5b) {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) {
          if (!isEndOfStream) break;
          const line = buffer.toString("utf8").trim();
          buffer = Buffer.alloc(0);
          if (line.length > 0) {
            enqueuePayload({ framing: "ndjson", payload: line });
          }
          break;
        }
        const line = buffer.subarray(0, nlIdx).toString("utf8").replace(/\r$/, "").trim();
        consumeBuffer(nlIdx + 1);
        if (line.length > 0) {
          enqueuePayload({ framing: "ndjson", payload: line });
        }
        continue;
      }

      // 2. Content-Length LSP-style header framing
      const headSample = buffer.subarray(0, Math.min(buffer.length, 64)).toString("ascii").toLowerCase();
      const looksLikeHeader =
        headSample.startsWith(CONTENT_LENGTH_PREFIX) ||
        CONTENT_LENGTH_PREFIX.startsWith(headSample) ||
        headSample.startsWith("content-type:");

      if (looksLikeHeader) {
        const term = findHeaderTerminator(buffer);
        if (!term) {
          if (isEndOfStream) {
            buffer = Buffer.alloc(0);
          }
          break;
        }
        const headerBlock = buffer.subarray(0, term.index).toString("ascii");
        const headerLines = headerBlock.split(/\r?\n/);
        let contentLength: number | null = null;
        for (const hl of headerLines) {
          const colonIdx = hl.indexOf(":");
          if (colonIdx === -1) continue;
          const key = hl.slice(0, colonIdx).trim().toLowerCase();
          const val = hl.slice(colonIdx + 1).trim();
          if (key === "content-length") {
            const parsedLen = Number.parseInt(val, 10);
            if (Number.isInteger(parsedLen) && parsedLen >= 0) {
              contentLength = parsedLen;
            }
          }
        }

        const bodyStart = term.index + term.sepLen;
        if (contentLength === null) {
          consumeBuffer(bodyStart);
          writeResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error: missing or invalid Content-Length header" },
            },
            "lsp"
          );
          continue;
        }

        if (buffer.length < bodyStart + contentLength) {
          if (isEndOfStream) {
            buffer = Buffer.alloc(0);
          }
          break;
        }

        const payload = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
        consumeBuffer(bodyStart + contentLength);
        enqueuePayload({ framing: "lsp", payload });
        continue;
      }

      // 3. Unrecognized non-JSON line — emit JSON-RPC Parse error without crashing
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (!isEndOfStream) break;
        buffer = Buffer.alloc(0);
      } else {
        consumeBuffer(nlIdx + 1);
      }
      writeResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: expected JSON-RPC message or Content-Length header" },
        },
        detectedFraming
      );
    }
  };

  const done = new Promise<void>((resolveDone) => {
    input.on("data", (chunk: Buffer | string) => {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      buffer = buffer.length === 0 ? piece : Buffer.concat([buffer, piece]);
      drainBuffer(false);
    });

    input.on("end", () => {
      drainBuffer(true);
      queue.finally(() => resolveDone());
    });

    input.on("error", (err) => {
      process.stderr.write(`[cutfile-mcp] stdin error: ${err.message}\n`);
      queue.finally(() => resolveDone());
    });
  });

  return { server, done };
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return pathResolve(fileURLToPath(import.meta.url)) === pathResolve(process.argv[1]);
  }
}

if (isMainModule()) {
  const { done } = startStdioServer();
  done.then(() => {
    process.exit(0);
  });
}
