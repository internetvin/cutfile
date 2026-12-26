import CoreMedia
import Foundation

/// Exact rational time (`num / den`, `den > 0`, reduced by GCD).
/// Maps 1:1 to Apple `CMTime` and matches Cutfile's exact rational contract (`{ "num": Int64, "den": Int64 }`).
public struct RationalTime: Equatable, Hashable, Comparable, Codable, Sendable, CustomStringConvertible {
    public let num: Int64
    public let den: Int64

    public static let zero = RationalTime(0, 1)
    public static let one = RationalTime(1, 1)

    public init(_ num: Int64, _ den: Int64 = 1) {
        precondition(den != 0, "RationalTime denominator cannot be zero")
        var n = num
        var d = den
        if d < 0 {
            n = -n
            d = -d
        }
        if n == 0 {
            self.num = 0
            self.den = 1
            return
        }
        let g = Self.gcd(n.magnitude, d.magnitude)
        self.num = n / Int64(g)
        self.den = d / Int64(g)
    }

    /// Construct an exact `RationalTime` from a CoreMedia `CMTime`.
    /// Non-numeric or invalid `CMTime` values resolve to `.zero`.
    public init(cmTime: CMTime) {
        guard cmTime.isValid, cmTime.isNumeric, cmTime.timescale > 0 else {
            self.init(0, 1)
            return
        }
        self.init(cmTime.value, Int64(cmTime.timescale))
    }

    private static func gcd(_ a: UInt64, _ b: UInt64) -> UInt64 {
        var x = a
        var y = b
        while y != 0 {
            let t = x % y
            x = y
            y = t
        }
        return x == 0 ? 1 : x
    }

    public var seconds: Double {
        Double(num) / Double(den)
    }

    /// Direct bridge into CoreMedia `CMTime` for AVFoundation / Metal playback.
    public var cmTime: CMTime {
        if den <= Int64(Int32.max) {
            return CMTime(value: num, timescale: CMTimeScale(den))
        }
        let ticks = Int64((Double(num) / Double(den) * 48_000.0).rounded())
        return CMTime(value: ticks, timescale: 48_000)
    }

    /// Build a CoreMedia `CMTimeRange` starting at `self` with exact rational `duration`.
    public func cmTimeRange(duration: RationalTime) -> CMTimeRange {
        CMTimeRange(start: cmTime, duration: duration.cmTime)
    }

    /// Build a CoreMedia `CMTimeRange` from exact rational `[start, end]`.
    public static func cmTimeRange(start: RationalTime, end: RationalTime) -> CMTimeRange {
        let dur = end >= start ? (end - start) : .zero
        return CMTimeRange(start: start.cmTime, duration: dur.cmTime)
    }

    public static prefix func - (value: RationalTime) -> RationalTime {
        RationalTime(-value.num, value.den)
    }

    public static func + (lhs: RationalTime, rhs: RationalTime) -> RationalTime {
        let g = Int64(gcd(lhs.den.magnitude, rhs.den.magnitude))
        let lhsScale = rhs.den / g
        let rhsScale = lhs.den / g
        return RationalTime(lhs.num * lhsScale + rhs.num * rhsScale, lhs.den * lhsScale)
    }

    public static func - (lhs: RationalTime, rhs: RationalTime) -> RationalTime {
        let g = Int64(gcd(lhs.den.magnitude, rhs.den.magnitude))
        let lhsScale = rhs.den / g
        let rhsScale = lhs.den / g
        return RationalTime(lhs.num * lhsScale - rhs.num * rhsScale, lhs.den * lhsScale)
    }

    public static func * (lhs: RationalTime, rhs: RationalTime) -> RationalTime {
        let g1 = Int64(gcd(lhs.num.magnitude, rhs.den.magnitude))
        let g2 = Int64(gcd(rhs.num.magnitude, lhs.den.magnitude))
        return RationalTime((lhs.num / g1) * (rhs.num / g2), (lhs.den / g2) * (rhs.den / g1))
    }

    public static func / (lhs: RationalTime, rhs: RationalTime) -> RationalTime {
        precondition(rhs.num != 0, "RationalTime division by zero")
        let g1 = Int64(gcd(lhs.num.magnitude, rhs.num.magnitude))
        let g2 = Int64(gcd(lhs.den.magnitude, rhs.den.magnitude))
        return RationalTime((lhs.num / g1) * (rhs.den / g2), (lhs.den / g2) * (rhs.num / g1))
    }

    public static func < (lhs: RationalTime, rhs: RationalTime) -> Bool {
        let a = lhs.num.multipliedFullWidth(by: rhs.den)
        let b = rhs.num.multipliedFullWidth(by: lhs.den)
        if a.high != b.high {
            return a.high < b.high
        }
        return a.low < b.low
    }

    public var tuple: [Int64] { [num, den] }

    public var description: String { "\(num)/\(den)" }

    private enum CodingKeys: String, CodingKey {
        case num
        case den
    }

    /// Decodes both canonical `{ "num": Int64, "den": Int64 }` objects and `[Int64, Int64]` tuples.
    public init(from decoder: Decoder) throws {
        if let keyed = try? decoder.container(keyedBy: CodingKeys.self),
           let n = try? keyed.decode(Int64.self, forKey: .num),
           let d = try? keyed.decode(Int64.self, forKey: .den) {
            guard d != 0 else {
                throw DecodingError.dataCorruptedError(
                    forKey: .den,
                    in: keyed,
                    debugDescription: "RationalTime denominator cannot be zero"
                )
            }
            self.init(n, d)
            return
        }
        var unkeyed = try decoder.unkeyedContainer()
        let n = try unkeyed.decode(Int64.self)
        let d = try unkeyed.decode(Int64.self)
        guard d != 0 else {
            throw DecodingError.dataCorruptedError(
                in: unkeyed,
                debugDescription: "RationalTime denominator cannot be zero"
            )
        }
        self.init(n, d)
    }

    /// Encodes as canonical Cutfile JSON object `{ "num": ..., "den": ... }`.
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(num, forKey: .num)
        try c.encode(den, forKey: .den)
    }
}
