//! Minimal RFC 4648 base64 encoder/decoder (zero external dependencies)
//! used for lossless `.cut` JSON dump/load of binary `blobs`.

use crate::types::CutfileError;

const ENCODE_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub(crate) fn encode(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(ENCODE_TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(ENCODE_TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(ENCODE_TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(ENCODE_TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn decode_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

pub(crate) fn decode(input: &str) -> Result<Vec<u8>, CutfileError> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    if !cleaned.len().is_multiple_of(4) {
        return Err(CutfileError::InvalidData(format!(
            "invalid base64 length {}",
            cleaned.len()
        )));
    }
    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for (chunk_idx, chunk) in cleaned.chunks_exact(4).enumerate() {
        let is_last = (chunk_idx + 1) * 4 == cleaned.len();
        let v0 = decode_val(chunk[0]).ok_or_else(|| {
            CutfileError::InvalidData(format!("invalid base64 byte '{}'", chunk[0] as char))
        })?;
        let v1 = decode_val(chunk[1]).ok_or_else(|| {
            CutfileError::InvalidData(format!("invalid base64 byte '{}'", chunk[1] as char))
        })?;

        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if (pad2 && !pad3) || ((pad2 || pad3) && !is_last) {
            return Err(CutfileError::InvalidData(
                "invalid base64 padding".to_string(),
            ));
        }

        let v2 = if pad2 {
            0
        } else {
            decode_val(chunk[2]).ok_or_else(|| {
                CutfileError::InvalidData(format!("invalid base64 byte '{}'", chunk[2] as char))
            })?
        };
        let v3 = if pad3 {
            0
        } else {
            decode_val(chunk[3]).ok_or_else(|| {
                CutfileError::InvalidData(format!("invalid base64 byte '{}'", chunk[3] as char))
            })?
        };

        out.push((v0 << 2) | (v1 >> 4));
        if !pad2 {
            out.push((v1 << 4) | (v2 >> 2));
        }
        if !pad3 {
            out.push((v2 << 6) | v3);
        }
    }
    Ok(out)
}
