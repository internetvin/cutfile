//! Deterministic Semantic Resolver for Cutfile (`.cut`) (`Sequence + Stack + Switch`).
//!
//! Recursively walks the unified node tree starting at `film.root_node_id`,
//! applying unified `--set <switch_id>=<option_key>` overrides in memory,
//! resolving single-beat vs multi-segment stacks, and anchoring overlays with
//! exact rational integer arithmetic into a flat [`ResolvedPlan`].

use std::collections::{HashMap, HashSet};
use std::str::FromStr;

use serde_json::Value;

use crate::rational::RationalTime;
use crate::store::{parse_json_object, Cutfile};
use crate::types::{
    AnchorEdge, AnchorResolvedBy, CutfileError, EventInterval, LockEntry, NodeKind,
    ResolveOverrides, ResolvedNode, ResolvedOverlay, ResolvedPlan, ResolvedSegment, ResolvedSwitch,
};

#[derive(Clone)]
struct RawNodeRow {
    id: String,
    kind: NodeKind,
    layer: i32,
    option_key: Option<String>,
    active_option: Option<String>,
    asset_id: Option<String>,
    in_time: Option<RationalTime>,
    out_time: Option<RationalTime>,
    duration: Option<RationalTime>,
    rate: RationalTime,
    op_name: Option<String>,
    params: Value,
    meta: Value,
}

struct RawOverlayRow {
    id: String,
    layer: i32,
    start_ref_node_id: String,
    start_event_id: Option<String>,
    start_edge: AnchorEdge,
    start_offset: RationalTime,
    start_fallback: Option<RationalTime>,
    duration: Option<RationalTime>,
    end_ref_node_id: Option<String>,
    end_event_id: Option<String>,
    end_edge: Option<AnchorEdge>,
    end_offset: RationalTime,
    meta: Value,
}

#[derive(Clone)]
struct ActiveMediaLeaf {
    asset_id: String,
    in_time: RationalTime,
    out_time: RationalTime,
    rate: RationalTime,
    start: RationalTime,
}

#[derive(Clone)]
struct ResolvedNodeInterval {
    start: RationalTime,
    end: RationalTime,
    duration: RationalTime,
    media_leaves: Vec<ActiveMediaLeaf>,
}

struct NodeEval {
    end: RationalTime,
    duration: RationalTime,
    segments: Vec<ResolvedSegment>,
    stack_overlays: Vec<ResolvedOverlay>,
    nodes: Vec<ResolvedNode>,
    media_leaves: Vec<ActiveMediaLeaf>,
    zero_dur_nodes: Vec<String>,
    is_sequence_spine: bool,
}

impl NodeEval {
    fn empty(start: RationalTime) -> Self {
        Self {
            end: start,
            duration: RationalTime::ZERO,
            segments: Vec::new(),
            stack_overlays: Vec::new(),
            nodes: Vec::new(),
            media_leaves: Vec::new(),
            zero_dur_nodes: Vec::new(),
            is_sequence_spine: false,
        }
    }
}

/// Recursively search a resolved node list for a `media` node referencing `asset_id`
/// with a non-null `in` time.
pub fn find_media_node_for_asset<'a>(
    nodes: &'a [ResolvedNode],
    asset_id: &str,
) -> Option<&'a ResolvedNode> {
    for n in nodes {
        if n.kind == NodeKind::Media
            && n.asset_id.as_deref() == Some(asset_id)
            && n.in_time.is_some()
        {
            return Some(n);
        }
        if !n.children.is_empty() {
            if let Some(found) = find_media_node_for_asset(&n.children, asset_id) {
                return Some(found);
            }
        }
    }
    None
}

struct Resolver<'a> {
    file: &'a Cutfile,
    overrides: &'a ResolveOverrides,
    nodes_by_id: HashMap<String, RawNodeRow>,
    children_by_parent: HashMap<String, Vec<String>>,
    top_nodes_by_overlay: HashMap<String, Vec<String>>,
    latest_locks: HashMap<String, LockEntry>,
    event_cache: HashMap<String, Option<EventInterval>>,
    visited: HashSet<String>,
    resolved_nodes: HashMap<String, ResolvedNodeInterval>,
    active_switches: Vec<ResolvedSwitch>,
    warnings: Vec<String>,
}

