#!/usr/bin/env node
/**
 * Cutfile (.cut) Developer & AI-Agent Inspection, Visualization, Semantic Diff,
 * and Canonical JSON Dump/Load Toolkit.
 *
 * Zero external dependencies. Runs natively on Node 22+ with TypeScript stripping:
 *   node --no-warnings cutfile/ts/inspect.ts tree <file.cut> [--take span=take] [--branch bp=branch] [--node choice=take]
 *   node --no-warnings cutfile/ts/inspect.ts info <file.cut> [--json]
 *   node --no-warnings cutfile/ts/inspect.ts diff <fileA.cut> [fileB.cut] [--take span=take] [--branch bp=branch] [--node choice=take] [--json]
 *   node --no-warnings cutfile/ts/inspect.ts dump <file.cut> [out.json]
 *   node --no-warnings cutfile/ts/inspect.ts load <in.json> <out.cut>
 */

import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { RationalTime } from "./rational.ts";
import { resolveFilm } from "./resolve.ts";
import { Cutfile, sha256Hex } from "./store.ts";
import type {
  AnchorEdge,
  AssetKind,
  MetaObject,
  NodeKind,
  ResolvedNode,
  ResolvedOverlay,
  ResolvedPlan,
  ResolvedSpan,
  ResolveOptions,
  SequenceItemKind,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Exported Types
// ---------------------------------------------------------------------------

export interface RationalDelta {
  from: [number, number];
  to: [number, number];
  delta: [number, number];
  delta_seconds: number;
}

export interface SpanDiffAdded {
  kind: "added";
  span_id: string;
  take_id: string;
  sequence_id: string;
  start: [number, number];
  end: [number, number];
  duration: [number, number];
}

export interface SpanDiffRemoved {
  kind: "removed";
  span_id: string;
  take_id: string;
  sequence_id: string;
  start: [number, number];
  end: [number, number];
  duration: [number, number];
}

export interface SpanDiffChanged {
  kind: "changed";
  span_id: string;
  take_changed: boolean;
  from_take_id: string;
  to_take_id: string;
  sequence_changed: boolean;
  from_sequence_id: string;
  to_sequence_id: string;
  start_shift: RationalDelta;
  end_shift: RationalDelta;
  duration_delta: RationalDelta;
  nodes_changed: boolean;
}

export type SpanDiffEntry = SpanDiffAdded | SpanDiffRemoved | SpanDiffChanged;

export interface BranchDiffEntry {
  kind: "added" | "removed" | "changed";
  branch_point_id: string;
  from_branch_id: string | null;
  to_branch_id: string | null;
  from_sequence_id: string | null;
  to_sequence_id: string | null;
}

export interface NodeChoiceDiffEntry {
  kind: "added" | "removed" | "changed";
  choice_node_id: string;
  label: string;
  from_take_id: string | null;
  to_take_id: string | null;
}

export interface OverlayDiffAdded {
  kind: "added";
  overlay_id: string;
  layer: number;
  start: [number, number];
  end: [number, number];
  duration: [number, number];
  anchor_source: "event" | "span_edge" | "fallback";
}

export interface OverlayDiffRemoved {
  kind: "removed";
  overlay_id: string;
  layer: number;
  start: [number, number];
  end: [number, number];
  duration: [number, number];
  anchor_source: "event" | "span_edge" | "fallback";
}

export interface OverlayDiffChanged {
  kind: "changed";
  overlay_id: string;
  from_layer: number;
  to_layer: number;
  start_shift: RationalDelta;
  end_shift: RationalDelta;
  duration_delta: RationalDelta;
  anchor_source_changed: boolean;
  from_anchor_source: "event" | "span_edge" | "fallback";
  to_anchor_source: "event" | "span_edge" | "fallback";
  node_changed: boolean;
}

export type OverlayDiffEntry = OverlayDiffAdded | OverlayDiffRemoved | OverlayDiffChanged;

export interface PlanDiff {
  film_a_id: string;
  film_b_id: string;
  identical: boolean;
  duration: RationalDelta;
  branches: BranchDiffEntry[];
  node_choices?: NodeChoiceDiffEntry[];
  spans: SpanDiffEntry[];
  overlays: OverlayDiffEntry[];
  output_changes: string[];
}

export interface FilmStats {
  film_id: string;
  title: string | null;
  schema_version: string;
  root_sequence_id: string;
  resolution: { width: number; height: number };
  fps: [number, number];
  fps_float: number;
  color_space: string;
  audio: { sample_rate: number; channels: number; target_lufs: number };
  resolved_duration: [number, number];
  resolved_duration_seconds: number;
  counts: {
    assets: number;
    assets_by_kind: Record<string, number>;
    blobs: number;
    blob_total_bytes: number;
    events: number;
    events_by_kind: Record<string, number>;
    sequences: number;
    spans: number;
    takes: number;
    branch_points: number;
    branches: number;
    overlays: number;
    nodes: number;
    nodes_by_kind: Record<string, number>;
    locks: number;
    revisions: number;
  };
}

export interface CutfileDumpFilm {
  id: string;
  schema_version: string;
  root_sequence_id: string;
  width: number;
  height: number;
  fps_num: number;
  fps_den: number;
  color_space: string;
  sample_rate: number;
  channels: number;
  target_lufs: number;
  meta: MetaObject;
}

export interface CutfileDumpBlob {
  sha256: string;
  mime: string;
  byte_length: number;
  data_base64: string;
  created_at: string;
}

export interface CutfileDumpAsset {
  id: string;
  kind: AssetKind;
  uri: string | null;
  proxy_uri: string | null;
  blob_sha256: string | null;
  sha256: string | null;
  engine: string | null;
  width: number | null;
  height: number | null;
  fps_num: number | null;
  fps_den: number | null;
  sample_rate: number | null;
  channels: number | null;
  color_space: string | null;
  duration_num: number | null;
  duration_den: number | null;
  start_tc: string | null;
  meta: MetaObject;
}

export interface CutfileDumpEvent {
  id: string;
  asset_id: string;
  kind: string;
  label: string;
  in_num: number;
  in_den: number;
  out_num: number;
  out_den: number;
  meta: MetaObject;
}

export interface CutfileDumpSequence {
  id: string;
  meta: MetaObject;
}

export interface CutfileDumpSpan {
  id: string;
  active_take_id: string;
  meta: MetaObject;
}

export interface CutfileDumpTake {
  id: string;
  span_id: string;
  duration_num: number;
  duration_den: number;
  meta: MetaObject;
}

export interface CutfileDumpBranchPoint {
  id: string;
  active_branch_id: string;
  meta: MetaObject;
}

export interface CutfileDumpBranch {
  id: string;
  branch_point_id: string;
  sequence_id: string;
  meta: MetaObject;
}

export interface CutfileDumpSequenceItem {
  sequence_id: string;
  ord: number;
  item_kind: SequenceItemKind;
  item_id: string;
}

export interface CutfileDumpOverlay {
  id: string;
  layer: number;
  start_ref_span_id: string;
  start_event_id: string | null;
  start_edge: AnchorEdge;
  start_offset_num: number;
  start_offset_den: number;
  start_fallback_num: number | null;
  start_fallback_den: number | null;
  duration_num: number | null;
  duration_den: number | null;
  end_ref_span_id: string | null;
  end_event_id: string | null;
  end_edge: AnchorEdge | null;
  end_offset_num: number;
  end_offset_den: number;
  meta: MetaObject;
}

export interface CutfileDumpNode {
  id: string;
  owner_kind: "take" | "overlay" | "node";
  span_id: string | null;
  take_id: string | null;
  overlay_id: string | null;
  parent_node_id: string | null;
  ord: number;
  kind: NodeKind;
  layer: number;
  asset_id: string | null;
  in_num: number | null;
  in_den: number | null;
  out_num: number | null;
  out_den: number | null;
  rate_num: number;
  rate_den: number;
  op_name: string | null;
  params: Record<string, unknown>;
  meta: MetaObject;
}

export interface CutfileDumpLock {
  node_id: string;
  input_hash: string;
  blob_sha256: string | null;
  cached_uri: string | null;
  sha256: string;
  locked_at: string;
  meta: MetaObject;
}

export interface CutfileDumpRevision {
  id: string;
  parent_id: string | null;
  created_at: string;
  author: string;
  message: string;
  snapshot_json: string;
  meta: MetaObject;
}

export interface CutfileDump {
  format: "cutfile-dump/v1";
  schema_version: string;
  film: CutfileDumpFilm;
  blobs: CutfileDumpBlob[];
  assets: CutfileDumpAsset[];
  events: CutfileDumpEvent[];
  sequences: CutfileDumpSequence[];
  spans: CutfileDumpSpan[];
  takes: CutfileDumpTake[];
  branch_points: CutfileDumpBranchPoint[];
  branches: CutfileDumpBranch[];
  sequence_items: CutfileDumpSequenceItem[];
  overlays: CutfileDumpOverlay[];
  nodes: CutfileDumpNode[];
  locks: CutfileDumpLock[];
  revisions?: CutfileDumpRevision[];
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  return JSON.parse(raw) as T;
}

function tableExists(db: Cutfile["db"], tableName: string): boolean {
  const row = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName);
  return row !== undefined;
}

