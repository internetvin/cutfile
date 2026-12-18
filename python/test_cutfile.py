#!/usr/bin/env python3
"""Unit tests for the zero-dependency Python 3 Cutfile (.cut) SDK."""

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
    from . import cutfile as rxd
else:
    if str(THIS_DIR) not in sys.path:
        sys.path.insert(0, str(THIS_DIR))
    import cutfile as rxd

CUTFILE_APP_ID = rxd.CUTFILE_APP_ID
CUTFILE_USER_VERSION = rxd.CUTFILE_USER_VERSION
Asset = rxd.Asset
EventInterval = rxd.EventInterval
LockEntry = rxd.LockEntry
NodeSpec = rxd.NodeSpec
OverlaySpec = rxd.OverlaySpec
RationalTime = rxd.RationalTime
Cutfile = rxd.Cutfile
resolve_film = rxd.resolve_film
sha256_hex = rxd.sha256_hex

REPO_CUTFILE_DIR = THIS_DIR.parent
SCHEMA_SQL_PATH = REPO_CUTFILE_DIR / "schema.sql"
TS_CLI_PATH = REPO_CUTFILE_DIR / "ts" / "cli.ts"


class TestRationalTime(unittest.TestCase):
    def test_canonical_reduction_and_properties(self) -> None:
        r = RationalTime(6, 4)
        self.assertEqual(r.num, 3)
        self.assertEqual(r.den, 2)
        self.assertEqual(r.to_tuple(), (3, 2))
        self.assertEqual(r.to_list(), [3, 2])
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
        # Half-away-from-zero tie breaking (matches TS BigInt / Swift Int64)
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
            self.assertEqual(rxd.SCHEMA_SQL.strip(), SCHEMA_SQL_PATH.read_text("utf-8").strip())

    def test_create_binary_rxd1_header_and_open_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            rxd_path = Path(tmpdir) / "test_film.cut"
            with Cutfile.create(
                rxd_path,
                film_id="test_film_01",
                root_sequence_id="seq_root",
                width=1920,
                height=1080,
                fps=(24000, 1001),
                meta={"director": "test"},
            ) as f:
                film = f.get_film()
                self.assertEqual(film.id, "test_film_01")
                self.assertEqual(film.root_sequence_id, "seq_root")
                self.assertEqual(film.fps, RationalTime(24000, 1001))
                self.assertEqual(film.meta, {"director": "test"})

            # Verify raw SQLite binary header bytes
            header = rxd_path.read_bytes()[:72]
            self.assertEqual(header[0:16], b"SQLite format 3\x00")
            user_version = struct.unpack(">I", header[60:64])[0]
            app_id = struct.unpack(">I", header[68:72])[0]
            self.assertEqual(user_version, CUTFILE_USER_VERSION)
            self.assertEqual(app_id, CUTFILE_APP_ID)
            self.assertEqual(header[68:72], b"CUT1")

            # Re-open read-only and verify
            with Cutfile.open(rxd_path, read_only=True) as f_ro:
                self.assertEqual(f_ro.get_film().id, "test_film_01")
                with self.assertRaises(sqlite3.OperationalError):
                    f_ro.put_sequence("seq_fail")

            # Non-CUT1 SQLite database must be rejected
            bad_db = Path(tmpdir) / "not_cutfile.sqlite"
            conn = sqlite3.connect(bad_db)
            conn.execute("CREATE TABLE dummy (x INT)")
            conn.commit()
            conn.close()
            with self.assertRaisesRegex(ValueError, "application_id"):
                Cutfile.open(bad_db, read_only=True)

            # Wrong user_version must be rejected
            wrong_ver = Path(tmpdir) / "v99.cut"
            shutil.copyfile(rxd_path, wrong_ver)
            conn = sqlite3.connect(wrong_ver)
            conn.execute("PRAGMA user_version = 99;")
            conn.commit()
            conn.close()
            with self.assertRaisesRegex(ValueError, "user_version"):
                Cutfile.open(wrong_ver, read_only=True)

    def test_crud_blobs_assets_events_locks_and_takes(self) -> None:
        with Cutfile.create(":memory:", film_id="crud_demo") as f:
            # Blobs (content-addressed deduplication)
            h1 = f.put_blob("<html>canvas</html>", "text/html")
            h2 = f.put_blob(b"<html>canvas</html>", "text/html")
            self.assertEqual(h1, h2)
            self.assertEqual(h1, sha256_hex("<html>canvas</html>"))
            blob = f.get_blob(h1)
            self.assertIsNotNone(blob)
            assert blob is not None
            self.assertEqual(blob.data, b"<html>canvas</html>")
            self.assertEqual(blob.mime, "text/html")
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
            self.assertIsNone(f.get_asset("MISSING"))

            # Events & find_events
            f.put_event("w_1", "A_AUDIO", "word", "hello", (1, 2), (1, 1))
            f.put_event(EventInterval("w_2", "A_AUDIO", "word", "world", RationalTime(3, 2), RationalTime(2, 1)))
            f.put_event("b_1", "A_AUDIO", "beat", "downbeat", (1, 1), (11, 10))
            self.assertEqual(f.get_event("w_1").label, "hello")  # type: ignore[union-attr]

            words = f.find_events(asset_id="A_AUDIO", kind="word")
            self.assertEqual([e.id for e in words], ["w_1", "w_2"])

            in_range = f.find_events(asset_id="A_AUDIO", start_time=(9, 10), end_time=(11, 10))
            self.assertEqual([e.id for e in in_range], ["w_1", "b_1"])

            sub = f.find_events(label_contains="WOR")
            self.assertEqual([e.id for e in sub], ["w_2"])

            # Spans, takes, active take mutation, and locks
            f.put_span("s1", "t1", {"role": "HOOK"})
            f.put_take(
                "s1",
                "t1",
                (4, 1),
                [
                    NodeSpec(
                        id="n_gen",
                        kind="gen",
                        params={"model": "demo", "seed": 1},
                    )
                ],
            )
            f.put_take("s1", "t2", (2, 1), [NodeSpec(id="n_card", kind="card")])
            f.append_sequence_item("seq_main", "span", "s1")

            f.put_lock(
                LockEntry(
                    node_id="n_gen",
                    input_hash="ih_1",
                    sha256="out_1",
                    cached_uri="media/gen1.wav",
                    meta={"v": 1},
                )
            )
            f.put_lock("n_gen", "ih_2", "out_2", cached_uri="media/gen2.wav", meta={"v": 2})
            latest = f.get_latest_lock("n_gen")
            self.assertIsNotNone(latest)
            assert latest is not None
            self.assertEqual(latest.input_hash, "ih_2")
            self.assertEqual(latest.cached_uri, "media/gen2.wav")

            plan_t1 = resolve_film(f)
            self.assertEqual(plan_t1["duration"], [4, 1])
            self.assertEqual(plan_t1["spans"][0]["nodes"][0]["lock"]["input_hash"], "ih_2")

            f.set_active_take("s1", "t2")
            plan_t2 = resolve_film(f)
            self.assertEqual(plan_t2["duration"], [2, 1])

            with self.assertRaises(ValueError):
                f.set_active_take("s1", "t_missing")


