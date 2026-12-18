//! `cutfile-gpu` — Cross-platform GPU shader & compositing engine for Cutfile (`.cut`).
//!
//! Provides:
//! - Embedded WGSL compute shaders (`COMPOSITE_WGSL`, `COLOR_CONVERT_WGSL`, `PROCEDURAL_CARD_WGSL`)
//! - Always-available exact CPU reference evaluators for RGBA8 and RGBA32F frames:
//!   - [`composite_over`] / [`composite_over_f32`] (straight & premultiplied Porter-Duff Source-Over)
//!   - [`slog3_to_rec709`] / [`slog3_to_rec709_f32`] (Sony S-Log3 -> S-Gamut3.Cine -> Rec.709 + 3D LUT)
//!   - [`render_procedural_card`] (deterministic time-driven procedural `code` shader contract)
//! - Optional `wgpu` GPU compute backend (`#[cfg(feature = "gpu")] pub mod wgpu_backend`)

use std::fs;
use std::io;
use std::path::Path;

use bytemuck::{Pod, Zeroable};
use serde::{Deserialize, Serialize};

#[cfg(feature = "gpu")]
pub mod wgpu_backend;

/// WGSL compute shader for straight & premultiplied alpha-over compositing.
pub const COMPOSITE_WGSL: &str = include_str!("../shaders/composite.wgsl");

/// WGSL compute shader for S-Log3 -> Linear -> Rec.709 conversion and 3D LUT sampling.
pub const COLOR_CONVERT_WGSL: &str = include_str!("../shaders/color_convert.wgsl");

/// WGSL compute shader implementing the Cutfile deterministic `code` shader contract.
pub const PROCEDURAL_CARD_WGSL: &str = include_str!("../shaders/procedural_card.wgsl");

/// Uniform buffer layout matching `@group(0) @binding(0) var<uniform> u: CutfileFrameUniforms;`
/// in `shaders/procedural_card.wgsl` and user-authored Cutfile `code` shaders.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize, Pod, Zeroable)]
pub struct CutfileFrameUniforms {
    pub width: u32,
    pub height: u32,
    pub t: f32,
    pub duration: f32,
}

impl CutfileFrameUniforms {
    pub fn new(width: u32, height: u32, t: f32, duration: f32) -> Self {
        Self {
            width,
            height,
            t,
            duration,
        }
    }
}

/// Uniform buffer layout matching `struct CompositeParams` in `shaders/composite.wgsl`.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize, Pod, Zeroable)]
pub struct CompositeParams {
    pub width: u32,
    pub height: u32,
    pub opacity: f32,
    /// `0` = straight alpha, `1` = premultiplied alpha.
    pub premultiplied: u32,
}

/// Uniform buffer layout matching `struct ColorConvertParams` in `shaders/color_convert.wgsl`.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize, Pod, Zeroable)]
pub struct ColorConvertParams {
    pub width: u32,
    pub height: u32,
    /// `0` or `1` disables 3D LUT; `>= 2` enables `N x N x N` trilinear 3D LUT sampling.
    pub lut_size: u32,
    /// Blend strength in `[0.0, 1.0]`.
    pub lut_strength: f32,
}

/// Packed 8-bit-per-channel RGBA frame buffer (`RGBA8Unorm`, row-major top-to-bottom).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RgbaFrame {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

impl RgbaFrame {
    /// Allocate a zero-filled `width x height` RGBA8 frame.
    pub fn new(width: u32, height: u32) -> Self {
        let len = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            .expect("RgbaFrame dimensions overflow");
        Self {
            width,
            height,
            pixels: vec![0u8; len],
        }
    }

    /// Allocate a solid-color `width x height` RGBA8 frame.
    pub fn solid(width: u32, height: u32, rgba: [u8; 4]) -> Self {
        let count = (width as usize)
            .checked_mul(height as usize)
            .expect("RgbaFrame dimensions overflow");
        let mut pixels = Vec::with_capacity(count * 4);
        for _ in 0..count {
            pixels.extend_from_slice(&rgba);
        }
        Self {
            width,
            height,
            pixels,
        }
    }

    /// Construct a frame from an existing tightly packed RGBA8 buffer.
    pub fn from_raw(width: u32, height: u32, pixels: Vec<u8>) -> Self {
        let expected = (width as usize) * (height as usize) * 4;
        assert_eq!(
            pixels.len(),
            expected,
            "RgbaFrame::from_raw expected {} bytes for {}x{}, got {}",
            expected,
            width,
            height,
            pixels.len()
        );
        Self {
            width,
            height,
            pixels,
        }
    }

