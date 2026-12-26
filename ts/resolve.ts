import { RationalTime } from "./rational.ts";
import type { Cutfile } from "./store.ts";
import type {
  AnchorEdge,
  AnchorResolvedBy,
  EventInterval,
  LeafNodeKind,
  LockEntry,
  MetaObject,
  NodeKind,
  ResolvedNode,
  ResolvedOverlay,
  ResolvedPlan,
  ResolvedSegment,
  ResolvedSwitch,
  ResolveOverrides,
} from "./types.ts";

interface NodeRow {
  id: string;
  parent_id: string | null;
  overlay_id: string | null;
  ord: number;
  kind: NodeKind;
  layer: number;
  option_key: string | null;
  active_option: string | null;
  asset_id: string | null;
  in_num: number | null;
  in_den: number | null;
  out_num: number | null;
  out_den: number | null;
  duration_num: number | null;
  duration_den: number | null;
  rate_num: number;
  rate_den: number;
  op_name: string | null;
  params: string;
  meta: string;
}

interface ActiveMediaLeaf {
  id: string;
  asset_id: string;
  in: RationalTime;
  out: RationalTime;
  rate: RationalTime;
  start: RationalTime;
  end: RationalTime;
}

interface ResolvedNodeContext {
  id: string;
  kind: NodeKind;
  start: RationalTime;
  end: RationalTime;
  duration: RationalTime;
  mediaLeaves: ActiveMediaLeaf[];
}

interface WalkResult {
  duration: RationalTime;
  segments: ResolvedSegment[];
  overlays: ResolvedOverlay[];
  nodes: ResolvedNode[];
  isMultiSegment: boolean;
  mediaLeaves: ActiveMediaLeaf[];
  /** Switch entries resolved with 0 duration inside this subtree that should inherit an enclosing stack/overlay span. */
  zeroDurSwitches: ResolvedSwitch[];
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  if (raw === "{}") return {} as T;
  return JSON.parse(raw) as T;
}