class TestResolverEdgeCases(unittest.TestCase):
    def test_cycle_detection(self) -> None:
        with Cutfile.create(":memory:", film_id="cycle_test", root_sequence_id="seq_a") as f:
            f.put_sequence("seq_b")
            f.put_branch_point("bp_a", "to_b")
            f.put_branch("bp_a", "to_b", "seq_b")
            f.append_sequence_item("seq_a", "branch_point", "bp_a")

            f.put_branch_point("bp_b", "to_a")
            f.put_branch("bp_b", "to_a", "seq_a")
            f.append_sequence_item("seq_b", "branch_point", "bp_b")

            with self.assertRaisesRegex(ValueError, "Cycle detected"):
                resolve_film(f)

    def test_event_anchor_fallback_and_rate_scaling(self) -> None:
        with Cutfile.create(":memory:", film_id="fallback_test") as f:
            f.put_asset("A1", "av", uri="media/a1.mp4", duration=(20, 1))
            f.put_asset("A2", "audio", uri="media/a2.wav", duration=(20, 1))
            # Event at source t = 5..6s on A1
            f.put_event("ev_inside", "A1", "word", "boom", (5, 1), (6, 1))
            # Event at source t = 15..16s on A1 (outside take's [4, 8] slice)
            f.put_event("ev_outside", "A1", "word", "late", (15, 1), (16, 1))
            # Event on A2 (not present in span)
            f.put_event("ev_other_asset", "A2", "beat", "hit", (1, 1), (2, 1))

            f.put_span("s1", "t1")
            # Take plays A1 [4, 8] at 2x speed -> 2s timeline duration
            f.put_take(
                "s1",
                "t1",
                (2, 1),
                [
                    {
                        "id": "n_media",
                        "kind": "media",
                        "asset_id": "A1",
                        "in": (4, 1),
                        "out": (8, 1),
                        "rate": (2, 1),
                    }
                ],
            )
            f.append_sequence_item("seq_main", "span", "s1")

            # 1. Event inside active take at 2x rate:
            # ev_inside.in = 5, media.in = 4, rate = 2 => rel = (5 - 4) / 2 = 1/2
            # offset = 1/10 => start = 1/2 + 1/10 = 3/5
            f.put_overlay(
                OverlaySpec(
                    id="ov_rate",
                    layer=10,
                    start_ref_span_id="s1",
                    start_event_id="ev_inside",
                    start_edge="start",
                    start_offset=RationalTime(1, 10),
                    duration=RationalTime(1, 1),
                    node=NodeSpec(id="n_ov_rate", kind="card"),
                )
            )

            # 2. Event outside trimmed take WITH fallback offset (3/4) -> fallback used + warning
            f.put_overlay(
                OverlaySpec(
                    id="ov_fallback",
                    layer=20,
                    start_ref_span_id="s1",
                    start_event_id="ev_outside",
                    start_edge="start",
                    start_fallback_offset=RationalTime(3, 4),
                    duration=RationalTime(2, 1),  # ends at 11/4, extends total duration past 2s
                    node=NodeSpec(id="n_ov_fallback", kind="card"),
                )
            )

            # 3. Event outside trimmed take WITHOUT fallback -> omitted + warning
            f.put_overlay(
                OverlaySpec(
                    id="ov_dropped",
                    layer=30,
                    start_ref_span_id="s1",
                    start_event_id="ev_outside",
                    start_edge="start",
                    duration=RationalTime(1, 1),
                    node=NodeSpec(id="n_ov_dropped", kind="card"),
                )
            )

            # 4. Event on asset missing from span WITH fallback -> fallback used + warning
            f.put_overlay(
                OverlaySpec(
                    id="ov_missing_asset",
                    layer=40,
                    start_ref_span_id="s1",
                    start_event_id="ev_other_asset",
                    start_edge="start",
                    start_fallback_offset=RationalTime(1, 4),
                    duration=RationalTime(1, 2),
                    node=NodeSpec(id="n_ov_missing_asset", kind="card"),
                )
            )

            plan = resolve_film(f)
            overlays = {o["overlay_id"]: o for o in plan["overlays"]}

            self.assertIn("ov_rate", overlays)
            self.assertEqual(overlays["ov_rate"]["anchor_source"], "event")
            self.assertEqual(overlays["ov_rate"]["start"], [3, 5])
            self.assertEqual(overlays["ov_rate"]["end"], [8, 5])

            self.assertIn("ov_fallback", overlays)
            self.assertEqual(overlays["ov_fallback"]["anchor_source"], "fallback")
            self.assertEqual(overlays["ov_fallback"]["start"], [3, 4])
            self.assertEqual(overlays["ov_fallback"]["end"], [11, 4])

            self.assertNotIn("ov_dropped", overlays)

            self.assertIn("ov_missing_asset", overlays)
            self.assertEqual(overlays["ov_missing_asset"]["anchor_source"], "fallback")
            self.assertEqual(overlays["ov_missing_asset"]["start"], [1, 4])

            # Total film duration includes trailing overlay end (11/4 > 2/1)
            self.assertEqual(plan["duration"], [11, 4])
            self.assertEqual(len(plan["warnings"]), 3)

    def test_branch_mutation_and_inactive_branch_overlay_dropout(self) -> None:
        with Cutfile.create(":memory:", film_id="branch_test") as f:
            f.put_sequence("seq_a")
            f.put_sequence("seq_b")
            f.put_span("span_a", "t1")
            f.put_take("span_a", "t1", (3, 1), [NodeSpec(id="na", kind="card")])
            f.append_sequence_item("seq_a", "span", "span_a")

            f.put_span("span_b", "t1")
            f.put_take("span_b", "t1", (5, 2), [NodeSpec(id="nb", kind="card")])
            f.append_sequence_item("seq_b", "span", "span_b")

            f.put_branch_point("bp1", "arm_a")
            f.put_branch("bp1", "arm_a", "seq_a")
            f.put_branch("bp1", "arm_b", "seq_b")
            f.append_sequence_item("seq_main", "branch_point", "bp1")

            # Overlay anchored to span_b only
            f.put_overlay(
                "ov_b_only",
                start_ref_span_id="span_b",
                duration=(1, 1),
                node={"id": "n_ov_b", "kind": "card"},
            )

            # On arm_a, ov_b_only cleanly drops out with zero warnings
            plan_a = resolve_film(f)
            self.assertEqual(plan_a["duration"], [3, 1])
            self.assertEqual(plan_a["overlays"], [])
            self.assertEqual(plan_a["warnings"], [])

            # Mutate active branch to arm_b
            f.set_active_branch("bp1", "arm_b")
            plan_b = resolve_film(f)
            self.assertEqual(plan_b["duration"], [5, 2])
            self.assertEqual([o["overlay_id"] for o in plan_b["overlays"]], ["ov_b_only"])

            with self.assertRaises(ValueError):
                f.set_active_branch("bp1", "nonexistent_arm")


