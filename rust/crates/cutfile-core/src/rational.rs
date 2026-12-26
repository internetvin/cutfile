//! Exact rational time arithmetic for Cutfile (`.cut`).
//!
//! Canonical representation: `num / den` with `den > 0` and `gcd(|num|, den) == 1`.
//! All intermediate arithmetic uses `i128` / `u128` with GCD reduction so multi-hour
//! timelines never overflow `i64` and never accumulate floating-point drift.

use std::cmp::Ordering;
use std::fmt;
use std::hash::{Hash, Hasher};
use std::ops::{Add, AddAssign, Div, DivAssign, Mul, MulAssign, Neg, Sub, SubAssign};

use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::ser::SerializeStruct;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

fn gcd_u128(mut a: u128, mut b: u128) -> u128 {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    if a == 0 {
        1
    } else {
        a
    }
}

/// Exact rational timestamp, duration, rate, or offset (`num / den`, `den > 0`).
///
/// Serializes to JSON as `{ "num": num, "den": den }` matching the Cutfile
/// contract, and accepts either `{ "num": num, "den": den }` or `[num, den]`
/// when deserializing.
#[derive(Clone, Copy, Debug)]
pub struct RationalTime {
    pub num: i64,
    pub den: i64,
}

impl RationalTime {
    pub const ZERO: Self = Self { num: 0, den: 1 };
    pub const ONE: Self = Self { num: 1, den: 1 };

    /// Construct a normalized `RationalTime` (`den > 0`, reduced by GCD).
    ///
    /// # Panics
    /// Panics if `den == 0` or if the reduced value cannot fit in `i64`.
    pub fn new(num: i64, den: i64) -> Self {
        Self::try_new(num, den).expect("invalid RationalTime (zero denominator or i64 overflow)")
    }

    /// Fallible constructor returning `None` if `den == 0` or reduced values overflow `i64`.
    pub fn try_new(num: i64, den: i64) -> Option<Self> {
        Self::try_from_i128(num as i128, den as i128)
    }

    /// Construct from `i128` numerator and denominator, reducing by GCD before narrowing to `i64`.
    ///
    /// # Panics
    /// Panics if `den == 0` or if the reduced fraction overflows `i64`.
    pub fn from_i128(num: i128, den: i128) -> Self {
        Self::try_from_i128(num, den)
            .expect("invalid RationalTime (zero denominator or i64 overflow)")
    }

    /// Fallible `i128` constructor with GCD reduction before narrowing to `i64`.
    pub fn try_from_i128(mut num: i128, mut den: i128) -> Option<Self> {
        if den == 0 {
            return None;
        }
        if num == 0 {
            return Some(Self::ZERO);
        }
        if den < 0 {
            num = num.checked_neg()?;
            den = den.checked_neg()?;
        }
        let g = gcd_u128(num.unsigned_abs(), den.unsigned_abs()) as i128;
        let rn = i64::try_from(num / g).ok()?;
        let rd = i64::try_from(den / g).ok()?;
        Some(Self { num: rn, den: rd })
    }

    /// Deterministically quantize decimal seconds onto an integer rational grid
    /// (e.g. `timescale = 48000` for audio ticks).
    pub fn from_seconds(seconds: f64, timescale: i64) -> Self {
        let num = (seconds * (timescale as f64)).round() as i64;
        Self::new(num, timescale)
    }

    /// Return a normalized copy of this rational (useful if fields were manually constructed).
    pub fn normalized(self) -> Self {
        Self::new(self.num, self.den)
    }

    /// Return `(num, den)` tuple.
    pub const fn to_tuple(self) -> (i64, i64) {
        (self.num, self.den)
    }

    /// Convert to floating-point seconds (`num as f64 / den as f64`).
    pub fn to_seconds(self) -> f64 {
        (self.num as f64) / (self.den as f64)
    }

    /// Exact sample index rounded half-away-from-zero to nearest integer sample at `sample_rate`.
    ///
    /// Matches TypeScript `RationalTime.toSamples(sampleRate)`.
    pub fn to_samples(self, sample_rate: impl Into<i64>) -> i64 {
        let n = self.num as i128;
        let d = self.den as i128;
        let sr = sample_rate.into() as i128;
        let twice = n * sr * 2;
        let adj = if twice >= 0 { twice + d } else { twice - d };
        (adj / (2 * d)) as i64
    }

    /// Exact frame index rounded half-away-from-zero to nearest integer frame at rational `fps`.
    ///
    /// Matches TypeScript `RationalTime.toFrames(fps)`.
    pub fn to_frames(self, fps: RationalTime) -> i64 {
        let n = (self.num as i128) * (fps.num as i128);
        let d = (self.den as i128) * (fps.den as i128);
        let twice = n * 2;
        let adj = if twice >= 0 { twice + d } else { twice - d };
        (adj / (2 * d)) as i64
    }

    pub const fn is_zero(self) -> bool {
        self.num == 0
    }

    pub const fn is_positive(self) -> bool {
        self.num > 0
    }

    pub const fn is_negative(self) -> bool {
        self.num < 0
    }

    pub fn abs(self) -> Self {
        Self::from_i128((self.num as i128).abs(), self.den as i128)
    }
}

impl Default for RationalTime {
    fn default() -> Self {
        Self::ZERO
    }
}

impl PartialEq for RationalTime {
    fn eq(&self, other: &Self) -> bool {
        (self.num as i128) * (other.den as i128) == (other.num as i128) * (self.den as i128)
    }
}

impl Eq for RationalTime {}

impl Hash for RationalTime {
    fn hash<H: Hasher>(&self, state: &mut H) {
        let n = self.normalized();
        n.num.hash(state);
        n.den.hash(state);
    }
}

