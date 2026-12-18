import { findPhraseEvents, type PhraseMatch } from "./events.ts";
import { RationalTime, type Rational } from "./rational.ts";
import type { Cutfile } from "./store.ts";
import type {
  AnchorEdge,
  Asset,
  AssetKind,
  EventInterval,
  MetaObject,
  NodeKind,
  NodeSpec,
  OverlaySpec,
  RevisionSummary,
} from "./types.ts";

/** Flexible time input accepted by all high-level authoring helpers. */
export type TimeInput = Rational | RationalTime | [number, number] | number;

export interface FadeOptions {
  /** Fade-in duration (default: 10ms = [1, 100]). */
  in?: TimeInput;
  /** Fade-out duration (default: 10ms = [1, 100]). */
  out?: TimeInput;
}

export interface CardSpec {
  text?: string;
  bg?: string;
  roomTone?: boolean;
  roomToneDb?: number;
  params?: Record<string, unknown>;
}

export interface VideoCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VideoTransformParams {
  x?: number;
  y?: number;
  scale?: number;
  opacity?: number;
  crop?: VideoCropRect | [number, number, number, number];
}

export interface TakeContentOptions {
  /** Primary media asset ID (video, av, audio, or image). */
  assetId?: string;
  /** Source in-point for `assetId` (default: 0). */
  in?: TimeInput;
  /** Source out-point for `assetId`. If omitted, derived from `in + duration * rate` or asset duration. */
  out?: TimeInput;
  /** Rational playback rate for `assetId` (default: 1/1). */
  rate?: TimeInput;
  /** Layer for primary visual/media node (default: 0). */
  layer?: number;
  /** Optional custom node ID for primary media or card node. */
  mediaNodeId?: string;
  /** Optional companion audio asset ID (audio or av). */
  audioAssetId?: string;
  /** Source in-point for `audioAssetId` (defaults to `in` or 0). */
  audioIn?: TimeInput;
  /** Source out-point for `audioAssetId` (defaults to `out` or `audioIn + duration * audioRate`). */
  audioOut?: TimeInput;
  /** Rational playback rate for `audioAssetId` (defaults to `rate` or 1/1). */
  audioRate?: TimeInput;
  /** Layer for companion audio node (default: 1). */
  audioLayer?: number;
  /** Optional gain in dB applied to companion audio (`audio.gain`). */
  audioGainDb?: number;
  /**
   * Automatic click-free `audio.fade` on audio-bearing media nodes.
   * Defaults to `true` (10ms in / 10ms out, clamped for short beats). Pass `false` to disable.
   */
  fade?: boolean | FadeOptions;
  /** Shorthand fade-in duration (implies fade enabled unless `fade: false`). */
  fadeIn?: TimeInput;
  /** Shorthand fade-out duration (implies fade enabled unless `fade: false`). */
  fadeOut?: TimeInput;
  /** Optional placeholder slate `card` node configuration. */
  card?: CardSpec;
  /** Explicit low-level node specs (advanced escape hatch; bypasses auto node builder). */
  nodes?: NodeSpec[];
  /** Explicit timeline duration; auto-derived from `(out - in) / rate` if omitted. */
  duration?: TimeInput;
}

export interface AddBeatOptions extends TakeContentOptions {
  /** Unique ID for the new span. */
  spanId: string;
  /** Initial take ID (default: "t1"). */
  takeId?: string;
  /** Target sequence ID (defaults to film's `root_sequence_id`). */
  sequenceId?: string;
  /** Optional 0-based insertion index in `sequence_items` (shifts existing items at `ord >= atOrd`). */
  atOrd?: number;
  /** Editorial metadata stored on the span row. */
  meta?: MetaObject;
  /** Editorial metadata stored on the initial take row. */
  takeMeta?: MetaObject;
}

export interface AddBeatResult {
  spanId: string;
  takeId: string;
  sequenceId: string;
  ord: number;
  duration: [number, number];
  nodeIds: string[];
}

export interface AddTakeOptions extends TakeContentOptions {
  /** Existing span ID to attach this competing take to. */
  spanId: string;
  /** Optional take ID; auto-numbered (`t2`, `t3`, ...) if omitted. */
  takeId?: string;
  /** Whether to immediately activate this take on the span (default: false). */
  activate?: boolean;
  /** Allow replacing an existing take with the same `takeId` (default: false). */
  overwrite?: boolean;
  /** Editorial metadata stored on the take row. */
  meta?: MetaObject;
}

export interface AddTakeResult {
  spanId: string;
  takeId: string;
  activated: boolean;
  duration: [number, number];
  nodeIds: string[];
}

export interface TrimTakeOptions {
  /** Existing span ID. */
  spanId: string;
  /** Source take ID to trim (defaults to the span's `active_take_id`). */
  takeId?: string;
  /** New absolute source `in` time for the primary media node. */
  in?: TimeInput;
  /** New absolute source `out` time for the primary media node. */
  out?: TimeInput;
  /** Relative timeline delta trimmed off the head (positive shortens, negative extends). */
  trimStart?: TimeInput;
  /** Relative timeline delta trimmed off the tail (positive shortens, negative extends). */
  trimEnd?: TimeInput;
  /** Explicit target timeline duration. */
  duration?: TimeInput;
  /** Optional asset ID filter when targeting a specific media node inside the take. */
  assetId?: string;
  /** If provided, clones the take into a new non-destructive take with this ID instead of mutating in place. */
  asNewTakeId?: string;
  /** When `asNewTakeId` is set, optionally switch the span's `active_take_id` to the new take (default: false). */
  activate?: boolean;
  /** Optional metadata merged into the resulting take's `meta`. */
  meta?: MetaObject;
}

export interface TrimTakeResult {
  spanId: string;
  takeId: string;
  createdNewTake: boolean;
  activated: boolean;
  previousDuration: [number, number];
  duration: [number, number];
}

export interface SplitSpanOptions {
  /** Existing span ID to split. */
  spanId: string;
  /** Local rational offset inside the span's active take (`0 < at < duration`). */
  at?: TimeInput;
  /** Spoken phrase to split on (looked up via `findPhraseEvents` on the span's active media asset). */
  phrase?: string;
  /** Which edge of the matched phrase to split on (default: "start"). */
  phraseEdge?: AnchorEdge;
  /** Optional rational offset added to the matched phrase edge (default: 0). */
  phraseOffset?: TimeInput;
  /** Optional asset ID override when searching `phrase`. */
  assetId?: string;
  /** Event kind searched for `phrase` (default: "word"). */
  eventKind?: string;
  /** Explicit 0-based phrase occurrence index (auto-selects first occurrence inside active take if omitted). */
  occurrence?: number;
  /** ID for the newly created second (right) span (default: `${spanId}_b`, auto-uniquified if taken). */
  rightSpanId?: string;
  /** Optional sequence ID if disambiguating a span present in multiple sequences. */
  sequenceId?: string;
  /** Optional metadata merged onto the left span. */
  metaLeft?: MetaObject;
  /** Optional metadata merged onto the right span (inherits original span meta). */
  metaRight?: MetaObject;
  /**
   * Automatically update overlays whose anchored event moved into the right span
   * or whose `end_ref_span_id` targeted `spanId`'s end edge (default: true).
   */
  reanchorOverlays?: boolean;
}

export interface SplitSpanResult {
  leftSpanId: string;
  rightSpanId: string;
  sequenceId: string;
  leftOrd: number;
  rightOrd: number;
  splitOffset: [number, number];
  leftDuration: [number, number];
  rightDuration: [number, number];
  matchedEventId?: string;
}

export interface OverlayAnchorOptions {
  /** Reference span ID (`start_ref_span_id`). */
  spanId: string;
  /** Span edge or event edge for the start anchor (default: "start"). */
  edge?: AnchorEdge;
  /** Rational offset added to the start anchor (default: 0). */
  offset?: TimeInput;
  /** Explicit event ID (`start_event_id`). */
  eventId?: string;
  /** Spoken phrase to auto-anchor via `findPhraseEvents` (auto-sets `start_fallback_offset`). */
  phrase?: string;
  /** Optional asset ID override for `phrase` lookup. */
  phraseAssetId?: string;
  /** Edge of the matched phrase to anchor to (default: `edge` or "start"). */
  phraseEdge?: AnchorEdge;
  /** Event kind for `phrase` lookup (default: "word"). */
  eventKind?: string;
  /** Explicit 0-based occurrence index for `phrase` lookup. */
  occurrence?: number;
  /** Explicit `start_fallback_offset` override (auto-computed when `phrase` or `eventId` is used). */
  fallbackOffset?: TimeInput;
  /** Explicit overlay duration. */
  duration?: TimeInput;
  /** Optional end-anchor span ID (`end_ref_span_id`). */
  endSpanId?: string;
  /** Optional end-anchor event ID (`end_event_id`). */
  endEventId?: string;
  /** Optional end-anchor phrase (looked up on `endSpanId`). */
  endPhrase?: string;
  /** End anchor edge (default: "end"). */
  endEdge?: AnchorEdge;
  /** Rational offset added to the end anchor (default: 0). */
  endOffset?: TimeInput;
}

export interface AddBrollOverlayOptions extends OverlayAnchorOptions {
  /** Unique overlay ID. */
  overlayId: string;
  /** Video, AV, or image asset ID. */
  assetId: string;
  /** Media source in-point (default: 0). */
  in?: TimeInput;
  /** Media source out-point (optional; derived from `in + duration * rate` or asset duration). */
  out?: TimeInput;
  /** Playback rate (default: 1/1). */
  rate?: TimeInput;
  /** Compositing layer (default: 10). */
  layer?: number;
  /** Optional spatial/opacity/crop transform wrapped in a `video.transform` op node. */
  transform?: VideoTransformParams;
  /** Optional explicit root node ID. */
  nodeId?: string;
  /** Allow replacing an existing overlay with the same `overlayId` (default: false). */
  overwrite?: boolean;
  /** Editorial metadata stored on the overlay row. */
  meta?: MetaObject;
}

export interface AddOverlayResult {
  overlayId: string;
  nodeId: string;
  layer: number;
  startRefSpanId: string;
  startEventId: string | null;
  startFallbackOffset: [number, number] | null;
  duration: [number, number] | null;
}

export interface AddCodeOverlayOptions extends OverlayAnchorOptions {
  /** Unique overlay ID. */
  overlayId: string;
  /** Inline HTML source to embed in `blobs` and register as a `code` asset. */
  html?: string;
  /** Asset ID to register (when `html` is provided; defaults to `code_${overlayId}`) or reference existing `code` asset. */
  assetId?: string;
  /** Code engine identifier (default: "html_canvas"). */
  engine?: string;
  /** Skip checking that `window.renderFrame` is present in the HTML source (default: false). */
  skipValidation?: boolean;
  /** Deterministic params object passed to `window.renderFrame(t, duration, params)`. */
  params?: Record<string, unknown>;
  /** Compositing layer (default: 20). */
  layer?: number;
  /** Optional explicit root node ID. */
  nodeId?: string;
  /** Allow replacing an existing overlay with the same `overlayId` (default: false). */
  overwrite?: boolean;
  /** Editorial metadata stored on the overlay row. */
  meta?: MetaObject;
  /** Metadata stored on the registered `code` asset (when `html` is provided). */
  assetMeta?: MetaObject;
}

export interface AddCodeOverlayResult extends AddOverlayResult {
  assetId: string;
  blobSha256: string | null;
}

export interface AddMusicBedOptions {
  /** Unique overlay ID. */
  overlayId: string;
  /** Audio or AV asset ID for the music bed. */
  assetId: string;
  /** Span where the music bed starts (`start_ref_span_id`). */
  startSpanId: string;
  /** Span where the music bed ends (`end_ref_span_id`). Defaults to `startSpanId` if `duration` omitted. */
  endSpanId?: string;
  /** Edge of `startSpanId` (default: "start"). */
  startEdge?: AnchorEdge;
  /** Offset from `startSpanId` edge (default: 0). */
  startOffset?: TimeInput;
  /** Edge of `endSpanId` (default: "end"). */
  endEdge?: AnchorEdge;
  /** Offset from `endSpanId` edge (default: 0). */
  endOffset?: TimeInput;
  /** Explicit duration alternative to `endSpanId`. */
  duration?: TimeInput;
  /** Source in-point of music asset (default: 0). */
  in?: TimeInput;
  /** Optional source out-point of music asset. */
  out?: TimeInput;
  /** Playback rate (default: 1/1). */
  rate?: TimeInput;
  /** Fade-in duration for `audio.fade` (default: 0.5s = [1, 2]). */
  fadeIn?: TimeInput;
  /** Fade-out duration for `audio.fade` (default: 1s = [1, 1]). */
  fadeOut?: TimeInput;
  /** Wrap in `audio.mix_under_dialogue` envelope-follower ducking (auto-true if `baseDb` or `duckDb` given). */
  duck?: boolean;
  /** Unducked bed level in dB for `audio.mix_under_dialogue` (default: -10). */
  baseDb?: number;
  /** Ducked bed level in dB under dialogue for `audio.mix_under_dialogue` (default: -20). */
  duckDb?: number;
  /** Optional static gain in dB (`audio.gain`) when not ducking (or stacked before ducking). */
  gainDb?: number;
  /** Overlay layer (default: 5). */
  layer?: number;
  /** Optional explicit root node ID. */
  nodeId?: string;
  /** Allow replacing an existing overlay with the same `overlayId` (default: false). */
  overwrite?: boolean;
  /** Editorial metadata stored on the overlay row. */
  meta?: MetaObject;
}

export interface AddMusicBedResult {
  overlayId: string;
  nodeId: string;
  layer: number;
  startRefSpanId: string;
  endRefSpanId: string | null;
  ducked: boolean;
}

export interface AddChoiceStackOptions {
  /** Unique ID for the universal `choice` node. */
  choiceNodeId: string;
  /** Competing child nodes (e.g. LUT grades, camera angles, graphics, mixes). */
  choices: NodeSpec[];
  /** Initially active child node ID (defaults to `choices[0].id`). */
  activeId?: string;
  /** Optional human-readable label stored in `params.label`. */
  label?: string;
  /** Target span ID (mutually exclusive with `overlayId`). */
  spanId?: string;
  /** Target take ID on `spanId` (defaults to `spans.active_take_id`). */
  takeId?: string;
  /** How to attach to a take: `"replace"` (default) replaces top-level nodes; `"append"` adds alongside existing nodes. */
  mode?: "replace" | "append";
  /** Target overlay ID (mutually exclusive with `spanId`; replaces the overlay's root node). */
  overlayId?: string;
  /** Layer assigned to the `choice` node (default: 0 for takes, overlay's layer for overlays). */
  layer?: number;
  /** Optional metadata stored on the `choice` node. */
  meta?: MetaObject;
}

