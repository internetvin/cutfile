//! Deterministic Semantic Resolver for Cutfile (`.cut`).
//!
//! Compiles active takes, active branches (with optional in-memory overrides),
//! and relative span/event anchors into a flat, exact-rational [`ResolvedPlan`].
//! Behavior matches TypeScript `resolveFilm` and Swift `Cutfile.resolve` 1:1.

use std::collections::{HashMap, HashSet};
use std::str::FromStr;

use rusqlite::{params, OptionalExtension};
use serde_json::Value;

use crate::rational::RationalTime;
use crate::store::{parse_json_object, Cutfile};
use crate::types::{
    empty_json_object, AnchorEdge, AnchorSource, NodeKind, ResolveOptions, ResolvedBranchChoice,
    ResolvedNode, ResolvedNodeChoice, ResolvedNodeChoiceTake, ResolvedOutput, ResolvedOverlay,
    ResolvedPlan, ResolvedSpan, CutfileError,
};

struct RawNodeRow {
    id: String,
    kind: String,
    layer: i64,
    asset_id: Option<String>,
    in_num: Option<i64>,
    in_den: Option<i64>,
    out_num: Option<i64>,
    out_den: Option<i64>,
    rate_num: i64,
    rate_den: i64,
    op_name: Option<String>,
    params: Option<String>,
    meta: Option<String>,
}

struct RawOverlayRow {
    id: String,
    layer: i64,
    start_ref_span_id: String,
    start_event_id: Option<String>,
    start_edge: Option<String>,
    start_offset_num: i64,
    start_offset_den: i64,
    start_fallback_num: Option<i64>,
    start_fallback_den: Option<i64>,
    duration_num: Option<i64>,
    duration_den: Option<i64>,
    end_ref_span_id: Option<String>,
    end_event_id: Option<String>,
    end_edge: Option<String>,
    end_offset_num: i64,
    end_offset_den: i64,
    meta: Option<String>,
}

/// Recursively search a node DAG for a `media` node referencing `asset_id` with a non-null `in` time.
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
        if !n.inputs.is_empty() {
            if let Some(found) = find_media_node_for_asset(&n.inputs, asset_id) {
                return Some(found);
            }
        }
    }
    None
}

struct WalkState<'a> {
    file: &'a Cutfile,
    options: &'a ResolveOptions,
    cursor: RationalTime,
    visited_sequences: HashSet<String>,
    warnings: Vec<String>,
    branch_choices: Vec<ResolvedBranchChoice>,
    node_choices: Vec<ResolvedNodeChoice>,
    seen_choices: HashSet<String>,
    resolved_spans: Vec<ResolvedSpan>,
    span_index_map: HashMap<String, usize>,
}

