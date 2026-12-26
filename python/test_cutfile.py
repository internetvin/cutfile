#!/usr/bin/env python3
"""Comprehensive unit tests for the zero-dependency Python 3 Cutfile (.cut) SDK."""

from __future__ import annotations

from fractions import Fraction
import json
from pathlib import Path
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import unittest

THIS_DIR = Path(__file__).resolve().parent
if __package__:
    from . import cutfile as cf
else:
    if str(THIS_DIR) not in sys.path:
        sys.path.insert(0, str(THIS_DIR))
    import cutfile as cf

CUTFILE_APP_ID = cf.CUTFILE_APP_ID
CUTFILE_USER_VERSION = cf.CUTFILE_USER_VERSION
CUTFILE_SCHEMA_VERSION = cf.CUTFILE_SCHEMA_VERSION
Asset = cf.Asset
EventInterval = cf.EventInterval
LockEntry = cf.LockEntry
NodeSpec = cf.NodeSpec
OverlaySpec = cf.OverlaySpec
RationalTime = cf.RationalTime
Cutfile = cf.Cutfile
resolve_film = cf.resolve_film
dump_json = cf.dump_json
load_json = cf.load_json
sha256_hex = cf.sha256_hex

REPO_CUTFILE_DIR = THIS_DIR.parent
SCHEMA_SQL_PATH = REPO_CUTFILE_DIR / "schema.sql"


class TestRationalTime(unittest.TestCase):
    def test_canonical_reduction_and_properties(self) -> None:
        r = RationalTime(6, 4)
        self.assertEqual(r.num, 3)
        self.assertEqual(r.den, 2)
        self.assertEqual(r.to_tuple(), (3, 2))
        self.assertEqual(r.to_list(), [3, 2])
        self.assertEqual(r.to_dict(), {"num": 3, "den": 2})
        self.assertEqual(r.to_seconds(), 1.5)
        self.assertEqual(str(r), "3/2")
        self.assertEqual(r.fraction, Fraction(3, 2))

        neg = RationalTime(4, -6)
        self.assertEqual(neg.num, -2)
        self.assertEqual(neg.den, 3)

        zero = RationalTime(0, 48000)
        self.assertEqual(zero.to_tuple(), (0, 1))
        self.assertEqual(zero, RationalTime.ZERO)

        with self.assertRaises(ZeroDivisionError):
            RationalTime(1, 0)

    def test_arithmetic_and_comparisons(self) -> None:
        a = RationalTime(17, 5)
        b = RationalTime(1, 1)
        self.assertEqual(a - b, RationalTime(12, 5))
        self.assertEqual(RationalTime(1, 3) + RationalTime(1, 6), RationalTime(1, 2))
        self.assertEqual(RationalTime(3, 4) * RationalTime(2, 3), RationalTime(1, 2))
        self.assertEqual(RationalTime(3, 4) / RationalTime(3, 2), RationalTime(1, 2))
        self.assertTrue(RationalTime(12, 5) < RationalTime(17, 5))
        self.assertEqual(RationalTime(12, 5).max(RationalTime(17, 5)), RationalTime(17, 5))
        self.assertEqual(RationalTime(12, 5).min(RationalTime(17, 5)), RationalTime(12, 5))

        with self.assertRaises(ZeroDivisionError):
            _ = RationalTime(1, 1) / RationalTime.ZERO

    def test_samples_and_frames_rounding(self) -> None:
        # Exact 48 kHz sample math
        self.assertEqual(RationalTime(17, 5).to_samples(48000), 163200)
        self.assertEqual(RationalTime(60109440, 48000).to_samples(48000), 60109440)
        # Half-away-from-zero tie breaking
        self.assertEqual(RationalTime(1, 2).to_samples(1), 1)
        self.assertEqual(RationalTime(3, 2).to_samples(1), 2)
        self.assertEqual(RationalTime(-1, 2).to_samples(1), -1)
        self.assertEqual(RationalTime(-3, 2).to_samples(1), -2)
        self.assertEqual(RationalTime(-1, 4).to_samples(1), 0)

        # Exact frame math at 23.976 fps (24000/1001) and 24 fps
        fps_ntsc = RationalTime(24000, 1001)
        self.assertEqual(RationalTime(1001, 24000).to_frames(fps_ntsc), 1)
        self.assertEqual(RationalTime(1001, 1000).to_frames(fps_ntsc), 24)
        self.assertEqual(RationalTime(1, 2).to_frames((24, 1)), 12)
        self.assertEqual(RationalTime(-1, 2).to_frames((1, 1)), -1)

    def test_from_seconds_and_coercion(self) -> None:
        self.assertEqual(RationalTime.from_seconds(0.15, 48000), RationalTime(3, 20))
        self.assertEqual(RationalTime.from_value([24000, 1001]), RationalTime(24000, 1001))
        self.assertEqual(RationalTime.from_value({"num": 3, "den": 20}), RationalTime(3, 20))
        self.assertEqual(RationalTime.from_value(Fraction(5, 2)), RationalTime(5, 2))
        self.assertEqual(RationalTime.from_value(7), RationalTime(7, 1))


