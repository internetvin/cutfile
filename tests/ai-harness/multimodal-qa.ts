import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  addBeat,
  addBrollOverlay,
  addChoiceStack,
  addCodeOverlay,
  addMusicBed,
} from "../../ts/author.ts";
import { compileAudioInRam, measureIntegratedLufs } from "../../ts/compile-audio.ts";
import { compileVideo } from "../../ts/compile-video.ts";
import { findPhraseEvents, importWhisperWords } from "../../ts/events.ts";
import { embedLut, parseCubeLut } from "../../ts/lut.ts";
import { RationalTime } from "../../ts/rational.ts";
import { resolveFilm } from "../../ts/resolve.ts";
import { Cutfile } from "../../ts/store.ts";
import { createSyntheticMediaSuite, pixelAt, sampleVideoFrameRgb } from "./synthetic-fixtures.ts";

interface CheckRecord {
  name: string;
  passed: boolean;
  ms: number;
  detail: string;
}

const checks: CheckRecord[] = [];

async function runCheck(name: string, fn: () => Promise<string | void> | string | void): Promise<void> {
  const t0 = performance.now();
  try {
    const detail = (await fn()) ?? "ok";
    const ms = performance.now() - t0;
    checks.push({ name, passed: true, ms, detail });
    console.log(`  [PASS] ${name} (${ms.toFixed(1)}ms) — ${detail}`);
  } catch (err) {
    const ms = performance.now() - t0;
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({ name, passed: false, ms, detail: msg });
    console.error(`  [FAIL] ${name} (${ms.toFixed(1)}ms) — ${msg}`);
  }
}

function decodeWav16Interleaved(wavBuffer: Buffer): {
  pcm: Float32Array;
  sampleRate: number;
  channels: number;
  frames: number;
} {
  assert.ok(wavBuffer.byteLength >= 44, "WAV buffer too small");
  assert.equal(wavBuffer.toString("ascii", 0, 4), "RIFF", "Expected RIFF header");
  assert.equal(wavBuffer.toString("ascii", 8, 12), "WAVE", "Expected WAVE header");

  let offset = 12;
  let sampleRate = 48000;
  let channels = 2;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= wavBuffer.byteLength) {
    const id = wavBuffer.toString("ascii", offset, offset + 4);
    const size = wavBuffer.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    if (id === "fmt ") {
      channels = wavBuffer.readUInt16LE(chunkStart + 2);
      sampleRate = wavBuffer.readUInt32LE(chunkStart + 4);
      bitsPerSample = wavBuffer.readUInt16LE(chunkStart + 14);
    } else if (id === "data") {
      dataOffset = chunkStart;
      dataSize = size;
      break;
    }
    offset = chunkStart + size + (size % 2);
  }

  assert.ok(dataOffset >= 0, "WAV missing data chunk");
  assert.equal(bitsPerSample, 16, `Expected 16-bit PCM WAV, got ${bitsPerSample}-bit`);

  const sampleCount = Math.floor(dataSize / 2);
  const pcm = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    pcm[i] = wavBuffer.readInt16LE(dataOffset + i * 2) / 32768;
  }
  return { pcm, sampleRate, channels, frames: Math.floor(sampleCount / channels) };
}

function mixToMono(pcm: Float32Array, channels: number): Float32Array {
  const frames = Math.floor(pcm.length / channels);
  const mono = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += pcm[f * channels + c];
    }
    mono[f] = sum / channels;
  }
  return mono;
}

/**
 * Exact narrowband quadrature RMS measurement at `freqHz` over `[startSec, startSec + durationSec]`.
 * Over an integer number of cycles of orthogonal test frequencies (220Hz, 440Hz, 2000Hz), spectral bleed is 0.
 */
function measureToneRms(
  mono: Float32Array,
  sampleRate: number,
  startSec: number,
  durationSec: number,
  freqHz: number
): number {
  const startIdx = Math.max(0, Math.round(startSec * sampleRate));
  const count = Math.min(Math.round(durationSec * sampleRate), mono.length - startIdx);
  assert.ok(count > 0, `Empty analysis window [${startSec}s, +${durationSec}s]`);

  let re = 0;
  let im = 0;
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < count; i++) {
    const s = mono[startIdx + i];
    const phase = omega * i;
    re += s * Math.cos(phase);
    im += s * Math.sin(phase);
  }
  const peakAmp = (2 / count) * Math.hypot(re, im);
  return peakAmp / Math.SQRT2;
}

/**
 * Locate the exact onset timestamp of a tone burst at `freqHz` using a sliding coherent window.
 */
