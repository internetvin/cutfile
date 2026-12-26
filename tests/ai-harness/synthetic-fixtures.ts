import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface WhisperWordSpec {
  word: string;
  start: number;
  end: number;
  probability: number;
}

export interface WhisperSegmentSpec {
  id: number;
  start: number;
  end: number;
  text: string;
  words: WhisperWordSpec[];
}

export interface WhisperTranscriptSpec {
  text: string;
  segments: WhisperSegmentSpec[];
}

export interface SyntheticMediaSuite {
  outDir: string;
  aRollPath: string;
  bRollPath: string;
  badgePath: string;
  musicPath: string;
  sfxClickPath: string;
  proresCamPath: string;
  testLutPath: string;
  whisperWordsPath: string;
  lowerThirdPath: string;
  whisperJson: WhisperTranscriptSpec;
  lowerThirdHtml: string;
}

function runFfmpeg(args: string[]): Buffer {
  return execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function buildRbSwapCubeLut(size = 17): string {
  const inv = 1 / (size - 1);
  const lines: string[] = [
    'TITLE "Cutfile Synthetic R-B Channel Swap LUT"',
    `LUT_3D_SIZE ${size}`,
    "DOMAIN_MIN 0.0 0.0 0.0",
    "DOMAIN_MAX 1.0 1.0 1.0",
  ];
  // Standard Adobe/Iridas .cube R-fastest order (b outer, g middle, r inner)
  for (let bi = 0; bi < size; bi++) {
    const b = bi * inv;
    for (let gi = 0; gi < size; gi++) {
      const g = gi * inv;
      for (let ri = 0; ri < size; ri++) {
        const r = ri * inv;
        // Swap R <-> B so blue base footage flips strongly reddish while ungraded red HTML stays red
        lines.push(`${b.toFixed(6)} ${g.toFixed(6)} ${r.toFixed(6)}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

function buildWhisperTranscript(): WhisperTranscriptSpec {
  const seg1Words: WhisperWordSpec[] = [
    { word: "hello", start: 0.5, end: 0.72, probability: 0.99 },
    { word: "cutfile", start: 0.74, end: 0.96, probability: 0.99 },
    { word: "launch", start: 1.0, end: 1.4, probability: 0.99 },
    { word: "day", start: 1.5, end: 1.9, probability: 0.99 },
    { word: "ready", start: 2.0, end: 2.4, probability: 0.99 },
  ];
  const seg2Words: WhisperWordSpec[] = [
    { word: "final", start: 3.5, end: 4.1, probability: 0.99 },
    { word: "frame", start: 4.2, end: 4.8, probability: 0.99 },
    { word: "complete", start: 4.9, end: 5.4, probability: 0.99 },
  ];
  return {
    text: "hello cutfile launch day ready final frame complete",
    segments: [
      {
        id: 0,
        start: 0.5,
        end: 2.4,
        text: "hello cutfile launch day ready",
        words: seg1Words,
      },
      {
        id: 1,
        start: 3.5,
        end: 5.4,
        text: "final frame complete",
        words: seg2Words,
      },
    ],
  };
}

function buildLowerThirdHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
  }
  canvas {
    display: block;
    width: 100%;
    height: 100%;
    background: transparent;
  }
</style>
</head>
<body>
<canvas id="stage"></canvas>
<script>
  const canvas = document.getElementById("stage");
  const ctx = canvas.getContext("2d");

  window.renderFrame = function renderFrame(t, duration, params) {
    const w = window.innerWidth || 640;
    const h = window.innerHeight || 360;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.clearRect(0, 0, w, h);

    if (typeof t === "number" && typeof duration === "number" && t >= 0 && t <= duration) {
      const color = (params && typeof params.color === "string") ? params.color : "#FF0000";
      const x = Math.round(w * 0.05);
      const y = Math.round(h * 0.78);
      const barW = Math.round(w * 0.40);
      const barH = Math.round(h * 0.14);
      ctx.fillStyle = color;
      ctx.fillRect(x, y, barW, barH);
    }
  };
</script>
</body>
</html>
`;
}

/**
 * Deterministically generate the complete synthetic ground-truth media suite for Cutfile QA.
 */
export function createSyntheticMediaSuite(outDir: string): SyntheticMediaSuite {
  mkdirSync(outDir, { recursive: true });

  const aRollPath = join(outDir, "a_roll.mp4");
  const bRollPath = join(outDir, "b_roll.mp4");
  const badgePath = join(outDir, "badge.png");
  const musicPath = join(outDir, "music.wav");
  const sfxClickPath = join(outDir, "sfx_click.wav");
  const proresCamPath = join(outDir, "prores_cam.mov");
  const testLutPath = join(outDir, "test_lut.cube");
  const whisperWordsPath = join(outDir, "whisper_words.json");
  const lowerThirdPath = join(outDir, "lower_third.html");

  // 1. a_roll.mp4: 6.0s 640x360 @ 24fps, 3 color-coded 2s scenes + subtle bottom-right TC overlay
  //    + 48kHz stereo embedded AAC audio with 440Hz dialogue tone during [0.5..2.5s] and [3.5..5.5s]
  const dialogueExpr =
    "0.35*sin(2*PI*440*t)*(" +
    "if(between(t,0.5,2.5),min(1,min((t-0.5)/0.01,(2.5-t)/0.01)),0)+" +
    "if(between(t,3.5,5.5),min(1,min((t-3.5)/0.01,(5.5-t)/0.01)),0)" +
    ")";
  const aRollFilter = [
    "color=c=#1E3A8A:s=640x360:r=24:d=2[c0]",
    "color=c=#166534:s=640x360:r=24:d=2[c1]",
    "color=c=#991B1B:s=640x360:r=24:d=2[c2]",
    "[c0][c1][c2]concat=n=3:v=1:a=0,drawtext=text='F%{n}':fontcolor=white@0.75:fontsize=14:x=w-tw-8:y=h-th-8:box=1:boxcolor=black@0.35:boxborderw=2,format=yuv420p[v]",
    `aevalsrc='${dialogueExpr}|${dialogueExpr}':s=48000:c=stereo:d=6[a]`,
  ].join(";");
  runFfmpeg([
    "-filter_complex",
    aRollFilter,
    "-map",
    "[v]",
    "-map",
    "[a]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "14",
    "-pix_fmt",
    "yuv420p",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-movflags",
    "+faststart",
    aRollPath,
  ]);

  // 2. b_roll.mp4: 3.0s 640x360 @ 24fps solid bright yellow #FACC15
  runFfmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=#FACC15:s=640x360:r=24:d=3",
    "-an",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "14",
    "-pix_fmt",
    "yuv420p",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-movflags",
    "+faststart",
    bRollPath,
  ]);

  // 3. badge.png: 160x90 solid magenta #D946EF RGBA PNG
  runFfmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=#D946EF:s=160x90:d=1",
    "-frames:v",
    "1",
    "-pix_fmt",
    "rgba",
    badgePath,
  ]);

  // 4. music.wav: 8.0s 48kHz stereo 220Hz steady tone at -12 dBFS (peak = 10^(-12/20) = 0.25118864)
  const musicExpr = "0.25118864*sin(2*PI*220*t)";
  runFfmpeg([
    "-f",
    "lavfi",
    "-i",
    `aevalsrc=${musicExpr}|${musicExpr}:s=48000:c=stereo:d=8`,
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    "-ac",
    "2",
    musicPath,
  ]);

  // 5. sfx_click.wav: 0.25s 48kHz stereo 2000Hz tone burst (2ms crisp onset, 10ms tail fade)
  const sfxExpr = "0.55*sin(2*PI*2000*t)*min(1,min(t/0.002,(0.25-t)/0.01))";
  runFfmpeg([
    "-f",
    "lavfi",
    "-i",
    `aevalsrc='${sfxExpr}|${sfxExpr}':s=48000:c=stereo:d=0.25`,
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    "-ac",
    "2",
    sfxClickPath,
  ]);

  // 6. prores_cam.mov: 2.0s ProRes 422 .mov (non-browser-playable camera codec)
  runFfmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=#0EA5E9:s=640x360:r=24:d=2",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc=0.2*sin(2*PI*330*t)|0.2*sin(2*PI*330*t):s=48000:c=stereo:d=2",
    "-c:v",
    "prores_ks",
    "-profile:v",
    "2",
    "-pix_fmt",
    "yuv422p10le",
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    "-ac",
    "2",
    proresCamPath,
  ]);

  // 7. test_lut.cube: 17x17x17 3D LUT performing R <-> B channel swap
  const cubeText = buildRbSwapCubeLut(17);
  writeFileSync(testLutPath, cubeText, "utf8");

  // 8. whisper_words.json: Whisper verbose JSON aligned to a_roll.mp4
  const whisperJson = buildWhisperTranscript();
  writeFileSync(whisperWordsPath, JSON.stringify(whisperJson, null, 2) + "\n", "utf8");

  // 9. lower_third.html: deterministic transparent HTML/Canvas code overlay
  const lowerThirdHtml = buildLowerThirdHtml();
  writeFileSync(lowerThirdPath, lowerThirdHtml, "utf8");

  return {
    outDir,
    aRollPath,
    bRollPath,
    badgePath,
    musicPath,
    sfxClickPath,
    proresCamPath,
    testLutPath,
    whisperWordsPath,
    lowerThirdPath,
    whisperJson,
    lowerThirdHtml,
  };
}