export interface AddChoiceStackResult {
  choiceNodeId: string;
  activeTakeId: string;
  choiceIds: string[];
  targetKind: "take" | "overlay";
  targetId: string;
}

export interface SetRetimeOptions {
  /** Existing span ID. */
  spanId: string;
  /** Take ID (defaults to span's `active_take_id`). */
  takeId?: string;
  /** Positive rational playback speed (`2` = 2x faster, `[1, 2]` = 0.5x slow motion). */
  rate: TimeInput;
  /** Adjust take duration proportionally to keep source `[in, out]` unchanged (default: true). */
  adjustDuration?: boolean;
  /** Optional asset ID filter to retime only matching media nodes. */
  assetId?: string;
}

export interface SetRetimeResult {
  spanId: string;
  takeId: string;
  rate: [number, number];
  previousDuration: [number, number];
  duration: [number, number];
  updatedNodeIds: string[];
}

export interface BranchArmSpec {
  branchId: string;
  sequenceId: string;
  meta?: MetaObject;
  sequenceMeta?: MetaObject;
}

export interface AddBranchOptions {
  /** Branch point ID (created if it does not yet exist). */
  branchPointId: string;
  /** Single arm branch ID (use this + `sequenceId`, or pass `arms`). */
  branchId?: string;
  /** Single arm sequence ID (created if it does not yet exist). */
  sequenceId?: string;
  /** Multiple competing branch arms to register at once. */
  arms?: BranchArmSpec[];
  /** Explicit active branch ID (or `active: true` for single-arm form). */
  activeBranchId?: string;
  /** Activate `branchId` on `branchPointId` (default: true when creating a new branch point, false when adding arms). */
  active?: boolean;
  /** Parent sequence ID to insert `branchPointId` into (if not already present). */
  insertIntoSequenceId?: string;
  /** Optional 0-based insertion index inside `insertIntoSequenceId`. */
  atOrd?: number;
  /** Metadata for the `branch_points` row. */
  branchPointMeta?: MetaObject;
  /** Metadata for the single `branches` row. */
  branchMeta?: MetaObject;
  /** Metadata for the single `sequences` row. */
  sequenceMeta?: MetaObject;
}

export interface AddBranchResult {
  branchPointId: string;
  activeBranchId: string;
  branches: Array<{ branchId: string; sequenceId: string }>;
  insertedIntoSequenceId?: string;
  ord?: number;
}

export interface RemoveOverlayOptions {
  /** Ignore if the overlay does not exist instead of throwing (default: false). */
  ignoreMissing?: boolean;
}

export type MetaTargetKind =
  | "film"
  | "asset"
  | "sequence"
  | "span"
  | "take"
  | "branch_point"
  | "branch"
  | "node"
  | "overlay";

export interface SetMetaOptions {
  target: MetaTargetKind;
  /** Row ID (omit for `film`; `spanId` for `take`; `branchPointId` for `branch`). */
  id?: string;
  /** Required when `target === "take"`. */
  takeId?: string;
  /** Required when `target === "branch"`. */
  branchId?: string;
  /** Metadata object to write or shallow-merge. */
  meta: MetaObject;
  /** Shallow-merge into existing metadata (default: true). Set `false` to replace completely. */
  merge?: boolean;
}

export interface AddAssetPatchOp {
  op: "add_asset";
  id: string;
  kind: AssetKind;
  uri?: string | null;
  proxy_uri?: string | null;
  blob_sha256?: string | null;
  /** Optional inline UTF-8 string or Uint8Array to embed into `blobs` automatically. */
  blobData?: string | Uint8Array;
  /** MIME type used when `blobData` is supplied (default: "application/octet-stream"). */
  blobMime?: string;
  sha256?: string | null;
  engine?: string | null;
  width?: number | null;
  height?: number | null;
  fps?: TimeInput | null;
  sample_rate?: number | null;
  channels?: number | null;
  color_space?: string | null;
  duration?: TimeInput | null;
  start_tc?: string | null;
  meta?: MetaObject;
}

export type EditPatchOp =
  | AddAssetPatchOp
  | ({ op: "add_beat" } & AddBeatOptions)
  | ({ op: "add_take" } & AddTakeOptions)
  | ({ op: "trim_take" } & TrimTakeOptions)
  | ({ op: "split_span" } & SplitSpanOptions)
  | { op: "set_active_take"; spanId: string; takeId: string }
  | ({ op: "add_branch" } & AddBranchOptions)
  | { op: "set_active_branch"; branchPointId: string; branchId: string }
  | { op: "set_active_node_take"; choiceNodeId: string; takeNodeId: string }
  | ({ op: "add_broll" } & AddBrollOverlayOptions)
  | ({ op: "add_code_overlay" } & AddCodeOverlayOptions)
  | ({ op: "add_music_bed" } & AddMusicBedOptions)
  | ({ op: "add_choice_stack" } & AddChoiceStackOptions)
  | ({ op: "set_retime" } & SetRetimeOptions)
  | ({ op: "remove_overlay"; overlayId: string } & RemoveOverlayOptions)
  | ({ op: "set_meta" } & SetMetaOptions)
  | { op: "commit"; message: string; author?: string; meta?: MetaObject };

export interface EditPatch {
  /** Optional human/agent description of this patch batch. */
  description?: string;
  /** Ordered operations executed atomically inside a single SQLite transaction. */
  ops: EditPatchOp[];
  /** Optional automatic revision commit message if the patch succeeds (in addition to any explicit `commit` ops). */
  commitMessage?: string;
  /** Optional author used with `commitMessage` (default: "agent"). */
  author?: string;
}

export interface EditPatchOpResult {
  index: number;
  op: EditPatchOp["op"];
  result: unknown;
}

export interface EditPatchResult {
  applied: number;
  results: EditPatchOpResult[];
  revision?: RevisionSummary;
  revisions: RevisionSummary[];
}

const VALID_ASSET_KINDS = new Set<AssetKind>(["video", "audio", "av", "image", "code", "3d", "font", "lut"]);
const VALID_NODE_KINDS = new Set<NodeKind>(["media", "card", "code", "3d", "gen", "op", "choice"]);
const VALID_EDGES = new Set<AnchorEdge>(["start", "end"]);
const DEFAULT_CLICK_FREE_FADE = new RationalTime(1, 100); // 10ms
const DEFAULT_MUSIC_FADE_IN = new RationalTime(1, 2); // 0.5s
const DEFAULT_MUSIC_FADE_OUT = new RationalTime(1, 1); // 1.0s
const RENDER_FRAME_RE = /\bwindow\s*(?:\.\s*renderFrame\b|\[\s*["']renderFrame["']\s*\])/;

let savepointCounter = 0;

function assertNonEmptyId(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertEdge(value: unknown, label: string): AnchorEdge {
  if (typeof value !== "string" || !VALID_EDGES.has(value as AnchorEdge)) {
    throw new TypeError(`${label} must be 'start' or 'end', got ${JSON.stringify(value)}`);
  }
  return value as AnchorEdge;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  return JSON.parse(raw) as T;
}

/** Convert any `TimeInput` (`RationalTime`, `{ num, den }`, `[num, den]`, or finite seconds number) to `RationalTime`. */
export function toRationalTime(value: TimeInput, label = "time"): RationalTime {
  if (value instanceof RationalTime) return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(`${label} must be a finite number, got ${value}`);
    }
    if (Number.isInteger(value)) {
      return new RationalTime(value, 1);
    }
    return RationalTime.fromSeconds(value, 48000);
  }
  if (Array.isArray(value)) {
    if (
      value.length !== 2 ||
      typeof value[0] !== "number" ||
      typeof value[1] !== "number" ||
      !Number.isFinite(value[0]) ||
      !Number.isFinite(value[1])
    ) {
      throw new TypeError(`${label} rational tuple must be [num, den] of finite numbers`);
    }
    if (value[1] <= 0) {
      throw new RangeError(`${label} rational denominator must be > 0, got ${value[1]}`);
    }
    return new RationalTime(value[0], value[1]);
  }
  if (typeof value === "object" && value !== null && "num" in value && "den" in value) {
    const r = value as Rational;
    if (typeof r.num !== "number" || typeof r.den !== "number" || !Number.isFinite(r.num) || !Number.isFinite(r.den)) {
      throw new TypeError(`${label} rational object must have finite numeric num and den`);
    }
    if (r.den <= 0) {
      throw new RangeError(`${label} rational denominator must be > 0, got ${r.den}`);
    }
    return new RationalTime(r.num, r.den);
  }
  throw new TypeError(`${label} must be a RationalTime, [num, den], { num, den }, or number`);
}

function assertPositiveTime(rt: RationalTime, label: string): RationalTime {
  if (rt.lte(RationalTime.ZERO)) {
    throw new RangeError(`${label} must be > 0, got ${rt.toString()}`);
  }
  return rt;
}

function assertNonNegativeTime(rt: RationalTime, label: string): RationalTime {
  if (rt.lt(RationalTime.ZERO)) {
    throw new RangeError(`${label} must be >= 0, got ${rt.toString()}`);
  }
  return rt;
}

function withTransaction<T>(file: Cutfile, fn: () => T): T {
  const db = file.db as typeof file.db & { isTransaction?: boolean };
  if (db.isTransaction) {
    const sp = `cutfile_author_sp_${++savepointCounter}`;
    file.db.exec(`SAVEPOINT ${sp};`);
    try {
      const result = fn();
      file.db.exec(`RELEASE SAVEPOINT ${sp};`);
      return result;
    } catch (err) {
      file.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
      file.db.exec(`RELEASE SAVEPOINT ${sp};`);
      throw err;
    }
  }

  file.db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    file.db.exec("COMMIT;");
    return result;
  } catch (err) {
    file.db.exec("ROLLBACK;");
    throw err;
  }
}

function requireSequenceExists(file: Cutfile, sequenceId: string): void {
  const row = file.db.prepare(`SELECT 1 FROM sequences WHERE id = ?`).get(sequenceId);
  if (!row) {
    throw new Error(`Sequence '${sequenceId}' does not exist`);
  }
}

function requireSpanRow(file: Cutfile, spanId: string): { id: string; active_take_id: string; meta: MetaObject } {
  const row = file.db.prepare(`SELECT id, active_take_id, meta FROM spans WHERE id = ?`).get(spanId) as
    | { id: string; active_take_id: string; meta: string }
    | undefined;
  if (!row) {
    throw new Error(`Span '${spanId}' does not exist`);
  }
  return {
    id: String(row.id),
    active_take_id: String(row.active_take_id),
    meta: parseJson<MetaObject>(row.meta, {}),
  };
}

function requireTakeRow(
  file: Cutfile,
  spanId: string,
  takeId: string
): { id: string; span_id: string; duration: RationalTime; meta: MetaObject } {
  const row = file.db
    .prepare(`SELECT id, span_id, duration_num, duration_den, meta FROM takes WHERE span_id = ? AND id = ?`)
    .get(spanId, takeId) as
    | { id: string; span_id: string; duration_num: number; duration_den: number; meta: string }
    | undefined;
  if (!row) {
    throw new Error(`Take '${takeId}' does not exist on span '${spanId}'`);
  }
  return {
    id: String(row.id),
    span_id: String(row.span_id),
    duration: new RationalTime(Number(row.duration_num), Number(row.duration_den)),
    meta: parseJson<MetaObject>(row.meta, {}),
  };
}

function requireAsset(file: Cutfile, assetId: string, allowedKinds?: readonly AssetKind[]): Asset {
  const asset = file.getAsset(assetId);
  if (!asset) {
    throw new Error(`Asset '${assetId}' does not exist. Register it first via file.putAsset() or add_asset.`);
  }
  if (allowedKinds && !allowedKinds.includes(asset.kind)) {
    throw new Error(
      `Asset '${assetId}' has kind '${asset.kind}', expected one of: ${allowedKinds.join(", ")}`
    );
  }
  return asset;
}

function allocateUniqueNodeId(file: Cutfile, base: string, reserved: Set<string>): string {
  const stmt = file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`);
  let candidate = base;
  let suffix = 2;
  while (reserved.has(candidate) || stmt.get(candidate) !== undefined) {
    candidate = `${base}_${suffix++}`;
  }
  reserved.add(candidate);
  return candidate;
}

function insertSequenceItemAt(
  file: Cutfile,
  sequenceId: string,
  itemKind: "span" | "branch_point",
  itemId: string,
  atOrd?: number
): number {
  requireSequenceExists(file, sequenceId);

  if (atOrd === undefined) {
    const row = file.db
      .prepare(`SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM sequence_items WHERE sequence_id = ?`)
      .get(sequenceId) as { next_ord: number };
    const nextOrd = Number(row.next_ord);
    file.db
      .prepare(`INSERT INTO sequence_items (sequence_id, ord, item_kind, item_id) VALUES (?, ?, ?, ?)`)
      .run(sequenceId, nextOrd, itemKind, itemId);
    return nextOrd;
  }

  if (!Number.isInteger(atOrd) || atOrd < 0) {
    throw new RangeError(`atOrd must be a non-negative integer, got ${atOrd}`);
  }

  // Shift existing items at ord >= atOrd in descending order to avoid PRIMARY KEY (sequence_id, ord) collisions
  const toShift = file.db
    .prepare(`SELECT ord FROM sequence_items WHERE sequence_id = ? AND ord >= ? ORDER BY ord DESC`)
    .all(sequenceId, atOrd) as { ord: number }[];
  const updateOrd = file.db.prepare(`UPDATE sequence_items SET ord = ? WHERE sequence_id = ? AND ord = ?`);
  for (const row of toShift) {
    const cur = Number(row.ord);
    updateOrd.run(cur + 1, sequenceId, cur);
  }

  file.db
    .prepare(`INSERT INTO sequence_items (sequence_id, ord, item_kind, item_id) VALUES (?, ?, ?, ?)`)
    .run(sequenceId, atOrd, itemKind, itemId);
  return atOrd;
}

function loadNodeSpecTreeFromRow(file: Cutfile, row: Record<string, unknown>): NodeSpec {
  const id = String(row.id);
  const childRows = file.db
    .prepare(`SELECT * FROM nodes WHERE owner_kind = 'node' AND parent_node_id = ? ORDER BY ord ASC`)
    .all(id) as Record<string, unknown>[];

  const spec: NodeSpec = {
    id,
    kind: row.kind as NodeKind,
    layer: Number(row.layer ?? 0),
    asset_id: (row.asset_id as string | null) ?? null,
    in:
      row.in_num != null && row.in_den != null
        ? { num: Number(row.in_num), den: Number(row.in_den) }
        : null,
    out:
      row.out_num != null && row.out_den != null
        ? { num: Number(row.out_num), den: Number(row.out_den) }
        : null,
    rate: { num: Number(row.rate_num ?? 1), den: Number(row.rate_den ?? 1) },
    op_name: (row.op_name as string | null) ?? null,
    params: parseJson<Record<string, unknown>>(row.params, {}),
    meta: parseJson<MetaObject>(row.meta, {}),
  };

  if (childRows.length > 0) {
    spec.inputs = childRows.map((c) => loadNodeSpecTreeFromRow(file, c));
  }
  return spec;
}

function loadTakeNodeSpecs(file: Cutfile, spanId: string, takeId: string): NodeSpec[] {
  const rows = file.db
    .prepare(`SELECT * FROM nodes WHERE owner_kind = 'take' AND span_id = ? AND take_id = ? ORDER BY ord ASC`)
    .all(spanId, takeId) as Record<string, unknown>[];
  return rows.map((r) => loadNodeSpecTreeFromRow(file, r));
}

function cloneNodeSpecTreeWithFreshIds(
  file: Cutfile,
  node: NodeSpec,
  idPrefix: string,
  reserved: Set<string>
): NodeSpec {
  const newId = allocateUniqueNodeId(file, `${idPrefix}_${node.id}`, reserved);
  const clonedMeta = node.meta ? { ...node.meta } : {};
  const clonedParams = node.params ? { ...node.params } : {};

  let clonedInputs: NodeSpec[] | undefined;
  if (node.inputs && node.inputs.length > 0) {
    const idMap = new Map<string, string>();
    clonedInputs = node.inputs.map((child) => {
      const clonedChild = cloneNodeSpecTreeWithFreshIds(file, child, idPrefix, reserved);
      idMap.set(child.id, clonedChild.id);
      return clonedChild;
    });
    if (node.kind === "choice" && typeof clonedParams.active === "string") {
      const mapped = idMap.get(clonedParams.active);
      if (mapped) {
        clonedParams.active = mapped;
      }
    }
  }

  return {
    id: newId,
    kind: node.kind,
    layer: node.layer,
    asset_id: node.asset_id ?? null,
    in: node.in ? { num: node.in.num, den: node.in.den } : null,
    out: node.out ? { num: node.out.num, den: node.out.den } : null,
    rate: node.rate ? { num: node.rate.num, den: node.rate.den } : { num: 1, den: 1 },
    op_name: node.op_name ?? null,
    params: clonedParams,
    ...(clonedInputs ? { inputs: clonedInputs } : {}),
    meta: clonedMeta,
  };
}

/** Collect active `media` nodes in a take (following active child of any `choice` node). */
function collectActiveMediaNodes(nodes: NodeSpec[], filterAssetId?: string): NodeSpec[] {
  const out: NodeSpec[] = [];
  const visit = (n: NodeSpec): void => {
    if (n.kind === "choice" && n.inputs && n.inputs.length > 0) {
      const activeId = typeof n.params?.active === "string" ? n.params.active : n.inputs[0].id;
      const chosen = n.inputs.find((c) => c.id === activeId) ?? n.inputs[0];
      visit(chosen);
      return;
    }
    if (n.kind === "media" && n.asset_id) {
      if (!filterAssetId || n.asset_id === filterAssetId) {
        out.push(n);
      }
      return;
    }
    if (n.inputs) {
      for (const child of n.inputs) visit(child);
    }
  };
  for (const n of nodes) visit(n);
  return out;
}

/** Collect ALL `media` nodes in a node tree (including inside all arms of `choice` nodes). */
function collectAllMediaNodes(nodes: NodeSpec[], filterAssetId?: string): NodeSpec[] {
  const out: NodeSpec[] = [];
  const visit = (n: NodeSpec): void => {
    if (n.kind === "media" && n.asset_id) {
      if (!filterAssetId || n.asset_id === filterAssetId) {
        out.push(n);
      }
    }
    if (n.inputs) {
      for (const child of n.inputs) visit(child);
    }
  };
  for (const n of nodes) visit(n);
  return out;
}

function collectAllNodeIds(nodes: NodeSpec[]): string[] {
  const ids: string[] = [];
  const visit = (n: NodeSpec): void => {
    ids.push(n.id);
    if (n.inputs) {
      for (const child of n.inputs) visit(child);
    }
  };
  for (const n of nodes) visit(n);
  return ids;
}

function validateNodeSpecs(
  file: Cutfile,
  nodes: NodeSpec[],
  existingAllowedIds: Set<string>,
  seenIds = new Set<string>()
): void {
  const existsStmt = file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`);
  const visit = (n: NodeSpec, path: string): void => {
    assertNonEmptyId(n.id, `${path}.id`);
    if (!VALID_NODE_KINDS.has(n.kind)) {
      throw new TypeError(`${path}.kind '${String(n.kind)}' is invalid`);
    }
    if (seenIds.has(n.id)) {
      throw new Error(`Duplicate node ID '${n.id}' within node tree`);
    }
    if (!existingAllowedIds.has(n.id) && existsStmt.get(n.id) !== undefined) {
      throw new Error(`Node ID '${n.id}' already exists in this Cutfile`);
    }
    seenIds.add(n.id);

    if (n.asset_id != null) {
      requireAsset(file, n.asset_id);
    }
    if (n.rate != null) {
      assertPositiveTime(toRationalTime(n.rate, `${path}.rate`), `${path}.rate`);
    }
    if (n.in != null && n.out != null) {
      const tIn = toRationalTime(n.in, `${path}.in`);
      const tOut = toRationalTime(n.out, `${path}.out`);
      assertNonNegativeTime(tIn, `${path}.in`);
      if (tOut.lte(tIn)) {
        throw new RangeError(`${path}: out (${tOut.toString()}) must be > in (${tIn.toString()})`);
      }
    }
    if (n.inputs) {
      n.inputs.forEach((child, idx) => visit(child, `${path}.inputs[${idx}]`));
    }
  };
  nodes.forEach((n, idx) => visit(n, `nodes[${idx}]`));
}

