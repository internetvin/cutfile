import Foundation
import SQLite3

public let cutfileApplicationID: Int32 = 0x43555431 // "CUT1"
public let cutfileUserVersion: Int32 = 1

internal let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

public enum CutfileError: Error, LocalizedError {
    case openFailed(String)
    case invalidHeader(String)
    case queryFailed(String)
    case resolutionFailed(String)

    public var errorDescription: String? {
        switch self {
        case .openFailed(let s): return "Cutfile open failed: \(s)"
        case .invalidHeader(let s): return "Invalid Cutfile header: \(s)"
        case .queryFailed(let s): return "Cutfile SQL error: \(s)"
        case .resolutionFailed(let s): return "Cutfile resolve error: \(s)"
        }
    }
}

public struct FilmConfig: Sendable, Equatable {
    public let id: String
    public let schemaVersion: String
    public let rootSequenceID: String
    public let width: Int
    public let height: Int
    public let fps: RationalTime
    public let colorSpace: String
    public let sampleRate: Int
    public let channels: Int
    public let targetLufs: Double
    public let metaJSON: String

    public init(
        id: String,
        schemaVersion: String = "cutfile/v1",
        rootSequenceID: String = "root",
        width: Int = 1920,
        height: Int = 1080,
        fps: RationalTime = RationalTime(24000, 1001),
        colorSpace: String = "rec709",
        sampleRate: Int = 48000,
        channels: Int = 2,
        targetLufs: Double = -14.0,
        metaJSON: String = "{}"
    ) {
        self.id = id
        self.schemaVersion = schemaVersion
        self.rootSequenceID = rootSequenceID
        self.width = width
        self.height = height
        self.fps = fps
        self.colorSpace = colorSpace
        self.sampleRate = sampleRate
        self.channels = channels
        self.targetLufs = targetLufs
        self.metaJSON = metaJSON
    }
}

public struct BlobRecord: Sendable, Equatable {
    public let sha256: String
    public let mime: String
    public let byteLength: Int
    public let data: Data
    public let createdAt: String

    public init(
        sha256: String,
        mime: String,
        byteLength: Int,
        data: Data,
        createdAt: String
    ) {
        self.sha256 = sha256
        self.mime = mime
        self.byteLength = byteLength
        self.data = data
        self.createdAt = createdAt
    }
}

public struct AssetRecord: Sendable, Equatable {
    public let id: String
    public let kind: String
    public let uri: String?
    public let proxyURI: String?
    public let blobSHA256: String?
    public let sha256: String?
    public let engine: String?
    public let width: Int?
    public let height: Int?
    public let fps: RationalTime?
    public let sampleRate: Int?
    public let channels: Int?
    public let colorSpace: String?
    public let duration: RationalTime?
    public let startTC: String?
    public let metaJSON: String

    public init(
        id: String,
        kind: String,
        uri: String? = nil,
        proxyURI: String? = nil,
        blobSHA256: String? = nil,
        sha256: String? = nil,
        engine: String? = nil,
        width: Int? = nil,
        height: Int? = nil,
        fps: RationalTime? = nil,
        sampleRate: Int? = nil,
        channels: Int? = nil,
        colorSpace: String? = nil,
        duration: RationalTime? = nil,
        startTC: String? = nil,
        metaJSON: String = "{}"
    ) {
        self.id = id
        self.kind = kind
        self.uri = uri
        self.proxyURI = proxyURI
        self.blobSHA256 = blobSHA256
        self.sha256 = sha256
        self.engine = engine
        self.width = width
        self.height = height
        self.fps = fps
        self.sampleRate = sampleRate
        self.channels = channels
        self.colorSpace = colorSpace
        self.duration = duration
        self.startTC = startTC
        self.metaJSON = metaJSON
    }
}

public struct EventRecord: Sendable, Equatable {
    public let id: String
    public let assetID: String
    public let kind: String
    public let label: String
    public let inTime: RationalTime
    public let outTime: RationalTime
    public let metaJSON: String

    public init(
        id: String,
        assetID: String,
        kind: String,
        label: String,
        inTime: RationalTime,
        outTime: RationalTime,
        metaJSON: String = "{}"
    ) {
        self.id = id
        self.assetID = assetID
        self.kind = kind
        self.label = label
        self.inTime = inTime
        self.outTime = outTime
        self.metaJSON = metaJSON
    }
}

public struct SpanRecord: Sendable, Equatable {
    public let id: String
    public let activeTakeID: String
    public let metaJSON: String

    public init(id: String, activeTakeID: String, metaJSON: String = "{}") {
        self.id = id
        self.activeTakeID = activeTakeID
        self.metaJSON = metaJSON
    }
}

public struct TakeRecord: Sendable, Equatable {
    public let id: String
    public let spanID: String
    public let duration: RationalTime
    public let metaJSON: String

    public init(id: String, spanID: String, duration: RationalTime, metaJSON: String = "{}") {
        self.id = id
        self.spanID = spanID
        self.duration = duration
        self.metaJSON = metaJSON
    }
}

public struct BranchPointRecord: Sendable, Equatable {
    public let id: String
    public let activeBranchID: String
    public let metaJSON: String

    public init(id: String, activeBranchID: String, metaJSON: String = "{}") {
        self.id = id
        self.activeBranchID = activeBranchID
        self.metaJSON = metaJSON
    }
}

public struct BranchRecord: Sendable, Equatable {
    public let id: String
    public let branchPointID: String
    public let sequenceID: String
    public let metaJSON: String

