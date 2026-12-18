import type { Rational, RationalTime } from "./rational.ts";

export const CUTFILE_APP_ID = 0x43555431; // "CUT1"
export const CUTFILE_USER_VERSION = 1;
export const CUTFILE_SCHEMA_VERSION = "cutfile/v1";

export type AssetKind = "video" | "audio" | "av" | "image" | "code" | "3d" | "font" | "lut";
export type NodeKind = "media" | "card" | "code" | "3d" | "gen" | "op" | "choice";
export type AnchorEdge = "start" | "end";
export type SequenceItemKind = "span" | "branch_point";

export type MetaObject = Record<string, unknown>;

export interface FilmConfig {
  id: string;
  schema_version: string;
  root_sequence_id: string;
  width: number;
  height: number;
  fps: Rational;
  color_space: string;
  sample_rate: number;
  channels: number;
  target_lufs: number;
  meta: MetaObject;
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
  fps?: Rational | null;
  sample_rate?: number | null;
  channels?: number | null;
  color_space?: string | null;
  duration?: Rational | null;
  start_tc?: string | null;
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

export interface NodeSpec {
  id: string;
  kind: NodeKind;
  layer?: number;
  asset_id?: string | null;
  in?: Rational | null;
  out?: Rational | null;
  rate?: Rational;
  op_name?: string | null;
  params?: Record<string, unknown>;
  inputs?: NodeSpec[];
  meta?: MetaObject;
}

export interface OverlaySpec {
  id: string;
  layer: number;
  start_ref_span_id: string;
  start_event_id?: string | null;
  start_edge?: AnchorEdge;
  start_offset?: Rational;
  start_fallback_offset?: Rational | null;
  duration?: Rational | null;
  end_ref_span_id?: string | null;
  end_event_id?: string | null;
  end_edge?: AnchorEdge | null;
  end_offset?: Rational;
  node: NodeSpec;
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

export interface ResolveOptions {
  /** Override active take for specific span IDs without mutating disk. */
  takeOverrides?: Record<string, string>;
  /** Override active branch for specific branch_point IDs without mutating disk. */
  branchOverrides?: Record<string, string>;
  /** Override active take for any universal `choice` node ID without mutating disk. */
  nodeOverrides?: Record<string, string>;
}

export interface ResolvedNodeChoice {
  choice_node_id: string;
  label: string;
  active_take_id: string;
  available_takes: Array<{ id: string; label: string; kind: NodeKind }>;
}

export interface ResolvedNode {
  id: string;
  kind: NodeKind;
  layer: number;
  asset_id: string | null;
  in: [number, number] | null;
  out: [number, number] | null;
  rate: [number, number];
  op_name: string | null;
  params: Record<string, unknown>;
  inputs: ResolvedNode[];
  lock: LockEntry | null;
  meta: MetaObject;
}

export interface ResolvedSpan {
  span_id: string;
  take_id: string;
  sequence_id: string;
  start: [number, number];
  end: [number, number];
  duration: [number, number];
  nodes: ResolvedNode[];
  meta: MetaObject;
  take_meta: MetaObject;
}

export interface ResolvedOverlay {
  overlay_id: string;
  layer: number;
  start: [number, number];
  end: [number, number];
  duration: [number, number];
  anchor_source: "event" | "span_edge" | "fallback";
  node: ResolvedNode;
  meta: MetaObject;
}

export interface ResolvedBranchChoice {
  branch_point_id: string;
  branch_id: string;
  sequence_id: string;
  available_branches: string[];
}

export interface ResolvedPlan {
  schema_version: string;
  film_id: string;
  output: {
    width: number;
    height: number;
    fps: [number, number];
    color_space: string;
    sample_rate: number;
    channels: number;
    target_lufs: number;
  };
  duration: [number, number];
  duration_seconds: number;
  branch_choices: ResolvedBranchChoice[];
  node_choices?: ResolvedNodeChoice[];
  spans: ResolvedSpan[];
  overlays: ResolvedOverlay[];
  warnings: string[];
  meta: MetaObject;
}

export interface TimeSpanInternal {
  start: RationalTime;
  end: RationalTime;
  duration: RationalTime;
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