function resolveFadeConfig(
  fade: boolean | FadeOptions | undefined,
  fadeIn: TimeInput | undefined,
  fadeOut: TimeInput | undefined,
  duration: RationalTime,
  defaultEnabled: boolean
): { inTime: RationalTime; outTime: RationalTime } | null {
  if (fade === false) return null;
  const enabled = defaultEnabled || fade === true || typeof fade === "object" || fadeIn !== undefined || fadeOut !== undefined;
  if (!enabled) return null;

  const optObj = typeof fade === "object" && fade !== null ? fade : undefined;
  const rawIn = optObj?.in ?? fadeIn;
  const rawOut = optObj?.out ?? fadeOut;

  let inTime = rawIn !== undefined ? assertNonNegativeTime(toRationalTime(rawIn, "fade.in"), "fade.in") : DEFAULT_CLICK_FREE_FADE;
  let outTime = rawOut !== undefined ? assertNonNegativeTime(toRationalTime(rawOut, "fade.out"), "fade.out") : DEFAULT_CLICK_FREE_FADE;

  // Clamp default fades so short beats never have overlapping fade-in + fade-out
  const halfDur = duration.div(new RationalTime(2, 1));
  if (rawIn === undefined && inTime.gt(halfDur)) {
    inTime = halfDur;
  }
  if (rawOut === undefined && outTime.gt(halfDur)) {
    outTime = halfDur;
  }

  return { inTime, outTime };
}

function buildTakeNodesAndDuration(
  file: Cutfile,
  spanId: string,
  takeId: string,
  opts: TakeContentOptions,
  existingAllowedIds: Set<string> = new Set()
): { duration: RationalTime; nodes: NodeSpec[] } {
  const hasNodes = Array.isArray(opts.nodes) && opts.nodes.length > 0;
  const hasPrimary = opts.assetId !== undefined;
  const hasAudio = opts.audioAssetId !== undefined;
  const hasCard = opts.card !== undefined;

  if (!hasNodes && !hasPrimary && !hasAudio && !hasCard) {
    throw new Error(
      `Beat/take '${spanId}/${takeId}' requires at least one of 'assetId', 'audioAssetId', 'card', or 'nodes'`
    );
  }

  const primaryAsset = hasPrimary ? requireAsset(file, assertNonEmptyId(opts.assetId, "assetId")) : null;
  const audioAsset = hasAudio
    ? requireAsset(file, assertNonEmptyId(opts.audioAssetId, "audioAssetId"), ["audio", "av"])
    : null;

  const primaryRate = opts.rate !== undefined ? assertPositiveTime(toRationalTime(opts.rate, "rate"), "rate") : RationalTime.ONE;
  const audioRate =
    opts.audioRate !== undefined
      ? assertPositiveTime(toRationalTime(opts.audioRate, "audioRate"), "audioRate")
      : primaryRate;

  const primaryIn =
    opts.in !== undefined ? assertNonNegativeTime(toRationalTime(opts.in, "in"), "in") : RationalTime.ZERO;
  const primaryOut = opts.out !== undefined ? toRationalTime(opts.out, "out") : null;
  if (primaryOut && primaryOut.lte(primaryIn)) {
    throw new RangeError(`out (${primaryOut.toString()}) must be > in (${primaryIn.toString()})`);
  }

  const audioIn =
    opts.audioIn !== undefined
      ? assertNonNegativeTime(toRationalTime(opts.audioIn, "audioIn"), "audioIn")
      : opts.in !== undefined
        ? primaryIn
        : RationalTime.ZERO;
  const audioOut = opts.audioOut !== undefined ? toRationalTime(opts.audioOut, "audioOut") : null;
  if (audioOut && audioOut.lte(audioIn)) {
    throw new RangeError(`audioOut (${audioOut.toString()}) must be > audioIn (${audioIn.toString()})`);
  }

  // Derive duration
  let duration: RationalTime;
  if (opts.duration !== undefined) {
    duration = assertPositiveTime(toRationalTime(opts.duration, "duration"), "duration");
  } else if (primaryOut) {
    duration = assertPositiveTime(primaryOut.sub(primaryIn).div(primaryRate), "derived duration");
  } else if (audioOut) {
    duration = assertPositiveTime(audioOut.sub(audioIn).div(audioRate), "derived audio duration");
  } else if (primaryAsset?.duration) {
    const assetDur = toRationalTime(primaryAsset.duration, "asset.duration");
    duration = assertPositiveTime(assetDur.sub(primaryIn).div(primaryRate), "derived asset duration");
  } else if (audioAsset?.duration) {
    const assetDur = toRationalTime(audioAsset.duration, "audioAsset.duration");
    duration = assertPositiveTime(assetDur.sub(audioIn).div(audioRate), "derived audio asset duration");
  } else {
    throw new Error(
      `Cannot derive duration for '${spanId}/${takeId}': specify 'duration' or 'out' (or register asset duration)`
    );
  }

  if (hasNodes) {
    validateNodeSpecs(file, opts.nodes!, existingAllowedIds);
    return { duration, nodes: opts.nodes! };
  }

  const reserved = new Set<string>();
  const nodes: NodeSpec[] = [];
  const prefix = `${spanId}_${takeId}`;

  if (primaryAsset) {
    const resolvedOut = primaryOut ?? primaryIn.add(duration.mul(primaryRate));
    if (resolvedOut.lte(primaryIn)) {
      throw new RangeError(`Computed out (${resolvedOut.toString()}) must be > in (${primaryIn.toString()})`);
    }
    const mediaId = opts.mediaNodeId
      ? assertNonEmptyId(opts.mediaNodeId, "mediaNodeId")
      : allocateUniqueNodeId(file, `${prefix}_media`, reserved);
    if (opts.mediaNodeId) {
      if (!existingAllowedIds.has(mediaId) && file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`).get(mediaId)) {
        throw new Error(`Node ID '${mediaId}' already exists in this Cutfile`);
      }
      reserved.add(mediaId);
    }

    const layer = opts.layer ?? 0;
    let node: NodeSpec = {
      id: mediaId,
      kind: "media",
      layer,
      asset_id: primaryAsset.id,
      in: primaryIn.toObject(),
      out: resolvedOut.toObject(),
      rate: primaryRate.toObject(),
    };

    const primaryHasAudio = primaryAsset.kind === "av" || primaryAsset.kind === "audio";
    const fadeCfg = resolveFadeConfig(opts.fade, opts.fadeIn, opts.fadeOut, duration, primaryHasAudio);
    if (fadeCfg) {
      node = {
        id: allocateUniqueNodeId(file, `${prefix}_fade`, reserved),
        kind: "op",
        layer,
        op_name: "audio.fade",
        params: {
          in: fadeCfg.inTime.toTuple(),
          out: fadeCfg.outTime.toTuple(),
        },
        inputs: [node],
      };
    }

    nodes.push(node);
  }

  if (hasCard && opts.card) {
    const cardParams: Record<string, unknown> = { ...(opts.card.params ?? {}) };
    if (opts.card.text !== undefined) cardParams.text = opts.card.text;
    if (opts.card.bg !== undefined) cardParams.bg = opts.card.bg;
    if (opts.card.roomTone !== undefined) cardParams.room_tone = opts.card.roomTone;
    if (opts.card.roomToneDb !== undefined) cardParams.room_tone_db = opts.card.roomToneDb;

    const cardId =
      !primaryAsset && opts.mediaNodeId
        ? assertNonEmptyId(opts.mediaNodeId, "mediaNodeId")
        : allocateUniqueNodeId(file, `${prefix}_card`, reserved);
    if (!primaryAsset && opts.mediaNodeId) {
      if (!existingAllowedIds.has(cardId) && file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`).get(cardId)) {
        throw new Error(`Node ID '${cardId}' already exists in this Cutfile`);
      }
      reserved.add(cardId);
    }

    nodes.push({
      id: cardId,
      kind: "card",
      layer: opts.layer ?? 0,
      params: cardParams,
    });
  }

  if (audioAsset) {
    const resolvedAudioOut = audioOut ?? audioIn.add(duration.mul(audioRate));
    if (resolvedAudioOut.lte(audioIn)) {
      throw new RangeError(
        `Computed audioOut (${resolvedAudioOut.toString()}) must be > audioIn (${audioIn.toString()})`
      );
    }
    const audioLayer = opts.audioLayer ?? 1;
    let audioNode: NodeSpec = {
      id: allocateUniqueNodeId(file, `${prefix}_audio`, reserved),
      kind: "media",
      layer: audioLayer,
      asset_id: audioAsset.id,
      in: audioIn.toObject(),
      out: resolvedAudioOut.toObject(),
      rate: audioRate.toObject(),
    };

    if (opts.audioGainDb !== undefined) {
      if (typeof opts.audioGainDb !== "number" || !Number.isFinite(opts.audioGainDb)) {
        throw new RangeError(`audioGainDb must be a finite number, got ${opts.audioGainDb}`);
      }
      audioNode = {
        id: allocateUniqueNodeId(file, `${prefix}_audio_gain`, reserved),
        kind: "op",
        layer: audioLayer,
        op_name: "audio.gain",
        params: { db: opts.audioGainDb },
        inputs: [audioNode],
      };
    }

    const fadeCfg = resolveFadeConfig(opts.fade, opts.fadeIn, opts.fadeOut, duration, true);
    if (fadeCfg) {
      audioNode = {
        id: allocateUniqueNodeId(file, `${prefix}_audio_fade`, reserved),
        kind: "op",
        layer: audioLayer,
        op_name: "audio.fade",
        params: {
          in: fadeCfg.inTime.toTuple(),
          out: fadeCfg.outTime.toTuple(),
        },
        inputs: [audioNode],
      };
    }

    nodes.push(audioNode);
  }

  return { duration, nodes };
}