impl Ord for RationalTime {
    fn cmp(&self, other: &Self) -> Ordering {
        let lhs = (self.num as i128) * (other.den as i128);
        let rhs = (other.num as i128) * (self.den as i128);
        lhs.cmp(&rhs)
    }
}

impl PartialOrd for RationalTime {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Add for RationalTime {
    type Output = Self;

    fn add(self, rhs: Self) -> Self::Output {
        let g = gcd_u128(self.den.unsigned_abs() as u128, rhs.den.unsigned_abs() as u128) as i128;
        let lhs_den_g = (self.den as i128) / g;
        let rhs_den_g = (rhs.den as i128) / g;
        let num = (self.num as i128) * rhs_den_g + (rhs.num as i128) * lhs_den_g;
        let den = lhs_den_g * (rhs.den as i128);
        Self::from_i128(num, den)
    }
}

impl AddAssign for RationalTime {
    fn add_assign(&mut self, rhs: Self) {
        *self = *self + rhs;
    }
}

impl Sub for RationalTime {
    type Output = Self;

    fn sub(self, rhs: Self) -> Self::Output {
        let g = gcd_u128(self.den.unsigned_abs() as u128, rhs.den.unsigned_abs() as u128) as i128;
        let lhs_den_g = (self.den as i128) / g;
        let rhs_den_g = (rhs.den as i128) / g;
        let num = (self.num as i128) * rhs_den_g - (rhs.num as i128) * lhs_den_g;
        let den = lhs_den_g * (rhs.den as i128);
        Self::from_i128(num, den)
    }
}

impl SubAssign for RationalTime {
    fn sub_assign(&mut self, rhs: Self) {
        *self = *self - rhs;
    }
}

impl Mul for RationalTime {
    type Output = Self;

    fn mul(self, rhs: Self) -> Self::Output {
        let g1 = gcd_u128(self.num.unsigned_abs() as u128, rhs.den.unsigned_abs() as u128) as i128;
        let g2 = gcd_u128(rhs.num.unsigned_abs() as u128, self.den.unsigned_abs() as u128) as i128;
        let num = ((self.num as i128) / g1) * ((rhs.num as i128) / g2);
        let den = ((self.den as i128) / g2) * ((rhs.den as i128) / g1);
        Self::from_i128(num, den)
    }
}

impl MulAssign for RationalTime {
    fn mul_assign(&mut self, rhs: Self) {
        *self = *self * rhs;
    }
}

impl Div for RationalTime {
    type Output = Self;

    fn div(self, rhs: Self) -> Self::Output {
        assert!(rhs.num != 0, "RationalTime division by zero");
        let g1 = gcd_u128(self.num.unsigned_abs() as u128, rhs.num.unsigned_abs() as u128) as i128;
        let g2 = gcd_u128(self.den.unsigned_abs() as u128, rhs.den.unsigned_abs() as u128) as i128;
        let num = ((self.num as i128) / g1) * ((rhs.den as i128) / g2);
        let den = ((self.den as i128) / g2) * ((rhs.num as i128) / g1);
        Self::from_i128(num, den)
    }
}

impl DivAssign for RationalTime {
    fn div_assign(&mut self, rhs: Self) {
        *self = *self / rhs;
    }
}

impl Neg for RationalTime {
    type Output = Self;

    fn neg(self) -> Self::Output {
        Self::from_i128(-(self.num as i128), self.den as i128)
    }
}

impl fmt::Display for RationalTime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}/{}", self.num, self.den)
    }
}

impl From<(i64, i64)> for RationalTime {
    fn from((num, den): (i64, i64)) -> Self {
        Self::new(num, den)
    }
}

impl From<[i64; 2]> for RationalTime {
    fn from([num, den]: [i64; 2]) -> Self {
        Self::new(num, den)
    }
}

impl From<i64> for RationalTime {
    fn from(num: i64) -> Self {
        Self::new(num, 1)
    }
}

impl Serialize for RationalTime {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut st = serializer.serialize_struct("RationalTime", 2)?;
        st.serialize_field("num", &self.num)?;
        st.serialize_field("den", &self.den)?;
        st.end()
    }
}

impl<'de> Deserialize<'de> for RationalTime {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct RationalVisitor;

        impl<'de> Visitor<'de> for RationalVisitor {
            type Value = RationalTime;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str(
                    "an object {\"num\": i64, \"den\": i64} or 2-element array [num, den] representing a RationalTime",
                )
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut num: Option<i64> = None;
                let mut den: Option<i64> = None;
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "num" => {
                            if num.is_some() {
                                return Err(de::Error::duplicate_field("num"));
                            }
                            num = Some(map.next_value()?);
                        }
                        "den" => {
                            if den.is_some() {
                                return Err(de::Error::duplicate_field("den"));
                            }
                            den = Some(map.next_value()?);
                        }
                        _ => {
                            let _: serde::de::IgnoredAny = map.next_value()?;
                        }
                    }
                }
                let num = num.ok_or_else(|| de::Error::missing_field("num"))?;
                let den = den.ok_or_else(|| de::Error::missing_field("den"))?;
                RationalTime::try_new(num, den).ok_or_else(|| {
                    de::Error::custom(format!("invalid RationalTime {{\"num\": {num}, \"den\": {den}}}"))
                })
            }

            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let num: i64 = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(0, &self))?;
                let den: i64 = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(1, &self))?;
                RationalTime::try_new(num, den).ok_or_else(|| {
                    de::Error::custom(format!("invalid RationalTime [{num}, {den}]"))
                })
            }
        }

        deserializer.deserialize_any(RationalVisitor)
    }
}