class TestCutfileStore(unittest.TestCase):
    def test_embedded_schema_matches_repo_schema_sql(self) -> None:
        if SCHEMA_SQL_PATH.exists():
            self.assertEqual(cf.SCHEMA_SQL.strip(), SCHEMA_SQL_PATH.read_text("utf-8").strip())

    def test_create_header_tables_and_open_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cut_path = Path(tmpdir) / "test.cut"
            with Cutfile.create(
                cut_path,
                film_id="test_film",
                root_node_id="root_seq",
                width=1920,
                height=1080,
                fps=(24000, 1001),
                meta={"director": "test"},
            ) as f:
                film = f.get_film()
                self.assertEqual(film.id, "test_film")
                self.assertEqual(film.schema_version, "cutfile/v1")
                self.assertEqual(film.root_node_id, "root_seq")
                self.assertEqual(film.fps, RationalTime(24000, 1001))
                self.assertEqual(film.meta, {"director": "test"})

                # Verify exact 8 canonical tables
                tables = {
                    str(r["name"])
                    for r in f.conn.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
                    ).fetchall()
                }
                self.assertEqual(
                    tables,
                    {"film", "blobs", "assets", "events", "nodes", "overlays", "locks", "revisions"},
                )

            # Verify raw SQLite binary header bytes
            header = cut_path.read_bytes()[:72]
            self.assertEqual(header[0:16], b"SQLite format 3\x00")
            user_version = struct.unpack(">I", header[60:64])[0]
            app_id = struct.unpack(">I", header[68:72])[0]
            self.assertEqual(user_version, 1)
            self.assertEqual(app_id, CUTFILE_APP_ID)
            self.assertEqual(header[68:72], b"CUT1")

            # Read-only open enforces immutability
            with Cutfile.open(cut_path, read_only=True) as f_ro:
                self.assertEqual(f_ro.get_film().id, "test_film")
                with self.assertRaises(sqlite3.OperationalError):
                    f_ro.put_node(NodeSpec(id="fail_node", kind="card", duration=(1, 1)), parent_id="root_seq")

            # Non-CUT1 SQLite database must be rejected
            bad_db = Path(tmpdir) / "not_cutfile.sqlite"
            conn = sqlite3.connect(bad_db)
            conn.execute("CREATE TABLE dummy (x INT)")
            conn.commit()
            conn.close()
            with self.assertRaisesRegex(ValueError, "application_id"):
                Cutfile.open(bad_db, read_only=True)

            # Wrong user_version values must be rejected
            for bad_ver in (0, 2, 3, 99):
                bad_ver_db = Path(tmpdir) / f"wrong_ver_{bad_ver}.cut"
                shutil.copyfile(cut_path, bad_ver_db)
                conn = sqlite3.connect(bad_ver_db)
                conn.execute(f"PRAGMA user_version = {bad_ver};")
                conn.commit()
                conn.close()
                with self.assertRaisesRegex(ValueError, "user_version"):
                    Cutfile.open(bad_ver_db, read_only=True)

    def test_crud_blobs_assets_events_nodes_locks_and_blender(self) -> None:
        with Cutfile.create(":memory:", film_id="crud_v2") as f:
            # Blobs (content-addressed deduplication)
            h1 = f.put_blob("<html>canvas</html>", "text/html")
            h2 = f.put_blob(b"<html>canvas</html>", "text/html")
            self.assertEqual(h1, h2)
            self.assertEqual(h1, sha256_hex("<html>canvas</html>"))
            blob = f.get_blob(h1)
            self.assertIsNotNone(blob)
            assert blob is not None
            self.assertEqual(blob.data, b"<html>canvas</html>")
            self.assertIsNone(f.get_blob("nonexistent"))

            # Assets
            f.put_asset(
                Asset(
                    id="A_AUDIO",
                    kind="audio",
                    uri="media/interview.wav",
                    sample_rate=48000,
                    channels=2,
                    duration=RationalTime(60, 1),
                    meta={"mic": "lav"},
                )
            )
            f.put_asset("A_GFX", "code", blob_sha256=h1, engine="html_canvas")
            asset = f.get_asset("A_AUDIO")
            self.assertIsNotNone(asset)
            assert asset is not None
            self.assertEqual(asset.duration, RationalTime(60, 1))
            self.assertEqual(asset.meta, {"mic": "lav"})

            # Events & find_events
            f.put_event("w_1", "A_AUDIO", "word", "hello", (1, 2), (1, 1))
            f.put_event(EventInterval("w_2", "A_AUDIO", "word", "world", RationalTime(3, 2), RationalTime(2, 1)))
            f.put_event("b_1", "A_AUDIO", "beat", "downbeat", (1, 1), (11, 10))
            self.assertEqual([e.id for e in f.find_events(asset_id="A_AUDIO", kind="word")], ["w_1", "w_2"])
            self.assertEqual(
                [e.id for e in f.find_events(asset_id="A_AUDIO", start_time=(9, 10), end_time=(11, 10))],
                ["w_1", "b_1"],
            )
            self.assertEqual([e.id for e in f.find_events(label_contains="WOR")], ["w_2"])

            # Switch + Options + Locks
            f.put_switch(
                "sw_hook",
                active_option="v1",
                parent_id="root",
                options={
                    "v1": NodeSpec(id="n_gen", kind="gen", duration=(4, 1), params={"seed": 1}),
                    "v2": NodeSpec(id="n_card", kind="card", duration=(2, 1), params={"title": "Alt"}),
                },
            )
            f.put_lock(LockEntry(node_id="n_gen", input_hash="ih_1", sha256="out_1", cached_uri="cache/1.mp4"))
            f.put_lock("n_gen", "ih_2", "out_2", cached_uri="cache/2.mp4")

            latest = f.get_latest_lock("n_gen")
            self.assertIsNotNone(latest)
            assert latest is not None
            self.assertEqual(latest.input_hash, "ih_2")
            self.assertEqual(latest.cached_uri, "cache/2.mp4")

            plan_v1 = resolve_film(f)
            self.assertEqual(plan_v1["duration"], {"num": 4, "den": 1})
            self.assertEqual(plan_v1["segments"][0]["nodes"][0]["lock"]["input_hash"], "ih_2")

            f.set_active_option("sw_hook", "v2")
            plan_v2 = resolve_film(f)
            self.assertEqual(plan_v2["duration"], {"num": 2, "den": 1})

            with self.assertRaises(ValueError):
                f.set_active_option("sw_hook", "v_missing")

            # Blender recipe embed & extract
            script = "import bpy\n\ndef build_scene(ctx):\n    pass\n"
            sha = f.embed_blender_recipe(
                "SCENE_3D_LOGO",
                script=script,
                name="3D Logo Spin",
                blender_version="4.2",
                render_engine="CYCLES",
                samples=48,
                transparent=True,
            )
            extracted = f.extract_blender_recipe("SCENE_3D_LOGO")
            self.assertEqual(extracted["script"], script)
            self.assertEqual(extracted["name"], "3D Logo Spin")
            self.assertEqual(extracted["blender_version"], "4.2")
            self.assertEqual(extracted["render_engine"], "CYCLES")
            self.assertEqual(extracted["samples"], 48)
            self.assertTrue(extracted["transparent"])
            self.assertEqual(extracted["asset"].blob_sha256, sha)

    def test_unique_switch_option_key_constraint(self) -> None:
        with Cutfile.create(":memory:", film_id="unique_opt_v2") as f:
            # Multiple siblings with option_key = NULL under the same parent must succeed
            f.put_node(NodeSpec(id="seq_a", kind="card", duration=(1, 1)), parent_id="root", ord=0)
            f.put_node(NodeSpec(id="seq_b", kind="card", duration=(1, 1)), parent_id="root", ord=1)

            # Two switches under root
            f.put_node(NodeSpec(id="sw_1", kind="switch", active_option="v1"), parent_id="root", ord=2)
            f.put_node(NodeSpec(id="sw_2", kind="switch", active_option="v1"), parent_id="root", ord=3)

            # First option 'v1' under sw_1 succeeds
            f.put_node(
                NodeSpec(id="sw_1_v1", kind="card", option_key="v1", duration=(2, 1)),
                parent_id="sw_1",
                ord=0,
            )

            # Same option_key 'v1' under a different switch sw_2 must succeed
            f.put_node(
                NodeSpec(id="sw_2_v1", kind="card", option_key="v1", duration=(2, 1)),
                parent_id="sw_2",
                ord=0,
            )

            # Second distinct child under sw_1 with the same option_key 'v1' must raise IntegrityError (UNIQUE)
            with self.assertRaisesRegex(sqlite3.IntegrityError, "UNIQUE constraint failed"):
                f.conn.execute(
                    "INSERT INTO nodes (id, parent_id, ord, kind, option_key, duration_num, duration_den) "
                    "VALUES ('sw_1_v1_dup', 'sw_1', 1, 'card', 'v1', 2, 1)"
                )