    public init(id: String, branchPointID: String, sequenceID: String, metaJSON: String = "{}") {
        self.id = id
        self.branchPointID = branchPointID
        self.sequenceID = sequenceID
        self.metaJSON = metaJSON
    }
}

public struct SequenceItemRecord: Sendable, Equatable {
    public let sequenceID: String
    public let ord: Int
    public let itemKind: String
    public let itemID: String

    public init(sequenceID: String, ord: Int, itemKind: String, itemID: String) {
        self.sequenceID = sequenceID
        self.ord = ord
        self.itemKind = itemKind
        self.itemID = itemID
    }
}

public struct NodeInputSpec: Sendable, Equatable {
    public let id: String
    public let kind: String
    public let layer: Int
    public let assetID: String?
    public let inTime: RationalTime?
    public let outTime: RationalTime?
    public let rate: RationalTime
    public let opName: String?
    public let paramsJSON: String
    public let inputs: [NodeInputSpec]
    public let metaJSON: String

    public init(
        id: String,
        kind: String,
        layer: Int = 0,
        assetID: String? = nil,
        inTime: RationalTime? = nil,
        outTime: RationalTime? = nil,
        rate: RationalTime = .one,
        opName: String? = nil,
        paramsJSON: String = "{}",
        inputs: [NodeInputSpec] = [],
        metaJSON: String = "{}"
    ) {
        self.id = id
        self.kind = kind
        self.layer = layer
        self.assetID = assetID
        self.inTime = inTime
        self.outTime = outTime
        self.rate = rate
        self.opName = opName
        self.paramsJSON = paramsJSON
        self.inputs = inputs
        self.metaJSON = metaJSON
    }
}

public struct OverlayInputSpec: Sendable, Equatable {
    public let id: String
    public let layer: Int
    public let startRefSpanID: String
    public let startEventID: String?
    public let startEdge: String
    public let startOffset: RationalTime
    public let startFallbackOffset: RationalTime?
    public let duration: RationalTime?
    public let endRefSpanID: String?
    public let endEventID: String?
    public let endEdge: String?
    public let endOffset: RationalTime
    public let node: NodeInputSpec
    public let metaJSON: String

    public init(
        id: String,
        layer: Int = 10,
        startRefSpanID: String,
        startEventID: String? = nil,
        startEdge: String = "start",
        startOffset: RationalTime = .zero,
        startFallbackOffset: RationalTime? = nil,
        duration: RationalTime? = nil,
        endRefSpanID: String? = nil,
        endEventID: String? = nil,
        endEdge: String? = nil,
        endOffset: RationalTime = .zero,
        node: NodeInputSpec,
        metaJSON: String = "{}"
    ) {
        self.id = id
        self.layer = layer
        self.startRefSpanID = startRefSpanID
        self.startEventID = startEventID
        self.startEdge = startEdge
        self.startOffset = startOffset
        self.startFallbackOffset = startFallbackOffset
        self.duration = duration
        self.endRefSpanID = endRefSpanID
        self.endEventID = endEventID
        self.endEdge = endEdge
        self.endOffset = endOffset
        self.node = node
        self.metaJSON = metaJSON
    }
}

public struct LockRecord: Codable, Sendable, Equatable {
    public let node_id: String
    public let input_hash: String
    public let blob_sha256: String?
    public let cached_uri: String?
    public let sha256: String
    public let locked_at: String
    public let metaJSON: String

    private enum CodingKeys: String, CodingKey {
        case node_id
        case input_hash
        case blob_sha256
        case cached_uri
        case sha256
        case locked_at
        case metaJSON = "meta"
    }

    public init(
        node_id: String,
        input_hash: String,
        blob_sha256: String? = nil,
        cached_uri: String? = nil,
        sha256: String,
        locked_at: String = "",
        metaJSON: String = "{}"
    ) {
        self.node_id = node_id
        self.input_hash = input_hash
        self.blob_sha256 = blob_sha256
        self.cached_uri = cached_uri
        self.sha256 = sha256
        self.locked_at = locked_at
        self.metaJSON = metaJSON
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.node_id = try c.decode(String.self, forKey: .node_id)
        self.input_hash = try c.decode(String.self, forKey: .input_hash)
        self.blob_sha256 = try c.decodeIfPresent(String.self, forKey: .blob_sha256)
        self.cached_uri = try c.decodeIfPresent(String.self, forKey: .cached_uri)
        self.sha256 = try c.decode(String.self, forKey: .sha256)
        self.locked_at = try c.decode(String.self, forKey: .locked_at)
        self.metaJSON = try c.decodeIfPresent(String.self, forKey: .metaJSON) ?? "{}"
    }
}

public struct RevisionSummary: Codable, Sendable, Equatable {
    public let id: String
    public let parent_id: String?
    public let created_at: String
    public let author: String?
    public let message: String
    public let meta: String

    public init(
        id: String,
        parent_id: String? = nil,
        created_at: String,
        author: String? = nil,
        message: String,
        meta: String = "{}"
    ) {
        self.id = id
        self.parent_id = parent_id
        self.created_at = created_at
        self.author = author
        self.message = message
        self.meta = meta
    }
}

public struct ResolvedNode: Codable, Sendable, Equatable {
    public let id: String
    public let kind: String
    public let layer: Int
    public let asset_id: String?
    public let `in`: RationalTime?
    public let out: RationalTime?
    public let rate: RationalTime
    public let op_name: String?
    public let params: String
    public let inputs: [ResolvedNode]
    public let lock: LockRecord?
    public let meta: String