function detectToneOnset(
  mono: Float32Array,
  sampleRate: number,
  freqHz: number,
  searchStartSec: number,
  searchEndSec: number,
  windowMs = 10,
  hopMs = 2
): { onsetSec: number; peakRms: number; baselineRms: number } {
  const winSec = windowMs / 1000;
  const hopSec = hopMs / 1000;
  const profile: Array<{ centerSec: number; rms: number }> = [];

  for (let t = searchStartSec; t + winSec <= searchEndSec; t += hopSec) {
    const rms = measureToneRms(mono, sampleRate, t, winSec, freqHz);
    profile.push({ centerSec: t + winSec / 2, rms });
  }
  assert.ok(profile.length > 10, "Search profile too short");

  let peakRms = 0;
  for (const p of profile) {
    if (p.rms > peakRms) peakRms = p.rms;
  }

  // Baseline from the first 25% of the search window (well before expected burst)
  const baselineSlice = profile.slice(0, Math.max(1, Math.floor(profile.length * 0.25)));
  const baselineRms = baselineSlice.reduce((acc, p) => acc + p.rms, 0) / baselineSlice.length;

  const threshold = Math.max(baselineRms * 5, peakRms * 0.35);
  const hit = profile.find((p) => p.rms >= threshold);
  assert.ok(hit, `No ${freqHz}Hz onset found exceeding threshold ${threshold.toFixed(5)} (peak=${peakRms.toFixed(5)})`);

  return { onsetSec: hit.centerSec, peakRms, baselineRms };
}

function fmtRgb(rgb: [number, number, number]): string {
  return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
}