impl<'a> WalkState<'a> {
    fn load_node_tree(&mut self, row: RawNodeRow) -> Result<ResolvedNode, CutfileError> {
        let id = row.id;
        let kind = NodeKind::from_str(&row.kind)?;
        let params = parse_json_object(row.params)?;
        let meta = parse_json_object(row.meta)?;

        let conn = self.file.conn();
        let mut stmt = conn.prepare(
            "SELECT id, kind, layer, asset_id, in_num, in_den, out_num, out_den,
                    rate_num, rate_den, op_name, params, meta
             FROM nodes
             WHERE owner_kind = 'node' AND parent_node_id = ?1
             ORDER BY ord ASC",
        )?;
        let mut child_rows: Vec<RawNodeRow> = stmt
            .query_map(params![id], |r| {
                Ok(RawNodeRow {
                    id: r.get(0)?,
                    kind: r.get(1)?,
                    layer: r.get(2)?,
                    asset_id: r.get(3)?,
                    in_num: r.get(4)?,
                    in_den: r.get(5)?,
                    out_num: r.get(6)?,
                    out_den: r.get(7)?,
                    rate_num: r.get(8)?,
                    rate_den: r.get(9)?,
                    op_name: r.get(10)?,
                    params: r.get(11)?,
                    meta: r.get(12)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);

        // Universal Take Stack (`kind = 'choice'`): unwrap transparently to its active child take
        if kind == NodeKind::Choice && !child_rows.is_empty() {
            let requested_id = self
                .options
                .node_overrides
                .get(&id)
                .map(String::as_str)
                .or_else(|| params.get("active").and_then(Value::as_str))
                .unwrap_or_else(|| child_rows[0].id.as_str());

            let chosen_idx = child_rows
                .iter()
                .position(|c| c.id == requested_id)
                .unwrap_or(0);
            let chosen_id = child_rows[chosen_idx].id.clone();

            if !self.seen_choices.contains(&id) {
                self.seen_choices.insert(id.clone());
                let label = params
                    .get("label")
                    .and_then(Value::as_str)
                    .or_else(|| meta.get("label").and_then(Value::as_str))
                    .unwrap_or(&id)
                    .to_string();

                let mut available_takes = Vec::with_capacity(child_rows.len());
                for c in &child_rows {
                    let cm = parse_json_object(c.meta.clone())?;
                    let cp = parse_json_object(c.params.clone())?;
                    let take_label = cm
                        .get("label")
                        .and_then(Value::as_str)
                        .or_else(|| cp.get("title").and_then(Value::as_str))
                        .unwrap_or(&c.id)
                        .to_string();
                    available_takes.push(ResolvedNodeChoiceTake {
                        id: c.id.clone(),
                        label: take_label,
                        kind: NodeKind::from_str(&c.kind)?,
                    });
                }

                self.node_choices.push(ResolvedNodeChoice {
                    choice_node_id: id.clone(),
                    label,
                    active_take_id: chosen_id.clone(),
                    available_takes,
                });
            }

            let chosen_row = child_rows.remove(chosen_idx);
            let mut resolved_child = self.load_node_tree(chosen_row)?;
            if !resolved_child.meta.is_object() {
                resolved_child.meta = empty_json_object();
            }
            if let Some(obj) = resolved_child.meta.as_object_mut() {
                obj.insert("choice_node_id".to_string(), Value::String(id));
                obj.insert("choice_take_id".to_string(), Value::String(chosen_id));
            }
            return Ok(resolved_child);
        }

        let mut inputs = Vec::with_capacity(child_rows.len());
        for child in child_rows {
            inputs.push(self.load_node_tree(child)?);
        }

        let in_time = match (row.in_num, row.in_den) {
            (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                CutfileError::InvalidData(format!("invalid node '{id}' in {n}/{d}"))
            })?),
            _ => None,
        };
        let out_time = match (row.out_num, row.out_den) {
            (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                CutfileError::InvalidData(format!("invalid node '{id}' out {n}/{d}"))
            })?),
            _ => None,
        };
        let rate = RationalTime::try_new(row.rate_num, row.rate_den).ok_or_else(|| {
            CutfileError::InvalidData(format!(
                "invalid node '{id}' rate {}/{}",
                row.rate_num, row.rate_den
            ))
        })?;

        let lock = self.file.get_latest_lock(&id)?;