class TestRevisions(unittest.TestCase):
    def test_revision_round_trip_checkout_and_undo(self) -> None:
        with Cutfile.create(":memory:", film_id="rev_demo") as f:
            # Initially empty history
            self.assertEqual(f.list_revisions(), [])
            self.assertIsNone(f.undo_revision())

            # Populate blobs, events, and all 11 graph tables
            blob_hash = f.put_blob("<html>v1</html>", "text/html")
            f.put_asset("A_AV", "av", uri="media/interview.mp4", duration=(30, 1))
            f.put_asset("A_GFX", "code", blob_sha256=blob_hash, engine="html_canvas")
            f.put_event("ev_w1", "A_AV", "word", "action", (1, 1), (3, 2))

            f.put_sequence("seq_arm_a")
            f.put_sequence("seq_arm_b")

            f.put_span("s_hook", "t1", {"role": "hook"})
            f.put_take(
                "s_hook",
                "t1",
                (4, 1),
                [
                    NodeSpec(
                        id="n_op",
                        kind="op",
                        op_name="audio.gain",
                        params={"db": 0.0},
                        inputs=[
                            NodeSpec(
                                id="n_media_t1",
                                kind="media",
                                asset_id="A_AV",
                                in_time=(0, 1),
                                out_time=(4, 1),
                            )
                        ],
                    )
                ],
            )
            f.put_take(
                "s_hook",
                "t2",
                (2, 1),
                [NodeSpec(id="n_card_t2", kind="card", params={"text": "short"})],
            )
            f.append_sequence_item("seq_main", "span", "s_hook")

            f.put_span("s_a", "t1")
            f.put_take("s_a", "t1", (3, 1), [NodeSpec(id="n_a", kind="card")])
            f.append_sequence_item("seq_arm_a", "span", "s_a")

            f.put_span("s_b", "t1")
            f.put_take("s_b", "t1", (5, 1), [NodeSpec(id="n_b", kind="card")])
            f.append_sequence_item("seq_arm_b", "span", "s_b")

            f.put_branch_point("bp_end", "arm_a")
            f.put_branch("bp_end", "arm_a", "seq_arm_a")
            f.put_branch("bp_end", "arm_b", "seq_arm_b")
            f.append_sequence_item("seq_main", "branch_point", "bp_end")

            f.put_overlay(
                "ov_title",
                start_ref_span_id="s_hook",
                start_event_id="ev_w1",
                duration=(1, 1),
                node=NodeSpec(id="n_ov_1", kind="code", asset_id="A_GFX"),
            )
            f.put_lock("n_op", "ih_v1", "sha_v1", cached_uri="cache/v1.wav")

            plan_v1 = resolve_film(f)
            self.assertEqual(plan_v1["duration"], [7, 1])

            # Commit rev1 (root revision)
            rev1 = f.commit_revision("initial assembly", meta={"stage": 1})
            self.assertIsNone(rev1["parent_id"])
            self.assertEqual(rev1["author"], "agent")
            self.assertEqual(rev1["message"], "initial assembly")
            self.assertEqual(rev1["meta"], {"stage": 1})
            self.assertTrue(rev1["created_at"].endswith("Z"))

            # Undo with only root revision returns None
            self.assertIsNone(f.undo_revision())

            # Mutate state -> v2: switch active take & branch, add new asset & lock
            f.set_active_take("s_hook", "t2")
            f.set_active_branch("bp_end", "arm_b")
            f.put_asset("A_EXTRA", "audio", uri="media/sfx.wav", duration=(2, 1))
            f.put_lock("n_card_t2", "ih_v2", "sha_v2", cached_uri="cache/v2.mp4")

            plan_v2 = resolve_film(f)
            self.assertEqual(plan_v2["duration"], [7, 1])
            self.assertEqual(plan_v2["branch_choices"][0]["branch_id"], "arm_b")

            rev2 = f.commit_revision("switch to t2 and arm_b", author="editor", meta={"stage": 2})
            self.assertEqual(rev2["parent_id"], rev1["id"])
            self.assertEqual(rev2["author"], "editor")

            # Mutate state -> v3: add another span to seq_main
            f.put_span("s_outro", "t1")
            f.put_take("s_outro", "t1", (3, 1), [NodeSpec(id="n_outro", kind="card")])
            f.append_sequence_item("seq_main", "span", "s_outro")

            plan_v3 = resolve_film(f)
            self.assertEqual(plan_v3["duration"], [10, 1])

            rev3 = f.commit_revision("add outro span", author="agent", meta={"stage": 3})
            self.assertEqual(rev3["parent_id"], rev2["id"])

            # list_revisions returns newest first and respects limit
            all_revs = f.list_revisions()
            self.assertEqual([r["id"] for r in all_revs], [rev3["id"], rev2["id"], rev1["id"]])
            self.assertEqual([r["id"] for r in f.list_revisions(limit=2)], [rev3["id"], rev2["id"]])

            # undo_revision checks out latest revision's parent_id (rev2)
            undone = f.undo_revision()
            self.assertIsNotNone(undone)
            assert undone is not None
            self.assertEqual(undone["id"], rev2["id"])
            self.assertEqual(resolve_film(f), plan_v2)
            self.assertIsNotNone(f.get_asset("A_EXTRA"))
            self.assertIsNotNone(f.get_latest_lock("n_card_t2"))

            # Foreign keys must be re-enabled after checkout/undo
            fk_state = f.conn.execute("PRAGMA foreign_keys").fetchone()[0]
            self.assertEqual(fk_state, 1)

            # checkout_revision(rev1) restores full v1 graph while preserving blobs & events
            checked = f.checkout_revision(rev1["id"])
            self.assertEqual(checked["id"], rev1["id"])
            self.assertEqual(resolve_film(f), plan_v1)
            self.assertIsNone(f.get_asset("A_EXTRA"))
            self.assertIsNone(f.get_latest_lock("n_card_t2"))
            self.assertEqual(f.get_latest_lock("n_op").input_hash, "ih_v1")  # type: ignore[union-attr]
            self.assertIsNotNone(f.get_blob(blob_hash))
            self.assertIsNotNone(f.get_event("ev_w1"))

            # Unknown revision raises ValueError
            with self.assertRaises(ValueError):
                f.checkout_revision("rev_nonexistent")

    def test_open_writable_migrates_legacy_file_without_revisions_table(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cut_path = Path(tmpdir) / "legacy.cut"
            with Cutfile.create(cut_path, film_id="legacy_film") as f:
                f.put_span("s1", "t1")
                f.put_take("s1", "t1", (2, 1), [NodeSpec(id="n1", kind="card")])
                f.append_sequence_item("seq_main", "span", "s1")
                # Simulate a pre-revisions .cut file by dropping the revisions table
                f.conn.execute("DROP TABLE revisions")

            # Read-only open should not fail and list_revisions should return []
            with Cutfile.open(cut_path, read_only=True) as f_ro:
                self.assertEqual(f_ro.list_revisions(), [])

            # Writable open should automatically create the revisions table and index
            with Cutfile.open(cut_path, read_only=False) as f_rw:
                rev = f_rw.commit_revision("migrated baseline")
                self.assertEqual(len(f_rw.list_revisions()), 1)
                self.assertEqual(f_rw.list_revisions()[0]["id"], rev["id"])

    def test_head_revision_persistence_multistep_undo_and_branching_commit(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cut_path = Path(tmpdir) / "multistep_undo.cut"
            with Cutfile.create(cut_path, film_id="undo_film", meta={"title": "Clean"}) as f:
                self.assertIsNone(f.get_head_revision_id())
                f.put_span("s1", "t1")
                f.put_take("s1", "t1", (2, 1), [NodeSpec(id="n1", kind="card")])
                f.put_take("s1", "t2", (4, 1), [NodeSpec(id="n2", kind="card")])
                f.put_take("s1", "t3", (6, 1), [NodeSpec(id="n3", kind="card")])
                f.append_sequence_item("seq_main", "span", "s1")

                rev1 = f.commit_revision("v1")
                self.assertEqual(f.get_head_revision_id(), rev1["id"])
                self.assertEqual(f.get_film().meta, {"title": "Clean"})

                f.set_active_take("s1", "t2")
                rev2 = f.commit_revision("v2")
                self.assertEqual(rev2["parent_id"], rev1["id"])
                self.assertEqual(f.get_head_revision_id(), rev2["id"])

                f.set_active_take("s1", "t3")
                rev3 = f.commit_revision("v3")
                self.assertEqual(rev3["parent_id"], rev2["id"])
                self.assertEqual(f.get_head_revision_id(), rev3["id"])

                # Snapshot film.meta must NOT contain internal head marker
                snap_row = f.conn.execute(
                    "SELECT snapshot_json FROM revisions WHERE id = ?",
                    (rev3["id"],),
                ).fetchone()
                snap = json.loads(snap_row["snapshot_json"])
                snap_film_meta = json.loads(snap["film"][0]["meta"])
                self.assertNotIn("__cutfile_head_revision_id", snap_film_meta)
                self.assertEqual(snap_film_meta, {"title": "Clean"})

            # Reopen and undo step 1: rev3 -> rev2
            with Cutfile.open(cut_path, read_only=False) as f:
                self.assertEqual(f.get_head_revision_id(), rev3["id"])
                self.assertEqual(f.get_film().meta, {"title": "Clean"})
                u1 = f.undo_revision()
                self.assertIsNotNone(u1)
                assert u1 is not None
                self.assertEqual(u1["id"], rev2["id"])
                self.assertEqual(f.get_head_revision_id(), rev2["id"])
                self.assertEqual(resolve_film(f)["duration"], [4, 1])

            # Reopen again and undo step 2: rev2 -> rev1
            with Cutfile.open(cut_path, read_only=False) as f:
                self.assertEqual(f.get_head_revision_id(), rev2["id"])
                u2 = f.undo_revision()
                self.assertIsNotNone(u2)
                assert u2 is not None
                self.assertEqual(u2["id"], rev1["id"])
                self.assertEqual(f.get_head_revision_id(), rev1["id"])
                self.assertEqual(resolve_film(f)["duration"], [2, 1])
                # Further undo at root returns None
                self.assertIsNone(f.undo_revision())

                # Commit from checked-out rev1 must link parent_id to rev1 (not rev3)
                f.set_active_take("s1", "t2")
                rev4 = f.commit_revision("branched from v1")
                self.assertEqual(rev4["parent_id"], rev1["id"])
                self.assertEqual(f.get_head_revision_id(), rev4["id"])
                self.assertEqual(f.get_film().meta, {"title": "Clean"})

    def test_gc_blobs_respects_live_and_revision_references(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cut_path = Path(tmpdir) / "gc_test.cut"
            with Cutfile.create(cut_path, film_id="gc_film") as f:
                live_sha = f.put_blob(b"live-asset-bytes", "text/plain")
                rev_only_sha = f.put_blob(b"revision-only-bytes", "text/plain")
                orphan_sha = f.put_blob(b"orphan-garbage-bytes", "text/plain")

                f.put_asset("A_LIVE", "code", blob_sha256=live_sha, engine="html_canvas")
                f.put_asset("A_TEMP", "code", blob_sha256=rev_only_sha, engine="html_canvas")
                f.commit_revision("with temp asset")

                # Remove A_TEMP from live assets (remains referenced only in revision snapshot)
                f.conn.execute("DELETE FROM assets WHERE id = 'A_TEMP'")

                # Dry-run with include_revisions=True reports only orphan_sha
                dry = f.gc_blobs(include_revisions=True, vacuum=True, dry_run=True)
                self.assertEqual(dry["total_blobs"], 3)
                self.assertEqual(dry["referenced_blobs"], 2)
                self.assertEqual(dry["removed_blobs"], 1)
                self.assertEqual(dry["reclaimed_bytes"], len(b"orphan-garbage-bytes"))
                self.assertTrue(dry["dry_run"])
                self.assertIsNotNone(f.get_blob(orphan_sha))

                # Actual GC with include_revisions=True deletes orphan, keeps live & rev_only
                res1 = f.gc_blobs(include_revisions=True, vacuum=True, dry_run=False)
                self.assertEqual(res1["removed_blobs"], 1)
                self.assertEqual(res1["referenced_blobs"], 2)
                self.assertFalse(res1["dry_run"])
                self.assertIsNone(f.get_blob(orphan_sha))
                self.assertIsNotNone(f.get_blob(live_sha))
                self.assertIsNotNone(f.get_blob(rev_only_sha))

                # GC with include_revisions=False reclaims rev_only_sha too
                res2 = f.gc_blobs(include_revisions=False, vacuum=True, dry_run=False)
                self.assertEqual(res2["total_blobs"], 2)
                self.assertEqual(res2["referenced_blobs"], 1)
                self.assertEqual(res2["removed_blobs"], 1)
                self.assertEqual(res2["reclaimed_bytes"], len(b"revision-only-bytes"))
                self.assertIsNone(f.get_blob(rev_only_sha))
                self.assertIsNotNone(f.get_blob(live_sha))


class TestSyntheticFilmParity(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.cut_path = Path(self._tmpdir.name) / "sample_film.cut"
        with Cutfile.create(
            self.cut_path,
            film_id="sample_film_v1",
            root_sequence_id="seq_main",
            width=1920,
            height=1080,
            fps=(24000, 1001),
            meta={"title": "Sample Film"},
        ) as f:
            gfx_sha = f.put_blob(b"<!doctype html><html><body></body></html>", "text/html; charset=utf-8")
            f.put_asset("SRC_AUDIO", "audio", uri="audio.wav", sample_rate=48000, channels=1, duration=(10, 1))
            f.put_asset("GFX_TITLE", "code", engine="html_canvas", blob_sha256=gfx_sha, sha256=gfx_sha)
            f.put_event("w_001", "SRC_AUDIO", "word", "launch", (490, 100), (525, 100))

            f.put_span("b01_open", "t1")
            f.put_take("b01_open", "t1", (2, 1), [NodeSpec("n_b01_t1", "media", asset_id="SRC_AUDIO", in_time=(0, 1), out_time=(2, 1))])
            f.put_take("b01_open", "t2", (1, 1), [NodeSpec("n_b01_t2", "media", asset_id="SRC_AUDIO", in_time=(0, 1), out_time=(1, 1))])

            f.put_span("b02_body", "t1")
            f.put_take("b02_body", "t1", (4, 1), [NodeSpec("n_b02_t1", "media", asset_id="SRC_AUDIO", in_time=(4, 1), out_time=(8, 1))])

            f.put_sequence("seq_branch_a")
            f.put_span("b03_a", "t1")
            f.put_take("b03_a", "t1", (2, 1), [NodeSpec("n_b03_a", "card", params={"text": "END A"})])
            f.append_sequence_item("seq_branch_a", "span", "b03_a")

            f.put_sequence("seq_branch_b")
            f.put_span("b03_b", "t1")
            f.put_take("b03_b", "t1", (35, 10), [NodeSpec("n_b03_b", "card", params={"text": "END B"})])
            f.append_sequence_item("seq_branch_b", "span", "b03_b")

            f.put_branch_point("seam_ending", "branch_a")
            f.put_branch("seam_ending", "branch_a", "seq_branch_a")
            f.put_branch("seam_ending", "branch_b", "seq_branch_b")

            f.append_sequence_item("seq_main", "span", "b01_open")
            f.append_sequence_item("seq_main", "span", "b02_body")
            f.append_sequence_item("seq_main", "branch_point", "seam_ending")

            f.put_overlay(
                OverlaySpec(
                    id="ov_title_gfx",
                    layer=10,
                    start_ref_span_id="b02_body",
                    start_event_id="w_001",
                    start_edge="end",
                    start_offset=RationalTime(3, 20),
                    start_fallback_offset=RationalTime(15, 10),
                    duration=RationalTime(2, 1),
                    node=NodeSpec("n_ov_title", "code", layer=10, asset_id="GFX_TITLE", params={"label": "LAUNCH"}),
                )
            )

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_resolve_default_trimmed_and_branch_b(self) -> None:
        with Cutfile.open(self.cut_path, read_only=True) as f:
            # 1. Default (t1 + branch_a)
            default_plan = resolve_film(f)
            self.assertEqual(default_plan["film_id"], "sample_film_v1")
            self.assertEqual(default_plan["duration"], [8, 1])
            self.assertEqual(default_plan["duration_seconds"], 8.0)
            self.assertEqual(default_plan["warnings"], [])
            self.assertEqual(default_plan["branch_choices"][0]["branch_id"], "branch_a")

            default_gfx = next(o for o in default_plan["overlays"] if o["overlay_id"] == "ov_title_gfx")
            self.assertEqual(default_gfx["anchor_source"], "event")
            self.assertEqual(default_gfx["start"], [17, 5])
            self.assertEqual(default_gfx["end"], [27, 5])

            # 2. Trimmed take override: --take b01_open=t2 -> graphic reflows 17/5 -> 12/5
            trimmed_plan = resolve_film(f, take_overrides={"b01_open": "t2"})
            self.assertEqual(trimmed_plan["duration"], [7, 1])
            self.assertEqual(trimmed_plan["duration_seconds"], 7.0)
            trimmed_gfx = next(o for o in trimmed_plan["overlays"] if o["overlay_id"] == "ov_title_gfx")
            self.assertEqual(trimmed_gfx["anchor_source"], "event")
            self.assertEqual(trimmed_gfx["start"], [12, 5])
            self.assertEqual(trimmed_gfx["end"], [22, 5])

            # 3. Alternate branch override: --branch seam_ending=branch_b -> duration 19/2
            branch_b_plan = resolve_film(f, branch_overrides={"seam_ending": "branch_b"})
            self.assertEqual(branch_b_plan["duration"], [19, 2])
            self.assertEqual(branch_b_plan["duration_seconds"], 9.5)
            self.assertEqual(branch_b_plan["branch_choices"][0]["branch_id"], "branch_b")
            branch_b_gfx = next(o for o in branch_b_plan["overlays"] if o["overlay_id"] == "ov_title_gfx")
            self.assertEqual(branch_b_gfx["start"], [17, 5])

    def test_color_overlay_excluded_from_total_duration_and_choice_parity(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cut_path = Path(tmpdir) / "color_and_choice.cut"
            with Cutfile.create(cut_path, film_id="color_choice_film") as f:
                f.put_span("s1", "t1")
                f.put_take(
                    "s1",
                    "t1",
                    (3, 1),
                    [
                        NodeSpec(
                            id="choice_card",
                            kind="choice",
                            params={"active": "take_a", "label": "Title Style"},
                            inputs=[
                                NodeSpec(id="take_a", kind="card", params={"title": "Style A"}, meta={"label": "A"}),
                                NodeSpec(id="take_b", kind="card", params={"title": "Style B"}),
                            ],
                        )
                    ],
                )
                f.append_sequence_item("seq_main", "span", "s1")
                # Global color grade overlay extending way past 3s (999s) must NOT inflate film duration
                f.put_overlay(
                    OverlaySpec(
                        id="ov_grade",
                        layer=99,
                        start_ref_span_id="s1",
                        duration=RationalTime(999, 1),
                        node=NodeSpec(
                            id="n_grade",
                            kind="op",
                            layer=99,
                            op_name="color.grade",
                            params={"exposure": 0.2},
                        ),
                    )
                )
                # Commit revision to confirm __cutfile_head_revision_id stays stripped from resolved plan meta
                f.commit_revision("baseline with grade and choice")

            with Cutfile.open(cut_path, read_only=True) as f:
                plan = resolve_film(f)
                self.assertEqual(plan["duration"], [3, 1])
                self.assertEqual(plan["meta"], {})
                self.assertEqual(len(plan["node_choices"]), 1)
                self.assertEqual(plan["node_choices"][0]["active_take_id"], "take_a")
                self.assertEqual(plan["spans"][0]["nodes"][0]["id"], "take_a")
                self.assertEqual(plan["spans"][0]["nodes"][0]["meta"]["choice_node_id"], "choice_card")
                self.assertEqual(plan["spans"][0]["nodes"][0]["meta"]["choice_take_id"], "take_a")

                plan_ov = resolve_film(f, node_overrides={"choice_card": "take_b"})
                self.assertEqual(plan_ov["node_choices"][0]["active_take_id"], "take_b")
                self.assertEqual(plan_ov["spans"][0]["nodes"][0]["id"], "take_b")

                if TS_CLI_PATH.exists() and shutil.which("node") is not None:
                    ts_proc = subprocess.run(
                        ["node", str(TS_CLI_PATH), "resolve", str(cut_path)],
                        check=True,
                        capture_output=True,
                        text=True,
                    )
                    self.assertEqual(plan, json.loads(ts_proc.stdout))
                    ts_ov_proc = subprocess.run(
                        [
                            "node",
                            "--input-type=module",
                            "-e",
                            (
                                f"import {{ Cutfile }} from {json.dumps(str(REPO_CUTFILE_DIR / 'ts' / 'store.ts'))};"
                                f"import {{ resolveFilm }} from {json.dumps(str(REPO_CUTFILE_DIR / 'ts' / 'resolve.ts'))};"
                                f"const f = Cutfile.open({json.dumps(str(cut_path))}, {{ readOnly: true }});"
                                "try { console.log(JSON.stringify(resolveFilm(f, { nodeOverrides: { choice_card: 'take_b' } }))); }"
                                "finally { f.close(); }"
                            ),
                        ],
                        check=True,
                        capture_output=True,
                        text=True,
                    )
                    self.assertEqual(plan_ov, json.loads(ts_ov_proc.stdout))

    def test_cli_resolve_entrypoint(self) -> None:
        cli_script = str(THIS_DIR / "cutfile.py")

        # Default
        proc = subprocess.run(
            [sys.executable, cli_script, "resolve", str(self.cut_path)],
            check=True,
            capture_output=True,
            text=True,
        )
        plan_default = json.loads(proc.stdout)
        self.assertEqual(plan_default["duration"], [8, 1])
        gfx_default = next(o for o in plan_default["overlays"] if o["overlay_id"] == "ov_title_gfx")
        self.assertEqual(gfx_default["start"], [17, 5])

        # --take b01_open=t2
        proc_take = subprocess.run(
            [sys.executable, cli_script, "resolve", str(self.cut_path), "--take", "b01_open=t2"],
            check=True,
            capture_output=True,
            text=True,
        )
        plan_take = json.loads(proc_take.stdout)
        gfx_take = next(o for o in plan_take["overlays"] if o["overlay_id"] == "ov_title_gfx")
        self.assertEqual(gfx_take["start"], [12, 5])

        # --branch seam_ending=branch_b
        proc_branch = subprocess.run(
            [sys.executable, cli_script, "resolve", str(self.cut_path), "--branch", "seam_ending=branch_b"],
            check=True,
            capture_output=True,
            text=True,
        )
        plan_branch = json.loads(proc_branch.stdout)
        self.assertEqual(plan_branch["duration"], [19, 2])

    def test_exact_json_parity_with_typescript_resolver(self) -> None:
        if not TS_CLI_PATH.exists() or shutil.which("node") is None:
            self.skipTest("Node/TypeScript CLI not available for parity check")

        cases = [
            ([], {}, {}),
            (["--take", "b01_open=t2"], {"b01_open": "t2"}, {}),
            (["--branch", "seam_ending=branch_b"], {}, {"seam_ending": "branch_b"}),
        ]
        with Cutfile.open(self.cut_path, read_only=True) as f:
            for cli_args, take_ov, branch_ov in cases:
                py_plan = resolve_film(f, take_overrides=take_ov, branch_overrides=branch_ov)
                ts_proc = subprocess.run(
                    ["node", str(TS_CLI_PATH), "resolve", str(self.cut_path), *cli_args],
                    check=True,
                    capture_output=True,
                    text=True,
                )
                ts_plan = json.loads(ts_proc.stdout)
                self.assertEqual(py_plan, ts_plan, f"Parity mismatch for args={cli_args}")

    def test_blender_recipe_embed_and_extract(self) -> None:
        script = 'import bpy\n\ndef build_scene(ctx):\n    pass\n'
        with tempfile.TemporaryDirectory() as tmpdir:
            cut_path = Path(tmpdir) / "blender_py.cut"
            with Cutfile.create(cut_path, film_id="py_blender", root_sequence_id="seq_root") as f:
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
                self.assertEqual(extracted["asset"].kind, "3d")
                self.assertEqual(extracted["asset"].engine, "blender")
                self.assertEqual(extracted["asset"].blob_sha256, sha)


if __name__ == "__main__":
    unittest.main()
