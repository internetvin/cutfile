import CryptoKit
import Foundation
import SQLite3

private let cutfileRevisionsDDL = """
CREATE TABLE IF NOT EXISTS revisions (
  id             TEXT PRIMARY KEY,
  parent_id      TEXT REFERENCES revisions(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL,
  author         TEXT NOT NULL DEFAULT '',
  message        TEXT NOT NULL,
  snapshot_json  TEXT NOT NULL,
  meta           TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_revisions_created ON revisions(created_at);
"""

private let cutfileSchemaSQL = """
PRAGMA foreign_keys = ON;
PRAGMA application_id = 1129665585;
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS film (
    id              TEXT PRIMARY KEY,
    schema_version  TEXT NOT NULL DEFAULT 'cutfile/v1',
    root_sequence_id TEXT NOT NULL,
    width           INTEGER NOT NULL DEFAULT 1920,
    height          INTEGER NOT NULL DEFAULT 1080,
    fps_num         INTEGER NOT NULL DEFAULT 24000,
    fps_den         INTEGER NOT NULL DEFAULT 1001,
    color_space     TEXT NOT NULL DEFAULT 'rec709',
    sample_rate     INTEGER NOT NULL DEFAULT 48000,
    channels        INTEGER NOT NULL DEFAULT 2,
    target_lufs     REAL NOT NULL DEFAULT -14.0,
    meta            TEXT NOT NULL DEFAULT '{}',
    CHECK (fps_num > 0 AND fps_den > 0),
    CHECK (width > 0 AND height > 0),
    CHECK (sample_rate > 0 AND channels > 0)
);

CREATE TABLE IF NOT EXISTS blobs (
    sha256          TEXT PRIMARY KEY,
    mime            TEXT NOT NULL,
    byte_length     INTEGER NOT NULL,
    data            BLOB NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS assets (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL CHECK (kind IN ('video', 'audio', 'av', 'image', 'code', '3d', 'font', 'lut')),
    uri             TEXT,
    proxy_uri       TEXT,
    blob_sha256     TEXT REFERENCES blobs(sha256) ON DELETE SET NULL,
    sha256          TEXT,
    engine          TEXT,
    width           INTEGER,
    height          INTEGER,
    fps_num         INTEGER,
    fps_den         INTEGER,
    sample_rate     INTEGER,
    channels        INTEGER,
    color_space     TEXT,
    duration_num    INTEGER,
    duration_den    INTEGER,
    start_tc        TEXT,
    meta            TEXT NOT NULL DEFAULT '{}',
    CHECK (fps_den IS NULL OR fps_den > 0),
    CHECK (duration_den IS NULL OR duration_den > 0)
);

CREATE TABLE IF NOT EXISTS events (
    id              TEXT PRIMARY KEY,
    asset_id        TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL,
    label           TEXT NOT NULL,
    in_num          INTEGER NOT NULL,
    in_den          INTEGER NOT NULL,
    out_num         INTEGER NOT NULL,
    out_den         INTEGER NOT NULL,
    meta            TEXT NOT NULL DEFAULT '{}',
    CHECK (in_den > 0 AND out_den > 0)
);
CREATE INDEX IF NOT EXISTS idx_events_asset_time ON events(asset_id, in_num, in_den);
CREATE INDEX IF NOT EXISTS idx_events_asset_label ON events(asset_id, kind, label);

CREATE TABLE IF NOT EXISTS sequences (
    id              TEXT PRIMARY KEY,
    meta            TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS spans (
    id              TEXT PRIMARY KEY,
    active_take_id  TEXT NOT NULL,
    meta            TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS takes (
    id              TEXT NOT NULL,
    span_id         TEXT NOT NULL REFERENCES spans(id) ON DELETE CASCADE,
    duration_num    INTEGER NOT NULL,
    duration_den    INTEGER NOT NULL,
    meta            TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (span_id, id),
    CHECK (duration_num >= 0 AND duration_den > 0)
);

CREATE TABLE IF NOT EXISTS branch_points (
    id               TEXT PRIMARY KEY,
    active_branch_id TEXT NOT NULL,
    meta             TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS branches (
    id              TEXT NOT NULL,
    branch_point_id TEXT NOT NULL REFERENCES branch_points(id) ON DELETE CASCADE,
    sequence_id     TEXT NOT NULL REFERENCES sequences(id) ON DELETE RESTRICT,
    meta            TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (branch_point_id, id)
);

CREATE TABLE IF NOT EXISTS sequence_items (
    sequence_id     TEXT NOT NULL REFERENCES sequences(id) ON DELETE CASCADE,
    ord             INTEGER NOT NULL,
    item_kind       TEXT NOT NULL CHECK (item_kind IN ('span', 'branch_point')),
    item_id         TEXT NOT NULL,
    PRIMARY KEY (sequence_id, ord)
);
CREATE INDEX IF NOT EXISTS idx_sequence_items_lookup ON sequence_items(item_kind, item_id);

CREATE TABLE IF NOT EXISTS nodes (
    id              TEXT PRIMARY KEY,
    owner_kind      TEXT NOT NULL CHECK (owner_kind IN ('take', 'overlay', 'node')),
    span_id         TEXT,
    take_id         TEXT,
    overlay_id      TEXT,
    parent_node_id  TEXT REFERENCES nodes(id) ON DELETE CASCADE,
    ord             INTEGER NOT NULL DEFAULT 0,
    kind            TEXT NOT NULL CHECK (kind IN ('media', 'card', 'code', '3d', 'gen', 'op', 'choice')),
    layer           INTEGER NOT NULL DEFAULT 0,
    asset_id        TEXT REFERENCES assets(id) ON DELETE RESTRICT,
    in_num          INTEGER,
    in_den          INTEGER,
    out_num         INTEGER,
    out_den         INTEGER,
    rate_num        INTEGER NOT NULL DEFAULT 1,
    rate_den        INTEGER NOT NULL DEFAULT 1,
    op_name         TEXT,
    params          TEXT NOT NULL DEFAULT '{}',
    meta            TEXT NOT NULL DEFAULT '{}',
    CHECK (in_den IS NULL OR in_den > 0),
    CHECK (out_den IS NULL OR out_den > 0),
    CHECK (rate_num > 0 AND rate_den > 0)
);
CREATE INDEX IF NOT EXISTS idx_nodes_take ON nodes(span_id, take_id, ord) WHERE owner_kind = 'take';
CREATE INDEX IF NOT EXISTS idx_nodes_overlay ON nodes(overlay_id, ord) WHERE owner_kind = 'overlay';
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_node_id, ord) WHERE owner_kind = 'node';

CREATE TABLE IF NOT EXISTS overlays (
    id                      TEXT PRIMARY KEY,
    layer                   INTEGER NOT NULL DEFAULT 10,
    start_ref_span_id       TEXT NOT NULL REFERENCES spans(id) ON DELETE CASCADE,
    start_event_id          TEXT REFERENCES events(id) ON DELETE SET NULL,
    start_edge              TEXT NOT NULL DEFAULT 'start' CHECK (start_edge IN ('start', 'end')),
    start_offset_num        INTEGER NOT NULL DEFAULT 0,
    start_offset_den        INTEGER NOT NULL DEFAULT 1,
    start_fallback_num      INTEGER,
    start_fallback_den      INTEGER,
    duration_num            INTEGER,
    duration_den            INTEGER,
    end_ref_span_id         TEXT REFERENCES spans(id) ON DELETE CASCADE,
    end_event_id            TEXT REFERENCES events(id) ON DELETE SET NULL,
    end_edge                TEXT CHECK (end_edge IN ('start', 'end')),
    end_offset_num          INTEGER NOT NULL DEFAULT 0,
    end_offset_den          INTEGER NOT NULL DEFAULT 1,
    meta                    TEXT NOT NULL DEFAULT '{}',
    CHECK (start_offset_den > 0 AND end_offset_den > 0),
    CHECK (start_fallback_den IS NULL OR start_fallback_den > 0),
    CHECK (duration_den IS NULL OR duration_den > 0),
    CHECK (duration_num IS NOT NULL OR end_ref_span_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS locks (
    node_id         TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    input_hash      TEXT NOT NULL,
    blob_sha256     TEXT REFERENCES blobs(sha256) ON DELETE SET NULL,
    cached_uri      TEXT,
    sha256          TEXT NOT NULL,
    locked_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    meta            TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (node_id, input_hash)
);

\(cutfileRevisionsDDL)
"""

