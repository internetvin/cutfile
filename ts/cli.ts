#!/usr/bin/env node
/**
 * Cutfile (.cut) CLI (`Sequence + Stack + Switch`)
 *
 * Unified repeatable switch override flag across all resolve-aware commands:
 *   --set <switch_id>=<option_key>   (alias: --use <switch_id>=<option_key>)
 *
 * Zero external dependencies. Runs natively on Node >= 22.13 with TypeScript stripping:
 *   node --no-warnings ts/cli.ts --help
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileAudioInRam } from "./compile-audio.ts";
import { compileVideo, type VideoCompileOptions } from "./compile-video.ts";
import { resolveRequested as resolveFilm } from "./resolve.ts";
import { Cutfile } from "./store.ts";
import { addComment, describeRevision, resolveComment } from "./comments.ts";
import type { CutfileDump, ResolveOverrides } from "./types.ts";

const __dirname = dirname(realpathSync(fileURLToPath(import.meta.url)));
const REPO_ROOT = pathResolve(__dirname, "..");

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function parseKeyValue(raw: string, flag: string): [string, string] {
  const idx = raw.indexOf("=");
  if (idx <= 0 || idx === raw.length - 1) {
    throw new Error(`Invalid ${flag} value '${raw}'. Expected <switch_id>=<option_key>.`);
  }
  return [raw.slice(0, idx), raw.slice(idx + 1)];
}

/**
 * Try consuming a `--set` or `--use` switch override flag at `args[i]`.
 * Returns the new loop index `i` if matched, or `-1` if `args[i]` is not a switch override flag.
 */
function consumeSwitchFlag(
  args: string[],
  i: number,
  target: Record<string, string>,
  names: readonly string[] = ["--set", "--use"]
): number {
  const a = args[i];
  for (const name of names) {
    if (a === name) {
      if (!args[i + 1]) {
        throw new Error(`Missing value for ${name} (expected <switch_id>=<option_key>)`);
      }
      const [k, v] = parseKeyValue(args[i + 1], name);
      target[k] = v;
      return i + 1;
    }
    if (a.startsWith(`${name}=`)) {
      const [k, v] = parseKeyValue(a.slice(name.length + 1), name);
      target[k] = v;
      return i;
    }
  }
  return -1;
}

