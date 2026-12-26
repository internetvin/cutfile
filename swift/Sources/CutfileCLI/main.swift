import CryptoKit
import Cutfile
import Foundation
import SQLite3

private let cliSQLiteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

private struct TableColumnSpec {
    let name: String
    let columns: [String]
    let orderBy: String
}

private let filmDumpColumns: [String] = [
    "id", "schema_version", "root_node_id",
    "width", "height", "fps_num", "fps_den", "color_space",
    "sample_rate", "channels", "target_lufs", "meta",
]

private let dumpTableSpecs: [TableColumnSpec] = [
    TableColumnSpec(
        name: "assets",
        columns: [
            "id", "kind", "uri", "proxy_uri", "blob_sha256", "sha256", "engine",
            "width", "height", "fps_num", "fps_den", "sample_rate", "channels",
            "color_space", "duration_num", "duration_den", "start_tc", "meta",
        ],
        orderBy: "id ASC"
    ),
    TableColumnSpec(
        name: "events",
        columns: [
            "id", "asset_id", "kind", "label",
            "in_num", "in_den", "out_num", "out_den", "meta",
        ],
        orderBy: "asset_id ASC, id ASC"
    ),
    TableColumnSpec(
        name: "nodes",
        columns: [
            "id", "parent_id", "overlay_id", "ord",
            "kind", "layer", "option_key", "active_option",
            "asset_id", "in_num", "in_den", "out_num", "out_den",
            "duration_num", "duration_den", "rate_num", "rate_den",
            "op_name", "params", "meta",
        ],
        orderBy: "rowid ASC"
    ),
    TableColumnSpec(
        name: "overlays",
        columns: [
            "id", "layer",
            "start_ref_node_id", "start_event_id", "start_edge",
            "start_offset_num", "start_offset_den",
            "start_fallback_num", "start_fallback_den",
            "duration_num", "duration_den",
            "end_ref_node_id", "end_event_id", "end_edge",
            "end_offset_num", "end_offset_den",
            "meta",
        ],
        orderBy: "layer ASC, id ASC"
    ),
    TableColumnSpec(
        name: "locks",
        columns: [
            "node_id", "input_hash", "blob_sha256", "cached_uri",
            "sha256", "locked_at", "meta",
        ],
        orderBy: "node_id ASC, input_hash ASC"
    ),
    TableColumnSpec(
        name: "revisions",
        columns: [
            "id", "parent_id", "created_at", "author", "message",
            "snapshot_json", "meta",
        ],
        orderBy: "rowid ASC"
    ),
]

@main
struct CutfileCLI {
    static func printUsage() {
        fputs("""
        Cutfile CLI (Sequence + Stack + Switch)

        Usage:
          cutfile-cli resolve <file.cut> [--set <switch>=<option> ...] [--use <switch>=<option> ...]
          cutfile-cli tree <file.cut> [--set <switch>=<option> ...] [--use <switch>=<option> ...]
          cutfile-cli log <file.cut> [--limit N] [--json]
          cutfile-cli commit <file.cut> -m <message> [--author <name>]
          cutfile-cli checkout <file.cut> <rev-id>
          cutfile-cli undo <file.cut>
          cutfile-cli dump <file.cut> [out.json]
          cutfile-cli load <in.json> <out.cut>
        """, stderr)
        fputs("\n", stderr)
    }

    static func fail(_ message: String) -> Never {
        fputs("Error: \(message)\n", stderr)
        exit(1)
    }

    static func main() {
        let args = Array(CommandLine.arguments.dropFirst())
        guard let cmd = args.first else {
            printUsage()
            exit(1)
        }

        if cmd == "-h" || cmd == "--help" || cmd == "help" {
            printUsage()
            exit(0)
        }

        guard args.count >= 2 else {
            printUsage()
            exit(1)
        }

        let rest = Array(args.dropFirst())
        switch cmd {
        case "resolve":
            runResolve(args: rest)
        case "tree":
            runTree(args: rest)
        case "log":
            runLog(args: rest)
        case "commit":
            runCommit(args: rest)
        case "checkout":
            runCheckout(args: rest)
        case "undo":
            runUndo(args: rest)
        case "dump":
            runDump(args: rest)
        case "load":
            runLoad(args: rest)
        default:
            fputs("Unknown command: \(cmd)\n\n", stderr)
            printUsage()
            exit(1)
        }
    }