private struct SnapshotTableSpec {
    let name: String
    let columns: [String]
}

private let cutfileSnapshotTables: [SnapshotTableSpec] = [
    SnapshotTableSpec(
        name: "film",
        columns: [
            "id", "schema_version", "root_sequence_id",
            "width", "height", "fps_num", "fps_den", "color_space",
            "sample_rate", "channels", "target_lufs", "meta",
        ]
    ),
    SnapshotTableSpec(
        name: "assets",
        columns: [
            "id", "kind", "uri", "proxy_uri", "blob_sha256", "sha256", "engine",
            "width", "height", "fps_num", "fps_den", "sample_rate", "channels",
            "color_space", "duration_num", "duration_den", "start_tc", "meta",
        ]
    ),
    SnapshotTableSpec(
        name: "sequences",
        columns: ["id", "meta"]
    ),
    SnapshotTableSpec(
        name: "spans",
        columns: ["id", "active_take_id", "meta"]
    ),
    SnapshotTableSpec(
        name: "takes",
        columns: ["id", "span_id", "duration_num", "duration_den", "meta"]
    ),
    SnapshotTableSpec(
        name: "branch_points",
        columns: ["id", "active_branch_id", "meta"]
    ),
    SnapshotTableSpec(
        name: "branches",
        columns: ["id", "branch_point_id", "sequence_id", "meta"]
    ),
    SnapshotTableSpec(
        name: "sequence_items",
        columns: ["sequence_id", "ord", "item_kind", "item_id"]
    ),
    SnapshotTableSpec(
        name: "nodes",
        columns: [
            "id", "owner_kind", "span_id", "take_id", "overlay_id", "parent_node_id", "ord",
            "kind", "layer", "asset_id", "in_num", "in_den", "out_num", "out_den",
            "rate_num", "rate_den", "op_name", "params", "meta",
        ]
    ),
    SnapshotTableSpec(
        name: "overlays",
        columns: [
            "id", "layer",
            "start_ref_span_id", "start_event_id", "start_edge",
            "start_offset_num", "start_offset_den",
            "start_fallback_num", "start_fallback_den",
            "duration_num", "duration_den",
            "end_ref_span_id", "end_event_id", "end_edge",
            "end_offset_num", "end_offset_den",
            "meta",
        ]
    ),
    SnapshotTableSpec(
        name: "locks",
        columns: ["node_id", "input_hash", "blob_sha256", "cached_uri", "sha256", "locked_at", "meta"]
    ),
]

extension Cutfile {
    // MARK: - Creation & Opening

    /// Create a new `.cut` SQLite container initialized with the Cutfile v1 (`CUT1`) schema.
    public static func create(path: String, film: FilmConfig) throws -> Cutfile {
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE
        if sqlite3_open_v2(path, &handle, flags, nil) != SQLITE_OK || handle == nil {
            let msg = handle.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "unknown"
            sqlite3_close(handle)
            throw CutfileError.openFailed(msg)
        }
        let cutfile = Cutfile(db: handle!, path: path)
        do {
            try cutfile.exec(cutfileSchemaSQL)
            let stmt = try cutfile.prepare("""
                INSERT INTO film (
                    id, schema_version, root_sequence_id,
                    width, height, fps_num, fps_den, color_space,
                    sample_rate, channels, target_lufs, meta
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """)
            defer { sqlite3_finalize(stmt) }
            cutfile.bindText(stmt, 1, film.id)
            cutfile.bindText(stmt, 2, film.schemaVersion)
            cutfile.bindText(stmt, 3, film.rootSequenceID)
            sqlite3_bind_int64(stmt, 4, Int64(film.width))
            sqlite3_bind_int64(stmt, 5, Int64(film.height))
            sqlite3_bind_int64(stmt, 6, film.fps.num)
            sqlite3_bind_int64(stmt, 7, film.fps.den)
            cutfile.bindText(stmt, 8, film.colorSpace)
            sqlite3_bind_int64(stmt, 9, Int64(film.sampleRate))
            sqlite3_bind_int64(stmt, 10, Int64(film.channels))
            sqlite3_bind_double(stmt, 11, film.targetLufs)
            cutfile.bindText(stmt, 12, film.metaJSON)
            try cutfile.stepDone(stmt)

            let seqStmt = try cutfile.prepare("INSERT OR IGNORE INTO sequences (id, meta) VALUES (?, '{}')")
            defer { sqlite3_finalize(seqStmt) }
            cutfile.bindText(seqStmt, 1, film.rootSequenceID)
            try cutfile.stepDone(seqStmt)

            return cutfile
        } catch {
            cutfile.close()
            throw error
        }
    }

    /// Create an in-memory `.cut` container (`:memory:`).
    public static func createInMemory(film: FilmConfig) throws -> Cutfile {
        try create(path: ":memory:", film: film)
    }

    /// Open an existing `.cut` container in read-write (default) or read-only mode.
    public static func open(path: String, readOnly: Bool = false) throws -> Cutfile {
        var handle: OpaquePointer?
        let flags = readOnly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE
        if sqlite3_open_v2(path, &handle, flags, nil) != SQLITE_OK || handle == nil {
            let msg = handle.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "unknown"
            sqlite3_close(handle)
            throw CutfileError.openFailed(msg)
        }
        let cutfile = Cutfile(db: handle!, path: path)
        do {
            try cutfile.exec("PRAGMA foreign_keys = ON;")
            try cutfile.validateHeader()
            if !readOnly {
                try cutfile.exec(cutfileRevisionsDDL)
            }
            return cutfile
        } catch {
            cutfile.close()
            throw error
        }
    }