export function parseSwitchOverrides(args: string[]): {
  positional: string[];
  switches: Record<string, string>;
  overrides: ResolveOverrides;
  profile: "proxy" | "master";
  normalizeLufs: boolean;
  asJson: boolean;
} {
  const positional: string[] = [];
  const switches: Record<string, string> = {};
  let profile: "proxy" | "master" = "master";
  let normalizeLufs = false;
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    const nextIdx = consumeSwitchFlag(args, i, switches);
    if (nextIdx >= 0) {
      i = nextIdx;
      continue;
    }
    const a = args[i];
    if (a === "--profile") {
      if (!args[i + 1]) throw new Error("Missing value for --profile (expected proxy|master)");
      const p = args[++i];
      if (p !== "proxy" && p !== "master") {
        throw new Error(`Invalid --profile value '${p}' (expected proxy|master)`);
      }
      profile = p;
    } else if (a.startsWith("--profile=")) {
      const p = a.slice("--profile=".length);
      if (p !== "proxy" && p !== "master") {
        throw new Error(`Invalid --profile value '${p}' (expected proxy|master)`);
      }
      profile = p;
    } else if (a === "--normalize") {
      normalizeLufs = true;
    } else if (a === "--json") {
      asJson = true;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown flag '${a}'`);
    } else {
      positional.push(a);
    }
  }

  return {
    positional,
    switches,
    overrides: { switches },
    profile,
    normalizeLufs,
    asJson,
  };
}

function requireFilePath(raw: string | undefined, usage: string): string {
  if (!raw) {
    throw new Error(`Missing <file.cut>. Usage: ${usage}`);
  }
  const full = pathResolve(process.cwd(), raw);
  if (!existsSync(full)) {
    throw new Error(`Cutfile not found: ${full}`);
  }
  return full;
}

export function printHelp(): void {
  console.log(`Cutfile (.cut) — Computational Film Container & Runtime (Sequence + Stack + Switch)

Usage:
  cutfile <command> [args...] [options]

Resolve-Aware Commands (accept repeatable --set <switch>=<option> or --use <switch>=<option>):
  resolve <file.cut> [--set sw=opt ...]
      Emit exact rational ResolvedPlan JSON (segments, switches, overlays)

  tree <file.cut> [--set sw=opt ...]
      Print human/LLM-readable ASCII film tree, active switches & overlays

  diff <a.cut> [b.cut] [--set sw=opt ...] [--set-a sw=opt ...] [--set-b sw=opt ...] [--json]
      Semantic diff between two cuts or switch combinations without mutating disk

  audio <file.cut> <out.wav|out.m4a> [--normalize] [--set sw=opt ...]
      Compile <50ms in-RAM PCM radio edit (optional BS.1770 LUFS --normalize)

  render <file.cut> <out.mp4> [--profile proxy|master] [--normalize] [--set sw=opt ...]
      Render MP4 with B-roll transforms/fades, LUT grading & live HTML/Canvas overlays

  export <file.cut> <out-file|-> [--format otio|fcpxml|srt] [--set sw=opt ...]
      Export timeline to OpenTimelineIO (.otio), FCPXML (.fcpxml), or SRT captions (.srt)

  doctor <file.cut> [--verify-hashes] [--json] [--set sw=opt ...]
      Audit SQLite integrity, media paths/hashes, locks, HTML contract & overlay anchors

  blender list   <file.cut> [--json] [--set sw=opt ...]
  blender dump   <file.cut> <node-or-asset-id> [out-dir] [--profile proxy|master] [--build-blend --trust] [--set sw=opt ...]
  blender render <file.cut> <node-id> [--out <path>] [--profile proxy|master] [--trust] [--set sw=opt ...]
  blender attach <file.cut> <node-id> <rendered.mov|mp4> [--set sw=opt ...]
      Manage embedded Blender 3D recipes & external render locks

Authoring, Maintenance & History Commands:
  edit <file.cut> <patch.json|-> [--commit "<msg>"] [--author <name>] [--json]
      Apply an atomic transactional JSON edit patch

  info <file.cut> [--json]
      Show container summary stats (assets, blobs, events, nodes, switches, overlays, locks)

  gc <file.cut> [--keep-revisions N] [--no-revision-blobs] [--no-vacuum] [--dry-run] [--json]
      Prune old revisions and orphaned blobs

  commit <file.cut> -m "<msg>" [--author <name>]
      Snapshot current film graph as an atomic revision

  comment <file.cut> "<text>" [--at <seconds>] [--author <name>] [--set sw=opt ...]
  comment <file.cut> --resolve <comment-id>
      Leave feedback pinned to this exact version of the film, or mark it handled

  log <file.cut> [--limit N] [--json]
      Show revision history

  checkout <file.cut> <rev-id>
      Restore film graph to a specific revision

  undo <file.cut>
      Step back to the parent revision (persists HEAD across CLI runs)

  dump <file.cut> [out.json]
      Export lossless canonical JSON snapshot (including blobs & revisions)

  load <in.json> <out.cut>
      Reconstruct a .cut file from a canonical JSON snapshot
`);
}

export async function runCli(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  // -------------------------------------------------------------------------
  // resolve
  // -------------------------------------------------------------------------
  if (cmd === "resolve") {
    const parsed = parseSwitchOverrides(rest);
    const filePath = requireFilePath(parsed.positional[0], "cutfile resolve <file.cut> [--set sw=opt ...]");
    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      const plan = resolveFilm(file, parsed.overrides);
      console.log(JSON.stringify(plan, null, 2));
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // tree
  // -------------------------------------------------------------------------
  if (cmd === "tree") {
    const parsed = parseSwitchOverrides(rest);
    const filePath = requireFilePath(parsed.positional[0], "cutfile tree <file.cut> [--set sw=opt ...]");
    const { formatFilmTree } = await import("./inspect.ts");
    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      console.log(formatFilmTree(file, parsed.overrides as never));
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // info
  // -------------------------------------------------------------------------
  if (cmd === "info") {
    const parsed = parseSwitchOverrides(rest);
    const filePath = requireFilePath(parsed.positional[0], "cutfile info <file.cut> [--json]");
    const { formatFilmStats, queryStats } = await import("./inspect.ts");
    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      const stats = queryStats(file);
      console.log(parsed.asJson ? JSON.stringify(stats, null, 2) : formatFilmStats(stats));
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // diff
  // -------------------------------------------------------------------------
  if (cmd === "diff") {
    const switchesA: Record<string, string> = {};
    const switchesB: Record<string, string> = {};
    const positional: string[] = [];
    let asJson = false;

    for (let i = 0; i < rest.length; i++) {
      let nextIdx = consumeSwitchFlag(rest, i, switchesA, ["--set-a", "--use-a"]);
      if (nextIdx >= 0) {
        i = nextIdx;
        continue;
      }
      nextIdx = consumeSwitchFlag(rest, i, switchesB, ["--set", "--use", "--set-b", "--use-b"]);
      if (nextIdx >= 0) {
        i = nextIdx;
        continue;
      }
      const a = rest[i];
      if (a === "--json") {
        asJson = true;
      } else if (a.startsWith("-")) {
        throw new Error(
          `Unknown flag '${a}'. Usage: cutfile diff <a.cut> [b.cut] [--set sw=opt ...] [--set-a sw=opt ...] [--set-b sw=opt ...] [--json]`
        );
      } else {
        positional.push(a);
      }
    }

    const filePathA = requireFilePath(
      positional[0],
      "cutfile diff <a.cut> [b.cut] [--set sw=opt ...] [--json]"
    );
    const filePathB = positional[1] ? requireFilePath(positional[1], "cutfile diff <a.cut> [b.cut]") : null;

    const { diffPlans, formatPlanDiff } = await import("./inspect.ts");
    const fileA = Cutfile.open(filePathA, { readOnly: true });
    const fileB = filePathB ? Cutfile.open(filePathB, { readOnly: true }) : fileA;
    try {
      const planA = resolveFilm(fileA, { switches: switchesA });
      const planB = resolveFilm(fileB, { switches: switchesB });
      const diff = diffPlans(planA, planB);
      console.log(asJson ? JSON.stringify(diff, null, 2) : formatPlanDiff(diff));
    } finally {
      fileA.close();
      if (fileB !== fileA) fileB.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // audio
  // -------------------------------------------------------------------------
  if (cmd === "audio") {
    const parsed = parseSwitchOverrides(rest);
    const filePath = requireFilePath(
      parsed.positional[0],
      "cutfile audio <file.cut> <out.wav|out.m4a> [--normalize] [--set sw=opt ...]"
    );
    const outPathRaw = parsed.positional[1];
    if (!outPathRaw) {
      throw new Error("Missing output audio path (.wav or .m4a)");
    }
    const outPath = pathResolve(process.cwd(), outPathRaw);
    mkdirSync(dirname(outPath), { recursive: true });

    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      const plan = resolveFilm(file, parsed.overrides);
      const res = compileAudioInRam(file, plan, {
        outputPath: outPath,
        normalizeLufs: parsed.normalizeLufs,
      });
      const lufsTag = Number.isFinite(res.measuredLufs) ? ` | ${res.measuredLufs.toFixed(1)} LUFS` : "";
      console.log(
        `[Cutfile Audio] ${outPath} | ${res.durationSeconds.toFixed(3)}s | ${res.sampleRate}Hz ${res.channels}ch${lufsTag} | RAM compile: ${res.ramCompileMs.toFixed(2)}ms`
      );
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // render
  // -------------------------------------------------------------------------
  if (cmd === "render") {
    const parsed = parseSwitchOverrides(rest);
    const filePath = requireFilePath(
      parsed.positional[0],
      "cutfile render <file.cut> <out.mp4> [--profile proxy|master] [--normalize] [--set sw=opt ...]"
    );
    const outPathRaw = parsed.positional[1];
    if (!outPathRaw) {
      throw new Error("Missing output video path (.mp4)");
    }
    const outPath = pathResolve(process.cwd(), outPathRaw);
    mkdirSync(dirname(outPath), { recursive: true });

    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      const plan = resolveFilm(file, parsed.overrides);
      const videoOpts: VideoCompileOptions = {
        outputPath: outPath,
        profile: parsed.profile,
        ...(parsed.normalizeLufs ? { normalizeLufs: true } : {}),
      };
      const res = await compileVideo(file, plan, videoOpts);
      for (const w of res.warnings) console.error(`[Cutfile Warning] ${w}`);
      console.log(
        `[Cutfile Video] ${res.outputPath} | ${res.width}x${res.height} @ ${res.fps[0]}/${res.fps[1]}fps | ${res.durationSeconds.toFixed(3)}s | code overlays: ${res.renderedCodeOverlays} (${res.codeRendererUsed}) | audio RAM: ${res.audioRamMs.toFixed(2)}ms | total: ${res.totalCompileMs.toFixed(0)}ms`
      );
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // export
  // -------------------------------------------------------------------------
  if (cmd === "export") {
    let format: string | undefined;
    const switches: Record<string, string> = {};
    const pos: string[] = [];

    for (let i = 0; i < rest.length; i++) {
      const nextIdx = consumeSwitchFlag(rest, i, switches);
      if (nextIdx >= 0) {
        i = nextIdx;
        continue;
      }
      const a = rest[i];
      if (a === "--format") {
        if (!rest[i + 1]) throw new Error("Missing value for --format (expected otio|fcpxml|srt)");
        format = rest[++i].toLowerCase();
      } else if (a.startsWith("--format=")) {
        format = a.slice("--format=".length).toLowerCase();
      } else if (a === "-") {
        pos.push(a);
      } else if (a.startsWith("-")) {
        throw new Error(
          `Unknown flag '${a}'. Usage: cutfile export <file.cut> <out-file|-> [--format otio|fcpxml|srt] [--set sw=opt ...]`
        );
      } else {
        pos.push(a);
      }
    }

    const filePath = requireFilePath(
      pos[0],
      "cutfile export <file.cut> <out-file|-> [--format otio|fcpxml|srt] [--set sw=opt ...]"
    );
    const outFileRaw = pos[1];
    if (!outFileRaw) {
      throw new Error("Missing output path (or '-' for stdout)");
    }

    if (!format && outFileRaw !== "-") {
      const ext = extname(outFileRaw).toLowerCase();
      if (ext === ".otio") format = "otio";
      else if (ext === ".fcpxml" || ext === ".xml") format = "fcpxml";
      else if (ext === ".srt") format = "srt";
    }
    if (!format || !["otio", "fcpxml", "srt"].includes(format)) {
      throw new Error(
        `Cannot determine export format${format ? ` ('${format}')` : ""}. Pass --format otio|fcpxml|srt or use a .otio, .fcpxml, .xml, or .srt filename.`
      );
    }

    const { exportFilm } = await import("./export.ts");
    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      const plan = resolveFilm(file, { switches });
      const output = exportFilm(file, plan, format as "otio" | "fcpxml" | "srt");
      if (outFileRaw === "-") {
        process.stdout.write(output.endsWith("\n") || output.length === 0 ? output : `${output}\n`);
      } else {
        const outPath = pathResolve(process.cwd(), outFileRaw);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, output, "utf8");
        console.log(
          `[Cutfile Export] ${format.toUpperCase()} -> ${outPath} (${plan.segments.length} segments, ${plan.overlays.length} overlays, ${formatByteSize(Buffer.byteLength(output, "utf8"))})`
        );
      }
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // doctor
  // -------------------------------------------------------------------------
  if (cmd === "doctor") {
    let verifyHashes = false;
    let asJson = false;
    const switches: Record<string, string> = {};
    const pos: string[] = [];

    for (let i = 0; i < rest.length; i++) {
      const nextIdx = consumeSwitchFlag(rest, i, switches);
      if (nextIdx >= 0) {
        i = nextIdx;
        continue;
      }
      const a = rest[i];
      if (a === "--verify-hashes") {
        verifyHashes = true;
      } else if (a === "--json") {
        asJson = true;
      } else if (a.startsWith("-")) {
        throw new Error(
          `Unknown flag '${a}'. Usage: cutfile doctor <file.cut> [--verify-hashes] [--json] [--set sw=opt ...]`
        );
      } else {
        pos.push(a);
      }
    }

    const filePath = requireFilePath(
      pos[0],
      "cutfile doctor <file.cut> [--verify-hashes] [--json] [--set sw=opt ...]"
    );

    const { diagnoseCutfile, formatDoctorReport } = await import("./doctor.ts");
    const file = Cutfile.open(filePath, { readOnly: true });
    let report;
    try {
      const overridesObj: ResolveOverrides = { switches };
      report = diagnoseCutfile(file, {
        verifyHashes,
        overrides: overridesObj,
        resolveOptions: overridesObj,
      } as never);
    } finally {
      file.close();
    }
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  // -------------------------------------------------------------------------
  // gc
  // -------------------------------------------------------------------------
  if (cmd === "gc") {
    let keepRevisions: number | undefined;
    let includeRevisionBlobs = true;
    let vacuum = true;
    let dryRun = false;
    let asJson = false;
    const pos: string[] = [];

    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--keep-revisions") {
        const raw = rest[++i];
        const n = Number.parseInt(raw, 10);
        if (raw === undefined || !Number.isInteger(n) || n < 0 || String(n) !== raw.trim()) {
          throw new Error(`Invalid --keep-revisions value '${raw ?? ""}' (expected non-negative integer)`);
        }
        keepRevisions = n;
      } else if (a.startsWith("--keep-revisions=")) {
        const raw = a.slice("--keep-revisions=".length);
        const n = Number.parseInt(raw, 10);
        if (!Number.isInteger(n) || n < 0 || String(n) !== raw.trim()) {
          throw new Error(`Invalid --keep-revisions value '${raw}' (expected non-negative integer)`);
        }
        keepRevisions = n;
      } else if (a === "--no-revision-blobs") {
        includeRevisionBlobs = false;
      } else if (a === "--no-vacuum") {
        vacuum = false;
      } else if (a === "--dry-run") {
        dryRun = true;
      } else if (a === "--json") {
        asJson = true;
      } else if (a.startsWith("-")) {
        throw new Error(
          `Unknown flag '${a}'. Usage: cutfile gc <file.cut> [--keep-revisions N] [--no-revision-blobs] [--no-vacuum] [--dry-run] [--json]`
        );
      } else {
        pos.push(a);
      }
    }

    const filePath = requireFilePath(
      pos[0],
      "cutfile gc <file.cut> [--keep-revisions N] [--no-revision-blobs] [--no-vacuum] [--dry-run] [--json]"
    );

    const { gcCutfile } = await import("./doctor.ts");
    const file = Cutfile.open(filePath, dryRun ? { readOnly: true } : {});
    try {
      const report = gcCutfile(file, {
        ...(keepRevisions !== undefined ? { keepRevisions } : {}),
        includeRevisionBlobs,
        vacuum,
        dryRun,
      });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const savedBytes = Math.max(0, report.fileBytesBefore - report.fileBytesAfter);
        console.log(
          `[Cutfile GC${dryRun ? " DRY-RUN" : ""}] blobs=${report.removedBlobs} (${formatByteSize(report.reclaimedBlobBytes)}) | revisions=${report.removedRevisions} | size=${formatByteSize(report.fileBytesBefore)} -> ${formatByteSize(report.fileBytesAfter)} (saved ${formatByteSize(savedBytes)})`
        );
      }
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // edit
  // -------------------------------------------------------------------------
  if (cmd === "edit") {
    let commitMsg: string | undefined;
    let author: string | undefined;
    let asJson = false;
    const pos: string[] = [];

    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--commit" || a === "-m") {
        if (!rest[i + 1]) throw new Error(`Missing value for ${a} (expected commit message)`);
        commitMsg = rest[++i];
      } else if (a.startsWith("--commit=")) {
        commitMsg = a.slice("--commit=".length);
      } else if (a === "--author") {
        if (!rest[i + 1]) throw new Error("Missing value for --author");
        author = rest[++i];
      } else if (a.startsWith("--author=")) {
        author = a.slice("--author=".length);
      } else if (a === "--json") {
        asJson = true;
      } else if (a === "-") {
        pos.push(a);
      } else if (a.startsWith("-")) {
        throw new Error(
          `Unknown flag '${a}'. Usage: cutfile edit <file.cut> <patch.json|-> [--commit "<msg>"] [--author <name>] [--json]`
        );
      } else {
        pos.push(a);
      }
    }

    const filePath = requireFilePath(
      pos[0],
      'cutfile edit <file.cut> <patch.json|-> [--commit "<msg>"] [--author <name>] [--json]'
    );
    const patchPathRaw = pos[1];
    if (!patchPathRaw) {
      throw new Error("Missing <patch.json|->");
    }

    let rawJson: string;
    if (patchPathRaw === "-") {
      rawJson = readFileSync(0, "utf8");
    } else {
      const patchPath = pathResolve(process.cwd(), patchPathRaw);
      if (!existsSync(patchPath)) {
        throw new Error(`Patch file not found: ${patchPath}`);
      }
      rawJson = readFileSync(patchPath, "utf8");
    }

    let patch: Record<string, unknown>;
    try {
      patch = JSON.parse(rawJson) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`Invalid JSON patch: ${err instanceof Error ? err.message : String(err)}`);
    }

    const { applyEditPatch } = await import("./author.ts");
    const file = Cutfile.open(filePath);
    try {
      const result = applyEditPatch(file, patch as never);
      if (commitMsg && commitMsg.trim().length > 0 && result.revisions.length === 0) {
        const rev = file.commitRevision(commitMsg, author ?? "agent");
        result.revision = rev;
        result.revisions.push(rev);
      }
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const revTag = result.revision
          ? ` | committed ${result.revision.id} (${result.revision.message})`
          : "";
        console.log(`[Cutfile Edit] ${filePath} | applied ${result.applied} op(s)${revTag}`);
      }
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // blender list|dump|render|attach
  // -------------------------------------------------------------------------
  if (cmd === "blender") {
    const [sub, ...bArgs] = rest;
    if (!sub || !["list", "dump", "render", "attach"].includes(sub)) {
      throw new Error("Usage: cutfile blender <list|dump|render|attach> <file.cut> ... [--set sw=opt ...]");
    }

    const switches: Record<string, string> = {};
    let profile: "proxy" | "master" = "master";
    let outPath: string | undefined;
    let asJson = false;
    let buildBlend = false;
    let hasTrust = false;
    const pos: string[] = [];

    for (let i = 0; i < bArgs.length; i++) {
      const nextIdx = consumeSwitchFlag(bArgs, i, switches);
      if (nextIdx >= 0) {
        i = nextIdx;
        continue;
      }
      const a = bArgs[i];
      if (a === "--profile") {
        if (!bArgs[i + 1]) throw new Error("Missing value for --profile (expected proxy|master)");
        profile = bArgs[++i] === "proxy" ? "proxy" : "master";
      } else if (a.startsWith("--profile=")) {
        profile = a.slice("--profile=".length) === "proxy" ? "proxy" : "master";
      } else if (a === "--out" || a === "-o") {
        if (!bArgs[i + 1]) throw new Error(`Missing value for ${a}`);
        outPath = bArgs[++i];
      } else if (a.startsWith("--out=")) {
        outPath = a.slice("--out=".length);
      } else if (a === "--json") {
        asJson = true;
      } else if (a === "--build-blend") {
        buildBlend = true;
      } else if (a === "--trust") {
        hasTrust = true;
      } else if (a.startsWith("-")) {
        throw new Error(`Unknown flag '${a}' for 'cutfile blender ${sub}'`);
      } else {
        pos.push(a);
      }
    }

    const { attachBlenderRender, exportBlenderProject, listBlenderNodes, renderBlenderNode } = await import(
      "./blender.ts"
    );

    if (sub === "list") {
      const filePath = requireFilePath(pos[0], "cutfile blender list <file.cut> [--set sw=opt ...] [--json]");
      const file = Cutfile.open(filePath, { readOnly: true });
      try {
        const plan = resolveFilm(file, { switches });
        const nodes = listBlenderNodes(file, plan);
        if (asJson) {
          console.log(JSON.stringify(nodes, null, 2));
        } else if (nodes.length === 0) {
          console.log("(no Blender 3D recipes in active plan)");
        } else {
          for (const b of nodes) {
            const loc = b.cached_uri ? ` -> ${b.cached_uri}` : "";
            console.log(
              `${b.node.id}  [${b.owner_type}:${b.owner_id}]  asset=${b.asset.id}  hash=${b.input_hash.slice(0, 8)}  status=${b.lock_status}${loc}`
            );
          }
        }
      } finally {
        file.close();
      }
      return;
    }

    if (sub === "dump") {
      const filePath = requireFilePath(
        pos[0],
        "cutfile blender dump <file.cut> <node-or-asset-id> [out-dir] [--profile proxy|master] [--build-blend --trust] [--set sw=opt ...]"
      );
      const targetId = pos[1];
      if (!targetId) {
        throw new Error("Missing <node-or-asset-id> for 'cutfile blender dump'");
      }
      const outDir = pathResolve(process.cwd(), pos[2] || `./blender_${targetId}`);
      const file = Cutfile.open(filePath, { readOnly: true });
      try {
        const plan = resolveFilm(file, { switches });
        const res = exportBlenderProject(file, plan, targetId, outDir, {
          profile,
          buildBlend,
          ...(buildBlend ? { requireTrust: true, trust: hasTrust ? true : undefined } : {}),
        });
        console.log(`[Cutfile Blender Dump] ${res.outDir}`);
        console.log(`  recipe:  ${res.recipePath}`);
        console.log(`  context: ${res.contextPath}`);
        console.log(`  runner:  ${res.runnerPath}`);
        if (res.blendPath) console.log(`  blend:   ${res.blendPath}`);
        console.log(`  run:     ${res.command}`);
      } finally {
        file.close();
      }
      return;
    }

    if (sub === "render") {
      const filePath = requireFilePath(
        pos[0],
        "cutfile blender render <file.cut> <node-id> [--out <path>] [--profile proxy|master] [--trust] [--set sw=opt ...]"
      );
      const nodeId = pos[1];
      if (!nodeId) {
        throw new Error("Missing <node-id> for 'cutfile blender render'");
      }
      const file = Cutfile.open(filePath);
      try {
        const plan = resolveFilm(file, { switches });
        const res = renderBlenderNode(file, plan, nodeId, {
          outputPath: outPath ? pathResolve(process.cwd(), outPath) : undefined,
          profile,
          requireTrust: true,
          trust: hasTrust ? true : undefined,
        });
        console.log(
          `[Cutfile Blender Render] ${res.nodeId} -> ${res.cachedUri} (${res.width}x${res.height}, ${res.frameCount}f, ${res.transparent ? "RGBA" : "RGB"}, ${(res.renderMs / 1000).toFixed(2)}s)`
        );
      } finally {
        file.close();
      }
      return;
    }

    if (sub === "attach") {
      const filePath = requireFilePath(
        pos[0],
        "cutfile blender attach <file.cut> <node-id> <rendered.mov|mp4> [--set sw=opt ...]"
      );
      const nodeId = pos[1];
      const mediaPathRaw = pos[2];
      if (!nodeId || !mediaPathRaw) {
        throw new Error("Usage: cutfile blender attach <file.cut> <node-id> <rendered.mov|mp4> [--set sw=opt ...]");
      }
      const mediaPath = pathResolve(process.cwd(), mediaPathRaw);
      const file = Cutfile.open(filePath);
      try {
        const plan = resolveFilm(file, { switches });
        const lock = attachBlenderRender(file, plan, nodeId, mediaPath);
        console.log(
          `[Cutfile Blender Attach] ${lock.node_id} -> ${lock.cached_uri} (input=${lock.input_hash.slice(0, 8)}, sha256=${lock.sha256.slice(0, 8)}, external)`
        );
      } finally {
        file.close();
      }
      return;
    }
  }

  // -------------------------------------------------------------------------
  // commit
  // -------------------------------------------------------------------------
  if (cmd === "commit") {
    let message: string | null = null;
    let author: string | undefined;
    const pos: string[] = [];

    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "-m" || a === "--message") {
        message = rest[++i] ?? "";
      } else if (a.startsWith("--message=")) {
        message = a.slice("--message=".length);
      } else if (a === "--author") {
        author = rest[++i];
      } else if (a.startsWith("--author=")) {
        author = a.slice("--author=".length);
      } else if (a.startsWith("-")) {
        throw new Error(`Unknown flag '${a}'. Usage: cutfile commit <file.cut> -m "<message>" [--author <name>]`);
      } else {
        pos.push(a);
      }
    }

    const [cutPathRaw, ...msgParts] = pos;
    const finalMessage = message !== null ? message : msgParts.join(" ").trim();
    if (!cutPathRaw || !finalMessage) {
      throw new Error('Usage: cutfile commit <file.cut> -m "<message>" [--author <name>]');
    }
    const filePath = requireFilePath(cutPathRaw, 'cutfile commit <file.cut> -m "<message>" [--author <name>]');
    const file = Cutfile.open(filePath);
    try {
      const rev = file.commitRevision(finalMessage, author);
      const authorTag = rev.author ? ` [${rev.author}]` : "";
      console.log(`[Cutfile Commit] ${rev.id}  ${rev.created_at}${authorTag}  ${rev.message}`);
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // comment
  // -------------------------------------------------------------------------
  if (cmd === "comment") {
    const usage =
      'cutfile comment <file.cut> "<text>" [--at <seconds>] [--author <name>] [--set sw=opt ...] | --resolve <comment-id>';
    const values: Record<string, string> = {};
    const others: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const match = /^--(at|author|resolve)(?:=(.*))?$/s.exec(rest[i]);
      if (!match) {
        others.push(rest[i]);
        continue;
      }
      const value = match[2] ?? rest[++i];
      if (!value) throw new Error(`Missing value for --${match[1]}. Usage: ${usage}`);
      values[match[1]] = value;
    }
    const parsed = parseSwitchOverrides(others);
    const filePath = requireFilePath(parsed.positional[0], usage);
    const text = parsed.positional.slice(1).join(" ");
    if (!text && !values.resolve) throw new Error(`Usage: ${usage}`);
    if (text && values.resolve) throw new Error("Use either comment text or --resolve, not both");
    const file = Cutfile.open(filePath);
    try {
      const rev = values.resolve
        ? resolveComment(file, values.resolve)
        : addComment(file, {
            text,
            at: values.at === undefined ? undefined : Number(values.at),
            author: values.author,
            switches: parsed.switches,
          });
      console.log(`[Cutfile Comment] ${rev.id}  ${describeRevision(rev)}`);
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // log
  // -------------------------------------------------------------------------
  if (cmd === "log") {
    let limit: number | undefined;
    let asJson = false;
    const pos: string[] = [];

    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--json") {
        asJson = true;
      } else if (a === "--limit" || a === "-n") {
        const raw = rest[++i];
        limit = Number.parseInt(raw, 10);
        if (!Number.isInteger(limit) || limit <= 0) {
          throw new Error(`Invalid --limit value '${raw ?? ""}'`);
        }
      } else if (a.startsWith("--limit=")) {
        const raw = a.slice("--limit=".length);
        limit = Number.parseInt(raw, 10);
        if (!Number.isInteger(limit) || limit <= 0) {
          throw new Error(`Invalid --limit value '${raw}'`);
        }
      } else if (a.startsWith("-")) {
        throw new Error(`Unknown flag '${a}'. Usage: cutfile log <file.cut> [--limit N] [--json]`);
      } else {
        pos.push(a);
      }
    }

    const filePath = requireFilePath(pos[0], "cutfile log <file.cut> [--limit N] [--json]");
    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      const revs = file.listRevisions(limit);
      if (asJson) {
        console.log(JSON.stringify(revs, null, 2));
      } else if (revs.length === 0) {
        console.log("(no revisions)");
      } else {
        const idW = Math.max(...revs.map((r) => String(r.id).length));
        const tsW = Math.max(...revs.map((r) => String(r.created_at ?? "").length));
        const auW = Math.max(...revs.map((r) => String(r.author || "-").length));
        for (const r of revs) {
          console.log(
            `${String(r.id).padEnd(idW)}  ${String(r.created_at ?? "").padEnd(tsW)}  ${String(r.author || "-").padEnd(auW)}  ${describeRevision(r)}`
          );
        }
      }
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // checkout
  // -------------------------------------------------------------------------
  if (cmd === "checkout") {
    const pos = rest.filter((a) => !a.startsWith("-"));
    const filePath = requireFilePath(pos[0], "cutfile checkout <file.cut> <rev-id>");
    const revId = pos[1];
    if (!revId) {
      throw new Error("Usage: cutfile checkout <file.cut> <rev-id>");
    }
    const file = Cutfile.open(filePath);
    try {
      const rev = file.checkoutRevision(revId);
      console.log(`[Cutfile Checkout] ${rev.id}  ${rev.created_at}  ${rev.message ?? ""}`);
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // undo
  // -------------------------------------------------------------------------
  if (cmd === "undo") {
    const pos = rest.filter((a) => !a.startsWith("-"));
    const filePath = requireFilePath(pos[0], "cutfile undo <file.cut>");
    const file = Cutfile.open(filePath);
    try {
      const rev = file.undoRevision();
      if (!rev) {
        console.log("[Cutfile Undo] Already at initial revision (nothing to undo).");
      } else {
        console.log(`[Cutfile Undo] ${rev.id}  ${rev.created_at}  ${rev.message ?? ""}`);
      }
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // dump
  // -------------------------------------------------------------------------
  if (cmd === "dump") {
    let outFile: string | null = null;
    const pos: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === "-o" || a === "--out") && rest[i + 1]) {
        outFile = rest[++i];
      } else if (a.startsWith("--out=")) {
        outFile = a.slice("--out=".length);
      } else if (a.startsWith("-")) {
        throw new Error(`Unknown flag '${a}'. Usage: cutfile dump <file.cut> [out.json]`);
      } else {
        pos.push(a);
      }
    }

    const filePath = requireFilePath(pos[0], "cutfile dump <file.cut> [out.json]");
    const targetOut = outFile ?? pos[1] ?? null;
    const file = Cutfile.open(filePath, { readOnly: true });
    try {
      const dump = file.dumpToJson();
      const text = `${JSON.stringify(dump, null, 2)}\n`;
      if (targetOut) {
        const outAbs = pathResolve(process.cwd(), targetOut);
        mkdirSync(dirname(outAbs), { recursive: true });
        writeFileSync(outAbs, text, "utf8");
        console.log(`[Cutfile Dump] Wrote ${outAbs} (${formatByteSize(Buffer.byteLength(text, "utf8"))})`);
      } else {
        process.stdout.write(text);
      }
    } finally {
      file.close();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // load
  // -------------------------------------------------------------------------
  if (cmd === "load") {
    let outFile: string | null = null;
    const pos: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === "-o" || a === "--out") && rest[i + 1]) {
        outFile = rest[++i];
      } else if (a.startsWith("--out=")) {
        outFile = a.slice("--out=".length);
      } else if (a.startsWith("-")) {
        throw new Error(`Unknown flag '${a}'. Usage: cutfile load <in.json> <out.cut>`);
      } else {
        pos.push(a);
      }
    }

    const inJsonRaw = pos[0];
    const outCutRaw = outFile ?? pos[1];
    if (!inJsonRaw || !outCutRaw) {
      throw new Error("Usage: cutfile load <in.json> <out.cut>");
    }
    const inJsonPath = pathResolve(process.cwd(), inJsonRaw);
    if (!existsSync(inJsonPath)) {
      throw new Error(`JSON dump file not found: ${inJsonPath}`);
    }
    const outCutPath = pathResolve(process.cwd(), outCutRaw);
    mkdirSync(dirname(outCutPath), { recursive: true });

    const dump = JSON.parse(readFileSync(inJsonPath, "utf8")) as CutfileDump;
    const file = Cutfile.loadFromJson(outCutPath, dump);
    try {
      const film = file.getFilm();
      const plan = resolveFilm(file);
      const nodesCount = file.listNodes().length;
      const switchesCount = file.listSwitches().length;
      const blobsCount = file.listBlobs().length;
      const revsCount = file.listRevisions(100000).length;
      console.log(
        `[Cutfile Load] Reconstructed ${outCutPath} | film=${film.id} | nodes=${nodesCount} | switches=${switchesCount} | segments=${plan.segments.length} | overlays=${plan.overlays.length} | blobs=${blobsCount} | revisions=${revsCount} | duration=${plan.duration.num}/${plan.duration.den}s`
      );
    } finally {
      file.close();
    }
    return;
  }

  throw new Error(`Unknown command '${cmd}'. Run 'cutfile --help' for usage.`);
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return pathResolve(fileURLToPath(import.meta.url)) === pathResolve(process.argv[1]);
  }
}

if (isMainModule()) {
  try {
    await runCli(process.argv.slice(2));
  } catch (err) {
    console.error(`[Cutfile CLI Error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