/**
 * Extract a single frame from `videoPath` at `timestampSec` as raw RGB24 bytes (`width * height * 3`).
 * Places `-ss` after `-i` for exact frame-accurate seeking on test renders.
 */
export function sampleVideoFrameRgb(
  videoPath: string,
  timestampSec: number,
  width: number,
  height: number
): Uint8Array {
  const ts = Math.max(0, timestampSec).toFixed(6);
  const buf = runFfmpeg([
    "-i",
    videoPath,
    "-ss",
    ts,
    "-frames:v",
    "1",
    "-vf",
    `scale=${width}:${height}:flags=accurate_rnd+full_chroma_int`,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "pipe:1",
  ]);
  const expectedBytes = width * height * 3;
  if (buf.byteLength !== expectedBytes) {
    throw new Error(
      `sampleVideoFrameRgb(${videoPath} @ ${ts}s): expected ${expectedBytes} RGB24 bytes (${width}x${height}), got ${buf.byteLength}`
    );
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Read the `[R, G, B]` triplet at pixel coordinate `(x, y)` from an RGB24 frame buffer.
 */
export function pixelAt(rgb: Uint8Array, width: number, x: number, y: number): [number, number, number] {
  const xi = Math.round(x);
  const yi = Math.round(y);
  const idx = (yi * width + xi) * 3;
  if (xi < 0 || xi >= width || yi < 0 || idx + 2 >= rgb.byteLength) {
    throw new RangeError(`pixelAt(${xi}, ${yi}) out of bounds for width=${width}, byteLength=${rgb.byteLength}`);
  }
  return [rgb[idx], rgb[idx + 1], rgb[idx + 2]];
}
