#!/usr/bin/env node
/**
 * Cutfile (.cut) CLI — inspect, resolve, audition (<50ms RAM audio), and render (.mp4).
 *
 * Usage:
 *   node cutfile/ts/cli.ts resolve <file.cut> [--take span=take] [--branch bp=branch]
 *   node cutfile/ts/cli.ts audio   <file.cut> <out.wav|out.m4a> [--take span=take] [--branch bp=branch]
 *   node cutfile/ts/cli.ts render  <file.cut> <out.mp4> [--profile proxy|master] [--take span=take] [--branch bp=branch]
 */

import { compileAudioInRam } from "./compile-audio.ts";
import { compileVideo } from "./compile-video.ts";
import { resolveFilm } from "./resolve.ts";
import { Cutfile } from "./store.ts";
import type { ResolveOptions } from "./types.ts";

function parseOverrides(args: string[]): {
  positional: string[];
  resolveOptions: ResolveOptions;
  profile: "proxy" | "master";
} {
  const positional: string[] = [];
  const takeOverrides: Record<string, string> = {};
  const branchOverrides: Record<string, string> = {};
  let profile: "proxy" | "master" = "master";

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--take" && args[i + 1]) {
      const [k, v] = args[++i].split("=");
      if (k && v) takeOverrides[k] = v;
    } else if (a === "--branch" && args[i + 1]) {
      const [k, v] = args[++i].split("=");
      if (k && v) branchOverrides[k] = v;
    } else if (a === "--profile" && args[i + 1]) {
      profile = args[++i] === "proxy" ? "proxy" : "master";
    } else {
      positional.push(a);
    }
  }

  return {
    positional,
    resolveOptions: { takeOverrides, branchOverrides },
    profile,
  };
}

const [, , cmd, ...rest] = process.argv;
if (!cmd) {
  console.error("Usage: cli.ts <resolve|audio|render> <file.cut> [out] [--take k=v] [--branch k=v]");
  process.exit(1);
}

const { positional, resolveOptions, profile } = parseOverrides(rest);
const filePath = positional[0];
if (!filePath) {
  console.error("Missing <file.cut>");
  process.exit(1);
}

const file = Cutfile.open(filePath, { readOnly: true });
try {
  const plan = resolveFilm(file, resolveOptions);

  if (cmd === "resolve") {
    console.log(JSON.stringify(plan, null, 2));
  } else if (cmd === "audio") {
    const outPath = positional[1];
    if (!outPath) throw new Error("Missing output audio path (.wav or .m4a)");
    const res = compileAudioInRam(file, plan, { outputPath: outPath });
    console.log(
      `[Cutfile Audio] ${outPath} | ${res.durationSeconds.toFixed(3)}s | ${res.sampleRate}Hz ${res.channels}ch | RAM compile: ${res.ramCompileMs.toFixed(2)}ms`
    );
  } else if (cmd === "render") {
    const outPath = positional[1];
    if (!outPath) throw new Error("Missing output video path (.mp4)");
    const res = await compileVideo(file, plan, { outputPath: outPath, profile });
    console.log(
      `[Cutfile Video] ${res.outputPath} | ${res.width}x${res.height} @ ${res.fps[0]}/${res.fps[1]}fps | ${res.durationSeconds.toFixed(3)}s | code overlays: ${res.renderedCodeOverlays} (${res.codeRendererUsed}) | audio RAM: ${res.audioRamMs.toFixed(2)}ms | total: ${res.totalCompileMs.toFixed(0)}ms`
    );
  } else {
    throw new Error(`Unknown command '${cmd}'`);
  }
} finally {
  file.close();
}