    private enum CodingKeys: String, CodingKey {
        case id, kind, layer, asset_id, `in`, out, rate, op_name, params, inputs, lock, meta
    }

    public init(
        id: String,
        kind: String,
        layer: Int,
        asset_id: String?,
        `in`: RationalTime?,
        out: RationalTime?,
        rate: RationalTime,
        op_name: String?,
        params: String = "{}",
        inputs: [ResolvedNode],
        lock: LockRecord?,
        meta: String = "{}"
    ) {
        self.id = id
        self.kind = kind
        self.layer = layer
        self.asset_id = asset_id
        self.`in` = `in`
        self.out = out
        self.rate = rate
        self.op_name = op_name
        self.params = params
        self.inputs = inputs
        self.lock = lock
        self.meta = meta
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.kind = try c.decode(String.self, forKey: .kind)
        self.layer = try c.decode(Int.self, forKey: .layer)
        self.asset_id = try c.decodeIfPresent(String.self, forKey: .asset_id)
        self.`in` = try c.decodeIfPresent(RationalTime.self, forKey: .`in`)
        self.out = try c.decodeIfPresent(RationalTime.self, forKey: .out)
        self.rate = try c.decode(RationalTime.self, forKey: .rate)
        self.op_name = try c.decodeIfPresent(String.self, forKey: .op_name)
        self.params = try c.decodeIfPresent(String.self, forKey: .params) ?? "{}"
        self.inputs = try c.decode([ResolvedNode].self, forKey: .inputs)
        self.lock = try c.decodeIfPresent(LockRecord.self, forKey: .lock)
        self.meta = try c.decodeIfPresent(String.self, forKey: .meta) ?? "{}"
    }
}

public struct ResolvedSpan: Codable, Sendable, Equatable {
    public let span_id: String
    public let take_id: String
    public let sequence_id: String
    public let start: RationalTime
    public let end: RationalTime
    public let duration: RationalTime
    public let nodes: [ResolvedNode]
    public let meta: String

    private enum CodingKeys: String, CodingKey {
        case span_id, take_id, sequence_id, start, end, duration, nodes, meta
    }

    public init(
        span_id: String,
        take_id: String,
        sequence_id: String,
        start: RationalTime,
        end: RationalTime,
        duration: RationalTime,
        nodes: [ResolvedNode],
        meta: String = "{}"
    ) {
        self.span_id = span_id
        self.take_id = take_id
        self.sequence_id = sequence_id
        self.start = start
        self.end = end
        self.duration = duration
        self.nodes = nodes
        self.meta = meta
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.span_id = try c.decode(String.self, forKey: .span_id)
        self.take_id = try c.decode(String.self, forKey: .take_id)
        self.sequence_id = try c.decode(String.self, forKey: .sequence_id)
        self.start = try c.decode(RationalTime.self, forKey: .start)
        self.end = try c.decode(RationalTime.self, forKey: .end)
        self.duration = try c.decode(RationalTime.self, forKey: .duration)
        self.nodes = try c.decode([ResolvedNode].self, forKey: .nodes)
        self.meta = try c.decodeIfPresent(String.self, forKey: .meta) ?? "{}"
    }
}

public struct ResolvedOverlay: Codable, Sendable, Equatable {
    public let overlay_id: String
    public let layer: Int
    public let start: RationalTime
    public let end: RationalTime
    public let duration: RationalTime
    public let anchor_source: String
    public let node: ResolvedNode
    public let meta: String

    private enum CodingKeys: String, CodingKey {
        case overlay_id, layer, start, end, duration, anchor_source, node, meta
    }

    public init(
        overlay_id: String,
        layer: Int,
        start: RationalTime,
        end: RationalTime,
        duration: RationalTime,
        anchor_source: String,
        node: ResolvedNode,
        meta: String = "{}"
    ) {
        self.overlay_id = overlay_id
        self.layer = layer
        self.start = start
        self.end = end
        self.duration = duration
        self.anchor_source = anchor_source
        self.node = node
        self.meta = meta
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.overlay_id = try c.decode(String.self, forKey: .overlay_id)
        self.layer = try c.decode(Int.self, forKey: .layer)
        self.start = try c.decode(RationalTime.self, forKey: .start)
        self.end = try c.decode(RationalTime.self, forKey: .end)
        self.duration = try c.decode(RationalTime.self, forKey: .duration)
        self.anchor_source = try c.decode(String.self, forKey: .anchor_source)
        self.node = try c.decode(ResolvedNode.self, forKey: .node)
        self.meta = try c.decodeIfPresent(String.self, forKey: .meta) ?? "{}"
    }
}

public struct ResolvedBranchChoice: Codable, Sendable, Equatable {
    public let branch_point_id: String
    public let branch_id: String
    public let sequence_id: String
    public let available_branches: [String]

    public init(
        branch_point_id: String,
        branch_id: String,
        sequence_id: String,
        available_branches: [String]
    ) {
        self.branch_point_id = branch_point_id
        self.branch_id = branch_id
        self.sequence_id = sequence_id
        self.available_branches = available_branches
    }
}

public struct ResolvedNodeChoiceTake: Codable, Sendable, Equatable {
    public let id: String
    public let label: String
    public let kind: String

    public init(id: String, label: String, kind: String) {
        self.id = id
        self.label = label
        self.kind = kind
    }
}