function compareNodes(a: NodeRow, b: NodeRow): number {
  const ordDiff = a.ord - b.ord;
  if (ordDiff !== 0) return ordDiff;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareOverlays(a: ResolvedOverlay, b: ResolvedOverlay): number {
  const layerDiff = a.layer - b.layer;
  if (layerDiff !== 0) return layerDiff;
  return a.overlay_id < b.overlay_id ? -1 : a.overlay_id > b.overlay_id ? 1 : 0;
}

function optionKeyOf(row: NodeRow): string {
  return row.option_key != null && row.option_key.length > 0 ? row.option_key : row.id;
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
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Deterministic Semantic Resolver for Cutfile (`Sequence + Stack + Switch`).
 *
 * Walks the unified `nodes` tree starting at `film.root_node_id`, evaluates active
 * `switch` options (with optional in-memory `--set switch=option` overrides), flattens
 * single-beat `stack`s into `segments` and multi-segment `stack` siblings into parallel
 * `overlays`, and resolves exact-rational event/edge anchored `overlays`.
 */
export function resolveFilm(file: Cutfile, overrides?: ResolveOverrides): ResolvedPlan {
  const db = file.db;
  const film = file.getFilm();
  const switchOverrides = normalizeOverrides(overrides);
  const warnings: string[] = [];
  const activeSwitches: ResolvedSwitch[] = [];
  const resolvedNodes = new Map<string, ResolvedNodeContext>();
  const visited = new Set<string>();

  // Bulk-load small graph tables once to avoid N+1 SQLite queries
  const nodesById = new Map<string, NodeRow>();
  const childrenByParent = new Map<string, NodeRow[]>();
  const overlayNodesByOverlayId = new Map<string, NodeRow[]>();

  const rawNodes = db.prepare(`SELECT * FROM nodes`).all() as Record<string, unknown>[];
  for (const r of rawNodes) {
    const row: NodeRow = {
      id: String(r.id),
      parent_id: (r.parent_id as string | null) ?? null,
      overlay_id: (r.overlay_id as string | null) ?? null,
      ord: Number(r.ord ?? 0),
      kind: r.kind as NodeKind,
      layer: Number(r.layer ?? 0),
      option_key: (r.option_key as string | null) ?? null,
      active_option: (r.active_option as string | null) ?? null,
      asset_id: (r.asset_id as string | null) ?? null,
      in_num: r.in_num != null ? Number(r.in_num) : null,
      in_den: r.in_den != null ? Number(r.in_den) : null,
      out_num: r.out_num != null ? Number(r.out_num) : null,
      out_den: r.out_den != null ? Number(r.out_den) : null,
      duration_num: r.duration_num != null ? Number(r.duration_num) : null,
      duration_den: r.duration_den != null ? Number(r.duration_den) : null,
      rate_num: Number(r.rate_num ?? 1),
      rate_den: Number(r.rate_den ?? 1),
      op_name: (r.op_name as string | null) ?? null,
      params: typeof r.params === "string" ? r.params : "{}",
      meta: typeof r.meta === "string" ? r.meta : "{}",
    };
    nodesById.set(row.id, row);

    if (row.parent_id !== null) {
      let list = childrenByParent.get(row.parent_id);
      if (!list) {
        list = [];
        childrenByParent.set(row.parent_id, list);
      }
      list.push(row);
    }
    if (row.overlay_id !== null) {
      let list = overlayNodesByOverlayId.get(row.overlay_id);
      if (!list) {
        list = [];
        overlayNodesByOverlayId.set(row.overlay_id, list);
      }
      list.push(row);
    }
  }

  for (const list of childrenByParent.values()) {
    if (list.length > 1) list.sort(compareNodes);
  }
  for (const list of overlayNodesByOverlayId.values()) {
    if (list.length > 1) list.sort(compareNodes);
  }

  // Bulk-load latest lock per node
  const latestLockByNode = new Map<string, LockEntry>();
  const rawLocks = db
    .prepare(`SELECT * FROM locks ORDER BY locked_at DESC, rowid DESC`)
    .all() as Record<string, unknown>[];
  for (const r of rawLocks) {
    const nodeId = String(r.node_id);
    if (!latestLockByNode.has(nodeId)) {
      latestLockByNode.set(nodeId, {
        node_id: nodeId,
        input_hash: String(r.input_hash),
        blob_sha256: (r.blob_sha256 as string | null) ?? null,
        cached_uri: (r.cached_uri as string | null) ?? null,
        sha256: String(r.sha256),
        locked_at: String(r.locked_at),
        meta: parseJson<MetaObject>(r.meta, {}),
      });
    }
  }

  // Hoist indexed O(log N) event lookup statement + local cache (never bulk-load events)
  const getEventStmt = db.prepare(`SELECT * FROM events WHERE id = ?`);
  const eventCache = new Map<string, EventInterval | null>();
  const getEvent = (eventId: string): EventInterval | null => {
    if (eventCache.has(eventId)) {
      return eventCache.get(eventId)!;
    }
    const r = getEventStmt.get(eventId) as Record<string, unknown> | undefined;
    const ev: EventInterval | null = r
      ? {
          id: String(r.id),
          asset_id: String(r.asset_id),
          kind: String(r.kind),
          label: String(r.label),
          in: { num: Number(r.in_num), den: Number(r.in_den) },
          out: { num: Number(r.out_num), den: Number(r.out_den) },
          meta: parseJson<MetaObject>(r.meta, {}),
        }
      : null;
    eventCache.set(eventId, ev);
    return ev;
  };

  const emptyWalk = (): WalkResult => ({
    duration: RationalTime.ZERO,
    segments: [],
    overlays: [],
    nodes: [],
    isMultiSegment: false,
    mediaLeaves: [],
    zeroDurSwitches: [],
  });

  const walkNode = (row: NodeRow, start: RationalTime): WalkResult => {
    const id = row.id;
    if (visited.has(id)) {
      warnings.push(`Cycle detected in node tree at '${id}'`);
      return emptyWalk();
    }

    visited.add(id);
    try {
      const meta = parseJson<MetaObject>(row.meta, {});
      const children = childrenByParent.get(id) ?? [];

      // -----------------------------------------------------------------------
      // 1. Structural: `sequence`
      // -----------------------------------------------------------------------
      if (row.kind === "sequence") {
        let cursor = start;
        const segments: ResolvedSegment[] = [];
        const overlays: ResolvedOverlay[] = [];
        const nodes: ResolvedNode[] = [];
        const mediaLeaves: ActiveMediaLeaf[] = [];

        for (const child of children) {
          const childRes = walkNode(child, cursor);
          cursor = cursor.add(childRes.duration);
          segments.push(...childRes.segments);
          overlays.push(...childRes.overlays);
          nodes.push(...childRes.nodes);
          mediaLeaves.push(...childRes.mediaLeaves);
        }

        const dur = cursor.sub(start);
        resolvedNodes.set(id, {
          id,
          kind: "sequence",
          start,
          end: cursor,
          duration: dur,
          mediaLeaves,
        });

        return {
          duration: dur,
          segments,
          overlays,
          nodes,
          isMultiSegment: true,
          mediaLeaves,
          zeroDurSwitches: [],
        };
      }

      // -----------------------------------------------------------------------
      // 2. Structural: `stack`
      // -----------------------------------------------------------------------
      if (row.kind === "stack") {
        const childResults: WalkResult[] = [];
        for (const child of children) {
          childResults.push(walkNode(child, start));
        }

        let dur = RationalTime.ZERO;
        if (row.duration_num != null && row.duration_den != null) {
          dur = new RationalTime(row.duration_num, row.duration_den).max(RationalTime.ZERO);
        } else {
          for (const cr of childResults) {
            if (cr.duration.gt(dur)) {
              dur = cr.duration;
            }
          }
        }
        const end = start.add(dur);

        // Durationless modifier children (e.g. color.lut or a film-grade switch) inherit the stack's span
        const remainingZeroDurSwitches: ResolvedSwitch[] = [];
        for (let i = 0; i < children.length; i++) {
          const child = children[i];
          const cr = childResults[i];
          if (cr.duration.eq(RationalTime.ZERO) && dur.gt(RationalTime.ZERO)) {
            const existingCtx = resolvedNodes.get(child.id);
            if (existingCtx) {
              existingCtx.end = end;
              existingCtx.duration = dur;
            }
            for (const sw of cr.zeroDurSwitches) {
              sw.end = end.toObject();
              sw.end_seconds = end.toSeconds();
            }
          } else {
            remainingZeroDurSwitches.push(...cr.zeroDurSwitches);
          }
        }

        const mediaLeaves: ActiveMediaLeaf[] = [];
        const nestedOverlays: ResolvedOverlay[] = [];
        const allNodes: ResolvedNode[] = [];
        for (const cr of childResults) {
          mediaLeaves.push(...cr.mediaLeaves);
          nestedOverlays.push(...cr.overlays);
          allNodes.push(...cr.nodes);
        }

        resolvedNodes.set(id, {
          id,
          kind: "stack",
          start,
          end,
          duration: dur,
          mediaLeaves,
        });

        const primaryIdx = childResults.findIndex((cr) => cr.isMultiSegment);
        if (primaryIdx >= 0) {
          // Multi-segment stack: primary sequence child emits segments; siblings emit full-span parallel overlays
          const segments = [...childResults[primaryIdx].segments];
          const stackOverlays: ResolvedOverlay[] = [...nestedOverlays];

          for (let i = 0; i < children.length; i++) {
            if (i === primaryIdx) continue;
            const sibRow = children[i];
            const sibRes = childResults[i];
            const sibLayer = sibRow.layer || 10;

            if (sibRes.isMultiSegment) {
              for (const seg of sibRes.segments) {
                if (seg.nodes.length === 0) continue;
                stackOverlays.push({
                  overlay_id: `__stack_${sibRow.id}_${seg.segment_id}`,
                  layer: sibLayer,
                  start: seg.start,
                  end: seg.end,
                  duration: seg.duration,
                  start_seconds: seg.start_seconds,
                  end_seconds: seg.end_seconds,
                  duration_seconds: seg.duration_seconds,
                  anchor_resolved_by: "stack",
                  nodes: seg.nodes,
                  meta: seg.meta,
                });
              }
            } else if (sibRes.nodes.length > 0) {
              stackOverlays.push({
                overlay_id: `__stack_${sibRow.id}`,
                layer: sibLayer,
                start: start.toObject(),
                end: end.toObject(),
                duration: dur.toObject(),
                start_seconds: start.toSeconds(),
                end_seconds: end.toSeconds(),
                duration_seconds: dur.toSeconds(),
                anchor_resolved_by: "stack",
                nodes: sibRes.nodes,
                meta: parseJson<MetaObject>(sibRow.meta, {}),
              });
            }
          }

          return {
            duration: dur,
            segments,
            overlays: stackOverlays,
            nodes: allNodes,
            isMultiSegment: true,
            mediaLeaves,
            zeroDurSwitches: remainingZeroDurSwitches,
          };
        }

        // Single-beat stack: emits one ResolvedSegment with id = stack.id
        const seg: ResolvedSegment = {
          segment_id: id,
          start: start.toObject(),
          end: end.toObject(),
          duration: dur.toObject(),
          start_seconds: start.toSeconds(),
          end_seconds: end.toSeconds(),
          duration_seconds: dur.toSeconds(),
          switch_id: null,
          option_key: null,
          nodes: allNodes,
          meta,
        };

        return {
          duration: dur,
          segments: [seg],
          overlays: nestedOverlays,
          nodes: allNodes,
          isMultiSegment: false,
          mediaLeaves,
          zeroDurSwitches: remainingZeroDurSwitches,
        };
      }

      // -----------------------------------------------------------------------
      // 3. Option-Space: `switch`
      // -----------------------------------------------------------------------
      if (row.kind === "switch") {
        if (children.length === 0) {
          warnings.push(`Switch '${id}' has no option children`);
          resolvedNodes.set(id, {
            id,
            kind: "switch",
            start,
            end: start,
            duration: RationalTime.ZERO,
            mediaLeaves: [],
          });
          return emptyWalk();
        }

        const options = children.map(optionKeyOf);
        const defaultOption =
          row.active_option != null && row.active_option.length > 0 ? row.active_option : options[0];
        const requested = switchOverrides[id];

        let chosenChild: NodeRow | undefined;
        if (requested !== undefined) {
          chosenChild = children.find((c) => optionKeyOf(c) === requested);
          if (!chosenChild) {
            warnings.push(
              `Switch '${id}': requested option '${requested}' not found; falling back to '${defaultOption}'`
            );
          }
        }
        if (!chosenChild) {
          chosenChild = children.find((c) => optionKeyOf(c) === defaultOption);
          if (!chosenChild) {
            warnings.push(
              `Switch '${id}': active_option '${defaultOption}' not found; falling back to '${options[0]}'`
            );
            chosenChild = children[0];
          }
        }

        const resolvedOptionKey = optionKeyOf(chosenChild);

        const switchEntry: ResolvedSwitch = {
          switch_id: id,
          active_option: resolvedOptionKey,
          default_option: defaultOption,
          options,
          start: start.toObject(),
          end: start.toObject(),
          start_seconds: start.toSeconds(),
          end_seconds: start.toSeconds(),
          meta,
        };
        activeSwitches.push(switchEntry);

        const childRes = walkNode(chosenChild, start);
        const end = start.add(childRes.duration);

        switchEntry.end = end.toObject();
        switchEntry.end_seconds = end.toSeconds();

        resolvedNodes.set(id, {
          id,
          kind: "switch",
          start,
          end,
          duration: childRes.duration,
          mediaLeaves: childRes.mediaLeaves,
        });

        // Tag single-segment result with switch provenance if not already tagged
        if (childRes.segments.length === 1) {
          const seg = childRes.segments[0];
          if (seg.switch_id === null) {
            seg.switch_id = id;
            seg.option_key = resolvedOptionKey;
          }
        }

        const zeroDurSwitches = childRes.duration.eq(RationalTime.ZERO)
          ? [switchEntry, ...childRes.zeroDurSwitches]
          : childRes.zeroDurSwitches;

        return {
          duration: childRes.duration,
          segments: childRes.segments,
          overlays: childRes.overlays,
          nodes: childRes.nodes,
          isMultiSegment: childRes.isMultiSegment,
          mediaLeaves: childRes.mediaLeaves,
          zeroDurSwitches,
        };
      }

      // -----------------------------------------------------------------------
      // 4. Leaf / Effect: `media | card | code | 3d | gen | op`
      // -----------------------------------------------------------------------
      const tIn =
        row.in_num != null && row.in_den != null ? new RationalTime(row.in_num, row.in_den) : null;
      const tOut =
        row.out_num != null && row.out_den != null ? new RationalTime(row.out_num, row.out_den) : null;
      const explicitDur =
        row.duration_num != null && row.duration_den != null
          ? new RationalTime(row.duration_num, row.duration_den).max(RationalTime.ZERO)
          : null;
      const rate = new RationalTime(row.rate_num || 1, row.rate_den || 1);
      const params = parseJson<Record<string, unknown>>(row.params, {});

      // Walk any wrapped child nodes (e.g. `op` wrapping `media` or a `switch`)
      const childResults: WalkResult[] = [];
      const resolvedChildren: ResolvedNode[] = [];
      const childOverlays: ResolvedOverlay[] = [];
      const mediaLeaves: ActiveMediaLeaf[] = [];
      const zeroDurSwitches: ResolvedSwitch[] = [];

      for (const child of children) {
        const cr = walkNode(child, start);
        childResults.push(cr);
        resolvedChildren.push(...cr.nodes);
        childOverlays.push(...cr.overlays);
        mediaLeaves.push(...cr.mediaLeaves);
        zeroDurSwitches.push(...cr.zeroDurSwitches);
      }

      // Leaf duration resolution per SPEC.md:
      // 1. Explicit duration
      // 2. Else (out - in) / rate clamped >= 0
      // 3. Else if op with children, first child's duration
      // 4. Else 0/1
      let dur: RationalTime;
      if (explicitDur !== null) {
        dur = explicitDur;
      } else if (tIn !== null && tOut !== null) {
        dur = tOut.sub(tIn).div(rate).max(RationalTime.ZERO);
      } else if (row.kind === "op" && childResults.length > 0) {
        dur = childResults[0].duration;
      } else {
        dur = RationalTime.ZERO;
      }

      const end = start.add(dur);

      if (row.kind === "media" && row.asset_id !== null && tIn !== null) {
        const effectiveOut = tOut ?? tIn.add(dur.mul(rate));
        mediaLeaves.push({
          id,
          asset_id: row.asset_id,
          in: tIn,
          out: effectiveOut,
          rate,
          start,
          end,
        });
      }

      resolvedNodes.set(id, {
        id,
        kind: row.kind,
        start,
        end,
        duration: dur,
        mediaLeaves,
      });

      const resolvedNode: ResolvedNode = {
        id,
        kind: row.kind as LeafNodeKind,
        layer: row.layer,
        asset_id: row.asset_id,
        in: tIn ? tIn.toObject() : null,
        out: tOut ? tOut.toObject() : null,
        duration: explicitDur !== null ? explicitDur.toObject() : dur.gt(RationalTime.ZERO) ? dur.toObject() : null,
        rate: rate.toObject(),
        op_name: row.op_name,
        params,
        children: resolvedChildren,
        lock: latestLockByNode.get(id) ?? null,
        meta,
      };

      const seg: ResolvedSegment = {
        segment_id: id,
        start: start.toObject(),
        end: end.toObject(),
        duration: dur.toObject(),
        start_seconds: start.toSeconds(),
        end_seconds: end.toSeconds(),
        duration_seconds: dur.toSeconds(),
        switch_id: null,
        option_key: null,
        nodes: [resolvedNode],
        meta,
      };

      return {
        duration: dur,
        segments: [seg],
        overlays: childOverlays,
        nodes: [resolvedNode],
        isMultiSegment: false,
        mediaLeaves,
        zeroDurSwitches,
      };
    } finally {
      visited.delete(id);
    }
  };

  // Walk from film.root_node_id at cursor 0/1
  const rootRow = nodesById.get(film.root_node_id);
  let rootRes: WalkResult;
  if (!rootRow) {
    warnings.push(`Root node '${film.root_node_id}' not found in nodes table`);
    rootRes = emptyWalk();
  } else {
    rootRes = walkNode(rootRow, RationalTime.ZERO);
  }

  // ---------------------------------------------------------------------------
  // Overlay Anchor Resolution (exact rational math)
  // ---------------------------------------------------------------------------
  const resolveAnchor = (
    overlayId: string,
    refNodeId: string,
    eventId: string | null,
    edge: AnchorEdge,
    offset: RationalTime,
    fallbackOffset: RationalTime | null
  ): { time: RationalTime; resolvedBy: AnchorResolvedBy } | null => {
    const ref = resolvedNodes.get(refNodeId);
    if (!ref) {
      // Referenced node is inside an inactive switch option — cleanly inactive
      return null;
    }

    if (eventId !== null) {
      const ev = getEvent(eventId);
      if (ev) {
        const evIn = RationalTime.from(ev.in);
        const evOut = RationalTime.from(ev.out);
        const matchedLeaf = ref.mediaLeaves.find(
          (leaf) => leaf.asset_id === ev.asset_id && evIn.gte(leaf.in) && evOut.lte(leaf.out)
        );
        if (matchedLeaf) {
          const evPoint = edge === "end" ? evOut : evIn;
          const localOffset = evPoint.sub(matchedLeaf.in).div(matchedLeaf.rate);
          const time = matchedLeaf.start.add(localOffset).add(offset);
          return { time, resolvedBy: "event" };
        }
        warnings.push(
          `Overlay '${overlayId}': event '${eventId}' is outside active media under node '${refNodeId}'; falling back`
        );
      } else {
        warnings.push(`Overlay '${overlayId}': event '${eventId}' not found; falling back`);
      }

      if (fallbackOffset !== null) {
        return { time: ref.start.add(fallbackOffset), resolvedBy: "fallback" };
      }
      const edgeBase = edge === "end" ? ref.end : ref.start;
      return { time: edgeBase.add(offset), resolvedBy: "edge" };
    }

    const base = edge === "end" ? ref.end : ref.start;
    return { time: base.add(offset), resolvedBy: "edge" };
  };

  const overlayRows = db
    .prepare(`SELECT * FROM overlays ORDER BY layer ASC, id ASC`)
    .all() as Record<string, unknown>[];

  const anchoredOverlays: ResolvedOverlay[] = [];
  for (const row of overlayRows) {
    const overlayId = String(row.id);
    const startRefNodeId = String(row.start_ref_node_id);
    const startEventId = (row.start_event_id as string | null) ?? null;
    const startEdge = ((row.start_edge as AnchorEdge | null) ?? "start") as AnchorEdge;
    const startOffset = new RationalTime(Number(row.start_offset_num ?? 0), Number(row.start_offset_den ?? 1));
    const startFallback =
      row.start_fallback_num != null && row.start_fallback_den != null
        ? new RationalTime(Number(row.start_fallback_num), Number(row.start_fallback_den))
        : null;

    const startAnchor = resolveAnchor(
      overlayId,
      startRefNodeId,
      startEventId,
      startEdge,
      startOffset,
      startFallback
    );
    if (!startAnchor) continue;

    const explicitDur =
      row.duration_num != null && row.duration_den != null
        ? new RationalTime(Number(row.duration_num), Number(row.duration_den))
        : null;
    const endRefNodeId = (row.end_ref_node_id as string | null) ?? null;

    let endTime: RationalTime;
    if (endRefNodeId !== null) {
      const endOffset = new RationalTime(Number(row.end_offset_num ?? 0), Number(row.end_offset_den ?? 1));
      const endAnchor = resolveAnchor(
        overlayId,
        endRefNodeId,
        (row.end_event_id as string | null) ?? null,
        ((row.end_edge as AnchorEdge | null) ?? "end") as AnchorEdge,
        endOffset,
        null
      );
      if (endAnchor) {
        endTime = endAnchor.time;
      } else if (explicitDur !== null) {
        warnings.push(
          `Overlay '${overlayId}': end_ref_node_id '${endRefNodeId}' is inactive; falling back to duration`
        );
        endTime = startAnchor.time.add(explicitDur);
      } else {
        warnings.push(
          `Overlay '${overlayId}': end_ref_node_id '${endRefNodeId}' is inactive and no duration is set; skipping`
        );
        continue;
      }
    } else if (explicitDur !== null) {
      endTime = startAnchor.time.add(explicitDur);
    } else {
      warnings.push(`Overlay '${overlayId}' has neither end_ref_node_id nor duration; skipping`);
      continue;
    }

    const clampedStart = startAnchor.time.max(RationalTime.ZERO);
    const clampedEnd = endTime.max(clampedStart);
    const dur = clampedEnd.sub(clampedStart);

    // Resolve overlay's attached node subtree (unwrapping any switches inside the overlay too)
    const topOverlayNodes = overlayNodesByOverlayId.get(overlayId) ?? [];
    const resolvedOverlayNodes: ResolvedNode[] = [];
    for (const ovNodeRow of topOverlayNodes) {
      const ovRes = walkNode(ovNodeRow, clampedStart);
      if (ovRes.duration.eq(RationalTime.ZERO) && dur.gt(RationalTime.ZERO)) {
        const ctx = resolvedNodes.get(ovNodeRow.id);
        if (ctx) {
          ctx.end = clampedEnd;
          ctx.duration = dur;
        }
        for (const sw of ovRes.zeroDurSwitches) {
          sw.end = clampedEnd.toObject();
          sw.end_seconds = clampedEnd.toSeconds();
        }
      }
      resolvedOverlayNodes.push(...ovRes.nodes);
      anchoredOverlays.push(...ovRes.overlays);
    }

    anchoredOverlays.push({
      overlay_id: overlayId,
      layer: Number(row.layer ?? 10),
      start: clampedStart.toObject(),
      end: clampedEnd.toObject(),
      duration: dur.toObject(),
      start_seconds: clampedStart.toSeconds(),
      end_seconds: clampedEnd.toSeconds(),
      duration_seconds: dur.toSeconds(),
      anchor_resolved_by: startAnchor.resolvedBy,
      nodes: resolvedOverlayNodes,
      meta: parseJson<MetaObject>(row.meta, {}),
    });
  }

  const allOverlays = [...rootRes.overlays, ...anchoredOverlays].sort(compareOverlays);

  // Total film duration covers the root timeline and any trailing non-color-grade overlays
  let totalDuration = rootRes.duration;
  for (const ov of allOverlays) {
    const isColorOnly =
      ov.nodes.length > 0 && ov.nodes.every((n) => n.kind === "op" && Boolean(n.op_name?.startsWith("color.")));
    if (isColorOnly) continue;
    const ovEnd = RationalTime.from(ov.end);
    if (ovEnd.gt(totalDuration)) {
      totalDuration = ovEnd;
    }
  }

  const fps = RationalTime.from(film.fps);

  return {
    schema_version: film.schema_version,
    film_id: film.id,
    fps: fps.toObject(),
    width: film.width,
    height: film.height,
    sample_rate: film.sample_rate,
    channels: film.channels,
    target_lufs: film.target_lufs,
    duration: totalDuration.toObject(),
    duration_seconds: totalDuration.toSeconds(),
    switches: activeSwitches,
    segments: rootRes.segments,
    overlays: allOverlays,
    warnings,
  };
}

/**
 * Resolve options that someone asked for by name. `resolveFilm` falls back to defaults when a switch or
 * option doesn't exist. Here that is an error, so a typo can't quietly produce the wrong cut.
 */
export function resolveRequested(file: Cutfile, overrides?: ResolveOverrides): ResolvedPlan {
  assertSwitchesExist(file, normalizeOverrides(overrides));
  return resolveFilm(file, overrides);
}

export function assertSwitchesExist(file: Cutfile, requested: Record<string, string>): void {
  const known = new Map(file.listSwitches().map((s) => [s.id, file.listChildren(s.id).map((c) => c.option_key)]));
  for (const [id, option] of Object.entries(requested)) {
    const options = known.get(id);
    if (!options) {
      throw new Error(`No switch named '${id}'. Switches in this film: ${[...known.keys()].join(", ") || "none"}`);
    }
    if (!options.includes(option)) {
      throw new Error(`Switch '${id}' has no option '${option}'. Options: ${options.join(", ")}`);
    }
  }
}
