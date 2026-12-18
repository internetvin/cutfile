//! `cutfile-core` — Universal cross-platform Rust core library for the
//! Cutfile (`.cut`) Computational Film Format v1.

pub mod rational;
pub mod resolve;
pub mod store;
pub mod types;

pub use rational::RationalTime;
pub use resolve::{find_media_node_for_asset, resolve_film};
pub use store::{sha256_hex, Cutfile, SCHEMA_SQL};
pub use types::{
    empty_json_object, AnchorEdge, AnchorSource, Asset, AssetKind, BlobRecord, CutfileError,
    EventInterval, FilmConfig, LockEntry, NodeKind, NodeSpec, OverlaySpec, ResolveOptions,
    ResolvedBranchChoice, ResolvedNode, ResolvedOutput, ResolvedOverlay, ResolvedPlan,
    ResolvedSpan, RevisionSummary, SequenceItemKind, CUTFILE_APP_ID, CUTFILE_SCHEMA_VERSION,
    CUTFILE_USER_VERSION,
};

#[cfg(test)]
mod tests {

    use serde_json::json;

    use super::*;

    #[test]
    fn rational_normalization_and_arithmetic() {
        assert_eq!(RationalTime::new(6, 8), RationalTime::new(3, 4));
        assert_eq!(RationalTime::new(3, -4), RationalTime::new(-3, 4));
        assert_eq!(RationalTime::new(-6, -8), RationalTime::new(3, 4));
        assert_eq!(RationalTime::new(0, 999), RationalTime::ZERO);
        assert_eq!(RationalTime::try_new(1, 0), None);

        let a = RationalTime::new(1, 3);
        let b = RationalTime::new(1, 6);
        assert_eq!(a + b, RationalTime::new(1, 2));
        assert_eq!(a - b, RationalTime::new(1, 6));
        assert_eq!(a * RationalTime::new(9, 2), RationalTime::new(3, 2));
        assert_eq!(a / b, RationalTime::new(2, 1));
        assert!(-a < RationalTime::ZERO);
        assert!(a > b);

        // Exact sample and frame rounding (half-away-from-zero)
        let fps = RationalTime::new(24000, 1001);
        let one_frame = RationalTime::new(1001, 24000);
        assert_eq!(one_frame.to_frames(fps), 1);
        assert_eq!(RationalTime::new(1, 2).to_samples(48000), 24000);
        assert_eq!(RationalTime::new(1, 2).to_samples(1), 1);
        assert_eq!(RationalTime::new(-1, 2).to_samples(1), -1);
        assert!((RationalTime::new(17, 5).to_seconds() - 3.4).abs() < 1e-12);
    }

    #[test]
    fn rational_ten_hour_timeline_no_overflow() {
        // 10 hours at 24000/1001 fps + 48kHz audio offsets
        let ten_hours_frames = RationalTime::new(36_000 * 24_000, 24_000);
        let ntsc_offset = RationalTime::new(1001, 24000);
        let audio_tick = RationalTime::new(1, 48000);

        let t = ten_hours_frames + ntsc_offset + audio_tick;
        assert!(t > ten_hours_frames);
        // 10h = 36000s = 1_728_000_000 samples at 48kHz
        assert_eq!(ten_hours_frames.to_samples(48_000), 1_728_000_000);
        assert_eq!(
            (ten_hours_frames + audio_tick).to_samples(48_000),
            1_728_000_001
        );

        // Large coprime denominators that would overflow naive i64 multiplication
        let big_a = RationalTime::new(1_000_000_007, 999_999_937);
        let big_b = RationalTime::new(1_000_000_009, 999_999_929);
        assert!(big_a < big_b);
        let prod = RationalTime::new(999_999_937, 1) * big_a;
        assert_eq!(prod, RationalTime::new(1_000_000_007, 1));
    }

    #[test]
    fn rational_serde_tuple_format() {
        let fps = RationalTime::new(24000, 1001);
        let json_str = serde_json::to_string(&fps).unwrap();
        assert_eq!(json_str, "[24000,1001]");

        let parsed: RationalTime = serde_json::from_str("[48000, 2002]").unwrap();
        assert_eq!(parsed, fps);

        assert!(serde_json::from_str::<RationalTime>("[1, 0]").is_err());
    }