    // MARK: - Shared Flag Parsing (--set / --use)

    static func parseSwitchAssignment(_ raw: String, flag: String) -> (String, String) {
        let parts = raw.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty else {
            fail("Invalid \(flag) assignment '\(raw)'. Expected <switch_id>=<option_key>.")
        }
        return (String(parts[0]), String(parts[1]))
    }

    static func parseResolveArgs(_ args: [String]) -> (filePath: String, switches: [String: String]) {
        var filePath = ""
        var switches: [String: String] = [:]
        var i = 0
        while i < args.count {
            let a = args[i]
            if a == "--set" || a == "--use" {
                guard i + 1 < args.count else {
                    fail("Missing value after \(a). Expected <switch_id>=<option_key>.")
                }
                let (key, value) = parseSwitchAssignment(args[i + 1], flag: a)
                switches[key] = value
                i += 2
            } else if a.hasPrefix("--set=") {
                let raw = String(a.dropFirst("--set=".count))
                let (key, value) = parseSwitchAssignment(raw, flag: "--set")
                switches[key] = value
                i += 1
            } else if a.hasPrefix("--use=") {
                let raw = String(a.dropFirst("--use=".count))
                let (key, value) = parseSwitchAssignment(raw, flag: "--use")
                switches[key] = value
                i += 1
            } else if a.hasPrefix("-") {
                fail("Unknown option '\(a)'. Use --set <switch>=<option> (or --use <switch>=<option>).")
            } else if filePath.isEmpty {
                filePath = a
                i += 1
            } else {
                fail("Unexpected positional argument '\(a)'.")
            }
        }

        guard !filePath.isEmpty else {
            printUsage()
            exit(1)
        }
        return (filePath, switches)
    }

    // MARK: - resolve

    static func runResolve(args: [String]) {
        let (filePath, switches) = parseResolveArgs(args)
        do {
            let file = try Cutfile(path: filePath)
            let plan = try file.resolve(overrides: ResolveOverrides(switches: switches))
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            let data = try encoder.encode(plan)
            FileHandle.standardOutput.write(data)
            FileHandle.standardOutput.write(Data("\n".utf8))
        } catch {
            fail(error.localizedDescription)
        }
    }

    // MARK: - tree

    static func runTree(args: [String]) {
        let (filePath, switches) = parseResolveArgs(args)
        do {
            let file = try Cutfile(path: filePath)
            let plan = try file.resolve(overrides: ResolveOverrides(switches: switches))
            print(formatPlanTree(plan))
        } catch {
            fail(error.localizedDescription)
        }
    }

    private static func formatTime(_ t: RationalTime) -> String {
        String(format: "%.3fs (%@)", t.seconds, t.description)
    }

    private static func formatNodeSummary(_ node: ResolvedNode) -> String {
        var parts = ["\(node.kind):\(node.id)"]
        if let assetID = node.asset_id {
            parts.append("asset=\(assetID)")
        }
        if let opName = node.op_name {
            parts.append("op=\(opName)")
        }
        if node.rate != .one {
            parts.append("rate=\(node.rate)")
        }
        if !node.inputs.isEmpty {
            let children = node.inputs.map(formatNodeSummary).joined(separator: ", ")
            parts.append("[\(children)]")
        }
        return parts.joined(separator: " ")
    }