/** Recursively sort object keys so JSON output and equality checks are canonical. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function fmtRat(r: [number, number] | RationalTime): string {
  const rt = RationalTime.from(r);
  return `${rt.num}/${rt.den}`;
}

function fmtSec(r: [number, number] | RationalTime): string {
  return `${RationalTime.from(r).toSeconds().toFixed(3)}s`;
}

function fmtSignedRat(r: [number, number] | RationalTime): string {
  const rt = RationalTime.from(r);
  const sign = rt.num > 0n ? "+" : "";
  return `${sign}${rt.num}/${rt.den}s`;
}

function fmtSignedSec(r: [number, number] | RationalTime): string {
  const sec = RationalTime.from(r).toSeconds();
  const sign = sec > 0 ? "+" : "";
  return `${sign}${sec.toFixed(3)}s`;
}

function fmtRange(start: [number, number], end: [number, number]): string {
  return `[${fmtSec(start)} -> ${fmtSec(end)}] (${fmtRat(start)}..${fmtRat(end)}s)`;
}

function makeDelta(from: [number, number], to: [number, number]): RationalDelta {
  const a = RationalTime.from(from);
  const b = RationalTime.from(to);
  const d = b.sub(a);
  return {
    from: a.toTuple(),
    to: b.toTuple(),
    delta: d.toTuple(),
    delta_seconds: d.toSeconds(),
  };
}

function isZeroDelta(d: RationalDelta): boolean {
  return d.delta[0] === 0;
}

function truncateText(text: string, max = 56): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatNodeSummary(node: ResolvedNode): string {
  const parts: string[] = [];

  if (node.kind === "media") {
    const asset = node.asset_id ?? "?";
    const range = node.in && node.out ? ` [${fmtRat(node.in)}..${fmtRat(node.out)}]` : "";
    const rate = RationalTime.from(node.rate);
    const rateStr = rate.eq(RationalTime.ONE) ? "" : ` @${fmtRat(rate)}x`;
    parts.push(`media(${node.id}) asset=${asset}${range}${rateStr}`);
  } else if (node.kind === "card") {
    const text = typeof node.params.text === "string" ? ` "${truncateText(node.params.text)}"` : "";
    const extras: string[] = [];
    if (typeof node.params.bg === "string") extras.push(`bg=${node.params.bg}`);
    if (node.params.room_tone_db != null) extras.push(`room_tone=${node.params.room_tone_db}dB`);
    const extraStr = extras.length > 0 ? ` (${extras.join(", ")})` : "";
    parts.push(`card(${node.id})${text}${extraStr}`);
  } else if (node.kind === "code") {
    const asset = node.asset_id ? ` asset=${node.asset_id}` : "";
    const label = typeof node.params.label === "string" ? ` "${truncateText(node.params.label, 40)}"` : "";
    parts.push(`code(${node.id})${asset}${label}`);
  } else if (node.kind === "3d") {
    const asset = node.asset_id ? ` asset=${node.asset_id}` : "";
    const lockTag = node.lock
      ? ` [LOCKED: ${node.lock.cached_uri ?? (node.lock.blob_sha256 ? `blob:${node.lock.blob_sha256.slice(0, 8)}` : node.lock.sha256.slice(0, 8))}]`
      : " [RECIPE ONLY]";
    parts.push(`3d(${node.id})${asset}${lockTag}`);
  } else if (node.kind === "gen") {
    const model = typeof node.params.model === "string" ? ` model=${node.params.model}` : "";
    const prompt = typeof node.params.prompt === "string" ? ` "${truncateText(node.params.prompt, 44)}"` : "";
    const lockTag = node.lock
      ? ` [LOCKED: ${node.lock.cached_uri ?? (node.lock.blob_sha256 ? `blob:${node.lock.blob_sha256.slice(0, 8)}` : node.lock.sha256.slice(0, 8))}]`
      : " [UNLOCKED]";
    parts.push(`gen(${node.id})${model}${prompt}${lockTag}`);
  } else if (node.kind === "op") {
    const opName = node.op_name ?? "unknown";
    const paramKeys = Object.keys(node.params);
    const paramStr =
      paramKeys.length > 0
        ? ` {${paramKeys
            .sort()
            .map((k) => `${k}=${JSON.stringify(node.params[k])}`)
            .join(", ")}}`
        : "";
    parts.push(`op:${opName}(${node.id})${paramStr}`);
    if (node.inputs.length === 1) {
      parts.push(`-> ${formatNodeSummary(node.inputs[0])}`);
    } else if (node.inputs.length > 1) {
      parts.push(`-> [${node.inputs.map(formatNodeSummary).join("; ")}]`);
    }
  } else if (node.kind === "choice") {
    const label = typeof node.params.label === "string" ? ` "${truncateText(node.params.label, 40)}"` : "";
    const active = typeof node.params.active === "string" ? ` active=${node.params.active}` : "";
    parts.push(`choice(${node.id})${label}${active}`);
  }

  if (typeof node.meta.choice_node_id === "string") {
    const takeId = typeof node.meta.choice_take_id === "string" ? node.meta.choice_take_id : node.id;
    parts.push(`[choice:${node.meta.choice_node_id}=${takeId}]`);
  }

  return parts.join(" ");
}

function formatSpanBadges(meta: MetaObject): string {
  const badges: string[] = [];
  if (typeof meta.act === "string" && meta.act.length > 0) {
    badges.push(meta.act);
  }
  if (typeof meta.role === "string" && meta.role.length > 0) {
    badges.push(meta.role);
  }
  if (typeof meta.rising_action === "number" || typeof meta.rising_action === "string") {
    badges.push(`rising:${meta.rising_action}`);
  }
  if (meta.human_signal != null) {
    if (typeof meta.human_signal === "string") {
      badges.push(`signal:${meta.human_signal}`);
    } else if (typeof meta.human_signal === "object") {
      const hs = meta.human_signal as Record<string, unknown>;
      const tag = typeof hs.tag === "string" ? hs.tag : "SIGNAL";
      const note = typeof hs.note === "string" ? `: "${truncateText(hs.note, 42)}"` : "";
      badges.push(`${tag}${note}`);
    }
  }
  return badges.length > 0 ? ` [${badges.join(" | ")}]` : "";
}

// ---------------------------------------------------------------------------
// 1. formatFilmTree (cmd: tree)
// ---------------------------------------------------------------------------

/**
 * Render a crisp, human- and LLM-readable ASCII timeline view of a Cutfile (.cut) film,
 * including exact rational timings, spans, takes, semantic badges, branch points, and overlays.
 */
