//! `cutfile-core` — Universal cross-platform Rust core library for the
//! Cutfile (`.cut`) Computational Film Format (`Sequence + Stack + Switch`).

mod base64;
pub mod rational;
pub mod resolve;
pub mod store;
pub mod types;

pub use rational::RationalTime;
pub use resolve::{find_media_node_for_asset, resolve_film};
pub use store::{sha256_hex, Cutfile, SCHEMA_SQL};
pub use types::{
    empty_json_object, AnchorEdge, AnchorResolvedBy, Asset, AssetKind, BlobRecord, CutfileError,
    EventInterval, FilmConfig, LockEntry, NodeKind, NodeRow, NodeSpec, OverlayRow, OverlaySpec,
    ResolveOverrides, ResolvedNode, ResolvedOverlay, ResolvedPlan, ResolvedSegment, ResolvedSwitch,
    RevisionSummary, CUTFILE_APP_ID, CUTFILE_SCHEMA_VERSION, CUTFILE_USER_VERSION,
};

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn sample_av_asset(id: &str) -> Asset {
        Asset {
            id: id.into(),
            kind: AssetKind::Av,
            uri: Some(format!("media/{id}.mp4")),
            proxy_uri: Some(format!("media/{id}_proxy.mp4")),
            blob_sha256: None,
            sha256: Some("abc123".into()),
            engine: None,
            width: Some(1920),
            height: Some(1080),
            fps: Some(RationalTime::new(24, 1)),
            sample_rate: Some(48000),
            channels: Some(2),
            color_space: Some("rec709".into()),
            duration: Some(RationalTime::new(20, 1)),
            start_tc: Some("00:00:00:00".into()),
            meta: json!({ "reel": "A001" }),
        }
    }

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
        let ten_hours_frames = RationalTime::new(36_000 * 24_000, 24_000);
        let ntsc_offset = RationalTime::new(1001, 24000);
        let audio_tick = RationalTime::new(1, 48000);

        let t = ten_hours_frames + ntsc_offset + audio_tick;
        assert!(t > ten_hours_frames);
        assert_eq!(ten_hours_frames.to_samples(48_000), 1_728_000_000);
        assert_eq!(
            (ten_hours_frames + audio_tick).to_samples(48_000),
            1_728_000_001
        );

        let big_a = RationalTime::new(1_000_000_007, 999_999_937);
        let big_b = RationalTime::new(1_000_000_009, 999_999_929);
        assert!(big_a < big_b);
        let prod = RationalTime::new(999_999_937, 1) * big_a;
        assert_eq!(prod, RationalTime::new(1_000_000_007, 1));
    }

    #[test]
    fn rational_serde_object_and_tuple_compat() {
        let fps = RationalTime::new(24000, 1001);
        let val = serde_json::to_value(fps).unwrap();
        assert_eq!(val, json!({ "num": 24000, "den": 1001 }));

        let from_obj: RationalTime =
            serde_json::from_str(r#"{"num": 48000, "den": 2002}"#).unwrap();
        assert_eq!(from_obj, fps);

        let from_tuple: RationalTime = serde_json::from_str("[48000, 2002]").unwrap();
        assert_eq!(from_tuple, fps);

        assert!(serde_json::from_str::<RationalTime>(r#"{"num": 1, "den": 0}"#).is_err());
        assert!(serde_json::from_str::<RationalTime>("[1, 0]").is_err());
    }

    #[test]
    fn base64_roundtrip_all_bytes() {
        assert_eq!(base64::encode(b""), "");
        assert_eq!(base64::decode("").unwrap(), b"");
        assert_eq!(base64::encode(b"f"), "Zg==");
        assert_eq!(base64::encode(b"fo"), "Zm8=");
        assert_eq!(base64::encode(b"foo"), "Zm9v");
        assert_eq!(base64::encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64::decode("Zm9v\nYmFy").unwrap(), b"foobar");

        let all: Vec<u8> = (0u8..=255u8).collect();
        let encoded = base64::encode(&all);
        assert_eq!(base64::decode(&encoded).unwrap(), all);

        assert!(base64::decode("abc").is_err());
        assert!(base64::decode("ab=c").is_err());
        assert!(base64::decode("!!!!").is_err());
    }

    #[test]
    fn sequence_switch_and_word_overlay_reflow() {
        let mut film = FilmConfig::new("sample_film", "root");
        film.fps = RationalTime::new(24, 1);
        film.meta = json!({ "title": "Cutfile Test Film" });

        let file = Cutfile::create_in_memory(&film).unwrap();

        let loaded_film = file.get_film().unwrap();
        assert_eq!(loaded_film.id, "sample_film");
        assert_eq!(loaded_film.schema_version, "cutfile/v1");
        assert_eq!(loaded_film.root_node_id, "root");
        assert_eq!(loaded_film.fps, RationalTime::new(24, 1));

        let html_sha = file
            .put_blob(b"<!doctype html><script>window.renderFrame=()=>{}</script>", "text/html")
            .unwrap();
        assert_eq!(
            file.get_blob(&html_sha).unwrap().unwrap().mime,
            "text/html"
        );

        let cam = sample_av_asset("a_cam");
        file.put_asset(&cam).unwrap();
        assert_eq!(file.get_asset("a_cam").unwrap().unwrap(), cam);

        file.put_asset(&Asset {
            id: "a_gfx".into(),
            kind: AssetKind::Code,
            uri: None,
            proxy_uri: None,
            blob_sha256: Some(html_sha.clone()),
            sha256: Some(html_sha.clone()),
            engine: Some("html_canvas".into()),
            width: None,
            height: None,
            fps: None,
            sample_rate: None,
            channels: None,
            color_space: None,
            duration: None,
            start_tc: None,
            meta: empty_json_object(),
        })
        .unwrap();

        // Word event at [4.90s, 5.25s] inside a_cam
        file.put_event(&EventInterval {
            id: "w_cast".into(),
            asset_id: "a_cam".into(),
            kind: "word".into(),
            label: "cast".into(),
            in_time: RationalTime::new(49, 10),
            out_time: RationalTime::new(21, 4),
            meta: empty_json_object(),
        })
        .unwrap();

        // Build root sequence:
        //   0: switch 'opening' (v1=2s, v2=1s)
        //   1: op 'body_gain' wrapping media 'body_media' [4s..7s] (3s)
        //   2: switch 'ending' (short=2s card, full=sequence[2s media + 2s card])
        let mut sw_open = NodeSpec::new("opening", NodeKind::Switch);
        sw_open.active_option = Some("v1".into());
        sw_open.meta = json!({ "label": "Opening Hook" });
        let mut open_v1 = NodeSpec::new("open_v1", NodeKind::Media);
        open_v1.option_key = Some("v1".into());
        open_v1.asset_id = Some("a_cam".into());
        open_v1.in_time = Some(RationalTime::ZERO);
        open_v1.out_time = Some(RationalTime::new(2, 1));
        let mut open_v2 = NodeSpec::new("open_v2", NodeKind::Media);
        open_v2.option_key = Some("v2".into());
        open_v2.asset_id = Some("a_cam".into());
        open_v2.in_time = Some(RationalTime::new(1, 1));
        open_v2.out_time = Some(RationalTime::new(2, 1));
        sw_open.children = vec![open_v1, open_v2];
        file.put_node_tree(Some("root"), None, 0, &sw_open).unwrap();

        let mut body_op = NodeSpec::new("body_gain", NodeKind::Op);
        body_op.op_name = Some("audio.gain".into());
        body_op.params = json!({ "gain_db": -1.5 });
        let mut body_media = NodeSpec::new("body_media", NodeKind::Media);
        body_media.asset_id = Some("a_cam".into());
        body_media.in_time = Some(RationalTime::new(4, 1));
        body_media.out_time = Some(RationalTime::new(7, 1));
        body_op.children = vec![body_media];
        file.put_node_tree(Some("root"), None, 1, &body_op).unwrap();

        let mut sw_end = NodeSpec::new("ending", NodeKind::Switch);
        sw_end.active_option = Some("short".into());
        let mut end_short = NodeSpec::new("end_short", NodeKind::Card);
        end_short.option_key = Some("short".into());
        end_short.duration = Some(RationalTime::new(2, 1));
        end_short.params = json!({ "text": "FIN" });

        let mut end_full = NodeSpec::new("end_full", NodeKind::Sequence);
        end_full.option_key = Some("full".into());
        let mut end_full_a = NodeSpec::new("end_full_a", NodeKind::Media);
        end_full_a.asset_id = Some("a_cam".into());
        end_full_a.in_time = Some(RationalTime::new(8, 1));
        end_full_a.out_time = Some(RationalTime::new(10, 1));
        let mut end_full_b = NodeSpec::new("end_full_b", NodeKind::Card);
        end_full_b.duration = Some(RationalTime::new(2, 1));
        end_full.children = vec![end_full_a, end_full_b];

        sw_end.children = vec![end_short, end_full];
        file.put_node_tree(Some("root"), None, 2, &sw_end).unwrap();

        // Word-anchored overlay on 'body_gain' (+0.15s after w_cast.out = 5.25s -> 1.25 + 0.15 = 1.40s into body)
        let mut ov_title_sw = NodeSpec::new("title_style", NodeKind::Switch);
        ov_title_sw.active_option = Some("clean".into());
        let mut style_clean = NodeSpec::new("style_clean", NodeKind::Code);
        style_clean.option_key = Some("clean".into());
        style_clean.asset_id = Some("a_gfx".into());
        let mut style_bold = NodeSpec::new("style_bold", NodeKind::Code);
        style_bold.option_key = Some("bold".into());
        style_bold.asset_id = Some("a_gfx".into());
        ov_title_sw.children = vec![style_clean, style_bold];

        file.put_overlay(&OverlaySpec {
            id: "ov_gfx".into(),
            layer: 20,
            start_ref_node_id: "body_gain".into(),
            start_event_id: Some("w_cast".into()),
            start_edge: Some(AnchorEdge::End),
            start_offset: Some(RationalTime::new(3, 20)),
            start_fallback_offset: Some(RationalTime::new(1, 2)),
            duration: Some(RationalTime::new(2, 1)),
            end_ref_node_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            nodes: vec![ov_title_sw],
            meta: json!({ "note": "lower third" }),
        })
        .unwrap();

        // Overlay anchored only on `end_short` (drops out when ending=full!)
        let ov_short_card = NodeSpec::new("n_ov_short", NodeKind::Card);
        file.put_overlay(&OverlaySpec {
            id: "ov_short_tail".into(),
            layer: 5,
            start_ref_node_id: "end_short".into(),
            start_event_id: None,
            start_edge: Some(AnchorEdge::End),
            start_offset: Some(RationalTime::ZERO),
            start_fallback_offset: None,
            duration: Some(RationalTime::new(1, 1)),
            end_ref_node_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            nodes: vec![ov_short_card],
            meta: empty_json_object(),
        })
        .unwrap();

        // Spanning music bed from 'opening' start to 'body_gain' end via end_ref_node_id
        let ov_music_node = NodeSpec::new("n_ov_music", NodeKind::Gen);
        file.put_overlay(&OverlaySpec {
            id: "ov_music".into(),
            layer: 1,
            start_ref_node_id: "opening".into(),
            start_event_id: None,
            start_edge: Some(AnchorEdge::Start),
            start_offset: Some(RationalTime::ZERO),
            start_fallback_offset: None,
            duration: None,
            end_ref_node_id: Some("body_gain".into()),
            end_event_id: None,
            end_edge: Some(AnchorEdge::End),
            end_offset: Some(RationalTime::ZERO),
            nodes: vec![ov_music_node],
            meta: empty_json_object(),
        })
        .unwrap();

        file.put_lock(&LockEntry {
            node_id: "n_ov_music".into(),
            input_hash: "in_hash_1".into(),
            blob_sha256: Some(html_sha.clone()),
            cached_uri: None,
            sha256: html_sha,
            locked_at: String::new(),
            meta: empty_json_object(),
        })
        .unwrap();

        // 1) Default resolve: open_v1 (2s) + body (3s) + end_short (2s) = 7s; trailing ov_short_tail -> 8s
        let plan = resolve_film(&file, &ResolveOverrides::default()).unwrap();
        assert_eq!(plan.schema_version, "cutfile/v1");
        assert_eq!(plan.duration, RationalTime::new(8, 1));
        assert_eq!(plan.segments.len(), 3);
        assert_eq!(plan.segments[0].segment_id, "open_v1");
        assert_eq!(plan.segments[0].switch_id.as_deref(), Some("opening"));
        assert_eq!(plan.segments[0].option_key.as_deref(), Some("v1"));
        assert_eq!(plan.segments[1].segment_id, "body_gain");
        assert_eq!(plan.segments[1].switch_id, None);
        assert_eq!(plan.segments[2].segment_id, "end_short");
        assert_eq!(plan.segments[2].switch_id.as_deref(), Some("ending"));
        assert_eq!(plan.segments[2].option_key.as_deref(), Some("short"));

        // Active switches include opening, ending, AND title_style inside ov_gfx!
        assert_eq!(plan.switches.len(), 3);
        let sw_title = plan
            .switches
            .iter()
            .find(|s| s.switch_id == "title_style")
            .unwrap();
        assert_eq!(sw_title.active_option, "clean");
        assert_eq!(sw_title.options, vec!["clean", "bold"]);
        assert_eq!(sw_title.start, RationalTime::new(17, 5)); // 2 + 1.25 + 0.15 = 3.40 = 17/5
        assert_eq!(sw_title.end, RationalTime::new(27, 5)); // 3.40 + 2 = 5.40 = 27/5

        let ov_gfx = plan
            .overlays
            .iter()
            .find(|o| o.overlay_id == "ov_gfx")
            .unwrap();
        assert_eq!(ov_gfx.anchor_resolved_by, AnchorResolvedBy::Event);
        assert_eq!(ov_gfx.start, RationalTime::new(17, 5));
        assert_eq!(ov_gfx.nodes[0].id, "style_clean");

        let ov_music = plan
            .overlays
            .iter()
            .find(|o| o.overlay_id == "ov_music")
            .unwrap();
        assert_eq!(ov_music.start, RationalTime::ZERO);
        assert_eq!(ov_music.end, RationalTime::new(5, 1));
        assert_eq!(ov_music.anchor_resolved_by, AnchorResolvedBy::Edge);
        assert!(ov_music.nodes[0].lock.is_some());

        // 2) Override opening=v2 AND title_style=bold: shrinks by 1s -> ov_gfx reflows 17/5 -> 12/5
        let trimmed = resolve_film(
            &file,
            &ResolveOverrides::new()
                .set("opening", "v2")
                .set("title_style", "bold"),
        )
        .unwrap();
        assert_eq!(trimmed.duration, RationalTime::new(7, 1));
        let trimmed_gfx = trimmed
            .overlays
            .iter()
            .find(|o| o.overlay_id == "ov_gfx")
            .unwrap();
        assert_eq!(trimmed_gfx.start, RationalTime::new(12, 5));
        assert_eq!(trimmed_gfx.nodes[0].id, "style_bold");

        // 3) Override ending=full -> multi-segment sequence expands, ov_short_tail drops cleanly!
        let full_plan = resolve_film(
            &file,
            &ResolveOverrides::new().set("ending", "full"),
        )
        .unwrap();
        assert_eq!(full_plan.segments.len(), 4);
        assert_eq!(full_plan.segments[2].segment_id, "end_full_a");
        assert_eq!(full_plan.segments[3].segment_id, "end_full_b");
        assert_eq!(full_plan.duration, RationalTime::new(9, 1));
        assert!(full_plan
            .overlays
            .iter()
            .all(|o| o.overlay_id != "ov_short_tail"));

        // 4) Unknown override falls back cleanly with warning
        let fallback_sw = resolve_film(
            &file,
            &ResolveOverrides::new().set("opening", "nonexistent"),
        )
        .unwrap();
        assert_eq!(fallback_sw.segments[0].option_key.as_deref(), Some("v1"));
        assert!(fallback_sw
            .warnings
            .iter()
            .any(|w| w.contains("nonexistent")));

        // 5) Persistent set_active_option + error handling
        file.set_active_option("opening", "v2").unwrap();
        file.set_active_option("ending", "full").unwrap();
        let mutated = file.resolve(&ResolveOverrides::default()).unwrap();
        assert_eq!(mutated.duration, RationalTime::new(8, 1));
        assert_eq!(mutated.segments[0].option_key.as_deref(), Some("v2"));
        assert!(matches!(
            file.set_active_option("opening", "missing"),
            Err(CutfileError::NotFound(_))
        ));
        assert!(matches!(
            file.set_active_option("body_gain", "v1"),
            Err(CutfileError::NotFound(_))
        ));

        // 6) Verify exact SPEC.md JSON shape & round-trip deserialization
        let json_plan = serde_json::to_value(&plan).unwrap();
        assert_eq!(json_plan["schema_version"], "cutfile/v1");
        assert_eq!(json_plan["film_id"], "sample_film");
        assert_eq!(json_plan["fps"], json!({ "num": 24, "den": 1 }));
        assert_eq!(json_plan["width"], 1920);
        assert_eq!(json_plan["height"], 1080);
        assert_eq!(json_plan["sample_rate"], 48000);
        assert_eq!(json_plan["channels"], 2);
        assert_eq!(json_plan["target_lufs"], -14.0);
        assert_eq!(json_plan["duration"], json!({ "num": 8, "den": 1 }));
        assert_eq!(json_plan["duration_seconds"], 8.0);
        assert!(json_plan.get("output").is_none());
        assert!(json_plan.get("spans").is_none());
        assert_eq!(json_plan["overlays"][2]["anchor_resolved_by"], "event");

        let roundtrip: ResolvedPlan = serde_json::from_value(json_plan).unwrap();
        assert_eq!(roundtrip, plan);
    }

    #[test]
    fn single_beat_stack_vs_multi_segment_stack_composition() {
        let film = FilmConfig::new("stack_film", "root_stack");
        let file = Cutfile::create_in_memory(&film).unwrap();
        file.put_asset(&sample_av_asset("a_vid")).unwrap();
        file.put_asset(&sample_av_asset("a_music")).unwrap();

        // Replace root with a multi-segment stack:
        //   0: main_seq (sequence of [beat1_stack, beat2])
        //   1: film_grade (switch of [warm, cool] color.lut ops, layer=50)
        //   2: bg_music (media, layer=0 -> defaults to overlay layer 10)
        let mut root_stack = NodeSpec::new("root_stack", NodeKind::Stack);

        let mut main_seq = NodeSpec::new("main_seq", NodeKind::Sequence);

        // Beat 1 is a single-beat stack: [video (5s), beat_grade_sw (0s op), title (3s)]
        let mut beat1 = NodeSpec::new("beat1_stack", NodeKind::Stack);
        beat1.meta = json!({ "beat": 1 });
        let mut b1_vid = NodeSpec::new("b1_vid", NodeKind::Media);
        b1_vid.asset_id = Some("a_vid".into());
        b1_vid.in_time = Some(RationalTime::ZERO);
        b1_vid.out_time = Some(RationalTime::new(5, 1));
        let mut b1_grade = NodeSpec::new("b1_grade", NodeKind::Switch);
        b1_grade.active_option = Some("neutral".into());
        let mut b1_grade_neutral = NodeSpec::new("b1_grade_neutral", NodeKind::Op);
        b1_grade_neutral.option_key = Some("neutral".into());
        b1_grade_neutral.op_name = Some("color.lut".into());
        b1_grade.children = vec![b1_grade_neutral];
        let mut b1_title = NodeSpec::new("b1_title", NodeKind::Code);
        b1_title.duration = Some(RationalTime::new(3, 1));
        beat1.children = vec![b1_vid, b1_grade, b1_title];

        // Beat 2 is a retimed 2x speed clip: [0..12] / 2 = 6s
        let mut beat2 = NodeSpec::new("beat2", NodeKind::Media);
        beat2.asset_id = Some("a_vid".into());
        beat2.in_time = Some(RationalTime::ZERO);
        beat2.out_time = Some(RationalTime::new(12, 1));
        beat2.rate = Some(RationalTime::new(2, 1));

        main_seq.children = vec![beat1, beat2];

        // Film-wide grade switch (zero-duration ops -> inherits stack duration 11s!)
        let mut film_grade = NodeSpec::new("film_grade", NodeKind::Switch);
        film_grade.layer = 50;
        film_grade.active_option = Some("warm".into());
        let mut g_warm = NodeSpec::new("grade_warm", NodeKind::Op);
        g_warm.option_key = Some("warm".into());
        g_warm.op_name = Some("color.lut".into());
        g_warm.params = json!({ "lut": "warm.cube" });
        let mut g_cool = NodeSpec::new("grade_cool", NodeKind::Op);
        g_cool.option_key = Some("cool".into());
        g_cool.op_name = Some("color.lut".into());
        g_cool.params = json!({ "lut": "cool.cube" });
        film_grade.children = vec![g_warm, g_cool];

        // Full-span background music sibling (layer=0 -> promoted with layer=10)
        let mut bg_music = NodeSpec::new("bg_music", NodeKind::Media);
        bg_music.asset_id = Some("a_music".into());
        bg_music.in_time = Some(RationalTime::ZERO);
        bg_music.out_time = Some(RationalTime::new(11, 1));

        root_stack.children = vec![main_seq, film_grade, bg_music];
        file.put_node_tree(None, None, 0, &root_stack).unwrap();

        let plan = file.resolve(&ResolveOverrides::default()).unwrap();
        assert_eq!(plan.duration, RationalTime::new(11, 1));

        // 2 sequential segments: beat1_stack (single-beat stack -> 1 segment with 3 nodes!) & beat2
        assert_eq!(plan.segments.len(), 2);
        assert_eq!(plan.segments[0].segment_id, "beat1_stack");
        assert_eq!(plan.segments[0].duration, RationalTime::new(5, 1));
        assert_eq!(plan.segments[0].nodes.len(), 3);
        assert_eq!(plan.segments[0].nodes[0].id, "b1_vid");
        assert_eq!(plan.segments[0].nodes[1].id, "b1_grade_neutral");
        assert_eq!(plan.segments[0].nodes[2].id, "b1_title");

        assert_eq!(plan.segments[1].segment_id, "beat2");
        assert_eq!(plan.segments[1].start, RationalTime::new(5, 1));
        assert_eq!(plan.segments[1].duration, RationalTime::new(6, 1));

        // Sibling tracks promoted to full-span __stack_* overlays
        assert_eq!(plan.overlays.len(), 2);
        let ov_music = plan
            .overlays
            .iter()
            .find(|o| o.overlay_id == "__stack_bg_music")
            .unwrap();
        assert_eq!(ov_music.layer, 10);
        assert_eq!(ov_music.start, RationalTime::ZERO);
        assert_eq!(ov_music.end, RationalTime::new(11, 1));
        assert_eq!(ov_music.anchor_resolved_by, AnchorResolvedBy::Stack);

        let ov_grade = plan
            .overlays
            .iter()
            .find(|o| o.overlay_id == "__stack_film_grade")
            .unwrap();
        assert_eq!(ov_grade.layer, 50);
        assert_eq!(ov_grade.anchor_resolved_by, AnchorResolvedBy::Stack);
        assert_eq!(ov_grade.nodes[0].id, "grade_warm");

        // Zero-duration switches inherited parent stack bounds!
        let sw_b1 = plan
            .switches
            .iter()
            .find(|s| s.switch_id == "b1_grade")
            .unwrap();
        assert_eq!(sw_b1.start, RationalTime::ZERO);
        assert_eq!(sw_b1.end, RationalTime::new(5, 1));

        let sw_film = plan
            .switches
            .iter()
            .find(|s| s.switch_id == "film_grade")
            .unwrap();
        assert_eq!(sw_film.start, RationalTime::ZERO);
        assert_eq!(sw_film.end, RationalTime::new(11, 1));

        // Flip film_grade=cool in memory
        let cool_plan = file
            .resolve(&ResolveOverrides::new().set("film_grade", "cool"))
            .unwrap();
        let cool_ov = cool_plan
            .overlays
            .iter()
            .find(|o| o.overlay_id == "__stack_film_grade")
            .unwrap();
        assert_eq!(cool_ov.nodes[0].id, "grade_cool");
    }

    #[test]
    fn event_anchor_fallback_edge_and_cycle_guard() {
        let film = FilmConfig::new("edge_film", "root");
        let file = Cutfile::create_in_memory(&film).unwrap();
        file.put_asset(&sample_av_asset("a1")).unwrap();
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

        let mut clip = NodeSpec::new("clip1", NodeKind::Media);
        clip.asset_id = Some("a1".into());
        clip.in_time = Some(RationalTime::ZERO);
        clip.out_time = Some(RationalTime::new(3, 1));
        file.put_node_tree(Some("root"), None, 0, &clip).unwrap();

        // Overlay 1: event outside active slice WITH start_fallback_offset -> Fallback
        file.put_overlay(&OverlaySpec {
            id: "ov_fb".into(),
            layer: 10,
            start_ref_node_id: "clip1".into(),
            start_event_id: Some("ev_late".into()),
            start_edge: Some(AnchorEdge::Start),
            start_offset: Some(RationalTime::ZERO),
            start_fallback_offset: Some(RationalTime::new(1, 2)),
            duration: Some(RationalTime::new(1, 1)),
            end_ref_node_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            nodes: vec![NodeSpec::new("n_ov_fb", NodeKind::Card)],
            meta: empty_json_object(),
        })
        .unwrap();

        // Overlay 2: event outside active slice WITHOUT start_fallback_offset -> Edge
        file.put_overlay(&OverlaySpec {
            id: "ov_edge_fb".into(),
            layer: 11,
            start_ref_node_id: "clip1".into(),
            start_event_id: Some("ev_late".into()),
            start_edge: Some(AnchorEdge::End),
            start_offset: Some(RationalTime::new(-1, 1)),
            start_fallback_offset: None,
            duration: Some(RationalTime::new(1, 1)),
            end_ref_node_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            nodes: vec![NodeSpec::new("n_ov_edge", NodeKind::Card)],
            meta: empty_json_object(),
        })
        .unwrap();

        let plan = file.resolve(&ResolveOverrides::default()).unwrap();
        assert_eq!(plan.overlays.len(), 2);
        assert_eq!(plan.overlays[0].anchor_resolved_by, AnchorResolvedBy::Fallback);
        assert_eq!(plan.overlays[0].start, RationalTime::new(1, 2));
        assert_eq!(plan.overlays[1].anchor_resolved_by, AnchorResolvedBy::Edge);
        assert_eq!(plan.overlays[1].start, RationalTime::new(2, 1));
        assert!(plan.warnings.len() >= 2);

        // Cycle guard: create a parent_id cycle (root -> seq_a -> root) directly via SQL
        let mut seq_a = NodeRow::new("seq_a", NodeKind::Sequence);
        seq_a.parent_id = Some("root".into());
        seq_a.ord = 1;
        file.put_node(&seq_a).unwrap();
        file.conn()
            .execute(
                "UPDATE nodes SET parent_id = 'seq_a' WHERE id = 'root'",
                [],
            )
            .unwrap();
        let cyclic_plan = file.resolve(&ResolveOverrides::default()).unwrap();
        assert!(cyclic_plan
            .warnings
            .iter()
            .any(|w| w.contains("Cycle detected")));

        // Verify header validation rejects non-CUT1 and wrong user_version databases
        for bad_ver in [0, 2, 3, 99] {
            let tmp_bad = std::env::temp_dir().join(format!(
                "cutfile_invalid_header_{}_{}.sqlite",
                bad_ver,
                std::process::id()
            ));
            let _ = std::fs::remove_file(&tmp_bad);
            {
                let raw = rusqlite::Connection::open(&tmp_bad).unwrap();
                raw.execute_batch(&format!(
                    "PRAGMA application_id = 1129665585; PRAGMA user_version = {bad_ver}; CREATE TABLE t(x INT);"
                ))
                .unwrap();
            }
            let err = Cutfile::open_read_only(&tmp_bad).err().unwrap();
            assert!(
                matches!(err, CutfileError::InvalidHeader(msg) if msg.contains(&format!("version {bad_ver}")))
            );
            let _ = std::fs::remove_file(&tmp_bad);
        }
    }

    #[test]
    fn revisions_undo_and_lossless_dump_load_roundtrip() {
        let mut film = FilmConfig::new("rev_film", "root");
        film.fps = RationalTime::new(24, 1);
        film.meta = json!({ "version": 1 });
        let file = Cutfile::create_in_memory(&film).unwrap();

        assert!(file.list_revisions(10).unwrap().is_empty());

        let blob_bytes = b"\x00\x01\x02hello binary blob\xff";
        let blob_hash = file
            .put_blob(blob_bytes, "application/octet-stream")
            .unwrap();
        let mut asset = sample_av_asset("a_main");
        asset.blob_sha256 = Some(blob_hash.clone());
        file.put_asset(&asset).unwrap();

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

        let mut sw = NodeSpec::new("intro_sw", NodeKind::Switch);
        sw.active_option = Some("v1".into());
        let mut v1 = NodeSpec::new("intro_v1", NodeKind::Media);
        v1.option_key = Some("v1".into());
        v1.asset_id = Some("a_main".into());
        v1.in_time = Some(RationalTime::ZERO);
        v1.out_time = Some(RationalTime::new(4, 1));
        let mut v2 = NodeSpec::new("intro_v2", NodeKind::Media);
        v2.option_key = Some("v2".into());
        v2.asset_id = Some("a_main".into());
        v2.in_time = Some(RationalTime::new(2, 1));
        v2.out_time = Some(RationalTime::new(4, 1));
        sw.children = vec![v1, v2];
        file.put_node_tree(Some("root"), None, 0, &sw).unwrap();

        file.put_overlay(&OverlaySpec {
            id: "ov1".into(),
            layer: 10,
            start_ref_node_id: "intro_sw".into(),
            start_event_id: Some("ev_word".into()),
            start_edge: Some(AnchorEdge::Start),
            start_offset: Some(RationalTime::ZERO),
            start_fallback_offset: Some(RationalTime::ZERO),
            duration: Some(RationalTime::new(1, 1)),
            end_ref_node_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            nodes: vec![NodeSpec::new("n_ov1", NodeKind::Card)],
            meta: empty_json_object(),
        })
        .unwrap();

        let plan_r1 = file.resolve(&ResolveOverrides::default()).unwrap();
        assert_eq!(plan_r1.duration, RationalTime::new(4, 1));
        assert_eq!(plan_r1.overlays[0].anchor_resolved_by, AnchorResolvedBy::Event);

        // 1) Commit rev1 and verify snapshot_json format
        let rev1 = file.commit_revision("initial cut", "editor").unwrap();
        assert!(rev1.id.starts_with("rev_"));
        assert_eq!(rev1.parent_id, None);

        let raw_snap: String = file
            .conn()
            .query_row(
                "SELECT snapshot_json FROM revisions WHERE id = ?1",
                rusqlite::params![rev1.id],
                |r| r.get(0),
            )
            .unwrap();
        let snap: serde_json::Value = serde_json::from_str(&raw_snap).unwrap();
        assert_eq!(snap["schema_version"], "cutfile/v1");
        assert!(snap["film"].is_object());
        for tbl in ["assets", "events", "nodes", "overlays", "locks"] {
            assert!(snap[tbl].is_array(), "missing '{tbl}' in snapshot_json");
        }

        // 2) Mutate: switch to v2 + add second beat + commit rev2
        file.set_active_option("intro_sw", "v2").unwrap();
        let mut beat2 = NodeSpec::new("beat2", NodeKind::Card);
        beat2.duration = Some(RationalTime::new(3, 1));
        file.put_node_tree(Some("root"), None, 1, &beat2).unwrap();

        let plan_r2 = file.resolve(&ResolveOverrides::default()).unwrap();
        assert_eq!(plan_r2.duration, RationalTime::new(5, 1));
        assert_eq!(plan_r2.segments.len(), 2);

        let rev2 = file.commit_revision("tight intro + beat2", "ai").unwrap();
        assert_eq!(rev2.parent_id.as_deref(), Some(rev1.id.as_str()));

        // 3) Lossless dump -> load into new Cutfile, verify exact parity + binary blob + undo!
        let dump = file.dump_json().unwrap();
        assert_eq!(dump["schema_version"], "cutfile/v1");
        assert!(dump["film"].is_object());
        assert_eq!(dump["blobs"].as_array().unwrap().len(), 1);
        assert_eq!(dump["revisions"].as_array().unwrap().len(), 2);

        let restored = Cutfile::load_json_in_memory(&dump).unwrap();
        assert_eq!(
            restored.get_blob(&blob_hash).unwrap().unwrap().data,
            blob_bytes
        );
        assert_eq!(
            restored.resolve(&ResolveOverrides::default()).unwrap(),
            plan_r2
        );
        assert_eq!(
            restored.get_head_revision_id().unwrap().as_deref(),
            Some(rev2.id.as_str())
        );

        // Undo on restored file steps back to rev1 cleanly!
        let undone = restored.undo_revision().unwrap().unwrap();
        assert_eq!(undone.id, rev1.id);
        assert!(restored.get_event("ev_word").unwrap().is_some());
        assert_eq!(
            restored.resolve(&ResolveOverrides::default()).unwrap(),
            plan_r1
        );
        // Second undo returns None at root revision
        assert!(restored.undo_revision().unwrap().is_none());

        // Checkout by prefix works
        let checked = restored.checkout_revision(&rev2.id[..8]).unwrap();
        assert_eq!(checked.id, rev2.id);
        assert_eq!(
            restored.resolve(&ResolveOverrides::default()).unwrap(),
            plan_r2
        );

        // 4) Disk persistence round-trip: load_json to disk -> open_read_only -> open_read_write
        let tmp_cut = std::env::temp_dir().join(format!(
            "cutfile_disk_roundtrip_{}.cut",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&tmp_cut);
        {
            let on_disk = Cutfile::load_json(&tmp_cut, &dump).unwrap();
            assert_eq!(
                on_disk.resolve(&ResolveOverrides::default()).unwrap(),
                plan_r2
            );
        }
        {
            let ro = Cutfile::open_read_only(&tmp_cut).unwrap();
            assert_eq!(ro.get_film().unwrap().schema_version, "cutfile/v1");
            assert_eq!(ro.resolve(&ResolveOverrides::default()).unwrap(), plan_r2);
        }
        {
            let rw = Cutfile::open_read_write(&tmp_cut).unwrap();
            rw.set_active_option("intro_sw", "v1").unwrap();
            assert_eq!(
                rw.resolve(&ResolveOverrides::default()).unwrap().duration,
                RationalTime::new(7, 1)
            );
        }
        let _ = std::fs::remove_file(&tmp_cut);
    }

    #[test]
    fn root_switch_and_retimed_event_anchor() {
        let film = FilmConfig::new("root_sw_film", "version_switch");
        let file = Cutfile::create_in_memory(&film).unwrap();
        file.put_asset(&sample_av_asset("a_cam")).unwrap();
        file.put_event(&EventInterval {
            id: "w_fast".into(),
            asset_id: "a_cam".into(),
            kind: "word".into(),
            label: "fast".into(),
            in_time: RationalTime::new(5, 1),
            out_time: RationalTime::new(6, 1),
            meta: empty_json_object(),
        })
        .unwrap();

        // Upsert root node from default 'sequence' to 'switch'
        let mut root_sw = NodeSpec::new("version_switch", NodeKind::Switch);
        root_sw.active_option = Some("full".into());

        let mut opt_full = NodeSpec::new("seq_full", NodeKind::Sequence);
        opt_full.option_key = Some("full".into());
        let mut full_intro = NodeSpec::new("full_intro", NodeKind::Card);
        full_intro.duration = Some(RationalTime::new(5, 1));
        // Retimed 2x speed clip: [4..8] / 2 = 2s, starting at t=5s
        let mut full_clip = NodeSpec::new("full_clip", NodeKind::Media);
        full_clip.asset_id = Some("a_cam".into());
        full_clip.in_time = Some(RationalTime::new(4, 1));
        full_clip.out_time = Some(RationalTime::new(8, 1));
        full_clip.rate = Some(RationalTime::new(2, 1));
        opt_full.children = vec![full_intro, full_clip];

        let mut opt_teaser = NodeSpec::new("teaser_card", NodeKind::Card);
        opt_teaser.option_key = Some("teaser".into());
        opt_teaser.duration = Some(RationalTime::new(3, 1));

        root_sw.children = vec![opt_full, opt_teaser];
        file.put_node_tree(None, None, 0, &root_sw).unwrap();

        // Anchor to w_fast [5..6] inside 2x-speed full_clip [4..8] starting at 5s:
        // local_offset = (5 - 4) / 2 = 1/2 -> start = 5 + 1/2 = 11/2 (5.5s)
        file.put_overlay(&OverlaySpec {
            id: "ov_retimed".into(),
            layer: 15,
            start_ref_node_id: "seq_full".into(),
            start_event_id: Some("w_fast".into()),
            start_edge: Some(AnchorEdge::Start),
            start_offset: Some(RationalTime::ZERO),
            start_fallback_offset: None,
            duration: Some(RationalTime::new(1, 1)),
            end_ref_node_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            nodes: vec![NodeSpec::new("n_ov_retimed", NodeKind::Code)],
            meta: empty_json_object(),
        })
        .unwrap();

        let full_plan = file.resolve(&ResolveOverrides::default()).unwrap();
        assert_eq!(full_plan.duration, RationalTime::new(7, 1));
        assert_eq!(full_plan.segments.len(), 2);
        assert_eq!(full_plan.switches.len(), 1);
        assert_eq!(full_plan.switches[0].switch_id, "version_switch");
        assert_eq!(full_plan.switches[0].active_option, "full");
        assert_eq!(full_plan.switches[0].end, RationalTime::new(7, 1));
        assert_eq!(full_plan.overlays.len(), 1);
        assert_eq!(
            full_plan.overlays[0].anchor_resolved_by,
            AnchorResolvedBy::Event
        );
        assert_eq!(full_plan.overlays[0].start, RationalTime::new(11, 2));

        let teaser_plan = file
            .resolve(&ResolveOverrides::new().set("version_switch", "teaser"))
            .unwrap();
        assert_eq!(teaser_plan.duration, RationalTime::new(3, 1));
        assert_eq!(teaser_plan.segments.len(), 1);
        assert_eq!(
            teaser_plan.segments[0].switch_id.as_deref(),
            Some("version_switch")
        );
        assert_eq!(teaser_plan.segments[0].option_key.as_deref(), Some("teaser"));
        assert!(teaser_plan.overlays.is_empty());
    }
}
