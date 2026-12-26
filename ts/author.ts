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
  NodeRecord,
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

/** Shared high-level clip content options (used by `addBeat`, `addOption`, and `addSwitch`). */
export interface ClipContentOptions {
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
  /** Optional custom node ID for the inner primary media or card node when wrapped in an op/stack. */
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
  /** Explicit low-level node spec (escape hatch; bypasses auto clip builder). */
  node?: NodeSpec;
  /** Explicit child nodes to wrap inside a single-beat `stack` (escape hatch). */
  children?: NodeSpec[];
  /** Explicit timeline duration; auto-derived from `(out - in) / rate` if omitted. */
  duration?: TimeInput;
}

export interface AddNodeOptions {
  /** Low-level node spec to insert into the unified tree. */
  node: NodeSpec;
  /** Target parent node ID (defaults to `film.root_node_id` unless `overlayId` or explicit `null` is given). */
  parentId?: string | null;
  /** Optional overlay ID to attach this node to (mutually exclusive with `parentId`). */
  overlayId?: string | null;
  /** Optional 0-based insertion index among siblings (shifts existing siblings at `ord >= atOrd`). */
  atOrd?: number;
  /** Optional `option_key` when inserting directly into a `switch` parent. */
  optionKey?: string | null;
  /** Allow overwriting an existing node with the same ID (default: false). */
  overwrite?: boolean;
}

export interface AddNodeResult {
  nodeId: string;
  parentId: string | null;
  overlayId: string | null;
  ord: number;
  kind: NodeKind;
  nodeIds: string[];
}

export interface AddBeatOptions extends ClipContentOptions {
  /** Unique ID for the new beat/clip node (`id` accepted as alias). */
  nodeId?: string;
  /** Alias for `nodeId`. */
  id?: string;
  /** Target parent sequence/stack/switch node ID (defaults to `film.root_node_id`). */
  parentId?: string;
  /** Optional 0-based insertion index among parent's children (shifts existing children at `ord >= atOrd`). */
  atOrd?: number;
  /** Optional `option_key` if inserting directly into a `switch` parent. */
  optionKey?: string;
  /** Editorial metadata stored on the beat node. */
  meta?: MetaObject;
}

export interface AddBeatResult {
  nodeId: string;
  parentId: string;
  ord: number;
  kind: NodeKind;
  duration: [number, number];
  nodeIds: string[];
}

export interface AddSequenceOptions {
  /** Unique ID for the new `sequence` node (`nodeId` accepted as alias). */
  id?: string;
  /** Alias for `id`. */
  nodeId?: string;
  /** Parent node ID (defaults to `film.root_node_id`; pass `null` for a detached/root sequence). */
  parentId?: string | null;
  /** Optional 0-based insertion index among parent's children. */
  atOrd?: number;
  /** Optional layer (default: 0). */
  layer?: number;
  /** Optional `option_key` if attached under a `switch`. */
  optionKey?: string | null;
  /** Optional initial child nodes. */
  children?: NodeSpec[];
  /** If `true`, sets `film.root_node_id` to this sequence. */
  setAsRoot?: boolean;
  /** Editorial metadata stored on the sequence node. */
  meta?: MetaObject;
}

export interface AddSequenceResult {
  nodeId: string;
  parentId: string | null;
  ord: number;
  childCount: number;
}

export interface AddStackOptions {
  /** Unique ID for the new `stack` node (`nodeId` accepted as alias). */
  id?: string;
  /** Alias for `id`. */
  nodeId?: string;
  /** Parent node ID (defaults to `film.root_node_id`; pass `null` for a detached/root stack). */
  parentId?: string | null;
  /** Optional 0-based insertion index among parent's children. */
  atOrd?: number;
  /** Optional layer (default: 0). */
  layer?: number;
  /** Optional explicit duration for the stack (otherwise max of children). */
  duration?: TimeInput | null;
  /** Optional `option_key` if attached under a `switch`. */
  optionKey?: string | null;
  /** Optional initial child nodes (played simultaneously). */
  children?: NodeSpec[];
  /** If `true`, sets `film.root_node_id` to this stack. */
  setAsRoot?: boolean;
  /** Editorial metadata stored on the stack node. */
  meta?: MetaObject;
}

export interface AddStackResult {
  nodeId: string;
  parentId: string | null;
  ord: number;
  duration: [number, number] | null;
  childCount: number;
}

export interface SwitchOptionInput extends ClipContentOptions {
  /** Option key identifying this option inside the switch (e.g. `'v1'`, `'v2'`, `'warm'`). */
  optionKey?: string;
  /** Alias for `optionKey`. */
  key?: string;
  /** Optional node ID for the option child (defaults to `${switchId}_${optionKey}`). */
  nodeId?: string;
  /** Optional metadata for the option child. */
  meta?: MetaObject;
}

export interface AddSwitchOptions {
  /** Unique ID for the new `switch` node (`id` accepted as alias). */
  switchId?: string;
  /** Alias for `switchId`. */
  id?: string;
  /**
   * Wrap an existing node in place inside this new `switch`.
   * The switch inherits the wrapped node's parent/overlay/ord position, and the
   * wrapped node becomes an option child under `wrapOptionKey` (default: `'v1'`).
   */
  wrapNodeId?: string;
  /** Option key assigned to `wrapNodeId` when wrapping (default: `'v1'`). */
  wrapOptionKey?: string;
  /** When wrapping `wrapNodeId`, re-anchor overlays targeting `wrapNodeId` to `switchId` (default: true). */
  reanchorOverlays?: boolean;
  /** Parent node ID when creating a new switch directly (defaults to `film.root_node_id`). */
  parentId?: string | null;
  /** Overlay ID when attaching a switch directly to an overlay (mutually exclusive with `parentId`). */
  overlayId?: string | null;
  /** Optional 0-based insertion index among parent's children. */
  atOrd?: number;
  /** Optional layer (default: 0, or wrapped node's layer). */
  layer?: number;
  /** Optional `option_key` if this switch is itself an option of a parent switch. */
  optionKey?: string | null;
  /** Optional initial option children to attach under this switch. */
  options?: Array<SwitchOptionInput | NodeSpec>;
  /** Initially selected option key (defaults to `wrapOptionKey` or first option's key). */
  activeOption?: string;
  /** Optional human-readable label stored in `params.label`. */
  label?: string;
  /** Optional params stored on the switch node. */
  params?: Record<string, unknown>;
  /** If `true`, sets `film.root_node_id` to this switch (when `parentId` is `null`). */
  setAsRoot?: boolean;
  /** Editorial metadata stored on the switch node. */
  meta?: MetaObject;
}

export interface AddSwitchResult {
  switchId: string;
  parentId: string | null;
  overlayId: string | null;
  ord: number;
  activeOption: string | null;
  options: string[];
}

export interface AddOptionOptions extends ClipContentOptions {
  /** Existing `switch` node ID to attach this competing option to. */
  switchId: string;
  /** Option key (e.g. `'v2'`, `'teaser'`). Auto-numbered (`v2`, `v3`, ...) if omitted. */
  optionKey?: string;
  /** Alias for `optionKey`. */
  key?: string;
  /** Optional explicit node ID for the option child. */
  nodeId?: string;
  /** Optional 0-based insertion index among the switch's children. */
  atOrd?: number;
  /** Whether to immediately activate this option on the switch (default: false). */
  activate?: boolean;
  /** Allow replacing an existing option with the same `optionKey` (default: false). */
  overwrite?: boolean;
  /** Editorial metadata stored on the option child node. */
  meta?: MetaObject;
}

export interface AddOptionResult {
  switchId: string;
  optionKey: string;
  nodeId: string;
  activated: boolean;
  duration: [number, number];
  nodeIds: string[];
}

export interface SetActiveOptionResult {
  switchId: string;
  activeOption: string;
}

export interface TrimNodeOptions {
  /** Target node ID to trim (may be a media/card/op/stack clip or a `switch`). */
  nodeId: string;
  /** If `nodeId` is a `switch`, which option to trim (defaults to its `active_option`). */
  optionKey?: string;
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
  /** Optional asset ID filter when targeting a specific media node inside a stack. */
  assetId?: string;
  /**
   * If provided, clones the target node non-destructively into a new option with this key
   * instead of mutating in place. If the target node is not already inside a `switch`,
   * automatically wraps it into a new `switch` (`switchId` / `${nodeId}_switch`) with the
   * original preserved under `originalOptionKey` (default: `'v1'`).
   */
  asNewOptionKey?: string;
  /** Optional explicit switch ID when `asNewOptionKey` auto-wraps a non-switch node. */
  switchId?: string;
  /** Option key for the original node when `asNewOptionKey` auto-wraps (default: `'v1'`). */
  originalOptionKey?: string;
  /** When `asNewOptionKey` is set, optionally activate the newly created option (default: false). */
  activate?: boolean;
  /** Optional metadata merged into the resulting node's `meta`. */
  meta?: MetaObject;
}

export interface TrimNodeResult {
  nodeId: string;
  targetNodeId: string;
  switchId: string | null;
  optionKey: string | null;
  createdNewOption: boolean;
  activated: boolean;
  previousDuration: [number, number];
  duration: [number, number];
}

export interface SplitNodeOptions {
  /** Existing clip node ID inside a `sequence` to split into two consecutive sibling nodes. */
  nodeId: string;
  /** Local rational offset inside the node (`0 < at < duration`). */
  at?: TimeInput;
  /** Spoken phrase to split on (looked up via `findPhraseEvents` on active media inside the node). */
  phrase?: string;
  /** Which edge of the matched phrase to split on (default: `'start'`). */
  phraseEdge?: AnchorEdge;
  /** Optional rational offset added to the matched phrase edge (default: 0). */
  phraseOffset?: TimeInput;
  /** Optional asset ID override when searching `phrase`. */
  assetId?: string;
  /** Event kind searched for `phrase` (default: `'word'`). */
  eventKind?: string;
  /** Explicit 0-based phrase occurrence index (auto-selects first occurrence inside active window if omitted). */
  occurrence?: number;
  /** ID for the newly created second (right) node (default: `${nodeId}_b`, auto-uniquified). */
  rightNodeId?: string;
  /** Optional metadata merged onto the left node. */
  metaLeft?: MetaObject;
  /** Optional metadata merged onto the right node (inherits original node meta). */
  metaRight?: MetaObject;
  /**
   * Automatically update overlays whose anchored event moved into the right node
   * or whose `end_ref_node_id` targeted `nodeId`'s end edge (default: true).
   */
  reanchorOverlays?: boolean;
}

export interface SplitNodeResult {
  leftNodeId: string;
  rightNodeId: string;
  parentId: string;
  leftOrd: number;
  rightOrd: number;
  splitOffset: [number, number];
  leftDuration: [number, number];
  rightDuration: [number, number];
  matchedEventId?: string;
}

export interface SetRetimeOptions {
  /** Existing clip node ID (or `switch` node ID) to retime. */
  nodeId: string;
  /** If `nodeId` is a `switch`, which option to retime (defaults to its `active_option`). */
  optionKey?: string;
  /** Positive rational playback speed (`2` = 2x faster, `[1, 2]` = 0.5x slow motion). */
  rate: TimeInput;
  /** Adjust duration proportionally to keep source `[in, out]` unchanged (default: true). */
  adjustDuration?: boolean;
  /** Optional asset ID filter to retime only matching media nodes. */
  assetId?: string;
}

export interface SetRetimeResult {
  nodeId: string;
  targetNodeId: string;
  rate: [number, number];
  previousDuration: [number, number];
  duration: [number, number];
  updatedNodeIds: string[];
}