export function formatFilmTree(file: Cutfile, options: ResolveOptions = {}): string {
  const db = file.db;
  const film = file.getFilm();
  const plan = resolveFilm(file, options);
  const lines: string[] = [];

  const title = typeof film.meta.title === "string" ? film.meta.title : film.id;
  const fps = RationalTime.from(film.fps);
  const fpsFloat = fps.toSeconds().toFixed(3);

  lines.push(`CUTFILE FILM: ${title} (${film.id})`);
  lines.push(
    `Video: ${film.width}x${film.height} @ ${fmtRat(fps)} fps (${fpsFloat}) [${film.color_space}] | Audio: ${film.sample_rate} Hz ${film.channels}ch (${film.target_lufs.toFixed(1)} LUFS)`
  );
  lines.push(
    `Duration: ${fmtRat(plan.duration)}s (${fmtSec(plan.duration)}) | Root Sequence: ${film.root_sequence_id} | Schema: ${film.schema_version}`
  );
  if (typeof film.meta.argument === "string" && film.meta.argument.trim().length > 0) {
    lines.push(`Argument: "${film.meta.argument.trim()}"`);
  }

  const activeTakeOverrides = Object.entries(options.takeOverrides ?? {});
  const activeBranchOverrides = Object.entries(options.branchOverrides ?? {});
  const activeNodeOverrides = Object.entries(options.nodeOverrides ?? {});
  if (activeTakeOverrides.length > 0 || activeBranchOverrides.length > 0 || activeNodeOverrides.length > 0) {
    const ovParts: string[] = [];
    for (const [k, v] of activeTakeOverrides) ovParts.push(`take:${k}=${v}`);
    for (const [k, v] of activeBranchOverrides) ovParts.push(`branch:${k}=${v}`);
    for (const [k, v] of activeNodeOverrides) ovParts.push(`node:${k}=${v}`);
    lines.push(`Overrides: ${ovParts.join(", ")}`);
  }

  // Index resolved spans and branch choices for fast lookup
  const resolvedSpanMap = new Map<string, ResolvedSpan>();
  for (const sp of plan.spans) {
    resolvedSpanMap.set(sp.span_id, sp);
  }
  const resolvedBranchMap = new Map<string, string>();
  for (const bc of plan.branch_choices) {
    resolvedBranchMap.set(bc.branch_point_id, bc.branch_id);
  }

  // Helper to summarize an inactive branch sequence without resolving it into the active plan
  const summarizeSequenceSpans = (seqId: string, seen = new Set<string>()): string => {
    if (seen.has(seqId)) return "(cycle)";
    seen.add(seqId);
    const items = db
      .prepare(`SELECT item_kind, item_id FROM sequence_items WHERE sequence_id = ? ORDER BY ord ASC`)
      .all(seqId) as { item_kind: string; item_id: string }[];
    if (items.length === 0) return "(empty)";
    return items
      .map((it) => {
        if (it.item_kind === "span") {
          const sp = db.prepare(`SELECT active_take_id FROM spans WHERE id = ?`).get(it.item_id) as
            | { active_take_id: string }
            | undefined;
          if (!sp) return `${it.item_id}(?)`;
          const tk = db
            .prepare(`SELECT duration_num, duration_den FROM takes WHERE span_id = ? AND id = ?`)
            .get(it.item_id, sp.active_take_id) as { duration_num: number; duration_den: number } | undefined;
          const dur = tk ? new RationalTime(tk.duration_num, tk.duration_den) : null;
          return dur ? `${it.item_id}:${sp.active_take_id}(${fmtSec(dur)})` : `${it.item_id}:${sp.active_take_id}`;
        }
        return `branch_point:${it.item_id}`;
      })
      .join(" -> ");
  };

  lines.push("");
  lines.push(`TIMELINE (${film.root_sequence_id}):`);

  const visited = new Set<string>();
  const renderSequence = (sequenceId: string, indent: string): void => {
    if (visited.has(sequenceId)) {
      lines.push(`${indent}└─ (cycle detected at sequence ${sequenceId})`);
      return;
    }
    visited.add(sequenceId);

    const items = db
      .prepare(`SELECT item_kind, item_id FROM sequence_items WHERE sequence_id = ? ORDER BY ord ASC`)
      .all(sequenceId) as { item_kind: string; item_id: string }[];

    if (items.length === 0) {
      lines.push(`${indent}└─ (empty sequence)`);
      visited.delete(sequenceId);
      return;
    }

    items.forEach((item, idx) => {
      const isLast = idx === items.length - 1;
      const connector = isLast ? "└─ " : "├─ ";
      const childIndent = indent + (isLast ? "   " : "│  ");

      if (item.item_kind === "span") {
        const sp = resolvedSpanMap.get(item.item_id);
        if (!sp) {
          lines.push(`${indent}${connector}SPAN ${item.item_id} (unresolved)`);
          return;
        }
        const badges = formatSpanBadges(sp.meta);
        lines.push(
          `${indent}${connector}${fmtRange(sp.start, sp.end)} dur=${fmtRat(sp.duration)}s SPAN ${sp.span_id}${badges}`
        );

        // List all available takes for this span
        const takes = db
          .prepare(`SELECT id, duration_num, duration_den FROM takes WHERE span_id = ? ORDER BY id ASC`)
          .all(sp.span_id) as { id: string; duration_num: number; duration_den: number }[];

        const isTakeOverride = options.takeOverrides?.[sp.span_id] !== undefined;
        const takeList = takes
          .map((t) => {
            const d = new RationalTime(t.duration_num, t.duration_den);
            const active = t.id === sp.take_id;
            const mark = active ? (isTakeOverride ? "*[override]" : "*") : "";
            return `${t.id}${mark}(${fmtRat(d)}s/${fmtSec(d)})`;
          })
          .join(", ");
        lines.push(`${childIndent}takes: active=${sp.take_id} | all=[${takeList}]`);

        if (sp.nodes.length === 0) {
          lines.push(`${childIndent}nodes: (none)`);
        } else {
          lines.push(`${childIndent}nodes:`);
          for (const node of sp.nodes) {
            lines.push(`${childIndent}  • ${formatNodeSummary(node)}`);
          }
        }
      } else if (item.item_kind === "branch_point") {
        const bpRow = db.prepare(`SELECT id, active_branch_id, meta FROM branch_points WHERE id = ?`).get(item.item_id) as
          | { id: string; active_branch_id: string; meta: string }
          | undefined;
        if (!bpRow) {
          lines.push(`${indent}${connector}BRANCH_POINT ${item.item_id} (missing)`);
          return;
        }
        const activeBranchId = resolvedBranchMap.get(bpRow.id) ?? bpRow.active_branch_id;
        const isBranchOverride = options.branchOverrides?.[bpRow.id] !== undefined;
        const bpMeta = parseJson<MetaObject>(bpRow.meta, {});
        const bpNote = typeof bpMeta.note === "string" ? ` — ${bpMeta.note}` : "";
        const ovTag = isBranchOverride ? " [override]" : "";

        lines.push(
          `${indent}${connector}◇ BRANCH_POINT ${bpRow.id} (active: ${activeBranchId}${ovTag})${bpNote}`
        );

        const branches = db
          .prepare(`SELECT id, sequence_id, meta FROM branches WHERE branch_point_id = ? ORDER BY id ASC`)
          .all(bpRow.id) as { id: string; sequence_id: string; meta: string }[];

        branches.forEach((br, bIdx) => {
          const brLast = bIdx === branches.length - 1;
          const brConnector = brLast ? "└─ " : "├─ ";
          const brChildIndent = childIndent + (brLast ? "   " : "│  ");
          const brMeta = parseJson<MetaObject>(br.meta, {});
          const brLabel = typeof brMeta.label === "string" ? ` "${brMeta.label}"` : "";

          if (br.id === activeBranchId) {
            lines.push(`${childIndent}${brConnector}[ACTIVE] ${br.id}${brLabel} -> ${br.sequence_id}`);
            renderSequence(br.sequence_id, brChildIndent);
          } else {
            const preview = summarizeSequenceSpans(br.sequence_id);
            lines.push(
              `${childIndent}${brConnector}[ALT]    ${br.id}${brLabel} -> ${br.sequence_id}  (${preview})`
            );
          }
        });
      }
    });

    visited.delete(sequenceId);
  };

  renderSequence(film.root_sequence_id, "");

  // Overlays section
  const allOverlayRows = db
    .prepare(`SELECT * FROM overlays ORDER BY layer ASC, id ASC`)
    .all() as Record<string, unknown>[];
  const overlayRowMap = new Map<string, Record<string, unknown>>();
  for (const r of allOverlayRows) {
    overlayRowMap.set(String(r.id), r);
  }

  lines.push("");
  lines.push(`OVERLAYS (${plan.overlays.length} active / ${allOverlayRows.length} total):`);

  if (plan.overlays.length === 0) {
    lines.push("└─ (none)");
  } else {
    plan.overlays.forEach((ov, idx) => {
      const isLast = idx === plan.overlays.length - 1;
      const connector = isLast ? "└─ " : "├─ ";
      const childIndent = isLast ? "   " : "│  ";
      const raw = overlayRowMap.get(ov.overlay_id);

      let anchorDesc = "";
      if (raw) {
        const refSpan = String(raw.start_ref_span_id);
        const startEdge = String(raw.start_edge ?? "start");
        const sOff = new RationalTime(Number(raw.start_offset_num ?? 0), Number(raw.start_offset_den ?? 1));
        const sOffStr = sOff.num === 0n ? "" : fmtSignedRat(sOff);

        let startStr: string;
        if (raw.start_event_id) {
          const evId = String(raw.start_event_id);
          const ev = file.getEvent(evId);
          const evLabel = ev ? `:"${ev.label}"` : "";
          startStr = `${refSpan}@${evId}${evLabel}:${startEdge}${sOffStr}`;
        } else {
          startStr = `${refSpan}:${startEdge}${sOffStr}`;
        }

        if (raw.end_ref_span_id) {
          const endSpan = String(raw.end_ref_span_id);
          const endEdge = String(raw.end_edge ?? "end");
          const eOff = new RationalTime(Number(raw.end_offset_num ?? 0), Number(raw.end_offset_den ?? 1));
          const eOffStr = eOff.num === 0n ? "" : fmtSignedRat(eOff);
          anchorDesc = ` (${startStr} .. ${endSpan}:${endEdge}${eOffStr})`;
        } else {
          anchorDesc = ` (${startStr})`;
        }
      }

      lines.push(
        `${connector}[layer ${ov.layer}] ${fmtRange(ov.start, ov.end)} dur=${fmtRat(ov.duration)}s ${ov.overlay_id} anchor=${ov.anchor_source}${anchorDesc}`
      );
      lines.push(`${childIndent}node: ${formatNodeSummary(ov.node)}`);
    });
  }

  // Note inactive overlays if any exist in DB
  const activeOverlayIds = new Set(plan.overlays.map((o) => o.overlay_id));
  const inactiveOverlays = allOverlayRows.filter((r) => !activeOverlayIds.has(String(r.id)));
  if (inactiveOverlays.length > 0) {
    lines.push(
      `Inactive overlays (${inactiveOverlays.length}): ${inactiveOverlays.map((r) => String(r.id)).join(", ")}`
    );
  }

  if (plan.node_choices && plan.node_choices.length > 0) {
    lines.push("");
    lines.push(`CHOICE STACKS (${plan.node_choices.length}):`);
    plan.node_choices.forEach((nc, idx) => {
      const isLast = idx === plan.node_choices!.length - 1;
      const connector = isLast ? "└─ " : "├─ ";
      const childIndent = isLast ? "   " : "│  ";
      const isNodeOverride = options.nodeOverrides?.[nc.choice_node_id] !== undefined;
      const ovTag = isNodeOverride ? " [override]" : "";
      const labelStr = nc.label && nc.label !== nc.choice_node_id ? ` "${nc.label}"` : "";
      lines.push(
        `${connector}CHOICE ${nc.choice_node_id}${labelStr} (active: ${nc.active_take_id}${ovTag})`
      );
      const takeList = nc.available_takes
        .map((t) => {
          const active = t.id === nc.active_take_id;
          const mark = active ? (isNodeOverride ? "*[override]" : "*") : "";
          const tLabel = t.label && t.label !== t.id ? ` "${t.label}"` : "";
          return `${t.id}${mark}(${t.kind}${tLabel})`;
        })
        .join(", ");
      lines.push(`${childIndent}takes: [${takeList}]`);
    });
  }

  if (plan.warnings.length > 0) {
    lines.push("");
    lines.push(`WARNINGS (${plan.warnings.length}):`);
    for (const w of plan.warnings) {
      lines.push(`  ! ${w}`);
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 2. diffPlans & formatPlanDiff (cmd: diff)
// ---------------------------------------------------------------------------

/**
 * Semantically compare two resolved plans (from two different `.cut` files OR two
 * branch/take configurations of the same `.cut` file) with exact rational precision.
 */
export function diffPlans(planA: ResolvedPlan, planB: ResolvedPlan): PlanDiff {
  const duration = makeDelta(planA.duration, planB.duration);

  // Output physical contract changes
  const outputChanges: string[] = [];
  if (planA.output.width !== planB.output.width || planA.output.height !== planB.output.height) {
    outputChanges.push(
      `resolution: ${planA.output.width}x${planA.output.height} -> ${planB.output.width}x${planB.output.height}`
    );
  }
  if (!RationalTime.from(planA.output.fps).eq(RationalTime.from(planB.output.fps))) {
    outputChanges.push(`fps: ${fmtRat(planA.output.fps)} -> ${fmtRat(planB.output.fps)}`);
  }
  if (planA.output.color_space !== planB.output.color_space) {
    outputChanges.push(`color_space: ${planA.output.color_space} -> ${planB.output.color_space}`);
  }
  if (planA.output.sample_rate !== planB.output.sample_rate || planA.output.channels !== planB.output.channels) {
    outputChanges.push(
      `audio: ${planA.output.sample_rate}Hz/${planA.output.channels}ch -> ${planB.output.sample_rate}Hz/${planB.output.channels}ch`
    );
  }
  if (planA.output.target_lufs !== planB.output.target_lufs) {
    outputChanges.push(`target_lufs: ${planA.output.target_lufs} -> ${planB.output.target_lufs}`);
  }

  // Branch differences
  const branchA = new Map(planA.branch_choices.map((b) => [b.branch_point_id, b]));
  const branchB = new Map(planB.branch_choices.map((b) => [b.branch_point_id, b]));
  const allBranchIds = Array.from(new Set([...branchA.keys(), ...branchB.keys()]));
  const branches: BranchDiffEntry[] = [];

  for (const bpId of allBranchIds) {
    const a = branchA.get(bpId);
    const b = branchB.get(bpId);
    if (!a && b) {
      branches.push({
        kind: "added",
        branch_point_id: bpId,
        from_branch_id: null,
        to_branch_id: b.branch_id,
        from_sequence_id: null,
        to_sequence_id: b.sequence_id,
      });
    } else if (a && !b) {
      branches.push({
        kind: "removed",
        branch_point_id: bpId,
        from_branch_id: a.branch_id,
        to_branch_id: null,
        from_sequence_id: a.sequence_id,
        to_sequence_id: null,
      });
    } else if (a && b && (a.branch_id !== b.branch_id || a.sequence_id !== b.sequence_id)) {
      branches.push({
        kind: "changed",
        branch_point_id: bpId,
        from_branch_id: a.branch_id,
        to_branch_id: b.branch_id,
        from_sequence_id: a.sequence_id,
        to_sequence_id: b.sequence_id,
      });
    }
  }

  // Choice stack (Universal Take Stack) differences
  const choiceA = new Map((planA.node_choices ?? []).map((c) => [c.choice_node_id, c]));
  const choiceB = new Map((planB.node_choices ?? []).map((c) => [c.choice_node_id, c]));
  const allChoiceIds = Array.from(new Set([...choiceA.keys(), ...choiceB.keys()]));
  const nodeChoices: NodeChoiceDiffEntry[] = [];

  for (const choiceId of allChoiceIds) {
    const a = choiceA.get(choiceId);
    const b = choiceB.get(choiceId);
    if (!a && b) {
      nodeChoices.push({
        kind: "added",
        choice_node_id: choiceId,
        label: b.label,
        from_take_id: null,
        to_take_id: b.active_take_id,
      });
    } else if (a && !b) {
      nodeChoices.push({
        kind: "removed",
        choice_node_id: choiceId,
        label: a.label,
        from_take_id: a.active_take_id,
        to_take_id: null,
      });
    } else if (a && b && a.active_take_id !== b.active_take_id) {
      nodeChoices.push({
        kind: "changed",
        choice_node_id: choiceId,
        label: b.label || a.label,
        from_take_id: a.active_take_id,
        to_take_id: b.active_take_id,
      });
    }
  }

  // Span differences (preserve timeline order: A order then newly added in B)
  const spanA = new Map(planA.spans.map((s) => [s.span_id, s]));
  const spanB = new Map(planB.spans.map((s) => [s.span_id, s]));
  const orderedSpanIds: string[] = [];
  const seenSpans = new Set<string>();
  for (const s of planA.spans) {
    orderedSpanIds.push(s.span_id);
    seenSpans.add(s.span_id);
  }
  for (const s of planB.spans) {
    if (!seenSpans.has(s.span_id)) {
      orderedSpanIds.push(s.span_id);
      seenSpans.add(s.span_id);
    }
  }

  const spans: SpanDiffEntry[] = [];
  for (const spanId of orderedSpanIds) {
    const a = spanA.get(spanId);
    const b = spanB.get(spanId);
    if (!a && b) {
      spans.push({
        kind: "added",
        span_id: spanId,
        take_id: b.take_id,
        sequence_id: b.sequence_id,
        start: b.start,
        end: b.end,
        duration: b.duration,
      });
    } else if (a && !b) {
      spans.push({
        kind: "removed",
        span_id: spanId,
        take_id: a.take_id,
        sequence_id: a.sequence_id,
        start: a.start,
        end: a.end,
        duration: a.duration,
      });
    } else if (a && b) {
      const takeChanged = a.take_id !== b.take_id;
      const sequenceChanged = a.sequence_id !== b.sequence_id;
      const startShift = makeDelta(a.start, b.start);
      const endShift = makeDelta(a.end, b.end);
      const durationDelta = makeDelta(a.duration, b.duration);
      const nodesChanged = JSON.stringify(canonicalize(a.nodes)) !== JSON.stringify(canonicalize(b.nodes));

      if (
        takeChanged ||
        sequenceChanged ||
        !isZeroDelta(startShift) ||
        !isZeroDelta(endShift) ||
        !isZeroDelta(durationDelta) ||
        nodesChanged
      ) {
        spans.push({
          kind: "changed",
          span_id: spanId,
          take_changed: takeChanged,
          from_take_id: a.take_id,
          to_take_id: b.take_id,
          sequence_changed: sequenceChanged,
          from_sequence_id: a.sequence_id,
          to_sequence_id: b.sequence_id,
          start_shift: startShift,
          end_shift: endShift,
          duration_delta: durationDelta,
          nodes_changed: nodesChanged,
        });
      }
    }
  }

  // Overlay differences
  const ovA = new Map<string, ResolvedOverlay>(planA.overlays.map((o) => [o.overlay_id, o]));
  const ovB = new Map<string, ResolvedOverlay>(planB.overlays.map((o) => [o.overlay_id, o]));
  const allOverlayIds = Array.from(new Set([...ovA.keys(), ...ovB.keys()])).sort();
  const overlays: OverlayDiffEntry[] = [];

  for (const ovId of allOverlayIds) {
    const a = ovA.get(ovId);
    const b = ovB.get(ovId);
    if (!a && b) {
      overlays.push({
        kind: "added",
        overlay_id: ovId,
        layer: b.layer,
        start: b.start,
        end: b.end,
        duration: b.duration,
        anchor_source: b.anchor_source,
      });
    } else if (a && !b) {
      overlays.push({
        kind: "removed",
        overlay_id: ovId,
        layer: a.layer,
        start: a.start,
        end: a.end,
        duration: a.duration,
        anchor_source: a.anchor_source,
      });
    } else if (a && b) {
      const startShift = makeDelta(a.start, b.start);
      const endShift = makeDelta(a.end, b.end);
      const durationDelta = makeDelta(a.duration, b.duration);
      const anchorChanged = a.anchor_source !== b.anchor_source;
      const layerChanged = a.layer !== b.layer;
      const nodeChanged = JSON.stringify(canonicalize(a.node)) !== JSON.stringify(canonicalize(b.node));

      if (
        !isZeroDelta(startShift) ||
        !isZeroDelta(endShift) ||
        !isZeroDelta(durationDelta) ||
        anchorChanged ||
        layerChanged ||
        nodeChanged
      ) {
        overlays.push({
          kind: "changed",
          overlay_id: ovId,
          from_layer: a.layer,
          to_layer: b.layer,
          start_shift: startShift,
          end_shift: endShift,
          duration_delta: durationDelta,
          anchor_source_changed: anchorChanged,
          from_anchor_source: a.anchor_source,
          to_anchor_source: b.anchor_source,
          node_changed: nodeChanged,
        });
      }
    }
  }

  const identical =
    isZeroDelta(duration) &&
    outputChanges.length === 0 &&
    branches.length === 0 &&
    nodeChoices.length === 0 &&
    spans.length === 0 &&
    overlays.length === 0;

  return {
    film_a_id: planA.film_id,
    film_b_id: planB.film_id,
    identical,
    duration,
    branches,
    ...(nodeChoices.length > 0 ? { node_choices: nodeChoices } : {}),
    spans,
    overlays,
    output_changes: outputChanges,
  };
}

/** Format a `PlanDiff` into a crisp, human- and LLM-readable semantic diff report. */
export function formatPlanDiff(diff: PlanDiff): string {
  const lines: string[] = [];
  const headerIds =
    diff.film_a_id === diff.film_b_id ? diff.film_a_id : `${diff.film_a_id} -> ${diff.film_b_id}`;
  lines.push(`CUTFILE PLAN DIFF: ${headerIds}`);

  const durDeltaStr = isZeroDelta(diff.duration)
    ? "0/1s (0.000s, unchanged)"
    : `${fmtSignedRat(diff.duration.delta)} (${fmtSignedSec(diff.duration.delta)})`;
  lines.push(
    `Duration: ${fmtRat(diff.duration.from)}s (${fmtSec(diff.duration.from)}) -> ${fmtRat(diff.duration.to)}s (${fmtSec(diff.duration.to)}) | delta: ${durDeltaStr}`
  );

  if (diff.identical) {
    lines.push("Status: IDENTICAL (no branch, choice, span, overlay, or output differences)");
    return lines.join("\n");
  }

  if (diff.output_changes.length > 0) {
    lines.push("");
    lines.push(`OUTPUT CHANGES (${diff.output_changes.length}):`);
    for (const c of diff.output_changes) {
      lines.push(`  ~ ${c}`);
    }
  }

  if (diff.branches.length > 0) {
    lines.push("");
    lines.push(`BRANCHES (${diff.branches.length}):`);
    for (const b of diff.branches) {
      if (b.kind === "added") {
        lines.push(`  + ${b.branch_point_id}: ${b.to_branch_id} (${b.to_sequence_id})`);
      } else if (b.kind === "removed") {
        lines.push(`  - ${b.branch_point_id}: ${b.from_branch_id} (${b.from_sequence_id})`);
      } else {
        lines.push(
          `  ~ ${b.branch_point_id}: ${b.from_branch_id} (${b.from_sequence_id}) -> ${b.to_branch_id} (${b.to_sequence_id})`
        );
      }
    }
  }

  if (diff.node_choices && diff.node_choices.length > 0) {
    lines.push("");
    lines.push(`CHOICE STACKS (${diff.node_choices.length}):`);
    for (const c of diff.node_choices) {
      const labelStr = c.label && c.label !== c.choice_node_id ? ` "${c.label}"` : "";
      if (c.kind === "added") {
        lines.push(`  + ${c.choice_node_id}${labelStr}: ${c.to_take_id}`);
      } else if (c.kind === "removed") {
        lines.push(`  - ${c.choice_node_id}${labelStr}: ${c.from_take_id}`);
      } else {
        lines.push(`  ~ ${c.choice_node_id}${labelStr}: ${c.from_take_id} -> ${c.to_take_id}`);
      }
    }
  }

  if (diff.spans.length > 0) {
    lines.push("");
    lines.push(`SPANS (${diff.spans.length}):`);
    for (const s of diff.spans) {
      if (s.kind === "added") {
        lines.push(
          `  + ${s.span_id} (take=${s.take_id}, seq=${s.sequence_id}) ${fmtRange(s.start, s.end)} dur=${fmtRat(s.duration)}s`
        );
      } else if (s.kind === "removed") {
        lines.push(
          `  - ${s.span_id} (take=${s.take_id}, seq=${s.sequence_id}) ${fmtRange(s.start, s.end)} dur=${fmtRat(s.duration)}s`
        );
      } else {
        const changes: string[] = [];
        if (s.take_changed) {
          changes.push(`take ${s.from_take_id} -> ${s.to_take_id}`);
        }
        if (s.sequence_changed) {
          changes.push(`seq ${s.from_sequence_id} -> ${s.to_sequence_id}`);
        }
        if (!isZeroDelta(s.duration_delta)) {
          changes.push(
            `dur ${fmtRat(s.duration_delta.from)}s -> ${fmtRat(s.duration_delta.to)}s (${fmtSignedRat(s.duration_delta.delta)} / ${fmtSignedSec(s.duration_delta.delta)})`
          );
        }
        if (!isZeroDelta(s.start_shift)) {
          changes.push(
            `shifted ${fmtSignedRat(s.start_shift.delta)} (${fmtSignedSec(s.start_shift.delta)}) [${fmtSec(s.start_shift.from)}->${fmtSec(s.end_shift.from)}] => [${fmtSec(s.start_shift.to)}->${fmtSec(s.end_shift.to)}]`
          );
        }
        if (s.nodes_changed && !s.take_changed) {
          changes.push("nodes modified");
        }
        lines.push(`  ~ ${s.span_id}: ${changes.join(" | ")}`);
      }
    }
  }

  if (diff.overlays.length > 0) {
    lines.push("");
    lines.push(`OVERLAYS (${diff.overlays.length}):`);
    for (const o of diff.overlays) {
      if (o.kind === "added") {
        lines.push(
          `  + ${o.overlay_id} [layer ${o.layer}] ${fmtRange(o.start, o.end)} dur=${fmtRat(o.duration)}s (anchor=${o.anchor_source})`
        );
      } else if (o.kind === "removed") {
        lines.push(
          `  - ${o.overlay_id} [layer ${o.layer}] ${fmtRange(o.start, o.end)} dur=${fmtRat(o.duration)}s (anchor=${o.anchor_source})`
        );
      } else {
        const changes: string[] = [];
        const startMoved = !isZeroDelta(o.start_shift);
        const endMoved = !isZeroDelta(o.end_shift);
        const durChanged = !isZeroDelta(o.duration_delta);

        if (startMoved && !durChanged) {
          changes.push(
            `shifted ${fmtSignedRat(o.start_shift.delta)} (${fmtSignedSec(o.start_shift.delta)}) [${fmtRat(o.start_shift.from)}..${fmtRat(o.end_shift.from)}s] -> [${fmtRat(o.start_shift.to)}..${fmtRat(o.end_shift.to)}s]`
          );
        } else {
          if (startMoved) {
            changes.push(
              `start shifted ${fmtSignedRat(o.start_shift.delta)} (${fmtSignedSec(o.start_shift.delta)})`
            );
          }
          if (endMoved) {
            changes.push(`end shifted ${fmtSignedRat(o.end_shift.delta)} (${fmtSignedSec(o.end_shift.delta)})`);
          }
          if (durChanged) {
            changes.push(
              `dur ${fmtRat(o.duration_delta.from)}s -> ${fmtRat(o.duration_delta.to)}s (${fmtSignedRat(o.duration_delta.delta)} / ${fmtSignedSec(o.duration_delta.delta)})`
            );
          }
        }
        if (o.from_layer !== o.to_layer) {
          changes.push(`layer ${o.from_layer} -> ${o.to_layer}`);
        }
        if (o.anchor_source_changed) {
          changes.push(`anchor ${o.from_anchor_source} -> ${o.to_anchor_source}`);
        }
        if (o.node_changed) {
          changes.push("node modified");
        }
        lines.push(`  ~ ${o.overlay_id} ${changes.join(" | ")}`);
      }
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 3. dumpFilmToJson (cmd: dump)
// ---------------------------------------------------------------------------

/**
 * Export the complete relational `.cut` database (including base64-encoded blobs)
 * into a canonical, deterministic JSON object suitable for plain-text backup or Git snapshots.
 */
export function dumpFilmToJson(file: Cutfile): CutfileDump {
  const db = file.db;

  const filmRow = db.prepare(`SELECT * FROM film LIMIT 1`).get() as Record<string, unknown> | undefined;
  if (!filmRow) {
    throw new Error("Cannot dump Cutfile file: missing film row");
  }

  const film: CutfileDumpFilm = {
    id: String(filmRow.id),
    schema_version: String(filmRow.schema_version),
    root_sequence_id: String(filmRow.root_sequence_id),
    width: Number(filmRow.width),
    height: Number(filmRow.height),
    fps_num: Number(filmRow.fps_num),
    fps_den: Number(filmRow.fps_den),
    color_space: String(filmRow.color_space),
    sample_rate: Number(filmRow.sample_rate),
    channels: Number(filmRow.channels),
    target_lufs: Number(filmRow.target_lufs),
    meta: canonicalize(parseJson<MetaObject>(filmRow.meta, {})) as MetaObject,
  };

  const blobs: CutfileDumpBlob[] = (
    db.prepare(`SELECT sha256, mime, byte_length, data, created_at FROM blobs ORDER BY sha256 ASC`).all() as Record<
      string,
      unknown
    >[]
  ).map((r) => ({
    sha256: String(r.sha256),
    mime: String(r.mime),
    byte_length: Number(r.byte_length),
    data_base64: Buffer.from(r.data as Uint8Array).toString("base64"),
    created_at: String(r.created_at),
  }));

  const assets: CutfileDumpAsset[] = (
    db.prepare(`SELECT * FROM assets ORDER BY id ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    id: String(r.id),
    kind: r.kind as AssetKind,
    uri: (r.uri as string | null) ?? null,
    proxy_uri: (r.proxy_uri as string | null) ?? null,
    blob_sha256: (r.blob_sha256 as string | null) ?? null,
    sha256: (r.sha256 as string | null) ?? null,
    engine: (r.engine as string | null) ?? null,
    width: r.width != null ? Number(r.width) : null,
    height: r.height != null ? Number(r.height) : null,
    fps_num: r.fps_num != null ? Number(r.fps_num) : null,
    fps_den: r.fps_den != null ? Number(r.fps_den) : null,
    sample_rate: r.sample_rate != null ? Number(r.sample_rate) : null,
    channels: r.channels != null ? Number(r.channels) : null,
    color_space: (r.color_space as string | null) ?? null,
    duration_num: r.duration_num != null ? Number(r.duration_num) : null,
    duration_den: r.duration_den != null ? Number(r.duration_den) : null,
    start_tc: (r.start_tc as string | null) ?? null,
    meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
  }));

  const events: CutfileDumpEvent[] = (
    db.prepare(`SELECT * FROM events ORDER BY id ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    id: String(r.id),
    asset_id: String(r.asset_id),
    kind: String(r.kind),
    label: String(r.label),
    in_num: Number(r.in_num),
    in_den: Number(r.in_den),
    out_num: Number(r.out_num),
    out_den: Number(r.out_den),
    meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
  }));

  const sequences: CutfileDumpSequence[] = (
    db.prepare(`SELECT * FROM sequences ORDER BY id ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    id: String(r.id),
    meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
  }));

  const spans: CutfileDumpSpan[] = (
    db.prepare(`SELECT * FROM spans ORDER BY id ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    id: String(r.id),
    active_take_id: String(r.active_take_id),
    meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
  }));

  const takes: CutfileDumpTake[] = (
    db.prepare(`SELECT * FROM takes ORDER BY span_id ASC, id ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    id: String(r.id),
    span_id: String(r.span_id),
    duration_num: Number(r.duration_num),
    duration_den: Number(r.duration_den),
    meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
  }));

  const branch_points: CutfileDumpBranchPoint[] = (
    db.prepare(`SELECT * FROM branch_points ORDER BY id ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    id: String(r.id),
    active_branch_id: String(r.active_branch_id),
    meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
  }));

  const branches: CutfileDumpBranch[] = (
    db.prepare(`SELECT * FROM branches ORDER BY branch_point_id ASC, id ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    id: String(r.id),
    branch_point_id: String(r.branch_point_id),
    sequence_id: String(r.sequence_id),
    meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
  }));

  const sequence_items: CutfileDumpSequenceItem[] = (
    db.prepare(`SELECT * FROM sequence_items ORDER BY sequence_id ASC, ord ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    sequence_id: String(r.sequence_id),
    ord: Number(r.ord),
    item_kind: r.item_kind as SequenceItemKind,
    item_id: String(r.item_id),
  }));

  const overlays: CutfileDumpOverlay[] = (
    db.prepare(`SELECT * FROM overlays ORDER BY id ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    id: String(r.id),
    layer: Number(r.layer),
    start_ref_span_id: String(r.start_ref_span_id),
    start_event_id: (r.start_event_id as string | null) ?? null,
    start_edge: r.start_edge as AnchorEdge,
    start_offset_num: Number(r.start_offset_num),
    start_offset_den: Number(r.start_offset_den),
    start_fallback_num: r.start_fallback_num != null ? Number(r.start_fallback_num) : null,
    start_fallback_den: r.start_fallback_den != null ? Number(r.start_fallback_den) : null,
    duration_num: r.duration_num != null ? Number(r.duration_num) : null,
    duration_den: r.duration_den != null ? Number(r.duration_den) : null,
    end_ref_span_id: (r.end_ref_span_id as string | null) ?? null,
    end_event_id: (r.end_event_id as string | null) ?? null,
    end_edge: (r.end_edge as AnchorEdge | null) ?? null,
    end_offset_num: Number(r.end_offset_num),
    end_offset_den: Number(r.end_offset_den),
    meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
  }));

  const nodes: CutfileDumpNode[] = (
    db.prepare(`SELECT * FROM nodes ORDER BY id ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    id: String(r.id),
    owner_kind: r.owner_kind as "take" | "overlay" | "node",
    span_id: (r.span_id as string | null) ?? null,
    take_id: (r.take_id as string | null) ?? null,
    overlay_id: (r.overlay_id as string | null) ?? null,
    parent_node_id: (r.parent_node_id as string | null) ?? null,
    ord: Number(r.ord),
    kind: r.kind as NodeKind,
    layer: Number(r.layer),
    asset_id: (r.asset_id as string | null) ?? null,
    in_num: r.in_num != null ? Number(r.in_num) : null,
    in_den: r.in_den != null ? Number(r.in_den) : null,
    out_num: r.out_num != null ? Number(r.out_num) : null,
    out_den: r.out_den != null ? Number(r.out_den) : null,
    rate_num: Number(r.rate_num),
    rate_den: Number(r.rate_den),
    op_name: (r.op_name as string | null) ?? null,
    params: canonicalize(parseJson<Record<string, unknown>>(r.params, {})) as Record<string, unknown>,
    meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
  }));

  const locks: CutfileDumpLock[] = (
    db.prepare(`SELECT * FROM locks ORDER BY node_id ASC, input_hash ASC`).all() as Record<string, unknown>[]
  ).map((r) => ({
    node_id: String(r.node_id),
    input_hash: String(r.input_hash),
    blob_sha256: (r.blob_sha256 as string | null) ?? null,
    cached_uri: (r.cached_uri as string | null) ?? null,
    sha256: String(r.sha256),
    locked_at: String(r.locked_at),
    meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
  }));

  const revisions: CutfileDumpRevision[] = tableExists(db, "revisions")
    ? (
        db
          .prepare(`SELECT id, parent_id, created_at, author, message, snapshot_json, meta FROM revisions ORDER BY rowid ASC`)
          .all() as Record<string, unknown>[]
      ).map((r) => ({
        id: String(r.id),
        parent_id: r.parent_id != null ? String(r.parent_id) : null,
        created_at: String(r.created_at),
        author: String(r.author ?? ""),
        message: String(r.message),
        snapshot_json: String(r.snapshot_json),
        meta: canonicalize(parseJson<MetaObject>(r.meta, {})) as MetaObject,
      }))
    : [];

  return {
    format: "cutfile-dump/v1",
    schema_version: film.schema_version,
    film,
    blobs,
    assets,
    events,
    sequences,
    spans,
    takes,
    branch_points,
    branches,
    sequence_items,
    overlays,
    nodes,
    locks,
    revisions,
  };
}

// ---------------------------------------------------------------------------
// 4. loadFilmFromJson (cmd: load)
// ---------------------------------------------------------------------------

/** Topologically sort nodes so every parent node is inserted before its children. */
function sortNodesForInsert(nodes: CutfileDumpNode[]): CutfileDumpNode[] {
  const remaining = [...nodes];
  const inserted = new Set<string>();
  const ordered: CutfileDumpNode[] = [];

  while (remaining.length > 0) {
    let progressed = false;
    for (let i = 0; i < remaining.length; ) {
      const n = remaining[i];
      if (n.parent_node_id === null || inserted.has(n.parent_node_id)) {
        ordered.push(n);
        inserted.add(n.id);
        remaining.splice(i, 1);
        progressed = true;
      } else {
        i++;
      }
    }
    if (!progressed) {
      const stuck = remaining.map((n) => `${n.id}(parent=${n.parent_node_id})`).join(", ");
      throw new Error(`Cannot load nodes: dangling or cyclic parent_node_id references: ${stuck}`);
    }
  }

  return ordered;
}

/**
 * Reconstruct a valid `CUT1` `.cut` SQLite file losslessly from a `CutfileDump` JSON object.
 * Returns the open `Cutfile` handle (caller is responsible for closing it).
 */
export function loadFilmFromJson(outRxdPath: string, dump: CutfileDump): Cutfile {
  if (!dump || dump.format !== "cutfile-dump/v1" || !dump.film) {
    throw new Error(`Invalid Cutfile dump object: expected format 'cutfile-dump/v1'`);
  }

  if (outRxdPath !== ":memory:") {
    mkdirSync(dirname(resolvePath(outRxdPath)), { recursive: true });
    rmSync(outRxdPath, { force: true });
    rmSync(`${outRxdPath}-wal`, { force: true });
    rmSync(`${outRxdPath}-shm`, { force: true });
  }

  const f = dump.film;
  const file = Cutfile.create(outRxdPath, {
    id: f.id,
    schema_version: f.schema_version,
    root_sequence_id: f.root_sequence_id,
    width: f.width,
    height: f.height,
    fps: { num: f.fps_num, den: f.fps_den },
    color_space: f.color_space,
    sample_rate: f.sample_rate,
    channels: f.channels,
    target_lufs: f.target_lufs,
    meta: f.meta ?? {},
  });

  const db = file.db;
  try {
    db.exec("BEGIN");

    // 1. Blobs (verify integrity and preserve created_at)
    const insertBlob = db.prepare(`
      INSERT INTO blobs (sha256, mime, byte_length, data, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const b of dump.blobs ?? []) {
      const bytes = Buffer.from(b.data_base64, "base64");
      const actualSha = sha256Hex(bytes);
      if (actualSha !== b.sha256) {
        throw new Error(`Blob SHA-256 mismatch on load: expected ${b.sha256}, computed ${actualSha}`);
      }
      if (bytes.byteLength !== b.byte_length) {
        throw new Error(
          `Blob byte_length mismatch for ${b.sha256}: expected ${b.byte_length}, got ${bytes.byteLength}`
        );
      }
      insertBlob.run(b.sha256, b.mime, b.byte_length, bytes, b.created_at);
    }

    // 2. Assets
    const insertAsset = db.prepare(`
      INSERT INTO assets (
        id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
        width, height, fps_num, fps_den, sample_rate, channels,
        color_space, duration_num, duration_den, start_tc, meta
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const a of dump.assets ?? []) {
      insertAsset.run(
        a.id,
        a.kind,
        a.uri ?? null,
        a.proxy_uri ?? null,
        a.blob_sha256 ?? null,
        a.sha256 ?? null,
        a.engine ?? null,
        a.width ?? null,
        a.height ?? null,
        a.fps_num ?? null,
        a.fps_den ?? null,
        a.sample_rate ?? null,
        a.channels ?? null,
        a.color_space ?? null,
        a.duration_num ?? null,
        a.duration_den ?? null,
        a.start_tc ?? null,
        JSON.stringify(a.meta ?? {})
      );
    }

    // 3. Events
    const insertEvent = db.prepare(`
      INSERT INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const e of dump.events ?? []) {
      insertEvent.run(
        e.id,
        e.asset_id,
        e.kind,
        e.label,
        e.in_num,
        e.in_den,
        e.out_num,
        e.out_den,
        JSON.stringify(e.meta ?? {})
      );
    }

    // 4. Sequences (OR REPLACE updates the root_sequence_id stub created by Cutfile.create)
    const insertSeq = db.prepare(`INSERT OR REPLACE INTO sequences (id, meta) VALUES (?, ?)`);
    for (const s of dump.sequences ?? []) {
      insertSeq.run(s.id, JSON.stringify(s.meta ?? {}));
    }

    // 5. Spans
    const insertSpan = db.prepare(`INSERT INTO spans (id, active_take_id, meta) VALUES (?, ?, ?)`);
    for (const sp of dump.spans ?? []) {
      insertSpan.run(sp.id, sp.active_take_id, JSON.stringify(sp.meta ?? {}));
    }

    // 6. Takes
    const insertTake = db.prepare(`
      INSERT INTO takes (id, span_id, duration_num, duration_den, meta)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const tk of dump.takes ?? []) {
      insertTake.run(tk.id, tk.span_id, tk.duration_num, tk.duration_den, JSON.stringify(tk.meta ?? {}));
    }

    // 7. Branch points
    const insertBp = db.prepare(`INSERT INTO branch_points (id, active_branch_id, meta) VALUES (?, ?, ?)`);
    for (const bp of dump.branch_points ?? []) {
      insertBp.run(bp.id, bp.active_branch_id, JSON.stringify(bp.meta ?? {}));
    }

    // 8. Branches
    const insertBranch = db.prepare(`
      INSERT INTO branches (id, branch_point_id, sequence_id, meta)
      VALUES (?, ?, ?, ?)
    `);
    for (const br of dump.branches ?? []) {
      insertBranch.run(br.id, br.branch_point_id, br.sequence_id, JSON.stringify(br.meta ?? {}));
    }

    // 9. Sequence items
    const insertSeqItem = db.prepare(`
      INSERT INTO sequence_items (sequence_id, ord, item_kind, item_id)
      VALUES (?, ?, ?, ?)
    `);
    for (const si of dump.sequence_items ?? []) {
      insertSeqItem.run(si.sequence_id, si.ord, si.item_kind, si.item_id);
    }

    // 10. Overlays
    const insertOverlay = db.prepare(`
      INSERT INTO overlays (
        id, layer,
        start_ref_span_id, start_event_id, start_edge,
        start_offset_num, start_offset_den,
        start_fallback_num, start_fallback_den,
        duration_num, duration_den,
        end_ref_span_id, end_event_id, end_edge,
        end_offset_num, end_offset_den,
        meta
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const ov of dump.overlays ?? []) {
      insertOverlay.run(
        ov.id,
        ov.layer,
        ov.start_ref_span_id,
        ov.start_event_id ?? null,
        ov.start_edge,
        ov.start_offset_num,
        ov.start_offset_den,
        ov.start_fallback_num ?? null,
        ov.start_fallback_den ?? null,
        ov.duration_num ?? null,
        ov.duration_den ?? null,
        ov.end_ref_span_id ?? null,
        ov.end_event_id ?? null,
        ov.end_edge ?? null,
        ov.end_offset_num,
        ov.end_offset_den,
        JSON.stringify(ov.meta ?? {})
      );
    }

    // 11. Nodes (topologically sorted so parent_node_id FK is always satisfied)
    const insertNode = db.prepare(`
      INSERT INTO nodes (
        id, owner_kind, span_id, take_id, overlay_id, parent_node_id, ord,
        kind, layer, asset_id, in_num, in_den, out_num, out_den,
        rate_num, rate_den, op_name, params, meta
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const n of sortNodesForInsert(dump.nodes ?? [])) {
      insertNode.run(
        n.id,
        n.owner_kind,
        n.span_id ?? null,
        n.take_id ?? null,
        n.overlay_id ?? null,
        n.parent_node_id ?? null,
        n.ord,
        n.kind,
        n.layer,
        n.asset_id ?? null,
        n.in_num ?? null,
        n.in_den ?? null,
        n.out_num ?? null,
        n.out_den ?? null,
        n.rate_num,
        n.rate_den,
        n.op_name ?? null,
        JSON.stringify(n.params ?? {}),
        JSON.stringify(n.meta ?? {})
      );
    }

    // 12. Locks (preserve locked_at)
    const insertLock = db.prepare(`
      INSERT INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const lk of dump.locks ?? []) {
      insertLock.run(
        lk.node_id,
        lk.input_hash,
        lk.blob_sha256 ?? null,
        lk.cached_uri ?? null,
        lk.sha256,
        lk.locked_at,
        JSON.stringify(lk.meta ?? {})
      );
    }

    // 13. Revisions (preserve rowid order and parent_id FK integrity; optional for backwards compatibility)
    if (dump.revisions && dump.revisions.length > 0) {
      db.exec("PRAGMA defer_foreign_keys = ON;");
      const insertRevision = db.prepare(`
        INSERT INTO revisions (id, parent_id, created_at, author, message, snapshot_json, meta)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const rev of dump.revisions) {
        insertRevision.run(
          rev.id,
          rev.parent_id ?? null,
          rev.created_at,
          rev.author ?? "",
          rev.message,
          rev.snapshot_json,
          JSON.stringify(rev.meta ?? {})
        );
      }
    }

    db.exec("COMMIT");
    return file;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    file.close();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 5. queryStats & formatFilmStats (cmd: info)
// ---------------------------------------------------------------------------

/** Return structural, media, blob, event, and superposition statistics for a `.cut` file. */
export function queryStats(file: Cutfile): FilmStats {
  const db = file.db;
  const film = file.getFilm();
  const plan = resolveFilm(file);

  const countOf = (table: string): number => {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
    return Number(row.c);
  };

  const groupCounts = (table: string, col: string): Record<string, number> => {
    const rows = db
      .prepare(`SELECT ${col} AS k, COUNT(*) AS c FROM ${table} GROUP BY ${col} ORDER BY ${col} ASC`)
      .all() as { k: string; c: number }[];
    const out: Record<string, number> = {};
    for (const r of rows) {
      out[String(r.k)] = Number(r.c);
    }
    return out;
  };

  const blobAgg = db
    .prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(byte_length), 0) AS total_bytes FROM blobs`)
    .get() as { c: number; total_bytes: number };

  const fps = RationalTime.from(film.fps);

  return {
    film_id: film.id,
    title: typeof film.meta.title === "string" ? film.meta.title : null,
    schema_version: film.schema_version,
    root_sequence_id: film.root_sequence_id,
    resolution: { width: film.width, height: film.height },
    fps: fps.toTuple(),
    fps_float: fps.toSeconds(),
    color_space: film.color_space,
    audio: {
      sample_rate: film.sample_rate,
      channels: film.channels,
      target_lufs: film.target_lufs,
    },
    resolved_duration: plan.duration,
    resolved_duration_seconds: plan.duration_seconds,
    counts: {
      assets: countOf("assets"),
      assets_by_kind: groupCounts("assets", "kind"),
      blobs: Number(blobAgg.c),
      blob_total_bytes: Number(blobAgg.total_bytes),
      events: countOf("events"),
      events_by_kind: groupCounts("events", "kind"),
      sequences: countOf("sequences"),
      spans: countOf("spans"),
      takes: countOf("takes"),
      branch_points: countOf("branch_points"),
      branches: countOf("branches"),
      overlays: countOf("overlays"),
      nodes: countOf("nodes"),
      nodes_by_kind: groupCounts("nodes", "kind"),
      locks: countOf("locks"),
      revisions: tableExists(db, "revisions") ? countOf("revisions") : 0,
    },
  };
}

/** Format `FilmStats` into a concise human- and LLM-readable summary. */
export function formatFilmStats(stats: FilmStats): string {
  const fmtMap = (m: Record<string, number>): string => {
    const entries = Object.entries(m);
    if (entries.length === 0) return "none";
    return entries.map(([k, v]) => `${k}=${v}`).join(", ");
  };

  const lines: string[] = [
    `CUTFILE INFO: ${stats.title ?? stats.film_id} (${stats.film_id})`,
    `Schema: ${stats.schema_version} | Root Sequence: ${stats.root_sequence_id}`,
    `Video: ${stats.resolution.width}x${stats.resolution.height} @ ${fmtRat(stats.fps)} fps (${stats.fps_float.toFixed(3)}) [${stats.color_space}]`,
    `Audio: ${stats.audio.sample_rate} Hz, ${stats.audio.channels}ch, target ${stats.audio.target_lufs.toFixed(1)} LUFS`,
    `Resolved Duration (default): ${fmtRat(stats.resolved_duration)}s (${stats.resolved_duration_seconds.toFixed(3)}s)`,
    `Assets:        ${stats.counts.assets} (${fmtMap(stats.counts.assets_by_kind)})`,
    `Blobs:         ${stats.counts.blobs} (${formatBytes(stats.counts.blob_total_bytes)}, ${stats.counts.blob_total_bytes} bytes)`,
    `Events:        ${stats.counts.events} (${fmtMap(stats.counts.events_by_kind)})`,
    `Sequences:     ${stats.counts.sequences}`,
    `Spans / Takes: ${stats.counts.spans} spans, ${stats.counts.takes} takes`,
    `Branches:      ${stats.counts.branch_points} branch_points, ${stats.counts.branches} branches`,
    `Overlays:      ${stats.counts.overlays}`,
    `Nodes:         ${stats.counts.nodes} (${fmtMap(stats.counts.nodes_by_kind)})`,
    `Locks:         ${stats.counts.locks}`,
    `Revisions:     ${stats.counts.revisions}`,
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

interface ParsedCliArgs {
  positional: string[];
  json: boolean;
  outPath: string | null;
  optionsA: ResolveOptions;
  optionsB: ResolveOptions;
}

function parseCliArgs(args: string[]): ParsedCliArgs {
  const positional: string[] = [];
  let json = false;
  let outPath: string | null = null;
  const takeA: Record<string, string> = {};
  const branchA: Record<string, string> = {};
  const nodeA: Record<string, string> = {};
  const takeB: Record<string, string> = {};
  const branchB: Record<string, string> = {};
  const nodeB: Record<string, string> = {};

  const parsePair = (raw: string, flag: string): [string, string] => {
    const idx = raw.indexOf("=");
    if (idx <= 0 || idx === raw.length - 1) {
      throw new Error(`Invalid ${flag} value '${raw}': expected key=value`);
    }
    return [raw.slice(0, idx), raw.slice(idx + 1)];
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") {
      json = true;
    } else if ((a === "-o" || a === "--out") && args[i + 1]) {
      outPath = args[++i];
    } else if (a.startsWith("--out=")) {
      outPath = a.slice("--out=".length);
    } else if ((a === "--take" || a === "--take-b") && args[i + 1]) {
      const [k, v] = parsePair(args[++i], a);
      takeB[k] = v;
    } else if (a.startsWith("--take=")) {
      const [k, v] = parsePair(a.slice("--take=".length), "--take");
      takeB[k] = v;
    } else if (a.startsWith("--take-b=")) {
      const [k, v] = parsePair(a.slice("--take-b=".length), "--take-b");
      takeB[k] = v;
    } else if ((a === "--branch" || a === "--branch-b") && args[i + 1]) {
      const [k, v] = parsePair(args[++i], a);
      branchB[k] = v;
    } else if (a.startsWith("--branch=")) {
      const [k, v] = parsePair(a.slice("--branch=".length), "--branch");
      branchB[k] = v;
    } else if (a.startsWith("--branch-b=")) {
      const [k, v] = parsePair(a.slice("--branch-b=".length), "--branch-b");
      branchB[k] = v;
    } else if ((a === "--node" || a === "--node-b") && args[i + 1]) {
      const [k, v] = parsePair(args[++i], a);
      nodeB[k] = v;
    } else if (a.startsWith("--node=")) {
      const [k, v] = parsePair(a.slice("--node=".length), "--node");
      nodeB[k] = v;
    } else if (a.startsWith("--node-b=")) {
      const [k, v] = parsePair(a.slice("--node-b=".length), "--node-b");
      nodeB[k] = v;
    } else if (a === "--take-a" && args[i + 1]) {
      const [k, v] = parsePair(args[++i], a);
      takeA[k] = v;
    } else if (a.startsWith("--take-a=")) {
      const [k, v] = parsePair(a.slice("--take-a=".length), "--take-a");
      takeA[k] = v;
    } else if (a === "--branch-a" && args[i + 1]) {
      const [k, v] = parsePair(args[++i], a);
      branchA[k] = v;
    } else if (a.startsWith("--branch-a=")) {
      const [k, v] = parsePair(a.slice("--branch-a=".length), "--branch-a");
      branchA[k] = v;
    } else if (a === "--node-a" && args[i + 1]) {
      const [k, v] = parsePair(args[++i], a);
      nodeA[k] = v;
    } else if (a.startsWith("--node-a=")) {
      const [k, v] = parsePair(a.slice("--node-a=".length), "--node-a");
      nodeA[k] = v;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown flag '${a}'`);
    } else {
      positional.push(a);
    }
  }

  return {
    positional,
    json,
    outPath,
    optionsA: { takeOverrides: takeA, branchOverrides: branchA, nodeOverrides: nodeA },
    optionsB: { takeOverrides: takeB, branchOverrides: branchB, nodeOverrides: nodeB },
  };
}