    #[test]
    fn in_memory_rxd_create_store_and_resolve() {
        let mut film = FilmConfig::new("test_film", "seq_root");
        film.meta = json!({ "title": "Test Film" });

        let file = Cutfile::create_in_memory(&film).unwrap();

        // Verify film roundtrip
        let loaded_film = file.get_film().unwrap();
        assert_eq!(loaded_film.id, "test_film");
        assert_eq!(loaded_film.fps, RationalTime::new(24000, 1001));
        assert_eq!(loaded_film.meta["title"], "Test Film");

        // Verify blob storage + SHA-256 content addressing
        let shader_bytes = b"fn main() {}";
        let hash = file.put_blob(shader_bytes, "text/plain").unwrap();
        assert_eq!(hash, sha256_hex(shader_bytes));
        let blob = file.get_blob(&hash).unwrap().unwrap();
        assert_eq!(blob.mime, "text/plain");
        assert_eq!(blob.data, shader_bytes);

        // Assets
        let cam_asset = Asset {
            id: "a_cam".into(),
            kind: AssetKind::Av,
            uri: Some("media/cam.mp4".into()),
            proxy_uri: Some("media/cam_720p.mp4".into()),
            blob_sha256: None,
            sha256: Some("abc123".into()),
            engine: None,
            width: Some(1920),
            height: Some(1080),
            fps: Some(RationalTime::new(24000, 1001)),
            sample_rate: Some(48000),
            channels: Some(2),
            color_space: Some("rec709".into()),
            duration: Some(RationalTime::new(10, 1)),
            start_tc: Some("00:00:00:00".into()),
            meta: json!({ "reel": "A001" }),
        };
        file.put_asset(&cam_asset).unwrap();
        assert_eq!(file.get_asset("a_cam").unwrap().unwrap(), cam_asset);

        // Indexed event at [4.90s, 5.25s] inside a_cam
        let ev = EventInterval {
            id: "w_cast".into(),
            asset_id: "a_cam".into(),
            kind: "word".into(),
            label: "cast".into(),
            in_time: RationalTime::new(49, 10),
            out_time: RationalTime::new(21, 4),
            meta: empty_json_object(),
        };
        file.put_event(&ev).unwrap();
        assert_eq!(file.get_event("w_cast").unwrap().unwrap(), ev);

        // Span 1: b01_hook with take t1 (2s) and t2 (1s)
        file.put_span("b01_hook", "t1", &json!({ "role": "hook" }))
            .unwrap();
        file.put_take(
            "b01_hook",
            "t1",
            RationalTime::new(2, 1),
            &[NodeSpec {
                id: "n_b01_t1".into(),
                kind: NodeKind::Media,
                layer: 0,
                asset_id: Some("a_cam".into()),
                in_time: Some(RationalTime::new(0, 1)),
                out_time: Some(RationalTime::new(2, 1)),
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: empty_json_object(),
                inputs: vec![],
                meta: empty_json_object(),
            }],
            &empty_json_object(),
        )
        .unwrap();
        file.put_take(
            "b01_hook",
            "t2",
            RationalTime::new(1, 1),
            &[NodeSpec {
                id: "n_b01_t2".into(),
                kind: NodeKind::Media,
                layer: 0,
                asset_id: Some("a_cam".into()),
                in_time: Some(RationalTime::new(1, 1)),
                out_time: Some(RationalTime::new(2, 1)),
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: empty_json_object(),
                inputs: vec![],
                meta: empty_json_object(),
            }],
            &empty_json_object(),
        )
        .unwrap();

        // Span 2: b02_story wrapped inside an `op` node (tests recursive find_media_node_for_asset)
        file.put_span("b02_story", "t1", &empty_json_object())
            .unwrap();
        file.put_take(
            "b02_story",
            "t1",
            RationalTime::new(3, 1),
            &[NodeSpec {
                id: "n_b02_op".into(),
                kind: NodeKind::Op,
                layer: 0,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: Some("audio.gain".into()),
                params: json!({ "gain_db": -1.5 }),
                inputs: vec![NodeSpec {
                    id: "n_b02_media".into(),
                    kind: NodeKind::Media,
                    layer: 0,
                    asset_id: Some("a_cam".into()),
                    in_time: Some(RationalTime::new(4, 1)),
                    out_time: Some(RationalTime::new(7, 1)),
                    rate: Some(RationalTime::ONE),
                    op_name: None,
                    params: empty_json_object(),
                    inputs: vec![],
                    meta: empty_json_object(),
                }],
                meta: empty_json_object(),
            }],
            &empty_json_object(),
        )
        .unwrap();

        // Branch point after b02_story
        file.put_branch_point("bp_end", "branch_a", &empty_json_object())
            .unwrap();
        file.put_branch("bp_end", "branch_a", "seq_a", &empty_json_object())
            .unwrap();
        file.put_branch("bp_end", "branch_b", "seq_b", &empty_json_object())
            .unwrap();

        file.put_span("b03_a", "t1", &empty_json_object()).unwrap();
        file.put_take("b03_a", "t1", RationalTime::new(2, 1), &[], &empty_json_object())
            .unwrap();
        file.append_sequence_item("seq_a", SequenceItemKind::Span, "b03_a", None)
            .unwrap();

        file.put_span("b03_b", "t1", &empty_json_object()).unwrap();
        file.put_take("b03_b", "t1", RationalTime::new(4, 1), &[], &empty_json_object())
            .unwrap();
        file.append_sequence_item("seq_b", SequenceItemKind::Span, "b03_b", None)
            .unwrap();

        // Wire root sequence
        file.append_sequence_item("seq_root", SequenceItemKind::Span, "b01_hook", None)
            .unwrap();
        file.append_sequence_item("seq_root", SequenceItemKind::Span, "b02_story", None)
            .unwrap();
        file.append_sequence_item("seq_root", SequenceItemKind::BranchPoint, "bp_end", None)
            .unwrap();

        // Word-anchored overlay: +0.15s after w_cast.out (5.25s - 4.00s = 1.25s) -> start = b02.start + 1.40s
        file.put_overlay(&OverlaySpec {
            id: "ov_gfx".into(),
            layer: 20,
            start_ref_span_id: "b02_story".into(),
            start_event_id: Some("w_cast".into()),
            start_edge: Some(AnchorEdge::End),
            start_offset: Some(RationalTime::new(3, 20)),
            start_fallback_offset: Some(RationalTime::new(1, 2)),
            duration: Some(RationalTime::new(2, 1)),
            end_ref_span_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            node: NodeSpec {
                id: "n_ov_gfx".into(),
                kind: NodeKind::Code,
                layer: 20,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: json!({ "label": "cast" }),
                inputs: vec![],
                meta: empty_json_object(),
            },
            meta: empty_json_object(),
        })
        .unwrap();

        // Trailing overlay on branch_a extending past end of sequence (7s -> 8s)
        file.put_overlay(&OverlaySpec {
            id: "ov_tail".into(),
            layer: 5,
            start_ref_span_id: "b03_a".into(),
            start_event_id: None,
            start_edge: Some(AnchorEdge::End),
            start_offset: Some(RationalTime::ZERO),
            start_fallback_offset: None,
            duration: Some(RationalTime::new(1, 1)),
            end_ref_span_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            node: NodeSpec {
                id: "n_ov_tail".into(),
                kind: NodeKind::Card,
                layer: 5,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: empty_json_object(),
                inputs: vec![],
                meta: empty_json_object(),
            },
            meta: empty_json_object(),
        })
        .unwrap();

        // Spanning music bed from b01_hook.start to b02_story.end via end_ref_span_id
        file.put_overlay(&OverlaySpec {
            id: "ov_music".into(),
            layer: 1,
            start_ref_span_id: "b01_hook".into(),
            start_event_id: None,
            start_edge: Some(AnchorEdge::Start),
            start_offset: Some(RationalTime::ZERO),
            start_fallback_offset: None,
            duration: None,
            end_ref_span_id: Some("b02_story".into()),
            end_event_id: None,
            end_edge: Some(AnchorEdge::End),
            end_offset: Some(RationalTime::ZERO),
            node: NodeSpec {
                id: "n_ov_music".into(),
                kind: NodeKind::Gen,
                layer: 1,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: empty_json_object(),
                inputs: vec![],
                meta: empty_json_object(),
            },
            meta: empty_json_object(),
        })
        .unwrap();

        // Lock the gen node
        file.put_lock(&LockEntry {
            node_id: "n_ov_music".into(),
            input_hash: "in_hash_1".into(),
            blob_sha256: Some(hash.clone()),
            cached_uri: None,
            sha256: hash.clone(),
            locked_at: String::new(),
            meta: empty_json_object(),
        })
        .unwrap();

        // 1) Default resolve: b01 (2s) + b02 (3s) + b03_a (2s) = 7s, plus trailing ov_tail (7s..8s) -> 8s
        let plan = resolve_film(&file, &ResolveOptions::default()).unwrap();
        assert_eq!(plan.duration, RationalTime::new(8, 1));
        assert_eq!(plan.spans.len(), 3);
        assert_eq!(plan.overlays.len(), 3);
        let ov_gfx = plan
            .overlays
            .iter()
            .find(|o| o.overlay_id == "ov_gfx")
            .unwrap();
        assert_eq!(ov_gfx.anchor_source, AnchorSource::Event);
        assert_eq!(ov_gfx.start, RationalTime::new(17, 5)); // 2 + 1.25 + 0.15 = 3.40 = 17/5
        let ov_music = plan
            .overlays
            .iter()
            .find(|o| o.overlay_id == "ov_music")
            .unwrap();
        assert_eq!(ov_music.start, RationalTime::ZERO);
        assert_eq!(ov_music.end, RationalTime::new(5, 1));
        assert!(ov_music.node.lock.is_some());

        // 2) Override b01_hook=t2 -> shrinks by 1s; word-locked graphic reflows from 17/5 to 12/5
        let trimmed = resolve_film(&file, &ResolveOptions::new().with_take_override("b01_hook", "t2"))
            .unwrap();
        let trimmed_gfx = trimmed
            .overlays
            .iter()
            .find(|o| o.overlay_id == "ov_gfx")
            .unwrap();
        assert_eq!(trimmed_gfx.start, RationalTime::new(12, 5));
        assert_eq!(trimmed.duration, RationalTime::new(7, 1));

        // 3) Override bp_end=branch_b -> ov_tail drops out cleanly, total duration = 2+3+4 = 9s
        let branch_b = resolve_film(
            &file,
            &ResolveOptions::new().with_branch_override("bp_end", "branch_b"),
        )
        .unwrap();
        assert_eq!(branch_b.duration, RationalTime::new(9, 1));
        assert!(branch_b.overlays.iter().all(|o| o.overlay_id != "ov_tail"));

        // 4) Persistent mutations via set_active_take / set_active_branch
        file.set_active_take("b01_hook", "t2").unwrap();
        file.set_active_branch("bp_end", "branch_b").unwrap();
        let mutated = file.resolve(&ResolveOptions::default()).unwrap();
        assert_eq!(mutated.duration, RationalTime::new(8, 1));
        assert_eq!(mutated.spans[0].take_id, "t2");
        assert_eq!(mutated.branch_choices[0].branch_id, "branch_b");

        // 5) Cycle detection
        file.put_branch_point("bp_cycle", "loop", &empty_json_object())
            .unwrap();
        file.put_branch("bp_cycle", "loop", "seq_root", &empty_json_object())
            .unwrap();
        file.append_sequence_item("seq_b", SequenceItemKind::BranchPoint, "bp_cycle", None)
            .unwrap();
        let err = file.resolve(&ResolveOptions::default()).unwrap_err();
        assert!(matches!(err, CutfileError::Resolution(msg) if msg.contains("Cycle detected")));
    }

