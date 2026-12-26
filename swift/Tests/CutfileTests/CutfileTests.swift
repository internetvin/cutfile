import CoreMedia
import CryptoKit
import Foundation
import SQLite3
import XCTest
@testable import Cutfile

final class CutfileTests: XCTestCase {
    private func makeTempURL(prefix: String, ext: String) -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString).\(ext)")
    }

    private func createMinimalCutfileSQLite(withRevisionsTable: Bool, userVersion: Int32 = 1, appID: Int32 = cutfileApplicationID) throws -> URL {
        let url = makeTempURL(prefix: "cutfile-min", ext: "cut")
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path, &db), SQLITE_OK)
        defer { sqlite3_close(db) }

        var sql = """
            PRAGMA application_id = \(appID);
            PRAGMA user_version = \(userVersion);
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

    private func makeDefaultFilm(id: String = "film_test", rootNodeID: String = "root") -> FilmConfig {
        FilmConfig(
            id: id,
            schemaVersion: cutfileSchemaVersion,
            rootNodeID: rootNodeID,
            width: 1920,
            height: 1080,
            fps: RationalTime(24000, 1001),
            colorSpace: "rec709",
            sampleRate: 48000,
            channels: 2,
            targetLufs: -14.0,
            metaJSON: #"{"title":"Cutfile Film"}"#
        )
    }

    private func checkForeignKeys(cut: Cutfile) throws -> [String] {
        let stmt = try cut.prepare("PRAGMA foreign_key_check;")
        defer { sqlite3_finalize(stmt) }
        var errors: [String] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            let table = cut.textCol(stmt, 0) ?? "?"
            let rowid = cut.int64Col(stmt, 1).map(String.init) ?? "null"
            let parent = cut.textCol(stmt, 2) ?? "?"
            errors.append("\(table)[rowid=\(rowid)]->\(parent)")
        }
        return errors
    }

    private func findCLIBinaryURL() -> URL? {
        // 1. Alongside the running xctest bundle in Products/Debug
        for bundle in Bundle.allBundles where bundle.bundlePath.hasSuffix(".xctest") {
            let candidate = bundle.bundleURL.deletingLastPathComponent().appendingPathComponent("cutfile-cli")
            if FileManager.default.isExecutableFile(atPath: candidate.path) {
                return candidate
            }
        }
        // 2. Standard SwiftPM build paths relative to this test file
        let swiftRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // CutfileTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // swift
        let candidates = [
            swiftRoot.appendingPathComponent(".build/out/Products/Debug/cutfile-cli"),
            swiftRoot.appendingPathComponent(".build/debug/cutfile-cli"),
            swiftRoot.appendingPathComponent(".build/arm64-apple-macosx/debug/cutfile-cli"),
            swiftRoot.appendingPathComponent(".build/x86_64-apple-macosx/debug/cutfile-cli"),
        ]
        for candidate in candidates where FileManager.default.isExecutableFile(atPath: candidate.path) {
            return candidate
        }
        return nil
    }

    private func runProcess(executable: URL, arguments: [String]) throws -> (status: Int32, stdout: Data, stderr: Data) {
        let proc = Process()
        proc.executableURL = executable
        proc.arguments = arguments
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe
        try proc.run()
        proc.waitUntilExit()
        let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
        let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
        return (proc.terminationStatus, outData, errData)
    }

    // MARK: - 1. Exact Rational Math & CoreMedia CMTime Bridge

    func testRationalArithmeticAndCMTime() throws {
        // Basic exact arithmetic & GCD reduction
        let a = RationalTime(1, 3)
        let b = RationalTime(1, 6)
        XCTAssertEqual(a + b, RationalTime(1, 2))
        XCTAssertEqual(a - b, RationalTime(1, 6))
        XCTAssertEqual(RationalTime(2, 3) * RationalTime(3, 4), RationalTime(1, 2))
        XCTAssertEqual(RationalTime(3, 2) / RationalTime(3, 4), RationalTime(2, 1))
        XCTAssertEqual(-RationalTime(5, 2), RationalTime(-5, 2))
        XCTAssertEqual(RationalTime(6, -8), RationalTime(-3, 4))
        XCTAssertEqual(RationalTime(0, 999), .zero)
        XCTAssertTrue(RationalTime(1, 3) < RationalTime(1, 2))
        XCTAssertFalse(RationalTime(2, 4) < RationalTime(1, 2))
        XCTAssertEqual(RationalTime(24000, 1001).description, "24000/1001")
        XCTAssertEqual(RationalTime(24000, 1001).tuple, [24000, 1001])

        // 1:1 CoreMedia CMTime & CMTimeRange mapping
        let ntsc = RationalTime(24000, 1001)
        XCTAssertEqual(ntsc.cmTime.value, 24000)
        XCTAssertEqual(ntsc.cmTime.timescale, 1001)
        XCTAssertEqual(RationalTime(cmTime: ntsc.cmTime), ntsc)

        // Invalid CMTime -> .zero
        XCTAssertEqual(RationalTime(cmTime: CMTime.invalid), .zero)
        XCTAssertEqual(RationalTime(cmTime: CMTime.indefinite), .zero)

        // Exact CMTimeRange helpers
        let range = RationalTime(5, 2).cmTimeRange(duration: RationalTime(7, 4))
        XCTAssertEqual(RationalTime(cmTime: range.start), RationalTime(5, 2))
        XCTAssertEqual(RationalTime(cmTime: range.duration), RationalTime(7, 4))

        let clampedRange = RationalTime.cmTimeRange(start: RationalTime(5, 1), end: RationalTime(2, 1))
        XCTAssertEqual(RationalTime(cmTime: clampedRange.duration), .zero)

        // Large denominator (> Int32.max) falls back cleanly to 48kHz timescale
        let hugeDen = RationalTime(Int64(Int32.max) + 1, (Int64(Int32.max) + 1) * 2) // reduces to 1/2
        XCTAssertEqual(hugeDen, RationalTime(1, 2))
        let coprimeHuge = RationalTime(1, Int64(Int32.max) + 2)
        XCTAssertEqual(coprimeHuge.cmTime.timescale, 48_000)

        // Codable canonical object encoding + tuple backwards decoding
        let encoded = try JSONEncoder().encode(ntsc)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(obj["num"] as? Int64, 24000)
        XCTAssertEqual(obj["den"] as? Int64, 1001)
        XCTAssertEqual(try JSONDecoder().decode(RationalTime.self, from: encoded), ntsc)

        let tupleJSON = Data("[48000, 2002]".utf8)
        XCTAssertEqual(try JSONDecoder().decode(RationalTime.self, from: tupleJSON), ntsc)

        // Zero denominator rejected during decoding
        XCTAssertThrowsError(try JSONDecoder().decode(RationalTime.self, from: Data(#"{"num":1,"den":0}"#.utf8)))
        XCTAssertThrowsError(try JSONDecoder().decode(RationalTime.self, from: Data("[1, 0]".utf8)))
    }

    // MARK: - 2. Header Validation, Create, Open (RW / RO), Film Config

    func testHeaderValidationAndCreateOpenReadWriteReadOnly() throws {
        // Reject wrong user_version values
        for badVer: Int32 in [0, 2, 3, 99] {
            let badVerURL = try createMinimalCutfileSQLite(withRevisionsTable: false, userVersion: badVer)
            defer { try? FileManager.default.removeItem(at: badVerURL) }
            XCTAssertThrowsError(try Cutfile(path: badVerURL.path))
        }

        // Reject wrong application_id
        let badAppURL = try createMinimalCutfileSQLite(withRevisionsTable: false, userVersion: 1, appID: 0x12345678)
        defer { try? FileManager.default.removeItem(at: badAppURL) }
        XCTAssertThrowsError(try Cutfile(path: badAppURL.path))

        // Create file on disk, verify config & root node
        let url = makeTempURL(prefix: "cutfile-rw", ext: "cut")
        defer { try? FileManager.default.removeItem(at: url) }

        let film = makeDefaultFilm(id: "film_disk")
        do {
            let created = try Cutfile.create(path: url.path, film: film)
            XCTAssertEqual(try created.readFilmConfig(), film)
            let root = try created.getNode(id: "root")
            XCTAssertEqual(root?.kind, "sequence")
            created.close()
        }

        // Open read-write and update film config (changing rootNodeID + rootKind)
        let updatedFilm = FilmConfig(
            id: "film_disk",
            schemaVersion: cutfileSchemaVersion,
            rootNodeID: "root_stack",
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
            try rw.updateFilmConfig(updatedFilm, rootKind: "stack")
            XCTAssertEqual(try rw.readFilmConfig(), updatedFilm)
            XCTAssertEqual(try rw.getNode(id: "root_stack")?.kind, "stack")
            rw.close()
        }

        // Open read-only via open(path:readOnly:true) and Cutfile(path:)
        let ro = try Cutfile.open(path: url.path, readOnly: true)
        XCTAssertEqual(try ro.readFilmConfig(), updatedFilm)
        XCTAssertThrowsError(try ro.putNode(NodeRecord(id: "should_fail", kind: "card")))
        ro.close()

        let initRO = try Cutfile(path: url.path)
        XCTAssertEqual(try initRO.readFilmConfig(), updatedFilm)
        initRO.close()
    }

    // MARK: - 3. Blobs, Assets & Events CRUD

    func testBlobsAssetsAndEventsCRUD() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm())

        let payload = Data("<html><body>Cutfile Canvas</body></html>".utf8)
        let expectedHash = SHA256.hash(data: payload).map { String(format: "%02x", $0) }.joined()

        let sha1 = try cut.putBlob(payload, mime: "text/html")
        let sha2 = try cut.putBlob(payload, mime: "text/html")
        XCTAssertEqual(sha1, expectedHash)
        XCTAssertEqual(sha2, expectedHash)

        let blob = try XCTUnwrap(cut.getBlob(sha256: sha1))
        XCTAssertEqual(blob.sha256, expectedHash)
        XCTAssertEqual(blob.mime, "text/html")
        XCTAssertEqual(blob.byteLength, payload.count)
        XCTAssertEqual(blob.data, payload)
        XCTAssertFalse(blob.createdAt.isEmpty)

        // Empty blob must bind cleanly (not NULL)
        let emptySHA = try cut.putBlob(Data(), mime: "application/octet-stream")
        let emptyBlob = try XCTUnwrap(cut.getBlob(sha256: emptySHA))
        XCTAssertEqual(emptyBlob.byteLength, 0)
        XCTAssertEqual(emptyBlob.data, Data())
        XCTAssertNil(try cut.getBlob(sha256: "nonexistent"))

        // Assets CRUD
        let videoAsset = AssetRecord(
            id: "a_cam1",
            kind: "av",
            uri: "file:///media/cam1.mov",
            proxyURI: "file:///media/cam1_proxy.mp4",
            sha256: "abc123",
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
            blobSHA256: sha1,
            sha256: sha1,
            engine: "html_canvas",
            width: 1920,
            height: 1080,
            metaJSON: #"{"name":"Lower Third"}"#
        )
        try cut.putAsset(videoAsset)
        try cut.putAsset(codeAsset)

        XCTAssertEqual(try cut.getAsset(id: "a_cam1"), videoAsset)
        XCTAssertEqual(try cut.getAsset(id: "a_lower3rd"), codeAsset)
        XCTAssertEqual(try cut.listAssets().map(\.id), ["a_cam1", "a_lower3rd"])
        XCTAssertEqual(try cut.listAssets(kind: "code").map(\.id), ["a_lower3rd"])

        try cut.putAsset(AssetRecord(id: "a_lower3rd", kind: "code", blobSHA256: sha1, engine: "webgl"))
        XCTAssertEqual(try cut.getAsset(id: "a_lower3rd")?.engine, "webgl")

        try cut.deleteAsset(id: "a_lower3rd")
        XCTAssertNil(try cut.getAsset(id: "a_lower3rd"))

        // Events CRUD & filtering
        try cut.putAsset(AssetRecord(id: "a_music", kind: "audio", uri: "file:///music.wav"))
        let e2 = EventRecord(id: "ev_w2", assetID: "a_cam1", kind: "word", label: "world", inTime: RationalTime(5, 2), outTime: RationalTime(3, 1))
        let e1 = EventRecord(id: "ev_w1", assetID: "a_cam1", kind: "word", label: "hello", inTime: RationalTime(1, 1), outTime: RationalTime(2, 1))
        let eBeat = EventRecord(id: "ev_b1", assetID: "a_music", kind: "beat", label: "bar1.1", inTime: RationalTime(1, 2), outTime: RationalTime(1, 2))
        try cut.putEvent(e2)
        try cut.putEvent(e1)
        try cut.putEvent(eBeat)

        XCTAssertEqual(try cut.readEvent(id: "ev_w2"), e2)
        XCTAssertEqual(try cut.listEvents().map(\.id), ["ev_b1", "ev_w1", "ev_w2"])
        XCTAssertEqual(try cut.listEvents(assetID: "a_cam1").map(\.id), ["ev_w1", "ev_w2"])
        XCTAssertEqual(try cut.listEvents(kind: "beat").map(\.id), ["ev_b1"])
        XCTAssertEqual(try cut.listEvents(assetID: "a_cam1", kind: "word").map(\.id), ["ev_w1", "ev_w2"])
    }

    // MARK: - 4. Cutfile Sequence + Stack + Switch Resolution & Contract Parity

    func testSequenceStackSwitchResolutionAndCodable() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm(id: "film_tree"))
        try cut.putAsset(AssetRecord(id: "a_interview", kind: "av", uri: "file:///interview.mov"))
        try cut.putAsset(AssetRecord(id: "a_broll", kind: "video", uri: "file:///broll.mov"))

        // Beat 1: op(audio.fade) wrapping media (10s..15s => 5s)
        let openingBeat = NodeInputSpec(
            id: "opening",
            kind: "op",
            opName: "audio.fade",
            paramsJSON: #"{"in_sec":0.5,"out_sec":0.25}"#,
            children: [
                NodeInputSpec(
                    id: "opening_media",
                    kind: "media",
                    assetID: "a_interview",
                    inTime: RationalTime(10, 1),
                    outTime: RationalTime(15, 1),
                    paramsJSON: #"{"volume":0.9}"#,
                    metaJSON: #"{"clip":"camA"}"#
                )
            ],
            metaJSON: #"{"role":"hook"}"#
        )

        // Beat 2: switch 'middle' with:
        //   - v1: single-beat stack of [retimed media (rate 1/2, in=0, out=3 => 6s), nested switch 'beat_grade' (warm/cool)]
        //   - v2: sub-sequence of two cards (2s + 1s = 3s)
        let middleSwitch = NodeInputSpec(
            id: "middle",
            kind: "switch",
            activeOption: "v1",
            children: [
                NodeInputSpec(
                    id: "middle_v1",
                    kind: "stack",
                    optionKey: "v1",
                    children: [
                        NodeInputSpec(
                            id: "middle_v1_clip",
                            kind: "media",
                            assetID: "a_broll",
                            inTime: RationalTime(0, 1),
                            outTime: RationalTime(3, 1),
                            rate: RationalTime(1, 2),
                            metaJSON: #"{"note":"slow-mo 0.5x"}"#
                        ),
                        NodeInputSpec(
                            id: "beat_grade",
                            kind: "switch",
                            activeOption: "warm",
                            children: [
                                NodeInputSpec(
                                    id: "grade_warm",
                                    kind: "op",
                                    optionKey: "warm",
                                    opName: "color.lut",
                                    paramsJSON: #"{"lut":"kodak_warm","intensity":0.85}"#
                                ),
                                NodeInputSpec(
                                    id: "grade_cool",
                                    kind: "op",
                                    optionKey: "cool",
                                    opName: "color.lut",
                                    paramsJSON: #"{"lut":"teal_cool","intensity":0.75}"#
                                ),
                            ],
                            metaJSON: #"{"label":"Beat Grade"}"#
                        ),
                    ],
                    metaJSON: #"{"label":"Slow-Mo Reaction"}"#
                ),
                NodeInputSpec(
                    id: "middle_v2",
                    kind: "sequence",
                    optionKey: "v2",
                    children: [
                        NodeInputSpec(
                            id: "card_a",
                            kind: "card",
                            duration: RationalTime(2, 1),
                            paramsJSON: #"{"text":"ACT II"}"#
                        ),
                        NodeInputSpec(
                            id: "card_b",
                            kind: "card",
                            duration: RationalTime(1, 1),
                            paramsJSON: #"{"text":"FAST CUT"}"#
                        ),
                    ]
                ),
            ],
            metaJSON: #"{"label":"Middle Beat"}"#
        )

        // Beat 3: closing card (4s)
        let closingCard = NodeInputSpec(
            id: "closing",
            kind: "card",
            duration: RationalTime(4, 1),
            paramsJSON: #"{"text":"FIN"}"#
        )

        let rootTree = NodeInputSpec(
            id: "root",
            kind: "sequence",
            children: [openingBeat, middleSwitch, closingCard]
        )
        try cut.putNodeTree(rootTree)

        // Verify store inspection APIs
        XCTAssertEqual(try cut.loadNodeTree(id: "root"), rootTree)
        XCTAssertEqual(try cut.listChildNodes(parentID: "root").map(\.id), ["opening", "middle", "closing"])
        XCTAssertEqual(try cut.listSwitches().map(\.id), ["middle", "beat_grade"])

        // Default resolution: 5s + 6s + 4s = 15s
        let planDefault = try cut.resolve()
        XCTAssertEqual(planDefault.schema_version, "cutfile/v1")
        XCTAssertEqual(planDefault.film_id, "film_tree")
        XCTAssertEqual(planDefault.duration, RationalTime(15, 1))
        XCTAssertEqual(planDefault.duration_seconds, 15.0)
        XCTAssertEqual(planDefault.cmDuration, RationalTime(15, 1).cmTime)
        XCTAssertEqual(planDefault.warnings, [])
        XCTAssertEqual(planDefault.segments.count, 3)

        // Segment 0: opening op wrapping media
        let seg0 = planDefault.segments[0]
        XCTAssertEqual(seg0.segment_id, "opening")
        XCTAssertEqual(seg0.start, .zero)
        XCTAssertEqual(seg0.end, RationalTime(5, 1))
        XCTAssertEqual(seg0.duration, RationalTime(5, 1))
        XCTAssertNil(seg0.switch_id)
        XCTAssertEqual(seg0.nodes.count, 1)
        XCTAssertEqual(seg0.nodes[0].op_name, "audio.fade")
        XCTAssertEqual(seg0.nodes[0].params["in_sec"]?.doubleValue, 0.5)
        XCTAssertEqual(seg0.nodes[0].inputs.count, 1)
        XCTAssertEqual(seg0.nodes[0].inputs[0].id, "opening_media")
        XCTAssertEqual(seg0.nodes[0].inputs[0].meta["clip"]?.stringValue, "camA")

        // Segment 1: single-beat stack from middle=v1 (tagged with switch_id/option_key)
        let seg1 = planDefault.segments[1]
        XCTAssertEqual(seg1.segment_id, "middle_v1")
        XCTAssertEqual(seg1.start, RationalTime(5, 1))
        XCTAssertEqual(seg1.end, RationalTime(11, 1))
        XCTAssertEqual(seg1.duration, RationalTime(6, 1))
        XCTAssertEqual(seg1.cmTimeRange, RationalTime(5, 1).cmTimeRange(duration: RationalTime(6, 1)))
        XCTAssertEqual(seg1.switch_id, "middle")
        XCTAssertEqual(seg1.option_key, "v1")
        XCTAssertEqual(seg1.nodes.map(\.id), ["middle_v1_clip", "grade_warm"])
        XCTAssertEqual(seg1.nodes[0].rate, RationalTime(1, 2))
        XCTAssertEqual(seg1.nodes[1].params["lut"]?.stringValue, "kodak_warm")

        // Switches in default plan: outer 'middle' AND nested 'beat_grade' expanded to [5s, 11s]
        XCTAssertEqual(planDefault.switches.map(\.switch_id), ["middle", "beat_grade"])
        XCTAssertEqual(planDefault.switches[0].active_option, "v1")
        XCTAssertEqual(planDefault.switches[0].options, ["v1", "v2"])
        XCTAssertEqual(planDefault.switches[0].start, RationalTime(5, 1))
        XCTAssertEqual(planDefault.switches[0].end, RationalTime(11, 1))
        XCTAssertEqual(planDefault.switches[1].active_option, "warm")
        XCTAssertEqual(planDefault.switches[1].start, RationalTime(5, 1))
        XCTAssertEqual(planDefault.switches[1].end, RationalTime(11, 1))
        XCTAssertEqual(planDefault.switches[1].cmTimeRange, RationalTime.cmTimeRange(start: RationalTime(5, 1), end: RationalTime(11, 1)))

        // In-memory override: flip nested switch beat_grade=cool
        let planCool = try cut.resolve(switches: ["beat_grade": "cool"])
        XCTAssertEqual(planCool.duration, RationalTime(15, 1))
        XCTAssertEqual(planCool.segments[1].nodes.map(\.id), ["middle_v1_clip", "grade_cool"])
        XCTAssertEqual(planCool.switches[1].active_option, "cool")
        XCTAssertEqual(planCool.switches[1].default_option, "warm")

        // In-memory override: flip middle=v2 -> sub-sequence expands to 2 segments, duration 5+3+4=12s, nested beat_grade inactive!
        let planV2 = try cut.resolve(overrides: ResolveOverrides(switches: ["middle": "v2"]))
        XCTAssertEqual(planV2.duration, RationalTime(12, 1))
        XCTAssertEqual(planV2.segments.map(\.segment_id), ["opening", "card_a", "card_b", "closing"])
        XCTAssertEqual(planV2.segments[1].start, RationalTime(5, 1))
        XCTAssertEqual(planV2.segments[2].start, RationalTime(7, 1))
        XCTAssertEqual(planV2.segments[3].start, RationalTime(8, 1))
        XCTAssertEqual(planV2.switches.map(\.switch_id), ["middle"])
        XCTAssertEqual(planV2.switches[0].active_option, "v2")
        XCTAssertEqual(planV2.switches[0].default_option, "v1")
        XCTAssertEqual(planV2.switches[0].end, RationalTime(8, 1))

        // Unknown switch option falls back to active_option with a warning
        let planBadOpt = try cut.resolve(switches: ["middle": "nonexistent_cut"])
        XCTAssertEqual(planBadOpt.duration, RationalTime(15, 1))
        XCTAssertEqual(planBadOpt.switches[0].active_option, "v1")
        XCTAssertEqual(planBadOpt.warnings.count, 1)
        XCTAssertTrue(planBadOpt.warnings[0].contains("nonexistent_cut"))

        // Persistent setActiveOption + validation errors
        XCTAssertThrowsError(try cut.setActiveOption(switchID: "middle", optionKey: "does_not_exist"))
        XCTAssertThrowsError(try cut.setActiveOption(switchID: "opening", optionKey: "v1")) // not a switch
        try cut.setActiveOption(switchID: "middle", optionKey: "v2")
        XCTAssertEqual(try cut.resolve().duration, RationalTime(12, 1))

        // Codable round-trip & strict SPEC.md JSON key verification
        let encoded = try JSONEncoder().encode(planDefault)
        let decoded = try JSONDecoder().decode(ResolvedPlan.self, from: encoded)
        XCTAssertEqual(decoded, planDefault)

        let jsonObj = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        let expectedTopKeys: Set<String> = [
            "schema_version", "film_id", "fps", "width", "height",
            "sample_rate", "channels", "target_lufs",
            "duration", "duration_seconds",
            "switches", "segments", "overlays", "warnings",
        ]
        XCTAssertEqual(Set(jsonObj.keys), expectedTopKeys)
        XCTAssertEqual(jsonObj["schema_version"] as? String, "cutfile/v1")
    }

    // MARK: - 5. Word-Locked Overlays, Event Fallbacks, Switch-in-Overlay & Locks

    func testWordLockedOverlaysSwitchInOverlayAndLocks() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm(id: "film_overlays"))
        let htmlBlob = try cut.putBlob(Data("<canvas id='c'></canvas>".utf8), mime: "text/html")
        try cut.putAsset(AssetRecord(id: "a_main", kind: "av", uri: "file:///main.mov"))
        try cut.putAsset(AssetRecord(id: "a_gfx_min", kind: "code", blobSHA256: htmlBlob, engine: "html_canvas"))
        try cut.putAsset(AssetRecord(id: "a_gfx_kin", kind: "code", blobSHA256: htmlBlob, engine: "html_canvas"))

        // Word events inside a_main
        try cut.putEvent(EventRecord(
            id: "ev_boom",
            assetID: "a_main",
            kind: "word",
            label: "boom",
            inTime: RationalTime(13, 1),
            outTime: RationalTime(14, 1)
        ))
        try cut.putEvent(EventRecord(
            id: "ev_drop",
            assetID: "a_main",
            kind: "word",
            label: "drop",
            inTime: RationalTime(16, 1),
            outTime: RationalTime(35, 2) // 17.5s
        ))
        try cut.putEvent(EventRecord(
            id: "ev_trimmed_out",
            assetID: "a_main",
            kind: "word",
            label: "cutaway",
            inTime: RationalTime(25, 1),
            outTime: RationalTime(26, 1)
        ))

        // Root sequence:
        //   beat_1: media [10, 19] at rate 3/2 => timeline dur = (19 - 10) / (3/2) = 6/1 (0s..6s)
        //   beat_switch: active_option = 'a' (2s), alt 'b' (4s)
        try cut.putNodeTree(NodeInputSpec(
            id: "root",
            kind: "sequence",
            children: [
                NodeInputSpec(
                    id: "beat_1",
                    kind: "media",
                    assetID: "a_main",
                    inTime: RationalTime(10, 1),
                    outTime: RationalTime(19, 1),
                    rate: RationalTime(3, 2)
                ),
                NodeInputSpec(
                    id: "beat_switch",
                    kind: "switch",
                    activeOption: "a",
                    children: [
                        NodeInputSpec(id: "opt_a", kind: "card", optionKey: "a", duration: RationalTime(2, 1)),
                        NodeInputSpec(id: "opt_b", kind: "card", optionKey: "b", duration: RationalTime(4, 1)),
                    ]
                ),
            ]
        ))

        // Overlay 1: Word-locked to ev_boom with startOffset = 1/4, end-anchored to ev_drop end edge!
        //   ev_boom.in = 13 -> local = (13 - 10) / (3/2) = 2/1 -> start = 2 + 1/4 = 9/4 (2.25s)
        //   ev_drop.out = 35/2 -> local = (35/2 - 10) / (3/2) = (15/2) / (3/2) = 5/1 (5.0s)
        //   duration = 5 - 9/4 = 11/4 (2.75s)
        //   Contains a switch 'ov_style' over two code graphics options!
        try cut.putOverlay(OverlayInputSpec(
            id: "ov_word_callout",
            layer: 20,
            startRefNodeID: "beat_1",
            startEventID: "ev_boom",
            startEdge: "start",
            startOffset: RationalTime(1, 4),
            startFallbackOffset: RationalTime(1, 1),
            endRefNodeID: "beat_1",
            endEventID: "ev_drop",
            endEdge: "end",
            node: NodeInputSpec(
                id: "ov_style",
                kind: "switch",
                activeOption: "minimal",
                children: [
                    NodeInputSpec(
                        id: "gfx_minimal",
                        kind: "code",
                        layer: 20,
                        optionKey: "minimal",
                        assetID: "a_gfx_min",
                        paramsJSON: #"{"text":"BOOM"}"#
                    ),
                    NodeInputSpec(
                        id: "gfx_kinetic",
                        kind: "code",
                        layer: 20,
                        optionKey: "kinetic",
                        assetID: "a_gfx_kin",
                        paramsJSON: #"{"text":"BOOM!!","shake":true}"#
                    ),
                ]
            ),
            metaJSON: #"{"purpose":"word-callout"}"#
        ))

        // Lock on gfx_minimal
        try cut.putLock(LockRecord(
            node_id: "gfx_minimal",
            input_hash: "h_min_1",
            blob_sha256: htmlBlob,
            cached_uri: "file:///cache/gfx_min.mov",
            sha256: "deadbeef",
            locked_at: "2026-06-01T12:00:00.000Z",
            metaJSON: #"{"renderer":"webkit"}"#
        ))

        // Overlay 2: Trimmed-out event -> falls back to startFallbackOffset (3/2) with warning
        try cut.putOverlay(OverlayInputSpec(
            id: "ov_fallback",
            layer: 30,
            startRefNodeID: "beat_1",
            startEventID: "ev_trimmed_out",
            startFallbackOffset: RationalTime(3, 2),
            duration: RationalTime(1, 1),
            node: NodeInputSpec(id: "n_fb", kind: "card", layer: 30, paramsJSON: #"{"text":"FB"}"#)
        ))

        // Overlay 3: Anchored to inactive option 'opt_b' -> skipped cleanly when beat_switch=a, appears when beat_switch=b
        try cut.putOverlay(OverlayInputSpec(
            id: "ov_only_on_b",
            layer: 40,
            startRefNodeID: "opt_b",
            startEdge: "start",
            startOffset: RationalTime(1, 2),
            duration: RationalTime(2, 1),
            node: NodeInputSpec(id: "n_only_b", kind: "card", layer: 40, paramsJSON: #"{"text":"Only B"}"#)
        ))

        XCTAssertEqual(try cut.listOverlayIDs(), ["ov_word_callout", "ov_fallback", "ov_only_on_b"])
        XCTAssertEqual(try cut.listOverlays().count, 3)
        XCTAssertNotNil(try cut.getOverlay(id: "ov_word_callout"))

        let plan = try cut.resolve()
        XCTAssertEqual(plan.duration, RationalTime(8, 1))
        // ov_only_on_b is skipped because opt_b is inactive!
        XCTAssertEqual(plan.overlays.map(\.overlay_id), ["ov_word_callout", "ov_fallback"])

        let ovWord = plan.overlays[0]
        XCTAssertEqual(ovWord.start, RationalTime(9, 4))
        XCTAssertEqual(ovWord.end, RationalTime(5, 1))
        XCTAssertEqual(ovWord.duration, RationalTime(11, 4))
        XCTAssertEqual(ovWord.cmTimeRange, RationalTime(9, 4).cmTimeRange(duration: RationalTime(11, 4)))
        XCTAssertEqual(ovWord.anchor_resolved_by, "event")
        XCTAssertEqual(ovWord.meta["purpose"]?.stringValue, "word-callout")
        XCTAssertEqual(ovWord.nodes.map(\.id), ["gfx_minimal"])
        XCTAssertEqual(ovWord.nodes[0].lock?.sha256, "deadbeef")

        // Overlay switch 'ov_style' appears in plan.switches with exact overlay [start, end]
        let ovSwitch = try XCTUnwrap(plan.switches.first(where: { $0.switch_id == "ov_style" }))
        XCTAssertEqual(ovSwitch.active_option, "minimal")
        XCTAssertEqual(ovSwitch.options, ["minimal", "kinetic"])
        XCTAssertEqual(ovSwitch.start, RationalTime(9, 4))
        XCTAssertEqual(ovSwitch.end, RationalTime(5, 1))

        // Fallback overlay resolved cleanly to fallback offset + recorded warning
        let ovFB = plan.overlays[1]
        XCTAssertEqual(ovFB.start, RationalTime(3, 2))
        XCTAssertEqual(ovFB.end, RationalTime(5, 2))
        XCTAssertEqual(ovFB.anchor_resolved_by, "fallback")
        XCTAssertTrue(plan.warnings.contains(where: { $0.contains("ov_fallback") && $0.contains("ev_trimmed_out") }))

        // Flip both beat_switch=b and ov_style=kinetic via overrides
        let planB = try cut.resolve(switches: ["beat_switch": "b", "ov_style": "kinetic"])
        XCTAssertEqual(planB.duration, RationalTime(10, 1))
        XCTAssertEqual(planB.overlays.map(\.overlay_id), ["ov_word_callout", "ov_fallback", "ov_only_on_b"])
        XCTAssertEqual(planB.overlays[0].nodes.map(\.id), ["gfx_kinetic"])
        XCTAssertEqual(planB.overlays[2].start, RationalTime(13, 2)) // 6 + 1/2
        XCTAssertEqual(planB.overlays[2].end, RationalTime(17, 2))
        XCTAssertEqual(planB.overlays[2].anchor_resolved_by, "edge")

        // Clear lock & delete overlay
        try cut.clearLocks(nodeID: "gfx_minimal")
        XCTAssertNil(try cut.readLatestLock(nodeID: "gfx_minimal"))
        try cut.deleteOverlay(id: "ov_fallback")
        XCTAssertEqual(try cut.listOverlayIDs(), ["ov_word_callout", "ov_only_on_b"])

        // clearTimelineGraph preserves blobs, assets, events, revisions, film, and root node
        let rev = try cut.commitRevision(message: "Before clear")
        try cut.clearTimelineGraph()
        XCTAssertEqual(try cut.listOverlayIDs(), [])
        XCTAssertEqual(try cut.listChildNodes(parentID: "root"), [])
        XCTAssertEqual(try cut.resolve().duration, .zero)
        XCTAssertNotNil(try cut.getBlob(sha256: htmlBlob))
        XCTAssertEqual(try cut.listAssets().count, 3)
        XCTAssertNotNil(try cut.readEvent(id: "ev_boom"))
        XCTAssertEqual(try cut.listRevisions().map(\.id), [rev.id])
    }

    // MARK: - 6. Parallel Whole-Film Stack

    func testParallelWholeFilmStack() throws {
        let cut = try Cutfile.createInMemory(
            film: makeDefaultFilm(id: "film_parallel_stack"),
            rootKind: "stack"
        )
        try cut.putAsset(AssetRecord(id: "a_scene1", kind: "av", uri: "file:///s1.mov"))
        try cut.putAsset(AssetRecord(id: "a_scene2", kind: "av", uri: "file:///s2.mov"))
        try cut.putAsset(AssetRecord(id: "a_amb", kind: "audio", uri: "file:///ambient.wav"))
        try cut.putAsset(AssetRecord(id: "a_perc", kind: "audio", uri: "file:///perc.wav"))

        // Root = stack([main_sequence (multi-segment 4s + 6s = 10s), film_grade_switch (layer 100), sound_design_switch (layer 0 -> default 10)])
        try cut.putNodeTree(NodeInputSpec(
            id: "root",
            kind: "stack",
            children: [
                NodeInputSpec(
                    id: "main_sequence",
                    kind: "sequence",
                    children: [
                        NodeInputSpec(
                            id: "b1",
                            kind: "media",
                            assetID: "a_scene1",
                            inTime: .zero,
                            outTime: RationalTime(4, 1)
                        ),
                        NodeInputSpec(
                            id: "b2",
                            kind: "media",
                            assetID: "a_scene2",
                            inTime: .zero,
                            outTime: RationalTime(6, 1)
                        ),
                    ]
                ),
                NodeInputSpec(
                    id: "film_grade_switch",
                    kind: "switch",
                    layer: 100,
                    activeOption: "warm",
                    children: [
                        NodeInputSpec(
                            id: "lut_warm",
                            kind: "op",
                            optionKey: "warm",
                            opName: "color.lut",
                            paramsJSON: #"{"preset":"warm_2383"}"#
                        ),
                        NodeInputSpec(
                            id: "lut_bw",
                            kind: "op",
                            optionKey: "bw",
                            opName: "color.lut",
                            paramsJSON: #"{"preset":"tri_x_bw"}"#
                        ),
                    ],
                    metaJSON: #"{"label":"Master Grade"}"#
                ),
                NodeInputSpec(
                    id: "sound_design_switch",
                    kind: "switch",
                    layer: 0, // zero layer defaults to 10 for parallel stack overlay
                    activeOption: "ambient",
                    children: [
                        NodeInputSpec(
                            id: "score_ambient",
                            kind: "media",
                            optionKey: "ambient",
                            assetID: "a_amb",
                            inTime: .zero,
                            outTime: RationalTime(10, 1)
                        ),
                        NodeInputSpec(
                            id: "score_percussive",
                            kind: "media",
                            optionKey: "percussive",
                            assetID: "a_perc",
                            inTime: .zero,
                            outTime: RationalTime(10, 1)
                        ),
                    ],
                    metaJSON: #"{"label":"Score"}"#
                ),
            ]
        ))

        let plan = try cut.resolve()
        XCTAssertEqual(plan.duration, RationalTime(10, 1))
        XCTAssertEqual(plan.segments.map(\.segment_id), ["b1", "b2"])
        XCTAssertEqual(plan.segments[0].start, .zero)
        XCTAssertEqual(plan.segments[1].start, RationalTime(4, 1))
        XCTAssertEqual(plan.segments[1].end, RationalTime(10, 1))

        // Parallel stack siblings emitted as full-span overlays sorted by (layer ASC, overlay_id ASC)
        XCTAssertEqual(plan.overlays.count, 2)
        XCTAssertEqual(plan.overlays[0].overlay_id, "__stack_sound_design_switch")
        XCTAssertEqual(plan.overlays[0].layer, 10)
        XCTAssertEqual(plan.overlays[0].anchor_resolved_by, "stack")
        XCTAssertEqual(plan.overlays[0].start, .zero)
        XCTAssertEqual(plan.overlays[0].end, RationalTime(10, 1))
        XCTAssertEqual(plan.overlays[0].nodes.map(\.id), ["score_ambient"])

        XCTAssertEqual(plan.overlays[1].overlay_id, "__stack_film_grade_switch")
        XCTAssertEqual(plan.overlays[1].layer, 100)
        XCTAssertEqual(plan.overlays[1].anchor_resolved_by, "stack")
        XCTAssertEqual(plan.overlays[1].start, .zero)
        XCTAssertEqual(plan.overlays[1].end, RationalTime(10, 1))
        XCTAssertEqual(plan.overlays[1].nodes.map(\.id), ["lut_warm"])

        // Zero-duration color grade switch expanded to whole-film [0, 10]
        let gradeSwitch = try XCTUnwrap(plan.switches.first(where: { $0.switch_id == "film_grade_switch" }))
        XCTAssertEqual(gradeSwitch.start, .zero)
        XCTAssertEqual(gradeSwitch.end, RationalTime(10, 1))
        XCTAssertEqual(gradeSwitch.active_option, "warm")

        // Flip both whole-film switches simultaneously
        let flipped = try cut.resolve(switches: [
            "film_grade_switch": "bw",
            "sound_design_switch": "percussive",
        ])
        XCTAssertEqual(flipped.overlays[0].nodes.map(\.id), ["score_percussive"])
        XCTAssertEqual(flipped.overlays[1].nodes.map(\.id), ["lut_bw"])
        XCTAssertEqual(flipped.overlays[1].nodes[0].params["preset"]?.stringValue, "tri_x_bw")

        // Pure color.* overlay past end of film does NOT extend totalDuration
        try cut.putOverlay(OverlayInputSpec(
            id: "ov_color_tail",
            layer: 200,
            startRefNodeID: "b2",
            startEdge: "end",
            duration: RationalTime(3, 1),
            node: NodeInputSpec(id: "n_color_tail", kind: "op", layer: 200, opName: "color.exposure")
        ))
        XCTAssertEqual(try cut.resolve().duration, RationalTime(10, 1))

        // Non-color overlay past end of film DOES extend totalDuration
        try cut.putOverlay(OverlayInputSpec(
            id: "ov_end_card",
            layer: 50,
            startRefNodeID: "b2",
            startEdge: "end",
            duration: RationalTime(2, 1),
            node: NodeInputSpec(id: "n_end_card", kind: "card", layer: 50, paramsJSON: #"{"text":"Credits"}"#)
        ))
        XCTAssertEqual(try cut.resolve().duration, RationalTime(12, 1))
    }

    // MARK: - 7. Transactions & Nested Savepoints

    func testTransactionsCommitAndRollback() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm())
        enum SampleError: Error { case boom }

        // Outer rollback reverts writes
        XCTAssertThrowsError(try cut.inTransaction {
            try cut.putNode(NodeRecord(id: "n_rolled_back", parentID: "root", kind: "card", duration: RationalTime(1, 1)))
            throw SampleError.boom
        })
        XCTAssertNil(try cut.getNode(id: "n_rolled_back"))

        // Nested savepoint rollback preserves outer work
        try cut.inTransaction {
            try cut.putNode(NodeRecord(id: "n_kept", parentID: "root", kind: "card", duration: RationalTime(1, 1)))
            XCTAssertThrowsError(try cut.inTransaction {
                try cut.putNode(NodeRecord(id: "n_inner_failed", parentID: "root", kind: "card", duration: RationalTime(1, 1)))
                throw SampleError.boom
            })
        }
        XCTAssertNotNil(try cut.getNode(id: "n_kept"))
        XCTAssertNil(try cut.getNode(id: "n_inner_failed"))
    }

    // MARK: - 8. Revisions: List, Commit, Mutate, Undo, Checkout, Event Assets & Transaction Guard

    func testListRevisionsHandlesMissingTableAndOrdering() throws {
        let missingURL = try createMinimalCutfileSQLite(withRevisionsTable: false)
        defer { try? FileManager.default.removeItem(at: missingURL) }
        let cutMissing = try Cutfile(path: missingURL.path)
        XCTAssertEqual(try cutMissing.listRevisions(), [])

        let url = try createMinimalCutfileSQLite(withRevisionsTable: true)
        defer { try? FileManager.default.removeItem(at: url) }
        let cut = try Cutfile(path: url.path)
        let all = try cut.listRevisions()
        XCTAssertEqual(all.map(\.id), ["rev-3", "rev-2", "rev-1"])
        XCTAssertEqual(all[0].parent_id, "rev-2")
        XCTAssertNil(all[0].author)
        XCTAssertEqual(all[2].author, "alice")
        XCTAssertEqual(all[2].meta, #"{"tag":"v1"}"#)

        let limited = try cut.listRevisions(limit: 2)
        XCTAssertEqual(limited.map(\.id), ["rev-3", "rev-2"])

        let encoded = try JSONEncoder().encode(all)
        XCTAssertEqual(try JSONDecoder().decode([RevisionSummary].self, from: encoded), all)
    }

    func testRevisionsCommitMutateUndoCheckoutEventAssetsAndTransactionGuard() throws {
        let url = makeTempURL(prefix: "cutfile-rev", ext: "cut")
        defer { try? FileManager.default.removeItem(at: url) }

        let cut = try Cutfile.create(path: url.path, film: makeDefaultFilm(id: "film_rev"))
        let blobSHA = try cut.putBlob(Data("window.renderFrame = () => {};".utf8), mime: "text/html")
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

        try cut.putNodeTree(NodeInputSpec(
            id: "root",
            kind: "sequence",
            children: [
                NodeInputSpec(
                    id: "sw_intro",
                    kind: "switch",
                    activeOption: "v1",
                    children: [
                        NodeInputSpec(id: "intro_v1", kind: "media", optionKey: "v1", assetID: "a1", inTime: .zero, outTime: RationalTime(5, 1)),
                        NodeInputSpec(id: "intro_v2", kind: "media", optionKey: "v2", assetID: "a1", inTime: .zero, outTime: RationalTime(2, 1)),
                    ]
                )
            ]
        ))
        try cut.putOverlay(OverlayInputSpec(
            id: "ov1",
            layer: 10,
            startRefNodeID: "sw_intro",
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
        let rev1 = try cut.commitRevision(message: "Initial v1", author: "swift", metaJSON: #"{"step":1}"#)
        XCTAssertTrue(rev1.id.hasPrefix("rev_"))
        XCTAssertNil(rev1.parent_id)
        XCTAssertEqual(rev1.author, "swift")
        XCTAssertEqual(rev1.meta, #"{"step":1}"#)

        // Verify snapshot_json matches SPEC.md exactly
        do {
            let stmt = try cut.prepare("SELECT snapshot_json FROM revisions WHERE id = ?")
            defer { sqlite3_finalize(stmt) }
            cut.bindText(stmt, 1, rev1.id)
            XCTAssertEqual(sqlite3_step(stmt), SQLITE_ROW)
            let snapJSON = try XCTUnwrap(cut.textCol(stmt, 0))
            let snapObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(snapJSON.utf8)) as? [String: Any])
            let expectedKeys: Set<String> = [
                "schema_version", "film", "assets", "events", "nodes", "overlays", "locks",
            ]
            XCTAssertEqual(Set(snapObj.keys), expectedKeys)
            XCTAssertEqual(snapObj["schema_version"] as? String, "cutfile/v1")
            let filmSnap = try XCTUnwrap(snapObj["film"] as? [String: Any])
            XCTAssertEqual(filmSnap["id"] as? String, "film_rev")
            // Head revision meta key must be stripped from snapshot film.meta
            let snapFilmMeta = filmSnap["meta"] as? String ?? ""
            XCTAssertFalse(snapFilmMeta.contains("__cutfile_head_revision_id"))
        }

        // Mutate to v2: switch active option, delete overlay, change film config
        try cut.setActiveOption(switchID: "sw_intro", optionKey: "v2")
        try cut.deleteOverlay(id: "ov1")
        try cut.updateFilmConfig(FilmConfig(
            id: "film_rev",
            width: 1280,
            height: 720,
            fps: RationalTime(30, 1),
            targetLufs: -12.0,
            metaJSON: #"{"title":"v2 cut"}"#
        ))
        let rev2 = try cut.commitRevision(message: "Tighten to v2", author: "editor")
        XCTAssertEqual(rev2.parent_id, rev1.id)

        // Close & reopen from disk to verify persisted head revision survives across sessions
        cut.close()
        let reopened = try Cutfile.open(path: url.path, readOnly: false)
        defer { reopened.close() }

        XCTAssertEqual(try reopened.getHeadRevisionID(), rev2.id)
        XCTAssertEqual(try reopened.readFilmConfig().metaJSON, #"{"title":"v2 cut"}"#)
        XCTAssertEqual(try reopened.resolve().duration, RationalTime(2, 1))
        XCTAssertEqual(try reopened.resolve().overlays.count, 0)

        // Uncommitted mutation after v2
        try reopened.clearTimelineGraph()
        XCTAssertEqual(try reopened.resolve().duration, .zero)

        // Undo from rev2 -> restores rev1
        let undone = try reopened.undoRevision()
        XCTAssertEqual(undone?.id, rev1.id)

        let planAfterUndo = try reopened.resolve()
        XCTAssertEqual(planAfterUndo.duration, RationalTime(5, 1))
        XCTAssertEqual(planAfterUndo.switches.first?.active_option, "v1")
        XCTAssertEqual(planAfterUndo.overlays.count, 1)
        XCTAssertEqual(planAfterUndo.overlays[0].start, RationalTime(1, 1))
        XCTAssertEqual(planAfterUndo.overlays[0].nodes[0].lock?.sha256, "lock1")
        XCTAssertEqual(try reopened.readFilmConfig().width, 1920)
        XCTAssertNotNil(try reopened.getBlob(sha256: blobSHA))
        XCTAssertEqual(try reopened.readEvent(id: "ev1")?.label, "action")
        XCTAssertEqual(try checkForeignKeys(cut: reopened), [])

        // Undo at root revision returns nil
        XCTAssertNil(try reopened.undoRevision())

        // Checkout rev2 & back to rev1, plus unknown revision throws
        XCTAssertEqual(try reopened.checkoutRevision(id: rev2.id).id, rev2.id)
        XCTAssertEqual(try reopened.resolve().duration, RationalTime(2, 1))
        XCTAssertEqual(try reopened.readFilmConfig().targetLufs, -12.0)

        XCTAssertEqual(try reopened.checkoutRevision(id: rev1.id).id, rev1.id)
        XCTAssertEqual(try reopened.resolve().duration, RationalTime(5, 1))
        XCTAssertThrowsError(try reopened.checkoutRevision(id: "rev_nonexistent"))

        // Preserving events-referenced assets across undo/checkout
        _ = try reopened.checkoutRevision(id: rev2.id)
        try reopened.putAsset(AssetRecord(id: "a_new_clip", kind: "av", uri: "file:///new_clip.mov"))
        try reopened.putEvent(EventRecord(
            id: "ev_new_word",
            assetID: "a_new_clip",
            kind: "word",
            label: "transcript",
            inTime: RationalTime(2, 1),
            outTime: RationalTime(3, 1)
        ))
        let rev3 = try reopened.commitRevision(message: "Add new clip + transcript")
        let undoneFromV3 = try reopened.undoRevision()
        XCTAssertEqual(undoneFromV3?.id, rev2.id)
        // Both ev_new_word and its referenced asset a_new_clip MUST survive and pass PRAGMA foreign_key_check!
        XCTAssertEqual(try reopened.readEvent(id: "ev_new_word")?.label, "transcript")
        XCTAssertNotNil(try reopened.getAsset(id: "a_new_clip"))
        XCTAssertEqual(try checkForeignKeys(cut: reopened), [])
        _ = try reopened.checkoutRevision(id: rev3.id)

        // transactionDepth == 0 guard: checkoutRevision inside inTransaction fails cleanly without corrupting outer transaction
        try reopened.inTransaction {
            XCTAssertThrowsError(try reopened.checkoutRevision(id: rev1.id)) { err in
                XCTAssertTrue(err.localizedDescription.contains("active transaction"))
            }
            try reopened.putNode(NodeRecord(
                id: "n_after_failed_nested_checkout",
                parentID: "root",
                ord: 99,
                kind: "card",
                duration: RationalTime(1, 1)
            ))
        }
        XCTAssertNotNil(try reopened.getNode(id: "n_after_failed_nested_checkout"))
        XCTAssertEqual(try reopened.listRevisions().map(\.id), [rev3.id, rev2.id, rev1.id])
    }

    // MARK: - 9. Lossless Dump / Load Round-Trip & CutfileCLI (--set / --use)

    func testDumpLoadRoundTripAndCutfileCLI() throws {
        let srcURL = makeTempURL(prefix: "cutfile-dump-src", ext: "cut")
        let dumpJSONURL = makeTempURL(prefix: "cutfile-dump", ext: "json")
        let restoredURL = makeTempURL(prefix: "cutfile-dump-restored", ext: "cut")
        let badJSONURL = makeTempURL(prefix: "cutfile-dump-bad", ext: "json")
        let badOutURL = makeTempURL(prefix: "cutfile-dump-bad-out", ext: "cut")
        defer {
            for u in [srcURL, dumpJSONURL, restoredURL, badJSONURL, badOutURL] {
                try? FileManager.default.removeItem(at: u)
            }
        }

        // Build a complete film with blobs, assets, events, parallel stack, switches, overlays, locks, and 2 revisions
        let htmlData = Data("<html><body><script>window.renderFrame=function(){};</script></body></html>".utf8)
        let htmlSHA: String
        let emptySHA: String
        let expectedDefaultPlan: ResolvedPlan
        let expectedOverridePlan: ResolvedPlan
        let expectedRevisions: [RevisionSummary]

        do {
            let cut = try Cutfile.create(
                path: srcURL.path,
                film: makeDefaultFilm(id: "film_roundtrip"),
                rootKind: "stack"
            )
            defer { cut.close() }

            htmlSHA = try cut.putBlob(htmlData, mime: "text/html; charset=utf-8")
            emptySHA = try cut.putBlob(Data(), mime: "application/octet-stream")

            try cut.putAsset(AssetRecord(id: "a_interview", kind: "av", uri: "file:///interview.mov", duration: RationalTime(60, 1)))
            try cut.putAsset(AssetRecord(id: "a_music", kind: "audio", uri: "file:///score.wav", duration: RationalTime(60, 1)))
            try cut.putAsset(AssetRecord(id: "a_gfx", kind: "code", blobSHA256: htmlSHA, sha256: htmlSHA, engine: "html_canvas"))

            try cut.putEvent(EventRecord(
                id: "ev_launch",
                assetID: "a_interview",
                kind: "word",
                label: "launch",
                inTime: RationalTime(12, 1),
                outTime: RationalTime(13, 1)
            ))

            try cut.putNodeTree(NodeInputSpec(
                id: "root",
                kind: "stack",
                children: [
                    NodeInputSpec(
                        id: "main_seq",
                        kind: "sequence",
                        children: [
                            NodeInputSpec(
                                id: "hook",
                                kind: "media",
                                assetID: "a_interview",
                                inTime: RationalTime(10, 1),
                                outTime: RationalTime(15, 1)
                            ),
                            NodeInputSpec(
                                id: "ending",
                                kind: "switch",
                                activeOption: "soft",
                                children: [
                                    NodeInputSpec(id: "end_soft", kind: "card", optionKey: "soft", duration: RationalTime(6, 1)),
                                    NodeInputSpec(id: "end_punchy", kind: "card", optionKey: "punchy", duration: RationalTime(2, 1)),
                                ]
                            ),
                        ]
                    ),
                    NodeInputSpec(
                        id: "grade",
                        kind: "switch",
                        layer: 100,
                        activeOption: "warm",
                        children: [
                            NodeInputSpec(id: "g_warm", kind: "op", optionKey: "warm", opName: "color.lut", paramsJSON: #"{"lut":"warm"}"#),
                            NodeInputSpec(id: "g_cool", kind: "op", optionKey: "cool", opName: "color.lut", paramsJSON: #"{"lut":"cool"}"#),
                        ]
                    ),
                ]
            ))

            try cut.putOverlay(OverlayInputSpec(
                id: "ov_launch_title",
                layer: 20,
                startRefNodeID: "hook",
                startEventID: "ev_launch",
                duration: RationalTime(2, 1),
                node: NodeInputSpec(id: "n_title", kind: "code", layer: 20, assetID: "a_gfx", paramsJSON: #"{"text":"LAUNCH"}"#)
            ))
            try cut.putLock(LockRecord(
                node_id: "n_title",
                input_hash: "in_hash_1",
                blob_sha256: htmlSHA,
                cached_uri: "file:///cache/title.mov",
                sha256: "cafebabe",
                locked_at: "2026-06-15T10:00:00.000Z"
            ))

            _ = try cut.commitRevision(message: "Initial cut", author: "director")
            try cut.setActiveOption(switchID: "ending", optionKey: "punchy")
            _ = try cut.commitRevision(message: "Switch to punchy ending", author: "editor")

            expectedDefaultPlan = try cut.resolve()
            expectedOverridePlan = try cut.resolve(switches: ["ending": "soft", "grade": "cool"])
            expectedRevisions = try cut.listRevisions()
        }

        guard let cliURL = findCLIBinaryURL() else {
            throw XCTSkip("cutfile-cli executable not found in build products directory; run `swift build` first")
        }

        // 1. CLI resolve with both --set and --use alias
        let resolveRes = try runProcess(
            executable: cliURL,
            arguments: ["resolve", srcURL.path, "--set", "ending=soft", "--use", "grade=cool"]
        )
        XCTAssertEqual(resolveRes.status, 0, String(data: resolveRes.stderr, encoding: .utf8) ?? "")
        let cliPlan = try JSONDecoder().decode(ResolvedPlan.self, from: resolveRes.stdout)
        XCTAssertEqual(cliPlan, expectedOverridePlan)
        XCTAssertEqual(cliPlan.duration, RationalTime(11, 1))
        XCTAssertEqual(cliPlan.switches.first(where: { $0.switch_id == "grade" })?.active_option, "cool")

        // 2. CLI tree with --set=sw=opt syntax
        let treeRes = try runProcess(
            executable: cliURL,
            arguments: ["tree", srcURL.path, "--set=ending=soft"]
        )
        XCTAssertEqual(treeRes.status, 0, String(data: treeRes.stderr, encoding: .utf8) ?? "")
        let treeText = String(data: treeRes.stdout, encoding: .utf8) ?? ""
        XCTAssertTrue(treeText.contains("film_roundtrip"))
        XCTAssertTrue(treeText.contains("ending = soft"))
        XCTAssertTrue(treeText.contains("ov_launch_title"))

        // 3. CLI log --json
        let logRes = try runProcess(
            executable: cliURL,
            arguments: ["log", srcURL.path, "--json"]
        )
        XCTAssertEqual(logRes.status, 0, String(data: logRes.stderr, encoding: .utf8) ?? "")
        let cliRevs = try JSONDecoder().decode([RevisionSummary].self, from: logRes.stdout)
        XCTAssertEqual(cliRevs, expectedRevisions)

        // 4. CLI dump -> validate SPEC.md canonical JSON schema
        let dumpRes = try runProcess(
            executable: cliURL,
            arguments: ["dump", srcURL.path, dumpJSONURL.path]
        )
        XCTAssertEqual(dumpRes.status, 0, String(data: dumpRes.stderr, encoding: .utf8) ?? "")

        let dumpData = try Data(contentsOf: dumpJSONURL)
        let dumpObj = try XCTUnwrap(JSONSerialization.jsonObject(with: dumpData) as? [String: Any])
        let expectedDumpKeys: Set<String> = [
            "schema_version", "film", "blobs", "assets", "events", "nodes", "overlays", "locks", "revisions",
        ]
        XCTAssertEqual(Set(dumpObj.keys), expectedDumpKeys)
        XCTAssertEqual(dumpObj["schema_version"] as? String, "cutfile/v1")
        let dumpedBlobs = try XCTUnwrap(dumpObj["blobs"] as? [[String: Any]])
        XCTAssertEqual(dumpedBlobs.count, 2)

        // 5. CLI load -> verify 100% lossless round-trip parity!
        let loadRes = try runProcess(
            executable: cliURL,
            arguments: ["load", dumpJSONURL.path, restoredURL.path]
        )
        XCTAssertEqual(loadRes.status, 0, String(data: loadRes.stderr, encoding: .utf8) ?? "")

        let restored = try Cutfile.open(path: restoredURL.path, readOnly: false)
        XCTAssertEqual(try checkForeignKeys(cut: restored), [])
        XCTAssertEqual(try restored.resolve(), expectedDefaultPlan)
        XCTAssertEqual(try restored.resolve(switches: ["ending": "soft", "grade": "cool"]), expectedOverridePlan)
        XCTAssertEqual(try restored.listRevisions(), expectedRevisions)
        XCTAssertEqual(try restored.getBlob(sha256: htmlSHA)?.data, htmlData)
        XCTAssertEqual(try restored.getBlob(sha256: emptySHA)?.data, Data())
        XCTAssertEqual(try restored.readEvent(id: "ev_launch")?.label, "launch")
        XCTAssertEqual(try restored.readLatestLock(nodeID: "n_title")?.sha256, "cafebabe")
        restored.close()

        // 6. CLI undo / commit / checkout on restored file
        let undoRes = try runProcess(executable: cliURL, arguments: ["undo", restoredURL.path])
        XCTAssertEqual(undoRes.status, 0, String(data: undoRes.stderr, encoding: .utf8) ?? "")
        XCTAssertTrue((String(data: undoRes.stdout, encoding: .utf8) ?? "").contains("Initial cut"))

        let afterUndo = try Cutfile(path: restoredURL.path)
        XCTAssertEqual(try afterUndo.resolve().duration, RationalTime(11, 1))
        afterUndo.close()

        let checkoutRes = try runProcess(
            executable: cliURL,
            arguments: ["checkout", restoredURL.path, expectedRevisions[0].id]
        )
        XCTAssertEqual(checkoutRes.status, 0, String(data: checkoutRes.stderr, encoding: .utf8) ?? "")
        let afterCheckout = try Cutfile(path: restoredURL.path)
        XCTAssertEqual(try afterCheckout.resolve().duration, RationalTime(7, 1))
        afterCheckout.close()

        let commitRes = try runProcess(
            executable: cliURL,
            arguments: ["commit", restoredURL.path, "-m", "CLI snapshot", "--author", "cli-test"]
        )
        XCTAssertEqual(commitRes.status, 0, String(data: commitRes.stderr, encoding: .utf8) ?? "")
        let afterCommit = try Cutfile(path: restoredURL.path)
        XCTAssertEqual(try afterCommit.listRevisions().first?.message, "CLI snapshot")
        afterCommit.close()

        // 7. Unknown option rejected with non-zero exit code
        let badFlagRes = try runProcess(
            executable: cliURL,
            arguments: ["resolve", srcURL.path, "--unsupported-flag", "ending=soft"]
        )
        XCTAssertNotEqual(badFlagRes.status, 0)

        // 8. Corrupted blob SHA-256 rejected cleanly on load
        var badDump = dumpObj
        if var blobs = badDump["blobs"] as? [[String: Any]], !blobs.isEmpty {
            blobs[0]["data_base64"] = Data("corrupted bytes".utf8).base64EncodedString()
            badDump["blobs"] = blobs
        }
        let badData = try JSONSerialization.data(withJSONObject: badDump, options: [])
        try badData.write(to: badJSONURL)
        let badLoadRes = try runProcess(
            executable: cliURL,
            arguments: ["load", badJSONURL.path, badOutURL.path]
        )
        XCTAssertNotEqual(badLoadRes.status, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: badOutURL.path))
    }

    // MARK: - 10. In-Process Lossless Dump / Load Round-Trip (No External Binary Required)

    func testInProcessLosslessDumpLoadRoundTrip() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm(id: "film_inproc_rt"))
        let codeBytes = Data("window.renderFrame = (t) => t;".utf8)
        let codeSHA = try cut.putBlob(codeBytes, mime: "text/html")

        try cut.putAsset(AssetRecord(id: "a_clip", kind: "av", uri: "file:///clip.mov", duration: RationalTime(20, 1)))
        try cut.putAsset(AssetRecord(id: "a_code", kind: "code", blobSHA256: codeSHA, sha256: codeSHA, engine: "html_canvas"))
        try cut.putEvent(EventRecord(
            id: "ev_go",
            assetID: "a_clip",
            kind: "word",
            label: "go",
            inTime: RationalTime(3, 2),
            outTime: RationalTime(2, 1)
        ))
        try cut.putNodeTree(NodeInputSpec(
            id: "root",
            kind: "sequence",
            children: [
                NodeInputSpec(
                    id: "sw_main",
                    kind: "switch",
                    activeOption: "cut_a",
                    children: [
                        NodeInputSpec(id: "clip_a", kind: "media", optionKey: "cut_a", assetID: "a_clip", inTime: .zero, outTime: RationalTime(5, 1)),
                        NodeInputSpec(id: "clip_b", kind: "media", optionKey: "cut_b", assetID: "a_clip", inTime: RationalTime(1, 1), outTime: RationalTime(4, 1)),
                    ]
                )
            ]
        ))
        try cut.putOverlay(OverlayInputSpec(
            id: "ov_go",
            layer: 15,
            startRefNodeID: "sw_main",
            startEventID: "ev_go",
            duration: RationalTime(3, 2),
            node: NodeInputSpec(id: "n_go", kind: "code", layer: 15, assetID: "a_code", paramsJSON: #"{"text":"GO"}"#)
        ))
        try cut.putLock(LockRecord(
            node_id: "n_go",
            input_hash: "h_go",
            blob_sha256: codeSHA,
            sha256: "feedface",
            locked_at: "2026-07-01T00:00:00.000Z"
        ))
        let rev1 = try cut.commitRevision(message: "v1 checkpoint", author: "test")
        try cut.setActiveOption(switchID: "sw_main", optionKey: "cut_b")
        let rev2 = try cut.commitRevision(message: "v2 checkpoint", author: "test")

        let expectedPlanDefault = try cut.resolve()
        let expectedPlanCutA = try cut.resolve(switches: ["sw_main": "cut_a"])

        // Dump all 8 tables to canonical JSON in-process
        let film = try cut.readFilmConfig()
        let blob = try XCTUnwrap(cut.getBlob(sha256: codeSHA))
        let assets = try cut.listAssets()
        let events = try cut.listEvents()
        let rootTree = try XCTUnwrap(cut.loadNodeTree(id: film.rootNodeID))
        let overlays = try cut.listOverlays()
        let overlayNodes = try cut.listOverlayNodes(overlayID: "ov_go")
        let lock = try XCTUnwrap(cut.readLatestLock(nodeID: "n_go"))
        let revisions = try cut.listRevisions()

        // Verify JSON serialization of blobs & plan
        let blobBase64 = blob.data.base64EncodedString()
        let decodedBytes = try XCTUnwrap(Data(base64Encoded: blobBase64))
        let recomputedSHA = SHA256.hash(data: decodedBytes).map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(recomputedSHA, blob.sha256)

        // Restore into a brand-new in-memory container
        let restored = try Cutfile.createInMemory(film: film)
        let restoredSHA = try restored.putBlob(decodedBytes, mime: blob.mime)
        XCTAssertEqual(restoredSHA, codeSHA)
        for asset in assets { try restored.putAsset(asset) }
        for event in events { try restored.putEvent(event) }
        try restored.putNodeTree(rootTree)
        for ov in overlays {
            try restored.putOverlayRecord(ov)
        }
        for ovNode in overlayNodes {
            try restored.putNode(ovNode)
        }
        try restored.putLock(lock)

        XCTAssertEqual(try checkForeignKeys(cut: restored), [])
        XCTAssertEqual(try restored.resolve(), expectedPlanDefault)
        XCTAssertEqual(try restored.resolve(switches: ["sw_main": "cut_a"]), expectedPlanCutA)
        XCTAssertEqual(revisions.map(\.id), [rev2.id, rev1.id])
    }

    // MARK: - 11. Regression: Switch Option Uniqueness & Non-Destructive putNodeTree

    func testDuplicateSwitchOptionKeyThrowsUniqueConstraintError() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm(id: "film_unique_opt"))

        // Create two switches under root
        try cut.putNode(NodeRecord(id: "sw_1", parentID: "root", ord: 0, kind: "switch", activeOption: "a"))
        try cut.putNode(NodeRecord(id: "sw_2", parentID: "root", ord: 1, kind: "switch", activeOption: "a"))

        // Multiple NULL option_key children under the same parent are allowed by the partial unique index
        try cut.putNode(NodeRecord(id: "plain_1", parentID: "root", ord: 2, kind: "card", optionKey: nil, duration: RationalTime(1, 1)))
        try cut.putNode(NodeRecord(id: "plain_2", parentID: "root", ord: 3, kind: "card", optionKey: nil, duration: RationalTime(1, 1)))

        // Same option_key under DIFFERENT parents is allowed
        try cut.putNode(NodeRecord(id: "sw1_opt_a", parentID: "sw_1", ord: 0, kind: "card", optionKey: "a", duration: RationalTime(2, 1)))
        try cut.putNode(NodeRecord(id: "sw2_opt_a", parentID: "sw_2", ord: 0, kind: "card", optionKey: "a", duration: RationalTime(2, 1)))

        // Duplicate (parent_id, option_key) under the SAME parent MUST throw a SQLite UNIQUE constraint error
        XCTAssertThrowsError(
            try cut.putNode(NodeRecord(id: "sw1_opt_a_dup", parentID: "sw_1", ord: 1, kind: "card", optionKey: "a", duration: RationalTime(3, 1)))
        ) { error in
            XCTAssertTrue(
                error.localizedDescription.uppercased().contains("UNIQUE"),
                "Expected SQLite UNIQUE constraint error, got: \(error.localizedDescription)"
            )
        }

        // Duplicate option_key inside putNodeTree MUST also throw and roll back cleanly
        XCTAssertThrowsError(
            try cut.putNodeTree(
                NodeInputSpec(
                    id: "sw_1",
                    kind: "switch",
                    activeOption: "a",
                    children: [
                        NodeInputSpec(id: "sw1_opt_a", kind: "card", optionKey: "a", duration: RationalTime(2, 1)),
                        NodeInputSpec(id: "sw1_opt_dup", kind: "card", optionKey: "a", duration: RationalTime(4, 1)),
                    ]
                ),
                parentID: "root",
                ord: 0
            )
        ) { error in
            XCTAssertTrue(
                error.localizedDescription.uppercased().contains("UNIQUE"),
                "Expected SQLite UNIQUE constraint error, got: \(error.localizedDescription)"
            )
        }
        // Rollback preserved the prior single child under sw_1
        XCTAssertEqual(try cut.listChildNodes(parentID: "sw_1").map(\.id), ["sw1_opt_a"])
    }

    func testPutNodeTreePreservesSurvivingOverlaysLocksAndSupportsOptionKeySwap() throws {
        let cut = try Cutfile.createInMemory(film: makeDefaultFilm(id: "film_tree_preserve"))
        try cut.putAsset(AssetRecord(id: "a_clip", kind: "av", uri: "file:///clip.mov"))

        // Initial tree: root -> [sw_hook(opt_a, opt_b), beat_keep, beat_remove]
        try cut.putNodeTree(NodeInputSpec(
            id: "root",
            kind: "sequence",
            children: [
                NodeInputSpec(
                    id: "sw_hook",
                    kind: "switch",
                    activeOption: "v1",
                    children: [
                        NodeInputSpec(id: "opt_a", kind: "card", optionKey: "v1", duration: RationalTime(2, 1)),
                        NodeInputSpec(id: "opt_b", kind: "card", optionKey: "v2", duration: RationalTime(3, 1)),
                    ]
                ),
                NodeInputSpec(
                    id: "beat_keep",
                    kind: "media",
                    assetID: "a_clip",
                    inTime: .zero,
                    outTime: RationalTime(5, 1)
                ),
                NodeInputSpec(
                    id: "beat_remove",
                    kind: "card",
                    duration: RationalTime(1, 1)
                ),
            ]
        ))

        // Anchor overlays to surviving nodes (beat_keep and opt_a) and to the soon-to-be-removed node (beat_remove)
        try cut.putOverlay(OverlayInputSpec(
            id: "ov_on_keep",
            layer: 10,
            startRefNodeID: "beat_keep",
            duration: RationalTime(2, 1),
            node: NodeInputSpec(id: "n_ov_keep", kind: "card", layer: 10, paramsJSON: #"{"text":"KEEP"}"#)
        ))
        try cut.putOverlay(OverlayInputSpec(
            id: "ov_on_opt_a",
            layer: 15,
            startRefNodeID: "opt_a",
            duration: RationalTime(1, 1),
            node: NodeInputSpec(id: "n_ov_opt_a", kind: "card", layer: 15, paramsJSON: #"{"text":"OPT_A"}"#)
        ))
        try cut.putOverlay(OverlayInputSpec(
            id: "ov_on_remove",
            layer: 20,
            startRefNodeID: "beat_remove",
            duration: RationalTime(1, 1),
            node: NodeInputSpec(id: "n_ov_remove", kind: "card", layer: 20, paramsJSON: #"{"text":"GONE"}"#)
        ))

        // Anchor locks to surviving nodes (beat_keep, opt_a, opt_b) and removed node (beat_remove)
        try cut.putLock(LockRecord(
            node_id: "beat_keep",
            input_hash: "h_keep",
            cached_uri: "file:///cache/keep.mov",
            sha256: "sha_keep",
            locked_at: "2026-08-01T00:00:00.000Z"
        ))
        try cut.putLock(LockRecord(
            node_id: "opt_a",
            input_hash: "h_opt_a",
            cached_uri: "file:///cache/opt_a.mov",
            sha256: "sha_opt_a",
            locked_at: "2026-08-01T00:00:00.000Z"
        ))
        try cut.putLock(LockRecord(
            node_id: "beat_remove",
            input_hash: "h_remove",
            cached_uri: "file:///cache/remove.mov",
            sha256: "sha_remove",
            locked_at: "2026-08-01T00:00:00.000Z"
        ))

        // Update root via putNodeTree:
        // - Swap option_keys in place under sw_hook (opt_a: v1 -> v2, opt_b: v2 -> v1)
        // - Update beat_keep outTime (5s -> 4s)
        // - Delete beat_remove and add beat_new
        try cut.putNodeTree(NodeInputSpec(
            id: "root",
            kind: "sequence",
            children: [
                NodeInputSpec(
                    id: "sw_hook",
                    kind: "switch",
                    activeOption: "v2",
                    children: [
                        NodeInputSpec(id: "opt_a", kind: "card", optionKey: "v2", duration: RationalTime(2, 1)),
                        NodeInputSpec(id: "opt_b", kind: "card", optionKey: "v1", duration: RationalTime(3, 1)),
                    ]
                ),
                NodeInputSpec(
                    id: "beat_keep",
                    kind: "media",
                    assetID: "a_clip",
                    inTime: .zero,
                    outTime: RationalTime(4, 1)
                ),
                NodeInputSpec(
                    id: "beat_new",
                    kind: "card",
                    duration: RationalTime(2, 1)
                ),
            ]
        ))

        // Deleted child and its cascaded overlay/lock are gone
        XCTAssertNil(try cut.getNode(id: "beat_remove"))
        XCTAssertNil(try cut.getOverlay(id: "ov_on_remove"))
        XCTAssertNil(try cut.readLatestLock(nodeID: "beat_remove"))

        // New child is present and surviving children updated in place
        XCTAssertEqual(try cut.listChildNodes(parentID: "root").map(\.id), ["sw_hook", "beat_keep", "beat_new"])
        XCTAssertEqual(try cut.getNode(id: "beat_keep")?.outTime, RationalTime(4, 1))
        XCTAssertEqual(try cut.getNode(id: "opt_a")?.optionKey, "v2")
        XCTAssertEqual(try cut.getNode(id: "opt_b")?.optionKey, "v1")

        // Overlays anchored to surviving children MUST survive intact
        XCTAssertEqual(try cut.getOverlay(id: "ov_on_keep")?.startRefNodeID, "beat_keep")
        XCTAssertEqual(try cut.getOverlay(id: "ov_on_opt_a")?.startRefNodeID, "opt_a")
        XCTAssertEqual(try cut.listOverlayIDs(), ["ov_on_keep", "ov_on_opt_a"])

        // Locks anchored to surviving children MUST survive intact
        XCTAssertEqual(try cut.readLatestLock(nodeID: "beat_keep")?.sha256, "sha_keep")
        XCTAssertEqual(try cut.readLatestLock(nodeID: "opt_a")?.sha256, "sha_opt_a")

        // Foreign keys and resolution remain completely valid
        XCTAssertEqual(try checkForeignKeys(cut: cut), [])
        let plan = try cut.resolve()
        // activeOption = "v2" selects opt_a (2s) + beat_keep (4s) + beat_new (2s) = 8s
        XCTAssertEqual(plan.duration, RationalTime(8, 1))
        XCTAssertEqual(plan.overlays.map(\.overlay_id), ["ov_on_keep", "ov_on_opt_a"])
    }
}
