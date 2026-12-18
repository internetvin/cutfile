#!/usr/bin/env node
/**
 * Layer 2 — Adversarial Property-Based & Differential Fuzzing Harness
 * Cross-Runtime Oracle: TypeScript vs Python (`python/cutfile.py`) vs Rust (`cutfile-rs`)
 *
 * Zero npm dependencies. Runnable via:
 *   node --no-warnings tests/ai-harness/differential-fuzz.ts
 *   FUZZ_SEED=0x12345678 node --no-warnings tests/ai-harness/differential-fuzz.ts
 */

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { dumpFilmToJson, loadFilmFromJson } from "../../ts/inspect.ts";
import { RationalTime, type Rational } from "../../ts/rational.ts";
import { resolveFilm } from "../../ts/resolve.ts";
import { Cutfile, sha256Hex } from "../../ts/store.ts";
import type {
  AnchorEdge,
  MetaObject,
  NodeSpec,
  OverlaySpec,
  ResolvedNode,
  ResolvedPlan,
  ResolveOptions,
} from "../../ts/types.ts";

// ---------------------------------------------------------------------------
// Paths & Configuration
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolvePath(__dirname, "..", "..");
const PYTHON_DIR = join(REPO_ROOT, "python");
const PYTHON_CLI = join(PYTHON_DIR, "cutfile.py");

