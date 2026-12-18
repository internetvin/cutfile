#!/usr/bin/env node
/**
 * Cutfile (.cut) CLI — inspect, resolve, audition (<50ms RAM audio), and render (.mp4).
 *
 * Usage:
 *   node cutfile/ts/cli.ts resolve <file.cut> [--take span=take] [--branch bp=branch] [--node choice=take]
 *   node cutfile/ts/cli.ts audio   <file.cut> <out.wav|out.m4a> [--normalize] [--take span=take] [--branch bp=branch] [--node choice=take]
 *   node cutfile/ts/cli.ts render  <file.cut> <out.mp4> [--profile proxy|master] [--normalize] [--take span=take] [--branch bp=branch] [--node choice=take]
 */

import { compileAudioInRam } from "./compile-audio.ts";
import { compileVideo, type VideoCompileOptions } from "./compile-video.ts";
import { resolveFilm } from "./resolve.ts";
import { Cutfile } from "./store.ts";
import type { ResolveOptions } from "./types.ts";

function parseKeyValue(raw: string, flag: string): [string, string] {
  const idx = raw.indexOf("=");
  if (idx <= 0 || idx === raw.length - 1) {
    throw new Error(`Invalid ${flag} value '${raw}'. Expected key=value.`);
  }
  return [raw.slice(0, idx), raw.slice(idx + 1)];
}

function parseOverrides(args: string[]): {
  positional: string[];
  resolveOptions: ResolveOptions;
  profile: "proxy" | "master";
  normalizeLufs: boolean;
} {
  const positional: string[] = [];
  const takeOverrides: Record<string, string> = {};
  const branchOverrides: Record<string, string> = {};
  const nodeOverrides: Record<string, string> = {};
  let profile: "proxy" | "master" = "master";
  let normalizeLufs = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--take") {
      if (!args[i + 1]) throw new Error("Missing value for --take (expected span=take)");
      const [k, v] = parseKeyValue(args[++i], "--take");
      takeOverrides[k] = v;
    } else if (a.startsWith("--take=")) {
      const [k, v] = parseKeyValue(a.slice("--take=".length), "--take");
      takeOverrides[k] = v;
    } else if (a === "--branch") {
      if (!args[i + 1]) throw new Error("Missing value for --branch (expected bp=branch)");
      const [k, v] = parseKeyValue(args[++i], "--branch");
      branchOverrides[k] = v;
    } else if (a.startsWith("--branch=")) {
      const [k, v] = parseKeyValue(a.slice("--branch=".length), "--branch");
      branchOverrides[k] = v;
    } else if (a === "--node") {
      if (!args[i + 1]) throw new Error("Missing value for --node (expected choice=take)");
      const [k, v] = parseKeyValue(args[++i], "--node");
      nodeOverrides[k] = v;
    } else if (a.startsWith("--node=")) {
      const [k, v] = parseKeyValue(a.slice("--node=".length), "--node");
      nodeOverrides[k] = v;
    } else if (a === "--profile") {
      if (!args[i + 1]) throw new Error("Missing value for --profile (expected proxy|master)");
      profile = args[++i] === "proxy" ? "proxy" : "master";
    } else if (a.startsWith("--profile=")) {
      profile = a.slice("--profile=".length) === "proxy" ? "proxy" : "master";
    } else if (a === "--normalize") {
      normalizeLufs = true;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown flag '${a}'`);
    } else {
      positional.push(a);
    }
  }

  return {
    positional,
    resolveOptions: { takeOverrides, branchOverrides, nodeOverrides },
    profile,
    normalizeLufs,
  };
}

const [, , cmd, ...rest] = process.argv;
if (!cmd) {
  console.error(
    "Usage: cli.ts <resolve|audio|render> <file.cut> [out] [--profile proxy|master] [--normalize] [--take k=v] [--branch k=v] [--node choice=take]"
  );
  process.exit(1);
}

const { positional, resolveOptions, profile, normalizeLufs } = parseOverrides(rest);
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
    const res = compileAudioInRam(file, plan, { outputPath: outPath, normalizeLufs });
    const lufsTag = Number.isFinite(res.measuredLufs) ? ` | ${res.measuredLufs.toFixed(1)} LUFS` : "";
    console.log(
      `[Cutfile Audio] ${outPath} | ${res.durationSeconds.toFixed(3)}s | ${res.sampleRate}Hz ${res.channels}ch${lufsTag} | RAM compile: ${res.ramCompileMs.toFixed(2)}ms`
    );
  } else if (cmd === "render") {
    const outPath = positional[1];
    if (!outPath) throw new Error("Missing output video path (.mp4)");
    const videoOpts: VideoCompileOptions & { normalizeLufs?: boolean } = {
      outputPath: outPath,
      profile,
      ...(normalizeLufs ? { normalizeLufs: true } : {}),
    };
    const res = await compileVideo(file, plan, videoOpts);
    console.log(
      `[Cutfile Video] ${res.outputPath} | ${res.width}x${res.height} @ ${res.fps[0]}/${res.fps[1]}fps | ${res.durationSeconds.toFixed(3)}s | code overlays: ${res.renderedCodeOverlays} (${res.codeRendererUsed}) | audio RAM: ${res.audioRamMs.toFixed(2)}ms | total: ${res.totalCompileMs.toFixed(0)}ms`
    );
  } else {
    throw new Error(`Unknown command '${cmd}'`);
  }
} finally {
  file.close();
}