async function main(): Promise<void> {
  const totalT0 = performance.now();
  const keepArtifacts = process.env.CUTFILE_KEEP_ARTIFACTS === "1";
  const workDir = mkdtempSync(join(tmpdir(), "cutfile_multimodal_qa_"));
  const fixturesDir = join(workDir, "fixtures");
  const audioCacheDir = join(workDir, "audio-cache");
  const prevAudioCacheEnv = process.env.CUTFILE_AUDIO_CACHE_DIR;
  process.env.CUTFILE_AUDIO_CACHE_DIR = audioCacheDir;

  console.log("=== Cutfile Layer 3: Synthetic Ground-Truth Media & Multimodal Visual/Audio QA ===");
  console.log(`Workspace: ${workDir}${keepArtifacts ? " (CUTFILE_KEEP_ARTIFACTS=1)" : ""}`);

  let file: Cutfile | null = null;

  try {
    // -------------------------------------------------------------------------
    // Phase 1: Generate & validate synthetic ground-truth media suite
    // -------------------------------------------------------------------------
    const suite = createSyntheticMediaSuite(fixturesDir);

    await runCheck("1. Synthetic media suite generation & integrity", () => {
      const files = [
        suite.aRollPath,
        suite.bRollPath,
        suite.badgePath,
        suite.musicPath,
        suite.sfxClickPath,
        suite.proresCamPath,
        suite.testLutPath,
        suite.whisperWordsPath,
        suite.lowerThirdPath,
      ];
      for (const p of files) {
        assert.ok(existsSync(p), `Missing fixture: ${p}`);
        assert.ok(statSync(p).size > 0, `Empty fixture: ${p}`);
      }

      // Verify ProRes 422 codec via ffprobe
      const proresCodec = execFileSync(
        "ffprobe",
        ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0", suite.proresCamPath],
        { encoding: "utf8" }
      ).trim();
      assert.equal(proresCodec, "prores", `Expected prores codec in prores_cam.mov, got '${proresCodec}'`);

      // Verify 17x17x17 .cube LUT parses and swaps R <-> B
      const parsedLut = parseCubeLut(readFileSync(suite.testLutPath, "utf8"));
      assert.equal(parsedLut.size, 17, "Expected 17x17x17 .cube LUT");
      // Entry (r=1, g=0, b=0) is at ri=16, gi=0, bi=0 -> index 16 * 3
      const r1Idx = 16 * 3;
      assert.ok(
        parsedLut.data[r1Idx] < 0.01 && parsedLut.data[r1Idx + 2] > 0.99,
        "Expected R<->B swap in test_lut.cube"
      );

      return `${files.length} fixtures verified (prores_cam=${proresCodec}, lut=${parsedLut.size}^3)`;
    });

    // -------------------------------------------------------------------------
    // Phase 2: Author rich .cut film exercising spans, retiming, Whisper anchoring,
    //          HTML code overlay, B-roll, PNG badge, choice LUT stack, ducked music, SFX
    // -------------------------------------------------------------------------
    const cutPath = join(workDir, "multimodal_qa.cut");
    file = Cutfile.create(cutPath, {
      id: "film_multimodal_qa",
      root_sequence_id: "seq_main",
      width: 640,
      height: 360,
      fps: { num: 24, den: 1 },
      color_space: "rec709",
      sample_rate: 48000,
      channels: 2,
      target_lufs: -14.0,
      meta: { title: "Cutfile Layer 3 Multimodal QA Film" },
    });

    file.putAsset({
      id: "a_roll",
      kind: "av",
      uri: suite.aRollPath,
      width: 640,
      height: 360,
      fps: { num: 24, den: 1 },
      sample_rate: 48000,
      channels: 2,
      duration: { num: 6, den: 1 },
      meta: { role: "a_roll" },
    });
    file.putAsset({
      id: "b_roll",
      kind: "video",
      uri: suite.bRollPath,
      width: 640,
      height: 360,
      fps: { num: 24, den: 1 },
      duration: { num: 3, den: 1 },
      meta: { role: "b_roll" },
    });
    file.putAsset({
      id: "badge",
      kind: "image",
      uri: suite.badgePath,
      width: 160,
      height: 90,
      meta: { role: "badge" },
    });
    file.putAsset({
      id: "music",
      kind: "audio",
      uri: suite.musicPath,
      sample_rate: 48000,
      channels: 2,
      duration: { num: 8, den: 1 },
      meta: { role: "music_bed" },
    });
    file.putAsset({
      id: "sfx_click",
      kind: "audio",
      uri: suite.sfxClickPath,
      sample_rate: 48000,
      channels: 2,
      duration: { num: 1, den: 4 },
      meta: { role: "sfx" },
    });

    const embeddedLut = embedLut(file, {
      id: "lut_rb_swap",
      name: "Test R-B Swap LUT",
      path: suite.testLutPath,
    });

    const wordCount = importWhisperWords(file, "a_roll", suite.whisperJson);

    // Span 1: a_roll [0s..3s] @ 1/1 -> timeline [0.0s..3.0s] (0..2s blue, 2..3s green)
    addBeat(file, {
      spanId: "s_open",
      assetId: "a_roll",
      in: 0,
      out: 3,
      rate: [1, 1],
      fade: true,
      meta: { label: "Opening A-Roll (1x)" },
    });

    // Span 2: a_roll [2s..6s] @ 2/1 -> timeline [3.0s..5.0s] (3..4s green @ 2x, 4..5s crimson @ 2x)
    addBeat(file, {
      spanId: "s_fast",
      assetId: "a_roll",
      in: 2,
      out: 6,
      rate: [2, 1],
      fade: true,
      meta: { label: "Retimed A-Roll (2x)" },
    });

    // Word-anchored HTML code overlay triggered on "launch" (t = 1.00s..1.75s) with start_fallback_offset
    const codeOv = addCodeOverlay(file, {
      overlayId: "ov_lower_third",
      html: suite.lowerThirdHtml,
      spanId: "s_open",
      phrase: "launch",
      duration: [3, 4], // 0.75s -> [1.00s..1.75s], fully inside blue scene [0..2s]
      layer: 20,
      params: { color: "#FF0000" },
      meta: { label: "Launch Lower Third" },
    });

    // B-roll video overlay with video.transform (scale: 0.4, x: 40, y: 40, opacity: 1.0) -> [0.2s..2.2s]
    addBrollOverlay(file, {
      overlayId: "ov_broll",
      assetId: "b_roll",
      spanId: "s_open",
      edge: "start",
      offset: [1, 5],
      duration: [2, 1],
      layer: 10,
      transform: { scale: 0.4, x: 40, y: 40, opacity: 1.0 },
      meta: { label: "Yellow PiP B-Roll" },
    });

    // Top-right PNG badge overlay (160x90 = 0.25 of 640x360 at x=460, y=20) -> [0.2s..2.2s]
    addBrollOverlay(file, {
      overlayId: "ov_badge",
      assetId: "badge",
      spanId: "s_open",
      edge: "start",
      offset: [1, 5],
      duration: [2, 1],
      layer: 15,
      transform: { scale: 0.25, x: 460, y: 20, opacity: 1.0 },
      meta: { label: "Magenta Top-Right Badge" },
    });

    // Global color.lut overlay spanning full cut, wrapped in a choice stack (lut_off vs lut_swap)
    file.putOverlay({
      id: "ov_global_lut",
      layer: 1,
      start_ref_span_id: "s_open",
      start_edge: "start",
      end_ref_span_id: "s_fast",
      end_edge: "end",
      node: {
        id: "lut_placeholder",
        kind: "op",
        layer: 1,
        op_name: "color.none",
        params: {},
      },
      meta: { label: "Global Grade Overlay" },
    });
    addChoiceStack(file, {
      choiceNodeId: "choice_grade",
      overlayId: "ov_global_lut",
      activeId: "lut_off",
      label: "Global Color LUT",
      choices: [
        {
          id: "lut_off",
          kind: "op",
          layer: 1,
          op_name: "color.none",
          params: {},
          meta: { label: "LUT Off" },
        },
        {
          id: "lut_swap",
          kind: "op",
          layer: 1,
          op_name: "color.lut",
          asset_id: embeddedLut.id,
          params: {},
          meta: { label: "R-B Swap LUT" },
        },
      ],
    });

    // Ducked music bed (audio.mix_under_dialogue) spanning the whole cut
    addMusicBed(file, {
      overlayId: "ov_music_bed",
      assetId: "music",
      startSpanId: "s_open",
      endSpanId: "s_fast",
      fadeIn: [1, 20], // 50ms so [0.10..0.45s] quiet window is at full baseDb
      fadeOut: [1, 10], // 100ms
      duck: true,
      baseDb: -4,
      duckDb: -20,
      layer: 5,
    });

    // Word-anchored SFX click triggered on "day" (t = 1.50s) with explicit start_fallback_offset
    const dayMatch = findPhraseEvents(file, "a_roll", "day");
    assert.ok(dayMatch, 'Could not find Whisper word "day"');
    file.putOverlay({
      id: "ov_sfx_day",
      layer: 6,
      start_ref_span_id: "s_open",
      start_event_id: dayMatch.startEventId,
      start_edge: "start",
      start_offset: { num: 0, den: 1 },
      start_fallback_offset: dayMatch.events[0].in,
      duration: { num: 1, den: 4 },
      node: {
        id: "node_sfx_day",
        kind: "media",
        layer: 6,
        asset_id: "sfx_click",
        in: { num: 0, den: 1 },
        out: { num: 1, den: 4 },
        rate: { num: 1, den: 1 },
      },
      meta: { label: "Word-Anchored SFX Click" },
    });

    // Resolve both choice variants (LUT off vs LUT swap)
    const planLutOff = resolveFilm(file, { nodeOverrides: { choice_grade: "lut_off" } });
    const planLutSwap = resolveFilm(file, { nodeOverrides: { choice_grade: "lut_swap" } });

    const lowerThirdResolved = planLutOff.overlays.find((o) => o.overlay_id === "ov_lower_third");
    const sfxResolved = planLutOff.overlays.find((o) => o.overlay_id === "ov_sfx_day");

    await runCheck("2. Cutfile authoring, Whisper anchoring & choice resolution", () => {
      assert.equal(wordCount, 8, `Expected 8 Whisper words imported, got ${wordCount}`);
      assert.equal(planLutOff.spans.length, 2, "Expected 2 primary spans");
      assert.equal(planLutOff.duration_seconds, 5.0, `Expected 5.0s total duration, got ${planLutOff.duration_seconds}`);
      assert.equal(planLutOff.warnings.length, 0, `Unexpected resolver warnings: ${planLutOff.warnings.join("; ")}`);

      assert.ok(codeOv.startEventId && codeOv.startFallbackOffset, "Code overlay missing startEventId or fallback");
      assert.ok(lowerThirdResolved, "Missing resolved ov_lower_third");
      assert.equal(lowerThirdResolved.anchor_source, "event", "Expected event anchor on ov_lower_third");
      assert.equal(RationalTime.from(lowerThirdResolved.start).toSeconds(), 1.0, "Expected ov_lower_third start=1.0s");
      assert.equal(RationalTime.from(lowerThirdResolved.end).toSeconds(), 1.75, "Expected ov_lower_third end=1.75s");

      assert.ok(sfxResolved, "Missing resolved ov_sfx_day");
      assert.equal(sfxResolved.anchor_source, "event", "Expected event anchor on ov_sfx_day");
      assert.equal(RationalTime.from(sfxResolved.start).toSeconds(), 1.5, "Expected ov_sfx_day start=1.5s");

      const lutOffChoice = planLutOff.node_choices?.find((c) => c.choice_node_id === "choice_grade");
      const lutSwapChoice = planLutSwap.node_choices?.find((c) => c.choice_node_id === "choice_grade");
      assert.equal(lutOffChoice?.active_take_id, "lut_off", "Expected lut_off active");
      assert.equal(lutSwapChoice?.active_take_id, "lut_swap", "Expected lut_swap active");

      return `duration=5.0s, words=${wordCount}, lowerThird=[1.00..1.75s], sfx=1.50s, choices=[lut_off, lut_swap]`;
    });

    // -------------------------------------------------------------------------
    // Phase 3: Audio QA — compileAudioInRam (raw + normalizeLufs: true)
    // -------------------------------------------------------------------------
    const rawAudio = compileAudioInRam(file, planLutOff, {
      baseDir: workDir,
      normalizeLufs: false,
    });
    const normAudio = compileAudioInRam(file, planLutOff, {
      baseDir: workDir,
      normalizeLufs: true,
    });

    const decodedRaw = decodeWav16Interleaved(rawAudio.wavBuffer);
    const monoRaw = mixToMono(decodedRaw.pcm, decodedRaw.channels);
    const decodedNorm = decodeWav16Interleaved(normAudio.wavBuffer);

    await runCheck("3. Direct .mp4 transient WAV caching & dialogue decoding", () => {
      assert.ok(existsSync(audioCacheDir), "Audio cache dir was not created");
      const cachedWavs = readdirSync(audioCacheDir).filter((f) => f.endsWith(".wav"));
      assert.ok(cachedWavs.length >= 1, "Expected transient WAV cache file for a_roll.mp4");

      // Verify 440Hz dialogue is present during speech [0.75..1.25s] and absent during quiet [0.15..0.40s]
      const speech440Rms = measureToneRms(monoRaw, decodedRaw.sampleRate, 0.75, 0.25, 440);
      const quiet440Rms = measureToneRms(monoRaw, decodedRaw.sampleRate, 0.15, 0.25, 440);
      assert.ok(speech440Rms > 0.15, `Expected strong 440Hz dialogue during speech, got ${speech440Rms.toFixed(5)}`);
      assert.ok(quiet440Rms < 0.01, `Expected silent 440Hz dialogue during quiet window, got ${quiet440Rms.toFixed(5)}`);

      return `cachedWavs=${cachedWavs.length}, speech440Rms=${speech440Rms.toFixed(4)}, quiet440Rms=${quiet440Rms.toFixed(5)}, ramMs=${rawAudio.ramCompileMs.toFixed(1)}ms`;
    });

    await runCheck("4. Audio ducking verification (220Hz music band attenuated under speech)", () => {
      // Quiet window 1: [0.15..0.40s] (0.25s = exact 55 cycles of 220Hz; music faded in, no speech)
      // Speech window:  [0.85..1.35s] (0.50s = exact 110 cycles of 220Hz; 440Hz dialogue active, no SFX)
      // Quiet window 2: [2.72..2.97s] (0.25s = exact 55 cycles of 220Hz; envelope released back to baseDb)
      const quietBeforeRms = measureToneRms(monoRaw, decodedRaw.sampleRate, 0.15, 0.25, 220);
      const underSpeechRms = measureToneRms(monoRaw, decodedRaw.sampleRate, 0.85, 0.5, 220);
      const quietAfterRms = measureToneRms(monoRaw, decodedRaw.sampleRate, 2.72, 0.25, 220);

      const duckDbBefore = 20 * Math.log10(underSpeechRms / quietBeforeRms);
      const duckDbAfter = 20 * Math.log10(underSpeechRms / quietAfterRms);

      assert.ok(
        underSpeechRms < quietBeforeRms * 0.4,
        `Music not sufficiently ducked vs initial quiet: speech=${underSpeechRms.toFixed(5)}, quiet=${quietBeforeRms.toFixed(5)} (${duckDbBefore.toFixed(1)} dB)`
      );
      assert.ok(
        underSpeechRms < quietAfterRms * 0.45,
        `Music did not recover after speech: speech=${underSpeechRms.toFixed(5)}, postQuiet=${quietAfterRms.toFixed(5)} (${duckDbAfter.toFixed(1)} dB)`
      );

      return `quietPre=${quietBeforeRms.toFixed(4)}, ducked=${underSpeechRms.toFixed(4)} (${duckDbBefore.toFixed(1)} dB), recovered=${quietAfterRms.toFixed(4)} (${duckDbAfter.toFixed(1)} dB)`;
    });

    await runCheck("5. SFX onset accuracy (2kHz burst within ±20ms of anchored word)", () => {
      const expectedOnsetSec = RationalTime.from(sfxResolved!.start).toSeconds();
      const { onsetSec, peakRms, baselineRms } = detectToneOnset(
        monoRaw,
        decodedRaw.sampleRate,
        2000,
        expectedOnsetSec - 0.3,
        expectedOnsetSec + 0.35,
        10,
        2
      );
      const driftMs = (onsetSec - expectedOnsetSec) * 1000;
      assert.ok(peakRms > 0.2, `Expected strong 2kHz SFX burst, got peakRms=${peakRms.toFixed(4)}`);
      assert.ok(baselineRms < 0.01, `Expected near-zero 2kHz pre-onset baseline, got ${baselineRms.toFixed(5)}`);
      assert.ok(
        Math.abs(driftMs) <= 20,
        `SFX onset drift ${driftMs.toFixed(2)}ms exceeded ±20ms tolerance (expected=${expectedOnsetSec.toFixed(3)}s, actual=${onsetSec.toFixed(3)}s)`
      );

      return `expected=${expectedOnsetSec.toFixed(3)}s, detected=${onsetSec.toFixed(3)}s, drift=${driftMs >= 0 ? "+" : ""}${driftMs.toFixed(1)}ms, peak2k=${peakRms.toFixed(3)}`;
    });

    await runCheck("6. Cut boundary smoothness (no clipping >0.999 or click discontinuity at t=3.0s)", () => {
      // Check whole mix peak amplitude for zero clipping
      let maxAbs = 0;
      for (let i = 0; i < decodedRaw.pcm.length; i++) {
        const a = Math.abs(decodedRaw.pcm[i]);
        if (a > maxAbs) maxAbs = a;
      }
      assert.ok(maxAbs < 0.999, `Audio clipped: max peak=${maxAbs.toFixed(5)} >= 0.999`);

      // Check sample-to-sample jump across cut boundary [2.98s..3.02s] on every channel
      const sr = decodedRaw.sampleRate;
      const ch = decodedRaw.channels;
      const startF = Math.max(1, Math.round(2.98 * sr));
      const endF = Math.min(decodedRaw.frames - 1, Math.round(3.02 * sr));
      let maxCutDelta = 0;
      for (let f = startF; f <= endF; f++) {
        for (let c = 0; c < ch; c++) {
          const delta = Math.abs(decodedRaw.pcm[f * ch + c] - decodedRaw.pcm[(f - 1) * ch + c]);
          if (delta > maxCutDelta) maxCutDelta = delta;
        }
      }
      assert.ok(
        maxCutDelta < 0.12,
        `Click discontinuity detected at span cut boundary t=3.0s: maxDelta=${maxCutDelta.toFixed(4)}`
      );

      return `globalPeak=${maxAbs.toFixed(4)} (<0.999), cutBoundaryMaxDelta=${maxCutDelta.toFixed(5)} (<0.12)`;
    });

    await runCheck("7. LUFS normalization target (-14.0 LUFS ±0.5 LU)", () => {
      const targetLufs = planLutOff.output.target_lufs;
      const reportedErr = Math.abs(normAudio.measuredLufs - targetLufs);
      const wavMeasuredLufs = measureIntegratedLufs(decodedNorm.pcm, decodedNorm.sampleRate, decodedNorm.channels);
      const wavErr = Math.abs(wavMeasuredLufs - targetLufs);

      assert.ok(
        reportedErr <= 0.5,
        `Reported normalized LUFS ${normAudio.measuredLufs.toFixed(2)} outside ${targetLufs} ±0.5 LU`
      );
      assert.ok(
        wavErr <= 0.5,
        `Decoded WAV LUFS ${wavMeasuredLufs.toFixed(2)} outside ${targetLufs} ±0.5 LU`
      );

      return `raw=${rawAudio.measuredLufs.toFixed(2)} LUFS -> normalized=${normAudio.measuredLufs.toFixed(2)} LUFS (wav=${wavMeasuredLufs.toFixed(2)} LUFS, target=${targetLufs.toFixed(1)})`;
    });

    // -------------------------------------------------------------------------
    // Phase 4: Video QA — compileVideo twice (LUT off vs LUT swap) + RGB pixel verification
    // -------------------------------------------------------------------------
    const outLutOffMp4 = join(workDir, "render_lut_off.mp4");
    const outLutSwapMp4 = join(workDir, "render_lut_swap.mp4");

    const vidOff = await compileVideo(file, planLutOff, {
      baseDir: workDir,
      outputPath: outLutOffMp4,
      profile: "master",
      normalizeLufs: true,
    });

    const vidSwap = await compileVideo(file, planLutSwap, {
      baseDir: workDir,
      outputPath: outLutSwapMp4,
      profile: "master",
      normalizeLufs: true,
    });

    await runCheck("8. Dual video compilation (LUT off vs LUT swap + HTML code renderer)", () => {
      assert.ok(existsSync(outLutOffMp4) && statSync(outLutOffMp4).size > 1000, "Missing render_lut_off.mp4");
      assert.ok(existsSync(outLutSwapMp4) && statSync(outLutSwapMp4).size > 1000, "Missing render_lut_swap.mp4");
      assert.equal(vidOff.width, 640);
      assert.equal(vidOff.height, 360);
      assert.equal(vidOff.renderedCodeOverlays, 1, "Expected 1 rendered HTML code overlay in LUT-off render");
      assert.equal(vidSwap.renderedCodeOverlays, 1, "Expected 1 rendered HTML code overlay in LUT-swap render");
      assert.notEqual(vidOff.codeRendererUsed, "none", "HTML code renderer did not execute");

      return `renderer=${vidOff.codeRendererUsed}, lutOff=${vidOff.totalCompileMs.toFixed(0)}ms, lutSwap=${vidSwap.totalCompileMs.toFixed(0)}ms`;
    });

    const ovStart = RationalTime.from(lowerThirdResolved!.start).toSeconds(); // 1.00s
    const ovEnd = RationalTime.from(lowerThirdResolved!.end).toSeconds(); // 1.75s
    const W = 640;
    const H = 360;

    // Sample frames from LUT-off render
    const frameBeforeOv = sampleVideoFrameRgb(outLutOffMp4, ovStart - 0.1, W, H); // 0.90s (blue base, no red bar)
    const frameDuringOvOff = sampleVideoFrameRgb(outLutOffMp4, ovStart + 0.5, W, H); // 1.50s (blue base + red bar + yellow b-roll + magenta badge)
    const frameAfterOv = sampleVideoFrameRgb(outLutOffMp4, ovEnd + 0.1, W, H); // 1.85s (blue base, red bar gone)

    // Sample matching frame from LUT-swap render
    const frameDuringOvSwap = sampleVideoFrameRgb(outLutSwapMp4, ovStart + 0.5, W, H); // 1.50s (base blue -> swapped red, HTML bar STILL pure red!)

    // Sample frames in Span 2 (2/1 retimed: 3.0..4.0s green, 4.0..5.0s crimson)
    const frameSpan2Early = sampleVideoFrameRgb(outLutOffMp4, 3.4, W, H);
    const frameSpan2Late = sampleVideoFrameRgb(outLutOffMp4, 4.4, W, H);
    const framePostOverlays = sampleVideoFrameRgb(outLutOffMp4, 2.5, W, H); // 2.50s (Span 1 green base, B-roll & badge ended at 2.2s)

    await runCheck("9. HTML code overlay timing & alpha transparency", () => {
      // Bottom-left bar occupies x: 5%..45% (32..288), y: 78%..92% (281..331) -> sample (160, 306)
      // Center-top unoccluded base video -> sample (320, 60)
      const blBefore = pixelAt(frameBeforeOv, W, 160, 306);
      const blDuring = pixelAt(frameDuringOvOff, W, 160, 306);
      const ctDuring = pixelAt(frameDuringOvOff, W, 320, 60);
      const blAfter = pixelAt(frameAfterOv, W, 160, 306);

      // Before overlay.start - 0.1s: base blue (#1E3A8A -> B > R + 60, NOT red)
      assert.ok(
        blBefore[2] > blBefore[0] + 60 && blBefore[0] < 80,
        `Before overlay (${(ovStart - 0.1).toFixed(2)}s), expected blue base at bottom-left, got ${fmtRgb(blBefore)}`
      );

      // During overlay.start + 0.5s: crisp pure red (#FF0000 -> R > 220, G < 40, B < 40)
      assert.ok(
        blDuring[0] > 220 && blDuring[1] < 40 && blDuring[2] < 40,
        `During overlay (${(ovStart + 0.5).toFixed(2)}s), expected pure red bar at bottom-left, got ${fmtRgb(blDuring)}`
      );

      // Center-top remains base blue -> proves HTML overlay background is truly transparent!
      assert.ok(
        ctDuring[2] > ctDuring[0] + 60 && ctDuring[0] < 80,
        `During overlay, expected transparent center-top showing blue base, got ${fmtRgb(ctDuring)}`
      );

      // After overlay.end + 0.1s: bottom-left returns to base blue
      assert.ok(
        blAfter[2] > blAfter[0] + 60 && blAfter[0] < 80,
        `After overlay (${(ovEnd + 0.1).toFixed(2)}s), expected bottom-left back to blue base, got ${fmtRgb(blAfter)}`
      );

      return `before=${fmtRgb(blBefore)}, duringBar=${fmtRgb(blDuring)}, duringTop=${fmtRgb(ctDuring)}, after=${fmtRgb(blAfter)}`;
    });

    await runCheck("10. LUT isolation (R<->B swap grades base video WITHOUT double-grading HTML overlay)", () => {
      const baseOff = pixelAt(frameDuringOvOff, W, 320, 60);
      const baseSwap = pixelAt(frameDuringOvSwap, W, 320, 60);
      const htmlBarSwap = pixelAt(frameDuringOvSwap, W, 160, 306);

      // LUT-off base video is blue (#1E3A8A: B > R)
      assert.ok(
        baseOff[2] > baseOff[0] + 60,
        `Expected LUT-off base video to be blue (B>R), got ${fmtRgb(baseOff)}`
      );

      // LUT-swap base video flips blue -> reddish (R > B + 60)
      assert.ok(
        baseSwap[0] > baseSwap[2] + 60,
        `Expected LUT-swap base video to flip blue -> reddish (R>B), got ${fmtRgb(baseSwap)}`
      );

      // HTML code overlay bar MUST remain pure red (R > 220, B < 30) — NOT swapped to blue!
      assert.ok(
        htmlBarSwap[0] > 220 && htmlBarSwap[2] < 30,
        `HTML overlay was double-graded by LUT! Expected pure red (R>220, B<30), got ${fmtRgb(htmlBarSwap)}`
      );

      return `baseLutOff=${fmtRgb(baseOff)} -> baseLutSwap=${fmtRgb(baseSwap)}, htmlBarUnderLut=${fmtRgb(htmlBarSwap)}`;
    });

    await runCheck("11. B-roll video & PNG badge spatial compositing", () => {
      // B-roll yellow (#FACC15 = 250,204,21) at (x=40..296, y=40..184) -> sample (60, 60)
      const brollPx = pixelAt(frameDuringOvOff, W, 60, 60);
      assert.ok(
        brollPx[0] > 210 && brollPx[1] > 170 && brollPx[2] < 60,
        `Expected bright yellow B-roll at (60,60), got ${fmtRgb(brollPx)}`
      );

      // Magenta PNG badge (#D946EF = 217,70,239) at top-right (x=460..620, y=20..110) -> sample (540, 60)
      const badgePx = pixelAt(frameDuringOvOff, W, 540, 60);
      assert.ok(
        badgePx[0] > 180 && badgePx[1] < 100 && badgePx[2] > 200,
        `Expected magenta PNG badge at (540,60), got ${fmtRgb(badgePx)}`
      );

      // After both overlays end (t=2.50s), both positions revert to Span 1 green base (#166534)
      const postBrollPx = pixelAt(framePostOverlays, W, 60, 60);
      const postBadgePx = pixelAt(framePostOverlays, W, 540, 60);
      assert.ok(
        postBrollPx[1] > postBrollPx[0] + 40 && postBrollPx[1] > postBrollPx[2] + 20,
        `Expected green base after B-roll ended at (60,60), got ${fmtRgb(postBrollPx)}`
      );
      assert.ok(
        postBadgePx[1] > postBadgePx[0] + 40 && postBadgePx[1] > postBadgePx[2] + 20,
        `Expected green base after badge ended at (540,60), got ${fmtRgb(postBadgePx)}`
      );

      return `broll(60,60)=${fmtRgb(brollPx)}, badge(540,60)=${fmtRgb(badgePx)}, postOverlays=${fmtRgb(postBrollPx)}`;
    });

    await runCheck("12. Span 2 rational 2/1 retiming (2x scene transition speed)", () => {
      // Span 2 starts at t=3.0s with a_roll[2s..6s] @ rate=2/1:
      //   t=3.4s -> source 2.8s (green #166534: G > R, G > B)
      //   t=4.4s -> source 4.8s (crimson #991B1B: R > G, R > B)
      // (Without 2x retiming, t=4.4s would be source 3.4s and STILL green!)
      const earlyPx = pixelAt(frameSpan2Early, W, 320, 180);
      const latePx = pixelAt(frameSpan2Late, W, 320, 180);

      assert.ok(
        earlyPx[1] > earlyPx[0] + 40 && earlyPx[1] > earlyPx[2] + 20,
        `Expected green scene at t=3.4s (source 2.8s), got ${fmtRgb(earlyPx)}`
      );
      assert.ok(
        latePx[0] > latePx[1] + 80 && latePx[0] > latePx[2] + 80,
        `Expected crimson scene at t=4.4s (source 4.8s @ 2x), got ${fmtRgb(latePx)}`
      );

      return `t=3.4s(src 2.8s)=${fmtRgb(earlyPx)} [green] -> t=4.4s(src 4.8s)=${fmtRgb(latePx)} [crimson]`;
    });
  } finally {
    if (file) {
      try {
        file.close();
      } catch {
        // ignore
      }
    }
    if (prevAudioCacheEnv === undefined) {
      delete process.env.CUTFILE_AUDIO_CACHE_DIR;
    } else {
      process.env.CUTFILE_AUDIO_CACHE_DIR = prevAudioCacheEnv;
    }
    if (!keepArtifacts) {
      rmSync(workDir, { recursive: true, force: true });
    } else {
      console.log(`Preserved QA artifacts at: ${workDir}`);
    }
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const failedCount = checks.length - passedCount;
  const totalMs = performance.now() - totalT0;

  console.log("------------------------------------------------------------------------");
  console.log(
    `MULTIMODAL QA SUMMARY: ${passedCount}/${checks.length} PASSED, ${failedCount} FAILED (${totalMs.toFixed(0)}ms total)`
  );

  if (failedCount > 0) {
    process.exit(1);
  }
}

await main();
