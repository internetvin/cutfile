use std::f64::consts::PI;

/// Default room-tone level in dBFS for `card` nodes without explicit audio.
pub const DEFAULT_ROOM_TONE_DB: f32 = -52.0;

/// Default LCG seed for deterministic room-tone synthesis.
pub const DEFAULT_ROOM_TONE_SEED: u32 = 1337;

/// Convert decibels to linear amplitude (`10^(db / 20)`).
#[inline]
pub fn db_to_linear(db: f32) -> f32 {
    10.0_f32.powf(db / 20.0)
}

/// Deterministic subtle warm room-tone generator for `card` nodes (avoids jarring digital black).
/// Matches the exact LCG (`state * 1664525 + 1013904223`) and one-pole low-pass (`0.94 / 0.06`)
/// used by the Cutfile TypeScript compiler.
pub fn synthesize_room_tone(frames: usize, channels: usize, db: f32, seed: u32) -> Vec<f32> {
    if frames == 0 || channels == 0 {
        return Vec::new();
    }

    let mut out = vec![0.0f32; frames * channels];
    let amp = 10.0_f64.powf(db as f64 / 20.0);
    let mut state: u32 = seed;
    let mut lp: f64 = 0.0;

    for f in 0..frames {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let white = (state as f64 / u32::MAX as f64) * 2.0 - 1.0;
        lp = lp * 0.94 + white * 0.06;
        let sample = (lp * amp) as f32;
        let base = f * channels;
        for c in 0..channels {
            out[base + c] = sample;
        }
    }

    out
}

/// Raised-cosine S-curve fade-in and fade-out (click-free at boundaries).
/// Operates in place on interleaved `f32` PCM.
pub fn apply_fade(
    buf: &mut [f32],
    channels: usize,
    fade_in_frames: usize,
    fade_out_frames: usize,
) {
    if channels == 0 || buf.is_empty() {
        return;
    }

    let frames = buf.len() / channels;
    if frames == 0 {
        return;
    }

    let in_len = fade_in_frames.min(frames);
    if in_len > 0 {
        let denom = fade_in_frames.max(1) as f64;
        for f in 0..in_len {
            let g = (0.5 * (1.0 - (PI * f as f64 / denom).cos())) as f32;
            let base = f * channels;
            for c in 0..channels {
                buf[base + c] *= g;
            }
        }
    }

    let out_len = fade_out_frames.min(frames);
    if out_len > 0 {
        let denom = fade_out_frames.max(1) as f64;
        for f in 0..out_len {
            let idx = frames - 1 - f;
            let g = (0.5 * (1.0 - (PI * f as f64 / denom).cos())) as f32;
            let base = idx * channels;
            for c in 0..channels {
                buf[base + c] *= g;
            }
        }
    }
}

/// Apply linear gain in place to an interleaved `f32` buffer.
pub fn apply_gain(buf: &mut [f32], gain: f32) {
    if (gain - 1.0).abs() == 0.0 {
        return;
    }
    for s in buf.iter_mut() {
        *s *= gain;
    }
}

/// Envelope-follower ducking configuration for `audio.mix_under_dialogue`.
#[derive(Debug, Clone, Copy)]
pub struct DuckingParams {
    /// Un-ducked linear gain (default `0.35`, or `10^(base_db / 20)`).
    pub base_gain: f32,
    /// Ducked linear gain when dialogue is active (default `0.12`, or `10^(duck_db / 20)`).
    pub duck_gain: f32,
    /// Dialogue envelope threshold triggering ducking (default `0.02`).
    pub threshold: f32,
    /// Attack smoothing coefficient (default `0.01`).
    pub attack: f32,
    /// Release smoothing coefficient (default `0.0005`).
    pub release: f32,
    /// Gain transition smoothing coefficient (default `0.002`).
    pub gain_smooth: f32,
}

impl Default for DuckingParams {
    fn default() -> Self {
        Self {
            base_gain: 0.35,
            duck_gain: 0.12,
            threshold: 0.02,
            attack: 0.01,
            release: 0.0005,
            gain_smooth: 0.002,
        }
    }
}

/// Real-time envelope-following ducking (`audio.mix_under_dialogue`) against the dialogue bus.
/// Operates in place on `buf` starting at `timeline_start_frame`.
pub fn apply_mix_under_dialogue(
    buf: &mut [f32],
    dialogue_bus: &[f32],
    channels: usize,
    timeline_start_frame: i64,
    params: DuckingParams,
) {
    if channels == 0 || buf.is_empty() {
        return;
    }

    let frames = buf.len() / channels;
    let total_dialogue_frames = dialogue_bus.len() / channels;
    let mut env: f32 = 0.0;
    let mut gain_smooth: f32 = params.base_gain;

    let one_minus_attack = 1.0 - params.attack;
    let one_minus_release = 1.0 - params.release;
    let one_minus_gain_smooth = 1.0 - params.gain_smooth;

    for f in 0..frames {
        let global_f = timeline_start_frame + f as i64;
        let mut diag_abs: f32 = 0.0;
        if global_f >= 0 && (global_f as usize) < total_dialogue_frames {
            let d_base = (global_f as usize) * channels;
            for c in 0..channels {
                let a = dialogue_bus[d_base + c].abs();
                if a > diag_abs {
                    diag_abs = a;
                }
            }
        }

        if diag_abs > env {
            env = env * one_minus_attack + diag_abs * params.attack;
        } else {
            env = env * one_minus_release + diag_abs * params.release;
        }

        let target_gain = if env > params.threshold {
            params.duck_gain
        } else {
            params.base_gain
        };
        gain_smooth = gain_smooth * one_minus_gain_smooth + target_gain * params.gain_smooth;

        let base = f * channels;
        for c in 0..channels {
            buf[base + c] *= gain_smooth;
        }
    }
}

/// Additively mix `src` into `dest` starting at `start_frame` (supports negative or out-of-bounds
/// offsets by clipping safely to `dest`).
pub fn mix_into(dest: &mut [f32], src: &[f32], channels: usize, start_frame: i64) {
    if channels == 0 || dest.is_empty() || src.is_empty() {
        return;
    }

    let dest_frames = dest.len() / channels;
    let src_frames = src.len() / channels;

    let (src_start, dest_start) = if start_frame < 0 {
        ((-start_frame) as usize, 0usize)
    } else {
        (0usize, start_frame as usize)
    };

    if src_start >= src_frames || dest_start >= dest_frames {
        return;
    }

    let copy_frames = (src_frames - src_start).min(dest_frames - dest_start);
    let src_slice = &src[src_start * channels..(src_start + copy_frames) * channels];
    let dest_slice = &mut dest[dest_start * channels..(dest_start + copy_frames) * channels];

    for (d, &s) in dest_slice.iter_mut().zip(src_slice.iter()) {
        *d += s;
    }
}