interface ResolvedPhraseContext {
  match: PhraseMatch;
  event: EventInterval;
  eventId: string;
  mediaNode: NodeSpec;
  localOffset: RationalTime;
}

function resolvePhraseInSpan(
  file: Cutfile,
  spanId: string,
  phrase: string,
  opts: {
    assetId?: string;
    edge?: AnchorEdge;
    offset?: RationalTime;
    eventKind?: string;
    occurrence?: number;
  }
): ResolvedPhraseContext {
  const span = requireSpanRow(file, spanId);
  const take = requireTakeRow(file, spanId, span.active_take_id);
  const takeNodes = loadTakeNodeSpecs(file, spanId, take.id);
  const mediaNodes = collectActiveMediaNodes(takeNodes, opts.assetId);

  if (mediaNodes.length === 0) {
    throw new Error(
      opts.assetId
        ? `Active take '${take.id}' on span '${spanId}' has no media node for asset '${opts.assetId}'`
        : `Active take '${take.id}' on span '${spanId}' has no media nodes to search for phrase "${phrase}"`
    );
  }

  const edge = opts.edge ?? "start";
  const offset = opts.offset ?? RationalTime.ZERO;
  const kind = opts.eventKind ?? "word";

  let fallbackCandidate: ResolvedPhraseContext | null = null;

  for (const mediaNode of mediaNodes) {
    const assetId = mediaNode.asset_id!;
    const mediaIn = mediaNode.in ? RationalTime.from(mediaNode.in) : RationalTime.ZERO;
    const rate = mediaNode.rate ? RationalTime.from(mediaNode.rate) : RationalTime.ONE;
    const mediaOut = mediaNode.out ? RationalTime.from(mediaNode.out) : mediaIn.add(take.duration.mul(rate));

    if (opts.occurrence !== undefined) {
      const match = findPhraseEvents(file, assetId, phrase, { kind, occurrence: opts.occurrence });
      if (!match) continue;
      const ev = edge === "end" ? match.events[match.events.length - 1] : match.events[0];
      const evPoint = edge === "end" ? RationalTime.from(ev.out) : RationalTime.from(ev.in);
      const localOffset = evPoint.sub(mediaIn).div(rate).add(offset);
      return {
        match,
        event: ev,
        eventId: edge === "end" ? match.endEventId : match.startEventId,
        mediaNode,
        localOffset,
      };
    }

    // Auto-select the first occurrence that falls within this active take's trimmed [mediaIn, mediaOut] window
    for (let occ = 0; ; occ++) {
      const match = findPhraseEvents(file, assetId, phrase, { kind, occurrence: occ });
      if (!match) break;
      const ev = edge === "end" ? match.events[match.events.length - 1] : match.events[0];
      const evPoint = edge === "end" ? RationalTime.from(ev.out) : RationalTime.from(ev.in);
      const localOffset = evPoint.sub(mediaIn).div(rate).add(offset);
      const ctx: ResolvedPhraseContext = {
        match,
        event: ev,
        eventId: edge === "end" ? match.endEventId : match.startEventId,
        mediaNode,
        localOffset,
      };
      if (evPoint.gte(mediaIn) && evPoint.lte(mediaOut)) {
        return ctx;
      }
      if (!fallbackCandidate) {
        fallbackCandidate = ctx;
      }
    }
  }

  if (fallbackCandidate) {
    return fallbackCandidate;
  }

  const searchedAssets = [...new Set(mediaNodes.map((m) => m.asset_id))].join(", ");
  throw new Error(
    `Phrase "${phrase}" (kind='${kind}') not found in span '${spanId}' (searched assets: ${searchedAssets})`
  );
}

function computeEventLocalOffsetInSpan(
  file: Cutfile,
  spanId: string,
  event: EventInterval,
  edge: AnchorEdge,
  offset: RationalTime
): RationalTime | null {
  const span = requireSpanRow(file, spanId);
  const takeNodes = loadTakeNodeSpecs(file, spanId, span.active_take_id);
  const mediaNodes = collectActiveMediaNodes(takeNodes, event.asset_id);
  const mediaNode = mediaNodes[0];
  if (!mediaNode || !mediaNode.in) return null;
  const mediaIn = RationalTime.from(mediaNode.in);
  const rate = mediaNode.rate ? RationalTime.from(mediaNode.rate) : RationalTime.ONE;
  const evPoint = edge === "end" ? RationalTime.from(event.out) : RationalTime.from(event.in);
  return evPoint.sub(mediaIn).div(rate).add(offset).max(RationalTime.ZERO);
}

interface ResolvedOverlayAnchors {
  startRefSpanId: string;
  startEventId: string | null;
  startEdge: AnchorEdge;
  startOffset: RationalTime;
  startFallbackOffset: RationalTime | null;
  duration: RationalTime | null;
  endRefSpanId: string | null;
  endEventId: string | null;
  endEdge: AnchorEdge | null;
  endOffset: RationalTime;
}

function resolveOverlayAnchors(
  file: Cutfile,
  opts: OverlayAnchorOptions,
  derivedDuration: RationalTime | null
): ResolvedOverlayAnchors {
  const startRefSpanId = assertNonEmptyId(opts.spanId, "spanId");
  requireSpanRow(file, startRefSpanId);

  if (opts.eventId !== undefined && opts.phrase !== undefined) {
    throw new Error("Specify either 'eventId' or 'phrase' for overlay start anchor, not both");
  }

  const startOffset = opts.offset !== undefined ? toRationalTime(opts.offset, "offset") : RationalTime.ZERO;
  let startEdge: AnchorEdge = opts.edge !== undefined ? assertEdge(opts.edge, "edge") : "start";
  let startEventId: string | null = null;
  let startFallbackOffset: RationalTime | null =
    opts.fallbackOffset !== undefined
      ? assertNonNegativeTime(toRationalTime(opts.fallbackOffset, "fallbackOffset"), "fallbackOffset")
      : null;

  if (opts.phrase !== undefined) {
    const phrase = assertNonEmptyId(opts.phrase, "phrase");
    startEdge = opts.phraseEdge !== undefined ? assertEdge(opts.phraseEdge, "phraseEdge") : startEdge;
    const ctx = resolvePhraseInSpan(file, startRefSpanId, phrase, {
      assetId: opts.phraseAssetId,
      edge: startEdge,
      offset: startOffset,
      eventKind: opts.eventKind,
      occurrence: opts.occurrence,
    });
    startEventId = ctx.eventId;
    if (startFallbackOffset === null) {
      startFallbackOffset = ctx.localOffset.max(RationalTime.ZERO);
    }
  } else if (opts.eventId !== undefined) {
    const eventId = assertNonEmptyId(opts.eventId, "eventId");
    const ev = file.getEvent(eventId);
    if (!ev) {
      throw new Error(`Event '${eventId}' does not exist`);
    }
    startEventId = ev.id;
    if (startFallbackOffset === null) {
      startFallbackOffset = computeEventLocalOffsetInSpan(file, startRefSpanId, ev, startEdge, startOffset) ?? RationalTime.ZERO;
    }
  }

  let duration: RationalTime | null = null;
  let endRefSpanId: string | null = null;
  let endEventId: string | null = null;
  let endEdge: AnchorEdge | null = null;
  const endOffset = opts.endOffset !== undefined ? toRationalTime(opts.endOffset, "endOffset") : RationalTime.ZERO;

  if (opts.duration !== undefined) {
    duration = assertPositiveTime(toRationalTime(opts.duration, "duration"), "duration");
  } else if (opts.endSpanId !== undefined) {
    endRefSpanId = assertNonEmptyId(opts.endSpanId, "endSpanId");
    requireSpanRow(file, endRefSpanId);
    endEdge = opts.endEdge !== undefined ? assertEdge(opts.endEdge, "endEdge") : "end";

    if (opts.endEventId !== undefined && opts.endPhrase !== undefined) {
      throw new Error("Specify either 'endEventId' or 'endPhrase' for overlay end anchor, not both");
    }
    if (opts.endPhrase !== undefined) {
      const ctx = resolvePhraseInSpan(file, endRefSpanId, assertNonEmptyId(opts.endPhrase, "endPhrase"), {
        edge: endEdge,
        offset: endOffset,
        eventKind: opts.eventKind,
      });
      endEventId = ctx.eventId;
    } else if (opts.endEventId !== undefined) {
      const ev = file.getEvent(assertNonEmptyId(opts.endEventId, "endEventId"));
      if (!ev) {
        throw new Error(`End event '${opts.endEventId}' does not exist`);
      }
      endEventId = ev.id;
    }
  } else if (derivedDuration !== null) {
    duration = assertPositiveTime(derivedDuration, "derived overlay duration");
  } else {
    throw new Error("Overlay requires either 'duration' or 'endSpanId' (or a media source with 'out'/asset duration)");
  }

  return {
    startRefSpanId,
    startEventId,
    startEdge,
    startOffset,
    startFallbackOffset,
    duration,
    endRefSpanId,
    endEventId,
    endEdge,
    endOffset,
  };
}

function normalizeVideoTransform(transform: VideoTransformParams): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  if (transform.x !== undefined) {
    if (typeof transform.x !== "number" || !Number.isFinite(transform.x)) {
      throw new RangeError(`transform.x must be a finite number, got ${transform.x}`);
    }
    params.x = transform.x;
  }
  if (transform.y !== undefined) {
    if (typeof transform.y !== "number" || !Number.isFinite(transform.y)) {
      throw new RangeError(`transform.y must be a finite number, got ${transform.y}`);
    }
    params.y = transform.y;
  }
  if (transform.scale !== undefined) {
    if (typeof transform.scale !== "number" || !Number.isFinite(transform.scale) || transform.scale <= 0) {
      throw new RangeError(`transform.scale must be a positive finite number, got ${transform.scale}`);
    }
    params.scale = transform.scale;
  }
  if (transform.opacity !== undefined) {
    if (
      typeof transform.opacity !== "number" ||
      !Number.isFinite(transform.opacity) ||
      transform.opacity < 0 ||
      transform.opacity > 1
    ) {
      throw new RangeError(`transform.opacity must be a finite number in [0, 1], got ${transform.opacity}`);
    }
    params.opacity = transform.opacity;
  }
  if (transform.crop !== undefined) {
    if (Array.isArray(transform.crop)) {
      if (
        transform.crop.length !== 4 ||
        transform.crop.some((n) => typeof n !== "number" || !Number.isFinite(n)) ||
        transform.crop[2] <= 0 ||
        transform.crop[3] <= 0
      ) {
        throw new RangeError("transform.crop tuple must be [x, y, width, height] with width > 0 and height > 0");
      }
      params.crop = {
        x: transform.crop[0],
        y: transform.crop[1],
        width: transform.crop[2],
        height: transform.crop[3],
      };
    } else if (typeof transform.crop === "object" && transform.crop !== null) {
      const { x, y, width, height } = transform.crop;
      if (
        typeof x !== "number" ||
        typeof y !== "number" ||
        typeof width !== "number" ||
        typeof height !== "number" ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0
      ) {
        throw new RangeError("transform.crop must have finite numeric x, y, width > 0, height > 0");
      }
      params.crop = { x, y, width, height };
    } else {
      throw new TypeError("transform.crop must be { x, y, width, height } or [x, y, width, height]");
    }
  }
  return params;
}

/**
 * Create a new span + initial take (video/av media, optional companion audio with automatic
 * click-free `audio.fade`, or placeholder `card`) and insert/append it into a sequence.
 * Automatically derives duration from `(out - in) / rate` when `duration` is omitted.
 */
export function addBeat(file: Cutfile, opts: AddBeatOptions): AddBeatResult {
  const spanId = assertNonEmptyId(opts.spanId, "spanId");
  const takeId = opts.takeId !== undefined ? assertNonEmptyId(opts.takeId, "takeId") : "t1";
  const sequenceId =
    opts.sequenceId !== undefined
      ? assertNonEmptyId(opts.sequenceId, "sequenceId")
      : file.getFilm().root_sequence_id;

  return withTransaction(file, () => {
    requireSequenceExists(file, sequenceId);

    const existing = file.db.prepare(`SELECT 1 FROM spans WHERE id = ?`).get(spanId);
    if (existing) {
      throw new Error(
        `Span '${spanId}' already exists. Use addTake() to add another take or choose a unique spanId.`
      );
    }

    const { duration, nodes } = buildTakeNodesAndDuration(file, spanId, takeId, opts);
    file.putSpan(spanId, takeId, opts.meta ?? {});
    file.putTake(spanId, takeId, duration, nodes, opts.takeMeta ?? {});
    const ord = insertSequenceItemAt(file, sequenceId, "span", spanId, opts.atOrd);

    return {
      spanId,
      takeId,
      sequenceId,
      ord,
      duration: duration.toTuple(),
      nodeIds: collectAllNodeIds(nodes),
    };
  });
}

/**
 * Add a competing take (`t2`, `t3`, ..., auto-numbered if `takeId` is omitted)
 * to an existing span, optionally activating it (`activate: true`).
 */
export function addTake(file: Cutfile, opts: AddTakeOptions): AddTakeResult {
  const spanId = assertNonEmptyId(opts.spanId, "spanId");

  return withTransaction(file, () => {
    requireSpanRow(file, spanId);

    const existingRows = file.db.prepare(`SELECT id FROM takes WHERE span_id = ?`).all(spanId) as { id: string }[];
    const existingIds = new Set(existingRows.map((r) => String(r.id)));

    let takeId: string;
    if (opts.takeId !== undefined) {
      takeId = assertNonEmptyId(opts.takeId, "takeId");
      if (existingIds.has(takeId) && !opts.overwrite) {
        throw new Error(
          `Take '${takeId}' already exists on span '${spanId}' (pass overwrite: true to replace it)`
        );
      }
    } else {
      let maxNum = 0;
      for (const id of existingIds) {
        const m = /^t(\d+)$/.exec(id);
        if (m) {
          const n = Number(m[1]);
          if (n > maxNum) maxNum = n;
        }
      }
      let next = Math.max(1, maxNum + 1);
      while (existingIds.has(`t${next}`)) next++;
      takeId = `t${next}`;
    }

    const allowedNodeIds = new Set<string>();
    if (opts.overwrite && existingIds.has(takeId)) {
      const oldNodes = loadTakeNodeSpecs(file, spanId, takeId);
      for (const nid of collectAllNodeIds(oldNodes)) allowedNodeIds.add(nid);
    }

    const { duration, nodes } = buildTakeNodesAndDuration(file, spanId, takeId, opts, allowedNodeIds);
    file.putTake(spanId, takeId, duration, nodes, opts.meta ?? {});

    const activated = opts.activate === true;
    if (activated) {
      file.setActiveTake(spanId, takeId);
    }

    return {
      spanId,
      takeId,
      activated,
      duration: duration.toTuple(),
      nodeIds: collectAllNodeIds(nodes),
    };
  });
}

