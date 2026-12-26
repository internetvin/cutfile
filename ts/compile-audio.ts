import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve as pathResolve } from "node:path";
import { performance } from "node:perf_hooks";
import { RationalTime } from "./rational.ts";
import type { Cutfile } from "./store.ts";
import type { ResolvedNode, ResolvedPlan } from "./types.ts";

interface WavHeader {
  audioFormat: number; // 1 = PCM, 3 = IEEE float (resolved from WAVE_FORMAT_EXTENSIBLE)
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  dataSize: number;
  totalFrames: number;
}

const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/** Reject encodings the PCM decoder cannot read, so they fail loudly instead of decoding as silence. */
function assertSupportedWavFormat(audioFormat: number, bitsPerSample: number): void {
  const supported =
    (audioFormat === 1 && (bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32)) ||
    (audioFormat === 3 && bitsPerSample === 32);
  if (!supported) {
    throw new Error(
      `Unsupported WAV encoding (format=${audioFormat}, bits=${bitsPerSample}): expected 16/24/32-bit PCM or 32-bit float`
    );
  }
}

/** Read a WAV file's header region, growing the read until the `data` chunk is found (long bext/iXML metadata). */
function readWavHeaderFromFd(fd: number): WavHeader {
  const fileSize = fstatSync(fd).size;
  for (let size = 4096; ; size *= 8) {
    const buf = Buffer.alloc(Math.min(size, fileSize));
    const n = readSync(fd, buf, 0, buf.length, 0);
    try {
      return parseWavHeader(buf.subarray(0, n));
    } catch (err) {
      if (size >= fileSize || !(err instanceof MissingWavDataError)) throw err;
    }
  }
}

class MissingWavDataError extends Error {}

function parseWavHeader(buf: Uint8Array): WavHeader {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (
    buf.byteLength < 44 ||
    String.fromCharCode(buf[0], buf[1], buf[2], buf[3]) !== "RIFF" ||
    String.fromCharCode(buf[8], buf[9], buf[10], buf[11]) !== "WAVE"
  ) {
    throw new Error("Unsupported audio format: expected RIFF/WAVE PCM");
  }

  let offset = 12;
  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let blockAlign = 2;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.byteLength) {
    const id = String.fromCharCode(buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;

    if (id === "fmt ") {
      audioFormat = view.getUint16(chunkStart, true);
      numChannels = view.getUint16(chunkStart + 2, true);
      sampleRate = view.getUint32(chunkStart + 4, true);
      blockAlign = view.getUint16(chunkStart + 12, true);
      bitsPerSample = view.getUint16(chunkStart + 14, true);
      // Extensible headers keep the real format tag in the first 2 bytes of the SubFormat GUID.
      if (audioFormat === WAVE_FORMAT_EXTENSIBLE && size >= 40 && chunkStart + 26 <= buf.byteLength) {
        audioFormat = view.getUint16(chunkStart + 24, true);
      }
    } else if (id === "data") {
      dataOffset = chunkStart;
      dataSize = size;
      break;
    }

    offset = chunkStart + size + (size % 2);
  }

  if (dataOffset < 0) {
    throw new MissingWavDataError("WAV file missing data chunk");
  }
  assertSupportedWavFormat(audioFormat, bitsPerSample);

  return {
    audioFormat,
    numChannels,
    sampleRate,
    bitsPerSample,
    blockAlign,
    dataOffset,
    dataSize,
    totalFrames: Math.floor(dataSize / blockAlign),
  };
}