    #[inline]
    pub fn pixel_count(&self) -> usize {
        (self.width as usize) * (self.height as usize)
    }

    #[inline]
    pub fn get_pixel(&self, x: u32, y: u32) -> [u8; 4] {
        debug_assert!(x < self.width && y < self.height);
        let idx = ((y as usize) * (self.width as usize) + (x as usize)) * 4;
        [
            self.pixels[idx],
            self.pixels[idx + 1],
            self.pixels[idx + 2],
            self.pixels[idx + 3],
        ]
    }

    #[inline]
    pub fn set_pixel(&mut self, x: u32, y: u32, rgba: [u8; 4]) {
        debug_assert!(x < self.width && y < self.height);
        let idx = ((y as usize) * (self.width as usize) + (x as usize)) * 4;
        self.pixels[idx..idx + 4].copy_from_slice(&rgba);
    }

    /// Convert to floating-point RGBA32F (`[0.0, 1.0]` per channel).
    pub fn to_f32(&self) -> Rgba32fFrame {
        let mut pixels = Vec::with_capacity(self.pixel_count());
        for chunk in self.pixels.chunks_exact(4) {
            pixels.push([
                unpack_u8(chunk[0]),
                unpack_u8(chunk[1]),
                unpack_u8(chunk[2]),
                unpack_u8(chunk[3]),
            ]);
        }
        Rgba32fFrame {
            width: self.width,
            height: self.height,
            pixels,
        }
    }

    /// Encode this frame as binary PPM (`P6`, 8-bit RGB, alpha dropped).
    pub fn to_ppm_bytes(&self) -> Vec<u8> {
        let header = format!("P6\n{} {}\n255\n", self.width, self.height);
        let mut out = Vec::with_capacity(header.len() + self.pixel_count() * 3);
        out.extend_from_slice(header.as_bytes());
        for chunk in self.pixels.chunks_exact(4) {
            out.push(chunk[0]);
            out.push(chunk[1]);
            out.push(chunk[2]);
        }
        out
    }

    /// Write frame to disk as binary PPM (`P6`).
    pub fn write_ppm(&self, path: impl AsRef<Path>) -> io::Result<()> {
        fs::write(path, self.to_ppm_bytes())
    }

    /// Write raw RGBA8 bytes to disk.
    pub fn write_rgba(&self, path: impl AsRef<Path>) -> io::Result<()> {
        fs::write(path, &self.pixels)
    }

    /// Deterministic 64-bit FNV-1a checksum of dimensions + pixel payload.
    pub fn checksum_fnv1a(&self) -> u64 {
        let mut h: u64 = 0xcbf29ce484222325;
        for b in self
            .width
            .to_le_bytes()
            .into_iter()
            .chain(self.height.to_le_bytes())
        {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        for &b in &self.pixels {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        h
    }
}

/// Linear or non-linear 32-bit float RGBA frame buffer (`Rgba32Float`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Rgba32fFrame {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<[f32; 4]>,
}

impl Rgba32fFrame {
    pub fn new(width: u32, height: u32) -> Self {
        let count = (width as usize)
            .checked_mul(height as usize)
            .expect("Rgba32fFrame dimensions overflow");
        Self {
            width,
            height,
            pixels: vec![[0.0; 4]; count],
        }
    }

    pub fn to_rgba8(&self) -> RgbaFrame {
        let mut pixels = Vec::with_capacity(self.pixels.len() * 4);
        for p in &self.pixels {
            pixels.push(pack_u8(p[0]));
            pixels.push(pack_u8(p[1]));
            pixels.push(pack_u8(p[2]));
            pixels.push(pack_u8(p[3]));
        }
        RgbaFrame {
            width: self.width,
            height: self.height,
            pixels,
        }
    }
}

/// 3D color lookup table in standard `.cube` layout (`index = r + g * size + b * size * size`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Lut3d {
    pub size: usize,
    pub entries: Vec<[f32; 3]>,
}

impl Lut3d {
    /// Construct an identity `size x size x size` 3D LUT.
    pub fn identity(size: usize) -> Self {
        assert!(size >= 2, "Lut3d size must be >= 2");
        let denom = (size - 1) as f32;
        let mut entries = Vec::with_capacity(size * size * size);
        for b in 0..size {
            for g in 0..size {
                for r in 0..size {
                    entries.push([r as f32 / denom, g as f32 / denom, b as f32 / denom]);
                }
            }
        }
        Self { size, entries }
    }

