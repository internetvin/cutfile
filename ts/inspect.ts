#!/usr/bin/env node
/**
 * Cutfile (.cut) Developer & AI-Agent Inspection, Visualization, Semantic Diff,
 * and Canonical JSON Dump/Load Toolkit (`Sequence + Stack + Switch`).
 *
 * Zero external dependencies. Runs natively on Node 22+ with TypeScript stripping:
 *   node --no-warnings ts/inspect.ts tree <file.cut> [--set sw=opt ...]
 *   node --no-warnings ts/inspect.ts info <file.cut> [--json]
 *   node --no-warnings ts/inspect.ts diff <fileA.cut> [fileB.cut] [--set sw=opt ...] [--set-a sw=opt ...] [--json]
 *   node --no-warnings ts/inspect.ts dump <file.cut> [out.json]
 *   node --no-warnings ts/inspect.ts load <in.json> <out.cut>
 */

import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { RationalTime, type Rational } from "./rational.ts";
import { assertSwitchesExist, resolveFilm } from "./resolve.ts";
import { Cutfile } from "./store.ts";
import type {
  AnchorResolvedBy,
  CutfileDump,
  MetaObject,
  NodeRecord,
  OverlayRecord,
  ResolvedNode,
  ResolvedOverlay,
  ResolvedPlan,
  ResolvedSegment,
  ResolvedSwitch,
  ResolveOverrides,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Exported Types
// ---------------------------------------------------------------------------

export interface RationalDelta {
  from: Rational;
  to: Rational;
  delta: Rational;
  delta_seconds: number;
}

export interface SwitchDiffEntry {
  kind: "added" | "removed" | "changed";
  switch_id: string;
  from_option: string | null;
  to_option: string | null;
  from_options: string[];
  to_options: string[];
}

export interface SegmentDiffAdded {
  kind: "added";
  segment_id: string;
  switch_id: string | null;
  option_key: string | null;
  start: Rational;
  end: Rational;
  duration: Rational;
}

export interface SegmentDiffRemoved {
  kind: "removed";
  segment_id: string;
  switch_id: string | null;
  option_key: string | null;
  start: Rational;
  end: Rational;
  duration: Rational;
}

export interface SegmentDiffChanged {
  kind: "changed";
  segment_id: string;
  option_changed: boolean;
  from_switch_id: string | null;
  to_switch_id: string | null;
  from_option_key: string | null;
  to_option_key: string | null;
  start_shift: RationalDelta;
  end_shift: RationalDelta;
  duration_delta: RationalDelta;
  nodes_changed: boolean;
}

export type SegmentDiffEntry = SegmentDiffAdded | SegmentDiffRemoved | SegmentDiffChanged;

export interface OverlayDiffAdded {
  kind: "added";
  overlay_id: string;
  layer: number;
  start: Rational;
  end: Rational;
  duration: Rational;
  anchor_resolved_by: AnchorResolvedBy;
}

export interface OverlayDiffRemoved {
  kind: "removed";
  overlay_id: string;
  layer: number;
  start: Rational;
  end: Rational;
  duration: Rational;
  anchor_resolved_by: AnchorResolvedBy;
}

export interface OverlayDiffChanged {
  kind: "changed";
  overlay_id: string;
  from_layer: number;
  to_layer: number;
  start_shift: RationalDelta;
  end_shift: RationalDelta;
  duration_delta: RationalDelta;
  anchor_changed: boolean;
  from_anchor_resolved_by: AnchorResolvedBy;
  to_anchor_resolved_by: AnchorResolvedBy;
  nodes_changed: boolean;
}

export type OverlayDiffEntry = OverlayDiffAdded | OverlayDiffRemoved | OverlayDiffChanged;

export interface PlanDiff {
  film_a_id: string;
  film_b_id: string;
  identical: boolean;
  duration: RationalDelta;
  switches: SwitchDiffEntry[];
  segments: SegmentDiffEntry[];
  overlays: OverlayDiffEntry[];
  output_changes: string[];
}

export interface FilmStats {
  film_id: string;
  title: string | null;
  schema_version: string;
  root_node_id: string;
  resolution: { width: number; height: number };
  fps: Rational;
  fps_float: number;
  color_space: string;
  audio: { sample_rate: number; channels: number; target_lufs: number };
  resolved_duration: Rational;
  resolved_duration_seconds: number;
  counts: {
    assets: number;
    assets_by_kind: Record<string, number>;
    blobs: number;
    blob_total_bytes: number;
    events: number;
    events_by_kind: Record<string, number>;
    nodes: number;
    nodes_by_kind: Record<string, number>;
    switches: number;
    switch_options: number;
    overlays: number;
    locks: number;
    revisions: number;
  };
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function tableExists(db: Cutfile["db"], tableName: string): boolean {
  const row = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName);
  return row !== undefined;
}

function normalizeOverrides(overrides?: ResolveOverrides): Record<string, string> {
  if (!overrides || typeof overrides !== "object") return {};
  if (
    "switches" in overrides &&
    overrides.switches !== undefined &&
    typeof overrides.switches === "object" &&
    overrides.switches !== null &&
    !Array.isArray(overrides.switches)
  ) {
    return overrides.switches as Record<string, string>;
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (typeof v === "string") {
      result[k] = v;
    }
  }
  return result;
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

function fmtRat(r: Rational | [number, number] | RationalTime): string {
  const rt = RationalTime.from(r);
  return `${rt.num}/${rt.den}`;
}

function fmtSec(r: Rational | [number, number] | RationalTime): string {
  return `${RationalTime.from(r).toSeconds().toFixed(3)}s`;
}

function fmtSignedRat(r: Rational | [number, number] | RationalTime): string {
  const rt = RationalTime.from(r);
  const sign = rt.num > 0n ? "+" : "";
  return `${sign}${rt.num}/${rt.den}s`;
}

function fmtSignedSec(r: Rational | [number, number] | RationalTime): string {
  const sec = RationalTime.from(r).toSeconds();
  const sign = sec > 0 ? "+" : "";
  return `${sign}${sec.toFixed(3)}s`;
}

function fmtRange(start: Rational | RationalTime, end: Rational | RationalTime): string {
  return `[${fmtSec(start)} -> ${fmtSec(end)}]`;
}

function makeDelta(from: Rational, to: Rational): RationalDelta {
  const a = RationalTime.from(from);
  const b = RationalTime.from(to);
  const d = b.sub(a);
  return {
    from: a.toObject(),
    to: b.toObject(),
    delta: d.toObject(),
    delta_seconds: d.toSeconds(),
  };
}

function isZeroDelta(d: RationalDelta): boolean {
  return d.delta.num === 0;
}

function truncateText(text: string, max = 48): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function optionKeyOf(node: NodeRecord): string {
  return node.option_key != null && node.option_key.length > 0 ? node.option_key : node.id;
}

function formatBadges(meta: MetaObject): string {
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
      const rawTag = typeof hs.tag === "string" ? hs.tag.trim() : "";
      const rawNote = typeof hs.note === "string" ? hs.note.trim() : "";
      if (rawTag && rawNote) {
        badges.push(`${rawTag}: "${truncateText(rawNote, 60)}"`);
      } else if (rawTag) {
        badges.push(rawTag);
      } else if (rawNote) {
        badges.push(`NOTE: "${truncateText(rawNote, 60)}"`);
      } else {
        badges.push("SIGNAL");
      }
    }
  }
  return badges.length > 0 ? ` [${badges.join(" | ")}]` : "";
}