    private static func formatPlanTree(_ plan: ResolvedPlan) -> String {
        var lines: [String] = []
        lines.append("Film: \(plan.film_id) (\(plan.schema_version))")
        lines.append(
            "  Format: \(plan.width)x\(plan.height) @ \(plan.fps) fps | "
                + "\(plan.sample_rate) Hz \(plan.channels)ch | target \(plan.target_lufs) LUFS"
        )
        lines.append("  Duration: \(formatTime(plan.duration))")

        lines.append("Switches (\(plan.switches.count)):")
        if plan.switches.isEmpty {
            lines.append("  (none)")
        } else {
            for sw in plan.switches {
                let overrideTag = sw.active_option == sw.default_option ? "" : " (default: \(sw.default_option))"
                let opts = sw.options.joined(separator: "|")
                lines.append(
                    "  \(sw.switch_id) = \(sw.active_option)\(overrideTag) [\(opts)] "
                        + "@ \(formatTime(sw.start))..\(formatTime(sw.end))"
                )
            }
        }

        lines.append("Segments (\(plan.segments.count)):")
        if plan.segments.isEmpty {
            lines.append("  (none)")
        } else {
            for seg in plan.segments {
                let swTag: String = {
                    if let swID = seg.switch_id, let opt = seg.option_key {
                        return " [\(swID)=\(opt)]"
                    }
                    return ""
                }()
                let nodeDesc = seg.nodes.map(formatNodeSummary).joined(separator: " + ")
                lines.append(
                    "  \(seg.segment_id)\(swTag)  \(formatTime(seg.start))..\(formatTime(seg.end)) "
                        + "(dur \(seg.duration))  \(nodeDesc)"
                )
            }
        }

        lines.append("Overlays (\(plan.overlays.count)):")
        if plan.overlays.isEmpty {
            lines.append("  (none)")
        } else {
            for ov in plan.overlays {
                let nodeDesc = ov.nodes.map(formatNodeSummary).joined(separator: " + ")
                lines.append(
                    "  \(ov.overlay_id) [L\(ov.layer), \(ov.anchor_resolved_by)]  "
                        + "\(formatTime(ov.start))..\(formatTime(ov.end))  \(nodeDesc)"
                )
            }
        }

        if !plan.warnings.isEmpty {
            lines.append("Warnings (\(plan.warnings.count)):")
            for w in plan.warnings {
                lines.append("  ! \(w)")
            }
        }

        return lines.joined(separator: "\n")
    }

    // MARK: - log / commit / checkout / undo

    static func runLog(args: [String]) {
        var filePath = ""
        var asJSON = false
        var limit = 50
        var i = 0
        while i < args.count {
            let a = args[i]
            if a == "--json" {
                asJSON = true
                i += 1
            } else if a == "--limit" {
                guard i + 1 < args.count, let parsed = Int(args[i + 1]) else {
                    fail("Expected integer after --limit")
                }
                limit = parsed
                i += 2
            } else if a.hasPrefix("-") {
                fail("Unknown option '\(a)' for log")
            } else {
                filePath = a
                i += 1
            }
        }

        guard !filePath.isEmpty else {
            printUsage()
            exit(1)
        }

        do {
            let file = try Cutfile(path: filePath)
            let revisions = try file.listRevisions(limit: limit)
            if asJSON {
                let encoder = JSONEncoder()
                encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
                let data = try encoder.encode(revisions)
                FileHandle.standardOutput.write(data)
                FileHandle.standardOutput.write(Data("\n".utf8))
            } else if revisions.isEmpty {
                print("No revisions recorded.")
            } else {
                for rev in revisions {
                    let author = rev.author.flatMap { $0.isEmpty ? nil : $0 } ?? "unknown"
                    let parentInfo = rev.parent_id.map { " (parent: \($0))" } ?? ""
                    print("\(rev.id)  \(rev.created_at)  [\(author)]  \(rev.message)\(parentInfo)")
                }
            }
        } catch {
            fail(error.localizedDescription)
        }
    }

