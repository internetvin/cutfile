import type { Rational, RationalTime } from "./rational.ts";

export const CUTFILE_APP_ID = 0x43555431; // "CUT1"
export const CUTFILE_USER_VERSION = 1;
export const CUTFILE_SCHEMA_VERSION = "cutfile/v1";

export type AssetKind = "video" | "audio" | "av" | "image" | "code" | "3d" | "font" | "lut";
export type StructuralNodeKind = "sequence" | "stack" | "switch";
export type LeafNodeKind = "media" | "card" | "code" | "3d" | "gen" | "op";
export type NodeKind = StructuralNodeKind | LeafNodeKind;
export type AnchorEdge = "start" | "end";
export type AnchorResolvedBy = "event" | "edge" | "fallback" | "stack";

export type MetaObject = Record<string, unknown>;
export type RationalInput = Rational | RationalTime | [number, number];

export interface FilmConfig {
  id: string;
  schema_version: string;
  root_node_id: string;
  width: number;
  height: number;
  fps: Rational;
  color_space: string;
  sample_rate: number;
  channels: number;
  target_lufs: number;
  meta: MetaObject;
}

export interface CreateFilmOptions {
  id: string;
  schema_version?: string;
  root_node_id?: string;
  /** Kind of auto-created root node when `createRootNode` is not false (default `'sequence'`). */
  root_kind?: StructuralNodeKind;
  /** Whether to auto-create the root node row (default `true`). */
  createRootNode?: boolean;
  width?: number;
  height?: number;
  fps?: RationalInput;
  color_space?: string;
  sample_rate?: number;
  channels?: number;
  target_lufs?: number;
  meta?: MetaObject;
}

export interface BlobRecord {
  sha256: string;
  mime: string;
  byte_length: number;
  data: Uint8Array;
}

export interface BlobSummary {
  sha256: string;
  mime: string;
  byte_length: number;
  created_at: string;
}

export interface Asset {
  id: string;
  kind: AssetKind;
  uri?: string | null;
  proxy_uri?: string | null;
  blob_sha256?: string | null;
  sha256?: string | null;
  engine?: string | null;
  width?: number | null;
  height?: number | null;
  fps?: RationalInput | null;
  sample_rate?: number | null;
  channels?: number | null;
  color_space?: string | null;
  duration?: RationalInput | null;
  start_tc?: string | null;
  meta?: MetaObject;
}

export interface AssetRecord {
  id: string;
  kind: AssetKind;
  uri: string | null;
  proxy_uri: string | null;
  blob_sha256: string | null;
  sha256: string | null;
  engine: string | null;
  width: number | null;
  height: number | null;
  fps: Rational | null;
  sample_rate: number | null;
  channels: number | null;
  color_space: string | null;
  duration: Rational | null;
  start_tc: string | null;
  meta: MetaObject;
}

export interface EventInterval {
  id: string;
  asset_id: string;
  kind: string;
  label: string;
  in: Rational;
  out: Rational;
  meta: MetaObject;
}

export interface EventInput {
  id: string;
  asset_id: string;
  kind: string;
  label: string;
  in: RationalInput;
  out: RationalInput;
  meta?: MetaObject;
}

export interface NodeRecord {
  id: string;
  parent_id: string | null;
  overlay_id: string | null;
  ord: number;
  kind: NodeKind;
  layer: number;
  option_key: string | null;
  active_option: string | null;
  asset_id: string | null;
  in: Rational | null;
  out: Rational | null;
  duration: Rational | null;
  rate: Rational;
  op_name: string | null;
  params: Record<string, unknown>;
  meta: MetaObject;
}

export interface SwitchRecord extends NodeRecord {
  kind: "switch";
  options: string[];
}

export interface NodeSpec {
  id: string;
  parent_id?: string | null;
  overlay_id?: string | null;
  ord?: number;
  kind: NodeKind;
  layer?: number;
  option_key?: string | null;
  active_option?: string | null;
  asset_id?: string | null;
  in?: RationalInput | null;
  out?: RationalInput | null;
  duration?: RationalInput | null;
  rate?: RationalInput;
  op_name?: string | null;
  params?: Record<string, unknown>;
  meta?: MetaObject;
  /** Optional nested child nodes to upsert under this node's `parent_id`. */
  children?: NodeSpec[];
}