    /// Parse an Adobe/Resolve `.cube` 3D LUT text file.
    pub fn parse_cube(text: &str) -> Result<Self, String> {
        let mut size: Option<usize> = None;
        let mut entries: Vec<[f32; 3]> = Vec::new();

        for raw_line in text.lines() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some(rest) = line.strip_prefix("LUT_3D_SIZE") {
                let n: usize = rest
                    .trim()
                    .parse()
                    .map_err(|_| format!("invalid LUT_3D_SIZE: {line}"))?;
                if n < 2 {
                    return Err(format!("LUT_3D_SIZE must be >= 2, got {n}"));
                }
                size = Some(n);
                entries.reserve(n * n * n);
                continue;
            }
            if line.starts_with("TITLE")
                || line.starts_with("DOMAIN_MIN")
                || line.starts_with("DOMAIN_MAX")
            {
                continue;
            }
            let mut parts = line.split_whitespace();
            if let (Some(rs), Some(gs), Some(bs)) = (parts.next(), parts.next(), parts.next()) {
                if let (Ok(r), Ok(g), Ok(b)) = (rs.parse::<f32>(), gs.parse::<f32>(), bs.parse::<f32>())
                {
                    entries.push([r, g, b]);
                }
            }
        }

        let size = size.ok_or_else(|| "missing LUT_3D_SIZE header".to_string())?;
        let expected = size * size * size;
        if entries.len() != expected {
            return Err(format!(
                "expected {} LUT entries for size {}, found {}",
                expected,
                size,
                entries.len()
            ));
        }
        Ok(Self { size, entries })
    }

    /// Trilinear 3D LUT sampling matching `sample_lut_3d` in `shaders/color_convert.wgsl`.
    #[inline]
    pub fn sample(&self, rgb: [f32; 3]) -> [f32; 3] {
        let n = self.size;
        debug_assert!(n >= 2 && self.entries.len() == n * n * n);

        let scale = (n - 1) as f32;
        let pr = rgb[0].clamp(0.0, 1.0) * scale;
        let pg = rgb[1].clamp(0.0, 1.0) * scale;
        let pb = rgb[2].clamp(0.0, 1.0) * scale;

        let r0 = pr.floor() as usize;
        let g0 = pg.floor() as usize;
        let b0 = pb.floor() as usize;

        let max_idx = n - 1;
        let r1 = (r0 + 1).min(max_idx);
        let g1 = (g0 + 1).min(max_idx);
        let b1 = (b0 + 1).min(max_idx);

        let fr = pr - r0 as f32;
        let fg = pg - g0 as f32;
        let fb = pb - b0 as f32;

        let fetch = |r: usize, g: usize, b: usize| self.entries[r + g * n + b * n * n];

        let c000 = fetch(r0, g0, b0);
        let c100 = fetch(r1, g0, b0);
        let c010 = fetch(r0, g1, b0);
        let c110 = fetch(r1, g1, b0);
        let c001 = fetch(r0, g0, b1);
        let c101 = fetch(r1, g0, b1);
        let c011 = fetch(r0, g1, b1);
        let c111 = fetch(r1, g1, b1);

        let c00 = mix3(c000, c100, fr);
        let c10 = mix3(c010, c110, fr);
        let c01 = mix3(c001, c101, fr);
        let c11 = mix3(c011, c111, fr);

        let c0 = mix3(c00, c10, fg);
        let c1 = mix3(c01, c11, fg);

        mix3(c0, c1, fb)
    }
}

#[inline]
fn unpack_u8(v: u8) -> f32 {
    v as f32 / 255.0
}

#[inline]
fn pack_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0 + 0.5).floor() as u8
}

#[inline]
fn mix(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

#[inline]
fn mix3(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]
}

#[inline]
fn wgsl_fract(x: f32) -> f32 {
    x - x.floor()
}