        Ok(ResolvedNode {
            id,
            kind,
            layer: row.layer as i32,
            asset_id: row.asset_id,
            in_time,
            out_time,
            rate,
            op_name: row.op_name,
            params,
            inputs,
            lock,
            meta,
        })
    }

    fn load_take_nodes(
        &mut self,
        span_id: &str,
        take_id: &str,
    ) -> Result<Vec<ResolvedNode>, CutfileError> {
        let conn = self.file.conn();
        let mut stmt = conn.prepare(
            "SELECT id, kind, layer, asset_id, in_num, in_den, out_num, out_den,
                    rate_num, rate_den, op_name, params, meta
             FROM nodes
             WHERE owner_kind = 'take' AND span_id = ?1 AND take_id = ?2
             ORDER BY ord ASC",
        )?;
        let rows: Vec<RawNodeRow> = stmt
            .query_map(params![span_id, take_id], |r| {
                Ok(RawNodeRow {
                    id: r.get(0)?,
                    kind: r.get(1)?,
                    layer: r.get(2)?,
                    asset_id: r.get(3)?,
                    in_num: r.get(4)?,
                    in_den: r.get(5)?,
                    out_num: r.get(6)?,
                    out_den: r.get(7)?,
                    rate_num: r.get(8)?,
                    rate_den: r.get(9)?,
                    op_name: r.get(10)?,
                    params: r.get(11)?,
                    meta: r.get(12)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);

        let mut nodes = Vec::with_capacity(rows.len());
        for row in rows {
            nodes.push(self.load_node_tree(row)?);
        }
        Ok(nodes)
    }

    fn load_overlay_node(
        &mut self,
        overlay_id: &str,
    ) -> Result<Option<ResolvedNode>, CutfileError> {
        let conn = self.file.conn();
        let row_opt = conn
            .query_row(
                "SELECT id, kind, layer, asset_id, in_num, in_den, out_num, out_den,
                        rate_num, rate_den, op_name, params, meta
                 FROM nodes
                 WHERE owner_kind = 'overlay' AND overlay_id = ?1
                 ORDER BY ord ASC LIMIT 1",
                params![overlay_id],
                |r| {
                    Ok(RawNodeRow {
                        id: r.get(0)?,
                        kind: r.get(1)?,
                        layer: r.get(2)?,
                        asset_id: r.get(3)?,
                        in_num: r.get(4)?,
                        in_den: r.get(5)?,
                        out_num: r.get(6)?,
                        out_den: r.get(7)?,
                        rate_num: r.get(8)?,
                        rate_den: r.get(9)?,
                        op_name: r.get(10)?,
                        params: r.get(11)?,
                        meta: r.get(12)?,
                    })
                },
            )
            .optional()?;

        match row_opt {
            Some(row) => Ok(Some(self.load_node_tree(row)?)),
            None => Ok(None),
        }
    }

    fn walk_sequence(&mut self, sequence_id: &str) -> Result<(), CutfileError> {
        if self.visited_sequences.contains(sequence_id) {
            return Err(CutfileError::Resolution(format!(
                "Cycle detected in Cutfile sequences at '{sequence_id}'"
            )));
        }
        self.visited_sequences.insert(sequence_id.to_string());

        let conn = self.file.conn();
        let mut stmt = conn.prepare(
            "SELECT item_kind, item_id FROM sequence_items WHERE sequence_id = ?1 ORDER BY ord ASC",
        )?;
        let items: Vec<(String, String)> = stmt
            .query_map(params![sequence_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);

        for (item_kind, item_id) in items {
            if item_kind == "span" {
                let span_row: Option<(String, String, Option<String>)> = conn
                    .query_row(
                        "SELECT id, active_take_id, meta FROM spans WHERE id = ?1",
                        params![item_id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                let Some((span_id, active_take_id, span_meta_raw)) = span_row else {
                    self.warnings.push(format!(
                        "Missing span '{item_id}' in sequence '{sequence_id}'"
                    ));
                    continue;
                };

                let take_id = self
                    .options
                    .take_overrides
                    .get(&span_id)
                    .cloned()
                    .unwrap_or(active_take_id);

                let take_row: Option<(i64, i64, Option<String>)> = conn
                    .query_row(
                        "SELECT duration_num, duration_den, meta FROM takes WHERE span_id = ?1 AND id = ?2",
                        params![span_id, take_id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                let Some((duration_num, duration_den, take_meta_raw)) = take_row else {
                    self.visited_sequences.remove(sequence_id);
                    return Err(CutfileError::Resolution(format!(
                        "Active take '{take_id}' not found on span '{span_id}'"
                    )));
                };

                let duration =
                    RationalTime::try_new(duration_num, duration_den).ok_or_else(|| {
                        CutfileError::InvalidData(format!(
                            "invalid take duration {duration_num}/{duration_den} on '{span_id}/{take_id}'"
                        ))
                    })?;
                let start = self.cursor;
                let end = start + duration;
                self.cursor = end;

                let nodes = self.load_take_nodes(&span_id, &take_id)?;
                let span_idx = self.resolved_spans.len();
                self.resolved_spans.push(ResolvedSpan {
                    span_id: span_id.clone(),
                    take_id,
                    sequence_id: sequence_id.to_string(),
                    start,
                    end,
                    duration,
                    nodes,
                    meta: parse_json_object(span_meta_raw)?,
                    take_meta: parse_json_object(take_meta_raw)?,
                });
                self.span_index_map.insert(span_id, span_idx);
            } else if item_kind == "branch_point" {
                let bp_row: Option<(String, String)> = conn
                    .query_row(
                        "SELECT id, active_branch_id FROM branch_points WHERE id = ?1",
                        params![item_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let Some((bp_id, active_branch_id)) = bp_row else {
                    self.warnings.push(format!(
                        "Missing branch_point '{item_id}' in sequence '{sequence_id}'"
                    ));
                    continue;
                };

                let branch_id = self
                    .options
                    .branch_overrides
                    .get(&bp_id)
                    .cloned()
                    .unwrap_or(active_branch_id);

                let mut b_stmt = conn.prepare(
                    "SELECT id, sequence_id FROM branches WHERE branch_point_id = ?1 ORDER BY id ASC",
                )?;
                let all_branches: Vec<(String, String)> = b_stmt
                    .query_map(params![bp_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                drop(b_stmt);

                let chosen = all_branches.iter().find(|(id, _)| id == &branch_id);
                let Some((chosen_id, chosen_seq_id)) = chosen else {
                    self.visited_sequences.remove(sequence_id);
                    return Err(CutfileError::Resolution(format!(
                        "Active branch '{branch_id}' not found on branch_point '{bp_id}'"
                    )));
                };

                let chosen_id = chosen_id.clone();
                let chosen_seq_id = chosen_seq_id.clone();
                let available_branches = all_branches.into_iter().map(|(id, _)| id).collect();

                self.branch_choices.push(ResolvedBranchChoice {
                    branch_point_id: bp_id,
                    branch_id: chosen_id,
                    sequence_id: chosen_seq_id.clone(),
                    available_branches,
                });
                self.walk_sequence(&chosen_seq_id)?;
            }
        }

        self.visited_sequences.remove(sequence_id);
        Ok(())
    }

    fn resolve_anchor_point(
        &mut self,
        overlay_id: &str,
        ref_span_id: &str,
        event_id: Option<&str>,
        edge: AnchorEdge,
        offset: RationalTime,
        fallback_offset: Option<RationalTime>,
    ) -> Result<Option<(RationalTime, AnchorSource)>, CutfileError> {
        let Some(&span_idx) = self.span_index_map.get(ref_span_id) else {
            // Referenced span is on an inactive branch — overlay cleanly drops out
            return Ok(None);
        };
        let span_start = self.resolved_spans[span_idx].start;
        let span_end = self.resolved_spans[span_idx].end;

        if let Some(ev_id) = event_id.filter(|s| !s.is_empty()) {
            if let Some(ev) = self.file.get_event(ev_id)? {
                let media_info = find_media_node_for_asset(
                    &self.resolved_spans[span_idx].nodes,
                    &ev.asset_id,
                )
                .and_then(|m| m.in_time.map(|media_in| (media_in, m.rate)));

                if let Some((media_in, rate)) = media_info {
                    let ev_point = match edge {
                        AnchorEdge::End => ev.out_time,
                        AnchorEdge::Start => ev.in_time,
                    };
                    let rel_in_media = (ev_point - media_in) / rate;
                    let unshifted = span_start + rel_in_media;
                    let timeline_point = unshifted + offset;

                    // Check whether event lies inside the active trimmed span
                    if unshifted >= span_start && unshifted <= span_end {
                        return Ok(Some((
                            timeline_point.max(RationalTime::ZERO),
                            AnchorSource::Event,
                        )));
                    }
                    self.warnings.push(format!(
                        "Overlay '{overlay_id}': event '{ev_id}' lies outside active take of span '{ref_span_id}'; using fallback"
                    ));
                } else {
                    self.warnings.push(format!(
                        "Overlay '{overlay_id}': no media node for asset '{}' in span '{ref_span_id}'; using fallback",
                        ev.asset_id
                    ));
                }
            } else {
                self.warnings.push(format!(
                    "Overlay '{overlay_id}': event '{ev_id}' not found; using fallback"
                ));
            }

            if let Some(fb) = fallback_offset {
                return Ok(Some((
                    (span_start + fb).max(RationalTime::ZERO),
                    AnchorSource::Fallback,
                )));
            }
            return Ok(None);
        }

        let base = match edge {
            AnchorEdge::End => span_end,
            AnchorEdge::Start => span_start,
        };
        Ok(Some((
            (base + offset).max(RationalTime::ZERO),
            AnchorSource::SpanEdge,
        )))
    }
}

/// Resolve a Cutfile film into a deterministic, flat exact-rational [`ResolvedPlan`].
pub fn resolve_film(
    file: &Cutfile,
    options: &ResolveOptions,
) -> Result<ResolvedPlan, CutfileError> {
    let film = file.get_film()?;

    let mut state = WalkState {
        file,
        options,
        cursor: RationalTime::ZERO,
        visited_sequences: HashSet::new(),
        warnings: Vec::new(),
        branch_choices: Vec::new(),
        node_choices: Vec::new(),
        seen_choices: HashSet::new(),
        resolved_spans: Vec::new(),
        span_index_map: HashMap::new(),
    };

    state.walk_sequence(&film.root_sequence_id)?;

    // Resolve constraint-anchored overlays
    let conn = file.conn();
    let mut ov_stmt = conn.prepare(
        "SELECT id, layer, start_ref_span_id, start_event_id, start_edge,
                start_offset_num, start_offset_den,
                start_fallback_num, start_fallback_den,
                duration_num, duration_den,
                end_ref_span_id, end_event_id, end_edge,
                end_offset_num, end_offset_den,
                meta
         FROM overlays
         ORDER BY layer ASC, id ASC",
    )?;
    let overlay_rows: Vec<RawOverlayRow> = ov_stmt
        .query_map([], |r| {
            Ok(RawOverlayRow {
                id: r.get(0)?,
                layer: r.get(1)?,
                start_ref_span_id: r.get(2)?,
                start_event_id: r.get(3)?,
                start_edge: r.get(4)?,
                start_offset_num: r.get(5)?,
                start_offset_den: r.get(6)?,
                start_fallback_num: r.get(7)?,
                start_fallback_den: r.get(8)?,
                duration_num: r.get(9)?,
                duration_den: r.get(10)?,
                end_ref_span_id: r.get(11)?,
                end_event_id: r.get(12)?,
                end_edge: r.get(13)?,
                end_offset_num: r.get(14)?,
                end_offset_den: r.get(15)?,
                meta: r.get(16)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(ov_stmt);

    let mut resolved_overlays = Vec::new();
    for row in overlay_rows {
        let overlay_id = row.id;
        let start_offset = RationalTime::try_new(row.start_offset_num, row.start_offset_den)
            .ok_or_else(|| {
                CutfileError::InvalidData(format!(
                    "invalid start_offset {}/{} on overlay '{overlay_id}'",
                    row.start_offset_num, row.start_offset_den
                ))
            })?;
        let start_fallback = match (row.start_fallback_num, row.start_fallback_den) {
            (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                CutfileError::InvalidData(format!(
                    "invalid start_fallback {n}/{d} on overlay '{overlay_id}'"
                ))
            })?),
            _ => None,
        };
        let start_edge = match row.start_edge.as_deref() {
            Some(s) => AnchorEdge::from_str(s)?,
            None => AnchorEdge::Start,
        };

        let Some((start_time, anchor_source)) = state.resolve_anchor_point(
            &overlay_id,
            &row.start_ref_span_id,
            row.start_event_id.as_deref(),
            start_edge,
            start_offset,
            start_fallback,
        )?
        else {
            continue;
        };

        let end_time = if let (Some(dn), Some(dd)) = (row.duration_num, row.duration_den) {
            let dur = RationalTime::try_new(dn, dd).ok_or_else(|| {
                CutfileError::InvalidData(format!(
                    "invalid duration {dn}/{dd} on overlay '{overlay_id}'"
                ))
            })?;
            start_time + dur
        } else if let Some(end_ref_span_id) = row
            .end_ref_span_id
            .as_deref()
            .filter(|s| !s.is_empty())
        {
            let end_offset = RationalTime::try_new(row.end_offset_num, row.end_offset_den)
                .ok_or_else(|| {
                    CutfileError::InvalidData(format!(
                        "invalid end_offset {}/{} on overlay '{overlay_id}'",
                        row.end_offset_num, row.end_offset_den
                    ))
                })?;
            let end_edge = match row.end_edge.as_deref() {
                Some(s) => AnchorEdge::from_str(s)?,
                None => AnchorEdge::End,
            };
            let Some((et, _)) = state.resolve_anchor_point(
                &overlay_id,
                end_ref_span_id,
                row.end_event_id.as_deref(),
                end_edge,
                end_offset,
                None,
            )?
            else {
                continue;
            };
            et
        } else {
            state.warnings.push(format!(
                "Overlay '{overlay_id}' has neither duration nor end_ref_span_id"
            ));
            continue;
        };

        if end_time <= start_time {
            state.warnings.push(format!(
                "Overlay '{overlay_id}' resolved to non-positive duration; skipping"
            ));
            continue;
        }

        let Some(node) = state.load_overlay_node(&overlay_id)? else {
            state
                .warnings
                .push(format!("Overlay '{overlay_id}' has no attached node"));
            continue;
        };

        let dur = end_time - start_time;
        resolved_overlays.push(ResolvedOverlay {
            overlay_id,
            layer: row.layer as i32,
            start: start_time,
            end: end_time,
            duration: dur,
            anchor_source,
            node,
            meta: parse_json_object(row.meta)?,
        });
    }

    // Total film duration covers main sequence and any trailing media/code overlays (not global color-grade passes)
    let mut total_duration = state.cursor;
    for ov in &resolved_overlays {
        if ov.node.kind == NodeKind::Op
            && ov
                .node
                .op_name
                .as_deref()
                .is_some_and(|op| op.starts_with("color."))
        {
            continue;
        }
        if ov.end > total_duration {
            total_duration = ov.end;
        }
    }

    Ok(ResolvedPlan {
        schema_version: film.schema_version,
        film_id: film.id,
        output: ResolvedOutput {
            width: film.width,
            height: film.height,
            fps: film.fps.normalized(),
            color_space: film.color_space,
            sample_rate: film.sample_rate,
            channels: film.channels,
            target_lufs: film.target_lufs,
        },
        duration: total_duration,
        duration_seconds: total_duration.to_seconds(),
        branch_choices: state.branch_choices,
        node_choices: state.node_choices,
        spans: state.resolved_spans,
        overlays: resolved_overlays,
        warnings: state.warnings,
        meta: film.meta,
    })
}