export interface OverlayAnchorOptions {
  /** Reference node ID (`start_ref_node_id`). */
  nodeId: string;
  /** Node edge or event edge for the start anchor (default: `'start'`). */
  edge?: AnchorEdge;
  /** Rational offset added to the start anchor (default: 0). */
  offset?: TimeInput;
  /** Explicit event ID (`start_event_id`). */
  eventId?: string;
  /** Spoken phrase to auto-anchor via `findPhraseEvents` (auto-sets `start_fallback_offset`). */
  phrase?: string;
  /** Optional asset ID override for `phrase` lookup. */
  phraseAssetId?: string;
  /** Edge of the matched phrase to anchor to (default: `edge` or `'start'`). */
  phraseEdge?: AnchorEdge;
  /** Event kind for `phrase` lookup (default: `'word'`). */
  eventKind?: string;
  /** Explicit 0-based occurrence index for `phrase` lookup. */
  occurrence?: number;
  /** Explicit `start_fallback_offset` override (auto-computed when `phrase` or `eventId` is used). */
  fallbackOffset?: TimeInput;
  /** Explicit overlay duration. */
  duration?: TimeInput;
  /** Optional end-anchor node ID (`end_ref_node_id`). */
  endNodeId?: string;
  /** Optional end-anchor event ID (`end_event_id`). */
  endEventId?: string;
  /** Optional end-anchor phrase (looked up on `endNodeId`). */
  endPhrase?: string;
  /** End anchor edge (default: `'end'`). */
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
  /** Optional explicit overlay root node ID. */
  overlayNodeId?: string;
  /** Allow replacing an existing overlay with the same `overlayId` (default: false). */
  overwrite?: boolean;
  /** Editorial metadata stored on the overlay row. */
  meta?: MetaObject;
}

export interface AddOverlayResult {
  overlayId: string;
  nodeId: string;
  layer: number;
  startRefNodeId: string;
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
  /** Code engine identifier (default: `'html_canvas'`). */
  engine?: string;
  /** Skip checking that `window.renderFrame` is present in the HTML source (default: false). */
  skipValidation?: boolean;
  /** Deterministic params object passed to `window.renderFrame(t, duration, params)`. */
  params?: Record<string, unknown>;
  /** Compositing layer (default: 20). */
  layer?: number;
  /** Optional explicit overlay root node ID. */
  overlayNodeId?: string;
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
  /** Node where the music bed starts (`start_ref_node_id`). */
  startNodeId: string;
  /** Node where the music bed ends (`end_ref_node_id`). Defaults to `startNodeId` if `duration` omitted. */
  endNodeId?: string;
  /** Edge of `startNodeId` (default: `'start'`). */
  startEdge?: AnchorEdge;
  /** Offset from `startNodeId` edge (default: 0). */
  startOffset?: TimeInput;
  /** Edge of `endNodeId` (default: `'end'`). */
  endEdge?: AnchorEdge;
  /** Offset from `endNodeId` edge (default: 0). */
  endOffset?: TimeInput;
  /** Explicit duration alternative to `endNodeId`. */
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
  /** Optional explicit overlay root node ID. */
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
  startRefNodeId: string;
  endRefNodeId: string | null;
  ducked: boolean;
}

export interface RemoveNodeOptions {
  /** Ignore if the node does not exist instead of throwing (default: false). */
  ignoreMissing?: boolean;
}

export interface RemoveOverlayOptions {
  /** Ignore if the overlay does not exist instead of throwing (default: false). */
  ignoreMissing?: boolean;
}

export type MetaTargetKind = "film" | "asset" | "node" | "overlay" | "event";