#[inline]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Per-pixel Source-Over blend matching `blend_source_over` in `shaders/composite.wgsl`.
#[inline]
pub fn blend_source_over_pixel(
    base: [f32; 4],
    over: [f32; 4],
    opacity: f32,
    premultiplied: bool,
) -> [f32; 4] {
    let op = opacity.clamp(0.0, 1.0);
    if premultiplied {
        let src_r = over[0] * op;
        let src_g = over[1] * op;
        let src_b = over[2] * op;
        let src_a = (over[3] * op).clamp(0.0, 1.0);
        let inv_a = 1.0 - src_a;
        [
            (src_r + base[0] * inv_a).clamp(0.0, 1.0),
            (src_g + base[1] * inv_a).clamp(0.0, 1.0),
            (src_b + base[2] * inv_a).clamp(0.0, 1.0),
            (src_a + base[3] * inv_a).clamp(0.0, 1.0),
        ]
    } else {
        let src_a = (over[3] * op).clamp(0.0, 1.0);
        let dst_a = base[3].clamp(0.0, 1.0);
        let inv_src_a = 1.0 - src_a;
        let out_a = (src_a + dst_a * inv_src_a).clamp(0.0, 1.0);
        if out_a <= 1e-6 {
            return [0.0, 0.0, 0.0, 0.0];
        }
        let dst_w = dst_a * inv_src_a;
        [
            ((over[0] * src_a + base[0] * dst_w) / out_a).clamp(0.0, 1.0),
            ((over[1] * src_a + base[1] * dst_w) / out_a).clamp(0.0, 1.0),
            ((over[2] * src_a + base[2] * dst_w) / out_a).clamp(0.0, 1.0),
            out_a,
        ]
    }
}

/// CPU reference alpha-over compositor (`RGBA8Unorm`) matching `shaders/composite.wgsl`.
pub fn composite_over(
    base: &RgbaFrame,
    over: &RgbaFrame,
    opacity: f32,
    premultiplied: bool,
) -> RgbaFrame {
    assert_eq!(
        (base.width, base.height),
        (over.width, over.height),
        "composite_over requires matching frame dimensions"
    );
    let mut out = Vec::with_capacity(base.pixels.len());
    for (b, o) in base.pixels.chunks_exact(4).zip(over.pixels.chunks_exact(4)) {
        let bf = [
            unpack_u8(b[0]),
            unpack_u8(b[1]),
            unpack_u8(b[2]),
            unpack_u8(b[3]),
        ];
        let of = [
            unpack_u8(o[0]),
            unpack_u8(o[1]),
            unpack_u8(o[2]),
            unpack_u8(o[3]),
        ];
        let res = blend_source_over_pixel(bf, of, opacity, premultiplied);
        out.push(pack_u8(res[0]));
        out.push(pack_u8(res[1]));
        out.push(pack_u8(res[2]));
        out.push(pack_u8(res[3]));
    }
    RgbaFrame {
        width: base.width,
        height: base.height,
        pixels: out,
    }
}

/// CPU reference alpha-over compositor (`Rgba32Float`) matching `shaders/composite.wgsl`.
pub fn composite_over_f32(
    base: &Rgba32fFrame,
    over: &Rgba32fFrame,
    opacity: f32,
    premultiplied: bool,
) -> Rgba32fFrame {
    assert_eq!(
        (base.width, base.height),
        (over.width, over.height),
        "composite_over_f32 requires matching frame dimensions"
    );
    let pixels = base
        .pixels
        .iter()
        .zip(over.pixels.iter())
        .map(|(&b, &o)| blend_source_over_pixel(b, o, opacity, premultiplied))
        .collect();
    Rgba32fFrame {
        width: base.width,
        height: base.height,
        pixels,
    }
}

/// Sony S-Log3 EOTF: normalized 10-bit code value `[0.0, 1.0]` -> linear reflection.
#[inline]
pub fn slog3_to_linear_channel(x: f32) -> f32 {
    let cv = x * 1023.0;
    if cv >= 171.210_294_692_9 {
        10.0_f32.powf((cv - 420.0) / 261.5) * (0.18 + 0.01) - 0.01
    } else {
        (cv - 95.0) * 0.01125 / (171.210_294_692_9 - 95.0)
    }
}

/// D65 Sony S-Gamut3.Cine linear -> ITU-R BT.709 linear 3x3 matrix (row sums == 1.0).
#[inline]
pub fn sgamut3_cine_to_rec709_linear(rgb: [f32; 3]) -> [f32; 3] {
    [
        1.626_947_4 * rgb[0] - 0.540_138_5 * rgb[1] - 0.086_808_9 * rgb[2],
        -0.178_515_5 * rgb[0] + 1.417_940_9 * rgb[1] - 0.239_425_4 * rgb[2],
        -0.044_436_1 * rgb[0] - 0.195_920_0 * rgb[1] + 1.240_356_1 * rgb[2],
    ]
}

