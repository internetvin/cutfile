import CoreMedia
import Foundation
import SQLite3

public let cutfileApplicationID: Int32 = 0x43555431 // "CUT1"
public let cutfileUserVersion: Int32 = 1
public let cutfileSchemaVersion: String = "cutfile/v1"

internal let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
internal let headRevisionMetaKey = "__cutfile_head_revision_id"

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

/// Arbitrary JSON value for exact `meta` and `params` Codable parity across Cutfile runtimes.
public enum JSONValue: Codable, Equatable, Hashable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public var stringValue: String? {
        if case .string(let v) = self { return v }
        return nil
    }

    public var intValue: Int64? {
        if case .int(let v) = self { return v }
        return nil
    }

    public var doubleValue: Double? {
        switch self {
        case .double(let v): return v
        case .int(let v): return Double(v)
        default: return nil
        }
    }

    public var boolValue: Bool? {
        if case .bool(let v) = self { return v }
        return nil
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let v) = self { return v }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let v) = self { return v }
        return nil
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let i = try? container.decode(Int64.self) {
            self = .int(i)
        } else if let d = try? container.decode(Double.self) {
            self = .double(d)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let arr = try? container.decode([JSONValue].self) {
            self = .array(arr)
        } else if let obj = try? container.decode([String: JSONValue].self) {
            self = .object(obj)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let b):
            try container.encode(b)
        case .int(let i):
            try container.encode(i)
        case .double(let d):
            try container.encode(d)
        case .string(let s):
            try container.encode(s)
        case .array(let arr):
            try container.encode(arr)
        case .object(let obj):
            try container.encode(obj)
        }
    }

    public static func parseObject(_ raw: String?) -> [String: JSONValue] {
        guard let raw, !raw.isEmpty, raw != "{}",
              let data = raw.data(using: .utf8),
              let dict = try? JSONDecoder().decode([String: JSONValue].self, from: data) else {
            return [:]
        }
        return dict
    }

    public static func encodeObject(_ dict: [String: JSONValue]) -> String {
        if dict.isEmpty { return "{}" }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(dict),
              let str = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return str
    }
}

// MARK: - Core Records (Cutfile — 8 Tables)

public struct FilmConfig: Sendable, Equatable {
    public let id: String
    public let schemaVersion: String
    public let rootNodeID: String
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
        schemaVersion: String = cutfileSchemaVersion,
        rootNodeID: String = "root",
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
        self.rootNodeID = rootNodeID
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

/// Flat row record for the unified Cutfile `nodes` table (`sequence`, `stack`, `switch`, `media`, `card`, `code`, `3d`, `gen`, `op`).
public struct NodeRecord: Sendable, Equatable {
    public let id: String
    public let parentID: String?
    public let overlayID: String?
    public let ord: Int
    public let kind: String
    public let layer: Int
    public let optionKey: String?
    public let activeOption: String?
    public let assetID: String?
    public let inTime: RationalTime?
    public let outTime: RationalTime?
    public let duration: RationalTime?
    public let rate: RationalTime
    public let opName: String?
    public let paramsJSON: String
    public let metaJSON: String

    public init(
        id: String,
        parentID: String? = nil,
        overlayID: String? = nil,
        ord: Int = 0,
        kind: String,
        layer: Int = 0,
        optionKey: String? = nil,
        activeOption: String? = nil,
        assetID: String? = nil,
        inTime: RationalTime? = nil,
        outTime: RationalTime? = nil,
        duration: RationalTime? = nil,
        rate: RationalTime = .one,
        opName: String? = nil,
        paramsJSON: String = "{}",
        metaJSON: String = "{}"
    ) {
        self.id = id
        self.parentID = parentID
        self.overlayID = overlayID
        self.ord = ord
        self.kind = kind
        self.layer = layer
        self.optionKey = optionKey
        self.activeOption = activeOption
        self.assetID = assetID
        self.inTime = inTime
        self.outTime = outTime
        self.duration = duration
        self.rate = rate
        self.opName = opName
        self.paramsJSON = paramsJSON
        self.metaJSON = metaJSON
    }
}

/// Recursive specification for authoring or inserting a Cutfile node subtree.
public struct NodeInputSpec: Sendable, Equatable {
    public let id: String
    public let kind: String
    public let layer: Int
    public let optionKey: String?
    public let activeOption: String?
    public let assetID: String?
    public let inTime: RationalTime?
    public let outTime: RationalTime?
    public let duration: RationalTime?
    public let rate: RationalTime
    public let opName: String?
    public let paramsJSON: String
    public let children: [NodeInputSpec]
    public let metaJSON: String

    public init(
        id: String,
        kind: String,
        layer: Int = 0,
        optionKey: String? = nil,
        activeOption: String? = nil,
        assetID: String? = nil,
        inTime: RationalTime? = nil,
        outTime: RationalTime? = nil,
        duration: RationalTime? = nil,
        rate: RationalTime = .one,
        opName: String? = nil,
        paramsJSON: String = "{}",
        children: [NodeInputSpec] = [],
        metaJSON: String = "{}"
    ) {
        self.id = id
        self.kind = kind
        self.layer = layer
        self.optionKey = optionKey
        self.activeOption = activeOption
        self.assetID = assetID
        self.inTime = inTime
        self.outTime = outTime
        self.duration = duration
        self.rate = rate
        self.opName = opName
        self.paramsJSON = paramsJSON
        self.children = children
        self.metaJSON = metaJSON
    }
}

/// Flat row record for the Cutfile `overlays` table.
public struct OverlayRecord: Sendable, Equatable {
    public let id: String
    public let layer: Int
    public let startRefNodeID: String
    public let startEventID: String?
    public let startEdge: String
    public let startOffset: RationalTime
    public let startFallbackOffset: RationalTime?
    public let duration: RationalTime?
    public let endRefNodeID: String?
    public let endEventID: String?
    public let endEdge: String?
    public let endOffset: RationalTime
    public let metaJSON: String