class TestSequenceStackSwitchResolver(unittest.TestCase):
    def test_layer_switch_with_zero_shift(self) -> None:
        """A color LUT switch inside a single-beat stack swaps the active op with 0s shift downstream."""
        with Cutfile.create(":memory:", film_id="layer_switch_demo", fps=(24, 1)) as f:
            f.put_asset("CLIP_A", "av", uri="media/a.mp4", duration=(20, 1))
            f.put_asset("LUT_WARM", "lut", uri="luts/warm.cube")
            f.put_asset("LUT_COOL", "lut", uri="luts/cool.cube")

            f.put_node(
                NodeSpec(id="opening", kind="media", asset_id="CLIP_A", in_time=(0, 1), out_time=(5, 1)),
                parent_id="root",
            )
            f.put_stack(
                "beat_graded",
                parent_id="root",
                meta={"role": "hero"},
                children=[
                    NodeSpec(id="hero_vid", kind="media", asset_id="CLIP_A", in_time=(5, 1), out_time=(8, 1)),
                    NodeSpec(
                        id="sw_look",
                        kind="switch",
                        active_option="warm",
                        layer=5,
                        meta={"label": "Beat Look"},
                        children=[
                            NodeSpec(
                                id="op_warm",
                                kind="op",
                                option_key="warm",
                                op_name="color.lut",
                                asset_id="LUT_WARM",
                                params={"intensity": 0.8},
                            ),
                            NodeSpec(
                                id="op_cool",
                                kind="op",
                                option_key="cool",
                                op_name="color.lut",
                                asset_id="LUT_COOL",
                                params={"intensity": 0.9},
                            ),
                        ],
                    ),
                ],
            )
            f.put_node(
                NodeSpec(id="closing", kind="card", duration=(4, 1), params={"text": "FIN"}),
                parent_id="root",
            )

            p_warm = resolve_film(f)
            self.assertEqual(p_warm["schema_version"], "cutfile/v1")
            self.assertEqual(p_warm["duration"], {"num": 12, "den": 1})
            self.assertEqual(p_warm["duration_seconds"], 12.0)
            self.assertEqual(p_warm["warnings"], [])
            self.assertEqual(len(p_warm["segments"]), 3)

            # beat_graded emits a single combined segment [5, 8]
            seg_hero = p_warm["segments"][1]
            self.assertEqual(seg_hero["segment_id"], "beat_graded")
            self.assertEqual(seg_hero["start"], {"num": 5, "den": 1})
            self.assertEqual(seg_hero["end"], {"num": 8, "den": 1})
            self.assertEqual(seg_hero["duration"], {"num": 3, "den": 1})
            self.assertEqual([n["id"] for n in seg_hero["nodes"]], ["hero_vid", "op_warm"])

            # sw_look inherits the parent stack's [5, 8] span
            self.assertEqual(len(p_warm["switches"]), 1)
            self.assertEqual(p_warm["switches"][0]["switch_id"], "sw_look")
            self.assertEqual(p_warm["switches"][0]["active_option"], "warm")
            self.assertEqual(p_warm["switches"][0]["default_option"], "warm")
            self.assertEqual(p_warm["switches"][0]["options"], ["warm", "cool"])
            self.assertEqual(p_warm["switches"][0]["start"], {"num": 5, "den": 1})
            self.assertEqual(p_warm["switches"][0]["end"], {"num": 8, "den": 1})

            # Flip sw_look=cool -> 0s shift on closing, op_cool replaces op_warm
            p_cool = resolve_film(f, {"sw_look": "cool"})
            self.assertEqual(p_cool["duration"], {"num": 12, "den": 1})
            self.assertEqual(p_cool["segments"][2]["start"], {"num": 8, "den": 1})
            self.assertEqual(p_cool["segments"][2]["end"], {"num": 12, "den": 1})
            self.assertEqual([n["id"] for n in p_cool["segments"][1]["nodes"]], ["hero_vid", "op_cool"])
            self.assertEqual(p_cool["switches"][0]["active_option"], "cool")

    def test_single_beat_clip_switch_shifts_downstream_and_word_locked_overlay(self) -> None:
        """Switching a beat's duration reflows downstream beats AND exact rational word-locked overlays."""
        with Cutfile.create(":memory:", film_id="reflow_demo", fps=(24000, 1001)) as f:
            gfx_sha = f.put_blob("<!doctype html><html><body></body></html>", "text/html; charset=utf-8")
            f.put_asset("SRC_AV", "av", uri="media/interview.mp4", duration=(20, 1))
            f.put_asset("GFX_TITLE", "code", engine="html_canvas", blob_sha256=gfx_sha)
            # Word 'launch' at source [5, 6] on SRC_AV
            f.put_event("w_launch", "SRC_AV", "word", "launch", (5, 1), (6, 1))
            # Event outside body's [4, 8] slice
            f.put_event("w_outside", "SRC_AV", "word", "later", (15, 1), (16, 1))

            # Beat 1: switch between v1 (5s) and v2 (2s)
            f.put_switch(
                "b01_open",
                active_option="v1",
                parent_id="root",
                options={
                    "v1": NodeSpec(id="open_v1", kind="media", asset_id="SRC_AV", in_time=(0, 1), out_time=(5, 1)),
                    "v2": NodeSpec(id="open_v2", kind="media", asset_id="SRC_AV", in_time=(0, 1), out_time=(2, 1)),
                },
            )
            # Beat 2: wrapping audio.fade op over 2x retimed media [4, 8] -> 2s timeline duration
            f.put_node(
                NodeSpec(
                    id="b02_body",
                    kind="op",
                    op_name="audio.fade",
                    params={"in": 0.05, "out": 0.05},
                    children=[
                        NodeSpec(
                            id="b02_media",
                            kind="media",
                            asset_id="SRC_AV",
                            in_time=(4, 1),
                            out_time=(8, 1),
                            rate=(2, 1),
                        )
                    ],
                ),
                parent_id="root",
            )
            # Beat 3: closing card (3s)
            f.put_node(
                NodeSpec(id="b03_close", kind="card", duration=(3, 1)),
                parent_id="root",
            )

            # Overlay 1: word-locked to w_launch on b02_body (2x rate) with +1/10s offset and an internal switch!
            # Under v1: b02_body starts at 5. localOffset = (5 - 4) / 2 = 1/2. start = 5 + 1/2 + 1/10 = 28/5 (5.6s)
            # Under v2: b02_body starts at 2. localOffset = 1/2. start = 2 + 1/2 + 1/10 = 13/5 (2.6s)
            f.put_overlay(
                OverlaySpec(
                    id="ov_title",
                    layer=10,
                    start_ref_node_id="b02_body",
                    start_event_id="w_launch",
                    start_edge="start",
                    start_offset=RationalTime(1, 10),
                    start_fallback_offset=RationalTime(1, 2),
                    duration=RationalTime(2, 1),
                    node=NodeSpec(
                        id="sw_title_style",
                        kind="switch",
                        active_option="bold",
                        children=[
                            NodeSpec(id="gfx_bold", kind="code", option_key="bold", asset_id="GFX_TITLE", params={"weight": 900}),
                            NodeSpec(id="gfx_thin", kind="code", option_key="thin", asset_id="GFX_TITLE", params={"weight": 300}),
                        ],
                    ),
                )
            )
            # Overlay 2: out-of-range event WITH fallback -> anchor_resolved_by == "fallback" + warning
            f.put_overlay(
                "ov_fallback",
                layer=20,
                start_ref_node_id="b02_body",
                start_event_id="w_outside",
                start_fallback_offset=(3, 4),
                duration=(1, 1),
                node=NodeSpec(id="n_fb", kind="card"),
            )
            # Overlay 3: out-of-range event WITHOUT fallback -> anchor_resolved_by == "edge" + warning
            f.put_overlay(
                "ov_edge_fb",
                layer=30,
                start_ref_node_id="b02_body",
                start_event_id="w_outside",
                start_edge="end",
                start_offset=(1, 4),
                duration=(1, 2),
                node=NodeSpec(id="n_efb", kind="card"),
            )
            # Overlay 4: anchored to open_v1 specifically (drops out cleanly when b01_open=v2!)
            f.put_overlay(
                "ov_v1_only",
                layer=40,
                start_ref_node_id="open_v1",
                duration=(1, 1),
                node=NodeSpec(id="n_v1_only", kind="card"),
            )
            # Overlay 5: span-to-span music bed from b01_open start to b03_close end
            f.put_overlay(
                "ov_bed",
                layer=5,
                start_ref_node_id="b01_open",
                start_edge="start",
                end_ref_node_id="b03_close",
                end_edge="end",
                node=NodeSpec(id="n_bed", kind="card"),
            )

            # Default (b01_open=v1)
            p1 = resolve_film(f)
            self.assertEqual(p1["duration"], {"num": 10, "den": 1})
            self.assertEqual(p1["segments"][0]["switch_id"], "b01_open")
            self.assertEqual(p1["segments"][0]["option_key"], "v1")
            self.assertEqual(p1["segments"][1]["start"], {"num": 5, "den": 1})
            self.assertEqual(p1["segments"][1]["end"], {"num": 7, "den": 1})
            self.assertEqual(p1["segments"][2]["start"], {"num": 7, "den": 1})

            ovs1 = {o["overlay_id"]: o for o in p1["overlays"]}
            self.assertEqual(ovs1["ov_title"]["anchor_resolved_by"], "event")
            self.assertEqual(ovs1["ov_title"]["start"], {"num": 28, "den": 5})
            self.assertEqual(ovs1["ov_title"]["end"], {"num": 38, "den": 5})
            self.assertEqual(ovs1["ov_title"]["nodes"][0]["id"], "gfx_bold")

            self.assertEqual(ovs1["ov_fallback"]["anchor_resolved_by"], "fallback")
            self.assertEqual(ovs1["ov_fallback"]["start"], {"num": 23, "den": 4})

            self.assertEqual(ovs1["ov_edge_fb"]["anchor_resolved_by"], "edge")
            self.assertEqual(ovs1["ov_edge_fb"]["start"], {"num": 29, "den": 4})

            self.assertIn("ov_v1_only", ovs1)
            self.assertEqual(ovs1["ov_bed"]["start"], {"num": 0, "den": 1})
            self.assertEqual(ovs1["ov_bed"]["end"], {"num": 10, "den": 1})
            self.assertEqual(len(p1["warnings"]), 2)

            # Overlay switch sw_title_style is tracked in plan["switches"]!
            sw1 = {s["switch_id"]: s for s in p1["switches"]}
            self.assertIn("sw_title_style", sw1)
            self.assertEqual(sw1["sw_title_style"]["active_option"], "bold")
            self.assertEqual(sw1["sw_title_style"]["start"], {"num": 28, "den": 5})
            self.assertEqual(sw1["sw_title_style"]["end"], {"num": 38, "den": 5})

            # Override b01_open=v2 AND sw_title_style=thin (using {"switches": ...} wrapper form)
            p2 = resolve_film(f, {"switches": {"b01_open": "v2", "sw_title_style": "thin"}})
            self.assertEqual(p2["duration"], {"num": 7, "den": 1})
            self.assertEqual(p2["segments"][0]["option_key"], "v2")
            self.assertEqual(p2["segments"][1]["start"], {"num": 2, "den": 1})
            self.assertEqual(p2["segments"][2]["start"], {"num": 4, "den": 1})

            ovs2 = {o["overlay_id"]: o for o in p2["overlays"]}
            self.assertEqual(ovs2["ov_title"]["start"], {"num": 13, "den": 5})
            self.assertEqual(ovs2["ov_title"]["end"], {"num": 23, "den": 5})
            self.assertEqual(ovs2["ov_title"]["nodes"][0]["id"], "gfx_thin")
            # ov_v1_only cleanly dropped out without adding warnings!
            self.assertNotIn("ov_v1_only", ovs2)
            self.assertEqual(ovs2["ov_bed"]["end"], {"num": 7, "den": 1})
            self.assertEqual(len(p2["warnings"]), 2)

    def test_multi_beat_sequence_switch(self) -> None:
        """A switch can swap an entire multi-beat sequence for a different-length sequence."""
        with Cutfile.create(":memory:", film_id="seq_switch_demo") as f:
            f.put_node(NodeSpec(id="intro", kind="card", duration=(3, 1)), parent_id="root")
            f.put_switch(
                "sw_ending",
                active_option="two_beat",
                parent_id="root",
                options={
                    "two_beat": NodeSpec(
                        id="seq_end_a",
                        kind="sequence",
                        children=[
                            NodeSpec(id="end_a1", kind="card", duration=(2, 1)),
                            NodeSpec(id="end_a2", kind="card", duration=(5, 2)),
                        ],
                    ),
                    "single_punch": NodeSpec(
                        id="seq_end_b",
                        kind="sequence",
                        children=[
                            NodeSpec(id="end_b1", kind="card", duration=(7, 2)),
                        ],
                    ),
                },
            )

            p_a = resolve_film(f)
            self.assertEqual(p_a["duration"], {"num": 15, "den": 2})
            self.assertEqual([s["segment_id"] for s in p_a["segments"]], ["intro", "end_a1", "end_a2"])
            self.assertEqual(p_a["segments"][1]["start"], {"num": 3, "den": 1})
            self.assertEqual(p_a["segments"][2]["start"], {"num": 5, "den": 1})
            self.assertEqual(p_a["segments"][2]["end"], {"num": 15, "den": 2})
            self.assertEqual(p_a["switches"][0]["start"], {"num": 3, "den": 1})
            self.assertEqual(p_a["switches"][0]["end"], {"num": 15, "den": 2})

            p_b = resolve_film(f, {"sw_ending": "single_punch"})
            self.assertEqual(p_b["duration"], {"num": 13, "den": 2})
            self.assertEqual([s["segment_id"] for s in p_b["segments"]], ["intro", "end_b1"])
            self.assertEqual(p_b["segments"][1]["switch_id"], "sw_ending")
            self.assertEqual(p_b["segments"][1]["option_key"], "single_punch")
            self.assertEqual(p_b["switches"][0]["active_option"], "single_punch")
            self.assertEqual(p_b["switches"][0]["end"], {"num": 13, "den": 2})

    def test_nested_switches_and_unknown_option_fallback(self) -> None:
        """Nested switches (including direct switch-in-switch) only surface switches on the active path."""
        with Cutfile.create(":memory:", film_id="nested_sw_demo") as f:
            f.put_switch(
                "sw_cut",
                active_option="full",
                parent_id="root",
                options={
                    "teaser": NodeSpec(id="teaser_card", kind="card", duration=(2, 1)),
                    "full": NodeSpec(
                        id="seq_full",
                        kind="sequence",
                        children=[
                            NodeSpec(id="b1", kind="card", duration=(3, 1)),
                            NodeSpec(
                                id="sw_mid",
                                kind="switch",
                                active_option="direct_nested",
                                children=[
                                    NodeSpec(id="mid_simple", kind="card", option_key="simple", duration=(4, 1)),
                                    NodeSpec(
                                        id="sw_inner",
                                        kind="switch",
                                        option_key="direct_nested",
                                        active_option="opt_x",
                                        children=[
                                            NodeSpec(id="clip_x", kind="card", option_key="opt_x", duration=(5, 2)),
                                            NodeSpec(id="clip_y", kind="card", option_key="opt_y", duration=(9, 2)),
                                        ],
                                    ),
                                ],
                            ),
                        ],
                    ),
                },
            )

            # Active path: full -> direct_nested -> opt_x (all 3 switches active)
            p_default = resolve_film(f)
            self.assertEqual(p_default["duration"], {"num": 11, "den": 2})
            self.assertEqual([s["switch_id"] for s in p_default["switches"]], ["sw_cut", "sw_mid", "sw_inner"])
            # Inner switch owns the tag on the single segment clip_x
            self.assertEqual(p_default["segments"][1]["switch_id"], "sw_inner")
            self.assertEqual(p_default["segments"][1]["option_key"], "opt_x")

            # Override inner switch to opt_y
            p_y = resolve_film(f, {"sw_inner": "opt_y"})
            self.assertEqual(p_y["duration"], {"num": 15, "den": 2})
            self.assertEqual(p_y["segments"][1]["option_key"], "opt_y")

            # Override outer switch to teaser -> sw_mid and sw_inner disappear from active switches!
            p_teaser = resolve_film(f, {"sw_cut": "teaser"})
            self.assertEqual(p_teaser["duration"], {"num": 2, "den": 1})
            self.assertEqual([s["switch_id"] for s in p_teaser["switches"]], ["sw_cut"])

            # Invalid requested option falls back to active_option with warning
            p_bad = resolve_film(f, {"sw_inner": "nonexistent"})
            self.assertEqual(p_bad["duration"], {"num": 11, "den": 2})
            self.assertEqual(len(p_bad["warnings"]), 1)
            self.assertIn("nonexistent", p_bad["warnings"][0])

    def test_whole_film_stack_with_sequence_and_parallel_audio_lut_switches(self) -> None:
        """Whole-film root `stack([main_seq, sw_grade, sw_music])` emits sequential segments + parallel stack overlays."""
        with Cutfile.create(":memory:", film_id="whole_film_stack", root_node_id="film_stack", root_kind="stack") as f:
            f.put_asset("LUT_A", "lut", uri="luts/film_warm.cube")
            f.put_asset("LUT_B", "lut", uri="luts/film_noir.cube")
            f.put_asset("MUS_A", "audio", uri="audio/ambient.wav", duration=(30, 1))
            f.put_asset("MUS_B", "audio", uri="audio/driving.wav", duration=(30, 1))

            # Main sequential narrative spine
            f.put_sequence(
                "main_seq",
                parent_id="film_stack",
                ord=0,
                children=[
                    NodeSpec(id="act1", kind="card", duration=(5, 1)),
                    NodeSpec(
                        id="sw_act2",
                        kind="switch",
                        active_option="long",
                        children=[
                            NodeSpec(id="act2_long", kind="card", option_key="long", duration=(6, 1)),
                            NodeSpec(id="act2_tight", kind="card", option_key="tight", duration=(3, 1)),
                        ],
                    ),
                    NodeSpec(id="act3", kind="card", duration=(4, 1)),
                ],
            )
            # Parallel global color grade switch (0s modifier op inherits stack span)
            f.put_switch(
                "sw_film_grade",
                active_option="warm",
                parent_id="film_stack",
                ord=1,
                layer=90,
                options={
                    "warm": NodeSpec(id="lut_warm", kind="op", op_name="color.lut", asset_id="LUT_A"),
                    "noir": NodeSpec(id="lut_noir", kind="op", op_name="color.lut", asset_id="LUT_B"),
                },
            )
            # Parallel global music bed switch
            f.put_switch(
                "sw_film_music",
                active_option="ambient",
                parent_id="film_stack",
                ord=2,
                layer=20,
                options={
                    "ambient": NodeSpec(id="mus_ambient", kind="media", asset_id="MUS_A", in_time=(0, 1), out_time=(10, 1)),
                    "driving": NodeSpec(id="mus_driving", kind="media", asset_id="MUS_B", in_time=(0, 1), out_time=(10, 1)),
                },
            )

            p1 = resolve_film(f)
            self.assertEqual(p1["duration"], {"num": 15, "den": 1})
            self.assertEqual([s["segment_id"] for s in p1["segments"]], ["act1", "act2_long", "act3"])

            ovs1 = {o["overlay_id"]: o for o in p1["overlays"]}
            self.assertIn("__stack_sw_film_grade", ovs1)
            self.assertIn("__stack_sw_film_music", ovs1)

            grade_ov = ovs1["__stack_sw_film_grade"]
            self.assertEqual(grade_ov["layer"], 90)
            self.assertEqual(grade_ov["anchor_resolved_by"], "stack")
            self.assertEqual(grade_ov["start"], {"num": 0, "den": 1})
            self.assertEqual(grade_ov["end"], {"num": 15, "den": 1})
            self.assertEqual(grade_ov["duration"], {"num": 15, "den": 1})
            self.assertEqual(grade_ov["nodes"][0]["id"], "lut_warm")

            music_ov = ovs1["__stack_sw_film_music"]
            self.assertEqual(music_ov["layer"], 20)
            self.assertEqual(music_ov["anchor_resolved_by"], "stack")
            self.assertEqual(music_ov["end"], {"num": 15, "den": 1})
            self.assertEqual(music_ov["nodes"][0]["id"], "mus_ambient")

            # Switches report full film span [0, 15] for global grade switch
            sw1 = {s["switch_id"]: s for s in p1["switches"]}
            self.assertEqual(sw1["sw_film_grade"]["start"], {"num": 0, "den": 1})
            self.assertEqual(sw1["sw_film_grade"]["end"], {"num": 15, "den": 1})

            # Flip ALL THREE switches simultaneously: tight cut (12s) + noir LUT + driving music
            p2 = resolve_film(
                f,
                {"sw_act2": "tight", "sw_film_grade": "noir", "sw_film_music": "driving"},
            )
            self.assertEqual(p2["duration"], {"num": 12, "den": 1})
            self.assertEqual([s["segment_id"] for s in p2["segments"]], ["act1", "act2_tight", "act3"])
            ovs2 = {o["overlay_id"]: o for o in p2["overlays"]}
            self.assertEqual(ovs2["__stack_sw_film_grade"]["end"], {"num": 12, "den": 1})
            self.assertEqual(ovs2["__stack_sw_film_grade"]["nodes"][0]["id"], "lut_noir")
            self.assertEqual(ovs2["__stack_sw_film_music"]["end"], {"num": 12, "den": 1})
            self.assertEqual(ovs2["__stack_sw_film_music"]["nodes"][0]["id"], "mus_driving")
            sw2 = {s["switch_id"]: s for s in p2["switches"]}
            self.assertEqual(sw2["sw_film_grade"]["end"], {"num": 12, "den": 1})

    def test_cycle_guard_returns_zero_duration_with_warning(self) -> None:
        with Cutfile.create(":memory:", film_id="cycle_v2", root_node_id="seq_a") as f:
            f.put_sequence("seq_b", parent_id="seq_a")
            # Introduce a parent_id cycle: seq_a -> seq_b -> seq_a
            f.conn.execute("UPDATE nodes SET parent_id = 'seq_b' WHERE id = 'seq_a'")

            plan = resolve_film(f)
            self.assertEqual(plan["duration"], {"num": 0, "den": 1})
            self.assertTrue(any("Cycle detected" in w for w in plan["warnings"]))

    def test_cli_resolve_set_use_dump_load(self) -> None:
        cli_script = str(THIS_DIR / "cutfile.py")
        with tempfile.TemporaryDirectory() as tmpdir:
            cut_path = Path(tmpdir) / "cli_demo.cut"
            dump_path = Path(tmpdir) / "cli_demo.json"
            restored_path = Path(tmpdir) / "cli_restored.cut"

            with Cutfile.create(cut_path, film_id="cli_v2") as f:
                f.put_switch(
                    "sw_intro",
                    active_option="v1",
                    parent_id="root",
                    options={
                        "v1": NodeSpec(id="i1", kind="card", duration=(4, 1)),
                        "v2": NodeSpec(id="i2", kind="card", duration=(3, 2)),
                    },
                )

            p_default = json.loads(
                subprocess.run(
                    [sys.executable, cli_script, "resolve", str(cut_path)],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout
            )
            self.assertEqual(p_default["duration"], {"num": 4, "den": 1})

            p_set = json.loads(
                subprocess.run(
                    [sys.executable, cli_script, "resolve", str(cut_path), "--set", "sw_intro=v2"],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout
            )
            self.assertEqual(p_set["duration"], {"num": 3, "den": 2})

            # --use alias
            p_use = json.loads(
                subprocess.run(
                    [sys.executable, cli_script, "resolve", str(cut_path), "--use", "sw_intro=v2"],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout
            )
            self.assertEqual(p_use, p_set)

            # CLI dump + load round-trip
            subprocess.run(
                [sys.executable, cli_script, "dump", str(cut_path), str(dump_path)],
                check=True,
                capture_output=True,
                text=True,
            )
            subprocess.run(
                [sys.executable, cli_script, "load", str(dump_path), str(restored_path)],
                check=True,
                capture_output=True,
                text=True,
            )
            p_restored = json.loads(
                subprocess.run(
                    [sys.executable, cli_script, "resolve", str(restored_path)],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout
            )
            self.assertEqual(p_restored, p_default)


class TestRevisionsAndGC(unittest.TestCase):
    def test_revision_commit_checkout_undo_and_events_asset_preservation(self) -> None:
        with Cutfile.create(":memory:", film_id="rev_v2", meta={"title": "Clean"}) as f:
            self.assertEqual(f.list_revisions(), [])
            self.assertIsNone(f.undo_revision())

            blob_sha = f.put_blob("<html>v1</html>", "text/html")
            f.put_asset("A_AV", "av", uri="media/interview.mp4", duration=(30, 1))
            f.put_asset("A_GFX", "code", blob_sha256=blob_sha, engine="html_canvas")
            f.put_event("ev_w1", "A_AV", "word", "action", (1, 1), (3, 2))

            f.put_switch(
                "sw_hook",
                active_option="v1",
                parent_id="root",
                options={
                    "v1": NodeSpec(
                        id="n_op",
                        kind="op",
                        op_name="audio.gain",
                        params={"db": 0.0},
                        children=[
                            NodeSpec(id="n_media", kind="media", asset_id="A_AV", in_time=(0, 1), out_time=(4, 1))
                        ],
                    ),
                    "v2": NodeSpec(id="n_short", kind="card", duration=(2, 1)),
                },
            )
            f.put_overlay(
                "ov_title",
                start_ref_node_id="sw_hook",
                start_event_id="ev_w1",
                start_fallback_offset=(1, 2),
                duration=(1, 1),
                node=NodeSpec(id="n_ov_1", kind="code", asset_id="A_GFX"),
            )
            f.put_lock("n_op", "ih_v1", "sha_v1", cached_uri="cache/v1.wav")

            plan_v1 = resolve_film(f)
            self.assertEqual(plan_v1["duration"], {"num": 4, "den": 1})

            rev1 = f.commit_revision("initial assembly", meta={"stage": 1})
            self.assertIsNone(rev1["parent_id"])
            self.assertEqual(rev1["author"], "agent")
            self.assertEqual(f.get_film().meta, {"title": "Clean"})

            # Verify snapshot JSON structure
            snap_row = f.conn.execute(
                "SELECT snapshot_json FROM revisions WHERE id = ?",
                (rev1["id"],),
            ).fetchone()
            snap = json.loads(snap_row["snapshot_json"])
            self.assertEqual(snap["schema_version"], "cutfile/v1")
            self.assertIsInstance(snap["film"], dict)
            self.assertNotIn("__cutfile_head_revision_id", json.loads(snap["film"]["meta"]))
            self.assertEqual(len(snap["events"]), 1)

            # Undo at root returns None
            self.assertIsNone(f.undo_revision())

            # Mutate to v2: switch active option, add extra asset + event + lock
            f.set_active_option("sw_hook", "v2")
            f.put_asset("A_EXTRA", "audio", uri="media/sfx.wav", duration=(2, 1))
            f.put_event("ev_extra", "A_EXTRA", "beat", "hit", (0, 1), (1, 2))
            f.put_lock("n_short", "ih_v2", "sha_v2", cached_uri="cache/v2.mp4")

            plan_v2 = resolve_film(f)
            self.assertEqual(plan_v2["duration"], {"num": 2, "den": 1})
            rev2 = f.commit_revision("switch to v2", author="editor", meta={"stage": 2})
            self.assertEqual(rev2["parent_id"], rev1["id"])

            # Mutate to v3: add outro beat
            f.put_node(NodeSpec(id="n_outro", kind="card", duration=(3, 1)), parent_id="root")
            plan_v3 = resolve_film(f)
            self.assertEqual(plan_v3["duration"], {"num": 5, "den": 1})
            rev3 = f.commit_revision("add outro", meta={"stage": 3})
            self.assertEqual(rev3["parent_id"], rev2["id"])

            # list_revisions newest first
            self.assertEqual([r["id"] for r in f.list_revisions()], [rev3["id"], rev2["id"], rev1["id"]])
            self.assertEqual([r["id"] for r in f.list_revisions(limit=2)], [rev3["id"], rev2["id"]])

            # undo_revision steps back rev3 -> rev2
            u1 = f.undo_revision()
            self.assertIsNotNone(u1)
            assert u1 is not None
            self.assertEqual(u1["id"], rev2["id"])
            self.assertEqual(resolve_film(f), plan_v2)
            self.assertEqual(f.conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)

            # checkout_revision(rev1) restores v1 cleanly
            c1 = f.checkout_revision(rev1["id"])
            self.assertEqual(c1["id"], rev1["id"])
            self.assertEqual(resolve_film(f), plan_v1)
            self.assertIsNone(f.get_asset("A_EXTRA"))
            self.assertIsNone(f.get_event("ev_extra"))
            self.assertIsNotNone(f.get_event("ev_w1"))
            self.assertIsNotNone(f.get_blob(blob_sha))

            # Test compatibility with snapshots omitting `events`: assets referenced by live events are preserved!
            snap_no_events = dict(snap)
            snap_no_events.pop("events", None)
            f.conn.execute(
                "INSERT INTO revisions (id, parent_id, created_at, author, message, snapshot_json, meta) "
                "VALUES ('rev_no_ev', ?, '2026-01-01T00:00:00.000Z', 'agent', 'no events key', ?, '{}')",
                (rev1["id"], json.dumps(snap_no_events)),
            )
            f.put_asset("A_EV_KEPT", "audio", uri="media/kept.wav", duration=(5, 1))
            f.put_event("ev_kept", "A_EV_KEPT", "word", "keep", (0, 1), (1, 1))
            f.checkout_revision("rev_no_ev")
            # A_EV_KEPT must still exist because ev_kept references it, and FK check passed!
            self.assertIsNotNone(f.get_asset("A_EV_KEPT"))
            self.assertIsNotNone(f.get_event("ev_kept"))
            self.assertEqual(f.conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)

            with self.assertRaises(ValueError):
                f.checkout_revision("rev_missing")

    def test_head_revision_persistence_multistep_undo_and_branching(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cut_path = Path(tmpdir) / "multistep_v2.cut"
            with Cutfile.create(cut_path, film_id="undo_v2", meta={"title": "Persist"}) as f:
                f.put_switch(
                    "sw1",
                    active_option="a",
                    parent_id="root",
                    options={
                        "a": NodeSpec(id="na", kind="card", duration=(2, 1)),
                        "b": NodeSpec(id="nb", kind="card", duration=(4, 1)),
                        "c": NodeSpec(id="nc", kind="card", duration=(6, 1)),
                    },
                )
                r1 = f.commit_revision("v1")
                f.set_active_option("sw1", "b")
                r2 = f.commit_revision("v2")
                f.set_active_option("sw1", "c")
                r3 = f.commit_revision("v3")
                self.assertEqual(f.get_head_revision_id(), r3["id"])

            # Reopen -> undo step 1 (r3 -> r2)
            with Cutfile.open(cut_path) as f:
                self.assertEqual(f.get_head_revision_id(), r3["id"])
                self.assertEqual(f.get_film().meta, {"title": "Persist"})
                u1 = f.undo_revision()
                assert u1 is not None
                self.assertEqual(u1["id"], r2["id"])
                self.assertEqual(resolve_film(f)["duration"], {"num": 4, "den": 1})

            # Reopen -> undo step 2 (r2 -> r1), then branch a new commit r4
            with Cutfile.open(cut_path) as f:
                u2 = f.undo_revision()
                assert u2 is not None
                self.assertEqual(u2["id"], r1["id"])
                self.assertEqual(resolve_film(f)["duration"], {"num": 2, "den": 1})
                self.assertIsNone(f.undo_revision())

                f.set_active_option("sw1", "b")
                r4 = f.commit_revision("branched from r1")
                self.assertEqual(r4["parent_id"], r1["id"])
                self.assertEqual(f.get_head_revision_id(), r4["id"])

    def test_gc_blobs_respects_live_and_revision_references(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cut_path = Path(tmpdir) / "gc_v2.cut"
            with Cutfile.create(cut_path, film_id="gc_film") as f:
                live_sha = f.put_blob(b"live-bytes", "text/plain")
                rev_only_sha = f.put_blob(b"rev-only-bytes", "text/plain")
                orphan_sha = f.put_blob(b"orphan-bytes", "text/plain")

                f.put_asset("A_LIVE", "code", blob_sha256=live_sha, engine="html_canvas")
                f.put_asset("A_TEMP", "code", blob_sha256=rev_only_sha, engine="html_canvas")
                f.commit_revision("with temp asset")
                f.conn.execute("DELETE FROM assets WHERE id = 'A_TEMP'")

                dry = f.gc_blobs(include_revisions=True, vacuum=True, dry_run=True)
                self.assertEqual(dry["removed_blobs"], 1)
                self.assertEqual(dry["reclaimed_bytes"], len(b"orphan-bytes"))
                self.assertIsNotNone(f.get_blob(orphan_sha))

                res1 = f.gc_blobs(include_revisions=True, vacuum=True, dry_run=False)
                self.assertEqual(res1["removed_blobs"], 1)
                self.assertIsNone(f.get_blob(orphan_sha))
                self.assertIsNotNone(f.get_blob(rev_only_sha))

                res2 = f.gc_blobs(include_revisions=False, vacuum=True, dry_run=False)
                self.assertEqual(res2["removed_blobs"], 1)
                self.assertIsNone(f.get_blob(rev_only_sha))
                self.assertIsNotNone(f.get_blob(live_sha))


class TestDumpLoadLossless(unittest.TestCase):
    def test_lossless_dump_json_and_load_json_round_trip(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src_path = Path(tmpdir) / "orig.cut"
            dst_path = Path(tmpdir) / "restored.cut"

            with Cutfile.create(
                src_path,
                film_id="dump_load_v2",
                root_node_id="film_stack",
                root_kind="stack",
                fps=(24000, 1001),
                meta={"title": "Lossless Roundtrip", "director": "Tester"},
            ) as f:
                html_sha = f.put_blob("<!doctype html><html><body>Hi</body></html>", "text/html; charset=utf-8")
                f.put_asset("A_VID", "av", uri="media/src.mp4", duration=(20, 1), meta={"cam": "A"})
                f.put_asset("A_GFX", "code", blob_sha256=html_sha, sha256=html_sha, engine="html_canvas")
                f.put_event("w_001", "A_VID", "word", "launch", (2, 1), (5, 2))

                f.put_sequence(
                    "seq_main",
                    parent_id="film_stack",
                    ord=0,
                    children=[
                        NodeSpec(
                            id="sw_open",
                            kind="switch",
                            active_option="v1",
                            children=[
                                NodeSpec(id="open_v1", kind="media", option_key="v1", asset_id="A_VID", in_time=(0, 1), out_time=(5, 1)),
                                NodeSpec(id="open_v2", kind="media", option_key="v2", asset_id="A_VID", in_time=(1, 1), out_time=(4, 1)),
                            ],
                        ),
                        NodeSpec(id="beat_end", kind="card", duration=(3, 1), params={"title": "END"}),
                    ],
                )
                f.put_switch(
                    "sw_grade",
                    active_option="clean",
                    parent_id="film_stack",
                    ord=1,
                    layer=80,
                    options={
                        "clean": NodeSpec(id="op_clean", kind="op", op_name="color.grade", params={"exposure": 0.0}),
                        "punch": NodeSpec(id="op_punch", kind="op", op_name="color.grade", params={"exposure": 0.35}),
                    },
                )
                f.put_overlay(
                    "ov_title",
                    layer=15,
                    start_ref_node_id="sw_open",
                    start_event_id="w_001",
                    start_offset=(1, 10),
                    start_fallback_offset=(1, 1),
                    duration=(2, 1),
                    node=NodeSpec(id="n_ov_gfx", kind="code", asset_id="A_GFX", params={"text": "LAUNCH"}),
                )
                f.put_lock("open_v1", "ih_abc", "sha_abc", cached_uri="cache/open.mp4", meta={"k": "v"})
                rev1 = f.commit_revision("v1 baseline")
                f.set_active_option("sw_open", "v2")
                rev2 = f.commit_revision("v2 tighter open")

                plan_orig_default = resolve_film(f)
                plan_orig_v1 = resolve_film(f, {"sw_open": "v1", "sw_grade": "punch"})
                dumped = dump_json(f)

            # Verify dump top-level contract
            self.assertEqual(dumped["schema_version"], "cutfile/v1")
            self.assertEqual(dumped["format"], "cutfile-dump/v1")
            for key in ("film", "blobs", "assets", "events", "nodes", "overlays", "locks", "revisions"):
                self.assertIn(key, dumped)
            self.assertEqual(len(dumped["revisions"]), 2)

            # Reconstruct from JSON round-tripped through json.dumps/json.loads
            roundtripped_payload = json.loads(json.dumps(dumped))
            with load_json(dst_path, roundtripped_payload) as f2:
                self.assertEqual(resolve_film(f2), plan_orig_default)
                self.assertEqual(resolve_film(f2, {"sw_open": "v1", "sw_grade": "punch"}), plan_orig_v1)
                self.assertEqual(f2.get_film().meta, {"title": "Lossless Roundtrip", "director": "Tester"})
                self.assertEqual(f2.get_head_revision_id(), rev2["id"])
                self.assertEqual([r["id"] for r in f2.list_revisions()], [rev2["id"], rev1["id"]])

                # Verify dump of restored file matches original dump identically
                self.assertEqual(dump_json(f2), dumped)

                # Verify undo works on the restored file
                u = f2.undo_revision()
                assert u is not None
                self.assertEqual(u["id"], rev1["id"])
                self.assertEqual(resolve_film(f2)["duration"], {"num": 8, "den": 1})

            # Verify tampered blob SHA-256 is rejected on load
            tampered = json.loads(json.dumps(dumped))
            tampered["blobs"][0]["sha256"] = "0" * 64
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                load_json(Path(tmpdir) / "bad.cut", tampered)


if __name__ == "__main__":
    unittest.main()