public struct ResolvedNodeChoice: Codable, Sendable, Equatable {
    public let choice_node_id: String
    public let label: String
    public let active_take_id: String
    public let available_takes: [ResolvedNodeChoiceTake]

    public init(
        choice_node_id: String,
        label: String,
        active_take_id: String,
        available_takes: [ResolvedNodeChoiceTake]
    ) {
        self.choice_node_id = choice_node_id
        self.label = label
        self.active_take_id = active_take_id
        self.available_takes = available_takes
    }
}

public struct ResolvedOutput: Codable, Sendable, Equatable {
    public let width: Int
    public let height: Int
    public let fps: RationalTime
    public let color_space: String
    public let sample_rate: Int
    public let channels: Int
    public let target_lufs: Double

    public init(
        width: Int,
        height: Int,
        fps: RationalTime,
        color_space: String,
        sample_rate: Int,
        channels: Int,
        target_lufs: Double
    ) {
        self.width = width
        self.height = height
        self.fps = fps
        self.color_space = color_space
        self.sample_rate = sample_rate
        self.channels = channels
        self.target_lufs = target_lufs
    }
}

public struct ResolvedPlan: Codable, Sendable, Equatable {
    public let schema_version: String
    public let film_id: String
    public let output: ResolvedOutput
    public let duration: RationalTime
    public let duration_seconds: Double
    public let branch_choices: [ResolvedBranchChoice]
    public let node_choices: [ResolvedNodeChoice]?
    public let spans: [ResolvedSpan]
    public let overlays: [ResolvedOverlay]
    public let warnings: [String]

    public init(
        schema_version: String,
        film_id: String,
        output: ResolvedOutput,
        duration: RationalTime,
        duration_seconds: Double,
        branch_choices: [ResolvedBranchChoice],
        node_choices: [ResolvedNodeChoice]? = nil,
        spans: [ResolvedSpan],
        overlays: [ResolvedOverlay],
        warnings: [String]
    ) {
        self.schema_version = schema_version
        self.film_id = film_id
        self.output = output
        self.duration = duration
        self.duration_seconds = duration_seconds
        self.branch_choices = branch_choices
        self.node_choices = node_choices
        self.spans = spans
        self.overlays = overlays
        self.warnings = warnings
    }
}

public struct ResolveOptions: Sendable {
    public var takeOverrides: [String: String]
    public var branchOverrides: [String: String]
    public var nodeOverrides: [String: String]

    public init(
        takeOverrides: [String: String] = [:],
        branchOverrides: [String: String] = [:],
        nodeOverrides: [String: String] = [:]
    ) {
        self.takeOverrides = takeOverrides
        self.branchOverrides = branchOverrides
        self.nodeOverrides = nodeOverrides
    }
}

public final class Cutfile {
    internal var db: OpaquePointer?
    internal var headRevisionID: String?
    internal var transactionDepth: Int = 0
    public let path: String

    internal init(db: OpaquePointer, path: String) {
        self.db = db
        self.path = path
    }

    public init(path: String) throws {
        self.path = path
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READONLY
        if sqlite3_open_v2(path, &handle, flags, nil) != SQLITE_OK {
            let msg = handle.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "unknown"
            sqlite3_close(handle)
            throw CutfileError.openFailed(msg)
        }
        self.db = handle
        do {
            try validateHeader()
        } catch {
            sqlite3_close(handle)
            self.db = nil
            throw error
        }
    }

    deinit {
        close()
    }

    public func close() {
        if let db {
            sqlite3_close(db)
            self.db = nil
        }
    }

    internal func validateHeader() throws {
        let appID = try querySingleInt32("PRAGMA application_id")
        if appID != cutfileApplicationID {
            throw CutfileError.invalidHeader(
                "Expected application_id 0x\(String(cutfileApplicationID, radix: 16)), got 0x\(String(appID, radix: 16))"
            )
        }
        let userVer = try querySingleInt32("PRAGMA user_version")
        if userVer != cutfileUserVersion {
            throw CutfileError.invalidHeader("Unsupported version \(userVer)")
        }
    }