    #[test]
    fn resolve_multi_take_branch_and_word_overlay_reflow() {
        let file = Cutfile::create_in_memory(&FilmConfig {
            id: "sample_film_v1".into(),
            schema_version: CUTFILE_SCHEMA_VERSION.into(),
            root_sequence_id: "seq_main".into(),
            width: 1920,
            height: 1080,
            fps: RationalTime::new(24000, 1001),
            color_space: "rec709".into(),
            sample_rate: 48000,
            channels: 2,
            target_lufs: -14.0,
            meta: json!({ "title": "Sample Film" }),
        })
        .unwrap();

        let gfx_sha = file
            .put_blob(b"<!doctype html><html><body></body></html>", "text/html")
            .unwrap();
        file.put_asset(&Asset {
            id: "SRC_AUDIO".into(),
            kind: AssetKind::Audio,
            uri: Some("audio.wav".into()),
            proxy_uri: None,
            blob_sha256: None,
            sha256: None,
            engine: None,
            width: None,
            height: None,
            fps: None,
            sample_rate: Some(48000),
            channels: Some(1),
            color_space: None,
            duration: Some(RationalTime::new(10, 1)),
            start_tc: None,
            meta: json!({}),
        })
        .unwrap();
        file.put_asset(&Asset {
            id: "GFX_TITLE".into(),
            kind: AssetKind::Code,
            uri: None,
            proxy_uri: None,
            blob_sha256: Some(gfx_sha.clone()),
            sha256: Some(gfx_sha),
            engine: Some("html_canvas".into()),
            width: None,
            height: None,
            fps: None,
            sample_rate: None,
            channels: None,
            color_space: None,
            duration: None,
            start_tc: None,
            meta: json!({}),
        })
        .unwrap();
        file.put_event(&EventInterval {
            id: "w_001".into(),
            asset_id: "SRC_AUDIO".into(),
            kind: "word".into(),
            label: "launch".into(),
            in_time: RationalTime::new(490, 100),
            out_time: RationalTime::new(525, 100),
            meta: json!({}),
        })
        .unwrap();

        file.put_span("b01_open", "t1", &json!({})).unwrap();
        file.put_take(
            "b01_open",
            "t1",
            RationalTime::new(2, 1),
            &[NodeSpec {
                id: "n_b01_t1".into(),
                kind: NodeKind::Media,
                layer: 0,
                asset_id: Some("SRC_AUDIO".into()),
                in_time: Some(RationalTime::new(0, 1)),
                out_time: Some(RationalTime::new(2, 1)),
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: json!({}),
                inputs: vec![],
                meta: json!({}),
            }],
            &json!({}),
        )
        .unwrap();
        file.put_take(
            "b01_open",
            "t2",
            RationalTime::new(1, 1),
            &[NodeSpec {
                id: "n_b01_t2".into(),
                kind: NodeKind::Media,
                layer: 0,
                asset_id: Some("SRC_AUDIO".into()),
                in_time: Some(RationalTime::new(0, 1)),
                out_time: Some(RationalTime::new(1, 1)),
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: json!({}),
                inputs: vec![],
                meta: json!({}),
            }],
            &json!({}),
        )
        .unwrap();

        file.put_span("b02_body", "t1", &json!({})).unwrap();
        file.put_take(
            "b02_body",
            "t1",
            RationalTime::new(4, 1),
            &[NodeSpec {
                id: "n_b02_t1".into(),
                kind: NodeKind::Media,
                layer: 0,
                asset_id: Some("SRC_AUDIO".into()),
                in_time: Some(RationalTime::new(4, 1)),
                out_time: Some(RationalTime::new(8, 1)),
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: json!({}),
                inputs: vec![],
                meta: json!({}),
            }],
            &json!({}),
        )
        .unwrap();

        file.put_sequence("seq_branch_a", &json!({})).unwrap();
        file.put_span("b03_a", "t1", &json!({})).unwrap();
        file.put_take(
            "b03_a",
            "t1",
            RationalTime::new(2, 1),
            &[NodeSpec {
                id: "n_b03_a".into(),
                kind: NodeKind::Card,
                layer: 0,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: json!({ "text": "END A" }),
                inputs: vec![],
                meta: json!({}),
            }],
            &json!({}),
        )
        .unwrap();
        file.append_sequence_item("seq_branch_a", SequenceItemKind::Span, "b03_a", None)
            .unwrap();

        file.put_sequence("seq_branch_b", &json!({})).unwrap();
        file.put_span("b03_b", "t1", &json!({})).unwrap();
        file.put_take(
            "b03_b",
            "t1",
            RationalTime::new(35, 10),
            &[NodeSpec {
                id: "n_b03_b".into(),
                kind: NodeKind::Card,
                layer: 0,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: json!({ "text": "END B" }),
                inputs: vec![],
                meta: json!({}),
            }],
            &json!({}),
        )
        .unwrap();
        file.append_sequence_item("seq_branch_b", SequenceItemKind::Span, "b03_b", None)
            .unwrap();

        file.put_branch_point("seam_ending", "branch_a", &json!({}))
            .unwrap();
        file.put_branch("seam_ending", "branch_a", "seq_branch_a", &json!({}))
            .unwrap();
        file.put_branch("seam_ending", "branch_b", "seq_branch_b", &json!({}))
            .unwrap();

        file.append_sequence_item("seq_main", SequenceItemKind::Span, "b01_open", None)
            .unwrap();
        file.append_sequence_item("seq_main", SequenceItemKind::Span, "b02_body", None)
            .unwrap();
        file.append_sequence_item("seq_main", SequenceItemKind::BranchPoint, "seam_ending", None)
            .unwrap();

        file.put_overlay(&OverlaySpec {
            id: "ov_title_gfx".into(),
            layer: 10,
            start_ref_span_id: "b02_body".into(),
            start_event_id: Some("w_001".into()),
            start_edge: Some(AnchorEdge::End),
            start_offset: Some(RationalTime::new(3, 20)),
            start_fallback_offset: Some(RationalTime::new(15, 10)),
            duration: Some(RationalTime::new(2, 1)),
            end_ref_span_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: Some(RationalTime::ZERO),
            node: NodeSpec {
                id: "n_ov_title".into(),
                kind: NodeKind::Code,
                layer: 10,
                asset_id: Some("GFX_TITLE".into()),
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: json!({ "label": "LAUNCH" }),
                inputs: vec![],
                meta: json!({}),
            },
            meta: json!({}),
        })
        .unwrap();

        // Default resolution
        let default_plan = resolve_film(&file, &ResolveOptions::default()).unwrap();
        assert_eq!(default_plan.schema_version, CUTFILE_SCHEMA_VERSION);
        assert_eq!(default_plan.duration, RationalTime::new(8, 1));

        let default_gfx = default_plan
            .overlays
            .iter()
            .find(|o| o.overlay_id == "ov_title_gfx")
            .expect("expected ov_title_gfx overlay");
        assert_eq!(default_gfx.anchor_source, AnchorSource::Event);
        assert_eq!(default_gfx.start, RationalTime::new(17, 5));

        // Trimmed take reflow: b01_open=t2 shifts ov_title_gfx by -1s (17/5 -> 12/5)
        let trimmed_plan = resolve_film(
            &file,
            &ResolveOptions::new().with_take_override("b01_open", "t2"),
        )
        .unwrap();
        let trimmed_gfx = trimmed_plan
            .overlays
            .iter()
            .find(|o| o.overlay_id == "ov_title_gfx")
            .expect("expected ov_title_gfx in trimmed plan");
        assert_eq!(trimmed_gfx.anchor_source, AnchorSource::Event);
        assert_eq!(trimmed_gfx.start, RationalTime::new(12, 5));

        // Alt branch audition: seam_ending=branch_b
        let branch_b_plan = resolve_film(
            &file,
            &ResolveOptions::new().with_branch_override("seam_ending", "branch_b"),
        )
        .unwrap();
        assert_eq!(branch_b_plan.duration, RationalTime::new(19, 2));
        assert!(branch_b_plan
            .branch_choices
            .iter()
            .any(|b| b.branch_point_id == "seam_ending" && b.branch_id == "branch_b"));

        // Verify JSON serialization matches TS/Swift format (rational tuples)
        let serialized: serde_json::Value = serde_json::to_value(&default_plan).unwrap();
        assert_eq!(serialized["output"]["fps"], json!([24000, 1001]));
        assert_eq!(serialized["duration"], json!([default_plan.duration.num, default_plan.duration.den]));

        // Round-trip deserialize ResolvedPlan from JSON
        let roundtrip: ResolvedPlan = serde_json::from_value(serialized).unwrap();
        assert_eq!(roundtrip, default_plan);
    }