    static func runCommit(args: [String]) {
        var filePath = ""
        var message = ""
        var author = "swift-cli"
        var i = 0
        while i < args.count {
            let a = args[i]
            if a == "-m" || a == "--message" {
                guard i + 1 < args.count else { fail("Missing message after \(a)") }
                message = args[i + 1]
                i += 2
            } else if a == "--author" {
                guard i + 1 < args.count else { fail("Missing value after --author") }
                author = args[i + 1]
                i += 2
            } else if a.hasPrefix("-") {
                fail("Unknown option '\(a)' for commit")
            } else {
                filePath = a
                i += 1
            }
        }

        guard !filePath.isEmpty, !message.isEmpty else {
            fail("Usage: cutfile-cli commit <file.cut> -m <message> [--author <name>]")
        }

        do {
            let file = try Cutfile.open(path: filePath, readOnly: false)
            defer { file.close() }
            let rev = try file.commitRevision(message: message, author: author)
            print("\(rev.id)  \(rev.message)")
        } catch {
            fail(error.localizedDescription)
        }
    }

    static func runCheckout(args: [String]) {
        guard args.count == 2 else {
            fail("Usage: cutfile-cli checkout <file.cut> <rev-id>")
        }
        do {
            let file = try Cutfile.open(path: args[0], readOnly: false)
            defer { file.close() }
            let rev = try file.checkoutRevision(id: args[1])
            print("Checked out \(rev.id): \(rev.message)")
        } catch {
            fail(error.localizedDescription)
        }
    }

    static func runUndo(args: [String]) {
        guard args.count == 1 else {
            fail("Usage: cutfile-cli undo <file.cut>")
        }
        do {
            let file = try Cutfile.open(path: args[0], readOnly: false)
            defer { file.close() }
            if let rev = try file.undoRevision() {
                print("Restored \(rev.id): \(rev.message)")
            } else {
                print("Already at earliest revision.")
            }
        } catch {
            fail(error.localizedDescription)
        }
    }

    // MARK: - Lossless Cutfile Dump / Load

    static func runDump(args: [String]) {
        guard !args.isEmpty, args.count <= 2 else {
            fail("Usage: cutfile-cli dump <file.cut> [out.json]")
        }
        let inPath = args[0]
        let outPath = args.count == 2 ? args[1] : nil

        do {
            // Validate header and schema version through Cutfile first
            let validated = try Cutfile(path: inPath)
            _ = try validated.readFilmConfig()
            validated.close()

            let dumpObject = try dumpCutfileToJSONObject(path: inPath)
            let jsonData = try JSONSerialization.data(
                withJSONObject: dumpObject,
                options: [.prettyPrinted, .sortedKeys]
            )
            if let outPath {
                try jsonData.write(to: URL(fileURLWithPath: outPath))
            } else {
                FileHandle.standardOutput.write(jsonData)
                FileHandle.standardOutput.write(Data("\n".utf8))
            }
        } catch {
            fail(error.localizedDescription)
        }
    }

    static func runLoad(args: [String]) {
        guard args.count == 2 else {
            fail("Usage: cutfile-cli load <in.json> <out.cut>")
        }
        let inPath = args[0]
        let outPath = args[1]

        do {
            let jsonData = try Data(contentsOf: URL(fileURLWithPath: inPath))
            guard let dumpObject = try JSONSerialization.jsonObject(with: jsonData) as? [String: Any] else {
                fail("Invalid JSON root object in '\(inPath)'")
            }
            try loadCutfileFromJSONObject(dumpObject, to: outPath)
            // Verify loaded container opens and validates cleanly as Cutfile
            let verified = try Cutfile(path: outPath)
            _ = try verified.readFilmConfig()
            verified.close()
        } catch {
            fail(error.localizedDescription)
        }
    }

    private static func dumpCutfileToJSONObject(path: String) throws -> [String: Any] {
        var db: OpaquePointer?
        if sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) != SQLITE_OK || db == nil {
            let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "unknown"
            sqlite3_close(db)
            throw CutfileError.openFailed(msg)
        }
        defer { sqlite3_close(db) }
        guard let db else { throw CutfileError.openFailed("Database handle missing") }

        let filmRows = try readRows(db: db, table: "film", columns: filmDumpColumns, orderBy: "rowid ASC")
        guard let filmRow = filmRows.first else {
            throw CutfileError.queryFailed("Cannot dump Cutfile: missing film row")
        }

        let blobs = try readBlobRows(db: db)

        var result: [String: Any] = [
            "schema_version": cutfileSchemaVersion,
            "film": filmRow,
            "blobs": blobs,
        ]

