use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use cutfile_core::RationalTime;
use thiserror::Error;

/// WAVE_FORMAT_PCM
pub const WAVE_FORMAT_PCM: u16 = 1;
/// WAVE_FORMAT_IEEE_FLOAT
pub const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
/// WAVE_FORMAT_EXTENSIBLE
const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

const INV_32768: f32 = 1.0 / 32768.0;
const INV_8388608: f32 = 1.0 / 8_388_608.0;
const INV_2147483648: f64 = 1.0 / 2_147_483_648.0;

#[derive(Debug, Error)]
pub enum WavError {
    #[error("I/O error reading WAV: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid WAV header: {0}")]
    InvalidHeader(&'static str),
    #[error("WAV file missing required chunk: {0}")]
    MissingChunk(&'static str),
    #[error("unsupported WAV format: audio_format={audio_format}, bits_per_sample={bits_per_sample}")]
    UnsupportedFormat {
        audio_format: u16,
        bits_per_sample: u16,
    },
    #[error("invalid WAV parameters: {0}")]
    InvalidParameters(&'static str),
    #[error("WAV output exceeds 4 GiB RIFF size limit ({0} bytes)")]
    TooLarge(usize),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WavHeader {
    /// 1 = PCM integer, 3 = IEEE 754 float (resolved from WAVE_FORMAT_EXTENSIBLE if present).
    pub audio_format: u16,
    pub num_channels: u16,
    pub sample_rate: u32,
    pub bits_per_sample: u16,
    pub block_align: u16,
    /// Byte offset of the first sample byte inside the `data` chunk.
    pub data_offset: u64,
    /// Clamped byte length of the `data` chunk.
    pub data_size: u64,
    /// Total audio frames in the `data` chunk (`data_size / block_align`).
    pub total_frames: u64,
}

#[derive(Debug, Clone, Copy)]
pub enum WavSource<'a> {
    Blob(&'a [u8]),
    File(&'a Path),
}

fn validate_format(
    audio_format: u16,
    num_channels: u16,
    sample_rate: u32,
    bits_per_sample: u16,
    block_align: u16,
) -> Result<(), WavError> {
    if num_channels == 0 {
        return Err(WavError::InvalidHeader("channel count is zero"));
    }
    if sample_rate == 0 {
        return Err(WavError::InvalidHeader("sample rate is zero"));
    }
    if block_align == 0 {
        return Err(WavError::InvalidHeader("block align is zero"));
    }
    let supported = matches!(
        (audio_format, bits_per_sample),
        (WAVE_FORMAT_PCM, 16 | 24 | 32) | (WAVE_FORMAT_IEEE_FLOAT, 32)
    );
    if !supported {
        return Err(WavError::UnsupportedFormat {
            audio_format,
            bits_per_sample,
        });
    }
    let min_block = (bits_per_sample / 8) as usize * num_channels as usize;
    if (block_align as usize) < min_block {
        return Err(WavError::InvalidHeader("block_align smaller than frame size"));
    }
    Ok(())
}

fn parse_fmt_chunk(chunk: &[u8]) -> Result<(u16, u16, u32, u16, u16), WavError> {
    if chunk.len() < 16 {
        return Err(WavError::InvalidHeader("fmt chunk shorter than 16 bytes"));
    }
    let mut audio_format = u16::from_le_bytes([chunk[0], chunk[1]]);
    let num_channels = u16::from_le_bytes([chunk[2], chunk[3]]);
    let sample_rate = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
    let block_align = u16::from_le_bytes([chunk[12], chunk[13]]);
    let bits_per_sample = u16::from_le_bytes([chunk[14], chunk[15]]);

    if audio_format == WAVE_FORMAT_EXTENSIBLE && chunk.len() >= 40 {
        // SubFormat GUID starts at offset 24; first 2 bytes LE encode the base format tag.
        audio_format = u16::from_le_bytes([chunk[24], chunk[25]]);
    }

    validate_format(
        audio_format,
        num_channels,
        sample_rate,
        bits_per_sample,
        block_align,
    )?;

    Ok((
        audio_format,
        num_channels,
        sample_rate,
        bits_per_sample,
        block_align,
    ))
}

/// Parse a RIFF/WAVE header from an in-memory byte slice without copying sample data.
pub fn parse_wav_header_slice(buf: &[u8]) -> Result<WavHeader, WavError> {
    if buf.len() < 12 || &buf[0..4] != b"RIFF" || &buf[8..12] != b"WAVE" {
        return Err(WavError::InvalidHeader(
            "expected RIFF/WAVE magic header",
        ));
    }

    let mut offset: usize = 12;
    let mut fmt: Option<(u16, u16, u32, u16, u16)> = None;
    let mut data: Option<(u64, u64)> = None;

    while offset.checked_add(8).is_some_and(|end| end <= buf.len()) {
        let id = &buf[offset..offset + 4];
        let size = u32::from_le_bytes([
            buf[offset + 4],
            buf[offset + 5],
            buf[offset + 6],
            buf[offset + 7],
        ]) as usize;
        let chunk_start = offset + 8;

        if id == b"fmt " {
            let chunk_end = chunk_start.saturating_add(size).min(buf.len());
            fmt = Some(parse_fmt_chunk(&buf[chunk_start..chunk_end])?);
        } else if id == b"data" {
            let avail = buf.len().saturating_sub(chunk_start);
            let actual_size = size.min(avail) as u64;
            data = Some((chunk_start as u64, actual_size));
            if fmt.is_some() {
                break;
            }
        }

        let padded = size.saturating_add(size & 1);
        match chunk_start.checked_add(padded) {
            Some(next) if next > offset => offset = next,
            _ => break,
        }
    }

    let (audio_format, num_channels, sample_rate, bits_per_sample, block_align) =
        fmt.ok_or(WavError::MissingChunk("fmt "))?;
    let (data_offset, data_size) = data.ok_or(WavError::MissingChunk("data"))?;

    Ok(WavHeader {
        audio_format,
        num_channels,
        sample_rate,
        bits_per_sample,
        block_align,
        data_offset,
        data_size,
        total_frames: data_size / block_align as u64,
    })
}

/// Parse a RIFF/WAVE header from a seekable reader, skipping metadata chunks via `Seek`.
pub fn parse_wav_header_reader<R: Read + Seek>(reader: &mut R) -> Result<WavHeader, WavError> {
    let file_len = reader.seek(SeekFrom::End(0))?;
    reader.seek(SeekFrom::Start(0))?;

    if file_len < 12 {
        return Err(WavError::InvalidHeader("file shorter than 12 bytes"));
    }

    let mut riff = [0u8; 12];
    reader.read_exact(&mut riff)?;
    if &riff[0..4] != b"RIFF" || &riff[8..12] != b"WAVE" {
        return Err(WavError::InvalidHeader(
            "expected RIFF/WAVE magic header",
        ));
    }

    let mut pos: u64 = 12;
    let mut fmt: Option<(u16, u16, u32, u16, u16)> = None;
    let mut data: Option<(u64, u64)> = None;

    while pos.checked_add(8).is_some_and(|end| end <= file_len) {
        let mut hdr = [0u8; 8];
        reader.read_exact(&mut hdr)?;
        let id = &hdr[0..4];
        let size = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as u64;
        let chunk_start = pos + 8;

        if id == b"fmt " {
            // Read up to 64 bytes (standard fmt is 16, extensible is 40).
            let to_read = size.min(64).min(file_len.saturating_sub(chunk_start)) as usize;
            let mut fmt_buf = vec![0u8; to_read];
            reader.read_exact(&mut fmt_buf)?;
            fmt = Some(parse_fmt_chunk(&fmt_buf)?);
        } else if id == b"data" {
            let avail = file_len.saturating_sub(chunk_start);
            let actual_size = size.min(avail);
            data = Some((chunk_start, actual_size));
            if fmt.is_some() {
                break;
            }
        }

        let padded = size.saturating_add(size & 1);
        match chunk_start.checked_add(padded) {
            Some(next) if next > pos && next <= file_len => {
                pos = next;
                reader.seek(SeekFrom::Start(pos))?;
            }
            _ => break,
        }
    }

    let (audio_format, num_channels, sample_rate, bits_per_sample, block_align) =
        fmt.ok_or(WavError::MissingChunk("fmt "))?;
    let (data_offset, data_size) = data.ok_or(WavError::MissingChunk("data"))?;

    Ok(WavHeader {
        audio_format,
        num_channels,
        sample_rate,
        bits_per_sample,
        block_align,
        data_offset,
        data_size,
        total_frames: data_size / block_align as u64,
    })
}

#[inline(always)]
fn decode_sample(bytes: &[u8], audio_format: u16, bits_per_sample: u16) -> f32 {
    match (audio_format, bits_per_sample) {
        (WAVE_FORMAT_PCM, 16) => i16::from_le_bytes([bytes[0], bytes[1]]) as f32 * INV_32768,
        (WAVE_FORMAT_PCM, 24) => {
            let raw = (bytes[0] as i32) | ((bytes[1] as i32) << 8) | ((bytes[2] as i32) << 16);
            // Arithmetic shift sign-extends bit 23 into bits 24..31.
            let signed = (raw << 8) >> 8;
            signed as f32 * INV_8388608
        }
        (WAVE_FORMAT_PCM, 32) => {
            let val = i32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
            (val as f64 * INV_2147483648) as f32
        }
        (WAVE_FORMAT_IEEE_FLOAT, 32) => {
            f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
        }
        _ => 0.0,
    }
}

/// Decode raw interleaved PCM bytes into interleaved `f32` samples with channel upmix/downmix.
pub fn decode_pcm_slice_to_interleaved_float(
    raw_bytes: &[u8],
    header: &WavHeader,
    frame_count: usize,
    out_channels: usize,
) -> Vec<f32> {
    if frame_count == 0 || out_channels == 0 {
        return Vec::new();
    }

    let in_ch = header.num_channels as usize;
    let block_align = header.block_align as usize;
    let bytes_per_sample = (header.bits_per_sample / 8) as usize;
    let max_frames = frame_count.min(raw_bytes.len() / block_align);
    let mut out = vec![0.0f32; frame_count * out_channels];

    // Fast paths for tightly-packed 16-bit PCM (99% of production WAVs).
    if header.audio_format == WAVE_FORMAT_PCM
        && header.bits_per_sample == 16
        && block_align == in_ch * 2
    {
        if in_ch == 1 && out_channels == 2 {
            for (f, chunk) in raw_bytes[..max_frames * 2].chunks_exact(2).enumerate() {
                let s = i16::from_le_bytes([chunk[0], chunk[1]]) as f32 * INV_32768;
                let o = f * 2;
                out[o] = s;
                out[o + 1] = s;
            }
            return out;
        }
        if in_ch == 2 && out_channels == 2 {
            let total_samples = max_frames * 2;
            for (dst, chunk) in out[..total_samples]
                .iter_mut()
                .zip(raw_bytes[..total_samples * 2].chunks_exact(2))
            {
                *dst = i16::from_le_bytes([chunk[0], chunk[1]]) as f32 * INV_32768;
            }
            return out;
        }
        if in_ch == 2 && out_channels == 1 {
            for (f, chunk) in raw_bytes[..max_frames * 4].chunks_exact(4).enumerate() {
                let l = i16::from_le_bytes([chunk[0], chunk[1]]) as f32 * INV_32768;
                let r = i16::from_le_bytes([chunk[2], chunk[3]]) as f32 * INV_32768;
                out[f] = (l + r) * 0.5;
            }
            return out;
        }
    }

    let inv_in_ch = 1.0 / in_ch as f32;

    for f in 0..max_frames {
        let frame_off = f * block_align;
        let out_base = f * out_channels;

        if out_channels == 1 && in_ch > 1 {
            // Downmix multi-channel to mono by equal-weight averaging.
            let mut sum = 0.0f32;
            for ic in 0..in_ch {
                let off = frame_off + ic * bytes_per_sample;
                sum += decode_sample(
                    &raw_bytes[off..off + bytes_per_sample],
                    header.audio_format,
                    header.bits_per_sample,
                );
            }
            out[out_base] = sum * inv_in_ch;
        } else if in_ch == 1 {
            // Upmix mono to N channels by duplication.
            let s = decode_sample(
                &raw_bytes[frame_off..frame_off + bytes_per_sample],
                header.audio_format,
                header.bits_per_sample,
            );
            for oc in 0..out_channels {
                out[out_base + oc] = s;
            }
        } else {
            // Same channel count or N -> M mapping (truncate extra or repeat last).
            for oc in 0..out_channels {
                let ic = oc.min(in_ch - 1);
                let off = frame_off + ic * bytes_per_sample;
                out[out_base + oc] = decode_sample(
                    &raw_bytes[off..off + bytes_per_sample],
                    header.audio_format,
                    header.bits_per_sample,
                );
            }
        }
    }

    out
}

/// Remix interleaved `f32` audio from `in_channels` to `out_channels`.
pub fn remix_channels(input: &[f32], in_channels: usize, out_channels: usize) -> Vec<f32> {
    if in_channels == 0 || out_channels == 0 {
        return Vec::new();
    }
    if in_channels == out_channels {
        return input.to_vec();
    }

    let frames = input.len() / in_channels;
    let mut out = vec![0.0f32; frames * out_channels];

    if out_channels == 1 {
        let inv = 1.0 / in_channels as f32;
        for (dst, frame) in out.iter_mut().zip(input.chunks_exact(in_channels)) {
            let sum: f32 = frame.iter().copied().sum();
            *dst = sum * inv;
        }
    } else if in_channels == 1 {
        for (&s, dst_frame) in input.iter().zip(out.chunks_exact_mut(out_channels)) {
            dst_frame.fill(s);
        }
    } else {
        for f in 0..frames {
            let in_base = f * in_channels;
            let out_base = f * out_channels;
            for oc in 0..out_channels {
                out[out_base + oc] = input[in_base + oc.min(in_channels - 1)];
            }
        }
    }

    out
}

/// Linearly resample interleaved `f32` audio with an explicit source-frames-per-output-frame
/// ratio into `out_frames`. Zero-pads the tail if `input` is shorter than required.
fn resample_interleaved_ratio(
    input: Vec<f32>,
    ratio: f64,
    out_frames: usize,
    channels: usize,
) -> Vec<f32> {
    if channels == 0 || out_frames == 0 {
        return Vec::new();
    }

    let in_frames = input.len() / channels;
    if in_frames == 0 {
        return vec![0.0f32; out_frames * channels];
    }

    if (ratio - 1.0).abs() <= 1e-12 {
        if input.len() == out_frames * channels {
            return input;
        }
        let mut out = vec![0.0f32; out_frames * channels];
        let copy_samples = in_frames.min(out_frames) * channels;
        out[..copy_samples].copy_from_slice(&input[..copy_samples]);
        return out;
    }

    let mut out = vec![0.0f32; out_frames * channels];
    let last_in = in_frames - 1;

    for f in 0..out_frames {
        let src_pos = f as f64 * ratio;
        let i0 = src_pos.floor() as usize;
        if i0 >= in_frames {
            break;
        }
        let i1 = (i0 + 1).min(last_in);
        let frac = (src_pos - i0 as f64) as f32;
        let base0 = i0 * channels;
        let base1 = i1 * channels;
        let out_base = f * channels;
        for c in 0..channels {
            let s0 = input[base0 + c];
            let s1 = input[base1 + c];
            out[out_base + c] = s0 + (s1 - s0) * frac;
        }
    }

    out
}

/// Linearly resample interleaved `f32` audio from `in_rate` to `out_rate` into `out_frames`.
/// Zero-pads the tail if `input` is shorter than required.
pub fn resample_interleaved(
    input: Vec<f32>,
    in_rate: u32,
    out_rate: u32,
    out_frames: usize,
    channels: usize,
) -> Vec<f32> {
    if channels == 0 || out_frames == 0 {
        return Vec::new();
    }
    if in_rate == out_rate && input.len() == out_frames * channels {
        return input;
    }
    let ratio = if in_rate == out_rate {
        1.0
    } else {
        in_rate as f64 / out_rate as f64
    };
    resample_interleaved_ratio(input, ratio, out_frames, channels)
}

/// Read only the needed `[in_time, in_time + duration]` byte slice from a WAV file on disk
/// (via `Seek`) or an embedded in-memory byte blob, decoding, remixing, and resampling to
/// `(out_sample_rate, out_channels)`.
pub fn read_wav_range(
    source: WavSource<'_>,
    in_time: RationalTime,
    duration: RationalTime,
    out_sample_rate: u32,
    out_channels: u16,
) -> Result<Vec<f32>, WavError> {
    read_wav_range_retimed(
        source,
        in_time,
        duration,
        RationalTime::ONE,
        out_sample_rate,
        out_channels,
    )
}

/// Read `[in_time, in_time + duration * rate]` from a WAV file or blob and resample it to
/// `duration` at `(out_sample_rate, out_channels)` using exact rational playback `rate`.
pub fn read_wav_range_retimed(
    source: WavSource<'_>,
    in_time: RationalTime,
    duration: RationalTime,
    rate: RationalTime,
    out_sample_rate: u32,
    out_channels: u16,
) -> Result<Vec<f32>, WavError> {
    if out_sample_rate == 0 || out_channels == 0 {
        return Err(WavError::InvalidParameters(
            "out_sample_rate and out_channels must be non-zero",
        ));
    }
    if rate.num <= 0 || rate.den <= 0 {
        return Err(WavError::InvalidParameters("rate must be positive"));
    }

    let out_frames = duration.to_samples(out_sample_rate).max(0) as usize;
    if out_frames == 0 {
        return Ok(Vec::new());
    }

    let source_duration = duration * rate;

    let (header, decoded) = match source {
        WavSource::Blob(data) => {
            let header = parse_wav_header_slice(data)?;
            let start_frame = in_time.to_samples(header.sample_rate).max(0) as u64;
            let needed_frames = source_duration.to_samples(header.sample_rate).max(0) as u64;
            let available = header.total_frames.saturating_sub(start_frame);
            let read_frames = needed_frames.min(available) as usize;

            let start_byte = (header.data_offset + start_frame * header.block_align as u64) as usize;
            let byte_count = read_frames * header.block_align as usize;
            let end_byte = start_byte.saturating_add(byte_count).min(data.len());
            let slice = if start_byte <= end_byte {
                &data[start_byte..end_byte]
            } else {
                &[]
            };
            let decoded = decode_pcm_slice_to_interleaved_float(
                slice,
                &header,
                read_frames,
                out_channels as usize,
            );
            (header, decoded)
        }
        WavSource::File(path) => {
            let mut file = File::open(path)?;
            let header = parse_wav_header_reader(&mut file)?;
            let start_frame = in_time.to_samples(header.sample_rate).max(0) as u64;
            let needed_frames = source_duration.to_samples(header.sample_rate).max(0) as u64;
            let available = header.total_frames.saturating_sub(start_frame);
            let read_frames = needed_frames.min(available) as usize;

            let byte_count = read_frames * header.block_align as usize;
            let mut slice = vec![0u8; byte_count];
            if byte_count > 0 {
                let start_byte = header.data_offset + start_frame * header.block_align as u64;
                file.seek(SeekFrom::Start(start_byte))?;
                let mut total_read = 0;
                while total_read < byte_count {
                    let n = file.read(&mut slice[total_read..])?;
                    if n == 0 {
                        break;
                    }
                    total_read += n;
                }
                slice.truncate(total_read);
            }
            let decoded = decode_pcm_slice_to_interleaved_float(
                &slice,
                &header,
                read_frames,
                out_channels as usize,
            );
            (header, decoded)
        }
    };

    let ratio = (header.sample_rate as f64 * rate.num as f64)
        / (out_sample_rate as f64 * rate.den as f64);
    Ok(resample_interleaved_ratio(
        decoded,
        ratio,
        out_frames,
        out_channels as usize,
    ))
}

/// Transparent C1-continuous soft limiter: exact identity for `|x| <= 0.95`,
/// smooth `tanh` saturation into `(-1.0, 1.0)` above `0.95`.
#[inline(always)]
pub fn soft_limit(x: f32) -> f32 {
    if x.is_nan() {
        return 0.0;
    }
    if x > 0.95 {
        0.95 + 0.05 * ((x - 0.95) * 20.0).tanh()
    } else if x < -0.95 {
        -0.95 + 0.05 * ((x + 0.95) * 20.0).tanh()
    } else {
        x
    }
}

/// Encode interleaved `f32` PCM into a 16-bit little-endian RIFF/WAVE buffer
/// with the transparent soft limiter applied.
pub fn encode_wav16(pcm: &[f32], sample_rate: u32, channels: u16) -> Result<Vec<u8>, WavError> {
    if sample_rate == 0 || channels == 0 {
        return Err(WavError::InvalidParameters(
            "sample_rate and channels must be non-zero",
        ));
    }

    let ch = channels as usize;
    let frames = pcm.len() / ch;
    let sample_count = frames * ch;
    let data_size = sample_count
        .checked_mul(2)
        .ok_or(WavError::TooLarge(pcm.len()))?;
    if data_size > (u32::MAX as usize) - 36 {
        return Err(WavError::TooLarge(data_size));
    }

    let data_size_u32 = data_size as u32;
    let byte_rate = sample_rate.saturating_mul(channels as u32 * 2);
    let block_align = channels * 2;

    let mut out = Vec::with_capacity(44 + data_size);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36u32 + data_size_u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes()); // PCM fmt chunk size
    out.extend_from_slice(&WAVE_FORMAT_PCM.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_size_u32.to_le_bytes());

    for &sample in &pcm[..sample_count] {
        let limited = soft_limit(sample);
        let q = (limited * 32767.0) as i16;
        out.extend_from_slice(&q.to_le_bytes());
    }

    Ok(out)
}