impl<'a> Resolver<'a> {
    fn new(file: &'a Cutfile, overrides: &'a ResolveOverrides) -> Result<Self, CutfileError> {
        let conn = file.conn();

        // Bulk-load nodes once (zero N+1 queries)
        let mut nodes_by_id = HashMap::new();
        let mut parent_buckets: HashMap<String, Vec<(i64, String)>> = HashMap::new();
        let mut overlay_buckets: HashMap<String, Vec<(i64, String)>> = HashMap::new();

        {
            let mut stmt = conn.prepare(
                "SELECT id, parent_id, overlay_id, ord, kind, layer,
                        option_key, active_option, asset_id,
                        in_num, in_den, out_num, out_den,
                        duration_num, duration_den, rate_num, rate_den,
                        op_name, params, meta
                 FROM nodes",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let id: String = r.get(0)?;
                let parent_id: Option<String> = r.get(1)?;
                let overlay_id: Option<String> = r.get(2)?;
                let ord: i64 = r.get(3)?;
                let kind_str: String = r.get(4)?;
                let kind = NodeKind::from_str(&kind_str)?;
                let layer: i64 = r.get(5)?;
                let option_key: Option<String> = r.get(6)?;
                let active_option: Option<String> = r.get(7)?;
                let asset_id: Option<String> = r.get(8)?;
                let in_num: Option<i64> = r.get(9)?;
                let in_den: Option<i64> = r.get(10)?;
                let out_num: Option<i64> = r.get(11)?;
                let out_den: Option<i64> = r.get(12)?;
                let dur_num: Option<i64> = r.get(13)?;
                let dur_den: Option<i64> = r.get(14)?;
                let rate_num: i64 = r.get(15)?;
                let rate_den: i64 = r.get(16)?;
                let op_name: Option<String> = r.get(17)?;
                let params = parse_json_object(r.get::<_, Option<String>>(18)?)?;
                let meta = parse_json_object(r.get::<_, Option<String>>(19)?)?;

                let in_time = match (in_num, in_den) {
                    (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                        CutfileError::InvalidData(format!("invalid node '{id}' in {n}/{d}"))
                    })?),
                    _ => None,
                };
                let out_time = match (out_num, out_den) {
                    (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                        CutfileError::InvalidData(format!("invalid node '{id}' out {n}/{d}"))
                    })?),
                    _ => None,
                };
                let duration = match (dur_num, dur_den) {
                    (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                        CutfileError::InvalidData(format!("invalid node '{id}' duration {n}/{d}"))
                    })?),
                    _ => None,
                };
                let rate = RationalTime::try_new(rate_num, rate_den).ok_or_else(|| {
                    CutfileError::InvalidData(format!(
                        "invalid node '{id}' rate {rate_num}/{rate_den}"
                    ))
                })?;

                if let Some(pid) = parent_id {
                    parent_buckets.entry(pid).or_default().push((ord, id.clone()));
                } else if let Some(oid) = overlay_id {
                    overlay_buckets
                        .entry(oid)
                        .or_default()
                        .push((ord, id.clone()));
                }

                nodes_by_id.insert(
                    id.clone(),
                    RawNodeRow {
                        id,
                        kind,
                        layer: layer as i32,
                        option_key,
                        active_option,
                        asset_id,
                        in_time,
                        out_time,
                        duration,
                        rate,
                        op_name,
                        params,
                        meta,
                    },
                );
            }
        }

        let mut children_by_parent = HashMap::with_capacity(parent_buckets.len());
        for (pid, mut list) in parent_buckets {
            list.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
            children_by_parent.insert(pid, list.into_iter().map(|(_, id)| id).collect());
        }

        let mut top_nodes_by_overlay = HashMap::with_capacity(overlay_buckets.len());
        for (oid, mut list) in overlay_buckets {
            list.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
            top_nodes_by_overlay.insert(oid, list.into_iter().map(|(_, id)| id).collect());
        }

        // Bulk-load latest lock per node
        let mut latest_locks = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta
                 FROM locks ORDER BY locked_at DESC, rowid DESC",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let node_id: String = r.get(0)?;
                if latest_locks.contains_key(&node_id) {
                    continue;
                }
                latest_locks.insert(
                    node_id.clone(),
                    LockEntry {
                        node_id,
                        input_hash: r.get(1)?,
                        blob_sha256: r.get(2)?,
                        cached_uri: r.get(3)?,
                        sha256: r.get(4)?,
                        locked_at: r.get(5)?,
                        meta: parse_json_object(r.get::<_, Option<String>>(6)?)?,
                    },
                );
            }
        }

        Ok(Self {
            file,
            overrides,
            nodes_by_id,
            children_by_parent,
            top_nodes_by_overlay,
            latest_locks,
            event_cache: HashMap::new(),
            visited: HashSet::new(),
            resolved_nodes: HashMap::new(),
            active_switches: Vec::new(),
            warnings: Vec::new(),
        })
    }

    fn get_event_cached(&mut self, event_id: &str) -> Result<Option<EventInterval>, CutfileError> {
        if let Some(cached) = self.event_cache.get(event_id) {
            return Ok(cached.clone());
        }
        let ev = self.file.get_event(event_id)?;
        self.event_cache.insert(event_id.to_string(), ev.clone());
        Ok(ev)
    }

    fn resolve_node(
        &mut self,
        node_id: &str,
        start: RationalTime,
    ) -> Result<NodeEval, CutfileError> {
        if self.visited.contains(node_id) {
            self.warnings.push(format!(
                "Cycle detected in Cutfile node tree at '{node_id}'"
            ));
            return Ok(NodeEval::empty(start));
        }

        let Some(row) = self.nodes_by_id.get(node_id).cloned() else {
            self.warnings.push(format!("Missing node '{node_id}'"));
            return Ok(NodeEval::empty(start));
        };

        self.visited.insert(node_id.to_string());
        let result = self.resolve_node_inner(&row, start);
        self.visited.remove(node_id);
        result
    }

    fn resolve_node_inner(
        &mut self,
        row: &RawNodeRow,
        start: RationalTime,
    ) -> Result<NodeEval, CutfileError> {
        let child_ids = self
            .children_by_parent
            .get(&row.id)
            .cloned()
            .unwrap_or_default();

        match row.kind {
            NodeKind::Sequence => {
                let mut cursor = start;
                let mut segments = Vec::new();
                let mut stack_overlays = Vec::new();
                let mut nodes = Vec::new();
                let mut media_leaves = Vec::new();
                let mut zero_dur_nodes = Vec::new();

                for cid in &child_ids {
                    let c_eval = self.resolve_node(cid, cursor)?;
                    cursor += c_eval.duration;
                    segments.extend(c_eval.segments);
                    stack_overlays.extend(c_eval.stack_overlays);
                    nodes.extend(c_eval.nodes);
                    media_leaves.extend(c_eval.media_leaves);
                    zero_dur_nodes.extend(c_eval.zero_dur_nodes);
                }

                let end = cursor;
                let duration = end - start;
                self.resolved_nodes.insert(
                    row.id.clone(),
                    ResolvedNodeInterval {
                        start,
                        end,
                        duration,
                        media_leaves: media_leaves.clone(),
                    },
                );
                if duration.is_zero() {
                    zero_dur_nodes.push(row.id.clone());
                }

                Ok(NodeEval {
                    end,
                    duration,
                    segments,
                    stack_overlays,
                    nodes,
                    media_leaves,
                    zero_dur_nodes,
                    is_sequence_spine: true,
                })
            }

            NodeKind::Stack => {
                let mut child_results: Vec<(String, NodeEval, std::ops::Range<usize>)> =
                    Vec::with_capacity(child_ids.len());

                for cid in &child_ids {
                    let sw_start = self.active_switches.len();
                    let c_eval = self.resolve_node(cid, start)?;
                    let sw_end = self.active_switches.len();
                    child_results.push((cid.clone(), c_eval, sw_start..sw_end));
                }

                let duration = match row.duration {
                    Some(d) => d.max(RationalTime::ZERO),
                    None => child_results
                        .iter()
                        .map(|(_, c, _)| c.duration)
                        .fold(RationalTime::ZERO, RationalTime::max),
                };
                let end = start + duration;

                // Zero-duration stack modifiers (e.g. sibling `color.lut` op or grade switch)
                // inherit the parent stack's `[start, end]` interval.
                if duration > RationalTime::ZERO {
                    for (_, c_eval, sw_range) in &child_results {
                        if c_eval.duration.is_zero() {
                            for sw in &mut self.active_switches[sw_range.clone()] {
                                if sw.start == start && sw.end == start {
                                    sw.end = end;
                                    sw.end_seconds = end.to_seconds();
                                }
                            }
                            for nid in &c_eval.zero_dur_nodes {
                                if let Some(info) = self.resolved_nodes.get_mut(nid) {
                                    if info.start == start && info.duration.is_zero() {
                                        info.end = end;
                                        info.duration = duration;
                                    }
                                }
                            }
                        }
                    }
                }

                let primary_multi_idx = child_results
                    .iter()
                    .position(|(_, c, _)| c.is_sequence_spine);

                let mut segments = Vec::new();
                let mut stack_overlays = Vec::new();
                let mut all_nodes = Vec::new();
                let mut media_leaves = Vec::new();
                let mut zero_dur_nodes = Vec::new();
                let is_sequence_spine = primary_multi_idx.is_some();

                if let Some(primary_idx) = primary_multi_idx {
                    // Multi-segment stack: primary sequence emits sequential segments;
                    // each sibling branch is promoted to a full-span parallel ResolvedOverlay.
                    for (idx, (cid, c_eval, _)) in child_results.into_iter().enumerate() {
                        media_leaves.extend(c_eval.media_leaves);
                        stack_overlays.extend(c_eval.stack_overlays);
                        if idx == primary_idx {
                            segments.extend(c_eval.segments);
                            all_nodes.extend(c_eval.nodes);
                        } else if c_eval.is_sequence_spine {
                            let sibling_row = self.nodes_by_id.get(&cid);
                            let layer = sibling_row
                                .map(|r| if r.layer != 0 { r.layer } else { 10 })
                                .unwrap_or(10);
                            let sib_id = sibling_row
                                .map(|r| r.id.as_str())
                                .unwrap_or(cid.as_str());
                            all_nodes.extend(c_eval.nodes);
                            for seg in c_eval.segments {
                                if seg.nodes.is_empty() {
                                    continue;
                                }
                                stack_overlays.push(ResolvedOverlay {
                                    overlay_id: format!("__stack_{}_{}", sib_id, seg.segment_id),
                                    layer,
                                    start: seg.start,
                                    end: seg.end,
                                    duration: seg.duration,
                                    start_seconds: seg.start_seconds,
                                    end_seconds: seg.end_seconds,
                                    duration_seconds: seg.duration_seconds,
                                    anchor_resolved_by: AnchorResolvedBy::Stack,
                                    nodes: seg.nodes,
                                    meta: seg.meta,
                                });
                            }
                        } else if !c_eval.nodes.is_empty() {
                            let sibling_row = self.nodes_by_id.get(&cid);
                            let layer = sibling_row
                                .map(|r| if r.layer != 0 { r.layer } else { 10 })
                                .unwrap_or(10);
                            let sib_meta = sibling_row
                                .map(|r| r.meta.clone())
                                .unwrap_or_else(crate::types::empty_json_object);
                            let sib_id = sibling_row
                                .map(|r| r.id.as_str())
                                .unwrap_or(cid.as_str());
                            all_nodes.extend(c_eval.nodes.clone());
                            stack_overlays.push(ResolvedOverlay {
                                overlay_id: format!("__stack_{sib_id}"),
                                layer,
                                start,
                                end,
                                duration,
                                start_seconds: start.to_seconds(),
                                end_seconds: end.to_seconds(),
                                duration_seconds: duration.to_seconds(),
                                anchor_resolved_by: AnchorResolvedBy::Stack,
                                nodes: c_eval.nodes,
                                meta: sib_meta,
                            });
                        }
                    }
                } else {
                    // Single-beat stack: emit ONE ResolvedSegment containing all resolved leaf + op nodes.
                    for (_, c_eval, _) in child_results {
                        stack_overlays.extend(c_eval.stack_overlays);
                        all_nodes.extend(c_eval.nodes);
                        media_leaves.extend(c_eval.media_leaves);
                        if duration.is_zero() {
                            zero_dur_nodes.extend(c_eval.zero_dur_nodes);
                        }
                    }
                    segments.push(ResolvedSegment {
                        segment_id: row.id.clone(),
                        start,
                        end,
                        duration,
                        start_seconds: start.to_seconds(),
                        end_seconds: end.to_seconds(),
                        duration_seconds: duration.to_seconds(),
                        switch_id: None,
                        option_key: None,
                        nodes: all_nodes.clone(),
                        meta: row.meta.clone(),
                    });
                }

                self.resolved_nodes.insert(
                    row.id.clone(),
                    ResolvedNodeInterval {
                        start,
                        end,
                        duration,
                        media_leaves: media_leaves.clone(),
                    },
                );
                if duration.is_zero() {
                    zero_dur_nodes.push(row.id.clone());
                }

                Ok(NodeEval {
                    end,
                    duration,
                    segments,
                    stack_overlays,
                    nodes: all_nodes,
                    media_leaves,
                    zero_dur_nodes,
                    is_sequence_spine,
                })
            }

            NodeKind::Switch => {
                let options: Vec<String> = child_ids
                    .iter()
                    .map(|cid| {
                        self.nodes_by_id
                            .get(cid)
                            .and_then(|c| c.option_key.clone())
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| cid.clone())
                    })
                    .collect();

                if child_ids.is_empty() {
                    self.warnings
                        .push(format!("Switch '{}' has no option children", row.id));
                    let default_opt = row.active_option.clone().unwrap_or_default();
                    self.active_switches.push(ResolvedSwitch {
                        switch_id: row.id.clone(),
                        active_option: default_opt.clone(),
                        default_option: default_opt,
                        options: Vec::new(),
                        start,
                        end: start,
                        start_seconds: start.to_seconds(),
                        end_seconds: start.to_seconds(),
                        meta: row.meta.clone(),
                    });
                    self.resolved_nodes.insert(
                        row.id.clone(),
                        ResolvedNodeInterval {
                            start,
                            end: start,
                            duration: RationalTime::ZERO,
                            media_leaves: Vec::new(),
                        },
                    );
                    let mut eval = NodeEval::empty(start);
                    eval.zero_dur_nodes.push(row.id.clone());
                    return Ok(eval);
                }

                let default_option = row
                    .active_option
                    .clone()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| options[0].clone());

                let chosen_idx = if let Some(requested) = self.overrides.switches.get(&row.id) {
                    if let Some(idx) = options.iter().position(|k| k == requested) {
                        idx
                    } else {
                        self.warnings.push(format!(
                            "Switch '{}': requested option '{}' not found; falling back to '{}'",
                            row.id, requested, default_option
                        ));
                        options
                            .iter()
                            .position(|k| k == &default_option)
                            .unwrap_or(0)
                    }
                } else if let Some(idx) = options.iter().position(|k| k == &default_option) {
                    idx
                } else {
                    self.warnings.push(format!(
                        "Switch '{}': active_option '{}' not found; falling back to '{}'",
                        row.id, default_option, options[0]
                    ));
                    0
                };

                let chosen_child_id = child_ids[chosen_idx].clone();
                let chosen_key = options[chosen_idx].clone();

                // Reserve switch slot in pre-order so outer switches appear before inner switches
                let sw_idx = self.active_switches.len();
                self.active_switches.push(ResolvedSwitch {
                    switch_id: row.id.clone(),
                    active_option: chosen_key.clone(),
                    default_option,
                    options,
                    start,
                    end: start,
                    start_seconds: start.to_seconds(),
                    end_seconds: start.to_seconds(),
                    meta: row.meta.clone(),
                });

                let mut child_eval = self.resolve_node(&chosen_child_id, start)?;

                self.active_switches[sw_idx].end = child_eval.end;
                self.active_switches[sw_idx].end_seconds = child_eval.end.to_seconds();

                // Tag single segment with switch_id / option_key (if not already tagged by an inner switch)
                if child_eval.segments.len() == 1 && child_eval.segments[0].switch_id.is_none() {
                    child_eval.segments[0].switch_id = Some(row.id.clone());
                    child_eval.segments[0].option_key = Some(chosen_key);
                }

                self.resolved_nodes.insert(
                    row.id.clone(),
                    ResolvedNodeInterval {
                        start,
                        end: child_eval.end,
                        duration: child_eval.duration,
                        media_leaves: child_eval.media_leaves.clone(),
                    },
                );
                if child_eval.duration.is_zero() {
                    child_eval.zero_dur_nodes.push(row.id.clone());
                }

                Ok(child_eval)
            }

            // Leaf / Media / Effect kinds: media, card, code, 3d, gen, op
            NodeKind::Media
            | NodeKind::Card
            | NodeKind::Code
            | NodeKind::ThreeD
            | NodeKind::Gen
            | NodeKind::Op => {
                let mut child_resolved_nodes = Vec::new();
                let mut child_media_leaves = Vec::new();
                let mut child_stack_overlays = Vec::new();
                let mut child_zero_dur_nodes = Vec::new();
                let mut first_child_dur: Option<RationalTime> = None;
                let sw_start = self.active_switches.len();

                for cid in &child_ids {
                    let c_eval = self.resolve_node(cid, start)?;
                    if first_child_dur.is_none() {
                        first_child_dur = Some(c_eval.duration);
                    }
                    child_resolved_nodes.extend(c_eval.nodes);
                    child_media_leaves.extend(c_eval.media_leaves);
                    child_stack_overlays.extend(c_eval.stack_overlays);
                    child_zero_dur_nodes.extend(c_eval.zero_dur_nodes);
                }
                let sw_end = self.active_switches.len();

                // Leaf duration rules (SPEC.md):
                // 1. Explicit node.duration
                // 2. Else (out - in) / rate (clamped >= 0)
                // 3. Else if kind == 'op' and has children: first child's duration
                // 4. Else 0/1
                let duration = if let Some(d) = row.duration {
                    d.max(RationalTime::ZERO)
                } else if let (Some(t_in), Some(t_out)) = (row.in_time, row.out_time) {
                    ((t_out - t_in) / row.rate).max(RationalTime::ZERO)
                } else if row.kind == NodeKind::Op {
                    first_child_dur
                        .unwrap_or(RationalTime::ZERO)
                        .max(RationalTime::ZERO)
                } else {
                    RationalTime::ZERO
                };
                let end = start + duration;

                if duration > RationalTime::ZERO {
                    for sw in &mut self.active_switches[sw_start..sw_end] {
                        if sw.start == start && sw.end == start {
                            sw.end = end;
                            sw.end_seconds = end.to_seconds();
                        }
                    }
                    for nid in &child_zero_dur_nodes {
                        if let Some(info) = self.resolved_nodes.get_mut(nid) {
                            if info.start == start && info.duration.is_zero() {
                                info.end = end;
                                info.duration = duration;
                            }
                        }
                    }
                }

                let mut media_leaves = Vec::new();
                if row.kind == NodeKind::Media {
                    if let (Some(asset_id), Some(in_time)) = (&row.asset_id, row.in_time) {
                        let out_time = row
                            .out_time
                            .unwrap_or_else(|| in_time + duration * row.rate);
                        media_leaves.push(ActiveMediaLeaf {
                            asset_id: asset_id.clone(),
                            in_time,
                            out_time,
                            rate: row.rate,
                            start,
                        });
                    }
                }
                media_leaves.extend(child_media_leaves);

                let resolved_node = ResolvedNode {
                    id: row.id.clone(),
                    kind: row.kind,
                    layer: row.layer,
                    asset_id: row.asset_id.clone(),
                    in_time: row.in_time,
                    out_time: row.out_time,
                    duration: row.duration,
                    rate: row.rate,
                    op_name: row.op_name.clone(),
                    params: row.params.clone(),
                    children: child_resolved_nodes,
                    lock: self.latest_locks.get(&row.id).cloned(),
                    meta: row.meta.clone(),
                };

                self.resolved_nodes.insert(
                    row.id.clone(),
                    ResolvedNodeInterval {
                        start,
                        end,
                        duration,
                        media_leaves: media_leaves.clone(),
                    },
                );

                let segment = ResolvedSegment {
                    segment_id: row.id.clone(),
                    start,
                    end,
                    duration,
                    start_seconds: start.to_seconds(),
                    end_seconds: end.to_seconds(),
                    duration_seconds: duration.to_seconds(),
                    switch_id: None,
                    option_key: None,
                    nodes: vec![resolved_node.clone()],
                    meta: row.meta.clone(),
                };

                let mut zero_dur_nodes = Vec::new();
                if duration.is_zero() {
                    zero_dur_nodes.extend(child_zero_dur_nodes);
                    zero_dur_nodes.push(row.id.clone());
                }

                Ok(NodeEval {
                    end,
                    duration,
                    segments: vec![segment],
                    stack_overlays: child_stack_overlays,
                    nodes: vec![resolved_node],
                    media_leaves,
                    zero_dur_nodes,
                    is_sequence_spine: false,
                })
            }
        }
    }

    fn resolve_anchor_point(
        &mut self,
        overlay_id: &str,
        ref_node_id: &str,
        event_id: Option<&str>,
        edge: AnchorEdge,
        offset: RationalTime,
        fallback_offset: Option<RationalTime>,
    ) -> Result<Option<(RationalTime, AnchorResolvedBy)>, CutfileError> {
        let Some(ref_info) = self.resolved_nodes.get(ref_node_id).cloned() else {
            // Referenced node is inside an inactive switch option — skip cleanly
            return Ok(None);
        };

        if let Some(ev_id) = event_id.filter(|s| !s.is_empty()) {
            if let Some(ev) = self.get_event_cached(ev_id)? {
                let matched_leaf = ref_info.media_leaves.iter().find(|leaf| {
                    leaf.asset_id == ev.asset_id
                        && leaf.in_time <= ev.in_time
                        && ev.out_time <= leaf.out_time
                });

                if let Some(leaf) = matched_leaf {
                    let ev_point = match edge {
                        AnchorEdge::End => ev.out_time,
                        AnchorEdge::Start => ev.in_time,
                    };
                    let local_offset = (ev_point - leaf.in_time) / leaf.rate;
                    let timeline_point = leaf.start + local_offset + offset;
                    return Ok(Some((timeline_point, AnchorResolvedBy::Event)));
                }

                self.warnings.push(format!(
                    "Overlay '{overlay_id}': event '{ev_id}' is not covered by active media under node '{ref_node_id}'; using fallback"
                ));
            } else {
                self.warnings.push(format!(
                    "Overlay '{overlay_id}': event '{ev_id}' not found; using fallback"
                ));
            }

            if let Some(fb) = fallback_offset {
                return Ok(Some((ref_info.start + fb, AnchorResolvedBy::Fallback)));
            }
            let base = match edge {
                AnchorEdge::End => ref_info.end,
                AnchorEdge::Start => ref_info.start,
            };
            return Ok(Some((base + offset, AnchorResolvedBy::Edge)));
        }

        let base = match edge {
            AnchorEdge::End => ref_info.end,
            AnchorEdge::Start => ref_info.start,
        };
        Ok(Some((base + offset, AnchorResolvedBy::Edge)))
    }

    fn load_overlay_rows(&self) -> Result<Vec<RawOverlayRow>, CutfileError> {
        let conn = self.file.conn();
        let mut stmt = conn.prepare(
            "SELECT id, layer, start_ref_node_id, start_event_id, start_edge,
                    start_offset_num, start_offset_den,
                    start_fallback_num, start_fallback_den,
                    duration_num, duration_den,
                    end_ref_node_id, end_event_id, end_edge,
                    end_offset_num, end_offset_den,
                    meta
             FROM overlays
             ORDER BY layer ASC, id ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let layer: i64 = r.get(1)?;
            let start_ref_node_id: String = r.get(2)?;
            let start_event_id: Option<String> = r.get(3)?;
            let start_edge_str: Option<String> = r.get(4)?;
            let start_offset_num: i64 = r.get(5)?;
            let start_offset_den: i64 = r.get(6)?;
            let start_fallback_num: Option<i64> = r.get(7)?;
            let start_fallback_den: Option<i64> = r.get(8)?;
            let duration_num: Option<i64> = r.get(9)?;
            let duration_den: Option<i64> = r.get(10)?;
            let end_ref_node_id: Option<String> = r.get(11)?;
            let end_event_id: Option<String> = r.get(12)?;
            let end_edge_str: Option<String> = r.get(13)?;
            let end_offset_num: i64 = r.get(14)?;
            let end_offset_den: i64 = r.get(15)?;
            let meta = parse_json_object(r.get::<_, Option<String>>(16)?)?;

            let start_edge = match start_edge_str.as_deref() {
                Some(s) => AnchorEdge::from_str(s)?,
                None => AnchorEdge::Start,
            };
            let start_offset = RationalTime::try_new(start_offset_num, start_offset_den)
                .ok_or_else(|| {
                    CutfileError::InvalidData(format!(
                        "invalid start_offset {start_offset_num}/{start_offset_den} on overlay '{id}'"
                    ))
                })?;
            let start_fallback = match (start_fallback_num, start_fallback_den) {
                (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                    CutfileError::InvalidData(format!(
                        "invalid start_fallback {n}/{d} on overlay '{id}'"
                    ))
                })?),
                _ => None,
            };
            let duration = match (duration_num, duration_den) {
                (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                    CutfileError::InvalidData(format!(
                        "invalid duration {n}/{d} on overlay '{id}'"
                    ))
                })?),
                _ => None,
            };
            let end_edge = end_edge_str
                .as_deref()
                .map(AnchorEdge::from_str)
                .transpose()?;
            let end_offset = RationalTime::try_new(end_offset_num, end_offset_den).ok_or_else(
                || {
                    CutfileError::InvalidData(format!(
                        "invalid end_offset {end_offset_num}/{end_offset_den} on overlay '{id}'"
                    ))
                },
            )?;

            out.push(RawOverlayRow {
                id,
                layer: layer as i32,
                start_ref_node_id,
                start_event_id,
                start_edge,
                start_offset,
                start_fallback,
                duration,
                end_ref_node_id,
                end_event_id,
                end_edge,
                end_offset,
                meta,
            });
        }
        Ok(out)
    }

    fn resolve_table_overlays(&mut self) -> Result<Vec<ResolvedOverlay>, CutfileError> {
        let overlay_rows = self.load_overlay_rows()?;
        let mut resolved = Vec::new();

        for row in overlay_rows {
            let Some((raw_start, anchor_resolved_by)) = self.resolve_anchor_point(
                &row.id,
                &row.start_ref_node_id,
                row.start_event_id.as_deref(),
                row.start_edge,
                row.start_offset,
                row.start_fallback,
            )?
            else {
                continue;
            };

            let raw_end = if let Some(end_ref_id) =
                row.end_ref_node_id.as_deref().filter(|s| !s.is_empty())
            {
                let end_edge = row.end_edge.unwrap_or(AnchorEdge::End);
                if let Some((et, _)) = self.resolve_anchor_point(
                    &row.id,
                    end_ref_id,
                    row.end_event_id.as_deref(),
                    end_edge,
                    row.end_offset,
                    None,
                )? {
                    et
                } else if let Some(dur) = row.duration {
                    self.warnings.push(format!(
                        "Overlay '{}': end_ref_node_id '{}' is inactive; falling back to duration",
                        row.id, end_ref_id
                    ));
                    raw_start + dur
                } else {
                    self.warnings.push(format!(
                        "Overlay '{}': end_ref_node_id '{}' is inactive and no duration set; skipping",
                        row.id, end_ref_id
                    ));
                    continue;
                }
            } else if let Some(dur) = row.duration {
                raw_start + dur
            } else {
                self.warnings.push(format!(
                    "Overlay '{}' has neither duration nor end_ref_node_id; skipping",
                    row.id
                ));
                continue;
            };

            let start_time = raw_start.max(RationalTime::ZERO);
            let end_time = raw_end.max(start_time);
            let dur = end_time - start_time;

            // Resolve overlay's attached node subtree(s), unwrapping any nested switches
            let top_ids = self
                .top_nodes_by_overlay
                .get(&row.id)
                .cloned()
                .unwrap_or_default();
            if top_ids.is_empty() {
                self.warnings
                    .push(format!("Overlay '{}' has no attached nodes", row.id));
                continue;
            }

            let sw_start = self.active_switches.len();
            let mut overlay_nodes = Vec::new();
            for nid in &top_ids {
                let eval = self.resolve_node(nid, start_time)?;
                overlay_nodes.extend(eval.nodes);
            }
            let sw_end = self.active_switches.len();

            if dur > RationalTime::ZERO {
                for sw in &mut self.active_switches[sw_start..sw_end] {
                    if sw.start == start_time && sw.end == start_time {
                        sw.end = end_time;
                        sw.end_seconds = end_time.to_seconds();
                    }
                }
            }

            if overlay_nodes.is_empty() {
                self.warnings
                    .push(format!("Overlay '{}' resolved to no active nodes", row.id));
                continue;
            }

            resolved.push(ResolvedOverlay {
                overlay_id: row.id,
                layer: row.layer,
                start: start_time,
                end: end_time,
                duration: dur,
                start_seconds: start_time.to_seconds(),
                end_seconds: end_time.to_seconds(),
                duration_seconds: dur.to_seconds(),
                anchor_resolved_by,
                nodes: overlay_nodes,
                meta: row.meta,
            });
        }

        Ok(resolved)
    }
}