function printUsage(): void {
  console.error(
    [
      "Usage: node --no-warnings cutfile/ts/inspect.ts <cmd> ...",
      "",
      "Commands:",
      "  tree <file.cut> [--take span=take] [--branch bp=branch] [--node choice=take]",
      "  info <file.cut> [--json]",
      "  diff <fileA.cut> [fileB.cut] [--take span=take] [--branch bp=branch] [--node choice=take] [--take-a k=v] [--branch-a k=v] [--node-a k=v] [--json]",
      "  dump <file.cut> [out.json]",
      "  load <in.json> <out.cut>",
    ].join("\n")
  );
}

function runCli(argv: string[]): void {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printUsage();
    process.exit(cmd ? 0 : 1);
  }

  const parsed = parseCliArgs(rest);

  if (cmd === "tree") {
    const filePath = parsed.positional[0];
    if (!filePath) throw new Error("Missing <file.cut>");
    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      console.log(formatFilmTree(file, parsed.optionsB));
    } finally {
      file.close();
    }
    return;
  }

  if (cmd === "info") {
    const filePath = parsed.positional[0];
    if (!filePath) throw new Error("Missing <file.cut>");
    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      const stats = queryStats(file);
      console.log(parsed.json ? JSON.stringify(stats, null, 2) : formatFilmStats(stats));
    } finally {
      file.close();
    }
    return;
  }

  if (cmd === "diff") {
    const filePathA = parsed.positional[0];
    const filePathB = parsed.positional[1];
    if (!filePathA) throw new Error("Missing <fileA.cut>");

    const fileA = Cutfile.open(filePathA, { readOnly: true });
    const fileB = filePathB ? Cutfile.open(filePathB, { readOnly: true }) : fileA;
    try {
      const planA = resolveFilm(fileA, parsed.optionsA);
      const planB = resolveFilm(fileB, parsed.optionsB);
      const diff = diffPlans(planA, planB);
      console.log(parsed.json ? JSON.stringify(diff, null, 2) : formatPlanDiff(diff));
    } finally {
      fileA.close();
      if (fileB !== fileA) fileB.close();
    }
    return;
  }

  if (cmd === "dump") {
    const filePath = parsed.positional[0];
    if (!filePath) throw new Error("Missing <file.cut>");
    const outFile = parsed.outPath ?? parsed.positional[1] ?? null;
    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      const dump = dumpFilmToJson(file);
      const text = `${JSON.stringify(dump, null, 2)}\n`;
      if (outFile) {
        mkdirSync(dirname(resolvePath(outFile)), { recursive: true });
        writeFileSync(outFile, text, "utf8");
        console.log(`[Cutfile Dump] Wrote ${outFile} (${text.length} bytes)`);
      } else {
        process.stdout.write(text);
      }
    } finally {
      file.close();
    }
    return;
  }

  if (cmd === "load") {
    const inJsonPath = parsed.positional[0];
    const outRxdPath = parsed.outPath ?? parsed.positional[1];
    if (!inJsonPath || !outRxdPath) {
      throw new Error("Usage: inspect.ts load <in.json> <out.cut>");
    }
    const raw = readFileSync(inJsonPath, "utf8");
    const dump = JSON.parse(raw) as CutfileDump;
    const file = loadFilmFromJson(outRxdPath, dump);
    try {
      const stats = queryStats(file);
      console.log(
        `[Cutfile Load] Reconstructed ${outRxdPath} | film=${stats.film_id} | spans=${stats.counts.spans} | takes=${stats.counts.takes} | blobs=${stats.counts.blobs} (${stats.counts.blob_total_bytes}B) | revisions=${stats.counts.revisions} | duration=${fmtRat(stats.resolved_duration)}s`
      );
    } finally {
      file.close();
    }
    return;
  }

  throw new Error(`Unknown command '${cmd}'`);
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return resolvePath(fileURLToPath(import.meta.url)) === resolvePath(process.argv[1]);
  }
}

if (isMainModule()) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(`[Cutfile Inspect Error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
