// Cutfile (.cut) — Alpha-Over Compositing Compute Shader (WGSL)
//
// Supports both straight-alpha and premultiplied-alpha Porter-Duff Source-Over
// compositing on Rgba32Float (`array<vec4<f32>>`) and packed RGBA8Unorm (`array<u32>`)
// frame buffers. Math matches `cutfile_gpu::composite_over` bit-for-bit on CPU.

struct CompositeParams {
    width: u32,
    height: u32,
    opacity: f32,
    // 0u = straight alpha, 1u = premultiplied alpha
    premultiplied: u32,
};

@group(0) @binding(0) var<uniform> params: CompositeParams;

// Rgba32Float buffers (bindings 1..3)
@group(0) @binding(1) var<storage, read> base_f32: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> over_f32: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> out_f32: array<vec4<f32>>;

// Packed RGBA8Unorm buffers (bindings 4..6)
@group(0) @binding(4) var<storage, read> base_u8: array<u32>;
@group(0) @binding(5) var<storage, read> over_u8: array<u32>;
@group(0) @binding(6) var<storage, read_write> out_u8: array<u32>;

fn blend_source_over(
    base: vec4<f32>,
    over: vec4<f32>,
    opacity: f32,
    premultiplied: u32,
) -> vec4<f32> {
    let op = clamp(opacity, 0.0, 1.0);
    if (premultiplied != 0u) {
        let src_rgb = over.rgb * op;
        let src_a = clamp(over.a * op, 0.0, 1.0);
        let inv_a = 1.0 - src_a;
        let out_rgb = clamp(src_rgb + base.rgb * inv_a, vec3<f32>(0.0), vec3<f32>(1.0));
        let out_a = clamp(src_a + base.a * inv_a, 0.0, 1.0);
        return vec4<f32>(out_rgb, out_a);
    } else {
        let src_a = clamp(over.a * op, 0.0, 1.0);
        let dst_a = clamp(base.a, 0.0, 1.0);
        let inv_src_a = 1.0 - src_a;
        let out_a = clamp(src_a + dst_a * inv_src_a, 0.0, 1.0);
        if (out_a <= 1e-6) {
            return vec4<f32>(0.0, 0.0, 0.0, 0.0);
        }
        let out_rgb = (over.rgb * src_a + base.rgb * (dst_a * inv_src_a)) / out_a;
        return vec4<f32>(clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0)), out_a);
    }
}

@compute @workgroup_size(16, 16, 1)
fn composite_over_f32(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= params.width || gid.y >= params.height) {
        return;
    }
    let idx = gid.y * params.width + gid.x;
    out_f32[idx] = blend_source_over(
        base_f32[idx],
        over_f32[idx],
        params.opacity,
        params.premultiplied,
    );
}

@compute @workgroup_size(16, 16, 1)
fn composite_over_rgba8(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= params.width || gid.y >= params.height) {
        return;
    }
    let idx = gid.y * params.width + gid.x;
    let base = unpack4x8unorm(base_u8[idx]);
    let over = unpack4x8unorm(over_u8[idx]);
    let blended = blend_source_over(base, over, params.opacity, params.premultiplied);
    out_u8[idx] = pack4x8unorm(blended);
}
