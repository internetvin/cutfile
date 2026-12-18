import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve as pathResolve } from "node:path";
import { performance } from "node:perf_hooks";
import { RationalTime } from "./rational.ts";
import type { Cutfile } from "./store.ts";
import type { ResolvedNode, ResolvedPlan } from "./types.ts";

interface WavHeader {
  audioFormat: number; // 1 = PCM, 3 = IEEE float
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  dataSize: number;
  totalFrames: number;
}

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
    } else if (id === "data") {
      dataOffset = chunkStart;
      dataSize = size;
      break;
    }

    offset = chunkStart + size + (size % 2);
  }

  if (dataOffset < 0) {
    throw new Error("WAV file missing data chunk");
  }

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

/** Read only the needed byte slice from a WAV file on disk or an embedded blob. */
function readWavRange(
  source: { type: "blob"; data: Uint8Array } | { type: "file"; path: string },
  inTime: RationalTime,
  duration: RationalTime,
  outSampleRate: number,
  outChannels: number
): Float32Array {
  const outFrames = Math.max(0, duration.toSamples(outSampleRate));
  if (outFrames === 0) return new Float32Array(0);

  let header: WavHeader;
  let sliceBytes: Uint8Array;
  let readFrames: number;

  if (source.type === "blob") {
    header = parseWavHeader(source.data);
    const startFrame = Math.max(0, inTime.toSamples(header.sampleRate));
    const neededFrames = Math.max(0, duration.toSamples(header.sampleRate));
    readFrames = Math.max(0, Math.min(neededFrames, header.totalFrames - startFrame));
    const startByte = header.dataOffset + startFrame * header.blockAlign;
    const endByte = startByte + readFrames * header.blockAlign;
    sliceBytes = source.data.subarray(startByte, endByte);
  } else {
    const fd = openSync(source.path, "r");
    try {
      const headBuf = Buffer.alloc(4096);
      const headRead = readSync(fd, headBuf, 0, headBuf.length, 0);
      header = parseWavHeader(headBuf.subarray(0, headRead));
      const startFrame = Math.max(0, inTime.toSamples(header.sampleRate));
      const neededFrames = Math.max(0, duration.toSamples(header.sampleRate));
      readFrames = Math.max(0, Math.min(neededFrames, header.totalFrames - startFrame));
      const byteCount = readFrames * header.blockAlign;
      sliceBytes = Buffer.alloc(byteCount);
      if (byteCount > 0) {
        readSync(fd, sliceBytes, 0, byteCount, header.dataOffset + startFrame * header.blockAlign);
      }
    } finally {
      closeSync(fd);
    }
  }

  const decoded = decodePcmSliceToInterleavedFloat(sliceBytes, header, readFrames, outChannels);
  return resampleInterleaved(decoded, header.sampleRate, outSampleRate, outFrames, outChannels);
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
  if (typeof val === "number") {
    return RationalTime.fromSeconds(val);
  }
  return fallback;
}

export interface AudioCompileOptions {
  /** Base directory for resolving relative external asset URIs (defaults to dirname of .cut file). */
  baseDir?: string;
  /** Optional output path (.wav written directly in RAM; .m4a encoded via ffmpeg). */
  outputPath?: string;
}

export interface AudioCompileResult {
  wavBuffer: Buffer;
  sampleRate: number;
  channels: number;
  totalFrames: number;
  durationSeconds: number;
  ramCompileMs: number;
  outputPath?: string;
}

/**
 * Target A: Ultra-fast (<50ms) In-RAM PCM Radio-Edit Compiler.
 * Evaluates audio media slices, room-tone cards, fades, gains, and ducking ops directly in RAM.
 */
export function compileAudioInRam(
  file: Cutfile,
  plan: ResolvedPlan,
  options: AudioCompileOptions = {}
): AudioCompileResult {
  const t0 = performance.now();
  const baseDir = options.baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));
  const sr = plan.output.sample_rate;
  const ch = plan.output.channels;
  const totalDuration = RationalTime.from(plan.duration);
  const totalFrames = Math.max(1, totalDuration.toSamples(sr));
  const masterMix = new Float32Array(totalFrames * ch);
  const dialogueBus = new Float32Array(totalFrames * ch);

  const evalAudioNode = (
    node: ResolvedNode,
    duration: RationalTime,
    timelineStartFrame: number
  ): Float32Array | null => {
    const frames = Math.max(0, duration.toSamples(sr));
    if (frames === 0) return null;

    if (node.kind === "media" && node.asset_id) {
      const asset = file.getAsset(node.asset_id);
      if (!asset || (asset.kind !== "audio" && asset.kind !== "av")) return null;
      const inTime = node.in ? RationalTime.from(node.in) : RationalTime.ZERO;

      if (asset.blob_sha256) {
        const blob = file.getBlob(asset.blob_sha256);
        if (blob) {
          return readWavRange({ type: "blob", data: blob.data }, inTime, duration, sr, ch);
        }
      }
      if (asset.uri) {
        const fullPath = resolveAssetPath(asset.uri, baseDir);
        return readWavRange({ type: "file", path: fullPath }, inTime, duration, sr, ch);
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
      if (node.lock?.blob_sha256) {
        const blob = file.getBlob(node.lock.blob_sha256);
        if (blob) {
          return readWavRange({ type: "blob", data: blob.data }, RationalTime.ZERO, duration, sr, ch);
        }
      }
      if (node.lock?.cached_uri) {
        const fullPath = resolveAssetPath(node.lock.cached_uri, baseDir);
        return readWavRange({ type: "file", path: fullPath }, RationalTime.ZERO, duration, sr, ch);
      }
      return null;
    }

    if (node.kind === "op") {
      const childBufs = node.inputs
        .map((c) => evalAudioNode(c, duration, timelineStartFrame))
        .filter((b): b is Float32Array => b !== null);
      if (childBufs.length === 0) return null;

      // Sum inputs into working buffer
      const buf = new Float32Array(frames * ch);
      for (const cb of childBufs) {
        const len = Math.min(buf.length, cb.length);
        for (let i = 0; i < len; i++) buf[i] += cb[i];
      }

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

  // Pass 1: Main timeline spans (dialogue & primary sync sound)
  for (const span of plan.spans) {
    const startFrame = RationalTime.from(span.start).toSamples(sr);
    const dur = RationalTime.from(span.duration);
    const hasExplicitAudio = span.nodes.some((n) => n.kind !== "card" && hasAudioCapableNode(file, n));

    for (const node of span.nodes) {
      if (node.kind === "card" && hasExplicitAudio) continue;
      const buf = evalAudioNode(node, dur, startFrame);
      if (buf) {
        mixInto(dialogueBus, buf, startFrame);
        mixInto(masterMix, buf, startFrame);
      }
    }
  }

  // Pass 2: Overlays (music beds, SFX, J/L-cut tails)
  for (const ov of plan.overlays) {
    const startFrame = RationalTime.from(ov.start).toSamples(sr);
    const dur = RationalTime.from(ov.duration);
    const buf = evalAudioNode(ov.node, dur, startFrame);
    if (buf) {
      mixInto(masterMix, buf, startFrame);
    }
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
          execFileSync("rm", ["-f", tmpWav]);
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
    outputPath: options.outputPath,
  };
}

function hasAudioCapableNode(file: Cutfile, node: ResolvedNode): boolean {
  if (node.kind === "media" && node.asset_id) {
    const a = file.getAsset(node.asset_id);
    return a !== null && (a.kind === "audio" || a.kind === "av");
  }
  if (node.kind === "op") {
    return node.inputs.some((c) => hasAudioCapableNode(file, c));
  }
  return false;
}
