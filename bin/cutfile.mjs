#!/usr/bin/env node
/**
 * Cutfile (.cut) Unified Cross-Platform CLI (`cutfile`)
 * Works on macOS, Windows, and Linux with zero npm dependencies (Node >= 22.13).
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve as pathResolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(realpathSync(fileURLToPath(import.meta.url)));
const ROOT = pathResolve(__dirname, "..");

/** Installed packages run the built JavaScript, because Node won't run TypeScript inside node_modules. */
function modulePath(name) {
  return ROOT.includes(`${sep}node_modules${sep}`) ? join(ROOT, "dist", `${name}.js`) : join(ROOT, "ts", `${name}.ts`);
}

function loadModule(name) {
  return import(pathToFileURL(modulePath(name)).href);
}

function parseNodeVersion(raw = process.versions.node) {
  const [major = 0, minor = 0, patch = 0] = String(raw)
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  return { major, minor, patch };
}

function needsStripTypesFlag(ver = parseNodeVersion()) {
  // Node unflagged --experimental-strip-types in 22.18.0 (22.x) and 23.6.0 (23.x).
  return (ver.major === 22 && ver.minor < 18) || (ver.major === 23 && ver.minor < 6);
}

function getNodeTsFlags(ver = parseNodeVersion()) {
  const flags = ["--no-warnings"];
  if (needsStripTypesFlag(ver)) {
    flags.push("--experimental-strip-types");
  }
  return flags;
}

function hasExecFlag(flagName) {
  if (process.execArgv.some((a) => a === flagName || a.startsWith(`${flagName}=`))) {
    return true;
  }
  const nodeOpts = process.env.NODE_OPTIONS ?? "";
  return nodeOpts.split(/\s+/).some((a) => a === flagName || a.startsWith(`${flagName}=`));
}

function ensureSupportedNode() {
  const ver = parseNodeVersion();
  if (ver.major < 22 || (ver.major === 22 && ver.minor < 13)) {
    console.error(
      `✗ Node.js >= 22.13 required (found v${process.versions.node}). Install via https://nodejs.org or 'brew install node'.`
    );
    process.exit(1);
  }
  return ver;
}

function ensureInProcessTsRuntime() {
  const ver = ensureSupportedNode();
  if (process.env.CUTFILE_REEXEC === "1") return;
  const missingFlags = [];
  if (!hasExecFlag("--no-warnings")) {
    missingFlags.push("--no-warnings");
  }
  if (needsStripTypesFlag(ver) && !hasExecFlag("--experimental-strip-types")) {
    missingFlags.push("--experimental-strip-types");
  }
  if (missingFlags.length === 0) return;

  const scriptPath = fileURLToPath(import.meta.url);
  const res = spawnSync(
    process.execPath,
    [...missingFlags, ...process.execArgv, scriptPath, ...process.argv.slice(2)],
    {
      stdio: "inherit",
      env: { ...process.env, CUTFILE_REEXEC: "1" },
    }
  );
  if (res.signal) {
    process.kill(process.pid, res.signal);
  }
  process.exit(res.status ?? 1);
}

function getPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function runNode(scriptPath, args) {
  ensureSupportedNode();
  const res = spawnSync(process.execPath, [...getNodeTsFlags(), scriptPath, ...args], {
    stdio: "inherit",
  });
  process.exit(res.status ?? 1);
}

function parseKeyValue(raw, flagName) {
  const idx = raw.indexOf("=");
  if (idx <= 0 || idx === raw.length - 1) {
    console.error(`Invalid ${flagName} value '${raw}'. Expected key=value.`);
    process.exit(1);
  }
  return [raw.slice(0, idx), raw.slice(idx + 1)];
}

function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function printHelp() {
  console.log(`Cutfile (.cut) — Computational Film Container & Runtime (Sequence + Stack + Switch)

Usage:
  cutfile setup                                 Install global CLI, Python SDK, and agent skill
  cutfile init <out.cut> <clip1> [clip2 ...]    Create a clean .cut film from one or more full local clips
  cutfile mcp                                   Start the Cutfile MCP stdio server
  cutfile tree <file.cut> [--set k=v ...]       Print ASCII Sequence/Stack/Switch timeline & overlays
  cutfile info <file.cut> [--json]              Show container stats (assets, blobs, events, locks)
  cutfile diff <a.cut> [b.cut] [--set k=v ...]  Semantic diff between two cuts or switch combinations
  cutfile resolve <file.cut> [--set k=v ...]    Emit exact rational ResolvedPlan JSON
  cutfile audio <file.cut> <out.wav|m4a> [--normalize] [--set k=v ...]  Compile <50ms in-RAM PCM radio edit
  cutfile render <file.cut> <out.mp4> [--profile proxy|master] [--normalize] [--set k=v ...]  Render MP4 with live HTML/Canvas overlays
  cutfile doctor <file.cut> [--verify-hashes] [--set k=v ...] [--json]  Audit container health, media, locks & hygiene
  cutfile gc <file.cut> [--keep-revisions N] [--no-revision-blobs] [--no-vacuum] [--dry-run] [--json]  Prune old revisions & orphaned blobs
  cutfile export <file.cut> <out-file|-> [--format otio|fcpxml|srt] [--set k=v ...]  Export OTIO, FCPXML, or SRT
  cutfile edit <file.cut> <patch.json|-> [--commit "<msg>"] [--author <name>] [--json]  Apply atomic declarative JSON edit patch
  cutfile index <file.cut> [--asset <id>] (--whisper <json>|--srt <srt>|--beats <bpm>|--shots)  Index words, captions, beats, or shot cuts
  cutfile lut <file.cut> <file.cube> [--id <assetId>] [--name <label>] [--json]  Embed a .cube 3D color LUT inside .cut
  cutfile font <file.cut> <font.woff2|ttf|otf> [--id <id>] [--family <name>] [--json]  Embed a font inside .cut for HTML overlays
  cutfile pack <in.cut> <out.cut>               Embed compact 720p media blobs for offline single-file sharing
  cutfile relink <file.cut> <search-dir> [--dry-run]  Relink moved/offline media by SHA-256 hash or filename
  cutfile blender list <file.cut> [--set k=v ...] [--json]  List embedded Blender recipes & external render lock status
  cutfile blender dump <file.cut> <id> [dir] [--build-blend --trust] Extract runnable Blender recipe (recipe.py + context.json + runner)
  cutfile blender render <file.cut> <node> [--out <path>] [--profile proxy|master] [--set k=v ...] [--trust]  Run headless Blender -> external render lock
  cutfile blender attach <file.cut> <node> <media> [--set k=v ...]  Pin an externally rendered Blender clip to a 3d node's recipe hash
  cutfile commit <file.cut> -m "<msg>" [--author <name>]  Snapshot current cut state as a revision
  cutfile comment <file.cut> "<text>" [--at <sec>] [--set k=v ...] | --resolve <id>  Leave feedback pinned to this exact version
  cutfile log <file.cut> [--limit N] [--json]   Show compact revision history
  cutfile checkout <file.cut> <rev-id>          Restore cut state to a specific revision
  cutfile undo <file.cut>                       Restore cut state to the parent revision
  cutfile dump <file.cut> [out.json]            Export lossless canonical JSON snapshot
  cutfile load <in.json> <out.cut>              Reconstruct .cut file from JSON snapshot
  cutfile test [--ai]                           Run conformance (100k events) + SDK verification suites (or AI harness with --ai)
  cutfile --version                             Print Cutfile CLI & container schema version
`);
}