    // MARK: - Transactions

    /// Execute `body` inside an atomic SQLite transaction (using SAVEPOINT when nested).
    public func inTransaction<T>(_ body: () throws -> T) throws -> T {
        if transactionDepth == 0 {
            try exec("BEGIN IMMEDIATE;")
            transactionDepth += 1
            defer { transactionDepth -= 1 }
            do {
                let result = try body()
                try exec("COMMIT;")
                return result
            } catch {
                try? exec("ROLLBACK;")
                throw error
            }
        } else {
            let spName = "cutfile_sp_\(transactionDepth)"
            try exec("SAVEPOINT \(spName);")
            transactionDepth += 1
            defer { transactionDepth -= 1 }
            do {
                let result = try body()
                try exec("RELEASE SAVEPOINT \(spName);")
                return result
            } catch {
                try? exec("ROLLBACK TO SAVEPOINT \(spName);")
                try? exec("RELEASE SAVEPOINT \(spName);")
                throw error
            }
        }
    }

    // MARK: - Film Config

    public func updateFilmConfig(_ film: FilmConfig) throws {
        try inTransaction {
            let existingStmt = try prepare("SELECT rowid FROM film LIMIT 1")
            let existingRowID: Int64?
            if sqlite3_step(existingStmt) == SQLITE_ROW {
                existingRowID = sqlite3_column_int64(existingStmt, 0)
            } else {
                existingRowID = nil
            }
            sqlite3_finalize(existingStmt)

            if let rowID = existingRowID {
                let stmt = try prepare("""
                    UPDATE film SET
                        id = ?,
                        schema_version = ?,
                        root_sequence_id = ?,
                        width = ?,
                        height = ?,
                        fps_num = ?,
                        fps_den = ?,
                        color_space = ?,
                        sample_rate = ?,
                        channels = ?,
                        target_lufs = ?,
                        meta = ?
                    WHERE rowid = ?
                """)
                defer { sqlite3_finalize(stmt) }
                bindText(stmt, 1, film.id)
                bindText(stmt, 2, film.schemaVersion)
                bindText(stmt, 3, film.rootSequenceID)
                sqlite3_bind_int64(stmt, 4, Int64(film.width))
                sqlite3_bind_int64(stmt, 5, Int64(film.height))
                sqlite3_bind_int64(stmt, 6, film.fps.num)
                sqlite3_bind_int64(stmt, 7, film.fps.den)
                bindText(stmt, 8, film.colorSpace)
                sqlite3_bind_int64(stmt, 9, Int64(film.sampleRate))
                sqlite3_bind_int64(stmt, 10, Int64(film.channels))
                sqlite3_bind_double(stmt, 11, film.targetLufs)
                bindText(stmt, 12, film.metaJSON)
                sqlite3_bind_int64(stmt, 13, rowID)
                try stepDone(stmt)
            } else {
                let stmt = try prepare("""
                    INSERT INTO film (
                        id, schema_version, root_sequence_id,
                        width, height, fps_num, fps_den, color_space,
                        sample_rate, channels, target_lufs, meta
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """)
                defer { sqlite3_finalize(stmt) }
                bindText(stmt, 1, film.id)
                bindText(stmt, 2, film.schemaVersion)
                bindText(stmt, 3, film.rootSequenceID)
                sqlite3_bind_int64(stmt, 4, Int64(film.width))
                sqlite3_bind_int64(stmt, 5, Int64(film.height))
                sqlite3_bind_int64(stmt, 6, film.fps.num)
                sqlite3_bind_int64(stmt, 7, film.fps.den)
                bindText(stmt, 8, film.colorSpace)
                sqlite3_bind_int64(stmt, 9, Int64(film.sampleRate))
                sqlite3_bind_int64(stmt, 10, Int64(film.channels))
                sqlite3_bind_double(stmt, 11, film.targetLufs)
                bindText(stmt, 12, film.metaJSON)
                try stepDone(stmt)
            }

            let seqStmt = try prepare("INSERT OR IGNORE INTO sequences (id, meta) VALUES (?, '{}')")
            defer { sqlite3_finalize(seqStmt) }
            bindText(seqStmt, 1, film.rootSequenceID)
            try stepDone(seqStmt)
        }
    }

    // MARK: - Blobs

    public func putBlob(_ data: Data, mime: String) throws -> String {
        let digest = SHA256.hash(data: data)
        let hex = digest.map { String(format: "%02x", $0) }.joined()

        let stmt = try prepare("""
            INSERT OR IGNORE INTO blobs (sha256, mime, byte_length, data)
            VALUES (?, ?, ?, ?)
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, hex)
        bindText(stmt, 2, mime)
        sqlite3_bind_int64(stmt, 3, Int64(data.count))
        if data.isEmpty {
            sqlite3_bind_zeroblob(stmt, 4, 0)
        } else {
            _ = data.withUnsafeBytes { rawBuf in
                sqlite3_bind_blob(stmt, 4, rawBuf.baseAddress, Int32(data.count), sqliteTransient)
            }
        }
        try stepDone(stmt)
        return hex
    }

    public func getBlob(sha256: String) throws -> BlobRecord? {
        let stmt = try prepare("""
            SELECT sha256, mime, byte_length, data, created_at
            FROM blobs WHERE sha256 = ?
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, sha256)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        let byteLen = Int(sqlite3_column_int64(stmt, 2))
        let blobBytesCount = Int(sqlite3_column_bytes(stmt, 3))
        let blobData: Data
        if blobBytesCount > 0, let ptr = sqlite3_column_blob(stmt, 3) {
            blobData = Data(bytes: ptr, count: blobBytesCount)
        } else {
            blobData = Data()
        }
        return BlobRecord(
            sha256: textCol(stmt, 0) ?? "",
            mime: textCol(stmt, 1) ?? "",
            byteLength: byteLen,
            data: blobData,
            createdAt: textCol(stmt, 4) ?? ""
        )
    }

    // MARK: - Assets

