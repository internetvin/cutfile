import CoreMedia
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
}