    public init(
        id: String,
        layer: Int = 10,
        startRefNodeID: String,
        startEventID: String? = nil,
        startEdge: String = "start",
        startOffset: RationalTime = .zero,
        startFallbackOffset: RationalTime? = nil,
        duration: RationalTime? = nil,
        endRefNodeID: String? = nil,
        endEventID: String? = nil,
        endEdge: String? = nil,
        endOffset: RationalTime = .zero,
        metaJSON: String = "{}"
    ) {
        self.id = id
        self.layer = layer
        self.startRefNodeID = startRefNodeID
        self.startEventID = startEventID
        self.startEdge = startEdge
        self.startOffset = startOffset
        self.startFallbackOffset = startFallbackOffset
        self.duration = duration
        self.endRefNodeID = endRefNodeID
        self.endEventID = endEventID
        self.endEdge = endEdge
        self.endOffset = endOffset
        self.metaJSON = metaJSON
    }
}

/// Specification for authoring a constraint-anchored overlay and its attached computational node subtree(s).
public struct OverlayInputSpec: Sendable, Equatable {
    public let id: String
    public let layer: Int
    public let startRefNodeID: String
    public let startEventID: String?
    public let startEdge: String
    public let startOffset: RationalTime
    public let startFallbackOffset: RationalTime?
    public let duration: RationalTime?
    public let endRefNodeID: String?
    public let endEventID: String?
    public let endEdge: String?
    public let endOffset: RationalTime
    public let nodes: [NodeInputSpec]
    public let metaJSON: String

    public init(
        id: String,
        layer: Int = 10,
        startRefNodeID: String,
        startEventID: String? = nil,
        startEdge: String = "start",
        startOffset: RationalTime = .zero,
        startFallbackOffset: RationalTime? = nil,
        duration: RationalTime? = nil,
        endRefNodeID: String? = nil,
        endEventID: String? = nil,
        endEdge: String? = nil,
        endOffset: RationalTime = .zero,
        nodes: [NodeInputSpec],
        metaJSON: String = "{}"
    ) {
        self.id = id
        self.layer = layer
        self.startRefNodeID = startRefNodeID
        self.startEventID = startEventID
        self.startEdge = startEdge
        self.startOffset = startOffset
        self.startFallbackOffset = startFallbackOffset
        self.duration = duration
        self.endRefNodeID = endRefNodeID
        self.endEventID = endEventID
        self.endEdge = endEdge
        self.endOffset = endOffset
        self.nodes = nodes
        self.metaJSON = metaJSON
    }

    public init(
        id: String,
        layer: Int = 10,
        startRefNodeID: String,
        startEventID: String? = nil,
        startEdge: String = "start",
        startOffset: RationalTime = .zero,
        startFallbackOffset: RationalTime? = nil,
        duration: RationalTime? = nil,
        endRefNodeID: String? = nil,
        endEventID: String? = nil,
        endEdge: String? = nil,
        endOffset: RationalTime = .zero,
        node: NodeInputSpec,
        metaJSON: String = "{}"
    ) {
        self.init(
            id: id,
            layer: layer,
            startRefNodeID: startRefNodeID,
            startEventID: startEventID,
            startEdge: startEdge,
            startOffset: startOffset,
            startFallbackOffset: startFallbackOffset,
            duration: duration,
            endRefNodeID: endRefNodeID,
            endEventID: endEventID,
            endEdge: endEdge,
            endOffset: endOffset,
            nodes: [node],
            metaJSON: metaJSON
        )
    }
}

public struct LockRecord: Codable, Sendable, Equatable {
    public let node_id: String
    public let input_hash: String
    public let blob_sha256: String?
    public let cached_uri: String?
    public let sha256: String
    public let locked_at: String
    public let meta: [String: JSONValue]

    public var metaJSON: String {
        JSONValue.encodeObject(meta)
    }

    private enum CodingKeys: String, CodingKey {
        case node_id
        case input_hash
        case blob_sha256
        case cached_uri
        case sha256
        case locked_at
        case meta
    }

    public init(
        node_id: String,
        input_hash: String,
        blob_sha256: String? = nil,
        cached_uri: String? = nil,
        sha256: String,
        locked_at: String = "",
        meta: [String: JSONValue] = [:]
    ) {
        self.node_id = node_id
        self.input_hash = input_hash
        self.blob_sha256 = blob_sha256
        self.cached_uri = cached_uri
        self.sha256 = sha256
        self.locked_at = locked_at
        self.meta = meta
    }