/// ITU-R BT.709 OETF: linear `[0.0, 1.0]` -> Rec.709 non-linear signal `[0.0, 1.0]`.
#[inline]
pub fn linear_to_rec709_channel(v: f32) -> f32 {
    let l = v.clamp(0.0, 1.0);
    if l < 0.018 {
        4.5 * l
    } else {
        1.099 * l.powf(0.45) - 0.099
    }
}

/// Per-pixel S-Log3 -> S-Gamut3.Cine linear -> Rec.709 (+ optional 3D LUT) matching `shaders/color_convert.wgsl`.
#[inline]
pub fn slog3_to_rec709_pixel(px: [f32; 4], lut: Option<(&Lut3d, f32)>) -> [f32; 4] {
    let lin_sg3c = [
        slog3_to_linear_channel(px[0]),
        slog3_to_linear_channel(px[1]),
        slog3_to_linear_channel(px[2]),
    ];
    let lin_709 = sgamut3_cine_to_rec709_linear(lin_sg3c);
    let mut rec709 = [
        linear_to_rec709_channel(lin_709[0]),
        linear_to_rec709_channel(lin_709[1]),
        linear_to_rec709_channel(lin_709[2]),
    ];
    if let Some((table, strength)) = lut {
        if table.size >= 2 && strength > 0.0 {
            let graded = table.sample(rec709);
            rec709 = mix3(rec709, graded, strength.clamp(0.0, 1.0));
        }
    }
    [
        rec709[0].clamp(0.0, 1.0),
        rec709[1].clamp(0.0, 1.0),
        rec709[2].clamp(0.0, 1.0),
        px[3],
    ]
}

/// CPU reference S-Log3 -> Rec.709 converter (`RGBA8Unorm`) matching `shaders/color_convert.wgsl`.
pub fn slog3_to_rec709(src: &RgbaFrame, lut: Option<(&Lut3d, f32)>) -> RgbaFrame {
    let mut out = Vec::with_capacity(src.pixels.len());
    for chunk in src.pixels.chunks_exact(4) {
        let px = [
            unpack_u8(chunk[0]),
            unpack_u8(chunk[1]),
            unpack_u8(chunk[2]),
            unpack_u8(chunk[3]),
        ];
        let res = slog3_to_rec709_pixel(px, lut);
        out.push(pack_u8(res[0]));
        out.push(pack_u8(res[1]));
        out.push(pack_u8(res[2]));
        out.push(pack_u8(res[3]));
    }
    RgbaFrame {
        width: src.width,
        height: src.height,
        pixels: out,
    }
}

/// CPU reference S-Log3 -> Rec.709 converter (`Rgba32Float`) matching `shaders/color_convert.wgsl`.
pub fn slog3_to_rec709_f32(src: &Rgba32fFrame, lut: Option<(&Lut3d, f32)>) -> Rgba32fFrame {
    let pixels = src
        .pixels
        .iter()
        .map(|&px| slog3_to_rec709_pixel(px, lut))
        .collect();
    Rgba32fFrame {
        width: src.width,
        height: src.height,
        pixels,
    }
}

