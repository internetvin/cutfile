// Cutfile (.cut) — S-Log3 / S-Gamut3.Cine -> Linear -> Rec.709 + 3D LUT Compute Shader (WGSL)
//
// Implements the Sony S-Log3 EOTF, D65 S-Gamut3.Cine -> ITU-R BT.709 3x3 primary matrix,
// ITU-R BT.709 OETF, and optional trilinear 3D LUT sampling helper (.cube R-fastest order).
// Math matches `cutfile_gpu::slog3_to_rec709` and `cutfile_gpu::Lut3d::sample` on CPU.

struct ColorConvertParams {
    width: u32,
    height: u32,
    // 0u or 1u disables 3D LUT; >= 2u enables N x N x N 3D LUT sampling.
    lut_size: u32,
    // Blend strength in [0.0, 1.0] when lut_size >= 2u.
    lut_strength: f32,
};

@group(0) @binding(0) var<uniform> params: ColorConvertParams;

// Rgba32Float buffers (bindings 1..2)
@group(0) @binding(1) var<storage, read> src_f32: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> dst_f32: array<vec4<f32>>;

// Optional flattened N*N*N 3D LUT (R varies fastest, then G, then B)
@group(0) @binding(3) var<storage, read> lut_3d: array<vec4<f32>>;

// Packed RGBA8Unorm buffers (bindings 4..5)
@group(0) @binding(4) var<storage, read> src_u8: array<u32>;
@group(0) @binding(5) var<storage, read_write> dst_u8: array<u32>;

// Sony S-Log3 EOTF: 10-bit normalized code value [0, 1] -> scene-referred linear reflection.
fn slog3_to_linear_channel(x: f32) -> f32 {
    let cv = x * 1023.0;
    if (cv >= 171.2102946929) {
        return pow(10.0, (cv - 420.0) / 261.5) * (0.18 + 0.01) - 0.01;
    } else {
        return (cv - 95.0) * 0.01125000 / (171.2102946929 - 95.0);
    }
}

fn slog3_to_linear(rgb: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(
        slog3_to_linear_channel(rgb.r),
        slog3_to_linear_channel(rgb.g),
        slog3_to_linear_channel(rgb.b),
    );
}

// D65 Sony S-Gamut3.Cine linear -> ITU-R BT.709 linear (row sums == 1.0).
fn sgamut3_cine_to_rec709_linear(rgb: vec3<f32>) -> vec3<f32> {
    let r =  1.6269474 * rgb.r - 0.5401385 * rgb.g - 0.0868089 * rgb.b;
    let g = -0.1785155 * rgb.r + 1.4179409 * rgb.g - 0.2394254 * rgb.b;
    let b = -0.0444361 * rgb.r - 0.1959200 * rgb.g + 1.2403561 * rgb.b;
    return vec3<f32>(r, g, b);
}

// ITU-R BT.709 OETF: display/scene linear [0, 1] -> Rec.709 non-linear signal [0, 1].
fn linear_to_rec709_channel(v: f32) -> f32 {
    let l = clamp(v, 0.0, 1.0);
    if (l < 0.018) {
        return 4.5 * l;
    } else {
        return 1.099 * pow(l, 0.45) - 0.099;
    }
}

fn linear_to_rec709(rgb: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(
        linear_to_rec709_channel(rgb.r),
        linear_to_rec709_channel(rgb.g),
        linear_to_rec709_channel(rgb.b),
    );
}

// Trilinear 3D LUT lookup (.cube layout: index = r + g * N + b * N * N).
fn lut_fetch(r: u32, g: u32, b: u32, n: u32) -> vec3<f32> {
    let idx = r + g * n + b * n * n;
    return lut_3d[idx].rgb;
}

fn sample_lut_3d(rgb: vec3<f32>, n: u32) -> vec3<f32> {
    let c = clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0));
    let scale = f32(n - 1u);
    let p = c * scale;

    let r0 = u32(floor(p.r));
    let g0 = u32(floor(p.g));
    let b0 = u32(floor(p.b));

    let max_idx = n - 1u;
    let r1 = min(r0 + 1u, max_idx);
    let g1 = min(g0 + 1u, max_idx);
    let b1 = min(b0 + 1u, max_idx);

    let fr = p.r - f32(r0);
    let fg = p.g - f32(g0);
    let fb = p.b - f32(b0);

    let c000 = lut_fetch(r0, g0, b0, n);
    let c100 = lut_fetch(r1, g0, b0, n);
    let c010 = lut_fetch(r0, g1, b0, n);
    let c110 = lut_fetch(r1, g1, b0, n);
    let c001 = lut_fetch(r0, g0, b1, n);
    let c101 = lut_fetch(r1, g0, b1, n);
    let c011 = lut_fetch(r0, g1, b1, n);
    let c111 = lut_fetch(r1, g1, b1, n);

    let c00 = mix(c000, c100, fr);
    let c10 = mix(c010, c110, fr);
    let c01 = mix(c001, c101, fr);
    let c11 = mix(c011, c111, fr);

    let c0 = mix(c00, c10, fg);
    let c1 = mix(c01, c11, fg);

    return mix(c0, c1, fb);
}

fn convert_pixel_slog3_to_rec709(px: vec4<f32>) -> vec4<f32> {
    let lin_sg3c = slog3_to_linear(px.rgb);
    let lin_709 = sgamut3_cine_to_rec709_linear(lin_sg3c);
    var rec709 = linear_to_rec709(lin_709);
    if (params.lut_size >= 2u && params.lut_strength > 0.0) {
        let graded = sample_lut_3d(rec709, params.lut_size);
        rec709 = mix(rec709, graded, clamp(params.lut_strength, 0.0, 1.0));
    }
    return vec4<f32>(clamp(rec709, vec3<f32>(0.0), vec3<f32>(1.0)), px.a);
}

@compute @workgroup_size(16, 16, 1)
fn slog3_to_rec709_f32(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= params.width || gid.y >= params.height) {
        return;
    }
    let idx = gid.y * params.width + gid.x;
    dst_f32[idx] = convert_pixel_slog3_to_rec709(src_f32[idx]);
}

@compute @workgroup_size(16, 16, 1)
fn slog3_to_rec709_rgba8(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= params.width || gid.y >= params.height) {
        return;
    }
    let idx = gid.y * params.width + gid.x;
    let src = unpack4x8unorm(src_u8[idx]);
    let dst = convert_pixel_slog3_to_rec709(src);
    dst_u8[idx] = pack4x8unorm(dst);
}