function parseProbeRational(raw, fallbackNum = 24000, fallbackDen = 1001) {
  if (!raw || raw === "0/0") return { num: fallbackNum, den: fallbackDen };
  const parts = String(raw).split("/");
  const num = Number.parseInt(parts[0] ?? "", 10);
  const den = Number.parseInt(parts[1] ?? "1", 10);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) {
    return { num: fallbackNum, den: fallbackDen };
  }
  return { num, den };
}

function probeMediaClip(clipPath) {
  const probeRaw = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels",
      "-of",
      "json",
      clipPath,
    ],
    { encoding: "utf8" }
  );
  const probe = JSON.parse(probeRaw);
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const vStream = streams.find((s) => s.codec_type === "video");
  const aStream = streams.find((s) => s.codec_type === "audio");
  const durationSec = Number.parseFloat(probe.format?.duration || "0");
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`Could not determine duration for media file: ${clipPath}`);
  }
  const hasVideo = Boolean(vStream);
  const hasAudio = Boolean(aStream);
  if (!hasVideo && !hasAudio) {
    throw new Error(`No video or audio streams found in: ${clipPath}`);
  }
  const kind = hasVideo && hasAudio ? "av" : hasVideo ? "video" : "audio";
  const width = hasVideo ? Number.parseInt(vStream.width, 10) || 1920 : 1920;
  const height = hasVideo ? Number.parseInt(vStream.height, 10) || 1080 : 1080;
  const fps = hasVideo
    ? parseProbeRational(
        vStream.avg_frame_rate && vStream.avg_frame_rate !== "0/0" ? vStream.avg_frame_rate : vStream.r_frame_rate
      )
    : { num: 24000, den: 1001 };
  const sampleRate = hasAudio ? Number.parseInt(aStream.sample_rate, 10) || 48000 : 48000;
  const channels = hasAudio ? Number.parseInt(aStream.channels, 10) || 2 : 2;
  return { kind, hasVideo, hasAudio, durationSec, width, height, fps, sampleRate, channels };
}

async function initFromVideo(outPathRaw, clipPathsRaw) {
  if (!outPathRaw || !Array.isArray(clipPathsRaw) || clipPathsRaw.length === 0) {
    console.error("Usage: cutfile init <out.cut> <clip1.mp4|mov> [clip2 ...]");
    process.exit(1);
  }
  const outPath = pathResolve(process.cwd(), outPathRaw);
  const clipPaths = clipPathsRaw.map((p) => pathResolve(process.cwd(), p));
  for (const clipPath of clipPaths) {
    if (!existsSync(clipPath)) {
      console.error(`Media file not found: ${clipPath}`);
      process.exit(1);
    }
  }

  const probed = clipPaths.map((clipPath) => ({
    path: clipPath,
    info: probeMediaClip(clipPath),
  }));

  const primaryVideo = probed.find((p) => p.info.hasVideo)?.info ?? probed[0].info;

  const { Cutfile } = await loadModule("store");
  const { RationalTime } = await loadModule("rational");
  const { addBeat } = await loadModule("author");

  rmSync(outPath, { force: true });
  const title = basename(outPath, extname(outPath)) || basename(clipPaths[0], extname(clipPaths[0]));
  const filmId = title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "film";

  const cutfile = Cutfile.create(outPath, {
    id: filmId,
    root_node_id: "seq_main",
    width: primaryVideo.width,
    height: primaryVideo.height,
    fps: primaryVideo.fps,
    color_space: "rec709",
    sample_rate: 48000,
    channels: 2,
    target_lufs: -14.0,
    meta: { title },
  });

  try {
    let totalSec = 0;
    for (let i = 0; i < probed.length; i++) {
      const { path: clipPath, info } = probed[i];
      const idx = String(i + 1).padStart(2, "0");
      const assetId = probed.length === 1 ? "SRC_VIDEO" : `SRC_${idx}`;
      const beatId = `clip_${idx}`;
      const durRat = RationalTime.fromSeconds(info.durationSec, 1000);
      totalSec += info.durationSec;

      cutfile.putAsset({
        id: assetId,
        kind: info.kind,
        uri: clipPath,
        proxy_uri: null,
        width: info.hasVideo ? info.width : null,
        height: info.hasVideo ? info.height : null,
        fps: info.hasVideo ? info.fps : null,
        color_space: info.hasVideo ? "rec709" : null,
        sample_rate: info.hasAudio ? info.sampleRate : null,
        channels: info.hasAudio ? info.channels : null,
        duration: durRat,
        meta: { original_file: basename(clipPath) },
      });

      addBeat(cutfile, {
        id: beatId,
        parentId: "seq_main",
        assetId,
        in: new RationalTime(0, 1),
        out: durRat,
        meta: { label: basename(clipPath) },
      });
    }

    const clipSummary =
      probed.length === 1
        ? `${basename(clipPaths[0])} (${primaryVideo.width}x${primaryVideo.height}, ${totalSec.toFixed(2)}s)`
        : `${probed.length} clips (${primaryVideo.width}x${primaryVideo.height}, ${totalSec.toFixed(2)}s total)`;
    console.log(`[Cutfile] Created ${outPath} from ${clipSummary}`);
    console.log(`Run: cutfile tree ${outPathRaw}`);
  } finally {
    cutfile.close();
  }
}

function detectBrowserForRender() {
  const envChrome = process.env.CUTFILE_CHROMIUM_BIN || process.env.CHROME_PATH;
  if (envChrome && existsSync(envChrome)) return envChrome;

  if (process.platform === "darwin") {
    const macCandidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
    for (const c of macCandidates) {
      if (existsSync(c)) return c;
    }
  } else if (process.platform === "win32") {
    const winCandidates = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    ];
    for (const c of winCandidates) {
      if (existsSync(c)) return c;
    }
  } else {
    for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser"]) {
      const check = spawnSync("which", [bin], { encoding: "utf8", stdio: "pipe" });
      if (check.status === 0 && check.stdout.trim()) return check.stdout.trim();
    }
  }
  return null;
}

function isCommandOnPath(cmdName) {
  const lookup = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(lookup, [cmdName], { stdio: "pipe" });
  return res.status === 0;
}

function platformInstallHint(pkg) {
  if (process.platform === "darwin") return `brew install ${pkg}`;
  if (process.platform === "win32") return pkg === "ffmpeg" ? "winget install Gyan.FFmpeg" : `winget install ${pkg}`;
  return `sudo apt install ${pkg}`;
}

