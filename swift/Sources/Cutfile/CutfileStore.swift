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
    root_node_id    TEXT NOT NULL,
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

CREATE TABLE IF NOT EXISTS nodes (
    id              TEXT PRIMARY KEY,
    parent_id       TEXT REFERENCES nodes(id) ON DELETE CASCADE,
    overlay_id      TEXT REFERENCES overlays(id) ON DELETE CASCADE,
    ord             INTEGER NOT NULL DEFAULT 0,
    kind            TEXT NOT NULL CHECK (kind IN ('sequence', 'stack', 'switch', 'media', 'card', 'code', '3d', 'gen', 'op')),
    layer           INTEGER NOT NULL DEFAULT 0,
    option_key      TEXT,
    active_option   TEXT,
    asset_id        TEXT REFERENCES assets(id) ON DELETE RESTRICT,
    in_num          INTEGER,
    in_den          INTEGER,
    out_num         INTEGER,
    out_den         INTEGER,
    duration_num    INTEGER,
    duration_den    INTEGER,
    rate_num        INTEGER NOT NULL DEFAULT 1,
    rate_den        INTEGER NOT NULL DEFAULT 1,
    op_name         TEXT,
    params          TEXT NOT NULL DEFAULT '{}',
    meta            TEXT NOT NULL DEFAULT '{}',
    CHECK (in_den IS NULL OR in_den > 0),
    CHECK (out_den IS NULL OR out_den > 0),
    CHECK (duration_den IS NULL OR duration_den > 0),
    CHECK (duration_num IS NULL OR duration_num >= 0),
    CHECK (rate_num > 0 AND rate_den > 0),
    CHECK (parent_id IS NULL OR overlay_id IS NULL)
);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id, ord);
CREATE INDEX IF NOT EXISTS idx_nodes_overlay ON nodes(overlay_id, ord);
CREATE INDEX IF NOT EXISTS idx_nodes_switch ON nodes(kind) WHERE kind = 'switch';
CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_switch_option ON nodes(parent_id, option_key) WHERE parent_id IS NOT NULL AND option_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS overlays (
    id                      TEXT PRIMARY KEY,
    layer                   INTEGER NOT NULL DEFAULT 10,
    start_ref_node_id       TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    start_event_id          TEXT REFERENCES events(id) ON DELETE SET NULL,
    start_edge              TEXT NOT NULL DEFAULT 'start' CHECK (start_edge IN ('start', 'end')),
    start_offset_num        INTEGER NOT NULL DEFAULT 0,
    start_offset_den        INTEGER NOT NULL DEFAULT 1,
    start_fallback_num      INTEGER,
    start_fallback_den      INTEGER,
    duration_num            INTEGER,
    duration_den            INTEGER,
    end_ref_node_id         TEXT REFERENCES nodes(id) ON DELETE CASCADE,
    end_event_id            TEXT REFERENCES events(id) ON DELETE SET NULL,
    end_edge                TEXT CHECK (end_edge IN ('start', 'end')),
    end_offset_num          INTEGER NOT NULL DEFAULT 0,
    end_offset_den          INTEGER NOT NULL DEFAULT 1,
    meta                    TEXT NOT NULL DEFAULT '{}',
    CHECK (start_offset_den > 0 AND end_offset_den > 0),
    CHECK (start_fallback_den IS NULL OR start_fallback_den > 0),
    CHECK (duration_den IS NULL OR duration_den > 0),
    CHECK (duration_num IS NOT NULL OR end_ref_node_id IS NOT NULL)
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

private let cutfileFilmColumns: [String] = [
    "id", "schema_version", "root_node_id",
    "width", "height", "fps_num", "fps_den", "color_space",
    "sample_rate", "channels", "target_lufs", "meta",
]

private let cutfileSnapshotArrayTables: [SnapshotTableSpec] = [
    SnapshotTableSpec(
        name: "assets",
        columns: [
            "id", "kind", "uri", "proxy_uri", "blob_sha256", "sha256", "engine",
            "width", "height", "fps_num", "fps_den", "sample_rate", "channels",
            "color_space", "duration_num", "duration_den", "start_tc", "meta",
        ]
    ),
    SnapshotTableSpec(
        name: "events",
        columns: [
            "id", "asset_id", "kind", "label",
            "in_num", "in_den", "out_num", "out_den", "meta",
        ]
    ),
    SnapshotTableSpec(
        name: "nodes",
        columns: [
            "id", "parent_id", "overlay_id", "ord",
            "kind", "layer", "option_key", "active_option",
            "asset_id", "in_num", "in_den", "out_num", "out_den",
            "duration_num", "duration_den", "rate_num", "rate_den",
            "op_name", "params", "meta",
        ]
    ),
    SnapshotTableSpec(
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
        ]
    ),
    SnapshotTableSpec(
        name: "locks",
        columns: ["node_id", "input_hash", "blob_sha256", "cached_uri", "sha256", "locked_at", "meta"]
    ),
]

