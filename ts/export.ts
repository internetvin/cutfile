import { dirname, isAbsolute, resolve as pathResolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RationalTime } from "./rational.ts";
import type { Cutfile } from "./store.ts";
import type {
  AssetRecord,
  EventInterval,
  LockEntry,
  MetaObject,
  ResolvedNode,
  ResolvedOverlay,
  ResolvedPlan,
  ResolvedSegment,
} from "./types.ts";

export type ExportFormat = "otio" | "fcpxml" | "srt";

export interface SrtExportOptions {
  /** Maximum words grouped into a single subtitle cue (default: 7). */
  maxWordsPerCue?: number;
  /** Maximum duration of a single grouped subtitle cue in seconds (default: 3.5). */
  maxCueDurationSec?: number;
  /** Silence gap between consecutive words that forces a new cue in seconds (default: 0.6). */
  pauseBreakSec?: number;
  /** Event kinds to inspect in priority order (default: ["caption", "word"]). */
  eventKinds?: string[];
}

export interface ExportOptions extends SrtExportOptions {
  /** Base directory for resolving relative external asset URIs (defaults to dirname of .cut file or process.cwd()). */
  baseDir?: string;
  /** Prefer proxy_uri over raw uri when available (default: false). */
  useProxy?: boolean;
  /** Indentation spaces for JSON/XML output (default: 2). */
  indent?: number;
  /** Override exported timeline/project name (defaults to film.meta.title or plan.film_id). */
  name?: string;
}

// ---------------------------------------------------------------------------
// OpenTimelineIO Schema Types
// ---------------------------------------------------------------------------

export interface OtioRationalTime {
  OTIO_SCHEMA: "RationalTime.1";
  value: number;
  rate: number;
}

export interface OtioTimeRange {
  OTIO_SCHEMA: "TimeRange.1";
  start_time: OtioRationalTime;
  duration: OtioRationalTime;
}

export interface OtioMarker {
  OTIO_SCHEMA: "Marker.2";
  name: string;
  marked_range: OtioTimeRange;
  color: string;
  comment: string;
  metadata: Record<string, unknown>;
}

export interface OtioEffect {
  OTIO_SCHEMA: string;
  name: string;
  effect_name: string;
  time_scalar?: number;
  metadata: Record<string, unknown>;
}

export interface OtioExternalReference {
  OTIO_SCHEMA: "ExternalReference.1";
  name: string;
  target_url: string;
  available_range: OtioTimeRange | null;
  available_image_bounds: null;
  metadata: Record<string, unknown>;
}

export interface OtioMissingReference {
  OTIO_SCHEMA: "MissingReference.1";
  name: string;
  available_range: OtioTimeRange | null;
  available_image_bounds: null;
  metadata: Record<string, unknown>;
}

export type OtioMediaReference = OtioExternalReference | OtioMissingReference;

export interface OtioClip {
  OTIO_SCHEMA: "Clip.2";
  name: string;
  source_range: OtioTimeRange;
  media_references: Record<string, OtioMediaReference>;
  active_media_reference_key: string;
  effects: OtioEffect[];
  markers: OtioMarker[];
  enabled: boolean;
  metadata: Record<string, unknown>;
}

export interface OtioGap {
  OTIO_SCHEMA: "Gap.1";
  name: string;
  source_range: OtioTimeRange;
  effects: OtioEffect[];
  markers: OtioMarker[];
  enabled: boolean;
  metadata: Record<string, unknown>;
}

export interface OtioTrack {
  OTIO_SCHEMA: "Track.1";
  name: string;
  kind: "Video" | "Audio";
  children: Array<OtioClip | OtioGap>;
  source_range: null;
  effects: OtioEffect[];
  markers: OtioMarker[];
  enabled: boolean;
  metadata: Record<string, unknown>;
}

export interface OtioStack {
  OTIO_SCHEMA: "Stack.1";
  name: string;
  children: OtioTrack[];
  source_range: null;
  effects: OtioEffect[];
  markers: OtioMarker[];
  enabled: boolean;
  metadata: Record<string, unknown>;
}