/// Per-pixel deterministic procedural card evaluator matching `eval_procedural_pixel` in `shaders/procedural_card.wgsl`.
#[inline]
pub fn eval_procedural_card_pixel(u: CutfileFrameUniforms, px: u32, py: u32) -> [f32; 4] {
    const TAU: f32 = 6.283_185_3;
    let wf = u.width.max(1) as f32;
    let hf = u.height.max(1) as f32;
    let uv_x = (px as f32 + 0.5) / wf;
    let uv_y = (py as f32 + 0.5) / hf;
    let aspect = wf / hf;

    let progress = if u.duration > 1e-6 {
        (u.t / u.duration).clamp(0.0, 1.0)
    } else {
        wgsl_fract(u.t)
    };

    // 1. Base cinema dark slate gradient with subtle deterministic wave
    let wave = 0.5 + 0.5 * (uv_x * 8.0 + u.t * 1.5).sin() * (uv_y * 6.0 - u.t * 1.1).cos();
    let mut col = mix3(
        [0.05, 0.07, 0.11],
        [0.12, 0.16, 0.24],
        (uv_y * 0.75 + wave * 0.25).clamp(0.0, 1.0),
    );

    // 2. Subtle geometric grid (16x9 subdivisions)
    let gx = wgsl_fract(uv_x * 16.0);
    let gy = wgsl_fract(uv_y * 9.0);
    if gx < 0.015 || gy < 0.015 {
        col = mix3(col, [0.24, 0.30, 0.40], 0.22);
    }

    // 3. Action-safe (5%) and title-safe (10%) border guides
    let dx_edge = uv_x.min(1.0 - uv_x);
    let dy_edge = uv_y.min(1.0 - uv_y);
    let d_edge = dx_edge.min(dy_edge);
    if (d_edge - 0.05).abs() < 0.0025 {
        col = mix3(col, [0.85, 0.88, 0.92], 0.45);
    }
    if (d_edge - 0.10).abs() < 0.0020 {
        col = mix3(col, [0.40, 0.72, 0.95], 0.35);
    }

    // 4. Center crosshair + time-driven orbital marker (aspect-corrected)
    let cx = (uv_x - 0.5) * aspect;
    let cy = uv_y - 0.5;
    let radial = (cx * cx + cy * cy).sqrt();
    if (radial - 0.22).abs() < 0.0035 {
        col = mix3(col, [0.35, 0.78, 0.96], 0.70);
    }
    if (cx.abs() < 0.0025 && cy.abs() < 0.08) || (cy.abs() < 0.0025 && cx.abs() < 0.08) {
        col = mix3(col, [0.92, 0.94, 0.98], 0.65);
    }

    let angle = u.t * TAU * 0.5;
    let ox = angle.cos() * 0.22;
    let oy = angle.sin() * 0.22;
    let d_orb = ((cx - ox) * (cx - ox) + (cy - oy) * (cy - oy)).sqrt();
    let orb_glow = 1.0 - smoothstep(0.018, 0.055, d_orb);
    let orb_core = 1.0 - smoothstep(0.012, 0.020, d_orb);
    col = mix3(col, [0.98, 0.45, 0.16], orb_glow * 0.55);
    col = mix3(col, [1.00, 0.94, 0.82], orb_core);

    // 5. Progress scrub bar (y in [0.80, 0.84], x in [0.10, 0.90])
    if (0.80..=0.84).contains(&uv_y) && (0.10..=0.90).contains(&uv_x) {
        let bar_u = (uv_x - 0.10) / 0.80;
        if bar_u <= progress {
            col = mix3([0.18, 0.74, 0.92], [0.98, 0.52, 0.20], bar_u);
        } else {
            col = [0.15, 0.18, 0.23];
        }
    }

    // 6. 7-patch Rec.709 SMPTE-style color reference strip (y in [0.88, 0.95])
    if (0.88..=0.95).contains(&uv_y) && (0.10..=0.90).contains(&uv_x) {
        let strip_u = (uv_x - 0.10) / 0.80;
        let band = ((strip_u * 7.0).floor() as u32).min(6);
        col = match band {
            0 => [0.75, 0.75, 0.75], // 75% White
            1 => [0.75, 0.75, 0.00], // Yellow
            2 => [0.00, 0.75, 0.75], // Cyan
            3 => [0.00, 0.75, 0.00], // Green
            4 => [0.75, 0.00, 0.75], // Magenta
            5 => [0.75, 0.00, 0.00], // Red
            _ => [0.00, 0.00, 0.75], // Blue
        };
    }

    [
        col[0].clamp(0.0, 1.0),
        col[1].clamp(0.0, 1.0),
        col[2].clamp(0.0, 1.0),
        1.0,
    ]
}