fn is_pure_color_op_overlay(ov: &ResolvedOverlay) -> bool {
    !ov.nodes.is_empty()
        && ov.nodes.iter().all(|n| {
            n.kind == NodeKind::Op
                && n.op_name
                    .as_deref()
                    .is_some_and(|op| op.starts_with("color."))
        })
}

/// Resolve a Cutfile film into a deterministic, flat exact-rational [`ResolvedPlan`].
pub fn resolve_film(
    file: &Cutfile,
    overrides: &ResolveOverrides,
) -> Result<ResolvedPlan, CutfileError> {
    let film = file.get_film()?;
    let mut resolver = Resolver::new(file, overrides)?;

    if !resolver.nodes_by_id.contains_key(&film.root_node_id) {
        return Err(CutfileError::Resolution(format!(
            "Root node '{}' not found",
            film.root_node_id
        )));
    }

    let root_eval = resolver.resolve_node(&film.root_node_id, RationalTime::ZERO)?;
    let table_overlays = resolver.resolve_table_overlays()?;

    let mut overlays = root_eval.stack_overlays;
    overlays.extend(table_overlays);
    overlays.sort_by(|a, b| {
        a.layer
            .cmp(&b.layer)
            .then_with(|| a.overlay_id.cmp(&b.overlay_id))
    });

    // Total film duration covers the main tree plus any trailing non-color-grade overlays
    let mut total_duration = root_eval.duration;
    for ov in &overlays {
        if is_pure_color_op_overlay(ov) {
            continue;
        }
        if ov.end > total_duration {
            total_duration = ov.end;
        }
    }

    Ok(ResolvedPlan {
        schema_version: film.schema_version,
        film_id: film.id,
        fps: film.fps.normalized(),
        width: film.width,
        height: film.height,
        sample_rate: film.sample_rate,
        channels: film.channels,
        target_lufs: film.target_lufs,
        duration: total_duration,
        duration_seconds: total_duration.to_seconds(),
        switches: resolver.active_switches,
        segments: root_eval.segments,
        overlays,
        warnings: resolver.warnings,
    })
}