extension Cutfile {
    // MARK: - Creation & Opening

    /// Create a new `.cut` SQLite container initialized with the Cutfile (`CUT1`, `user_version = 1`) schema.
    public static func create(
        path: String,
        film: FilmConfig,
        rootKind: String = "sequence"
    ) throws -> Cutfile {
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
                    id, schema_version, root_node_id,
                    width, height, fps_num, fps_den, color_space,
                    sample_rate, channels, target_lufs, meta
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """)
            defer { sqlite3_finalize(stmt) }
            cutfile.bindText(stmt, 1, film.id)
            cutfile.bindText(stmt, 2, film.schemaVersion)
            cutfile.bindText(stmt, 3, film.rootNodeID)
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

            let rootStmt = try cutfile.prepare("""
                INSERT OR IGNORE INTO nodes (id, parent_id, overlay_id, ord, kind, layer, rate_num, rate_den, params, meta)
                VALUES (?, NULL, NULL, 0, ?, 0, 1, 1, '{}', '{}')
            """)
            defer { sqlite3_finalize(rootStmt) }
            cutfile.bindText(rootStmt, 1, film.rootNodeID)
            cutfile.bindText(rootStmt, 2, rootKind)
            try cutfile.stepDone(rootStmt)

            return cutfile
        } catch {
            cutfile.close()
            throw error
        }
    }

    /// Create an in-memory `.cut` container (`:memory:`).
    public static func createInMemory(
        film: FilmConfig,
        rootKind: String = "sequence"
    ) throws -> Cutfile {
        try create(path: ":memory:", film: film, rootKind: rootKind)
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

    public func updateFilmConfig(_ film: FilmConfig, rootKind: String = "sequence") throws {
        try inTransaction {
            let existingHead = try readPersistedHeadRevisionID()
            let metaToStore: String = {
                guard let existingHead else { return film.metaJSON }
                return injectHeadRevisionIntoMeta(film.metaJSON, revisionID: existingHead)
            }()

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
                        root_node_id = ?,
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
                bindText(stmt, 3, film.rootNodeID)
                sqlite3_bind_int64(stmt, 4, Int64(film.width))
                sqlite3_bind_int64(stmt, 5, Int64(film.height))
                sqlite3_bind_int64(stmt, 6, film.fps.num)
                sqlite3_bind_int64(stmt, 7, film.fps.den)
                bindText(stmt, 8, film.colorSpace)
                sqlite3_bind_int64(stmt, 9, Int64(film.sampleRate))
                sqlite3_bind_int64(stmt, 10, Int64(film.channels))
                sqlite3_bind_double(stmt, 11, film.targetLufs)
                bindText(stmt, 12, metaToStore)
                sqlite3_bind_int64(stmt, 13, rowID)
                try stepDone(stmt)
            } else {
                let stmt = try prepare("""
                    INSERT INTO film (
                        id, schema_version, root_node_id,
                        width, height, fps_num, fps_den, color_space,
                        sample_rate, channels, target_lufs, meta
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """)
                defer { sqlite3_finalize(stmt) }
                bindText(stmt, 1, film.id)
                bindText(stmt, 2, film.schemaVersion)
                bindText(stmt, 3, film.rootNodeID)
                sqlite3_bind_int64(stmt, 4, Int64(film.width))
                sqlite3_bind_int64(stmt, 5, Int64(film.height))
                sqlite3_bind_int64(stmt, 6, film.fps.num)
                sqlite3_bind_int64(stmt, 7, film.fps.den)
                bindText(stmt, 8, film.colorSpace)
                sqlite3_bind_int64(stmt, 9, Int64(film.sampleRate))
                sqlite3_bind_int64(stmt, 10, Int64(film.channels))
                sqlite3_bind_double(stmt, 11, film.targetLufs)
                bindText(stmt, 12, metaToStore)
                try stepDone(stmt)
            }

            let rootStmt = try prepare("""
                INSERT OR IGNORE INTO nodes (id, parent_id, overlay_id, ord, kind, layer, rate_num, rate_den, params, meta)
                VALUES (?, NULL, NULL, 0, ?, 0, 1, 1, '{}', '{}')
            """)
            defer { sqlite3_finalize(rootStmt) }
            bindText(rootStmt, 1, film.rootNodeID)
            bindText(rootStmt, 2, rootKind)
            try stepDone(rootStmt)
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

    // MARK: - Nodes (Unified Tree: Sequence + Stack + Switch + Leaves/Ops)

    public func putNode(_ node: NodeRecord) throws {
        let stmt = try prepare("""
            INSERT INTO nodes (
                id, parent_id, overlay_id, ord, kind, layer,
                option_key, active_option, asset_id,
                in_num, in_den, out_num, out_den,
                duration_num, duration_den, rate_num, rate_den,
                op_name, params, meta
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                parent_id = excluded.parent_id,
                overlay_id = excluded.overlay_id,
                ord = excluded.ord,
                kind = excluded.kind,
                layer = excluded.layer,
                option_key = excluded.option_key,
                active_option = excluded.active_option,
                asset_id = excluded.asset_id,
                in_num = excluded.in_num,
                in_den = excluded.in_den,
                out_num = excluded.out_num,
                out_den = excluded.out_den,
                duration_num = excluded.duration_num,
                duration_den = excluded.duration_den,
                rate_num = excluded.rate_num,
                rate_den = excluded.rate_den,
                op_name = excluded.op_name,
                params = excluded.params,
                meta = excluded.meta
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, node.id)
        bindOptionalText(stmt, 2, node.parentID)
        bindOptionalText(stmt, 3, node.overlayID)
        sqlite3_bind_int64(stmt, 4, Int64(node.ord))
        bindText(stmt, 5, node.kind)
        sqlite3_bind_int64(stmt, 6, Int64(node.layer))
        bindOptionalText(stmt, 7, node.optionKey)
        bindOptionalText(stmt, 8, node.activeOption)
        bindOptionalText(stmt, 9, node.assetID)
        bindOptionalInt64(stmt, 10, node.inTime?.num)
        bindOptionalInt64(stmt, 11, node.inTime?.den)
        bindOptionalInt64(stmt, 12, node.outTime?.num)
        bindOptionalInt64(stmt, 13, node.outTime?.den)
        bindOptionalInt64(stmt, 14, node.duration?.num)
        bindOptionalInt64(stmt, 15, node.duration?.den)
        sqlite3_bind_int64(stmt, 16, node.rate.num)
        sqlite3_bind_int64(stmt, 17, node.rate.den)
        bindOptionalText(stmt, 18, node.opName)
        bindText(stmt, 19, node.paramsJSON)
        bindText(stmt, 20, node.metaJSON)
        try stepDone(stmt)
    }

    /// Upsert a node subtree rooted at `spec`, replacing its direct children recursively.
    public func putNodeTree(
        _ spec: NodeInputSpec,
        parentID: String? = nil,
        overlayID: String? = nil,
        ord: Int = 0
    ) throws {
        try inTransaction {
            try upsertNodeTreeRecursive(spec, parentID: parentID, overlayID: overlayID, ord: ord)
        }
    }

    private func upsertNodeTreeRecursive(
        _ spec: NodeInputSpec,
        parentID: String?,
        overlayID: String?,
        ord: Int
    ) throws {
        try putNode(NodeRecord(
            id: spec.id,
            parentID: parentID,
            overlayID: overlayID,
            ord: ord,
            kind: spec.kind,
            layer: spec.layer,
            optionKey: spec.optionKey,
            activeOption: spec.activeOption,
            assetID: spec.assetID,
            inTime: spec.inTime,
            outTime: spec.outTime,
            duration: spec.duration,
            rate: spec.rate,
            opName: spec.opName,
            paramsJSON: spec.paramsJSON,
            metaJSON: spec.metaJSON
        ))

        if spec.children.isEmpty {
            let delChildren = try prepare("DELETE FROM nodes WHERE parent_id = ?")
            defer { sqlite3_finalize(delChildren) }
            bindText(delChildren, 1, spec.id)
            try stepDone(delChildren)
        } else {
            let placeholders = Array(repeating: "?", count: spec.children.count).joined(separator: ", ")
            let delRemoved = try prepare("DELETE FROM nodes WHERE parent_id = ? AND id NOT IN (\(placeholders))")
            defer { sqlite3_finalize(delRemoved) }
            bindText(delRemoved, 1, spec.id)
            for (idx, child) in spec.children.enumerated() {
                bindText(delRemoved, Int32(idx + 2), child.id)
            }
            try stepDone(delRemoved)

            // Clear option_key on surviving direct children before upserting so in-place
            // option_key swaps under a switch never trigger a transient UNIQUE violation
            // and never delete rows (avoiding ON DELETE CASCADE on overlays/locks).
            let clearOptionKeys = try prepare("UPDATE nodes SET option_key = NULL WHERE parent_id = ?")
            defer { sqlite3_finalize(clearOptionKeys) }
            bindText(clearOptionKeys, 1, spec.id)
            try stepDone(clearOptionKeys)
        }

        for (idx, child) in spec.children.enumerated() {
            try upsertNodeTreeRecursive(child, parentID: spec.id, overlayID: nil, ord: idx)
        }
    }

    private func readNodeRow(_ stmt: OpaquePointer) -> NodeRecord {
        let inTime: RationalTime? = {
            if let n = int64Col(stmt, 9), let d = int64Col(stmt, 10) { return RationalTime(n, d) }
            return nil
        }()
        let outTime: RationalTime? = {
            if let n = int64Col(stmt, 11), let d = int64Col(stmt, 12) { return RationalTime(n, d) }
            return nil
        }()
        let duration: RationalTime? = {
            if let n = int64Col(stmt, 13), let d = int64Col(stmt, 14) { return RationalTime(n, d) }
            return nil
        }()
        return NodeRecord(
            id: textCol(stmt, 0)!,
            parentID: textCol(stmt, 1),
            overlayID: textCol(stmt, 2),
            ord: Int(sqlite3_column_int64(stmt, 3)),
            kind: textCol(stmt, 4)!,
            layer: Int(sqlite3_column_int64(stmt, 5)),
            optionKey: textCol(stmt, 6),
            activeOption: textCol(stmt, 7),
            assetID: textCol(stmt, 8),
            inTime: inTime,
            outTime: outTime,
            duration: duration,
            rate: RationalTime(sqlite3_column_int64(stmt, 15), sqlite3_column_int64(stmt, 16)),
            opName: textCol(stmt, 17),
            paramsJSON: textCol(stmt, 18) ?? "{}",
            metaJSON: textCol(stmt, 19) ?? "{}"
        )
    }

    public func getNode(id: String) throws -> NodeRecord? {
        let stmt = try prepare("""
            SELECT id, parent_id, overlay_id, ord, kind, layer, option_key, active_option,
                   asset_id, in_num, in_den, out_num, out_den, duration_num, duration_den,
                   rate_num, rate_den, op_name, params, meta
            FROM nodes WHERE id = ?
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return readNodeRow(stmt)
    }

    public func listChildNodes(parentID: String) throws -> [NodeRecord] {
        let stmt = try prepare("""
            SELECT id, parent_id, overlay_id, ord, kind, layer, option_key, active_option,
                   asset_id, in_num, in_den, out_num, out_den, duration_num, duration_den,
                   rate_num, rate_den, op_name, params, meta
            FROM nodes
            WHERE parent_id = ?
            ORDER BY ord ASC, id ASC
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, parentID)
        var out: [NodeRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            out.append(readNodeRow(stmt))
        }
        return out
    }

    public func listOverlayNodes(overlayID: String) throws -> [NodeRecord] {
        let stmt = try prepare("""
            SELECT id, parent_id, overlay_id, ord, kind, layer, option_key, active_option,
                   asset_id, in_num, in_den, out_num, out_den, duration_num, duration_den,
                   rate_num, rate_den, op_name, params, meta
            FROM nodes
            WHERE overlay_id = ?
            ORDER BY ord ASC, id ASC
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, overlayID)
        var out: [NodeRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            out.append(readNodeRow(stmt))
        }
        return out
    }

    public func loadNodeTree(id: String) throws -> NodeInputSpec? {
        guard let node = try getNode(id: id) else { return nil }
        return try buildNodeInputSpec(node)
    }

    private func buildNodeInputSpec(_ node: NodeRecord) throws -> NodeInputSpec {
        let children = try listChildNodes(parentID: node.id).map { try buildNodeInputSpec($0) }
        return NodeInputSpec(
            id: node.id,
            kind: node.kind,
            layer: node.layer,
            optionKey: node.optionKey,
            activeOption: node.activeOption,
            assetID: node.assetID,
            inTime: node.inTime,
            outTime: node.outTime,
            duration: node.duration,
            rate: node.rate,
            opName: node.opName,
            paramsJSON: node.paramsJSON,
            children: children,
            metaJSON: node.metaJSON
        )
    }

    public func listSwitches() throws -> [NodeRecord] {
        let stmt = try prepare("""
            SELECT id, parent_id, overlay_id, ord, kind, layer, option_key, active_option,
                   asset_id, in_num, in_den, out_num, out_den, duration_num, duration_den,
                   rate_num, rate_den, op_name, params, meta
            FROM nodes
            WHERE kind = 'switch'
            ORDER BY rowid ASC
        """)
        defer { sqlite3_finalize(stmt) }
        var out: [NodeRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            out.append(readNodeRow(stmt))
        }
        return out
    }

    /// Persistently set the active option on any `kind = 'switch'` node.
    public func setActiveOption(switchID: String, optionKey: String) throws {
        guard let sw = try getNode(id: switchID), sw.kind == "switch" else {
            throw CutfileError.queryFailed("Switch node '\(switchID)' not found")
        }
        let checkStmt = try prepare("""
            SELECT 1 FROM nodes
            WHERE parent_id = ? AND COALESCE(option_key, id) = ?
            LIMIT 1
        """)
        defer { sqlite3_finalize(checkStmt) }
        bindText(checkStmt, 1, switchID)
        bindText(checkStmt, 2, optionKey)
        guard sqlite3_step(checkStmt) == SQLITE_ROW else {
            throw CutfileError.queryFailed("Option '\(optionKey)' does not exist on switch '\(switchID)'")
        }
        let stmt = try prepare("UPDATE nodes SET active_option = ? WHERE id = ?")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, optionKey)
        bindText(stmt, 2, switchID)
        try stepDone(stmt)
    }

    public func deleteNode(id: String) throws {
        let stmt = try prepare("DELETE FROM nodes WHERE id = ?")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        try stepDone(stmt)
    }

    // MARK: - Overlays

    public func putOverlayRecord(_ overlay: OverlayRecord) throws {
        let stmt = try prepare("""
            INSERT INTO overlays (
                id, layer,
                start_ref_node_id, start_event_id, start_edge,
                start_offset_num, start_offset_den,
                start_fallback_num, start_fallback_den,
                duration_num, duration_den,
                end_ref_node_id, end_event_id, end_edge,
                end_offset_num, end_offset_den,
                meta
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                layer = excluded.layer,
                start_ref_node_id = excluded.start_ref_node_id,
                start_event_id = excluded.start_event_id,
                start_edge = excluded.start_edge,
                start_offset_num = excluded.start_offset_num,
                start_offset_den = excluded.start_offset_den,
                start_fallback_num = excluded.start_fallback_num,
                start_fallback_den = excluded.start_fallback_den,
                duration_num = excluded.duration_num,
                duration_den = excluded.duration_den,
                end_ref_node_id = excluded.end_ref_node_id,
                end_event_id = excluded.end_event_id,
                end_edge = excluded.end_edge,
                end_offset_num = excluded.end_offset_num,
                end_offset_den = excluded.end_offset_den,
                meta = excluded.meta
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, overlay.id)
        sqlite3_bind_int64(stmt, 2, Int64(overlay.layer))
        bindText(stmt, 3, overlay.startRefNodeID)
        bindOptionalText(stmt, 4, overlay.startEventID)
        bindText(stmt, 5, overlay.startEdge)
        sqlite3_bind_int64(stmt, 6, overlay.startOffset.num)
        sqlite3_bind_int64(stmt, 7, overlay.startOffset.den)
        bindOptionalInt64(stmt, 8, overlay.startFallbackOffset?.num)
        bindOptionalInt64(stmt, 9, overlay.startFallbackOffset?.den)
        bindOptionalInt64(stmt, 10, overlay.duration?.num)
        bindOptionalInt64(stmt, 11, overlay.duration?.den)
        bindOptionalText(stmt, 12, overlay.endRefNodeID)
        bindOptionalText(stmt, 13, overlay.endEventID)
        bindOptionalText(stmt, 14, overlay.endEdge)
        sqlite3_bind_int64(stmt, 15, overlay.endOffset.num)
        sqlite3_bind_int64(stmt, 16, overlay.endOffset.den)
        bindText(stmt, 17, overlay.metaJSON)
        try stepDone(stmt)
    }

    public func putOverlay(_ overlay: OverlayInputSpec) throws {
        try inTransaction {
            try putOverlayRecord(OverlayRecord(
                id: overlay.id,
                layer: overlay.layer,
                startRefNodeID: overlay.startRefNodeID,
                startEventID: overlay.startEventID,
                startEdge: overlay.startEdge,
                startOffset: overlay.startOffset,
                startFallbackOffset: overlay.startFallbackOffset,
                duration: overlay.duration,
                endRefNodeID: overlay.endRefNodeID,
                endEventID: overlay.endEventID,
                endEdge: overlay.endEdge,
                endOffset: overlay.endOffset,
                metaJSON: overlay.metaJSON
            ))

            if overlay.nodes.isEmpty {
                let delStmt = try prepare("DELETE FROM nodes WHERE overlay_id = ?")
                defer { sqlite3_finalize(delStmt) }
                bindText(delStmt, 1, overlay.id)
                try stepDone(delStmt)
            } else {
                let placeholders = Array(repeating: "?", count: overlay.nodes.count).joined(separator: ", ")
                let delStmt = try prepare("DELETE FROM nodes WHERE overlay_id = ? AND id NOT IN (\(placeholders))")
                defer { sqlite3_finalize(delStmt) }
                bindText(delStmt, 1, overlay.id)
                for (idx, nodeSpec) in overlay.nodes.enumerated() {
                    bindText(delStmt, Int32(idx + 2), nodeSpec.id)
                }
                try stepDone(delStmt)
            }

            for (idx, nodeSpec) in overlay.nodes.enumerated() {
                try upsertNodeTreeRecursive(nodeSpec, parentID: nil, overlayID: overlay.id, ord: idx)
            }
        }
    }

    private func readOverlayRow(_ stmt: OpaquePointer) -> OverlayRecord {
        let startFallback: RationalTime? = {
            if let n = int64Col(stmt, 7), let d = int64Col(stmt, 8) { return RationalTime(n, d) }
            return nil
        }()
        let duration: RationalTime? = {
            if let n = int64Col(stmt, 9), let d = int64Col(stmt, 10) { return RationalTime(n, d) }
            return nil
        }()
        return OverlayRecord(
            id: textCol(stmt, 0)!,
            layer: Int(sqlite3_column_int64(stmt, 1)),
            startRefNodeID: textCol(stmt, 2)!,
            startEventID: textCol(stmt, 3),
            startEdge: textCol(stmt, 4) ?? "start",
            startOffset: RationalTime(sqlite3_column_int64(stmt, 5), sqlite3_column_int64(stmt, 6)),
            startFallbackOffset: startFallback,
            duration: duration,
            endRefNodeID: textCol(stmt, 11),
            endEventID: textCol(stmt, 12),
            endEdge: textCol(stmt, 13),
            endOffset: RationalTime(sqlite3_column_int64(stmt, 14), sqlite3_column_int64(stmt, 15)),
            metaJSON: textCol(stmt, 16) ?? "{}"
        )
    }

    public func getOverlay(id: String) throws -> OverlayRecord? {
        let stmt = try prepare("""
            SELECT id, layer, start_ref_node_id, start_event_id, start_edge,
                   start_offset_num, start_offset_den, start_fallback_num, start_fallback_den,
                   duration_num, duration_den, end_ref_node_id, end_event_id, end_edge,
                   end_offset_num, end_offset_den, meta
            FROM overlays WHERE id = ?
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return readOverlayRow(stmt)
    }

    public func listOverlays() throws -> [OverlayRecord] {
        let stmt = try prepare("""
            SELECT id, layer, start_ref_node_id, start_event_id, start_edge,
                   start_offset_num, start_offset_den, start_fallback_num, start_fallback_den,
                   duration_num, duration_den, end_ref_node_id, end_event_id, end_edge,
                   end_offset_num, end_offset_den, meta
            FROM overlays ORDER BY layer ASC, id ASC
        """)
        defer { sqlite3_finalize(stmt) }
        var out: [OverlayRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            out.append(readOverlayRow(stmt))
        }
        return out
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
            let delNodes = try prepare("DELETE FROM nodes WHERE overlay_id = ?")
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

    /// Clears `overlays`, `locks`, and all non-root `nodes` inside a transaction while preserving
    /// `blobs`, `assets`, `events`, `revisions`, `film`, and the root node.
    public func clearTimelineGraph() throws {
        try inTransaction {
            let film = try readFilmConfig()
            try exec("DELETE FROM overlays;")
            try exec("DELETE FROM locks;")
            let delNodes = try prepare("DELETE FROM nodes WHERE id != ?")
            defer { sqlite3_finalize(delNodes) }
            bindText(delNodes, 1, film.rootNodeID)
            try stepDone(delNodes)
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

    // MARK: - Revisions (Snapshot Parity with SPEC.md)

    private func readPersistedHeadRevisionID() throws -> String? {
        let stmt = try prepare("SELECT meta FROM film LIMIT 1")
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW,
              let rawMeta = textCol(stmt, 0),
              rawMeta.contains(headRevisionMetaKey),
              let data = rawMeta.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let revID = dict[headRevisionMetaKey] as? String,
              !revID.isEmpty else {
            return nil
        }
        return revID
    }

    private func injectHeadRevisionIntoMeta(_ rawMeta: String, revisionID: String?) -> String {
        var dict: [String: Any] = {
            guard let data = rawMeta.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return [:]
            }
            return obj
        }()
        if let revisionID {
            dict[headRevisionMetaKey] = revisionID
        } else {
            dict.removeValue(forKey: headRevisionMetaKey)
        }
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return str
    }

    private func writeHeadRevisionIDToFilmMeta(_ revisionID: String?) throws {
        let stmt = try prepare("SELECT id, meta FROM film LIMIT 1")
        var filmID: String?
        var rawMeta = "{}"
        if sqlite3_step(stmt) == SQLITE_ROW {
            filmID = textCol(stmt, 0)
            rawMeta = textCol(stmt, 1) ?? "{}"
        }
        sqlite3_finalize(stmt)

        guard let filmID else { return }
        let updatedMeta = injectHeadRevisionIntoMeta(rawMeta, revisionID: revisionID)
        let updStmt = try prepare("UPDATE film SET meta = ? WHERE id = ?")
        defer { sqlite3_finalize(updStmt) }
        bindText(updStmt, 1, updatedMeta)
        bindText(updStmt, 2, filmID)
        try stepDone(updStmt)
    }

    public func getHeadRevisionID() throws -> String? {
        guard try tableExists("revisions") else {
            self.headRevisionID = nil
            return nil
        }

        if let persisted = try readPersistedHeadRevisionID() {
            let check = try prepare("SELECT id FROM revisions WHERE id = ? LIMIT 1")
            defer { sqlite3_finalize(check) }
            bindText(check, 1, persisted)
            if sqlite3_step(check) == SQLITE_ROW {
                self.headRevisionID = persisted
                return persisted
            }
        }

        if let memHead = self.headRevisionID {
            let check = try prepare("SELECT id FROM revisions WHERE id = ? LIMIT 1")
            defer { sqlite3_finalize(check) }
            bindText(check, 1, memHead)
            if sqlite3_step(check) == SQLITE_ROW {
                return memHead
            }
        }

        let latestStmt = try prepare("SELECT id FROM revisions ORDER BY rowid DESC LIMIT 1")
        defer { sqlite3_finalize(latestStmt) }
        let latest = (sqlite3_step(latestStmt) == SQLITE_ROW) ? textCol(latestStmt, 0) : nil
        self.headRevisionID = latest
        return latest
    }

    private func readSnapshotRows(table: String, columns: [String]) throws -> [[String: Any]] {
        let cols = columns.joined(separator: ", ")
        let stmt = try prepare("SELECT \(cols) FROM \(table) ORDER BY rowid ASC")
        defer { sqlite3_finalize(stmt) }
        var rows: [[String: Any]] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            var rowDict: [String: Any] = [:]
            for (i, colName) in columns.enumerated() {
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
        return rows
    }

    private func bindSnapshotRow(
        stmt: OpaquePointer,
        columns: [String],
        row: [String: Any]
    ) {
        for (i, colName) in columns.enumerated() {
            let bindIdx = Int32(i + 1)
            guard let rawVal = row[colName], !(rawVal is NSNull) else {
                sqlite3_bind_null(stmt, bindIdx)
                continue
            }
            if let str = rawVal as? String {
                bindText(stmt, bindIdx, str)
            } else if let num = rawVal as? NSNumber {
                if CFGetTypeID(num) == CFBooleanGetTypeID() {
                    sqlite3_bind_int64(stmt, bindIdx, num.boolValue ? 1 : 0)
                } else if CFNumberIsFloatType(num as CFNumber) {
                    sqlite3_bind_double(stmt, bindIdx, num.doubleValue)
                } else {
                    sqlite3_bind_int64(stmt, bindIdx, num.int64Value)
                }
            } else {
                sqlite3_bind_null(stmt, bindIdx)
            }
        }
    }

    public func commitRevision(
        message: String,
        author: String = "swift",
        metaJSON: String = "{}"
    ) throws -> RevisionSummary {
        var snapshot: [String: Any] = [
            "schema_version": cutfileSchemaVersion,
        ]

        let filmRows = try readSnapshotRows(table: "film", columns: cutfileFilmColumns)
        if var filmRow = filmRows.first {
            if let rawMeta = filmRow["meta"] as? String {
                filmRow["meta"] = stripHeadRevisionFromMeta(rawMeta)
            }
            snapshot["film"] = filmRow
        } else {
            snapshot["film"] = [:] as [String: Any]
        }

        for table in cutfileSnapshotArrayTables {
            snapshot[table.name] = try readSnapshotRows(table: table.name, columns: table.columns)
        }

        let snapshotData = try JSONSerialization.data(withJSONObject: snapshot, options: [])
        guard let snapshotJSON = String(data: snapshotData, encoding: .utf8) else {
            throw CutfileError.queryFailed("Failed to encode revision snapshot JSON")
        }

        let parentID = try getHeadRevisionID()

        let now = Date()
        let ms = Int64((now.timeIntervalSince1970 * 1000.0).rounded())
        let tsBase36 = String(ms, radix: 36)
        let randHex = String(format: "%04x", UInt16.random(in: 0...UInt16.max))
        let id = "rev_\(tsBase36)_\(randHex)"

        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let createdAt = formatter.string(from: now)

        try inTransaction {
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

            try writeHeadRevisionIDToFilmMeta(id)
        }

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
              let snapshot = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw CutfileError.queryFailed("Malformed snapshot_json in revision '\(id)'")
        }

        guard transactionDepth == 0 else {
            throw CutfileError.queryFailed("checkoutRevision cannot be called inside an active transaction")
        }

        try exec("PRAGMA foreign_keys = OFF;")
        do {
            try exec("BEGIN IMMEDIATE;")
            do {
                // 1. Restore `film` (supports canonical single object or array of rows)
                try exec("DELETE FROM film;")
                let filmRows: [[String: Any]] = {
                    if let single = snapshot["film"] as? [String: Any], !single.isEmpty {
                        return [single]
                    }
                    if let arr = snapshot["film"] as? [[String: Any]] {
                        return arr
                    }
                    return []
                }()
                if !filmRows.isEmpty {
                    let cols = cutfileFilmColumns.joined(separator: ", ")
                    let placeholders = Array(repeating: "?", count: cutfileFilmColumns.count).joined(separator: ", ")
                    let insStmt = try prepare("INSERT INTO film (\(cols)) VALUES (\(placeholders))")
                    defer { sqlite3_finalize(insStmt) }
                    for row in filmRows {
                        sqlite3_reset(insStmt)
                        sqlite3_clear_bindings(insStmt)
                        bindSnapshotRow(stmt: insStmt, columns: cutfileFilmColumns, row: row)
                        try stepDone(insStmt)
                    }
                }

                // 2. Restore graph tables (`assets`, `events`, `nodes`, `overlays`, `locks`)
                // Preserve existing events + assets referenced by events so transcripts/beats survive undo & pass FK check.
                for table in cutfileSnapshotArrayTables {
                    let rows = snapshot[table.name] as? [[String: Any]] ?? []
                    let cols = table.columns.joined(separator: ", ")
                    let placeholders = Array(repeating: "?", count: table.columns.count).joined(separator: ", ")

                    if table.name == "events" {
                        // Non-destructively restore any events from the target revision while preserving newly indexed events
                        if rows.isEmpty { continue }
                        let insStmt = try prepare("INSERT OR REPLACE INTO events (\(cols)) VALUES (\(placeholders))")
                        defer { sqlite3_finalize(insStmt) }
                        for row in rows {
                            sqlite3_reset(insStmt)
                            sqlite3_clear_bindings(insStmt)
                            bindSnapshotRow(stmt: insStmt, columns: table.columns, row: row)
                            try stepDone(insStmt)
                        }
                        continue
                    }

                    if table.name == "assets" {
                        // Preserve any assets still referenced by `events`
                        try exec("DELETE FROM assets WHERE id NOT IN (SELECT DISTINCT asset_id FROM events);")
                        if rows.isEmpty { continue }
                        let insStmt = try prepare("INSERT OR REPLACE INTO assets (\(cols)) VALUES (\(placeholders))")
                        defer { sqlite3_finalize(insStmt) }
                        for row in rows {
                            sqlite3_reset(insStmt)
                            sqlite3_clear_bindings(insStmt)
                            bindSnapshotRow(stmt: insStmt, columns: table.columns, row: row)
                            try stepDone(insStmt)
                        }
                        continue
                    }

                    try exec("DELETE FROM \(table.name);")
                    if rows.isEmpty { continue }
                    let insStmt = try prepare("INSERT INTO \(table.name) (\(cols)) VALUES (\(placeholders))")
                    defer { sqlite3_finalize(insStmt) }
                    for row in rows {
                        sqlite3_reset(insStmt)
                        sqlite3_clear_bindings(insStmt)
                        bindSnapshotRow(stmt: insStmt, columns: table.columns, row: row)
                        try stepDone(insStmt)
                    }
                }

                try writeHeadRevisionIDToFilmMeta(revID)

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
        guard let headID = try getHeadRevisionID() else { return nil }
        let stmt = try prepare("SELECT parent_id FROM revisions WHERE id = ?")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, headID)
        let parentID = (sqlite3_step(stmt) == SQLITE_ROW) ? textCol(stmt, 0) : nil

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