export interface SetMetaOptions {
  target: MetaTargetKind;
  /** Row ID (omit for `film`). */
  id?: string;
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
  /** MIME type used when `blobData` is supplied (default: `'application/octet-stream'`). */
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
  | ({ op: "add_node" } & AddNodeOptions)
  | ({ op: "add_beat" } & AddBeatOptions)
  | ({ op: "add_sequence" } & AddSequenceOptions)
  | ({ op: "add_stack" } & AddStackOptions)
  | ({ op: "add_switch" } & AddSwitchOptions)
  | ({ op: "add_option" } & AddOptionOptions)
  | { op: "set_active"; switchId: string; optionKey: string }
  | ({ op: "trim_node" } & TrimNodeOptions)
  | ({ op: "split_node" } & SplitNodeOptions)
  | ({ op: "set_retime" } & SetRetimeOptions)
  | ({ op: "add_broll" } & AddBrollOverlayOptions)
  | ({ op: "add_code_overlay" } & AddCodeOverlayOptions)
  | ({ op: "add_music_bed" } & AddMusicBedOptions)
  | ({ op: "remove_node"; nodeId: string } & RemoveNodeOptions)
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
  /** Optional author used with `commitMessage` (default: `'agent'`). */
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
const VALID_NODE_KINDS = new Set<NodeKind>([
  "sequence",
  "stack",
  "switch",
  "media",
  "card",
  "code",
  "3d",
  "gen",
  "op",
]);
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
    if (
      typeof r.num !== "number" ||
      typeof r.den !== "number" ||
      !Number.isFinite(r.num) ||
      !Number.isFinite(r.den)
    ) {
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

function requireNode(file: Cutfile, nodeId: string): NodeRecord {
  const node = file.getNode(nodeId);
  if (!node) {
    throw new Error(`Node '${nodeId}' does not exist`);
  }
  return node;
}

function requireAsset(file: Cutfile, assetId: string, allowedKinds?: readonly AssetKind[]): Asset {
  const asset = file.getAsset(assetId);
  if (!asset) {
    throw new Error(`Asset '${assetId}' does not exist. Register it first via file.putAsset() or add_asset.`);
  }
  if (allowedKinds && !allowedKinds.includes(asset.kind)) {
    throw new Error(`Asset '${assetId}' has kind '${asset.kind}', expected one of: ${allowedKinds.join(", ")}`);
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

function prepareSiblingInsertOrd(
  file: Cutfile,
  parentId: string | null,
  overlayId: string | null,
  atOrd?: number
): number {
  if (atOrd === undefined) {
    if (parentId !== null) {
      const row = file.db
        .prepare(`SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM nodes WHERE parent_id = ?`)
        .get(parentId) as { next_ord: number };
      return Number(row.next_ord);
    }
    if (overlayId !== null) {
      const row = file.db
        .prepare(`SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM nodes WHERE overlay_id = ?`)
        .get(overlayId) as { next_ord: number };
      return Number(row.next_ord);
    }
    return 0;
  }

  if (!Number.isInteger(atOrd) || atOrd < 0) {
    throw new RangeError(`atOrd must be a non-negative integer, got ${atOrd}`);
  }

  if (parentId !== null) {
    file.db.prepare(`UPDATE nodes SET ord = ord + 1 WHERE parent_id = ? AND ord >= ?`).run(parentId, atOrd);
  } else if (overlayId !== null) {
    file.db.prepare(`UPDATE nodes SET ord = ord + 1 WHERE overlay_id = ? AND ord >= ?`).run(overlayId, atOrd);
  }
  return atOrd;
}

function loadNodeSpecTree(file: Cutfile, nodeId: string): NodeSpec {
  const rec = requireNode(file, nodeId);
  const children = file.listChildren(rec.id);
  const spec: NodeSpec = {
    id: rec.id,
    parent_id: rec.parent_id,
    overlay_id: rec.overlay_id,
    ord: rec.ord,
    kind: rec.kind,
    layer: rec.layer,
    option_key: rec.option_key,
    active_option: rec.active_option,
    asset_id: rec.asset_id,
    in: rec.in ? { num: rec.in.num, den: rec.in.den } : null,
    out: rec.out ? { num: rec.out.num, den: rec.out.den } : null,
    duration: rec.duration ? { num: rec.duration.num, den: rec.duration.den } : null,
    rate: { num: rec.rate.num, den: rec.rate.den },
    op_name: rec.op_name,
    params: { ...rec.params },
    meta: { ...rec.meta },
  };
  if (children.length > 0) {
    spec.children = children.map((c) => loadNodeSpecTree(file, c.id));
  }
  return spec;
}

function cloneNodeSpecTreeWithFreshIds(
  file: Cutfile,
  node: NodeSpec,
  idPrefix: string,
  reserved: Set<string>,
  explicitRootId?: string,
  idMap?: Map<string, string>
): NodeSpec {
  let newId: string;
  if (explicitRootId !== undefined) {
    newId = explicitRootId;
    reserved.add(newId);
  } else {
    newId = allocateUniqueNodeId(file, `${idPrefix}_${node.id}`, reserved);
  }
  idMap?.set(node.id, newId);

  const clonedChildren =
    node.children && node.children.length > 0
      ? node.children.map((child) => cloneNodeSpecTreeWithFreshIds(file, child, idPrefix, reserved, undefined, idMap))
      : undefined;

  return {
    id: newId,
    kind: node.kind,
    layer: node.layer ?? 0,
    option_key: node.option_key ?? null,
    active_option: node.active_option ?? null,
    asset_id: node.asset_id ?? null,
    in: node.in != null ? RationalTime.from(node.in).toObject() : null,
    out: node.out != null ? RationalTime.from(node.out).toObject() : null,
    duration: node.duration != null ? RationalTime.from(node.duration).toObject() : null,
    rate: node.rate != null ? RationalTime.from(node.rate).toObject() : { num: 1, den: 1 },
    op_name: node.op_name ?? null,
    params: node.params ? { ...node.params } : {},
    meta: node.meta ? { ...node.meta } : {},
    ...(clonedChildren ? { children: clonedChildren } : {}),
  };
}

function optionKeyOfSpec(spec: NodeSpec): string {
  return spec.option_key != null && spec.option_key.length > 0 ? spec.option_key : spec.id;
}

function computeNodeSpecDuration(node: NodeSpec, seen = new Set<string>()): RationalTime {
  if (seen.has(node.id)) return RationalTime.ZERO;
  seen.add(node.id);
  try {
    const children = node.children ?? [];

    if (node.kind === "sequence") {
      let total = RationalTime.ZERO;
      for (const child of children) {
        total = total.add(computeNodeSpecDuration(child, seen));
      }
      return total;
    }

    if (node.kind === "stack") {
      if (node.duration != null) {
        return RationalTime.from(node.duration).max(RationalTime.ZERO);
      }
      let maxDur = RationalTime.ZERO;
      for (const child of children) {
        const cd = computeNodeSpecDuration(child, seen);
        if (cd.gt(maxDur)) maxDur = cd;
      }
      return maxDur;
    }

    if (node.kind === "switch") {
      if (children.length === 0) return RationalTime.ZERO;
      const activeKey = node.active_option ?? optionKeyOfSpec(children[0]);
      const chosen = children.find((c) => optionKeyOfSpec(c) === activeKey) ?? children[0];
      return computeNodeSpecDuration(chosen, seen);
    }

    if (node.duration != null) {
      return RationalTime.from(node.duration).max(RationalTime.ZERO);
    }
    if (node.in != null && node.out != null) {
      const tIn = RationalTime.from(node.in);
      const tOut = RationalTime.from(node.out);
      const rate = node.rate != null ? RationalTime.from(node.rate) : RationalTime.ONE;
      return tOut.sub(tIn).div(rate).max(RationalTime.ZERO);
    }
    if (node.kind === "op" && children.length > 0) {
      return computeNodeSpecDuration(children[0], seen);
    }
    return RationalTime.ZERO;
  } finally {
    seen.delete(node.id);
  }
}

/** Collect active `media` nodes inside a node subtree (following `active_option` on any `switch`). */
function collectActiveMediaNodes(root: NodeSpec, filterAssetId?: string): NodeSpec[] {
  const out: NodeSpec[] = [];
  const visit = (n: NodeSpec): void => {
    if (n.kind === "switch") {
      const children = n.children ?? [];
      if (children.length === 0) return;
      const activeKey = n.active_option ?? optionKeyOfSpec(children[0]);
      const chosen = children.find((c) => optionKeyOfSpec(c) === activeKey) ?? children[0];
      visit(chosen);
      return;
    }
    if (n.kind === "media" && n.asset_id) {
      if (!filterAssetId || n.asset_id === filterAssetId) {
        out.push(n);
      }
    }
    if (n.children) {
      for (const child of n.children) visit(child);
    }
  };
  visit(root);
  return out;
}

/** Collect ALL `media` nodes inside a node subtree (including all switch options). */
function collectAllMediaNodes(root: NodeSpec, filterAssetId?: string): NodeSpec[] {
  const out: NodeSpec[] = [];
  const visit = (n: NodeSpec): void => {
    if (n.kind === "media" && n.asset_id) {
      if (!filterAssetId || n.asset_id === filterAssetId) {
        out.push(n);
      }
    }
    if (n.children) {
      for (const child of n.children) visit(child);
    }
  };
  visit(root);
  return out;
}

function collectAllNodeIds(nodes: NodeSpec[]): string[] {
  const ids: string[] = [];
  const visit = (n: NodeSpec): void => {
    ids.push(n.id);
    if (n.children) {
      for (const child of n.children) visit(child);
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
    if (n.duration != null) {
      assertNonNegativeTime(toRationalTime(n.duration, `${path}.duration`), `${path}.duration`);
    }
    if (n.in != null && n.out != null) {
      const tIn = toRationalTime(n.in, `${path}.in`);
      const tOut = toRationalTime(n.out, `${path}.out`);
      assertNonNegativeTime(tIn, `${path}.in`);
      if (tOut.lte(tIn)) {
        throw new RangeError(`${path}: out (${tOut.toString()}) must be > in (${tIn.toString()})`);
      }
    }
    if (n.children) {
      n.children.forEach((child, idx) => visit(child, `${path}.children[${idx}]`));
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
  const enabled =
    defaultEnabled || fade === true || typeof fade === "object" || fadeIn !== undefined || fadeOut !== undefined;
  if (!enabled) return null;

  const optObj = typeof fade === "object" && fade !== null ? fade : undefined;
  const rawIn = optObj?.in ?? fadeIn;
  const rawOut = optObj?.out ?? fadeOut;

  let inTime =
    rawIn !== undefined ? assertNonNegativeTime(toRationalTime(rawIn, "fade.in"), "fade.in") : DEFAULT_CLICK_FREE_FADE;
  let outTime =
    rawOut !== undefined
      ? assertNonNegativeTime(toRationalTime(rawOut, "fade.out"), "fade.out")
      : DEFAULT_CLICK_FREE_FADE;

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

function buildClipNodeSpec(
  file: Cutfile,
  clipId: string,
  opts: ClipContentOptions & { meta?: MetaObject },
  existingAllowedIds: Set<string> = new Set()
): { duration: RationalTime; node: NodeSpec } {
  const hasExplicitNode = opts.node !== undefined;
  const hasExplicitChildren = Array.isArray(opts.children) && opts.children.length > 0;
  const hasPrimary = opts.assetId !== undefined;
  const hasAudio = opts.audioAssetId !== undefined;
  const hasCard = opts.card !== undefined;

  if (hasExplicitNode) {
    const spec: NodeSpec = {
      ...opts.node!,
      id: opts.node!.id || clipId,
      meta: opts.meta ? { ...(opts.node!.meta ?? {}), ...opts.meta } : opts.node!.meta,
    };
    validateNodeSpecs(file, [spec], existingAllowedIds);
    const dur =
      opts.duration !== undefined
        ? assertNonNegativeTime(toRationalTime(opts.duration, "duration"), "duration")
        : computeNodeSpecDuration(spec);
    return { duration: dur, node: spec };
  }

  if (hasExplicitChildren && !hasPrimary && !hasAudio && !hasCard) {
    const dur =
      opts.duration !== undefined
        ? assertNonNegativeTime(toRationalTime(opts.duration, "duration"), "duration")
        : null;
    const stackNode: NodeSpec = {
      id: clipId,
      kind: "stack",
      layer: opts.layer ?? 0,
      duration: dur ? dur.toObject() : null,
      children: opts.children!,
      meta: opts.meta ?? {},
    };
    validateNodeSpecs(file, [stackNode], existingAllowedIds);
    return { duration: dur ?? computeNodeSpecDuration(stackNode), node: stackNode };
  }

  if (!hasPrimary && !hasAudio && !hasCard) {
    throw new Error(
      `Clip '${clipId}' requires at least one of 'assetId', 'audioAssetId', 'card', 'node', or 'children'`
    );
  }

  const primaryAsset = hasPrimary ? requireAsset(file, assertNonEmptyId(opts.assetId, "assetId")) : null;
  const audioAsset = hasAudio
    ? requireAsset(file, assertNonEmptyId(opts.audioAssetId, "audioAssetId"), ["audio", "av"])
    : null;

  const primaryRate =
    opts.rate !== undefined ? assertPositiveTime(toRationalTime(opts.rate, "rate"), "rate") : RationalTime.ONE;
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
      `Cannot derive duration for '${clipId}': specify 'duration' or 'out' (or register asset duration)`
    );
  }

  const reserved = new Set<string>([clipId]);
  const trackCount =
    (primaryAsset ? 1 : 0) + (hasCard ? 1 : 0) + (audioAsset ? 1 : 0) + (hasExplicitChildren ? opts.children!.length : 0);
  const needsStack = trackCount > 1;
  const trackNodes: NodeSpec[] = [];

  if (primaryAsset) {
    const resolvedOut = primaryOut ?? primaryIn.add(duration.mul(primaryRate));
    if (resolvedOut.lte(primaryIn)) {
      throw new RangeError(`Computed out (${resolvedOut.toString()}) must be > in (${primaryIn.toString()})`);
    }
    const primaryHasAudio = primaryAsset.kind === "av" || primaryAsset.kind === "audio";
    const fadeCfg = resolveFadeConfig(opts.fade, opts.fadeIn, opts.fadeOut, duration, primaryHasAudio);
    const layer = opts.layer ?? 0;

    let mediaId: string;
    if (!needsStack && !fadeCfg && !opts.mediaNodeId) {
      mediaId = clipId;
    } else if (opts.mediaNodeId) {
      mediaId = assertNonEmptyId(opts.mediaNodeId, "mediaNodeId");
      if (
        !existingAllowedIds.has(mediaId) &&
        mediaId !== clipId &&
        file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`).get(mediaId)
      ) {
        throw new Error(`Node ID '${mediaId}' already exists in this Cutfile`);
      }
      reserved.add(mediaId);
    } else {
      mediaId = allocateUniqueNodeId(file, `${clipId}_media`, reserved);
    }

    let node: NodeSpec = {
      id: mediaId,
      kind: "media",
      layer,
      asset_id: primaryAsset.id,
      in: primaryIn.toObject(),
      out: resolvedOut.toObject(),
      rate: primaryRate.toObject(),
      meta: !needsStack && !fadeCfg ? (opts.meta ?? {}) : {},
    };

    if (fadeCfg) {
      const fadeId = !needsStack ? clipId : allocateUniqueNodeId(file, `${clipId}_fade`, reserved);
      node = {
        id: fadeId,
        kind: "op",
        layer,
        op_name: "audio.fade",
        params: {
          in: fadeCfg.inTime.toTuple(),
          out: fadeCfg.outTime.toTuple(),
        },
        children: [node],
        meta: !needsStack ? (opts.meta ?? {}) : {},
      };
    }

    trackNodes.push(node);
  }

  if (hasCard && opts.card) {
    const cardParams: Record<string, unknown> = { ...(opts.card.params ?? {}) };
    if (opts.card.text !== undefined) cardParams.text = opts.card.text;
    if (opts.card.bg !== undefined) cardParams.bg = opts.card.bg;
    if (opts.card.roomTone !== undefined) cardParams.room_tone = opts.card.roomTone;
    if (opts.card.roomToneDb !== undefined) cardParams.room_tone_db = opts.card.roomToneDb;

    let cardId: string;
    if (!needsStack) {
      cardId = clipId;
    } else if (!primaryAsset && opts.mediaNodeId) {
      cardId = assertNonEmptyId(opts.mediaNodeId, "mediaNodeId");
      if (!existingAllowedIds.has(cardId) && file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`).get(cardId)) {
        throw new Error(`Node ID '${cardId}' already exists in this Cutfile`);
      }
      reserved.add(cardId);
    } else {
      cardId = allocateUniqueNodeId(file, `${clipId}_card`, reserved);
    }

    trackNodes.push({
      id: cardId,
      kind: "card",
      layer: opts.layer ?? 0,
      duration: duration.toObject(),
      params: cardParams,
      meta: !needsStack ? (opts.meta ?? {}) : {},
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
    const fadeCfg = resolveFadeConfig(opts.fade, opts.fadeIn, opts.fadeOut, duration, true);
    const hasGain = opts.audioGainDb !== undefined;
    if (hasGain && (typeof opts.audioGainDb !== "number" || !Number.isFinite(opts.audioGainDb))) {
      throw new RangeError(`audioGainDb must be a finite number, got ${opts.audioGainDb}`);
    }

    const audioMediaId =
      !needsStack && !hasGain && !fadeCfg ? clipId : allocateUniqueNodeId(file, `${clipId}_audio`, reserved);

    let audioNode: NodeSpec = {
      id: audioMediaId,
      kind: "media",
      layer: audioLayer,
      asset_id: audioAsset.id,
      in: audioIn.toObject(),
      out: resolvedAudioOut.toObject(),
      rate: audioRate.toObject(),
      meta: !needsStack && !hasGain && !fadeCfg ? (opts.meta ?? {}) : {},
    };

    if (hasGain) {
      const gainId = !needsStack && !fadeCfg ? clipId : allocateUniqueNodeId(file, `${clipId}_audio_gain`, reserved);
      audioNode = {
        id: gainId,
        kind: "op",
        layer: audioLayer,
        op_name: "audio.gain",
        params: { db: opts.audioGainDb },
        children: [audioNode],
        meta: !needsStack && !fadeCfg ? (opts.meta ?? {}) : {},
      };
    }

    if (fadeCfg) {
      const fadeId = !needsStack ? clipId : allocateUniqueNodeId(file, `${clipId}_audio_fade`, reserved);
      audioNode = {
        id: fadeId,
        kind: "op",
        layer: audioLayer,
        op_name: "audio.fade",
        params: {
          in: fadeCfg.inTime.toTuple(),
          out: fadeCfg.outTime.toTuple(),
        },
        children: [audioNode],
        meta: !needsStack ? (opts.meta ?? {}) : {},
      };
    }

    trackNodes.push(audioNode);
  }

  if (hasExplicitChildren) {
    trackNodes.push(...opts.children!);
  }

  const rootNode: NodeSpec = needsStack
    ? {
        id: clipId,
        kind: "stack",
        layer: opts.layer ?? 0,
        duration: duration.toObject(),
        children: trackNodes,
        meta: opts.meta ?? {},
      }
    : trackNodes[0];

  validateNodeSpecs(file, [rootNode], existingAllowedIds);
  return { duration, node: rootNode };
}

interface ResolvedPhraseContext {
  match: PhraseMatch;
  event: EventInterval;
  eventId: string;
  mediaNode: NodeSpec;
  localOffset: RationalTime;
}

function resolvePhraseInNode(
  file: Cutfile,
  nodeId: string,
  phrase: string,
  opts: {
    assetId?: string;
    edge?: AnchorEdge;
    offset?: RationalTime;
    eventKind?: string;
    occurrence?: number;
  }
): ResolvedPhraseContext {
  const rootSpec = loadNodeSpecTree(file, nodeId);
  const nodeDuration = computeNodeSpecDuration(rootSpec);
  const mediaNodes = collectActiveMediaNodes(rootSpec, opts.assetId);

  if (mediaNodes.length === 0) {
    throw new Error(
      opts.assetId
        ? `Node '${nodeId}' has no active media node for asset '${opts.assetId}'`
        : `Node '${nodeId}' has no active media nodes to search for phrase "${phrase}"`
    );
  }

  const edge = opts.edge ?? "start";
  const offset = opts.offset ?? RationalTime.ZERO;
  const kind = opts.eventKind ?? "word";

  let fallbackCandidate: ResolvedPhraseContext | null = null;

  for (const mediaNode of mediaNodes) {
    const assetId = mediaNode.asset_id!;
    const mediaIn = mediaNode.in != null ? RationalTime.from(mediaNode.in) : RationalTime.ZERO;
    const rate = mediaNode.rate != null ? RationalTime.from(mediaNode.rate) : RationalTime.ONE;
    const mediaOut =
      mediaNode.out != null ? RationalTime.from(mediaNode.out) : mediaIn.add(nodeDuration.mul(rate));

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

    // Auto-select the first occurrence that falls within this active media's trimmed [mediaIn, mediaOut] window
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
    `Phrase "${phrase}" (kind='${kind}') not found in node '${nodeId}' (searched assets: ${searchedAssets})`
  );
}

function computeEventLocalOffsetInNode(
  file: Cutfile,
  nodeId: string,
  event: EventInterval,
  edge: AnchorEdge,
  offset: RationalTime
): RationalTime | null {
  const rootSpec = loadNodeSpecTree(file, nodeId);
  const mediaNodes = collectActiveMediaNodes(rootSpec, event.asset_id);
  const mediaNode = mediaNodes[0];
  if (!mediaNode || mediaNode.in == null) return null;
  const mediaIn = RationalTime.from(mediaNode.in);
  const rate = mediaNode.rate != null ? RationalTime.from(mediaNode.rate) : RationalTime.ONE;
  const evPoint = edge === "end" ? RationalTime.from(event.out) : RationalTime.from(event.in);
  return evPoint.sub(mediaIn).div(rate).add(offset).max(RationalTime.ZERO);
}

interface ResolvedOverlayAnchors {
  startRefNodeId: string;
  startEventId: string | null;
  startEdge: AnchorEdge;
  startOffset: RationalTime;
  startFallbackOffset: RationalTime | null;
  duration: RationalTime | null;
  endRefNodeId: string | null;
  endEventId: string | null;
  endEdge: AnchorEdge | null;
  endOffset: RationalTime;
}

function resolveOverlayAnchors(
  file: Cutfile,
  opts: OverlayAnchorOptions,
  derivedDuration: RationalTime | null
): ResolvedOverlayAnchors {
  const startRefNodeId = assertNonEmptyId(opts.nodeId, "nodeId");
  requireNode(file, startRefNodeId);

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
    const ctx = resolvePhraseInNode(file, startRefNodeId, phrase, {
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
      startFallbackOffset =
        computeEventLocalOffsetInNode(file, startRefNodeId, ev, startEdge, startOffset) ?? RationalTime.ZERO;
    }
  }

  let duration: RationalTime | null = null;
  let endRefNodeId: string | null = null;
  let endEventId: string | null = null;
  let endEdge: AnchorEdge | null = null;
  const endOffset = opts.endOffset !== undefined ? toRationalTime(opts.endOffset, "endOffset") : RationalTime.ZERO;

  if (opts.duration !== undefined) {
    duration = assertPositiveTime(toRationalTime(opts.duration, "duration"), "duration");
  } else if (opts.endNodeId !== undefined) {
    endRefNodeId = assertNonEmptyId(opts.endNodeId, "endNodeId");
    requireNode(file, endRefNodeId);
    endEdge = opts.endEdge !== undefined ? assertEdge(opts.endEdge, "endEdge") : "end";

    if (opts.endEventId !== undefined && opts.endPhrase !== undefined) {
      throw new Error("Specify either 'endEventId' or 'endPhrase' for overlay end anchor, not both");
    }
    if (opts.endPhrase !== undefined) {
      const ctx = resolvePhraseInNode(file, endRefNodeId, assertNonEmptyId(opts.endPhrase, "endPhrase"), {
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
    throw new Error("Overlay requires either 'duration' or 'endNodeId' (or a media source with 'out'/asset duration)");
  }

  return {
    startRefNodeId,
    startEventId,
    startEdge,
    startOffset,
    startFallbackOffset,
    duration,
    endRefNodeId,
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

function isNodeSpec(value: SwitchOptionInput | NodeSpec): value is NodeSpec {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    typeof (value as NodeSpec).kind === "string" &&
    VALID_NODE_KINDS.has((value as NodeSpec).kind)
  );
}

// ---------------------------------------------------------------------------
// Public Cutfile Authoring API
// ---------------------------------------------------------------------------

/**
 * Insert a raw `NodeSpec` subtree into the unified Cutfile `nodes` tree under
 * `parentId` (defaults to `film.root_node_id`) or `overlayId`.
 */
export function addNode(file: Cutfile, opts: AddNodeOptions): AddNodeResult {
  if (!opts || typeof opts.node !== "object" || opts.node === null) {
    throw new TypeError("addNode requires a 'node' specification object");
  }
  const nodeId = assertNonEmptyId(opts.node.id, "node.id");

  return withTransaction(file, () => {
    const overlayId = opts.overlayId ?? opts.node.overlay_id ?? null;
    const parentId =
      overlayId !== null
        ? null
        : opts.parentId !== undefined
          ? opts.parentId
          : opts.node.parent_id !== undefined
            ? opts.node.parent_id
            : file.getFilm().root_node_id;

    if (parentId !== null) {
      requireNode(file, parentId);
    }
    if (overlayId !== null && !file.getOverlay(overlayId)) {
      throw new Error(`Overlay '${overlayId}' does not exist`);
    }

    const allowedIds = new Set<string>();
    if (opts.overwrite && file.getNode(nodeId)) {
      const existingTree = loadNodeSpecTree(file, nodeId);
      for (const nid of collectAllNodeIds([existingTree])) {
        allowedIds.add(nid);
      }
      file.deleteNode(nodeId);
    }

    validateNodeSpecs(file, [opts.node], allowedIds);

    const ord = prepareSiblingInsertOrd(file, parentId, overlayId, opts.atOrd);
    const spec: NodeSpec = {
      ...opts.node,
      parent_id: parentId,
      overlay_id: overlayId,
      ord,
      option_key: opts.optionKey !== undefined ? opts.optionKey : (opts.node.option_key ?? null),
    };
    file.putNode(spec);

    return {
      nodeId,
      parentId,
      overlayId,
      ord,
      kind: spec.kind,
      nodeIds: collectAllNodeIds([spec]),
    };
  });
}

/**
 * Create a new beat/clip (`media`, `audio.fade -> media`, `card`, or single-beat `stack`)
 * and append or insert it into a parent `sequence` (defaults to `film.root_node_id`).
 */
export function addBeat(file: Cutfile, opts: AddBeatOptions): AddBeatResult {
  const nodeId = assertNonEmptyId(opts.nodeId ?? opts.id, "nodeId");
  const parentId =
    opts.parentId !== undefined ? assertNonEmptyId(opts.parentId, "parentId") : file.getFilm().root_node_id;

  return withTransaction(file, () => {
    requireNode(file, parentId);
    if (file.getNode(nodeId)) {
      throw new Error(`Node '${nodeId}' already exists. Choose a unique nodeId or use addSwitch()/addOption().`);
    }

    const { duration, node } = buildClipNodeSpec(file, nodeId, opts);
    const ord = prepareSiblingInsertOrd(file, parentId, null, opts.atOrd);

    file.putNode({
      ...node,
      parent_id: parentId,
      overlay_id: null,
      ord,
      option_key: opts.optionKey ?? node.option_key ?? null,
    });

    return {
      nodeId: node.id,
      parentId,
      ord,
      kind: node.kind,
      duration: duration.toTuple(),
      nodeIds: collectAllNodeIds([node]),
    };
  });
}

/**
 * Create a `sequence` container node (plays children sequentially in time).
 */
export function addSequence(file: Cutfile, opts: AddSequenceOptions): AddSequenceResult {
  const nodeId = assertNonEmptyId(opts.id ?? opts.nodeId, "id");

  return withTransaction(file, () => {
    if (file.getNode(nodeId)) {
      throw new Error(`Sequence node '${nodeId}' already exists`);
    }
    const parentId = opts.parentId !== undefined ? opts.parentId : opts.setAsRoot ? null : file.getFilm().root_node_id;
    if (parentId !== null) {
      requireNode(file, parentId);
    }

    const children = opts.children ?? [];
    const seqNode: NodeSpec = {
      id: nodeId,
      kind: "sequence",
      layer: opts.layer ?? 0,
      option_key: opts.optionKey ?? null,
      children,
      meta: opts.meta ?? {},
    };
    validateNodeSpecs(file, [seqNode], new Set());

    const ord = prepareSiblingInsertOrd(file, parentId, null, opts.atOrd);
    file.putNode({
      ...seqNode,
      parent_id: parentId,
      overlay_id: null,
      ord,
    });

    if (opts.setAsRoot) {
      file.updateFilm({ root_node_id: nodeId });
    }

    return {
      nodeId,
      parentId,
      ord,
      childCount: children.length,
    };
  });
}

/**
 * Create a `stack` container node (plays children simultaneously layered in time).
 */
export function addStack(file: Cutfile, opts: AddStackOptions): AddStackResult {
  const nodeId = assertNonEmptyId(opts.id ?? opts.nodeId, "id");

  return withTransaction(file, () => {
    if (file.getNode(nodeId)) {
      throw new Error(`Stack node '${nodeId}' already exists`);
    }
    const parentId = opts.parentId !== undefined ? opts.parentId : opts.setAsRoot ? null : file.getFilm().root_node_id;
    if (parentId !== null) {
      requireNode(file, parentId);
    }

    const dur =
      opts.duration !== undefined && opts.duration !== null
        ? assertNonNegativeTime(toRationalTime(opts.duration, "duration"), "duration")
        : null;

    const children = opts.children ?? [];
    const stackNode: NodeSpec = {
      id: nodeId,
      kind: "stack",
      layer: opts.layer ?? 0,
      duration: dur ? dur.toObject() : null,
      option_key: opts.optionKey ?? null,
      children,
      meta: opts.meta ?? {},
    };
    validateNodeSpecs(file, [stackNode], new Set());

    const ord = prepareSiblingInsertOrd(file, parentId, null, opts.atOrd);
    file.putNode({
      ...stackNode,
      parent_id: parentId,
      overlay_id: null,
      ord,
    });

    if (opts.setAsRoot) {
      file.updateFilm({ root_node_id: nodeId });
    }

    return {
      nodeId,
      parentId,
      ord,
      duration: dur ? dur.toTuple() : null,
      childCount: children.length,
    };
  });
}

/**
 * Create a `switch` option-space knob node inside a parent OR wrap an existing node
 * in place (`wrapNodeId`) into a `switch`, preserving the original as `wrapOptionKey` (`'v1'`).
 */
export function addSwitch(file: Cutfile, opts: AddSwitchOptions): AddSwitchResult {
  const switchId = assertNonEmptyId(opts.switchId ?? opts.id, "switchId");

  return withTransaction(file, () => {
    if (file.getNode(switchId)) {
      throw new Error(`Switch node '${switchId}' already exists`);
    }

    const film = file.getFilm();
    const optionKeys: string[] = [];
    const seenKeys = new Set<string>();
    const params: Record<string, unknown> = { ...(opts.params ?? {}) };
    if (opts.label !== undefined) {
      params.label = opts.label;
    }

    let parentId: string | null = null;
    let overlayId: string | null = null;
    let ord = 0;
    let layer = opts.layer ?? 0;
    let switchOptionKey: string | null = opts.optionKey ?? null;
    let wrappedNode: NodeRecord | null = null;
    let wrapOptionKey: string | null = null;

    if (opts.wrapNodeId !== undefined) {
      const wrapId = assertNonEmptyId(opts.wrapNodeId, "wrapNodeId");
      wrappedNode = requireNode(file, wrapId);
      wrapOptionKey =
        opts.wrapOptionKey !== undefined ? assertNonEmptyId(opts.wrapOptionKey, "wrapOptionKey") : "v1";
      parentId = wrappedNode.parent_id;
      overlayId = wrappedNode.overlay_id;
      ord = wrappedNode.ord;
      layer = opts.layer ?? wrappedNode.layer;
      switchOptionKey = opts.optionKey !== undefined ? opts.optionKey : wrappedNode.option_key;
      optionKeys.push(wrapOptionKey);
      seenKeys.add(wrapOptionKey);
    } else {
      overlayId = opts.overlayId ?? null;
      parentId =
        overlayId !== null
          ? null
          : opts.parentId !== undefined
            ? opts.parentId
            : opts.setAsRoot
              ? null
              : film.root_node_id;
      if (parentId !== null) {
        requireNode(file, parentId);
      }
      if (overlayId !== null && !file.getOverlay(overlayId)) {
        throw new Error(`Overlay '${overlayId}' does not exist`);
      }
      ord = prepareSiblingInsertOrd(file, parentId, overlayId, opts.atOrd);
    }

    // Prepare additional options before mutating DB so errors roll back cleanly
    const preparedOptions: Array<{ key: string; spec: NodeSpec }> = [];
    const reserved = new Set<string>([switchId]);
    if (opts.options && opts.options.length > 0) {
      for (let i = 0; i < opts.options.length; i++) {
        const raw = opts.options[i];
        let key: string;
        let spec: NodeSpec;

        if (isNodeSpec(raw)) {
          key = assertNonEmptyId(raw.option_key ?? raw.id, `options[${i}].option_key`);
          spec = { ...raw, option_key: key };
          validateNodeSpecs(file, [spec], new Set());
        } else {
          key = assertNonEmptyId(raw.optionKey ?? raw.key, `options[${i}].optionKey`);
          const childId =
            raw.nodeId !== undefined
              ? assertNonEmptyId(raw.nodeId, `options[${i}].nodeId`)
              : allocateUniqueNodeId(file, `${switchId}_${key}`, reserved);
          const built = buildClipNodeSpec(file, childId, raw);
          spec = { ...built.node, option_key: key };
        }

        if (seenKeys.has(key)) {
          throw new Error(`Duplicate option_key '${key}' on switch '${switchId}'`);
        }
        seenKeys.add(key);
        optionKeys.push(key);
        preparedOptions.push({ key, spec });
      }
    }

    let activeOption: string | null = null;
    if (opts.activeOption !== undefined) {
      activeOption = assertNonEmptyId(opts.activeOption, "activeOption");
      if (optionKeys.length > 0 && !seenKeys.has(activeOption)) {
        throw new Error(
          `activeOption '${activeOption}' is not one of the options [${optionKeys.join(", ")}] on switch '${switchId}'`
        );
      }
    } else if (optionKeys.length > 0) {
      activeOption = optionKeys[0];
    }

    // Insert the switch node
    file.putNode({
      id: switchId,
      parent_id: parentId,
      overlay_id: overlayId,
      ord,
      kind: "switch",
      layer,
      option_key: switchOptionKey,
      active_option: activeOption,
      params,
      meta: opts.meta ?? {},
    });

    // Reparent wrapped node underneath the switch
    let nextChildOrd = 0;
    if (wrappedNode && wrapOptionKey) {
      file.db
        .prepare(`UPDATE nodes SET parent_id = ?, overlay_id = NULL, ord = 0, option_key = ? WHERE id = ?`)
        .run(switchId, wrapOptionKey, wrappedNode.id);
      nextChildOrd = 1;

      if (opts.reanchorOverlays !== false) {
        file.db
          .prepare(`UPDATE overlays SET start_ref_node_id = ? WHERE start_ref_node_id = ?`)
          .run(switchId, wrappedNode.id);
        file.db
          .prepare(`UPDATE overlays SET end_ref_node_id = ? WHERE end_ref_node_id = ?`)
          .run(switchId, wrappedNode.id);
      }

      if (film.root_node_id === wrappedNode.id) {
        file.updateFilm({ root_node_id: switchId });
      }
    } else if (opts.setAsRoot) {
      file.updateFilm({ root_node_id: switchId });
    }

    // Attach any initial option children
    for (const opt of preparedOptions) {
      file.putNode({
        ...opt.spec,
        parent_id: switchId,
        overlay_id: null,
        ord: nextChildOrd++,
        option_key: opt.key,
      });
    }

    return {
      switchId,
      parentId,
      overlayId,
      ord,
      activeOption,
      options: optionKeys,
    };
  });
}

/**
 * Attach a new competing option child (`option_key`) to an existing `switch` node,
 * optionally activating it immediately (`activate: true`).
 */
export function addOption(file: Cutfile, opts: AddOptionOptions): AddOptionResult {
  const switchId = assertNonEmptyId(opts.switchId, "switchId");

  return withTransaction(file, () => {
    const sw = requireNode(file, switchId);
    if (sw.kind !== "switch") {
      throw new Error(`Node '${switchId}' has kind '${sw.kind}', expected 'switch'`);
    }

    const existingChildren = file.listChildren(switchId);
    const existingByKey = new Map<string, NodeRecord>();
    for (const c of existingChildren) {
      const k = c.option_key ?? c.id;
      existingByKey.set(k, c);
    }

    let optionKey: string;
    const rawKey = opts.optionKey ?? opts.key;
    if (rawKey !== undefined) {
      optionKey = assertNonEmptyId(rawKey, "optionKey");
      if (existingByKey.has(optionKey) && !opts.overwrite) {
        throw new Error(
          `Option '${optionKey}' already exists on switch '${switchId}' (pass overwrite: true to replace it)`
        );
      }
    } else {
      let maxNum = 0;
      for (const k of existingByKey.keys()) {
        const m = /^v(\d+)$/.exec(k);
        if (m) {
          const n = Number(m[1]);
          if (n > maxNum) maxNum = n;
        }
      }
      let next = Math.max(1, maxNum + 1);
      while (existingByKey.has(`v${next}`)) next++;
      optionKey = `v${next}`;
    }

    const allowedNodeIds = new Set<string>();
    const existingOpt = existingByKey.get(optionKey);
    if (opts.overwrite && existingOpt) {
      const oldTree = loadNodeSpecTree(file, existingOpt.id);
      for (const nid of collectAllNodeIds([oldTree])) allowedNodeIds.add(nid);
      file.deleteNode(existingOpt.id);
    }

    const reserved = new Set<string>();
    const childId =
      opts.nodeId !== undefined
        ? assertNonEmptyId(opts.nodeId, "nodeId")
        : opts.node?.id !== undefined
          ? assertNonEmptyId(opts.node.id, "node.id")
          : allocateUniqueNodeId(file, `${switchId}_${optionKey}`, reserved);

    const { duration, node } = buildClipNodeSpec(file, childId, opts, allowedNodeIds);
    const ord = prepareSiblingInsertOrd(file, switchId, null, opts.atOrd);

    file.putNode({
      ...node,
      parent_id: switchId,
      overlay_id: null,
      ord,
      option_key: optionKey,
    });

    const shouldActivate = opts.activate === true || sw.active_option === null || sw.active_option.length === 0;
    if (shouldActivate) {
      file.setActiveOption(switchId, optionKey);
    }

    return {
      switchId,
      optionKey,
      nodeId: node.id,
      activated: shouldActivate,
      duration: duration.toTuple(),
      nodeIds: collectAllNodeIds([node]),
    };
  });
}

/**
 * Persist the active option on a `switch` node.
 */
export function setActiveOption(file: Cutfile, switchId: string, optionKey: string): SetActiveOptionResult {
  const swId = assertNonEmptyId(switchId, "switchId");
  const key = assertNonEmptyId(optionKey, "optionKey");
  file.setActiveOption(swId, key);
  return { switchId: swId, activeOption: key };
}

/**
 * Trim a clip node's `in`/`out`/`duration` (or relative `trimStart`/`trimEnd`) in place,
 * OR non-destructively via `asNewOptionKey` (cloning into a competing option inside a `switch`,
 * automatically wrapping the node into a `switch` if it isn't already inside one).
 */
export function trimNode(file: Cutfile, opts: TrimNodeOptions): TrimNodeResult {
  const requestedNodeId = assertNonEmptyId(opts.nodeId, "nodeId");

  const hasAbsIn = opts.in !== undefined;
  const hasAbsOut = opts.out !== undefined;
  const hasTrimStart = opts.trimStart !== undefined;
  const hasTrimEnd = opts.trimEnd !== undefined;
  const hasDuration = opts.duration !== undefined;

  if (!hasAbsIn && !hasAbsOut && !hasTrimStart && !hasTrimEnd && !hasDuration) {
    throw new Error(
      `trimNode('${requestedNodeId}') requires at least one of 'in', 'out', 'trimStart', 'trimEnd', or 'duration'`
    );
  }
  if ((hasAbsIn || hasAbsOut) && (hasTrimStart || hasTrimEnd)) {
    throw new Error("Cannot combine absolute 'in'/'out' with relative 'trimStart'/'trimEnd' in the same trimNode call");
  }

  return withTransaction(file, () => {
    const requestedRec = requireNode(file, requestedNodeId);
    let sourceRec: NodeRecord = requestedRec;
    let enclosingSwitchId: string | null = null;
    let sourceOptionKey: string | null = requestedRec.option_key;

    if (requestedRec.kind === "switch") {
      enclosingSwitchId = requestedRec.id;
      const children = file.listChildren(requestedRec.id);
      if (children.length === 0) {
        throw new Error(`Switch '${requestedRec.id}' has no option children to trim`);
      }
      const keyToFind = opts.optionKey ?? requestedRec.active_option ?? children[0].option_key ?? children[0].id;
      const found = children.find((c) => (c.option_key ?? c.id) === keyToFind);
      if (!found) {
        throw new Error(`Option '${keyToFind}' does not exist on switch '${requestedRec.id}'`);
      }
      sourceRec = found;
      sourceOptionKey = found.option_key ?? found.id;
    } else if (requestedRec.parent_id !== null) {
      const parentRec = file.getNode(requestedRec.parent_id);
      if (parentRec && parentRec.kind === "switch") {
        enclosingSwitchId = parentRec.id;
      }
    }

    const origSpec = loadNodeSpecTree(file, sourceRec.id);
    const prevDuration = computeNodeSpecDuration(origSpec);
    const creatingNewOption = opts.asNewOptionKey !== undefined;
    const newOptionKey = creatingNewOption ? assertNonEmptyId(opts.asNewOptionKey, "asNewOptionKey") : null;

    let workingSpec: NodeSpec;
    if (creatingNewOption && newOptionKey !== null) {
      const reserved = new Set<string>();
      const clonedRootId = allocateUniqueNodeId(file, `${sourceRec.id}_${newOptionKey}`, reserved);
      workingSpec = cloneNodeSpecTreeWithFreshIds(file, origSpec, clonedRootId, reserved, clonedRootId);
    } else {
      workingSpec = origSpec;
    }

    const mediaNodes = collectAllMediaNodes(workingSpec, opts.assetId);
    let newDuration: RationalTime;
    const mediaUpdates: Array<{ node: NodeSpec; newIn: RationalTime; newOut: RationalTime }> = [];

    if (hasTrimStart || hasTrimEnd) {
      const trimStart = hasTrimStart ? toRationalTime(opts.trimStart!, "trimStart") : RationalTime.ZERO;
      const trimEnd = hasTrimEnd ? toRationalTime(opts.trimEnd!, "trimEnd") : RationalTime.ZERO;
      newDuration = hasDuration
        ? assertPositiveTime(toRationalTime(opts.duration!, "duration"), "duration")
        : assertPositiveTime(prevDuration.sub(trimStart).sub(trimEnd), "trimmed duration");

      for (const m of mediaNodes) {
        const oldIn = m.in != null ? RationalTime.from(m.in) : RationalTime.ZERO;
        const rate = m.rate != null ? RationalTime.from(m.rate) : RationalTime.ONE;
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
          `Node '${sourceRec.id}' has no matching media nodes to trim by 'in'/'out'; specify 'duration' instead`
        );
      }

      const primary = mediaNodes[0];
      const primaryRate = primary.rate != null ? RationalTime.from(primary.rate) : RationalTime.ONE;
      const primaryOldIn = primary.in != null ? RationalTime.from(primary.in) : RationalTime.ZERO;
      const primaryOldOut =
        primary.out != null ? RationalTime.from(primary.out) : primaryOldIn.add(prevDuration.mul(primaryRate));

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
        const rate = m.rate != null ? RationalTime.from(m.rate) : RationalTime.ONE;
        const oldIn = m.in != null ? RationalTime.from(m.in) : RationalTime.ZERO;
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
        const oldIn = m.in != null ? RationalTime.from(m.in) : RationalTime.ZERO;
        const rate = m.rate != null ? RationalTime.from(m.rate) : RationalTime.ONE;
        const newOut = oldIn.add(newDuration.mul(rate));
        mediaUpdates.push({ node: m, newIn: oldIn, newOut });
      }
    }

    const shouldSetRootDuration =
      workingSpec.duration != null ||
      workingSpec.kind === "card" ||
      workingSpec.kind === "code" ||
      workingSpec.kind === "3d" ||
      workingSpec.kind === "gen" ||
      (workingSpec.kind === "stack" && mediaNodes.length === 0);

    const mergedMeta: MetaObject = opts.meta ? { ...(workingSpec.meta ?? {}), ...opts.meta } : (workingSpec.meta ?? {});

    if (creatingNewOption && newOptionKey !== null) {
      // Apply updates to the cloned subtree
      for (const u of mediaUpdates) {
        u.node.in = u.newIn.toObject();
        u.node.out = u.newOut.toObject();
        if (u.node.duration != null) {
          u.node.duration = newDuration.toObject();
        }
      }
      if (shouldSetRootDuration) {
        workingSpec.duration = newDuration.toObject();
      }
      workingSpec.meta = mergedMeta;

      let switchId = enclosingSwitchId;
      if (switchId === null) {
        // Auto-wrap sourceRec into a new switch
        const origKey = opts.originalOptionKey ?? "v1";
        if (origKey === newOptionKey) {
          throw new Error(
            `asNewOptionKey '${newOptionKey}' collides with originalOptionKey '${origKey}' when wrapping node '${sourceRec.id}'`
          );
        }
        const reserved = new Set<string>();
        const targetSwitchId =
          opts.switchId !== undefined
            ? assertNonEmptyId(opts.switchId, "switchId")
            : allocateUniqueNodeId(file, `${sourceRec.id}_switch`, reserved);
        const wrapped = addSwitch(file, {
          switchId: targetSwitchId,
          wrapNodeId: sourceRec.id,
          wrapOptionKey: origKey,
        });
        switchId = wrapped.switchId;
      } else {
        // Check duplicate option_key on existing switch
        const dup = file.db
          .prepare(`SELECT 1 FROM nodes WHERE parent_id = ? AND option_key = ?`)
          .get(switchId, newOptionKey);
        if (dup) {
          throw new Error(`Option '${newOptionKey}' already exists on switch '${switchId}'`);
        }
      }

      const ord = prepareSiblingInsertOrd(file, switchId, null);
      file.putNode({
        ...workingSpec,
        parent_id: switchId,
        overlay_id: null,
        ord,
        option_key: newOptionKey,
      });

      const activated = opts.activate === true;
      if (activated) {
        file.setActiveOption(switchId, newOptionKey);
      }

      return {
        nodeId: requestedNodeId,
        targetNodeId: workingSpec.id,
        switchId,
        optionKey: newOptionKey,
        createdNewOption: true,
        activated,
        previousDuration: prevDuration.toTuple(),
        duration: newDuration.toTuple(),
      };
    }

    // In-place mutation
    if (shouldSetRootDuration) {
      file.db
        .prepare(`UPDATE nodes SET duration_num = ?, duration_den = ?, meta = ? WHERE id = ?`)
        .run(Number(newDuration.num), Number(newDuration.den), JSON.stringify(mergedMeta), sourceRec.id);
    } else if (opts.meta) {
      file.db.prepare(`UPDATE nodes SET meta = ? WHERE id = ?`).run(JSON.stringify(mergedMeta), sourceRec.id);
    }

    const updateMediaStmt = file.db.prepare(
      `UPDATE nodes SET in_num = ?, in_den = ?, out_num = ?, out_den = ? WHERE id = ?`
    );
    const updateMediaDurStmt = file.db.prepare(`UPDATE nodes SET duration_num = ?, duration_den = ? WHERE id = ?`);
    for (const u of mediaUpdates) {
      updateMediaStmt.run(
        Number(u.newIn.num),
        Number(u.newIn.den),
        Number(u.newOut.num),
        Number(u.newOut.den),
        u.node.id
      );
      if (u.node.duration != null) {
        updateMediaDurStmt.run(Number(newDuration.num), Number(newDuration.den), u.node.id);
      }
    }

    const activated =
      enclosingSwitchId !== null
        ? file.getNode(enclosingSwitchId)?.active_option === sourceOptionKey
        : true;

    return {
      nodeId: requestedNodeId,
      targetNodeId: sourceRec.id,
      switchId: enclosingSwitchId,
      optionKey: sourceOptionKey,
      createdNewOption: false,
      activated,
      previousDuration: prevDuration.toTuple(),
      duration: newDuration.toTuple(),
    };
  });
}

/**
 * Split a clip node inside a `sequence` at a rational local offset (`at`) or spoken phrase
 * (`phrase`) into two consecutive sibling nodes, shifting subsequent `ord` values and
 * re-anchoring overlays cleanly.
 */
export function splitNode(file: Cutfile, opts: SplitNodeOptions): SplitNodeResult {
  const nodeId = assertNonEmptyId(opts.nodeId, "nodeId");

  if (opts.at === undefined && opts.phrase === undefined) {
    throw new Error(`splitNode('${nodeId}') requires either 'at' (local offset) or 'phrase'`);
  }
  if (opts.at !== undefined && opts.phrase !== undefined) {
    throw new Error(`splitNode('${nodeId}') accepts either 'at' or 'phrase', not both`);
  }

  return withTransaction(file, () => {
    const leftRec = requireNode(file, nodeId);
    if (leftRec.parent_id === null) {
      throw new Error(`Node '${nodeId}' has no parent sequence and cannot be split in place`);
    }
    const parentRec = requireNode(file, leftRec.parent_id);
    if (parentRec.kind !== "sequence") {
      throw new Error(
        `Node '${nodeId}' is a child of '${parentRec.id}' (kind='${parentRec.kind}'); splitNode requires a parent 'sequence'`
      );
    }
    if (leftRec.kind === "sequence" || leftRec.kind === "switch") {
      throw new Error(`splitNode('${nodeId}') cannot split a '${leftRec.kind}' node directly; target a clip node`);
    }

    const origSpec = loadNodeSpecTree(file, nodeId);
    const totalDuration = computeNodeSpecDuration(origSpec);
    if (totalDuration.lte(RationalTime.ZERO)) {
      throw new RangeError(`Node '${nodeId}' has non-positive duration ${totalDuration.toString()} and cannot be split`);
    }

    let splitOffset: RationalTime;
    let matchedEventId: string | undefined;

    if (opts.phrase !== undefined) {
      const phrase = assertNonEmptyId(opts.phrase, "phrase");
      const phraseEdge = opts.phraseEdge !== undefined ? assertEdge(opts.phraseEdge, "phraseEdge") : "start";
      const phraseOffset =
        opts.phraseOffset !== undefined ? toRationalTime(opts.phraseOffset, "phraseOffset") : RationalTime.ZERO;

      const ctx = resolvePhraseInNode(file, nodeId, phrase, {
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

    if (splitOffset.lte(RationalTime.ZERO) || splitOffset.gte(totalDuration)) {
      throw new RangeError(
        `Split offset ${splitOffset.toString()} (${splitOffset.toSeconds().toFixed(3)}s) must lie strictly inside node '${nodeId}' duration (0, ${totalDuration.toString()} = ${totalDuration.toSeconds().toFixed(3)}s)`
      );
    }

    // Choose rightNodeId
    const reserved = new Set<string>();
    let rightNodeId: string;
    if (opts.rightNodeId !== undefined) {
      rightNodeId = assertNonEmptyId(opts.rightNodeId, "rightNodeId");
      if (file.getNode(rightNodeId)) {
        throw new Error(`rightNodeId '${rightNodeId}' already exists`);
      }
      reserved.add(rightNodeId);
    } else {
      rightNodeId = allocateUniqueNodeId(file, `${nodeId}_b`, reserved);
    }

    const leftDuration = splitOffset;
    const rightDuration = totalDuration.sub(splitOffset);
    const leftOrd = leftRec.ord;

    // 1. Update left node & its media descendants in place (preserving IDs & locks)
    const origMediaNodes = collectAllMediaNodes(origSpec);
    const shouldUpdateExplicitDuration =
      origSpec.duration != null ||
      origSpec.kind === "card" ||
      origSpec.kind === "code" ||
      origSpec.kind === "3d" ||
      origSpec.kind === "gen" ||
      (origSpec.kind === "stack" && origMediaNodes.length === 0);

    if (shouldUpdateExplicitDuration) {
      const leftMeta = opts.metaLeft ? { ...leftRec.meta, ...opts.metaLeft } : leftRec.meta;
      file.db
        .prepare(`UPDATE nodes SET duration_num = ?, duration_den = ?, meta = ? WHERE id = ?`)
        .run(Number(leftDuration.num), Number(leftDuration.den), JSON.stringify(leftMeta), nodeId);
    } else if (opts.metaLeft) {
      const leftMeta = { ...leftRec.meta, ...opts.metaLeft };
      file.db.prepare(`UPDATE nodes SET meta = ? WHERE id = ?`).run(JSON.stringify(leftMeta), nodeId);
    }

    const updateMediaOutStmt = file.db.prepare(`UPDATE nodes SET out_num = ?, out_den = ? WHERE id = ?`);
    const updateNodeDurStmt = file.db.prepare(`UPDATE nodes SET duration_num = ?, duration_den = ? WHERE id = ?`);
    for (const m of origMediaNodes) {
      const mIn = m.in != null ? RationalTime.from(m.in) : RationalTime.ZERO;
      const rate = m.rate != null ? RationalTime.from(m.rate) : RationalTime.ONE;
      const newOut = mIn.add(leftDuration.mul(rate));
      updateMediaOutStmt.run(Number(newOut.num), Number(newOut.den), m.id);
      if (m.duration != null) {
        updateNodeDurStmt.run(Number(leftDuration.num), Number(leftDuration.den), m.id);
      }
    }

    // Also shorten any inner card/code/3d/gen children of a stack that had explicit duration
    if (origSpec.kind === "stack" && origSpec.children) {
      for (const ch of origSpec.children) {
        if (ch.kind !== "media" && ch.duration != null) {
          updateNodeDurStmt.run(Number(leftDuration.num), Number(leftDuration.den), ch.id);
        }
      }
    }

    // 2. Clone into right node shifted by splitOffset
    const idMap = new Map<string, string>();
    const rightSpec = cloneNodeSpecTreeWithFreshIds(file, origSpec, rightNodeId, reserved, rightNodeId, idMap);
    const rightMediaNodes = collectAllMediaNodes(rightSpec);
    for (const m of rightMediaNodes) {
      const oldIn = m.in != null ? RationalTime.from(m.in) : RationalTime.ZERO;
      const rate = m.rate != null ? RationalTime.from(m.rate) : RationalTime.ONE;
      const newIn = oldIn.add(splitOffset.mul(rate));
      const newOut = newIn.add(rightDuration.mul(rate));
      m.in = newIn.toObject();
      m.out = newOut.toObject();
      if (m.duration != null) {
        m.duration = rightDuration.toObject();
      }
    }
    if (shouldUpdateExplicitDuration) {
      rightSpec.duration = rightDuration.toObject();
    }
    if (rightSpec.kind === "stack" && rightSpec.children) {
      for (const ch of rightSpec.children) {
        if (ch.kind !== "media" && ch.duration != null) {
          ch.duration = rightDuration.toObject();
        }
      }
    }
    rightSpec.meta = opts.metaRight ? { ...leftRec.meta, ...opts.metaRight } : { ...leftRec.meta };

    // 3. Insert rightSpec immediately after leftRec in parent sequence
    const rightOrd = prepareSiblingInsertOrd(file, parentRec.id, null, leftOrd + 1);
    file.putNode({
      ...rightSpec,
      parent_id: parentRec.id,
      overlay_id: null,
      ord: rightOrd,
    });

    // 4. Re-anchor overlays seamlessly when events moved into rightSpec or end_ref_node_id targeted end edge
    if (opts.reanchorOverlays !== false) {
      const trackedIds = Array.from(idMap.keys());
      const placeholders = trackedIds.map(() => "?").join(", ");
      const overlays = file.db
        .prepare(
          `SELECT * FROM overlays WHERE start_ref_node_id IN (${placeholders}) OR end_ref_node_id IN (${placeholders})`
        )
        .all(...trackedIds, ...trackedIds) as Record<string, unknown>[];

      const origActiveMedia = collectActiveMediaNodes(origSpec);
      const findMediaWindow = (assetId: string) => {
        const m = origActiveMedia.find((n) => n.asset_id === assetId && n.in != null);
        if (!m || m.in == null) return null;
        const mIn = RationalTime.from(m.in);
        const rate = m.rate != null ? RationalTime.from(m.rate) : RationalTime.ONE;
        const splitMediaPt = mIn.add(splitOffset.mul(rate));
        return { mIn, rate, splitMediaPt };
      };

      for (const ov of overlays) {
        const ovId = String(ov.id);
        const startRef = String(ov.start_ref_node_id);
        const mappedStartRight = idMap.get(startRef);

        if (mappedStartRight && ov.start_event_id) {
          const ev = file.getEvent(String(ov.start_event_id));
          if (ev) {
            const win = findMediaWindow(ev.asset_id);
            if (win) {
              const evPt =
                String(ov.start_edge ?? "start") === "end"
                  ? RationalTime.from(ev.out)
                  : RationalTime.from(ev.in);
              if (evPt.gte(win.splitMediaPt)) {
                let fbNum: number | null = ov.start_fallback_num != null ? Number(ov.start_fallback_num) : null;
                let fbDen: number | null = ov.start_fallback_den != null ? Number(ov.start_fallback_den) : null;
                if (fbNum !== null && fbDen !== null) {
                  const newFb = new RationalTime(fbNum, fbDen).sub(splitOffset).max(RationalTime.ZERO);
                  fbNum = Number(newFb.num);
                  fbDen = Number(newFb.den);
                }
                file.db
                  .prepare(
                    `UPDATE overlays SET start_ref_node_id = ?, start_fallback_num = ?, start_fallback_den = ? WHERE id = ?`
                  )
                  .run(mappedStartRight, fbNum, fbDen, ovId);
              }
            }
          }
        }

        const endRef = ov.end_ref_node_id != null ? String(ov.end_ref_node_id) : null;
        const mappedEndRight = endRef ? idMap.get(endRef) : undefined;
        if (mappedEndRight) {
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
                  file.db.prepare(`UPDATE overlays SET end_ref_node_id = ? WHERE id = ?`).run(mappedEndRight, ovId);
                }
              }
            }
          } else if (String(ov.end_edge ?? "end") === "end") {
            file.db.prepare(`UPDATE overlays SET end_ref_node_id = ? WHERE id = ?`).run(mappedEndRight, ovId);
          }
        }
      }
    }

    return {
      leftNodeId: nodeId,
      rightNodeId,
      parentId: parentRec.id,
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
 * Set an exact rational playback `rate` on a node's media nodes and optionally adjust
 * explicit duration proportionally (`adjustDuration: true` by default) to keep source `[in, out]` intact.
 */
export function setRetime(file: Cutfile, opts: SetRetimeOptions): SetRetimeResult {
  const requestedNodeId = assertNonEmptyId(opts.nodeId, "nodeId");
  const newRate = assertPositiveTime(toRationalTime(opts.rate, "rate"), "rate");
  const adjustDuration = opts.adjustDuration !== false;

  return withTransaction(file, () => {
    const requestedRec = requireNode(file, requestedNodeId);
    let targetRec: NodeRecord = requestedRec;

    if (requestedRec.kind === "switch") {
      const children = file.listChildren(requestedRec.id);
      if (children.length === 0) {
        throw new Error(`Switch '${requestedRec.id}' has no option children to retime`);
      }
      const key = opts.optionKey ?? requestedRec.active_option ?? children[0].option_key ?? children[0].id;
      const found = children.find((c) => (c.option_key ?? c.id) === key);
      if (!found) {
        throw new Error(`Option '${key}' does not exist on switch '${requestedRec.id}'`);
      }
      targetRec = found;
    }

    const spec = loadNodeSpecTree(file, targetRec.id);
    const mediaNodes = collectAllMediaNodes(spec, opts.assetId);

    if (mediaNodes.length === 0) {
      throw new Error(
        opts.assetId
          ? `Node '${targetRec.id}' has no media nodes for asset '${opts.assetId}'`
          : `Node '${targetRec.id}' has no media nodes to retime`
      );
    }

    const prevDuration = computeNodeSpecDuration(spec);
    let newDuration = prevDuration;

    if (adjustDuration) {
      const primary = mediaNodes[0];
      const oldRate = primary.rate != null ? RationalTime.from(primary.rate) : RationalTime.ONE;
      if (primary.in != null && primary.out != null) {
        const srcSpan = RationalTime.from(primary.out).sub(RationalTime.from(primary.in));
        newDuration = assertPositiveTime(srcSpan.div(newRate), "retimed duration");
      } else {
        newDuration = assertPositiveTime(prevDuration.mul(oldRate).div(newRate), "retimed duration");
      }

      const updateRateStmt = file.db.prepare(`UPDATE nodes SET rate_num = ?, rate_den = ? WHERE id = ?`);
      const updateDurStmt = file.db.prepare(`UPDATE nodes SET duration_num = ?, duration_den = ? WHERE id = ?`);

      for (const m of mediaNodes) {
        updateRateStmt.run(Number(newRate.num), Number(newRate.den), m.id);
        if (m.duration != null) {
          const mDur =
            m.in != null && m.out != null
              ? RationalTime.from(m.out).sub(RationalTime.from(m.in)).div(newRate)
              : newDuration;
          updateDurStmt.run(Number(mDur.num), Number(mDur.den), m.id);
        }
      }

      if (spec.duration != null && spec.kind !== "media") {
        updateDurStmt.run(Number(newDuration.num), Number(newDuration.den), targetRec.id);
      }
    } else {
      // Keep timeline duration fixed, adjust media node `out = in + duration * newRate`
      const updateRateOutStmt = file.db.prepare(
        `UPDATE nodes SET rate_num = ?, rate_den = ?, out_num = ?, out_den = ? WHERE id = ?`
      );
      for (const m of mediaNodes) {
        const mIn = m.in != null ? RationalTime.from(m.in) : RationalTime.ZERO;
        const mOut = mIn.add(prevDuration.mul(newRate));
        updateRateOutStmt.run(Number(newRate.num), Number(newRate.den), Number(mOut.num), Number(mOut.den), m.id);
      }
    }

    return {
      nodeId: requestedNodeId,
      targetNodeId: targetRec.id,
      rate: newRate.toTuple(),
      previousDuration: prevDuration.toTuple(),
      duration: newDuration.toTuple(),
      updatedNodeIds: mediaNodes.map((m) => m.id),
    };
  });
}

/**
 * Attach a B-roll `media` (video/av/image) overlay anchored to any node edge or spoken phrase
 * (auto-resolving `phrase` via `findPhraseEvents` + setting `start_fallback_offset` automatically),
 * with optional `transform` (`x`, `y`, `scale`, `opacity`, `crop`) wrapped in a `video.transform` op node.
 */
export function addBrollOverlay(file: Cutfile, opts: AddBrollOverlayOptions): AddOverlayResult {
  const overlayId = assertNonEmptyId(opts.overlayId, "overlayId");
  const assetId = assertNonEmptyId(opts.assetId, "assetId");
  const layer = opts.layer ?? 10;

  return withTransaction(file, () => {
    if (!opts.overwrite && file.getOverlay(overlayId)) {
      throw new Error(`Overlay '${overlayId}' already exists (pass overwrite: true to replace it)`);
    }

    const asset = requireAsset(file, assetId, ["video", "av", "image"]);
    const mediaIn =
      opts.in !== undefined ? assertNonNegativeTime(toRationalTime(opts.in, "in"), "in") : RationalTime.ZERO;
    const rate =
      opts.rate !== undefined ? assertPositiveTime(toRationalTime(opts.rate, "rate"), "rate") : RationalTime.ONE;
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
    const mediaOut = explicitOut ?? (anchors.duration ? mediaIn.add(anchors.duration.mul(rate)) : null);

    if (opts.overwrite) {
      file.db.prepare(`DELETE FROM nodes WHERE overlay_id = ?`).run(overlayId);
    }

    const reserved = new Set<string>();
    const transformParams = opts.transform ? normalizeVideoTransform(opts.transform) : null;
    const hasTransform = transformParams !== null && Object.keys(transformParams).length > 0;

    let rootNode: NodeSpec;
    if (hasTransform) {
      const transformNodeId = opts.overlayNodeId
        ? assertNonEmptyId(opts.overlayNodeId, "overlayNodeId")
        : allocateUniqueNodeId(file, `ov_${overlayId}_transform`, reserved);
      if (opts.overlayNodeId) {
        if (file.getNode(transformNodeId)) {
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
        children: [mediaNode],
      };
    } else {
      const mediaNodeId = opts.overlayNodeId
        ? assertNonEmptyId(opts.overlayNodeId, "overlayNodeId")
        : allocateUniqueNodeId(file, `ov_${overlayId}_media`, reserved);
      if (opts.overlayNodeId) {
        if (file.getNode(mediaNodeId)) {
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
      start_ref_node_id: anchors.startRefNodeId,
      start_event_id: anchors.startEventId,
      start_edge: anchors.startEdge,
      start_offset: anchors.startOffset.toObject(),
      start_fallback_offset: anchors.startFallbackOffset ? anchors.startFallbackOffset.toObject() : null,
      duration: anchors.duration ? anchors.duration.toObject() : null,
      end_ref_node_id: anchors.endRefNodeId,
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
      startRefNodeId: anchors.startRefNodeId,
      startEventId: anchors.startEventId,
      startFallbackOffset: anchors.startFallbackOffset ? anchors.startFallbackOffset.toTuple() : null,
      duration: anchors.duration ? anchors.duration.toTuple() : null,
    };
  });
}

/**
 * Embed HTML into `blobs`, register a `code` asset, and anchor a deterministic HTML/Canvas
 * overlay to any node edge or spoken phrase (`phrase` + automatic `start_fallback_offset`).
 * Validates that `window.renderFrame` is present unless `skipValidation: true`.
 */
export function addCodeOverlay(file: Cutfile, opts: AddCodeOverlayOptions): AddCodeOverlayResult {
  const overlayId = assertNonEmptyId(opts.overlayId, "overlayId");
  const layer = opts.layer ?? 20;

  if (opts.html === undefined && opts.assetId === undefined) {
    throw new Error(`addCodeOverlay('${overlayId}') requires either 'html' or an existing 'assetId'`);
  }

  return withTransaction(file, () => {
    if (!opts.overwrite && file.getOverlay(overlayId)) {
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
      file.db.prepare(`DELETE FROM nodes WHERE overlay_id = ?`).run(overlayId);
    }

    const reserved = new Set<string>();
    const nodeId = opts.overlayNodeId
      ? assertNonEmptyId(opts.overlayNodeId, "overlayNodeId")
      : allocateUniqueNodeId(file, `ov_${overlayId}_code`, reserved);
    if (opts.overlayNodeId && file.getNode(nodeId)) {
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
      start_ref_node_id: anchors.startRefNodeId,
      start_event_id: anchors.startEventId,
      start_edge: anchors.startEdge,
      start_offset: anchors.startOffset.toObject(),
      start_fallback_offset: anchors.startFallbackOffset ? anchors.startFallbackOffset.toObject() : null,
      duration: anchors.duration ? anchors.duration.toObject() : null,
      end_ref_node_id: anchors.endRefNodeId,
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
      startRefNodeId: anchors.startRefNodeId,
      startEventId: anchors.startEventId,
      startFallbackOffset: anchors.startFallbackOffset ? anchors.startFallbackOffset.toTuple() : null,
      duration: anchors.duration ? anchors.duration.toTuple() : null,
    };
  });
}

/**
 * Attach an audio music-bed overlay spanning `[startNodeId .. endNodeId]` (or explicit `duration`),
 * wrapped in `audio.fade` + optional `audio.mix_under_dialogue` ducking (`duck: true`, `baseDb`, `duckDb`).
 */
export function addMusicBed(file: Cutfile, opts: AddMusicBedOptions): AddMusicBedResult {
  const overlayId = assertNonEmptyId(opts.overlayId, "overlayId");
  const assetId = assertNonEmptyId(opts.assetId, "assetId");
  const startNodeId = assertNonEmptyId(opts.startNodeId, "startNodeId");
  const layer = opts.layer ?? 5;

  return withTransaction(file, () => {
    if (!opts.overwrite && file.getOverlay(overlayId)) {
      throw new Error(`Overlay '${overlayId}' already exists (pass overwrite: true to replace it)`);
    }

    requireAsset(file, assetId, ["audio", "av"]);
    requireNode(file, startNodeId);

    const startEdge = opts.startEdge !== undefined ? assertEdge(opts.startEdge, "startEdge") : "start";
    const startOffset =
      opts.startOffset !== undefined ? toRationalTime(opts.startOffset, "startOffset") : RationalTime.ZERO;

    let duration: RationalTime | null = null;
    let endRefNodeId: string | null = null;
    let endEdge: AnchorEdge | null = null;
    const endOffset = opts.endOffset !== undefined ? toRationalTime(opts.endOffset, "endOffset") : RationalTime.ZERO;

    if (opts.duration !== undefined) {
      duration = assertPositiveTime(toRationalTime(opts.duration, "duration"), "duration");
    } else {
      endRefNodeId = opts.endNodeId !== undefined ? assertNonEmptyId(opts.endNodeId, "endNodeId") : startNodeId;
      requireNode(file, endRefNodeId);
      endEdge = opts.endEdge !== undefined ? assertEdge(opts.endEdge, "endEdge") : "end";
    }

    const mediaIn =
      opts.in !== undefined ? assertNonNegativeTime(toRationalTime(opts.in, "in"), "in") : RationalTime.ZERO;
    const mediaOut = opts.out !== undefined ? toRationalTime(opts.out, "out") : null;
    if (mediaOut && mediaOut.lte(mediaIn)) {
      throw new RangeError(`out (${mediaOut.toString()}) must be > in (${mediaIn.toString()})`);
    }
    const rate =
      opts.rate !== undefined ? assertPositiveTime(toRationalTime(opts.rate, "rate"), "rate") : RationalTime.ONE;
    const fadeIn =
      opts.fadeIn !== undefined
        ? assertNonNegativeTime(toRationalTime(opts.fadeIn, "fadeIn"), "fadeIn")
        : DEFAULT_MUSIC_FADE_IN;
    const fadeOut =
      opts.fadeOut !== undefined
        ? assertNonNegativeTime(toRationalTime(opts.fadeOut, "fadeOut"), "fadeOut")
        : DEFAULT_MUSIC_FADE_OUT;

    const duck =
      opts.duck === true || (opts.duck !== false && (opts.baseDb !== undefined || opts.duckDb !== undefined));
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
      file.db.prepare(`DELETE FROM nodes WHERE overlay_id = ?`).run(overlayId);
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
        children: [current],
      };
    }

    const fadeNodeId =
      !duck && opts.nodeId
        ? assertNonEmptyId(opts.nodeId, "nodeId")
        : allocateUniqueNodeId(file, `ov_${overlayId}_fade`, reserved);
    if (!duck && opts.nodeId) {
      if (file.getNode(fadeNodeId)) {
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
      children: [current],
    };

    if (duck) {
      const duckNodeId = opts.nodeId
        ? assertNonEmptyId(opts.nodeId, "nodeId")
        : allocateUniqueNodeId(file, `ov_${overlayId}_duck`, reserved);
      if (opts.nodeId) {
        if (file.getNode(duckNodeId)) {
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
        children: [current],
      };
    }

    const overlaySpec: OverlaySpec = {
      id: overlayId,
      layer,
      start_ref_node_id: startNodeId,
      start_edge: startEdge,
      start_offset: startOffset.toObject(),
      duration: duration ? duration.toObject() : null,
      end_ref_node_id: endRefNodeId,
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
      startRefNodeId: startNodeId,
      endRefNodeId,
      ducked: duck,
    };
  });
}

/**
 * Remove a node (and cascade-delete its descendant subtree, locks, and dependent overlays).
 * Refuses to delete `film.root_node_id`.
 */
export function removeNode(
  file: Cutfile,
  nodeId: string,
  opts: RemoveNodeOptions = {}
): { nodeId: string; removed: boolean } {
  const id = assertNonEmptyId(nodeId, "nodeId");
  return withTransaction(file, () => {
    const film = file.getFilm();
    if (film.root_node_id === id) {
      throw new Error(`Cannot remove film root node '${id}'`);
    }
    const existing = file.getNode(id);
    if (!existing) {
      if (opts.ignoreMissing) {
        return { nodeId: id, removed: false };
      }
      throw new Error(`Node '${id}' does not exist`);
    }
    file.deleteNode(id);
    return { nodeId: id, removed: true };
  });
}

/**
 * Remove an overlay and cleanly delete all of its attached nodes.
 */
export function removeOverlay(
  file: Cutfile,
  overlayId: string,
  opts: RemoveOverlayOptions = {}
): { overlayId: string; removed: boolean } {
  const id = assertNonEmptyId(overlayId, "overlayId");
  return withTransaction(file, () => {
    const existing = file.getOverlay(id);
    if (!existing) {
      if (opts.ignoreMissing) {
        return { overlayId: id, removed: false };
      }
      throw new Error(`Overlay '${id}' does not exist`);
    }
    file.db.prepare(`DELETE FROM nodes WHERE overlay_id = ?`).run(id);
    file.deleteOverlay(id);
    return { overlayId: id, removed: true };
  });
}

/**
 * Set or shallow-merge the JSON `meta` column on any Cutfile entity (`film`, `asset`, `node`, `overlay`, `event`).
 */
export function setMeta(file: Cutfile, opts: SetMetaOptions): { target: MetaTargetKind; id: string; meta: MetaObject } {
  if (typeof opts.meta !== "object" || opts.meta === null || Array.isArray(opts.meta)) {
    throw new TypeError("setMeta: 'meta' must be a plain JSON object");
  }
  const merge = opts.merge !== false;

  return withTransaction(file, () => {
    const computeNext = (existing: MetaObject): MetaObject =>
      merge ? { ...existing, ...opts.meta } : { ...opts.meta };

    if (opts.target === "film") {
      const film = file.getFilm();
      const next = computeNext(film.meta);
      file.updateFilm({ meta: next });
      return { target: "film", id: film.id, meta: next };
    }

    const tableMap: Record<Exclude<MetaTargetKind, "film">, string> = {
      asset: "assets",
      node: "nodes",
      overlay: "overlays",
      event: "events",
    };
    const table = tableMap[opts.target];
    if (!table) {
      throw new TypeError(`Unsupported setMeta target: ${JSON.stringify(opts.target)}`);
    }

    const id = assertNonEmptyId(opts.id, "id");
    const row = file.db.prepare(`SELECT meta FROM ${table} WHERE id = ?`).get(id) as { meta: string } | undefined;
    if (!row) {
      throw new Error(`${opts.target} '${id}' does not exist`);
    }
    const next = computeNext(parseJson<MetaObject>(row.meta, {}));
    file.db.prepare(`UPDATE ${table} SET meta = ? WHERE id = ?`).run(JSON.stringify(next), id);
    return { target: opts.target, id, meta: next };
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
 * Declarative JSON Patch Engine for Cutfile (`.cut`).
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
          case "add_node":
            result = addNode(file, op);
            break;
          case "add_beat":
            result = addBeat(file, op);
            break;
          case "add_sequence":
            result = addSequence(file, op);
            break;
          case "add_stack":
            result = addStack(file, op);
            break;
          case "add_switch":
            result = addSwitch(file, op);
            break;
          case "add_option":
            result = addOption(file, op);
            break;
          case "set_active":
            result = setActiveOption(file, op.switchId, op.optionKey);
            break;
          case "trim_node":
            result = trimNode(file, op);
            break;
          case "split_node":
            result = splitNode(file, op);
            break;
          case "set_retime":
            result = setRetime(file, op);
            break;
          case "add_broll":
            result = addBrollOverlay(file, op);
            break;
          case "add_code_overlay":
            result = addCodeOverlay(file, op);
            break;
          case "add_music_bed":
            result = addMusicBed(file, op);
            break;
          case "remove_node":
            result = removeNode(file, op.nodeId, { ignoreMissing: op.ignoreMissing });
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