function formatResolvedNodeSummary(node: ResolvedNode): string {
  if (node.kind === "media") {
    const asset = node.asset_id ?? "?";
    const range = node.in && node.out ? ` [${fmtRat(node.in)}..${fmtRat(node.out)}]` : "";
    const rate = RationalTime.from(node.rate);
    const rateStr = rate.eq(RationalTime.ONE) ? "" : ` @${fmtRat(rate)}x`;
    return `media(${node.id}) asset=${asset}${range}${rateStr}`;
  }
  if (node.kind === "card") {
    const text = typeof node.params.text === "string" ? ` "${truncateText(node.params.text)}"` : "";
    const durStr = node.duration ? ` dur=${fmtRat(node.duration)}s` : "";
    return `card(${node.id})${text}${durStr}`;
  }
  if (node.kind === "code") {
    const asset = node.asset_id ? ` asset=${node.asset_id}` : "";
    const label = typeof node.params.label === "string" ? ` "${truncateText(node.params.label, 36)}"` : "";
    return `code(${node.id})${asset}${label}`;
  }
  if (node.kind === "3d") {
    const asset = node.asset_id ? ` asset=${node.asset_id}` : "";
    const lockTag = node.lock
      ? ` [LOCKED: ${node.lock.cached_uri ?? (node.lock.blob_sha256 ? `blob:${node.lock.blob_sha256.slice(0, 8)}` : node.lock.sha256.slice(0, 8))}]`
      : " [RECIPE ONLY]";
    return `3d(${node.id})${asset}${lockTag}`;
  }
  if (node.kind === "gen") {
    const model = typeof node.params.model === "string" ? ` model=${node.params.model}` : "";
    const prompt = typeof node.params.prompt === "string" ? ` "${truncateText(node.params.prompt, 40)}"` : "";
    const lockTag = node.lock
      ? ` [LOCKED: ${node.lock.cached_uri ?? (node.lock.blob_sha256 ? `blob:${node.lock.blob_sha256.slice(0, 8)}` : node.lock.sha256.slice(0, 8))}]`
      : " [UNLOCKED]";
    return `gen(${node.id})${model}${prompt}${lockTag}`;
  }
  if (node.kind === "op") {
    const opName = node.op_name ?? "unknown";
    const paramKeys = Object.keys(node.params);
    const paramStr =
      paramKeys.length > 0
        ? ` {${paramKeys
            .sort()
            .map((k) => `${k}=${JSON.stringify(node.params[k])}`)
            .join(", ")}}`
        : "";
    const base = `op:${opName}(${node.id})${paramStr}`;
    if (node.children.length === 1) {
      return `${base} -> ${formatResolvedNodeSummary(node.children[0])}`;
    }
    if (node.children.length > 1) {
      return `${base} -> [${node.children.map(formatResolvedNodeSummary).join("; ")}]`;
    }
    return base;
  }
  return `${node.kind}(${node.id})`;
}