function decodePcmSliceToInterleavedFloat(
  rawBytes: Uint8Array,
  header: WavHeader,
  frameCount: number,
  outChannels: number
): Float32Array {
  const out = new Float32Array(frameCount * outChannels);
  const inCh = header.numChannels;
  const inv32768 = 1 / 32768;

  // Fast path: 16-bit little-endian PCM (99% of WAVs) using direct byte reads / Int16Array
  if (header.audioFormat === 1 && header.bitsPerSample === 16) {
    const canViewInt16 = (rawBytes.byteOffset & 1) === 0;
    if (canViewInt16) {
      const i16 = new Int16Array(rawBytes.buffer, rawBytes.byteOffset, Math.floor(rawBytes.byteLength / 2));
      const maxFrames = Math.min(frameCount, Math.floor(i16.length / inCh));
      if (inCh === 1 && outChannels === 2) {
        for (let f = 0; f < maxFrames; f++) {
          const s = i16[f] * inv32768;
          const o = f << 1;
          out[o] = s;
          out[o + 1] = s;
        }
        return out;
      }
      if (inCh === 2 && outChannels === 2) {
        const total = maxFrames << 1;
        for (let i = 0; i < total; i++) {
          out[i] = i16[i] * inv32768;
        }
        return out;
      }
      for (let f = 0; f < maxFrames; f++) {
        const baseIn = f * inCh;
        const baseOut = f * outChannels;
        for (let oc = 0; oc < outChannels; oc++) {
          out[baseOut + oc] = i16[baseIn + (oc < inCh ? oc : inCh - 1)] * inv32768;
        }
      }
      return out;
    }
  }

  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const bytesPerSample = header.bitsPerSample / 8;

  for (let f = 0; f < frameCount; f++) {
    const frameByteOffset = f * header.blockAlign;
    for (let oc = 0; oc < outChannels; oc++) {
      const ic = Math.min(oc, inCh - 1);
      const sampleOffset = frameByteOffset + ic * bytesPerSample;
      if (sampleOffset + bytesPerSample > rawBytes.byteLength) continue;

      let sample = 0;
      if (header.audioFormat === 3 && header.bitsPerSample === 32) {
        sample = view.getFloat32(sampleOffset, true);
      } else if (header.audioFormat === 1 && header.bitsPerSample === 16) {
        sample = view.getInt16(sampleOffset, true) * inv32768;
      } else if (header.audioFormat === 1 && header.bitsPerSample === 24) {
        const b0 = rawBytes[sampleOffset];
        const b1 = rawBytes[sampleOffset + 1];
        const b2 = rawBytes[sampleOffset + 2];
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val |= ~0xffffff;
        sample = val / 8388608;
      } else if (header.audioFormat === 1 && header.bitsPerSample === 32) {
        sample = view.getInt32(sampleOffset, true) / 2147483648;
      }
      out[f * outChannels + oc] = sample;
    }
  }
  return out;
}

function resampleInterleaved(
  input: Float32Array,
  inRate: number,
  outRate: number,
  outFrames: number,
  channels: number
): Float32Array {
  if (inRate === outRate && input.length === outFrames * channels) {
    return input;
  }
  const inFrames = Math.floor(input.length / channels);
  if (inFrames === 0) return new Float32Array(outFrames * channels);
  const out = new Float32Array(outFrames * channels);
  const ratio = inRate / outRate;

  for (let f = 0; f < outFrames; f++) {
    const srcPos = f * ratio;
    const i0 = Math.floor(srcPos);
    const i1 = Math.min(i0 + 1, inFrames - 1);
    const frac = srcPos - i0;
    if (i0 >= inFrames) break;
    for (let c = 0; c < channels; c++) {
      const s0 = input[i0 * channels + c];
      const s1 = input[i1 * channels + c];
      out[f * channels + c] = s0 + (s1 - s0) * frac;
    }
  }
  return out;
}

function isRiffWave(buf: Uint8Array): boolean {
  return (
    buf.byteLength >= 12 &&
    buf[0] === 0x52 && // R
    buf[1] === 0x49 && // I
    buf[2] === 0x46 && // F
    buf[3] === 0x46 && // F
    buf[8] === 0x57 && // W
    buf[9] === 0x41 && // A
    buf[10] === 0x56 && // V
    buf[11] === 0x45 // E
  );
}

function getAudioCacheDir(): string {
  return process.env.CUTFILE_AUDIO_CACHE_DIR?.trim() || join(homedir(), ".cache", "cutfile-audio-cache");
}

function ensureCachedWavForFile(fullPath: string): string {
  const st = statSync(fullPath);
  const key = createHash("sha256")
    .update(`${fullPath}|${st.size}|${st.mtimeMs}|v1`)
    .digest("hex")
    .slice(0, 20);
  const cacheDir = getAudioCacheDir();
  const cachedPath = join(cacheDir, `${key}.wav`);
  if (existsSync(cachedPath)) {
    return cachedPath;
  }

  mkdirSync(cacheDir, { recursive: true });
  const tmpPath = join(cacheDir, `${key}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp.wav`);
  try {
    execFileSync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-i", fullPath, "-vn", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "2", tmpPath],
      { stdio: "pipe" }
    );
    try {
      renameSync(tmpPath, cachedPath);
    } catch (renameErr) {
      if (!existsSync(cachedPath)) {
        throw renameErr;
      }
      rmSync(tmpPath, { force: true });
    }
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
  return cachedPath;
}