        let hasRevisions = try sqliteTableExists(db: db, name: "revisions")
        for spec in dumpTableSpecs {
            if spec.name == "revisions" && !hasRevisions {
                result[spec.name] = [] as [[String: Any]]
            } else {
                result[spec.name] = try readRows(
                    db: db,
                    table: spec.name,
                    columns: spec.columns,
                    orderBy: spec.orderBy
                )
            }
        }
        return result
    }

    private static func loadCutfileFromJSONObject(_ dump: [String: Any], to outPath: String) throws {
        guard let schemaVersion = dump["schema_version"] as? String,
              schemaVersion == cutfileSchemaVersion,
              let filmRow = dump["film"] as? [String: Any],
              !filmRow.isEmpty else {
            throw CutfileError.invalidHeader(
                "Invalid Cutfile dump: expected schema_version '\(cutfileSchemaVersion)' and a film object"
            )
        }

        // Validate all embedded blobs (base64, byte_length, SHA-256) before writing to disk
        let rawBlobs = dump["blobs"] as? [[String: Any]] ?? []
        var decodedBlobs: [(sha256: String, mime: String, byteLength: Int, data: Data, createdAt: String)] = []
        let isoFormatter = ISO8601DateFormatter()
        isoFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

        for blob in rawBlobs {
            guard let expectedSHA = blob["sha256"] as? String,
                  let mime = blob["mime"] as? String,
                  let b64 = blob["data_base64"] as? String,
                  let bytes = Data(base64Encoded: b64) else {
                throw CutfileError.queryFailed("Malformed blob entry in Cutfile dump")
            }
            let actualSHA = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            if actualSHA != expectedSHA {
                throw CutfileError.queryFailed(
                    "Blob SHA-256 mismatch on load: expected \(expectedSHA), computed \(actualSHA)"
                )
            }
            if let expectedLen = blob["byte_length"] as? NSNumber, bytes.count != expectedLen.intValue {
                throw CutfileError.queryFailed(
                    "Blob byte_length mismatch for \(expectedSHA): expected \(expectedLen.intValue), got \(bytes.count)"
                )
            }
            let createdAt = (blob["created_at"] as? String) ?? isoFormatter.string(from: Date())
            decodedBlobs.append((expectedSHA, mime, bytes.count, bytes, createdAt))
        }

        if FileManager.default.fileExists(atPath: outPath) {
            try FileManager.default.removeItem(atPath: outPath)
        }

        // Initialize canonical SQLite schema via Cutfile.create
        let bootstrap = try Cutfile.create(
            path: outPath,
            film: FilmConfig(id: (filmRow["id"] as? String) ?? "bootstrap")
        )
        bootstrap.close()

        var db: OpaquePointer?
        if sqlite3_open_v2(outPath, &db, SQLITE_OPEN_READWRITE, nil) != SQLITE_OK || db == nil {
            let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "unknown"
            sqlite3_close(db)
            throw CutfileError.openFailed(msg)
        }
        defer { sqlite3_close(db) }
        guard let db else { throw CutfileError.openFailed("Database handle missing") }

        try sqliteExec(db: db, sql: "PRAGMA foreign_keys = OFF;")
        do {
            try sqliteExec(db: db, sql: "BEGIN IMMEDIATE;")
            do {
                try sqliteExec(db: db, sql: "DELETE FROM film; DELETE FROM nodes;")

                // 1. Insert film
                try insertRows(db: db, table: "film", columns: filmDumpColumns, rows: [filmRow])

                // 2. Insert blobs
                if !decodedBlobs.isEmpty {
                    let stmt = try sqlitePrepare(
                        db: db,
                        sql: "INSERT INTO blobs (sha256, mime, byte_length, data, created_at) VALUES (?, ?, ?, ?, ?)"
                    )
                    defer { sqlite3_finalize(stmt) }
                    for b in decodedBlobs {
                        sqlite3_reset(stmt)
                        sqlite3_clear_bindings(stmt)
                        sqlite3_bind_text(stmt, 1, b.sha256, -1, cliSQLiteTransient)
                        sqlite3_bind_text(stmt, 2, b.mime, -1, cliSQLiteTransient)
                        sqlite3_bind_int64(stmt, 3, Int64(b.byteLength))
                        if b.data.isEmpty {
                            sqlite3_bind_zeroblob(stmt, 4, 0)
                        } else {
                            _ = b.data.withUnsafeBytes { rawBuf in
                                sqlite3_bind_blob(stmt, 4, rawBuf.baseAddress, Int32(b.data.count), cliSQLiteTransient)
                            }
                        }
                        sqlite3_bind_text(stmt, 5, b.createdAt, -1, cliSQLiteTransient)
                        try sqliteStepDone(db: db, stmt: stmt)
                    }
                }

                // 3. Insert graph & history tables
                for spec in dumpTableSpecs {
                    let rows = dump[spec.name] as? [[String: Any]] ?? []
                    if rows.isEmpty { continue }
                    try insertRows(db: db, table: spec.name, columns: spec.columns, rows: rows)
                }

                let fkErrors = try sqliteCheckForeignKeys(db: db)
                if !fkErrors.isEmpty {
                    throw CutfileError.queryFailed(
                        "Foreign key check failed while loading Cutfile JSON: \(fkErrors.joined(separator: "; "))"
                    )
                }
                try sqliteExec(db: db, sql: "COMMIT;")
            } catch {
                try? sqliteExec(db: db, sql: "ROLLBACK;")
                throw error
            }
        } catch {
            try? sqliteExec(db: db, sql: "PRAGMA foreign_keys = ON;")
            try? FileManager.default.removeItem(atPath: outPath)
            throw error
        }
        try sqliteExec(db: db, sql: "PRAGMA foreign_keys = ON;")
    }

    // MARK: - Low-level SQLite Helpers for Dump / Load

    private static func sqlitePrepare(db: OpaquePointer, sql: String) throws -> OpaquePointer {
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) != SQLITE_OK || stmt == nil {
            throw CutfileError.queryFailed(String(cString: sqlite3_errmsg(db)))
        }
        return stmt!
    }

    private static func sqliteExec(db: OpaquePointer, sql: String) throws {
        var errMsg: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &errMsg) != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? String(cString: sqlite3_errmsg(db))
            if let errMsg { sqlite3_free(errMsg) }
            throw CutfileError.queryFailed(msg)
        }
    }

    private static func sqliteStepDone(db: OpaquePointer, stmt: OpaquePointer) throws {
        if sqlite3_step(stmt) != SQLITE_DONE {
            throw CutfileError.queryFailed(String(cString: sqlite3_errmsg(db)))
        }
    }

    private static func sqliteTableExists(db: OpaquePointer, name: String) throws -> Bool {
        let stmt = try sqlitePrepare(
            db: db,
            sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1"
        )
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, name, -1, cliSQLiteTransient)
        return sqlite3_step(stmt) == SQLITE_ROW
    }

    private static func readRows(
        db: OpaquePointer,
        table: String,
        columns: [String],
        orderBy: String
    ) throws -> [[String: Any]] {
        let cols = columns.joined(separator: ", ")
        let stmt = try sqlitePrepare(db: db, sql: "SELECT \(cols) FROM \(table) ORDER BY \(orderBy)")
        defer { sqlite3_finalize(stmt) }
        var rows: [[String: Any]] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            var row: [String: Any] = [:]
            for (idx, col) in columns.enumerated() {
                let cIdx = Int32(idx)
                switch sqlite3_column_type(stmt, cIdx) {
                case SQLITE_NULL:
                    row[col] = NSNull()
                case SQLITE_INTEGER:
                    row[col] = NSNumber(value: sqlite3_column_int64(stmt, cIdx))
                case SQLITE_FLOAT:
                    row[col] = NSNumber(value: sqlite3_column_double(stmt, cIdx))
                case SQLITE_TEXT:
                    row[col] = sqlite3_column_text(stmt, cIdx).map { String(cString: $0) } ?? ""
                default:
                    row[col] = NSNull()
                }
            }
            rows.append(row)
        }
        return rows
    }

    private static func readBlobRows(db: OpaquePointer) throws -> [[String: Any]] {
        let stmt = try sqlitePrepare(
            db: db,
            sql: "SELECT sha256, mime, byte_length, data, created_at FROM blobs ORDER BY sha256 ASC"
        )
        defer { sqlite3_finalize(stmt) }
        var blobs: [[String: Any]] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            let sha = sqlite3_column_text(stmt, 0).map { String(cString: $0) } ?? ""
            let mime = sqlite3_column_text(stmt, 1).map { String(cString: $0) } ?? ""
            let byteLen = sqlite3_column_int64(stmt, 2)
            let count = Int(sqlite3_column_bytes(stmt, 3))
            let data: Data
            if count > 0, let ptr = sqlite3_column_blob(stmt, 3) {
                data = Data(bytes: ptr, count: count)
            } else {
                data = Data()
            }
            let createdAt = sqlite3_column_text(stmt, 4).map { String(cString: $0) } ?? ""
            blobs.append([
                "sha256": sha,
                "mime": mime,
                "byte_length": NSNumber(value: byteLen),
                "data_base64": data.base64EncodedString(),
                "created_at": createdAt,
            ])
        }
        return blobs
    }

    private static func insertRows(
        db: OpaquePointer,
        table: String,
        columns: [String],
        rows: [[String: Any]]
    ) throws {
        let cols = columns.joined(separator: ", ")
        let placeholders = Array(repeating: "?", count: columns.count).joined(separator: ", ")
        let stmt = try sqlitePrepare(db: db, sql: "INSERT INTO \(table) (\(cols)) VALUES (\(placeholders))")
        defer { sqlite3_finalize(stmt) }

        for row in rows {
            sqlite3_reset(stmt)
            sqlite3_clear_bindings(stmt)
            for (idx, col) in columns.enumerated() {
                let bIdx = Int32(idx + 1)
                guard let raw = row[col], !(raw is NSNull) else {
                    sqlite3_bind_null(stmt, bIdx)
                    continue
                }
                if let str = raw as? String {
                    sqlite3_bind_text(stmt, bIdx, str, -1, cliSQLiteTransient)
                } else if let num = raw as? NSNumber {
                    if CFGetTypeID(num) == CFBooleanGetTypeID() {
                        sqlite3_bind_int64(stmt, bIdx, num.boolValue ? 1 : 0)
                    } else if CFNumberIsFloatType(num as CFNumber) {
                        sqlite3_bind_double(stmt, bIdx, num.doubleValue)
                    } else {
                        sqlite3_bind_int64(stmt, bIdx, num.int64Value)
                    }
                } else if JSONSerialization.isValidJSONObject(raw),
                          let data = try? JSONSerialization.data(withJSONObject: raw, options: [.sortedKeys]),
                          let str = String(data: data, encoding: .utf8) {
                    sqlite3_bind_text(stmt, bIdx, str, -1, cliSQLiteTransient)
                } else {
                    sqlite3_bind_null(stmt, bIdx)
                }
            }
            try sqliteStepDone(db: db, stmt: stmt)
        }
    }

    private static func sqliteCheckForeignKeys(db: OpaquePointer) throws -> [String] {
        let stmt = try sqlitePrepare(db: db, sql: "PRAGMA foreign_key_check;")
        defer { sqlite3_finalize(stmt) }
        var errors: [String] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            let table = sqlite3_column_text(stmt, 0).map { String(cString: $0) } ?? "?"
            let rowid = sqlite3_column_type(stmt, 1) == SQLITE_NULL ? "null" : String(sqlite3_column_int64(stmt, 1))
            let parent = sqlite3_column_text(stmt, 2).map { String(cString: $0) } ?? "?"
            let fkid = sqlite3_column_type(stmt, 3) == SQLITE_NULL ? "null" : String(sqlite3_column_int64(stmt, 3))
            errors.append("\(table)[rowid=\(rowid)]->\(parent)(fk=\(fkid))")
        }
        return errors
    }
}