function formatRecordLeafSummary(
  node: NodeRecord,
  childrenByParent: Map<string, NodeRecord[]>,
  latestLockByNode: Map<string, string>
): string {
  if (node.kind === "media") {
    const asset = node.asset_id ?? "?";
    const range = node.in && node.out ? ` [${fmtRat(node.in)}..${fmtRat(node.out)}]` : "";
    const rate = RationalTime.from(node.rate);
    const rateStr = rate.eq(RationalTime.ONE) ? "" : ` @${fmtRat(rate)}x`;
    return `media(${node.id}) asset=${asset}${range}${rateStr}`;
  }
  if (node.kind === "card") {
    const text = typeof node.params.text === "string" ? ` "${truncateText(node.params.text)}"` : "";
    const durStr = node.duration ? ` dur=${fmtRat(node.duration)}s` : "";
    return `card(${node.id})${text}${durStr}`;
  }
  if (node.kind === "code") {
    const asset = node.asset_id ? ` asset=${node.asset_id}` : "";
    const label = typeof node.params.label === "string" ? ` "${truncateText(node.params.label, 36)}"` : "";
    return `code(${node.id})${asset}${label}`;
  }
  if (node.kind === "3d") {
    const asset = node.asset_id ? ` asset=${node.asset_id}` : "";
    const lockTag = latestLockByNode.has(node.id) ? ` [LOCKED: ${latestLockByNode.get(node.id)}]` : " [RECIPE ONLY]";
    return `3d(${node.id})${asset}${lockTag}`;
  }
  if (node.kind === "gen") {
    const model = typeof node.params.model === "string" ? ` model=${node.params.model}` : "";
    const prompt = typeof node.params.prompt === "string" ? ` "${truncateText(node.params.prompt, 36)}"` : "";
    const lockTag = latestLockByNode.has(node.id) ? ` [LOCKED: ${latestLockByNode.get(node.id)}]` : " [UNLOCKED]";
    return `gen(${node.id})${model}${prompt}${lockTag}`;
  }
  if (node.kind === "op") {
    const opName = node.op_name ?? "unknown";
    const paramKeys = Object.keys(node.params);
    const paramStr =
      paramKeys.length > 0
        ? ` {${paramKeys
            .sort()
            .map((k) => `${k}=${JSON.stringify(node.params[k])}`)
            .join(", ")}}`
        : "";
    const kids = childrenByParent.get(node.id) ?? [];
    const base = `op:${opName}(${node.id})${paramStr}`;
    if (kids.length === 1 && kids[0].kind !== "switch" && kids[0].kind !== "sequence" && kids[0].kind !== "stack") {
      return `${base} -> ${formatRecordLeafSummary(kids[0], childrenByParent, latestLockByNode)}`;
    }
    return base;
  }
  return `${node.kind}(${node.id})`;
}

// ---------------------------------------------------------------------------
// 1. formatFilmTree (cmd: tree)
// ---------------------------------------------------------------------------

/**
 * Render a crisp ~30-line human- and LLM-readable tree view of a Cutfile film:
 * `Sequence` / `Stack` / `Switch` hierarchy (marking active options + sibling options),
 * resolved segment timings, and constraint-anchored overlays.
 */