    public func putAsset(_ asset: AssetRecord) throws {
        let stmt = try prepare("""
            INSERT INTO assets (
                id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
                width, height, fps_num, fps_den, sample_rate, channels,
                color_space, duration_num, duration_den, start_tc, meta
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind,
                uri = excluded.uri,
                proxy_uri = excluded.proxy_uri,
                blob_sha256 = excluded.blob_sha256,
                sha256 = excluded.sha256,
                engine = excluded.engine,
                width = excluded.width,
                height = excluded.height,
                fps_num = excluded.fps_num,
                fps_den = excluded.fps_den,
                sample_rate = excluded.sample_rate,
                channels = excluded.channels,
                color_space = excluded.color_space,
                duration_num = excluded.duration_num,
                duration_den = excluded.duration_den,
                start_tc = excluded.start_tc,
                meta = excluded.meta
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, asset.id)
        bindText(stmt, 2, asset.kind)
        bindOptionalText(stmt, 3, asset.uri)
        bindOptionalText(stmt, 4, asset.proxyURI)
        bindOptionalText(stmt, 5, asset.blobSHA256)
        bindOptionalText(stmt, 6, asset.sha256)
        bindOptionalText(stmt, 7, asset.engine)
        bindOptionalInt(stmt, 8, asset.width)
        bindOptionalInt(stmt, 9, asset.height)
        bindOptionalInt64(stmt, 10, asset.fps?.num)
        bindOptionalInt64(stmt, 11, asset.fps?.den)
        bindOptionalInt(stmt, 12, asset.sampleRate)
        bindOptionalInt(stmt, 13, asset.channels)
        bindOptionalText(stmt, 14, asset.colorSpace)
        bindOptionalInt64(stmt, 15, asset.duration?.num)
        bindOptionalInt64(stmt, 16, asset.duration?.den)
        bindOptionalText(stmt, 17, asset.startTC)
        bindText(stmt, 18, asset.metaJSON)
        try stepDone(stmt)
    }

    private func readAssetRow(_ stmt: OpaquePointer) -> AssetRecord {
        let fps: RationalTime? = {
            if let n = int64Col(stmt, 9), let d = int64Col(stmt, 10) { return RationalTime(n, d) }
            return nil
        }()
        let duration: RationalTime? = {
            if let n = int64Col(stmt, 14), let d = int64Col(stmt, 15) { return RationalTime(n, d) }
            return nil
        }()
        return AssetRecord(
            id: textCol(stmt, 0) ?? "",
            kind: textCol(stmt, 1) ?? "",
            uri: textCol(stmt, 2),
            proxyURI: textCol(stmt, 3),
            blobSHA256: textCol(stmt, 4),
            sha256: textCol(stmt, 5),
            engine: textCol(stmt, 6),
            width: intCol(stmt, 7),
            height: intCol(stmt, 8),
            fps: fps,
            sampleRate: intCol(stmt, 11),
            channels: intCol(stmt, 12),
            colorSpace: textCol(stmt, 13),
            duration: duration,
            startTC: textCol(stmt, 16),
            metaJSON: textCol(stmt, 17) ?? "{}"
        )
    }

    public func getAsset(id: String) throws -> AssetRecord? {
        let stmt = try prepare("""
            SELECT id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
                   width, height, fps_num, fps_den, sample_rate, channels,
                   color_space, duration_num, duration_den, start_tc, meta
            FROM assets WHERE id = ?
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return readAssetRow(stmt)
    }

    public func listAssets(kind: String? = nil) throws -> [AssetRecord] {
        let sql: String
        if kind != nil {
            sql = """
                SELECT id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
                       width, height, fps_num, fps_den, sample_rate, channels,
                       color_space, duration_num, duration_den, start_tc, meta
                FROM assets WHERE kind = ? ORDER BY id ASC
            """
        } else {
            sql = """
                SELECT id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
                       width, height, fps_num, fps_den, sample_rate, channels,
                       color_space, duration_num, duration_den, start_tc, meta
                FROM assets ORDER BY id ASC
            """
        }
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        if let kind {
            bindText(stmt, 1, kind)
        }
        var results: [AssetRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            results.append(readAssetRow(stmt))
        }
        return results
    }

    public func deleteAsset(id: String) throws {
        let stmt = try prepare("DELETE FROM assets WHERE id = ?")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        try stepDone(stmt)
    }

    // MARK: - Events

    public func putEvent(_ event: EventRecord) throws {
        let stmt = try prepare("""
            INSERT INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                asset_id = excluded.asset_id,
                kind = excluded.kind,
                label = excluded.label,
                in_num = excluded.in_num,
                in_den = excluded.in_den,
                out_num = excluded.out_num,
                out_den = excluded.out_den,
                meta = excluded.meta
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, event.id)
        bindText(stmt, 2, event.assetID)
        bindText(stmt, 3, event.kind)
        bindText(stmt, 4, event.label)
        sqlite3_bind_int64(stmt, 5, event.inTime.num)
        sqlite3_bind_int64(stmt, 6, event.inTime.den)
        sqlite3_bind_int64(stmt, 7, event.outTime.num)
        sqlite3_bind_int64(stmt, 8, event.outTime.den)
        bindText(stmt, 9, event.metaJSON)
        try stepDone(stmt)
    }

    public func listEvents(assetID: String? = nil, kind: String? = nil) throws -> [EventRecord] {
        var clauses: [String] = []
        var bindings: [String] = []
        if let assetID {
            clauses.append("asset_id = ?")
            bindings.append(assetID)
        }
        if let kind {
            clauses.append("kind = ?")
            bindings.append(kind)
        }
        let whereSQL = clauses.isEmpty ? "" : "WHERE " + clauses.joined(separator: " AND ")
        let stmt = try prepare("""
            SELECT id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta
            FROM events
            \(whereSQL)
            ORDER BY CAST(in_num AS REAL) / CAST(in_den AS REAL) ASC, id ASC
        """)
        defer { sqlite3_finalize(stmt) }
        for (idx, val) in bindings.enumerated() {
            bindText(stmt, Int32(idx + 1), val)
        }
        var results: [EventRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            results.append(EventRecord(
                id: textCol(stmt, 0)!,
                assetID: textCol(stmt, 1)!,
                kind: textCol(stmt, 2)!,
                label: textCol(stmt, 3)!,
                inTime: RationalTime(sqlite3_column_int64(stmt, 4), sqlite3_column_int64(stmt, 5)),
                outTime: RationalTime(sqlite3_column_int64(stmt, 6), sqlite3_column_int64(stmt, 7)),
                metaJSON: textCol(stmt, 8) ?? "{}"
            ))
        }
        return results
    }

    // MARK: - Sequences & Sequence Items

    public func putSequence(id: String, metaJSON: String = "{}") throws {
        let stmt = try prepare("""
            INSERT INTO sequences (id, meta) VALUES (?, ?)
            ON CONFLICT(id) DO UPDATE SET meta = excluded.meta
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        bindText(stmt, 2, metaJSON)
        try stepDone(stmt)
    }

    public func listSequenceItems(sequenceID: String) throws -> [SequenceItemRecord] {
        let stmt = try prepare("""
            SELECT sequence_id, ord, item_kind, item_id
            FROM sequence_items WHERE sequence_id = ? ORDER BY ord ASC
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, sequenceID)
        var items: [SequenceItemRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            items.append(SequenceItemRecord(
                sequenceID: textCol(stmt, 0)!,
                ord: Int(sqlite3_column_int64(stmt, 1)),
                itemKind: textCol(stmt, 2)!,
                itemID: textCol(stmt, 3)!
            ))
        }
        return items
    }

    public func replaceSequenceItems(sequenceID: String, items: [(kind: String, id: String)]) throws {
        try inTransaction {
            let delStmt = try prepare("DELETE FROM sequence_items WHERE sequence_id = ?")
            defer { sqlite3_finalize(delStmt) }
            bindText(delStmt, 1, sequenceID)
            try stepDone(delStmt)

            let insStmt = try prepare("""
                INSERT INTO sequence_items (sequence_id, ord, item_kind, item_id)
                VALUES (?, ?, ?, ?)
            """)
            defer { sqlite3_finalize(insStmt) }
            for (idx, item) in items.enumerated() {
                sqlite3_reset(insStmt)
                sqlite3_clear_bindings(insStmt)
                bindText(insStmt, 1, sequenceID)
                sqlite3_bind_int64(insStmt, 2, Int64(idx))
                bindText(insStmt, 3, item.kind)
                bindText(insStmt, 4, item.id)
                try stepDone(insStmt)
            }
        }
    }

    public func appendSequenceItem(
        sequenceID: String,
        itemKind: String,
        itemID: String,
        ord: Int? = nil
    ) throws {
        let nextOrd: Int
        if let ord {
            nextOrd = ord
        } else {
            let maxStmt = try prepare("""
                SELECT COALESCE(MAX(ord), -1) + 1 FROM sequence_items WHERE sequence_id = ?
            """)
            defer { sqlite3_finalize(maxStmt) }
            bindText(maxStmt, 1, sequenceID)
            guard sqlite3_step(maxStmt) == SQLITE_ROW else {
                throw CutfileError.queryFailed("Failed to compute next sequence item ord")
            }
            nextOrd = Int(sqlite3_column_int64(maxStmt, 0))
        }

        let stmt = try prepare("""
            INSERT INTO sequence_items (sequence_id, ord, item_kind, item_id)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(sequence_id, ord) DO UPDATE SET
                item_kind = excluded.item_kind,
                item_id = excluded.item_id
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, sequenceID)
        sqlite3_bind_int64(stmt, 2, Int64(nextOrd))
        bindText(stmt, 3, itemKind)
        bindText(stmt, 4, itemID)
        try stepDone(stmt)
    }

    // MARK: - Spans & Takes

    public func putSpan(id: String, activeTakeID: String, metaJSON: String = "{}") throws {
        let stmt = try prepare("""
            INSERT INTO spans (id, active_take_id, meta) VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                active_take_id = excluded.active_take_id,
                meta = excluded.meta
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        bindText(stmt, 2, activeTakeID)
        bindText(stmt, 3, metaJSON)
        try stepDone(stmt)
    }

    public func listSpans() throws -> [SpanRecord] {
        let stmt = try prepare("SELECT id, active_take_id, meta FROM spans ORDER BY rowid ASC")
        defer { sqlite3_finalize(stmt) }
        var spans: [SpanRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            spans.append(SpanRecord(
                id: textCol(stmt, 0)!,
                activeTakeID: textCol(stmt, 1)!,
                metaJSON: textCol(stmt, 2) ?? "{}"
            ))
        }
        return spans
    }

    public func setActiveTake(spanID: String, takeID: String) throws {
        let checkStmt = try prepare("SELECT 1 FROM takes WHERE span_id = ? AND id = ? LIMIT 1")
        defer { sqlite3_finalize(checkStmt) }
        bindText(checkStmt, 1, spanID)
        bindText(checkStmt, 2, takeID)
        guard sqlite3_step(checkStmt) == SQLITE_ROW else {
            throw CutfileError.queryFailed("Take '\(takeID)' does not exist on span '\(spanID)'")
        }
        let stmt = try prepare("UPDATE spans SET active_take_id = ? WHERE id = ?")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, takeID)
        bindText(stmt, 2, spanID)
        try stepDone(stmt)
    }

    public func putTake(
        spanID: String,
        takeID: String,
        duration: RationalTime,
        nodes: [NodeInputSpec],
        metaJSON: String = "{}"
    ) throws {
        try inTransaction {
            let takeStmt = try prepare("""
                INSERT INTO takes (id, span_id, duration_num, duration_den, meta)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(span_id, id) DO UPDATE SET
                    duration_num = excluded.duration_num,
                    duration_den = excluded.duration_den,
                    meta = excluded.meta
            """)
            defer { sqlite3_finalize(takeStmt) }
            bindText(takeStmt, 1, takeID)
            bindText(takeStmt, 2, spanID)
            sqlite3_bind_int64(takeStmt, 3, duration.num)
            sqlite3_bind_int64(takeStmt, 4, duration.den)
            bindText(takeStmt, 5, metaJSON)
            try stepDone(takeStmt)

            let delStmt = try prepare("DELETE FROM nodes WHERE owner_kind = 'take' AND span_id = ? AND take_id = ?")
            defer { sqlite3_finalize(delStmt) }
            bindText(delStmt, 1, spanID)
            bindText(delStmt, 2, takeID)
            try stepDone(delStmt)

            for (idx, node) in nodes.enumerated() {
                try insertNodeTree(
                    ownerKind: "take",
                    spanID: spanID,
                    takeID: takeID,
                    overlayID: nil,
                    parentNodeID: nil,
                    ord: idx,
                    node: node
                )
            }
        }
    }

    public func listTakes(spanID: String) throws -> [TakeRecord] {
        let stmt = try prepare("""
            SELECT id, span_id, duration_num, duration_den, meta
            FROM takes WHERE span_id = ? ORDER BY rowid ASC
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, spanID)
        var takes: [TakeRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            takes.append(TakeRecord(
                id: textCol(stmt, 0)!,
                spanID: textCol(stmt, 1)!,
                duration: RationalTime(sqlite3_column_int64(stmt, 2), sqlite3_column_int64(stmt, 3)),
                metaJSON: textCol(stmt, 4) ?? "{}"
            ))
        }
        return takes
    }

    public func loadTakeNodesRaw(spanID: String, takeID: String) throws -> [NodeInputSpec] {
        let stmt = try prepare("""
            SELECT id, kind, layer, asset_id, in_num, in_den, out_num, out_den,
                   rate_num, rate_den, op_name, params, meta
            FROM nodes
            WHERE owner_kind = 'take' AND span_id = ? AND take_id = ?
            ORDER BY ord ASC
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, spanID)
        bindText(stmt, 2, takeID)
        return try readNodeSpecsRecursively(from: stmt)
    }

    private func loadChildNodeSpecsRaw(parentNodeID: String) throws -> [NodeInputSpec] {
        let stmt = try prepare("""
            SELECT id, kind, layer, asset_id, in_num, in_den, out_num, out_den,
                   rate_num, rate_den, op_name, params, meta
            FROM nodes
            WHERE owner_kind = 'node' AND parent_node_id = ?
            ORDER BY ord ASC
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, parentNodeID)
        return try readNodeSpecsRecursively(from: stmt)
    }

    private func readNodeSpecsRecursively(from stmt: OpaquePointer) throws -> [NodeInputSpec] {
        struct FlatNode {
            let id: String
            let kind: String
            let layer: Int
            let assetID: String?
            let inTime: RationalTime?
            let outTime: RationalTime?
            let rate: RationalTime
            let opName: String?
            let paramsJSON: String
            let metaJSON: String
        }
        var rows: [FlatNode] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            let inTime: RationalTime? = {
                if let n = int64Col(stmt, 4), let d = int64Col(stmt, 5) { return RationalTime(n, d) }
                return nil
            }()
            let outTime: RationalTime? = {
                if let n = int64Col(stmt, 6), let d = int64Col(stmt, 7) { return RationalTime(n, d) }
                return nil
            }()
            rows.append(FlatNode(
                id: textCol(stmt, 0)!,
                kind: textCol(stmt, 1)!,
                layer: Int(sqlite3_column_int64(stmt, 2)),
                assetID: textCol(stmt, 3),
                inTime: inTime,
                outTime: outTime,
                rate: RationalTime(sqlite3_column_int64(stmt, 8), sqlite3_column_int64(stmt, 9)),
                opName: textCol(stmt, 10),
                paramsJSON: textCol(stmt, 11) ?? "{}",
                metaJSON: textCol(stmt, 12) ?? "{}"
            ))
        }
        return try rows.map { row in
            let children = try loadChildNodeSpecsRaw(parentNodeID: row.id)
            return NodeInputSpec(
                id: row.id,
                kind: row.kind,
                layer: row.layer,
                assetID: row.assetID,
                inTime: row.inTime,
                outTime: row.outTime,
                rate: row.rate,
                opName: row.opName,
                paramsJSON: row.paramsJSON,
                inputs: children,
                metaJSON: row.metaJSON
            )
        }
    }

    private func insertNodeTree(
        ownerKind: String,
        spanID: String?,
        takeID: String?,
        overlayID: String?,
        parentNodeID: String?,
        ord: Int,
        node: NodeInputSpec
    ) throws {
        let stmt = try prepare("""
            INSERT INTO nodes (
                id, owner_kind, span_id, take_id, overlay_id, parent_node_id, ord,
                kind, layer, asset_id, in_num, in_den, out_num, out_den,
                rate_num, rate_den, op_name, params, meta
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, node.id)
        bindText(stmt, 2, ownerKind)
        bindOptionalText(stmt, 3, spanID)
        bindOptionalText(stmt, 4, takeID)
        bindOptionalText(stmt, 5, overlayID)
        bindOptionalText(stmt, 6, parentNodeID)
        sqlite3_bind_int64(stmt, 7, Int64(ord))
        bindText(stmt, 8, node.kind)
        sqlite3_bind_int64(stmt, 9, Int64(node.layer))
        bindOptionalText(stmt, 10, node.assetID)
        bindOptionalInt64(stmt, 11, node.inTime?.num)
        bindOptionalInt64(stmt, 12, node.inTime?.den)
        bindOptionalInt64(stmt, 13, node.outTime?.num)
        bindOptionalInt64(stmt, 14, node.outTime?.den)
        sqlite3_bind_int64(stmt, 15, node.rate.num)
        sqlite3_bind_int64(stmt, 16, node.rate.den)
        bindOptionalText(stmt, 17, node.opName)
        bindText(stmt, 18, node.paramsJSON)
        bindText(stmt, 19, node.metaJSON)
        try stepDone(stmt)

        for (idx, child) in node.inputs.enumerated() {
            try insertNodeTree(
                ownerKind: "node",
                spanID: nil,
                takeID: nil,
                overlayID: nil,
                parentNodeID: node.id,
                ord: idx,
                node: child
            )
        }
    }

    // MARK: - Branch Points & Branches

    public func putBranchPoint(id: String, activeBranchID: String, metaJSON: String = "{}") throws {
        let stmt = try prepare("""
            INSERT INTO branch_points (id, active_branch_id, meta) VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                active_branch_id = excluded.active_branch_id,
                meta = excluded.meta
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        bindText(stmt, 2, activeBranchID)
        bindText(stmt, 3, metaJSON)
        try stepDone(stmt)
    }

    public func putBranch(
        branchPointID: String,
        branchID: String,
        sequenceID: String,
        metaJSON: String = "{}"
    ) throws {
        try inTransaction {
            let seqStmt = try prepare("INSERT OR IGNORE INTO sequences (id, meta) VALUES (?, '{}')")
            defer { sqlite3_finalize(seqStmt) }
            bindText(seqStmt, 1, sequenceID)
            try stepDone(seqStmt)

            let stmt = try prepare("""
                INSERT INTO branches (id, branch_point_id, sequence_id, meta)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(branch_point_id, id) DO UPDATE SET
                    sequence_id = excluded.sequence_id,
                    meta = excluded.meta
            """)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, branchID)
            bindText(stmt, 2, branchPointID)
            bindText(stmt, 3, sequenceID)
            bindText(stmt, 4, metaJSON)
            try stepDone(stmt)
        }
    }

    public func setActiveBranch(branchPointID: String, branchID: String) throws {
        let checkStmt = try prepare("SELECT 1 FROM branches WHERE branch_point_id = ? AND id = ? LIMIT 1")
        defer { sqlite3_finalize(checkStmt) }
        bindText(checkStmt, 1, branchPointID)
        bindText(checkStmt, 2, branchID)
        guard sqlite3_step(checkStmt) == SQLITE_ROW else {
            throw CutfileError.queryFailed("Branch '\(branchID)' does not exist on branch_point '\(branchPointID)'")
        }
        let stmt = try prepare("UPDATE branch_points SET active_branch_id = ? WHERE id = ?")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, branchID)
        bindText(stmt, 2, branchPointID)
        try stepDone(stmt)
    }

