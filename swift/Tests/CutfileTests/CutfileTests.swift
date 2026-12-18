import CoreMedia
import CryptoKit
import Foundation
import SQLite3
import XCTest
@testable import Cutfile

final class CutfileTests: XCTestCase {
    private func createTempCutfile(withRevisionsTable: Bool) throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("cutfile-test-\(UUID().uuidString).cut")
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path, &db), SQLITE_OK)
        defer { sqlite3_close(db) }

        var sql = """
            PRAGMA application_id = 0x43555431;
            PRAGMA user_version = 1;
        """
        if withRevisionsTable {
            sql += """
                CREATE TABLE revisions (
                    id            TEXT PRIMARY KEY,
                    parent_id     TEXT,
                    created_at    TEXT NOT NULL,
                    author        TEXT,
                    message       TEXT NOT NULL,
                    snapshot_json TEXT NOT NULL,
                    meta          TEXT NOT NULL DEFAULT '{}'
                );
                INSERT INTO revisions (id, parent_id, created_at, author, message, snapshot_json, meta)
                VALUES
                    ('rev-1', NULL, '2026-01-01T00:00:00.000Z', 'alice', 'Initial cut', '{}', '{"tag":"v1"}'),
                    ('rev-2', 'rev-1', '2026-01-02T00:00:00.000Z', 'bob', 'Tighten intro', '{}', '{}'),
                    ('rev-3', 'rev-2', '2026-01-03T00:00:00.000Z', NULL, 'Final polish', '{}', '{}');
            """
        }
        XCTAssertEqual(sqlite3_exec(db, sql, nil, nil, nil), SQLITE_OK)
        return url
    }

    private func makeDefaultFilm(id: String = "film_test") -> FilmConfig {
        FilmConfig(
            id: id,
            schemaVersion: "cutfile/v1",
            rootSequenceID: "root",
            width: 1920,
            height: 1080,
            fps: RationalTime(24000, 1001),
            colorSpace: "rec709",
            sampleRate: 48000,
            channels: 2,
            targetLufs: -14.0,
            metaJSON: #"{"title":"Test Film"}"#
        )
    }

    // MARK: - Existing Tests (Backwards Compatibility)

    func testRationalArithmeticAndCMTime() {
        let a = RationalTime(1, 3)
        let b = RationalTime(1, 6)
        XCTAssertEqual(a + b, RationalTime(1, 2))
        XCTAssertEqual(a - b, RationalTime(1, 6))
        XCTAssertEqual(RationalTime(24000, 1001).cmTime.timescale, 1001)
        XCTAssertEqual(RationalTime(24000, 1001).cmTime.value, 24000)
    }

    func testListRevisionsGracefullyHandlesMissingTable() throws {
        let url = try createTempCutfile(withRevisionsTable: false)
        defer { try? FileManager.default.removeItem(at: url) }

        let cut = try Cutfile(path: url.path)
        let revisions = try cut.listRevisions()
        XCTAssertEqual(revisions, [])
    }

    func testListRevisionsReturnsOrderedSummariesAndRespectsLimit() throws {
        let url = try createTempCutfile(withRevisionsTable: true)
        defer { try? FileManager.default.removeItem(at: url) }

        let cut = try Cutfile(path: url.path)
        let all = try cut.listRevisions()
        XCTAssertEqual(all.map(\.id), ["rev-3", "rev-2", "rev-1"])
        XCTAssertEqual(all[0].parent_id, "rev-2")
        XCTAssertNil(all[0].author)
        XCTAssertEqual(all[0].message, "Final polish")
        XCTAssertEqual(all[2].author, "alice")
        XCTAssertEqual(all[2].meta, "{\"tag\":\"v1\"}")

        let limited = try cut.listRevisions(limit: 2)
        XCTAssertEqual(limited.map(\.id), ["rev-3", "rev-2"])

        let encoded = try JSONEncoder().encode(all)
        let decoded = try JSONDecoder().decode([RevisionSummary].self, from: encoded)
        XCTAssertEqual(decoded, all)
    }

    // MARK: - Create, Open (RW / RO), Film Config

    func testCreateOnDiskOpenReadWriteAndReadOnly() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("cutfile-rw-\(UUID().uuidString).cut")
        defer { try? FileManager.default.removeItem(at: url) }

        let film = makeDefaultFilm(id: "film_disk")
        do {
            let created = try Cutfile.create(path: url.path, film: film)
            XCTAssertEqual(try created.readFilmConfig(), film)
            created.close()
        }

        // Open read-write and update film config
        let updatedFilm = FilmConfig(
            id: "film_disk",
            schemaVersion: "cutfile/v1",
            rootSequenceID: "root_v2",
            width: 3840,
            height: 2160,
            fps: RationalTime(30, 1),
            colorSpace: "hdr10",
            sampleRate: 48000,
            channels: 2,
            targetLufs: -16.5,
            metaJSON: #"{"title":"4K Cut"}"#
        )
        do {
            let rw = try Cutfile.open(path: url.path, readOnly: false)
            try rw.updateFilmConfig(updatedFilm)
            XCTAssertEqual(try rw.readFilmConfig(), updatedFilm)
            rw.close()
        }

        // Open read-only via open(path:readOnly:true) and legacy init(path:)
        let ro = try Cutfile.open(path: url.path, readOnly: true)
        XCTAssertEqual(try ro.readFilmConfig(), updatedFilm)
        XCTAssertThrowsError(try ro.putSequence(id: "should_fail"))
        ro.close()

        let legacyRO = try Cutfile(path: url.path)
        XCTAssertEqual(try legacyRO.readFilmConfig(), updatedFilm)
        legacyRO.close()
    }

    // MARK: - Blobs & Assets

    func testBlobsAndAssetsCRUD() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm())

        let payload = Data("<html><body>Hello Cutfile</body></html>".utf8)
        let expectedHash = SHA256.hash(data: payload).map { String(format: "%02x", $0) }.joined()

        let sha1 = try cut.putBlob(payload, mime: "text/html")
        let sha2 = try cut.putBlob(payload, mime: "text/html") // INSERT OR IGNORE deduplication
        XCTAssertEqual(sha1, expectedHash)
        XCTAssertEqual(sha2, expectedHash)

        let blob = try cut.getBlob(sha256: sha1)
        XCTAssertNotNil(blob)
        XCTAssertEqual(blob?.sha256, expectedHash)
        XCTAssertEqual(blob?.mime, "text/html")
        XCTAssertEqual(blob?.byteLength, payload.count)
        XCTAssertEqual(blob?.data, payload)
        XCTAssertFalse(blob?.createdAt.isEmpty ?? true)

        // Empty blob must bind cleanly (not NULL)
        let emptySHA = try cut.putBlob(Data(), mime: "application/octet-stream")
        let emptyBlob = try cut.getBlob(sha256: emptySHA)
        XCTAssertEqual(emptyBlob?.byteLength, 0)
        XCTAssertEqual(emptyBlob?.data, Data())

        XCTAssertNil(try cut.getBlob(sha256: "nonexistent"))

        // Assets CRUD
        let videoAsset = AssetRecord(
            id: "a_cam1",
            kind: "av",
            uri: "file:///media/cam1.mov",
            proxyURI: "file:///media/cam1_proxy.mp4",
            blobSHA256: nil,
            sha256: "abc123",
            engine: nil,
            width: 1920,
            height: 1080,
            fps: RationalTime(24000, 1001),
            sampleRate: 48000,
            channels: 2,
            colorSpace: "rec709",
            duration: RationalTime(120, 1),
            startTC: "01:00:00:00",
            metaJSON: #"{"camera":"A"}"#
        )
        let codeAsset = AssetRecord(
            id: "a_lower3rd",
            kind: "code",
            uri: nil,
            proxyURI: nil,
            blobSHA256: sha1,
            sha256: sha1,
            engine: "html_canvas",
            width: 1920,
            height: 1080,
            fps: nil,
            sampleRate: nil,
            channels: nil,
            colorSpace: nil,
            duration: nil,
            startTC: nil,
            metaJSON: #"{"name":"Lower Third"}"#
        )

        try cut.putAsset(videoAsset)
        try cut.putAsset(codeAsset)

        XCTAssertEqual(try cut.getAsset(id: "a_cam1"), videoAsset)
        XCTAssertEqual(try cut.getAsset(id: "a_lower3rd"), codeAsset)
        XCTAssertEqual(try cut.listAssets().map(\.id), ["a_cam1", "a_lower3rd"])
        XCTAssertEqual(try cut.listAssets(kind: "code").map(\.id), ["a_lower3rd"])

        // Upsert update
        let updatedCode = AssetRecord(
            id: "a_lower3rd",
            kind: "code",
            blobSHA256: sha1,
            engine: "webgl",
            metaJSON: #"{"name":"Lower Third v2"}"#
        )
        try cut.putAsset(updatedCode)
        XCTAssertEqual(try cut.getAsset(id: "a_lower3rd")?.engine, "webgl")
        XCTAssertEqual(try cut.getAsset(id: "a_lower3rd")?.metaJSON, #"{"name":"Lower Third v2"}"#)

        try cut.deleteAsset(id: "a_lower3rd")
        XCTAssertNil(try cut.getAsset(id: "a_lower3rd"))
        XCTAssertEqual(try cut.listAssets().count, 1)
    }

    // MARK: - Events

    func testEventsCRUDAndFiltering() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm())
        try cut.putAsset(AssetRecord(id: "a1", kind: "av", uri: "file:///a1.mov"))
        try cut.putAsset(AssetRecord(id: "a2", kind: "audio", uri: "file:///a2.wav"))

        let e1 = EventRecord(
            id: "ev_w2",
            assetID: "a1",
            kind: "word",
            label: "world",
            inTime: RationalTime(5, 2),
            outTime: RationalTime(3, 1),
            metaJSON: #"{"confidence":0.98}"#
        )
        let e2 = EventRecord(
            id: "ev_w1",
            assetID: "a1",
            kind: "word",
            label: "hello",
            inTime: RationalTime(1, 1),
            outTime: RationalTime(2, 1),
            metaJSON: #"{"confidence":0.99}"#
        )
        let e3 = EventRecord(
            id: "ev_beat1",
            assetID: "a2",
            kind: "beat",
            label: "bar1.1",
            inTime: RationalTime(1, 2),
            outTime: RationalTime(1, 2),
            metaJSON: "{}"
        )

        try cut.putEvent(e1)
        try cut.putEvent(e2)
        try cut.putEvent(e3)

        XCTAssertEqual(try cut.readEvent(id: "ev_w2"), e1)
        XCTAssertEqual(try cut.listEvents().map(\.id), ["ev_beat1", "ev_w1", "ev_w2"])
        XCTAssertEqual(try cut.listEvents(assetID: "a1").map(\.id), ["ev_w1", "ev_w2"])
        XCTAssertEqual(try cut.listEvents(kind: "beat").map(\.id), ["ev_beat1"])
        XCTAssertEqual(try cut.listEvents(assetID: "a1", kind: "word").map(\.id), ["ev_w1", "ev_w2"])
    }

    // MARK: - Spans, Takes, Nodes, Choice Stack, Resolve (params + meta)

    func testSpansTakesNodesRawAndResolveWithParamsAndMeta() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm())
        try cut.putAsset(AssetRecord(id: "a1", kind: "av", uri: "file:///a1.mov"))
        try cut.putAsset(AssetRecord(id: "a2", kind: "av", uri: "file:///a2.mov"))

        try cut.putSpan(id: "s1", activeTakeID: "t1", metaJSON: #"{"label":"Intro"}"#)
        try cut.putSpan(id: "s2", activeTakeID: "t1", metaJSON: #"{"label":"Body"}"#)

        let mediaChild = NodeInputSpec(
            id: "n_media_1",
            kind: "media",
            layer: 0,
            assetID: "a1",
            inTime: RationalTime(10, 1),
            outTime: RationalTime(15, 1),
            rate: .one,
            opName: nil,
            paramsJSON: #"{"volume":0.8}"#,
            inputs: [],
            metaJSON: #"{"clip":"camA"}"#
        )
        let opNode = NodeInputSpec(
            id: "n_fade_1",
            kind: "op",
            layer: 0,
            assetID: nil,
            inTime: nil,
            outTime: nil,
            rate: .one,
            opName: "audio.fade",
            paramsJSON: #"{"in_sec":0.5}"#,
            inputs: [mediaChild],
            metaJSON: #"{"effect":"fade"}"#
        )
        try cut.putTake(
            spanID: "s1",
            takeID: "t1",
            duration: RationalTime(5, 1),
            nodes: [opNode],
            metaJSON: #"{"takeLabel":"Long Intro"}"#
        )

        let take2Node = NodeInputSpec(
            id: "n_media_1b",
            kind: "media",
            layer: 0,
            assetID: "a2",
            inTime: RationalTime(0, 1),
            outTime: RationalTime(3, 1),
            paramsJSON: #"{"volume":1.0}"#,
            metaJSON: #"{"clip":"camB"}"#
        )
        try cut.putTake(spanID: "s1", takeID: "t2", duration: RationalTime(3, 1), nodes: [take2Node])

        // Span 2 uses a universal `choice` node
        let choiceNode = NodeInputSpec(
            id: "n_choice_body",
            kind: "choice",
            layer: 0,
            paramsJSON: #"{"active":"n_body_a","label":"Body Angle"}"#,
            inputs: [
                NodeInputSpec(id: "n_body_a", kind: "media", assetID: "a1", inTime: .zero, outTime: RationalTime(4, 1), paramsJSON: #"{"grade":"warm"}"#, metaJSON: #"{"label":"Wide"}"#),
                NodeInputSpec(id: "n_body_b", kind: "media", assetID: "a2", inTime: .zero, outTime: RationalTime(4, 1), paramsJSON: #"{"grade":"cool"}"#, metaJSON: #"{"label":"Close"}"#),
            ],
            metaJSON: #"{"group":"body"}"#
        )
        try cut.putTake(spanID: "s2", takeID: "t1", duration: RationalTime(4, 1), nodes: [choiceNode])

        try cut.appendSequenceItem(sequenceID: "root", itemKind: "span", itemID: "s1")
        try cut.appendSequenceItem(sequenceID: "root", itemKind: "span", itemID: "s2")
        XCTAssertEqual(try cut.listSequenceItems(sequenceID: "root").map(\.itemID), ["s1", "s2"])
        XCTAssertEqual(try cut.listSpans().map(\.id), ["s1", "s2"])
        XCTAssertEqual(try cut.listTakes(spanID: "s1").map(\.id), ["t1", "t2"])

        // Raw node loader preserves nested structure & un-unwrapped choice node
        let rawS1 = try cut.loadTakeNodesRaw(spanID: "s1", takeID: "t1")
        XCTAssertEqual(rawS1, [opNode])
        let rawS2 = try cut.loadTakeNodesRaw(spanID: "s2", takeID: "t1")
        XCTAssertEqual(rawS2, [choiceNode])

        // Resolve and verify params & meta propagation
        let plan = try cut.resolve()
        XCTAssertEqual(plan.duration, RationalTime(9, 1))
        XCTAssertEqual(plan.spans.count, 2)
        XCTAssertEqual(plan.spans[0].meta, #"{"label":"Intro"}"#)
        XCTAssertEqual(plan.spans[0].nodes[0].params, #"{"in_sec":0.5}"#)
        XCTAssertEqual(plan.spans[0].nodes[0].meta, #"{"effect":"fade"}"#)
        XCTAssertEqual(plan.spans[0].nodes[0].inputs[0].params, #"{"volume":0.8}"#)
        XCTAssertEqual(plan.spans[0].nodes[0].inputs[0].meta, #"{"clip":"camA"}"#)

        // Choice node unwrapped to n_body_a
        XCTAssertEqual(plan.spans[1].nodes[0].id, "n_body_a")
        XCTAssertEqual(plan.spans[1].nodes[0].params, #"{"grade":"warm"}"#)
        XCTAssertEqual(plan.node_choices?.count, 1)
        XCTAssertEqual(plan.node_choices?[0].active_take_id, "n_body_a")

        // In-memory node & take overrides
        let overridden = try cut.resolve(options: ResolveOptions(
            takeOverrides: ["s1": "t2"],
            nodeOverrides: ["n_choice_body": "n_body_b"]
        ))
        XCTAssertEqual(overridden.duration, RationalTime(7, 1))
        XCTAssertEqual(overridden.spans[0].take_id, "t2")
        XCTAssertEqual(overridden.spans[1].nodes[0].id, "n_body_b")
        XCTAssertEqual(overridden.spans[1].nodes[0].params, #"{"grade":"cool"}"#)

        // Persistent take switch + invalid take error
        XCTAssertThrowsError(try cut.setActiveTake(spanID: "s1", takeID: "does_not_exist"))
        try cut.setActiveTake(spanID: "s1", takeID: "t2")
        XCTAssertEqual(try cut.resolve().duration, RationalTime(7, 1))

        // Replace sequence items
        try cut.replaceSequenceItems(sequenceID: "root", items: [(kind: "span", id: "s2")])
        XCTAssertEqual(try cut.listSequenceItems(sequenceID: "root").map(\.itemID), ["s2"])
        XCTAssertEqual(try cut.resolve().duration, RationalTime(4, 1))

        // Codable round-trip + backwards-compatible decoding without params/meta
        let planData = try JSONEncoder().encode(plan)
        let decodedPlan = try JSONDecoder().decode(ResolvedPlan.self, from: planData)
        XCTAssertEqual(decodedPlan, plan)

        let legacyNodeJSON = """
        {"id":"n1","kind":"card","layer":0,"rate":[1,1],"inputs":[]}
        """.data(using: .utf8)!
        let decodedLegacyNode = try JSONDecoder().decode(ResolvedNode.self, from: legacyNodeJSON)
        XCTAssertEqual(decodedLegacyNode.params, "{}")
        XCTAssertEqual(decodedLegacyNode.meta, "{}")
    }

    // MARK: - Branches & Overlays & Locks

    func testBranchesOverlaysLocksAndClearTimelineGraph() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm())
        let htmlBlob = try cut.putBlob(Data("<canvas/>".utf8), mime: "text/html")
        try cut.putAsset(AssetRecord(id: "a_main", kind: "av", uri: "file:///main.mov"))
        try cut.putAsset(AssetRecord(id: "a_gfx", kind: "code", blobSHA256: htmlBlob, engine: "html_canvas"))

        try cut.putEvent(EventRecord(
            id: "ev_hit",
            assetID: "a_main",
            kind: "word",
            label: "boom",
            inTime: RationalTime(12, 1),
            outTime: RationalTime(13, 1),
            metaJSON: #"{"emphasis":true}"#
        ))

        try cut.putSpan(id: "s_hook", activeTakeID: "t1", metaJSON: #"{"beat":"hook"}"#)
        try cut.putTake(
            spanID: "s_hook",
            takeID: "t1",
            duration: RationalTime(5, 1),
            nodes: [
                NodeInputSpec(
                    id: "n_hook",
                    kind: "media",
                    assetID: "a_main",
                    inTime: RationalTime(10, 1),
                    outTime: RationalTime(15, 1)
                )
            ]
        )

        // Branch point with 2 competing endings
        try cut.putBranchPoint(id: "bp_ending", activeBranchID: "soft", metaJSON: #"{"label":"Ending"}"#)
        try cut.putBranch(branchPointID: "bp_ending", branchID: "soft", sequenceID: "seq_soft", metaJSON: #"{"tone":"soft"}"#)
        try cut.putBranch(branchPointID: "bp_ending", branchID: "punchy", sequenceID: "seq_punchy", metaJSON: #"{"tone":"punchy"}"#)

        try cut.putSpan(id: "s_end_soft", activeTakeID: "t1")
        try cut.putTake(spanID: "s_end_soft", takeID: "t1", duration: RationalTime(6, 1), nodes: [
            NodeInputSpec(id: "n_soft", kind: "card", paramsJSON: #"{"text":"Fin"}"#)
        ])
        try cut.appendSequenceItem(sequenceID: "seq_soft", itemKind: "span", itemID: "s_end_soft")

        try cut.putSpan(id: "s_end_punchy", activeTakeID: "t1")
        try cut.putTake(spanID: "s_end_punchy", takeID: "t1", duration: RationalTime(2, 1), nodes: [
            NodeInputSpec(id: "n_punchy", kind: "card", paramsJSON: #"{"text":"BOOM"}"#)
        ])
        try cut.appendSequenceItem(sequenceID: "seq_punchy", itemKind: "span", itemID: "s_end_punchy")

        try cut.appendSequenceItem(sequenceID: "root", itemKind: "span", itemID: "s_hook")
        try cut.appendSequenceItem(sequenceID: "root", itemKind: "branch_point", itemID: "bp_ending")

        XCTAssertEqual(try cut.listBranchPoints().map(\.id), ["bp_ending"])
        XCTAssertEqual(try cut.listBranches(branchPointID: "bp_ending").map(\.id), ["punchy", "soft"])

        // Event-anchored overlay (ev_hit at 12s inside media starting at 10s -> timeline 2s)
        let overlay = OverlayInputSpec(
            id: "ov_callout",
            layer: 20,
            startRefSpanID: "s_hook",
            startEventID: "ev_hit",
            startEdge: "start",
            startOffset: RationalTime(0, 1),
            startFallbackOffset: RationalTime(1, 1),
            duration: RationalTime(2, 1),
            node: NodeInputSpec(
                id: "n_ov_gfx",
                kind: "code",
                layer: 20,
                assetID: "a_gfx",
                paramsJSON: #"{"text":"BOOM!"}"#,
                metaJSON: #"{"style":"bold"}"#
            ),
            metaJSON: #"{"purpose":"word-callout"}"#
        )
        try cut.putOverlay(overlay)
        XCTAssertEqual(try cut.listOverlayIDs(), ["ov_callout"])

        // Lock on overlay node
        try cut.putLock(LockRecord(
            node_id: "n_ov_gfx",
            input_hash: "hash_1",
            blob_sha256: htmlBlob,
            cached_uri: "file:///cache/gfx.mov",
            sha256: "deadbeef",
            locked_at: "2026-06-01T12:00:00.000Z",
            metaJSON: #"{"renderer":"webkit"}"#
        ))
        let latestLock = try cut.readLatestLock(nodeID: "n_ov_gfx")
        XCTAssertEqual(latestLock?.sha256, "deadbeef")
        XCTAssertEqual(latestLock?.metaJSON, #"{"renderer":"webkit"}"#)

        let planSoft = try cut.resolve()
        XCTAssertEqual(planSoft.duration, RationalTime(11, 1))
        XCTAssertEqual(planSoft.branch_choices.first?.branch_id, "soft")
        XCTAssertEqual(planSoft.overlays.count, 1)
        XCTAssertEqual(planSoft.overlays[0].start, RationalTime(2, 1))
        XCTAssertEqual(planSoft.overlays[0].end, RationalTime(4, 1))
        XCTAssertEqual(planSoft.overlays[0].anchor_source, "event")
        XCTAssertEqual(planSoft.overlays[0].meta, #"{"purpose":"word-callout"}"#)
        XCTAssertEqual(planSoft.overlays[0].node.params, #"{"text":"BOOM!"}"#)
        XCTAssertEqual(planSoft.overlays[0].node.lock?.sha256, "deadbeef")

        // Switch active branch persistently
        XCTAssertThrowsError(try cut.setActiveBranch(branchPointID: "bp_ending", branchID: "missing"))
        try cut.setActiveBranch(branchPointID: "bp_ending", branchID: "punchy")
        let planPunchy = try cut.resolve()
        XCTAssertEqual(planPunchy.duration, RationalTime(7, 1))
        XCTAssertEqual(planPunchy.branch_choices.first?.branch_id, "punchy")

        // Clear lock for node & delete overlay
        try cut.clearLocks(nodeID: "n_ov_gfx")
        XCTAssertNil(try cut.readLatestLock(nodeID: "n_ov_gfx"))

        try cut.deleteOverlay(id: "ov_callout")
        XCTAssertEqual(try cut.listOverlayIDs(), [])
        XCTAssertEqual(try cut.resolve().overlays.count, 0)

        // Commit a revision before clearTimelineGraph so we verify revisions are preserved
        let rev = try cut.commitRevision(message: "Before clear")

        // Clear timeline graph — must preserve blobs, assets, events, revisions, film, root sequence
        try cut.clearTimelineGraph()
        XCTAssertEqual(try cut.listSpans(), [])
        XCTAssertEqual(try cut.listBranchPoints(), [])
        XCTAssertEqual(try cut.listSequenceItems(sequenceID: "root"), [])
        XCTAssertEqual(try cut.resolve().duration, .zero)

        // Preserved tables
        XCTAssertNotNil(try cut.getBlob(sha256: htmlBlob))
        XCTAssertEqual(try cut.listAssets().count, 2)
        XCTAssertNotNil(try cut.readEvent(id: "ev_hit"))
        XCTAssertEqual(try cut.listRevisions().map(\.id), [rev.id])
    }

    // MARK: - Transactions & Savepoints

    func testTransactionsCommitAndRollback() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm())

        enum SampleError: Error { case boom }

        // Outer rollback reverts writes
        XCTAssertThrowsError(try cut.inTransaction {
            try cut.putSpan(id: "s_rolled_back", activeTakeID: "t1")
            throw SampleError.boom
        })
        XCTAssertEqual(try cut.listSpans(), [])

        // Nested savepoint rollback preserves outer work
        try cut.inTransaction {
            try cut.putSpan(id: "s_kept", activeTakeID: "t1")
            XCTAssertThrowsError(try cut.inTransaction {
                try cut.putSpan(id: "s_inner_failed", activeTakeID: "t1")
                throw SampleError.boom
            })
        }
        XCTAssertEqual(try cut.listSpans().map(\.id), ["s_kept"])
    }

    // MARK: - Revisions: Commit -> Mutate -> Undo -> Checkout

    func testRevisionsCommitMutateUndoAndCheckout() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm(id: "film_rev"))
        let blobSHA = try cut.putBlob(Data("shader code".utf8), mime: "text/plain")
        try cut.putAsset(AssetRecord(id: "a1", kind: "av", uri: "file:///a1.mov", duration: RationalTime(30, 1)))
        try cut.putAsset(AssetRecord(id: "a_code", kind: "code", blobSHA256: blobSHA, engine: "html_canvas"))
        try cut.putEvent(EventRecord(
            id: "ev1",
            assetID: "a1",
            kind: "word",
            label: "action",
            inTime: RationalTime(1, 1),
            outTime: RationalTime(2, 1)
        ))

        try cut.putSpan(id: "s1", activeTakeID: "t1", metaJSON: #"{"version":1}"#)
        try cut.putTake(spanID: "s1", takeID: "t1", duration: RationalTime(5, 1), nodes: [
            NodeInputSpec(id: "n1", kind: "media", assetID: "a1", inTime: .zero, outTime: RationalTime(5, 1))
        ])
        try cut.putTake(spanID: "s1", takeID: "t2", duration: RationalTime(2, 1), nodes: [
            NodeInputSpec(id: "n2", kind: "media", assetID: "a1", inTime: .zero, outTime: RationalTime(2, 1))
        ])
        try cut.appendSequenceItem(sequenceID: "root", itemKind: "span", itemID: "s1")
        try cut.putOverlay(OverlayInputSpec(
            id: "ov1",
            layer: 10,
            startRefSpanID: "s1",
            startEventID: "ev1",
            duration: RationalTime(1, 1),
            node: NodeInputSpec(id: "n_ov1", kind: "code", layer: 10, assetID: "a_code", paramsJSON: #"{"v":1}"#)
        ))
        try cut.putLock(LockRecord(
            node_id: "n_ov1",
            input_hash: "h1",
            blob_sha256: blobSHA,
            sha256: "lock1",
            locked_at: "2026-01-01T00:00:00.000Z"
        ))

        // Commit v1
        let rev1 = try cut.commitRevision(message: "Initial v1", author: "cutwith-ios", metaJSON: #"{"step":1}"#)
        XCTAssertTrue(rev1.id.hasPrefix("rev_"))
        XCTAssertNil(rev1.parent_id)
        XCTAssertEqual(rev1.author, "cutwith-ios")
        XCTAssertEqual(rev1.meta, #"{"step":1}"#)

        // Verify snapshot_json has exact 11 SNAPSHOT_TABLES keys matching ts/store.ts
        let stmt = try cut.prepare("SELECT snapshot_json FROM revisions WHERE id = ?")
        defer { sqlite3_finalize(stmt) }
        cut.bindText(stmt, 1, rev1.id)
        XCTAssertEqual(sqlite3_step(stmt), SQLITE_ROW)
        let snapJSON = cut.textCol(stmt, 0)!
        let snapObj = try JSONSerialization.jsonObject(with: Data(snapJSON.utf8)) as? [String: Any]
        let expectedTables: Set<String> = [
            "film", "assets", "sequences", "spans", "takes",
            "branch_points", "branches", "sequence_items",
            "nodes", "overlays", "locks",
        ]
        XCTAssertEqual(Set(snapObj?.keys ?? Dictionary<String, Any>().keys), expectedTables)

        // Mutate to v2: switch active take, change film resolution, remove overlay
        try cut.setActiveTake(spanID: "s1", takeID: "t2")
        try cut.deleteOverlay(id: "ov1")
        try cut.updateFilmConfig(FilmConfig(
            id: "film_rev",
            width: 1280,
            height: 720,
            fps: RationalTime(30, 1),
            targetLufs: -12.0
        ))
        let rev2 = try cut.commitRevision(message: "Tighten to v2", author: "editor")
        XCTAssertEqual(rev2.parent_id, rev1.id)

        XCTAssertEqual(try cut.resolve().duration, RationalTime(2, 1))
        XCTAssertEqual(try cut.resolve().overlays.count, 0)
        XCTAssertEqual(try cut.readFilmConfig().width, 1280)

        // Uncommitted mutation after v2
        try cut.clearTimelineGraph()
        XCTAssertEqual(try cut.resolve().duration, .zero)

        // Undo from head (rev2) -> restores rev1
        let undone = try cut.undoRevision()
        XCTAssertEqual(undone?.id, rev1.id)

        let planAfterUndo = try cut.resolve()
        XCTAssertEqual(planAfterUndo.duration, RationalTime(5, 1))
        XCTAssertEqual(planAfterUndo.spans[0].take_id, "t1")
        XCTAssertEqual(planAfterUndo.overlays.count, 1)
        XCTAssertEqual(planAfterUndo.overlays[0].start, RationalTime(1, 1))
        XCTAssertEqual(planAfterUndo.overlays[0].node.lock?.sha256, "lock1")
        XCTAssertEqual(try cut.readFilmConfig().width, 1920)
        // Blobs and events must survive checkout/undo intact!
        XCTAssertNotNil(try cut.getBlob(sha256: blobSHA))
        XCTAssertEqual(try cut.readEvent(id: "ev1")?.label, "action")

        // Undo at root returns nil
        XCTAssertNil(try cut.undoRevision())

        // Checkout rev2 restores v2 state
        let checkedOutV2 = try cut.checkoutRevision(id: rev2.id)
        XCTAssertEqual(checkedOutV2.id, rev2.id)
        XCTAssertEqual(try cut.resolve().duration, RationalTime(2, 1))
        XCTAssertEqual(try cut.resolve().overlays.count, 0)
        XCTAssertEqual(try cut.readFilmConfig().width, 1280)
        XCTAssertEqual(try cut.readFilmConfig().targetLufs, -12.0)

        // Checkout rev1 restores v1 state again
        let checkedOutV1 = try cut.checkoutRevision(id: rev1.id)
        XCTAssertEqual(checkedOutV1.id, rev1.id)
        XCTAssertEqual(try cut.resolve().duration, RationalTime(5, 1))
        XCTAssertEqual(try cut.resolve().overlays.count, 1)

        // Checkout unknown revision throws
        XCTAssertThrowsError(try cut.checkoutRevision(id: "rev_nonexistent"))

        // Revisions list has both commits newest-first
        XCTAssertEqual(try cut.listRevisions().map(\.id), [rev2.id, rev1.id])
    }
}
