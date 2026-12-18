import CoreMedia
import Foundation

/// Exact rational time (`num / den`, `den > 0`, reduced by GCD).
/// Maps 1:1 to Apple `CMTime` and matches Cutfile's TypeScript `RationalTime`.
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
        let g = Self.gcd(n < 0 ? -n : n, d)
        self.num = n / g
        self.den = d / g
    }

    private static func gcd(_ a: Int64, _ b: Int64) -> Int64 {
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

    public static func + (lhs: RationalTime, rhs: RationalTime) -> RationalTime {
        RationalTime(lhs.num * rhs.den + rhs.num * lhs.den, lhs.den * rhs.den)
    }

    public static func - (lhs: RationalTime, rhs: RationalTime) -> RationalTime {
        RationalTime(lhs.num * rhs.den - rhs.num * lhs.den, lhs.den * rhs.den)
    }

    public static func * (lhs: RationalTime, rhs: RationalTime) -> RationalTime {
        RationalTime(lhs.num * rhs.num, lhs.den * rhs.den)
    }

    public static func / (lhs: RationalTime, rhs: RationalTime) -> RationalTime {
        precondition(rhs.num != 0, "RationalTime division by zero")
        return RationalTime(lhs.num * rhs.den, lhs.den * rhs.num)
    }

    public static func < (lhs: RationalTime, rhs: RationalTime) -> Bool {
        lhs.num * rhs.den < rhs.num * lhs.den
    }

    public var tuple: [Int64] { [num, den] }

    public var description: String { "\(num)/\(den)" }

    public init(from decoder: Decoder) throws {
        var c = try decoder.unkeyedContainer()
        let n = try c.decode(Int64.self)
        let d = try c.decode(Int64.self)
        self.init(n, d)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.unkeyedContainer()
        try c.encode(num)
        try c.encode(den)
    }
}