    public func listBranchPoints() throws -> [BranchPointRecord] {
        let stmt = try prepare("SELECT id, active_branch_id, meta FROM branch_points ORDER BY rowid ASC")
        defer { sqlite3_finalize(stmt) }
        var out: [BranchPointRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            out.append(BranchPointRecord(
                id: textCol(stmt, 0)!,
                activeBranchID: textCol(stmt, 1)!,
                metaJSON: textCol(stmt, 2) ?? "{}"
            ))
        }
        return out
    }

    public func listBranches(branchPointID: String) throws -> [BranchRecord] {
        let stmt = try prepare("""
            SELECT id, branch_point_id, sequence_id, meta
            FROM branches WHERE branch_point_id = ? ORDER BY id ASC
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, branchPointID)
        var out: [BranchRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            out.append(BranchRecord(
                id: textCol(stmt, 0)!,
                branchPointID: textCol(stmt, 1)!,
                sequenceID: textCol(stmt, 2)!,
                metaJSON: textCol(stmt, 3) ?? "{}"
            ))
        }
        return out
    }

    // MARK: - Overlays

    public func putOverlay(_ overlay: OverlayInputSpec) throws {
        try inTransaction {
            let stmt = try prepare("""
                INSERT INTO overlays (
                    id, layer,
                    start_ref_span_id, start_event_id, start_edge,
                    start_offset_num, start_offset_den,
                    start_fallback_num, start_fallback_den,
                    duration_num, duration_den,
                    end_ref_span_id, end_event_id, end_edge,
                    end_offset_num, end_offset_den,
                    meta
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    layer = excluded.layer,
                    start_ref_span_id = excluded.start_ref_span_id,
                    start_event_id = excluded.start_event_id,
                    start_edge = excluded.start_edge,
                    start_offset_num = excluded.start_offset_num,
                    start_offset_den = excluded.start_offset_den,
                    start_fallback_num = excluded.start_fallback_num,
                    start_fallback_den = excluded.start_fallback_den,
                    duration_num = excluded.duration_num,
                    duration_den = excluded.duration_den,
                    end_ref_span_id = excluded.end_ref_span_id,
                    end_event_id = excluded.end_event_id,
                    end_edge = excluded.end_edge,
                    end_offset_num = excluded.end_offset_num,
                    end_offset_den = excluded.end_offset_den,
                    meta = excluded.meta
            """)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, overlay.id)
            sqlite3_bind_int64(stmt, 2, Int64(overlay.layer))
            bindText(stmt, 3, overlay.startRefSpanID)
            bindOptionalText(stmt, 4, overlay.startEventID)
            bindText(stmt, 5, overlay.startEdge)
            sqlite3_bind_int64(stmt, 6, overlay.startOffset.num)
            sqlite3_bind_int64(stmt, 7, overlay.startOffset.den)
            bindOptionalInt64(stmt, 8, overlay.startFallbackOffset?.num)
            bindOptionalInt64(stmt, 9, overlay.startFallbackOffset?.den)
            bindOptionalInt64(stmt, 10, overlay.duration?.num)
            bindOptionalInt64(stmt, 11, overlay.duration?.den)
            bindOptionalText(stmt, 12, overlay.endRefSpanID)
            bindOptionalText(stmt, 13, overlay.endEventID)
            bindOptionalText(stmt, 14, overlay.endEdge)
            sqlite3_bind_int64(stmt, 15, overlay.endOffset.num)
            sqlite3_bind_int64(stmt, 16, overlay.endOffset.den)
            bindText(stmt, 17, overlay.metaJSON)
            try stepDone(stmt)

            let delStmt = try prepare("DELETE FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ?")
            defer { sqlite3_finalize(delStmt) }
            bindText(delStmt, 1, overlay.id)
            try stepDone(delStmt)

            try insertNodeTree(
                ownerKind: "overlay",
                spanID: nil,
                takeID: nil,
                overlayID: overlay.id,
                parentNodeID: nil,
                ord: 0,
                node: overlay.node
            )
        }
    }

    public func listOverlayIDs() throws -> [String] {
        let stmt = try prepare("SELECT id FROM overlays ORDER BY layer ASC, id ASC")
        defer { sqlite3_finalize(stmt) }
        var ids: [String] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let id = textCol(stmt, 0) {
                ids.append(id)
            }
        }
        return ids
    }

    public func deleteOverlay(id: String) throws {
        try inTransaction {
            let delNodes = try prepare("DELETE FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ?")
            defer { sqlite3_finalize(delNodes) }
            bindText(delNodes, 1, id)
            try stepDone(delNodes)

            let delOv = try prepare("DELETE FROM overlays WHERE id = ?")
            defer { sqlite3_finalize(delOv) }
            bindText(delOv, 1, id)
            try stepDone(delOv)
        }
    }

    // MARK: - Timeline Graph Reset

    /// Clears `overlays`, `nodes`, `sequence_items`, `takes`, `spans`, `branches`, `branch_points`,
    /// and non-root `sequences` inside a transaction while preserving `blobs`, `assets`, `events`,
    /// `revisions`, `film`, and the root sequence.
    public func clearTimelineGraph() throws {
        try inTransaction {
            let film = try readFilmConfig()
            try exec("DELETE FROM overlays;")
            try exec("DELETE FROM nodes;")
            try exec("DELETE FROM sequence_items;")
            try exec("DELETE FROM takes;")
            try exec("DELETE FROM spans;")
            try exec("DELETE FROM branches;")
            try exec("DELETE FROM branch_points;")

            let delSeq = try prepare("DELETE FROM sequences WHERE id != ?")
            defer { sqlite3_finalize(delSeq) }
            bindText(delSeq, 1, film.rootSequenceID)
            try stepDone(delSeq)
        }
    }

    // MARK: - Locks

    public func putLock(_ lock: LockRecord) throws {
        if lock.locked_at.isEmpty {
            let stmt = try prepare("""
                INSERT INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, meta)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(node_id, input_hash) DO UPDATE SET
                    blob_sha256 = excluded.blob_sha256,
                    cached_uri = excluded.cached_uri,
                    sha256 = excluded.sha256,
                    locked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                    meta = excluded.meta
            """)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, lock.node_id)
            bindText(stmt, 2, lock.input_hash)
            bindOptionalText(stmt, 3, lock.blob_sha256)
            bindOptionalText(stmt, 4, lock.cached_uri)
            bindText(stmt, 5, lock.sha256)
            bindText(stmt, 6, lock.metaJSON)
            try stepDone(stmt)
        } else {
            let stmt = try prepare("""
                INSERT INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(node_id, input_hash) DO UPDATE SET
                    blob_sha256 = excluded.blob_sha256,
                    cached_uri = excluded.cached_uri,
                    sha256 = excluded.sha256,
                    locked_at = excluded.locked_at,
                    meta = excluded.meta
            """)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, lock.node_id)
            bindText(stmt, 2, lock.input_hash)
            bindOptionalText(stmt, 3, lock.blob_sha256)
            bindOptionalText(stmt, 4, lock.cached_uri)
            bindText(stmt, 5, lock.sha256)
            bindText(stmt, 6, lock.locked_at)
            bindText(stmt, 7, lock.metaJSON)
            try stepDone(stmt)
        }
    }

    public func clearLocks(nodeID: String? = nil) throws {
        if let nodeID {
            let stmt = try prepare("DELETE FROM locks WHERE node_id = ?")
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, nodeID)
            try stepDone(stmt)
        } else {
            try exec("DELETE FROM locks;")
        }
    }

    // MARK: - Revisions (Snapshot Parity with ts/store.ts)

    public func commitRevision(
        message: String,
        author: String = "cutwith-ios",
        metaJSON: String = "{}"
    ) throws -> RevisionSummary {
        var snapshot: [String: [[String: Any]]] = [:]
        for table in cutfileSnapshotTables {
            let cols = table.columns.joined(separator: ", ")
            let stmt = try prepare("SELECT \(cols) FROM \(table.name) ORDER BY rowid ASC")
            defer { sqlite3_finalize(stmt) }
            var rows: [[String: Any]] = []
            while sqlite3_step(stmt) == SQLITE_ROW {
                var rowDict: [String: Any] = [:]
                for (i, colName) in table.columns.enumerated() {
                    let colIdx = Int32(i)
                    switch sqlite3_column_type(stmt, colIdx) {
                    case SQLITE_NULL:
                        rowDict[colName] = NSNull()
                    case SQLITE_INTEGER:
                        rowDict[colName] = NSNumber(value: sqlite3_column_int64(stmt, colIdx))
                    case SQLITE_FLOAT:
                        rowDict[colName] = NSNumber(value: sqlite3_column_double(stmt, colIdx))
                    case SQLITE_TEXT:
                        rowDict[colName] = textCol(stmt, colIdx) ?? ""
                    default:
                        rowDict[colName] = NSNull()
                    }
                }
                rows.append(rowDict)
            }
            snapshot[table.name] = rows
        }

        let snapshotData = try JSONSerialization.data(withJSONObject: snapshot, options: [])
        guard let snapshotJSON = String(data: snapshotData, encoding: .utf8) else {
            throw CutfileError.queryFailed("Failed to encode revision snapshot JSON")
        }

        let latestStmt = try prepare("SELECT id FROM revisions ORDER BY rowid DESC LIMIT 1")
        defer { sqlite3_finalize(latestStmt) }
        let parentID: String? = (sqlite3_step(latestStmt) == SQLITE_ROW) ? textCol(latestStmt, 0) : nil

        let now = Date()
        let ms = Int64((now.timeIntervalSince1970 * 1000.0).rounded())
        let tsBase36 = String(ms, radix: 36)
        let randHex = String(format: "%04x", UInt16.random(in: 0...UInt16.max))
        let id = "rev_\(tsBase36)_\(randHex)"

        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let createdAt = formatter.string(from: now)

        let insStmt = try prepare("""
            INSERT INTO revisions (id, parent_id, created_at, author, message, snapshot_json, meta)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        """)
        defer { sqlite3_finalize(insStmt) }
        bindText(insStmt, 1, id)
        bindOptionalText(insStmt, 2, parentID)
        bindText(insStmt, 3, createdAt)
        bindText(insStmt, 4, author)
        bindText(insStmt, 5, message)
        bindText(insStmt, 6, snapshotJSON)
        bindText(insStmt, 7, metaJSON)
        try stepDone(insStmt)

        self.headRevisionID = id
        return RevisionSummary(
            id: id,
            parent_id: parentID,
            created_at: createdAt,
            author: author,
            message: message,
            meta: metaJSON
        )
    }

    public func checkoutRevision(id: String) throws -> RevisionSummary {
        let getStmt = try prepare("""
            SELECT id, parent_id, created_at, author, message, snapshot_json, meta
            FROM revisions WHERE id = ?
        """)
        defer { sqlite3_finalize(getStmt) }
        bindText(getStmt, 1, id)
        guard sqlite3_step(getStmt) == SQLITE_ROW else {
            throw CutfileError.queryFailed("Revision '\(id)' not found")
        }

        let revID = textCol(getStmt, 0)!
        let parentID = textCol(getStmt, 1)
        let createdAt = textCol(getStmt, 2) ?? ""
        let author = textCol(getStmt, 3)
        let message = textCol(getStmt, 4) ?? ""
        let snapshotJSON = textCol(getStmt, 5) ?? "{}"
        let meta = textCol(getStmt, 6) ?? "{}"

        guard let data = snapshotJSON.data(using: .utf8),
              let snapshot = try JSONSerialization.jsonObject(with: data) as? [String: [[String: Any]]] else {
            throw CutfileError.queryFailed("Malformed snapshot_json in revision '\(id)'")
        }

        try exec("PRAGMA foreign_keys = OFF;")
        do {
            try exec("BEGIN IMMEDIATE;")
            do {
                for table in cutfileSnapshotTables {
                    try exec("DELETE FROM \(table.name);")
                    let rows = snapshot[table.name] ?? []
                    if rows.isEmpty { continue }

                    let cols = table.columns.joined(separator: ", ")
                    let placeholders = Array(repeating: "?", count: table.columns.count).joined(separator: ", ")
                    let insStmt = try prepare("INSERT INTO \(table.name) (\(cols)) VALUES (\(placeholders))")
                    defer { sqlite3_finalize(insStmt) }

                    for row in rows {
                        sqlite3_reset(insStmt)
                        sqlite3_clear_bindings(insStmt)
                        for (i, colName) in table.columns.enumerated() {
                            let bindIdx = Int32(i + 1)
                            guard let rawVal = row[colName], !(rawVal is NSNull) else {
                                sqlite3_bind_null(insStmt, bindIdx)
                                continue
                            }
                            if let str = rawVal as? String {
                                bindText(insStmt, bindIdx, str)
                            } else if let num = rawVal as? NSNumber {
                                if CFGetTypeID(num) == CFBooleanGetTypeID() {
                                    sqlite3_bind_int64(insStmt, bindIdx, num.boolValue ? 1 : 0)
                                } else if CFNumberIsFloatType(num as CFNumber) {
                                    sqlite3_bind_double(insStmt, bindIdx, num.doubleValue)
                                } else {
                                    sqlite3_bind_int64(insStmt, bindIdx, num.int64Value)
                                }
                            } else {
                                sqlite3_bind_null(insStmt, bindIdx)
                            }
                        }
                        try stepDone(insStmt)
                    }
                }

                let fkErrors = try checkForeignKeys()
                if !fkErrors.isEmpty {
                    throw CutfileError.queryFailed(
                        "Foreign key check failed after checkout of revision '\(id)': \(fkErrors.joined(separator: "; "))"
                    )
                }
                try exec("COMMIT;")
            } catch {
                try? exec("ROLLBACK;")
                throw error
            }
        } catch {
            try? exec("PRAGMA foreign_keys = ON;")
            throw error
        }

        try exec("PRAGMA foreign_keys = ON;")
        let postFkErrors = try checkForeignKeys()
        if !postFkErrors.isEmpty {
            throw CutfileError.queryFailed(
                "Foreign key check failed after checkout of revision '\(id)': \(postFkErrors.joined(separator: "; "))"
            )
        }

        self.headRevisionID = revID
        return RevisionSummary(
            id: revID,
            parent_id: parentID,
            created_at: createdAt,
            author: author,
            message: message,
            meta: meta
        )
    }

    public func undoRevision() throws -> RevisionSummary? {
        let parentID: String?
        if let head = headRevisionID {
            let stmt = try prepare("SELECT parent_id FROM revisions WHERE id = ?")
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, head)
            parentID = (sqlite3_step(stmt) == SQLITE_ROW) ? textCol(stmt, 0) : nil
        } else {
            let stmt = try prepare("SELECT parent_id FROM revisions ORDER BY rowid DESC LIMIT 1")
            defer { sqlite3_finalize(stmt) }
            parentID = (sqlite3_step(stmt) == SQLITE_ROW) ? textCol(stmt, 0) : nil
        }

        guard let parentID else { return nil }
        return try checkoutRevision(id: parentID)
    }

    private func checkForeignKeys() throws -> [String] {
        let stmt = try prepare("PRAGMA foreign_key_check;")
        defer { sqlite3_finalize(stmt) }
        var errors: [String] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            let table = textCol(stmt, 0) ?? "?"
            let rowid = int64Col(stmt, 1).map(String.init) ?? "null"
            let parent = textCol(stmt, 2) ?? "?"
            let fkid = int64Col(stmt, 3).map(String.init) ?? "?"
            errors.append("\(table)[rowid=\(rowid)]->\(parent)(fk=\(fkid))")
        }
        return errors
    }
}