function runSetup(args) {
  const skipCli = args.includes("--no-cli");
  const skipSkills = args.includes("--no-skills");
  const skipPython = args.includes("--no-python");
  const allAgents = args.includes("--all-agents");
  const copySkillsFlag = args.includes("--copy-skills");

  const home = process.env.HOME || homedir();
  const ver = ensureSupportedNode();

  const isEphemeralNpx =
    ROOT.includes(`${sep}_npx${sep}`) ||
    ROOT.includes(`${sep}npm-cache${sep}_npx${sep}`) ||
    ROOT.includes("/_npx/");
  const isNpmInstalled = !isEphemeralNpx && ROOT.includes(`${sep}node_modules${sep}`);
  const copySkills = copySkillsFlag || isEphemeralNpx;

  console.log(`\nCutfile (v${getPackageVersion()}) — Setup\n`);

  const tsNote = needsStripTypesFlag(ver)
    ? "node:sqlite + auto --experimental-strip-types"
    : "node:sqlite + native TypeScript ready";
  console.log(`✓ Node.js v${process.versions.node} (${tsNote})`);

  // Check FFmpeg & ffprobe
  const ff = spawnSync("ffmpeg", ["-version"], { encoding: "utf8", stdio: "pipe" });
  const fp = spawnSync("ffprobe", ["-version"], { stdio: "pipe" });
  if (ff.status === 0 && fp.status === 0) {
    const firstLine = (ff.stdout || "").split("\n")[0]?.trim() || "FFmpeg";
    const versionMatch = firstLine.match(/ffmpeg version\s+(\S+)/i);
    console.log(`✓ FFmpeg & ffprobe found${versionMatch ? ` (${versionMatch[1]})` : ""}`);
  } else {
    console.log(`⚠ FFmpeg not found — install it for video/audio rendering (${platformInstallHint("ffmpeg")})`);
  }

  // Optional Chrome/Chromium check (for HTML/Canvas overlays in `cutfile render`)
  const chromeBin = detectBrowserForRender();
  if (chromeBin) {
    console.log(`✓ Headless browser ready (${basename(chromeBin)})`);
  } else {
    console.log("ℹ Chrome/Chromium not detected (optional — needed to render live HTML/Canvas overlays to MP4)");
  }

  // 1. Install global `cutfile` CLI
  if (!skipCli) {
    if (isEphemeralNpx) {
      console.log("ℹ Running via ephemeral npx — for a permanent global 'cutfile' command, run: npm install -g @cutfile/cli");
    } else if (isNpmInstalled) {
      console.log("✓ Global CLI ready ('cutfile' installed via npm)");
    } else {
      const linkRes = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["link"], {
        cwd: ROOT,
        stdio: "pipe",
      });
      if (linkRes.status === 0) {
        console.log("✓ Global CLI installed ('cutfile' via npm link)");
      } else if (process.platform !== "win32") {
        try {
          const localBin = join(home, ".local", "bin");
          mkdirSync(localBin, { recursive: true });
          const target = join(localBin, "cutfile");
          const cliBin = join(ROOT, "bin", "cutfile.mjs");
          try {
            if (lstatSync(target).isSymbolicLink()) unlinkSync(target);
          } catch {
            // not present
          }
          if (!existsSync(target)) {
            symlinkSync(cliBin, target);
          }
          if (isCommandOnPath("cutfile")) {
            console.log(`✓ Global CLI linked at ${target}`);
          } else {
            console.log(`✓ Global CLI linked at ${target}`);
            console.log(`  ℹ Add to PATH: export PATH="$HOME/.local/bin:$PATH"`);
          }
        } catch (err) {
          console.log(`⚠ Could not link global 'cutfile' CLI automatically: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        console.log("⚠ Could not run 'npm link' automatically. Run 'npm link' inside the cutfile folder.");
      }
    }
  }

  // 2. Link or install Python 3 SDK into user site-packages (zero pip deps)
  const pySrcFile = join(ROOT, "python", "cutfile.py");
  if (!skipPython && existsSync(pySrcFile)) {
    const pyBin = process.platform === "win32" ? "python" : "python3";
    const pyCheck = spawnSync(pyBin, ["-c", "import site; print(site.getusersitepackages())"], {
      encoding: "utf8",
      stdio: "pipe",
    });
    if (pyCheck.status === 0 && pyCheck.stdout.trim()) {
      try {
        const userSite = pyCheck.stdout.trim();
        mkdirSync(userSite, { recursive: true });
        if (isEphemeralNpx) {
          const destPy = join(userSite, "cutfile.py");
          copyFileSync(pySrcFile, destPy);
          console.log(`✓ Python 3 SDK installed ('import cutfile' -> ${destPy})`);
        } else {
          const pthPath = join(userSite, "cutfile.pth");
          writeFileSync(pthPath, `${join(ROOT, "python")}\n`, "utf8");
          console.log(`✓ Python 3 SDK linked ('import cutfile' via ${pthPath})`);
        }
      } catch (err) {
        console.log(`⚠ Could not install Python SDK: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      console.log("ℹ Python 3 not found (optional — skipped Python SDK)");
    }
  }

  // 3. Link (or copy when running via npx) built-in agent skill (`skills/cutfile`) into detected AI harnesses
  const skillSrc = join(ROOT, "skills", "cutfile");
  if (!skipSkills && existsSync(skillSrc)) {
    const targets = [
      { name: "Claude Code", detect: join(home, ".claude"), dest: join(home, ".claude", "skills", "cutfile") },
      { name: "Codex", detect: join(home, ".codex"), dest: join(home, ".codex", "skills", "cutfile") },
      { name: "Cursor", detect: join(home, ".cursor"), dest: join(home, ".cursor", "skills", "cutfile") },
      {
        name: "Gemini",
        detect: join(home, ".gemini"),
        dest: existsSync(join(home, ".gemini", "config"))
          ? join(home, ".gemini", "config", "skills", "cutfile")
          : join(home, ".gemini", "skills", "cutfile"),
      },
      { name: "Agents (.agents)", detect: join(home, ".agents"), dest: join(home, ".agents", "skills", "cutfile") },
    ];

    const linked = [];
    const skippedExisting = [];

    const activeTargets = targets.filter((t) => allAgents || existsSync(t.detect));
    // Always install ~/.agents/skills/cutfile as a universal fallback if no specific agent folder exists yet
    if (activeTargets.length === 0) {
      activeTargets.push(targets[0], targets[4]);
    }

    for (const t of activeTargets) {
      try {
        mkdirSync(dirname(t.dest), { recursive: true });
        let needInstall = true;
        try {
          const st = lstatSync(t.dest);
          if (st.isSymbolicLink()) {
            const cur = readlinkSync(t.dest);
            if (!copySkills && pathResolve(dirname(t.dest), cur) === pathResolve(skillSrc)) {
              needInstall = false;
              linked.push(`${t.name} (already linked)`);
            } else {
              unlinkSync(t.dest);
            }
          } else if (copySkills && existsSync(join(t.dest, ".cutfile-managed"))) {
            rmSync(t.dest, { recursive: true, force: true });
          } else {
            // Do not overwrite a real user-maintained directory
            needInstall = false;
            skippedExisting.push(t.name);
          }
        } catch {
          // dest does not exist yet
        }
        if (needInstall) {
          if (copySkills) {
            cpSync(skillSrc, t.dest, { recursive: true });
            writeFileSync(join(t.dest, ".cutfile-managed"), `v${getPackageVersion()}\n`, "utf8");
            linked.push(`${t.name} (copied)`);
          } else {
            symlinkSync(skillSrc, t.dest, process.platform === "win32" ? "junction" : "dir");
            linked.push(t.name);
          }
        }
      } catch (err) {
        console.log(`⚠ Could not install skill for ${t.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (linked.length > 0) {
      console.log(`✓ Agent skill ready: ${linked.join(", ")}`);
    }
    if (skippedExisting.length > 0) {
      console.log(`ℹ Kept existing non-symlink skill folder: ${skippedExisting.join(", ")}`);
    }
  }

  const cliInvoke = isEphemeralNpx ? "npx @cutfile/cli" : "cutfile";
  console.log("\nAll set! Next steps:");
  console.log(`  ${cliInvoke} init myfilm.cut /path/to/video.mp4  # turn any video into a .cut file`);
  console.log(`  ${cliInvoke} tree myfilm.cut                     # inspect the film tree and switches`);
  console.log("Or ask your coding agent to edit a video — Cutfile is now wired in.\n");
}

const [, , cmd, ...rest] = process.argv;

if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
  printHelp();
  process.exit(0);
}

if (cmd === "version" || cmd === "-v" || cmd === "--version") {
  console.log(`cutfile ${getPackageVersion()} (cutfile/v1 · Node v${process.versions.node})`);
  process.exit(0);
}

const IN_PROCESS_TS_COMMANDS = new Set([
  "init",
  "index",
  "lut",
  "font",
  "doctor",
  "gc",
  "export",
  "edit",
  "pack",
  "relink",
  "blender",
  "commit",
  "log",
  "checkout",
  "undo",
]);
if (IN_PROCESS_TS_COMMANDS.has(cmd)) {
  ensureInProcessTsRuntime();
}

if (cmd === "setup") {
  runSetup(rest);
  process.exit(0);
} else if (cmd === "init") {
  await initFromVideo(rest[0], rest.slice(1));
} else if (cmd === "mcp") {
  runNode(modulePath("mcp"), rest);
} else if (["resolve", "audio", "render", "comment"].includes(cmd)) {
  runNode(modulePath("cli"), [cmd, ...rest]);
} else if (["tree", "info", "diff", "dump", "load"].includes(cmd)) {
  runNode(modulePath("inspect"), [cmd, ...rest]);
} else if (cmd === "index") {
  let assetId = undefined;
  let whisperPath = undefined;
  let srtPath = undefined;
  let bpm = undefined;
  let durationSec = undefined;
  let startOffsetSec = 0;
  let beatsPerBar = 4;
  let detectShots = false;
  let threshold = 0.3;
  let prefix = undefined;
  let asJson = false;
  const pos = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--asset" && rest[i + 1]) assetId = rest[++i];
    else if (a.startsWith("--asset=")) assetId = a.slice("--asset=".length);
    else if (a === "--whisper" && rest[i + 1]) whisperPath = rest[++i];
    else if (a.startsWith("--whisper=")) whisperPath = a.slice("--whisper=".length);
    else if (a === "--srt" && rest[i + 1]) srtPath = rest[++i];
    else if (a.startsWith("--srt=")) srtPath = a.slice("--srt=".length);
    else if (a === "--beats" && rest[i + 1]) bpm = Number.parseFloat(rest[++i]);
    else if (a.startsWith("--beats=")) bpm = Number.parseFloat(a.slice("--beats=".length));
    else if (a === "--duration" && rest[i + 1]) durationSec = Number.parseFloat(rest[++i]);
    else if (a.startsWith("--duration=")) durationSec = Number.parseFloat(a.slice("--duration=".length));
    else if (a === "--offset" && rest[i + 1]) startOffsetSec = Number.parseFloat(rest[++i]);
    else if (a.startsWith("--offset=")) startOffsetSec = Number.parseFloat(a.slice("--offset=".length));
    else if (a === "--beats-per-bar" && rest[i + 1]) beatsPerBar = Number.parseInt(rest[++i], 10);
    else if (a.startsWith("--beats-per-bar=")) beatsPerBar = Number.parseInt(a.slice("--beats-per-bar=".length), 10);
    else if (a === "--shots") detectShots = true;
    else if (a === "--threshold" && rest[i + 1]) threshold = Number.parseFloat(rest[++i]);
    else if (a.startsWith("--threshold=")) threshold = Number.parseFloat(a.slice("--threshold=".length));
    else if (a === "--prefix" && rest[i + 1]) prefix = rest[++i];
    else if (a.startsWith("--prefix=")) prefix = a.slice("--prefix=".length);
    else if (a === "--json") asJson = true;
    else if (a.startsWith("-")) {
      console.error(`Unknown flag '${a}'. Usage: cutfile index <file.cut> [--asset <id>] (--whisper <json>|--srt <srt>|--beats <bpm>|--shots) [--json]`);
      process.exit(1);
    } else {
      pos.push(a);
    }
  }

  const [cutPathRaw] = pos;
  if (!cutPathRaw || (!whisperPath && !srtPath && bpm === undefined && !detectShots)) {
    console.error("Usage: cutfile index <file.cut> [--asset <id>] (--whisper <json> | --srt <srt> | --beats <bpm> | --shots) [--json]");
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }

  const { Cutfile } = await loadModule("store");
  const { importWhisperWords, importSrtSubtitles, generateBeatGrid, detectSceneCuts } = await loadModule("events");
  const cf = Cutfile.open(cutPath);
  try {
    const assets = cf.listAssets();
    const targetAsset = assetId
      ? assets.find((a) => a.id === assetId)
      : assets.find((a) => a.kind === "av" || a.kind === "video" || a.kind === "audio");
    if (!targetAsset) {
      throw new Error(assetId ? `Asset not found: '${assetId}'` : "No media asset found in .cut file (pass --asset <id>)");
    }

    const counts = {};
    if (whisperPath) {
      const abs = pathResolve(process.cwd(), whisperPath);
      if (!existsSync(abs)) throw new Error(`Whisper JSON file not found: ${abs}`);
      const json = JSON.parse(readFileSync(abs, "utf8"));
      counts.words = importWhisperWords(cf, targetAsset.id, json, prefix ? { prefix } : {});
    }
    if (srtPath) {
      const abs = pathResolve(process.cwd(), srtPath);
      if (!existsSync(abs)) throw new Error(`SRT file not found: ${abs}`);
      const srtText = readFileSync(abs, "utf8");
      counts.captions = importSrtSubtitles(cf, targetAsset.id, srtText, prefix ? { prefix } : {});
    }
    if (bpm !== undefined) {
      if (!Number.isFinite(bpm) || bpm <= 0) throw new Error(`Invalid --beats BPM: ${bpm}`);
      const dur =
        durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0
          ? durationSec
          : targetAsset.duration
            ? targetAsset.duration.num / targetAsset.duration.den
            : 0;
      if (!Number.isFinite(dur) || dur <= 0) {
        throw new Error("Could not determine asset duration for beat grid — pass --duration <seconds>");
      }
      counts.beats = generateBeatGrid(cf, targetAsset.id, {
        bpm,
        durationSec: dur,
        startOffsetSec: Number.isFinite(startOffsetSec) ? startOffsetSec : 0,
        beatsPerBar: Number.isInteger(beatsPerBar) && beatsPerBar > 0 ? beatsPerBar : 4,
        ...(prefix ? { prefix } : {}),
      });
    }
    if (detectShots) {
      if (!targetAsset.uri) throw new Error(`Asset '${targetAsset.id}' has no external video URI for scene detection`);
      const mediaPath = pathResolve(dirname(cutPath), targetAsset.uri);
      if (!existsSync(mediaPath)) throw new Error(`Media file not found on disk: ${mediaPath}`);
      counts.shots = detectSceneCuts(cf, targetAsset.id, mediaPath, {
        threshold: Number.isFinite(threshold) ? threshold : 0.3,
        ...(prefix ? { prefix } : {}),
      });
    }

    const total = Object.values(counts).reduce((acc, n) => acc + n, 0);
    if (asJson) {
      console.log(JSON.stringify({ ok: true, file: cutPath, assetId: targetAsset.id, imported: counts, total }, null, 2));
    } else {
      const parts = Object.entries(counts).map(([k, v]) => `${v} ${k}`);
      console.log(`[Cutfile Index] ${targetAsset.id}: imported ${parts.join(", ")} (${total} event(s))`);
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  } finally {
    cf.close();
  }
} else if (cmd === "lut") {
  let id = undefined;
  let name = undefined;
  let asJson = false;
  const pos = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--id" && rest[i + 1]) id = rest[++i];
    else if (a.startsWith("--id=")) id = a.slice("--id=".length);
    else if (a === "--name" && rest[i + 1]) name = rest[++i];
    else if (a.startsWith("--name=")) name = a.slice("--name=".length);
    else if (a === "--json") asJson = true;
    else if (a.startsWith("-")) {
      console.error(`Unknown flag '${a}'. Usage: cutfile lut <file.cut> <file.cube> [--id <assetId>] [--name <label>] [--json]`);
      process.exit(1);
    } else {
      pos.push(a);
    }
  }
  const [cutPathRaw, cubePathRaw] = pos;
  if (!cutPathRaw || !cubePathRaw) {
    console.error("Usage: cutfile lut <file.cut> <file.cube> [--id <assetId>] [--name <label>] [--json]");
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  const cubePath = pathResolve(process.cwd(), cubePathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }
  if (!existsSync(cubePath)) {
    console.error(`LUT file not found: ${cubePath}`);
    process.exit(1);
  }
  const stem = basename(cubePath, extname(cubePath));
  const lutId = id || `LUT_${stem.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "GRADE"}`;
  const lutName = name || stem;

  const { Cutfile } = await loadModule("store");
  const { embedLut } = await loadModule("lut");
  const cf = Cutfile.open(cutPath);
  try {
    const embedded = embedLut(cf, { id: lutId, name: lutName, path: cubePath });
    if (asJson) {
      console.log(JSON.stringify(embedded, null, 2));
    } else {
      console.log(
        `[Cutfile LUT] Embedded ${embedded.id} (${embedded.name}, ${embedded.size}x${embedded.size}x${embedded.size}, ${formatByteSize(embedded.byte_length)})`
      );
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  } finally {
    cf.close();
  }
} else if (cmd === "font") {
  let id = undefined;
  let family = undefined;
  let weight = "400";
  let style = "normal";
  let asJson = false;
  const pos = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--id" && rest[i + 1]) id = rest[++i];
    else if (a.startsWith("--id=")) id = a.slice("--id=".length);
    else if (a === "--family" && rest[i + 1]) family = rest[++i];
    else if (a.startsWith("--family=")) family = a.slice("--family=".length);
    else if (a === "--weight" && rest[i + 1]) weight = rest[++i];
    else if (a.startsWith("--weight=")) weight = a.slice("--weight=".length);
    else if (a === "--style" && rest[i + 1]) style = rest[++i];
    else if (a.startsWith("--style=")) style = a.slice("--style=".length);
    else if (a === "--json") asJson = true;
    else if (a.startsWith("-")) {
      console.error(`Unknown flag '${a}'. Usage: cutfile font <file.cut> <font.woff2|ttf|otf> [--id <id>] [--family <name>] [--weight <400>] [--style <normal>] [--json]`);
      process.exit(1);
    } else {
      pos.push(a);
    }
  }
  const [cutPathRaw, fontPathRaw] = pos;
  if (!cutPathRaw || !fontPathRaw) {
    console.error("Usage: cutfile font <file.cut> <font.woff2|ttf|otf> [--id <id>] [--family <name>] [--weight <400>] [--style <normal>] [--json]");
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  const fontPath = pathResolve(process.cwd(), fontPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }
  if (!existsSync(fontPath)) {
    console.error(`Font file not found: ${fontPath}`);
    process.exit(1);
  }
  const stem = basename(fontPath, extname(fontPath));
  const fontId = id || `FONT_${stem.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "CUSTOM"}`;
  const fontFamily = family || stem;

  const { Cutfile } = await loadModule("store");
  const { embedFont } = await loadModule("fonts");
  const cf = Cutfile.open(cutPath);
  try {
    const embedded = embedFont(cf, { id: fontId, family: fontFamily, weight, style, path: fontPath });
    if (asJson) {
      console.log(JSON.stringify(embedded, null, 2));
    } else {
      console.log(
        `[Cutfile Font] Embedded ${embedded.id} (${embedded.family} ${embedded.weight} ${embedded.style}, ${embedded.format}, ${formatByteSize(embedded.byte_length ?? 0)})`
      );
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  } finally {
    cf.close();
  }
} else if (cmd === "doctor") {
  let verifyHashes = false;
  let asJson = false;
  const switches = {};
  const pos = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--verify-hashes") {
      verifyHashes = true;
    } else if (a === "--json") {
      asJson = true;
    } else if (a === "--set" || a === "--use") {
      if (!rest[i + 1]) {
        console.error(`Missing value for ${a} (expected switch=option)`);
        process.exit(1);
      }
      const [k, v] = parseKeyValue(rest[++i], a);
      switches[k] = v;
    } else if (a.startsWith("--set=")) {
      const [k, v] = parseKeyValue(a.slice("--set=".length), "--set");
      switches[k] = v;
    } else if (a.startsWith("--use=")) {
      const [k, v] = parseKeyValue(a.slice("--use=".length), "--use");
      switches[k] = v;
    } else if (a.startsWith("-")) {
      console.error(`Unknown flag '${a}'. Usage: cutfile doctor <file.cut> [--verify-hashes] [--set switch=option ...] [--json]`);
      process.exit(1);
    } else {
      pos.push(a);
    }
  }

  const [cutPathRaw] = pos;
  if (!cutPathRaw) {
    console.error("Usage: cutfile doctor <file.cut> [--verify-hashes] [--set switch=option ...] [--json]");
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }

  const { Cutfile } = await loadModule("store");
  const { diagnoseCutfile, formatDoctorReport } = await loadModule("doctor");
  const cf = Cutfile.open(cutPath, { readOnly: true });
  let report;
  try {
    report = diagnoseCutfile(cf, {
      verifyHashes,
      overrides: { switches },
    });
  } finally {
    cf.close();
  }
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report));
  }
  process.exit(report.ok ? 0 : 1);
} else if (cmd === "gc") {
  let keepRevisions = undefined;
  let includeRevisionBlobs = true;
  let vacuum = true;
  let dryRun = false;
  let asJson = false;
  const pos = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--keep-revisions") {
      const raw = rest[++i];
      const n = Number.parseInt(raw, 10);
      if (raw === undefined || !Number.isInteger(n) || n < 0 || String(n) !== raw.trim()) {
        console.error(`Invalid --keep-revisions value: '${raw ?? ""}' (expected non-negative integer)`);
        process.exit(1);
      }
      keepRevisions = n;
    } else if (a.startsWith("--keep-revisions=")) {
      const raw = a.slice("--keep-revisions=".length);
      const n = Number.parseInt(raw, 10);
      if (!Number.isInteger(n) || n < 0 || String(n) !== raw.trim()) {
        console.error(`Invalid --keep-revisions value: '${raw}' (expected non-negative integer)`);
        process.exit(1);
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
      console.error(`Unknown flag '${a}'. Usage: cutfile gc <file.cut> [--keep-revisions N] [--no-revision-blobs] [--no-vacuum] [--dry-run] [--json]`);
      process.exit(1);
    } else {
      pos.push(a);
    }
  }

  const [cutPathRaw] = pos;
  if (!cutPathRaw) {
    console.error("Usage: cutfile gc <file.cut> [--keep-revisions N] [--no-revision-blobs] [--no-vacuum] [--dry-run] [--json]");
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }

  const { Cutfile } = await loadModule("store");
  const { gcCutfile } = await loadModule("doctor");
  const cf = Cutfile.open(cutPath, dryRun ? { readOnly: true } : {});
  try {
    const report = gcCutfile(cf, {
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
    cf.close();
  }
} else if (cmd === "export") {
  let format = undefined;
  const switches = {};
  const pos = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--format") {
      if (!rest[i + 1]) {
        console.error("Missing value for --format (expected otio|fcpxml|srt)");
        process.exit(1);
      }
      format = rest[++i].toLowerCase();
    } else if (a.startsWith("--format=")) {
      format = a.slice("--format=".length).toLowerCase();
    } else if (a === "--set" || a === "--use") {
      if (!rest[i + 1]) {
        console.error(`Missing value for ${a} (expected switch=option)`);
        process.exit(1);
      }
      const [k, v] = parseKeyValue(rest[++i], a);
      switches[k] = v;
    } else if (a.startsWith("--set=")) {
      const [k, v] = parseKeyValue(a.slice("--set=".length), "--set");
      switches[k] = v;
    } else if (a.startsWith("--use=")) {
      const [k, v] = parseKeyValue(a.slice("--use=".length), "--use");
      switches[k] = v;
    } else if (a === "-") {
      pos.push(a);
    } else if (a.startsWith("-")) {
      console.error(`Unknown flag '${a}'. Usage: cutfile export <file.cut> <out-file|-> [--format otio|fcpxml|srt] [--set switch=option ...]`);
      process.exit(1);
    } else {
      pos.push(a);
    }
  }

  const [cutPathRaw, outFileRaw] = pos;
  if (!cutPathRaw || !outFileRaw) {
    console.error("Usage: cutfile export <file.cut> <out-file|-> [--format otio|fcpxml|srt] [--set switch=option ...]");
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }

  if (!format && outFileRaw !== "-") {
    const ext = extname(outFileRaw).toLowerCase();
    if (ext === ".otio") format = "otio";
    else if (ext === ".fcpxml" || ext === ".xml") format = "fcpxml";
    else if (ext === ".srt") format = "srt";
  }

  if (!format || !["otio", "fcpxml", "srt"].includes(format)) {
    console.error(
      `Cannot determine export format${format ? ` ('${format}')` : ""}. Pass --format otio|fcpxml|srt or use a .otio, .fcpxml, .xml, or .srt output filename.`
    );
    process.exit(1);
  }

  const { Cutfile } = await loadModule("store");
  const { resolveRequested: resolveFilm } = await loadModule("resolve");
  const { exportFilm } = await loadModule("export");
  const cf = Cutfile.open(cutPath, { readOnly: true });
  try {
    const plan = resolveFilm(cf, { switches });
    const output = exportFilm(cf, plan, format);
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
    cf.close();
  }
} else if (cmd === "edit") {
  let commitMsg = undefined;
  let author = undefined;
  let asJson = false;
  const pos = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--commit" || a === "-m") {
      if (!rest[i + 1]) {
        console.error(`Missing value for ${a} (expected commit message)`);
        process.exit(1);
      }
      commitMsg = rest[++i];
    } else if (a.startsWith("--commit=")) {
      commitMsg = a.slice("--commit=".length);
    } else if (a === "--author") {
      if (!rest[i + 1]) {
        console.error("Missing value for --author");
        process.exit(1);
      }
      author = rest[++i];
    } else if (a.startsWith("--author=")) {
      author = a.slice("--author=".length);
    } else if (a === "--json") {
      asJson = true;
    } else if (a === "-") {
      pos.push(a);
    } else if (a.startsWith("-")) {
      console.error(`Unknown flag '${a}'. Usage: cutfile edit <file.cut> <patch.json|-> [--commit "<msg>"] [--author <name>] [--json]`);
      process.exit(1);
    } else {
      pos.push(a);
    }
  }

  const [cutPathRaw, patchPathRaw] = pos;
  if (!cutPathRaw || !patchPathRaw) {
    console.error('Usage: cutfile edit <file.cut> <patch.json|-> [--commit "<msg>"] [--author <name>] [--json]');
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }

  let rawJson;
  if (patchPathRaw === "-") {
    rawJson = readFileSync(0, "utf8");
  } else {
    const patchPath = pathResolve(process.cwd(), patchPathRaw);
    if (!existsSync(patchPath)) {
      console.error(`Patch file not found: ${patchPath}`);
      process.exit(1);
    }
    rawJson = readFileSync(patchPath, "utf8");
  }

  let patch;
  try {
    patch = JSON.parse(rawJson);
  } catch (err) {
    console.error(`Invalid JSON patch: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const { Cutfile } = await loadModule("store");
  const { applyEditPatch } = await loadModule("author");
  const cf = Cutfile.open(cutPath);
  try {
    const result = applyEditPatch(cf, patch);
    if (commitMsg && commitMsg.trim().length > 0 && result.revisions.length === 0) {
      const rev = cf.commitRevision(commitMsg, author ?? "agent");
      result.revision = rev;
      result.revisions.push(rev);
    }
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const revTag = result.revision
        ? ` | committed ${result.revision.id} (${result.revision.message})`
        : "";
      console.log(`[Cutfile Edit] ${cutPath} | applied ${result.applied} op(s)${revTag}`);
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  } finally {
    cf.close();
  }
} else if (cmd === "pack") {
  const [inFile, outFile] = rest;
  if (!inFile || !outFile) {
    console.error("Usage: cutfile pack <in.cut> <out.cut>");
    process.exit(1);
  }
  const { packFilm } = await loadModule("pack");
  const res = packFilm(pathResolve(process.cwd(), inFile), pathResolve(process.cwd(), outFile));
  console.log(
    `[Cutfile Pack] ${res.outputPath} | ${res.packedAssets.length} media assets embedded | total size: ${(res.outputFileBytes / (1024 * 1024)).toFixed(2)} MB`
  );
} else if (cmd === "relink") {
  const dryRun = rest.includes("--dry-run");
  const pos = rest.filter((a) => !a.startsWith("-"));
  const [rxdPath, ...searchDirs] = pos;
  if (!rxdPath || searchDirs.length === 0) {
    console.error("Usage: cutfile relink <file.cut> <search-dir> [more-dirs...] [--dry-run]");
    process.exit(1);
  }
  const { relinkFilm } = await loadModule("pack");
  const res = relinkFilm(
    pathResolve(process.cwd(), rxdPath),
    searchDirs.map((d) => pathResolve(process.cwd(), d)),
    { dryRun }
  );
  console.log(
    `[Cutfile Relink${dryRun ? " DRY-RUN" : ""}] online=${res.online.length} relinked=${res.relinked.length} stillMissing=${res.stillMissing.length}`
  );
  for (const r of res.relinked) {
    console.log(`  ✓ ${r.assetId} (${r.matchBy}): ${r.newUri}`);
  }
  for (const m of res.stillMissing) {
    console.log(`  ✗ missing: ${m}`);
  }
} else if (cmd === "blender") {
  const [sub, ...bArgs] = rest;
  const parseOverridesAndPos = (args) => {
    const switches = {};
    let profile = "master";
    let outPath = undefined;
    let asJson = false;
    let buildBlend = false;
    let hasTrust = false;
    const pos = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--set" || a === "--use") {
        if (!args[i + 1]) {
          console.error(`Missing value for ${a} (expected switch=option)`);
          process.exit(1);
        }
        const [k, v] = parseKeyValue(args[++i], a);
        switches[k] = v;
      } else if (a.startsWith("--set=")) {
        const [k, v] = parseKeyValue(a.slice("--set=".length), "--set");
        switches[k] = v;
      } else if (a.startsWith("--use=")) {
        const [k, v] = parseKeyValue(a.slice("--use=".length), "--use");
        switches[k] = v;
      } else if (a === "--profile" && args[i + 1]) {
        profile = args[++i] === "proxy" ? "proxy" : "master";
      } else if (a.startsWith("--profile=")) {
        profile = a.slice("--profile=".length) === "proxy" ? "proxy" : "master";
      } else if ((a === "--out" || a === "-o") && args[i + 1]) {
        outPath = args[++i];
      } else if (a.startsWith("--out=")) {
        outPath = a.slice("--out=".length);
      } else if (a === "--json") {
        asJson = true;
      } else if (a === "--build-blend") {
        buildBlend = true;
      } else if (a === "--trust") {
        hasTrust = true;
      } else if (a.startsWith("-")) {
        console.error(`Unknown flag '${a}' for 'cutfile blender ${sub ?? ""}'`);
        process.exit(1);
      } else {
        pos.push(a);
      }
    }
    return {
      pos,
      resolveOptions: { switches },
      profile,
      outPath,
      asJson,
      buildBlend,
      hasTrust,
    };
  };

  const { Cutfile } = await loadModule("store");
  const { resolveRequested: resolveFilm } = await loadModule("resolve");
  const {
    attachBlenderRender,
    exportBlenderProject,
    listBlenderNodes,
    renderBlenderNode,
  } = await loadModule("blender");

  if (sub === "list") {
    const { pos, resolveOptions, asJson } = parseOverridesAndPos(bArgs);
    const [cutPathRaw] = pos;
    if (!cutPathRaw) {
      console.error("Usage: cutfile blender list <file.cut> [--set switch=option ...] [--json]");
      process.exit(1);
    }
    const cutPath = pathResolve(process.cwd(), cutPathRaw);
    const cf = Cutfile.open(cutPath, { readOnly: true });
    try {
      const plan = resolveFilm(cf, resolveOptions);
      const nodes = listBlenderNodes(cf, plan);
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
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    } finally {
      cf.close();
    }
  } else if (sub === "dump") {
    const { pos, resolveOptions, profile, buildBlend, hasTrust } = parseOverridesAndPos(bArgs);
    const [cutPathRaw, targetId, outDirRaw] = pos;
    if (!cutPathRaw || !targetId) {
      console.error("Usage: cutfile blender dump <file.cut> <node-or-asset-id> [out-dir] [--profile proxy|master] [--set switch=option ...] [--build-blend [--trust]]");
      process.exit(1);
    }
    const cutPath = pathResolve(process.cwd(), cutPathRaw);
    const outDir = pathResolve(process.cwd(), outDirRaw || `./blender_${targetId}`);
    const cf = Cutfile.open(cutPath, { readOnly: true });
    try {
      const plan = resolveFilm(cf, resolveOptions);
      const res = exportBlenderProject(cf, plan, targetId, outDir, {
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
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    } finally {
      cf.close();
    }
  } else if (sub === "render") {
    const { pos, resolveOptions, profile, outPath, hasTrust } = parseOverridesAndPos(bArgs);
    const [cutPathRaw, nodeId] = pos;
    if (!cutPathRaw || !nodeId) {
      console.error("Usage: cutfile blender render <file.cut> <node-id> [--out <path>] [--profile proxy|master] [--set switch=option ...] [--trust]");
      process.exit(1);
    }
    const cutPath = pathResolve(process.cwd(), cutPathRaw);
    const cf = Cutfile.open(cutPath);
    try {
      const plan = resolveFilm(cf, resolveOptions);
      const res = renderBlenderNode(cf, plan, nodeId, {
        outputPath: outPath ? pathResolve(process.cwd(), outPath) : undefined,
        profile,
        requireTrust: true,
        trust: hasTrust ? true : undefined,
      });
      console.log(
        `[Cutfile Blender Render] ${res.nodeId} -> ${res.cachedUri} (${res.width}x${res.height}, ${res.frameCount}f, ${res.transparent ? "RGBA" : "RGB"}, ${(res.renderMs / 1000).toFixed(2)}s)`
      );
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    } finally {
      cf.close();
    }
  } else if (sub === "attach") {
    const { pos, resolveOptions } = parseOverridesAndPos(bArgs);
    const [cutPathRaw, nodeId, mediaPathRaw] = pos;
    if (!cutPathRaw || !nodeId || !mediaPathRaw) {
      console.error("Usage: cutfile blender attach <file.cut> <node-id> <rendered.mov|mp4> [--set switch=option ...]");
      process.exit(1);
    }
    const cutPath = pathResolve(process.cwd(), cutPathRaw);
    const mediaPath = pathResolve(process.cwd(), mediaPathRaw);
    const cf = Cutfile.open(cutPath);
    try {
      const plan = resolveFilm(cf, resolveOptions);
      const lock = attachBlenderRender(cf, plan, nodeId, mediaPath);
      console.log(
        `[Cutfile Blender Attach] ${lock.node_id} -> ${lock.cached_uri} (input=${lock.input_hash.slice(0, 8)}, sha256=${lock.sha256.slice(0, 8)}, external)`
      );
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    } finally {
      cf.close();
    }
  } else {
    console.error("Usage: cutfile blender <list|dump|render|attach> <file.cut> ...");
    process.exit(1);
  }
} else if (cmd === "commit") {
  let message = null;
  let author = undefined;
  const pos = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "-m" || arg === "--message") {
      message = rest[++i] ?? "";
    } else if (arg.startsWith("--message=")) {
      message = arg.slice("--message=".length);
    } else if (arg === "--author") {
      author = rest[++i];
    } else if (arg.startsWith("--author=")) {
      author = arg.slice("--author=".length);
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag '${arg}'. Usage: cutfile commit <file.cut> -m "<message>" [--author <name>]`);
      process.exit(1);
    } else {
      pos.push(arg);
    }
  }
  const [cutPathRaw, ...msgParts] = pos;
  const finalMessage = message !== null ? message : msgParts.join(" ").trim();
  if (!cutPathRaw || !finalMessage) {
    console.error('Usage: cutfile commit <file.cut> -m "<message>" [--author <name>]');
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }
  const { Cutfile } = await loadModule("store");
  const cf = Cutfile.open(cutPath);
  try {
    const rev = cf.commitRevision(finalMessage, author);
    const authorTag = rev.author ? ` [${rev.author}]` : "";
    console.log(`[Cutfile Commit] ${rev.id}  ${rev.created_at}${authorTag}  ${rev.message}`);
  } finally {
    cf.close();
  }
} else if (cmd === "log") {
  let limit = undefined;
  let asJson = false;
  const pos = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--json") {
      asJson = true;
    } else if (arg === "--limit" || arg === "-n") {
      const raw = rest[++i];
      limit = Number.parseInt(raw, 10);
      if (!Number.isInteger(limit) || limit <= 0) {
        console.error(`Invalid --limit value: '${raw}'`);
        process.exit(1);
      }
    } else if (arg.startsWith("--limit=")) {
      const raw = arg.slice("--limit=".length);
      limit = Number.parseInt(raw, 10);
      if (!Number.isInteger(limit) || limit <= 0) {
        console.error(`Invalid --limit value: '${raw}'`);
        process.exit(1);
      }
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag '${arg}'. Usage: cutfile log <file.cut> [--limit N] [--json]`);
      process.exit(1);
    } else {
      pos.push(arg);
    }
  }
  const [cutPathRaw] = pos;
  if (!cutPathRaw) {
    console.error("Usage: cutfile log <file.cut> [--limit N] [--json]");
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }
  const { Cutfile } = await loadModule("store");
  const { describeRevision } = await loadModule("comments");
  const cf = Cutfile.open(cutPath, { readOnly: true });
  try {
    const revs = cf.listRevisions(limit);
    if (asJson) {
      console.log(JSON.stringify(revs, null, 2));
    } else if (revs.length === 0) {
      console.log("(no revisions)");
    } else {
      const idW = Math.max(...revs.map((r) => String(r.id).length));
      const tsW = Math.max(...revs.map((r) => String(r.created_at ?? "").length));
      const auW = Math.max(...revs.map((r) => String(r.author || "-").length));
      for (const r of revs) {
        const id = String(r.id).padEnd(idW);
        const ts = String(r.created_at ?? "").padEnd(tsW);
        const au = String(r.author || "-").padEnd(auW);
        console.log(`${id}  ${ts}  ${au}  ${describeRevision(r)}`);
      }
    }
  } finally {
    cf.close();
  }
} else if (cmd === "checkout") {
  const [cutPathRaw, revId] = rest.filter((a) => !a.startsWith("-"));
  if (!cutPathRaw || !revId) {
    console.error("Usage: cutfile checkout <file.cut> <rev-id>");
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }
  const { Cutfile } = await loadModule("store");
  const cf = Cutfile.open(cutPath);
  try {
    const rev = cf.checkoutRevision(revId);
    console.log(`[Cutfile Checkout] ${rev.id}  ${rev.created_at}  ${rev.message ?? ""}`);
  } finally {
    cf.close();
  }
} else if (cmd === "undo") {
  const [cutPathRaw] = rest.filter((a) => !a.startsWith("-"));
  if (!cutPathRaw) {
    console.error("Usage: cutfile undo <file.cut>");
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }
  const { Cutfile } = await loadModule("store");
  const cf = Cutfile.open(cutPath);
  try {
    const rev = cf.undoRevision();
    if (!rev) {
      console.log("[Cutfile Undo] Already at initial revision (nothing to undo).");
    } else {
      console.log(`[Cutfile Undo] ${rev.id}  ${rev.created_at}  ${rev.message ?? ""}`);
    }
  } finally {
    cf.close();
  }
} else if (cmd === "test") {
  ensureSupportedNode();
  const tsFlags = getNodeTsFlags();
  if (rest.includes("--ai")) {
    const aiScript = join(ROOT, "tests", "ai-harness", "run-all.ts");
    if (!existsSync(aiScript)) {
      console.error("The AI test harness is only included in a full git clone (https://github.com/internetvin/cutfile).");
      process.exit(1);
    }
    const aiArgs = rest.filter((a) => a !== "--ai");
    const rAi = spawnSync(process.execPath, [...tsFlags, aiScript, ...aiArgs], { stdio: "inherit" });
    process.exit(rAi.status ?? 1);
  }
  const confScript = join(ROOT, "tests", "conformance.ts");
  if (!existsSync(confScript)) {
    console.error("Conformance tests are only included in a full git clone (https://github.com/internetvin/cutfile).");
    process.exit(1);
  }
  const r1 = spawnSync(process.execPath, [...tsFlags, confScript], {
    stdio: "inherit",
  });
  if (r1.status !== 0) process.exit(r1.status ?? 1);
  const pyTest = join(ROOT, "python", "test_cutfile.py");
  if (!existsSync(pyTest)) process.exit(0);
  const pyBin = process.platform === "win32" ? "python" : "python3";
  const r2 = spawnSync(pyBin, [pyTest], { stdio: "inherit" });
  process.exit(r2.status ?? 1);
} else {
  console.error(`Unknown command '${cmd}'. Run 'cutfile help' for usage.`);
  process.exit(1);
}
