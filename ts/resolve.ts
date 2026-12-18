import { RationalTime } from "./rational.ts";
import type { Cutfile } from "./store.ts";
import type {
  AnchorEdge,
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

  const loadNodeTree = (row: Record<string, unknown>): ResolvedNode => {
    const id = String(row.id);
    const kind = row.kind as ResolvedNode["kind"];
    const params = parseJson<Record<string, unknown>>(row.params, {});
    const meta = parseJson<MetaObject>(row.meta, {});
    const children = db
      .prepare(`SELECT * FROM nodes WHERE owner_kind = 'node' AND parent_node_id = ? ORDER BY ord ASC`)
      .all(id) as Record<string, unknown>[];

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
      lock: file.getLatestLock(id),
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

    const items = db
      .prepare(`SELECT item_kind, item_id FROM sequence_items WHERE sequence_id = ? ORDER BY ord ASC`)
      .all(sequenceId) as { item_kind: string; item_id: string }[];

    for (const item of items) {
      if (item.item_kind === "span") {
        const spanRow = db.prepare(`SELECT * FROM spans WHERE id = ?`).get(item.item_id) as
          | Record<string, unknown>
          | undefined;
        if (!spanRow) {
          warnings.push(`Missing span '${item.item_id}' in sequence '${sequenceId}'`);
          continue;
        }
        const spanId = String(spanRow.id);
        const takeId = options.takeOverrides?.[spanId] ?? String(spanRow.active_take_id);
        const takeRow = db
          .prepare(`SELECT * FROM takes WHERE span_id = ? AND id = ?`)
          .get(spanId, takeId) as Record<string, unknown> | undefined;
        if (!takeRow) {
          throw new Error(`Active take '${takeId}' not found on span '${spanId}'`);
        }

        const duration = new RationalTime(Number(takeRow.duration_num), Number(takeRow.duration_den));
        const start = cursor;
        const end = cursor.add(duration);
        cursor = end;

        const topNodes = db
          .prepare(`SELECT * FROM nodes WHERE owner_kind = 'take' AND span_id = ? AND take_id = ? ORDER BY ord ASC`)
          .all(spanId, takeId) as Record<string, unknown>[];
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
        const bpRow = db.prepare(`SELECT * FROM branch_points WHERE id = ?`).get(item.item_id) as
          | Record<string, unknown>
          | undefined;
        if (!bpRow) {
          warnings.push(`Missing branch_point '${item.item_id}' in sequence '${sequenceId}'`);
          continue;
        }
        const bpId = String(bpRow.id);
        const branchId = options.branchOverrides?.[bpId] ?? String(bpRow.active_branch_id);
        const allBranches = db
          .prepare(`SELECT id, sequence_id FROM branches WHERE branch_point_id = ? ORDER BY id ASC`)
          .all(bpId) as { id: string; sequence_id: string }[];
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
      const ev = file.getEvent(eventId);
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

    const nodeRow = db
      .prepare(`SELECT * FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ? ORDER BY ord ASC LIMIT 1`)
      .get(overlayId) as Record<string, unknown> | undefined;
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
