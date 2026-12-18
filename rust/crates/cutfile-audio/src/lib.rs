pub mod dsp;
pub mod wav;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

use cutfile_core::{
    AssetKind, NodeKind, RationalTime, ResolvedNode, ResolvedPlan, CutfileError, Cutfile,
};
use serde_json::Value;
use thiserror::Error;

pub use dsp::{
    apply_fade, apply_gain, apply_mix_under_dialogue, db_to_linear, mix_into, synthesize_room_tone,
    DuckingParams, DEFAULT_ROOM_TONE_DB, DEFAULT_ROOM_TONE_SEED,
};
pub use wav::{
    decode_pcm_slice_to_interleaved_float, encode_wav16, parse_wav_header_reader,
    parse_wav_header_slice, read_wav_range, remix_channels, resample_interleaved, soft_limit,
    WavError, WavHeader, WavSource, WAVE_FORMAT_IEEE_FLOAT, WAVE_FORMAT_PCM,
};

#[derive(Debug, Error)]
pub enum AudioError {
    #[error("Cutfile core error: {0}")]
    Core(#[from] CutfileError),
    #[error("WAV error: {0}")]
    Wav(#[from] WavError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("ffmpeg encoding failed: {0}")]
    FfmpegFailed(String),
    #[error("invalid audio configuration: {0}")]
    InvalidConfig(&'static str),
}

#[derive(Debug, Clone, Default)]
pub struct AudioCompileOptions {
    /// Base directory for resolving relative external asset URIs
    /// (defaults to parent directory of the `.cut` file, or current working directory for `:memory:`).
    pub base_dir: Option<PathBuf>,
    /// Optional output path (`.wav` written directly from RAM; `.m4a` / `.aac` encoded via `ffmpeg`).
    pub output_path: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct AudioCompileResult {
    pub wav_bytes: Vec<u8>,
    pub sample_rate: u32,
    pub channels: u16,
    pub total_frames: usize,
    pub duration_seconds: f64,
    pub ram_compile_ms: f64,
    pub output_path: Option<PathBuf>,
}

/// Internal conversion trait so `ResolvedPlan` / `ResolvedSpan` / `ResolvedOverlay` / `ResolvedNode`
/// time fields work seamlessly whether typed as `RationalTime` or `[i64; 2]`.
trait IntoRational {
    fn into_rational(self) -> RationalTime;
}

impl IntoRational for RationalTime {
    #[inline]
    fn into_rational(self) -> RationalTime {
        self
    }
}

impl IntoRational for [i64; 2] {
    #[inline]
    fn into_rational(self) -> RationalTime {
        RationalTime::new(self[0], self[1])
    }
}

fn resolve_asset_path(uri: &str, base_dir: &Path) -> PathBuf {
    let p = Path::new(uri);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        base_dir.join(p)
    }
}

fn parse_param_rational(val: Option<&Value>, fallback: RationalTime) -> RationalTime {
    let Some(v) = val else {
        return fallback;
    };
    match v {
        Value::Array(arr) if arr.len() == 2 => {
            let num = arr[0]
                .as_i64()
                .or_else(|| arr[0].as_f64().map(|x| x.trunc() as i64));
            let den = arr[1]
                .as_i64()
                .or_else(|| arr[1].as_f64().map(|x| x.trunc() as i64));
            match (num, den) {
                (Some(n), Some(d)) if d != 0 => RationalTime::new(n, d),
                _ => fallback,
            }
        }
        Value::Object(map) => {
            let num = map
                .get("num")
                .and_then(|x| x.as_i64().or_else(|| x.as_f64().map(|f| f.trunc() as i64)));
            let den = map
                .get("den")
                .and_then(|x| x.as_i64().or_else(|| x.as_f64().map(|f| f.trunc() as i64)));
            match (num, den) {
                (Some(n), Some(d)) if d != 0 => RationalTime::new(n, d),
                _ => fallback,
            }
        }
        Value::Number(n) => {
            if let Some(secs) = n.as_f64() {
                const TIMESCALE: i64 = 48_000;
                RationalTime::new((secs * TIMESCALE as f64).round() as i64, TIMESCALE)
            } else {
                fallback
            }
        }
        _ => fallback,
    }
}

fn has_audio_capable_node(file: &Cutfile, node: &ResolvedNode) -> Result<bool, AudioError> {
    match node.kind {
        NodeKind::Media => {
            if let Some(asset_id) = node.asset_id.as_deref() {
                if let Some(asset) = file.get_asset(asset_id)? {
                    return Ok(matches!(asset.kind, AssetKind::Audio | AssetKind::Av));
                }
            }
            Ok(false)
        }
        NodeKind::Op => {
            for child in &node.inputs {
                if has_audio_capable_node(file, child)? {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        _ => Ok(false),
    }
}

#[allow(clippy::too_many_arguments)]
fn eval_audio_node(
    file: &Cutfile,
    node: &ResolvedNode,
    duration: RationalTime,
    timeline_start_frame: i64,
    base_dir: &Path,
    sample_rate: u32,
    channels: u16,
    dialogue_bus: &[f32],
) -> Result<Option<Vec<f32>>, AudioError> {
    let frames = duration.to_samples(sample_rate).max(0) as usize;
    if frames == 0 {
        return Ok(None);
    }
    let ch = channels as usize;

    match node.kind {
        NodeKind::Media => {
            let Some(asset_id) = node.asset_id.as_deref() else {
                return Ok(None);
            };
            let Some(asset) = file.get_asset(asset_id)? else {
                return Ok(None);
            };
            if !matches!(asset.kind, AssetKind::Audio | AssetKind::Av) {
                return Ok(None);
            }
            let in_time = node
                .in_time
                .map(IntoRational::into_rational)
                .unwrap_or(RationalTime::ZERO);

            if let Some(sha) = asset.blob_sha256.as_deref() {
                if let Some(blob) = file.get_blob(sha)? {
                    let pcm = read_wav_range(
                        WavSource::Blob(&blob.data),
                        in_time,
                        duration,
                        sample_rate,
                        channels,
                    )?;
                    return Ok(Some(pcm));
                }
            }
            if let Some(uri) = asset.uri.as_deref() {
                let full_path = resolve_asset_path(uri, base_dir);
                let pcm = read_wav_range(
                    WavSource::File(&full_path),
                    in_time,
                    duration,
                    sample_rate,
                    channels,
                )?;
                return Ok(Some(pcm));
            }
            Ok(None)
        }
        NodeKind::Card => {
            if node.params.get("room_tone").and_then(Value::as_bool) == Some(false) {
                return Ok(None);
            }
            let db = node
                .params
                .get("room_tone_db")
                .and_then(Value::as_f64)
                .map(|v| v as f32)
                .unwrap_or(DEFAULT_ROOM_TONE_DB);
            let seed = node
                .params
                .get("room_tone_seed")
                .and_then(Value::as_u64)
                .map(|v| v as u32)
                .unwrap_or(DEFAULT_ROOM_TONE_SEED);
            Ok(Some(synthesize_room_tone(frames, ch, db, seed)))
        }
        NodeKind::Gen => {
            let Some(lock) = node.lock.as_ref() else {
                return Ok(None);
            };
            if let Some(sha) = lock.blob_sha256.as_deref() {
                if let Some(blob) = file.get_blob(sha)? {
                    let pcm = read_wav_range(
                        WavSource::Blob(&blob.data),
                        RationalTime::ZERO,
                        duration,
                        sample_rate,
                        channels,
                    )?;
                    return Ok(Some(pcm));
                }
            }
            if let Some(uri) = lock.cached_uri.as_deref() {
                let full_path = resolve_asset_path(uri, base_dir);
                let pcm = read_wav_range(
                    WavSource::File(&full_path),
                    RationalTime::ZERO,
                    duration,
                    sample_rate,
                    channels,
                )?;
                return Ok(Some(pcm));
            }
            Ok(None)
        }
        NodeKind::Op => {
            let mut buf: Option<Vec<f32>> = None;
            for child in &node.inputs {
                if let Some(cb) = eval_audio_node(
                    file,
                    child,
                    duration,
                    timeline_start_frame,
                    base_dir,
                    sample_rate,
                    channels,
                    dialogue_bus,
                )? {
                    let target = buf.get_or_insert_with(|| vec![0.0f32; frames * ch]);
                    let len = target.len().min(cb.len());
                    for i in 0..len {
                        target[i] += cb[i];
                    }
                }
            }

            let Some(mut buf) = buf else {
                return Ok(None);
            };

            match node.op_name.as_deref() {
                Some("audio.fade") => {
                    let fade_in = parse_param_rational(node.params.get("in"), RationalTime::ZERO)
                        .to_samples(sample_rate)
                        .max(0) as usize;
                    let fade_out =
                        parse_param_rational(node.params.get("out"), RationalTime::ZERO)
                            .to_samples(sample_rate)
                            .max(0) as usize;
                    apply_fade(&mut buf, ch, fade_in, fade_out);
                }
                Some("audio.gain") => {
                    let gain = if let Some(g) = node.params.get("gain").and_then(Value::as_f64) {
                        g as f32
                    } else if let Some(db) = node
                        .params
                        .get("db")
                        .or_else(|| node.params.get("gain_db"))
                        .and_then(Value::as_f64)
                    {
                        db_to_linear(db as f32)
                    } else {
                        1.0
                    };
                    apply_gain(&mut buf, gain);
                }
                Some("audio.mix_under_dialogue") => {
                    let mut duck = DuckingParams::default();
                    if let Some(base_db) = node.params.get("base_db").and_then(Value::as_f64) {
                        duck.base_gain = db_to_linear(base_db as f32);
                    }
                    if let Some(duck_db) = node.params.get("duck_db").and_then(Value::as_f64) {
                        duck.duck_gain = db_to_linear(duck_db as f32);
                    }
                    apply_mix_under_dialogue(&mut buf, dialogue_bus, ch, timeline_start_frame, duck);
                }
                _ => {}
            }

            Ok(Some(buf))
        }
        _ => Ok(None),
    }
}

fn write_audio_output(output_path: &Path, wav_bytes: &[u8]) -> Result<(), AudioError> {
    let ext = output_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());

    if matches!(ext.as_deref(), Some("m4a" | "aac")) {
        let mut tmp_os = output_path.as_os_str().to_os_string();
        tmp_os.push(".tmp.wav");
        let tmp_wav = PathBuf::from(tmp_os);

        std::fs::write(&tmp_wav, wav_bytes)?;
        let status = Command::new("ffmpeg")
            .arg("-y")
            .arg("-loglevel")
            .arg("error")
            .arg("-i")
            .arg(&tmp_wav)
            .arg("-c:a")
            .arg("aac")
            .arg("-b:a")
            .arg("192k")
            .arg(output_path)
            .output();

        let _ = std::fs::remove_file(&tmp_wav);

        let output = status?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(AudioError::FfmpegFailed(if stderr.is_empty() {
                format!("exit status {}", output.status)
            } else {
                stderr
            }));
        }
    } else {
        std::fs::write(output_path, wav_bytes)?;
    }
    Ok(())
}

/// Target A: Ultra-fast (<50ms) In-RAM PCM Radio-Edit Compiler.
/// Evaluates audio media slices, room-tone cards, fades, gains, and ducking ops directly in RAM.
pub fn compile_audio_in_ram(
    file: &Cutfile,
    plan: &ResolvedPlan,
    options: &AudioCompileOptions,
) -> Result<AudioCompileResult, AudioError> {
    let t0 = Instant::now();

    let sr = plan.output.sample_rate;
    let ch = plan.output.channels as u16;
    if sr == 0 || ch == 0 {
        return Err(AudioError::InvalidConfig(
            "plan output sample_rate and channels must be non-zero",
        ));
    }

    let base_dir: PathBuf = match &options.base_dir {
        Some(dir) => dir.clone(),
        None => {
            let p = Path::new(file.path());
            if p == Path::new(":memory:") || p.as_os_str().is_empty() {
                std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
            } else {
                p.parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| PathBuf::from("."))
            }
        }
    };

    let total_duration = plan.duration.into_rational();
    let total_frames = total_duration.to_samples(sr).max(1) as usize;
    let ch_usize = ch as usize;

    let mut master_mix = vec![0.0f32; total_frames * ch_usize];
    let mut dialogue_bus = vec![0.0f32; total_frames * ch_usize];

    // Pass 1: Main timeline spans (dialogue & primary sync sound)
    for span in &plan.spans {
        let start_frame = span.start.into_rational().to_samples(sr);
        let dur = span.duration.into_rational();

        let mut has_explicit_audio = false;
        for node in &span.nodes {
            if node.kind != NodeKind::Card && has_audio_capable_node(file, node)? {
                has_explicit_audio = true;
                break;
            }
        }

        for node in &span.nodes {
            if node.kind == NodeKind::Card && has_explicit_audio {
                continue;
            }
            if let Some(buf) = eval_audio_node(
                file,
                node,
                dur,
                start_frame,
                &base_dir,
                sr,
                ch,
                &dialogue_bus,
            )? {
                mix_into(&mut dialogue_bus, &buf, ch_usize, start_frame);
                mix_into(&mut master_mix, &buf, ch_usize, start_frame);
            }
        }
    }

    // Pass 2: Overlays (music beds, SFX, J/L-cut tails)
    for ov in &plan.overlays {
        let start_frame = ov.start.into_rational().to_samples(sr);
        let dur = ov.duration.into_rational();
        if let Some(buf) = eval_audio_node(
            file,
            &ov.node,
            dur,
            start_frame,
            &base_dir,
            sr,
            ch,
            &dialogue_bus,
        )? {
            mix_into(&mut master_mix, &buf, ch_usize, start_frame);
        }
    }

    let wav_bytes = encode_wav16(&master_mix, sr, ch)?;
    let ram_compile_ms = t0.elapsed().as_secs_f64() * 1000.0;

    if let Some(out_path) = options.output_path.as_deref() {
        write_audio_output(out_path, &wav_bytes)?;
    }

    Ok(AudioCompileResult {
        wav_bytes,
        sample_rate: sr,
        channels: ch,
        total_frames,
        duration_seconds: total_frames as f64 / sr as f64,
        ram_compile_ms,
        output_path: options.output_path.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;
    use std::io::Cursor;

    /// Build a custom WAV buffer with arbitrary format, bits per sample, and optional JUNK chunk.
    fn build_test_wav(
        audio_format: u16,
        channels: u16,
        sample_rate: u32,
        bits_per_sample: u16,
        data: &[u8],
        extra_junk_bytes: usize,
    ) -> Vec<u8> {
        let block_align = channels * (bits_per_sample / 8);
        let byte_rate = sample_rate * block_align as u32;
        let junk_total = if extra_junk_bytes > 0 {
            8 + extra_junk_bytes + (extra_junk_bytes & 1)
        } else {
            0
        };
        let riff_size = (4 + 24 + junk_total + 8 + data.len()) as u32;

        let mut out = Vec::with_capacity(8 + riff_size as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&riff_size.to_le_bytes());
        out.extend_from_slice(b"WAVE");

        if extra_junk_bytes > 0 {
            out.extend_from_slice(b"JUNK");
            out.extend_from_slice(&(extra_junk_bytes as u32).to_le_bytes());
            out.resize(out.len() + extra_junk_bytes + (extra_junk_bytes & 1), 0xAB);
        }

        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&audio_format.to_le_bytes());
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&byte_rate.to_le_bytes());
        out.extend_from_slice(&block_align.to_le_bytes());
        out.extend_from_slice(&bits_per_sample.to_le_bytes());

        out.extend_from_slice(b"data");
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(data);
        out
    }

    #[test]
    fn wav_16bit_round_trip_blob_and_file_seek() {
        let sr = 48_000u32;
        let ch = 2u16;
        let frames = 4800usize; // 0.1 s
        let mut pcm = Vec::with_capacity(frames * ch as usize);
        for f in 0..frames {
            let t = f as f32 / sr as f32;
            pcm.push((TAU * 440.0 * t).sin() * 0.5);
            pcm.push((TAU * 880.0 * t).sin() * 0.25);
        }

        let wav = encode_wav16(&pcm, sr, ch).expect("encode_wav16");
        let hdr = parse_wav_header_slice(&wav).expect("parse header");
        assert_eq!(hdr.audio_format, WAVE_FORMAT_PCM);
        assert_eq!(hdr.num_channels, ch);
        assert_eq!(hdr.sample_rate, sr);
        assert_eq!(hdr.bits_per_sample, 16);
        assert_eq!(hdr.total_frames, frames as u64);

        // Full round-trip from blob
        let decoded = read_wav_range(
            WavSource::Blob(&wav),
            RationalTime::ZERO,
            RationalTime::new(1, 10),
            sr,
            ch,
        )
        .expect("read blob");
        assert_eq!(decoded.len(), pcm.len());
        for (a, b) in decoded.iter().zip(pcm.iter()) {
            assert!((a - b).abs() < 1e-4, "mismatch: {a} vs {b}");
        }

        // Byte-range sub-slice from an on-disk File via Seek: [0.025s, 0.075s]
        let tmp_path = std::env::temp_dir().join(format!(
            "cutfile_audio_test_seek_{}.wav",
            std::process::id()
        ));
        std::fs::write(&tmp_path, &wav).expect("write temp wav");
        let sliced = read_wav_range(
            WavSource::File(&tmp_path),
            RationalTime::new(1, 40), // 0.025 s = frame 1200
            RationalTime::new(1, 20), // 0.050 s = 2400 frames
            sr,
            ch,
        )
        .expect("read file range");
        let _ = std::fs::remove_file(&tmp_path);

        assert_eq!(sliced.len(), 2400 * 2);
        let expected_slice = &pcm[1200 * 2..(1200 + 2400) * 2];
        for (a, b) in sliced.iter().zip(expected_slice.iter()) {
            assert!((a - b).abs() < 1e-4, "seek mismatch: {a} vs {b}");
        }
    }

    #[test]
    fn wav_24bit_32bit_pcm_and_f32_decode_with_large_junk_chunk() {
        // 24-bit PCM: +0.5 (0x400000), -1.0 (0x800000), 0.0 (0x000000), -0.5 (0xC00000)
        let mut raw24 = Vec::new();
        for val in [0x0040_0000i32, -0x0080_0000i32, 0i32, -0x0040_0000i32] {
            let b = val.to_le_bytes();
            raw24.extend_from_slice(&b[0..3]);
        }
        // Include a 6000-byte JUNK chunk (larger than 4096) to verify dynamic chunk walking.
        let wav24 = build_test_wav(WAVE_FORMAT_PCM, 1, 48_000, 24, &raw24, 6000);
        let mut cursor = Cursor::new(&wav24);
        let hdr24 = parse_wav_header_reader(&mut cursor).expect("parse 24-bit reader");
        assert_eq!(hdr24.bits_per_sample, 24);
        assert_eq!(hdr24.total_frames, 4);

        // Decode mono -> stereo upmix
        let out24 = decode_pcm_slice_to_interleaved_float(
            &wav24[hdr24.data_offset as usize..],
            &hdr24,
            4,
            2,
        );
        let expected = [0.5f32, -1.0, 0.0, -0.5];
        for (f, &exp) in expected.iter().enumerate() {
            assert!((out24[f * 2] - exp).abs() < 1e-6);
            assert!((out24[f * 2 + 1] - exp).abs() < 1e-6);
        }

        // 32-bit integer PCM
        let mut raw32 = Vec::new();
        for val in [1_073_741_824i32, -2_147_483_648i32] {
            raw32.extend_from_slice(&val.to_le_bytes());
        }
        let wav32 = build_test_wav(WAVE_FORMAT_PCM, 1, 48_000, 32, &raw32, 0);
        let hdr32 = parse_wav_header_slice(&wav32).expect("parse 32-bit");
        let out32 = decode_pcm_slice_to_interleaved_float(
            &wav32[hdr32.data_offset as usize..],
            &hdr32,
            2,
            1,
        );
        assert!((out32[0] - 0.5).abs() < 1e-6);
        assert!((out32[1] + 1.0).abs() < 1e-6);

        // 32-bit IEEE float stereo -> mono downmix
        let mut raw_f32 = Vec::new();
        for s in [0.8f32, 0.2f32, -0.6f32, 0.6f32] {
            raw_f32.extend_from_slice(&s.to_le_bytes());
        }
        let wav_f32 = build_test_wav(WAVE_FORMAT_IEEE_FLOAT, 2, 48_000, 32, &raw_f32, 0);
        let hdr_f32 = parse_wav_header_slice(&wav_f32).expect("parse f32");
        let out_f32 = decode_pcm_slice_to_interleaved_float(
            &wav_f32[hdr_f32.data_offset as usize..],
            &hdr_f32,
            2,
            1,
        );
        assert!((out_f32[0] - 0.5).abs() < 1e-6);
        assert!(out_f32[1].abs() < 1e-6);
    }

    #[test]
    fn resampler_and_soft_limiter_behavior() {
        // Linear ramp resampled from 24 kHz -> 48 kHz doubles frame count smoothly.
        let input = vec![0.0f32, 0.25, 0.5, 0.75, 1.0];
        let resampled = resample_interleaved(input, 24_000, 48_000, 9, 1);
        assert_eq!(resampled.len(), 9);
        assert!((resampled[0] - 0.0).abs() < 1e-6);
        assert!((resampled[1] - 0.125).abs() < 1e-6);
        assert!((resampled[2] - 0.25).abs() < 1e-6);
        assert!((resampled[4] - 0.5).abs() < 1e-6);
        assert!((resampled[8] - 1.0).abs() < 1e-6);

        // Soft limiter: linear <= 0.95, smooth saturation above
        assert_eq!(soft_limit(0.0), 0.0);
        assert_eq!(soft_limit(0.95), 0.95);
        assert_eq!(soft_limit(-0.95), -0.95);
        assert_eq!(soft_limit(f32::NAN), 0.0);
        let warm = soft_limit(1.0);
        assert!(warm > 0.95 && warm < 1.0, "expected (0.95, 1.0), got {warm}");
        let neg_warm = soft_limit(-1.0);
        assert!(
            neg_warm < -0.95 && neg_warm > -1.0,
            "expected (-1.0, -0.95), got {neg_warm}"
        );
        let hot = soft_limit(2.0);
        assert!(hot > warm && hot <= 1.0, "expected ({warm}, 1.0], got {hot}");
        let neg_hot = soft_limit(-2.0);
        assert!(
            neg_hot < neg_warm && neg_hot >= -1.0,
            "expected [-1.0, {neg_warm}), got {neg_hot}"
        );
    }

    #[test]
    fn raised_cosine_fade_is_click_free_and_symmetric() {
        let frames = 1000usize;
        let ch = 2usize;
        let mut buf = vec![1.0f32; frames * ch];
        apply_fade(&mut buf, ch, 100, 100);

        // Exact zero at both boundaries -> zero-click
        assert_eq!(buf[0], 0.0);
        assert_eq!(buf[1], 0.0);
        assert_eq!(buf[(frames - 1) * ch], 0.0);
        assert_eq!(buf[(frames - 1) * ch + 1], 0.0);

        // Midpoint of raised-cosine fade-in at f = 50 -> 0.5 * (1 - cos(pi/2)) = 0.5
        assert!((buf[50 * ch] - 0.5).abs() < 1e-5);
        assert!((buf[(frames - 1 - 50) * ch] - 0.5).abs() < 1e-5);

        // Sustain region untouched
        assert_eq!(buf[500 * ch], 1.0);
        assert_eq!(buf[500 * ch + 1], 1.0);
    }

    #[test]
    fn room_tone_is_deterministic_quiet_and_scales_with_db() {
        let a = synthesize_room_tone(4800, 2, DEFAULT_ROOM_TONE_DB, DEFAULT_ROOM_TONE_SEED);
        let b = synthesize_room_tone(4800, 2, DEFAULT_ROOM_TONE_DB, DEFAULT_ROOM_TONE_SEED);
        assert_eq!(a, b);
        assert_eq!(a.len(), 9600);

        // Stereo channels match identically
        for f in 0..4800 {
            assert_eq!(a[f * 2], a[f * 2 + 1]);
        }

        let peak = a.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(peak > 0.0, "room tone must be non-silent");
        assert!(peak < 0.01, "default -52 dB room tone should stay quiet (peak={peak})");

        // +6 dB should approximately double sample amplitude
        let louder = synthesize_room_tone(4800, 2, DEFAULT_ROOM_TONE_DB + 6.0206, DEFAULT_ROOM_TONE_SEED);
        let ratio = louder[100] / a[100];
        assert!((ratio - 2.0).abs() < 1e-3, "expected ~2.0x scaling, got {ratio}");
    }

    #[test]
    fn ducking_tracks_dialogue_envelope_and_recovers() {
        let sr = 48_000usize;
        let ch = 2usize;
        let total_frames = sr * 3; // 3 seconds: 0-1s silent, 1-2s dialogue, 2-3s silent

        let mut dialogue_bus = vec![0.0f32; total_frames * ch];
        for f in sr..(sr * 2) {
            let t = f as f32 / sr as f32;
            let s = (TAU * 300.0 * t).sin() * 0.6;
            dialogue_bus[f * ch] = s;
            dialogue_bus[f * ch + 1] = s;
        }

        // Constant unit-amplitude music bed across all 3 seconds
        let mut music = vec![1.0f32; total_frames * ch];
        let params = DuckingParams::default();
        apply_mix_under_dialogue(&mut music, &dialogue_bus, ch, 0, params);

        // Before dialogue (t = 0.5s): near base_gain (0.35)
        let pre = music[(sr / 2) * ch];
        assert!(
            (pre - params.base_gain).abs() < 0.01,
            "pre-dialogue gain should stay near base_gain {}, got {pre}",
            params.base_gain
        );

        // During dialogue (t = 1.5s): ducked down near duck_gain (0.12)
        let during = music[(sr + sr / 2) * ch];
        assert!(
            (during - params.duck_gain).abs() < 0.01,
            "during-dialogue gain should duck near duck_gain {}, got {during}",
            params.duck_gain
        );

        // After dialogue recovery (t = 2.95s): recovered back above midpoint toward base_gain
        let post = music[(sr * 2 + (sr * 95 / 100)) * ch];
        assert!(
            post > 0.25 && post <= params.base_gain + 0.01,
            "post-dialogue gain should recover toward base_gain, got {post}"
        );
    }

    #[test]
    fn mix_into_handles_negative_and_clipped_offsets() {
        let mut dest = vec![1.0f32; 8]; // 4 stereo frames
        let src = vec![0.5f32, 0.25, 0.5, 0.25, 0.5, 0.25]; // 3 stereo frames

        // Start at frame -1: skips src frame 0, mixes src frames 1..3 into dest frames 0..2
        mix_into(&mut dest, &src, 2, -1);
        assert_eq!(dest, vec![1.5, 1.25, 1.5, 1.25, 1.0, 1.0, 1.0, 1.0]);

        // Start at frame 3: mixes only src frame 0 into dest frame 3
        mix_into(&mut dest, &src, 2, 3);
        assert_eq!(dest, vec![1.5, 1.25, 1.5, 1.25, 1.0, 1.0, 1.5, 1.25]);
    }

    #[test]
    fn end_to_end_compile_audio_in_ram_with_cutfile_core() {
        use cutfile_core::{
            empty_json_object, AnchorEdge, Asset, FilmConfig, NodeSpec, OverlaySpec,
            ResolveOptions, SequenceItemKind,
        };
        use serde_json::json;

        let sr = 48_000u32;
        let ch = 2u16;

        // Build an embedded 1-second 440 Hz dialogue WAV blob and a 2-second 220 Hz music bed blob.
        let mut diag_pcm = Vec::with_capacity(sr as usize * 2);
        for f in 0..sr as usize {
            let s = (TAU * 440.0 * f as f32 / sr as f32).sin() * 0.5;
            diag_pcm.push(s);
            diag_pcm.push(s);
        }
        let diag_wav = encode_wav16(&diag_pcm, sr, ch).unwrap();

        let mut music_pcm = Vec::with_capacity(sr as usize * 4);
        for f in 0..(sr as usize * 2) {
            let s = (TAU * 220.0 * f as f32 / sr as f32).sin() * 0.4;
            music_pcm.push(s);
            music_pcm.push(s);
        }
        let music_wav = encode_wav16(&music_pcm, sr, ch).unwrap();

        let film = FilmConfig::new("audio_test_film", "seq_root");
        let file = Cutfile::create_in_memory(&film).unwrap();

        let diag_sha = file.put_blob(&diag_wav, "audio/wav").unwrap();
        let music_sha = file.put_blob(&music_wav, "audio/wav").unwrap();

        file.put_asset(&Asset {
            id: "a_diag".into(),
            kind: AssetKind::Audio,
            uri: None,
            proxy_uri: None,
            blob_sha256: Some(diag_sha),
            sha256: None,
            engine: None,
            width: None,
            height: None,
            fps: None,
            sample_rate: Some(sr),
            channels: Some(ch as u32),
            color_space: None,
            duration: Some(RationalTime::new(1, 1)),
            start_tc: None,
            meta: empty_json_object(),
        })
        .unwrap();

        file.put_asset(&Asset {
            id: "a_music".into(),
            kind: AssetKind::Audio,
            uri: None,
            proxy_uri: None,
            blob_sha256: Some(music_sha),
            sha256: None,
            engine: None,
            width: None,
            height: None,
            fps: None,
            sample_rate: Some(sr),
            channels: Some(ch as u32),
            color_space: None,
            duration: Some(RationalTime::new(2, 1)),
            start_tc: None,
            meta: empty_json_object(),
        })
        .unwrap();

        // Span 1 (1s): dialogue wrapped in click-free audio.fade
        file.put_span("s1_diag", "t1", &empty_json_object()).unwrap();
        file.put_take(
            "s1_diag",
            "t1",
            RationalTime::new(1, 1),
            &[NodeSpec {
                id: "n_diag_fade".into(),
                kind: NodeKind::Op,
                layer: 0,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: Some("audio.fade".into()),
                params: json!({ "in": [1, 100], "out": [1, 100] }),
                inputs: vec![NodeSpec {
                    id: "n_diag_media".into(),
                    kind: NodeKind::Media,
                    layer: 0,
                    asset_id: Some("a_diag".into()),
                    in_time: Some(RationalTime::ZERO),
                    out_time: Some(RationalTime::new(1, 1)),
                    rate: Some(RationalTime::ONE),
                    op_name: None,
                    params: empty_json_object(),
                    inputs: vec![],
                    meta: empty_json_object(),
                }],
                meta: empty_json_object(),
            }],
            &empty_json_object(),
        )
        .unwrap();

        // Span 2 (1s): room-tone card
        file.put_span("s2_card", "t1", &empty_json_object()).unwrap();
        file.put_take(
            "s2_card",
            "t1",
            RationalTime::new(1, 1),
            &[NodeSpec {
                id: "n_card".into(),
                kind: NodeKind::Card,
                layer: 0,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: None,
                params: json!({ "room_tone_db": -52.0 }),
                inputs: vec![],
                meta: empty_json_object(),
            }],
            &empty_json_object(),
        )
        .unwrap();

        file.append_sequence_item("seq_root", SequenceItemKind::Span, "s1_diag", None)
            .unwrap();
        file.append_sequence_item("seq_root", SequenceItemKind::Span, "s2_card", None)
            .unwrap();

        // Music bed overlay across full 2 seconds ducked under dialogue
        file.put_overlay(&OverlaySpec {
            id: "ov_music".into(),
            layer: 10,
            start_ref_span_id: "s1_diag".into(),
            start_event_id: None,
            start_edge: Some(AnchorEdge::Start),
            start_offset: Some(RationalTime::ZERO),
            start_fallback_offset: None,
            duration: Some(RationalTime::new(2, 1)),
            end_ref_span_id: None,
            end_event_id: None,
            end_edge: None,
            end_offset: None,
            node: NodeSpec {
                id: "n_music_duck".into(),
                kind: NodeKind::Op,
                layer: 10,
                asset_id: None,
                in_time: None,
                out_time: None,
                rate: Some(RationalTime::ONE),
                op_name: Some("audio.mix_under_dialogue".into()),
                params: json!({ "base_db": -9.0, "duck_db": -20.0 }),
                inputs: vec![NodeSpec {
                    id: "n_music_media".into(),
                    kind: NodeKind::Media,
                    layer: 10,
                    asset_id: Some("a_music".into()),
                    in_time: Some(RationalTime::ZERO),
                    out_time: Some(RationalTime::new(2, 1)),
                    rate: Some(RationalTime::ONE),
                    op_name: None,
                    params: empty_json_object(),
                    inputs: vec![],
                    meta: empty_json_object(),
                }],
                meta: empty_json_object(),
            },
            meta: empty_json_object(),
        })
        .unwrap();

        let plan = file.resolve(&ResolveOptions::default()).unwrap();
        let result = compile_audio_in_ram(&file, &plan, &AudioCompileOptions::default()).unwrap();

        assert_eq!(result.sample_rate, sr);
        assert_eq!(result.channels, ch);
        assert_eq!(result.total_frames, sr as usize * 2);
        assert!((result.duration_seconds - 2.0).abs() < 1e-6);

        let hdr = parse_wav_header_slice(&result.wav_bytes).unwrap();
        assert_eq!(hdr.total_frames, (sr as u64) * 2);
        assert_eq!(hdr.sample_rate, sr);
        assert_eq!(hdr.num_channels, ch);
    }
}
