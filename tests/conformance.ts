/**
 * Cutfile (.cut) Conformance & High-Scale Stress Test Suite
 *
 * Run:
 *   node --no-warnings cutfile/tests/conformance.ts
 *
 * Covers:
 *   1. Exact Rational Math Suite (23.976 / 29.97 / 59.94 / 48kHz / 10-hour zero-drift / J-cut clamp / div-by-zero)
 *   2. Header & Schema Conformance (CUT1 magic header, user_version, foreign keys, CHECK constraints)
 *   3. Resolver Edge Cases (cycles, nested branches, retimed media, event fallback, inactive-branch drop, trailing L-cut, deep op DAG)
 *   4. High-Scale Stress Benchmark (100,000 events, 500 spans / 1,000 takes, 10 branch points, 50 overlays; <50ms resolution & exact reflow)
 *   5. Revisions (commitRevision, listRevisions, checkoutRevision, undoRevision; blobs & events preserved)
 *   6. Blender 3D Recipes & External Render Locks
 *   7. Multi-Step Persistent Revisions & Blob GC (reopen head persistence, multi-step undo, gcBlobs, dump/load revisions)
 *   8. Doctor, NLE Exporters (OTIO / FCPXML / SRT) & Declarative Authoring SDK (applyEditPatch commit & rollback)
 *   9. Audio Retiming, BS.1770 LUFS Normalization & Blender Trust Gate
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { addBeat, addCodeOverlay, applyEditPatch } from "../ts/author.ts";
import {
  attachBlenderRender,
  embedBlenderRecipe,
  exportBlenderProject,
  extractBlenderRecipe,
  listBlenderNodes,
  renderBlenderNode,
} from "../ts/blender.ts";
import { compileAudioInRam, encodeWav16, measureIntegratedLufs } from "../ts/compile-audio.ts";
import { diagnoseCutfile, gcCutfile } from "../ts/doctor.ts";
import { exportFcpxml, exportOtio, exportSrt } from "../ts/export.ts";
import { dumpFilmToJson, loadFilmFromJson } from "../ts/inspect.ts";
import { verifyLocks } from "../ts/locks.ts";
import { RationalTime } from "../ts/rational.ts";
import { resolveFilm } from "../ts/resolve.ts";
import { Cutfile } from "../ts/store.ts";
import { CUTFILE_APP_ID, CUTFILE_USER_VERSION, type FilmConfig } from "../ts/types.ts";

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency Test Harness with Timing Telemetry
// ---------------------------------------------------------------------------

interface TestResult {
  suite: string;
  name: string;
  passed: boolean;
  ms: number;
  detail?: string;
  error?: unknown;
}

const results: TestResult[] = [];
let currentSuite = "";

function suite(name: string, fn: () => void): void {
  currentSuite = name;
  console.log(`\n━━━ ${name} ━━━`);
  fn();
}

function test(name: string, fn: () => string | void): void {
  const t0 = performance.now();
  try {
    const detail = fn();
    const ms = performance.now() - t0;
    results.push({ suite: currentSuite, name, passed: true, ms, detail: detail ?? undefined });
    const suffix = detail ? ` — ${detail}` : "";
    console.log(`  [PASS] ${name} (${ms.toFixed(2)}ms)${suffix}`);
  } catch (error) {
    const ms = performance.now() - t0;
    results.push({ suite: currentSuite, name, passed: false, ms, error });
    console.error(`  [FAIL] ${name} (${ms.toFixed(2)}ms)`);
    console.error(`         ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }
}

function makeDefaultFilm(id = "test_film", rootSequenceId = "seq_root"): Omit<FilmConfig, "schema_version"> {
  return {
    id,
    root_sequence_id: rootSequenceId,
    width: 1920,
    height: 1080,
    fps: { num: 24000, den: 1001 },
    color_space: "rec709",
    sample_rate: 48000,
    channels: 2,
    target_lufs: -14.0,
    meta: { title: id },
  };
}

function expectRationalEq(
  actual: [number, number] | RationalTime,
  expectedNum: number | bigint,
  expectedDen: number | bigint,
  label = ""
): void {
  const a = RationalTime.from(actual);
  const e = new RationalTime(expectedNum, expectedDen);
  assert.equal(
    a.eq(e),
    true,
    `${label ? label + ": " : ""}expected ${e.toString()}, got ${a.toString()}`
  );
}

// ---------------------------------------------------------------------------
// 1. Exact Rational Math Suite
// ---------------------------------------------------------------------------

suite("1. Exact Rational Math Suite", () => {
  test("Canonical GCD reduction & sign normalization", () => {
    const a = new RationalTime(48000, 2002);
    assert.equal(a.num, 24000n);
    assert.equal(a.den, 1001n);

    const negDen = new RationalTime(6, -40);
    assert.equal(negDen.num, -3n);
    assert.equal(negDen.den, 20n);

    const bothNeg = new RationalTime(-15, -25);
    assert.equal(bothNeg.num, 3n);
    assert.equal(bothNeg.den, 5n);

    const zero = new RationalTime(0, 999);
    assert.equal(zero.num, 0n);
    assert.equal(zero.den, 1n);
    assert.equal(zero.eq(RationalTime.ZERO), true);
  });

  test("Broadcast frame rates: 23.976, 29.97, 59.94 & 48kHz audio sample rounding", () => {
    const fps23976 = new RationalTime(24000, 1001);
    const fps2997 = new RationalTime(30000, 1001);
    const fps5994 = new RationalTime(60000, 1001);

    // 1-frame durations
    const frame23976 = RationalTime.ONE.div(fps23976); // 1001/24000 s
    const frame2997 = RationalTime.ONE.div(fps2997); // 1001/30000 s
    const frame5994 = RationalTime.ONE.div(fps5994); // 1001/60000 s

    expectRationalEq(frame23976, 1001, 24000, "23.976 frame dur");
    expectRationalEq(frame2997, 1001, 30000, "29.97 frame dur");
    expectRationalEq(frame5994, 1001, 60000, "59.94 frame dur");

    assert.equal(frame23976.toFrames(fps23976), 1);
    assert.equal(frame2997.toFrames(fps2997), 1);
    assert.equal(frame5994.toFrames(fps5994), 1);

    // 1001/1000 seconds = exactly 24, 30, 60 frames respectively
    const oneNominalSec = new RationalTime(1001, 1000);
    assert.equal(oneNominalSec.toFrames(fps23976), 24);
    assert.equal(oneNominalSec.toFrames(fps2997), 30);
    assert.equal(oneNominalSec.toFrames(fps5994), 60);

    // 48kHz audio sample counts:
    // 23.976: 1001/24000 * 48000 = exact 2002 samples/frame
    assert.equal(frame23976.toSamples(48000), 2002);

    // 29.97: 1001/30000 * 48000 = 1601.6 -> rounds to 1602; 5-frame NTSC cadence = exact 8008 samples
    assert.equal(frame2997.toSamples(48000), 1602);
    const fiveFrames2997 = frame2997.mul(new RationalTime(5, 1));
    assert.equal(fiveFrames2997.toSamples(48000), 8008);
    // Verify 5-frame cumulative cadence (1602, 1601, 1602, 1601, 1602) via rational boundary deltas
    const cadence2997: number[] = [];
    for (let f = 0; f < 5; f++) {
      const s0 = frame2997.mul(new RationalTime(f, 1)).toSamples(48000);
      const s1 = frame2997.mul(new RationalTime(f + 1, 1)).toSamples(48000);
      cadence2997.push(s1 - s0);
    }
    assert.deepEqual(cadence2997, [1602, 1601, 1602, 1601, 1602]);

    // 59.94: 1001/60000 * 48000 = 800.8 -> rounds to 801; 5 frames = exact 4004 samples
    assert.equal(frame5994.toSamples(48000), 801);
    assert.equal(frame5994.mul(new RationalTime(5, 1)).toSamples(48000), 4004);

    // SPEC example & half-away-from-zero rounding boundaries at 48kHz
    assert.equal(new RationalTime(60109440, 48000).toSamples(48000), 60109440);
    assert.equal(new RationalTime(1, 96000).toSamples(48000), 1); // +0.5 sample -> +1
    assert.equal(new RationalTime(-1, 96000).toSamples(48000), -1); // -0.5 sample -> -1
    assert.equal(new RationalTime(1, 96001).toSamples(48000), 0); // <0.5 sample -> 0
  });

  test("10-hour timeline exact frame & sample accumulation (864,000 frames @ 24000/1001, zero float drift)", () => {
    const fps = new RationalTime(24000, 1001);
    const oneFrame = new RationalTime(1001, 24000);
    const totalFramesTarget = 10 * 3600 * 24; // 864,000 frames

    let rationalAcc = RationalTime.ZERO;
    let floatAcc = 0;
    const floatFrame = 1001 / 24000;

    for (let i = 0; i < totalFramesTarget; i++) {
      rationalAcc = rationalAcc.add(oneFrame);
      floatAcc += floatFrame;
    }

    // 864,000 * (1001 / 24000) = 36 * 1001 = 36,036 exact seconds (36036/1)
    assert.equal(rationalAcc.num, 36036n);
    assert.equal(rationalAcc.den, 1n);
    assert.equal(rationalAcc.toFrames(fps), 864_000);
    assert.equal(rationalAcc.toSamples(48000), 36036 * 48000); // 1,729,728,000 exact samples
    assert.equal(rationalAcc.toSamples(48000), 864_000 * 2002);

    // Confirm IEEE-754 float accumulation actually drifted away from exact 36036.0
    const floatDriftSeconds = Math.abs(floatAcc - 36036);
    assert.ok(floatDriftSeconds > 0, "Expected IEEE-754 float sum to exhibit non-zero drift");

    return `exact=${rationalAcc.toString()}s (864,000 frames, 1,729,728,000 samples); float_drift=${floatDriftSeconds.toExponential(3)}s`;
  });

  test("Negative rational offsets & J-cut clamping at 0/1", () => {
    const negOffset = new RationalTime(-3, 2); // -1.5s J-cut
    assert.equal(negOffset.lt(RationalTime.ZERO), true);

    // Direct rational clamping
    const clampedAtOrigin = RationalTime.ZERO.add(negOffset).max(RationalTime.ZERO);
    expectRationalEq(clampedAtOrigin, 0, 1, "clamped J-cut at 0/1");

    const unClampedMid = new RationalTime(5, 1).add(negOffset).max(RationalTime.ZERO);
    expectRationalEq(unClampedMid, 7, 2, "mid-timeline J-cut");

    // End-to-end resolver J-cut clamping on Span 0 vs Span 1
    const rxd = Cutfile.create(":memory:", makeDefaultFilm("jcut_test"));
    try {
      rxd.putSpan("s0", "t1");
      rxd.putTake("s0", "t1", { num: 5, den: 1 }, [{ id: "n_s0", kind: "card" }]);
      rxd.putSpan("s1", "t1");
      rxd.putTake("s1", "t1", { num: 5, den: 1 }, [{ id: "n_s1", kind: "card" }]);
      rxd.appendSequenceItem("seq_root", "span", "s0");
      rxd.appendSequenceItem("seq_root", "span", "s1");

      // J-cut before Span 0 (0 - 3/2 = -3/2 -> clamped to 0/1)
      rxd.putOverlay({
        id: "ov_jcut_clamp",
        layer: 10,
        start_ref_span_id: "s0",
        start_edge: "start",
        start_offset: { num: -3, den: 2 },
        duration: { num: 2, den: 1 },
        node: { id: "n_ov0", kind: "card" },
      });

      // J-cut before Span 1 (5 - 3/2 = 7/2)
      rxd.putOverlay({
        id: "ov_jcut_mid",
        layer: 10,
        start_ref_span_id: "s1",
        start_edge: "start",
        start_offset: { num: -3, den: 2 },
        duration: { num: 2, den: 1 },
        node: { id: "n_ov1", kind: "card" },
      });

      const plan = resolveFilm(rxd);
      const ov0 = plan.overlays.find((o) => o.overlay_id === "ov_jcut_clamp")!;
      const ov1 = plan.overlays.find((o) => o.overlay_id === "ov_jcut_mid")!;
      expectRationalEq(ov0.start, 0, 1, "ov_jcut_clamp start");
      expectRationalEq(ov0.end, 2, 1, "ov_jcut_clamp end");
      expectRationalEq(ov1.start, 7, 2, "ov_jcut_mid start");
      expectRationalEq(ov1.end, 11, 2, "ov_jcut_mid end");
    } finally {
      rxd.close();
    }
  });

  test("Division by zero and zero denominator throw RangeError", () => {
    assert.throws(() => new RationalTime(1, 0), RangeError);
    assert.throws(() => new RationalTime(0, 0), RangeError);
    assert.throws(() => new RationalTime(1n, 0n), RangeError);
    assert.throws(() => new RationalTime(5, 2).div(RationalTime.ZERO), RangeError);
    assert.throws(() => new RationalTime(0, 1).div(new RationalTime(0, 7)), RangeError);
  });
});

// ---------------------------------------------------------------------------
// 2. Header & Schema Conformance
// ---------------------------------------------------------------------------

suite("2. Header & Schema Conformance", () => {
  test("Binary SQLite header magic (CUT1 = 0x43555431, user_version = 1) & valid round-trip open", () => {
    const dir = mkdtempSync(join(tmpdir(), "rxd-hdr-"));
    try {
      const validPath = join(dir, "valid.cut");
      const created = Cutfile.create(validPath, makeDefaultFilm("hdr_valid"));
      created.close();

      // Inspect raw 100-byte SQLite header per SPEC.md
      const raw = readFileSync(validPath);
      const magic = raw.subarray(0, 16).toString("utf8");
      assert.equal(magic, "SQLite format 3\0");
      const userVersion = raw.readUInt32BE(60);
      const appId = raw.readUInt32BE(68);
      assert.equal(userVersion, CUTFILE_USER_VERSION);
      assert.equal(appId, CUTFILE_APP_ID);
      assert.equal(raw.subarray(68, 72).toString("ascii"), "CUT1");

      const reopened = Cutfile.open(validPath, { readOnly: true });
      try {
        const film = reopened.getFilm();
        assert.equal(film.id, "hdr_valid");
        assert.equal(film.schema_version, "cutfile/v1");
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Rejects non-Cutfile SQLite DB (wrong application_id)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rxd-badapp-"));
    try {
      const plainPath = join(dir, "plain.sqlite");
      const db1 = new DatabaseSync(plainPath);
      db1.exec("CREATE TABLE dummy (id INTEGER PRIMARY KEY); PRAGMA user_version = 1;");
      db1.close();
      assert.throws(() => Cutfile.open(plainPath), /Invalid Cutfile file.*application_id/i);

      const wrongAppPath = join(dir, "wrong_app.cut");
      const db2 = new DatabaseSync(wrongAppPath);
      db2.exec("PRAGMA application_id = 305419896; PRAGMA user_version = 1; CREATE TABLE t (x INT);"); // 0x12345678
      db2.close();
      assert.throws(() => Cutfile.open(wrongAppPath), /Invalid Cutfile file.*application_id/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Rejects wrong user_version (0 and 2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rxd-badver-"));
    try {
      for (const badVersion of [0, 2, 99]) {
        const p = join(dir, `v${badVersion}.cut`);
        const db = new DatabaseSync(p);
        db.exec(`PRAGMA application_id = ${CUTFILE_APP_ID}; PRAGMA user_version = ${badVersion}; CREATE TABLE t (x INT);`);
        db.close();
        assert.throws(() => Cutfile.open(p), /Unsupported Cutfile version/i);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Enforces foreign key constraints across all relational tables", () => {
    const rxd = Cutfile.create(":memory:", makeDefaultFilm("fk_test"));
    try {
      // Confirm PRAGMA foreign_keys = ON
      const fk = rxd.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
      assert.equal(fk.foreign_keys, 1);

      // 1. events.asset_id -> assets(id)
      assert.throws(() =>
        rxd.putEvent({
          id: "ev_orphan",
          asset_id: "nonexistent_asset",
          kind: "word",
          label: "ghost",
          in: { num: 0, den: 1 },
          out: { num: 1, den: 1 },
          meta: {},
        })
      );

      // 2. takes.span_id -> spans(id)
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO takes (id, span_id, duration_num, duration_den) VALUES ('t1', 'missing_span', 1, 1)`)
          .run()
      );

      // 3. branches.branch_point_id -> branch_points(id)
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO branches (id, branch_point_id, sequence_id) VALUES ('b1', 'missing_bp', 'seq_root')`)
          .run()
      );

      // 4. sequence_items.sequence_id -> sequences(id)
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO sequence_items (sequence_id, ord, item_kind, item_id) VALUES ('missing_seq', 0, 'span', 's0')`)
          .run()
      );

      // 5. nodes.asset_id -> assets(id) and nodes.parent_node_id -> nodes(id)
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO nodes (id, owner_kind, kind, asset_id) VALUES ('n1', 'take', 'media', 'missing_asset')`)
          .run()
      );
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO nodes (id, owner_kind, parent_node_id, kind) VALUES ('n2', 'node', 'missing_parent', 'card')`)
          .run()
      );

      // 6. overlays.start_ref_span_id -> spans(id)
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO overlays (id, start_ref_span_id, duration_num, duration_den) VALUES ('ov1', 'missing_span', 1, 1)`)
          .run()
      );

      // 7. locks.node_id -> nodes(id)
      assert.throws(() =>
        rxd.putLock({
          node_id: "missing_node",
          input_hash: "abc",
          blob_sha256: null,
          cached_uri: null,
          sha256: "def",
          meta: {},
        })
      );
    } finally {
      rxd.close();
    }
  });

  test("Enforces CHECK constraints on film, assets, events, takes, sequence_items, nodes, overlays", () => {
    const rxd = Cutfile.create(":memory:", makeDefaultFilm("check_test"));
    try {
      rxd.putAsset({ id: "a1", kind: "audio", meta: {} });
      rxd.putSpan("s1", "t1");

      // film: fps_num <= 0, width <= 0
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO film (id, root_sequence_id, fps_num, fps_den) VALUES ('bad_fps', 'seq_root', 0, 1)`)
          .run()
      );
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO film (id, root_sequence_id, width, height) VALUES ('bad_dim', 'seq_root', -1920, 1080)`)
          .run()
      );

      // assets: invalid kind, duration_den <= 0
      assert.throws(() =>
        rxd.db.prepare(`INSERT INTO assets (id, kind) VALUES ('bad_kind', 'hologram')`).run()
      );
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO assets (id, kind, duration_num, duration_den) VALUES ('bad_dur', 'audio', 10, 0)`)
          .run()
      );

      // events: in_den <= 0, out_den <= 0
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den) VALUES ('e1', 'a1', 'word', 'x', 1, 0, 2, 1)`)
          .run()
      );

      // takes: duration_num < 0, duration_den <= 0
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO takes (id, span_id, duration_num, duration_den) VALUES ('t_neg', 's1', -1, 1)`)
          .run()
      );
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO takes (id, span_id, duration_num, duration_den) VALUES ('t_zden', 's1', 1, 0)`)
          .run()
      );

      // sequence_items: invalid item_kind
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO sequence_items (sequence_id, ord, item_kind, item_id) VALUES ('seq_root', 0, 'track', 'x')`)
          .run()
      );

      // nodes: invalid kind, rate_num <= 0, rate_den <= 0
      assert.throws(() =>
        rxd.db.prepare(`INSERT INTO nodes (id, owner_kind, kind) VALUES ('n_bad', 'take', 'magic')`).run()
      );
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO nodes (id, owner_kind, kind, rate_num, rate_den) VALUES ('n_rate0', 'take', 'media', 0, 1)`)
          .run()
      );

      // overlays: invalid start_edge, neither duration nor end_ref_span_id, offset_den <= 0
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO overlays (id, start_ref_span_id, start_edge, duration_num, duration_den) VALUES ('ov_edge', 's1', 'middle', 1, 1)`)
          .run()
      );
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO overlays (id, start_ref_span_id) VALUES ('ov_noend', 's1')`)
          .run()
      );
      assert.throws(() =>
        rxd.db
          .prepare(`INSERT INTO overlays (id, start_ref_span_id, start_offset_num, start_offset_den, duration_num, duration_den) VALUES ('ov_zoff', 's1', 1, 0, 1, 1)`)
          .run()
      );
    } finally {
      rxd.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Resolver Edge Cases
// ---------------------------------------------------------------------------

suite("3. Resolver Edge Cases", () => {
  test("Cycle detection: direct and indirect sequence -> branch_point -> sequence throws cleanly", () => {
    // Direct 1-hop cycle: seq_root -> bp_self -> seq_root
    const rxd1 = Cutfile.create(":memory:", makeDefaultFilm("cycle_direct"));
    try {
      rxd1.putBranchPoint("bp_self", "loop");
      rxd1.putBranch("bp_self", "loop", "seq_root");
      rxd1.appendSequenceItem("seq_root", "branch_point", "bp_self");
      assert.throws(() => resolveFilm(rxd1), /Cycle detected in Cutfile sequences at 'seq_root'/);
    } finally {
      rxd1.close();
    }

    // Indirect 2-hop cycle: seq_root -> bp_a -> seq_b -> bp_b -> seq_root
    const rxd2 = Cutfile.create(":memory:", makeDefaultFilm("cycle_indirect"));
    try {
      rxd2.putSequence("seq_b");
      rxd2.putBranchPoint("bp_a", "to_b");
      rxd2.putBranch("bp_a", "to_b", "seq_b");
      rxd2.putBranchPoint("bp_b", "back_to_root");
      rxd2.putBranch("bp_b", "back_to_root", "seq_root");
      rxd2.appendSequenceItem("seq_root", "branch_point", "bp_a");
      rxd2.appendSequenceItem("seq_b", "branch_point", "bp_b");
      assert.throws(() => resolveFilm(rxd2), /Cycle detected in Cutfile sequences at 'seq_root'/);
    } finally {
      rxd2.close();
    }
  });

  test("Nested multi-level branches resolve cleanly and respect nested branchOverrides", () => {
    const rxd = Cutfile.create(":memory:", makeDefaultFilm("nested_branches"));
    try {
      // Spans
      const addSpan = (id: string, sec: number) => {
        rxd.putSpan(id, "t1");
        rxd.putTake(id, "t1", { num: sec, den: 1 }, [{ id: `n_${id}`, kind: "card" }]);
      };
      addSpan("s_intro", 2);
      addSpan("s_outer_a_pre", 3);
      addSpan("s_inner_1", 4);
      addSpan("s_inner_2", 7);
      addSpan("s_outer_b", 5);
      addSpan("s_outro", 1);

      // Sequences & nested branch points:
      // seq_root: s_intro -> bp_outer -> s_outro
      //   bp_outer.arm_a -> seq_outer_a: s_outer_a_pre -> bp_inner
      //     bp_inner.sub_1 -> seq_inner_1: s_inner_1
      //     bp_inner.sub_2 -> seq_inner_2: s_inner_2
      //   bp_outer.arm_b -> seq_outer_b: s_outer_b
      rxd.putSequence("seq_outer_a");
      rxd.putSequence("seq_outer_b");
      rxd.putSequence("seq_inner_1");
      rxd.putSequence("seq_inner_2");

      rxd.putBranchPoint("bp_outer", "arm_a");
      rxd.putBranch("bp_outer", "arm_a", "seq_outer_a");
      rxd.putBranch("bp_outer", "arm_b", "seq_outer_b");

      rxd.putBranchPoint("bp_inner", "sub_1");
      rxd.putBranch("bp_inner", "sub_1", "seq_inner_1");
      rxd.putBranch("bp_inner", "sub_2", "seq_inner_2");

      rxd.appendSequenceItem("seq_root", "span", "s_intro");
      rxd.appendSequenceItem("seq_root", "branch_point", "bp_outer");
      rxd.appendSequenceItem("seq_root", "span", "s_outro");

      rxd.appendSequenceItem("seq_outer_a", "span", "s_outer_a_pre");
      rxd.appendSequenceItem("seq_outer_a", "branch_point", "bp_inner");
      rxd.appendSequenceItem("seq_inner_1", "span", "s_inner_1");
      rxd.appendSequenceItem("seq_inner_2", "span", "s_inner_2");
      rxd.appendSequenceItem("seq_outer_b", "span", "s_outer_b");

      // Default: arm_a -> sub_1 (2 + 3 + 4 + 1 = 10s)
      const pDefault = resolveFilm(rxd);
      assert.deepEqual(
        pDefault.spans.map((s) => s.span_id),
        ["s_intro", "s_outer_a_pre", "s_inner_1", "s_outro"]
      );
      expectRationalEq(pDefault.duration, 10, 1, "default nested duration");
      assert.deepEqual(
        pDefault.branch_choices.map((b) => `${b.branch_point_id}:${b.branch_id}`),
        ["bp_outer:arm_a", "bp_inner:sub_1"]
      );

      // Override inner branch: arm_a -> sub_2 (2 + 3 + 7 + 1 = 13s)
      const pInnerOverride = resolveFilm(rxd, { branchOverrides: { bp_inner: "sub_2" } });
      assert.deepEqual(
        pInnerOverride.spans.map((s) => s.span_id),
        ["s_intro", "s_outer_a_pre", "s_inner_2", "s_outro"]
      );
      expectRationalEq(pInnerOverride.duration, 13, 1, "inner override duration");
      expectRationalEq(pInnerOverride.spans[3].start, 12, 1, "outro shifted to 12s");

      // Override outer branch: arm_b (bypasses bp_inner; 2 + 5 + 1 = 8s)
      const pOuterOverride = resolveFilm(rxd, { branchOverrides: { bp_outer: "arm_b", bp_inner: "sub_2" } });
      assert.deepEqual(
        pOuterOverride.spans.map((s) => s.span_id),
        ["s_intro", "s_outer_b", "s_outro"]
      );
      expectRationalEq(pOuterOverride.duration, 8, 1, "outer override duration");
      assert.deepEqual(
        pOuterOverride.branch_choices.map((b) => `${b.branch_point_id}:${b.branch_id}`),
        ["bp_outer:arm_b"]
      );
    } finally {
      rxd.close();
    }
  });

  test("Retimed media (rate = 1/2 slow-mo, rate = 2/1 speed-up, rate = 3/2) maps event timestamps accurately", () => {
    const rxd = Cutfile.create(":memory:", makeDefaultFilm("retimed_media"));
    try {
      rxd.putAsset({ id: "cam_a", kind: "av", duration: { num: 60, den: 1 }, meta: {} });
      rxd.putEvent({
        id: "ev_slow",
        asset_id: "cam_a",
        kind: "action",
        label: "drop",
        in: { num: 11, den: 1 },
        out: { num: 12, den: 1 },
        meta: {},
      });
      rxd.putEvent({
        id: "ev_fast",
        asset_id: "cam_a",
        kind: "action",
        label: "snap",
        in: { num: 13, den: 1 },
        out: { num: 15, den: 1 },
        meta: {},
      });
      rxd.putEvent({
        id: "ev_frac",
        asset_id: "cam_a",
        kind: "beat",
        label: "bar2",
        in: { num: 1, den: 1 },
        out: { num: 2, den: 1 },
        meta: {},
      });

      // s_pad: [0, 2]
      rxd.putSpan("s_pad", "t1");
      rxd.putTake("s_pad", "t1", { num: 2, den: 1 }, [{ id: "n_pad", kind: "card" }]);

      // s_slow: [2, 10], media in=10, out=14, rate=1/2 (4s source -> 8s timeline)
      rxd.putSpan("s_slow", "t1");
      rxd.putTake("s_slow", "t1", { num: 8, den: 1 }, [
        { id: "n_slow", kind: "media", asset_id: "cam_a", in: { num: 10, den: 1 }, out: { num: 14, den: 1 }, rate: { num: 1, den: 2 } },
      ]);

      // s_fast: [10, 14], media in=10, out=18, rate=2/1 (8s source -> 4s timeline)
      rxd.putSpan("s_fast", "t1");
      rxd.putTake("s_fast", "t1", { num: 4, den: 1 }, [
        { id: "n_fast", kind: "media", asset_id: "cam_a", in: { num: 10, den: 1 }, out: { num: 18, den: 1 }, rate: { num: 2, den: 1 } },
      ]);

      // s_frac: [14, 18], media in=0, out=6, rate=3/2 (6s source -> 4s timeline)
      rxd.putSpan("s_frac", "t1");
      rxd.putTake("s_frac", "t1", { num: 4, den: 1 }, [
        { id: "n_frac", kind: "media", asset_id: "cam_a", in: { num: 0, den: 1 }, out: { num: 6, den: 1 }, rate: { num: 3, den: 2 } },
      ]);

      rxd.appendSequenceItem("seq_root", "span", "s_pad");
      rxd.appendSequenceItem("seq_root", "span", "s_slow");
      rxd.appendSequenceItem("seq_root", "span", "s_fast");
      rxd.appendSequenceItem("seq_root", "span", "s_frac");

      // Slow-mo anchors: start -> 2 + (11-10)/(1/2) = 4/1; end -> 2 + (12-10)/(1/2) = 6/1
      rxd.putOverlay({
        id: "ov_slow_start",
        layer: 10,
        start_ref_span_id: "s_slow",
        start_event_id: "ev_slow",
        start_edge: "start",
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_ss", kind: "card" },
      });
      rxd.putOverlay({
        id: "ov_slow_end",
        layer: 10,
        start_ref_span_id: "s_slow",
        start_event_id: "ev_slow",
        start_edge: "end",
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_se", kind: "card" },
      });

      // Speed-up anchors: start -> 10 + (13-10)/2 = 23/2; end -> 10 + (15-10)/2 = 25/2
      rxd.putOverlay({
        id: "ov_fast_start",
        layer: 10,
        start_ref_span_id: "s_fast",
        start_event_id: "ev_fast",
        start_edge: "start",
        duration: { num: 1, den: 2 },
        node: { id: "n_ov_fs", kind: "card" },
      });
      rxd.putOverlay({
        id: "ov_fast_end",
        layer: 10,
        start_ref_span_id: "s_fast",
        start_event_id: "ev_fast",
        start_edge: "end",
        duration: { num: 1, den: 2 },
        node: { id: "n_ov_fe", kind: "card" },
      });

      // Fractional 3/2 rate anchor: 14 + (1-0)/(3/2) = 14 + 2/3 = 44/3 (exact repeating decimal!)
      rxd.putOverlay({
        id: "ov_frac",
        layer: 10,
        start_ref_span_id: "s_frac",
        start_event_id: "ev_frac",
        start_edge: "start",
        duration: { num: 1, den: 3 },
        node: { id: "n_ov_fr", kind: "card" },
      });

      const plan = resolveFilm(rxd);
      assert.equal(plan.warnings.length, 0);

      const byId = new Map(plan.overlays.map((o) => [o.overlay_id, o]));
      expectRationalEq(byId.get("ov_slow_start")!.start, 4, 1, "2x slow-mo start");
      expectRationalEq(byId.get("ov_slow_end")!.start, 6, 1, "2x slow-mo end");
      expectRationalEq(byId.get("ov_fast_start")!.start, 23, 2, "2x speed-up start");
      expectRationalEq(byId.get("ov_fast_end")!.start, 25, 2, "2x speed-up end");
      expectRationalEq(byId.get("ov_frac")!.start, 44, 3, "1.5x exact rational start");
      expectRationalEq(byId.get("ov_frac")!.end, 15, 1, "1.5x exact rational end");
    } finally {
      rxd.close();
    }
  });

  test("Out-of-range event fallback emits warning and uses start_fallback_offset cleanly", () => {
    const rxd = Cutfile.create(":memory:", makeDefaultFilm("event_fallback"));
    try {
      rxd.putAsset({ id: "voice", kind: "audio", duration: { num: 20, den: 1 }, meta: {} });
      rxd.putEvent({
        id: "w_late",
        asset_id: "voice",
        kind: "word",
        label: "punchline",
        in: { num: 8, den: 1 },
        out: { num: 9, den: 1 },
        meta: {},
      });
      rxd.putEvent({
        id: "w_early",
        asset_id: "voice",
        kind: "word",
        label: "setup",
        in: { num: 1, den: 1 },
        out: { num: 2, den: 1 },
        meta: {},
      });

      rxd.putSpan("s_pad", "t1");
      rxd.putTake("s_pad", "t1", { num: 3, den: 1 }, [{ id: "n_pad", kind: "card" }]);

      rxd.putSpan("s_main", "t_full");
      rxd.putTake("s_main", "t_full", { num: 10, den: 1 }, [
        { id: "n_full", kind: "media", asset_id: "voice", in: { num: 0, den: 1 }, out: { num: 10, den: 1 } },
      ]);
      // Trimmed take [3, 7] excludes both w_early (1..2) and w_late (8..9)
      rxd.putTake("s_main", "t_trim", { num: 4, den: 1 }, [
        { id: "n_trim", kind: "media", asset_id: "voice", in: { num: 3, den: 1 }, out: { num: 7, den: 1 } },
      ]);

      rxd.appendSequenceItem("seq_root", "span", "s_pad");
      rxd.appendSequenceItem("seq_root", "span", "s_main");

      rxd.putOverlay({
        id: "ov_late",
        layer: 10,
        start_ref_span_id: "s_main",
        start_event_id: "w_late",
        start_edge: "start",
        start_fallback_offset: { num: 3, den: 2 },
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_late", kind: "card" },
      });
      rxd.putOverlay({
        id: "ov_early",
        layer: 10,
        start_ref_span_id: "s_main",
        start_event_id: "w_early",
        start_edge: "start",
        start_fallback_offset: { num: 1, den: 4 },
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_early", kind: "card" },
      });
      rxd.putOverlay({
        id: "ov_no_fallback",
        layer: 10,
        start_ref_span_id: "s_main",
        start_event_id: "w_late",
        start_edge: "start",
        start_fallback_offset: null,
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_nofb", kind: "card" },
      });

      // Full take: all 3 resolve directly from events with zero warnings
      const planFull = resolveFilm(rxd);
      assert.equal(planFull.warnings.length, 0);
      assert.equal(planFull.overlays.length, 3);
      for (const ov of planFull.overlays) {
        assert.equal(ov.anchor_source, "event");
      }

      // Trimmed take: emits warnings, falls back to start_fallback_offset (span starts at 3/1), drops no-fallback overlay
      const planTrim = resolveFilm(rxd, { takeOverrides: { s_main: "t_trim" } });
      assert.equal(planTrim.warnings.length, 3);
      assert.ok(planTrim.warnings.every((w) => w.includes("lies outside active take")));
      assert.equal(planTrim.overlays.length, 2);

      const ovLate = planTrim.overlays.find((o) => o.overlay_id === "ov_late")!;
      const ovEarly = planTrim.overlays.find((o) => o.overlay_id === "ov_early")!;
      assert.equal(ovLate.anchor_source, "fallback");
      assert.equal(ovEarly.anchor_source, "fallback");
      expectRationalEq(ovLate.start, 9, 2, "ov_late fallback 3 + 3/2");
      expectRationalEq(ovEarly.start, 13, 4, "ov_early fallback 3 + 1/4");
    } finally {
      rxd.close();
    }
  });

  test("Inactive-branch overlay drops cleanly with zero warnings or errors", () => {
    const rxd = Cutfile.create(":memory:", makeDefaultFilm("inactive_branch_drop"));
    try {
      rxd.putSequence("seq_a");
      rxd.putSequence("seq_b");
      rxd.putSpan("s_a", "t1");
      rxd.putTake("s_a", "t1", { num: 4, den: 1 }, [{ id: "n_a", kind: "card" }]);
      rxd.putSpan("s_b", "t1");
      rxd.putTake("s_b", "t1", { num: 6, den: 1 }, [{ id: "n_b", kind: "card" }]);

      rxd.putBranchPoint("bp_1", "branch_a");
      rxd.putBranch("bp_1", "branch_a", "seq_a");
      rxd.putBranch("bp_1", "branch_b", "seq_b");
      rxd.appendSequenceItem("seq_root", "branch_point", "bp_1");
      rxd.appendSequenceItem("seq_a", "span", "s_a");
      rxd.appendSequenceItem("seq_b", "span", "s_b");

      rxd.putOverlay({
        id: "ov_only_on_b",
        layer: 15,
        start_ref_span_id: "s_b",
        start_edge: "start",
        start_offset: { num: 1, den: 1 },
        duration: { num: 2, den: 1 },
        node: { id: "n_ov_b", kind: "card" },
      });

      // Active = branch_a -> overlay on s_b drops silently
      const planA = resolveFilm(rxd);
      assert.equal(planA.overlays.length, 0);
      assert.equal(planA.warnings.length, 0);

      // Switch to branch_b -> overlay activates cleanly
      const planB = resolveFilm(rxd, { branchOverrides: { bp_1: "branch_b" } });
      assert.equal(planB.overlays.length, 1);
      assert.equal(planB.warnings.length, 0);
      expectRationalEq(planB.overlays[0].start, 1, 1);
      expectRationalEq(planB.overlays[0].end, 3, 1);
    } finally {
      rxd.close();
    }
  });

  test("Trailing L-cut overlay extends film plan.duration past last span", () => {
    const rxd = Cutfile.create(":memory:", makeDefaultFilm("trailing_lcut"));
    try {
      rxd.putSpan("s_last", "t1");
      rxd.putTake("s_last", "t1", { num: 10, den: 1 }, [{ id: "n_last", kind: "card" }]);
      rxd.appendSequenceItem("seq_root", "span", "s_last");

      // L-cut starts 1s before end of s_last (t=9) and lasts 4s -> ends at t=13
      rxd.putOverlay({
        id: "ov_lcut_tail",
        layer: 20,
        start_ref_span_id: "s_last",
        start_edge: "end",
        start_offset: { num: -1, den: 1 },
        duration: { num: 4, den: 1 },
        node: { id: "n_lcut", kind: "card" },
      });

      const plan = resolveFilm(rxd);
      expectRationalEq(plan.spans[0].end, 10, 1, "last span end");
      expectRationalEq(plan.overlays[0].start, 9, 1, "L-cut start");
      expectRationalEq(plan.overlays[0].end, 13, 1, "L-cut end");
      expectRationalEq(plan.duration, 13, 1, "extended film duration");
      assert.equal(plan.duration_seconds, 13);
    } finally {
      rxd.close();
    }
  });

  test("Deep 3-level nested op DAG (audio.gain -> audio.fade -> media) resolves word-event anchor & compiles PCM", () => {
    const rxd = Cutfile.create(":memory:", makeDefaultFilm("deep_op_dag"));
    try {
      // Embed a deterministic 16-bit 48kHz stereo WAV sine wave (15s) as a content-addressed blob
      const sr = 48000;
      const ch = 2;
      const totalSamples = 15 * sr;
      const pcm = new Float32Array(totalSamples * ch);
      for (let f = 0; f < totalSamples; f++) {
        const s = 0.5 * Math.sin((2 * Math.PI * 440 * f) / sr);
        pcm[f * 2] = s;
        pcm[f * 2 + 1] = s;
      }
      const wavBytes = encodeWav16(pcm, sr, ch);
      const blobHash = rxd.putBlob(wavBytes, "audio/wav");

      rxd.putAsset({
        id: "dialogue_wav",
        kind: "audio",
        blob_sha256: blobHash,
        sample_rate: sr,
        channels: ch,
        duration: { num: 15, den: 1 },
        meta: {},
      });

      rxd.putEvent({
        id: "w_key",
        asset_id: "dialogue_wav",
        kind: "word",
        label: "cutfile",
        in: { num: 8, den: 1 },
        out: { num: 9, den: 1 },
        meta: {},
      });

      rxd.putSpan("s_intro", "t1");
      rxd.putTake("s_intro", "t1", { num: 2, den: 1 }, [{ id: "n_intro", kind: "card" }]);

      // 3-level nested op DAG: audio.gain -> audio.fade -> media (in=5, out=10, dur=5)
      rxd.putSpan("s_diag", "t1");
      rxd.putTake("s_diag", "t1", { num: 5, den: 1 }, [
        {
          id: "n_gain",
          kind: "op",
          op_name: "audio.gain",
          params: { db: -6 },
          inputs: [
            {
              id: "n_fade",
              kind: "op",
              op_name: "audio.fade",
              params: { in: [1, 10], out: [1, 10] },
              inputs: [
                {
                  id: "n_media",
                  kind: "media",
                  asset_id: "dialogue_wav",
                  in: { num: 5, den: 1 },
                  out: { num: 10, den: 1 },
                },
              ],
            },
          ],
        },
      ]);

      rxd.appendSequenceItem("seq_root", "span", "s_intro");
      rxd.appendSequenceItem("seq_root", "span", "s_diag");

      // Anchor overlay to word event inside 3-level deep media leaf:
      // s_diag starts at 2/1, media.in = 5/1, word.in = 8/1 => timeline = 2 + (8 - 5) = 5/1
      rxd.putOverlay({
        id: "ov_word_deep",
        layer: 10,
        start_ref_span_id: "s_diag",
        start_event_id: "w_key",
        start_edge: "start",
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_deep", kind: "card", params: { room_tone: false } },
      });

      const plan = resolveFilm(rxd);
      assert.equal(plan.warnings.length, 0);

      // Verify 3-level DAG preserved
      const rootNode = plan.spans[1].nodes[0];
      assert.equal(rootNode.op_name, "audio.gain");
      assert.equal(rootNode.inputs[0].op_name, "audio.fade");
      assert.equal(rootNode.inputs[0].inputs[0].kind, "media");
      assert.equal(rootNode.inputs[0].inputs[0].asset_id, "dialogue_wav");

      // Verify recursive findMediaNodeForAsset resolved the word event accurately
      assert.equal(plan.overlays.length, 1);
      assert.equal(plan.overlays[0].anchor_source, "event");
      expectRationalEq(plan.overlays[0].start, 5, 1, "deep DAG word-event anchor start");
      expectRationalEq(plan.overlays[0].end, 6, 1, "deep DAG word-event anchor end");

      // Sanity-check in-RAM audio compiler evaluates the 3-level op DAG cleanly
      const audio = compileAudioInRam(rxd, plan);
      assert.equal(audio.totalFrames, 7 * sr);
      assert.ok(audio.wavBuffer.byteLength === 44 + 7 * sr * ch * 2);
      return `anchor=5/1, audio_compile=${audio.ramCompileMs.toFixed(2)}ms`;
    } finally {
      rxd.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. High-Scale Stress Benchmark
// ---------------------------------------------------------------------------

interface StressMetrics {
  buildMs: number;
  eventCount: number;
  spanCount: number;
  takeCount: number;
  branchPointCount: number;
  overlayCount: number;
  coldResolveMs: number;
  warmResolveMs: number;
  branchOverrideMs: number;
  takeReflowMs: number;
}

let stressMetrics: StressMetrics | null = null;

suite("4. High-Scale Stress Benchmark (100k events, 500 spans / 1k takes, 10 branch points, 50 overlays)", () => {
  test("Build in-memory .cut, resolve <50ms, branch-override <50ms, and verify exact overlay reflow", () => {
    const TOTAL_EVENTS = 100_000;
    const ROOT_SPANS = 300;
    const BRANCH_POINTS = 10;
    const SPANS_PER_ARM = 10; // 10 branch points * 2 arms * 10 spans = 200 branch spans => 500 total spans!
    const OVERLAY_COUNT = 50;

    const rxd = Cutfile.create(":memory:", makeDefaultFilm("stress_100k"));
    try {
      const tBuild0 = performance.now();

      rxd.db.exec("BEGIN TRANSACTION;");
      try {
        // 1. Primary AV asset with 100,000 indexed events (50,000s timeline span, 0.5s per word)
        rxd.putAsset({
          id: "master_av",
          kind: "av",
          uri: "media/master_av.mov",
          fps: { num: 24000, den: 1001 },
          sample_rate: 48000,
          channels: 2,
          duration: { num: 50_000, den: 1 },
          meta: {},
        });

        // Bulk insert 100,000 events with prepared statement inside transaction
        const insertEvent = rxd.db.prepare(`
          INSERT INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta)
          VALUES (?, 'master_av', 'word', ?, ?, 2, ?, 2, '{}')
        `);
        for (let i = 0; i < TOTAL_EVENTS; i++) {
          // Event i covers [i/2, (i+1)/2] seconds
          insertEvent.run(`ev_${i}`, `w${i}`, i, i + 1);
        }

        // Prepared statements for spans, takes, nodes, sequence_items, branches, overlays
        const insertSpan = rxd.db.prepare(`INSERT INTO spans (id, active_take_id, meta) VALUES (?, 'take_1', '{}')`);
        const insertTake = rxd.db.prepare(
          `INSERT INTO takes (id, span_id, duration_num, duration_den, meta) VALUES (?, ?, ?, ?, '{}')`
        );
        const insertNode = rxd.db.prepare(`
          INSERT INTO nodes (
            id, owner_kind, span_id, take_id, overlay_id, parent_node_id, ord,
            kind, layer, asset_id, in_num, in_den, out_num, out_den, rate_num, rate_den, params, meta
          ) VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, 1, 1, '{}', '{}')
        `);
        const insertSeq = rxd.db.prepare(`INSERT INTO sequences (id, meta) VALUES (?, '{}')`);
        const insertSeqItem = rxd.db.prepare(
          `INSERT INTO sequence_items (sequence_id, ord, item_kind, item_id) VALUES (?, ?, ?, ?)`
        );
        const insertBP = rxd.db.prepare(`INSERT INTO branch_points (id, active_branch_id, meta) VALUES (?, 'arm_a', '{}')`);
        const insertBranch = rxd.db.prepare(
          `INSERT INTO branches (id, branch_point_id, sequence_id, meta) VALUES (?, ?, ?, '{}')`
        );
        const insertOverlay = rxd.db.prepare(`
          INSERT INTO overlays (
            id, layer, start_ref_span_id, start_event_id, start_edge,
            start_offset_num, start_offset_den, start_fallback_num, start_fallback_den,
            duration_num, duration_den, meta
          ) VALUES (?, 10, ?, ?, 'start', 0, 1, 0, 1, 1, 1, '{}')
        `);

        // 2. Build 300 root spans interleaved with 10 branch points (every 30 spans),
        //    where each branch point has 2 competing 10-span arms (200 branch spans -> 500 spans, 1,000 takes total).
        //    For span_000:
        //      take_1: duration = 5/1,  media in = 0/1, out = 5/1   (contains ev_6 at [3, 3.5] -> timeline 3/1)
        //      take_2: duration = 12/1, media in = 2/1, out = 14/1  (contains ev_6 at [3, 3.5] -> timeline 1/1; shifts downstream spans by +7/1!)
        let rootOrd = 0;
        let nextBp = 0;

        const createSpanWithTwoTakes = (spanIdx: number, spanId: string, baseSec: number, dur1 = 5, dur2 = 7) => {
          insertSpan.run(spanId);
          if (spanIdx === 0) {
            // Span 0: take_1 = 5s [0..5], take_2 = 12s [2..14] (+7s ripple, -2s intra-span media-in shift)
            insertTake.run("take_1", spanId, 5, 1);
            insertNode.run(`n_${spanId}_t1`, "take", spanId, "take_1", null, "media", 0, "master_av", 0, 1, 5, 1);
            insertTake.run("take_2", spanId, 12, 1);
            insertNode.run(`n_${spanId}_t2`, "take", spanId, "take_2", null, "media", 0, "master_av", 2, 1, 14, 1);
          } else {
            insertTake.run("take_1", spanId, dur1, 1);
            insertNode.run(
              `n_${spanId}_t1`,
              "take",
              spanId,
              "take_1",
              null,
              "media",
              0,
              "master_av",
              baseSec,
              1,
              baseSec + dur1,
              1
            );
            insertTake.run("take_2", spanId, dur2, 1);
            insertNode.run(
              `n_${spanId}_t2`,
              "take",
              spanId,
              "take_2",
              null,
              "media",
              0,
              "master_av",
              baseSec,
              1,
              baseSec + dur2,
              1
            );
          }
        };

        let nextSourceSlot = ROOT_SPANS;
        for (let i = 0; i < ROOT_SPANS; i++) {
          const spanId = `span_${String(i).padStart(3, "0")}`;
          createSpanWithTwoTakes(i, spanId, i * 10);
          insertSeqItem.run("seq_root", rootOrd++, "span", spanId);

          if ((i + 1) % 30 === 0 && nextBp < BRANCH_POINTS) {
            const bpId = `bp_${nextBp}`;
            const seqA = `seq_bp_${nextBp}_a`;
            const seqB = `seq_bp_${nextBp}_b`;

            insertSeq.run(seqA);
            insertSeq.run(seqB);
            insertBP.run(bpId);
            insertBranch.run("arm_a", bpId, seqA);
            insertBranch.run("arm_b", bpId, seqB);

            // arm_a: 10 spans * 5s = 50s; arm_b: 10 spans * 8s = 80s (+30s delta per branch point!)
            for (let j = 0; j < SPANS_PER_ARM; j++) {
              const spanAId = `span_bp_${nextBp}_a_${j}`;
              const spanBId = `span_bp_${nextBp}_b_${j}`;
              createSpanWithTwoTakes(-1, spanAId, nextSourceSlot++ * 10, 5, 7);
              createSpanWithTwoTakes(-1, spanBId, nextSourceSlot++ * 10, 8, 10);
              insertSeqItem.run(seqA, j, "span", spanAId);
              insertSeqItem.run(seqB, j, "span", spanBId);
            }

            insertSeqItem.run("seq_root", rootOrd++, "branch_point", bpId);
            nextBp++;
          }
        }

        // 3. Attach 50 event-anchored overlays spread across root spans (including span_000 and 49 downstream spans)
        for (let k = 0; k < OVERLAY_COUNT; k++) {
          const targetSpanIdx = k === 0 ? 0 : Math.min(ROOT_SPANS - 1, k * 6);
          const spanId = `span_${String(targetSpanIdx).padStart(3, "0")}`;
          // Event index at source_in + 3.0s => event id = (targetSpanIdx * 10 + 3) * 2
          const evIdx = (targetSpanIdx * 10 + 3) * 2;
          const ovId = `ov_${String(k).padStart(2, "0")}`;
          insertOverlay.run(ovId, spanId, `ev_${evIdx}`);
          insertNode.run(`n_${ovId}`, "overlay", null, null, ovId, "card", 10, null, null, null, null, null);
        }

        rxd.db.exec("COMMIT;");
      } catch (err) {
        rxd.db.exec("ROLLBACK;");
        throw err;
      }

      const buildMs = performance.now() - tBuild0;

      // Verify exact DB row counts
      const counts = {
        events: Number((rxd.db.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c),
        spans: Number((rxd.db.prepare("SELECT COUNT(*) AS c FROM spans").get() as { c: number }).c),
        takes: Number((rxd.db.prepare("SELECT COUNT(*) AS c FROM takes").get() as { c: number }).c),
        branchPoints: Number((rxd.db.prepare("SELECT COUNT(*) AS c FROM branch_points").get() as { c: number }).c),
        overlays: Number((rxd.db.prepare("SELECT COUNT(*) AS c FROM overlays").get() as { c: number }).c),
      };
      assert.equal(counts.events, 100_000);
      assert.equal(counts.spans, 500);
      assert.equal(counts.takes, 1_000);
      assert.equal(counts.branchPoints, 10);
      assert.equal(counts.overlays, 50);

      // Measure 1: Cold full resolution
      const tCold0 = performance.now();
      const basePlan = resolveFilm(rxd);
      const coldResolveMs = performance.now() - tCold0;

      // Measure 2: Warm full resolution (steady-state JIT)
      const tWarm0 = performance.now();
      const warmPlan = resolveFilm(rxd);
      const warmResolveMs = performance.now() - tWarm0;

      // Measure 3: Branch override switch (switch all 10 branch points to arm_b -> +30s each = +300s total!)
      const branchOverrides: Record<string, string> = {};
      for (let b = 0; b < BRANCH_POINTS; b++) {
        branchOverrides[`bp_${b}`] = "arm_b";
      }
      const tBranch0 = performance.now();
      const branchPlan = resolveFilm(rxd, { branchOverrides });
      const branchOverrideMs = performance.now() - tBranch0;

      // Measure 4: Switch Span 0 to Take 2 and verify exact overlay reflow!
      const tReflow0 = performance.now();
      const reflowPlan = resolveFilm(rxd, { takeOverrides: { span_000: "take_2" } });
      const takeReflowMs = performance.now() - tReflow0;

      stressMetrics = {
        buildMs,
        eventCount: counts.events,
        spanCount: counts.spans,
        takeCount: counts.takes,
        branchPointCount: counts.branchPoints,
        overlayCount: counts.overlays,
        coldResolveMs,
        warmResolveMs,
        branchOverrideMs,
        takeReflowMs,
      };

      const activeSpans = ROOT_SPANS + BRANCH_POINTS * SPANS_PER_ARM; // 400 active spans
      assert.equal(basePlan.warnings.length, 0);
      assert.equal(basePlan.spans.length, activeSpans);
      assert.equal(basePlan.branch_choices.length, 10);
      assert.equal(basePlan.overlays.length, 50);
      assert.ok(basePlan.overlays.every((o) => o.anchor_source === "event"));
      expectRationalEq(basePlan.duration, activeSpans * 5, 1, "base duration 2000/1");
      assert.deepEqual(warmPlan.duration, basePlan.duration);

      assert.equal(branchPlan.warnings.length, 0);
      assert.equal(branchPlan.spans.length, activeSpans);
      assert.ok(branchPlan.branch_choices.every((c) => c.branch_id === "arm_b"));
      expectRationalEq(branchPlan.duration, activeSpans * 5 + BRANCH_POINTS * SPANS_PER_ARM * 3, 1, "branch override duration 2300/1");

      assert.equal(reflowPlan.warnings.length, 0);
      assert.equal(reflowPlan.overlays.length, 50);
      assert.equal(reflowPlan.spans[0].take_id, "take_2");
      expectRationalEq(reflowPlan.spans[0].duration, 12, 1, "span_000 take_2 duration");
      expectRationalEq(reflowPlan.duration, activeSpans * 5 + 7, 1, "reflowed film duration 2007/1");

      const baseOvMap = new Map(basePlan.overlays.map((o) => [o.overlay_id, o]));
      const reflowOvMap = new Map(reflowPlan.overlays.map((o) => [o.overlay_id, o]));

      // Overlay 0 (anchored to ev_6 @ source 3/1 inside span_000):
      // take_1 has media.in = 0/1 -> start = 3/1
      // take_2 has media.in = 2/1 -> start = 1/1 (exact -2/1 shift)
      const ov0Before = baseOvMap.get("ov_00")!;
      const ov0After = reflowOvMap.get("ov_00")!;
      expectRationalEq(ov0Before.start, 3, 1, "ov_00 before");
      expectRationalEq(ov0After.start, 1, 1, "ov_00 after take_2 media-in reflow");

      // Overlays 1..49 (anchored to events on downstream spans 6..294):
      // Every single downstream overlay must shift by EXACTLY +7/1 seconds!
      const expectedRipple = new RationalTime(7, 1);
      for (let k = 1; k < OVERLAY_COUNT; k++) {
        const id = `ov_${String(k).padStart(2, "0")}`;
        const before = RationalTime.from(baseOvMap.get(id)!.start);
        const after = RationalTime.from(reflowOvMap.get(id)!.start);
        const delta = after.sub(before);
        assert.equal(
          delta.eq(expectedRipple),
          true,
          `${id} reflow delta: expected +7/1, got ${delta.toString()} (before=${before}, after=${after})`
        );
      }

      // Assert < 50ms full resolution & branch override switch
      assert.ok(
        coldResolveMs < 50,
        `Expected full resolution < 50ms, got ${coldResolveMs.toFixed(2)}ms`
      );
      assert.ok(
        branchOverrideMs < 50,
        `Expected branch override resolution < 50ms, got ${branchOverrideMs.toFixed(2)}ms`
      );
      assert.ok(
        takeReflowMs < 50,
        `Expected take reflow resolution < 50ms, got ${takeReflowMs.toFixed(2)}ms`
      );

      return `build=${buildMs.toFixed(1)}ms | resolve=${coldResolveMs.toFixed(2)}ms (warm ${warmResolveMs.toFixed(2)}ms) | branch=${branchOverrideMs.toFixed(2)}ms | reflow=${takeReflowMs.toFixed(2)}ms`;
    } finally {
      rxd.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Revisions (commitRevision, listRevisions, checkoutRevision, undoRevision)
// ---------------------------------------------------------------------------

suite("5. Revisions (commitRevision, listRevisions, checkoutRevision, undoRevision)", () => {
  test("commitRevision -> mutate take & trim -> commitRevision -> listRevisions -> undoRevision -> checkoutRevision preserves blobs & events", () => {
    const rxd = Cutfile.create(":memory:", makeDefaultFilm("revisions_test"));
    try {
      // Seed content-addressed blob + assets + events (must remain intact across undo/checkout)
      const blobHtml = "<!doctype html><html><body>Revision Test Overlay</body></html>";
      const blobSha = rxd.putBlob(blobHtml, "text/html; charset=utf-8");

      rxd.putAsset({
        id: "cam_a",
        kind: "av",
        uri: "media/cam_a.mov",
        duration: { num: 30, den: 1 },
        meta: {},
      });
      rxd.putAsset({
        id: "gfx_title",
        kind: "code",
        engine: "html_canvas",
        blob_sha256: blobSha,
        sha256: blobSha,
        meta: {},
      });

      rxd.putEvent({
        id: "ev_1",
        asset_id: "cam_a",
        kind: "word",
        label: "action",
        in: { num: 2, den: 1 },
        out: { num: 3, den: 1 },
        meta: { speaker: "host" },
      });
      rxd.putEvent({
        id: "ev_2",
        asset_id: "cam_a",
        kind: "word",
        label: "cut",
        in: { num: 12, den: 1 },
        out: { num: 13, den: 1 },
        meta: { speaker: "host" },
      });

      // Build initial cut (r1): s_open=t1 (5s [0..5]), s_body=t1 (6s [10..16]) -> total 11s
      rxd.putSpan("s_open", "t1", { role: "HOOK" });
      rxd.putTake("s_open", "t1", { num: 5, den: 1 }, [
        { id: "n_open_t1", kind: "media", asset_id: "cam_a", in: { num: 0, den: 1 }, out: { num: 5, den: 1 } },
      ]);
      rxd.putTake("s_open", "t2", { num: 3, den: 1 }, [
        { id: "n_open_t2", kind: "media", asset_id: "cam_a", in: { num: 1, den: 1 }, out: { num: 4, den: 1 } },
      ]);

      rxd.putSpan("s_body", "t1", { role: "BODY" });
      rxd.putTake("s_body", "t1", { num: 6, den: 1 }, [
        { id: "n_body_t1", kind: "media", asset_id: "cam_a", in: { num: 10, den: 1 }, out: { num: 16, den: 1 } },
      ]);

      rxd.appendSequenceItem("seq_root", "span", "s_open");
      rxd.appendSequenceItem("seq_root", "span", "s_body");

      rxd.putOverlay({
        id: "ov_title",
        layer: 10,
        start_ref_span_id: "s_open",
        start_event_id: "ev_1",
        start_edge: "start",
        duration: { num: 2, den: 1 },
        node: { id: "n_ov_title", kind: "code", layer: 10, asset_id: "gfx_title", params: { title: "v1" } },
      });

      const assertBlobsAndEventsIntact = (stage: string) => {
        const blob = rxd.getBlob(blobSha);
        assert.ok(blob, `${stage}: blob should still exist`);
        assert.equal(Buffer.from(blob.data).toString("utf8"), blobHtml, `${stage}: blob bytes intact`);
        assert.equal(blob.mime, "text/html; charset=utf-8", `${stage}: blob mime intact`);

        const ev1 = rxd.getEvent("ev_1");
        const ev2 = rxd.getEvent("ev_2");
        assert.ok(ev1, `${stage}: ev_1 should still exist`);
        assert.ok(ev2, `${stage}: ev_2 should still exist`);
        assert.equal(ev1.label, "action");
        assert.equal(ev2.label, "cut");
        expectRationalEq(ev1.in, 2, 1, `${stage}: ev_1.in`);
        expectRationalEq(ev2.out, 13, 1, `${stage}: ev_2.out`);

        const blobCount = Number((rxd.db.prepare("SELECT COUNT(*) AS c FROM blobs").get() as { c: number }).c);
        const eventCount = Number((rxd.db.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c);
        assert.equal(blobCount, 1, `${stage}: blobs count`);
        assert.equal(eventCount, 2, `${stage}: events count`);
      };

      // Commit r1
      const plan1 = resolveFilm(rxd);
      expectRationalEq(plan1.duration, 11, 1, "r1 baseline duration");
      assert.equal(plan1.spans[0].take_id, "t1");
      expectRationalEq(plan1.overlays[0].start, 2, 1, "r1 overlay start");

      const r1 = rxd.commitRevision("initial rough cut", "alice", { tag: "v1" });
      assert.ok(typeof r1.id === "string" && r1.id.length > 0);
      assert.equal(r1.parent_id, null);
      assert.equal(r1.author, "alice");
      assert.equal(r1.message, "initial rough cut");
      assert.deepEqual(r1.meta, { tag: "v1" });
      assert.ok(typeof r1.created_at === "string" && r1.created_at.length > 0);

      // Mutate: switch active take on s_open -> t2 (3s [1..4]) and trim s_body -> 4s [11..15]
      rxd.setActiveTake("s_open", "t2");
      rxd.putTake("s_body", "t1", { num: 4, den: 1 }, [
        { id: "n_body_t1", kind: "media", asset_id: "cam_a", in: { num: 11, den: 1 }, out: { num: 15, den: 1 } },
      ]);

      const plan2 = resolveFilm(rxd);
      expectRationalEq(plan2.duration, 7, 1, "r2 mutated duration");
      assert.equal(plan2.spans[0].take_id, "t2");
      expectRationalEq(plan2.spans[1].duration, 4, 1, "r2 trimmed s_body duration");
      expectRationalEq(plan2.overlays[0].start, 1, 1, "r2 overlay start reflowed to 1/1");

      // Commit r2
      const r2 = rxd.commitRevision("tighten open and trim body", "bob", { tag: "v2" });
      assert.notEqual(r2.id, r1.id);
      assert.equal(r2.parent_id, r1.id);
      assert.equal(r2.author, "bob");
      assert.equal(r2.message, "tighten open and trim body");
      assert.deepEqual(r2.meta, { tag: "v2" });

      // listRevisions returns [r2, r1]
      const listed = rxd.listRevisions();
      assert.equal(listed.length, 2);
      assert.deepEqual(
        listed.map((r) => r.id),
        [r2.id, r1.id]
      );
      const limited = rxd.listRevisions(1);
      assert.equal(limited.length, 1);
      assert.equal(limited[0].id, r2.id);
      assertBlobsAndEventsIntact("after r2 commit");

      // undoRevision() restores exact r1 state
      const undone = rxd.undoRevision();
      assert.ok(undone !== null);
      assert.equal(undone.id, r1.id);

      const planAfterUndo = resolveFilm(rxd);
      assert.equal(planAfterUndo.spans[0].take_id, "t1");
      expectRationalEq(planAfterUndo.spans[0].duration, 5, 1, "r1 restored s_open duration");
      expectRationalEq(planAfterUndo.spans[1].duration, 6, 1, "r1 restored s_body duration");
      expectRationalEq(planAfterUndo.duration, 11, 1, "r1 restored total duration");
      expectRationalEq(planAfterUndo.spans[1].nodes[0].in!, 10, 1, "r1 restored s_body media.in");
      expectRationalEq(planAfterUndo.spans[1].nodes[0].out!, 16, 1, "r1 restored s_body media.out");
      expectRationalEq(planAfterUndo.overlays[0].start, 2, 1, "r1 restored overlay start");
      assertBlobsAndEventsIntact("after undoRevision");

      // undoRevision() at root returns null
      assert.equal(rxd.undoRevision(), null);

      // checkoutRevision(r2.id) restores exact r2 state
      const checkedOut = rxd.checkoutRevision(r2.id);
      assert.equal(checkedOut.id, r2.id);

      const planAfterCheckout = resolveFilm(rxd);
      assert.equal(planAfterCheckout.spans[0].take_id, "t2");
      expectRationalEq(planAfterCheckout.spans[0].duration, 3, 1, "r2 restored s_open duration");
      expectRationalEq(planAfterCheckout.spans[1].duration, 4, 1, "r2 restored s_body duration");
      expectRationalEq(planAfterCheckout.duration, 7, 1, "r2 restored total duration");
      expectRationalEq(planAfterCheckout.spans[1].nodes[0].in!, 11, 1, "r2 restored s_body media.in");
      expectRationalEq(planAfterCheckout.spans[1].nodes[0].out!, 15, 1, "r2 restored s_body media.out");
      expectRationalEq(planAfterCheckout.overlays[0].start, 1, 1, "r2 restored overlay start");
      assertBlobsAndEventsIntact("after checkoutRevision(r2)");

      // Unknown revision throws cleanly
      assert.throws(() => rxd.checkoutRevision("rev_does_not_exist"));

      return `r1=${r1.id}, r2=${r2.id} (undo -> r1 -> checkout -> r2 verified)`;
    } finally {
      rxd.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Blender 3D Recipes & External Render Locks
// ---------------------------------------------------------------------------

suite("6. Blender 3D Recipes & External Render Locks", () => {
  test("embedBlenderRecipe, extractBlenderRecipe, dump project, external attach & stale hash detection", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_blender_test_"));
    const cutPath = join(tmpDir, "blender_film.cut");
    const sampleScript = `import bpy

def build_scene(ctx):
    title = ctx["params"].get("title", "CUTFILE 3D")
    bpy.ops.object.text_add()
    bpy.context.active_object.data.body = title
`;
    const file = Cutfile.create(cutPath, makeDefaultFilm("blender_film", "seq_root"));
    try {
      const embedded = embedBlenderRecipe(file, {
        id: "SCENE_3D_TITLE",
        name: "Kinetic 3D Title",
        script: sampleScript,
        blenderVersion: "4.2",
        renderEngine: "CYCLES",
        samples: 32,
        transparent: true,
      });

      assert.equal(embedded.engine, "blender");
      assert.equal(embedded.transparent, true);
      assert.equal(embedded.blender_version, "4.2");

      const extracted = extractBlenderRecipe(file, "SCENE_3D_TITLE");
      assert.equal(extracted.script, sampleScript);
      assert.equal(extracted.name, "Kinetic 3D Title");
      assert.equal(extracted.render_engine, "CYCLES");
      assert.equal(extracted.samples, 32);

      // Build a 1-second timeline with a primary card span and a Blender 3D overlay
      file.putSpan("s_main", "t1");
      file.putTake("s_main", "t1", new RationalTime(1, 1), [
        { id: "n_bg", kind: "card", params: { text: "BASE", bg: "#101420" } },
      ]);
      file.appendSequenceItem("seq_root", "span", "s_main");
      file.putOverlay({
        id: "ov_3d_title",
        layer: 10,
        start_ref_span_id: "s_main",
        start_edge: "start",
        start_offset: { num: 0, den: 1 },
        duration: { num: 1, den: 2 },
        node: {
          id: "n_3d_title",
          kind: "3d",
          layer: 10,
          asset_id: "SCENE_3D_TITLE",
          params: { title: "HELLO BLENDER", camera_fov: 50 },
        },
      });

      const plan1 = resolveFilm(file);
      const nodesBefore = listBlenderNodes(file, plan1);
      assert.equal(nodesBefore.length, 1);
      assert.equal(nodesBefore[0].lock_status, "unlocked");

      // Dump reproducible Blender project folder
      const dumpDir = join(tmpDir, "exported_recipe");
      const dumped = exportBlenderProject(file, plan1, "n_3d_title", dumpDir, { profile: "proxy" });
      assert.equal(readFileSync(dumped.recipePath, "utf8"), sampleScript);
      const dumpedCtx = JSON.parse(readFileSync(dumped.contextPath, "utf8"));
      assert.equal(dumpedCtx.width, 1280);
      assert.equal(dumpedCtx.height, 720);
      assert.equal(dumpedCtx.fps_num, 24000);
      assert.equal(dumpedCtx.fps_den, 1001);
      assert.equal(dumpedCtx.frame_count, 12);
      assert.equal(dumpedCtx.transparent, true);
      assert.equal(dumpedCtx.params.title, "HELLO BLENDER");
      assert.equal(existsSync(dumped.runnerPath), true);

      // Attach an external rendered clip — MUST stay external (blob_sha256 === null)
      const rendersDir = join(tmpDir, "renders");
      mkdirSync(rendersDir, { recursive: true });
      const extRenderPath = join(rendersDir, "title_alpha.mov");
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=0x38BDF8@0.5:s=320x180:r=24:d=0.5,format=rgba",
          "-c:v",
          "prores_ks",
          "-profile:v",
          "4444",
          "-pix_fmt",
          "yuva444p10le",
          extRenderPath,
        ],
        { stdio: "pipe" }
      );

      const lock = attachBlenderRender(file, plan1, "n_3d_title", extRenderPath);
      assert.equal(lock.blob_sha256, null, "Rendered Blender video must stay external, never embedded in .cut blobs");
      assert.equal(lock.cached_uri, "renders/title_alpha.mov");

      const planLocked = resolveFilm(file);
      const nodesLocked = listBlenderNodes(file, planLocked);
      assert.equal(nodesLocked[0].lock_status, "locked");
      const verifyOk = verifyLocks(file, planLocked, tmpDir);
      assert.equal(verifyOk.ok, true);
      assert.equal(verifyOk.counts.valid, 1);

      // End-to-end compileVideo CLI test with the locked external 3D alpha overlay
      const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
      const outMp4 = join(tmpDir, "final_with_3d.mp4");
      execFileSync(
        process.execPath,
        ["--no-warnings", join(repoRoot, "ts", "cli.ts"), "render", cutPath, outMp4, "--profile", "proxy"],
        { stdio: "pipe", cwd: repoRoot }
      );
      assert.equal(existsSync(outMp4), true);

      // Mutate the embedded Blender recipe script -> asset_sha256 changes -> lock immediately reports stale
      embedBlenderRecipe(file, {
        id: "SCENE_3D_TITLE",
        name: "Kinetic 3D Title v2",
        script: sampleScript + "\n# camera tweak v2\n",
        blenderVersion: "4.2",
        renderEngine: "CYCLES",
        samples: 32,
        transparent: true,
      });
      const planStale = resolveFilm(file);
      const nodesStale = listBlenderNodes(file, planStale);
      assert.equal(nodesStale[0].lock_status, "stale");
      const verifyStale = verifyLocks(file, planStale, tmpDir);
      assert.equal(verifyStale.ok, false);
      assert.equal(verifyStale.counts.stale, 1);

      // Verify renderBlenderNode executes headless binary, encodes external ProRes alpha, and pins external lock
      const mockBlender = join(tmpDir, "mock_blender.sh");
      writeFileSync(
        mockBlender,
        `#!/bin/sh
set -e
OUT_DIR=$(python3 -c 'import json,os; print(json.load(open(os.environ["CUTFILE_CONTEXT_PATH"]))["out_dir"])')
mkdir -p "$OUT_DIR"
ffmpeg -y -loglevel error -f lavfi -i "color=c=0xF59E0B@0.75:s=160x90:r=24:d=0.1,format=rgba" -frames:v 2 "$OUT_DIR/frame_%04d.png"
`,
        "utf8"
      );
      chmodSync(mockBlender, 0o755);

      const rendered = renderBlenderNode(file, planStale, "n_3d_title", {
        profile: "proxy",
        blenderBin: mockBlender,
      });
      assert.equal(existsSync(rendered.outputPath), true);
      assert.equal(rendered.transparent, true);
      assert.equal(rendered.lock?.blob_sha256, null);
      assert.ok(rendered.cachedUri.startsWith(".cut-renders/"));

      const planRelocked = resolveFilm(file);
      assert.equal(listBlenderNodes(file, planRelocked)[0].lock_status, "locked");
      assert.equal(verifyLocks(file, planRelocked, tmpDir).ok, true);

      return `embedded=${embedded.byte_length}B recipe, external lock=${rendered.cachedUri}, stale-detection & FFmpeg composite verified`;
    } finally {
      file.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Multi-Step Persistent Revisions & Blob GC
// ---------------------------------------------------------------------------

suite("7. Multi-Step Persistent Revisions & Blob GC", () => {
  test("commitRevision x3 -> close/reopen -> undoRevision x2 -> getHeadRevisionId -> gcBlobs -> dump/load revisions", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_rev_gc_test_"));
    const cutPath = join(tmpDir, "persistent_revs.cut");
    const reloadedPath = join(tmpDir, "reloaded_revs.cut");

    try {
      let rev1Id = "";
      let rev2Id = "";
      let rev3Id = "";
      let liveBlobSha = "";
      let rev1OnlyBlobSha = "";
      let orphanBlobSha = "";

      // Phase 1: Create film, commit 3 revisions with distinct blobs & timeline states, plus an unreferenced orphan blob
      const f1 = Cutfile.create(cutPath, makeDefaultFilm("rev_gc_film", "seq_root"));
      try {
        rev1OnlyBlobSha = f1.putBlob("<html><body><script>window.renderFrame=()=>'v1';</script></body></html>", "text/html");
        f1.putAsset({ id: "gfx_title", kind: "code", blob_sha256: rev1OnlyBlobSha, sha256: rev1OnlyBlobSha, engine: "html_canvas" });
        f1.putSpan("s1", "t1");
        f1.putTake("s1", "t1", new RationalTime(4, 1), [
          { id: "n_s1_t1", kind: "card", params: { text: "Rev 1 (4s)" } },
        ]);
        f1.appendSequenceItem("seq_root", "span", "s1");

        const r1 = f1.commitRevision("rev1: initial 4s cut", "editor", { step: 1 });
        rev1Id = r1.id;
        assert.equal(f1.getHeadRevisionId(), rev1Id);
        assert.equal(r1.parent_id, null);

        // Rev 2: replace asset blob & add take t2 (6s)
        liveBlobSha = f1.putBlob("<html><body><script>window.renderFrame=()=>'v2';</script></body></html>", "text/html");
        f1.putAsset({ id: "gfx_title", kind: "code", blob_sha256: liveBlobSha, sha256: liveBlobSha, engine: "html_canvas" });
        f1.putTake("s1", "t2", new RationalTime(6, 1), [
          { id: "n_s1_t2", kind: "card", params: { text: "Rev 2 (6s)" } },
        ]);
        f1.setActiveTake("s1", "t2");

        const r2 = f1.commitRevision("rev2: swap to 6s take + v2 gfx", "editor", { step: 2 });
        rev2Id = r2.id;
        assert.equal(f1.getHeadRevisionId(), rev2Id);
        assert.equal(r2.parent_id, rev1Id);

        // Rev 3: add second span s2 (3s -> total 9s)
        f1.putSpan("s2", "t1");
        f1.putTake("s2", "t1", new RationalTime(3, 1), [
          { id: "n_s2_t1", kind: "card", params: { text: "Rev 3 span 2 (3s)" } },
        ]);
        f1.appendSequenceItem("seq_root", "span", "s2");

        const r3 = f1.commitRevision("rev3: append 3s outro span", "editor", { step: 3 });
        rev3Id = r3.id;
        assert.equal(f1.getHeadRevisionId(), rev3Id);
        assert.equal(r3.parent_id, rev2Id);

        // Insert a true orphan blob (never referenced by live tables OR any revision)
        orphanBlobSha = f1.putBlob(Buffer.alloc(4096, 0x42), "application/octet-stream");
        assert.ok(f1.getBlob(orphanBlobSha) !== null);
      } finally {
        f1.close();
      }

      // Phase 2: Reopen from disk — headRevisionId MUST persist across process/handle close
      const f2 = Cutfile.open(cutPath, { readOnly: false });
      try {
        assert.equal(f2.getHeadRevisionId(), rev3Id, "HEAD revision ID must persist across close/reopen");
        expectRationalEq(resolveFilm(f2).duration, 9, 1, "reopened rev3 duration");

        // Dump JSON before undo so we can verify dumpFilmToJson / loadFilmFromJson preserves all 3 revisions
        const dumped = dumpFilmToJson(f2);
        assert.ok(Array.isArray(dumped.revisions), "dumpFilmToJson must include revisions array");
        assert.equal(dumped.revisions.length, 3, "dumpFilmToJson must preserve all 3 revisions");
        assert.deepEqual(
          dumped.revisions.map((r) => r.id),
          [rev1Id, rev2Id, rev3Id]
        );

        const reloaded = loadFilmFromJson(reloadedPath, dumped);
        try {
          const reloadedRevs = reloaded.listRevisions();
          assert.equal(reloadedRevs.length, 3, "loadFilmFromJson must restore all 3 revisions");
          assert.deepEqual(
            reloadedRevs.map((r) => r.id),
            [rev3Id, rev2Id, rev1Id]
          );
          assert.equal(reloaded.getHeadRevisionId(), rev3Id, "reloaded HEAD must match rev3");
          const reloadedUndo = reloaded.undoRevision();
          assert.equal(reloadedUndo?.id, rev2Id, "undoRevision must work on JSON-reloaded .cut");
          expectRationalEq(resolveFilm(reloaded).duration, 6, 1, "reloaded rev2 duration");
        } finally {
          reloaded.close();
        }

        // gcBlobs dryRun first: must identify only the 1 orphan blob and preserve live + rev1-only blobs
        const dryGc = f2.gcBlobs({ dryRun: true });
        assert.equal(dryGc.dryRun, true);
        assert.equal(dryGc.totalBlobs, 3);
        assert.equal(dryGc.referencedBlobs, 2);
        assert.equal(dryGc.removedBlobs, 1);
        assert.equal(dryGc.reclaimedBytes, 4096);
        assert.ok(f2.getBlob(orphanBlobSha) !== null, "dryRun must not delete orphan blob");

        // Real gcBlobs: reclaims orphan while keeping live (v2) AND historical revision (v1) blobs intact
        const liveGc = f2.gcBlobs({ includeRevisions: true, vacuum: true });
        assert.equal(liveGc.removedBlobs, 1);
        assert.equal(liveGc.reclaimedBytes, 4096);
        assert.equal(f2.getBlob(orphanBlobSha), null, "orphan blob must be reclaimed");
        assert.ok(f2.getBlob(liveBlobSha) !== null, "live blob must be preserved");
        assert.ok(f2.getBlob(rev1OnlyBlobSha) !== null, "revision-referenced blob must be preserved");

        // Multi-step undoRevision(): rev3 -> rev2 -> rev1
        const step1 = f2.undoRevision();
        assert.ok(step1 !== null);
        assert.equal(step1.id, rev2Id);
        assert.equal(f2.getHeadRevisionId(), rev2Id);
        const plan2 = resolveFilm(f2);
        expectRationalEq(plan2.duration, 6, 1, "after 1st undo -> rev2 (6s)");
        assert.equal(plan2.spans.length, 1);
        assert.equal(plan2.spans[0].take_id, "t2");

        const step2 = f2.undoRevision();
        assert.ok(step2 !== null);
        assert.equal(step2.id, rev1Id);
        assert.equal(f2.getHeadRevisionId(), rev1Id);
        const plan1 = resolveFilm(f2);
        expectRationalEq(plan1.duration, 4, 1, "after 2nd undo -> rev1 (4s)");
        assert.equal(plan1.spans[0].take_id, "t1");
        assert.equal(f2.getAsset("gfx_title")?.blob_sha256, rev1OnlyBlobSha);
        assert.ok(f2.getBlob(rev1OnlyBlobSha) !== null, "rev1 blob still readable after gcBlobs + undo");

        // At root revision, another undoRevision() returns null
        assert.equal(f2.undoRevision(), null);
      } finally {
        f2.close();
      }

      // Phase 3: Reopen again to verify post-undo HEAD (rev1) persisted to disk
      const f3 = Cutfile.open(cutPath, { readOnly: true });
      try {
        assert.equal(f3.getHeadRevisionId(), rev1Id, "post-undo HEAD rev1 must persist across reopen");
      } finally {
        f3.close();
      }

      return `3 persistent revisions, multi-step undo (rev3->rev2->rev1), gcBlobs (4096B reclaimed), dump/load verified`;
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Doctor, NLE Exporters (OTIO / FCPXML / SRT) & Declarative Authoring SDK
// ---------------------------------------------------------------------------

suite("8. Doctor, NLE Exporters (OTIO / FCPXML / SRT) & Declarative Authoring SDK", () => {
  test("diagnoseCutfile catches missing asset, missing fallback, missing renderFrame & gcCutfile reclaims orphans", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_doctor_test_"));
    const cutPath = join(tmpDir, "sick_film.cut");
    const file = Cutfile.create(cutPath, makeDefaultFilm("doctor_test", "seq_root"));

    try {
      // 1. Missing external media asset
      file.putAsset({
        id: "cam_missing",
        kind: "av",
        uri: "media/does_not_exist.mp4",
        width: 1920,
        height: 1080,
        fps: { num: 24000, den: 1001 },
        duration: { num: 10, den: 1 },
      });
      file.putEvent({
        id: "ev_word_1",
        asset_id: "cam_missing",
        kind: "word",
        in: { num: 1, den: 1 },
        out: { num: 2, den: 1 },
        label: "hello",
      });

      // 2. HTML code asset missing renderFrame & transparent background
      const badHtmlSha = file.putBlob("<html><body><h1>Static Broken Graphic</h1></body></html>", "text/html");
      file.putAsset({
        id: "code_bad",
        kind: "code",
        blob_sha256: badHtmlSha,
        sha256: badHtmlSha,
        engine: "html_canvas",
      });

      // 3. Timeline span + event-anchored overlay missing start_fallback_offset
      file.putSpan("s_main", "t1");
      file.putTake("s_main", "t1", new RationalTime(5, 1), [
        { id: "n_cam", kind: "media", asset_id: "cam_missing", in: { num: 0, den: 1 }, out: { num: 5, den: 1 } },
      ]);
      file.appendSequenceItem("seq_root", "span", "s_main");
      file.putOverlay({
        id: "ov_no_fallback",
        layer: 20,
        start_ref_span_id: "s_main",
        start_event_id: "ev_word_1",
        start_offset: { num: 0, den: 1 },
        start_fallback_offset: null,
        duration: { num: 2, den: 1 },
        node: { id: "n_code_bad", kind: "code", layer: 20, asset_id: "code_bad" },
      });

      // 4. Orphaned blob
      const orphanSha = file.putBlob(Buffer.alloc(2048, 0x7a), "application/octet-stream");

      const report = diagnoseCutfile(file, { baseDir: tmpDir });
      assert.equal(report.ok, false, "Missing media asset must make doctor report ok=false");
      const codes = new Set(report.issues.map((i) => i.code));
      assert.ok(codes.has("ASSET_MISSING"), "Doctor must flag ASSET_MISSING");
      assert.ok(codes.has("CODE_MISSING_RENDER_FRAME"), "Doctor must flag CODE_MISSING_RENDER_FRAME");
      assert.ok(codes.has("CODE_MISSING_TRANSPARENT_BG"), "Doctor must flag CODE_MISSING_TRANSPARENT_BG");
      assert.ok(codes.has("OVERLAY_MISSING_FALLBACK"), "Doctor must flag OVERLAY_MISSING_FALLBACK");
      assert.ok(codes.has("ORPHANED_BLOBS"), "Doctor must flag ORPHANED_BLOBS");
      assert.equal(report.stats.orphanedBlobs, 1);
      assert.equal(report.stats.orphanedBytes, 2048);

      // gcCutfile reclaims the orphan blob
      const gcRes = gcCutfile(file, { vacuum: true });
      assert.equal(gcRes.removedBlobs, 1);
      assert.equal(gcRes.reclaimedBlobBytes, 2048);
      assert.equal(file.getBlob(orphanSha), null);

      const postGcReport = diagnoseCutfile(file, { baseDir: tmpDir });
      assert.equal(postGcReport.stats.orphanedBlobs, 0);
      assert.equal(postGcReport.issues.some((i) => i.code === "ORPHANED_BLOBS"), false);

      return `caught ${codes.size} issue codes + gcCutfile reclaimed ${gcRes.reclaimedBlobBytes}B`;
    } finally {
      file.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("exportOtio, exportFcpxml & exportSrt emit exact rational timings and subtitle cues", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("export_test", "seq_root"));
    try {
      file.putAsset({
        id: "cam_a",
        kind: "av",
        uri: "media/interview.mp4",
        width: 1920,
        height: 1080,
        fps: { num: 24000, den: 1001 },
        sample_rate: 48000,
        channels: 2,
        duration: { num: 60, den: 1 },
      });
      file.putAsset({
        id: "broll_1",
        kind: "video",
        uri: "media/broll.mp4",
        width: 1920,
        height: 1080,
        fps: { num: 24000, den: 1001 },
        duration: { num: 20, den: 1 },
      });

      // Exact frame-aligned duration at 24000/1001: 48 frames = 48 * 1001 / 24000 = 1001/500 s
      const dur48Frames = new RationalTime(48 * 1001, 24000);
      file.putSpan("s1", "t1");
      file.putTake("s1", "t1", dur48Frames, [
        { id: "n_cam_1", kind: "media", asset_id: "cam_a", in: { num: 0, den: 1 }, out: dur48Frames.toObject() },
      ]);
      file.appendSequenceItem("seq_root", "span", "s1");

      // Add a 24-frame B-roll overlay starting at 12 frames
      file.putOverlay({
        id: "ov_broll",
        layer: 10,
        start_ref_span_id: "s1",
        start_edge: "start",
        start_offset: { num: 12 * 1001, den: 24000 },
        duration: { num: 24 * 1001, den: 24000 },
        node: {
          id: "n_broll_1",
          kind: "media",
          layer: 10,
          asset_id: "broll_1",
          in: { num: 0, den: 1 },
          out: { num: 24 * 1001, den: 24000 },
        },
      });

      // Caption event on cam_a
      file.putEvent({
        id: "ev_cap_1",
        asset_id: "cam_a",
        kind: "caption",
        in: { num: 1, den: 2 },
        out: { num: 3, den: 2 },
        label: "Exact rational timelines never drift.",
      });

      const plan = resolveFilm(file);

      // 1. OTIO JSON
      const otioRaw = exportOtio(file, plan);
      const otio = JSON.parse(otioRaw);
      assert.equal(otio.OTIO_SCHEMA, "Timeline.1");
      const videoTrack = otio.tracks.children.find((t: { kind: string }) => t.kind === "Video");
      const audioTrack = otio.tracks.children.find((t: { kind: string }) => t.kind === "Audio");
      assert.ok(videoTrack, "OTIO must contain a Video track");
      assert.ok(audioTrack, "OTIO must contain an Audio track");
      const vClip = videoTrack.children[0];
      assert.equal(vClip.OTIO_SCHEMA, "Clip.2");
      assert.equal(vClip.source_range.duration.value, 48, "OTIO V1 clip duration must be exact 48 frames");
      assert.ok(
        Math.abs(vClip.source_range.duration.rate - 24000 / 1001) < 1e-9,
        "OTIO V1 rate must be 24000/1001"
      );
      assert.equal(audioTrack.children[0].source_range.duration.rate, 48000, "OTIO A1 rate must be 48000 Hz");

      // 2. FCPXML 1.10
      const fcpxml = exportFcpxml(file, plan);
      assert.ok(fcpxml.includes('<fcpxml version="1.10">'), "FCPXML must declare version 1.10");
      assert.ok(fcpxml.includes('frameDuration="1001/24000s"'), "FCPXML must emit exact 1001/24000s frameDuration");
      assert.ok(fcpxml.includes('duration="1001/500s"') || fcpxml.includes('duration="48048/24000s"'), "FCPXML must emit exact rational duration");

      // 3. SRT
      const srt = exportSrt(file, plan);
      assert.ok(srt.includes("00:00:00,500 --> 00:00:01,500"), `SRT must emit exact cue timing; got:\n${srt}`);
      assert.ok(srt.includes("Exact rational timelines never drift."), "SRT must emit caption text");

      return `OTIO (48f @ 24000/1001, A1 48kHz), FCPXML 1.10 (1001/24000s), SRT cue verified`;
    } finally {
      file.close();
    }
  });

  test("applyEditPatch atomic commit and full rollback on invalid op", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("author_patch_test", "seq_root"));
    try {
      const validHtml = `<!doctype html><html><body style="background:transparent"><script>
        window.renderFrame = function(t, duration, params) { document.body.dataset.t = String(t); };
      </script></body></html>`;

      // Atomic multi-op patch commit
      const patchRes = applyEditPatch(file, {
        description: "Build 2-beat film with graphic",
        commitMessage: "atomic patch v1",
        author: "agent",
        ops: [
          {
            op: "add_beat",
            spanId: "s_intro",
            takeId: "t1",
            duration: [3, 1],
            card: { text: "INTRO" },
          },
          {
            op: "add_beat",
            spanId: "s_body",
            takeId: "t1",
            duration: [4, 1],
            card: { text: "BODY" },
          },
          {
            op: "add_take",
            spanId: "s_body",
            takeId: "t2",
            duration: [5, 1],
            card: { text: "BODY ALT" },
            activate: true,
          },
          {
            op: "add_code_overlay",
            overlayId: "ov_lower_third",
            spanId: "s_intro",
            offset: [1, 2],
            duration: [2, 1],
            html: validHtml,
          },
        ],
      });

      assert.equal(patchRes.applied, 4);
      assert.ok(patchRes.revision, "commitMessage must create a revision");
      const planAfterCommit = resolveFilm(file);
      expectRationalEq(planAfterCommit.duration, 8, 1, "3s intro + 5s body t2 = 8s");
      assert.equal(planAfterCommit.spans.length, 2);
      assert.equal(planAfterCommit.overlays.length, 1);

      const revCountBefore = file.listRevisions().length;

      // Invalid patch: op 0 creates a new beat, op 1 references a nonexistent span -> MUST roll back op 0 completely
      assert.throws(() => {
        applyEditPatch(file, {
          commitMessage: "should never commit",
          ops: [
            {
              op: "add_beat",
              spanId: "s_should_rollback",
              takeId: "t1",
              duration: [10, 1],
              card: { text: "ROLLBACK ME" },
            },
            {
              op: "set_active_take",
              spanId: "span_does_not_exist",
              takeId: "t99",
            },
          ],
        });
      });

      const planAfterRollback = resolveFilm(file);
      assert.equal(planAfterRollback.spans.length, 2, "Rolled-back beat must not persist");
      assert.equal(
        planAfterRollback.spans.some((s) => s.span_id === "s_should_rollback"),
        false
      );
      expectRationalEq(planAfterRollback.duration, 8, 1, "Duration must remain 8s after rollback");
      assert.equal(file.listRevisions().length, revCountBefore, "Failed patch must not commit a revision");

      // Also verify direct addCodeOverlay rejects HTML missing window.renderFrame
      assert.throws(() => {
        addCodeOverlay(file, {
          overlayId: "ov_invalid_html",
          spanId: "s_intro",
          duration: [1, 1],
          html: "<html><body>No renderFrame here</body></html>",
        });
      });

      // Sanity check standalone addBeat helper
      addBeat(file, { spanId: "s_outro", takeId: "t1", duration: [2, 1], card: { text: "OUTRO" } });
      expectRationalEq(resolveFilm(file).duration, 10, 1, "After addBeat outro -> 10s");

      return `4-op atomic commit, full rollback on op[1] failure, and renderFrame contract verified`;
    } finally {
      file.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Audio Retiming, BS.1770 LUFS Normalization & Blender Trust Gate
// ---------------------------------------------------------------------------

suite("9. Audio Retiming, BS.1770 LUFS Normalization & Blender Trust Gate", () => {
  test("compileAudioInRam with rate=2/1 and normalizeLufs=true hits -14.0 LUFS", () => {
    const file = Cutfile.create(":memory:", {
      ...makeDefaultFilm("audio_retime_lufs", "seq_root"),
      sample_rate: 48000,
      channels: 2,
      target_lufs: -14.0,
    });

    try {
      // Synthesize a 4.0-second 440 Hz stereo sine wave at quiet amplitude (0.04 -> ~-28 LUFS)
      const sr = 48000;
      const ch = 2;
      const srcSec = 4;
      const srcFrames = sr * srcSec;
      const srcPcm = new Float32Array(srcFrames * ch);
      const amp = 0.04;
      for (let f = 0; f < srcFrames; f++) {
        const s = Math.sin((2 * Math.PI * 440 * f) / sr) * amp;
        srcPcm[f * ch] = s;
        srcPcm[f * ch + 1] = s;
      }
      const wavBuf = encodeWav16(srcPcm, sr, ch);
      const wavSha = file.putBlob(wavBuf, "audio/wav");

      file.putAsset({
        id: "tone_440",
        kind: "audio",
        blob_sha256: wavSha,
        sha256: wavSha,
        sample_rate: sr,
        channels: ch,
        duration: { num: srcSec, den: 1 },
      });

      // Place 4s source into a 2s timeline span at rate=2/1 -> pitch shifts from 440Hz to 880Hz
      file.putSpan("s_tone", "t1");
      file.putTake("s_tone", "t1", new RationalTime(2, 1), [
        {
          id: "n_tone_2x",
          kind: "media",
          asset_id: "tone_440",
          in: { num: 0, den: 1 },
          out: { num: 4, den: 1 },
          rate: { num: 2, den: 1 },
        },
      ]);
      file.appendSequenceItem("seq_root", "span", "s_tone");

      const plan = resolveFilm(file);

      // Unnormalized pass: verify retiming frequency doubled (440 Hz -> ~880 Hz) and loudness is quiet
      const rawOut = compileAudioInRam(file, plan, { normalizeLufs: false });
      assert.equal(rawOut.totalFrames, 2 * sr, "Output must be exactly 2.0s (96,000 frames)");
      assert.ok(rawOut.measuredLufs < -22, `Expected unnormalized tone < -22 LUFS, got ${rawOut.measuredLufs.toFixed(2)}`);

      // Decode 16-bit PCM (skip 44-byte WAV header) and count rising zero-crossings in [0.5s .. 1.5s]
      const decodeWav16Pcm = (buf: Buffer): Float32Array => {
        const sampleCount = (buf.byteLength - 44) / 2;
        const out = new Float32Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
          out[i] = buf.readInt16LE(44 + i * 2) / 32768;
        }
        return out;
      };

      const rawPcm = decodeWav16Pcm(rawOut.wavBuffer);
      let risingCrossings = 0;
      const startF = Math.floor(0.5 * sr);
      const endF = Math.floor(1.5 * sr);
      for (let f = startF + 1; f < endF; f++) {
        const prev = rawPcm[(f - 1) * ch];
        const curr = rawPcm[f * ch];
        if (prev <= 0 && curr > 0) risingCrossings++;
      }
      assert.ok(
        Math.abs(risingCrossings - 880) <= 5,
        `Expected ~880 Hz after 2x retiming of 440 Hz sine, measured ${risingCrossings} Hz`
      );

      // Normalized pass: must hit target_lufs = -14.0 LUFS
      const normOut = compileAudioInRam(file, plan, { normalizeLufs: true });
      assert.ok(
        Math.abs(normOut.measuredLufs - -14.0) <= 0.2,
        `Expected normalized loudness ~ -14.0 LUFS, got ${normOut.measuredLufs.toFixed(3)} LUFS`
      );

      const normPcm = decodeWav16Pcm(normOut.wavBuffer);
      const remeasuredLufs = measureIntegratedLufs(normPcm, sr, ch);
      assert.ok(
        Math.abs(remeasuredLufs - -14.0) <= 0.3,
        `Re-measured WAV loudness must be ~ -14.0 LUFS, got ${remeasuredLufs.toFixed(3)} LUFS`
      );

      return `rate=2/1 (${risingCrossings}Hz from 440Hz), unnorm=${rawOut.measuredLufs.toFixed(2)} LUFS -> norm=${normOut.measuredLufs.toFixed(2)} LUFS (wav=${remeasuredLufs.toFixed(2)})`;
    } finally {
      file.close();
    }
  });

  test("renderBlenderNode rejects untrusted execution with requireTrust=true and succeeds with trust=true", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_blender_trust_test_"));
    const cutPath = join(tmpDir, "trust_gate.cut");
    const sentinelPath = join(tmpDir, "blender_executed.sentinel");
    const prevTrustEnv = process.env.CUTFILE_TRUST_SCRIPTS;
    delete process.env.CUTFILE_TRUST_SCRIPTS;

    const file = Cutfile.create(cutPath, makeDefaultFilm("blender_trust", "seq_root"));
    try {
      embedBlenderRecipe(file, {
        id: "SCENE_TRUST",
        name: "Trust Gate Test",
        script: "import bpy\ndef build_scene(ctx):\n    pass\n",
        transparent: true,
      });
      file.putSpan("s1", "t1");
      file.putTake("s1", "t1", new RationalTime(1, 2), [
        { id: "n_bg", kind: "card", params: { text: "BG" } },
      ]);
      file.appendSequenceItem("seq_root", "span", "s1");
      file.putOverlay({
        id: "ov_3d",
        layer: 10,
        start_ref_span_id: "s1",
        start_edge: "start",
        start_offset: { num: 0, den: 1 },
        duration: { num: 1, den: 4 },
        node: { id: "n_3d_trust", kind: "3d", layer: 10, asset_id: "SCENE_TRUST" },
      });

      const mockBlender = join(tmpDir, "mock_blender_trust.sh");
      writeFileSync(
        mockBlender,
        `#!/bin/sh
set -e
echo "EXECUTED" > "${sentinelPath}"
OUT_DIR=$(python3 -c 'import json,os; print(json.load(open(os.environ["CUTFILE_CONTEXT_PATH"]))["out_dir"])')
mkdir -p "$OUT_DIR"
ffmpeg -y -loglevel error -f lavfi -i "color=c=0x22C55E@0.8:s=160x90:r=24:d=0.1,format=rgba" -frames:v 2 "$OUT_DIR/frame_%04d.png"
`,
        "utf8"
      );
      chmodSync(mockBlender, 0o755);

      const plan = resolveFilm(file);

      // 1. Untrusted with requireTrust: true -> MUST reject with zero execution
      assert.throws(
        () =>
          renderBlenderNode(file, plan, "n_3d_trust", {
            profile: "proxy",
            blenderBin: mockBlender,
            requireTrust: true,
          }),
        /untrusted|--trust/i
      );
      assert.equal(existsSync(sentinelPath), false, "Mock Blender MUST NOT execute when requireTrust=true and untrusted");

      // 2. Explicit trust: false -> MUST also reject with zero execution
      assert.throws(
        () =>
          renderBlenderNode(file, plan, "n_3d_trust", {
            profile: "proxy",
            blenderBin: mockBlender,
            trust: false,
          }),
        /blocked|--trust/i
      );
      assert.equal(existsSync(sentinelPath), false, "Mock Blender MUST NOT execute when trust=false");

      // 3. Explicit trust: true with requireTrust: true -> MUST succeed
      const res = renderBlenderNode(file, plan, "n_3d_trust", {
        profile: "proxy",
        blenderBin: mockBlender,
        requireTrust: true,
        trust: true,
      });
      assert.equal(existsSync(sentinelPath), true, "Mock Blender should execute when trust=true");
      assert.equal(existsSync(res.outputPath), true);
      assert.equal(res.lock?.blob_sha256, null);

      return `blocked untrusted (0 execs), allowed trust=true -> ${res.cachedUri}`;
    } finally {
      if (prevTrustEnv !== undefined) {
        process.env.CUTFILE_TRUST_SCRIPTS = prevTrustEnv;
      } else {
        delete process.env.CUTFILE_TRUST_SCRIPTS;
      }
      file.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Final Report & Exit Code
// ---------------------------------------------------------------------------

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const totalMs = results.reduce((acc, r) => acc + r.ms, 0);

console.log("\n════════════════════════════════════════════════════════════════════");
console.log(`Cutfile (.cut) Conformance Summary: ${passed}/${results.length} PASSED, ${failed} FAILED (${totalMs.toFixed(2)}ms total)`);
if (stressMetrics) {
  console.log("High-Scale Stress Benchmark Telemetry:");
  console.log(
    `  Dataset:          ${stressMetrics.eventCount.toLocaleString()} events | ${stressMetrics.spanCount} spans | ${stressMetrics.takeCount.toLocaleString()} takes | ${stressMetrics.branchPointCount} branch points | ${stressMetrics.overlayCount} overlays`
  );
  console.log(`  In-memory build:  ${stressMetrics.buildMs.toFixed(2)} ms`);
  console.log(`  Full resolve:     ${stressMetrics.coldResolveMs.toFixed(2)} ms (cold) / ${stressMetrics.warmResolveMs.toFixed(2)} ms (warm)  [limit < 50ms]`);
  console.log(`  Branch override:  ${stressMetrics.branchOverrideMs.toFixed(2)} ms  [limit < 50ms]`);
  console.log(`  Take 2 reflow:    ${stressMetrics.takeReflowMs.toFixed(2)} ms  [all 50 overlays verified exact]`);
}
console.log("════════════════════════════════════════════════════════════════════");

if (failed > 0) {
  process.exit(1);
}