export interface OtioTimeline {
  OTIO_SCHEMA: "Timeline.1";
  name: string;
  global_start_time: OtioRationalTime;
  tracks: OtioStack;
  metadata: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Shared Helpers
// ---------------------------------------------------------------------------

interface UnwrappedNode {
  node: ResolvedNode;
  asset: AssetRecord | null;
  ops: ResolvedNode[];
}

function getBaseDir(file: Cutfile, opts?: ExportOptions): string {
  if (opts?.baseDir) return opts.baseDir;
  if (file.path && file.path !== ":memory:") return dirname(file.path);
  return process.cwd();
}

function getTimelineName(plan: ResolvedPlan, filmMeta?: MetaObject, opts?: ExportOptions): string {
  if (opts?.name && opts.name.length > 0) return opts.name;
  if (typeof filmMeta?.title === "string" && filmMeta.title.length > 0) return filmMeta.title;
  return plan.film_id;
}

function toFileUrl(rawUri: string, baseDir: string): string {
  if (/^(file|https?):\/\//i.test(rawUri)) return rawUri;
  const abs = isAbsolute(rawUri) ? rawUri : pathResolve(baseDir, rawUri);
  return pathToFileURL(abs).href;
}

function resolveNodeTargetUrl(
  node: ResolvedNode,
  asset: AssetRecord | null,
  baseDir: string,
  useProxy: boolean
): string | null {
  if (node.kind === "media" && asset) {
    const chosen = useProxy ? (asset.proxy_uri ?? asset.uri) : (asset.uri ?? asset.proxy_uri);
    if (chosen) return toFileUrl(chosen, baseDir);
    if (node.lock?.cached_uri) return toFileUrl(node.lock.cached_uri, baseDir);
    return null;
  }
  if (node.kind === "code" || node.kind === "3d" || node.kind === "gen") {
    if (node.lock?.cached_uri) return toFileUrl(node.lock.cached_uri, baseDir);
    if (asset?.uri) return toFileUrl(asset.uri, baseDir);
    return null;
  }
  return null;
}

function isAudioHint(node: ResolvedNode, asset: AssetRecord | null): boolean {
  if (asset) return asset.kind === "audio" || asset.kind === "av";
  if (node.meta?.media_type === "audio") return true;
  if (node.lock?.cached_uri && /\.(wav|mp3|m4a|aac|flac|aif|aiff|ogg)$/i.test(node.lock.cached_uri)) {
    return true;
  }
  return false;
}

function isGlobalColorOnlyOp(node: ResolvedNode): boolean {
  return (
    node.kind === "op" &&
    typeof node.op_name === "string" &&
    node.op_name.startsWith("color.") &&
    node.children.length === 0
  );
}

function isGlobalColorOnlyOverlay(ov: ResolvedOverlay): boolean {
  return ov.nodes.length > 0 && ov.nodes.every((n) => isGlobalColorOnlyOp(n));
}

function unwrapVisualNode(file: Cutfile, node: ResolvedNode): UnwrappedNode | null {
  if (node.kind === "media" && node.asset_id) {
    const asset = file.getAsset(node.asset_id);
    if (asset && (asset.kind === "video" || asset.kind === "av" || asset.kind === "image")) {
      return { node, asset, ops: [] };
    }
    return null;
  }
  if (node.kind === "card" || node.kind === "code" || node.kind === "3d" || node.kind === "gen") {
    const asset = node.asset_id ? file.getAsset(node.asset_id) : null;
    if (asset && asset.kind === "audio") return null;
    if (node.kind === "gen" && !asset && isAudioHint(node, null)) return null;
    return { node, asset, ops: [] };
  }
  if (node.kind === "op" && node.children.length > 0) {
    for (const child of node.children) {
      const inner = unwrapVisualNode(file, child);
      if (inner) {
        return { node: inner.node, asset: inner.asset, ops: [...inner.ops, node] };
      }
    }
  }
  return null;
}

function unwrapAudioNode(file: Cutfile, node: ResolvedNode): UnwrappedNode | null {
  if (node.kind === "media" && node.asset_id) {
    const asset = file.getAsset(node.asset_id);
    if (asset && (asset.kind === "audio" || asset.kind === "av")) {
      return { node, asset, ops: [] };
    }
    return null;
  }
  if (node.kind === "gen") {
    const asset = node.asset_id ? file.getAsset(node.asset_id) : null;
    if (isAudioHint(node, asset)) {
      return { node, asset, ops: [] };
    }
    return null;
  }
  if (node.kind === "op" && node.children.length > 0) {
    for (const child of node.children) {
      const inner = unwrapAudioNode(file, child);
      if (inner) {
        return { node: inner.node, asset: inner.asset, ops: [...inner.ops, node] };
      }
    }
  }
  return null;
}

function collectSiblingOps(nodes: ResolvedNode[], prefixes: readonly string[]): ResolvedNode[] {
  const ops: ResolvedNode[] = [];
  for (const n of nodes) {
    if (
      n.kind === "op" &&
      n.children.length === 0 &&
      typeof n.op_name === "string" &&
      prefixes.some((p) => n.op_name!.startsWith(p))
    ) {
      ops.push(n);
    }
  }
  return ops;
}

function findSegmentVisual(file: Cutfile, nodes: ResolvedNode[]): UnwrappedNode | null {
  for (const n of nodes) {
    const found = unwrapVisualNode(file, n);
    if (found) {
      const siblingOps = collectSiblingOps(nodes, ["video.", "color."]);
      return siblingOps.length > 0
        ? { ...found, ops: [...found.ops, ...siblingOps] }
        : found;
    }
  }
  return null;
}

function findSegmentAudio(file: Cutfile, nodes: ResolvedNode[]): UnwrappedNode | null {
  for (const n of nodes) {
    const found = unwrapAudioNode(file, n);
    if (found) {
      const siblingOps = collectSiblingOps(nodes, ["audio."]);
      return siblingOps.length > 0
        ? { ...found, ops: [...found.ops, ...siblingOps] }
        : found;
    }
  }
  return null;
}

function collectMediaNodes(nodes: ResolvedNode[], out: ResolvedNode[] = []): ResolvedNode[] {
  for (const n of nodes) {
    if (n.kind === "media" && n.asset_id) {
      out.push(n);
    }
    if (n.children.length > 0) {
      collectMediaNodes(n.children, out);
    }
  }
  return out;
}

function formatSignalValue(val: unknown): string {
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function markerColorForSignal(signal: unknown): string {
  const s = formatSignalValue(signal).toLowerCase();
  if (s.includes("approve") || s.includes("keep") || s.includes("good") || s.includes("lock")) return "GREEN";
  if (s.includes("reject") || s.includes("cut") || s.includes("bad") || s.includes("drop")) return "RED";
  if (s.includes("review") || s.includes("flag") || s.includes("warn") || s.includes("check")) return "YELLOW";
  return "ORANGE";
}

function deriveClipName(
  fallback: string,
  node: ResolvedNode | null,
  asset: AssetRecord | null,
  meta?: MetaObject
): string {
  if (typeof meta?.label === "string" && meta.label.length > 0) return meta.label;
  if (typeof meta?.title === "string" && meta.title.length > 0) return meta.title;
  if (typeof node?.meta?.label === "string" && node.meta.label.length > 0) return node.meta.label;
  if (typeof node?.params?.title === "string" && node.params.title.length > 0) return node.params.title;
  if (asset) return asset.id;
  if (node) return node.id;
  return fallback;
}

interface OverlayLaneItem {
  overlay: ResolvedOverlay;
  unwrapped: UnwrappedNode;
  start: RationalTime;
  end: RationalTime;
  duration: RationalTime;
}

/**
 * Group overlays by `layer` ascending and pack overlapping items on the same layer
 * into separate non-overlapping lanes so tracks/lanes never collide.
 */
function packOverlaysIntoLanes(
  items: OverlayLaneItem[]
): Array<{ layer: number; laneIndex: number; items: OverlayLaneItem[] }> {
  const byLayer = new Map<number, OverlayLaneItem[]>();
  for (const item of items) {
    const list = byLayer.get(item.overlay.layer) ?? [];
    list.push(item);
    byLayer.set(item.overlay.layer, list);
  }

  const sortedLayers = Array.from(byLayer.keys()).sort((a, b) => a - b);
  const result: Array<{ layer: number; laneIndex: number; items: OverlayLaneItem[] }> = [];

  for (const layer of sortedLayers) {
    const layerItems = byLayer.get(layer)!;
    layerItems.sort((a, b) => {
      const c = a.start.cmp(b.start);
      if (c !== 0) return c;
      return a.overlay.overlay_id.localeCompare(b.overlay.overlay_id);
    });

    const lanes: OverlayLaneItem[][] = [];
    for (const item of layerItems) {
      let placed = false;
      for (const lane of lanes) {
        const last = lane[lane.length - 1];
        if (last.end.lte(item.start)) {
          lane.push(item);
          placed = true;
          break;
        }
      }
      if (!placed) {
        lanes.push([item]);
      }
    }

    lanes.forEach((laneItems, idx) => {
      result.push({ layer, laneIndex: idx, items: laneItems });
    });
  }

  return result;
}

// ---------------------------------------------------------------------------
// 1. OpenTimelineIO (OTIO) Exporter
// ---------------------------------------------------------------------------

function toExactNumber(r: RationalTime): number {
  return r.den === 1n ? Number(r.num) : Number(r.num) / Number(r.den);
}

function toOtioTime(t: RationalTime, rateRational: RationalTime): OtioRationalTime {
  const scaled = t.mul(rateRational);
  return {
    OTIO_SCHEMA: "RationalTime.1",
    value: toExactNumber(scaled),
    rate: toExactNumber(rateRational),
  };
}

function toOtioRange(
  start: RationalTime,
  duration: RationalTime,
  rateRational: RationalTime
): OtioTimeRange {
  return {
    OTIO_SCHEMA: "TimeRange.1",
    start_time: toOtioTime(start, rateRational),
    duration: toOtioTime(duration, rateRational),
  };
}

function makeOtioMarker(
  name: string,
  start: RationalTime,
  duration: RationalTime,
  rateRational: RationalTime,
  color: string,
  comment: string,
  cutfileMeta: Record<string, unknown>
): OtioMarker {
  return {
    OTIO_SCHEMA: "Marker.2",
    name,
    marked_range: toOtioRange(start, duration, rateRational),
    color,
    comment,
    metadata: { cutfile: cutfileMeta },
  };
}

function makeOtioGap(
  name: string,
  duration: RationalTime,
  rateRational: RationalTime,
  markers: OtioMarker[] = [],
  cutfileMeta?: Record<string, unknown>
): OtioGap {
  return {
    OTIO_SCHEMA: "Gap.1",
    name,
    source_range: toOtioRange(RationalTime.ZERO, duration, rateRational),
    effects: [],
    markers,
    enabled: true,
    metadata: cutfileMeta ? { cutfile: cutfileMeta } : {},
  };
}

function makeOtioMediaRef(
  name: string,
  targetUrl: string | null,
  asset: AssetRecord | null,
  rateRational: RationalTime,
  lock: LockEntry | null
): OtioMediaReference {
  const availRange =
    asset?.duration != null
      ? toOtioRange(RationalTime.ZERO, RationalTime.from(asset.duration), rateRational)
      : null;

  const refMeta: Record<string, unknown> = {};
  if (asset) {
    refMeta.asset_id = asset.id;
    refMeta.kind = asset.kind;
    if (asset.sha256) refMeta.sha256 = asset.sha256;
    if (asset.blob_sha256) refMeta.blob_sha256 = asset.blob_sha256;
    if (asset.engine) refMeta.engine = asset.engine;
  }
  if (lock) {
    refMeta.lock_sha256 = lock.sha256;
    refMeta.input_hash = lock.input_hash;
  }

  if (targetUrl) {
    return {
      OTIO_SCHEMA: "ExternalReference.1",
      name,
      target_url: targetUrl,
      available_range: availRange,
      available_image_bounds: null,
      metadata: Object.keys(refMeta).length > 0 ? { cutfile: refMeta } : {},
    };
  }
  return {
    OTIO_SCHEMA: "MissingReference.1",
    name,
    available_range: availRange,
    available_image_bounds: null,
    metadata: Object.keys(refMeta).length > 0 ? { cutfile: refMeta } : {},
  };
}

function makeOtioClip(
  name: string,
  node: ResolvedNode,
  asset: AssetRecord | null,
  ops: ResolvedNode[],
  duration: RationalTime,
  rateRational: RationalTime,
  baseDir: string,
  useProxy: boolean,
  markers: OtioMarker[],
  cutfileMeta: Record<string, unknown>
): OtioClip {
  const sourceIn = node.in ? RationalTime.from(node.in) : RationalTime.ZERO;
  const nodeRate = RationalTime.from(node.rate);
  const targetUrl = resolveNodeTargetUrl(node, asset, baseDir, useProxy);
  const mediaRef = makeOtioMediaRef(
    asset?.id ?? node.id,
    targetUrl,
    asset,
    rateRational,
    node.lock
  );

  const effects: OtioEffect[] = [];
  if (!nodeRate.eq(RationalTime.ONE)) {
    effects.push({
      OTIO_SCHEMA: "LinearTimeWarp.1",
      name: "Speed",
      effect_name: "LinearTimeWarp",
      time_scalar: nodeRate.toSeconds(),
      metadata: { cutfile: { rate: node.rate } },
    });
  }
  for (const op of ops) {
    effects.push({
      OTIO_SCHEMA: "Effect.1",
      name: op.op_name ?? op.id,
      effect_name: op.op_name ?? "cutfile.op",
      metadata: { cutfile: { node_id: op.id, params: op.params } },
    });
  }

  return {
    OTIO_SCHEMA: "Clip.2",
    name,
    source_range: toOtioRange(sourceIn, duration, rateRational),
    media_references: { DEFAULT_MEDIA: mediaRef },
    active_media_reference_key: "DEFAULT_MEDIA",
    effects,
    markers,
    enabled: true,
    metadata: { cutfile: cutfileMeta },
  };
}

function buildSegmentMarkersOtio(
  seg: ResolvedSegment,
  localStart: RationalTime,
  rateRational: RationalTime
): OtioMarker[] {
  const markers: OtioMarker[] = [];
  const switchSuffix = seg.switch_id ? ` (switch '${seg.switch_id}'='${seg.option_key ?? ""}')` : "";
  const role = seg.meta?.role;
  if (role != null && String(role).length > 0) {
    const roleStr = formatSignalValue(role);
    markers.push(
      makeOtioMarker(
        `role: ${roleStr}`,
        localStart,
        RationalTime.ZERO,
        rateRational,
        "CYAN",
        `Segment '${seg.segment_id}'${switchSuffix} role: ${roleStr}`,
        {
          kind: "role",
          segment_id: seg.segment_id,
          switch_id: seg.switch_id,
          option_key: seg.option_key,
          role,
        }
      )
    );
  }
  const humanSignal = seg.meta?.human_signal;
  if (humanSignal != null && formatSignalValue(humanSignal).length > 0) {
    const sigStr = formatSignalValue(humanSignal);
    markers.push(
      makeOtioMarker(
        `human_signal: ${sigStr}`,
        localStart,
        RationalTime.ZERO,
        rateRational,
        markerColorForSignal(humanSignal),
        `Segment '${seg.segment_id}'${switchSuffix} human_signal: ${sigStr}`,
        {
          kind: "human_signal",
          segment_id: seg.segment_id,
          switch_id: seg.switch_id,
          option_key: seg.option_key,
          human_signal: humanSignal,
        }
      )
    );
  }
  return markers;
}

/**
 * Export a resolved Cutfile timeline to OpenTimelineIO (OTIO) JSON.
 * Uses exact rational fps for Video tracks and exact sample_rate (e.g. 48000) for Audio tracks.
 */
export function exportOtio(
  file: Cutfile,
  plan: ResolvedPlan,
  opts: ExportOptions = {}
): string {
  const film = file.getFilm();
  const baseDir = getBaseDir(file, opts);
  const useProxy = opts.useProxy ?? false;
  const indent = opts.indent ?? 2;
  const timelineName = getTimelineName(plan, film.meta, opts);

  const fps = RationalTime.from(plan.fps);
  const audioRate = new RationalTime(plan.sample_rate || 48000, 1);

  const tracks: OtioTrack[] = [];
  const globalColorOps: Array<{ overlay_id: string; op_name: string | null; params: Record<string, unknown> }> = [];

  // 1. Primary Video Track (V1)
  const v1Children: Array<OtioClip | OtioGap> = [];
  const v1Markers: OtioMarker[] = [];

  for (const seg of plan.segments) {
    const segDur = RationalTime.from(seg.duration);
    const visual = findSegmentVisual(file, seg.nodes);

    if (visual) {
      const sourceIn = visual.node.in ? RationalTime.from(visual.node.in) : RationalTime.ZERO;
      const markers = buildSegmentMarkersOtio(seg, sourceIn, fps);
      const clipName = deriveClipName(seg.segment_id, visual.node, visual.asset, seg.meta);
      v1Children.push(
        makeOtioClip(
          clipName,
          visual.node,
          visual.asset,
          visual.ops,
          segDur,
          fps,
          baseDir,
          useProxy,
          markers,
          {
            segment_id: seg.segment_id,
            switch_id: seg.switch_id,
            option_key: seg.option_key,
            node_id: visual.node.id,
            node_kind: visual.node.kind,
            asset_id: visual.node.asset_id,
            rate: visual.node.rate,
            params: visual.node.params,
            segment_meta: seg.meta,
          }
        )
      );
    } else {
      const markers = buildSegmentMarkersOtio(seg, RationalTime.ZERO, fps);
      v1Children.push(
        makeOtioGap(seg.segment_id, segDur, fps, markers, {
          segment_id: seg.segment_id,
          switch_id: seg.switch_id,
          option_key: seg.option_key,
          segment_meta: seg.meta,
        })
      );
    }
  }

  // Classify overlays into video vs audio
  const visualOverlays: OverlayLaneItem[] = [];
  const audioOverlays: OverlayLaneItem[] = [];

  for (const ov of plan.overlays) {
    if (isGlobalColorOnlyOverlay(ov)) {
      for (const n of ov.nodes) {
        globalColorOps.push({
          overlay_id: ov.overlay_id,
          op_name: n.op_name,
          params: n.params,
        });
      }
      continue;
    }

    const start = RationalTime.from(ov.start);
    const end = RationalTime.from(ov.end);
    const duration = RationalTime.from(ov.duration);
    const siblingVisualOps = collectSiblingOps(ov.nodes, ["video.", "color."]);
    const siblingAudioOps = collectSiblingOps(ov.nodes, ["audio."]);

    for (const ovNode of ov.nodes) {
      const vUnwrapped = unwrapVisualNode(file, ovNode);
      if (vUnwrapped) {
        const withOps =
          siblingVisualOps.length > 0
            ? { ...vUnwrapped, ops: [...vUnwrapped.ops, ...siblingVisualOps] }
            : vUnwrapped;
        visualOverlays.push({ overlay: ov, unwrapped: withOps, start, end, duration });
        if (withOps.node.kind === "code") {
          const triggerName = deriveClipName(`code: ${ov.overlay_id}`, withOps.node, withOps.asset, ov.meta);
          v1Markers.push(
            makeOtioMarker(
              `code: ${triggerName}`,
              start,
              duration,
              fps,
              "PURPLE",
              `Code overlay '${ov.overlay_id}' trigger (${ov.anchor_resolved_by})`,
              {
                kind: "code_overlay_trigger",
                overlay_id: ov.overlay_id,
                layer: ov.layer,
                anchor_resolved_by: ov.anchor_resolved_by,
                node_id: withOps.node.id,
                asset_id: withOps.node.asset_id,
                params: withOps.node.params,
              }
            )
          );
        }
      }

      const aUnwrapped = unwrapAudioNode(file, ovNode);
      if (aUnwrapped) {
        const withOps =
          siblingAudioOps.length > 0
            ? { ...aUnwrapped, ops: [...aUnwrapped.ops, ...siblingAudioOps] }
            : aUnwrapped;
        audioOverlays.push({ overlay: ov, unwrapped: withOps, start, end, duration });
      }
    }
  }

  tracks.push({
    OTIO_SCHEMA: "Track.1",
    name: "V1",
    kind: "Video",
    children: v1Children,
    source_range: null,
    effects: [],
    markers: v1Markers,
    enabled: true,
    metadata: { cutfile: { track_role: "primary_video", layer: 0 } },
  });

  // 2. Overlay Video Tracks (grouped by layer)
  const packedVideoLanes = packOverlaysIntoLanes(visualOverlays);
  let vTrackNum = 2;
  for (const lane of packedVideoLanes) {
    const children: Array<OtioClip | OtioGap> = [];
    const trackMarkers: OtioMarker[] = [];
    let cursor = RationalTime.ZERO;

    for (const item of lane.items) {
      if (item.start.gt(cursor)) {
        const gapDur = item.start.sub(cursor);
        children.push(makeOtioGap("", gapDur, fps));
      }
      const { overlay: ov, unwrapped } = item;
      const sourceIn = unwrapped.node.in ? RationalTime.from(unwrapped.node.in) : RationalTime.ZERO;
      const clipName = deriveClipName(ov.overlay_id, unwrapped.node, unwrapped.asset, ov.meta);
      const clipMarkers: OtioMarker[] = [];

      if (unwrapped.node.kind === "code") {
        const triggerMeta = {
          kind: "code_overlay_trigger",
          overlay_id: ov.overlay_id,
          layer: ov.layer,
          anchor_resolved_by: ov.anchor_resolved_by,
          node_id: unwrapped.node.id,
          asset_id: unwrapped.node.asset_id,
          params: unwrapped.node.params,
        };
        clipMarkers.push(
          makeOtioMarker(
            `code: ${clipName}`,
            sourceIn,
            RationalTime.ZERO,
            fps,
            "PURPLE",
            `Code overlay '${ov.overlay_id}' trigger (${ov.anchor_resolved_by})`,
            triggerMeta
          )
        );
        trackMarkers.push(
          makeOtioMarker(
            `code: ${clipName}`,
            item.start,
            item.duration,
            fps,
            "PURPLE",
            `Code overlay '${ov.overlay_id}' trigger (${ov.anchor_resolved_by})`,
            triggerMeta
          )
        );
      }

      children.push(
        makeOtioClip(
          clipName,
          unwrapped.node,
          unwrapped.asset,
          unwrapped.ops,
          item.duration,
          fps,
          baseDir,
          useProxy,
          clipMarkers,
          {
            overlay_id: ov.overlay_id,
            layer: ov.layer,
            anchor_resolved_by: ov.anchor_resolved_by,
            node_id: unwrapped.node.id,
            node_kind: unwrapped.node.kind,
            asset_id: unwrapped.node.asset_id,
            rate: unwrapped.node.rate,
            params: unwrapped.node.params,
            overlay_meta: ov.meta,
          }
        )
      );
      cursor = item.end;
    }

    const suffix = lane.laneIndex > 0 ? `.${lane.laneIndex + 1}` : "";
    tracks.push({
      OTIO_SCHEMA: "Track.1",
      name: `V${vTrackNum++} (layer ${lane.layer}${suffix})`,
      kind: "Video",
      children,
      source_range: null,
      effects: [],
      markers: trackMarkers,
      enabled: true,
      metadata: { cutfile: { track_role: "overlay_video", layer: lane.layer } },
    });
  }

  // 3. Primary Audio Track (A1)
  const a1Children: Array<OtioClip | OtioGap> = [];
  for (const seg of plan.segments) {
    const segDur = RationalTime.from(seg.duration);
    const audio = findSegmentAudio(file, seg.nodes);

    if (audio) {
      const clipName = deriveClipName(seg.segment_id, audio.node, audio.asset, seg.meta);
      a1Children.push(
        makeOtioClip(
          clipName,
          audio.node,
          audio.asset,
          audio.ops,
          segDur,
          audioRate,
          baseDir,
          useProxy,
          [],
          {
            segment_id: seg.segment_id,
            switch_id: seg.switch_id,
            option_key: seg.option_key,
            node_id: audio.node.id,
            node_kind: audio.node.kind,
            asset_id: audio.node.asset_id,
            rate: audio.node.rate,
          }
        )
      );
    } else {
      a1Children.push(
        makeOtioGap(seg.segment_id, segDur, audioRate, [], {
          segment_id: seg.segment_id,
          switch_id: seg.switch_id,
          option_key: seg.option_key,
        })
      );
    }
  }

  tracks.push({
    OTIO_SCHEMA: "Track.1",
    name: "A1",
    kind: "Audio",
    children: a1Children,
    source_range: null,
    effects: [],
    markers: [],
    enabled: true,
    metadata: { cutfile: { track_role: "primary_audio", layer: 0, sample_rate: plan.sample_rate } },
  });

  // 4. Overlay Audio Tracks (grouped by layer)
  const packedAudioLanes = packOverlaysIntoLanes(audioOverlays);
  let aTrackNum = 2;
  for (const lane of packedAudioLanes) {
    const children: Array<OtioClip | OtioGap> = [];
    let cursor = RationalTime.ZERO;

    for (const item of lane.items) {
      if (item.start.gt(cursor)) {
        children.push(makeOtioGap("", item.start.sub(cursor), audioRate));
      }
      const { overlay: ov, unwrapped } = item;
      const clipName = deriveClipName(ov.overlay_id, unwrapped.node, unwrapped.asset, ov.meta);
      children.push(
        makeOtioClip(
          clipName,
          unwrapped.node,
          unwrapped.asset,
          unwrapped.ops,
          item.duration,
          audioRate,
          baseDir,
          useProxy,
          [],
          {
            overlay_id: ov.overlay_id,
            layer: ov.layer,
            anchor_resolved_by: ov.anchor_resolved_by,
            node_id: unwrapped.node.id,
            node_kind: unwrapped.node.kind,
            asset_id: unwrapped.node.asset_id,
            rate: unwrapped.node.rate,
            params: unwrapped.node.params,
            overlay_meta: ov.meta,
          }
        )
      );
      cursor = item.end;
    }

    const suffix = lane.laneIndex > 0 ? `.${lane.laneIndex + 1}` : "";
    tracks.push({
      OTIO_SCHEMA: "Track.1",
      name: `A${aTrackNum++} (layer ${lane.layer}${suffix})`,
      kind: "Audio",
      children,
      source_range: null,
      effects: [],
      markers: [],
      enabled: true,
      metadata: { cutfile: { track_role: "overlay_audio", layer: lane.layer, sample_rate: plan.sample_rate } },
    });
  }

  const timeline: OtioTimeline = {
    OTIO_SCHEMA: "Timeline.1",
    name: timelineName,
    global_start_time: toOtioTime(RationalTime.ZERO, fps),
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      name: "tracks",
      children: tracks,
      source_range: null,
      effects: [],
      markers: [],
      enabled: true,
      metadata: {},
    },
    metadata: {
      cutfile: {
        schema_version: plan.schema_version,
        film_id: plan.film_id,
        fps: plan.fps,
        width: plan.width,
        height: plan.height,
        sample_rate: plan.sample_rate,
        channels: plan.channels,
        target_lufs: plan.target_lufs,
        color_space: film.color_space,
        duration: plan.duration,
        switches: plan.switches,
        ...(globalColorOps.length > 0 ? { color_ops: globalColorOps } : {}),
        meta: film.meta,
      },
    },
  };

  return JSON.stringify(timeline, null, indent);
}

// ---------------------------------------------------------------------------
// 2. Final Cut Pro XML v1.10 (FCPXML) Exporter
// ---------------------------------------------------------------------------

function escapeXml(value: string): string {
  // Strip invalid XML 1.0 control characters and escape all 5 XML entities
  return value
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatFcpTime(t: RationalTime): string {
  if (t.num === 0n) return "0s";
  if (t.den === 1n) return `${t.num}s`;
  return `${t.num}/${t.den}s`;
}

function formatFcpFrameDuration(fps: RationalTime): string {
  const frameDur = RationalTime.ONE.div(fps);
  return `${frameDur.num}/${frameDur.den}s`;
}

function formatFcpColorSpace(cs: string): string {
  const lower = cs.toLowerCase();
  if (lower === "rec709" || lower === "bt709" || lower === "709") return "1-1-1 (Rec. 709)";
  if (lower === "rec2020" || lower === "bt2020") return "9-18-9 (Rec. 2020 PQ)";
  if (lower === "srgb") return "1-13-1";
  return cs;
}

function formatFcpAudioLayout(channels: number): string {
  if (channels <= 1) return "mono";
  if (channels === 2) return "stereo";
  return "surround";
}

function formatFcpAudioRate(sampleRate: number): string {
  if (sampleRate === 48000) return "48k";
  if (sampleRate === 44100) return "44.1k";
  if (sampleRate === 96000) return "96k";
  if (sampleRate === 32000) return "32k";
  return `${sampleRate}`;
}

function formatFcpFormatName(width: number, height: number, fps: RationalTime): string {
  const fpsVal = fps.toSeconds();
  let fpsTag: string;
  if (Math.abs(fpsVal - 24000 / 1001) < 0.001) fpsTag = "2398";
  else if (Math.abs(fpsVal - 30000 / 1001) < 0.001) fpsTag = "2997";
  else if (Math.abs(fpsVal - 60000 / 1001) < 0.001) fpsTag = "5994";
  else fpsTag = String(Math.round(fpsVal));
  if (width === 1920 && height === 1080) return `FFVideoFormat1080p${fpsTag}`;
  if (width === 3840 && height === 2160) return `FFVideoFormat3840x2160p${fpsTag}`;
  if (width === 1280 && height === 720) return `FFVideoFormat720p${fpsTag}`;
  return `FFVideoFormat${width}x${height}p${fpsTag}`;
}

interface FcpAssetEntry {
  id: string;
  key: string;
  name: string;
  src: string;
  duration: RationalTime;
  hasVideo: boolean;
  hasAudio: boolean;
  audioChannels: number;
  audioRate: number;
}

interface FcpMarker {
  start: RationalTime;
  duration: RationalTime;
  value: string;
  note: string;
}

interface FcpConnectedClip {
  lane: number;
  refId: string | null;
  name: string;
  offset: RationalTime;
  start: RationalTime;
  duration: RationalTime;
  rate: RationalTime;
  isAudio: boolean;
  role?: string;
  note?: string;
  markers: FcpMarker[];
}

interface FcpSpineEntry {
  kind: "asset-clip" | "gap";
  refId: string | null;
  name: string;
  timelineStart: RationalTime;
  timelineEnd: RationalTime;
  duration: RationalTime;
  sourceStart: RationalTime;
  rate: RationalTime;
  note?: string;
  markers: FcpMarker[];
  connected: FcpConnectedClip[];
}

/**
 * Export a resolved Cutfile timeline to Apple Final Cut Pro XML v1.10 (FCPXML).
 * Emits exact rational frameDuration/offset/start/duration values and connected overlay lanes.
 */
export function exportFcpxml(
  file: Cutfile,
  plan: ResolvedPlan,
  opts: ExportOptions = {}
): string {
  const film = file.getFilm();
  const baseDir = getBaseDir(file, opts);
  const useProxy = opts.useProxy ?? false;
  const indentSize = opts.indent ?? 2;
  const pad = (depth: number) => " ".repeat(depth * indentSize);

  const projectName = getTimelineName(plan, film.meta, opts);
  const fps = RationalTime.from(plan.fps);
  const frameDur = RationalTime.ONE.div(fps);
  const frameDurStr = formatFcpFrameDuration(fps);
  const totalDuration = RationalTime.from(plan.duration);

  // Resource registry (r1 is reserved for primary <format>)
  let nextResNum = 2;
  const assetRegistry = new Map<string, FcpAssetEntry>();

  const registerAsset = (
    node: ResolvedNode,
    asset: AssetRecord | null,
    fallbackDur: RationalTime,
    isVideoClip: boolean,
    isAudioClip: boolean
  ): FcpAssetEntry | null => {
    const src = resolveNodeTargetUrl(node, asset, baseDir, useProxy);
    if (!src) return null;

    const key = asset ? `asset:${asset.id}:${src}` : `node:${node.id}:${src}`;
    const existing = assetRegistry.get(key);
    if (existing) {
      if (isVideoClip) existing.hasVideo = true;
      if (isAudioClip) existing.hasAudio = true;
      if (fallbackDur.gt(existing.duration)) existing.duration = fallbackDur;
      return existing;
    }

    const id = `r${nextResNum++}`;
    const isImage = asset?.kind === "image";
    const assetDur = isImage
      ? RationalTime.ZERO
      : asset?.duration
        ? RationalTime.from(asset.duration)
        : fallbackDur;
    const hasVideo = asset ? (asset.kind === "video" || asset.kind === "av" || asset.kind === "image") : isVideoClip;
    const hasAudio = asset ? (asset.kind === "audio" || asset.kind === "av") : isAudioClip;

    const entry: FcpAssetEntry = {
      id,
      key,
      name: asset?.id ?? node.id,
      src,
      duration: assetDur,
      hasVideo,
      hasAudio,
      audioChannels: asset?.channels ?? plan.channels,
      audioRate: asset?.sample_rate ?? plan.sample_rate,
    };
    assetRegistry.set(key, entry);
    return entry;
  };

  // Build spine entries from resolved segments
  const spineEntries: FcpSpineEntry[] = [];
  let spineEnd = RationalTime.ZERO;

  for (const seg of plan.segments) {
    const segStart = RationalTime.from(seg.start);
    const segEnd = RationalTime.from(seg.end);
    const segDur = RationalTime.from(seg.duration);
    spineEnd = segEnd;

    const visual = findSegmentVisual(file, seg.nodes);
    const audio = findSegmentAudio(file, seg.nodes);

    const visualEntry = visual
      ? registerAsset(visual.node, visual.asset, segDur, true, visual.asset?.kind === "av")
      : null;

    const isAssetClip = visual != null && visualEntry != null && visual.node.kind !== "card";
    const sourceStart = isAssetClip && visual.node.in ? RationalTime.from(visual.node.in) : RationalTime.ZERO;
    const clipRate = isAssetClip ? RationalTime.from(visual.node.rate) : RationalTime.ONE;
    const clipName = deriveClipName(
      seg.segment_id,
      visual?.node ?? audio?.node ?? null,
      visual?.asset ?? audio?.asset ?? null,
      seg.meta
    );

    const switchNotePart = seg.switch_id ? ` switch=${seg.switch_id}=${seg.option_key ?? ""}` : "";
    const markers: FcpMarker[] = [];
    const role = seg.meta?.role;
    if (role != null && String(role).length > 0) {
      const roleStr = formatSignalValue(role);
      markers.push({
        start: sourceStart,
        duration: frameDur,
        value: `role: ${roleStr}`,
        note: `segment=${seg.segment_id}${switchNotePart}`,
      });
    }
    const humanSignal = seg.meta?.human_signal;
    if (humanSignal != null && formatSignalValue(humanSignal).length > 0) {
      const sigStr = formatSignalValue(humanSignal);
      markers.push({
        start: sourceStart,
        duration: frameDur,
        value: `human_signal: ${sigStr}`,
        note: `segment=${seg.segment_id}${switchNotePart}`,
      });
    }

    let note: string | undefined;
    if (!isAssetClip && visual) {
      const titlePart = typeof visual.node.params?.title === "string" ? `: ${visual.node.params.title}` : "";
      note = `cutfile ${visual.node.kind} node '${visual.node.id}'${titlePart} (segment=${seg.segment_id}${switchNotePart})`;
    }

    const spineEntry: FcpSpineEntry = {
      kind: isAssetClip ? "asset-clip" : "gap",
      refId: isAssetClip ? visualEntry.id : null,
      name: clipName,
      timelineStart: segStart,
      timelineEnd: segEnd,
      duration: segDur,
      sourceStart,
      rate: clipRate,
      note,
      markers,
      connected: [],
    };

    // If segment has a companion separate audio node (not the same av node already on spine), connect on lane -1
    if (audio && (!isAssetClip || audio.node.id !== visual?.node.id)) {
      const audioEntry = registerAsset(audio.node, audio.asset, segDur, false, true);
      if (audioEntry) {
        const audioIn = audio.node.in ? RationalTime.from(audio.node.in) : RationalTime.ZERO;
        spineEntry.connected.push({
          lane: -1,
          refId: audioEntry.id,
          name: deriveClipName(`${seg.segment_id}_audio`, audio.node, audio.asset, seg.meta),
          offset: sourceStart,
          start: audioIn,
          duration: segDur,
          rate: RationalTime.from(audio.node.rate),
          isAudio: true,
          role: "dialogue",
          markers: [],
        });
      }
    }

    spineEntries.push(spineEntry);
  }

  // If overlays extend past the last segment (or there are overlays on an empty spine), add a trailing gap
  if (totalDuration.gt(spineEnd)) {
    spineEntries.push({
      kind: "gap",
      refId: null,
      name: "Gap",
      timelineStart: spineEnd,
      timelineEnd: totalDuration,
      duration: totalDuration.sub(spineEnd),
      sourceStart: RationalTime.ZERO,
      rate: RationalTime.ONE,
      markers: [],
      connected: [],
    });
  }

  // Classify & pack overlays into positive (video) and negative (audio) FCPXML lanes
  const visualOverlays: OverlayLaneItem[] = [];
  const audioOverlays: OverlayLaneItem[] = [];

  for (const ov of plan.overlays) {
    if (isGlobalColorOnlyOverlay(ov)) continue;
    const start = RationalTime.from(ov.start);
    const end = RationalTime.from(ov.end);
    const duration = RationalTime.from(ov.duration);
    const siblingVisualOps = collectSiblingOps(ov.nodes, ["video.", "color."]);
    const siblingAudioOps = collectSiblingOps(ov.nodes, ["audio."]);

    for (const ovNode of ov.nodes) {
      const vUnwrapped = unwrapVisualNode(file, ovNode);
      if (vUnwrapped) {
        const withOps =
          siblingVisualOps.length > 0
            ? { ...vUnwrapped, ops: [...vUnwrapped.ops, ...siblingVisualOps] }
            : vUnwrapped;
        visualOverlays.push({ overlay: ov, unwrapped: withOps, start, end, duration });
      }
      const aUnwrapped = unwrapAudioNode(file, ovNode);
      // Avoid duplicating an av overlay onto a negative lane if it already has an asset-clip with audio on a positive lane
      if (aUnwrapped && (!vUnwrapped || aUnwrapped.node.id !== vUnwrapped.node.id)) {
        const withOps =
          siblingAudioOps.length > 0
            ? { ...aUnwrapped, ops: [...aUnwrapped.ops, ...siblingAudioOps] }
            : aUnwrapped;
        audioOverlays.push({ overlay: ov, unwrapped: withOps, start, end, duration });
      }
    }
  }

  const findAnchorSpineEntry = (time: RationalTime): FcpSpineEntry | null => {
    if (spineEntries.length === 0) return null;
    for (const entry of spineEntries) {
      if (time.gte(entry.timelineStart) && time.lt(entry.timelineEnd)) {
        return entry;
      }
    }
    return spineEntries[spineEntries.length - 1];
  };

  // Attach visual overlays on positive lanes: 1, 2, 3, ...
  const packedVideo = packOverlaysIntoLanes(visualOverlays);
  packedVideo.forEach((lane, idx) => {
    const fcpLane = idx + 1;
    for (const item of lane.items) {
      const parent = findAnchorSpineEntry(item.start);
      if (!parent) continue;

      const { overlay: ov, unwrapped } = item;
      const assetEntry = registerAsset(
        unwrapped.node,
        unwrapped.asset,
        item.duration,
        true,
        unwrapped.asset?.kind === "av"
      );
      const localOffset = parent.sourceStart.add(item.start.sub(parent.timelineStart));
      const clipStart = unwrapped.node.in ? RationalTime.from(unwrapped.node.in) : RationalTime.ZERO;
      const clipName = deriveClipName(ov.overlay_id, unwrapped.node, unwrapped.asset, ov.meta);
      const clipMarkers: FcpMarker[] = [];

      if (unwrapped.node.kind === "code") {
        const triggerValue = `code: ${clipName}`;
        const triggerNote = `overlay=${ov.overlay_id} anchor=${ov.anchor_resolved_by} layer=${ov.layer}`;
        clipMarkers.push({
          start: assetEntry ? clipStart : RationalTime.ZERO,
          duration: frameDur,
          value: triggerValue,
          note: triggerNote,
        });
        parent.markers.push({
          start: localOffset,
          duration: frameDur,
          value: triggerValue,
          note: triggerNote,
        });
      }

      const note = !assetEntry
        ? `cutfile ${unwrapped.node.kind} overlay '${ov.overlay_id}' (layer=${ov.layer}, anchor=${ov.anchor_resolved_by})`
        : undefined;

      parent.connected.push({
        lane: fcpLane,
        refId: assetEntry ? assetEntry.id : null,
        name: clipName,
        offset: localOffset,
        start: assetEntry ? clipStart : RationalTime.ZERO,
        duration: item.duration,
        rate: RationalTime.from(unwrapped.node.rate),
        isAudio: false,
        note,
        markers: clipMarkers,
      });
    }
  });

  // Determine starting negative lane (if any spine clip already used lane -1 for companion dialogue audio, start overlays at -2)
  const hasCompanionDialogueAudio = spineEntries.some((s) => s.connected.some((c) => c.lane === -1));
  const audioLaneBase = hasCompanionDialogueAudio ? -2 : -1;

  const packedAudio = packOverlaysIntoLanes(audioOverlays);
  packedAudio.forEach((lane, idx) => {
    const fcpLane = audioLaneBase - idx;
    for (const item of lane.items) {
      const parent = findAnchorSpineEntry(item.start);
      if (!parent) continue;

      const { overlay: ov, unwrapped } = item;
      const assetEntry = registerAsset(unwrapped.node, unwrapped.asset, item.duration, false, true);
      const localOffset = parent.sourceStart.add(item.start.sub(parent.timelineStart));
      const clipStart = unwrapped.node.in ? RationalTime.from(unwrapped.node.in) : RationalTime.ZERO;
      const clipName = deriveClipName(ov.overlay_id, unwrapped.node, unwrapped.asset, ov.meta);
      const role =
        typeof ov.meta?.role === "string"
          ? ov.meta.role
          : unwrapped.ops.some((op) => op.op_name === "audio.mix_under_dialogue")
            ? "music"
            : "effects";

      parent.connected.push({
        lane: fcpLane,
        refId: assetEntry ? assetEntry.id : null,
        name: clipName,
        offset: localOffset,
        start: assetEntry ? clipStart : RationalTime.ZERO,
        duration: item.duration,
        rate: RationalTime.from(unwrapped.node.rate),
        isAudio: true,
        role,
        note: !assetEntry ? `cutfile audio overlay '${ov.overlay_id}' (layer=${ov.layer})` : undefined,
        markers: [],
      });
    }
  });

  // Render XML
  const lines: string[] = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(`<!DOCTYPE fcpxml>`);
  lines.push(`<fcpxml version="1.10">`);

  // <resources>
  lines.push(`${pad(1)}<resources>`);
  const fmtName = formatFcpFormatName(plan.width, plan.height, fps);
  const colorSpaceStr = formatFcpColorSpace(film.color_space);
  lines.push(
    `${pad(2)}<format id="r1" name="${escapeXml(fmtName)}" frameDuration="${frameDurStr}" width="${plan.width}" height="${plan.height}" colorSpace="${escapeXml(colorSpaceStr)}"/>`
  );

  for (const entry of assetRegistry.values()) {
    const attrs: string[] = [
      `id="${escapeXml(entry.id)}"`,
      `name="${escapeXml(entry.name)}"`,
      `start="0s"`,
      `duration="${formatFcpTime(entry.duration)}"`,
    ];
    if (entry.hasVideo) {
      attrs.push(`hasVideo="1"`, `format="r1"`);
    }
    if (entry.hasAudio) {
      attrs.push(
        `hasAudio="1"`,
        `audioSources="1"`,
        `audioChannels="${entry.audioChannels}"`,
        `audioRate="${entry.audioRate}"`
      );
    }
    lines.push(`${pad(2)}<asset ${attrs.join(" ")}>`);
    lines.push(`${pad(3)}<media-rep kind="original-media" src="${escapeXml(entry.src)}"/>`);
    lines.push(`${pad(2)}</asset>`);
  }
  lines.push(`${pad(1)}</resources>`);

  // Helper to emit timeMap for retimed clips (clip-local time -> source media time)
  const pushTimeMap = (
    depth: number,
    sourceStart: RationalTime,
    clipDur: RationalTime,
    rate: RationalTime
  ): void => {
    if (rate.eq(RationalTime.ONE)) return;
    const srcEnd = sourceStart.add(clipDur.mul(rate));
    lines.push(`${pad(depth)}<timeMap>`);
    lines.push(`${pad(depth + 1)}<timept time="0s" value="${formatFcpTime(sourceStart)}" interp="smooth2"/>`);
    lines.push(`${pad(depth + 1)}<timept time="${formatFcpTime(clipDur)}" value="${formatFcpTime(srcEnd)}" interp="smooth2"/>`);
    lines.push(`${pad(depth)}</timeMap>`);
  };

  const pushMarkers = (depth: number, markers: FcpMarker[]): void => {
    for (const m of markers) {
      const noteAttr = m.note ? ` note="${escapeXml(m.note)}"` : "";
      lines.push(
        `${pad(depth)}<marker start="${formatFcpTime(m.start)}" duration="${formatFcpTime(m.duration)}" value="${escapeXml(m.value)}"${noteAttr}/>`
      );
    }
  };

  // <library> -> <event> -> <project> -> <sequence> -> <spine>
  lines.push(`${pad(1)}<library>`);
  lines.push(`${pad(2)}<event name="${escapeXml(projectName)}">`);
  lines.push(`${pad(3)}<project name="${escapeXml(projectName)}">`);
  lines.push(
    `${pad(4)}<sequence format="r1" duration="${formatFcpTime(totalDuration)}" tcStart="0s" tcFormat="NDF" audioLayout="${formatFcpAudioLayout(plan.channels)}" audioRate="${formatFcpAudioRate(plan.sample_rate)}">`
  );
  lines.push(`${pad(5)}<spine>`);

  for (const entry of spineEntries) {
    const hasChildren =
      Boolean(entry.note) ||
      !entry.rate.eq(RationalTime.ONE) ||
      entry.connected.length > 0 ||
      entry.markers.length > 0;

    if (entry.kind === "asset-clip" && entry.refId) {
      const attrs = [
        `ref="${escapeXml(entry.refId)}"`,
        `offset="${formatFcpTime(entry.timelineStart)}"`,
        `name="${escapeXml(entry.name)}"`,
        `start="${formatFcpTime(entry.sourceStart)}"`,
        `duration="${formatFcpTime(entry.duration)}"`,
        `format="r1"`,
        `tcFormat="NDF"`,
      ];
      if (!hasChildren) {
        lines.push(`${pad(6)}<asset-clip ${attrs.join(" ")}/>`);
      } else {
        lines.push(`${pad(6)}<asset-clip ${attrs.join(" ")}>`);
        if (entry.note) lines.push(`${pad(7)}<note>${escapeXml(entry.note)}</note>`);
        pushTimeMap(7, entry.sourceStart, entry.duration, entry.rate);
        for (const conn of entry.connected) {
          emitConnectedClip(conn, 7);
        }
        pushMarkers(7, entry.markers);
        lines.push(`${pad(6)}</asset-clip>`);
      }
    } else {
      const attrs = [
        `name="${escapeXml(entry.name)}"`,
        `offset="${formatFcpTime(entry.timelineStart)}"`,
        `duration="${formatFcpTime(entry.duration)}"`,
        `start="0s"`,
      ];
      if (!hasChildren) {
        lines.push(`${pad(6)}<gap ${attrs.join(" ")}/>`);
      } else {
        lines.push(`${pad(6)}<gap ${attrs.join(" ")}>`);
        if (entry.note) lines.push(`${pad(7)}<note>${escapeXml(entry.note)}</note>`);
        for (const conn of entry.connected) {
          emitConnectedClip(conn, 7);
        }
        pushMarkers(7, entry.markers);
        lines.push(`${pad(6)}</gap>`);
      }
    }
  }

  function emitConnectedClip(conn: FcpConnectedClip, depth: number): void {
    const hasChildren =
      Boolean(conn.note) || !conn.rate.eq(RationalTime.ONE) || conn.markers.length > 0;

    if (conn.refId) {
      const attrs = [
        `lane="${conn.lane}"`,
        `ref="${escapeXml(conn.refId)}"`,
        `offset="${formatFcpTime(conn.offset)}"`,
        `name="${escapeXml(conn.name)}"`,
        `start="${formatFcpTime(conn.start)}"`,
        `duration="${formatFcpTime(conn.duration)}"`,
      ];
      if (!conn.isAudio) {
        attrs.push(`format="r1"`);
      }
      if (conn.role) {
        attrs.push(`role="${escapeXml(conn.role)}"`);
      }
      if (!hasChildren) {
        lines.push(`${pad(depth)}<asset-clip ${attrs.join(" ")}/>`);
      } else {
        lines.push(`${pad(depth)}<asset-clip ${attrs.join(" ")}>`);
        if (conn.note) lines.push(`${pad(depth + 1)}<note>${escapeXml(conn.note)}</note>`);
        pushTimeMap(depth + 1, conn.start, conn.duration, conn.rate);
        pushMarkers(depth + 1, conn.markers);
        lines.push(`${pad(depth)}</asset-clip>`);
      }
    } else {
      const attrs = [
        `lane="${conn.lane}"`,
        `name="${escapeXml(conn.name)}"`,
        `offset="${formatFcpTime(conn.offset)}"`,
        `duration="${formatFcpTime(conn.duration)}"`,
        `start="0s"`,
      ];
      if (!hasChildren) {
        lines.push(`${pad(depth)}<gap ${attrs.join(" ")}/>`);
      } else {
        lines.push(`${pad(depth)}<gap ${attrs.join(" ")}>`);
        if (conn.note) lines.push(`${pad(depth + 1)}<note>${escapeXml(conn.note)}</note>`);
        pushMarkers(depth + 1, conn.markers);
        lines.push(`${pad(depth)}</gap>`);
      }
    }
  }

  lines.push(`${pad(5)}</spine>`);
  lines.push(`${pad(4)}</sequence>`);
  lines.push(`${pad(3)}</project>`);
  lines.push(`${pad(2)}</event>`);
  lines.push(`${pad(1)}</library>`);
  lines.push(`</fcpxml>`);

  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// 3. SRT Subtitle Exporter
// ---------------------------------------------------------------------------

interface MappedTimelineEvent {
  eventId: string;
  assetId: string;
  kind: string;
  label: string;
  start: RationalTime;
  end: RationalTime;
}

interface SrtCue {
  startMs: number;
  endMs: number;
  text: string;
}

function toExactMilliseconds(t: RationalTime): number {
  if (t.num <= 0n) return 0;
  // Half-away-from-zero exact rational millisecond rounding
  return Number((t.num * 2000n + t.den) / (2n * t.den));
}

function formatSrtTimestamp(totalMs: number): string {
  const clamped = Math.max(0, Math.trunc(totalMs));
  const ms = clamped % 1000;
  const totalSec = Math.floor(clamped / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hr = Math.floor(totalMin / 60);
  return (
    String(hr).padStart(2, "0") +
    ":" +
    String(min).padStart(2, "0") +
    ":" +
    String(sec).padStart(2, "0") +
    "," +
    String(ms).padStart(3, "0")
  );
}

function loadAssetEvents(file: Cutfile, assetId: string, kind: string): EventInterval[] {
  const rows = file.db
    .prepare(
      `SELECT id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta
       FROM events
       WHERE asset_id = ? AND kind = ?`
    )
    .all(assetId, kind) as Record<string, unknown>[];

  const events: EventInterval[] = rows.map((row) => ({
    id: String(row.id),
    asset_id: String(row.asset_id),
    kind: String(row.kind),
    label: String(row.label),
    in: { num: Number(row.in_num), den: Number(row.in_den) },
    out: { num: Number(row.out_num), den: Number(row.out_den) },
    meta: typeof row.meta === "string" && row.meta.length > 0 ? (JSON.parse(row.meta) as MetaObject) : {},
  }));

  events.sort((a, b) => {
    const c = RationalTime.from(a.in).cmp(RationalTime.from(b.in));
    if (c !== 0) return c;
    const d = RationalTime.from(a.out).cmp(RationalTime.from(b.out));
    if (d !== 0) return d;
    return a.id.localeCompare(b.id);
  });

  return events;
}

function joinCueWords(words: string[]): string {
  let out = "";
  for (const raw of words) {
    const w = raw.trim();
    if (!w) continue;
    if (out.length === 0) {
      out = w;
    } else if (/^[,.;:!?)\]]+$/.test(w)) {
      out += w;
    } else {
      out += " " + w;
    }
  }
  return out;
}

function endsSentence(label: string): boolean {
  return /[.?!]["')\]]*$/.test(label.trim());
}

/**
 * Map indexed `caption` or `word` events onto the resolved timeline and export standard `.srt` subtitles.
 * Respects active switch options, clip trims, `node.rate` retiming, and deduplicates across
 * video+audio nodes pointing at the same asset.
 */
export function exportSrt(
  file: Cutfile,
  plan: ResolvedPlan,
  opts: SrtExportOptions = {}
): string {
  const maxWordsPerCue = Math.max(1, opts.maxWordsPerCue ?? 7);
  const maxCueDurationSec = opts.maxCueDurationSec ?? 3.5;
  const pauseBreakSec = opts.pauseBreakSec ?? 0.6;
  const candidateKinds = opts.eventKinds && opts.eventKinds.length > 0 ? opts.eventKinds : ["caption", "word"];

  // Collect active timeline segments (segments + media overlays)
  interface MediaSegment {
    ownerKey: string;
    timelineStart: RationalTime;
    timelineEnd: RationalTime;
    duration: RationalTime;
    mediaNodes: ResolvedNode[];
  }

  const segments: MediaSegment[] = [];
  plan.segments.forEach((seg, idx) => {
    const mediaNodes = collectMediaNodes(seg.nodes);
    if (mediaNodes.length > 0) {
      segments.push({
        ownerKey: `segment:${idx}:${seg.segment_id}:${seg.option_key ?? ""}`,
        timelineStart: RationalTime.from(seg.start),
        timelineEnd: RationalTime.from(seg.end),
        duration: RationalTime.from(seg.duration),
        mediaNodes,
      });
    }
  });

  plan.overlays.forEach((ov, idx) => {
    const mediaNodes = collectMediaNodes(ov.nodes);
    if (mediaNodes.length > 0) {
      segments.push({
        ownerKey: `overlay:${idx}:${ov.overlay_id}`,
        timelineStart: RationalTime.from(ov.start),
        timelineEnd: RationalTime.from(ov.end),
        duration: RationalTime.from(ov.duration),
        mediaNodes,
      });
    }
  });

  if (segments.length === 0) return "";

  const eventCache = new Map<string, EventInterval[]>();
  const getEvents = (assetId: string, kind: string): EventInterval[] => {
    const cacheKey = `${assetId}\0${kind}`;
    let cached = eventCache.get(cacheKey);
    if (!cached) {
      cached = loadAssetEvents(file, assetId, kind);
      eventCache.set(cacheKey, cached);
    }
    return cached;
  };

  const mapEventsForKind = (kind: string): MappedTimelineEvent[] => {
    const mapped: MappedTimelineEvent[] = [];
    const globalDedup = new Set<string>();

    for (const seg of segments) {
      // Deduplicate media nodes pointing at the same asset within the same segment/overlay
      const seenNodeConfigs = new Set<string>();
      const seenEventsInSeg = new Set<string>();

      for (const node of seg.mediaNodes) {
        if (!node.asset_id) continue;
        const mediaIn = node.in ? RationalTime.from(node.in) : RationalTime.ZERO;
        const rate = RationalTime.from(node.rate);
        const nodeKey = `${node.asset_id}|${mediaIn.toString()}|${rate.toString()}`;
        if (seenNodeConfigs.has(nodeKey)) continue;
        seenNodeConfigs.add(nodeKey);

        const rawEvents = getEvents(node.asset_id, kind);
        if (rawEvents.length === 0) continue;

        const consumedSourceDur = seg.duration.mul(rate);
        const naturalSrcEnd = mediaIn.add(consumedSourceDur);
        const srcEnd = node.out ? RationalTime.from(node.out).min(naturalSrcEnd) : naturalSrcEnd;
        const srcStart = mediaIn;

        for (const ev of rawEvents) {
          const evIn = RationalTime.from(ev.in);
          const evOut = RationalTime.from(ev.out);

          // Skip events completely outside the active trimmed source window
          if (evOut.lte(srcStart) || evIn.gte(srcEnd)) continue;

          // Deduplicate same event across separate video+audio nodes pointing at the same asset
          const segEvKey = `${ev.asset_id}\0${ev.id}`;
          if (seenEventsInSeg.has(segEvKey)) continue;
          seenEventsInSeg.add(segEvKey);

          const clampedIn = evIn.max(srcStart);
          const clampedOut = evOut.min(srcEnd);
          if (clampedOut.lte(clampedIn)) continue;

          const tlStart = seg.timelineStart.add(clampedIn.sub(mediaIn).div(rate)).max(seg.timelineStart);
          const tlEnd = seg.timelineStart.add(clampedOut.sub(mediaIn).div(rate)).min(seg.timelineEnd);
          if (tlEnd.lte(tlStart)) continue;

          const dedupKey = `${ev.id}|${tlStart.toString()}|${tlEnd.toString()}`;
          if (globalDedup.has(dedupKey)) continue;
          globalDedup.add(dedupKey);

          mapped.push({
            eventId: ev.id,
            assetId: ev.asset_id,
            kind: ev.kind,
            label: ev.label,
            start: tlStart,
            end: tlEnd,
          });
        }
      }
    }

    mapped.sort((a, b) => {
      const c = a.start.cmp(b.start);
      if (c !== 0) return c;
      const d = a.end.cmp(b.end);
      if (d !== 0) return d;
      return a.eventId.localeCompare(b.eventId);
    });

    return mapped;
  };

  let chosenKind: string | null = null;
  let chosenEvents: MappedTimelineEvent[] = [];
  for (const kind of candidateKinds) {
    const events = mapEventsForKind(kind);
    if (events.length > 0) {
      chosenKind = kind;
      chosenEvents = events;
      break;
    }
  }

  if (!chosenKind || chosenEvents.length === 0) return "";

  const cues: SrtCue[] = [];

  if (chosenKind === "word") {
    let buf: MappedTimelineEvent[] = [];

    const flush = (): void => {
      if (buf.length === 0) return;
      const text = joinCueWords(buf.map((e) => e.label));
      if (text.length > 0) {
        const startMs = toExactMilliseconds(buf[0].start);
        const endMs = Math.max(startMs + 1, toExactMilliseconds(buf[buf.length - 1].end));
        cues.push({ startMs, endMs, text });
      }
      buf = [];
    };

    for (const ev of chosenEvents) {
      if (buf.length > 0) {
        const prev = buf[buf.length - 1];
        const gapSec = ev.start.sub(prev.end).toSeconds();
        const projectedDurSec = ev.end.sub(buf[0].start).toSeconds();

        if (
          gapSec > pauseBreakSec ||
          buf.length >= maxWordsPerCue ||
          projectedDurSec > maxCueDurationSec
        ) {
          flush();
        }
      }

      buf.push(ev);
      if (endsSentence(ev.label)) {
        flush();
      }
    }
    flush();
  } else {
    // Direct caption cues (e.g. "caption" events)
    for (const ev of chosenEvents) {
      const text = ev.label.trim();
      if (!text) continue;
      const startMs = toExactMilliseconds(ev.start);
      const endMs = Math.max(startMs + 1, toExactMilliseconds(ev.end));
      cues.push({ startMs, endMs, text });
    }
  }

  if (cues.length === 0) return "";

  // Prevent rounding-induced overlap between adjacent cues
  for (let i = 0; i < cues.length - 1; i++) {
    if (cues[i].endMs > cues[i + 1].startMs && cues[i].startMs < cues[i + 1].startMs) {
      cues[i].endMs = cues[i + 1].startMs;
    }
  }

  const blocks = cues.map(
    (cue, idx) =>
      `${idx + 1}\n${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(cue.endMs)}\n${cue.text}`
  );
  return blocks.join("\n\n") + "\n";
}

// ---------------------------------------------------------------------------
// 4. Unified Dispatcher
// ---------------------------------------------------------------------------

/**
 * Unified NLE & subtitle exporter for a resolved Cutfile timeline.
 */
export function exportFilm(
  file: Cutfile,
  plan: ResolvedPlan,
  format: ExportFormat,
  opts?: ExportOptions
): string {
  switch (format) {
    case "otio":
      return exportOtio(file, plan, opts);
    case "fcpxml":
      return exportFcpxml(file, plan, opts);
    case "srt":
      return exportSrt(file, plan, opts);
    default: {
      const exhaustive: never = format;
      throw new Error(`Unsupported export format: '${String(exhaustive)}'`);
    }
  }
}