/**
 * Non-destructively trim a take's `in`/`out`/`duration` (or relative `trimStart`/`trimEnd`).
 * Either mutates the take in place or clones it into a new take when `asNewTakeId` is provided,
 * automatically updating the take duration and all inner `media` nodes' `[in, out]` in sync.
 */
export function trimTake(file: Cutfile, opts: TrimTakeOptions): TrimTakeResult {
  const spanId = assertNonEmptyId(opts.spanId, "spanId");

  return withTransaction(file, () => {
    const span = requireSpanRow(file, spanId);
    const sourceTakeId = opts.takeId !== undefined ? assertNonEmptyId(opts.takeId, "takeId") : span.active_take_id;
    const take = requireTakeRow(file, spanId, sourceTakeId);

    const hasAbsIn = opts.in !== undefined;
    const hasAbsOut = opts.out !== undefined;
    const hasTrimStart = opts.trimStart !== undefined;
    const hasTrimEnd = opts.trimEnd !== undefined;
    const hasDuration = opts.duration !== undefined;

    if (!hasAbsIn && !hasAbsOut && !hasTrimStart && !hasTrimEnd && !hasDuration) {
      throw new Error(
        `trimTake('${spanId}/${sourceTakeId}') requires at least one of 'in', 'out', 'trimStart', 'trimEnd', or 'duration'`
      );
    }
    if ((hasAbsIn || hasAbsOut) && (hasTrimStart || hasTrimEnd)) {
      throw new Error("Cannot combine absolute 'in'/'out' with relative 'trimStart'/'trimEnd' in the same trimTake call");
    }

    const targetTakeId =
      opts.asNewTakeId !== undefined ? assertNonEmptyId(opts.asNewTakeId, "asNewTakeId") : sourceTakeId;
    const creatingNew = opts.asNewTakeId !== undefined;
    if (creatingNew) {
      const dup = file.db
        .prepare(`SELECT 1 FROM takes WHERE span_id = ? AND id = ?`)
        .get(spanId, targetTakeId);
      if (dup) {
        throw new Error(`Target take '${targetTakeId}' already exists on span '${spanId}'`);
      }
    }

    const origNodes = loadTakeNodeSpecs(file, spanId, sourceTakeId);
    const reserved = new Set<string>();
    const workingNodes = creatingNew
      ? origNodes.map((n) => cloneNodeSpecTreeWithFreshIds(file, n, `${spanId}_${targetTakeId}`, reserved))
      : origNodes;

    const mediaNodes = collectAllMediaNodes(workingNodes, opts.assetId);
    const prevDuration = take.duration;

    let newDuration: RationalTime;
    const mediaUpdates: Array<{ node: NodeSpec; newIn: RationalTime; newOut: RationalTime }> = [];

    if (hasTrimStart || hasTrimEnd) {
      const trimStart = hasTrimStart ? toRationalTime(opts.trimStart!, "trimStart") : RationalTime.ZERO;
      const trimEnd = hasTrimEnd ? toRationalTime(opts.trimEnd!, "trimEnd") : RationalTime.ZERO;
      newDuration = hasDuration
        ? assertPositiveTime(toRationalTime(opts.duration!, "duration"), "duration")
        : assertPositiveTime(prevDuration.sub(trimStart).sub(trimEnd), "trimmed duration");

      for (const m of mediaNodes) {
        const oldIn = m.in ? RationalTime.from(m.in) : RationalTime.ZERO;
        const rate = m.rate ? RationalTime.from(m.rate) : RationalTime.ONE;
        const newIn = assertNonNegativeTime(oldIn.add(trimStart.mul(rate)), `media node '${m.id}' in`);
        const newOut = newIn.add(newDuration.mul(rate));
        if (newOut.lte(newIn)) {
          throw new RangeError(`media node '${m.id}' out (${newOut.toString()}) must be > in (${newIn.toString()})`);
        }
        mediaUpdates.push({ node: m, newIn, newOut });
      }
    } else if (hasAbsIn || hasAbsOut) {
      if (mediaNodes.length === 0) {
        throw new Error(
          `Take '${sourceTakeId}' on span '${spanId}' has no matching media nodes to trim by 'in'/'out'; specify 'duration' instead`
        );
      }

      const primary = mediaNodes[0];
      const primaryRate = primary.rate ? RationalTime.from(primary.rate) : RationalTime.ONE;
      const primaryOldIn = primary.in ? RationalTime.from(primary.in) : RationalTime.ZERO;
      const primaryOldOut = primary.out
        ? RationalTime.from(primary.out)
        : primaryOldIn.add(prevDuration.mul(primaryRate));

      const primaryNewIn = hasAbsIn
        ? assertNonNegativeTime(toRationalTime(opts.in!, "in"), "in")
        : primaryOldIn;

      if (hasDuration) {
        newDuration = assertPositiveTime(toRationalTime(opts.duration!, "duration"), "duration");
        if (hasAbsOut) {
          const explicitOut = toRationalTime(opts.out!, "out");
          if (explicitOut.lte(primaryNewIn)) {
            throw new RangeError(`out (${explicitOut.toString()}) must be > in (${primaryNewIn.toString()})`);
          }
        }
      } else if (hasAbsOut) {
        const primaryNewOut = toRationalTime(opts.out!, "out");
        if (primaryNewOut.lte(primaryNewIn)) {
          throw new RangeError(`out (${primaryNewOut.toString()}) must be > in (${primaryNewIn.toString()})`);
        }
        newDuration = assertPositiveTime(primaryNewOut.sub(primaryNewIn).div(primaryRate), "trimmed duration");
      } else {
        if (primaryOldOut.lte(primaryNewIn)) {
          throw new RangeError(
            `New in (${primaryNewIn.toString()}) must be < existing out (${primaryOldOut.toString()})`
          );
        }
        newDuration = assertPositiveTime(primaryOldOut.sub(primaryNewIn).div(primaryRate), "trimmed duration");
      }

      const deltaTimeline = primaryNewIn.sub(primaryOldIn).div(primaryRate);

      for (let i = 0; i < mediaNodes.length; i++) {
        const m = mediaNodes[i];
        const rate = m.rate ? RationalTime.from(m.rate) : RationalTime.ONE;
        const oldIn = m.in ? RationalTime.from(m.in) : RationalTime.ZERO;
        const mIn =
          i === 0
            ? primaryNewIn
            : assertNonNegativeTime(oldIn.add(deltaTimeline.mul(rate)), `companion media node '${m.id}' in`);
        const mOut =
          i === 0 && hasAbsOut && !hasDuration
            ? toRationalTime(opts.out!, "out")
            : mIn.add(newDuration.mul(rate));
        if (mOut.lte(mIn)) {
          throw new RangeError(`media node '${m.id}' out (${mOut.toString()}) must be > in (${mIn.toString()})`);
        }
        mediaUpdates.push({ node: m, newIn: mIn, newOut: mOut });
      }
    } else {
      // Only `duration` provided
      newDuration = assertPositiveTime(toRationalTime(opts.duration!, "duration"), "duration");
      for (const m of mediaNodes) {
        const oldIn = m.in ? RationalTime.from(m.in) : RationalTime.ZERO;
        const rate = m.rate ? RationalTime.from(m.rate) : RationalTime.ONE;
        const newOut = oldIn.add(newDuration.mul(rate));
        mediaUpdates.push({ node: m, newIn: oldIn, newOut });
      }
    }

    const mergedMeta: MetaObject = opts.meta ? { ...take.meta, ...opts.meta } : take.meta;

    if (creatingNew) {
      for (const u of mediaUpdates) {
        u.node.in = u.newIn.toObject();
        u.node.out = u.newOut.toObject();
      }
      file.putTake(spanId, targetTakeId, newDuration, workingNodes, mergedMeta);
    } else {
      file.db
        .prepare(`UPDATE takes SET duration_num = ?, duration_den = ?, meta = ? WHERE span_id = ? AND id = ?`)
        .run(Number(newDuration.num), Number(newDuration.den), JSON.stringify(mergedMeta), spanId, targetTakeId);

      const updateNodeStmt = file.db.prepare(
        `UPDATE nodes SET in_num = ?, in_den = ?, out_num = ?, out_den = ? WHERE id = ?`
      );
      for (const u of mediaUpdates) {
        updateNodeStmt.run(
          Number(u.newIn.num),
          Number(u.newIn.den),
          Number(u.newOut.num),
          Number(u.newOut.den),
          u.node.id
        );
      }
    }

    const activated = creatingNew ? opts.activate === true : span.active_take_id === targetTakeId;
    if (creatingNew && opts.activate === true) {
      file.setActiveTake(spanId, targetTakeId);
    }

    return {
      spanId,
      takeId: targetTakeId,
      createdNewTake: creatingNew,
      activated,
      previousDuration: prevDuration.toTuple(),
      duration: newDuration.toTuple(),
    };
  });
}

/**
 * Split an existing span at a rational local offset (`at`) or spoken phrase (`phrase`)
 * into two consecutive spans in its sequence, shifting subsequent `sequence_items.ord` values cleanly.
 */
export function splitSpan(file: Cutfile, opts: SplitSpanOptions): SplitSpanResult {
  const spanId = assertNonEmptyId(opts.spanId, "spanId");

  if (opts.at === undefined && opts.phrase === undefined) {
    throw new Error(`splitSpan('${spanId}') requires either 'at' (local offset) or 'phrase'`);
  }
  if (opts.at !== undefined && opts.phrase !== undefined) {
    throw new Error(`splitSpan('${spanId}') accepts either 'at' or 'phrase', not both`);
  }

  return withTransaction(file, () => {
    const span = requireSpanRow(file, spanId);
    const activeTake = requireTakeRow(file, spanId, span.active_take_id);
    const origNodes = loadTakeNodeSpecs(file, spanId, activeTake.id);

    // Locate span inside sequence_items
    let seqItemRow: { sequence_id: string; ord: number } | undefined;
    if (opts.sequenceId !== undefined) {
      const seqId = assertNonEmptyId(opts.sequenceId, "sequenceId");
      requireSequenceExists(file, seqId);
      seqItemRow = file.db
        .prepare(
          `SELECT sequence_id, ord FROM sequence_items WHERE sequence_id = ? AND item_kind = 'span' AND item_id = ? ORDER BY ord ASC LIMIT 1`
        )
        .get(seqId, spanId) as { sequence_id: string; ord: number } | undefined;
    } else {
      seqItemRow = file.db
        .prepare(
          `SELECT sequence_id, ord FROM sequence_items WHERE item_kind = 'span' AND item_id = ? ORDER BY sequence_id ASC, ord ASC LIMIT 1`
        )
        .get(spanId) as { sequence_id: string; ord: number } | undefined;
    }

    if (!seqItemRow) {
      throw new Error(
        opts.sequenceId
          ? `Span '${spanId}' is not present in sequence '${opts.sequenceId}'`
          : `Span '${spanId}' is not present in any sequence`
      );
    }

    const sequenceId = String(seqItemRow.sequence_id);
    const leftOrd = Number(seqItemRow.ord);

    let splitOffset: RationalTime;
    let matchedEventId: string | undefined;

    if (opts.phrase !== undefined) {
      const phrase = assertNonEmptyId(opts.phrase, "phrase");
      const phraseEdge = opts.phraseEdge !== undefined ? assertEdge(opts.phraseEdge, "phraseEdge") : "start";
      const phraseOffset =
        opts.phraseOffset !== undefined ? toRationalTime(opts.phraseOffset, "phraseOffset") : RationalTime.ZERO;

      const ctx = resolvePhraseInSpan(file, spanId, phrase, {
        assetId: opts.assetId,
        edge: phraseEdge,
        offset: phraseOffset,
        eventKind: opts.eventKind,
        occurrence: opts.occurrence,
      });
      splitOffset = ctx.localOffset;
      matchedEventId = ctx.eventId;
    } else {
      splitOffset = toRationalTime(opts.at!, "at");
    }

    if (splitOffset.lte(RationalTime.ZERO) || splitOffset.gte(activeTake.duration)) {
      throw new RangeError(
        `Split offset ${splitOffset.toString()} (${splitOffset.toSeconds().toFixed(3)}s) must lie strictly inside span '${spanId}' duration (0, ${activeTake.duration.toString()} = ${activeTake.duration.toSeconds().toFixed(3)}s)`
      );
    }

    // Choose rightSpanId
    let rightSpanId: string;
    if (opts.rightSpanId !== undefined) {
      rightSpanId = assertNonEmptyId(opts.rightSpanId, "rightSpanId");
      if (file.db.prepare(`SELECT 1 FROM spans WHERE id = ?`).get(rightSpanId)) {
        throw new Error(`rightSpanId '${rightSpanId}' already exists`);
      }
    } else {
      let candidate = `${spanId}_b`;
      let idx = 2;
      while (file.db.prepare(`SELECT 1 FROM spans WHERE id = ?`).get(candidate)) {
        candidate = `${spanId}_b${idx++}`;
      }
      rightSpanId = candidate;
    }

    const leftDuration = splitOffset;
    const rightDuration = activeTake.duration.sub(splitOffset);

    // 1. Update left span + active take in place (preserving node IDs and locks)
    if (opts.metaLeft) {
      const leftMeta = { ...span.meta, ...opts.metaLeft };
      file.db.prepare(`UPDATE spans SET meta = ? WHERE id = ?`).run(JSON.stringify(leftMeta), spanId);
    }
    file.db
      .prepare(`UPDATE takes SET duration_num = ?, duration_den = ? WHERE span_id = ? AND id = ?`)
      .run(Number(leftDuration.num), Number(leftDuration.den), spanId, activeTake.id);

    const leftMediaNodes = collectAllMediaNodes(origNodes);
    const updateMediaOutStmt = file.db.prepare(`UPDATE nodes SET out_num = ?, out_den = ? WHERE id = ?`);
    for (const m of leftMediaNodes) {
      const mIn = m.in ? RationalTime.from(m.in) : RationalTime.ZERO;
      const rate = m.rate ? RationalTime.from(m.rate) : RationalTime.ONE;
      const newOut = mIn.add(leftDuration.mul(rate));
      updateMediaOutStmt.run(Number(newOut.num), Number(newOut.den), m.id);
    }

    // 2. Create right span + cloned active take shifted by splitOffset
    const reserved = new Set<string>();
    const rightNodes = origNodes.map((n) =>
      cloneNodeSpecTreeWithFreshIds(file, n, `${rightSpanId}_${activeTake.id}`, reserved)
    );
    const rightMediaNodes = collectAllMediaNodes(rightNodes);
    for (const m of rightMediaNodes) {
      const oldIn = m.in ? RationalTime.from(m.in) : RationalTime.ZERO;
      const rate = m.rate ? RationalTime.from(m.rate) : RationalTime.ONE;
      const newIn = oldIn.add(splitOffset.mul(rate));
      const newOut = newIn.add(rightDuration.mul(rate));
      m.in = newIn.toObject();
      m.out = newOut.toObject();
    }

    const rightMeta: MetaObject = opts.metaRight ? { ...span.meta, ...opts.metaRight } : { ...span.meta };
    file.putSpan(rightSpanId, activeTake.id, rightMeta);
    file.putTake(rightSpanId, activeTake.id, rightDuration, rightNodes, { ...activeTake.meta });

    // 3. Insert rightSpanId right after spanId in sequence_items
    const rightOrd = insertSequenceItemAt(file, sequenceId, "span", rightSpanId, leftOrd + 1);

    // 4. Re-anchor overlays seamlessly when events moved into rightSpanId or end_ref_span_id targeted spanId end
    if (opts.reanchorOverlays !== false) {
      const overlays = file.db
        .prepare(`SELECT * FROM overlays WHERE start_ref_span_id = ? OR end_ref_span_id = ?`)
        .all(spanId, spanId) as Record<string, unknown>[];

      const origActiveMedia = collectActiveMediaNodes(origNodes);
      const findMediaWindow = (assetId: string) => {
        const m = origActiveMedia.find((n) => n.asset_id === assetId && n.in != null);
        if (!m || !m.in) return null;
        const mIn = RationalTime.from(m.in);
        const rate = m.rate ? RationalTime.from(m.rate) : RationalTime.ONE;
        const splitMediaPt = mIn.add(splitOffset.mul(rate));
        return { mIn, rate, splitMediaPt };
      };

      for (const ov of overlays) {
        const ovId = String(ov.id);
        if (String(ov.start_ref_span_id) === spanId && ov.start_event_id) {
          const ev = file.getEvent(String(ov.start_event_id));
          if (ev) {
            const win = findMediaWindow(ev.asset_id);
            if (win) {
              const evPt =
                String(ov.start_edge ?? "start") === "end"
                  ? RationalTime.from(ev.out)
                  : RationalTime.from(ev.in);
              if (evPt.gte(win.splitMediaPt)) {
                // Re-anchor start to rightSpanId and adjust start_fallback_offset relative to rightSpanId
                let fbNum: number | null = ov.start_fallback_num != null ? Number(ov.start_fallback_num) : null;
                let fbDen: number | null = ov.start_fallback_den != null ? Number(ov.start_fallback_den) : null;
                if (fbNum !== null && fbDen !== null) {
                  const newFb = new RationalTime(fbNum, fbDen).sub(splitOffset).max(RationalTime.ZERO);
                  fbNum = Number(newFb.num);
                  fbDen = Number(newFb.den);
                }
                file.db
                  .prepare(
                    `UPDATE overlays SET start_ref_span_id = ?, start_fallback_num = ?, start_fallback_den = ? WHERE id = ?`
                  )
                  .run(rightSpanId, fbNum, fbDen, ovId);
              }
            }
          }
        }

        if (String(ov.end_ref_span_id ?? "") === spanId) {
          if (ov.end_event_id) {
            const ev = file.getEvent(String(ov.end_event_id));
            if (ev) {
              const win = findMediaWindow(ev.asset_id);
              if (win) {
                const evPt =
                  String(ov.end_edge ?? "end") === "end"
                    ? RationalTime.from(ev.out)
                    : RationalTime.from(ev.in);
                if (evPt.gte(win.splitMediaPt)) {
                  file.db.prepare(`UPDATE overlays SET end_ref_span_id = ? WHERE id = ?`).run(rightSpanId, ovId);
                }
              }
            }
          } else if (String(ov.end_edge ?? "end") === "end") {
            file.db.prepare(`UPDATE overlays SET end_ref_span_id = ? WHERE id = ?`).run(rightSpanId, ovId);
          }
        }
      }
    }

    return {
      leftSpanId: spanId,
      rightSpanId,
      sequenceId,
      leftOrd,
      rightOrd,
      splitOffset: splitOffset.toTuple(),
      leftDuration: leftDuration.toTuple(),
      rightDuration: rightDuration.toTuple(),
      ...(matchedEventId ? { matchedEventId } : {}),
    };
  });
}