function parseSeed(raw: string | undefined): number {
  if (!raw || raw.trim().length === 0) return 0x0c07f11e; // default 0xC07F11E
  const trimmed = raw.trim();
  const parsed = trimmed.toLowerCase().startsWith("0x")
    ? Number.parseInt(trimmed.slice(2), 16)
    : Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid FUZZ_SEED '${raw}'`);
  }
  return parsed >>> 0;
}

const DEFAULT_SEED = 0x0c07f11e;
const FUZZ_SEED = process.env.FUZZ_SEED ? parseSeed(process.env.FUZZ_SEED) : DEFAULT_SEED;
const KEEP_TEMP = process.env.FUZZ_KEEP_TMP === "1";

function detectRustBinary(): { path: string; kind: string } | null {
  const envBin = process.env.CUTFILE_RS_BIN;
  if (envBin && existsSync(envBin)) {
    return { path: envBin, kind: "env(CUTFILE_RS_BIN)" };
  }
  const releaseBin = join(REPO_ROOT, "rust", "target", "release", "cutfile-rs");
  if (existsSync(releaseBin)) {
    return { path: releaseBin, kind: "release" };
  }
  const debugBin = join(REPO_ROOT, "rust", "target", "debug", "cutfile-rs");
  if (existsSync(debugBin)) {
    return { path: debugBin, kind: "debug" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (Mulberry32)
// ---------------------------------------------------------------------------

class Rng {
  private state: number;
  private idCounter = 0;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Inclusive integer in [min, max]. */
  int(min: number, max: number): number {
    if (max <= min) return min;
    return min + Math.floor(this.next() * (max - min + 1));
  }

  bool(prob = 0.5): boolean {
    return this.next() < prob;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)];
  }

  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }

  uid(prefix: string): string {
    this.idCounter += 1;
    return `${prefix}_${this.idCounter}`;
  }

  fork(salt: number): Rng {
    return new Rng(((this.state ^ (salt * 0x9e3779b1)) >>> 0) || 1);
  }
}

// ---------------------------------------------------------------------------
// Canonicalization, Strict Differential Comparator & Plan Invariants
// ---------------------------------------------------------------------------

function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalize(v);
      }
    }
    return out;
  }
  return value;
}

interface DiffEntry {
  path: string;
  left: unknown;
  right: unknown;
  reason: string;
}

const FLOAT_TOLERANCE = 1e-12;

function isFloatToleratedPath(path: string): boolean {
  return path === "$.duration_seconds";
}

function diffValues(
  a: unknown,
  b: unknown,
  path: string,
  diffs: DiffEntry[],
  maxDiffs = 20
): void {
  if (diffs.length >= maxDiffs) return;

  if (a === b) return;

  if (typeof a === "number" && typeof b === "number") {
    if (isFloatToleratedPath(path)) {
      if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < FLOAT_TOLERANCE) {
        return;
      }
      diffs.push({
        path,
        left: a,
        right: b,
        reason: `float mismatch (|a-b|=${Math.abs(a - b)} >= ${FLOAT_TOLERANCE})`,
      });
      return;
    }
    if (Object.is(a, b) || (a === 0 && b === 0)) return;
    diffs.push({ path, left: a, right: b, reason: "exact numeric mismatch" });
    return;
  }

  if (a === null || b === null || typeof a !== typeof b) {
    diffs.push({ path, left: a, right: b, reason: "type/value mismatch" });
    return;
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) {
      diffs.push({ path, left: a, right: b, reason: "array vs non-array mismatch" });
      return;
    }
    if (a.length !== b.length) {
      diffs.push({
        path,
        left: `Array(${a.length})`,
        right: `Array(${b.length})`,
        reason: `array length mismatch (${a.length} vs ${b.length})`,
      });
    }
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      diffValues(a[i], b[i], `${path}[${i}]`, diffs, maxDiffs);
      if (diffs.length >= maxDiffs) return;
    }
    return;
  }

  if (typeof a === "object" && typeof b === "object") {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(objA), ...Object.keys(objB)]);
    for (const key of Array.from(keys).sort()) {
      const hasA = Object.prototype.hasOwnProperty.call(objA, key);
      const hasB = Object.prototype.hasOwnProperty.call(objB, key);
      if (!hasA || !hasB) {
        diffs.push({
          path: `${path}.${key}`,
          left: hasA ? objA[key] : "<missing>",
          right: hasB ? objB[key] : "<missing>",
          reason: "missing key mismatch",
        });
      } else {
        diffValues(objA[key], objB[key], `${path}.${key}`, diffs, maxDiffs);
      }
      if (diffs.length >= maxDiffs) return;
    }
    return;
  }

  diffs.push({ path, left: a, right: b, reason: "value mismatch" });
}

function comparePlans(left: unknown, right: unknown): DiffEntry[] {
  const diffs: DiffEntry[] = [];
  diffValues(canonicalize(left), canonicalize(right), "$", diffs);
  return diffs;
}

function gcdNum(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

function assertCanonicalTuple(tuple: unknown, label: string, allowNegative = false): RationalTime {
  if (!Array.isArray(tuple) || tuple.length !== 2) {
    throw new Error(`${label}: expected rational tuple [num, den], got ${JSON.stringify(tuple)}`);
  }
  const [n, d] = tuple;
  if (!Number.isInteger(n) || !Number.isInteger(d)) {
    throw new Error(`${label}: non-integer rational tuple ${JSON.stringify(tuple)}`);
  }
  if (d <= 0) {
    throw new Error(`${label}: non-positive denominator ${JSON.stringify(tuple)}`);
  }
  if (!allowNegative && n < 0) {
    throw new Error(`${label}: unexpected negative rational ${JSON.stringify(tuple)}`);
  }
  if (n === 0 && d !== 1) {
    throw new Error(`${label}: non-canonical zero rational ${JSON.stringify(tuple)} (expected [0,1])`);
  }
  if (n !== 0 && gcdNum(n, d) !== 1) {
    throw new Error(`${label}: unreduced rational ${JSON.stringify(tuple)}`);
  }
  return new RationalTime(n, d);
}

function assertNodeInvariants(node: ResolvedNode, path: string): void {
  if (node.in !== null) assertCanonicalTuple(node.in, `${path}.in`, true);
  if (node.out !== null) assertCanonicalTuple(node.out, `${path}.out`, true);
  const rate = assertCanonicalTuple(node.rate, `${path}.rate`, false);
  if (rate.lte(RationalTime.ZERO)) {
    throw new Error(`${path}.rate must be > 0, got ${rate.toString()}`);
  }
  // A resolved choice node should never remain if it had children (only childless choice could remain)
  if (node.kind === "choice" && node.inputs.length > 0) {
    throw new Error(`${path}: choice node '${node.id}' with children was not unwrapped`);
  }
  for (let i = 0; i < node.inputs.length; i++) {
    assertNodeInvariants(node.inputs[i], `${path}.inputs[${i}]`);
  }
}

function assertPlanInvariants(plan: ResolvedPlan, context: string): void {
  const fps = assertCanonicalTuple(plan.output.fps, `${context}.output.fps`, false);
  if (fps.lte(RationalTime.ZERO)) {
    throw new Error(`${context}: fps must be > 0`);
  }

  let cursor = RationalTime.ZERO;
  for (let i = 0; i < plan.spans.length; i++) {
    const sp = plan.spans[i];
    const start = assertCanonicalTuple(sp.start, `${context}.spans[${i}].start`, false);
    const end = assertCanonicalTuple(sp.end, `${context}.spans[${i}].end`, false);
    const dur = assertCanonicalTuple(sp.duration, `${context}.spans[${i}].duration`, false);
    if (!start.eq(cursor)) {
      throw new Error(
        `${context}.spans[${i}] (${sp.span_id}): non-contiguous start ${start} != prev end ${cursor}`
      );
    }
    if (!start.add(dur).eq(end)) {
      throw new Error(
        `${context}.spans[${i}] (${sp.span_id}): start(${start}) + dur(${dur}) != end(${end})`
      );
    }
    cursor = end;
    for (let j = 0; j < sp.nodes.length; j++) {
      assertNodeInvariants(sp.nodes[j], `${context}.spans[${i}].nodes[${j}]`);
    }
  }

  let expectedDuration = cursor;
  for (let i = 0; i < plan.overlays.length; i++) {
    const ov = plan.overlays[i];
    const start = assertCanonicalTuple(ov.start, `${context}.overlays[${i}].start`, false);
    const end = assertCanonicalTuple(ov.end, `${context}.overlays[${i}].end`, false);
    const dur = assertCanonicalTuple(ov.duration, `${context}.overlays[${i}].duration`, false);
    if (dur.lte(RationalTime.ZERO)) {
      throw new Error(`${context}.overlays[${i}] (${ov.overlay_id}): non-positive duration ${dur}`);
    }
    if (!start.add(dur).eq(end)) {
      throw new Error(
        `${context}.overlays[${i}] (${ov.overlay_id}): start(${start}) + dur(${dur}) != end(${end})`
      );
    }
    if (!["event", "span_edge", "fallback"].includes(ov.anchor_source)) {
      throw new Error(`${context}.overlays[${i}]: invalid anchor_source '${ov.anchor_source}'`);
    }
    if (i > 0) {
      const prev = plan.overlays[i - 1];
      if (
        prev.layer > ov.layer ||
        (prev.layer === ov.layer && prev.overlay_id > ov.overlay_id)
      ) {
        throw new Error(
          `${context}: overlays out of sort order: (${prev.layer}, ${prev.overlay_id}) before (${ov.layer}, ${ov.overlay_id})`
        );
      }
    }
    assertNodeInvariants(ov.node, `${context}.overlays[${i}].node`);
    if (!(ov.node.kind === "op" && ov.node.op_name?.startsWith("color."))) {
      if (end.gt(expectedDuration)) {
        expectedDuration = end;
      }
    }
  }

  const totalDur = assertCanonicalTuple(plan.duration, `${context}.duration`, false);
  if (!totalDur.eq(expectedDuration)) {
    throw new Error(
      `${context}: total duration ${totalDur} != expected ${expectedDuration}`
    );
  }
  const secDiff = Math.abs(plan.duration_seconds - totalDur.toSeconds());
  if (secDiff >= FLOAT_TOLERANCE) {
    throw new Error(
      `${context}: duration_seconds ${plan.duration_seconds} diverges from ${totalDur.toSeconds()} by ${secDiff}`
    );
  }
}

// ---------------------------------------------------------------------------
// Corpus Constants & Adversarial Vocabulary
// ---------------------------------------------------------------------------

const BROADCAST_FPS: readonly Rational[] = [
  { num: 24000, den: 1001 },
  { num: 30000, den: 1001 },
  { num: 60000, den: 1001 },
  { num: 25, den: 1 },
  { num: 24, den: 1 },
  { num: 60, den: 1 },
];

const ADVERSARIAL_DURATIONS: readonly Rational[] = [
  { num: 0, den: 1 },
  { num: 1001, den: 24000 },
  { num: 1001, den: 30000 },
  { num: 1001, den: 60000 },
  { num: 7, den: 3 },
  { num: 13, den: 11 },
  { num: 17, den: 7 },
  { num: 5, den: 2 },
  { num: 1, den: 4 },
  { num: 24, den: 25 },
  { num: 3, den: 1 },
];

const RETIME_RATES: readonly Rational[] = [
  { num: 1, den: 2 },
  { num: 2, den: 1 },
  { num: 3, den: 2 },
  { num: 24000, den: 1001 },
  { num: 1, den: 1 },
];

const UNICODE_LABELS: readonly string[] = [
  "🎬 action!",
  "日本語テスト",
  "中文电影镜头",
  "café naïve résumé über",
  `quote "double" 'single'`,
  "emoji 🔥🇯🇵✨🎵",
  "slash\\back\nnewline\ttab",
  "العربية + עברית + Ελληνικά",
];

// ---------------------------------------------------------------------------
// Generated Film Descriptor
// ---------------------------------------------------------------------------

interface OverrideCase {
  label: string;
  options: ResolveOptions;
}

interface GeneratedFilm {
  id: string;
  name: string;
  category: string;
  path: string;
  spanTakes: Map<string, string[]>;
  branchArms: Map<string, string[]>;
  choiceTakes: Map<string, string[]>;
  overrideCases: OverrideCase[];
}

function buildOverrideCases(
  rng: Rng,
  spanTakes: Map<string, string[]>,
  branchArms: Map<string, string[]>,
  choiceTakes: Map<string, string[]>
): OverrideCase[] {
  const cases: OverrideCase[] = [{ label: "default", options: {} }];

  const multiSpans = Array.from(spanTakes.entries()).filter(([, takes]) => takes.length > 1);
  const multiBranches = Array.from(branchArms.entries()).filter(([, arms]) => arms.length > 1);
  const multiChoices = Array.from(choiceTakes.entries()).filter(([, takes]) => takes.length > 1);

  if (multiSpans.length > 0 || multiBranches.length > 0 || multiChoices.length > 0) {
    // Override set 1: pick alternate takes/branches/nodes
    const opts1: ResolveOptions = {};
    if (multiSpans.length > 0) {
      opts1.takeOverrides = {};
      for (const [spId, takes] of multiSpans) {
        if (rng.bool(0.75)) {
          opts1.takeOverrides[spId] = rng.pick(takes);
        }
      }
      if (Object.keys(opts1.takeOverrides).length === 0) {
        const [spId, takes] = rng.pick(multiSpans);
        opts1.takeOverrides[spId] = takes[takes.length - 1];
      }
    }
    if (multiBranches.length > 0) {
      opts1.branchOverrides = {};
      for (const [bpId, arms] of multiBranches) {
        opts1.branchOverrides[bpId] = arms[arms.length - 1];
      }
    }
    if (multiChoices.length > 0) {
      opts1.nodeOverrides = {};
      for (const [chId, takes] of multiChoices) {
        opts1.nodeOverrides[chId] = takes[takes.length - 1];
      }
    }
    cases.push({ label: "override_alt", options: opts1 });

    // Override set 2: random mix (including switching branches back or picking different choices)
    const opts2: ResolveOptions = {};
    if (multiSpans.length > 0) {
      opts2.takeOverrides = {};
      for (const [spId, takes] of multiSpans) {
        opts2.takeOverrides[spId] = rng.pick(takes);
      }
    }
    if (multiBranches.length > 0) {
      opts2.branchOverrides = {};
      for (const [bpId, arms] of multiBranches) {
        opts2.branchOverrides[bpId] = rng.pick(arms);
      }
    }
    if (multiChoices.length > 0) {
      opts2.nodeOverrides = {};
      for (const [chId, takes] of multiChoices) {
        opts2.nodeOverrides[chId] = rng.pick(takes);
      }
    }
    cases.push({ label: "override_rand", options: opts2 });
  }

  return cases;
}

// ---------------------------------------------------------------------------
// Base Film Helper
// ---------------------------------------------------------------------------

function createBaseFilm(
  workDir: string,
  name: string,
  fps: Rational,
  meta: MetaObject = {}
): { cf: Cutfile; path: string } {
  const filePath = join(workDir, `${name}.cut`);
  const cf = Cutfile.create(filePath, {
    id: `film_${name}`,
    root_sequence_id: "seq_root",
    width: 1920,
    height: 1080,
    fps,
    color_space: "rec709",
    sample_rate: 48000,
    channels: 2,
    target_lufs: -14.0,
    meta: { generator: "differential-fuzz", case: name, ...meta },
  });
  return { cf, path: filePath };
}

function putStandardAssets(cf: Cutfile): {
  av1: string;
  av2: string;
  aud1: string;
  code1: string;
  lut1: string;
  scene3d: string;
} {
  const codeBlob = cf.putBlob("export function render(ctx, t) { ctx.fillRect(0, 0, t * 10, 10); }", "application/javascript");
  const lutBlob = cf.putBlob("LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n", "text/plain");
  const usdBlob = cf.putBlob("#usda 1.0\ndef Xform \"Root\" {}\n", "model/vnd.usd+ascii");

  cf.putAsset({
    id: "asset_av_main",
    kind: "av",
    uri: "media/main_cam.mov",
    width: 1920,
    height: 1080,
    fps: { num: 24000, den: 1001 },
    sample_rate: 48000,
    channels: 2,
    duration: { num: 120, den: 1 },
    meta: { camera: "A-cam" },
  });
  cf.putAsset({
    id: "asset_av_broll",
    kind: "video",
    uri: "media/broll.mov",
    width: 3840,
    height: 2160,
    fps: { num: 60000, den: 1001 },
    duration: { num: 90, den: 1 },
    meta: { camera: "B-cam" },
  });
  cf.putAsset({
    id: "asset_audio_bed",
    kind: "audio",
    uri: "media/score.wav",
    sample_rate: 48000,
    channels: 2,
    duration: { num: 180, den: 1 },
    meta: { bpm: 120 },
  });
  cf.putAsset({
    id: "asset_code_gfx",
    kind: "code",
    blob_sha256: codeBlob,
    sha256: codeBlob,
    engine: "html_canvas",
    width: 1920,
    height: 1080,
    meta: { title: "Lower Third" },
  });
  cf.putAsset({
    id: "asset_lut_film",
    kind: "lut",
    blob_sha256: lutBlob,
    sha256: lutBlob,
    meta: { look: "Kodak2383" },
  });
  cf.putAsset({
    id: "asset_3d_hero",
    kind: "3d",
    blob_sha256: usdBlob,
    sha256: usdBlob,
    engine: "blender",
    width: 1920,
    height: 1080,
    meta: { scene: "hero_orb" },
  });

  return {
    av1: "asset_av_main",
    av2: "asset_av_broll",
    aud1: "asset_audio_bed",
    code1: "asset_code_gfx",
    lut1: "asset_lut_film",
    scene3d: "asset_3d_hero",
  };
}

// ---------------------------------------------------------------------------
// 16 Targeted Adversarial Archetypes
// ---------------------------------------------------------------------------

function buildAdversarialArchetypes(workDir: string, rng: Rng): GeneratedFilm[] {
  const films: GeneratedFilm[] = [];

  // 01: Broadcast 24000/1001 + zero-duration takes + fractional durations
  {
    const name = "adv_01_broadcast_23976_zero_frac";
    const { cf, path } = createBaseFilm(workDir, name, { num: 24000, den: 1001 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    const specs: Array<{ id: string; takes: Array<{ tid: string; dur: Rational; inT: Rational }> }> = [
      {
        id: "sp_zero_start",
        takes: [
          { tid: "t_zero", dur: { num: 0, den: 1 }, inT: { num: 0, den: 1 } },
          { tid: "t_one_frame", dur: { num: 1001, den: 24000 }, inT: { num: 1001, den: 24000 } },
        ],
      },
      {
        id: "sp_frac_7_3",
        takes: [
          { tid: "t_a", dur: { num: 7, den: 3 }, inT: { num: 2, den: 3 } },
          { tid: "t_b", dur: { num: 13, den: 11 }, inT: { num: 5, den: 11 } },
        ],
      },
      {
        id: "sp_zero_mid",
        takes: [
          { tid: "t_zero", dur: { num: 0, den: 1 }, inT: { num: 1, den: 1 } },
          { tid: "t_nonzero", dur: { num: 1001, den: 24000 }, inT: { num: 1, den: 1 } },
        ],
      },
      {
        id: "sp_frac_13_11",
        takes: [
          { tid: "t_main", dur: { num: 13, den: 11 }, inT: { num: 10, den: 1 } },
          { tid: "t_alt", dur: { num: 0, den: 1 }, inT: { num: 10, den: 1 } },
        ],
      },
    ];

    for (const s of specs) {
      cf.putSpan(s.id, s.takes[0].tid, { note: "broadcast_frac" });
      spanTakes.set(s.id, s.takes.map((t) => t.tid));
      for (const tk of s.takes) {
        const outT = RationalTime.from(tk.inT).add(RationalTime.from(tk.dur)).toObject();
        cf.putTake(s.id, tk.tid, tk.dur, [
          {
            id: `n_${s.id}_${tk.tid}`,
            kind: "media",
            asset_id: a.av1,
            in: tk.inT,
            out: outT,
            rate: { num: 1, den: 1 },
          },
        ]);
      }
      cf.appendSequenceItem("seq_root", "span", s.id);
    }
    cf.close();
    films.push({
      id: "01",
      name,
      category: "broadcast_zero_frac",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 02: Broadcast 30000/1001 + unreduced input rationals
  {
    const name = "adv_02_broadcast_2997_unreduced";
    const { cf, path } = createBaseFilm(workDir, name, { num: 60000, den: 2002 }); // reduces to 30000/1001
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    cf.putSpan("sp_1", "t1");
    cf.putTake("sp_1", "t1", { num: 2002, den: 60000 }, [
      {
        id: "n_unred_1",
        kind: "media",
        asset_id: a.av2,
        in: { num: 0, den: 48000 },
        out: { num: 14, den: 6 },
        rate: { num: 6, den: 4 }, // reduces to 3/2
      },
    ]);
    cf.putTake("sp_1", "t2", { num: 26, den: 22 }, [
      {
        id: "n_unred_2",
        kind: "card",
        params: { text: "Unreduced", bg: "#112233" },
      },
    ]);
    spanTakes.set("sp_1", ["t1", "t2"]);
    cf.appendSequenceItem("seq_root", "span", "sp_1");

    cf.putSpan("sp_2", "t1");
    cf.putTake("sp_2", "t1", { num: 1001, den: 60000 }, [
      { id: "n_unred_3", kind: "media", asset_id: a.av1, in: { num: 4, den: 8 }, out: { num: 10, den: 8 } },
    ]);
    spanTakes.set("sp_2", ["t1"]);
    cf.appendSequenceItem("seq_root", "span", "sp_2");

    cf.close();
    films.push({
      id: "02",
      name,
      category: "broadcast_unreduced",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 03: Nested multi-level branch_point -> sequence -> branch_point (depth 3) + inactive branch overlays
  {
    const name = "adv_03_nested_branches_depth3";
    const { cf, path } = createBaseFilm(workDir, name, { num: 25, den: 1 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    const makeSpan = (id: string, dur: Rational) => {
      cf.putSpan(id, "t1");
      cf.putTake(id, "t1", dur, [
        { id: `n_${id}`, kind: "media", asset_id: a.av1, in: { num: 1, den: 1 }, out: { num: 5, den: 1 } },
      ]);
      spanTakes.set(id, ["t1"]);
    };

    makeSpan("sp_intro", { num: 2, den: 1 });
    makeSpan("sp_L1A", { num: 3, den: 2 });
    makeSpan("sp_L1B", { num: 7, den: 3 });
    makeSpan("sp_L2A", { num: 13, den: 11 });
    makeSpan("sp_L2B", { num: 5, den: 4 });
    makeSpan("sp_L3A", { num: 1001, den: 24000 });
    makeSpan("sp_L3B", { num: 1, den: 1 });
    makeSpan("sp_outro", { num: 2, den: 1 });

    // Level 3 branch point
    cf.putSequence("seq_L3A");
    cf.appendSequenceItem("seq_L3A", "span", "sp_L3A");
    cf.putSequence("seq_L3B");
    cf.appendSequenceItem("seq_L3B", "span", "sp_L3B");
    cf.putBranchPoint("bp_L3", "arm_L3A");
    cf.putBranch("bp_L3", "arm_L3A", "seq_L3A");
    cf.putBranch("bp_L3", "arm_L3B", "seq_L3B");
    branchArms.set("bp_L3", ["arm_L3A", "arm_L3B"]);

    // Level 2 branch point
    cf.putSequence("seq_L2A");
    cf.appendSequenceItem("seq_L2A", "span", "sp_L2A");
    cf.appendSequenceItem("seq_L2A", "branch_point", "bp_L3");
    cf.putSequence("seq_L2B");
    cf.appendSequenceItem("seq_L2B", "span", "sp_L2B");
    cf.putBranchPoint("bp_L2", "arm_L2A");
    cf.putBranch("bp_L2", "arm_L2A", "seq_L2A");
    cf.putBranch("bp_L2", "arm_L2B", "seq_L2B");
    branchArms.set("bp_L2", ["arm_L2A", "arm_L2B"]);

    // Level 1 branch point
    cf.putSequence("seq_L1A");
    cf.appendSequenceItem("seq_L1A", "span", "sp_L1A");
    cf.appendSequenceItem("seq_L1A", "branch_point", "bp_L2");
    cf.putSequence("seq_L1B");
    cf.appendSequenceItem("seq_L1B", "span", "sp_L1B");
    cf.putBranchPoint("bp_L1", "arm_L1A");
    cf.putBranch("bp_L1", "arm_L1A", "seq_L1A");
    cf.putBranch("bp_L1", "arm_L1B", "seq_L1B");
    branchArms.set("bp_L1", ["arm_L1A", "arm_L1B"]);

    cf.appendSequenceItem("seq_root", "span", "sp_intro");
    cf.appendSequenceItem("seq_root", "branch_point", "bp_L1");
    cf.appendSequenceItem("seq_root", "span", "sp_outro");

    // Overlays targeting active and inactive branches (must produce 0 warnings when dropped!)
    cf.putOverlay({
      id: "ov_on_L1B_inactive",
      layer: 10,
      start_ref_span_id: "sp_L1B",
      start_edge: "start",
      duration: { num: 1, den: 1 },
      node: { id: "n_ov_L1B", kind: "code", asset_id: a.code1 },
    });
    cf.putOverlay({
      id: "ov_on_L2B_inactive",
      layer: 12,
      start_ref_span_id: "sp_L2B",
      start_edge: "start",
      duration: { num: 1, den: 2 },
      node: { id: "n_ov_L2B", kind: "card", params: { text: "L2B" } },
    });
    cf.putOverlay({
      id: "ov_on_L3B_inactive",
      layer: 14,
      start_ref_span_id: "sp_L3B",
      start_edge: "start",
      duration: { num: 1, den: 2 },
      node: { id: "n_ov_L3B", kind: "media", asset_id: a.aud1, in: { num: 0, den: 1 }, out: { num: 1, den: 2 } },
    });
    cf.putOverlay({
      id: "ov_on_L3A_active",
      layer: 15,
      start_ref_span_id: "sp_L3A",
      start_edge: "start",
      duration: { num: 1, den: 1 },
      node: { id: "n_ov_L3A", kind: "code", asset_id: a.code1 },
    });

    cf.close();
    const overrideCases = buildOverrideCases(rng, spanTakes, branchArms, choiceTakes);
    overrideCases.push({
      label: "branch_L3B_only",
      options: { branchOverrides: { bp_L3: "arm_L3B" } },
    });
    overrideCases.push({
      label: "branch_L1B_flip",
      options: { branchOverrides: { bp_L1: "arm_L1B" } },
    });
    films.push({
      id: "03",
      name,
      category: "nested_branches_depth3",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases,
    });
  }

  // 04: Universal choice stacks everywhere (span take, nested in op, choice-in-choice, overlay)
  {
    const name = "adv_04_universal_choice_stacks";
    const { cf, path } = createBaseFilm(workDir, name, { num: 24, den: 1 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    cf.putSpan("sp_choice_span", "t1");
    spanTakes.set("sp_choice_span", ["t1", "t2"]);
    choiceTakes.set("ch_top", ["ch_top_a", "ch_top_b"]);
    choiceTakes.set("ch_nested_op", ["ch_op_a", "ch_op_b", "ch_op_c"]);
    choiceTakes.set("ch_inner", ["ch_in_1", "ch_in_2"]);
    choiceTakes.set("ch_overlay", ["ch_ov_a", "ch_ov_b"]);

    // Choice at span top level + choice inside op + choice inside choice
    cf.putTake("sp_choice_span", "t1", { num: 4, den: 1 }, [
      {
        id: "ch_top",
        kind: "choice",
        params: { active: "ch_top_a", label: "Top Visual" },
        inputs: [
          {
            id: "ch_top_a",
            kind: "op",
            op_name: "video.composite",
            params: { blend: "over" },
            meta: { label: "Composite Stack" },
            inputs: [
              {
                id: "ch_nested_op",
                kind: "choice",
                // Omit params.active intentionally -> defaults to children[0]
                meta: { label: "Nested Op Choice" },
                inputs: [
                  {
                    id: "ch_op_a",
                    kind: "media",
                    asset_id: a.av1,
                    in: { num: 0, den: 1 },
                    out: { num: 4, den: 1 },
                    meta: { label: "Cam A" },
                  },
                  {
                    id: "ch_op_b",
                    kind: "media",
                    asset_id: a.av2,
                    in: { num: 1, den: 1 },
                    out: { num: 5, den: 1 },
                    params: { title: "Cam B Title" },
                  },
                  {
                    id: "ch_op_c",
                    kind: "choice",
                    params: { active: "ch_in_2", label: "Inner Choice" },
                    inputs: [
                      { id: "ch_in_1", kind: "card", params: { text: "Inner 1" } },
                      { id: "ch_in_2", kind: "card", params: { text: "Inner 2" } },
                    ],
                  },
                ],
              },
            ],
          },
          {
            id: "ch_top_b",
            kind: "card",
            params: { title: "Alt Card", bg: "#000000" },
          },
        ],
      },
    ]);
    cf.putTake("sp_choice_span", "t2", { num: 2, den: 1 }, [
      { id: "n_t2_card", kind: "card", params: { text: "Take 2 simple" } },
    ]);
    cf.appendSequenceItem("seq_root", "span", "sp_choice_span");

    // Choice on overlay
    cf.putOverlay({
      id: "ov_with_choice",
      layer: 20,
      start_ref_span_id: "sp_choice_span",
      start_edge: "start",
      start_offset: { num: 1, den: 2 },
      duration: { num: 2, den: 1 },
      node: {
        id: "ch_overlay",
        kind: "choice",
        params: { active: "ch_ov_b", label: "Overlay GFX" },
        inputs: [
          { id: "ch_ov_a", kind: "code", asset_id: a.code1, meta: { label: "Canvas A" } },
          { id: "ch_ov_b", kind: "card", params: { title: "Card B" } },
        ],
      },
    });

    cf.close();
    const overrideCases = buildOverrideCases(rng, spanTakes, branchArms, choiceTakes);
    overrideCases.push({
      label: "choice_nested_into_inner",
      options: {
        nodeOverrides: {
          ch_top: "ch_top_a",
          ch_nested_op: "ch_op_c",
          ch_inner: "ch_in_1",
          ch_overlay: "ch_ov_a",
        },
      },
    });
    // Adversarial unknown node override: must fall back to children[0] identically across all 3 runtimes!
    overrideCases.push({
      label: "choice_unknown_override_fallback",
      options: {
        nodeOverrides: {
          ch_overlay: "nonexistent_child_id",
        },
      },
    });
    films.push({
      id: "04",
      name,
      category: "universal_choice",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases,
    });
  }

  // 05: Negative J-cut offsets clamping at 0/1 (span_edge, event, and fallback)
  {
    const name = "adv_05_negative_jcut_clamp";
    const { cf, path } = createBaseFilm(workDir, name, { num: 24000, den: 1001 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    cf.putEvent({
      id: "ev_early_word",
      asset_id: a.av1,
      kind: "word",
      label: "hello",
      in: { num: 1, den: 4 },
      out: { num: 1, den: 2 },
      meta: {},
    });
    cf.putEvent({
      id: "ev_oor_word",
      asset_id: a.av1,
      kind: "word",
      label: "too_late",
      in: { num: 50, den: 1 },
      out: { num: 51, den: 1 },
      meta: {},
    });

    cf.putSpan("sp_a", "t1");
    cf.putTake("sp_a", "t1", { num: 2, den: 1 }, [
      { id: "n_a", kind: "media", asset_id: a.av1, in: { num: 0, den: 1 }, out: { num: 2, den: 1 } },
    ]);
    spanTakes.set("sp_a", ["t1"]);
    cf.appendSequenceItem("seq_root", "span", "sp_a");

    cf.putSpan("sp_b", "t1");
    cf.putTake("sp_b", "t1", { num: 3, den: 1 }, [
      { id: "n_b", kind: "media", asset_id: a.av2, in: { num: 0, den: 1 }, out: { num: 3, den: 1 } },
    ]);
    spanTakes.set("sp_b", ["t1"]);
    cf.appendSequenceItem("seq_root", "span", "sp_b");

    // Clamps to 0/1 on span_edge
    cf.putOverlay({
      id: "ov_jcut_span_clamp",
      layer: 5,
      start_ref_span_id: "sp_a",
      start_edge: "start",
      start_offset: { num: -5, den: 2 },
      duration: { num: 2, den: 1 },
      node: { id: "n_j1", kind: "media", asset_id: a.aud1, in: { num: 0, den: 1 }, out: { num: 2, den: 1 } },
    });
    // Clamps to 0/1 on event anchor
    cf.putOverlay({
      id: "ov_jcut_event_clamp",
      layer: 6,
      start_ref_span_id: "sp_a",
      start_event_id: "ev_early_word",
      start_edge: "start",
      start_offset: { num: -10, den: 3 },
      duration: { num: 3, den: 2 },
      node: { id: "n_j2", kind: "code", asset_id: a.code1 },
    });
    // Clamps to 0/1 on negative fallback offset
    cf.putOverlay({
      id: "ov_jcut_fallback_clamp",
      layer: 7,
      start_ref_span_id: "sp_a",
      start_event_id: "ev_oor_word",
      start_edge: "start",
      start_fallback_offset: { num: -7, den: 3 },
      duration: { num: 1, den: 1 },
      node: { id: "n_j3", kind: "card", params: { text: "fallback clamped" } },
    });
    // Valid negative J-cut on sp_b that does NOT clamp (2 - 3/4 = 5/4)
    cf.putOverlay({
      id: "ov_jcut_noclamp",
      layer: 8,
      start_ref_span_id: "sp_b",
      start_edge: "start",
      start_offset: { num: -3, den: 4 },
      duration: { num: 2, den: 1 },
      node: { id: "n_j4", kind: "media", asset_id: a.aud1, in: { num: 1, den: 1 }, out: { num: 3, den: 1 } },
    });

    cf.close();
    films.push({
      id: "05",
      name,
      category: "negative_jcut_clamp",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 06: Retimed media (1/2, 2/1, 3/2, 24000/1001) with word & beat event anchors
  {
    const name = "adv_06_retimed_media_events";
    const { cf, path } = createBaseFilm(workDir, name, { num: 24000, den: 1001 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    cf.putEvent({
      id: "ev_w1",
      asset_id: a.av1,
      kind: "word",
      label: "slowmo",
      in: { num: 11, den: 1 },
      out: { num: 12, den: 1 },
      meta: {},
    });
    cf.putEvent({
      id: "ev_w2",
      asset_id: a.av1,
      kind: "beat",
      label: "bar_4_beat_1",
      in: { num: 13, den: 1 },
      out: { num: 27, den: 2 },
      meta: {},
    });
    cf.putEvent({
      id: "ev_w3",
      asset_id: a.av2,
      kind: "word",
      label: "ntsc_rate",
      in: { num: 20, den: 1 },
      out: { num: 44, den: 1 },
      meta: {},
    });

    const rates: Array<{ id: string; rate: Rational; asset: string; evId: string; inS: Rational; dur: Rational }> = [
      { id: "sp_r_half", rate: { num: 1, den: 2 }, asset: a.av1, evId: "ev_w1", inS: { num: 10, den: 1 }, dur: { num: 6, den: 1 } },
      { id: "sp_r_double", rate: { num: 2, den: 1 }, asset: a.av1, evId: "ev_w2", inS: { num: 10, den: 1 }, dur: { num: 4, den: 1 } },
      { id: "sp_r_3_2", rate: { num: 3, den: 2 }, asset: a.av1, evId: "ev_w1", inS: { num: 10, den: 1 }, dur: { num: 4, den: 1 } },
      { id: "sp_r_ntsc", rate: { num: 24000, den: 1001 }, asset: a.av2, evId: "ev_w3", inS: { num: 10, den: 1 }, dur: { num: 5, den: 1 } },
    ];

    for (const r of rates) {
      cf.putSpan(r.id, "t1");
      spanTakes.set(r.id, ["t1"]);
      cf.putTake(r.id, "t1", r.dur, [
        {
          id: `n_${r.id}`,
          kind: "media",
          asset_id: r.asset,
          in: r.inS,
          out: { num: 60, den: 1 },
          rate: r.rate,
        },
      ]);
      cf.appendSequenceItem("seq_root", "span", r.id);

      cf.putOverlay({
        id: `ov_start_${r.id}`,
        layer: 10,
        start_ref_span_id: r.id,
        start_event_id: r.evId,
        start_edge: "start",
        start_offset: { num: 1, den: 12 },
        duration: { num: 7, den: 6 },
        node: { id: `n_ovs_${r.id}`, kind: "code", asset_id: a.code1 },
      });
      cf.putOverlay({
        id: `ov_end_${r.id}`,
        layer: 11,
        start_ref_span_id: r.id,
        start_event_id: r.evId,
        start_edge: "end",
        start_offset: { num: -1, den: 24 },
        duration: { num: 1, den: 2 },
        node: { id: `n_ove_${r.id}`, kind: "card", params: { text: r.id } },
      });
    }

    cf.close();
    films.push({
      id: "06",
      name,
      category: "retimed_media_events",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 07: Out-of-range events with fallback AND without fallback (clean drop + warning)
  {
    const name = "adv_07_out_of_range_events";
    const { cf, path } = createBaseFilm(workDir, name, { num: 30000, den: 1001 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    cf.putEvent({
      id: "ev_before_in",
      asset_id: a.av1,
      kind: "word",
      label: "trimmed_before",
      in: { num: 1, den: 1 },
      out: { num: 2, den: 1 },
      meta: {},
    });
    cf.putEvent({
      id: "ev_after_out",
      asset_id: a.av1,
      kind: "word",
      label: "trimmed_after",
      in: { num: 40, den: 1 },
      out: { num: 41, den: 1 },
      meta: {},
    });
    cf.putEvent({
      id: "ev_wrong_asset",
      asset_id: a.av2,
      kind: "beat",
      label: "other_asset_beat",
      in: { num: 1, den: 1 },
      out: { num: 2, den: 1 },
      meta: {},
    });
    cf.putEvent({
      id: "ev_exact_boundary",
      asset_id: a.av1,
      kind: "word",
      label: "boundary_ok",
      in: { num: 10, den: 1 },
      out: { num: 13, den: 1 },
      meta: {},
    });

    cf.putSpan("sp_trim", "t1");
    spanTakes.set("sp_trim", ["t1", "t2"]);
    cf.putTake("sp_trim", "t1", { num: 3, den: 1 }, [
      { id: "n_trim_1", kind: "media", asset_id: a.av1, in: { num: 10, den: 1 }, out: { num: 13, den: 1 } },
    ]);
    // Take 2 includes ev_before_in!
    cf.putTake("sp_trim", "t2", { num: 5, den: 1 }, [
      { id: "n_trim_2", kind: "media", asset_id: a.av1, in: { num: 0, den: 1 }, out: { num: 5, den: 1 } },
    ]);
    cf.appendSequenceItem("seq_root", "span", "sp_trim");

    // 1. Out-of-range before in WITH fallback
    cf.putOverlay({
      id: "ov_oor_before_fb",
      layer: 10,
      start_ref_span_id: "sp_trim",
      start_event_id: "ev_before_in",
      start_edge: "start",
      start_fallback_offset: { num: 1, den: 3 },
      duration: { num: 1, den: 1 },
      node: { id: "n_fb1", kind: "code", asset_id: a.code1 },
    });
    // 2. Out-of-range before in WITHOUT fallback (drops cleanly with warning)
    cf.putOverlay({
      id: "ov_oor_before_drop",
      layer: 11,
      start_ref_span_id: "sp_trim",
      start_event_id: "ev_before_in",
      start_edge: "start",
      duration: { num: 1, den: 1 },
      node: { id: "n_dr1", kind: "code", asset_id: a.code1 },
    });
    // 3. Out-of-range after out WITH fallback
    cf.putOverlay({
      id: "ov_oor_after_fb",
      layer: 12,
      start_ref_span_id: "sp_trim",
      start_event_id: "ev_after_out",
      start_edge: "start",
      start_fallback_offset: { num: 2, den: 3 },
      duration: { num: 1, den: 2 },
      node: { id: "n_fb2", kind: "card", params: { text: "after fb" } },
    });
    // 4. Wrong asset WITHOUT fallback (drops cleanly with warning)
    cf.putOverlay({
      id: "ov_wrong_asset_drop",
      layer: 13,
      start_ref_span_id: "sp_trim",
      start_event_id: "ev_wrong_asset",
      start_edge: "start",
      duration: { num: 1, den: 1 },
      node: { id: "n_dr2", kind: "card", params: { text: "wrong asset" } },
    });
    // 5. Wrong asset WITH fallback
    cf.putOverlay({
      id: "ov_wrong_asset_fb",
      layer: 14,
      start_ref_span_id: "sp_trim",
      start_event_id: "ev_wrong_asset",
      start_edge: "start",
      start_fallback_offset: { num: 0, den: 1 },
      duration: { num: 1, den: 2 },
      node: { id: "n_fb3", kind: "card", params: { text: "wrong asset fb" } },
    });
    // 6. Exact boundary event (start == span.start, end == span.end -> inclusive <= check!)
    cf.putOverlay({
      id: "ov_boundary_end",
      layer: 15,
      start_ref_span_id: "sp_trim",
      start_event_id: "ev_exact_boundary",
      start_edge: "end",
      start_offset: { num: -1, den: 2 },
      duration: { num: 1, den: 2 },
      node: { id: "n_bnd", kind: "code", asset_id: a.code1 },
    });

    cf.close();
    films.push({
      id: "07",
      name,
      category: "out_of_range_events",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 08: Standalone color.lut / color.grade overlays extending past last span vs trailing L-cut media/code overlays
  {
    const name = "adv_08_color_vs_lcut_duration";
    const { cf, path } = createBaseFilm(workDir, name, { num: 24, den: 1 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    cf.putSpan("sp_short", "t1");
    spanTakes.set("sp_short", ["t1"]);
    cf.putTake("sp_short", "t1", { num: 3, den: 1 }, [
      { id: "n_short", kind: "media", asset_id: a.av1, in: { num: 0, den: 1 }, out: { num: 3, den: 1 } },
    ]);
    cf.appendSequenceItem("seq_root", "span", "sp_short");

    // Color LUT extending to 100s — MUST NOT extend film duration
    cf.putOverlay({
      id: "ov_color_lut",
      layer: 90,
      start_ref_span_id: "sp_short",
      start_edge: "start",
      duration: { num: 100, den: 1 },
      node: {
        id: "n_lut_pass",
        kind: "op",
        op_name: "color.lut",
        asset_id: a.lut1,
        params: { intensity: 0.85 },
      },
    });
    // Color grade extending to 50s — MUST NOT extend film duration
    cf.putOverlay({
      id: "ov_color_grade",
      layer: 91,
      start_ref_span_id: "sp_short",
      start_edge: "start",
      duration: { num: 50, den: 1 },
      node: {
        id: "n_grade_pass",
        kind: "op",
        op_name: "color.grade",
        params: { exposure: 0.25, contrast: 1.1 },
      },
    });
    // Choice overlay switching between color.grade (excluded from duration!) and trailing L-cut code (extends duration to 5.5s!)
    choiceTakes.set("ch_tail", ["n_tail_color", "n_tail_lcut_media", "n_tail_lcut_code"]);
    cf.putOverlay({
      id: "ov_choice_tail",
      layer: 30,
      start_ref_span_id: "sp_short",
      start_edge: "end",
      start_offset: { num: -1, den: 2 },
      duration: { num: 3, den: 1 }, // ends at 5.5s = 11/2
      node: {
        id: "ch_tail",
        kind: "choice",
        params: { active: "n_tail_color", label: "Tail Mode" },
        inputs: [
          { id: "n_tail_color", kind: "op", op_name: "color.grade", params: { saturation: 1.05 } },
          {
            id: "n_tail_lcut_media",
            kind: "media",
            asset_id: a.aud1,
            in: { num: 0, den: 1 },
            out: { num: 3, den: 1 },
          },
          { id: "n_tail_lcut_code", kind: "code", asset_id: a.code1 },
        ],
      },
    });

    cf.close();
    const overrideCases: OverrideCase[] = [
      { label: "default_color_excluded", options: {} },
      { label: "override_lcut_media", options: { nodeOverrides: { ch_tail: "n_tail_lcut_media" } } },
      { label: "override_lcut_code", options: { nodeOverrides: { ch_tail: "n_tail_lcut_code" } } },
    ];
    films.push({
      id: "08",
      name,
      category: "color_vs_lcut_duration",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases,
    });
  }

  // 09: Deep nested op DAGs (4 levels) + event resolution through deep DAG
  {
    const name = "adv_09_deep_op_dag_depth4";
    const { cf, path } = createBaseFilm(workDir, name, { num: 60, den: 1 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    cf.putEvent({
      id: "ev_deep_word",
      asset_id: a.av1,
      kind: "word",
      label: "deep_dag_anchor",
      in: { num: 6, den: 1 },
      out: { num: 7, den: 1 },
      meta: {},
    });

    cf.putSpan("sp_dag", "t1");
    spanTakes.set("sp_dag", ["t1"]);
    cf.putTake("sp_dag", "t1", { num: 4, den: 1 }, [
      {
        id: "op_L1_composite",
        kind: "op",
        op_name: "video.composite",
        params: { mode: "screen", opacity: 0.9 },
        inputs: [
          {
            id: "op_L2_transform",
            kind: "op",
            op_name: "video.transform",
            params: { scale: 1.05, tx: -12, ty: 8 },
            inputs: [
              {
                id: "op_L3_grade",
                kind: "op",
                op_name: "color.grade",
                params: { lift: [0.01, 0, -0.01] },
                inputs: [
                  {
                    id: "op_L4_blur",
                    kind: "op",
                    op_name: "video.blur",
                    params: { radius: 2 },
                    inputs: [
                      {
                        id: "leaf_media_deep",
                        kind: "media",
                        asset_id: a.av1,
                        in: { num: 5, den: 1 },
                        out: { num: 9, den: 1 },
                        rate: { num: 1, den: 1 },
                      },
                    ],
                  },
                ],
              },
            ],
          },
          {
            id: "op_L2_audio_chain",
            kind: "op",
            op_name: "audio.gain",
            params: { db: -3.5 },
            inputs: [
              {
                id: "op_L3_fade",
                kind: "op",
                op_name: "audio.fade",
                params: { in_ms: 150, out_ms: 250 },
                inputs: [
                  {
                    id: "leaf_audio_deep",
                    kind: "media",
                    asset_id: a.aud1,
                    in: { num: 0, den: 1 },
                    out: { num: 4, den: 1 },
                  },
                ],
              },
            ],
          },
        ],
      },
    ]);
    cf.appendSequenceItem("seq_root", "span", "sp_dag");

    cf.putOverlay({
      id: "ov_deep_anchor",
      layer: 15,
      start_ref_span_id: "sp_dag",
      start_event_id: "ev_deep_word",
      start_edge: "start",
      duration: { num: 3, den: 2 },
      node: { id: "n_deep_ov", kind: "code", asset_id: a.code1 },
    });

    cf.close();
    films.push({
      id: "09",
      name,
      category: "deep_op_dag",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 10: Unicode event labels, metadata, and params stress test
  {
    const name = "adv_10_unicode_metadata";
    const { cf, path } = createBaseFilm(workDir, name, { num: 24, den: 1 }, {
      title: "🎬 日本語カフェ 'quoted' \"film\" \\path",
      tags: [...UNICODE_LABELS],
    });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    for (let i = 0; i < UNICODE_LABELS.length; i++) {
      cf.putEvent({
        id: `ev_uni_${i}`,
        asset_id: a.av1,
        kind: "word",
        label: UNICODE_LABELS[i],
        in: { num: i, den: 2 },
        out: { num: i + 1, den: 2 },
        meta: { speaker: UNICODE_LABELS[(i + 3) % UNICODE_LABELS.length] },
      });
    }

    cf.putSpan("sp_uni", "t1", { note: "日本語 + 🎬 + café \"quotes\"" });
    spanTakes.set("sp_uni", ["t1"]);
    cf.putTake(
      "sp_uni",
      "t1",
      { num: 5, den: 1 },
      [
        {
          id: "n_uni_media",
          kind: "media",
          asset_id: a.av1,
          in: { num: 0, den: 1 },
          out: { num: 5, den: 1 },
          meta: { caption: `line1\nline2\t"quoted" 'single' 🇯🇵` },
        },
        {
          id: "n_uni_card",
          kind: "card",
          layer: 2,
          params: { text: "中文电影 — résumé — 🔥", nested: { a: "é", b: "Ω", c: "🚀" } },
        },
      ],
      { director: "José Álvarez / 山田太郎" }
    );
    cf.appendSequenceItem("seq_root", "span", "sp_uni");

    cf.putOverlay({
      id: "ov_uni_event",
      layer: 10,
      start_ref_span_id: "sp_uni",
      start_event_id: "ev_uni_2",
      start_edge: "start",
      duration: { num: 2, den: 1 },
      node: {
        id: "n_uni_ov",
        kind: "code",
        asset_id: a.code1,
        params: { subtitle: UNICODE_LABELS[0], escaped: UNICODE_LABELS[6] },
      },
      meta: { label: UNICODE_LABELS[3] },
    });

    cf.close();
    films.push({
      id: "10",
      name,
      category: "unicode_metadata",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 11: Locked gen and 3d nodes (with blobs, cached_uri, and choice stack)
  {
    const name = "adv_11_locked_gen_3d";
    const { cf, path } = createBaseFilm(workDir, name, { num: 24000, den: 1001 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    const genBytes = Buffer.from("FAKE_LOCKED_GEN_VIDEO_PAYLOAD_V1");
    const genBlobSha = cf.putBlob(genBytes, "video/mp4");
    const render3dBytes = Buffer.from("FAKE_LOCKED_BLENDER_3D_RENDER_V1");
    const render3dSha = cf.putBlob(render3dBytes, "video/quicktime");

    cf.putSpan("sp_locked", "t1");
    spanTakes.set("sp_locked", ["t1"]);
    choiceTakes.set("ch_gen_vs_3d", ["n_gen_locked", "n_3d_locked"]);

    cf.putTake("sp_locked", "t1", { num: 4, den: 1 }, [
      {
        id: "ch_gen_vs_3d",
        kind: "choice",
        params: { active: "n_gen_locked", label: "Gen vs 3D" },
        inputs: [
          {
            id: "n_gen_locked",
            kind: "gen",
            params: { model: "veo-3", prompt: "neon rain over Tokyo street", seed: 42 },
            meta: { label: "Veo Gen" },
          },
          {
            id: "n_3d_locked",
            kind: "3d",
            asset_id: a.scene3d,
            params: { camera: "HeroCam", samples: 64 },
            meta: { label: "Blender 3D" },
          },
        ],
      },
    ]);
    cf.appendSequenceItem("seq_root", "span", "sp_locked");

    cf.putLock({
      node_id: "n_gen_locked",
      input_hash: sha256Hex("gen-input-v1"),
      blob_sha256: genBlobSha,
      cached_uri: "cache/gen_42.mp4",
      sha256: genBlobSha,
      meta: { generator: "veo-3", duration_s: 4 },
    });
    cf.putLock({
      node_id: "n_3d_locked",
      input_hash: sha256Hex("3d-input-v1"),
      blob_sha256: render3dSha,
      cached_uri: null,
      sha256: render3dSha,
      meta: { engine: "cycles", samples: 64 },
    });

    // Also add a locked 3d overlay
    cf.putOverlay({
      id: "ov_3d_locked",
      layer: 25,
      start_ref_span_id: "sp_locked",
      start_edge: "start",
      start_offset: { num: 1, den: 2 },
      duration: { num: 2, den: 1 },
      node: {
        id: "n_ov_3d_locked",
        kind: "3d",
        asset_id: a.scene3d,
        params: { pass: "wireframe" },
      },
    });
    cf.putLock({
      node_id: "n_ov_3d_locked",
      input_hash: sha256Hex("ov-3d-v1"),
      blob_sha256: null,
      cached_uri: "cache/ov_3d.mov",
      sha256: sha256Hex("ov-3d-file-bytes"),
      meta: { alpha: true },
    });

    cf.close();
    films.push({
      id: "11",
      name,
      category: "locked_gen_3d",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 12: All-zero duration film + non-positive overlay duration skip
  {
    const name = "adv_12_zero_duration_and_nonpos_overlay";
    const { cf, path } = createBaseFilm(workDir, name, { num: 24, den: 1 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    cf.putSpan("sp_z1", "t1");
    cf.putTake("sp_z1", "t1", { num: 0, den: 1 }, [{ id: "n_z1", kind: "card", params: { text: "zero" } }]);
    cf.putTake("sp_z1", "t2", { num: 1, den: 2 }, [{ id: "n_z1_alt", kind: "card", params: { text: "half" } }]);
    spanTakes.set("sp_z1", ["t1", "t2"]);
    cf.appendSequenceItem("seq_root", "span", "sp_z1");

    cf.putSpan("sp_z2", "t1");
    cf.putTake("sp_z2", "t1", { num: 0, den: 1 }, [{ id: "n_z2", kind: "card", params: { text: "zero2" } }]);
    spanTakes.set("sp_z2", ["t1"]);
    cf.appendSequenceItem("seq_root", "span", "sp_z2");

    // Non-positive overlay duration (0/1) -> must skip with warning
    cf.putOverlay({
      id: "ov_zero_dur",
      layer: 10,
      start_ref_span_id: "sp_z1",
      start_edge: "start",
      duration: { num: 0, den: 1 },
      node: { id: "n_ov_z0", kind: "code", asset_id: a.code1 },
    });
    // End-anchored overlay whose end <= start when sp_z1 is 0/1, but positive when sp_z1=t2!
    cf.putOverlay({
      id: "ov_span_anchored_z",
      layer: 11,
      start_ref_span_id: "sp_z1",
      start_edge: "start",
      end_ref_span_id: "sp_z2",
      end_edge: "end",
      node: { id: "n_ov_zspan", kind: "code", asset_id: a.code1 },
    });

    cf.close();
    films.push({
      id: "12",
      name,
      category: "zero_duration_nonpos_overlay",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 13: End-anchored overlays across multiple spans & branches
  {
    const name = "adv_13_end_anchored_overlays";
    const { cf, path } = createBaseFilm(workDir, name, { num: 25, den: 1 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    cf.putEvent({
      id: "ev_start_cue",
      asset_id: a.av1,
      kind: "beat",
      label: "cue_in",
      in: { num: 1, den: 2 },
      out: { num: 3, den: 4 },
      meta: {},
    });
    cf.putEvent({
      id: "ev_end_cue",
      asset_id: a.av2,
      kind: "beat",
      label: "cue_out",
      in: { num: 2, den: 1 },
      out: { num: 5, den: 2 },
      meta: {},
    });

    cf.putSpan("sp_s1", "t1");
    cf.putTake("sp_s1", "t1", { num: 2, den: 1 }, [
      { id: "n_s1", kind: "media", asset_id: a.av1, in: { num: 0, den: 1 }, out: { num: 2, den: 1 } },
    ]);
    spanTakes.set("sp_s1", ["t1"]);

    cf.putSpan("sp_s2_a", "t1");
    cf.putTake("sp_s2_a", "t1", { num: 3, den: 1 }, [
      { id: "n_s2_a", kind: "media", asset_id: a.av2, in: { num: 1, den: 1 }, out: { num: 4, den: 1 } },
    ]);
    spanTakes.set("sp_s2_a", ["t1"]);

    cf.putSpan("sp_s2_b", "t1");
    cf.putTake("sp_s2_b", "t1", { num: 5, den: 2 }, [
      { id: "n_s2_b", kind: "media", asset_id: a.av1, in: { num: 0, den: 1 }, out: { num: 5, den: 2 } },
    ]);
    spanTakes.set("sp_s2_b", ["t1"]);

    cf.putSequence("seq_arm_a");
    cf.appendSequenceItem("seq_arm_a", "span", "sp_s2_a");
    cf.putSequence("seq_arm_b");
    cf.appendSequenceItem("seq_arm_b", "span", "sp_s2_b");
    cf.putBranchPoint("bp_end", "arm_a");
    cf.putBranch("bp_end", "arm_a", "seq_arm_a");
    cf.putBranch("bp_end", "arm_b", "seq_arm_b");
    branchArms.set("bp_end", ["arm_a", "arm_b"]);

    cf.appendSequenceItem("seq_root", "span", "sp_s1");
    cf.appendSequenceItem("seq_root", "branch_point", "bp_end");

    // Start on event in sp_s1, end on event in sp_s2_a (drops cleanly if arm_b is active!)
    cf.putOverlay({
      id: "ov_ev_to_ev",
      layer: 10,
      start_ref_span_id: "sp_s1",
      start_event_id: "ev_start_cue",
      start_edge: "start",
      end_ref_span_id: "sp_s2_a",
      end_event_id: "ev_end_cue",
      end_edge: "end",
      end_offset: { num: 1, den: 4 },
      node: { id: "n_e2e", kind: "media", asset_id: a.aud1, in: { num: 0, den: 1 }, out: { num: 10, den: 1 } },
    });
    // Start on sp_s1 start, end on sp_s2_b end (active only when arm_b chosen)
    cf.putOverlay({
      id: "ov_to_arm_b",
      layer: 12,
      start_ref_span_id: "sp_s1",
      start_edge: "start",
      end_ref_span_id: "sp_s2_b",
      end_edge: "end",
      node: { id: "n_arm_b", kind: "code", asset_id: a.code1 },
    });

    cf.close();
    films.push({
      id: "13",
      name,
      category: "end_anchored_overlays",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 14: High-precision rational arithmetic (PAL 25/1, 60/1, prime denominators, sample-level ticks)
  {
    const name = "adv_14_high_precision_rationals";
    const { cf, path } = createBaseFilm(workDir, name, { num: 60000, den: 1001 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    const primeDurs: Rational[] = [
      { num: 1, den: 48000 },
      { num: 1001, den: 60000 },
      { num: 7, den: 3 },
      { num: 13, den: 11 },
      { num: 17, den: 19 },
      { num: 23, den: 29 },
    ];
    for (let i = 0; i < primeDurs.length; i++) {
      const spId = `sp_p_${i}`;
      cf.putSpan(spId, "t1");
      spanTakes.set(spId, ["t1"]);
      cf.putTake(spId, "t1", primeDurs[i], [
        { id: `n_p_${i}`, kind: "media", asset_id: a.av1, in: { num: i, den: 7 }, out: { num: i + 10, den: 7 } },
      ]);
      cf.appendSequenceItem("seq_root", "span", spId);
    }

    cf.close();
    films.push({
      id: "14",
      name,
      category: "high_precision_rationals",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 15: Overlay layer & ID deterministic sort ordering (negative, zero, tied, positive layers)
  {
    const name = "adv_15_overlay_layer_ordering";
    const { cf, path } = createBaseFilm(workDir, name, { num: 24, den: 1 });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    cf.putSpan("sp_base", "t1");
    spanTakes.set("sp_base", ["t1"]);
    cf.putTake("sp_base", "t1", { num: 5, den: 1 }, [
      { id: "n_base", kind: "media", asset_id: a.av1, in: { num: 0, den: 1 }, out: { num: 5, den: 1 } },
    ]);
    cf.appendSequenceItem("seq_root", "span", "sp_base");

    const ovSpecs: Array<{ id: string; layer: number }> = [
      { id: "ov_z", layer: 10 },
      { id: "ov_a", layer: 10 },
      { id: "ov_neg_b", layer: -5 },
      { id: "ov_neg_a", layer: -5 },
      { id: "ov_zero", layer: 0 },
      { id: "ov_high", layer: 99 },
      { id: "ov_mid_1", layer: 10 },
    ];
    for (const o of ovSpecs) {
      cf.putOverlay({
        id: o.id,
        layer: o.layer,
        start_ref_span_id: "sp_base",
        start_edge: "start",
        duration: { num: 1, den: 1 },
        node: { id: `n_${o.id}`, kind: "card", params: { label: o.id } },
      });
    }

    cf.close();
    films.push({
      id: "15",
      name,
      category: "overlay_layer_ordering",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  // 16: Kitchen-sink adversarial combination
  {
    const name = "adv_16_kitchen_sink";
    const { cf, path } = createBaseFilm(workDir, name, { num: 24000, den: 1001 }, {
      title: "🎬 Kitchen Sink 日本語 \"test\"",
    });
    const a = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();

    const blobSha = cf.putBlob("LOCKED_GEN_KITCHEN_SINK", "video/mp4");

    cf.putEvent({
      id: "ev_ks_in",
      asset_id: a.av1,
      kind: "word",
      label: "🔥 launch",
      in: { num: 12, den: 1 },
      out: { num: 13, den: 1 },
      meta: {},
    });
    cf.putEvent({
      id: "ev_ks_oor",
      asset_id: a.av1,
      kind: "word",
      label: "trimmed_out",
      in: { num: 90, den: 1 },
      out: { num: 91, den: 1 },
      meta: {},
    });

    // Span 1: 4-level op DAG with nested choice + retimed media (3/2) + locked gen take
    cf.putSpan("sp_ks_1", "t_dag");
    spanTakes.set("sp_ks_1", ["t_dag", "t_zero"]);
    choiceTakes.set("ch_ks_inner", ["n_ks_media", "n_ks_gen"]);
    cf.putTake("sp_ks_1", "t_dag", { num: 13, den: 11 }, [
      {
        id: "n_ks_op1",
        kind: "op",
        op_name: "video.composite",
        inputs: [
          {
            id: "n_ks_op2",
            kind: "op",
            op_name: "video.transform",
            params: { scale: 1.1 },
            inputs: [
              {
                id: "ch_ks_inner",
                kind: "choice",
                params: { active: "n_ks_media", label: "Hero Source" },
                inputs: [
                  {
                    id: "n_ks_media",
                    kind: "media",
                    asset_id: a.av1,
                    in: { num: 11, den: 1 },
                    out: { num: 16, den: 1 },
                    rate: { num: 3, den: 2 },
                  },
                  {
                    id: "n_ks_gen",
                    kind: "gen",
                    params: { prompt: "café scene 🎬" },
                  },
                ],
              },
            ],
          },
        ],
      },
    ]);
    cf.putTake("sp_ks_1", "t_zero", { num: 0, den: 1 }, [{ id: "n_ks_z", kind: "card", params: { text: "0" } }]);
    cf.putLock({
      node_id: "n_ks_gen",
      input_hash: sha256Hex("ks-gen"),
      blob_sha256: blobSha,
      cached_uri: "cache/ks.mp4",
      sha256: blobSha,
      meta: { ok: true },
    });

    // Branch point with 2 levels
    cf.putSpan("sp_ks_b1", "t1");
    cf.putTake("sp_ks_b1", "t1", { num: 1001, den: 24000 }, [
      { id: "n_ks_b1", kind: "media", asset_id: a.av2, in: { num: 0, den: 1 }, out: { num: 1, den: 1 } },
    ]);
    spanTakes.set("sp_ks_b1", ["t1"]);

    cf.putSpan("sp_ks_b2", "t1");
    cf.putTake("sp_ks_b2", "t1", { num: 7, den: 3 }, [
      { id: "n_ks_b2", kind: "3d", asset_id: a.scene3d, params: { preset: "studio" } },
    ]);
    spanTakes.set("sp_ks_b2", ["t1"]);

    cf.putSequence("seq_ks_a");
    cf.appendSequenceItem("seq_ks_a", "span", "sp_ks_b1");
    cf.putSequence("seq_ks_b");
    cf.appendSequenceItem("seq_ks_b", "span", "sp_ks_b2");
    cf.putBranchPoint("bp_ks", "arm_a");
    cf.putBranch("bp_ks", "arm_a", "seq_ks_a");
    cf.putBranch("bp_ks", "arm_b", "seq_ks_b");
    branchArms.set("bp_ks", ["arm_a", "arm_b"]);

    cf.appendSequenceItem("seq_root", "span", "sp_ks_1");
    cf.appendSequenceItem("seq_root", "branch_point", "bp_ks");

    // Overlays: J-cut clamp, retimed event, OOR fallback, OOR drop, inactive branch, color.lut, trailing L-cut
    cf.putOverlay({
      id: "ov_ks_jcut",
      layer: 5,
      start_ref_span_id: "sp_ks_1",
      start_event_id: "ev_ks_in",
      start_edge: "start",
      start_offset: { num: -2, den: 1 }, // clamps at 0/1
      duration: { num: 1, den: 1 },
      node: { id: "n_ks_ov1", kind: "code", asset_id: a.code1 },
    });
    cf.putOverlay({
      id: "ov_ks_oor_fb",
      layer: 6,
      start_ref_span_id: "sp_ks_1",
      start_event_id: "ev_ks_oor",
      start_edge: "start",
      start_fallback_offset: { num: 1, den: 4 },
      duration: { num: 1, den: 2 },
      node: { id: "n_ks_ov2", kind: "card", params: { text: "fallback" } },
    });
    cf.putOverlay({
      id: "ov_ks_oor_drop",
      layer: 7,
      start_ref_span_id: "sp_ks_1",
      start_event_id: "ev_ks_oor",
      start_edge: "start",
      duration: { num: 1, den: 2 },
      node: { id: "n_ks_ov3", kind: "card", params: { text: "drop" } },
    });
    cf.putOverlay({
      id: "ov_ks_inactive",
      layer: 8,
      start_ref_span_id: "sp_ks_b2",
      start_edge: "start",
      duration: { num: 1, den: 1 },
      node: { id: "n_ks_ov4", kind: "code", asset_id: a.code1 },
    });
    cf.putOverlay({
      id: "ov_ks_lut",
      layer: 99,
      start_ref_span_id: "sp_ks_1",
      start_edge: "start",
      duration: { num: 60, den: 1 },
      node: { id: "n_ks_lut", kind: "op", op_name: "color.lut", asset_id: a.lut1 },
    });
    cf.putOverlay({
      id: "ov_ks_lcut",
      layer: 20,
      start_ref_span_id: "sp_ks_1",
      start_edge: "end",
      duration: { num: 3, den: 1 },
      node: { id: "n_ks_lcut", kind: "media", asset_id: a.aud1, in: { num: 0, den: 1 }, out: { num: 3, den: 1 } },
    });

    cf.close();
    films.push({
      id: "16",
      name,
      category: "kitchen_sink",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(rng, spanTakes, branchArms, choiceTakes),
    });
  }

  return films;
}

// ---------------------------------------------------------------------------
// 32 Combinatorial Randomized Stress Films
// ---------------------------------------------------------------------------

function buildRandomNodeTree(
  rng: Rng,
  assets: { av1: string; av2: string; aud1: string; code1: string; lut1: string; scene3d: string },
  choiceTakes: Map<string, string[]>,
  locksToInstall: Array<{ nodeId: string; kind: "gen" | "3d" }>,
  depth: number,
  maxDepth: number,
  allowMedia: boolean
): NodeSpec {
  const canNest = depth < maxDepth;

  // Decide node kind
  const roll = rng.next();
  if (canNest && roll < 0.28) {
    // Op node with 1–2 children
    const opNames = ["video.composite", "video.transform", "audio.fade", "audio.gain", "color.grade"];
    const childCount = rng.int(1, 2);
    const inputs: NodeSpec[] = [];
    for (let i = 0; i < childCount; i++) {
      inputs.push(
        buildRandomNodeTree(rng, assets, choiceTakes, locksToInstall, depth + 1, maxDepth, allowMedia && i === 0)
      );
    }
    return {
      id: rng.uid("op"),
      kind: "op",
      layer: rng.int(0, 5),
      op_name: rng.pick(opNames),
      params: { weight: rng.int(1, 100) / 100, tag: rng.bool(0.3) ? rng.pick(UNICODE_LABELS) : "fx" },
      inputs,
    };
  }

  if (canNest && roll < 0.5) {
    // Universal choice stack with 2–3 child takes
    const chId = rng.uid("ch");
    const count = rng.int(2, 3);
    const children: NodeSpec[] = [];
    for (let i = 0; i < count; i++) {
      children.push(
        buildRandomNodeTree(rng, assets, choiceTakes, locksToInstall, depth + 1, maxDepth, allowMedia)
      );
    }
    const childIds = children.map((c) => c.id);
    choiceTakes.set(chId, childIds);
    const params: Record<string, unknown> = { label: `Choice ${chId}` };
    if (rng.bool(0.8)) {
      params.active = rng.pick(childIds);
    }
    return {
      id: chId,
      kind: "choice",
      layer: rng.int(0, 5),
      params,
      inputs: children,
      meta: { label: rng.bool(0.3) ? rng.pick(UNICODE_LABELS) : chId },
    };
  }

  // Leaf node
  const leafRoll = rng.next();
  if (allowMedia && leafRoll < 0.45) {
    const asset = rng.pick([assets.av1, assets.av2, assets.aud1]);
    const inSec = rng.int(0, 15);
    const rate = rng.pick(RETIME_RATES);
    return {
      id: rng.uid("med"),
      kind: "media",
      layer: rng.int(0, 3),
      asset_id: asset,
      in: { num: inSec, den: 1 },
      out: { num: inSec + rng.int(2, 12), den: 1 },
      rate,
      meta: rng.bool(0.25) ? { note: rng.pick(UNICODE_LABELS) } : {},
    };
  }
  if (leafRoll < 0.62) {
    return {
      id: rng.uid("card"),
      kind: "card",
      layer: rng.int(0, 4),
      params: { text: rng.bool(0.4) ? rng.pick(UNICODE_LABELS) : `Card ${rng.int(1, 99)}` },
    };
  }
  if (leafRoll < 0.76) {
    return {
      id: rng.uid("code"),
      kind: "code",
      layer: rng.int(0, 4),
      asset_id: assets.code1,
      params: { speed: rng.int(1, 4) },
    };
  }
  if (leafRoll < 0.88) {
    const id = rng.uid("gen");
    if (rng.bool(0.75)) locksToInstall.push({ nodeId: id, kind: "gen" });
    return {
      id,
      kind: "gen",
      layer: rng.int(0, 2),
      params: { prompt: rng.bool(0.4) ? rng.pick(UNICODE_LABELS) : "cinematic shot", seed: rng.int(1, 9999) },
    };
  }
  const id = rng.uid("n3d");
  if (rng.bool(0.75)) locksToInstall.push({ nodeId: id, kind: "3d" });
  return {
    id,
    kind: "3d",
    layer: rng.int(0, 2),
    asset_id: assets.scene3d,
    params: { samples: rng.pick([16, 32, 64]) },
  };
}

function buildRandomizedFilms(workDir: string, rng: Rng, count: number): GeneratedFilm[] {
  const films: GeneratedFilm[] = [];

  for (let idx = 0; idx < count; idx++) {
    const caseNum = String(17 + idx).padStart(2, "0");
    const name = `fuzz_${caseNum}`;
    const filmRng = rng.fork(1000 + idx);
    const fps = filmRng.pick(BROADCAST_FPS);
    const { cf, path } = createBaseFilm(workDir, name, fps, {
      fuzz_index: idx,
      unicode: filmRng.bool(0.4) ? filmRng.pick(UNICODE_LABELS) : "ascii",
    });
    const assets = putStandardAssets(cf);
    const spanTakes = new Map<string, string[]>();
    const branchArms = new Map<string, string[]>();
    const choiceTakes = new Map<string, string[]>();
    const locksToInstall: Array<{ nodeId: string; kind: "gen" | "3d" }> = [];
    const allSpanIds: string[] = [];
    const eventIdsByAsset = new Map<string, string[]>();

    // Populate events on av1 and av2
    for (const assetId of [assets.av1, assets.av2]) {
      const evIds: string[] = [];
      const evCount = filmRng.int(3, 6);
      for (let e = 0; e < evCount; e++) {
        const evId = filmRng.uid("ev");
        const inNum = filmRng.int(0, 25);
        const den = filmRng.pick([1, 2, 3, 4]);
        const evIn: Rational = { num: inNum, den };
        const evOut: Rational = { num: inNum + filmRng.int(1, 3), den };
        cf.putEvent({
          id: evId,
          asset_id: assetId,
          kind: filmRng.pick(["word", "beat", "action"]),
          label: filmRng.bool(0.45) ? filmRng.pick(UNICODE_LABELS) : `ev_${e}`,
          in: evIn,
          out: evOut,
          meta: { idx: e },
        });
        evIds.push(evId);
      }
      eventIdsByAsset.set(assetId, evIds);
    }

    const populateSequence = (seqId: string, branchDepth: number, maxBranchDepth: number): void => {
      const itemCount = filmRng.int(1, 3);
      for (let i = 0; i < itemCount; i++) {
        if (branchDepth < maxBranchDepth && filmRng.bool(0.38)) {
          const bpId = filmRng.uid("bp");
          const armCount = filmRng.int(2, 3);
          const arms: string[] = [];
          for (let aIdx = 0; aIdx < armCount; aIdx++) {
            const armId = `arm_${aIdx}`;
            const childSeqId = filmRng.uid("seq");
            cf.putSequence(childSeqId, { depth: branchDepth + 1 });
            populateSequence(childSeqId, branchDepth + 1, maxBranchDepth);
            arms.push(armId);
            if (aIdx === 0) {
              cf.putBranchPoint(bpId, armId, { depth: branchDepth });
            }
            cf.putBranch(bpId, armId, childSeqId);
          }
          const activeArm = filmRng.pick(arms);
          cf.setActiveBranch(bpId, activeArm);
          branchArms.set(bpId, arms);
          cf.appendSequenceItem(seqId, "branch_point", bpId);
        } else {
          const spId = filmRng.uid("sp");
          const takeCount = filmRng.int(1, 3);
          const takeIds: string[] = [];
          for (let t = 0; t < takeCount; t++) {
            const tid = `t_${t}`;
            takeIds.push(tid);
          }
          const activeTake = filmRng.pick(takeIds);
          cf.putSpan(spId, activeTake, filmRng.bool(0.3) ? { label: filmRng.pick(UNICODE_LABELS) } : {});
          for (const tid of takeIds) {
            const dur = filmRng.pick(ADVERSARIAL_DURATIONS);
            const nodeCount = filmRng.int(1, 2);
            const nodes: NodeSpec[] = [];
            for (let n = 0; n < nodeCount; n++) {
              nodes.push(
                buildRandomNodeTree(
                  filmRng,
                  assets,
                  choiceTakes,
                  locksToInstall,
                  0,
                  filmRng.int(1, 3),
                  true
                )
              );
            }
            cf.putTake(spId, tid, dur, nodes, { take: tid });
          }
          spanTakes.set(spId, takeIds);
          allSpanIds.push(spId);
          cf.appendSequenceItem(seqId, "span", spId);
        }
      }
    };

    const maxBranchDepth = filmRng.int(1, 3);
    populateSequence("seq_root", 0, maxBranchDepth);
    // Guarantee at least one span exists
    if (allSpanIds.length === 0) {
      const spId = filmRng.uid("sp");
      cf.putSpan(spId, "t_0");
      cf.putTake(spId, "t_0", filmRng.pick(ADVERSARIAL_DURATIONS), [
        { id: filmRng.uid("med"), kind: "media", asset_id: assets.av1, in: { num: 0, den: 1 }, out: { num: 3, den: 1 } },
      ]);
      spanTakes.set(spId, ["t_0"]);
      allSpanIds.push(spId);
      cf.appendSequenceItem("seq_root", "span", spId);
    }

    // Install locks for generated gen/3d nodes
    const lockBlobSha = cf.putBlob(`LOCK_BLOB_${name}`, "application/octet-stream");
    for (const lk of locksToInstall) {
      cf.putLock({
        node_id: lk.nodeId,
        input_hash: sha256Hex(`${lk.nodeId}_hash`),
        blob_sha256: filmRng.bool(0.6) ? lockBlobSha : null,
        cached_uri: filmRng.bool(0.6) ? `cache/${lk.nodeId}.mov` : null,
        sha256: lockBlobSha,
        meta: { kind: lk.kind },
      });
    }

    // Add 3–7 diverse overlays
    const ovCount = filmRng.int(3, 7);
    const allEvs = [...(eventIdsByAsset.get(assets.av1) ?? []), ...(eventIdsByAsset.get(assets.av2) ?? [])];
    for (let o = 0; o < ovCount; o++) {
      const ovId = filmRng.uid("ov");
      const refSpan = filmRng.pick(allSpanIds);
      const useEvent = filmRng.bool(0.45) && allEvs.length > 0;
      const useEndSpan = !useEvent && filmRng.bool(0.25);
      const isColorPass = filmRng.bool(0.2);

      let node: NodeSpec;
      if (isColorPass) {
        node = {
          id: filmRng.uid("col"),
          kind: "op",
          op_name: filmRng.pick(["color.lut", "color.grade"]),
          asset_id: filmRng.bool(0.5) ? assets.lut1 : null,
          params: { intensity: 0.75 },
        };
      } else {
        node = buildRandomNodeTree(
          filmRng,
          assets,
          choiceTakes,
          locksToInstall,
          0,
          filmRng.int(0, 2),
          true
        );
      }

      const startOffset: Rational = filmRng.bool(0.35)
        ? { num: -filmRng.int(1, 5), den: filmRng.pick([1, 2, 3, 4]) }
        : { num: filmRng.int(0, 3), den: filmRng.pick([1, 2, 3]) };

      const spec: OverlaySpec = {
        id: ovId,
        layer: isColorPass ? filmRng.pick([80, 90, 99]) : filmRng.pick([-2, 0, 5, 10, 10, 20]),
        start_ref_span_id: refSpan,
        start_edge: filmRng.pick(["start", "end"] as AnchorEdge[]),
        start_offset: startOffset,
        node,
        meta: filmRng.bool(0.25) ? { note: filmRng.pick(UNICODE_LABELS) } : {},
      };

      if (useEvent) {
        spec.start_event_id = filmRng.pick(allEvs);
        if (filmRng.bool(0.5)) {
          spec.start_fallback_offset = {
            num: filmRng.int(-2, 3),
            den: filmRng.pick([1, 2, 4]),
          };
        }
      }

      if (useEndSpan) {
        spec.end_ref_span_id = filmRng.pick(allSpanIds);
        spec.end_edge = filmRng.pick(["start", "end"] as AnchorEdge[]);
        spec.end_offset = { num: filmRng.int(-1, 3), den: filmRng.pick([1, 2]) };
      } else {
        spec.duration = isColorPass
          ? { num: filmRng.int(20, 60), den: 1 }
          : filmRng.pick([
              { num: 0, den: 1 },
              { num: 1, den: 2 },
              { num: 7, den: 3 },
              { num: 5, den: 1 },
              { num: 1001, den: 24000 },
            ]);
      }

      cf.putOverlay(spec);
    }

    cf.close();
    films.push({
      id: caseNum,
      name,
      category: "randomized_stress",
      path,
      spanTakes,
      branchArms,
      choiceTakes,
      overrideCases: buildOverrideCases(filmRng, spanTakes, branchArms, choiceTakes),
    });
  }

  return films;
}

// ---------------------------------------------------------------------------
// Runtime Runners (TS, Python Batch + Direct CLI, Rust cutfile-rs)
// ---------------------------------------------------------------------------

interface ResolveJob {
  jobId: string;
  fileName: string;
  caseLabel: string;
  path: string;
  options: ResolveOptions;
}

function buildCliOverrideArgs(options: ResolveOptions): string[] {
  const args: string[] = [];
  if (options.takeOverrides) {
    for (const [k, v] of Object.entries(options.takeOverrides)) {
      args.push("--take", `${k}=${v}`);
    }
  }
  if (options.branchOverrides) {
    for (const [k, v] of Object.entries(options.branchOverrides)) {
      args.push("--branch", `${k}=${v}`);
    }
  }
  if (options.nodeOverrides) {
    for (const [k, v] of Object.entries(options.nodeOverrides)) {
      args.push("--node", `${k}=${v}`);
    }
  }
  return args;
}

function resolveWithTs(job: ResolveJob): ResolvedPlan {
  const cf = Cutfile.open(job.path, { readOnly: true });
  try {
    return resolveFilm(cf, job.options);
  } finally {
    cf.close();
  }
}

const PY_BATCH_RESOLVER = `
import json, sys
sys.path.insert(0, sys.argv[1])
import cutfile

jobs = json.loads(sys.stdin.read())
results = {}
for job in jobs:
    try:
        cf = cutfile.Cutfile.open(job["path"], read_only=True)
        try:
            opts = job.get("options") or {}
            plan = cutfile.resolve_film(
                cf,
                take_overrides=opts.get("takeOverrides"),
                branch_overrides=opts.get("branchOverrides"),
                node_overrides=opts.get("nodeOverrides"),
            )
            results[job["jobId"]] = {"ok": True, "plan": plan}
        finally:
            cf.close()
    except Exception as e:
        results[job["jobId"]] = {"ok": False, "error": str(e)}

sys.stdout.write(json.dumps(results, ensure_ascii=False))
`;

function resolveBatchWithPython(jobs: ResolveJob[]): Map<string, ResolvedPlan> {
  const payload = JSON.stringify(
    jobs.map((j) => ({ jobId: j.jobId, path: j.path, options: j.options }))
  );
  const res = spawnSync("python3", ["-c", PY_BATCH_RESOLVER, PYTHON_DIR], {
    input: payload,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`Python batch resolver failed (exit ${res.status}): ${res.stderr}`);
  }
  const parsed = JSON.parse(res.stdout) as Record<string, { ok: boolean; plan?: ResolvedPlan; error?: string }>;
  const out = new Map<string, ResolvedPlan>();
  for (const job of jobs) {
    const entry = parsed[job.jobId];
    if (!entry || !entry.ok || !entry.plan) {
      throw new Error(`Python resolve failed on ${job.jobId}: ${entry?.error ?? "missing response"}`);
    }
    out.set(job.jobId, entry.plan);
  }
  return out;
}

function resolveDirectCliPython(job: ResolveJob): ResolvedPlan {
  const args = [PYTHON_CLI, "resolve", job.path, ...buildCliOverrideArgs(job.options)];
  const res = spawnSync("python3", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`python3 cutfile.py resolve failed on ${job.jobId} (exit ${res.status}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout) as ResolvedPlan;
}

