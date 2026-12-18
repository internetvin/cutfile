import { RationalTime } from "./rational.ts";
import type { Cutfile } from "./store.ts";
import type {
  AnchorEdge,
  EventInterval,
  LockEntry,
  MetaObject,
  ResolvedBranchChoice,
  ResolvedNode,
  ResolvedNodeChoice,
  ResolvedOverlay,
  ResolvedPlan,
  ResolvedSpan,
  ResolveOptions,
} from "./types.ts";

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  if (raw === "{}") return {} as T;
  return JSON.parse(raw) as T;
}

interface ActiveSpanContext {
  spanId: string;
  start: RationalTime;
  end: RationalTime;
  nodes: ResolvedNode[];
}

/** Recursively search a node DAG for a `media` node referencing `assetId`. */
function findMediaNodeForAsset(nodes: ResolvedNode[], assetId: string): ResolvedNode | null {
  for (const n of nodes) {
    if (n.kind === "media" && n.asset_id === assetId && n.in !== null) {
      return n;
    }
    if (n.inputs.length > 0) {
      const found = findMediaNodeForAsset(n.inputs, assetId);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Deterministic Semantic Resolver for Cutfile (.cut).
 *
 * Compiles active takes, active branches (with optional in-memory overrides),
 * and relative span/event anchors into a flat, exact-rational evaluation plan.
 */
export function resolveFilm(file: Cutfile, options: ResolveOptions = {}): ResolvedPlan {
  const db = file.db;
  const film = file.getFilm();
  const warnings: string[] = [];
  const branchChoices: ResolvedBranchChoice[] = [];
  const nodeChoices: ResolvedNodeChoice[] = [];
  const seenChoices = new Set<string>();
  const resolvedSpans: ResolvedSpan[] = [];
  const spanMap = new Map<string, ActiveSpanContext>();

  // Bulk-load small graph tables once to eliminate N+1 SQLite queries
  const seqItemsBySeq = new Map<string, { item_kind: string; item_id: string }[]>();
  const allSeqItems = db
    .prepare(`SELECT sequence_id, item_kind, item_id FROM sequence_items ORDER BY sequence_id ASC, ord ASC`)
    .all() as { sequence_id: string; item_kind: string; item_id: string }[];
  for (const row of allSeqItems) {
    const seqId = String(row.sequence_id);
    let list = seqItemsBySeq.get(seqId);
    if (!list) {
      list = [];
      seqItemsBySeq.set(seqId, list);
    }
    list.push({ item_kind: String(row.item_kind), item_id: String(row.item_id) });
  }

  const spansById = new Map<string, Record<string, unknown>>();
  for (const row of db.prepare(`SELECT * FROM spans`).all() as Record<string, unknown>[]) {
    spansById.set(String(row.id), row);
  }

  const takesByKey = new Map<string, Record<string, unknown>>();
  for (const row of db.prepare(`SELECT * FROM takes`).all() as Record<string, unknown>[]) {
    takesByKey.set(`${String(row.span_id)}\0${String(row.id)}`, row);
  }

  const branchPointsById = new Map<string, Record<string, unknown>>();
  for (const row of db.prepare(`SELECT * FROM branch_points`).all() as Record<string, unknown>[]) {
    branchPointsById.set(String(row.id), row);
  }

  const branchesByBp = new Map<string, { id: string; sequence_id: string }[]>();
  const allBranches = db
    .prepare(`SELECT branch_point_id, id, sequence_id FROM branches ORDER BY branch_point_id ASC, id ASC`)
    .all() as { branch_point_id: string; id: string; sequence_id: string }[];
  for (const row of allBranches) {
    const bpId = String(row.branch_point_id);
    let list = branchesByBp.get(bpId);
    if (!list) {
      list = [];
      branchesByBp.set(bpId, list);
    }
    list.push({ id: String(row.id), sequence_id: String(row.sequence_id) });
  }

  const takeNodesByKey = new Map<string, Record<string, unknown>[]>();
  const overlayNodesById = new Map<string, Record<string, unknown>[]>();
  const childNodesByParent = new Map<string, Record<string, unknown>[]>();
  const allNodes = db.prepare(`SELECT * FROM nodes`).all() as Record<string, unknown>[];
  for (const row of allNodes) {
    const ownerKind = row.owner_kind;
    if (ownerKind === "take") {
      const key = `${String(row.span_id)}\0${String(row.take_id)}`;
      let list = takeNodesByKey.get(key);
      if (!list) {
        list = [];
        takeNodesByKey.set(key, list);
      }
      list.push(row);
    } else if (ownerKind === "overlay") {
      const key = String(row.overlay_id);
      let list = overlayNodesById.get(key);
      if (!list) {
        list = [];
        overlayNodesById.set(key, list);
      }
      list.push(row);
    } else if (ownerKind === "node") {
      const key = String(row.parent_node_id);
      let list = childNodesByParent.get(key);
      if (!list) {
        list = [];
        childNodesByParent.set(key, list);
      }
      list.push(row);
    }
  }
  const sortByOrd = (a: Record<string, unknown>, b: Record<string, unknown>): number =>
    Number(a.ord) - Number(b.ord);
  for (const list of takeNodesByKey.values()) {
    if (list.length > 1) list.sort(sortByOrd);
  }
  for (const list of overlayNodesById.values()) {
    if (list.length > 1) list.sort(sortByOrd);
  }
  for (const list of childNodesByParent.values()) {
    if (list.length > 1) list.sort(sortByOrd);
  }

  const latestLockByNode = new Map<string, LockEntry>();
  const allLocks = db
    .prepare(`SELECT * FROM locks ORDER BY locked_at DESC, rowid DESC`)
    .all() as Record<string, unknown>[];
  for (const row of allLocks) {
    const nodeId = String(row.node_id);
    if (!latestLockByNode.has(nodeId)) {
      latestLockByNode.set(nodeId, {
        node_id: nodeId,
        input_hash: String(row.input_hash),
        blob_sha256: (row.blob_sha256 as string | null) ?? null,
        cached_uri: (row.cached_uri as string | null) ?? null,
        sha256: String(row.sha256),
        locked_at: String(row.locked_at),
        meta: parseJson<MetaObject>(row.meta, {}),
      });
    }
  }

  // Hoist single prepared statement + local cache for indexed O(log N) event lookups (never bulk-load events)
  const getEventStmt = db.prepare(`SELECT * FROM events WHERE id = ?`);
  const eventCache = new Map<string, EventInterval | null>();
  const getEvent = (eventId: string): EventInterval | null => {
    if (eventCache.has(eventId)) {
      return eventCache.get(eventId)!;
    }
    const row = getEventStmt.get(eventId) as Record<string, unknown> | undefined;
    const ev: EventInterval | null = row
      ? {
          id: String(row.id),
          asset_id: String(row.asset_id),
          kind: String(row.kind),
          label: String(row.label),
          in: { num: Number(row.in_num), den: Number(row.in_den) },
          out: { num: Number(row.out_num), den: Number(row.out_den) },
          meta: parseJson<MetaObject>(row.meta, {}),
        }
      : null;
    eventCache.set(eventId, ev);
    return ev;
  };

  const loadNodeTree = (row: Record<string, unknown>): ResolvedNode => {
    const id = String(row.id);
    const kind = row.kind as ResolvedNode["kind"];
    const params = parseJson<Record<string, unknown>>(row.params, {});
    const meta = parseJson<MetaObject>(row.meta, {});
    const children = childNodesByParent.get(id) ?? [];

    // Universal Take Stack (`kind = 'choice'`): unwrap transparently to its active child take
    if (kind === "choice" && children.length > 0) {
      const requestedId =
        options.nodeOverrides?.[id] ??
        (typeof params.active === "string" ? params.active : String(children[0].id));
      const chosenRow = children.find((c) => String(c.id) === requestedId) ?? children[0];
      const chosenId = String(chosenRow.id);

      if (!seenChoices.has(id)) {
        seenChoices.add(id);
        nodeChoices.push({
          choice_node_id: id,
          label: typeof params.label === "string" ? params.label : typeof meta.label === "string" ? String(meta.label) : id,
          active_take_id: chosenId,
          available_takes: children.map((c) => {
            const cm = parseJson<MetaObject>(c.meta, {});
            const cp = parseJson<Record<string, unknown>>(c.params, {});
            return {
              id: String(c.id),
              label:
                typeof cm.label === "string"
                  ? cm.label
                  : typeof cp.title === "string"
                    ? cp.title
                    : String(c.id),
              kind: c.kind as ResolvedNode["kind"],
            };
          }),
        });
      }

      const resolvedChild = loadNodeTree(chosenRow);
      return {
        ...resolvedChild,
        meta: {
          ...resolvedChild.meta,
          choice_node_id: id,
          choice_take_id: chosenId,
        },
      };
    }

    const tIn =
      row.in_num != null && row.in_den != null
        ? new RationalTime(Number(row.in_num), Number(row.in_den)).toTuple()
        : null;
    const tOut =
      row.out_num != null && row.out_den != null
        ? new RationalTime(Number(row.out_num), Number(row.out_den)).toTuple()
        : null;
    const rate = new RationalTime(Number(row.rate_num ?? 1), Number(row.rate_den ?? 1)).toTuple();

    return {
      id,
      kind,
      layer: Number(row.layer ?? 0),
      asset_id: (row.asset_id as string | null) ?? null,
      in: tIn,
      out: tOut,
      rate,
      op_name: (row.op_name as string | null) ?? null,
      params,
      inputs: children.map(loadNodeTree),
      lock: latestLockByNode.get(id) ?? null,
      meta,
    };
  };

  let cursor = RationalTime.ZERO;
  const visitedSequences = new Set<string>();

  const walkSequence = (sequenceId: string): void => {
    if (visitedSequences.has(sequenceId)) {
      throw new Error(`Cycle detected in Cutfile sequences at '${sequenceId}'`);
    }
    visitedSequences.add(sequenceId);

    const items = seqItemsBySeq.get(sequenceId) ?? [];

    for (const item of items) {
      if (item.item_kind === "span") {
        const spanRow = spansById.get(item.item_id);
        if (!spanRow) {
          warnings.push(`Missing span '${item.item_id}' in sequence '${sequenceId}'`);
          continue;
        }
        const spanId = String(spanRow.id);
        const takeId = options.takeOverrides?.[spanId] ?? String(spanRow.active_take_id);
        const takeRow = takesByKey.get(`${spanId}\0${takeId}`);
        if (!takeRow) {
          throw new Error(`Active take '${takeId}' not found on span '${spanId}'`);
        }

        const duration = new RationalTime(Number(takeRow.duration_num), Number(takeRow.duration_den));
        const start = cursor;
        const end = cursor.add(duration);
        cursor = end;

        const topNodes = takeNodesByKey.get(`${spanId}\0${takeId}`) ?? [];
        const nodes = topNodes.map(loadNodeTree);

        resolvedSpans.push({
          span_id: spanId,
          take_id: takeId,
          sequence_id: sequenceId,
          start: start.toTuple(),
          end: end.toTuple(),
          duration: duration.toTuple(),
          nodes,
          meta: parseJson<MetaObject>(spanRow.meta, {}),
          take_meta: parseJson<MetaObject>(takeRow.meta, {}),
        });
        spanMap.set(spanId, { spanId, start, end, nodes });
      } else if (item.item_kind === "branch_point") {
        const bpRow = branchPointsById.get(item.item_id);
        if (!bpRow) {
          warnings.push(`Missing branch_point '${item.item_id}' in sequence '${sequenceId}'`);
          continue;
        }
        const bpId = String(bpRow.id);
        const branchId = options.branchOverrides?.[bpId] ?? String(bpRow.active_branch_id);
        const allBranches = branchesByBp.get(bpId) ?? [];
        const chosen = allBranches.find((b) => b.id === branchId);
        if (!chosen) {
          throw new Error(`Active branch '${branchId}' not found on branch_point '${bpId}'`);
        }

        branchChoices.push({
          branch_point_id: bpId,
          branch_id: chosen.id,
          sequence_id: chosen.sequence_id,
          available_branches: allBranches.map((b) => b.id),
        });
        walkSequence(chosen.sequence_id);
      }
    }

    visitedSequences.delete(sequenceId);
  };

  walkSequence(film.root_sequence_id);

  // Resolve constraint-anchored overlays
  const resolveAnchorPoint = (
    overlayId: string,
    refSpanId: string,
    eventId: string | null,
    edge: AnchorEdge,
    offset: RationalTime,
    fallbackOffset: RationalTime | null
  ): { time: RationalTime; source: "event" | "span_edge" | "fallback" } | null => {
    const spanCtx = spanMap.get(refSpanId);
    if (!spanCtx) {
      // Referenced span is on an inactive branch — overlay cleanly drops out
      return null;
    }

    if (eventId) {
      const ev = getEvent(eventId);
      if (ev) {
        const mediaNode = findMediaNodeForAsset(spanCtx.nodes, ev.asset_id);
        if (mediaNode && mediaNode.in) {
          const mediaIn = RationalTime.from(mediaNode.in);
          const rate = RationalTime.from(mediaNode.rate);
          const evPoint = edge === "end" ? RationalTime.from(ev.out) : RationalTime.from(ev.in);
          const relInMedia = evPoint.sub(mediaIn).div(rate);
          const timelinePoint = spanCtx.start.add(relInMedia).add(offset);

          // Check whether event lies inside the active trimmed span
          const unshifted = spanCtx.start.add(relInMedia);
          if (unshifted.gte(spanCtx.start) && unshifted.lte(spanCtx.end)) {
            return { time: timelinePoint.max(RationalTime.ZERO), source: "event" };
          }
          warnings.push(
            `Overlay '${overlayId}': event '${eventId}' lies outside active take of span '${refSpanId}'; using fallback`
          );
        } else {
          warnings.push(
            `Overlay '${overlayId}': no media node for asset '${ev.asset_id}' in span '${refSpanId}'; using fallback`
          );
        }
      } else {
        warnings.push(`Overlay '${overlayId}': event '${eventId}' not found; using fallback`);
      }

      if (fallbackOffset) {
        return { time: spanCtx.start.add(fallbackOffset).max(RationalTime.ZERO), source: "fallback" };
      }
      return null;
    }

    const base = edge === "end" ? spanCtx.end : spanCtx.start;
    return { time: base.add(offset).max(RationalTime.ZERO), source: "span_edge" };
  };

  const overlayRows = db
    .prepare(`SELECT * FROM overlays ORDER BY layer ASC, id ASC`)
    .all() as Record<string, unknown>[];

  const resolvedOverlays: ResolvedOverlay[] = [];
  for (const row of overlayRows) {
    const overlayId = String(row.id);
    const startOffset = new RationalTime(Number(row.start_offset_num ?? 0), Number(row.start_offset_den ?? 1));
    const startFallback =
      row.start_fallback_num != null && row.start_fallback_den != null
        ? new RationalTime(Number(row.start_fallback_num), Number(row.start_fallback_den))
        : null;

    const startPoint = resolveAnchorPoint(
      overlayId,
      String(row.start_ref_span_id),
      (row.start_event_id as string | null) ?? null,
      (row.start_edge as AnchorEdge) ?? "start",
      startOffset,
      startFallback
    );
    if (!startPoint) continue;

    let endTime: RationalTime;
    if (row.duration_num != null && row.duration_den != null) {
      const dur = new RationalTime(Number(row.duration_num), Number(row.duration_den));
      endTime = startPoint.time.add(dur);
    } else if (row.end_ref_span_id) {
      const endOffset = new RationalTime(Number(row.end_offset_num ?? 0), Number(row.end_offset_den ?? 1));
      const endPoint = resolveAnchorPoint(
        overlayId,
        String(row.end_ref_span_id),
        (row.end_event_id as string | null) ?? null,
        (row.end_edge as AnchorEdge) ?? "end",
        endOffset,
        null
      );
      if (!endPoint) continue;
      endTime = endPoint.time;
    } else {
      warnings.push(`Overlay '${overlayId}' has neither duration nor end_ref_span_id`);
      continue;
    }

    if (endTime.lte(startPoint.time)) {
      warnings.push(`Overlay '${overlayId}' resolved to non-positive duration; skipping`);
      continue;
    }

    const nodeRow = overlayNodesById.get(overlayId)?.[0];
    if (!nodeRow) {
      warnings.push(`Overlay '${overlayId}' has no attached node`);
      continue;
    }

    const dur = endTime.sub(startPoint.time);
    resolvedOverlays.push({
      overlay_id: overlayId,
      layer: Number(row.layer ?? 10),
      start: startPoint.time.toTuple(),
      end: endTime.toTuple(),
      duration: dur.toTuple(),
      anchor_source: startPoint.source,
      node: loadNodeTree(nodeRow),
      meta: parseJson<MetaObject>(row.meta, {}),
    });
  }

  // Total film duration covers main sequence and any trailing media/code overlays (not global color-grade passes)
  let totalDuration = cursor;
  for (const ov of resolvedOverlays) {
    if (ov.node.kind === "op" && ov.node.op_name?.startsWith("color.")) continue;
    const ovEnd = RationalTime.from(ov.end);
    if (ovEnd.gt(totalDuration)) {
      totalDuration = ovEnd;
    }
  }

  return {
    schema_version: film.schema_version,
    film_id: film.id,
    output: {
      width: film.width,
      height: film.height,
      fps: RationalTime.from(film.fps).toTuple(),
      color_space: film.color_space,
      sample_rate: film.sample_rate,
      channels: film.channels,
      target_lufs: film.target_lufs,
    },
    duration: totalDuration.toTuple(),
    duration_seconds: totalDuration.toSeconds(),
    branch_choices: branchChoices,
    ...(nodeChoices.length > 0 ? { node_choices: nodeChoices } : {}),
    spans: resolvedSpans,
    overlays: resolvedOverlays,
    warnings,
    meta: film.meta,
  };
}