/// CPU reference evaluator for the Cutfile deterministic procedural visual shader node.
/// Matches `shaders/procedural_card.wgsl` across headless Linux/Windows/macOS and GPU hardware.
pub fn render_procedural_card(uniforms: CutfileFrameUniforms) -> RgbaFrame {
    let pixel_count = (uniforms.width as usize)
        .checked_mul(uniforms.height as usize)
        .expect("render_procedural_card dimensions overflow");
    let mut pixels = Vec::with_capacity(pixel_count * 4);
    for y in 0..uniforms.height {
        for x in 0..uniforms.width {
            let p = eval_procedural_card_pixel(uniforms, x, y);
            pixels.push(pack_u8(p[0]));
            pixels.push(pack_u8(p[1]));
            pixels.push(pack_u8(p[2]));
            pixels.push(pack_u8(p[3]));
        }
    }
    RgbaFrame {
        width: uniforms.width,
        height: uniforms.height,
        pixels,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wgsl_shaders_embedded_and_contain_expected_contracts() {
        assert!(COMPOSITE_WGSL.contains("fn composite_over_f32"));
        assert!(COMPOSITE_WGSL.contains("fn composite_over_rgba8"));
        assert!(COLOR_CONVERT_WGSL.contains("fn slog3_to_rec709_f32"));
        assert!(COLOR_CONVERT_WGSL.contains("fn sample_lut_3d"));
        assert!(PROCEDURAL_CARD_WGSL
            .contains("@group(0) @binding(0) var<uniform> u: CutfileFrameUniforms;"));
        assert_eq!(std::mem::size_of::<CutfileFrameUniforms>(), 16);
        assert_eq!(std::mem::size_of::<CompositeParams>(), 16);
        assert_eq!(std::mem::size_of::<ColorConvertParams>(), 16);
    }

    #[test]
    fn composite_over_straight_and_premultiplied() {
        let base = RgbaFrame::solid(4, 4, [0, 0, 255, 255]);
        let over_straight = RgbaFrame::solid(4, 4, [255, 0, 0, 128]);
        let out_straight = composite_over(&base, &over_straight, 1.0, false);
        let px = out_straight.get_pixel(2, 2);
        // src_a = 128/255 ≈ 0.502 => ~128 red, ~0 green, ~127 blue, 255 alpha
        assert!((px[0] as i32 - 128).abs() <= 1, "red={}", px[0]);
        assert_eq!(px[1], 0);
        assert!((px[2] as i32 - 127).abs() <= 1, "blue={}", px[2]);
        assert_eq!(px[3], 255);

        // Equivalent premultiplied red at 50% alpha: RGB already multiplied by alpha (128, 0, 0, 128)
        let over_premul = RgbaFrame::solid(4, 4, [128, 0, 0, 128]);
        let out_premul = composite_over(&base, &over_premul, 1.0, true);
        let px_p = out_premul.get_pixel(2, 2);
        assert!((px_p[0] as i32 - 128).abs() <= 1, "red={}", px_p[0]);
        assert_eq!(px_p[1], 0);
        assert!((px_p[2] as i32 - 127).abs() <= 1, "blue={}", px_p[2]);
        assert_eq!(px_p[3], 255);

        // Zero opacity leaves base untouched
        let out_zero = composite_over(&base, &over_straight, 0.0, false);
        assert_eq!(out_zero, base);
    }

    #[test]
    fn slog3_middle_gray_and_black_and_identity_lut() {
        // Black in S-Log3 is code value 95 / 1023
        let black_lin = slog3_to_linear_channel(95.0 / 1023.0);
        assert!(black_lin.abs() < 1e-6, "black_lin={black_lin}");

        // 18% middle gray in S-Log3 is code value 420 / 1023
        let mid_lin = slog3_to_linear_channel(420.0 / 1023.0);
        assert!((mid_lin - 0.18).abs() < 1e-5, "mid_lin={mid_lin}");

        // Continuity at knee CV = 171.2102946929
        let knee_below = slog3_to_linear_channel(171.2102 / 1023.0);
        let knee_above = slog3_to_linear_channel(171.2104 / 1023.0);
        assert!((knee_below - knee_above).abs() < 1e-4);

        // Neutral gray stays neutral through S-Gamut3.Cine -> Rec.709 matrix and BT.709 OETF
        let gray_px = slog3_to_rec709_pixel([420.0 / 1023.0; 4], None);
        let expected_709 = 1.099 * 0.18_f32.powf(0.45) - 0.099; // ~0.4090
        assert!((gray_px[0] - expected_709).abs() < 1e-4);
        assert!((gray_px[0] - gray_px[1]).abs() < 1e-5);
        assert!((gray_px[1] - gray_px[2]).abs() < 1e-5);

        // Identity 3D LUT preserves pixel exactly
        let id_lut = Lut3d::identity(17);
        let gray_with_lut = slog3_to_rec709_pixel([420.0 / 1023.0; 4], Some((&id_lut, 1.0)));
        for c in 0..3 {
            assert!((gray_px[c] - gray_with_lut[c]).abs() < 1e-5);
        }

        // Frame-level conversion preserves alpha
        let frame = RgbaFrame::solid(8, 8, [105, 105, 105, 200]);
        let converted = slog3_to_rec709(&frame, Some((&id_lut, 0.5)));
        let p = converted.get_pixel(0, 0);
        assert_eq!(p[3], 200);
        assert!((p[0] as i32 - p[1] as i32).abs() <= 1);
    }

    #[test]
    fn cube_lut_parser_and_sampling() {
        let cube = "\
TITLE \"Invert Red\"
LUT_3D_SIZE 2
0.0 0.0 0.0
1.0 0.0 0.0
0.0 1.0 0.0
1.0 1.0 0.0
0.0 0.0 1.0
1.0 0.0 1.0
0.0 1.0 1.0
1.0 1.0 1.0
";
        let lut = Lut3d::parse_cube(cube).expect("parse cube");
        let mid = lut.sample([0.25, 0.5, 0.75]);
        assert!((mid[0] - 0.25).abs() < 1e-5);
        assert!((mid[1] - 0.50).abs() < 1e-5);
        assert!((mid[2] - 0.75).abs() < 1e-5);
    }

    #[test]
    fn procedural_card_is_deterministic_and_time_varying() {
        let u0 = CutfileFrameUniforms::new(160, 90, 0.0, 10.0);
        let u0_repeat = CutfileFrameUniforms::new(160, 90, 0.0, 10.0);
        let u1 = CutfileFrameUniforms::new(160, 90, 2.5, 10.0);

        let f0 = render_procedural_card(u0);
        let f0_repeat = render_procedural_card(u0_repeat);
        let f1 = render_procedural_card(u1);

        assert_eq!(f0, f0_repeat);
        assert_eq!(f0.checksum_fnv1a(), f0_repeat.checksum_fnv1a());
        assert_ne!(f0, f1);

        // Verify SMPTE reference color strip band 5 (Red) near bottom right-of-center
        // x in [0.10..0.90], band 5 is strip_u in [5/7..6/7] -> x ≈ 0.10 + 0.80 * 5.5/7 ≈ 0.728
        let red_patch = f0.get_pixel((0.728 * 160.0) as u32, (0.915 * 90.0) as u32);
        assert_eq!(red_patch, [191, 0, 0, 255]);

        // Verify PPM P6 header and exact byte count
        let ppm = f0.to_ppm_bytes();
        let prefix = b"P6\n160 90\n255\n";
        assert!(ppm.starts_with(prefix));
        assert_eq!(ppm.len(), prefix.len() + 160 * 90 * 3);
    }

    #[cfg(feature = "gpu")]
    #[test]
    fn wgpu_matches_cpu_reference_on_all_shaders() {
        let Ok(ctx) = wgpu_backend::GpuContext::new() else {
            // Headless CI without GPU adapter: skip hardware execution gracefully.
            return;
        };

        // 1. Procedural card parity
        let u = CutfileFrameUniforms::new(128, 72, 1.75, 10.0);
        let cpu_card = render_procedural_card(u);
        let gpu_card = ctx.render_procedural_card(u).expect("gpu procedural card");
        let max_card_diff = cpu_card
            .pixels
            .iter()
            .zip(gpu_card.pixels.iter())
            .map(|(&a, &b)| (a as i32 - b as i32).abs())
            .max()
            .unwrap_or(0);
        assert!(
            max_card_diff <= 1,
            "procedural card CPU vs GPU max channel diff = {max_card_diff}"
        );

        // 2. Alpha-over compositing parity (straight & premultiplied)
        let over = RgbaFrame::solid(128, 72, [220, 60, 40, 140]);
        for premul in [false, true] {
            let cpu_comp = composite_over(&cpu_card, &over, 0.75, premul);
            let gpu_comp = ctx
                .composite_over(&cpu_card, &over, 0.75, premul)
                .expect("gpu composite");
            let max_diff = cpu_comp
                .pixels
                .iter()
                .zip(gpu_comp.pixels.iter())
                .map(|(&a, &b)| (a as i32 - b as i32).abs())
                .max()
                .unwrap_or(0);
            assert!(
                max_diff <= 1,
                "composite(premul={premul}) CPU vs GPU max diff = {max_diff}"
            );
        }

        // 3. S-Log3 -> Rec.709 + 3D LUT parity
        let lut = Lut3d::identity(9);
        let cpu_color = slog3_to_rec709(&cpu_card, Some((&lut, 0.8)));
        let gpu_color = ctx
            .slog3_to_rec709(&cpu_card, Some((&lut, 0.8)))
            .expect("gpu slog3_to_rec709");
        let max_color_diff = cpu_color
            .pixels
            .iter()
            .zip(gpu_color.pixels.iter())
            .map(|(&a, &b)| (a as i32 - b as i32).abs())
            .max()
            .unwrap_or(0);
        assert!(
            max_color_diff <= 1,
            "slog3_to_rec709 CPU vs GPU max diff = {max_color_diff}"
        );
    }
}