/**
 * Attach a B-roll `media` (video/av/image) overlay anchored to a span edge or spoken phrase
 * (auto-resolving `phrase` via `findPhraseEvents` + setting `start_fallback_offset` automatically),
 * with optional `transform` (`x`, `y`, `scale`, `opacity`, `crop`) wrapped in a `video.transform` op node.
 */
export function addBrollOverlay(file: Cutfile, opts: AddBrollOverlayOptions): AddOverlayResult {
  const overlayId = assertNonEmptyId(opts.overlayId, "overlayId");
  const assetId = assertNonEmptyId(opts.assetId, "assetId");
  const layer = opts.layer ?? 10;

  return withTransaction(file, () => {
    if (!opts.overwrite && file.db.prepare(`SELECT 1 FROM overlays WHERE id = ?`).get(overlayId)) {
      throw new Error(`Overlay '${overlayId}' already exists (pass overwrite: true to replace it)`);
    }

    const asset = requireAsset(file, assetId, ["video", "av", "image"]);
    const mediaIn = opts.in !== undefined ? assertNonNegativeTime(toRationalTime(opts.in, "in"), "in") : RationalTime.ZERO;
    const rate = opts.rate !== undefined ? assertPositiveTime(toRationalTime(opts.rate, "rate"), "rate") : RationalTime.ONE;
    const explicitOut = opts.out !== undefined ? toRationalTime(opts.out, "out") : null;
    if (explicitOut && explicitOut.lte(mediaIn)) {
      throw new RangeError(`out (${explicitOut.toString()}) must be > in (${mediaIn.toString()})`);
    }

    let derivedDuration: RationalTime | null = null;
    if (explicitOut) {
      derivedDuration = explicitOut.sub(mediaIn).div(rate);
    } else if (asset.duration) {
      const aDur = toRationalTime(asset.duration, "asset.duration");
      if (aDur.gt(mediaIn)) {
        derivedDuration = aDur.sub(mediaIn).div(rate);
      }
    }

    const anchors = resolveOverlayAnchors(file, opts, derivedDuration);
    const mediaOut =
      explicitOut ??
      (anchors.duration ? mediaIn.add(anchors.duration.mul(rate)) : null);

    // If overwriting an existing overlay, free its old node IDs before allocating new ones
    if (opts.overwrite) {
      file.db.prepare(`DELETE FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ?`).run(overlayId);
    }

    const reserved = new Set<string>();
    const transformParams = opts.transform ? normalizeVideoTransform(opts.transform) : null;
    const hasTransform = transformParams !== null && Object.keys(transformParams).length > 0;

    let rootNode: NodeSpec;
    if (hasTransform) {
      const transformNodeId = opts.nodeId
        ? assertNonEmptyId(opts.nodeId, "nodeId")
        : allocateUniqueNodeId(file, `ov_${overlayId}_transform`, reserved);
      if (opts.nodeId) {
        if (file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`).get(transformNodeId)) {
          throw new Error(`Node ID '${transformNodeId}' already exists in this Cutfile`);
        }
        reserved.add(transformNodeId);
      }
      const mediaNodeId = allocateUniqueNodeId(file, `ov_${overlayId}_media`, reserved);
      const mediaNode: NodeSpec = {
        id: mediaNodeId,
        kind: "media",
        layer,
        asset_id: asset.id,
        in: mediaIn.toObject(),
        out: mediaOut ? mediaOut.toObject() : null,
        rate: rate.toObject(),
      };
      rootNode = {
        id: transformNodeId,
        kind: "op",
        layer,
        op_name: "video.transform",
        params: transformParams!,
        inputs: [mediaNode],
      };
    } else {
      const mediaNodeId = opts.nodeId
        ? assertNonEmptyId(opts.nodeId, "nodeId")
        : allocateUniqueNodeId(file, `ov_${overlayId}_media`, reserved);
      if (opts.nodeId) {
        if (file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`).get(mediaNodeId)) {
          throw new Error(`Node ID '${mediaNodeId}' already exists in this Cutfile`);
        }
        reserved.add(mediaNodeId);
      }
      rootNode = {
        id: mediaNodeId,
        kind: "media",
        layer,
        asset_id: asset.id,
        in: mediaIn.toObject(),
        out: mediaOut ? mediaOut.toObject() : null,
        rate: rate.toObject(),
      };
    }

    const overlaySpec: OverlaySpec = {
      id: overlayId,
      layer,
      start_ref_span_id: anchors.startRefSpanId,
      start_event_id: anchors.startEventId,
      start_edge: anchors.startEdge,
      start_offset: anchors.startOffset.toObject(),
      start_fallback_offset: anchors.startFallbackOffset ? anchors.startFallbackOffset.toObject() : null,
      duration: anchors.duration ? anchors.duration.toObject() : null,
      end_ref_span_id: anchors.endRefSpanId,
      end_event_id: anchors.endEventId,
      end_edge: anchors.endEdge,
      end_offset: anchors.endOffset.toObject(),
      node: rootNode,
      meta: opts.meta ?? {},
    };

    file.putOverlay(overlaySpec);

    return {
      overlayId,
      nodeId: rootNode.id,
      layer,
      startRefSpanId: anchors.startRefSpanId,
      startEventId: anchors.startEventId,
      startFallbackOffset: anchors.startFallbackOffset ? anchors.startFallbackOffset.toTuple() : null,
      duration: anchors.duration ? anchors.duration.toTuple() : null,
    };
  });
}

/**
 * Embed HTML into `blobs`, register a `code` asset, and anchor a deterministic HTML/Canvas
 * overlay to a span edge or spoken phrase (`phrase` + automatic `start_fallback_offset`).
 * Validates that `window.renderFrame` is present unless `skipValidation: true`.
 */