export function formatFilmTree(file: Cutfile, overrides?: ResolveOverrides): string {
  const film = file.getFilm();
  const switchOverrides = normalizeOverrides(overrides);
  const plan = resolveFilm(file, switchOverrides);
  const lines: string[] = [];

  const title = typeof film.meta.title === "string" ? film.meta.title : film.id;
  const fps = RationalTime.from(film.fps);
  const fpsFloat = fps.toSeconds().toFixed(3);

  lines.push(`CUTFILE FILM: ${title} (${film.id})`);
  lines.push(
    `Video: ${film.width}x${film.height} @ ${fmtRat(fps)} fps (${fpsFloat}) [${film.color_space}] | Audio: ${film.sample_rate} Hz ${film.channels}ch (${film.target_lufs.toFixed(1)} LUFS)`
  );
  lines.push(
    `Duration: ${fmtRat(plan.duration)}s (${fmtSec(plan.duration)}) | Root: ${film.root_node_id} | Schema: ${film.schema_version}`
  );
  if (typeof film.meta.argument === "string" && film.meta.argument.trim().length > 0) {
    lines.push(`Argument: "${film.meta.argument.trim()}"`);
  }

  const overrideEntries = Object.entries(switchOverrides);
  if (overrideEntries.length > 0) {
    lines.push(`Overrides (--set): ${overrideEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }

  // Load nodes & locks for structural tree inspection
  const allNodes = file.listNodes();
  const nodesById = new Map<string, NodeRecord>();
  const childrenByParent = new Map<string, NodeRecord[]>();
  for (const n of allNodes) {
    nodesById.set(n.id, n);
    if (n.parent_id !== null) {
      let list = childrenByParent.get(n.parent_id);
      if (!list) {
        list = [];
        childrenByParent.set(n.parent_id, list);
      }
      list.push(n);
    }
  }

  const latestLockByNode = new Map<string, string>();
  for (const lk of file.listLocks()) {
    if (!latestLockByNode.has(lk.node_id)) {
      latestLockByNode.set(
        lk.node_id,
        lk.cached_uri ?? (lk.blob_sha256 ? `blob:${lk.blob_sha256.slice(0, 8)}` : lk.sha256.slice(0, 8))
      );
    }
  }

  const resolvedSegById = new Map<string, ResolvedSegment>();
  for (const seg of plan.segments) {
    resolvedSegById.set(seg.segment_id, seg);
  }
  const resolvedSwitchById = new Map<string, ResolvedSwitch>();
  for (const sw of plan.switches) {
    resolvedSwitchById.set(sw.switch_id, sw);
  }

  // Compute compact duration preview for any subtree (including inactive switch arms)
  const estimateDuration = (nodeId: string, seen = new Set<string>()): RationalTime => {
    if (seen.has(nodeId)) return RationalTime.ZERO;
    const n = nodesById.get(nodeId);
    if (!n) return RationalTime.ZERO;
    seen.add(nodeId);
    try {
      const kids = childrenByParent.get(nodeId) ?? [];
      if (n.kind === "sequence") {
        let sum = RationalTime.ZERO;
        for (const c of kids) sum = sum.add(estimateDuration(c.id, seen));
        return sum;
      }
      if (n.kind === "stack") {
        if (n.duration) return RationalTime.from(n.duration).max(RationalTime.ZERO);
        let maxD = RationalTime.ZERO;
        for (const c of kids) {
          const d = estimateDuration(c.id, seen);
          if (d.gt(maxD)) maxD = d;
        }
        return maxD;
      }
      if (n.kind === "switch") {
        if (kids.length === 0) return RationalTime.ZERO;
        const key = switchOverrides[n.id] ?? n.active_option ?? optionKeyOf(kids[0]);
        const chosen = kids.find((c) => optionKeyOf(c) === key) ?? kids[0];
        return estimateDuration(chosen.id, seen);
      }
      if (n.duration) return RationalTime.from(n.duration).max(RationalTime.ZERO);
      if (n.in && n.out) {
        return RationalTime.from(n.out)
          .sub(RationalTime.from(n.in))
          .div(RationalTime.from(n.rate))
          .max(RationalTime.ZERO);
      }
      if (n.kind === "op" && kids.length > 0) {
        return estimateDuration(kids[0].id, seen);
      }
      return RationalTime.ZERO;
    } finally {
      seen.delete(nodeId);
    }
  };

  const summarizeInactiveOption = (node: NodeRecord): string => {
    const dur = estimateDuration(node.id);
    const durStr = dur.gt(RationalTime.ZERO) ? `${fmtRat(dur)}s/${fmtSec(dur)}` : "modifier";
    if (node.kind === "sequence") {
      const kids = childrenByParent.get(node.id) ?? [];
      const names = kids.slice(0, 4).map((c) => c.id);
      const more = kids.length > 4 ? `, +${kids.length - 4}` : "";
      return `sequence(${durStr}): ${names.join(" -> ")}${more}`;
    }
    if (node.kind === "stack") {
      const kids = childrenByParent.get(node.id) ?? [];
      return `stack(${durStr}, ${kids.length} layers)`;
    }
    if (node.kind === "switch") {
      const kids = childrenByParent.get(node.id) ?? [];
      return `switch(${kids.map(optionKeyOf).join("|")})`;
    }
    const leaf = formatRecordLeafSummary(node, childrenByParent, latestLockByNode);
    return dur.gt(RationalTime.ZERO) ? `${leaf} (${durStr})` : leaf;
  };

  lines.push("");
  lines.push(`TREE (${film.root_node_id}):`);

  const visited = new Set<string>();
  const renderNode = (nodeId: string, indent: string, prefix: string, cursor: RationalTime): RationalTime => {
    if (visited.has(nodeId)) {
      lines.push(`${indent}${prefix}(cycle detected at ${nodeId})`);
      return RationalTime.ZERO;
    }
    const node = nodesById.get(nodeId);
    if (!node) {
      lines.push(`${indent}${prefix}${nodeId} (missing)`);
      return RationalTime.ZERO;
    }

    visited.add(nodeId);
    try {
      const kids = childrenByParent.get(nodeId) ?? [];
      const badges = formatBadges(node.meta);
      const isRoot = prefix.length === 0;
      const childBaseIndent = isRoot ? indent : indent + (prefix === "└─ " ? "   " : "│  ");

      if (node.kind === "sequence") {
        const dur = estimateDuration(nodeId);
        const end = cursor.add(dur);
        lines.push(
          `${indent}${prefix}SEQUENCE ${node.id} ${fmtRange(cursor, end)} dur=${fmtRat(dur)}s (${kids.length} items)${badges}`
        );
        if (kids.length === 0) {
          lines.push(`${childBaseIndent}└─ (empty)`);
          return RationalTime.ZERO;
        }
        let c = cursor;
        kids.forEach((child, idx) => {
          const conn = idx === kids.length - 1 ? "└─ " : "├─ ";
          const cd = renderNode(child.id, childBaseIndent, conn, c);
          c = c.add(cd);
        });
        return c.sub(cursor);
      }

      if (node.kind === "stack") {
        const dur = estimateDuration(nodeId);
        const end = cursor.add(dur);
        const seg = resolvedSegById.get(node.id);
        const segTag = seg ? "" : " [multi-layer]";
        lines.push(
          `${indent}${prefix}STACK ${node.id} ${fmtRange(cursor, end)} dur=${fmtRat(dur)}s${segTag}${badges}`
        );
        if (kids.length === 0) {
          lines.push(`${childBaseIndent}└─ (empty)`);
          return dur;
        }
        kids.forEach((child, idx) => {
          const conn = idx === kids.length - 1 ? "└─ " : "├─ ";
          renderNode(child.id, childBaseIndent, conn, cursor);
        });
        return dur;
      }

      if (node.kind === "switch") {
        const swPlan = resolvedSwitchById.get(node.id);
        const defaultOpt = node.active_option ?? (kids[0] ? optionKeyOf(kids[0]) : "");
        const activeOpt = swPlan?.active_option ?? switchOverrides[node.id] ?? defaultOpt;
        const isOverridden = switchOverrides[node.id] !== undefined && activeOpt !== defaultOpt;
        const ovTag = isOverridden ? " [override]" : "";
        const label = typeof node.params.label === "string" ? ` "${truncateText(node.params.label, 32)}"` : "";
        const optSummary = kids
          .map((c) => {
            const k = optionKeyOf(c);
            return k === activeOpt ? `${k}*` : k;
          })
          .join(", ");

        const dur = estimateDuration(nodeId);
        const end = cursor.add(dur);
        const timeStr = dur.gt(RationalTime.ZERO) ? ` ${fmtRange(cursor, end)}` : "";

        lines.push(
          `${indent}${prefix}◇ SWITCH ${node.id}${label}${timeStr} (active: ${activeOpt}${ovTag} | options: [${optSummary}])${badges}`
        );

        if (kids.length === 0) {
          lines.push(`${childBaseIndent}└─ (no options)`);
          return RationalTime.ZERO;
        }

        let resolvedDur = RationalTime.ZERO;
        kids.forEach((optChild, idx) => {
          const k = optionKeyOf(optChild);
          const isLast = idx === kids.length - 1;
          const optConn = isLast ? "└─ " : "├─ ";
          const optSubIndent = childBaseIndent + (isLast ? "   " : "│  ");
          const isActive = k === activeOpt;

          if (isActive) {
            const optDur = estimateDuration(optChild.id);
            const optEnd = cursor.add(optDur);
            if (
              optChild.kind === "sequence" ||
              optChild.kind === "stack" ||
              optChild.kind === "switch"
            ) {
              lines.push(`${childBaseIndent}${optConn}[ACTIVE] ${k}`);
              resolvedDur = renderNode(optChild.id, optSubIndent, "└─ ", cursor);
            } else {
              const leaf = formatRecordLeafSummary(optChild, childrenByParent, latestLockByNode);
              const tTag = optDur.gt(RationalTime.ZERO) ? ` ${fmtRange(cursor, optEnd)} dur=${fmtRat(optDur)}s` : "";
              lines.push(`${childBaseIndent}${optConn}[ACTIVE] ${k} -> ${leaf}${tTag}${formatBadges(optChild.meta)}`);
              resolvedDur = optDur;
            }
          } else {
            const preview = summarizeInactiveOption(optChild);
            lines.push(`${childBaseIndent}${optConn}[ALT]    ${k} -> ${preview}${formatBadges(optChild.meta)}`);
          }
        });
        return resolvedDur;
      }

      // Leaf or `op`
      const dur = estimateDuration(nodeId);
      const end = cursor.add(dur);
      const leafStr = formatRecordLeafSummary(node, childrenByParent, latestLockByNode);
      const timeStr = dur.gt(RationalTime.ZERO) ? `${fmtRange(cursor, end)} dur=${fmtRat(dur)}s ` : "";
      lines.push(`${indent}${prefix}${timeStr}${leafStr}${badges}`);

      // If this is an `op` wrapping a structural node (switch/stack/sequence), render its child below
      if (node.kind === "op" && kids.length > 0) {
        const hasStructuralChild = kids.some(
          (c) => c.kind === "switch" || c.kind === "stack" || c.kind === "sequence"
        );
        if (hasStructuralChild || kids.length > 1) {
          kids.forEach((child, idx) => {
            const conn = idx === kids.length - 1 ? "└─ " : "├─ ";
            renderNode(child.id, childBaseIndent, conn, cursor);
          });
        }
      }
      return dur;
    } finally {
      visited.delete(nodeId);
    }
  };

  renderNode(film.root_node_id, "", "", RationalTime.ZERO);

  // Compact active segments timeline summary
  lines.push("");
  lines.push(`SEGMENTS (${plan.segments.length}):`);
  if (plan.segments.length === 0) {
    lines.push("└─ (none)");
  } else {
    plan.segments.forEach((seg, idx) => {
      const conn = idx === plan.segments.length - 1 ? "└─ " : "├─ ";
      const swTag = seg.switch_id ? ` [${seg.switch_id}=${seg.option_key}]` : "";
      const badges = formatBadges(seg.meta);
      const nodeSummaries = seg.nodes.map(formatResolvedNodeSummary).join(" + ");
      lines.push(
        `${conn}${fmtRange(seg.start, seg.end)} dur=${fmtRat(seg.duration)}s ${seg.segment_id}${swTag}${badges} :: ${nodeSummaries || "(empty)"}`
      );
    });
  }

  // Overlays section
  const allOverlayRows = file.listOverlays();
  const overlayById = new Map<string, OverlayRecord>(allOverlayRows.map((o) => [o.id, o]));

  lines.push("");
  lines.push(`OVERLAYS (${plan.overlays.length} active / ${allOverlayRows.length} anchored):`);
  if (plan.overlays.length === 0) {
    lines.push("└─ (none)");
  } else {
    plan.overlays.forEach((ov, idx) => {
      const conn = idx === plan.overlays.length - 1 ? "└─ " : "├─ ";
      const raw = overlayById.get(ov.overlay_id);

      let anchorDesc = "";
      if (raw) {
        const sOff = RationalTime.from(raw.start_offset);
        const sOffStr = sOff.num === 0n ? "" : fmtSignedRat(sOff);
        let startStr: string;
        if (raw.start_event_id) {
          const ev = file.getEvent(raw.start_event_id);
          const evLabel = ev ? `:"${ev.label}"` : "";
          startStr = `${raw.start_ref_node_id}@${raw.start_event_id}${evLabel}:${raw.start_edge}${sOffStr}`;
        } else {
          startStr = `${raw.start_ref_node_id}:${raw.start_edge}${sOffStr}`;
        }

        if (raw.end_ref_node_id) {
          const eOff = RationalTime.from(raw.end_offset);
          const eOffStr = eOff.num === 0n ? "" : fmtSignedRat(eOff);
          anchorDesc = ` (${startStr} .. ${raw.end_ref_node_id}:${raw.end_edge ?? "end"}${eOffStr})`;
        } else {
          anchorDesc = ` (${startStr})`;
        }
      }

      const nodesSummary = ov.nodes.map(formatResolvedNodeSummary).join(" + ") || "(empty)";
      lines.push(
        `${conn}[L${ov.layer}] ${fmtRange(ov.start, ov.end)} dur=${fmtRat(ov.duration)}s ${ov.overlay_id} anchor=${ov.anchor_resolved_by}${anchorDesc} :: ${nodesSummary}`
      );
    });
  }

  const activeOverlayIds = new Set(plan.overlays.map((o) => o.overlay_id));
  const inactiveOverlays = allOverlayRows.filter((o) => !activeOverlayIds.has(o.id));
  if (inactiveOverlays.length > 0) {
    lines.push(`Inactive overlays (${inactiveOverlays.length}): ${inactiveOverlays.map((o) => o.id).join(", ")}`);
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
// 2. diffPlans, diffResolutions & formatPlanDiff (cmd: diff)
// ---------------------------------------------------------------------------

/**
 * Semantically compare two resolved Cutfile plans with exact rational precision.
 */
export function diffPlans(planA: ResolvedPlan, planB: ResolvedPlan): PlanDiff {
  const duration = makeDelta(planA.duration, planB.duration);

  // Output physical contract changes
  const outputChanges: string[] = [];
  if (planA.width !== planB.width || planA.height !== planB.height) {
    outputChanges.push(`resolution: ${planA.width}x${planA.height} -> ${planB.width}x${planB.height}`);
  }
  if (!RationalTime.from(planA.fps).eq(RationalTime.from(planB.fps))) {
    outputChanges.push(`fps: ${fmtRat(planA.fps)} -> ${fmtRat(planB.fps)}`);
  }
  if (planA.sample_rate !== planB.sample_rate || planA.channels !== planB.channels) {
    outputChanges.push(
      `audio: ${planA.sample_rate}Hz/${planA.channels}ch -> ${planB.sample_rate}Hz/${planB.channels}ch`
    );
  }
  if (planA.target_lufs !== planB.target_lufs) {
    outputChanges.push(`target_lufs: ${planA.target_lufs} -> ${planB.target_lufs}`);
  }

  // Switch (knob) differences
  const swA = new Map(planA.switches.map((s) => [s.switch_id, s]));
  const swB = new Map(planB.switches.map((s) => [s.switch_id, s]));
  const allSwitchIds = Array.from(new Set([...swA.keys(), ...swB.keys()]));
  const switches: SwitchDiffEntry[] = [];

  for (const swId of allSwitchIds) {
    const a = swA.get(swId);
    const b = swB.get(swId);
    if (!a && b) {
      switches.push({
        kind: "added",
        switch_id: swId,
        from_option: null,
        to_option: b.active_option,
        from_options: [],
        to_options: [...b.options],
      });
    } else if (a && !b) {
      switches.push({
        kind: "removed",
        switch_id: swId,
        from_option: a.active_option,
        to_option: null,
        from_options: [...a.options],
        to_options: [],
      });
    } else if (a && b && a.active_option !== b.active_option) {
      switches.push({
        kind: "changed",
        switch_id: swId,
        from_option: a.active_option,
        to_option: b.active_option,
        from_options: [...a.options],
        to_options: [...b.options],
      });
    }
  }

  // Segment differences (preserve timeline order: A order then newly added in B)
  const segA = new Map(planA.segments.map((s) => [s.segment_id, s]));
  const segB = new Map(planB.segments.map((s) => [s.segment_id, s]));
  const orderedSegIds: string[] = [];
  const seenSegs = new Set<string>();
  for (const s of planA.segments) {
    orderedSegIds.push(s.segment_id);
    seenSegs.add(s.segment_id);
  }
  for (const s of planB.segments) {
    if (!seenSegs.has(s.segment_id)) {
      orderedSegIds.push(s.segment_id);
      seenSegs.add(s.segment_id);
    }
  }

  const segments: SegmentDiffEntry[] = [];
  for (const segId of orderedSegIds) {
    const a = segA.get(segId);
    const b = segB.get(segId);
    if (!a && b) {
      segments.push({
        kind: "added",
        segment_id: segId,
        switch_id: b.switch_id,
        option_key: b.option_key,
        start: b.start,
        end: b.end,
        duration: b.duration,
      });
    } else if (a && !b) {
      segments.push({
        kind: "removed",
        segment_id: segId,
        switch_id: a.switch_id,
        option_key: a.option_key,
        start: a.start,
        end: a.end,
        duration: a.duration,
      });
    } else if (a && b) {
      const optionChanged = a.switch_id !== b.switch_id || a.option_key !== b.option_key;
      const startShift = makeDelta(a.start, b.start);
      const endShift = makeDelta(a.end, b.end);
      const durationDelta = makeDelta(a.duration, b.duration);
      const nodesChanged = JSON.stringify(canonicalize(a.nodes)) !== JSON.stringify(canonicalize(b.nodes));

      if (
        optionChanged ||
        !isZeroDelta(startShift) ||
        !isZeroDelta(endShift) ||
        !isZeroDelta(durationDelta) ||
        nodesChanged
      ) {
        segments.push({
          kind: "changed",
          segment_id: segId,
          option_changed: optionChanged,
          from_switch_id: a.switch_id,
          to_switch_id: b.switch_id,
          from_option_key: a.option_key,
          to_option_key: b.option_key,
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
        anchor_resolved_by: b.anchor_resolved_by,
      });
    } else if (a && !b) {
      overlays.push({
        kind: "removed",
        overlay_id: ovId,
        layer: a.layer,
        start: a.start,
        end: a.end,
        duration: a.duration,
        anchor_resolved_by: a.anchor_resolved_by,
      });
    } else if (a && b) {
      const startShift = makeDelta(a.start, b.start);
      const endShift = makeDelta(a.end, b.end);
      const durationDelta = makeDelta(a.duration, b.duration);
      const anchorChanged = a.anchor_resolved_by !== b.anchor_resolved_by;
      const layerChanged = a.layer !== b.layer;
      const nodesChanged = JSON.stringify(canonicalize(a.nodes)) !== JSON.stringify(canonicalize(b.nodes));

      if (
        !isZeroDelta(startShift) ||
        !isZeroDelta(endShift) ||
        !isZeroDelta(durationDelta) ||
        anchorChanged ||
        layerChanged ||
        nodesChanged
      ) {
        overlays.push({
          kind: "changed",
          overlay_id: ovId,
          from_layer: a.layer,
          to_layer: b.layer,
          start_shift: startShift,
          end_shift: endShift,
          duration_delta: durationDelta,
          anchor_changed: anchorChanged,
          from_anchor_resolved_by: a.anchor_resolved_by,
          to_anchor_resolved_by: b.anchor_resolved_by,
          nodes_changed: nodesChanged,
        });
      }
    }
  }

  const identical =
    isZeroDelta(duration) &&
    outputChanges.length === 0 &&
    switches.length === 0 &&
    segments.length === 0 &&
    overlays.length === 0;

  return {
    film_a_id: planA.film_id,
    film_b_id: planB.film_id,
    identical,
    duration,
    switches,
    segments,
    overlays,
    output_changes: outputChanges,
  };
}

/**
 * Resolve the same Cutfile under `baseOverrides` and `targetOverrides` (without mutating disk)
 * and return the exact rational semantic `PlanDiff`.
 */
export function diffResolutions(
  file: Cutfile,
  baseOverrides: ResolveOverrides = {},
  targetOverrides: ResolveOverrides = {}
): PlanDiff {
  const basePlan = resolveFilm(file, baseOverrides);
  const targetPlan = resolveFilm(file, targetOverrides);
  return diffPlans(basePlan, targetPlan);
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
    lines.push("Status: IDENTICAL (no switch, segment, overlay, or output differences)");
    return lines.join("\n");
  }

  if (diff.output_changes.length > 0) {
    lines.push("");
    lines.push(`OUTPUT CHANGES (${diff.output_changes.length}):`);
    for (const c of diff.output_changes) {
      lines.push(`  ~ ${c}`);
    }
  }

  if (diff.switches.length > 0) {
    lines.push("");
    lines.push(`SWITCHES (${diff.switches.length}):`);
    for (const s of diff.switches) {
      if (s.kind === "added") {
        lines.push(`  + ${s.switch_id}: ${s.to_option} [${s.to_options.join(", ")}]`);
      } else if (s.kind === "removed") {
        lines.push(`  - ${s.switch_id}: ${s.from_option} [${s.from_options.join(", ")}]`);
      } else {
        lines.push(`  ~ ${s.switch_id}: ${s.from_option} -> ${s.to_option}`);
      }
    }
  }

  if (diff.segments.length > 0) {
    lines.push("");
    lines.push(`SEGMENTS (${diff.segments.length}):`);
    for (const s of diff.segments) {
      if (s.kind === "added") {
        const swTag = s.switch_id ? ` [${s.switch_id}=${s.option_key}]` : "";
        lines.push(`  + ${s.segment_id}${swTag} ${fmtRange(s.start, s.end)} dur=${fmtRat(s.duration)}s`);
      } else if (s.kind === "removed") {
        const swTag = s.switch_id ? ` [${s.switch_id}=${s.option_key}]` : "";
        lines.push(`  - ${s.segment_id}${swTag} ${fmtRange(s.start, s.end)} dur=${fmtRat(s.duration)}s`);
      } else {
        const changes: string[] = [];
        if (s.option_changed) {
          changes.push(
            `option ${s.from_switch_id ?? "-"}:${s.from_option_key ?? "-"} -> ${s.to_switch_id ?? "-"}:${s.to_option_key ?? "-"}`
          );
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
        if (s.nodes_changed && !s.option_changed) {
          changes.push("nodes modified");
        }
        lines.push(`  ~ ${s.segment_id}: ${changes.join(" | ")}`);
      }
    }
  }

  if (diff.overlays.length > 0) {
    lines.push("");
    lines.push(`OVERLAYS (${diff.overlays.length}):`);
    for (const o of diff.overlays) {
      if (o.kind === "added") {
        lines.push(
          `  + ${o.overlay_id} [L${o.layer}] ${fmtRange(o.start, o.end)} dur=${fmtRat(o.duration)}s (anchor=${o.anchor_resolved_by})`
        );
      } else if (o.kind === "removed") {
        lines.push(
          `  - ${o.overlay_id} [L${o.layer}] ${fmtRange(o.start, o.end)} dur=${fmtRat(o.duration)}s (anchor=${o.anchor_resolved_by})`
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
        if (o.anchor_changed) {
          changes.push(`anchor ${o.from_anchor_resolved_by} -> ${o.to_anchor_resolved_by}`);
        }
        if (o.nodes_changed) {
          changes.push("nodes modified");
        }
        lines.push(`  ~ ${o.overlay_id}: ${changes.join(" | ")}`);
      }
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 3. dumpFilmToJson & loadFilmFromJson (cmd: dump / load)
// ---------------------------------------------------------------------------

/**
 * Export the complete Cutfile relational database (including base64-encoded blobs
 * and lossless revisions) into a canonical, deterministic JSON object.
 */
export function dumpFilmToJson(file: Cutfile): CutfileDump {
  return file.dumpToJson();
}

/**
 * Reconstruct a valid `CUT1` `.cut` SQLite file losslessly from a `CutfileDump` JSON object.
 * Returns the open `Cutfile` handle (caller is responsible for closing it).
 */
export function loadFilmFromJson(outPath: string, dump: CutfileDump): Cutfile {
  if (outPath !== ":memory:") {
    mkdirSync(dirname(resolvePath(outPath)), { recursive: true });
    rmSync(`${outPath}-wal`, { force: true });
    rmSync(`${outPath}-shm`, { force: true });
  }
  return Cutfile.loadFromJson(outPath, dump);
}

// ---------------------------------------------------------------------------
// 4. queryStats & formatFilmStats (cmd: info)
// ---------------------------------------------------------------------------

/** Return structural, media, blob, event, switch, and revision statistics for a Cutfile file. */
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

  const switches = file.listSwitches();
  const switchOptions = switches.reduce((acc, sw) => acc + sw.options.length, 0);
  const fps = RationalTime.from(film.fps);

  return {
    film_id: film.id,
    title: typeof film.meta.title === "string" ? film.meta.title : null,
    schema_version: film.schema_version,
    root_node_id: film.root_node_id,
    resolution: { width: film.width, height: film.height },
    fps: fps.toObject(),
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
      nodes: countOf("nodes"),
      nodes_by_kind: groupCounts("nodes", "kind"),
      switches: switches.length,
      switch_options: switchOptions,
      overlays: countOf("overlays"),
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
    `Schema: ${stats.schema_version} | Root Node: ${stats.root_node_id}`,
    `Video: ${stats.resolution.width}x${stats.resolution.height} @ ${fmtRat(stats.fps)} fps (${stats.fps_float.toFixed(3)}) [${stats.color_space}]`,
    `Audio: ${stats.audio.sample_rate} Hz, ${stats.audio.channels}ch, target ${stats.audio.target_lufs.toFixed(1)} LUFS`,
    `Resolved Duration (default): ${fmtRat(stats.resolved_duration)}s (${stats.resolved_duration_seconds.toFixed(3)}s)`,
    `Assets:    ${stats.counts.assets} (${fmtMap(stats.counts.assets_by_kind)})`,
    `Blobs:     ${stats.counts.blobs} (${formatBytes(stats.counts.blob_total_bytes)}, ${stats.counts.blob_total_bytes} bytes)`,
    `Events:    ${stats.counts.events} (${fmtMap(stats.counts.events_by_kind)})`,
    `Nodes:     ${stats.counts.nodes} (${fmtMap(stats.counts.nodes_by_kind)})`,
    `Switches:  ${stats.counts.switches} switches (${stats.counts.switch_options} options)`,
    `Overlays:  ${stats.counts.overlays}`,
    `Locks:     ${stats.counts.locks}`,
    `Revisions: ${stats.counts.revisions}`,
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
  overridesA: Record<string, string>;
  overridesB: Record<string, string>;
}

function parseCliArgs(args: string[]): ParsedCliArgs {
  const positional: string[] = [];
  let json = false;
  let outPath: string | null = null;
  const overridesA: Record<string, string> = {};
  const overridesB: Record<string, string> = {};

  const parsePair = (raw: string, flag: string): [string, string] => {
    const idx = raw.indexOf("=");
    if (idx <= 0 || idx === raw.length - 1) {
      throw new Error(`Invalid ${flag} value '${raw}': expected switch=option`);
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
    } else if ((a === "--set" || a === "--use" || a === "--set-b" || a === "--use-b") && args[i + 1]) {
      const [k, v] = parsePair(args[++i], a);
      overridesB[k] = v;
    } else if (a.startsWith("--set=")) {
      const [k, v] = parsePair(a.slice("--set=".length), "--set");
      overridesB[k] = v;
    } else if (a.startsWith("--use=")) {
      const [k, v] = parsePair(a.slice("--use=".length), "--use");
      overridesB[k] = v;
    } else if (a.startsWith("--set-b=")) {
      const [k, v] = parsePair(a.slice("--set-b=".length), "--set-b");
      overridesB[k] = v;
    } else if (a.startsWith("--use-b=")) {
      const [k, v] = parsePair(a.slice("--use-b=".length), "--use-b");
      overridesB[k] = v;
    } else if ((a === "--set-a" || a === "--use-a") && args[i + 1]) {
      const [k, v] = parsePair(args[++i], a);
      overridesA[k] = v;
    } else if (a.startsWith("--set-a=")) {
      const [k, v] = parsePair(a.slice("--set-a=".length), "--set-a");
      overridesA[k] = v;
    } else if (a.startsWith("--use-a=")) {
      const [k, v] = parsePair(a.slice("--use-a=".length), "--use-a");
      overridesA[k] = v;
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
    overridesA,
    overridesB,
  };
}

function printUsage(): void {
  console.error(
    [
      "Usage: node --no-warnings ts/inspect.ts <cmd> ...",
      "",
      "Commands:",
      "  tree <file.cut> [--set switch=option ...]",
      "  info <file.cut> [--json]",
      "  diff <fileA.cut> [fileB.cut] [--set switch=option ...] [--set-a switch=option ...] [--json]",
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
      assertSwitchesExist(file, parsed.overridesB);
      console.log(formatFilmTree(file, { switches: parsed.overridesB }));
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
      assertSwitchesExist(fileA, parsed.overridesA);
      assertSwitchesExist(fileB, parsed.overridesB);
      const diff =
        fileB === fileA
          ? diffResolutions(fileA, { switches: parsed.overridesA }, { switches: parsed.overridesB })
          : diffPlans(
              resolveFilm(fileA, { switches: parsed.overridesA }),
              resolveFilm(fileB, { switches: parsed.overridesB })
            );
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
    const outPath = parsed.outPath ?? parsed.positional[1];
    if (!inJsonPath || !outPath) {
      throw new Error("Usage: inspect.ts load <in.json> <out.cut>");
    }
    const raw = readFileSync(inJsonPath, "utf8");
    const dump = JSON.parse(raw) as CutfileDump;
    const file = loadFilmFromJson(outPath, dump);
    try {
      const stats = queryStats(file);
      console.log(
        `[Cutfile Load] Reconstructed ${outPath} | film=${stats.film_id} | nodes=${stats.counts.nodes} | switches=${stats.counts.switches} | blobs=${stats.counts.blobs} (${stats.counts.blob_total_bytes}B) | revisions=${stats.counts.revisions} | duration=${fmtRat(stats.resolved_duration)}s`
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
