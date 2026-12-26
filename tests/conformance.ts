/**
 * Cutfile (.cut) Conformance, Authoring, Cross-Runtime Parity & High-Scale Stress Test Suite
 * Unified Option-Space Tree: Sequence + Stack + Switch
 *
 * Run:
 *   node --no-warnings tests/conformance.ts
 *
 * Covers:
 *   1. Exact Rational Math Suite (23.976 / 29.97 / 59.94 / 48kHz / 10-hour zero-drift / J-cut clamp / div-by-zero)
 *   2. Header & Schema Conformance (CUT1 magic header, user_version = 1, 8 tables, foreign keys, CHECK constraints)
 *   3. Core Primitives (Sequence + Stack + Switch) & Resolver Edge Cases
 *      - single-beat stack & whole-film multi-segment stack with parallel layers
 *      - nested switches (switch -> sequence -> switch, switch inside stack & overlay)
 *      - cycle detection, retimed media (1/2, 2/1, 3/2), event fallback, inactive-switch drop, trailing L-cut, deep op DAG
 *   4. High-Scale Stress Benchmark (100,000 events, 500 beat switches / 1,000 options, 10 multi-beat switches, 50 overlays; <50ms & exact reflow)
 *   5. Authoring SDK, Transactional applyEditPatch, formatFilmTree & diffResolutions
 *   6. Revisions, Multi-Step Persistent Undo, Blob GC & Lossless Dump/Load
 *   7. Doctor (diagnoseCutfile), gcCutfile & NLE Exporters (OTIO / FCPXML / SRT)
 *   8. Audio Retiming, BS.1770 LUFS Normalization, Blender 3D Recipes & Trust Gate
 *   9. Cross-Runtime Parity: TypeScript resolveFilm vs Python cutfile.py resolve
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import {
  addBeat,
  addBrollOverlay,
  addCodeOverlay,
  addMusicBed,
  addOption,
  addSequence,
  addStack,
  addSwitch,
  applyEditPatch,
  removeNode,
  removeOverlay,
  setActiveOption,
  setMeta,
  setRetime,
  splitNode,
  trimNode,
} from "../ts/author.ts";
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
import { addComment, resolveComment } from "../ts/comments.ts";
import { exportFcpxml, exportOtio, exportSrt } from "../ts/export.ts";
import {
  diffResolutions,
  dumpFilmToJson,
  formatFilmTree,
  formatPlanDiff,
  loadFilmFromJson,
  queryStats,
} from "../ts/inspect.ts";
import { verifyLocks } from "../ts/locks.ts";
import { RationalTime, type Rational } from "../ts/rational.ts";
import { resolveFilm } from "../ts/resolve.ts";
import { Cutfile, dumpToJson, loadFromJson } from "../ts/store.ts";
import {
  CUTFILE_APP_ID,
  CUTFILE_SCHEMA_VERSION,
  CUTFILE_USER_VERSION,
  type CreateFilmOptions,
  type ResolvedPlan,
} from "../ts/types.ts";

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

function makeDefaultFilm(
  id = "test_film",
  rootNodeId = "root",
  rootKind: "sequence" | "stack" | "switch" = "sequence"
): CreateFilmOptions {
  return {
    id,
    root_node_id: rootNodeId,
    root_kind: rootKind,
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
  actual: Rational | [number, number] | RationalTime,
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

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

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

    // Half-away-from-zero rounding boundaries at 48kHz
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

    const floatDriftSeconds = Math.abs(floatAcc - 36036);
    assert.ok(floatDriftSeconds > 0, "Expected IEEE-754 float sum to exhibit non-zero drift");

    return `exact=${rationalAcc.toString()}s (864,000 frames, 1,729,728,000 samples); float_drift=${floatDriftSeconds.toExponential(3)}s`;
  });

  test("Negative rational offsets & J-cut clamping at 0/1", () => {
    const negOffset = new RationalTime(-3, 2); // -1.5s J-cut
    assert.equal(negOffset.lt(RationalTime.ZERO), true);

    const clampedAtOrigin = RationalTime.ZERO.add(negOffset).max(RationalTime.ZERO);
    expectRationalEq(clampedAtOrigin, 0, 1, "clamped J-cut at 0/1");

    const unClampedMid = new RationalTime(5, 1).add(negOffset).max(RationalTime.ZERO);
    expectRationalEq(unClampedMid, 7, 2, "mid-timeline J-cut");

    // End-to-end resolver J-cut clamping on beat 0 vs beat 1
    const file = Cutfile.create(":memory:", makeDefaultFilm("jcut_test"));
    try {
      file.putNode({ id: "b0", parent_id: "root", ord: 0, kind: "card", duration: { num: 5, den: 1 } });
      file.putNode({ id: "b1", parent_id: "root", ord: 1, kind: "card", duration: { num: 5, den: 1 } });

      // J-cut before b0: 0 - 3/2 = -3/2 -> clamped start = 0/1, end = (-3/2 + 2) = 1/2
      file.putOverlay({
        id: "ov_jcut_clamp",
        layer: 10,
        start_ref_node_id: "b0",
        start_edge: "start",
        start_offset: { num: -3, den: 2 },
        duration: { num: 2, den: 1 },
        node: { id: "n_ov0", kind: "card" },
      });

      // J-cut before b1: 5 - 3/2 = 7/2, end = 11/2
      file.putOverlay({
        id: "ov_jcut_mid",
        layer: 10,
        start_ref_node_id: "b1",
        start_edge: "start",
        start_offset: { num: -3, den: 2 },
        duration: { num: 2, den: 1 },
        node: { id: "n_ov1", kind: "card" },
      });

      const plan = resolveFilm(file);
      const ov0 = plan.overlays.find((o) => o.overlay_id === "ov_jcut_clamp")!;
      const ov1 = plan.overlays.find((o) => o.overlay_id === "ov_jcut_mid")!;
      expectRationalEq(ov0.start, 0, 1, "ov_jcut_clamp start clamped to 0/1");
      expectRationalEq(ov0.end, 1, 2, "ov_jcut_clamp end (-3/2 + 2 = 1/2)");
      expectRationalEq(ov1.start, 7, 2, "ov_jcut_mid start");
      expectRationalEq(ov1.end, 11, 2, "ov_jcut_mid end");
    } finally {
      file.close();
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
  test("Binary SQLite header magic (CUT1 = 0x43555431, user_version = 1), 8 tables & valid round-trip open", () => {
    const dir = mkdtempSync(join(tmpdir(), "cutfile-hdr-"));
    try {
      const validPath = join(dir, "valid.cut");
      const created = Cutfile.create(validPath, makeDefaultFilm("hdr_valid"));
      created.close();

      // Inspect raw 100-byte SQLite header
      const raw = readFileSync(validPath);
      const magic = raw.subarray(0, 16).toString("utf8");
      assert.equal(magic, "SQLite format 3\0");
      const userVersion = raw.readUInt32BE(60);
      const appId = raw.readUInt32BE(68);
      assert.equal(userVersion, CUTFILE_USER_VERSION);
      assert.equal(userVersion, 1);
      assert.equal(appId, CUTFILE_APP_ID);
      assert.equal(raw.subarray(68, 72).toString("ascii"), "CUT1");

      const reopened = Cutfile.open(validPath, { readOnly: true });
      try {
        const film = reopened.getFilm();
        assert.equal(film.id, "hdr_valid");
        assert.equal(film.schema_version, CUTFILE_SCHEMA_VERSION);
        assert.equal(film.root_node_id, "root");

        // Verify exact 8 canonical tables
        const tables = (
          reopened.db
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)
            .all() as { name: string }[]
        ).map((r) => r.name);
        assert.deepEqual(tables, ["assets", "blobs", "events", "film", "locks", "nodes", "overlays", "revisions"]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Rejects non-Cutfile SQLite DB (wrong application_id)", () => {
    const dir = mkdtempSync(join(tmpdir(), "cutfile-badapp-"));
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

  test("Rejects wrong user_version (0, 2, 3, 99)", () => {
    const dir = mkdtempSync(join(tmpdir(), "cutfile-badver-"));
    try {
      for (const badVersion of [0, 2, 3, 99]) {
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
    const file = Cutfile.create(":memory:", makeDefaultFilm("fk_test"));
    try {
      const fk = file.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
      assert.equal(fk.foreign_keys, 1);

      // 1. events.asset_id -> assets(id)
      assert.throws(() =>
        file.putEvent({
          id: "ev_orphan",
          asset_id: "nonexistent_asset",
          kind: "word",
          label: "ghost",
          in: { num: 0, den: 1 },
          out: { num: 1, den: 1 },
          meta: {},
        })
      );

      // 2. nodes.asset_id -> assets(id)
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO nodes (id, parent_id, kind, asset_id) VALUES ('n1', 'root', 'media', 'missing_asset')`)
          .run()
      );

      // 3. nodes.parent_id -> nodes(id)
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO nodes (id, parent_id, kind) VALUES ('n2', 'missing_parent', 'card')`)
          .run()
      );

      // 4. nodes.overlay_id -> overlays(id)
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO nodes (id, overlay_id, kind) VALUES ('n3', 'missing_overlay', 'card')`)
          .run()
      );

      // 5. overlays.start_ref_node_id -> nodes(id) & end_ref_node_id -> nodes(id)
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO overlays (id, start_ref_node_id, duration_num, duration_den) VALUES ('ov1', 'missing_node', 1, 1)`)
          .run()
      );
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO overlays (id, start_ref_node_id, end_ref_node_id) VALUES ('ov2', 'root', 'missing_end_node')`)
          .run()
      );

      // 6. locks.node_id -> nodes(id)
      assert.throws(() =>
        file.putLock({
          node_id: "missing_node",
          input_hash: "abc",
          blob_sha256: null,
          cached_uri: null,
          sha256: "def",
          meta: {},
        })
      );

      // 7. revisions.parent_id -> revisions(id)
      assert.throws(() =>
        file.db
          .prepare(
            `INSERT INTO revisions (id, parent_id, created_at, author, message, snapshot_json) VALUES ('rev_bad', 'missing_rev', '2026-01-01T00:00:00Z', 'a', 'm', '{}')`
          )
          .run()
      );
    } finally {
      file.close();
    }
  });

  test("Enforces CHECK constraints on film, assets, events, nodes, and overlays", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("check_test"));
    try {
      file.putAsset({ id: "a1", kind: "audio", meta: {} });
      file.putNode({ id: "b1", parent_id: "root", ord: 0, kind: "card", duration: { num: 2, den: 1 } });
      file.putOverlay({
        id: "ov_ok",
        layer: 10,
        start_ref_node_id: "b1",
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_ok", kind: "card" },
      });

      // film: fps_num <= 0, width <= 0
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO film (id, root_node_id, fps_num, fps_den) VALUES ('bad_fps', 'root', 0, 1)`)
          .run()
      );
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO film (id, root_node_id, width, height) VALUES ('bad_dim', 'root', -1920, 1080)`)
          .run()
      );

      // assets: invalid kind, duration_den <= 0
      assert.throws(() =>
        file.db.prepare(`INSERT INTO assets (id, kind) VALUES ('bad_kind', 'hologram')`).run()
      );
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO assets (id, kind, duration_num, duration_den) VALUES ('bad_dur', 'audio', 10, 0)`)
          .run()
      );

      // events: in_den <= 0, out_den <= 0
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den) VALUES ('e1', 'a1', 'word', 'x', 1, 0, 2, 1)`)
          .run()
      );

      // nodes: invalid kind, rate_num <= 0, duration_num < 0, both parent_id and overlay_id set
      assert.throws(() =>
        file.db.prepare(`INSERT INTO nodes (id, parent_id, kind) VALUES ('n_bad', 'root', 'magic')`).run()
      );
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO nodes (id, parent_id, kind, rate_num, rate_den) VALUES ('n_rate0', 'root', 'media', 0, 1)`)
          .run()
      );
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO nodes (id, parent_id, kind, duration_num, duration_den) VALUES ('n_negdur', 'root', 'card', -1, 1)`)
          .run()
      );
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO nodes (id, parent_id, overlay_id, kind) VALUES ('n_both', 'root', 'ov_ok', 'card')`)
          .run()
      );

      // overlays: invalid start_edge, neither duration nor end_ref_node_id, offset_den <= 0
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO overlays (id, start_ref_node_id, start_edge, duration_num, duration_den) VALUES ('ov_edge', 'b1', 'middle', 1, 1)`)
          .run()
      );
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO overlays (id, start_ref_node_id) VALUES ('ov_noend', 'b1')`)
          .run()
      );
      assert.throws(() =>
        file.db
          .prepare(`INSERT INTO overlays (id, start_ref_node_id, start_offset_num, start_offset_den, duration_num, duration_den) VALUES ('ov_zoff', 'b1', 1, 0, 1, 1)`)
          .run()
      );
    } finally {
      file.close();
    }
  });

  test("Enforces partial UNIQUE constraint on (parent_id, option_key) for switch options", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("unique_opt_test"));
    try {
      // Multiple siblings with option_key = NULL under the same parent must succeed
      file.putNode({ id: "seq_a", parent_id: "root", ord: 0, kind: "card", duration: { num: 1, den: 1 } });
      file.putNode({ id: "seq_b", parent_id: "root", ord: 1, kind: "card", duration: { num: 1, den: 1 } });

      // Two switches under root
      file.putNode({ id: "sw_1", parent_id: "root", ord: 2, kind: "switch", active_option: "v1" });
      file.putNode({ id: "sw_2", parent_id: "root", ord: 3, kind: "switch", active_option: "v1" });

      // First option 'v1' under sw_1 succeeds
      file.putNode({
        id: "sw_1_v1",
        parent_id: "sw_1",
        ord: 0,
        kind: "card",
        option_key: "v1",
        duration: { num: 2, den: 1 },
      });

      // Same option_key 'v1' under a DIFFERENT switch sw_2 must succeed
      file.putNode({
        id: "sw_2_v1",
        parent_id: "sw_2",
        ord: 0,
        kind: "card",
        option_key: "v1",
        duration: { num: 2, den: 1 },
      });

      // Second distinct node under the SAME parent_id sw_1 with duplicate option_key 'v1' must fail with UNIQUE constraint error
      assert.throws(
        () =>
          file.db
            .prepare(
              `INSERT INTO nodes (id, parent_id, ord, kind, option_key, duration_num, duration_den) VALUES ('sw_1_v1_dup', 'sw_1', 1, 'card', 'v1', 2, 1)`
            )
            .run(),
        /UNIQUE constraint failed/i
      );
    } finally {
      file.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Core Primitives (Sequence + Stack + Switch) & Resolver Edge Cases
// ---------------------------------------------------------------------------

suite("3. Core Primitives (Sequence + Stack + Switch) & Resolver Edge Cases", () => {
  test("Whole-film multi-segment stack + single-beat stack + live switches (color grade & audio layer)", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("whole_film_stack", "root_stack", "stack"));
    try {
      file.putAsset({ id: "cam_a", kind: "av", duration: { num: 30, den: 1 } });
      file.putAsset({ id: "lut_warm", kind: "lut", meta: { name: "Warm Kodak" } });
      file.putAsset({ id: "lut_cool", kind: "lut", meta: { name: "Cool Teal" } });
      file.putAsset({ id: "ambience", kind: "audio", duration: { num: 30, den: 1 } });

      // Child 0 of root_stack: main_seq (multi-segment sequence: b1 (4s) + single-beat stack b2 (6s) = 10s)
      file.putNode({
        id: "main_seq",
        parent_id: "root_stack",
        ord: 0,
        kind: "sequence",
        children: [
          {
            id: "b1_open",
            ord: 0,
            kind: "media",
            asset_id: "cam_a",
            in: { num: 0, den: 1 },
            out: { num: 4, den: 1 },
            meta: { role: "HOOK" },
          },
          {
            id: "b2_layered",
            ord: 1,
            kind: "stack",
            meta: { role: "CLIMAX" },
            children: [
              {
                id: "b2_video",
                ord: 0,
                kind: "media",
                layer: 0,
                asset_id: "cam_a",
                in: { num: 4, den: 1 },
                out: { num: 10, den: 1 },
              },
              {
                id: "b2_grade_sw",
                ord: 1,
                kind: "switch",
                active_option: "punch",
                children: [
                  {
                    id: "b2_grade_punch",
                    ord: 0,
                    kind: "op",
                    option_key: "punch",
                    op_name: "color.lut",
                    asset_id: "lut_warm",
                    params: { intensity: 0.9 },
                  },
                  {
                    id: "b2_grade_flat",
                    ord: 1,
                    kind: "op",
                    option_key: "flat",
                    op_name: "color.lut",
                    asset_id: "lut_cool",
                    params: { intensity: 0.3 },
                  },
                ],
              },
              {
                id: "b2_title",
                ord: 2,
                kind: "card",
                layer: 5,
                duration: { num: 6, den: 1 },
                params: { text: "ACT II" },
              },
            ],
          },
        ],
      });

      // Child 1 of root_stack: film-wide color grade switch (durationless modifier -> inherits full 10s span!)
      file.putNode({
        id: "film_grade",
        parent_id: "root_stack",
        ord: 1,
        layer: 100,
        kind: "switch",
        active_option: "warm",
        children: [
          {
            id: "grade_warm",
            ord: 0,
            kind: "op",
            option_key: "warm",
            op_name: "color.lut",
            asset_id: "lut_warm",
            params: { intensity: 0.7 },
          },
          {
            id: "grade_cool",
            ord: 1,
            kind: "op",
            option_key: "cool",
            op_name: "color.lut",
            asset_id: "lut_cool",
            params: { intensity: 0.8 },
          },
        ],
      });

      // Child 2 of root_stack: parallel sound design bed
      file.putNode({
        id: "sound_bed",
        parent_id: "root_stack",
        ord: 2,
        layer: 5,
        kind: "media",
        asset_id: "ambience",
        in: { num: 0, den: 1 },
        out: { num: 10, den: 1 },
      });

      const planDefault = resolveFilm(file);
      assert.equal(planDefault.warnings.length, 0);
      expectRationalEq(planDefault.duration, 10, 1, "whole-film stack duration");

      // Main sequence emitted 2 segments: b1_open [0..4] and single-beat stack b2_layered [4..10]
      assert.deepEqual(
        planDefault.segments.map((s) => s.segment_id),
        ["b1_open", "b2_layered"]
      );
      expectRationalEq(planDefault.segments[0].start, 0, 1);
      expectRationalEq(planDefault.segments[0].end, 4, 1);
      expectRationalEq(planDefault.segments[1].start, 4, 1);
      expectRationalEq(planDefault.segments[1].end, 10, 1);
      // Single-beat stack flattens video + active color.lut op + title card into 3 nodes on one segment
      assert.deepEqual(
        planDefault.segments[1].nodes.map((n) => n.id),
        ["b2_video", "b2_grade_punch", "b2_title"]
      );

      // Parallel siblings emitted as __stack_* overlays spanning [0..10] with anchor_resolved_by="stack"
      assert.equal(planDefault.overlays.length, 2);
      const ovBed = planDefault.overlays.find((o) => o.overlay_id === "__stack_sound_bed")!;
      const ovGrade = planDefault.overlays.find((o) => o.overlay_id === "__stack_film_grade")!;
      assert.ok(ovBed && ovGrade);
      assert.equal(ovBed.anchor_resolved_by, "stack");
      assert.equal(ovGrade.anchor_resolved_by, "stack");
      assert.equal(ovBed.layer, 5);
      assert.equal(ovGrade.layer, 100);
      expectRationalEq(ovGrade.start, 0, 1);
      expectRationalEq(ovGrade.end, 10, 1);
      assert.equal(ovGrade.nodes[0].id, "grade_warm");

      // Both switches inherited enclosing stack intervals (b2_grade_sw -> [4..10], film_grade -> [0..10])
      const swB2 = planDefault.switches.find((s) => s.switch_id === "b2_grade_sw")!;
      const swFilm = planDefault.switches.find((s) => s.switch_id === "film_grade")!;
      expectRationalEq(swB2.start, 4, 1);
      expectRationalEq(swB2.end, 10, 1);
      expectRationalEq(swFilm.start, 0, 1);
      expectRationalEq(swFilm.end, 10, 1);

      // Flip both switches via plain Record<string, string> overrides without mutating disk
      const planCool = resolveFilm(file, { film_grade: "cool", b2_grade_sw: "flat" });
      assert.equal(planCool.segments[1].nodes[1].id, "b2_grade_flat");
      assert.equal(planCool.overlays.find((o) => o.overlay_id === "__stack_film_grade")!.nodes[0].id, "grade_cool");
      assert.equal(planCool.switches.find((s) => s.switch_id === "film_grade")!.active_option, "cool");
      assert.equal(planCool.switches.find((s) => s.switch_id === "film_grade")!.default_option, "warm");

      return `segments=2, parallel stack overlays=2, switches=2 (grade+beat override verified)`;
    } finally {
      file.close();
    }
  });

  test("Nested switches (switch -> sequence -> switch, plus switch inside overlay) & unknown-option fallback", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("nested_switches"));
    try {
      // root: b_intro(2s) -> sw_outer -> b_outro(1s)
      //   sw_outer.arm_a -> seq_arm_a: b_pre(3s) -> sw_inner
      //     sw_inner.sub_1 -> b_inner_1(4s)
      //     sw_inner.sub_2 -> b_inner_2(7s)
      //   sw_outer.arm_b -> b_outer_b(5s)
      file.putNode({ id: "b_intro", parent_id: "root", ord: 0, kind: "card", duration: { num: 2, den: 1 } });
      file.putNode({
        id: "sw_outer",
        parent_id: "root",
        ord: 1,
        kind: "switch",
        active_option: "arm_a",
        children: [
          {
            id: "seq_arm_a",
            ord: 0,
            kind: "sequence",
            option_key: "arm_a",
            children: [
              { id: "b_pre", ord: 0, kind: "card", duration: { num: 3, den: 1 } },
              {
                id: "sw_inner",
                ord: 1,
                kind: "switch",
                active_option: "sub_1",
                children: [
                  { id: "b_inner_1", ord: 0, kind: "card", option_key: "sub_1", duration: { num: 4, den: 1 } },
                  { id: "b_inner_2", ord: 1, kind: "card", option_key: "sub_2", duration: { num: 7, den: 1 } },
                ],
              },
            ],
          },
          { id: "b_outer_b", ord: 1, kind: "card", option_key: "arm_b", duration: { num: 5, den: 1 } },
        ],
      });
      file.putNode({ id: "b_outro", parent_id: "root", ord: 2, kind: "card", duration: { num: 1, den: 1 } });

      // Overlay containing a live switch (switches inside overlays are unwrapped & recorded in plan.switches!)
      file.putOverlay({
        id: "ov_title_sw",
        layer: 20,
        start_ref_node_id: "b_intro",
        start_edge: "start",
        duration: { num: 2, den: 1 },
        node: {
          id: "sw_title_style",
          kind: "switch",
          active_option: "minimal",
          children: [
            { id: "n_title_min", ord: 0, kind: "card", option_key: "minimal", params: { text: "Minimal" } },
            { id: "n_title_bold", ord: 1, kind: "card", option_key: "bold", params: { text: "BOLD" } },
          ],
        },
      });

      // Default: arm_a -> sub_1 (2 + 3 + 4 + 1 = 10s)
      const pDefault = resolveFilm(file);
      assert.equal(pDefault.warnings.length, 0);
      assert.deepEqual(
        pDefault.segments.map((s) => s.segment_id),
        ["b_intro", "b_pre", "b_inner_1", "b_outro"]
      );
      expectRationalEq(pDefault.duration, 10, 1, "default nested duration");
      assert.deepEqual(
        pDefault.switches.map((s) => `${s.switch_id}=${s.active_option}`),
        ["sw_outer=arm_a", "sw_inner=sub_1", "sw_title_style=minimal"]
      );
      assert.equal(pDefault.segments[2].switch_id, "sw_inner");
      assert.equal(pDefault.segments[2].option_key, "sub_1");
      assert.equal(pDefault.overlays[0].nodes[0].id, "n_title_min");

      // Override inner + overlay switch: arm_a -> sub_2 (2 + 3 + 7 + 1 = 13s)
      const pInner = resolveFilm(file, { switches: { sw_inner: "sub_2", sw_title_style: "bold" } });
      assert.deepEqual(
        pInner.segments.map((s) => s.segment_id),
        ["b_intro", "b_pre", "b_inner_2", "b_outro"]
      );
      expectRationalEq(pInner.duration, 13, 1, "inner override duration");
      expectRationalEq(pInner.segments[3].start, 12, 1, "outro shifted to 12s");
      assert.equal(pInner.overlays[0].nodes[0].id, "n_title_bold");

      // Override outer switch to arm_b (bypasses sw_inner; 2 + 5 + 1 = 8s)
      const pOuter = resolveFilm(file, { switches: { sw_outer: "arm_b", sw_inner: "sub_2" } });
      assert.deepEqual(
        pOuter.segments.map((s) => s.segment_id),
        ["b_intro", "b_outer_b", "b_outro"]
      );
      expectRationalEq(pOuter.duration, 8, 1, "outer override duration");
      assert.equal(pOuter.segments[1].switch_id, "sw_outer");
      assert.equal(pOuter.segments[1].option_key, "arm_b");
      assert.deepEqual(
        pOuter.switches.map((s) => `${s.switch_id}=${s.active_option}`),
        ["sw_outer=arm_b", "sw_title_style=minimal"]
      );

      // Unknown requested option emits warning and falls back to active_option
      const pUnknown = resolveFilm(file, { switches: { sw_outer: "does_not_exist" } });
      assert.equal(pUnknown.warnings.length, 1);
      assert.ok(pUnknown.warnings[0].includes("does_not_exist"));
      expectRationalEq(pUnknown.duration, 10, 1, "fallback to default arm_a");
    } finally {
      file.close();
    }
  });

  test("Cycle detection in unified node tree warns cleanly and returns 0/1 duration", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("cycle_test"));
    try {
      file.putNode({ id: "seq_a", parent_id: "root", ord: 0, kind: "sequence" });
      file.putNode({ id: "seq_b", parent_id: "seq_a", ord: 0, kind: "sequence" });

      // Introduce a 2-hop parent_id cycle: root -> seq_a -> seq_b -> root (with FK still valid!)
      file.db.prepare(`UPDATE nodes SET parent_id = 'seq_b' WHERE id = 'root'`).run();

      const plan = resolveFilm(file);
      assert.ok(plan.warnings.some((w) => /cycle/i.test(w)), `Expected cycle warning, got ${JSON.stringify(plan.warnings)}`);
      expectRationalEq(plan.duration, 0, 1, "cycle duration");

      // Doctor also flags NODE_CYCLE as an error
      const report = diagnoseCutfile(file);
      assert.equal(report.ok, false);
      assert.ok(report.issues.some((i) => i.code === "NODE_CYCLE"));
    } finally {
      file.close();
    }
  });

  test("Retimed media (rate = 1/2 slow-mo, rate = 2/1 speed-up, rate = 3/2) maps event timestamps accurately", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("retimed_media"));
    try {
      file.putAsset({ id: "cam_a", kind: "av", duration: { num: 60, den: 1 }, meta: {} });
      file.putEvent({ id: "ev_slow", asset_id: "cam_a", kind: "action", label: "drop", in: { num: 11, den: 1 }, out: { num: 12, den: 1 } });
      file.putEvent({ id: "ev_fast", asset_id: "cam_a", kind: "action", label: "snap", in: { num: 13, den: 1 }, out: { num: 15, den: 1 } });
      file.putEvent({ id: "ev_frac", asset_id: "cam_a", kind: "beat", label: "bar2", in: { num: 1, den: 1 }, out: { num: 2, den: 1 } });

      // b_pad: [0, 2]
      file.putNode({ id: "b_pad", parent_id: "root", ord: 0, kind: "card", duration: { num: 2, den: 1 } });
      // b_slow: [2, 10], media in=10, out=14, rate=1/2 (4s source -> 8s timeline, auto-derived!)
      file.putNode({
        id: "b_slow",
        parent_id: "root",
        ord: 1,
        kind: "media",
        asset_id: "cam_a",
        in: { num: 10, den: 1 },
        out: { num: 14, den: 1 },
        rate: { num: 1, den: 2 },
      });
      // b_fast: [10, 14], media in=10, out=18, rate=2/1 (8s source -> 4s timeline)
      file.putNode({
        id: "b_fast",
        parent_id: "root",
        ord: 2,
        kind: "media",
        asset_id: "cam_a",
        in: { num: 10, den: 1 },
        out: { num: 18, den: 1 },
        rate: { num: 2, den: 1 },
      });
      // b_frac: [14, 18], media in=0, out=6, rate=3/2 (6s source -> 4s timeline)
      file.putNode({
        id: "b_frac",
        parent_id: "root",
        ord: 3,
        kind: "media",
        asset_id: "cam_a",
        in: { num: 0, den: 1 },
        out: { num: 6, den: 1 },
        rate: { num: 3, den: 2 },
      });

      // Slow-mo anchors: start -> 2 + (11-10)/(1/2) = 4/1; end -> 2 + (12-10)/(1/2) = 6/1
      file.putOverlay({
        id: "ov_slow_start",
        layer: 10,
        start_ref_node_id: "b_slow",
        start_event_id: "ev_slow",
        start_edge: "start",
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_ss", kind: "card" },
      });
      file.putOverlay({
        id: "ov_slow_end",
        layer: 10,
        start_ref_node_id: "b_slow",
        start_event_id: "ev_slow",
        start_edge: "end",
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_se", kind: "card" },
      });

      // Speed-up anchors: start -> 10 + (13-10)/2 = 23/2; end -> 10 + (15-10)/2 = 25/2
      file.putOverlay({
        id: "ov_fast_start",
        layer: 10,
        start_ref_node_id: "b_fast",
        start_event_id: "ev_fast",
        start_edge: "start",
        duration: { num: 1, den: 2 },
        node: { id: "n_ov_fs", kind: "card" },
      });
      file.putOverlay({
        id: "ov_fast_end",
        layer: 10,
        start_ref_node_id: "b_fast",
        start_event_id: "ev_fast",
        start_edge: "end",
        duration: { num: 1, den: 2 },
        node: { id: "n_ov_fe", kind: "card" },
      });

      // Fractional 3/2 rate anchor: 14 + (1-0)/(3/2) = 44/3 (exact repeating decimal!)
      file.putOverlay({
        id: "ov_frac",
        layer: 10,
        start_ref_node_id: "b_frac",
        start_event_id: "ev_frac",
        start_edge: "start",
        duration: { num: 1, den: 3 },
        node: { id: "n_ov_fr", kind: "card" },
      });

      const plan = resolveFilm(file);
      assert.equal(plan.warnings.length, 0);
      expectRationalEq(plan.duration, 18, 1, "total retimed duration");

      const byId = new Map(plan.overlays.map((o) => [o.overlay_id, o]));
      expectRationalEq(byId.get("ov_slow_start")!.start, 4, 1, "2x slow-mo start");
      expectRationalEq(byId.get("ov_slow_end")!.start, 6, 1, "2x slow-mo end");
      expectRationalEq(byId.get("ov_fast_start")!.start, 23, 2, "2x speed-up start");
      expectRationalEq(byId.get("ov_fast_end")!.start, 25, 2, "2x speed-up end");
      expectRationalEq(byId.get("ov_frac")!.start, 44, 3, "1.5x exact rational start");
      expectRationalEq(byId.get("ov_frac")!.end, 15, 1, "1.5x exact rational end");
    } finally {
      file.close();
    }
  });

  test("Out-of-range event fallback emits warning and uses start_fallback_offset or edge fallback cleanly", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("event_fallback"));
    try {
      file.putAsset({ id: "voice", kind: "audio", duration: { num: 20, den: 1 } });
      file.putEvent({ id: "w_late", asset_id: "voice", kind: "word", label: "punchline", in: { num: 8, den: 1 }, out: { num: 9, den: 1 } });
      file.putEvent({ id: "w_early", asset_id: "voice", kind: "word", label: "setup", in: { num: 1, den: 1 }, out: { num: 2, den: 1 } });

      file.putNode({ id: "b_pad", parent_id: "root", ord: 0, kind: "card", duration: { num: 3, den: 1 } });
      file.putNode({
        id: "sw_main",
        parent_id: "root",
        ord: 1,
        kind: "switch",
        active_option: "full",
        children: [
          {
            id: "n_full",
            ord: 0,
            kind: "media",
            option_key: "full",
            asset_id: "voice",
            in: { num: 0, den: 1 },
            out: { num: 10, den: 1 },
          },
          // Trimmed option [3, 7] excludes both w_early (1..2) and w_late (8..9)
          {
            id: "n_trim",
            ord: 1,
            kind: "media",
            option_key: "trim",
            asset_id: "voice",
            in: { num: 3, den: 1 },
            out: { num: 7, den: 1 },
          },
        ],
      });

      file.putOverlay({
        id: "ov_late",
        layer: 10,
        start_ref_node_id: "sw_main",
        start_event_id: "w_late",
        start_edge: "start",
        start_fallback_offset: { num: 3, den: 2 },
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_late", kind: "card" },
      });
      file.putOverlay({
        id: "ov_early",
        layer: 10,
        start_ref_node_id: "sw_main",
        start_event_id: "w_early",
        start_edge: "start",
        start_fallback_offset: { num: 1, den: 4 },
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_early", kind: "card" },
      });
      file.putOverlay({
        id: "ov_no_fallback",
        layer: 10,
        start_ref_node_id: "sw_main",
        start_event_id: "w_late",
        start_edge: "start",
        start_offset: { num: 1, den: 2 },
        start_fallback_offset: null,
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_nofb", kind: "card" },
      });

      // Full option: all 3 resolve directly from events with zero warnings
      const planFull = resolveFilm(file);
      assert.equal(planFull.warnings.length, 0);
      assert.equal(planFull.overlays.length, 3);
      for (const ov of planFull.overlays) {
        assert.equal(ov.anchor_resolved_by, "event");
      }

      // Trimmed option: emits 3 warnings; fallback offsets resolve to "fallback", null fallback degrades to "edge"
      const planTrim = resolveFilm(file, { switches: { sw_main: "trim" } });
      assert.equal(planTrim.warnings.length, 3);
      assert.equal(planTrim.overlays.length, 3);

      const ovLate = planTrim.overlays.find((o) => o.overlay_id === "ov_late")!;
      const ovEarly = planTrim.overlays.find((o) => o.overlay_id === "ov_early")!;
      const ovNoFb = planTrim.overlays.find((o) => o.overlay_id === "ov_no_fallback")!;
      assert.equal(ovLate.anchor_resolved_by, "fallback");
      assert.equal(ovEarly.anchor_resolved_by, "fallback");
      assert.equal(ovNoFb.anchor_resolved_by, "edge");
      expectRationalEq(ovLate.start, 9, 2, "ov_late fallback 3 + 3/2");
      expectRationalEq(ovEarly.start, 13, 4, "ov_early fallback 3 + 1/4");
      expectRationalEq(ovNoFb.start, 7, 2, "ov_no_fallback edge 3 + 1/2");
    } finally {
      file.close();
    }
  });

  test("Inactive-switch overlay drops cleanly with zero warnings or errors", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("inactive_switch_drop"));
    try {
      file.putNode({
        id: "sw_arc",
        parent_id: "root",
        ord: 0,
        kind: "switch",
        active_option: "opt_a",
        children: [
          { id: "b_a", ord: 0, kind: "card", option_key: "opt_a", duration: { num: 4, den: 1 } },
          { id: "b_b", ord: 1, kind: "card", option_key: "opt_b", duration: { num: 6, den: 1 } },
        ],
      });

      file.putOverlay({
        id: "ov_only_on_b",
        layer: 15,
        start_ref_node_id: "b_b",
        start_edge: "start",
        start_offset: { num: 1, den: 1 },
        duration: { num: 2, den: 1 },
        node: { id: "n_ov_b", kind: "card" },
      });

      // Active = opt_a -> overlay on b_b drops silently
      const planA = resolveFilm(file);
      assert.equal(planA.overlays.length, 0);
      assert.equal(planA.warnings.length, 0);

      // Flip to opt_b -> overlay activates cleanly
      const planB = resolveFilm(file, { switches: { sw_arc: "opt_b" } });
      assert.equal(planB.overlays.length, 1);
      assert.equal(planB.warnings.length, 0);
      expectRationalEq(planB.overlays[0].start, 1, 1);
      expectRationalEq(planB.overlays[0].end, 3, 1);
    } finally {
      file.close();
    }
  });

  test("Trailing L-cut overlay extends film plan.duration past last segment", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("trailing_lcut"));
    try {
      file.putNode({ id: "b_last", parent_id: "root", ord: 0, kind: "card", duration: { num: 10, den: 1 } });

      // L-cut starts 1s before end of b_last (t=9) and lasts 4s -> ends at t=13
      file.putOverlay({
        id: "ov_lcut_tail",
        layer: 20,
        start_ref_node_id: "b_last",
        start_edge: "end",
        start_offset: { num: -1, den: 1 },
        duration: { num: 4, den: 1 },
        node: { id: "n_lcut", kind: "card" },
      });

      const plan = resolveFilm(file);
      expectRationalEq(plan.segments[0].end, 10, 1, "last segment end");
      expectRationalEq(plan.overlays[0].start, 9, 1, "L-cut start");
      expectRationalEq(plan.overlays[0].end, 13, 1, "L-cut end");
      expectRationalEq(plan.duration, 13, 1, "extended film duration");
      assert.equal(plan.duration_seconds, 13);
    } finally {
      file.close();
    }
  });

  test("Deep 3-level nested op DAG (audio.gain -> audio.fade -> media) resolves word-event anchor & compiles PCM", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("deep_op_dag"));
    try {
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
      const blobHash = file.putBlob(wavBytes, "audio/wav");

      file.putAsset({
        id: "dialogue_wav",
        kind: "audio",
        blob_sha256: blobHash,
        sample_rate: sr,
        channels: ch,
        duration: { num: 15, den: 1 },
      });

      file.putEvent({
        id: "w_key",
        asset_id: "dialogue_wav",
        kind: "word",
        label: "cutfile",
        in: { num: 8, den: 1 },
        out: { num: 9, den: 1 },
      });

      file.putNode({ id: "b_intro", parent_id: "root", ord: 0, kind: "card", duration: { num: 2, den: 1 } });

      // 3-level nested op DAG: audio.gain -> audio.fade -> media (in=5, out=10, dur=5)
      file.putNode({
        id: "n_gain",
        parent_id: "root",
        ord: 1,
        kind: "op",
        op_name: "audio.gain",
        params: { db: -6 },
        children: [
          {
            id: "n_fade",
            ord: 0,
            kind: "op",
            op_name: "audio.fade",
            params: { in: [1, 10], out: [1, 10] },
            children: [
              {
                id: "n_media",
                ord: 0,
                kind: "media",
                asset_id: "dialogue_wav",
                in: { num: 5, den: 1 },
                out: { num: 10, den: 1 },
              },
            ],
          },
        ],
      });

      // Anchor overlay to word event inside 3-level deep media leaf:
      // n_gain starts at 2/1, media.in = 5/1, word.in = 8/1 => timeline = 2 + (8 - 5) = 5/1
      file.putOverlay({
        id: "ov_word_deep",
        layer: 10,
        start_ref_node_id: "n_gain",
        start_event_id: "w_key",
        start_edge: "start",
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_deep", kind: "card", params: { room_tone: false } },
      });

      const plan = resolveFilm(file);
      assert.equal(plan.warnings.length, 0);

      // Verify 3-level op DAG preserved in ResolvedNode.children
      const rootNode = plan.segments[1].nodes[0];
      assert.equal(rootNode.op_name, "audio.gain");
      assert.equal(rootNode.children[0].op_name, "audio.fade");
      assert.equal(rootNode.children[0].children[0].kind, "media");
      assert.equal(rootNode.children[0].children[0].asset_id, "dialogue_wav");

      // Verify recursive mediaLeaf tracking resolved the word event accurately
      assert.equal(plan.overlays.length, 1);
      assert.equal(plan.overlays[0].anchor_resolved_by, "event");
      expectRationalEq(plan.overlays[0].start, 5, 1, "deep DAG word-event anchor start");
      expectRationalEq(plan.overlays[0].end, 6, 1, "deep DAG word-event anchor end");

      // Sanity-check in-RAM audio compiler evaluates the 3-level op DAG cleanly
      const audio = compileAudioInRam(file, plan);
      assert.equal(audio.totalFrames, 7 * sr);
      assert.equal(audio.wavBuffer.byteLength, 44 + 7 * sr * ch * 2);
      return `anchor=5/1, audio_compile=${audio.ramCompileMs.toFixed(2)}ms`;
    } finally {
      file.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. High-Scale Stress Benchmark
// ---------------------------------------------------------------------------

interface StressMetrics {
  buildMs: number;
  eventCount: number;
  beatSwitchCount: number;
  optionCount: number;
  arcSwitchCount: number;
  overlayCount: number;
  coldResolveMs: number;
  warmResolveMs: number;
  arcOverrideMs: number;
  clipReflowMs: number;
}

let stressMetrics: StressMetrics | null = null;

suite("4. High-Scale Stress Benchmark (100k events, 500 beat switches / 1k options, 10 arc switches, 50 overlays)", () => {
  test("Build in-memory .cut, resolve <50ms, arc-switch override <50ms, and verify exact overlay reflow", () => {
    const TOTAL_EVENTS = 100_000;
    const ROOT_BEATS = 300;
    const ARC_SWITCHES = 10;
    const BEATS_PER_ARM = 10; // 10 arc switches * 2 arms * 10 beats = 200 arc beats => 500 beat switches / 1,000 options!
    const OVERLAY_COUNT = 50;

    const file = Cutfile.create(":memory:", makeDefaultFilm("stress_100k"));
    try {
      const tBuild0 = performance.now();

      file.db.exec("BEGIN TRANSACTION;");
      try {
        // 1. Primary AV asset with 100,000 indexed events (50,000s timeline, 0.5s per word)
        file.putAsset({
          id: "master_av",
          kind: "av",
          uri: "media/master_av.mov",
          fps: { num: 24000, den: 1001 },
          sample_rate: 48000,
          channels: 2,
          duration: { num: 50_000, den: 1 },
        });

        const insertEvent = file.db.prepare(`
          INSERT INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta)
          VALUES (?, 'master_av', 'word', ?, ?, 2, ?, 2, '{}')
        `);
        for (let i = 0; i < TOTAL_EVENTS; i++) {
          insertEvent.run(`ev_${i}`, `w${i}`, i, i + 1);
        }

        const insertNode = file.db.prepare(`
          INSERT INTO nodes (
            id, parent_id, overlay_id, ord, kind, layer,
            option_key, active_option, asset_id,
            in_num, in_den, out_num, out_den,
            duration_num, duration_den, rate_num, rate_den,
            op_name, params, meta
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, NULL, '{}', '{}')
        `);
        const insertOverlay = file.db.prepare(`
          INSERT INTO overlays (
            id, layer, start_ref_node_id, start_event_id, start_edge,
            start_offset_num, start_offset_den, start_fallback_num, start_fallback_den,
            duration_num, duration_den, meta
          ) VALUES (?, 10, ?, ?, 'start', 0, 1, 0, 1, 1, 1, '{}')
        `);

        // Helper: create a beat switch with 2 competing media options (opt_1, opt_2)
        const createBeatSwitch = (
          parentId: string,
          ord: number,
          beatIdx: number,
          beatId: string,
          baseSec: number,
          dur1 = 5,
          dur2 = 7
        ) => {
          insertNode.run(beatId, parentId, null, ord, "switch", 0, null, "opt_1", null, null, null, null, null, null, null);
          if (beatIdx === 0) {
            // beat_000: opt_1 = 5s [0..5], opt_2 = 12s [2..14] (+7s ripple, -2s intra-beat media-in shift)
            insertNode.run(`n_${beatId}_o1`, beatId, null, 0, "media", 0, "opt_1", null, "master_av", 0, 1, 5, 1, 5, 1);
            insertNode.run(`n_${beatId}_o2`, beatId, null, 1, "media", 0, "opt_2", null, "master_av", 2, 1, 14, 1, 12, 1);
          } else {
            insertNode.run(`n_${beatId}_o1`, beatId, null, 0, "media", 0, "opt_1", null, "master_av", baseSec, 1, baseSec + dur1, 1, dur1, 1);
            insertNode.run(`n_${beatId}_o2`, beatId, null, 1, "media", 0, "opt_2", null, "master_av", baseSec, 1, baseSec + dur2, 1, dur2, 1);
          }
        };

        let rootOrd = 0;
        let nextArc = 0;
        let nextSourceSlot = ROOT_BEATS;

        for (let i = 0; i < ROOT_BEATS; i++) {
          const beatId = `beat_${String(i).padStart(3, "0")}`;
          createBeatSwitch("root", rootOrd++, i, beatId, i * 10);

          if ((i + 1) % 30 === 0 && nextArc < ARC_SWITCHES) {
            const arcId = `arc_${nextArc}`;
            const seqA = `seq_arc_${nextArc}_a`;
            const seqB = `seq_arc_${nextArc}_b`;

            insertNode.run(arcId, "root", null, rootOrd++, "switch", 0, null, "arm_a", null, null, null, null, null, null, null);
            insertNode.run(seqA, arcId, null, 0, "sequence", 0, "arm_a", null, null, null, null, null, null, null, null);
            insertNode.run(seqB, arcId, null, 1, "sequence", 0, "arm_b", null, null, null, null, null, null, null, null);

            // arm_a: 10 beats * 5s = 50s; arm_b: 10 beats * 8s = 80s (+30s delta per arc switch!)
            for (let j = 0; j < BEATS_PER_ARM; j++) {
              createBeatSwitch(seqA, j, -1, `beat_arc_${nextArc}_a_${j}`, nextSourceSlot++ * 10, 5, 7);
              createBeatSwitch(seqB, j, -1, `beat_arc_${nextArc}_b_${j}`, nextSourceSlot++ * 10, 8, 10);
            }
            nextArc++;
          }
        }

        // Attach 50 event-anchored overlays across root beat switches (beat_000 and 49 downstream beats)
        for (let k = 0; k < OVERLAY_COUNT; k++) {
          const targetIdx = k === 0 ? 0 : Math.min(ROOT_BEATS - 1, k * 6);
          const beatId = `beat_${String(targetIdx).padStart(3, "0")}`;
          const evIdx = (targetIdx * 10 + 3) * 2;
          const ovId = `ov_${String(k).padStart(2, "0")}`;
          insertOverlay.run(ovId, beatId, `ev_${evIdx}`);
          insertNode.run(`n_${ovId}`, null, ovId, 0, "card", 10, null, null, null, null, null, null, null, null, null);
        }

        file.db.exec("COMMIT;");
      } catch (err) {
        file.db.exec("ROLLBACK;");
        throw err;
      }

      const buildMs = performance.now() - tBuild0;

      const counts = {
        events: Number((file.db.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c),
        switches: Number((file.db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE kind = 'switch'").get() as { c: number }).c),
        mediaOptions: Number((file.db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE kind = 'media'").get() as { c: number }).c),
        overlays: Number((file.db.prepare("SELECT COUNT(*) AS c FROM overlays").get() as { c: number }).c),
      };
      assert.equal(counts.events, 100_000);
      assert.equal(counts.switches, 510); // 500 beat switches + 10 arc switches
      assert.equal(counts.mediaOptions, 1_000);
      assert.equal(counts.overlays, 50);

      // Measure 1: Cold full resolution
      const tCold0 = performance.now();
      const basePlan = resolveFilm(file);
      const coldResolveMs = performance.now() - tCold0;

      // Measure 2: Warm full resolution
      const tWarm0 = performance.now();
      const warmPlan = resolveFilm(file);
      const warmResolveMs = performance.now() - tWarm0;

      // Measure 3: Flip all 10 multi-beat arc switches to arm_b (+30s each = +300s total!)
      const arcOverrides: Record<string, string> = {};
      for (let a = 0; a < ARC_SWITCHES; a++) {
        arcOverrides[`arc_${a}`] = "arm_b";
      }
      const tArc0 = performance.now();
      const arcPlan = resolveFilm(file, { switches: arcOverrides });
      const arcOverrideMs = performance.now() - tArc0;

      // Measure 4: Flip beat_000 to opt_2 and verify exact rational overlay reflow!
      const tReflow0 = performance.now();
      const reflowPlan = resolveFilm(file, { switches: { beat_000: "opt_2" } });
      const clipReflowMs = performance.now() - tReflow0;

      stressMetrics = {
        buildMs,
        eventCount: counts.events,
        beatSwitchCount: 500,
        optionCount: counts.mediaOptions,
        arcSwitchCount: ARC_SWITCHES,
        overlayCount: counts.overlays,
        coldResolveMs,
        warmResolveMs,
        arcOverrideMs,
        clipReflowMs,
      };

      const activeBeats = ROOT_BEATS + ARC_SWITCHES * BEATS_PER_ARM; // 400 active beat segments
      assert.equal(basePlan.warnings.length, 0);
      assert.equal(basePlan.segments.length, activeBeats);
      assert.equal(basePlan.switches.length, activeBeats + ARC_SWITCHES);
      assert.equal(basePlan.overlays.length, 50);
      assert.ok(basePlan.overlays.every((o) => o.anchor_resolved_by === "event"));
      expectRationalEq(basePlan.duration, activeBeats * 5, 1, "base duration 2000/1");
      assert.deepEqual(warmPlan.duration, basePlan.duration);

      assert.equal(arcPlan.warnings.length, 0);
      assert.equal(arcPlan.segments.length, activeBeats);
      expectRationalEq(arcPlan.duration, activeBeats * 5 + ARC_SWITCHES * BEATS_PER_ARM * 3, 1, "arc override duration 2300/1");

      assert.equal(reflowPlan.warnings.length, 0);
      assert.equal(reflowPlan.overlays.length, 50);
      assert.equal(reflowPlan.segments[0].switch_id, "beat_000");
      assert.equal(reflowPlan.segments[0].option_key, "opt_2");
      expectRationalEq(reflowPlan.segments[0].duration, 12, 1, "beat_000 opt_2 duration");
      expectRationalEq(reflowPlan.duration, activeBeats * 5 + 7, 1, "reflowed film duration 2007/1");

      const baseOvMap = new Map(basePlan.overlays.map((o) => [o.overlay_id, o]));
      const reflowOvMap = new Map(reflowPlan.overlays.map((o) => [o.overlay_id, o]));

      // Overlay 0 (ev_6 @ source 3/1 inside beat_000): opt_1 in=0 -> 3/1; opt_2 in=2 -> 1/1 (-2/1 shift)
      expectRationalEq(baseOvMap.get("ov_00")!.start, 3, 1, "ov_00 before");
      expectRationalEq(reflowOvMap.get("ov_00")!.start, 1, 1, "ov_00 after opt_2 media-in reflow");

      // Overlays 1..49: every single downstream overlay must shift by EXACTLY +7/1 seconds!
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

      assert.ok(coldResolveMs < 50, `Expected full resolution < 50ms, got ${coldResolveMs.toFixed(2)}ms`);
      assert.ok(arcOverrideMs < 50, `Expected arc override resolution < 50ms, got ${arcOverrideMs.toFixed(2)}ms`);
      assert.ok(clipReflowMs < 50, `Expected clip reflow resolution < 50ms, got ${clipReflowMs.toFixed(2)}ms`);

      return `build=${buildMs.toFixed(1)}ms | resolve=${coldResolveMs.toFixed(2)}ms (warm ${warmResolveMs.toFixed(2)}ms) | arc=${arcOverrideMs.toFixed(2)}ms | reflow=${clipReflowMs.toFixed(2)}ms`;
    } finally {
      file.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Authoring SDK, Transactional applyEditPatch, formatFilmTree & diffResolutions
// ---------------------------------------------------------------------------

suite("5. Authoring SDK, Transactional applyEditPatch, formatFilmTree & diffResolutions", () => {
  test("addBeat, addSequence, addStack, addSwitch, addOption, trimNode, splitNode, setRetime & phrase-locked overlays", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("author_sdk_test"));
    try {
      file.putAsset({ id: "interview", kind: "av", uri: "media/interview.mp4", duration: { num: 30, den: 1 } });
      file.putAsset({ id: "broll", kind: "video", uri: "media/broll.mp4", duration: { num: 15, den: 1 } });
      file.putAsset({ id: "music", kind: "audio", uri: "media/music.wav", duration: { num: 60, den: 1 } });

      // Word events on interview [0..10]
      file.putEvent({ id: "w_hello", asset_id: "interview", kind: "word", label: "hello", in: [1, 1], out: [2, 1] });
      file.putEvent({ id: "w_launch", asset_id: "interview", kind: "word", label: "launch", in: [6, 1], out: [7, 1] });
      file.putEvent({ id: "w_now", asset_id: "interview", kind: "word", label: "now", in: [8, 1], out: [9, 1] });

      // 1. addBeat with click-free fade
      const b1 = addBeat(file, {
        nodeId: "b01_open",
        assetId: "interview",
        in: [0, 1],
        out: [10, 1],
        meta: { role: "HOOK" },
      });
      expectRationalEq(b1.duration, 10, 1, "b01_open duration");

      // 2. Anchor phrase-locked B-roll to "now" (t=8/1) BEFORE splitting at "launch" (t=6/1)
      const brollRes = addBrollOverlay(file, {
        overlayId: "ov_broll_now",
        assetId: "broll",
        nodeId: "b01_open",
        phrase: "now",
        duration: [2, 1],
        transform: { x: 0.5, y: 0.1, scale: 0.45, opacity: 0.9 },
      });
      assert.equal(brollRes.startEventId, "w_now");
      assert.ok(brollRes.startFallbackOffset !== null, "phrase-locked B-roll auto-computes fallback offset");
      expectRationalEq(brollRes.startFallbackOffset!, 8, 1, "auto fallback for 'now'");

      // 3. splitNode on spoken phrase "launch" (at t=6/1) -> b01_open [0..6] + b01_after [6..10]
      //    AND automatically re-anchors ov_broll_now onto b01_after!
      const splitRes = splitNode(file, {
        nodeId: "b01_open",
        phrase: "launch",
        rightNodeId: "b01_after",
      });
      assert.equal(splitRes.leftNodeId, "b01_open");
      assert.equal(splitRes.rightNodeId, "b01_after");
      expectRationalEq(splitRes.leftDuration, 6, 1, "left split duration");
      expectRationalEq(splitRes.rightDuration, 4, 1, "right split duration");
      assert.equal(file.getOverlay("ov_broll_now")!.start_ref_node_id, "b01_after", "overlay re-anchored to right node");

      // 4. setRetime on b01_after -> rate=1/2 (4s source -> 8s timeline!)
      const retimeRes = setRetime(file, { nodeId: "b01_after", rate: [1, 2] });
      expectRationalEq(retimeRes.rate, 1, 2, "retime rate");
      expectRationalEq(retimeRes.duration, 8, 1, "retimed duration 4 / (1/2) = 8s");

      // Verify ov_broll_now follows the 0.5x retiming: 6 + (8 - 6) / (1/2) = 10/1!
      const planRetimed = resolveFilm(file);
      expectRationalEq(planRetimed.duration, 14, 1, "6s + 8s = 14s");
      const ovNow = planRetimed.overlays.find((o) => o.overlay_id === "ov_broll_now")!;
      assert.equal(ovNow.anchor_resolved_by, "event");
      expectRationalEq(ovNow.start, 10, 1, "ov_broll_now after 0.5x retime = 6 + 2*2 = 10s");

      // 5. Non-destructive trimNode with asNewOptionKey wraps b01_open into a live switch!
      const trimRes = trimNode(file, {
        nodeId: "b01_open",
        trimEnd: [2, 1],
        asNewOptionKey: "tight",
        switchId: "hook_sw",
        originalOptionKey: "full",
        activate: true,
      });
      assert.equal(trimRes.switchId, "hook_sw");
      assert.equal(trimRes.optionKey, "tight");
      assert.equal(trimRes.createdNewOption, true);
      assert.equal(trimRes.activated, true);
      expectRationalEq(trimRes.duration, 4, 1, "trimmed tight hook = 4s");

      // Verify full vs tight via diffResolutions without mutating disk!
      const planTight = resolveFilm(file);
      expectRationalEq(planTight.duration, 12, 1, "tight hook (4s) + retimed after (8s) = 12s");
      const diffToFull = diffResolutions(file, {}, { switches: { hook_sw: "full" } });
      assert.equal(diffToFull.identical, false);
      expectRationalEq(diffToFull.duration.delta, 2, 1, "diff tight -> full = +2/1s");
      assert.equal(diffToFull.switches.length, 1);
      assert.equal(diffToFull.switches[0].switch_id, "hook_sw");
      assert.equal(diffToFull.switches[0].from_option, "tight");
      assert.equal(diffToFull.switches[0].to_option, "full");
      // Downstream overlay shifted +2s
      const ovDiff = diffToFull.overlays.find((o) => o.overlay_id === "ov_broll_now");
      assert.ok(ovDiff && ovDiff.kind === "changed");
      expectRationalEq(ovDiff.start_shift.delta, 2, 1, "overlay reflow delta in diffResolutions");

      const diffText = formatPlanDiff(diffToFull);
      assert.ok(diffText.includes("CUTFILE PLAN DIFF:"));
      assert.ok(diffText.includes("hook_sw: tight -> full"));

      // 6. addSwitch + addOption + addSequence + addStack + addMusicBed + addCodeOverlay + setMeta
      const endingSw = addSwitch(file, {
        switchId: "ending_sw",
        activeOption: "card_end",
        options: [
          { optionKey: "card_end", duration: [2, 1], card: { text: "THE END" } },
        ],
      });
      assert.equal(endingSw.switchId, "ending_sw");

      // Add a competing multi-beat sequence option to ending_sw
      addSequence(file, {
        id: "ending_alt_seq",
        parentId: "ending_sw",
        optionKey: "alt_arc",
        children: [
          { id: "end_beat_1", ord: 0, kind: "card", duration: { num: 2, den: 1 }, params: { text: "CREDITS 1" } },
          { id: "end_beat_2", ord: 1, kind: "card", duration: { num: 3, den: 1 }, params: { text: "CREDITS 2" } },
        ],
      });
      // Add a 3rd option using addOption
      addOption(file, {
        switchId: "ending_sw",
        optionKey: "punch",
        duration: [1, 1],
        card: { text: "PUNCH" },
      });
      setActiveOption(file, "ending_sw", "alt_arc");
      assert.equal(file.getNode("ending_sw")!.active_option, "alt_arc");

      // Add a single-beat stack
      const stRes = addStack(file, {
        id: "st_stinger",
        children: [
          { id: "st_bg", ord: 0, kind: "card", duration: { num: 1, den: 1 }, params: { text: "LOGO" } },
        ],
      });
      assert.equal(stRes.nodeId, "st_stinger");

      // Add ducked music bed spanning hook_sw .. st_stinger
      const musicRes = addMusicBed(file, {
        overlayId: "ov_music",
        assetId: "music",
        startNodeId: "hook_sw",
        endNodeId: "st_stinger",
        duck: true,
        baseDb: -12,
        duckDb: -22,
      });
      assert.equal(musicRes.ducked, true);

      // Add HTML code overlay with valid window.renderFrame
      const validHtml = `<!doctype html><html><body style="background:transparent"><script>
        window.renderFrame = function(t, duration, params) { document.body.dataset.t = String(t); };
      </script></body></html>`;
      const codeRes = addCodeOverlay(file, {
        overlayId: "ov_lower_third",
        nodeId: "hook_sw",
        phrase: "hello",
        duration: [2, 1],
        html: validHtml,
      });
      assert.equal(codeRes.startEventId, "w_hello");
      assert.ok(codeRes.blobSha256);

      // Reject HTML missing window.renderFrame
      assert.throws(() =>
        addCodeOverlay(file, {
          overlayId: "ov_bad_code",
          nodeId: "hook_sw",
          duration: [1, 1],
          html: "<html><body>Missing renderFrame</body></html>",
        })
      );

      setMeta(file, { target: "film", meta: { argument: "Prove Cutfile authoring works seamlessly." } });
      assert.equal(file.getFilm().meta.argument, "Prove Cutfile authoring works seamlessly.");

      // Verify formatFilmTree output covers SEQUENCE / STACK / SWITCH / SEGMENTS / OVERLAYS
      const treeText = formatFilmTree(file, { switches: { hook_sw: "full" } });
      assert.ok(treeText.includes("SEQUENCE root"));
      assert.ok(treeText.includes("◇ SWITCH hook_sw"));
      assert.ok(treeText.includes("[ACTIVE] full"));
      assert.ok(treeText.includes("[ALT]    tight"));
      assert.ok(treeText.includes("STACK st_stinger"));
      assert.ok(treeText.includes("SEGMENTS ("));
      assert.ok(treeText.includes("OVERLAYS ("));
      assert.ok(treeText.includes("Overrides (--set): hook_sw=full"));

      // Verify removeOverlay & removeNode cleanup
      removeOverlay(file, "ov_lower_third");
      assert.equal(file.getOverlay("ov_lower_third"), null);
      removeNode(file, "st_stinger");
      assert.equal(file.getNode("st_stinger"), null);

      const stats = queryStats(file);
      assert.equal(stats.schema_version, CUTFILE_SCHEMA_VERSION);
      assert.equal(stats.counts.switches, 2);

      return `trim/split/retime/switch/stack/overlays/tree/diff verified`;
    } finally {
      file.close();
    }
  });

  test("applyEditPatch atomic multi-op commit and full rollback on invalid op", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("author_patch_test"));
    try {
      const validHtml = `<!doctype html><html><body style="background:transparent"><script>
        window.renderFrame = function(t, duration, params) { document.body.dataset.t = String(t); };
      </script></body></html>`;

      const patchRes = applyEditPatch(file, {
        description: "Build 2-beat film with switch, option & HTML graphic",
        commitMessage: "atomic edit patch",
        author: "agent",
        ops: [
          { op: "add_beat", nodeId: "b_intro", duration: [3, 1], card: { text: "INTRO" } },
          { op: "add_beat", nodeId: "b_body", duration: [4, 1], card: { text: "BODY" } },
          { op: "add_switch", switchId: "body_sw", wrapNodeId: "b_body", wrapOptionKey: "v1" },
          { op: "add_option", switchId: "body_sw", optionKey: "v2", duration: [5, 1], card: { text: "BODY ALT" }, activate: true },
          { op: "add_code_overlay", overlayId: "ov_lower_third", nodeId: "b_intro", offset: [1, 2], duration: [2, 1], html: validHtml },
        ],
      });

      assert.equal(patchRes.applied, 5);
      assert.ok(patchRes.revision, "commitMessage must create a revision");
      const planAfterCommit = resolveFilm(file);
      expectRationalEq(planAfterCommit.duration, 8, 1, "3s intro + 5s body_sw(v2) = 8s");
      assert.equal(planAfterCommit.segments.length, 2);
      assert.equal(planAfterCommit.switches.length, 1);
      assert.equal(planAfterCommit.overlays.length, 1);

      const revCountBefore = file.listRevisions().length;

      // Invalid patch: op[0] adds a beat, op[1] sets active on a nonexistent switch -> MUST roll back op[0] completely
      assert.throws(() => {
        applyEditPatch(file, {
          commitMessage: "should never commit",
          ops: [
            { op: "add_beat", nodeId: "b_should_rollback", duration: [10, 1], card: { text: "ROLLBACK ME" } },
            { op: "set_active", switchId: "switch_does_not_exist", optionKey: "v99" },
          ],
        });
      });

      const planAfterRollback = resolveFilm(file);
      assert.equal(planAfterRollback.segments.length, 2, "Rolled-back beat must not persist");
      assert.equal(planAfterRollback.segments.some((s) => s.segment_id === "b_should_rollback"), false);
      expectRationalEq(planAfterRollback.duration, 8, 1, "Duration must remain 8s after rollback");
      assert.equal(file.listRevisions().length, revCountBefore, "Failed patch must not commit a revision");

      return `5-op atomic commit & full rollback on op[1] failure verified`;
    } finally {
      file.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Revisions, Multi-Step Persistent Undo, Blob GC & Lossless Dump/Load
// ---------------------------------------------------------------------------

suite("6. Revisions, Multi-Step Persistent Undo, Blob GC & Lossless Dump/Load", () => {
  test("commitRevision -> mutate switch & trim -> undoRevision -> checkoutRevision preserves blobs & events", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("revisions_test"));
    try {
      const blobHtml = "<!doctype html><html><body style='background:transparent'><script>window.renderFrame=()=>{};</script></body></html>";
      const blobSha = file.putBlob(blobHtml, "text/html; charset=utf-8");

      file.putAsset({ id: "cam_a", kind: "av", uri: "media/cam_a.mov", duration: { num: 30, den: 1 } });
      file.putAsset({ id: "gfx_title", kind: "code", engine: "html_canvas", blob_sha256: blobSha, sha256: blobSha });

      file.putEvent({ id: "ev_1", asset_id: "cam_a", kind: "word", label: "action", in: { num: 2, den: 1 }, out: { num: 3, den: 1 } });
      file.putEvent({ id: "ev_2", asset_id: "cam_a", kind: "word", label: "cut", in: { num: 12, den: 1 }, out: { num: 13, den: 1 } });

      // Initial cut (r1): sw_open=v1 (5s [0..5]), b_body (6s [10..16]) -> total 11s
      file.putNode({
        id: "sw_open",
        parent_id: "root",
        ord: 0,
        kind: "switch",
        active_option: "v1",
        meta: { role: "HOOK" },
        children: [
          { id: "n_open_v1", ord: 0, kind: "media", option_key: "v1", asset_id: "cam_a", in: { num: 0, den: 1 }, out: { num: 5, den: 1 } },
          { id: "n_open_v2", ord: 1, kind: "media", option_key: "v2", asset_id: "cam_a", in: { num: 1, den: 1 }, out: { num: 4, den: 1 } },
        ],
      });
      file.putNode({
        id: "b_body",
        parent_id: "root",
        ord: 1,
        kind: "media",
        asset_id: "cam_a",
        in: { num: 10, den: 1 },
        out: { num: 16, den: 1 },
        meta: { role: "BODY" },
      });

      file.putOverlay({
        id: "ov_title",
        layer: 10,
        start_ref_node_id: "sw_open",
        start_event_id: "ev_1",
        start_edge: "start",
        duration: { num: 2, den: 1 },
        node: { id: "n_ov_title", kind: "code", layer: 10, asset_id: "gfx_title", params: { title: "v1" } },
      });

      const assertBlobsAndEventsIntact = (stage: string) => {
        const blob = file.getBlob(blobSha);
        assert.ok(blob, `${stage}: blob intact`);
        assert.equal(Buffer.from(blob.data).toString("utf8"), blobHtml);
        assert.equal(file.getEvent("ev_1")?.label, "action");
        assert.equal(file.getEvent("ev_2")?.label, "cut");
        assert.equal(Number((file.db.prepare("SELECT COUNT(*) AS c FROM blobs").get() as { c: number }).c), 1);
        assert.equal(Number((file.db.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c), 2);
      };

      const plan1 = resolveFilm(file);
      expectRationalEq(plan1.duration, 11, 1, "r1 baseline duration");
      assert.equal(plan1.segments[0].option_key, "v1");
      expectRationalEq(plan1.overlays[0].start, 2, 1, "r1 overlay start");

      const r1 = file.commitRevision("initial rough cut", "alice", { tag: "v1" });
      assert.equal(r1.parent_id, null);

      // Mutate: flip sw_open -> v2 (3s [1..4]) and trim b_body -> 4s [11..15]
      file.setActiveOption("sw_open", "v2");
      file.putNode({
        id: "b_body",
        parent_id: "root",
        ord: 1,
        kind: "media",
        asset_id: "cam_a",
        in: { num: 11, den: 1 },
        out: { num: 15, den: 1 },
      });

      const plan2 = resolveFilm(file);
      expectRationalEq(plan2.duration, 7, 1, "r2 mutated duration");
      assert.equal(plan2.segments[0].option_key, "v2");
      expectRationalEq(plan2.overlays[0].start, 1, 1, "r2 overlay start reflowed to 1/1");

      const r2 = file.commitRevision("tighten open and trim body", "bob", { tag: "v2" });
      assert.equal(r2.parent_id, r1.id);
      assert.deepEqual(file.listRevisions().map((r) => r.id), [r2.id, r1.id]);
      assertBlobsAndEventsIntact("after r2");

      // undoRevision() restores r1
      const undone = file.undoRevision();
      assert.equal(undone?.id, r1.id);
      const planUndo = resolveFilm(file);
      expectRationalEq(planUndo.duration, 11, 1);
      assert.equal(planUndo.segments[0].option_key, "v1");
      expectRationalEq(planUndo.segments[1].nodes[0].in!, 10, 1);
      expectRationalEq(planUndo.overlays[0].start, 2, 1);
      assertBlobsAndEventsIntact("after undo");
      assert.equal(file.undoRevision(), null);

      // checkoutRevision(r2.id) restores r2
      assert.equal(file.checkoutRevision(r2.id).id, r2.id);
      const planOut = resolveFilm(file);
      expectRationalEq(planOut.duration, 7, 1);
      assert.equal(planOut.segments[0].option_key, "v2");
      expectRationalEq(planOut.segments[1].nodes[0].in!, 11, 1);
      expectRationalEq(planOut.overlays[0].start, 1, 1);
      assertBlobsAndEventsIntact("after checkout(r2)");

      assert.throws(() => file.checkoutRevision("rev_does_not_exist"));
      return `r1=${r1.id}, r2=${r2.id} (undo -> r1 -> checkout -> r2 verified)`;
    } finally {
      file.close();
    }
  });

  test("Persistent HEAD across close/reopen, multi-step undo, gcBlobs & lossless dump/load", () => {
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

      const f1 = Cutfile.create(cutPath, makeDefaultFilm("rev_gc_film"));
      try {
        rev1OnlyBlobSha = f1.putBlob("<html><body style='background:transparent'><script>window.renderFrame=()=>'v1';</script></body></html>", "text/html");
        f1.putAsset({ id: "gfx_title", kind: "code", blob_sha256: rev1OnlyBlobSha, sha256: rev1OnlyBlobSha, engine: "html_canvas" });
        f1.putNode({
          id: "sw_1",
          parent_id: "root",
          ord: 0,
          kind: "switch",
          active_option: "v1",
          children: [
            { id: "n_s1_v1", ord: 0, kind: "card", option_key: "v1", duration: { num: 4, den: 1 }, params: { text: "Rev 1 (4s)" } },
          ],
        });

        const r1 = f1.commitRevision("rev1: initial 4s cut", "editor", { step: 1 });
        rev1Id = r1.id;
        assert.equal(f1.getHeadRevisionId(), rev1Id);

        // Rev 2: replace asset blob & add option v2 (6s)
        liveBlobSha = f1.putBlob("<html><body style='background:transparent'><script>window.renderFrame=()=>'v2';</script></body></html>", "text/html");
        f1.putAsset({ id: "gfx_title", kind: "code", blob_sha256: liveBlobSha, sha256: liveBlobSha, engine: "html_canvas" });
        f1.putNode({ id: "n_s1_v2", parent_id: "sw_1", ord: 1, kind: "card", option_key: "v2", duration: { num: 6, den: 1 }, params: { text: "Rev 2 (6s)" } });
        f1.setActiveOption("sw_1", "v2");

        const r2 = f1.commitRevision("rev2: swap to 6s option + v2 gfx", "editor", { step: 2 });
        rev2Id = r2.id;

        // Rev 3: append 3s outro -> total 9s
        f1.putNode({ id: "b_outro", parent_id: "root", ord: 1, kind: "card", duration: { num: 3, den: 1 }, params: { text: "Outro (3s)" } });
        const r3 = f1.commitRevision("rev3: append 3s outro", "editor", { step: 3 });
        rev3Id = r3.id;

        // Insert unreferenced orphan blob
        orphanBlobSha = f1.putBlob(Buffer.alloc(4096, 0x42), "application/octet-stream");
      } finally {
        f1.close();
      }

      // Phase 2: Reopen & verify HEAD persistence + lossless dump/load + gcBlobs + multi-step undo
      const f2 = Cutfile.open(cutPath, { readOnly: false });
      try {
        assert.equal(f2.getHeadRevisionId(), rev3Id, "HEAD must persist across close/reopen");
        expectRationalEq(resolveFilm(f2).duration, 9, 1, "reopened rev3 duration");

        // Lossless dump & load
        const dumped = dumpFilmToJson(f2);
        assert.equal(dumped.schema_version, CUTFILE_SCHEMA_VERSION);
        assert.equal(dumped.revisions.length, 3);
        assert.deepEqual(dumped.revisions.map((r) => r.id), [rev1Id, rev2Id, rev3Id]);

        const reloaded = loadFilmFromJson(reloadedPath, dumped);
        try {
          assert.deepEqual(reloaded.listRevisions().map((r) => r.id), [rev3Id, rev2Id, rev1Id]);
          assert.equal(reloaded.getHeadRevisionId(), rev3Id);
          assert.equal(reloaded.undoRevision()?.id, rev2Id);
          expectRationalEq(resolveFilm(reloaded).duration, 6, 1, "reloaded rev2 duration");
        } finally {
          reloaded.close();
        }

        // gcBlobs dryRun
        const dryGc = f2.gcBlobs({ dryRun: true });
        assert.equal(dryGc.totalBlobs, 3);
        assert.equal(dryGc.referencedBlobs, 2);
        assert.equal(dryGc.removedBlobs, 1);
        assert.equal(dryGc.reclaimedBytes, 4096);
        assert.ok(f2.getBlob(orphanBlobSha) !== null);

        // gcBlobs real: reclaims orphan while keeping live + rev1 historical blobs
        const liveGc = f2.gcBlobs({ includeRevisions: true, vacuum: true });
        assert.equal(liveGc.removedBlobs, 1);
        assert.equal(f2.getBlob(orphanBlobSha), null);
        assert.ok(f2.getBlob(liveBlobSha) !== null);
        assert.ok(f2.getBlob(rev1OnlyBlobSha) !== null);

        // Multi-step undo: rev3 -> rev2 -> rev1 -> null
        assert.equal(f2.undoRevision()?.id, rev2Id);
        expectRationalEq(resolveFilm(f2).duration, 6, 1, "after 1st undo -> rev2");
        assert.equal(f2.undoRevision()?.id, rev1Id);
        expectRationalEq(resolveFilm(f2).duration, 4, 1, "after 2nd undo -> rev1");
        assert.equal(f2.getAsset("gfx_title")?.blob_sha256, rev1OnlyBlobSha);
        assert.ok(f2.getBlob(rev1OnlyBlobSha) !== null);
        assert.equal(f2.undoRevision(), null);
      } finally {
        f2.close();
      }

      // Phase 3: Reopen to verify post-undo HEAD persisted
      const f3 = Cutfile.open(cutPath, { readOnly: true });
      try {
        assert.equal(f3.getHeadRevisionId(), rev1Id);
      } finally {
        f3.close();
      }

      return `3 persistent revisions, multi-step undo, gcBlobs (4096B), lossless dump/load verified`;
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Doctor (diagnoseCutfile), gcCutfile & NLE Exporters (OTIO / FCPXML / SRT)
// ---------------------------------------------------------------------------

suite("7. Doctor (diagnoseCutfile), gcCutfile & NLE Exporters (OTIO / FCPXML / SRT)", () => {
  test("diagnoseCutfile catches missing asset, bad code contract, missing fallback, empty/dangling switch & gcCutfile cleans up", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_doctor_test_"));
    const cutPath = join(tmpDir, "sick_film.cut");
    const file = Cutfile.create(cutPath, makeDefaultFilm("doctor_test"));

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
      file.putEvent({ id: "ev_word_1", asset_id: "cam_missing", kind: "word", in: [1, 1], out: [2, 1], label: "hello" });

      // 2. HTML code asset missing renderFrame & transparent background
      const badHtmlSha = file.putBlob("<html><body><h1>Static Broken Graphic</h1></body></html>", "text/html");
      file.putAsset({ id: "code_bad", kind: "code", blob_sha256: badHtmlSha, sha256: badHtmlSha, engine: "html_canvas" });

      // 3. Timeline clip + empty switch + dangling active_option switch + overlay missing fallback
      file.putNode({ id: "b_cam", parent_id: "root", ord: 0, kind: "media", asset_id: "cam_missing", in: [0, 1], out: [5, 1] });
      file.putNode({ id: "sw_empty", parent_id: "root", ord: 1, kind: "switch", active_option: "none" });
      file.putNode({
        id: "sw_dangling",
        parent_id: "root",
        ord: 2,
        kind: "switch",
        active_option: "ghost_opt",
        children: [{ id: "n_real", ord: 0, kind: "card", option_key: "real_opt", duration: [1, 1] }],
      });

      file.putOverlay({
        id: "ov_no_fallback",
        layer: 20,
        start_ref_node_id: "b_cam",
        start_event_id: "ev_word_1",
        start_offset: { num: 0, den: 1 },
        start_fallback_offset: null,
        duration: { num: 2, den: 1 },
        node: { id: "n_code_bad", kind: "code", layer: 20, asset_id: "code_bad" },
      });

      // 4. Orphaned blob + 3 revisions (to test keepRevisions pruning)
      const orphanSha = file.putBlob(Buffer.alloc(2048, 0x7a), "application/octet-stream");
      file.commitRevision("r1");
      file.commitRevision("r2");
      file.commitRevision("r3");

      const report = diagnoseCutfile(file, { baseDir: tmpDir });
      assert.equal(report.ok, false);
      const codes = new Set(report.issues.map((i) => i.code));
      assert.ok(codes.has("ASSET_MISSING"), "Doctor must flag ASSET_MISSING");
      assert.ok(codes.has("CODE_MISSING_RENDER_FRAME"), "Doctor must flag CODE_MISSING_RENDER_FRAME");
      assert.ok(codes.has("CODE_MISSING_TRANSPARENT_BG"), "Doctor must flag CODE_MISSING_TRANSPARENT_BG");
      assert.ok(codes.has("OVERLAY_MISSING_FALLBACK"), "Doctor must flag OVERLAY_MISSING_FALLBACK");
      assert.ok(codes.has("ORPHANED_BLOBS"), "Doctor must flag ORPHANED_BLOBS");
      assert.ok(codes.has("EMPTY_SWITCH"), "Doctor must flag EMPTY_SWITCH");
      assert.ok(codes.has("SWITCH_DANGLING_ACTIVE_OPTION"), "Doctor must flag SWITCH_DANGLING_ACTIVE_OPTION");
      assert.equal(report.stats.orphanedBlobs, 1);
      assert.equal(report.stats.orphanedBytes, 2048);

      // gcCutfile reclaims orphan blob & prunes older revisions
      const gcRes = gcCutfile(file, { keepRevisions: 1, vacuum: true });
      assert.equal(gcRes.removedBlobs, 1);
      assert.equal(gcRes.reclaimedBlobBytes, 2048);
      assert.equal(gcRes.removedRevisions, 2);
      assert.equal(file.getBlob(orphanSha), null);
      assert.equal(file.listRevisions().length, 1);

      const postGcReport = diagnoseCutfile(file, { baseDir: tmpDir });
      assert.equal(postGcReport.stats.orphanedBlobs, 0);
      assert.equal(postGcReport.issues.some((i) => i.code === "ORPHANED_BLOBS"), false);

      return `caught ${codes.size} issue codes + gcCutfile reclaimed ${gcRes.reclaimedBlobBytes}B & pruned 2 revisions`;
    } finally {
      file.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("exportOtio, exportFcpxml & exportSrt emit exact rational timings and subtitle cues", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("export_test"));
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
      file.putNode({
        id: "b_cam_1",
        parent_id: "root",
        ord: 0,
        kind: "media",
        asset_id: "cam_a",
        in: { num: 0, den: 1 },
        out: dur48Frames.toObject(),
        duration: dur48Frames.toObject(),
        meta: { role: "HOOK" },
      });

      // 24-frame B-roll overlay starting at 12 frames
      file.putOverlay({
        id: "ov_broll",
        layer: 10,
        start_ref_node_id: "b_cam_1",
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
      const otio = JSON.parse(exportOtio(file, plan));
      assert.equal(otio.OTIO_SCHEMA, "Timeline.1");
      const videoTrack = otio.tracks.children.find((t: { kind: string }) => t.kind === "Video");
      const audioTrack = otio.tracks.children.find((t: { kind: string }) => t.kind === "Audio");
      assert.ok(videoTrack, "OTIO must contain a Video track");
      assert.ok(audioTrack, "OTIO must contain an Audio track");
      const vClip = videoTrack.children[0];
      assert.equal(vClip.OTIO_SCHEMA, "Clip.2");
      assert.equal(vClip.source_range.duration.value, 48, "OTIO V1 clip duration must be exact 48 frames");
      assert.ok(Math.abs(vClip.source_range.duration.rate - 24000 / 1001) < 1e-9);
      assert.equal(audioTrack.children[0].source_range.duration.rate, 48000);

      // 2. FCPXML 1.10
      const fcpxml = exportFcpxml(file, plan);
      assert.ok(fcpxml.includes('<fcpxml version="1.10">'));
      assert.ok(fcpxml.includes('frameDuration="1001/24000s"'));
      assert.ok(fcpxml.includes('duration="1001/500s"') || fcpxml.includes('duration="48048/24000s"'));

      // 3. SRT
      const srt = exportSrt(file, plan);
      assert.ok(srt.includes("00:00:00,500 --> 00:00:01,500"), `Unexpected SRT:\n${srt}`);
      assert.ok(srt.includes("Exact rational timelines never drift."));

      return `OTIO (48f @ 24000/1001, A1 48kHz), FCPXML 1.10, SRT verified`;
    } finally {
      file.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Audio Retiming, BS.1770 LUFS Normalization, Blender 3D Recipes & Trust Gate
// ---------------------------------------------------------------------------

suite("8. Audio Retiming, BS.1770 LUFS Normalization, Blender 3D Recipes & Trust Gate", () => {
  test("compileAudioInRam with rate=2/1 and normalizeLufs=true hits -14.0 LUFS", () => {
    const file = Cutfile.create(":memory:", {
      ...makeDefaultFilm("audio_retime_lufs"),
      sample_rate: 48000,
      channels: 2,
      target_lufs: -14.0,
    });

    try {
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

      // 4s source at rate=2/1 -> 2s timeline (440 Hz -> 880 Hz)
      file.putNode({
        id: "n_tone_2x",
        parent_id: "root",
        ord: 0,
        kind: "media",
        asset_id: "tone_440",
        in: { num: 0, den: 1 },
        out: { num: 4, den: 1 },
        rate: { num: 2, den: 1 },
      });

      const plan = resolveFilm(file);
      const rawOut = compileAudioInRam(file, plan, { normalizeLufs: false });
      assert.equal(rawOut.totalFrames, 2 * sr, "Output must be exact 2.0s (96,000 frames)");
      assert.ok(rawOut.measuredLufs < -22);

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
        if (rawPcm[(f - 1) * ch] <= 0 && rawPcm[f * ch] > 0) risingCrossings++;
      }
      assert.ok(Math.abs(risingCrossings - 880) <= 5, `Expected ~880 Hz, measured ${risingCrossings} Hz`);

      const normOut = compileAudioInRam(file, plan, { normalizeLufs: true });
      assert.ok(Math.abs(normOut.measuredLufs - -14.0) <= 0.2);

      const normPcm = decodeWav16Pcm(normOut.wavBuffer);
      const remeasuredLufs = measureIntegratedLufs(normPcm, sr, ch);
      assert.ok(Math.abs(remeasuredLufs - -14.0) <= 0.3);

      return `rate=2/1 (${risingCrossings}Hz from 440Hz), unnorm=${rawOut.measuredLufs.toFixed(2)} -> norm=${normOut.measuredLufs.toFixed(2)} LUFS`;
    } finally {
      file.close();
    }
  });

  test("Comments: keep the film they were about through edits, undo, pruning and dump/load", () => {
    const file = Cutfile.create(":memory:", makeDefaultFilm("comments"));
    addBeat(file, { id: "b1", duration: 4, card: { text: "One" } });
    addBeat(file, { id: "b2", duration: 4, card: { text: "Two" } });
    const base = file.commitRevision("Two beats");
    trimNode(file, { nodeId: "b2", duration: 3 });
    const edited = file.commitRevision("Shorter");
    const note = addComment(file, { text: "Hold this", at: 5.5, author: "Sam" });
    assert.equal(file.getHeadRevisionId(), edited.id);
    assert.deepEqual((note.meta.comment as { at: number[] }).at, [11, 2]);
    assert.throws(() => addComment(file, { text: "x", at: 99 }), /outside the film/);
    assert.throws(() => addComment(file, { text: "x", at: Number.NaN }), /must be a number/);
    assert.throws(() => addComment(file, { text: "x", switches: { nope: "a" } }), /not part of this version/);

    removeNode(file, "b2");
    file.commitRevision("Remove the moment it was about");
    gcCutfile(file, { keepRevisions: 1, vacuum: false });
    assert.deepEqual(file.listRevisions().map((r) => r.message), ["Remove the moment it was about", "Hold this"]);
    const snapshot = JSON.parse(file.getRevision(note.id)!.snapshot_json) as { nodes: { id: string }[] };
    assert.ok(snapshot.nodes.some((n) => n.id === "b2"));
    resolveComment(file, note.id);
    assert.equal((file.getRevision(note.id)!.meta.comment as { resolved: boolean }).resolved, true);
    assert.throws(() => resolveComment(file, file.getHeadRevisionId()!), /not found/);

    const copy = loadFromJson(":memory:", dumpToJson(file));
    assert.equal(copy.getRevision(note.id)!.message, "Hold this");
    copy.checkoutRevision(note.id);
    assert.equal(resolveFilm(copy).duration_seconds, 7);
    copy.close();
    file.close();

    const fresh = Cutfile.create(":memory:", makeDefaultFilm("fresh"));
    addBeat(fresh, { id: "b1", duration: 1, card: { text: "One" } });
    const first = addComment(fresh, { text: "First thing" });
    assert.notEqual(fresh.getHeadRevisionId(), first.id);
    fresh.close();
    assert.ok(base.id);
    return "comment snapshot survives edit, removal, gc and dump/load; HEAD never moves";
  });

  test("WAV reader: extensible headers, long metadata before data & loud failure on unsupported encodings", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_wav_test_"));
    const file = Cutfile.create(":memory:", { ...makeDefaultFilm("wav_headers"), sample_rate: 48000, channels: 2 });
    try {
      const sr = 48000;
      const pcm = new Float32Array(sr * 2);
      for (let f = 0; f < sr; f++) {
        pcm[f * 2] = Math.sin((2 * Math.PI * 440 * f) / sr) * 0.25;
        pcm[f * 2 + 1] = pcm[f * 2] * 0.5;
      }
      const plain = encodeWav16(pcm, sr, 2);
      const chunk = (id: string, body: Buffer): Buffer => {
        const head = Buffer.alloc(8);
        head.write(id, 0, "ascii");
        head.writeUInt32LE(body.length, 4);
        return Buffer.concat([head, body]);
      };
      const riff = (...chunks: Buffer[]): Buffer => {
        const body = Buffer.concat([Buffer.from("WAVE", "ascii"), ...chunks]);
        return chunk("RIFF", body);
      };
      const plainFmt = plain.subarray(20, 36);
      const samples = plain.subarray(44);
      const extensibleFmt = (subFormat: number): Buffer => {
        const fmt = Buffer.alloc(40);
        plainFmt.copy(fmt);
        fmt.writeUInt16LE(0xfffe, 0);
        fmt.writeUInt16LE(22, 16);
        fmt.writeUInt16LE(16, 18);
        fmt.writeUInt32LE(3, 20);
        fmt.writeUInt16LE(subFormat, 24);
        Buffer.from("000000001000800000aa00389b71", "hex").copy(fmt, 26);
        return fmt;
      };

      file.putNode({
        id: "n_wav",
        parent_id: "root",
        ord: 0,
        kind: "media",
        in: { num: 0, den: 1 },
        out: { num: 1, den: 1 },
        asset_id: (file.putAsset({ id: "wav", kind: "audio", uri: "pending.wav", duration: { num: 1, den: 1 } }), "wav"),
      });
      const compile = (wav: Buffer, embed: boolean): Buffer => {
        if (embed) {
          file.putAsset({ id: "wav", kind: "audio", blob_sha256: file.putBlob(wav, "audio/wav"), duration: { num: 1, den: 1 } });
        } else {
          const path = join(tmpDir, "source.wav");
          writeFileSync(path, wav);
          file.putAsset({ id: "wav", kind: "audio", uri: path, duration: { num: 1, den: 1 } });
        }
        return compileAudioInRam(file, resolveFilm(file)).wavBuffer;
      };

      const longMetadata = riff(chunk("fmt ", plainFmt), chunk("bext", Buffer.alloc(20_000)), chunk("data", samples));
      const extensible = riff(chunk("fmt ", extensibleFmt(1)), chunk("data", samples));
      for (const embed of [true, false]) {
        const expected = compile(plain, embed);
        assert.ok(expected.subarray(44).some((b) => b !== 0), "Reference mix must not be silent");
        assert.ok(compile(extensible, embed).equals(expected), "Extensible PCM must match plain PCM");
        assert.ok(compile(longMetadata, embed).equals(expected), "Metadata before data must not matter");
        assert.throws(
          () => compile(riff(chunk("fmt ", extensibleFmt(6)), chunk("data", samples)), embed),
          /Unsupported WAV encoding/
        );
      }
      return "extensible & 20 KB metadata match plain PCM (embedded + file); A-law rejected";
    } finally {
      file.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Blender 3D recipes: embed, extract, dump project, external attach, render CLI & stale hash detection", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_blender_test_"));
    const cutPath = join(tmpDir, "blender_film.cut");
    const sampleScript = `import bpy

def build_scene(ctx):
    title = ctx["params"].get("title", "CUTFILE 3D")
    bpy.ops.object.text_add()
    bpy.context.active_object.data.body = title
`;
    const file = Cutfile.create(cutPath, makeDefaultFilm("blender_film"));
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

      const extracted = extractBlenderRecipe(file, "SCENE_3D_TITLE");
      assert.equal(extracted.script, sampleScript);
      assert.equal(extracted.render_engine, "CYCLES");
      assert.equal(extracted.samples, 32);

      file.putNode({ id: "b_main", parent_id: "root", ord: 0, kind: "card", duration: { num: 1, den: 1 }, params: { text: "BASE", bg: "#101420" } });
      file.putOverlay({
        id: "ov_3d_title",
        layer: 10,
        start_ref_node_id: "b_main",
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
      assert.equal(listBlenderNodes(file, plan1)[0].lock_status, "unlocked");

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
      assert.equal(existsSync(dumped.runnerPath), true);

      // Attach external rendered clip — MUST stay external (blob_sha256 === null)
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
      assert.equal(lock.blob_sha256, null);
      assert.equal(lock.cached_uri, "renders/title_alpha.mov");

      const planLocked = resolveFilm(file);
      assert.equal(listBlenderNodes(file, planLocked)[0].lock_status, "locked");
      assert.equal(verifyLocks(file, planLocked, tmpDir).ok, true);

      // End-to-end CLI render test with locked external 3D alpha overlay
      const outMp4 = join(tmpDir, "final_with_3d.mp4");
      const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split(".").map((n) => Number.parseInt(n, 10) || 0);
      const nodeTsFlags =
        (nodeMajor === 22 && nodeMinor < 18) || (nodeMajor === 23 && nodeMinor < 6)
          ? ["--no-warnings", "--experimental-strip-types"]
          : ["--no-warnings"];
      execFileSync(
        process.execPath,
        [...nodeTsFlags, join(REPO_ROOT, "ts", "cli.ts"), "render", cutPath, outMp4, "--profile", "proxy"],
        { stdio: "pipe", cwd: REPO_ROOT }
      );
      assert.equal(existsSync(outMp4), true);

      // Mutate embedded Blender recipe script -> lock immediately reports stale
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
      assert.equal(listBlenderNodes(file, planStale)[0].lock_status, "stale");
      assert.equal(verifyLocks(file, planStale, tmpDir).counts.stale, 1);

      return `embedded=${embedded.byte_length}B recipe, external lock=${lock.cached_uri}, stale detection & CLI render verified`;
    } finally {
      file.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("renderBlenderNode rejects untrusted execution with requireTrust=true and succeeds with trust=true", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_blender_trust_test_"));
    const cutPath = join(tmpDir, "trust_gate.cut");
    const sentinelPath = join(tmpDir, "blender_executed.sentinel");
    const prevTrustEnv = process.env.CUTFILE_TRUST_SCRIPTS;
    delete process.env.CUTFILE_TRUST_SCRIPTS;

    const file = Cutfile.create(cutPath, makeDefaultFilm("blender_trust"));
    try {
      embedBlenderRecipe(file, {
        id: "SCENE_TRUST",
        name: "Trust Gate Test",
        script: "import bpy\ndef build_scene(ctx):\n    pass\n",
        transparent: true,
      });
      file.putNode({ id: "b1", parent_id: "root", ord: 0, kind: "card", duration: { num: 1, den: 2 }, params: { text: "BG" } });
      file.putOverlay({
        id: "ov_3d",
        layer: 10,
        start_ref_node_id: "b1",
        start_edge: "start",
        start_offset: { num: 0, den: 1 },
        duration: { num: 1, den: 4 },
        node: { id: "n_3d_trust", kind: "3d", layer: 10, asset_id: "SCENE_TRUST" },
      });

      const mockHelperJs = join(tmpDir, "mock_blender_trust.mjs");
      writeFileSync(
        mockHelperJs,
        `import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(${JSON.stringify(sentinelPath)}, "EXECUTED\\n", "utf8");
const ctx = JSON.parse(readFileSync(process.env.CUTFILE_CONTEXT_PATH, "utf8"));
mkdirSync(ctx.out_dir, { recursive: true });
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x22C55E@0.8:s=160x90:r=24:d=0.1,format=rgba", "-frames:v", "2", join(ctx.out_dir, "frame_%04d.png")], { stdio: "pipe" });
`,
        "utf8"
      );
      const isWin = process.platform === "win32";
      const mockBlender = join(tmpDir, isWin ? "mock_blender_trust.cmd" : "mock_blender_trust.sh");
      if (isWin) {
        writeFileSync(mockBlender, `@echo off\r\n"${process.execPath}" "${mockHelperJs}" %*\r\n`, "utf8");
      } else {
        writeFileSync(mockBlender, `#!/bin/sh\nset -e\nexec "${process.execPath}" "${mockHelperJs}" "$@"\n`, "utf8");
        chmodSync(mockBlender, 0o755);
      }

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
      assert.equal(existsSync(sentinelPath), false, "Mock Blender MUST NOT execute when untrusted");

      // 2. Explicit trust: false -> MUST reject with zero execution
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
      assert.equal(existsSync(sentinelPath), true);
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
// 9. Cross-Runtime Parity: TypeScript resolveFilm vs Python cutfile.py resolve
// ---------------------------------------------------------------------------

interface ParityNode {
  id: string;
  kind: string;
  layer: number;
  asset_id: string | null;
  in: Rational | null;
  out: Rational | null;
  rate: Rational;
  op_name: string | null;
  params: Record<string, unknown>;
  children: ParityNode[];
  lock: unknown;
  meta: Record<string, unknown>;
}

function normalizeNodeForParity(raw: Record<string, unknown>): ParityNode {
  const childList = Array.isArray(raw.children)
    ? (raw.children as Record<string, unknown>[])
    : Array.isArray(raw.inputs)
      ? (raw.inputs as Record<string, unknown>[])
      : [];
  return {
    id: String(raw.id),
    kind: String(raw.kind),
    layer: Number(raw.layer ?? 0),
    asset_id: (raw.asset_id as string | null) ?? null,
    in: (raw.in as Rational | null) ?? null,
    out: (raw.out as Rational | null) ?? null,
    rate: raw.rate as Rational,
    op_name: (raw.op_name as string | null) ?? null,
    params: (raw.params as Record<string, unknown>) ?? {},
    children: childList.map(normalizeNodeForParity),
    lock: raw.lock ?? null,
    meta: (raw.meta as Record<string, unknown>) ?? {},
  };
}

function assertPlanParity(tsPlan: ResolvedPlan, pyPlan: Record<string, unknown>, scenario: string): void {
  assert.equal(pyPlan.schema_version, tsPlan.schema_version, `${scenario}: schema_version`);
  assert.equal(pyPlan.film_id, tsPlan.film_id, `${scenario}: film_id`);
  assert.deepEqual(pyPlan.fps, tsPlan.fps, `${scenario}: fps`);
  assert.equal(pyPlan.width, tsPlan.width, `${scenario}: width`);
  assert.equal(pyPlan.height, tsPlan.height, `${scenario}: height`);
  assert.equal(pyPlan.sample_rate, tsPlan.sample_rate, `${scenario}: sample_rate`);
  assert.equal(pyPlan.channels, tsPlan.channels, `${scenario}: channels`);
  assert.equal(pyPlan.target_lufs, tsPlan.target_lufs, `${scenario}: target_lufs`);
  assert.deepEqual(pyPlan.duration, tsPlan.duration, `${scenario}: duration`);
  assert.ok(
    Math.abs(Number(pyPlan.duration_seconds) - tsPlan.duration_seconds) < 1e-12,
    `${scenario}: duration_seconds`
  );

  // Switches parity (exact order, active_option, default_option, options, rational start/end)
  const pySwitches = pyPlan.switches as Array<Record<string, unknown>>;
  assert.equal(pySwitches.length, tsPlan.switches.length, `${scenario}: switches.length`);
  for (let i = 0; i < tsPlan.switches.length; i++) {
    const t = tsPlan.switches[i];
    const p = pySwitches[i];
    assert.equal(p.switch_id, t.switch_id, `${scenario}: switch[${i}].switch_id`);
    assert.equal(p.active_option, t.active_option, `${scenario}: switch[${i}].active_option`);
    assert.equal(p.default_option, t.default_option, `${scenario}: switch[${i}].default_option`);
    assert.deepEqual(p.options, t.options, `${scenario}: switch[${i}].options`);
    assert.deepEqual(p.start, t.start, `${scenario}: switch[${i}].start`);
    assert.deepEqual(p.end, t.end, `${scenario}: switch[${i}].end`);
    assert.deepEqual(p.meta, t.meta, `${scenario}: switch[${i}].meta`);
  }

  // Segments parity (exact rational start/end/duration, switch provenance, normalized node trees)
  const pySegments = pyPlan.segments as Array<Record<string, unknown>>;
  assert.equal(pySegments.length, tsPlan.segments.length, `${scenario}: segments.length`);
  for (let i = 0; i < tsPlan.segments.length; i++) {
    const t = tsPlan.segments[i];
    const p = pySegments[i];
    assert.equal(p.segment_id, t.segment_id, `${scenario}: segment[${i}].segment_id`);
    assert.deepEqual(p.start, t.start, `${scenario}: segment[${i}].start`);
    assert.deepEqual(p.end, t.end, `${scenario}: segment[${i}].end`);
    assert.deepEqual(p.duration, t.duration, `${scenario}: segment[${i}].duration`);
    assert.equal(p.switch_id, t.switch_id, `${scenario}: segment[${i}].switch_id`);
    assert.equal(p.option_key, t.option_key, `${scenario}: segment[${i}].option_key`);
    assert.deepEqual(p.meta, t.meta, `${scenario}: segment[${i}].meta`);
    assert.deepEqual(
      (p.nodes as Record<string, unknown>[]).map(normalizeNodeForParity),
      (t.nodes as unknown as Record<string, unknown>[]).map(normalizeNodeForParity),
      `${scenario}: segment[${i}].nodes`
    );
  }

  // Overlays parity (exact rational start/end/duration, layer, anchor_resolved_by, normalized node trees)
  const pyOverlays = pyPlan.overlays as Array<Record<string, unknown>>;
  assert.equal(pyOverlays.length, tsPlan.overlays.length, `${scenario}: overlays.length`);
  for (let i = 0; i < tsPlan.overlays.length; i++) {
    const t = tsPlan.overlays[i];
    const p = pyOverlays[i];
    assert.equal(p.overlay_id, t.overlay_id, `${scenario}: overlay[${i}].overlay_id`);
    assert.equal(p.layer, t.layer, `${scenario}: overlay[${i}].layer`);
    assert.deepEqual(p.start, t.start, `${scenario}: overlay[${i}].start`);
    assert.deepEqual(p.end, t.end, `${scenario}: overlay[${i}].end`);
    assert.deepEqual(p.duration, t.duration, `${scenario}: overlay[${i}].duration`);
    assert.equal(p.anchor_resolved_by, t.anchor_resolved_by, `${scenario}: overlay[${i}].anchor_resolved_by`);
    assert.deepEqual(p.meta, t.meta, `${scenario}: overlay[${i}].meta`);
    assert.deepEqual(
      (p.nodes as Record<string, unknown>[]).map(normalizeNodeForParity),
      (t.nodes as unknown as Record<string, unknown>[]).map(normalizeNodeForParity),
      `${scenario}: overlay[${i}].nodes`
    );
  }

  // Warning count parity
  assert.equal((pyPlan.warnings as string[]).length, tsPlan.warnings.length, `${scenario}: warnings.length`);
}

suite("9. Cross-Runtime Parity (TypeScript resolveFilm vs Python cutfile.py)", () => {
  test("100% exact rational & structural parity across sequence, whole-film stack, nested switches, retiming & overlays", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_parity_test_"));
    const cutPath = join(tmpDir, "parity.cut");
    const pythonScript = join(REPO_ROOT, "python", "cutfile.py");

    const file = Cutfile.create(cutPath, makeDefaultFilm("parity_film", "root_stack", "stack"));
    try {
      file.putAsset({ id: "cam_a", kind: "av", uri: "media/cam_a.mp4", duration: { num: 60, den: 1 } });
      file.putAsset({ id: "lut_warm", kind: "lut" });
      file.putAsset({ id: "lut_cool", kind: "lut" });

      file.putEvent({ id: "ev_hook", asset_id: "cam_a", kind: "word", label: "boom", in: [1, 1], out: [2, 1] });
      file.putEvent({ id: "ev_late", asset_id: "cam_a", kind: "word", label: "finale", in: [18, 1], out: [19, 1] });

      // Whole-film stack: main_seq + global film_grade switch
      file.putNode({
        id: "main_seq",
        parent_id: "root_stack",
        ord: 0,
        kind: "sequence",
        children: [
          // Beat 0: retimed 3/2 media clip [0..6] -> duration 4s
          {
            id: "b0_retimed",
            ord: 0,
            kind: "media",
            asset_id: "cam_a",
            in: { num: 0, den: 1 },
            out: { num: 6, den: 1 },
            rate: { num: 3, den: 2 },
            meta: { role: "HOOK" },
          },
          // Beat 1: single-beat stack (audio.fade -> media + title card)
          {
            id: "b1_stack",
            ord: 1,
            kind: "stack",
            children: [
              {
                id: "b1_fade",
                ord: 0,
                kind: "op",
                op_name: "audio.fade",
                params: { in: [1, 20], out: [1, 20] },
                children: [
                  {
                    id: "b1_media",
                    ord: 0,
                    kind: "media",
                    asset_id: "cam_a",
                    in: { num: 10, den: 1 },
                    out: { num: 15, den: 1 },
                  },
                ],
              },
              {
                id: "b1_title",
                ord: 1,
                kind: "card",
                layer: 5,
                duration: { num: 5, den: 1 },
                params: { text: "CHAPTER 1" },
              },
            ],
          },
          // Beat 2: nested switch (short vs extended sequence with inner switch)
          {
            id: "sw_ending",
            ord: 2,
            kind: "switch",
            active_option: "short",
            children: [
              {
                id: "b2_short",
                ord: 0,
                kind: "media",
                option_key: "short",
                asset_id: "cam_a",
                in: { num: 15, den: 1 },
                out: { num: 20, den: 1 },
              },
              {
                id: "seq_extended",
                ord: 1,
                kind: "sequence",
                option_key: "extended",
                children: [
                  { id: "b2_ext_a", ord: 0, kind: "card", duration: { num: 3, den: 1 }, params: { text: "EXT A" } },
                  {
                    id: "sw_tag",
                    ord: 1,
                    kind: "switch",
                    active_option: "calm",
                    children: [
                      { id: "tag_calm", ord: 0, kind: "card", option_key: "calm", duration: { num: 2, den: 1 } },
                      { id: "tag_wild", ord: 1, kind: "card", option_key: "wild", duration: { num: 7, den: 2 } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });

      file.putNode({
        id: "sw_grade",
        parent_id: "root_stack",
        ord: 1,
        layer: 100,
        kind: "switch",
        active_option: "warm",
        children: [
          { id: "op_warm", ord: 0, kind: "op", option_key: "warm", op_name: "color.lut", asset_id: "lut_warm", params: { intensity: 0.7 } },
          { id: "op_cool", ord: 1, kind: "op", option_key: "cool", op_name: "color.lut", asset_id: "lut_cool", params: { intensity: 0.9 } },
        ],
      });

      // 1. Event-anchored overlay on retimed beat: 0 + (1-0)/(3/2) = 2/3 s
      file.putOverlay({
        id: "ov_ev_retimed",
        layer: 10,
        start_ref_node_id: "b0_retimed",
        start_event_id: "ev_hook",
        start_edge: "start",
        start_fallback_offset: { num: 1, den: 2 },
        duration: { num: 4, den: 3 },
        node: { id: "n_ov_retimed", kind: "card", params: { text: "BOOM" } },
      });

      // 2. Fallback overlay: ev_late (18..19) is outside b1_stack (10..15) -> triggers fallback!
      file.putOverlay({
        id: "ov_fallback",
        layer: 15,
        start_ref_node_id: "b1_stack",
        start_event_id: "ev_late",
        start_edge: "start",
        start_fallback_offset: { num: 3, den: 4 },
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_fb", kind: "card", params: { text: "FB" } },
      });

      // 3. Trailing L-cut overlay anchored to sw_ending:end (-1/2s, dur 2s -> extends film by +3/2s)
      file.putOverlay({
        id: "ov_lcut",
        layer: 20,
        start_ref_node_id: "sw_ending",
        start_edge: "end",
        start_offset: { num: -1, den: 2 },
        duration: { num: 2, den: 1 },
        node: { id: "n_ov_lcut", kind: "card", params: { text: "TAIL" } },
      });

      // 4. Overlay anchored to inactive option b2_ext_a (drops when short, activates when extended)
      file.putOverlay({
        id: "ov_only_ext",
        layer: 25,
        start_ref_node_id: "b2_ext_a",
        start_edge: "start",
        duration: { num: 1, den: 1 },
        node: { id: "n_ov_ext", kind: "card", params: { text: "EXT ONLY" } },
      });

      const scenarios: Array<{ name: string; overrides: Record<string, string> }> = [
        { name: "default", overrides: {} },
        { name: "grade=cool", overrides: { sw_grade: "cool" } },
        { name: "extended+wild+cool", overrides: { sw_ending: "extended", sw_tag: "wild", sw_grade: "cool" } },
      ];

      for (const sc of scenarios) {
        const tsPlan = resolveFilm(file, { switches: sc.overrides });
        const pyArgs = [pythonScript, "resolve", cutPath];
        for (const [k, v] of Object.entries(sc.overrides)) {
          pyArgs.push("--set", `${k}=${v}`);
        }
        const pyOut = execFileSync("python3", pyArgs, { encoding: "utf8", cwd: REPO_ROOT });
        const pyPlan = JSON.parse(pyOut) as Record<string, unknown>;
        assertPlanParity(tsPlan, pyPlan, sc.name);
      }

      return `3 override scenarios matched 100% (TS resolveFilm === Python cutfile.py)`;
    } finally {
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
    `  Dataset:          ${stressMetrics.eventCount.toLocaleString()} events | ${stressMetrics.beatSwitchCount} beat switches | ${stressMetrics.optionCount.toLocaleString()} options | ${stressMetrics.arcSwitchCount} arc switches | ${stressMetrics.overlayCount} overlays`
  );
  console.log(`  In-memory build:  ${stressMetrics.buildMs.toFixed(2)} ms`);
  console.log(`  Full resolve:     ${stressMetrics.coldResolveMs.toFixed(2)} ms (cold) / ${stressMetrics.warmResolveMs.toFixed(2)} ms (warm)  [limit < 50ms]`);
  console.log(`  Arc override:     ${stressMetrics.arcOverrideMs.toFixed(2)} ms  [limit < 50ms]`);
  console.log(`  Clip opt2 reflow: ${stressMetrics.clipReflowMs.toFixed(2)} ms  [all 50 overlays verified exact]`);
}
console.log("════════════════════════════════════════════════════════════════════");

if (failed > 0) {
  process.exit(1);
}