export function addCodeOverlay(file: Cutfile, opts: AddCodeOverlayOptions): AddCodeOverlayResult {
  const overlayId = assertNonEmptyId(opts.overlayId, "overlayId");
  const layer = opts.layer ?? 20;

  if (opts.html === undefined && opts.assetId === undefined) {
    throw new Error(`addCodeOverlay('${overlayId}') requires either 'html' or an existing 'assetId'`);
  }

  return withTransaction(file, () => {
    if (!opts.overwrite && file.db.prepare(`SELECT 1 FROM overlays WHERE id = ?`).get(overlayId)) {
      throw new Error(`Overlay '${overlayId}' already exists (pass overwrite: true to replace it)`);
    }

    let assetId: string;
    let blobSha256: string | null = null;

    if (opts.html !== undefined) {
      if (typeof opts.html !== "string" || opts.html.trim().length === 0) {
        throw new TypeError(`addCodeOverlay('${overlayId}'): 'html' must be a non-empty string`);
      }
      if (!opts.skipValidation && !RENDER_FRAME_RE.test(opts.html)) {
        throw new Error(
          `Code overlay '${overlayId}' HTML must define window.renderFrame(t, duration, params) for deterministic frame evaluation (pass skipValidation: true to bypass)`
        );
      }
      assetId = opts.assetId !== undefined ? assertNonEmptyId(opts.assetId, "assetId") : `code_${overlayId}`;
      blobSha256 = file.putBlob(opts.html, "text/html; charset=utf-8");
      file.putAsset({
        id: assetId,
        kind: "code",
        blob_sha256: blobSha256,
        sha256: blobSha256,
        engine: opts.engine ?? "html_canvas",
        meta: opts.assetMeta ?? {},
      });
    } else {
      assetId = assertNonEmptyId(opts.assetId, "assetId");
      const asset = requireAsset(file, assetId, ["code"]);
      blobSha256 = asset.blob_sha256 ?? null;
      if (!opts.skipValidation && blobSha256) {
        const blob = file.getBlob(blobSha256);
        if (blob) {
          const text = Buffer.from(blob.data).toString("utf8");
          if (!RENDER_FRAME_RE.test(text)) {
            throw new Error(
              `Code asset '${assetId}' HTML must define window.renderFrame(t, duration, params) (pass skipValidation: true to bypass)`
            );
          }
        }
      }
    }

    const anchors = resolveOverlayAnchors(file, opts, null);

    if (opts.overwrite) {
      file.db.prepare(`DELETE FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ?`).run(overlayId);
    }

    const reserved = new Set<string>();
    const nodeId = opts.nodeId
      ? assertNonEmptyId(opts.nodeId, "nodeId")
      : allocateUniqueNodeId(file, `ov_${overlayId}_code`, reserved);
    if (opts.nodeId && file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`).get(nodeId)) {
      throw new Error(`Node ID '${nodeId}' already exists in this Cutfile`);
    }

    const codeNode: NodeSpec = {
      id: nodeId,
      kind: "code",
      layer,
      asset_id: assetId,
      params: opts.params ?? {},
    };

    const overlaySpec: OverlaySpec = {
      id: overlayId,
      layer,
      start_ref_span_id: anchors.startRefSpanId,
      start_event_id: anchors.startEventId,
      start_edge: anchors.startEdge,
      start_offset: anchors.startOffset.toObject(),
      start_fallback_offset: anchors.startFallbackOffset ? anchors.startFallbackOffset.toObject() : null,
      duration: anchors.duration ? anchors.duration.toObject() : null,
      end_ref_span_id: anchors.endRefSpanId,
      end_event_id: anchors.endEventId,
      end_edge: anchors.endEdge,
      end_offset: anchors.endOffset.toObject(),
      node: codeNode,
      meta: opts.meta ?? {},
    };

    file.putOverlay(overlaySpec);

    return {
      overlayId,
      assetId,
      blobSha256,
      nodeId,
      layer,
      startRefSpanId: anchors.startRefSpanId,
      startEventId: anchors.startEventId,
      startFallbackOffset: anchors.startFallbackOffset ? anchors.startFallbackOffset.toTuple() : null,
      duration: anchors.duration ? anchors.duration.toTuple() : null,
    };
  });
}

/**
 * Attach an audio music-bed overlay spanning `[startSpanId .. endSpanId]` (or explicit `duration`),
 * wrapped in `audio.fade` + optional `audio.mix_under_dialogue` ducking (`duck: true`, `baseDb`, `duckDb`).
 */
export function addMusicBed(file: Cutfile, opts: AddMusicBedOptions): AddMusicBedResult {
  const overlayId = assertNonEmptyId(opts.overlayId, "overlayId");
  const assetId = assertNonEmptyId(opts.assetId, "assetId");
  const startSpanId = assertNonEmptyId(opts.startSpanId, "startSpanId");
  const layer = opts.layer ?? 5;

  return withTransaction(file, () => {
    if (!opts.overwrite && file.db.prepare(`SELECT 1 FROM overlays WHERE id = ?`).get(overlayId)) {
      throw new Error(`Overlay '${overlayId}' already exists (pass overwrite: true to replace it)`);
    }

    requireAsset(file, assetId, ["audio", "av"]);
    requireSpanRow(file, startSpanId);

    const startEdge = opts.startEdge !== undefined ? assertEdge(opts.startEdge, "startEdge") : "start";
    const startOffset = opts.startOffset !== undefined ? toRationalTime(opts.startOffset, "startOffset") : RationalTime.ZERO;

    let duration: RationalTime | null = null;
    let endRefSpanId: string | null = null;
    let endEdge: AnchorEdge | null = null;
    const endOffset = opts.endOffset !== undefined ? toRationalTime(opts.endOffset, "endOffset") : RationalTime.ZERO;

    if (opts.duration !== undefined) {
      duration = assertPositiveTime(toRationalTime(opts.duration, "duration"), "duration");
    } else {
      endRefSpanId = opts.endSpanId !== undefined ? assertNonEmptyId(opts.endSpanId, "endSpanId") : startSpanId;
      requireSpanRow(file, endRefSpanId);
      endEdge = opts.endEdge !== undefined ? assertEdge(opts.endEdge, "endEdge") : "end";
    }

    const mediaIn = opts.in !== undefined ? assertNonNegativeTime(toRationalTime(opts.in, "in"), "in") : RationalTime.ZERO;
    const mediaOut = opts.out !== undefined ? toRationalTime(opts.out, "out") : null;
    if (mediaOut && mediaOut.lte(mediaIn)) {
      throw new RangeError(`out (${mediaOut.toString()}) must be > in (${mediaIn.toString()})`);
    }
    const rate = opts.rate !== undefined ? assertPositiveTime(toRationalTime(opts.rate, "rate"), "rate") : RationalTime.ONE;
    const fadeIn =
      opts.fadeIn !== undefined
        ? assertNonNegativeTime(toRationalTime(opts.fadeIn, "fadeIn"), "fadeIn")
        : DEFAULT_MUSIC_FADE_IN;
    const fadeOut =
      opts.fadeOut !== undefined
        ? assertNonNegativeTime(toRationalTime(opts.fadeOut, "fadeOut"), "fadeOut")
        : DEFAULT_MUSIC_FADE_OUT;

    const duck = opts.duck === true || (opts.duck !== false && (opts.baseDb !== undefined || opts.duckDb !== undefined));
    if (opts.baseDb !== undefined && (typeof opts.baseDb !== "number" || !Number.isFinite(opts.baseDb))) {
      throw new RangeError(`baseDb must be a finite number, got ${opts.baseDb}`);
    }
    if (opts.duckDb !== undefined && (typeof opts.duckDb !== "number" || !Number.isFinite(opts.duckDb))) {
      throw new RangeError(`duckDb must be a finite number, got ${opts.duckDb}`);
    }
    if (opts.gainDb !== undefined && (typeof opts.gainDb !== "number" || !Number.isFinite(opts.gainDb))) {
      throw new RangeError(`gainDb must be a finite number, got ${opts.gainDb}`);
    }

    if (opts.overwrite) {
      file.db.prepare(`DELETE FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ?`).run(overlayId);
    }

    const reserved = new Set<string>();
    const mediaNode: NodeSpec = {
      id: allocateUniqueNodeId(file, `ov_${overlayId}_media`, reserved),
      kind: "media",
      layer,
      asset_id: assetId,
      in: mediaIn.toObject(),
      out: mediaOut ? mediaOut.toObject() : null,
      rate: rate.toObject(),
    };

    let current: NodeSpec = mediaNode;

    if (opts.gainDb !== undefined) {
      current = {
        id: allocateUniqueNodeId(file, `ov_${overlayId}_gain`, reserved),
        kind: "op",
        layer,
        op_name: "audio.gain",
        params: { db: opts.gainDb },
        inputs: [current],
      };
    }

    const fadeNodeId =
      !duck && opts.nodeId
        ? assertNonEmptyId(opts.nodeId, "nodeId")
        : allocateUniqueNodeId(file, `ov_${overlayId}_fade`, reserved);
    if (!duck && opts.nodeId) {
      if (file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`).get(fadeNodeId)) {
        throw new Error(`Node ID '${fadeNodeId}' already exists in this Cutfile`);
      }
      reserved.add(fadeNodeId);
    }

    current = {
      id: fadeNodeId,
      kind: "op",
      layer,
      op_name: "audio.fade",
      params: {
        in: fadeIn.toTuple(),
        out: fadeOut.toTuple(),
      },
      inputs: [current],
    };

    if (duck) {
      const duckNodeId = opts.nodeId
        ? assertNonEmptyId(opts.nodeId, "nodeId")
        : allocateUniqueNodeId(file, `ov_${overlayId}_duck`, reserved);
      if (opts.nodeId) {
        if (file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`).get(duckNodeId)) {
          throw new Error(`Node ID '${duckNodeId}' already exists in this Cutfile`);
        }
        reserved.add(duckNodeId);
      }
      current = {
        id: duckNodeId,
        kind: "op",
        layer,
        op_name: "audio.mix_under_dialogue",
        params: {
          base_db: opts.baseDb ?? -10,
          duck_db: opts.duckDb ?? -20,
        },
        inputs: [current],
      };
    }

    const overlaySpec: OverlaySpec = {
      id: overlayId,
      layer,
      start_ref_span_id: startSpanId,
      start_edge: startEdge,
      start_offset: startOffset.toObject(),
      duration: duration ? duration.toObject() : null,
      end_ref_span_id: endRefSpanId,
      end_edge: endEdge,
      end_offset: endOffset.toObject(),
      node: current,
      meta: opts.meta ?? {},
    };

    file.putOverlay(overlaySpec);

    return {
      overlayId,
      nodeId: current.id,
      layer,
      startRefSpanId: startSpanId,
      endRefSpanId,
      ducked: duck,
    };
  });
}

/**
 * Wrap multiple competing nodes (e.g. LUT grades, camera angles, graphics, mixes) into a
 * universal `choice` node attached to either a span take (`spanId`, optional `takeId`) or an `overlayId`.
 */
export function addChoiceStack(file: Cutfile, opts: AddChoiceStackOptions): AddChoiceStackResult {
  const choiceNodeId = assertNonEmptyId(opts.choiceNodeId, "choiceNodeId");

  if (!Array.isArray(opts.choices) || opts.choices.length === 0) {
    throw new Error(`addChoiceStack('${choiceNodeId}') requires a non-empty 'choices' array`);
  }

  const hasSpanTarget = opts.spanId !== undefined;
  const hasOverlayTarget = opts.overlayId !== undefined;
  if (hasSpanTarget === hasOverlayTarget) {
    throw new Error(
      `addChoiceStack('${choiceNodeId}') must target either 'spanId' (take) OR 'overlayId' (overlay), not both or neither`
    );
  }

  const choiceIds = opts.choices.map((c, idx) => assertNonEmptyId(c.id, `choices[${idx}].id`));
  const activeId = opts.activeId !== undefined ? assertNonEmptyId(opts.activeId, "activeId") : choiceIds[0];
  if (!choiceIds.includes(activeId)) {
    throw new Error(
      `activeId '${activeId}' is not one of the choice IDs [${choiceIds.join(", ")}] on choice node '${choiceNodeId}'`
    );
  }

  return withTransaction(file, () => {
    if (hasOverlayTarget) {
      const overlayId = assertNonEmptyId(opts.overlayId, "overlayId");
      const ovRow = file.db.prepare(`SELECT * FROM overlays WHERE id = ?`).get(overlayId) as
        | Record<string, unknown>
        | undefined;
      if (!ovRow) {
        throw new Error(`Overlay '${overlayId}' does not exist`);
      }

      const existingOverlayNodes = file.db
        .prepare(`SELECT * FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ? ORDER BY ord ASC`)
        .all(overlayId) as Record<string, unknown>[];
      const existingAllowedIds = new Set<string>();
      for (const r of existingOverlayNodes) {
        for (const nid of collectAllNodeIds([loadNodeSpecTreeFromRow(file, r)])) {
          existingAllowedIds.add(nid);
        }
      }

      const choiceLayer = opts.layer ?? Number(ovRow.layer ?? 10);
      const choiceNode: NodeSpec = {
        id: choiceNodeId,
        kind: "choice",
        layer: choiceLayer,
        params: {
          active: activeId,
          ...(opts.label !== undefined ? { label: opts.label } : {}),
        },
        inputs: opts.choices,
        meta: opts.meta ?? {},
      };

      validateNodeSpecs(file, [choiceNode], existingAllowedIds);

      // Re-write overlay preserving all anchor fields while replacing root node with choiceNode
      const overlaySpec: OverlaySpec = {
        id: overlayId,
        layer: Number(ovRow.layer ?? 10),
        start_ref_span_id: String(ovRow.start_ref_span_id),
        start_event_id: (ovRow.start_event_id as string | null) ?? null,
        start_edge: (ovRow.start_edge as AnchorEdge) ?? "start",
        start_offset: { num: Number(ovRow.start_offset_num ?? 0), den: Number(ovRow.start_offset_den ?? 1) },
        start_fallback_offset:
          ovRow.start_fallback_num != null && ovRow.start_fallback_den != null
            ? { num: Number(ovRow.start_fallback_num), den: Number(ovRow.start_fallback_den) }
            : null,
        duration:
          ovRow.duration_num != null && ovRow.duration_den != null
            ? { num: Number(ovRow.duration_num), den: Number(ovRow.duration_den) }
            : null,
        end_ref_span_id: (ovRow.end_ref_span_id as string | null) ?? null,
        end_event_id: (ovRow.end_event_id as string | null) ?? null,
        end_edge: (ovRow.end_edge as AnchorEdge | null) ?? null,
        end_offset: { num: Number(ovRow.end_offset_num ?? 0), den: Number(ovRow.end_offset_den ?? 1) },
        node: choiceNode,
        meta: parseJson<MetaObject>(ovRow.meta, {}),
      };
      file.putOverlay(overlaySpec);

      return {
        choiceNodeId,
        activeTakeId: activeId,
        choiceIds,
        targetKind: "overlay",
        targetId: overlayId,
      };
    }

    // Target is a span take
    const spanId = assertNonEmptyId(opts.spanId, "spanId");
    const span = requireSpanRow(file, spanId);
    const takeId = opts.takeId !== undefined ? assertNonEmptyId(opts.takeId, "takeId") : span.active_take_id;
    const take = requireTakeRow(file, spanId, takeId);
    const mode = opts.mode ?? "replace";
    if (mode !== "replace" && mode !== "append") {
      throw new TypeError(`mode must be 'replace' or 'append', got ${JSON.stringify(mode)}`);
    }

    const existingNodes = loadTakeNodeSpecs(file, spanId, takeId);
    const existingAllowedIds = new Set<string>(mode === "replace" ? collectAllNodeIds(existingNodes) : []);

    const choiceNode: NodeSpec = {
      id: choiceNodeId,
      kind: "choice",
      layer: opts.layer ?? 0,
      params: {
        active: activeId,
        ...(opts.label !== undefined ? { label: opts.label } : {}),
      },
      inputs: opts.choices,
      meta: opts.meta ?? {},
    };

    const nextNodes = mode === "replace" ? [choiceNode] : [...existingNodes, choiceNode];
    const allAllowed = new Set<string>(collectAllNodeIds(existingNodes));
    validateNodeSpecs(file, mode === "replace" ? [choiceNode] : nextNodes, mode === "replace" ? existingAllowedIds : allAllowed);

    file.putTake(spanId, takeId, take.duration, nextNodes, take.meta);

    return {
      choiceNodeId,
      activeTakeId: activeId,
      choiceIds,
      targetKind: "take",
      targetId: `${spanId}/${takeId}`,
    };
  });
}

/**
 * Set a rational playback `rate` on a take's media nodes and optionally adjust the take's
 * duration proportionally (`adjustDuration: true` by default) to keep source `[in, out]` intact.
 */
export function setRetime(file: Cutfile, opts: SetRetimeOptions): SetRetimeResult {
  const spanId = assertNonEmptyId(opts.spanId, "spanId");
  const newRate = assertPositiveTime(toRationalTime(opts.rate, "rate"), "rate");
  const adjustDuration = opts.adjustDuration !== false;

  return withTransaction(file, () => {
    const span = requireSpanRow(file, spanId);
    const takeId = opts.takeId !== undefined ? assertNonEmptyId(opts.takeId, "takeId") : span.active_take_id;
    const take = requireTakeRow(file, spanId, takeId);
    const nodes = loadTakeNodeSpecs(file, spanId, takeId);
    const mediaNodes = collectAllMediaNodes(nodes, opts.assetId);

    if (mediaNodes.length === 0) {
      throw new Error(
        opts.assetId
          ? `Take '${takeId}' on span '${spanId}' has no media nodes for asset '${opts.assetId}'`
          : `Take '${takeId}' on span '${spanId}' has no media nodes to retime`
      );
    }

    const prevDuration = take.duration;
    let newDuration = prevDuration;

    if (adjustDuration) {
      const primary = mediaNodes[0];
      const oldRate = primary.rate ? RationalTime.from(primary.rate) : RationalTime.ONE;
      if (primary.in && primary.out) {
        const srcSpan = RationalTime.from(primary.out).sub(RationalTime.from(primary.in));
        newDuration = assertPositiveTime(srcSpan.div(newRate), "retimed duration");
      } else {
        newDuration = assertPositiveTime(prevDuration.mul(oldRate).div(newRate), "retimed duration");
      }

      file.db
        .prepare(`UPDATE takes SET duration_num = ?, duration_den = ? WHERE span_id = ? AND id = ?`)
        .run(Number(newDuration.num), Number(newDuration.den), spanId, takeId);

      const updateRateStmt = file.db.prepare(`UPDATE nodes SET rate_num = ?, rate_den = ? WHERE id = ?`);
      for (const m of mediaNodes) {
        updateRateStmt.run(Number(newRate.num), Number(newRate.den), m.id);
      }
    } else {
      // Keep take duration fixed, adjust media node `out = in + duration * newRate`
      const updateRateOutStmt = file.db.prepare(
        `UPDATE nodes SET rate_num = ?, rate_den = ?, out_num = ?, out_den = ? WHERE id = ?`
      );
      for (const m of mediaNodes) {
        const mIn = m.in ? RationalTime.from(m.in) : RationalTime.ZERO;
        const mOut = mIn.add(prevDuration.mul(newRate));
        updateRateOutStmt.run(Number(newRate.num), Number(newRate.den), Number(mOut.num), Number(mOut.den), m.id);
      }
    }

    return {
      spanId,
      takeId,
      rate: newRate.toTuple(),
      previousDuration: prevDuration.toTuple(),
      duration: newDuration.toTuple(),
      updatedNodeIds: mediaNodes.map((m) => m.id),
    };
  });
}

/**
 * Create or extend a seam `branch_point` with one or more competing branch arms and sequences,
 * optionally inserting the branch point into a parent sequence.
 */
export function addBranch(file: Cutfile, opts: AddBranchOptions): AddBranchResult {
  const branchPointId = assertNonEmptyId(opts.branchPointId, "branchPointId");
  const arms: BranchArmSpec[] = [];

  if (opts.arms && opts.arms.length > 0) {
    for (let i = 0; i < opts.arms.length; i++) {
      const a = opts.arms[i];
      arms.push({
        branchId: assertNonEmptyId(a.branchId, `arms[${i}].branchId`),
        sequenceId: assertNonEmptyId(a.sequenceId, `arms[${i}].sequenceId`),
        meta: a.meta,
        sequenceMeta: a.sequenceMeta,
      });
    }
  }
  if (opts.branchId !== undefined || opts.sequenceId !== undefined) {
    arms.push({
      branchId: assertNonEmptyId(opts.branchId, "branchId"),
      sequenceId: assertNonEmptyId(opts.sequenceId, "sequenceId"),
      meta: opts.branchMeta,
      sequenceMeta: opts.sequenceMeta,
    });
  }

  if (arms.length === 0) {
    throw new Error(`addBranch('${branchPointId}') requires either 'branchId'+'sequenceId' or a non-empty 'arms' array`);
  }

  return withTransaction(file, () => {
    const existingBp = file.db
      .prepare(`SELECT id, active_branch_id, meta FROM branch_points WHERE id = ?`)
      .get(branchPointId) as { id: string; active_branch_id: string; meta: string } | undefined;

    const desiredActive =
      opts.activeBranchId !== undefined
        ? assertNonEmptyId(opts.activeBranchId, "activeBranchId")
        : opts.active === true || !existingBp
          ? arms[0].branchId
          : String(existingBp.active_branch_id);

    if (!existingBp) {
      file.putBranchPoint(branchPointId, desiredActive, opts.branchPointMeta ?? {});
    } else if (opts.branchPointMeta) {
      const merged = { ...parseJson<MetaObject>(existingBp.meta, {}), ...opts.branchPointMeta };
      file.db
        .prepare(`UPDATE branch_points SET meta = ? WHERE id = ?`)
        .run(JSON.stringify(merged), branchPointId);
    }

    for (const arm of arms) {
      const seqExists = file.db.prepare(`SELECT 1 FROM sequences WHERE id = ?`).get(arm.sequenceId);
      if (!seqExists) {
        file.putSequence(arm.sequenceId, arm.sequenceMeta ?? {});
      } else if (arm.sequenceMeta) {
        const cur = file.db.prepare(`SELECT meta FROM sequences WHERE id = ?`).get(arm.sequenceId) as { meta: string };
        const merged = { ...parseJson<MetaObject>(cur.meta, {}), ...arm.sequenceMeta };
        file.db.prepare(`UPDATE sequences SET meta = ? WHERE id = ?`).run(JSON.stringify(merged), arm.sequenceId);
      }
      file.putBranch(branchPointId, arm.branchId, arm.sequenceId, arm.meta ?? {});
    }

    if (existingBp && (opts.active === true || opts.activeBranchId !== undefined)) {
      file.setActiveBranch(branchPointId, desiredActive);
    }

    let insertedOrd: number | undefined;
    if (opts.insertIntoSequenceId !== undefined) {
      const parentSeq = assertNonEmptyId(opts.insertIntoSequenceId, "insertIntoSequenceId");
      requireSequenceExists(file, parentSeq);
      const alreadyInSeq = file.db
        .prepare(
          `SELECT ord FROM sequence_items WHERE sequence_id = ? AND item_kind = 'branch_point' AND item_id = ?`
        )
        .get(parentSeq, branchPointId) as { ord: number } | undefined;
      if (alreadyInSeq) {
        insertedOrd = Number(alreadyInSeq.ord);
      } else {
        insertedOrd = insertSequenceItemAt(file, parentSeq, "branch_point", branchPointId, opts.atOrd);
      }
    }

    const finalBp = file.db
      .prepare(`SELECT active_branch_id FROM branch_points WHERE id = ?`)
      .get(branchPointId) as { active_branch_id: string };

    return {
      branchPointId,
      activeBranchId: String(finalBp.active_branch_id),
      branches: arms.map((a) => ({ branchId: a.branchId, sequenceId: a.sequenceId })),
      ...(opts.insertIntoSequenceId !== undefined
        ? { insertedIntoSequenceId: opts.insertIntoSequenceId, ord: insertedOrd }
        : {}),
    };
  });
}

/**
 * Remove an overlay and cleanly delete all of its owned nodes (avoiding orphaned rows).
 */
export function removeOverlay(
  file: Cutfile,
  overlayId: string,
  opts: RemoveOverlayOptions = {}
): { overlayId: string; removed: boolean } {
  const id = assertNonEmptyId(overlayId, "overlayId");
  return withTransaction(file, () => {
    const exists = file.db.prepare(`SELECT 1 FROM overlays WHERE id = ?`).get(id);
    if (!exists) {
      if (opts.ignoreMissing) {
        return { overlayId: id, removed: false };
      }
      throw new Error(`Overlay '${id}' does not exist`);
    }
    file.db.prepare(`DELETE FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ?`).run(id);
    file.db.prepare(`DELETE FROM overlays WHERE id = ?`).run(id);
    return { overlayId: id, removed: true };
  });
}

/**
 * Set or shallow-merge the JSON `meta` column on any Cutfile entity table.
 */
export function setMeta(file: Cutfile, opts: SetMetaOptions): { target: MetaTargetKind; id: string; meta: MetaObject } {
  if (typeof opts.meta !== "object" || opts.meta === null || Array.isArray(opts.meta)) {
    throw new TypeError("setMeta: 'meta' must be a plain JSON object");
  }
  const merge = opts.merge !== false;

  return withTransaction(file, () => {
    const computeNext = (rawExisting: unknown): MetaObject => {
      if (!merge) return { ...opts.meta };
      return { ...parseJson<MetaObject>(rawExisting, {}), ...opts.meta };
    };

    switch (opts.target) {
      case "film": {
        const row = file.db.prepare(`SELECT id, meta FROM film LIMIT 1`).get() as
          | { id: string; meta: string }
          | undefined;
        if (!row) throw new Error("Film row not found");
        const next = computeNext(row.meta);
        file.db.prepare(`UPDATE film SET meta = ? WHERE id = ?`).run(JSON.stringify(next), row.id);
        return { target: "film", id: String(row.id), meta: next };
      }
      case "take": {
        const spanId = assertNonEmptyId(opts.id, "id (spanId)");
        const takeId = assertNonEmptyId(opts.takeId, "takeId");
        const row = file.db
          .prepare(`SELECT meta FROM takes WHERE span_id = ? AND id = ?`)
          .get(spanId, takeId) as { meta: string } | undefined;
        if (!row) throw new Error(`Take '${takeId}' does not exist on span '${spanId}'`);
        const next = computeNext(row.meta);
        file.db
          .prepare(`UPDATE takes SET meta = ? WHERE span_id = ? AND id = ?`)
          .run(JSON.stringify(next), spanId, takeId);
        return { target: "take", id: `${spanId}/${takeId}`, meta: next };
      }
      case "branch": {
        const bpId = assertNonEmptyId(opts.id, "id (branchPointId)");
        const branchId = assertNonEmptyId(opts.branchId, "branchId");
        const row = file.db
          .prepare(`SELECT meta FROM branches WHERE branch_point_id = ? AND id = ?`)
          .get(bpId, branchId) as { meta: string } | undefined;
        if (!row) throw new Error(`Branch '${branchId}' does not exist on branch_point '${bpId}'`);
        const next = computeNext(row.meta);
        file.db
          .prepare(`UPDATE branches SET meta = ? WHERE branch_point_id = ? AND id = ?`)
          .run(JSON.stringify(next), bpId, branchId);
        return { target: "branch", id: `${bpId}/${branchId}`, meta: next };
      }
      case "asset":
      case "sequence":
      case "span":
      case "branch_point":
      case "node":
      case "overlay": {
        const tableMap: Record<
          "asset" | "sequence" | "span" | "branch_point" | "node" | "overlay",
          string
        > = {
          asset: "assets",
          sequence: "sequences",
          span: "spans",
          branch_point: "branch_points",
          node: "nodes",
          overlay: "overlays",
        };
        const table = tableMap[opts.target];
        const id = assertNonEmptyId(opts.id, "id");
        const row = file.db.prepare(`SELECT meta FROM ${table} WHERE id = ?`).get(id) as
          | { meta: string }
          | undefined;
        if (!row) throw new Error(`${opts.target} '${id}' does not exist`);
        const next = computeNext(row.meta);
        file.db.prepare(`UPDATE ${table} SET meta = ? WHERE id = ?`).run(JSON.stringify(next), id);
        return { target: opts.target, id, meta: next };
      }
      default: {
        throw new TypeError(`Unsupported setMeta target: ${JSON.stringify(opts.target)}`);
      }
    }
  });
}

function executeAddAssetOp(file: Cutfile, op: AddAssetPatchOp): { assetId: string; blobSha256: string | null } {
  const id = assertNonEmptyId(op.id, "add_asset.id");
  if (!VALID_ASSET_KINDS.has(op.kind)) {
    throw new TypeError(`add_asset.kind '${String(op.kind)}' is invalid`);
  }

  let blobSha256 = op.blob_sha256 ?? null;
  if (op.blobData !== undefined) {
    blobSha256 = file.putBlob(op.blobData, op.blobMime ?? "application/octet-stream");
  }

  const asset: Asset = {
    id,
    kind: op.kind,
    uri: op.uri ?? null,
    proxy_uri: op.proxy_uri ?? null,
    blob_sha256: blobSha256,
    sha256: op.sha256 ?? blobSha256 ?? null,
    engine: op.engine ?? null,
    width: op.width ?? null,
    height: op.height ?? null,
    fps: op.fps != null ? toRationalTime(op.fps, "add_asset.fps").toObject() : null,
    sample_rate: op.sample_rate ?? null,
    channels: op.channels ?? null,
    color_space: op.color_space ?? null,
    duration: op.duration != null ? toRationalTime(op.duration, "add_asset.duration").toObject() : null,
    start_tc: op.start_tc ?? null,
    meta: op.meta ?? {},
  };

  file.putAsset(asset);
  return { assetId: id, blobSha256 };
}

/**
 * Declarative JSON Patch Engine for Cutfile (.cut).
 *
 * Executes an ordered list of typed edit operations atomically inside a single SQLite
 * `BEGIN IMMEDIATE ... COMMIT` transaction, rolling back cleanly on any validation or
 * invariant failure.
 */
export function applyEditPatch(file: Cutfile, patch: EditPatch): EditPatchResult {
  if (typeof patch !== "object" || patch === null || !Array.isArray(patch.ops)) {
    throw new TypeError("applyEditPatch requires a patch object with an 'ops' array");
  }

  return withTransaction(file, () => {
    const results: EditPatchOpResult[] = [];
    const revisions: RevisionSummary[] = [];

    for (let i = 0; i < patch.ops.length; i++) {
      const op = patch.ops[i];
      if (typeof op !== "object" || op === null || typeof op.op !== "string") {
        throw new TypeError(`EditPatch failed at op[${i}]: expected an object with string 'op' field`);
      }

      try {
        let result: unknown;
        switch (op.op) {
          case "add_asset":
            result = executeAddAssetOp(file, op);
            break;
          case "add_beat":
            result = addBeat(file, op);
            break;
          case "add_take":
            result = addTake(file, op);
            break;
          case "trim_take":
            result = trimTake(file, op);
            break;
          case "split_span":
            result = splitSpan(file, op);
            break;
          case "set_active_take": {
            const spanId = assertNonEmptyId(op.spanId, "spanId");
            const takeId = assertNonEmptyId(op.takeId, "takeId");
            file.setActiveTake(spanId, takeId);
            result = { spanId, activeTakeId: takeId };
            break;
          }
          case "add_branch":
            result = addBranch(file, op);
            break;
          case "set_active_branch": {
            const bpId = assertNonEmptyId(op.branchPointId, "branchPointId");
            const branchId = assertNonEmptyId(op.branchId, "branchId");
            file.setActiveBranch(bpId, branchId);
            result = { branchPointId: bpId, activeBranchId: branchId };
            break;
          }
          case "set_active_node_take": {
            const choiceNodeId = assertNonEmptyId(op.choiceNodeId, "choiceNodeId");
            const takeNodeId = assertNonEmptyId(op.takeNodeId, "takeNodeId");
            file.setActiveNodeTake(choiceNodeId, takeNodeId);
            result = { choiceNodeId, activeTakeNodeId: takeNodeId };
            break;
          }
          case "add_broll":
            result = addBrollOverlay(file, op);
            break;
          case "add_code_overlay":
            result = addCodeOverlay(file, op);
            break;
          case "add_music_bed":
            result = addMusicBed(file, op);
            break;
          case "add_choice_stack":
            result = addChoiceStack(file, op);
            break;
          case "set_retime":
            result = setRetime(file, op);
            break;
          case "remove_overlay":
            result = removeOverlay(file, op.overlayId, { ignoreMissing: op.ignoreMissing });
            break;
          case "set_meta":
            result = setMeta(file, op);
            break;
          case "commit": {
            const message = assertNonEmptyId(op.message, "commit.message");
            const rev = file.commitRevision(message, op.author ?? "agent", op.meta ?? {});
            revisions.push(rev);
            result = rev;
            break;
          }
          default: {
            const unknownOp = (op as { op: unknown }).op;
            throw new TypeError(`Unsupported EditPatch operation: ${JSON.stringify(unknownOp)}`);
          }
        }
        results.push({ index: i, op: op.op, result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`EditPatch failed at op[${i}] (${op.op}): ${msg}`, { cause: err });
      }
    }

    if (patch.commitMessage !== undefined) {
      const rev = file.commitRevision(
        assertNonEmptyId(patch.commitMessage, "patch.commitMessage"),
        patch.author ?? "agent",
        patch.description ? { description: patch.description } : {}
      );
      revisions.push(rev);
    }

    const fkErrors = file.db.prepare("PRAGMA foreign_key_check").all();
    if (fkErrors.length > 0) {
      throw new Error(`EditPatch violated foreign key constraints: ${JSON.stringify(fkErrors)}`);
    }

    return {
      applied: results.length,
      results,
      ...(revisions.length > 0 ? { revision: revisions[revisions.length - 1] } : {}),
      revisions,
    };
  });
}
