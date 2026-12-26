/**
 * Exact rational time arithmetic for Cutfile (.cut).
 * Canonical representation: { num: bigint, den: bigint } with den > 0 and gcd(|num|, den) == 1.
 * Maps 1:1 to Apple CMTime and guarantees zero floating-point frame/sample drift.
 */

export interface Rational {
  readonly num: number;
  readonly den: number;
}

function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export class RationalTime {
  readonly num: bigint;
  readonly den: bigint;

  constructor(num: bigint | number, den: bigint | number = 1n) {
    let n = typeof num === "bigint" ? num : BigInt(Math.trunc(num));
    let d = typeof den === "bigint" ? den : BigInt(Math.trunc(den));
    if (d === 0n) {
      throw new RangeError("RationalTime denominator cannot be zero");
    }
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcdBig(n, d);
    this.num = n / g;
    this.den = d / g;
  }

  static readonly ZERO = new RationalTime(0n, 1n);
  static readonly ONE = new RationalTime(1n, 1n);

  static from(r: Rational | RationalTime | [number, number]): RationalTime {
    if (r instanceof RationalTime) return r;
    if (Array.isArray(r)) return new RationalTime(r[0], r[1]);
    return new RationalTime(r.num, r.den);
  }

  /**
   * Deterministically quantize decimal seconds onto a rational grid (default 48000 Hz audio ticks).
   */
  static fromSeconds(seconds: number, timescale = 48000): RationalTime {
    return new RationalTime(Math.round(seconds * timescale), timescale);
  }

  add(other: RationalTime): RationalTime {
    return new RationalTime(
      this.num * other.den + other.num * this.den,
      this.den * other.den
    );
  }

  sub(other: RationalTime): RationalTime {
    return new RationalTime(
      this.num * other.den - other.num * this.den,
      this.den * other.den
    );
  }

  mul(other: RationalTime): RationalTime {
    return new RationalTime(this.num * other.num, this.den * other.den);
  }

  div(other: RationalTime): RationalTime {
    if (other.num === 0n) {
      throw new RangeError("RationalTime division by zero");
    }
    return new RationalTime(this.num * other.den, this.den * other.num);
  }

  cmp(other: RationalTime): -1 | 0 | 1 {
    const lhs = this.num * other.den;
    const rhs = other.num * this.den;
    if (lhs < rhs) return -1;
    if (lhs > rhs) return 1;
    return 0;
  }

  eq(other: RationalTime): boolean {
    return this.num === other.num && this.den === other.den;
  }

  lt(other: RationalTime): boolean {
    return this.cmp(other) < 0;
  }

  lte(other: RationalTime): boolean {
    return this.cmp(other) <= 0;
  }

  gt(other: RationalTime): boolean {
    return this.cmp(other) > 0;
  }

  gte(other: RationalTime): boolean {
    return this.cmp(other) >= 0;
  }

  max(other: RationalTime): RationalTime {
    return this.gte(other) ? this : other;
  }

  min(other: RationalTime): RationalTime {
    return this.lte(other) ? this : other;
  }

  toSeconds(): number {
    return Number(this.num) / Number(this.den);
  }

  /** Exact sample index rounded to nearest integer sample at `sampleRate`. */
  toSamples(sampleRate: number): number {
    const sr = BigInt(sampleRate);
    // Half-away-from-zero rounding: (2 * num * sr +/- den) / (2 * den)
    const scaled = this.num * sr;
    const twice = scaled * 2n;
    const adj = twice >= 0n ? twice + this.den : twice - this.den;
    return Number(adj / (2n * this.den));
  }

  /** Exact frame index rounded to nearest integer frame at rational `fps`. */
  toFrames(fps: RationalTime): number {
    const prod = this.mul(fps);
    const twice = prod.num * 2n;
    const adj = twice >= 0n ? twice + prod.den : twice - prod.den;
    return Number(adj / (2n * prod.den));
  }

  toTuple(): [number, number] {
    return [Number(this.num), Number(this.den)];
  }

  toJSON(): [number, number] {
    return this.toTuple();
  }

  toObject(): Rational {
    return { num: Number(this.num), den: Number(this.den) };
  }

  toString(): string {
    return `${this.num}/${this.den}`;
  }
}