export interface OverlayRecord {
  id: string;
  layer: number;
  start_ref_node_id: string;
  start_event_id: string | null;
  start_edge: AnchorEdge;
  start_offset: Rational;
  start_fallback_offset: Rational | null;
  duration: Rational | null;
  end_ref_node_id: string | null;
  end_event_id: string | null;
  end_edge: AnchorEdge | null;
  end_offset: Rational;
  meta: MetaObject;
}

export interface OverlaySpec {
  id: string;
  layer?: number;
  start_ref_node_id: string;
  start_event_id?: string | null;
  start_edge?: AnchorEdge;
  start_offset?: RationalInput;
  start_fallback_offset?: RationalInput | null;
  duration?: RationalInput | null;
  end_ref_node_id?: string | null;
  end_event_id?: string | null;
  end_edge?: AnchorEdge | null;
  end_offset?: RationalInput;
  /** Optional single top-level node attached to this overlay. */
  node?: NodeSpec;
  /** Optional list of top-level nodes attached to this overlay. */
  nodes?: NodeSpec[];
  meta?: MetaObject;
}

export interface LockEntry {
  node_id: string;
  input_hash: string;
  blob_sha256: string | null;
  cached_uri: string | null;
  sha256: string;
  locked_at: string;
  meta: MetaObject;
}

export interface LockInput {
  node_id: string;
  input_hash: string;
  blob_sha256?: string | null;
  cached_uri?: string | null;
  sha256: string;
  locked_at?: string;
  meta?: MetaObject;
}

/**
 * In-memory switch overrides passed to `resolveFilm` without mutating disk.
 * Accepts either `{ switches?: Record<string, string> }` or a plain `Record<string, string>`.
 */
export type ResolveOverrides =
  | { switches?: Record<string, string> }
  | Record<string, string>;

export interface ResolvedSwitch {
  switch_id: string;
  active_option: string;
  default_option: string;
  options: string[];
  start: Rational;
  end: Rational;
  start_seconds: number;
  end_seconds: number;
  meta: MetaObject;
}

export interface ResolvedNode {
  id: string;
  kind: LeafNodeKind;
  layer: number;
  asset_id: string | null;
  in: Rational | null;
  out: Rational | null;
  duration: Rational | null;
  rate: Rational;
  op_name: string | null;
  params: Record<string, unknown>;
  children: ResolvedNode[];
  lock: LockEntry | null;
  meta: MetaObject;
}

export interface ResolvedSegment {
  segment_id: string;
  start: Rational;
  end: Rational;
  duration: Rational;
  start_seconds: number;
  end_seconds: number;
  duration_seconds: number;
  switch_id: string | null;
  option_key: string | null;
  nodes: ResolvedNode[];
  meta: MetaObject;
}

export interface ResolvedOverlay {
  overlay_id: string;
  layer: number;
  start: Rational;
  end: Rational;
  duration: Rational;
  start_seconds: number;
  end_seconds: number;
  duration_seconds: number;
  anchor_resolved_by: AnchorResolvedBy;
  nodes: ResolvedNode[];
  meta: MetaObject;
}

export interface ResolvedPlan {
  schema_version: string;
  film_id: string;
  fps: Rational;
  width: number;
  height: number;
  sample_rate: number;
  channels: number;
  target_lufs: number;
  duration: Rational;
  duration_seconds: number;
  switches: ResolvedSwitch[];
  segments: ResolvedSegment[];
  overlays: ResolvedOverlay[];
  warnings: string[];
}

export interface RevisionSummary {
  id: string;
  parent_id: string | null;
  created_at: string;
  author: string;
  message: string;
  meta: MetaObject;
}

export interface RevisionRecord extends RevisionSummary {
  snapshot_json: string;
}

export interface GcBlobsOptions {
  includeRevisions?: boolean;
  vacuum?: boolean;
  dryRun?: boolean;
}

export interface GcBlobsResult {
  totalBlobs: number;
  referencedBlobs: number;
  removedBlobs: number;
  reclaimedBytes: number;
  dryRun: boolean;
}

export interface CutfileDumpBlob {
  sha256: string;
  mime: string;
  byte_length: number;
  data_base64: string;
  created_at: string;
}

export interface CutfileDump {
  schema_version: "cutfile/v1";
  film: Record<string, unknown>;
  blobs: CutfileDumpBlob[];
  assets: Record<string, unknown>[];
  events: Record<string, unknown>[];
  nodes: Record<string, unknown>[];
  overlays: Record<string, unknown>[];
  locks: Record<string, unknown>[];
  revisions: Record<string, unknown>[];
}