    #[test]
    fn event_anchor_fallback_and_header_validation() {
        let film = FilmConfig::new("fallback_film", "seq_root");
        let file = Cutfile::create_in_memory(&film).unwrap();

        let asset = Asset {
            id: "a1".into(),
            kind: AssetKind::Av,
            uri: Some("a1.mp4".into()),
            proxy_uri: None,
            blob_sha256: None,
            sha256: None,
            engine: None,
            width: None,
            height: None,
            fps: None,
            sample_rate: None,
            channels: None,
            color_space: None,
            duration: Some(RationalTime::new(10, 1)),
            start_tc: None,
            meta: empty_json_object(),
        };
        file.put_asset(&asset).unwrap();
        file.put_event(&EventInterval {
            id: "ev_late".into(),
            asset_id: "a1".into(),
            kind: "word".into(),
            label: "late".into(),
            in_time: RationalTime::new(8, 1),
            out_time: RationalTime::new(9, 1),
            meta: empty_json_object(),
        })
        .unwrap();

        file.put_span("s1", "t1", &empty_json_object()).unwrap();
        // Media slice [0s, 3s] does NOT contain ev_late [8s, 9s]
        file.put_take(
            "s1",
            "t1",
            RationalTime::new(3, 1),
            &[NodeSpec {
                id: "n1".into(),
                kind: NodeKind::Media,
                layer: 0,
                asset_id: Some("a1".into()),
                in_time: Some(RationalTime::ZERO),
                out_time: Some(RationalTime::new(3, 1)),
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: empty_json_object(),
                inputs: vec![],
                meta: empty_json_object(),
            }],
            &empty_json_object(),
        )
        .unwrap();
        file.append_sequence_item("seq_root", SequenceItemKind::Span, "s1", None)
            .unwrap();

        file.put_overlay(&OverlaySpec {
            id: "ov_fb".into(),
            layer: 10,
            start_ref_span_id: "s1".into(),
            start_event_id: Some("ev_late".into()),
            start_edge: Some(AnchorEdge::Start),
            start_offset: Some(RationalTime::ZERO),
            start_fallback_offset: Some(RationalTime::new(1, 2)),
            duration: Some(RationalTime::new(1, 1)),
            end_ref_span_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            node: NodeSpec {
                id: "n_ov_fb".into(),
                kind: NodeKind::Card,
                layer: 10,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: empty_json_object(),
                inputs: vec![],
                meta: empty_json_object(),
            },
            meta: empty_json_object(),
        })
        .unwrap();

        let plan = file.resolve(&ResolveOptions::default()).unwrap();
        assert_eq!(plan.overlays.len(), 1);
        assert_eq!(plan.overlays[0].anchor_source, AnchorSource::Fallback);
        assert_eq!(plan.overlays[0].start, RationalTime::new(1, 2));
        assert!(plan
            .warnings
            .iter()
            .any(|w| w.contains("lies outside active take")));

        // Verify header validation rejects a non-CUT1 SQLite database on disk
        let tmp_path = std::env::temp_dir().join(format!(
            "cutfile_invalid_header_{}.sqlite",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&tmp_path);
        {
            let raw_conn = rusqlite::Connection::open(&tmp_path).unwrap();
            raw_conn
                .execute_batch("PRAGMA application_id = 12345; PRAGMA user_version = 1; CREATE TABLE t(x INT);")
                .unwrap();
        }
        let err = Cutfile::open_read_only(&tmp_path).err().unwrap();
        assert!(matches!(err, CutfileError::InvalidHeader(_)));
        let _ = std::fs::remove_file(&tmp_path);
    }

    #[test]
    fn revisions_commit_mutate_checkout_roundtrip() {
        let mut film = FilmConfig::new("rev_test_film", "seq_root");
        film.meta = json!({ "version": 1 });
        let file = Cutfile::create_in_memory(&film).unwrap();

        assert!(file.list_revisions(10).unwrap().is_empty());

        let blob_hash = file.put_blob(b"hello world", "text/plain").unwrap();
        file.put_asset(&Asset {
            id: "a_main".into(),
            kind: AssetKind::Av,
            uri: Some("main.mp4".into()),
            proxy_uri: None,
            blob_sha256: Some(blob_hash.clone()),
            sha256: None,
            engine: None,
            width: Some(1920),
            height: Some(1080),
            fps: Some(RationalTime::new(24, 1)),
            sample_rate: Some(48000),
            channels: Some(2),
            color_space: Some("rec709".into()),
            duration: Some(RationalTime::new(10, 1)),
            start_tc: None,
            meta: empty_json_object(),
        })
        .unwrap();

        // Event linked to a_main (must survive checkout without FK cascade deletion!)
        file.put_event(&EventInterval {
            id: "ev_word".into(),
            asset_id: "a_main".into(),
            kind: "word".into(),
            label: "hello".into(),
            in_time: RationalTime::new(1, 1),
            out_time: RationalTime::new(3, 2),
            meta: empty_json_object(),
        })
        .unwrap();

        file.put_span("s1", "t1", &json!({ "role": "intro" }))
            .unwrap();
        file.put_take(
            "s1",
            "t1",
            RationalTime::new(4, 1),
            &[NodeSpec {
                id: "n_op".into(),
                kind: NodeKind::Op,
                layer: 0,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: Some("audio.gain".into()),
                params: json!({ "gain_db": 0.0 }),
                inputs: vec![NodeSpec {
                    id: "n_media_t1".into(),
                    kind: NodeKind::Media,
                    layer: 0,
                    asset_id: Some("a_main".into()),
                    in_time: Some(RationalTime::ZERO),
                    out_time: Some(RationalTime::new(4, 1)),
                    rate: Some(RationalTime::ONE),
                    op_name: None,
                    params: empty_json_object(),
                    inputs: vec![],
                    meta: empty_json_object(),
                }],
                meta: empty_json_object(),
            }],
            &empty_json_object(),
        )
        .unwrap();
        file.put_take(
            "s1",
            "t2",
            RationalTime::new(2, 1),
            &[NodeSpec {
                id: "n_media_t2".into(),
                kind: NodeKind::Media,
                layer: 0,
                asset_id: Some("a_main".into()),
                in_time: Some(RationalTime::new(2, 1)),
                out_time: Some(RationalTime::new(4, 1)),
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: empty_json_object(),
                inputs: vec![],
                meta: empty_json_object(),
            }],
            &empty_json_object(),
        )
        .unwrap();
        file.append_sequence_item("seq_root", SequenceItemKind::Span, "s1", None)
            .unwrap();

        file.put_overlay(&OverlaySpec {
            id: "ov1".into(),
            layer: 10,
            start_ref_span_id: "s1".into(),
            start_event_id: Some("ev_word".into()),
            start_edge: Some(AnchorEdge::Start),
            start_offset: Some(RationalTime::ZERO),
            start_fallback_offset: Some(RationalTime::ZERO),
            duration: Some(RationalTime::new(1, 1)),
            end_ref_span_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            node: NodeSpec {
                id: "n_ov1".into(),
                kind: NodeKind::Card,
                layer: 10,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: empty_json_object(),
                inputs: vec![],
                meta: empty_json_object(),
            },
            meta: empty_json_object(),
        })
        .unwrap();

        let plan_v1 = file.resolve(&ResolveOptions::default()).unwrap();
        assert_eq!(plan_v1.duration, RationalTime::new(4, 1));
        assert_eq!(plan_v1.spans[0].take_id, "t1");
        assert_eq!(plan_v1.overlays[0].anchor_source, AnchorSource::Event);

        // 1) Commit initial revision
        let rev1 = file.commit_revision("initial cut", "editor").unwrap();
        assert!(rev1.id.starts_with("rev_"));
        assert_eq!(rev1.parent_id, None);
        assert_eq!(rev1.author, "editor");
        assert_eq!(rev1.message, "initial cut");

        // Verify snapshot_json has all 11 canonical graph tables
        let raw_snapshot: String = file
            .conn()
            .query_row(
                "SELECT snapshot_json FROM revisions WHERE id = ?1",
                rusqlite::params![rev1.id],
                |row| row.get(0),
            )
            .unwrap();
        let parsed_snapshot: serde_json::Value = serde_json::from_str(&raw_snapshot).unwrap();
        for table in [
            "film",
            "assets",
            "sequences",
            "spans",
            "takes",
            "branch_points",
            "branches",
            "sequence_items",
            "nodes",
            "overlays",
            "locks",
        ] {
            assert!(
                parsed_snapshot.get(table).and_then(|v| v.as_array()).is_some(),
                "missing table '{table}' in snapshot_json"
            );
        }

        // 2) Mutate graph: switch take to t2 and add a second span s2
        file.set_active_take("s1", "t2").unwrap();
        file.put_span("s2", "t1", &empty_json_object()).unwrap();
        file.put_take("s2", "t1", RationalTime::new(3, 1), &[], &empty_json_object())
            .unwrap();
        file.append_sequence_item("seq_root", SequenceItemKind::Span, "s2", None)
            .unwrap();

        let plan_v2 = file.resolve(&ResolveOptions::default()).unwrap();
        assert_eq!(plan_v2.duration, RationalTime::new(5, 1));
        assert_eq!(plan_v2.spans.len(), 2);
        assert_eq!(plan_v2.spans[0].take_id, "t2");

        let rev2 = file.commit_revision("tighter intro + s2", "ai").unwrap();
        assert_eq!(rev2.parent_id.as_deref(), Some(rev1.id.as_str()));

        // list_revisions returns newest-first
        let history = file.list_revisions(10).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].id, rev2.id);
        assert_eq!(history[1].id, rev1.id);

        // 3) Checkout rev1 -> graph, spans, overlays, events, and blobs match v1
        let checked_out_1 = file.checkout_revision(&rev1.id).unwrap();
        assert_eq!(checked_out_1.id, rev1.id);
        assert!(file.get_event("ev_word").unwrap().is_some());
        assert!(file.get_blob(&blob_hash).unwrap().is_some());

        let restored_v1 = file.resolve(&ResolveOptions::default()).unwrap();
        assert_eq!(restored_v1, plan_v1);

        // 4) Checkout rev2 -> graph matches v2
        let checked_out_2 = file.checkout_revision(&rev2.id).unwrap();
        assert_eq!(checked_out_2.id, rev2.id);
        let restored_v2 = file.resolve(&ResolveOptions::default()).unwrap();
        assert_eq!(restored_v2, plan_v2);

        // 5) Missing revision returns NotFound
        let err = file.checkout_revision("rev_does_not_exist").unwrap_err();
        assert!(matches!(err, CutfileError::NotFound(_)));
    }
}