    public init(
        node_id: String,
        input_hash: String,
        blob_sha256: String? = nil,
        cached_uri: String? = nil,
        sha256: String,
        locked_at: String = "",
        metaJSON: String
    ) {
        self.init(
            node_id: node_id,
            input_hash: input_hash,
            blob_sha256: blob_sha256,
            cached_uri: cached_uri,
            sha256: sha256,
            locked_at: locked_at,
            meta: JSONValue.parseObject(metaJSON)
        )
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.node_id = try c.decode(String.self, forKey: .node_id)
        self.input_hash = try c.decode(String.self, forKey: .input_hash)
        self.blob_sha256 = try c.decodeIfPresent(String.self, forKey: .blob_sha256)
        self.cached_uri = try c.decodeIfPresent(String.self, forKey: .cached_uri)
        self.sha256 = try c.decode(String.self, forKey: .sha256)
        self.locked_at = try c.decode(String.self, forKey: .locked_at)
        if let dict = try? c.decodeIfPresent([String: JSONValue].self, forKey: .meta) {
            self.meta = dict
        } else if let str = try? c.decodeIfPresent(String.self, forKey: .meta) {
            self.meta = JSONValue.parseObject(str)
        } else {
            self.meta = [:]
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(node_id, forKey: .node_id)
        try c.encode(input_hash, forKey: .input_hash)
        try c.encode(blob_sha256, forKey: .blob_sha256)
        try c.encode(cached_uri, forKey: .cached_uri)
        try c.encode(sha256, forKey: .sha256)
        try c.encode(locked_at, forKey: .locked_at)
        try c.encode(meta, forKey: .meta)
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

// MARK: - Resolved Plan Types (Exact SPEC.md Codable JSON Parity)

public struct ResolveOverrides: Sendable, Equatable {
    /// Unified in-memory switch overrides (`switch_id -> option_key`).
    public var switches: [String: String]

    public init(switches: [String: String] = [:]) {
        self.switches = switches
    }
}

public struct ResolvedNode: Codable, Sendable, Equatable {
    public let id: String
    public let kind: String
    public let layer: Int
    public let asset_id: String?
    public let `in`: RationalTime?
    public let out: RationalTime?
    public let duration: RationalTime?
    public let rate: RationalTime
    public let op_name: String?
    public let params: [String: JSONValue]
    public let inputs: [ResolvedNode]
    public let lock: LockRecord?
    public let meta: [String: JSONValue]

    private enum CodingKeys: String, CodingKey {
        case id, kind, layer, asset_id, `in`, out, duration, rate, op_name, params, inputs, lock, meta
    }

    public init(
        id: String,
        kind: String,
        layer: Int = 0,
        asset_id: String? = nil,
        `in`: RationalTime? = nil,
        out: RationalTime? = nil,
        duration: RationalTime? = nil,
        rate: RationalTime = .one,
        op_name: String? = nil,
        params: [String: JSONValue] = [:],
        inputs: [ResolvedNode] = [],
        lock: LockRecord? = nil,
        meta: [String: JSONValue] = [:]
    ) {
        self.id = id
        self.kind = kind
        self.layer = layer
        self.asset_id = asset_id
        self.`in` = `in`
        self.out = out
        self.duration = duration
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
        self.layer = try c.decodeIfPresent(Int.self, forKey: .layer) ?? 0
        self.asset_id = try c.decodeIfPresent(String.self, forKey: .asset_id)
        self.`in` = try c.decodeIfPresent(RationalTime.self, forKey: .`in`)
        self.out = try c.decodeIfPresent(RationalTime.self, forKey: .out)
        self.duration = try c.decodeIfPresent(RationalTime.self, forKey: .duration)
        self.rate = try c.decodeIfPresent(RationalTime.self, forKey: .rate) ?? .one
        self.op_name = try c.decodeIfPresent(String.self, forKey: .op_name)
        self.params = try c.decodeIfPresent([String: JSONValue].self, forKey: .params) ?? [:]
        self.inputs = try c.decodeIfPresent([ResolvedNode].self, forKey: .inputs) ?? []
        self.lock = try c.decodeIfPresent(LockRecord.self, forKey: .lock)
        self.meta = try c.decodeIfPresent([String: JSONValue].self, forKey: .meta) ?? [:]
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(kind, forKey: .kind)
        try c.encode(layer, forKey: .layer)
        try c.encode(asset_id, forKey: .asset_id)
        try c.encode(`in`, forKey: .`in`)
        try c.encode(out, forKey: .out)
        try c.encode(duration, forKey: .duration)
        try c.encode(rate, forKey: .rate)
        try c.encode(op_name, forKey: .op_name)
        try c.encode(params, forKey: .params)
        try c.encode(inputs, forKey: .inputs)
        try c.encode(lock, forKey: .lock)
        try c.encode(meta, forKey: .meta)
    }
}

public struct ResolvedSwitch: Codable, Sendable, Equatable {
    public let switch_id: String
    public let active_option: String
    public let default_option: String
    public let options: [String]
    public let start: RationalTime
    public let end: RationalTime
    public let start_seconds: Double
    public let end_seconds: Double
    public let meta: [String: JSONValue]

    public var cmTimeRange: CMTimeRange {
        RationalTime.cmTimeRange(start: start, end: end)
    }

    private enum CodingKeys: String, CodingKey {
        case switch_id, active_option, default_option, options
        case start, end, start_seconds, end_seconds, meta
    }

    public init(
        switch_id: String,
        active_option: String,
        default_option: String,
        options: [String],
        start: RationalTime,
        end: RationalTime,
        start_seconds: Double? = nil,
        end_seconds: Double? = nil,
        meta: [String: JSONValue] = [:]
    ) {
        self.switch_id = switch_id
        self.active_option = active_option
        self.default_option = default_option
        self.options = options
        self.start = start
        self.end = end
        self.start_seconds = start_seconds ?? start.seconds
        self.end_seconds = end_seconds ?? end.seconds
        self.meta = meta
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.switch_id = try c.decode(String.self, forKey: .switch_id)
        self.active_option = try c.decode(String.self, forKey: .active_option)
        self.default_option = try c.decode(String.self, forKey: .default_option)
        self.options = try c.decode([String].self, forKey: .options)
        let s = try c.decode(RationalTime.self, forKey: .start)
        let e = try c.decode(RationalTime.self, forKey: .end)
        self.start = s
        self.end = e
        self.start_seconds = try c.decodeIfPresent(Double.self, forKey: .start_seconds) ?? s.seconds
        self.end_seconds = try c.decodeIfPresent(Double.self, forKey: .end_seconds) ?? e.seconds
        self.meta = try c.decodeIfPresent([String: JSONValue].self, forKey: .meta) ?? [:]
    }
}

public struct ResolvedSegment: Codable, Sendable, Equatable {
    public let segment_id: String
    public let start: RationalTime
    public let end: RationalTime
    public let duration: RationalTime
    public let start_seconds: Double
    public let end_seconds: Double
    public let duration_seconds: Double
    public let switch_id: String?
    public let option_key: String?
    public let nodes: [ResolvedNode]
    public let meta: [String: JSONValue]

    public var cmTimeRange: CMTimeRange {
        start.cmTimeRange(duration: duration)
    }

    private enum CodingKeys: String, CodingKey {
        case segment_id, start, end, duration
        case start_seconds, end_seconds, duration_seconds
        case switch_id, option_key, nodes, meta
    }

    public init(
        segment_id: String,
        start: RationalTime,
        end: RationalTime,
        duration: RationalTime,
        start_seconds: Double? = nil,
        end_seconds: Double? = nil,
        duration_seconds: Double? = nil,
        switch_id: String? = nil,
        option_key: String? = nil,
        nodes: [ResolvedNode],
        meta: [String: JSONValue] = [:]
    ) {
        self.segment_id = segment_id
        self.start = start
        self.end = end
        self.duration = duration
        self.start_seconds = start_seconds ?? start.seconds
        self.end_seconds = end_seconds ?? end.seconds
        self.duration_seconds = duration_seconds ?? duration.seconds
        self.switch_id = switch_id
        self.option_key = option_key
        self.nodes = nodes
        self.meta = meta
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.segment_id = try c.decode(String.self, forKey: .segment_id)
        let s = try c.decode(RationalTime.self, forKey: .start)
        let e = try c.decode(RationalTime.self, forKey: .end)
        let d = try c.decode(RationalTime.self, forKey: .duration)
        self.start = s
        self.end = e
        self.duration = d
        self.start_seconds = try c.decodeIfPresent(Double.self, forKey: .start_seconds) ?? s.seconds
        self.end_seconds = try c.decodeIfPresent(Double.self, forKey: .end_seconds) ?? e.seconds
        self.duration_seconds = try c.decodeIfPresent(Double.self, forKey: .duration_seconds) ?? d.seconds
        self.switch_id = try c.decodeIfPresent(String.self, forKey: .switch_id)
        self.option_key = try c.decodeIfPresent(String.self, forKey: .option_key)
        self.nodes = try c.decode([ResolvedNode].self, forKey: .nodes)
        self.meta = try c.decodeIfPresent([String: JSONValue].self, forKey: .meta) ?? [:]
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(segment_id, forKey: .segment_id)
        try c.encode(start, forKey: .start)
        try c.encode(end, forKey: .end)
        try c.encode(duration, forKey: .duration)
        try c.encode(start_seconds, forKey: .start_seconds)
        try c.encode(end_seconds, forKey: .end_seconds)
        try c.encode(duration_seconds, forKey: .duration_seconds)
        try c.encode(switch_id, forKey: .switch_id)
        try c.encode(option_key, forKey: .option_key)
        try c.encode(nodes, forKey: .nodes)
        try c.encode(meta, forKey: .meta)
    }
}

public struct ResolvedOverlay: Codable, Sendable, Equatable {
    public let overlay_id: String
    public let layer: Int
    public let start: RationalTime
    public let end: RationalTime
    public let duration: RationalTime
    public let start_seconds: Double
    public let end_seconds: Double
    public let duration_seconds: Double
    public let anchor_resolved_by: String
    public let nodes: [ResolvedNode]
    public let meta: [String: JSONValue]

    public var cmTimeRange: CMTimeRange {
        start.cmTimeRange(duration: duration)
    }

    private enum CodingKeys: String, CodingKey {
        case overlay_id, layer, start, end, duration
        case start_seconds, end_seconds, duration_seconds
        case anchor_resolved_by, nodes, meta
    }

    public init(
        overlay_id: String,
        layer: Int,
        start: RationalTime,
        end: RationalTime,
        duration: RationalTime,
        start_seconds: Double? = nil,
        end_seconds: Double? = nil,
        duration_seconds: Double? = nil,
        anchor_resolved_by: String,
        nodes: [ResolvedNode],
        meta: [String: JSONValue] = [:]
    ) {
        self.overlay_id = overlay_id
        self.layer = layer
        self.start = start
        self.end = end
        self.duration = duration
        self.start_seconds = start_seconds ?? start.seconds
        self.end_seconds = end_seconds ?? end.seconds
        self.duration_seconds = duration_seconds ?? duration.seconds
        self.anchor_resolved_by = anchor_resolved_by
        self.nodes = nodes
        self.meta = meta
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.overlay_id = try c.decode(String.self, forKey: .overlay_id)
        self.layer = try c.decode(Int.self, forKey: .layer)
        let s = try c.decode(RationalTime.self, forKey: .start)
        let e = try c.decode(RationalTime.self, forKey: .end)
        let d = try c.decode(RationalTime.self, forKey: .duration)
        self.start = s
        self.end = e
        self.duration = d
        self.start_seconds = try c.decodeIfPresent(Double.self, forKey: .start_seconds) ?? s.seconds
        self.end_seconds = try c.decodeIfPresent(Double.self, forKey: .end_seconds) ?? e.seconds
        self.duration_seconds = try c.decodeIfPresent(Double.self, forKey: .duration_seconds) ?? d.seconds
        self.anchor_resolved_by = try c.decode(String.self, forKey: .anchor_resolved_by)
        self.nodes = try c.decode([ResolvedNode].self, forKey: .nodes)
        self.meta = try c.decodeIfPresent([String: JSONValue].self, forKey: .meta) ?? [:]
    }
}

public struct ResolvedPlan: Codable, Sendable, Equatable {
    public let schema_version: String
    public let film_id: String
    public let fps: RationalTime
    public let width: Int
    public let height: Int
    public let sample_rate: Int
    public let channels: Int
    public let target_lufs: Double
    public let duration: RationalTime
    public let duration_seconds: Double
    public let switches: [ResolvedSwitch]
    public let segments: [ResolvedSegment]
    public let overlays: [ResolvedOverlay]
    public let warnings: [String]

    public var cmDuration: CMTime {
        duration.cmTime
    }

    public init(
        schema_version: String = cutfileSchemaVersion,
        film_id: String,
        fps: RationalTime,
        width: Int,
        height: Int,
        sample_rate: Int,
        channels: Int,
        target_lufs: Double,
        duration: RationalTime,
        duration_seconds: Double? = nil,
        switches: [ResolvedSwitch],
        segments: [ResolvedSegment],
        overlays: [ResolvedOverlay],
        warnings: [String]
    ) {
        self.schema_version = schema_version
        self.film_id = film_id
        self.fps = fps
        self.width = width
        self.height = height
        self.sample_rate = sample_rate
        self.channels = channels
        self.target_lufs = target_lufs
        self.duration = duration
        self.duration_seconds = duration_seconds ?? duration.seconds
        self.switches = switches
        self.segments = segments
        self.overlays = overlays
        self.warnings = warnings
    }
}

// MARK: - Cutfile Container & Semantic Resolver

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
        if sqlite3_open_v2(path, &handle, flags, nil) != SQLITE_OK || handle == nil {
            let msg = handle.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "unknown"
            sqlite3_close(handle)
            throw CutfileError.openFailed(msg)
        }
        self.db = handle
        do {
            try exec("PRAGMA foreign_keys = ON;")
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
            throw CutfileError.invalidHeader("Unsupported Cutfile version \(userVer) (expected \(cutfileUserVersion))")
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

    internal func stripHeadRevisionFromMeta(_ rawMeta: String) -> String {
        guard rawMeta.contains(headRevisionMetaKey),
              let data = rawMeta.data(using: .utf8),
              var dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              dict.removeValue(forKey: headRevisionMetaKey) != nil else {
            return rawMeta
        }
        guard let encoded = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
              let str = String(data: encoded, encoding: .utf8) else {
            return "{}"
        }
        return str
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
            SELECT id, schema_version, root_node_id, width, height, fps_num, fps_den,
                   color_space, sample_rate, channels, target_lufs, meta
            FROM film LIMIT 1
        """)
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else {
            throw CutfileError.queryFailed("No film row found")
        }
        let rawMeta = textCol(stmt, 11) ?? "{}"
        return FilmConfig(
            id: textCol(stmt, 0) ?? "",
            schemaVersion: textCol(stmt, 1) ?? cutfileSchemaVersion,
            rootNodeID: textCol(stmt, 2) ?? "root",
            width: Int(sqlite3_column_int64(stmt, 3)),
            height: Int(sqlite3_column_int64(stmt, 4)),
            fps: RationalTime(sqlite3_column_int64(stmt, 5), sqlite3_column_int64(stmt, 6)),
            colorSpace: textCol(stmt, 7) ?? "rec709",
            sampleRate: Int(sqlite3_column_int64(stmt, 8)),
            channels: Int(sqlite3_column_int64(stmt, 9)),
            targetLufs: sqlite3_column_double(stmt, 10),
            metaJSON: stripHeadRevisionFromMeta(rawMeta)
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
            meta: JSONValue.parseObject(textCol(stmt, 6))
        )
    }

    /// Convenience overload accepting a raw `[switch_id: option_key]` map.
    public func resolve(switches: [String: String]) throws -> ResolvedPlan {
        try resolve(overrides: ResolveOverrides(switches: switches))
    }

    /// Deterministic Cutfile Semantic Resolver (`Sequence + Stack + Switch`).
    /// Produces exact rational time and JSON parity with `SPEC.md`.
    public func resolve(overrides: ResolveOverrides = ResolveOverrides()) throws -> ResolvedPlan {
        let film = try readFilmConfig()
        var warnings: [String] = []

        struct RawNode {
            let id: String
            let parentID: String?
            let overlayID: String?
            let ord: Int
            let kind: String
            let layer: Int
            let optionKey: String?
            let activeOption: String?
            let assetID: String?
            let inTime: RationalTime?
            let outTime: RationalTime?
            let duration: RationalTime?
            let rate: RationalTime
            let opName: String?
            let params: [String: JSONValue]
            let meta: [String: JSONValue]
        }

        // Bulk-load nodes once (ordered deterministically by ord ASC, id ASC)
        var nodesByID: [String: RawNode] = [:]
        var childrenByParent: [String: [RawNode]] = [:]
        var nodesByOverlay: [String: [RawNode]] = [:]

        do {
            let stmt = try prepare("""
                SELECT id, parent_id, overlay_id, ord, kind, layer, option_key, active_option,
                       asset_id, in_num, in_den, out_num, out_den, duration_num, duration_den,
                       rate_num, rate_den, op_name, params, meta
                FROM nodes
                ORDER BY ord ASC, id ASC
            """)
            defer { sqlite3_finalize(stmt) }
            while sqlite3_step(stmt) == SQLITE_ROW {
                let id = textCol(stmt, 0)!
                let parentID = textCol(stmt, 1)
                let overlayID = textCol(stmt, 2)
                let ord = Int(sqlite3_column_int64(stmt, 3))
                let kind = textCol(stmt, 4)!
                let layer = Int(sqlite3_column_int64(stmt, 5))
                let optionKey = textCol(stmt, 6)
                let activeOption = textCol(stmt, 7)
                let assetID = textCol(stmt, 8)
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
                let rate = RationalTime(sqlite3_column_int64(stmt, 15), sqlite3_column_int64(stmt, 16))
                let opName = textCol(stmt, 17)
                let params = JSONValue.parseObject(textCol(stmt, 18))
                let meta = JSONValue.parseObject(textCol(stmt, 19))

                let row = RawNode(
                    id: id,
                    parentID: parentID,
                    overlayID: overlayID,
                    ord: ord,
                    kind: kind,
                    layer: layer,
                    optionKey: optionKey,
                    activeOption: activeOption,
                    assetID: assetID,
                    inTime: inTime,
                    outTime: outTime,
                    duration: duration,
                    rate: rate,
                    opName: opName,
                    params: params,
                    meta: meta
                )
                nodesByID[id] = row
                if let parentID {
                    childrenByParent[parentID, default: []].append(row)
                } else if let overlayID {
                    nodesByOverlay[overlayID, default: []].append(row)
                }
            }
        }

        // Bulk-load latest lock per node_id
        var latestLockByNode: [String: LockRecord] = [:]
        do {
            let stmt = try prepare("""
                SELECT node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta
                FROM locks
                ORDER BY locked_at DESC, rowid DESC
            """)
            defer { sqlite3_finalize(stmt) }
            while sqlite3_step(stmt) == SQLITE_ROW {
                let nodeID = textCol(stmt, 0)!
                if latestLockByNode[nodeID] == nil {
                    latestLockByNode[nodeID] = LockRecord(
                        node_id: nodeID,
                        input_hash: textCol(stmt, 1)!,
                        blob_sha256: textCol(stmt, 2),
                        cached_uri: textCol(stmt, 3),
                        sha256: textCol(stmt, 4)!,
                        locked_at: textCol(stmt, 5)!,
                        meta: JSONValue.parseObject(textCol(stmt, 6))
                    )
                }
            }
        }

        // Lazy cached event lookup (never bulk-loads large transcript tables)
        var eventCache: [String: EventRecord?] = [:]
        func lookupEvent(_ eventID: String) throws -> EventRecord? {
            if let cached = eventCache[eventID] {
                return cached
            }
            let ev = try readEvent(id: eventID)
            eventCache[eventID] = ev
            return ev
        }

        struct ActiveMediaLeaf {
            let nodeID: String
            let assetID: String
            let start: RationalTime
            let end: RationalTime
            let duration: RationalTime
            let inTime: RationalTime
            let outTime: RationalTime?
            let rate: RationalTime
        }

        struct ResolvedNodeSpan {
            let id: String
            let kind: String
            let start: RationalTime
            let end: RationalTime
            let duration: RationalTime
            let mediaLeaves: [ActiveMediaLeaf]
        }

        struct WalkResult {
            let duration: RationalTime
            let segments: [ResolvedSegment]
            let parallelOverlays: [ResolvedOverlay]
            let flatNodes: [ResolvedNode]
            let mediaLeaves: [ActiveMediaLeaf]
            let isMultiSegment: Bool
        }

        var visited = Set<String>()
        var resolvedNodes: [String: ResolvedNodeSpan] = [:]
        var activeSwitches: [ResolvedSwitch] = []

        func walkNode(_ row: RawNode, at start: RationalTime, fallbackDuration: RationalTime? = nil) -> WalkResult {
            if visited.contains(row.id) {
                warnings.append("Cycle detected at node '\(row.id)'")
                return WalkResult(duration: .zero, segments: [], parallelOverlays: [], flatNodes: [], mediaLeaves: [], isMultiSegment: false)
            }
            visited.insert(row.id)
            defer { visited.remove(row.id) }

            let children = childrenByParent[row.id] ?? []

            switch row.kind {
            case "sequence":
                var cursor = start
                var segments: [ResolvedSegment] = []
                var parallelOverlays: [ResolvedOverlay] = []
                var flatNodes: [ResolvedNode] = []
                var mediaLeaves: [ActiveMediaLeaf] = []

                for child in children {
                    let res = walkNode(child, at: cursor)
                    segments.append(contentsOf: res.segments)
                    parallelOverlays.append(contentsOf: res.parallelOverlays)
                    flatNodes.append(contentsOf: res.flatNodes)
                    mediaLeaves.append(contentsOf: res.mediaLeaves)
                    cursor = cursor + res.duration
                }

                let dur = cursor >= start ? (cursor - start) : .zero
                resolvedNodes[row.id] = ResolvedNodeSpan(
                    id: row.id,
                    kind: row.kind,
                    start: start,
                    end: cursor,
                    duration: dur,
                    mediaLeaves: mediaLeaves
                )
                return WalkResult(
                    duration: dur,
                    segments: segments,
                    parallelOverlays: parallelOverlays,
                    flatNodes: flatNodes,
                    mediaLeaves: mediaLeaves,
                    isMultiSegment: true
                )

            case "stack":
                var childEntries: [(row: RawNode, res: WalkResult, switchRange: Range<Int>)] = []
                var maxChildDur = RationalTime.zero
                var allMediaLeaves: [ActiveMediaLeaf] = []
                var nestedParallelOverlays: [ResolvedOverlay] = []

                for child in children {
                    let swStart = activeSwitches.count
                    let res = walkNode(child, at: start)
                    let swEnd = activeSwitches.count
                    childEntries.append((child, res, swStart..<swEnd))
                    if res.duration > maxChildDur {
                        maxChildDur = res.duration
                    }
                    allMediaLeaves.append(contentsOf: res.mediaLeaves)
                    nestedParallelOverlays.append(contentsOf: res.parallelOverlays)
                }

                let dur: RationalTime = {
                    if let explicit = row.duration {
                        return max(.zero, explicit)
                    }
                    return max(.zero, maxChildDur)
                }()
                let end = start + dur

                // Expand zero-duration sibling switches (e.g. color grade switch inside a stack) to the stack span
                if dur > .zero {
                    for entry in childEntries {
                        for idx in entry.switchRange {
                            let sw = activeSwitches[idx]
                            if sw.start == start && sw.end == start {
                                activeSwitches[idx] = ResolvedSwitch(
                                    switch_id: sw.switch_id,
                                    active_option: sw.active_option,
                                    default_option: sw.default_option,
                                    options: sw.options,
                                    start: sw.start,
                                    end: end,
                                    start_seconds: sw.start.seconds,
                                    end_seconds: end.seconds,
                                    meta: sw.meta
                                )
                            }
                        }
                    }
                }

                resolvedNodes[row.id] = ResolvedNodeSpan(
                    id: row.id,
                    kind: row.kind,
                    start: start,
                    end: end,
                    duration: dur,
                    mediaLeaves: allMediaLeaves
                )

                // Check if any child expands into a sequence / multi-segment spine
                if let primaryIndex = childEntries.firstIndex(where: { $0.res.isMultiSegment }) {
                    let primary = childEntries[primaryIndex]
                    var parallelOverlays = nestedParallelOverlays
                    for (idx, entry) in childEntries.enumerated() where idx != primaryIndex {
                        let ovLayer = entry.row.layer != 0 ? entry.row.layer : 10
                        if entry.res.isMultiSegment {
                            for seg in entry.res.segments where !seg.nodes.isEmpty {
                                parallelOverlays.append(ResolvedOverlay(
                                    overlay_id: "__stack_\(entry.row.id)_\(seg.segment_id)",
                                    layer: ovLayer,
                                    start: seg.start,
                                    end: seg.end,
                                    duration: seg.duration,
                                    start_seconds: seg.start_seconds,
                                    end_seconds: seg.end_seconds,
                                    duration_seconds: seg.duration_seconds,
                                    anchor_resolved_by: "stack",
                                    nodes: seg.nodes,
                                    meta: seg.meta
                                ))
                            }
                        } else if !entry.res.flatNodes.isEmpty {
                            parallelOverlays.append(ResolvedOverlay(
                                overlay_id: "__stack_\(entry.row.id)",
                                layer: ovLayer,
                                start: start,
                                end: end,
                                duration: dur,
                                start_seconds: start.seconds,
                                end_seconds: end.seconds,
                                duration_seconds: dur.seconds,
                                anchor_resolved_by: "stack",
                                nodes: entry.res.flatNodes,
                                meta: entry.row.meta
                            ))
                        }
                    }
                    let allFlat = childEntries.flatMap { $0.res.flatNodes }
                    return WalkResult(
                        duration: dur,
                        segments: primary.res.segments,
                        parallelOverlays: parallelOverlays,
                        flatNodes: allFlat,
                        mediaLeaves: allMediaLeaves,
                        isMultiSegment: true
                    )
                }

                let allFlat = childEntries.flatMap { $0.res.flatNodes }
                if children.isEmpty && row.duration == nil {
                    return WalkResult(
                        duration: .zero,
                        segments: [],
                        parallelOverlays: nestedParallelOverlays,
                        flatNodes: [],
                        mediaLeaves: [],
                        isMultiSegment: false
                    )
                }

                let seg = ResolvedSegment(
                    segment_id: row.id,
                    start: start,
                    end: end,
                    duration: dur,
                    start_seconds: start.seconds,
                    end_seconds: end.seconds,
                    duration_seconds: dur.seconds,
                    switch_id: nil,
                    option_key: nil,
                    nodes: allFlat,
                    meta: row.meta
                )
                return WalkResult(
                    duration: dur,
                    segments: [seg],
                    parallelOverlays: nestedParallelOverlays,
                    flatNodes: allFlat,
                    mediaLeaves: allMediaLeaves,
                    isMultiSegment: false
                )

            case "switch":
                guard !children.isEmpty else {
                    warnings.append("Switch '\(row.id)' has no options")
                    resolvedNodes[row.id] = ResolvedNodeSpan(
                        id: row.id,
                        kind: row.kind,
                        start: start,
                        end: start,
                        duration: .zero,
                        mediaLeaves: []
                    )
                    return WalkResult(duration: .zero, segments: [], parallelOverlays: [], flatNodes: [], mediaLeaves: [], isMultiSegment: false)
                }

                let optionKeys = children.map { $0.optionKey ?? $0.id }
                let defaultOption = row.activeOption ?? optionKeys[0]
                let requested = overrides.switches[row.id]
                let desiredKey = requested ?? defaultOption

                let chosenChild: RawNode
                let chosenKey: String
                if let exactIdx = optionKeys.firstIndex(of: desiredKey) {
                    chosenChild = children[exactIdx]
                    chosenKey = optionKeys[exactIdx]
                } else {
                    if let requested {
                        warnings.append(
                            "Switch '\(row.id)': requested option '\(requested)' not found; falling back to '\(defaultOption)'"
                        )
                    } else {
                        warnings.append(
                            "Switch '\(row.id)': active_option '\(defaultOption)' not found; falling back to '\(optionKeys[0])'"
                        )
                    }
                    if let defaultIdx = optionKeys.firstIndex(of: defaultOption) {
                        chosenChild = children[defaultIdx]
                        chosenKey = optionKeys[defaultIdx]
                    } else {
                        chosenChild = children[0]
                        chosenKey = optionKeys[0]
                    }
                }

                // Reserve slot so outer switches appear in deterministic pre-order before nested switches
                let switchIndex = activeSwitches.count
                activeSwitches.append(ResolvedSwitch(
                    switch_id: row.id,
                    active_option: chosenKey,
                    default_option: defaultOption,
                    options: optionKeys,
                    start: start,
                    end: start,
                    meta: row.meta
                ))

                let childRes = walkNode(chosenChild, at: start, fallbackDuration: fallbackDuration)
                let reportedDur = (childRes.duration == .zero && fallbackDuration != nil)
                    ? fallbackDuration!
                    : childRes.duration
                let end = start + reportedDur

                activeSwitches[switchIndex] = ResolvedSwitch(
                    switch_id: row.id,
                    active_option: chosenKey,
                    default_option: defaultOption,
                    options: optionKeys,
                    start: start,
                    end: end,
                    start_seconds: start.seconds,
                    end_seconds: end.seconds,
                    meta: row.meta
                )

                resolvedNodes[row.id] = ResolvedNodeSpan(
                    id: row.id,
                    kind: row.kind,
                    start: start,
                    end: start + childRes.duration,
                    duration: childRes.duration,
                    mediaLeaves: childRes.mediaLeaves
                )

                var segments = childRes.segments
                if segments.count == 1 && segments[0].switch_id == nil {
                    let s = segments[0]
                    segments[0] = ResolvedSegment(
                        segment_id: s.segment_id,
                        start: s.start,
                        end: s.end,
                        duration: s.duration,
                        start_seconds: s.start_seconds,
                        end_seconds: s.end_seconds,
                        duration_seconds: s.duration_seconds,
                        switch_id: row.id,
                        option_key: chosenKey,
                        nodes: s.nodes,
                        meta: s.meta
                    )
                }

                return WalkResult(
                    duration: childRes.duration,
                    segments: segments,
                    parallelOverlays: childRes.parallelOverlays,
                    flatNodes: childRes.flatNodes,
                    mediaLeaves: childRes.mediaLeaves,
                    isMultiSegment: childRes.isMultiSegment
                )

            default:
                // Leaf & op nodes: 'media', 'card', 'code', '3d', 'gen', 'op'
                var inputNodes: [ResolvedNode] = []
                var childParallelOverlays: [ResolvedOverlay] = []
                var mediaLeaves: [ActiveMediaLeaf] = []
                var firstChildDur: RationalTime?

                for child in children {
                    let childRes = walkNode(child, at: start, fallbackDuration: fallbackDuration)
                    if firstChildDur == nil {
                        firstChildDur = childRes.duration
                    }
                    inputNodes.append(contentsOf: childRes.flatNodes)
                    childParallelOverlays.append(contentsOf: childRes.parallelOverlays)
                    mediaLeaves.append(contentsOf: childRes.mediaLeaves)
                }

                let dur: RationalTime = {
                    if let explicit = row.duration {
                        return max(.zero, explicit)
                    }
                    if let tIn = row.inTime, let tOut = row.outTime {
                        return max(.zero, (tOut - tIn) / row.rate)
                    }
                    if row.kind == "op", let childDur = firstChildDur {
                        return max(.zero, childDur)
                    }
                    return .zero
                }()
                let end = start + dur

                if row.kind == "media", let assetID = row.assetID, let tIn = row.inTime {
                    mediaLeaves.append(ActiveMediaLeaf(
                        nodeID: row.id,
                        assetID: assetID,
                        start: start,
                        end: end,
                        duration: dur,
                        inTime: tIn,
                        outTime: row.outTime,
                        rate: row.rate
                    ))
                }

                resolvedNodes[row.id] = ResolvedNodeSpan(
                    id: row.id,
                    kind: row.kind,
                    start: start,
                    end: end,
                    duration: dur,
                    mediaLeaves: mediaLeaves
                )

                let resolvedNode = ResolvedNode(
                    id: row.id,
                    kind: row.kind,
                    layer: row.layer,
                    asset_id: row.assetID,
                    in: row.inTime,
                    out: row.outTime,
                    duration: row.duration,
                    rate: row.rate,
                    op_name: row.opName,
                    params: row.params,
                    inputs: inputNodes,
                    lock: latestLockByNode[row.id],
                    meta: row.meta
                )

                let seg = ResolvedSegment(
                    segment_id: row.id,
                    start: start,
                    end: end,
                    duration: dur,
                    start_seconds: start.seconds,
                    end_seconds: end.seconds,
                    duration_seconds: dur.seconds,
                    switch_id: nil,
                    option_key: nil,
                    nodes: [resolvedNode],
                    meta: row.meta
                )

                return WalkResult(
                    duration: dur,
                    segments: [seg],
                    parallelOverlays: childParallelOverlays,
                    flatNodes: [resolvedNode],
                    mediaLeaves: mediaLeaves,
                    isMultiSegment: false
                )
            }
        }

        guard let rootNode = nodesByID[film.rootNodeID] else {
            throw CutfileError.resolutionFailed("Root node '\(film.rootNodeID)' not found")
        }

        let rootResult = walkNode(rootNode, at: .zero)

        // Overlay anchor resolution (exact rational math per SPEC.md)
        func resolveAnchor(
            overlayID: String,
            refNodeID: String,
            eventID: String?,
            edge: String,
            offset: RationalTime,
            fallbackOffset: RationalTime?
        ) throws -> (time: RationalTime, resolvedBy: String)? {
            guard let ref = resolvedNodes[refNodeID] else {
                // Referenced node is inside an inactive switch option — skip cleanly
                return nil
            }

            if let eventID {
                if let ev = try lookupEvent(eventID) {
                    if let leaf = ref.mediaLeaves.first(where: { leaf in
                        guard leaf.assetID == ev.assetID else { return false }
                        let leafOut = leaf.outTime ?? (leaf.inTime + leaf.duration * leaf.rate)
                        return ev.inTime >= leaf.inTime && ev.outTime <= leafOut
                    }) {
                        let evPoint = (edge == "end") ? ev.outTime : ev.inTime
                        let localOffset = (evPoint - leaf.inTime) / leaf.rate
                        let anchorTime = leaf.start + localOffset + offset
                        return (anchorTime, "event")
                    }
                    warnings.append(
                        "Overlay '\(overlayID)': event '\(eventID)' not covered by active media under node '\(refNodeID)'"
                    )
                } else {
                    warnings.append("Overlay '\(overlayID)': event '\(eventID)' not found")
                }

                if let fb = fallbackOffset {
                    return (ref.start + fb, "fallback")
                }
                let base = (edge == "end") ? ref.end : ref.start
                return (base + offset, "edge")
            }

            let base = (edge == "end") ? ref.end : ref.start
            return (base + offset, "edge")
        }

        var overlays: [ResolvedOverlay] = rootResult.parallelOverlays

        do {
            let ovStmt = try prepare("""
                SELECT id, layer, start_ref_node_id, start_event_id, start_edge,
                       start_offset_num, start_offset_den, start_fallback_num, start_fallback_den,
                       duration_num, duration_den, end_ref_node_id, end_event_id, end_edge,
                       end_offset_num, end_offset_den, meta
                FROM overlays
                ORDER BY layer ASC, id ASC
            """)
            defer { sqlite3_finalize(ovStmt) }

            while sqlite3_step(ovStmt) == SQLITE_ROW {
                let ovID = textCol(ovStmt, 0)!
                let layer = Int(sqlite3_column_int64(ovStmt, 1))
                let startRefNodeID = textCol(ovStmt, 2)!
                let startEventID = textCol(ovStmt, 3)
                let startEdge = textCol(ovStmt, 4) ?? "start"
                let startOffset = RationalTime(sqlite3_column_int64(ovStmt, 5), sqlite3_column_int64(ovStmt, 6))
                let startFallback: RationalTime? = {
                    if let n = int64Col(ovStmt, 7), let d = int64Col(ovStmt, 8) { return RationalTime(n, d) }
                    return nil
                }()
                let explicitDuration: RationalTime? = {
                    if let n = int64Col(ovStmt, 9), let d = int64Col(ovStmt, 10) { return RationalTime(n, d) }
                    return nil
                }()
                let endRefNodeID = textCol(ovStmt, 11)
                let endEventID = textCol(ovStmt, 12)
                let endEdge = textCol(ovStmt, 13) ?? "end"
                let endOffset = RationalTime(sqlite3_column_int64(ovStmt, 14), sqlite3_column_int64(ovStmt, 15))
                let overlayMeta = JSONValue.parseObject(textCol(ovStmt, 16))

                guard let startAnchor = try resolveAnchor(
                    overlayID: ovID,
                    refNodeID: startRefNodeID,
                    eventID: startEventID,
                    edge: startEdge,
                    offset: startOffset,
                    fallbackOffset: startFallback
                ) else {
                    continue
                }

                let rawEndTime: RationalTime
                if let endRefNodeID {
                    if let endAnchor = try resolveAnchor(
                        overlayID: ovID,
                        refNodeID: endRefNodeID,
                        eventID: endEventID,
                        edge: endEdge,
                        offset: endOffset,
                        fallbackOffset: nil
                    ) {
                        rawEndTime = endAnchor.time
                    } else if let dur = explicitDuration {
                        warnings.append(
                            "Overlay '\(ovID)': end_ref_node_id '\(endRefNodeID)' not active; falling back to duration"
                        )
                        rawEndTime = startAnchor.time + dur
                    } else {
                        warnings.append(
                            "Overlay '\(ovID)': end_ref_node_id '\(endRefNodeID)' not active; skipping"
                        )
                        continue
                    }
                } else if let dur = explicitDuration {
                    rawEndTime = startAnchor.time + dur
                } else {
                    warnings.append("Overlay '\(ovID)' has neither duration nor end_ref_node_id")
                    continue
                }

                let clampedStart = max(.zero, startAnchor.time)
                let clampedEnd = max(clampedStart, rawEndTime)
                let ovDuration = clampedEnd - clampedStart

                let topNodes = nodesByOverlay[ovID] ?? []
                if topNodes.isEmpty {
                    warnings.append("Overlay '\(ovID)' has no attached nodes")
                    continue
                }

                var resolvedOvNodes: [ResolvedNode] = []
                for top in topNodes {
                    let ovRes = walkNode(top, at: clampedStart, fallbackDuration: ovDuration)
                    resolvedOvNodes.append(contentsOf: ovRes.flatNodes)
                }

                if resolvedOvNodes.isEmpty {
                    continue
                }

                overlays.append(ResolvedOverlay(
                    overlay_id: ovID,
                    layer: layer,
                    start: clampedStart,
                    end: clampedEnd,
                    duration: ovDuration,
                    start_seconds: clampedStart.seconds,
                    end_seconds: clampedEnd.seconds,
                    duration_seconds: ovDuration.seconds,
                    anchor_resolved_by: startAnchor.resolvedBy,
                    nodes: resolvedOvNodes,
                    meta: overlayMeta
                ))
            }
        }

        overlays.sort { lhs, rhs in
            if lhs.layer != rhs.layer { return lhs.layer < rhs.layer }
            return lhs.overlay_id < rhs.overlay_id
        }

        var totalDuration = rootResult.duration
        for ov in overlays where ov.end > totalDuration {
            let isPureColorPass = !ov.nodes.isEmpty && ov.nodes.allSatisfy {
                $0.kind == "op" && ($0.op_name?.hasPrefix("color.") ?? false)
            }
            if isPureColorPass { continue }
            totalDuration = ov.end
        }

        return ResolvedPlan(
            schema_version: film.schemaVersion,
            film_id: film.id,
            fps: film.fps,
            width: film.width,
            height: film.height,
            sample_rate: film.sampleRate,
            channels: film.channels,
            target_lufs: film.targetLufs,
            duration: totalDuration,
            duration_seconds: totalDuration.seconds,
            switches: activeSwitches,
            segments: rootResult.segments,
            overlays: overlays,
            warnings: warnings
        )
    }
}