function resolveWithRust(rustBin: string, job: ResolveJob): ResolvedPlan {
  const args = ["resolve", job.path, ...buildCliOverrideArgs(job.options)];
  const res = spawnSync(rustBin, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`cutfile-rs resolve failed on ${job.jobId} (exit ${res.status}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout) as ResolvedPlan;
}

// ---------------------------------------------------------------------------
// Persistent NDJSON Python Worker (eliminates repeated interpreter startup in Stage 3)
// ---------------------------------------------------------------------------

const PY_PERSISTENT_WORKER = `
import json, sys
sys.path.insert(0, sys.argv[1])
import cutfile

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    action = req["action"]
    path = req["path"]
    try:
        if action == "resolve":
            cf = cutfile.Cutfile.open(path, read_only=True)
            try:
                opts = req.get("options") or {}
                plan = cutfile.resolve_film(
                    cf,
                    take_overrides=opts.get("takeOverrides"),
                    branch_overrides=opts.get("branchOverrides"),
                    node_overrides=opts.get("nodeOverrides"),
                )
                resp = {"ok": True, "plan": plan}
            finally:
                cf.close()
        else:
            cf = cutfile.Cutfile.open(path, read_only=False)
            try:
                if action == "undo":
                    rev = cf.undo_revision()
                    plan = cutfile.resolve_film(cf)
                    resp = {"ok": True, "rev": rev, "plan": plan}
                elif action == "checkout":
                    rev = cf.checkout_revision(req["rev_id"])
                    plan = cutfile.resolve_film(cf)
                    resp = {"ok": True, "rev": rev, "plan": plan}
                elif action == "commit":
                    rev = cf.commit_revision(req["message"], author=req.get("author", "py-fuzzer"))
                    plan = cutfile.resolve_film(cf)
                    resp = {"ok": True, "rev": rev, "plan": plan}
                elif action == "list":
                    resp = {"ok": True, "revisions": cf.list_revisions(50)}
                else:
                    raise ValueError(f"unknown action: {action}")
            finally:
                cf.close()
    except Exception as e:
        resp = {"ok": False, "error": str(e)}
    sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\\n")
    sys.stdout.flush()
`;

class PythonWorker {
  private proc: ChildProcessWithoutNullStreams;
  private pending: Array<{ resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }> = [];
  private stderrBuf = "";

  constructor() {
    this.proc = spawn("python3", ["-u", "-c", PY_PERSISTENT_WORKER, PYTHON_DIR], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => {
      const next = this.pending.shift();
      if (!next) return;
      try {
        next.resolve(JSON.parse(line) as Record<string, unknown>);
      } catch (err) {
        next.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuf += chunk.toString("utf8");
    });
    this.proc.on("exit", (code) => {
      while (this.pending.length > 0) {
        const next = this.pending.shift()!;
        next.reject(new Error(`Python worker exited unexpectedly (code=${code}): ${this.stderrBuf}`));
      }
    });
  }

  async request(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const resp = await new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify(req)}\n`);
    });
    if (!resp.ok) {
      throw new Error(`Python worker action '${String(req.action)}' failed: ${String(resp.error ?? "unknown error")}`);
    }
    return resp;
  }

  async resolve(path: string, options: ResolveOptions = {}): Promise<ResolvedPlan> {
    const resp = await this.request({ action: "resolve", path, options });
    return resp.plan as ResolvedPlan;
  }

  close(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

function runRustRevCmd(
  rustBin: string,
  args: string[]
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(rustBin, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

// ---------------------------------------------------------------------------
// Deterministic Mutation Helper for Revision Fuzzing
// ---------------------------------------------------------------------------

function applyDeterministicMutation(filePath: string, step: number): void {
  const cf = Cutfile.open(filePath);
  try {
    const film = cf.getFilm();
    const newSpId = `sp_rev_mut_${step}`;
    const newNodeId = `n_rev_mut_${step}`;
    const dur: Rational = step % 2 === 1 ? { num: 7, den: 3 } : { num: 1001, den: 24000 };
    cf.putSpan(newSpId, "t_mut", { mutation_step: step });
    cf.putTake(newSpId, "t_mut", dur, [
      {
        id: newNodeId,
        kind: "card",
        params: { text: `Mutation step ${step} 🎬`, step },
      },
    ]);
    cf.appendSequenceItem(film.root_sequence_id, "span", newSpId);

    // Also add an overlay anchored to the newly appended span on step 2
    if (step % 2 === 0) {
      cf.putOverlay({
        id: `ov_rev_mut_${step}`,
        layer: 15,
        start_ref_span_id: newSpId,
        start_edge: "start",
        duration: { num: 1, den: 2 },
        node: {
          id: `n_ov_rev_mut_${step}`,
          kind: "card",
          params: { badge: `step-${step}` },
        },
      });
    }
  } finally {
    cf.close();
  }
}

// ---------------------------------------------------------------------------
// Phase 2: Round-trip & Revision Invariant Fuzzing (10 Fuzzed .cut Files)
// ---------------------------------------------------------------------------

interface RevisionStats {
  filesTested: number;
  dumpLoadPassed: number;
  tsUndoCheckoutPassed: number;
  pyUndoCheckoutPassed: number;
  rustUndoCheckoutPassed: number;
  mixedChainPassed: number;
  failures: string[];
}

async function runRoundTripAndRevisionFuzzing(
  subset: GeneratedFilm[],
  workDir: string,
  rustBin: string | null,
  pyWorker: PythonWorker
): Promise<RevisionStats> {
  const stats: RevisionStats = {
    filesTested: subset.length,
    dumpLoadPassed: 0,
    tsUndoCheckoutPassed: 0,
    pyUndoCheckoutPassed: 0,
    rustUndoCheckoutPassed: 0,
    mixedChainPassed: 0,
    failures: [],
  };

  const resolveAllCheck = async (
    filePath: string,
    expectedPlan: ResolvedPlan,
    label: string
  ): Promise<void> => {
    const tsPlan = resolveWithTs({ jobId: label, fileName: label, caseLabel: label, path: filePath, options: {} });
    assertPlanInvariants(tsPlan, `${label}[TS]`);
    const tsDiff = comparePlans(tsPlan, expectedPlan);
    if (tsDiff.length > 0) {
      throw new Error(`${label} [TS vs expected]: ${JSON.stringify(tsDiff.slice(0, 3))}`);
    }

    const pyPlan = await pyWorker.resolve(filePath);
    const pyDiff = comparePlans(tsPlan, pyPlan);
    if (pyDiff.length > 0) {
      throw new Error(`${label} [TS vs Python]: ${JSON.stringify(pyDiff.slice(0, 3))}`);
    }

    if (rustBin) {
      const rsPlan = resolveWithRust(rustBin, {
        jobId: label,
        fileName: label,
        caseLabel: label,
        path: filePath,
        options: {},
      });
      const rsDiff = comparePlans(tsPlan, rsPlan);
      if (rsDiff.length > 0) {
        throw new Error(`${label} [TS vs Rust]: ${JSON.stringify(rsDiff.slice(0, 3))}`);
      }
    }
  };

  for (let i = 0; i < subset.length; i++) {
    const film = subset[i];
    const baseCopy = join(workDir, `rev_base_${film.name}.cut`);
    copyFileSync(film.path, baseCopy);

    try {
      // 1. Build 3-step revision history: commit(rev0) -> mutate -> commit(rev1) -> mutate -> commit(rev2)
      let cf = Cutfile.open(baseCopy);
      const plan0 = resolveFilm(cf);
      const rev0 = cf.commitRevision("initial snapshot", "ts-fuzzer", { step: 0 });
      cf.close();

      applyDeterministicMutation(baseCopy, 1);
      cf = Cutfile.open(baseCopy);
      const plan1 = resolveFilm(cf);
      const rev1 = cf.commitRevision("mutation 1", "ts-fuzzer", { step: 1 });
      cf.close();

      applyDeterministicMutation(baseCopy, 2);
      cf = Cutfile.open(baseCopy);
      const plan2 = resolveFilm(cf);
      const rev2 = cf.commitRevision("mutation 2", "ts-fuzzer", { step: 2 });
      const origRevs = cf.listRevisions(50);
      cf.close();

      // Verify plans actually mutated
      if (comparePlans(plan0, plan1).length === 0 || comparePlans(plan1, plan2).length === 0) {
        throw new Error(`${film.name}: mutations did not alter resolved plan`);
      }

      // 2. JSON dump -> load round-trip (preserving resolved plan AND revisions table!)
      {
        const dumpSrc = Cutfile.open(baseCopy, { readOnly: true });
        const dump = dumpFilmToJson(dumpSrc);
        dumpSrc.close();

        const roundTrippedJson = JSON.parse(JSON.stringify(dump));
        const reloadedPath = join(workDir, `dump_reload_${film.name}.cut`);
        const reloaded = loadFilmFromJson(reloadedPath, roundTrippedJson);
        const reloadedRevs = reloaded.listRevisions(50);
        reloaded.close();

        if (reloadedRevs.length !== origRevs.length) {
          throw new Error(
            `${film.name}: dump/load revision count mismatch (${reloadedRevs.length} vs ${origRevs.length})`
          );
        }
        for (let r = 0; r < origRevs.length; r++) {
          if (
            reloadedRevs[r].id !== origRevs[r].id ||
            reloadedRevs[r].parent_id !== origRevs[r].parent_id ||
            reloadedRevs[r].message !== origRevs[r].message
          ) {
            throw new Error(
              `${film.name}: dump/load revision[${r}] mismatch: ${JSON.stringify(reloadedRevs[r])} vs ${JSON.stringify(origRevs[r])}`
            );
          }
        }

        // Verify reloaded file resolves identically across all 3 runtimes
        await resolveAllCheck(reloadedPath, plan2, `dump_load:${film.name}:head`);

        // Verify checkout of rev0 inside the reloaded file restores exact plan0!
        const reloadedEdit = Cutfile.open(reloadedPath);
        reloadedEdit.checkoutRevision(rev0.id);
        reloadedEdit.close();
        await resolveAllCheck(reloadedPath, plan0, `dump_load:${film.name}:checkout_rev0`);

        stats.dumpLoadPassed += 1;
      }

      // 3. TS close/reopen -> undo -> close/reopen -> undo -> close/reopen -> undo(null) -> checkout(rev2)
      {
        const tsCopy = join(workDir, `rev_ts_${film.name}.cut`);
        copyFileSync(baseCopy, tsCopy);

        cf = Cutfile.open(tsCopy);
        const u1 = cf.undoRevision();
        cf.close();
        if (!u1 || u1.id !== rev1.id) {
          throw new Error(`${film.name}[TS undo1]: expected ${rev1.id}, got ${u1?.id ?? "null"}`);
        }
        await resolveAllCheck(tsCopy, plan1, `rev_ts:${film.name}:undo1`);

        cf = Cutfile.open(tsCopy);
        const u2 = cf.undoRevision();
        cf.close();
        if (!u2 || u2.id !== rev0.id) {
          throw new Error(`${film.name}[TS undo2]: expected ${rev0.id}, got ${u2?.id ?? "null"}`);
        }
        await resolveAllCheck(tsCopy, plan0, `rev_ts:${film.name}:undo2`);

        cf = Cutfile.open(tsCopy);
        const u3 = cf.undoRevision();
        cf.close();
        if (u3 !== null) {
          throw new Error(`${film.name}[TS undo3]: expected null at root revision, got ${u3.id}`);
        }
        await resolveAllCheck(tsCopy, plan0, `rev_ts:${film.name}:undo3_noop`);

        cf = Cutfile.open(tsCopy);
        const co = cf.checkoutRevision(rev2.id);
        cf.close();
        if (co.id !== rev2.id) {
          throw new Error(`${film.name}[TS checkout]: expected ${rev2.id}, got ${co.id}`);
        }
        await resolveAllCheck(tsCopy, plan2, `rev_ts:${film.name}:checkout_rev2`);

        stats.tsUndoCheckoutPassed += 1;
      }

      // 4. Python undo_revision / checkout_revision interop on TS-created revisions
      {
        const pyCopy = join(workDir, `rev_py_${film.name}.cut`);
        copyFileSync(baseCopy, pyCopy);

        const pyU1 = await pyWorker.request({ action: "undo", path: pyCopy });
        const pyU1Rev = pyU1.rev as { id: string } | null;
        if (!pyU1Rev || pyU1Rev.id !== rev1.id) {
          throw new Error(`${film.name}[Py undo1]: expected ${rev1.id}, got ${pyU1Rev?.id ?? "null"}`);
        }
        await resolveAllCheck(pyCopy, plan1, `rev_py:${film.name}:undo1`);

        const pyU2 = await pyWorker.request({ action: "undo", path: pyCopy });
        const pyU2Rev = pyU2.rev as { id: string } | null;
        if (!pyU2Rev || pyU2Rev.id !== rev0.id) {
          throw new Error(`${film.name}[Py undo2]: expected ${rev0.id}, got ${pyU2Rev?.id ?? "null"}`);
        }
        await resolveAllCheck(pyCopy, plan0, `rev_py:${film.name}:undo2`);

        const pyU3 = await pyWorker.request({ action: "undo", path: pyCopy });
        if (pyU3.rev !== null) {
          throw new Error(`${film.name}[Py undo3]: expected null at root, got ${JSON.stringify(pyU3.rev)}`);
        }

        const pyCo = await pyWorker.request({ action: "checkout", path: pyCopy, rev_id: rev2.id });
        const pyCoRev = pyCo.rev as { id: string };
        if (pyCoRev.id !== rev2.id) {
          throw new Error(`${film.name}[Py checkout]: expected ${rev2.id}, got ${pyCoRev.id}`);
        }
        await resolveAllCheck(pyCopy, plan2, `rev_py:${film.name}:checkout_rev2`);

        stats.pyUndoCheckoutPassed += 1;
      }

      // 5. Rust cutfile-rs undo / checkout interop on TS-created revisions
      if (rustBin) {
        const rsCopy = join(workDir, `rev_rs_${film.name}.cut`);
        copyFileSync(baseCopy, rsCopy);

        const rsU1 = runRustRevCmd(rustBin, ["undo", rsCopy, "--json"]);
        if (rsU1.status !== 0) {
          throw new Error(`${film.name}[Rust undo1] failed: ${rsU1.stderr}`);
        }
        const rsU1Rev = JSON.parse(rsU1.stdout) as { id: string };
        if (rsU1Rev.id !== rev1.id) {
          throw new Error(`${film.name}[Rust undo1]: expected ${rev1.id}, got ${rsU1Rev.id}`);
        }
        await resolveAllCheck(rsCopy, plan1, `rev_rs:${film.name}:undo1`);

        const rsU2 = runRustRevCmd(rustBin, ["undo", rsCopy, "--json"]);
        if (rsU2.status !== 0) {
          throw new Error(`${film.name}[Rust undo2] failed: ${rsU2.stderr}`);
        }
        const rsU2Rev = JSON.parse(rsU2.stdout) as { id: string };
        if (rsU2Rev.id !== rev0.id) {
          throw new Error(`${film.name}[Rust undo2]: expected ${rev0.id}, got ${rsU2Rev.id}`);
        }
        await resolveAllCheck(rsCopy, plan0, `rev_rs:${film.name}:undo2`);

        const rsU3 = runRustRevCmd(rustBin, ["undo", rsCopy, "--json"]);
        if (rsU3.status === 0) {
          throw new Error(`${film.name}[Rust undo3]: expected non-zero 'nothing to undo', got exit 0: ${rsU3.stdout}`);
        }
        await resolveAllCheck(rsCopy, plan0, `rev_rs:${film.name}:undo3_noop`);

        const rsCo = runRustRevCmd(rustBin, ["checkout", rsCopy, rev2.id, "--json"]);
        if (rsCo.status !== 0) {
          throw new Error(`${film.name}[Rust checkout] failed: ${rsCo.stderr}`);
        }
        const rsCoRev = JSON.parse(rsCo.stdout) as { id: string };
        if (rsCoRev.id !== rev2.id) {
          throw new Error(`${film.name}[Rust checkout]: expected ${rev2.id}, got ${rsCoRev.id}`);
        }
        await resolveAllCheck(rsCopy, plan2, `rev_rs:${film.name}:checkout_rev2`);

        stats.rustUndoCheckoutPassed += 1;
      }

      // 6. Mixed 3-runtime commit & undo chain on first 3 files
      if (rustBin && i < 3) {
        const mixCopy = join(workDir, `rev_mix_${film.name}.cut`);
        copyFileSync(film.path, mixCopy);

        // Step 0: TS commit
        const cf0 = Cutfile.open(mixCopy);
        const mixP0 = resolveFilm(cf0);
        const mixR0 = cf0.commitRevision("mix0 by TS", "ts");
        cf0.close();

        // Step 1: mutate -> Rust commit
        applyDeterministicMutation(mixCopy, 11);
        const mixP1 = resolveWithTs({ jobId: "m1", fileName: "m1", caseLabel: "m1", path: mixCopy, options: {} });
        const rsC1 = runRustRevCmd(rustBin, ["commit", mixCopy, "-m", "mix1 by Rust", "--author", "rs", "--json"]);
        if (rsC1.status !== 0) throw new Error(`${film.name}[mix Rust commit]: ${rsC1.stderr}`);
        const mixR1 = JSON.parse(rsC1.stdout) as { id: string; parent_id: string | null };
        if (mixR1.parent_id !== mixR0.id) {
          throw new Error(`${film.name}[mix Rust commit]: parent_id ${mixR1.parent_id} != ${mixR0.id}`);
        }

        // Step 2: mutate -> Python commit
        applyDeterministicMutation(mixCopy, 12);
        const mixP2 = resolveWithTs({ jobId: "m2", fileName: "m2", caseLabel: "m2", path: mixCopy, options: {} });
        const pyC2 = await pyWorker.request({
          action: "commit",
          path: mixCopy,
          message: "mix2 by Python",
          author: "py",
        });
        const mixR2 = pyC2.rev as { id: string; parent_id: string | null };
        if (mixR2.parent_id !== mixR1.id) {
          throw new Error(`${film.name}[mix Py commit]: parent_id ${mixR2.parent_id} != ${mixR1.id}`);
        }

        // Undo chain: Rust undoes Python's commit -> Python undoes Rust's commit -> TS sees null -> TS checks out Python's commit
        const uRs = runRustRevCmd(rustBin, ["undo", mixCopy, "--json"]);
        if (uRs.status !== 0) throw new Error(`${film.name}[mix Rust undo]: ${uRs.stderr}`);
        await resolveAllCheck(mixCopy, mixP1, `rev_mix:${film.name}:rs_undo_py`);

        const uPy = await pyWorker.request({ action: "undo", path: mixCopy });
        const uPyRev = uPy.rev as { id: string } | null;
        if (!uPyRev || uPyRev.id !== mixR0.id) {
          throw new Error(`${film.name}[mix Py undo]: expected ${mixR0.id}, got ${uPyRev?.id ?? "null"}`);
        }
        await resolveAllCheck(mixCopy, mixP0, `rev_mix:${film.name}:py_undo_rs`);

        const cfEnd = Cutfile.open(mixCopy);
        const uTs = cfEnd.undoRevision();
        if (uTs !== null) throw new Error(`${film.name}[mix TS undo]: expected null, got ${uTs.id}`);
        cfEnd.checkoutRevision(mixR2.id);
        cfEnd.close();
        await resolveAllCheck(mixCopy, mixP2, `rev_mix:${film.name}:ts_checkout_py`);

        stats.mixedChainPassed += 1;
      }
    } catch (err) {
      stats.failures.push(`${film.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return stats;
}

// ---------------------------------------------------------------------------
// Main Harness Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const tStart = performance.now();
  const rng = new Rng(FUZZ_SEED);
  const rustBinInfo = detectRustBinary();
  const workDir = mkdtempSync(join(tmpdir(), "cutfile-diff-fuzz-"));

  console.log("=========================================================================");
  console.log("Cutfile Layer 2 — Adversarial Property-Based & Differential Fuzzing");
  console.log(`  Seed:        0x${FUZZ_SEED.toString(16).toUpperCase()} (${FUZZ_SEED})`);
  console.log(`  TS Runtime:  Node ${process.version} (in-process)`);
  console.log(`  Py Runtime:  python3 (${PYTHON_CLI})`);
  console.log(
    `  Rust Binary: ${rustBinInfo ? `${rustBinInfo.path} [${rustBinInfo.kind}]` : "MISSING (not found in release/debug)"}`
  );
  console.log(`  Temp Dir:    ${workDir}`);
  console.log("=========================================================================");

  if (!rustBinInfo) {
    console.error("FAIL: cutfile-rs binary not found! Build with `cargo build --release` in rust/.");
    if (!KEEP_TEMP) rmSync(workDir, { recursive: true, force: true });
    process.exit(1);
  }

  const pyWorker = new PythonWorker();
  let hasFailure = false;

  try {
    // -----------------------------------------------------------------------
    // Stage 1: Corpus Generation (16 Targeted Adversarial + 32 Randomized = 48 .cut files)
    // -----------------------------------------------------------------------
    const tGen0 = performance.now();
    const archetypes = buildAdversarialArchetypes(workDir, rng);
    const randomFilms = buildRandomizedFilms(workDir, rng, 32);
    const allFilms: GeneratedFilm[] = [...archetypes, ...randomFilms];
    const tGenMs = performance.now() - tGen0;

    // Flatten into resolve jobs (default + overrides)
    const jobs: ResolveJob[] = [];
    for (const film of allFilms) {
      for (const oc of film.overrideCases) {
        jobs.push({
          jobId: `${film.name}::${oc.label}`,
          fileName: film.name,
          caseLabel: oc.label,
          path: film.path,
          options: oc.options,
        });
      }
    }

    console.log(
      `\n[Stage 1] Generated ${allFilms.length} .cut files (${archetypes.length} adversarial archetypes + ${randomFilms.length} randomized stress) -> ${jobs.length} resolve jobs in ${tGenMs.toFixed(1)}ms`
    );

    // -----------------------------------------------------------------------
    // Stage 2: 3-Runtime Differential Oracle (TS vs Python vs Rust)
    // -----------------------------------------------------------------------
    const tTs0 = performance.now();
    const tsPlans = new Map<string, ResolvedPlan>();
    const invariantErrors: string[] = [];
    for (const job of jobs) {
      const plan = resolveWithTs(job);
      tsPlans.set(job.jobId, plan);
      try {
        assertPlanInvariants(plan, job.jobId);
      } catch (err) {
        invariantErrors.push(`${job.jobId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const tTsMs = performance.now() - tTs0;

    const tPy0 = performance.now();
    const pyPlans = resolveBatchWithPython(jobs);
    const tPyBatchMs = performance.now() - tPy0;

    // Also spot-check direct Python CLI (`python3 python/cutfile.py resolve ...`) on 8 diverse jobs
    const tPyCli0 = performance.now();
    const directCliIndices = [0, 3, 7, 10, 15, 22, Math.floor(jobs.length / 2), jobs.length - 1].filter(
      (i, idx, arr) => i < jobs.length && arr.indexOf(i) === idx
    );
    const pyCliMismatches: string[] = [];
    for (const i of directCliIndices) {
      const job = jobs[i];
      const cliPlan = resolveDirectCliPython(job);
      const batchPlan = pyPlans.get(job.jobId)!;
      const diffs = comparePlans(cliPlan, batchPlan);
      if (diffs.length > 0) {
        pyCliMismatches.push(`${job.jobId}: ${JSON.stringify(diffs.slice(0, 3))}`);
      }
    }
    const tPyCliMs = performance.now() - tPyCli0;

    const tRs0 = performance.now();
    const rsPlans = new Map<string, ResolvedPlan>();
    for (const job of jobs) {
      rsPlans.set(job.jobId, resolveWithRust(rustBinInfo.path, job));
    }
    const tRsMs = performance.now() - tRs0;

    // Compare TS vs Python and TS vs Rust on EVERY job
    interface DivergenceReport {
      job: ResolveJob;
      pair: string;
      diffs: DiffEntry[];
    }
    const divergences: DivergenceReport[] = [];
    let tsPyExact = 0;
    let tsRsExact = 0;
    let allThreeExact = 0;

    for (const job of jobs) {
      const tsPlan = tsPlans.get(job.jobId)!;
      const pyPlan = pyPlans.get(job.jobId)!;
      const rsPlan = rsPlans.get(job.jobId)!;

      const pyDiffs = comparePlans(tsPlan, pyPlan);
      const rsDiffs = comparePlans(tsPlan, rsPlan);

      if (pyDiffs.length === 0) tsPyExact += 1;
      else divergences.push({ job, pair: "TS vs Python", diffs: pyDiffs });

      if (rsDiffs.length === 0) tsRsExact += 1;
      else divergences.push({ job, pair: "TS vs Rust", diffs: rsDiffs });

      if (pyDiffs.length === 0 && rsDiffs.length === 0) allThreeExact += 1;
    }

    console.log(`\n[Stage 2] 3-Runtime Differential Oracle (${jobs.length} resolves across ${allFilms.length} .cut files)`);
    console.log(`  TS In-Process:     ${tTsMs.toFixed(1)}ms (${(tTsMs / jobs.length).toFixed(2)}ms/case)`);
    console.log(
      `  Python Batch+CLI:  ${tPyBatchMs.toFixed(1)}ms batch + ${tPyCliMs.toFixed(1)}ms (${directCliIndices.length} direct CLI checks)`
    );
    console.log(`  Rust cutfile-rs:   ${tRsMs.toFixed(1)}ms (${(tRsMs / jobs.length).toFixed(2)}ms/case)`);
    console.log(`  Plan Invariants:   ${jobs.length - invariantErrors.length}/${jobs.length} passed`);
    console.log(`  TS == Python:      ${tsPyExact}/${jobs.length} (${((tsPyExact / jobs.length) * 100).toFixed(2)}%)`);
    console.log(`  TS == Rust:        ${tsRsExact}/${jobs.length} (${((tsRsExact / jobs.length) * 100).toFixed(2)}%)`);
    console.log(`  3-Way Exact:       ${allThreeExact}/${jobs.length} (${((allThreeExact / jobs.length) * 100).toFixed(2)}%)`);

    if (invariantErrors.length > 0) {
      hasFailure = true;
      console.error(`\n[FAIL] Plan Invariant Violations (${invariantErrors.length}):`);
      for (const e of invariantErrors.slice(0, 10)) {
        console.error(`  - ${e}`);
      }
    }

    if (pyCliMismatches.length > 0) {
      hasFailure = true;
      console.error(`\n[FAIL] Python Direct CLI vs Batch Mismatches (${pyCliMismatches.length}):`);
      for (const e of pyCliMismatches) {
        console.error(`  - ${e}`);
      }
    }

    if (divergences.length > 0) {
      hasFailure = true;
      console.error(`\n[FAIL] Cross-Runtime Divergences Found (${divergences.length}):`);
      for (const d of divergences.slice(0, 15)) {
        const cliFlags = buildCliOverrideArgs(d.job.options).join(" ");
        console.error(`  ✗ [${d.pair}] ${d.job.jobId} (flags: ${cliFlags || "<none>"})`);
        for (const diff of d.diffs.slice(0, 5)) {
          console.error(
            `      ${diff.path} (${diff.reason}): left=${JSON.stringify(diff.left)} right=${JSON.stringify(diff.right)}`
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Stage 3: Round-Trip & Revision Invariant Fuzzing (10 Fuzzed .cut Files)
    // -----------------------------------------------------------------------
    const tRev0 = performance.now();
    // Select 10 diverse files: 5 targeted archetypes + 5 randomized stress films
    const revSubset: GeneratedFilm[] = [
      archetypes[0], // broadcast + zero + frac
      archetypes[2], // nested branches depth 3
      archetypes[3], // universal choice stacks
      archetypes[9], // unicode metadata
      archetypes[15], // kitchen sink
      randomFilms[0],
      randomFilms[7],
      randomFilms[14],
      randomFilms[21],
      randomFilms[31],
    ];
    const revStats = await runRoundTripAndRevisionFuzzing(revSubset, workDir, rustBinInfo.path, pyWorker);
    const tRevMs = performance.now() - tRev0;

    console.log(`\n[Stage 3] Round-Trip & Revision Invariant Fuzzing (${revStats.filesTested} files) in ${tRevMs.toFixed(1)}ms`);
    console.log(`  dumpFilmToJson -> loadFilmFromJson (+revisions): ${revStats.dumpLoadPassed}/${revStats.filesTested} passed`);
    console.log(`  TS commit/reopen/undo/checkout:                  ${revStats.tsUndoCheckoutPassed}/${revStats.filesTested} passed`);
    console.log(`  Python undo_revision/checkout interop:           ${revStats.pyUndoCheckoutPassed}/${revStats.filesTested} passed`);
    console.log(`  Rust cutfile-rs undo/checkout interop:           ${revStats.rustUndoCheckoutPassed}/${revStats.filesTested} passed`);
    console.log(`  Mixed 3-Runtime Commit/Undo Chain:               ${revStats.mixedChainPassed}/3 passed`);

    if (revStats.failures.length > 0) {
      hasFailure = true;
      console.error(`\n[FAIL] Round-Trip / Revision Failures (${revStats.failures.length}):`);
      for (const f of revStats.failures) {
        console.error(`  - ${f}`);
      }
    }

    const totalMs = performance.now() - tStart;
    console.log("\n=========================================================================");
    if (hasFailure) {
      console.log(`RESULT: FAIL (seed=0x${FUZZ_SEED.toString(16).toUpperCase()}, elapsed=${totalMs.toFixed(1)}ms)`);
      console.log("=========================================================================");
      process.exitCode = 1;
    } else {
      console.log(
        `RESULT: PASS — 100% 3-Runtime Parity & Invariant Preservation (${allFilms.length} .cut files, ${jobs.length} resolves, ${revStats.filesTested} revision/round-trip suites, elapsed=${totalMs.toFixed(1)}ms)`
      );
      console.log("=========================================================================");
      process.exitCode = 0;
    }
  } finally {
    pyWorker.close();
    if (!KEEP_TEMP && !hasFailure) {
      rmSync(workDir, { recursive: true, force: true });
    } else if (hasFailure) {
      console.error(`Reproducer .cut files preserved in: ${workDir}`);
    }
  }
}

await main();