    internal func prepare(_ sql: String) throws -> OpaquePointer {
        guard let db else { throw CutfileError.queryFailed("Database closed") }
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) != SQLITE_OK || stmt == nil {
            throw CutfileError.queryFailed(String(cString: sqlite3_errmsg(db)))
        }
        return stmt!
    }

    internal func exec(_ sql: String) throws {
        guard let db else { throw CutfileError.queryFailed("Database closed") }
        var errMsg: UnsafeMutablePointer<CChar>?
        let rc = sqlite3_exec(db, sql, nil, nil, &errMsg)
        if rc != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? String(cString: sqlite3_errmsg(db))
            if let errMsg { sqlite3_free(errMsg) }
            throw CutfileError.queryFailed(msg)
        }
    }

    internal func stepDone(_ stmt: OpaquePointer) throws {
        guard let db else { throw CutfileError.queryFailed("Database closed") }
        let rc = sqlite3_step(stmt)
        if rc != SQLITE_DONE {
            throw CutfileError.queryFailed(String(cString: sqlite3_errmsg(db)))
        }
    }

    internal func querySingleInt32(_ sql: String) throws -> Int32 {
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else {
            throw CutfileError.queryFailed("No row for \(sql)")
        }
        return sqlite3_column_int(stmt, 0)
    }

    internal func textCol(_ stmt: OpaquePointer, _ idx: Int32) -> String? {
        guard sqlite3_column_type(stmt, idx) != SQLITE_NULL,
              let ptr = sqlite3_column_text(stmt, idx) else { return nil }
        return String(cString: ptr)
    }

    internal func int64Col(_ stmt: OpaquePointer, _ idx: Int32) -> Int64? {
        guard sqlite3_column_type(stmt, idx) != SQLITE_NULL else { return nil }
        return sqlite3_column_int64(stmt, idx)
    }

    internal func intCol(_ stmt: OpaquePointer, _ idx: Int32) -> Int? {
        int64Col(stmt, idx).map { Int($0) }
    }

    internal func bindText(_ stmt: OpaquePointer, _ idx: Int32, _ value: String) {
        sqlite3_bind_text(stmt, idx, value, -1, sqliteTransient)
    }

    internal func bindOptionalText(_ stmt: OpaquePointer, _ idx: Int32, _ value: String?) {
        if let value {
            sqlite3_bind_text(stmt, idx, value, -1, sqliteTransient)
        } else {
            sqlite3_bind_null(stmt, idx)
        }
    }

    internal func bindOptionalInt64(_ stmt: OpaquePointer, _ idx: Int32, _ value: Int64?) {
        if let value {
            sqlite3_bind_int64(stmt, idx, value)
        } else {
            sqlite3_bind_null(stmt, idx)
        }
    }

    internal func bindOptionalInt(_ stmt: OpaquePointer, _ idx: Int32, _ value: Int?) {
        if let value {
            sqlite3_bind_int64(stmt, idx, Int64(value))
        } else {
            sqlite3_bind_null(stmt, idx)
        }
    }

    internal func tableExists(_ name: String) throws -> Bool {
        let stmt = try prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, name)
        return sqlite3_step(stmt) == SQLITE_ROW
    }

    public func listRevisions(limit: Int = 50) throws -> [RevisionSummary] {
        guard try tableExists("revisions") else {
            return []
        }
        let stmt = try prepare("""
            SELECT id, parent_id, created_at, author, message, meta
            FROM revisions
            ORDER BY created_at DESC, rowid DESC
            LIMIT ?
        """)
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_int64(stmt, 1, Int64(max(0, limit)))
        var revisions: [RevisionSummary] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            revisions.append(RevisionSummary(
                id: textCol(stmt, 0) ?? "",
                parent_id: textCol(stmt, 1),
                created_at: textCol(stmt, 2) ?? "",
                author: textCol(stmt, 3),
                message: textCol(stmt, 4) ?? "",
                meta: textCol(stmt, 5) ?? "{}"
            ))
        }
        return revisions
    }

    public func readFilmConfig() throws -> FilmConfig {
        let stmt = try prepare("""
            SELECT id, schema_version, root_sequence_id, width, height, fps_num, fps_den,
                   color_space, sample_rate, channels, target_lufs, meta
            FROM film LIMIT 1
        """)
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else {
            throw CutfileError.queryFailed("No film row found")
        }
        return FilmConfig(
            id: textCol(stmt, 0) ?? "",
            schemaVersion: textCol(stmt, 1) ?? "cutfile/v1",
            rootSequenceID: textCol(stmt, 2) ?? "root",
            width: Int(sqlite3_column_int64(stmt, 3)),
            height: Int(sqlite3_column_int64(stmt, 4)),
            fps: RationalTime(sqlite3_column_int64(stmt, 5), sqlite3_column_int64(stmt, 6)),
            colorSpace: textCol(stmt, 7) ?? "rec709",
            sampleRate: Int(sqlite3_column_int64(stmt, 8)),
            channels: Int(sqlite3_column_int64(stmt, 9)),
            targetLufs: sqlite3_column_double(stmt, 10),
            metaJSON: textCol(stmt, 11) ?? "{}"
        )
    }

    public func readEvent(id: String) throws -> EventRecord? {
        let stmt = try prepare("""
            SELECT id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta
            FROM events WHERE id = ?
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return EventRecord(
            id: textCol(stmt, 0)!,
            assetID: textCol(stmt, 1)!,
            kind: textCol(stmt, 2)!,
            label: textCol(stmt, 3)!,
            inTime: RationalTime(sqlite3_column_int64(stmt, 4), sqlite3_column_int64(stmt, 5)),
            outTime: RationalTime(sqlite3_column_int64(stmt, 6), sqlite3_column_int64(stmt, 7)),
            metaJSON: textCol(stmt, 8) ?? "{}"
        )
    }

    public func readLatestLock(nodeID: String) throws -> LockRecord? {
        let stmt = try prepare("""
            SELECT node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta
            FROM locks WHERE node_id = ? ORDER BY locked_at DESC, rowid DESC LIMIT 1
        """)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, nodeID)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return LockRecord(
            node_id: textCol(stmt, 0)!,
            input_hash: textCol(stmt, 1)!,
            blob_sha256: textCol(stmt, 2),
            cached_uri: textCol(stmt, 3),
            sha256: textCol(stmt, 4)!,
            locked_at: textCol(stmt, 5)!,
            metaJSON: textCol(stmt, 6) ?? "{}"
        )
    }

    /// Deterministic Semantic Resolver — mirrors TypeScript `resolveFilm` identically.
    public func resolve(options: ResolveOptions = ResolveOptions()) throws -> ResolvedPlan {
        let film = try readFilmConfig()
        var warnings: [String] = []
        var branchChoices: [ResolvedBranchChoice] = []
        var nodeChoices: [ResolvedNodeChoice] = []
        var seenChoices = Set<String>()
        var spans: [ResolvedSpan] = []

        struct SpanCtx {
            let start: RationalTime
            let end: RationalTime
            let nodes: [ResolvedNode]
        }
        var spanMap: [String: SpanCtx] = [:]

        struct RawNodeRow {
            let id: String
            let kind: String
            let layer: Int
            let assetID: String?
            let inTime: RationalTime?
            let outTime: RationalTime?
            let rate: RationalTime
            let opName: String?
            let paramsJSON: String?
            let metaJSON: String?
        }

        func parseJSONObject(_ raw: String?) -> [String: Any] {
            guard let raw, !raw.isEmpty,
                  let data = raw.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return [:]
            }
            return obj
        }

        func mergeChoiceMeta(_ rawMeta: String, choiceNodeID: String, choiceTakeID: String) -> String {
            var dict = parseJSONObject(rawMeta)
            dict["choice_node_id"] = choiceNodeID
            dict["choice_take_id"] = choiceTakeID
            guard let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
                  let str = String(data: data, encoding: .utf8) else {
                return rawMeta
            }
            return str
        }

        func readRawNode(stmt: OpaquePointer) -> RawNodeRow {
            let id = textCol(stmt, 0)!
            let kind = textCol(stmt, 1)!
            let layer = Int(sqlite3_column_int64(stmt, 2))
            let assetID = textCol(stmt, 3)
            let inTime: RationalTime? = {
                if let n = int64Col(stmt, 4), let d = int64Col(stmt, 5) { return RationalTime(n, d) }
                return nil
            }()
            let outTime: RationalTime? = {
                if let n = int64Col(stmt, 6), let d = int64Col(stmt, 7) { return RationalTime(n, d) }
                return nil
            }()
            let rate = RationalTime(sqlite3_column_int64(stmt, 8), sqlite3_column_int64(stmt, 9))
            let opName = textCol(stmt, 10)
            let paramsJSON = textCol(stmt, 11)
            let metaJSON = textCol(stmt, 12)
            return RawNodeRow(
                id: id,
                kind: kind,
                layer: layer,
                assetID: assetID,
                inTime: inTime,
                outTime: outTime,
                rate: rate,
                opName: opName,
                paramsJSON: paramsJSON,
                metaJSON: metaJSON
            )
        }

        func loadRawChildNodes(parentID: String) throws -> [RawNodeRow] {
            let stmt = try prepare("""
                SELECT id, kind, layer, asset_id, in_num, in_den, out_num, out_den, rate_num, rate_den, op_name, params, meta
                FROM nodes WHERE owner_kind = 'node' AND parent_node_id = ? ORDER BY ord ASC
            """)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, parentID)
            var out: [RawNodeRow] = []
            while sqlite3_step(stmt) == SQLITE_ROW {
                out.append(readRawNode(stmt: stmt))
            }
            return out
        }

        func loadNode(_ row: RawNodeRow) throws -> ResolvedNode {
            let childRows = try loadRawChildNodes(parentID: row.id)

            // Universal Take Stack (`kind = 'choice'`): unwrap transparently to its active child take
            if row.kind == "choice", !childRows.isEmpty {
                let params = parseJSONObject(row.paramsJSON)
                let meta = parseJSONObject(row.metaJSON)
                let requestedID =
                    options.nodeOverrides[row.id] ??
                    (params["active"] as? String) ??
                    childRows[0].id
                let chosenRow = childRows.first(where: { $0.id == requestedID }) ?? childRows[0]
                let chosenID = chosenRow.id

                if !seenChoices.contains(row.id) {
                    seenChoices.insert(row.id)
                    let choiceLabel =
                        (params["label"] as? String) ??
                        (meta["label"] as? String) ??
                        row.id
                    let availableTakes: [ResolvedNodeChoiceTake] = childRows.map { c in
                        let cm = parseJSONObject(c.metaJSON)
                        let cp = parseJSONObject(c.paramsJSON)
                        let takeLabel =
                            (cm["label"] as? String) ??
                            (cp["title"] as? String) ??
                            c.id
                        return ResolvedNodeChoiceTake(id: c.id, label: takeLabel, kind: c.kind)
                    }
                    nodeChoices.append(ResolvedNodeChoice(
                        choice_node_id: row.id,
                        label: choiceLabel,
                        active_take_id: chosenID,
                        available_takes: availableTakes
                    ))
                }

                let resolvedChild = try loadNode(chosenRow)
                return ResolvedNode(
                    id: resolvedChild.id,
                    kind: resolvedChild.kind,
                    layer: resolvedChild.layer,
                    asset_id: resolvedChild.asset_id,
                    in: resolvedChild.in,
                    out: resolvedChild.out,
                    rate: resolvedChild.rate,
                    op_name: resolvedChild.op_name,
                    params: resolvedChild.params,
                    inputs: resolvedChild.inputs,
                    lock: resolvedChild.lock,
                    meta: mergeChoiceMeta(resolvedChild.meta, choiceNodeID: row.id, choiceTakeID: chosenID)
                )
            }

            let children = try childRows.map { try loadNode($0) }
            let lock = try readLatestLock(nodeID: row.id)
            return ResolvedNode(
                id: row.id,
                kind: row.kind,
                layer: row.layer,
                asset_id: row.assetID,
                in: row.inTime,
                out: row.outTime,
                rate: row.rate,
                op_name: row.opName,
                params: row.paramsJSON ?? "{}",
                inputs: children,
                lock: lock,
                meta: row.metaJSON ?? "{}"
            )
        }

        func loadTakeNodes(spanID: String, takeID: String) throws -> [ResolvedNode] {
            let stmt = try prepare("""
                SELECT id, kind, layer, asset_id, in_num, in_den, out_num, out_den, rate_num, rate_den, op_name, params, meta
                FROM nodes WHERE owner_kind = 'take' AND span_id = ? AND take_id = ? ORDER BY ord ASC
            """)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, spanID)
            bindText(stmt, 2, takeID)
            var rows: [RawNodeRow] = []
            while sqlite3_step(stmt) == SQLITE_ROW {
                rows.append(readRawNode(stmt: stmt))
            }
            return try rows.map { try loadNode($0) }
        }

        func loadOverlayNode(overlayID: String) throws -> ResolvedNode? {
            let stmt = try prepare("""
                SELECT id, kind, layer, asset_id, in_num, in_den, out_num, out_den, rate_num, rate_den, op_name, params, meta
                FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ? ORDER BY ord ASC LIMIT 1
            """)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, overlayID)
            guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
            let row = readRawNode(stmt: stmt)
            return try loadNode(row)
        }

        func findMediaNode(in nodes: [ResolvedNode], assetID: String) -> ResolvedNode? {
            for n in nodes {
                if n.kind == "media", n.asset_id == assetID, n.in != nil {
                    return n
                }
                if let child = findMediaNode(in: n.inputs, assetID: assetID) {
                    return child
                }
            }
            return nil
        }

        var cursor = RationalTime.zero
        var visited = Set<String>()

        func walkSequence(_ sequenceID: String) throws {
            if visited.contains(sequenceID) {
                throw CutfileError.resolutionFailed("Cycle detected at sequence '\(sequenceID)'")
            }
            visited.insert(sequenceID)
            defer { visited.remove(sequenceID) }

            let stmt = try prepare("SELECT item_kind, item_id FROM sequence_items WHERE sequence_id = ? ORDER BY ord ASC")
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, sequenceID)

            var items: [(String, String)] = []
            while sqlite3_step(stmt) == SQLITE_ROW {
                items.append((textCol(stmt, 0)!, textCol(stmt, 1)!))
            }

            for (kind, itemID) in items {
                if kind == "span" {
                    let sStmt = try prepare("SELECT id, active_take_id, meta FROM spans WHERE id = ?")
                    defer { sqlite3_finalize(sStmt) }
                    bindText(sStmt, 1, itemID)
                    guard sqlite3_step(sStmt) == SQLITE_ROW else {
                        warnings.append("Missing span '\(itemID)' in sequence '\(sequenceID)'")
                        continue
                    }
                    let spanID = textCol(sStmt, 0)!
                    let takeID = options.takeOverrides[spanID] ?? textCol(sStmt, 1)!
                    let spanMeta = textCol(sStmt, 2) ?? "{}"

                    let tStmt = try prepare("SELECT duration_num, duration_den FROM takes WHERE span_id = ? AND id = ?")
                    defer { sqlite3_finalize(tStmt) }
                    bindText(tStmt, 1, spanID)
                    bindText(tStmt, 2, takeID)
                    guard sqlite3_step(tStmt) == SQLITE_ROW else {
                        throw CutfileError.resolutionFailed("Active take '\(takeID)' not found on span '\(spanID)'")
                    }

                    let duration = RationalTime(sqlite3_column_int64(tStmt, 0), sqlite3_column_int64(tStmt, 1))
                    let start = cursor
                    let end = cursor + duration
                    cursor = end

                    let nodes = try loadTakeNodes(spanID: spanID, takeID: takeID)
                    spans.append(ResolvedSpan(
                        span_id: spanID,
                        take_id: takeID,
                        sequence_id: sequenceID,
                        start: start,
                        end: end,
                        duration: duration,
                        nodes: nodes,
                        meta: spanMeta
                    ))
                    spanMap[spanID] = SpanCtx(start: start, end: end, nodes: nodes)
                } else if kind == "branch_point" {
                    let bpStmt = try prepare("SELECT id, active_branch_id FROM branch_points WHERE id = ?")
                    defer { sqlite3_finalize(bpStmt) }
                    bindText(bpStmt, 1, itemID)
                    guard sqlite3_step(bpStmt) == SQLITE_ROW else {
                        warnings.append("Missing branch_point '\(itemID)' in sequence '\(sequenceID)'")
                        continue
                    }
                    let bpID = textCol(bpStmt, 0)!
                    let branchID = options.branchOverrides[bpID] ?? textCol(bpStmt, 1)!

                    let bStmt = try prepare("SELECT id, sequence_id FROM branches WHERE branch_point_id = ? ORDER BY id ASC")
                    defer { sqlite3_finalize(bStmt) }
                    bindText(bStmt, 1, bpID)
                    var allBranches: [(String, String)] = []
                    while sqlite3_step(bStmt) == SQLITE_ROW {
                        allBranches.append((textCol(bStmt, 0)!, textCol(bStmt, 1)!))
                    }
                    guard let chosen = allBranches.first(where: { $0.0 == branchID }) else {
                        throw CutfileError.resolutionFailed("Active branch '\(branchID)' not found on branch_point '\(bpID)'")
                    }
                    branchChoices.append(ResolvedBranchChoice(
                        branch_point_id: bpID,
                        branch_id: chosen.0,
                        sequence_id: chosen.1,
                        available_branches: allBranches.map(\.0)
                    ))
                    try walkSequence(chosen.1)
                }
            }
        }

        try walkSequence(film.rootSequenceID)

        func resolveAnchor(
            overlayID: String,
            refSpanID: String,
            eventID: String?,
            edge: String,
            offset: RationalTime,
            fallbackOffset: RationalTime?
        ) throws -> (RationalTime, String)? {
            guard let ctx = spanMap[refSpanID] else { return nil }
            if let eventID {
                if let ev = try readEvent(id: eventID) {
                    if let media = findMediaNode(in: ctx.nodes, assetID: ev.assetID), let mediaIn = media.in {
                        let evPoint = (edge == "end") ? ev.outTime : ev.inTime
                        let relInMedia = (evPoint - mediaIn) / media.rate
                        let unshifted = ctx.start + relInMedia
                        let timelinePoint = max(RationalTime.zero, unshifted + offset)
                        if unshifted >= ctx.start && unshifted <= ctx.end {
                            return (timelinePoint, "event")
                        }
                        warnings.append("Overlay '\(overlayID)': event '\(eventID)' outside active take of '\(refSpanID)'; using fallback")
                    } else {
                        warnings.append("Overlay '\(overlayID)': no media node for asset '\(ev.assetID)' in '\(refSpanID)'; using fallback")
                    }
                } else {
                    warnings.append("Overlay '\(overlayID)': event '\(eventID)' not found; using fallback")
                }
                if let fb = fallbackOffset {
                    return (max(RationalTime.zero, ctx.start + fb), "fallback")
                }
                return nil
            }
            let base = (edge == "end") ? ctx.end : ctx.start
            return (max(RationalTime.zero, base + offset), "span_edge")
        }

        let ovStmt = try prepare("""
            SELECT id, layer, start_ref_span_id, start_event_id, start_edge,
                   start_offset_num, start_offset_den, start_fallback_num, start_fallback_den,
                   duration_num, duration_den, end_ref_span_id, end_event_id, end_edge,
                   end_offset_num, end_offset_den, meta
            FROM overlays ORDER BY layer ASC, id ASC
        """)
        defer { sqlite3_finalize(ovStmt) }

        var overlays: [ResolvedOverlay] = []
        while sqlite3_step(ovStmt) == SQLITE_ROW {
            let ovID = textCol(ovStmt, 0)!
            let layer = Int(sqlite3_column_int64(ovStmt, 1))
            let startRef = textCol(ovStmt, 2)!
            let startEvent = textCol(ovStmt, 3)
            let startEdge = textCol(ovStmt, 4) ?? "start"
            let startOffset = RationalTime(sqlite3_column_int64(ovStmt, 5), sqlite3_column_int64(ovStmt, 6))
            let startFallback: RationalTime? = {
                if let n = int64Col(ovStmt, 7), let d = int64Col(ovStmt, 8) { return RationalTime(n, d) }
                return nil
            }()
            let overlayMeta = textCol(ovStmt, 16) ?? "{}"

            guard let (startTime, source) = try resolveAnchor(
                overlayID: ovID,
                refSpanID: startRef,
                eventID: startEvent,
                edge: startEdge,
                offset: startOffset,
                fallbackOffset: startFallback
            ) else { continue }

            let endTime: RationalTime
            if let dn = int64Col(ovStmt, 9), let dd = int64Col(ovStmt, 10) {
                endTime = startTime + RationalTime(dn, dd)
            } else if let endRef = textCol(ovStmt, 11) {
                let endEvent = textCol(ovStmt, 12)
                let endEdge = textCol(ovStmt, 13) ?? "end"
                let endOffset = RationalTime(sqlite3_column_int64(ovStmt, 14), sqlite3_column_int64(ovStmt, 15))
                guard let (et, _) = try resolveAnchor(
                    overlayID: ovID,
                    refSpanID: endRef,
                    eventID: endEvent,
                    edge: endEdge,
                    offset: endOffset,
                    fallbackOffset: nil
                ) else { continue }
                endTime = et
            } else {
                continue
            }

            guard endTime > startTime, let node = try loadOverlayNode(overlayID: ovID) else { continue }
            overlays.append(ResolvedOverlay(
                overlay_id: ovID,
                layer: layer,
                start: startTime,
                end: endTime,
                duration: endTime - startTime,
                anchor_source: source,
                node: node,
                meta: overlayMeta
            ))
        }

        var totalDuration = cursor
        for ov in overlays where ov.end > totalDuration {
            if ov.node.kind == "op", let opName = ov.node.op_name, opName.hasPrefix("color.") {
                continue
            }
            totalDuration = ov.end
        }

        return ResolvedPlan(
            schema_version: film.schemaVersion,
            film_id: film.id,
            output: ResolvedOutput(
                width: film.width,
                height: film.height,
                fps: film.fps,
                color_space: film.colorSpace,
                sample_rate: film.sampleRate,
                channels: film.channels,
                target_lufs: film.targetLufs
            ),
            duration: totalDuration,
            duration_seconds: totalDuration.seconds,
            branch_choices: branchChoices,
            node_choices: nodeChoices.isEmpty ? nil : nodeChoices,
            spans: spans,
            overlays: overlays,
            warnings: warnings
        )
    }
}
