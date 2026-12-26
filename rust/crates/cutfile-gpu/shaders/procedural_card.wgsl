// Cutfile (.cut) — Deterministic Procedural `code` Node Shader Contract (WGSL)
//
// Standard Cutfile `code` node uniform buffer contract:
//   @group(0) @binding(0) var<uniform> u: CutfileFrameUniforms;
//
// Renders a deterministic, time-driven Rec.709 procedural slate/test card with:
//   - Deep cinema gradient + subtle wave modulation driven by `u.t`
//   - Action-safe (5%) and title-safe (10%) frame guides
//   - Time-driven orbital reticle and crosshair driven by `u.t`
//   - Scrub progress bar driven by `u.t / u.duration`
//   - 7-bar Rec.709 reference color strip along the bottom edge
//
// Math matches `cutfile_gpu::render_procedural_card` on CPU.

struct CutfileFrameUniforms {
    width: u32,
    height: u32,
    t: f32,
    duration: f32,
};

@group(0) @binding(0) var<uniform> u: CutfileFrameUniforms;
@group(0) @binding(1) var<storage, read_write> out_rgba8: array<u32>;
@group(0) @binding(2) var<storage, read_write> out_f32: array<vec4<f32>>;

const TAU: f32 = 6.28318530718;

fn eval_procedural_pixel(px: u32, py: u32) -> vec4<f32> {
    let wf = f32(max(u.width, 1u));
    let hf = f32(max(u.height, 1u));
    let uv = vec2<f32>((f32(px) + 0.5) / wf, (f32(py) + 0.5) / hf);
    let aspect = wf / hf;

    var progress: f32 = 0.0;
    if (u.duration > 1e-6) {
        progress = clamp(u.t / u.duration, 0.0, 1.0);
    } else {
        progress = fract(u.t);
    }

    // 1. Base cinema dark slate gradient with subtle deterministic wave
    let wave = 0.5 + 0.5 * sin(uv.x * 8.0 + u.t * 1.5) * cos(uv.y * 6.0 - u.t * 1.1);
    var col = mix(
        vec3<f32>(0.05, 0.07, 0.11),
        vec3<f32>(0.12, 0.16, 0.24),
        clamp(uv.y * 0.75 + wave * 0.25, 0.0, 1.0),
    );

    // 2. Subtle geometric grid (16x9 subdivisions)
    let gx = fract(uv.x * 16.0);
    let gy = fract(uv.y * 9.0);
    if (gx < 0.015 || gy < 0.015) {
        col = mix(col, vec3<f32>(0.24, 0.30, 0.40), 0.22);
    }

    // 3. Action-safe (5%) and title-safe (10%) border guides
    let dx_edge = min(uv.x, 1.0 - uv.x);
    let dy_edge = min(uv.y, 1.0 - uv.y);
    let d_edge = min(dx_edge, dy_edge);
    if (abs(d_edge - 0.05) < 0.0025) {
        col = mix(col, vec3<f32>(0.85, 0.88, 0.92), 0.45);
    }
    if (abs(d_edge - 0.10) < 0.0020) {
        col = mix(col, vec3<f32>(0.40, 0.72, 0.95), 0.35);
    }

    // 4. Center crosshair + time-driven orbital marker (aspect-corrected)
    let centered = vec2<f32>((uv.x - 0.5) * aspect, uv.y - 0.5);
    let radial = length(centered);
    if (abs(radial - 0.22) < 0.0035) {
        col = mix(col, vec3<f32>(0.35, 0.78, 0.96), 0.70);
    }
    if ((abs(centered.x) < 0.0025 && abs(centered.y) < 0.08) ||
        (abs(centered.y) < 0.0025 && abs(centered.x) < 0.08)) {
        col = mix(col, vec3<f32>(0.92, 0.94, 0.98), 0.65);
    }

    let angle = u.t * TAU * 0.5;
    let orb = vec2<f32>(cos(angle) * 0.22, sin(angle) * 0.22);
    let d_orb = length(centered - orb);
    let orb_glow = 1.0 - smoothstep(0.018, 0.055, d_orb);
    let orb_core = 1.0 - smoothstep(0.012, 0.020, d_orb);
    col = mix(col, vec3<f32>(0.98, 0.45, 0.16), orb_glow * 0.55);
    col = mix(col, vec3<f32>(1.00, 0.94, 0.82), orb_core);

    // 5. Progress scrub bar (y in [0.80, 0.84], x in [0.10, 0.90])
    if (uv.y >= 0.80 && uv.y <= 0.84 && uv.x >= 0.10 && uv.x <= 0.90) {
        let bar_u = (uv.x - 0.10) / 0.80;
        if (bar_u <= progress) {
            col = mix(vec3<f32>(0.18, 0.74, 0.92), vec3<f32>(0.98, 0.52, 0.20), bar_u);
        } else {
            col = vec3<f32>(0.15, 0.18, 0.23);
        }
    }

    // 6. 7-patch Rec.709 SMPTE-style color reference strip (y in [0.88, 0.95])
    if (uv.y >= 0.88 && uv.y <= 0.95 && uv.x >= 0.10 && uv.x <= 0.90) {
        let strip_u = (uv.x - 0.10) / 0.80;
        let band = min(u32(floor(strip_u * 7.0)), 6u);
        if (band == 0u) {
            col = vec3<f32>(0.75, 0.75, 0.75); // 75% White
        } else if (band == 1u) {
            col = vec3<f32>(0.75, 0.75, 0.00); // Yellow
        } else if (band == 2u) {
            col = vec3<f32>(0.00, 0.75, 0.75); // Cyan
        } else if (band == 3u) {
            col = vec3<f32>(0.00, 0.75, 0.00); // Green
        } else if (band == 4u) {
            col = vec3<f32>(0.75, 0.00, 0.75); // Magenta
        } else if (band == 5u) {
            col = vec3<f32>(0.75, 0.00, 0.00); // Red
        } else {
            col = vec3<f32>(0.00, 0.00, 0.75); // Blue
        }
    }

    return vec4<f32>(clamp(col, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
}

@compute @workgroup_size(16, 16, 1)
fn render_procedural_card_rgba8(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= u.width || gid.y >= u.height) {
        return;
    }
    let idx = gid.y * u.width + gid.x;
    out_rgba8[idx] = pack4x8unorm(eval_procedural_pixel(gid.x, gid.y));
}

@compute @workgroup_size(16, 16, 1)
fn render_procedural_card_f32(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= u.width || gid.y >= u.height) {
        return;
    }
    let idx = gid.y * u.width + gid.x;
    out_f32[idx] = eval_procedural_pixel(gid.x, gid.y);
}