function ensureCachedWavForBlob(data: Uint8Array): string {
  const key = createHash("sha256")
    .update(data)
    .update("|blob|v1")
    .digest("hex")
    .slice(0, 20);
  const cacheDir = getAudioCacheDir();
  const cachedPath = join(cacheDir, `blob-${key}.wav`);
  if (existsSync(cachedPath)) {
    return cachedPath;
  }

  mkdirSync(cacheDir, { recursive: true });
  const nonce = `${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpIn = join(cacheDir, `blob-${key}.${nonce}.in.bin`);
  const tmpOut = join(cacheDir, `blob-${key}.${nonce}.tmp.wav`);
  try {
    writeFileSync(tmpIn, data);
    execFileSync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-i", tmpIn, "-vn", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "2", tmpOut],
      { stdio: "pipe" }
    );
    try {
      renameSync(tmpOut, cachedPath);
    } catch (renameErr) {
      if (!existsSync(cachedPath)) {
        throw renameErr;
      }
      rmSync(tmpOut, { force: true });
    }
  } catch (err) {
    try {
      rmSync(tmpOut, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  } finally {
    try {
      rmSync(tmpIn, { force: true });
    } catch {
      // ignore cleanup failure
    }
  }
  return cachedPath;
}

function readWavSliceFromFile(
  filePath: string,
  inTime: RationalTime,
  sourceDuration: RationalTime
): { header: WavHeader; sliceBytes: Uint8Array; readFrames: number } {
  const fd = openSync(filePath, "r");
  try {
    const header = readWavHeaderFromFd(fd);
    const startFrame = Math.max(0, inTime.toSamples(header.sampleRate));
    const neededFrames = Math.max(0, sourceDuration.toSamples(header.sampleRate));
    const readFrames = Math.max(0, Math.min(neededFrames, header.totalFrames - startFrame));
    const byteCount = readFrames * header.blockAlign;
    const sliceBytes = Buffer.alloc(byteCount);
    if (byteCount > 0) {
      readSync(fd, sliceBytes, 0, byteCount, header.dataOffset + startFrame * header.blockAlign);
    }
    return { header, sliceBytes, readFrames };
  } finally {
    closeSync(fd);
  }
}

/** Read only the needed byte slice from a WAV file on disk, non-WAV media (via transient cache), or an embedded blob. */
function readWavRange(
  source: { type: "blob"; data: Uint8Array } | { type: "file"; path: string },
  inTime: RationalTime,
  duration: RationalTime,
  outSampleRate: number,
  outChannels: number,
  rate: RationalTime = RationalTime.ONE
): Float32Array {
  const outFrames = Math.max(0, duration.toSamples(outSampleRate));
  if (outFrames === 0) return new Float32Array(0);
  if (rate.lte(RationalTime.ZERO)) return new Float32Array(outFrames * outChannels);

  const isRetimed = !rate.eq(RationalTime.ONE);
  const sourceDuration = isRetimed ? duration.mul(rate) : duration;

  let header: WavHeader;
  let sliceBytes: Uint8Array;
  let readFrames: number;

  if (source.type === "blob") {
    if (isRiffWave(source.data)) {
      header = parseWavHeader(source.data);
      const startFrame = Math.max(0, inTime.toSamples(header.sampleRate));
      const neededFrames = Math.max(0, sourceDuration.toSamples(header.sampleRate));
      readFrames = Math.max(0, Math.min(neededFrames, header.totalFrames - startFrame));
      const startByte = header.dataOffset + startFrame * header.blockAlign;
      const endByte = startByte + readFrames * header.blockAlign;
      sliceBytes = source.data.subarray(startByte, endByte);
    } else {
      const cachedWav = ensureCachedWavForBlob(source.data);
      ({ header, sliceBytes, readFrames } = readWavSliceFromFile(cachedWav, inTime, sourceDuration));
    }
  } else {
    let needsTranscode = false;
    const fd = openSync(source.path, "r");
    try {
      const headBuf = Buffer.alloc(4096);
      const headRead = readSync(fd, headBuf, 0, headBuf.length, 0);
      if (isRiffWave(headBuf.subarray(0, headRead))) {
        header = readWavHeaderFromFd(fd);
        const startFrame = Math.max(0, inTime.toSamples(header.sampleRate));
        const neededFrames = Math.max(0, sourceDuration.toSamples(header.sampleRate));
        readFrames = Math.max(0, Math.min(neededFrames, header.totalFrames - startFrame));
        const byteCount = readFrames * header.blockAlign;
        sliceBytes = Buffer.alloc(byteCount);
        if (byteCount > 0) {
          readSync(fd, sliceBytes, 0, byteCount, header.dataOffset + startFrame * header.blockAlign);
        }
      } else {
        needsTranscode = true;
        // Assigned below after closing fd
        header = null as unknown as WavHeader;
        sliceBytes = new Uint8Array(0);
        readFrames = 0;
      }
    } finally {
      closeSync(fd);
    }

    if (needsTranscode) {
      const cachedWav = ensureCachedWavForFile(source.path);
      ({ header, sliceBytes, readFrames } = readWavSliceFromFile(cachedWav, inTime, sourceDuration));
    }
  }

  const decoded = decodePcmSliceToInterleavedFloat(sliceBytes, header, readFrames, outChannels);
  const effectiveInRate = isRetimed ? header.sampleRate * rate.toSeconds() : header.sampleRate;
  return resampleInterleaved(decoded, effectiveInRate, outSampleRate, outFrames, outChannels);
}

/** Deterministic subtle room-tone generator for `card` nodes (no jarring dead silence). */
function synthesizeRoomTone(frames: number, channels: number, db = -52, seed = 1337): Float32Array {
  const out = new Float32Array(frames * channels);
  const amp = Math.pow(10, db / 20);
  let state = seed >>> 0;
  let lp = 0;

  for (let f = 0; f < frames; f++) {
    // Deterministic LCG + one-pole low-pass for warm room air
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const white = (state / 0xffffffff) * 2 - 1;
    lp = lp * 0.94 + white * 0.06;
    const sample = lp * amp;
    for (let c = 0; c < channels; c++) {
      out[f * channels + c] = sample;
    }
  }
  return out;
}

export function encodeWav16(pcm: Float32Array, sampleRate: number, channels: number): Buffer {
  const frames = Math.floor(pcm.length / channels);
  const dataSize = frames * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);

  const outSamples = new Int16Array(buf.buffer, buf.byteOffset + 44, pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    let x = pcm[i];
    // Fast transparent limiter: untouched below +/-0.95, smooth saturation above
    if (x > 0.95) {
      x = 0.95 + 0.05 * Math.tanh((x - 0.95) * 20);
    } else if (x < -0.95) {
      x = -0.95 + 0.05 * Math.tanh((x + 0.95) * 20);
    }
    outSamples[i] = (x * 32767) | 0;
  }
  return buf;
}

function resolveAssetPath(uri: string, baseDir: string): string {
  return isAbsolute(uri) ? uri : pathResolve(baseDir, uri);
}

function parseParamRational(val: unknown, fallback: RationalTime): RationalTime {
  if (Array.isArray(val) && val.length === 2) {
    return new RationalTime(Number(val[0]), Number(val[1]));
  }
  if (typeof val === "object" && val !== null && "num" in val && "den" in val) {
    const r = val as { num: unknown; den: unknown };
    if (typeof r.num === "number" && typeof r.den === "number" && r.den > 0) {
      return new RationalTime(r.num, r.den);
    }
  }
  if (typeof val === "number") {
    return RationalTime.fromSeconds(val);
  }
  return fallback;
}

const IMAGE_AUDIO_SKIP_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"]);

function isImagePath(filePath: string): boolean {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_AUDIO_SKIP_EXTS.has(filePath.slice(dot).toLowerCase());
}

function isAudioOpNode(node: ResolvedNode): boolean {
  return (
    node.kind === "op" &&
    (node.op_name === "audio.fade" ||
      node.op_name === "audio.gain" ||
      node.op_name === "audio.mix_under_dialogue")
  );
}

function applyAudioOpInPlace(
  buf: Float32Array,
  node: ResolvedNode,
  sr: number,
  ch: number,
  timelineStartFrame: number,
  totalFrames: number,
  dialogueBus: Float32Array
): void {
  const frames = Math.floor(buf.length / ch);
  if (frames <= 0) return;

  if (node.op_name === "audio.fade") {
    const fadeInFrames = parseParamRational(node.params.in, RationalTime.ZERO).toSamples(sr);
    const fadeOutFrames = parseParamRational(node.params.out, RationalTime.ZERO).toSamples(sr);

    for (let f = 0; f < Math.min(fadeInFrames, frames); f++) {
      // Raised-cosine S-curve fade-in (click-free)
      const g = 0.5 * (1 - Math.cos((Math.PI * f) / Math.max(1, fadeInFrames)));
      for (let c = 0; c < ch; c++) buf[f * ch + c] *= g;
    }
    for (let f = 0; f < Math.min(fadeOutFrames, frames); f++) {
      const idx = frames - 1 - f;
      const g = 0.5 * (1 - Math.cos((Math.PI * f) / Math.max(1, fadeOutFrames)));
      for (let c = 0; c < ch; c++) buf[idx * ch + c] *= g;
    }
  } else if (node.op_name === "audio.gain") {
    const gain =
      typeof node.params.gain === "number"
        ? node.params.gain
        : typeof node.params.db === "number"
          ? Math.pow(10, node.params.db / 20)
          : 1.0;
    for (let i = 0; i < buf.length; i++) buf[i] *= gain;
  } else if (node.op_name === "audio.mix_under_dialogue") {
    // Real-time envelope follower ducking against the already-mixed dialogue bus
    const baseGain = typeof node.params.base_db === "number" ? Math.pow(10, node.params.base_db / 20) : 0.35;
    const duckGain = typeof node.params.duck_db === "number" ? Math.pow(10, node.params.duck_db / 20) : 0.12;
    let env = 0;
    let gainSmooth = baseGain;

    for (let f = 0; f < frames; f++) {
      const globalF = timelineStartFrame + f;
      let diagAbs = 0;
      if (globalF >= 0 && globalF < totalFrames) {
        for (let c = 0; c < ch; c++) {
          diagAbs = Math.max(diagAbs, Math.abs(dialogueBus[globalF * ch + c]));
        }
      }
      env = diagAbs > env ? env * 0.99 + diagAbs * 0.01 : env * 0.9995 + diagAbs * 0.0005;
      const targetGain = env > 0.02 ? duckGain : baseGain;
      gainSmooth = gainSmooth * 0.998 + targetGain * 0.002;
      for (let c = 0; c < ch; c++) {
        buf[f * ch + c] *= gainSmooth;
      }
    }
  }
}

function getKWeightingCoeffs(sampleRate: number): {
  s1: { b0: number; b1: number; b2: number; a1: number; a2: number };
  s2: { b0: number; b1: number; b2: number; a1: number; a2: number };
} {
  // ITU-R BS.1770-4 Stage 1 (head-related high-shelf) & Stage 2 (RLB high-pass)
  const f0_1 = 1681.974450955533;
  const G = 3.999843853973347;
  const Q1 = 0.7071752369554196;
  const K1 = Math.tan((Math.PI * f0_1) / sampleRate);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0_1 = 1 + K1 / Q1 + K1 * K1;

  const f0_2 = 38.13547087602444;
  const Q2 = 0.5003270373238773;
  const K2 = Math.tan((Math.PI * f0_2) / sampleRate);
  const a0_2 = 1 + K2 / Q2 + K2 * K2;

  return {
    s1: {
      b0: (Vh + (Vb * K1) / Q1 + K1 * K1) / a0_1,
      b1: (2 * (K1 * K1 - Vh)) / a0_1,
      b2: (Vh - (Vb * K1) / Q1 + K1 * K1) / a0_1,
      a1: (2 * (K1 * K1 - 1)) / a0_1,
      a2: (1 - K1 / Q1 + K1 * K1) / a0_1,
    },
    s2: {
      b0: 1.0,
      b1: -2.0,
      b2: 1.0,
      a1: (2 * (K2 * K2 - 1)) / a0_2,
      a2: (1 - K2 / Q2 + K2 * K2) / a0_2,
    },
  };
}

/**
 * ITU-R BS.1770-4 K-weighted integrated loudness measurement (LUFS / LKFS)
 * using 2-stage K-weighting biquad filters and 400ms overlapping gated blocks
 * (absolute gate -70 LUFS, relative gate -10 LU). Returns -Infinity for silence.
 */
export function measureIntegratedLufs(pcm: Float32Array, sampleRate: number, channels: number): number {
  if (channels <= 0 || sampleRate <= 0) return -Infinity;
  const totalFrames = Math.floor(pcm.length / channels);
  if (totalFrames === 0) return -Infinity;

  const { s1, s2 } = getKWeightingCoeffs(sampleRate);

  const weights = new Float64Array(channels);
  for (let c = 0; c < channels; c++) {
    if (channels === 6 && c === 3) {
      weights[c] = 0.0; // LFE excluded in 5.1
    } else if (
      (channels === 4 && c >= 2) ||
      (channels === 5 && c >= 3) ||
      (channels >= 6 && (c === 4 || c === 5))
    ) {
      weights[c] = 1.4125375446227544; // +1.5 dB surround weighting
    } else {
      weights[c] = 1.0;
    }
  }

  const s1z1 = new Float64Array(channels);
  const s1z2 = new Float64Array(channels);
  const s2z1 = new Float64Array(channels);
  const s2z2 = new Float64Array(channels);

  const hopFrames = Math.max(1, Math.round(0.1 * sampleRate));
  const blockFrames = hopFrames * 4;
  const numSubBlocks = Math.floor(totalFrames / hopFrames);
  const subEnergies = new Float64Array(numSubBlocks);

  let subIdx = 0;
  let subCount = 0;
  let subAcc = 0;
  let totalEnergy = 0;

  for (let f = 0; f < totalFrames; f++) {
    const base = f * channels;
    let frameEnergy = 0;

    for (let c = 0; c < channels; c++) {
      const w = weights[c];
      if (w === 0) continue;

      const x = pcm[base + c];
      // Stage 1: high-shelf pre-filter (Direct Form II Transposed)
      const y1 = s1.b0 * x + s1z1[c];
      s1z1[c] = s1.b1 * x - s1.a1 * y1 + s1z2[c];
      s1z2[c] = s1.b2 * x - s1.a2 * y1;

      // Stage 2: RLB high-pass filter (Direct Form II Transposed)
      const y2 = s2.b0 * y1 + s2z1[c];
      s2z1[c] = s2.b1 * y1 - s2.a1 * y2 + s2z2[c];
      s2z2[c] = s2.b2 * y1 - s2.a2 * y2;

      frameEnergy += w * y2 * y2;
    }

    totalEnergy += frameEnergy;
    if (subIdx < numSubBlocks) {
      subAcc += frameEnergy;
      subCount++;
      if (subCount === hopFrames) {
        subEnergies[subIdx++] = subAcc;
        subAcc = 0;
        subCount = 0;
      }
    }
  }

  // Compute 400ms overlapping block mean-square energies (75% overlap = 100ms hop)
  const blockCount = numSubBlocks >= 4 ? numSubBlocks - 3 : 1;
  const blockZ = new Float64Array(blockCount);
  if (numSubBlocks >= 4) {
    for (let j = 0; j < blockCount; j++) {
      blockZ[j] = (subEnergies[j] + subEnergies[j + 1] + subEnergies[j + 2] + subEnergies[j + 3]) / blockFrames;
    }
  } else {
    blockZ[0] = totalEnergy / totalFrames;
  }

  // Step 1: Absolute gating at -70 LUFS
  const absGateZ = Math.pow(10, (-70 + 0.691) / 10);
  let absSumZ = 0;
  let absCount = 0;
  for (let j = 0; j < blockCount; j++) {
    const z = blockZ[j];
    if (z > absGateZ) {
      absSumZ += z;
      absCount++;
    }
  }
  if (absCount === 0) return -Infinity;

  // Step 2: Relative gating at -10 LU below absolute-gated loudness
  const absMeanZ = absSumZ / absCount;
  const relGateLufs = -0.691 + 10 * Math.log10(absMeanZ) - 10;
  const relGateZ = Math.pow(10, (relGateLufs + 0.691) / 10);

  let relSumZ = 0;
  let relCount = 0;
  for (let j = 0; j < blockCount; j++) {
    const z = blockZ[j];
    if (z > absGateZ && z > relGateZ) {
      relSumZ += z;
      relCount++;
    }
  }
  if (relCount === 0) return -Infinity;

  return -0.691 + 10 * Math.log10(relSumZ / relCount);
}

export interface AudioCompileOptions {
  /** Base directory for resolving relative external asset URIs (defaults to dirname of .cut file). */
  baseDir?: string;
  /** Optional output path (.wav written directly in RAM; .m4a encoded via ffmpeg). */
  outputPath?: string;
  /** Optional BS.1770 loudness normalization toward plan.target_lufs (default false). */
  normalizeLufs?: boolean;
}

export interface AudioCompileResult {
  wavBuffer: Buffer;
  sampleRate: number;
  channels: number;
  totalFrames: number;
  durationSeconds: number;
  ramCompileMs: number;
  measuredLufs: number;
  outputPath?: string;
}

/**
 * Target A: Ultra-fast (<50ms) In-RAM PCM Radio-Edit Compiler (Cutfile).
 * Evaluates audio media slices, room-tone cards, fades, gains, and ducking ops directly in RAM
 * across `plan.segments` and `plan.overlays`.
 */
export function compileAudioInRam(
  file: Cutfile,
  plan: ResolvedPlan,
  options: AudioCompileOptions = {}
): AudioCompileResult {
  const t0 = performance.now();
  const baseDir = options.baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));
  const sr = plan.sample_rate;
  const ch = plan.channels;
  const totalDuration = RationalTime.from(plan.duration);
  const totalFrames = Math.max(1, totalDuration.toSamples(sr));
  const masterMix = new Float32Array(totalFrames * ch);
  const dialogueBus = new Float32Array(totalFrames * ch);

  const evalAudioNode = (
    node: ResolvedNode,
    containerDuration: RationalTime,
    timelineStartFrame: number
  ): Float32Array | null => {
    let effectiveDur = containerDuration;
    if (node.duration != null) {
      const nodeDur = RationalTime.from(node.duration);
      if (nodeDur.gt(RationalTime.ZERO) && nodeDur.lt(effectiveDur)) {
        effectiveDur = nodeDur;
      }
    }

    const frames = Math.max(0, effectiveDur.toSamples(sr));
    if (frames === 0) return null;

    if (node.kind === "media" && node.asset_id) {
      const asset = file.getAsset(node.asset_id);
      if (!asset || (asset.kind !== "audio" && asset.kind !== "av")) return null;
      const inTime = node.in ? RationalTime.from(node.in) : RationalTime.ZERO;
      const rate = node.rate ? RationalTime.from(node.rate) : RationalTime.ONE;
      if (rate.lte(RationalTime.ZERO)) return new Float32Array(frames * ch);

      if (asset.blob_sha256) {
        const blob = file.getBlob(asset.blob_sha256);
        if (blob) {
          return readWavRange({ type: "blob", data: blob.data }, inTime, effectiveDur, sr, ch, rate);
        }
      }
      if (asset.uri) {
        const fullPath = resolveAssetPath(asset.uri, baseDir);
        return readWavRange({ type: "file", path: fullPath }, inTime, effectiveDur, sr, ch, rate);
      }
      return null;
    }

    if (node.kind === "card") {
      // Only emit room-tone if card explicitly enables it or has no companion audio
      if (node.params.room_tone === false) return null;
      const db = typeof node.params.room_tone_db === "number" ? node.params.room_tone_db : -52;
      return synthesizeRoomTone(frames, ch, db);
    }

    if (node.kind === "gen") {
      if (node.asset_id) {
        const asset = file.getAsset(node.asset_id);
        if (asset && asset.kind !== "audio" && asset.kind !== "av") return null;
      }
      const rate = node.rate ? RationalTime.from(node.rate) : RationalTime.ONE;
      if (node.lock?.blob_sha256) {
        const blob = file.getBlob(node.lock.blob_sha256);
        if (blob && !blob.mime.toLowerCase().startsWith("image/")) {
          return readWavRange({ type: "blob", data: blob.data }, RationalTime.ZERO, effectiveDur, sr, ch, rate);
        }
      }
      if (node.lock?.cached_uri && !isImagePath(node.lock.cached_uri)) {
        const fullPath = resolveAssetPath(node.lock.cached_uri, baseDir);
        return readWavRange({ type: "file", path: fullPath }, RationalTime.ZERO, effectiveDur, sr, ch, rate);
      }
      return null;
    }

    if (node.kind === "op") {
      // Standalone sibling modifier ops (children.length === 0) are applied at segment/overlay level
      if (node.children.length === 0) return null;

      const childBufs = node.children
        .map((c) => evalAudioNode(c, effectiveDur, timelineStartFrame))
        .filter((b): b is Float32Array => b !== null);
      if (childBufs.length === 0) return null;

      // Sum children into working buffer
      const buf = new Float32Array(frames * ch);
      for (const cb of childBufs) {
        const len = Math.min(buf.length, cb.length);
        for (let i = 0; i < len; i++) buf[i] += cb[i];
      }

      applyAudioOpInPlace(buf, node, sr, ch, timelineStartFrame, totalFrames, dialogueBus);
      return buf;
    }

    return null;
  };

  const mixInto = (dest: Float32Array, src: Float32Array, startFrame: number): void => {
    const srcFrames = Math.floor(src.length / ch);
    for (let f = 0; f < srcFrames; f++) {
      const df = startFrame + f;
      if (df < 0 || df >= totalFrames) continue;
      for (let c = 0; c < ch; c++) {
        dest[df * ch + c] += src[f * ch + c];
      }
    }
  };

  // Pass 1: Main timeline segments (dialogue & primary sync sound)
  for (const segment of plan.segments) {
    const startFrame = RationalTime.from(segment.start).toSamples(sr);
    const dur = RationalTime.from(segment.duration);
    const segFrames = Math.max(0, dur.toSamples(sr));
    if (segFrames === 0) continue;

    const hasExplicitAudio = segment.nodes.some((n) => n.kind !== "card" && hasAudioCapableNode(file, n));
    const standaloneOps = segment.nodes.filter((n) => n.children.length === 0 && isAudioOpNode(n));

    let segBuf: Float32Array | null = null;
    for (const node of segment.nodes) {
      if (node.kind === "card" && hasExplicitAudio) continue;
      if (node.kind === "op" && node.children.length === 0) continue;
      const buf = evalAudioNode(node, dur, startFrame);
      if (buf) {
        if (!segBuf) {
          segBuf = new Float32Array(segFrames * ch);
        }
        const len = Math.min(segBuf.length, buf.length);
        for (let i = 0; i < len; i++) segBuf[i] += buf[i];
      }
    }

    if (segBuf) {
      for (const op of standaloneOps) {
        applyAudioOpInPlace(segBuf, op, sr, ch, startFrame, totalFrames, dialogueBus);
      }
      mixInto(dialogueBus, segBuf, startFrame);
      mixInto(masterMix, segBuf, startFrame);
    }
  }

  // Pass 2: Overlays (music beds, SFX, J/L-cut tails, parallel stack audio tracks)
  for (const ov of plan.overlays) {
    const startFrame = RationalTime.from(ov.start).toSamples(sr);
    const dur = RationalTime.from(ov.duration);
    const ovFrames = Math.max(0, dur.toSamples(sr));
    if (ovFrames === 0) continue;

    const standaloneOps = ov.nodes.filter((n) => n.children.length === 0 && isAudioOpNode(n));

    let ovBuf: Float32Array | null = null;
    for (const node of ov.nodes) {
      if (node.kind === "op" && node.children.length === 0) continue;
      const buf = evalAudioNode(node, dur, startFrame);
      if (buf) {
        if (!ovBuf) {
          ovBuf = new Float32Array(ovFrames * ch);
        }
        const len = Math.min(ovBuf.length, buf.length);
        for (let i = 0; i < len; i++) ovBuf[i] += buf[i];
      }
    }

    if (ovBuf) {
      for (const op of standaloneOps) {
        applyAudioOpInPlace(ovBuf, op, sr, ch, startFrame, totalFrames, dialogueBus);
      }
      mixInto(masterMix, ovBuf, startFrame);
    } else if (standaloneOps.length > 0) {
      // Master-bus standalone audio modifier overlay (e.g. timed fade/gain over the master mix)
      const clampedStart = Math.max(0, Math.min(totalFrames, startFrame));
      const clampedEnd = Math.max(clampedStart, Math.min(totalFrames, startFrame + ovFrames));
      if (clampedEnd > clampedStart) {
        const slice = masterMix.subarray(clampedStart * ch, clampedEnd * ch);
        for (const op of standaloneOps) {
          applyAudioOpInPlace(slice, op, sr, ch, clampedStart, totalFrames, dialogueBus);
        }
      }
    }
  }

  let measuredLufs = measureIntegratedLufs(masterMix, sr, ch);
  if (
    options.normalizeLufs === true &&
    Number.isFinite(measuredLufs) &&
    Number.isFinite(plan.target_lufs)
  ) {
    const deltaDb = Math.max(-24, Math.min(24, plan.target_lufs - measuredLufs));
    const scale = Math.pow(10, deltaDb / 20);
    for (let i = 0; i < masterMix.length; i++) {
      masterMix[i] *= scale;
    }
    measuredLufs = measureIntegratedLufs(masterMix, sr, ch);
  }

  const wavBuffer = encodeWav16(masterMix, sr, ch);
  const ramCompileMs = performance.now() - t0;

  if (options.outputPath) {
    if (options.outputPath.endsWith(".m4a") || options.outputPath.endsWith(".aac")) {
      const tmpWav = `${options.outputPath}.tmp.wav`;
      writeFileSync(tmpWav, wavBuffer);
      try {
        execFileSync(
          "ffmpeg",
          ["-y", "-loglevel", "error", "-i", tmpWav, "-c:a", "aac", "-b:a", "192k", options.outputPath],
          { stdio: "pipe" }
        );
      } finally {
        try {
          rmSync(tmpWav, { force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    } else {
      writeFileSync(options.outputPath, wavBuffer);
    }
  }

  return {
    wavBuffer,
    sampleRate: sr,
    channels: ch,
    totalFrames,
    durationSeconds: totalFrames / sr,
    ramCompileMs,
    measuredLufs,
    outputPath: options.outputPath,
  };
}

function hasAudioCapableNode(file: Cutfile, node: ResolvedNode): boolean {
  if (node.kind === "media" && node.asset_id) {
    const a = file.getAsset(node.asset_id);
    return a !== null && (a.kind === "audio" || a.kind === "av");
  }
  if (node.kind === "gen" && node.lock) {
    if (node.asset_id) {
      const a = file.getAsset(node.asset_id);
      if (a && a.kind !== "audio" && a.kind !== "av") return false;
    }
    if (node.lock.cached_uri && isImagePath(node.lock.cached_uri)) return false;
    return true;
  }
  if (node.kind === "op") {
    return node.children.some((c) => hasAudioCapableNode(file, c));
  }
  return false;
}
