#!/usr/bin/env node
/**
 * Cutfile (.cut) Unified Cross-Platform CLI (`cutfile`)
 * Works on macOS, Windows, and Linux with zero npm dependencies (Node >= 22.13).
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(realpathSync(fileURLToPath(import.meta.url)));
const ROOT = pathResolve(__dirname, "..");

function runNode(scriptRelPath, args) {
  const res = spawnSync(process.execPath, ["--no-warnings", join(ROOT, scriptRelPath), ...args], {
    stdio: "inherit",
  });
  process.exit(res.status ?? 1);
}

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    // non-fatal if headless
  }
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
  console.log(`Cutfile (.cut) — Computational Film Container & Runtime (v0.1.0)

Usage:
  cutfile setup                                 Install global CLI, Python SDK, and AI agent skills (Claude/Codex/Cursor/Gemini)
  cutfile init <out.cut> <video.mp4|mov>        Create a playable .cut starter film from ANY local video
  cutfile play <file.cut> [--port 4173]         Launch live browser video + 60fps HTML graphics player
  cutfile tree <file.cut> [--take k=v] [--branch k=v] [--node k=v]  Print ASCII timeline, takes, branches & overlays
  cutfile info <file.cut> [--json]              Show container stats (assets, blobs, events, locks)
  cutfile diff <a.cut> [b.cut] [--take/--branch/--node]  Semantic diff between two cuts, branches, or choices
  cutfile resolve <file.cut> [--take/--branch/--node]    Emit exact rational ResolvedPlan JSON
  cutfile audio <file.cut> <out.wav|m4a> [--normalize] [--take/--branch/--node]  Compile <50ms in-RAM PCM radio edit
  cutfile render <file.cut> <out.mp4> [--profile proxy|master] [--normalize] [--take/--branch/--node]  Render MP4 with live HTML/Canvas overlays
  cutfile doctor <file.cut> [--verify-hashes] [--take k=v] [--branch k=v] [--node k=v] [--json]  Audit container health, media, locks & hygiene
  cutfile gc <file.cut> [--keep-revisions N] [--no-revision-blobs] [--no-vacuum] [--dry-run] [--json]  Prune old revisions & orphaned blobs
  cutfile export <file.cut> <out-file|-> [--format otio|fcpxml|srt] [--take k=v] [--branch k=v] [--node k=v]  Export OTIO, FCPXML, or SRT
  cutfile edit <file.cut> <patch.json|-> [--commit "<msg>"] [--author <name>] [--json]  Apply atomic declarative JSON edit patch
  cutfile pack <in.cut> <out.cut>               Embed compact 720p media blobs for offline single-file sharing
  cutfile relink <file.cut> <search-dir> [--dry-run]  Relink moved/offline media by SHA-256 hash or filename
  cutfile blender list <file.cut> [--take/--branch/--node] [--json]  List embedded Blender recipes & external render lock status
  cutfile blender dump <file.cut> <id> [dir] [--build-blend --trust] Extract runnable Blender recipe (recipe.py + context.json + runner)
  cutfile blender render <file.cut> <node> [--out <path>] [--profile proxy|master] [--node k=v] [--trust]  Run headless Blender -> external render lock
  cutfile blender attach <file.cut> <node> <media> [--node k=v]  Pin an externally rendered Blender clip to a 3d node's recipe hash
  cutfile commit <file.cut> -m "<msg>" [--author <name>]  Snapshot current cut state as a revision
  cutfile log <file.cut> [--limit N] [--json]   Show compact revision history
  cutfile checkout <file.cut> <rev-id>          Restore cut state to a specific revision
  cutfile undo <file.cut>                       Restore cut state to the parent revision
  cutfile dump <file.cut> [out.json]            Export lossless canonical JSON snapshot
  cutfile load <in.json> <out.cut>              Reconstruct .cut file from JSON snapshot
  cutfile test                                  Run conformance (100k events) + SDK verification suites
`);
}

async function initFromVideo(outPathRaw, videoPathRaw) {
  if (!outPathRaw || !videoPathRaw) {
    console.error("Usage: cutfile init <out.cut> <video.mp4|mov>");
    process.exit(1);
  }
  const outPath = pathResolve(process.cwd(), outPathRaw);
  const videoPath = pathResolve(process.cwd(), videoPathRaw);
  if (!existsSync(videoPath)) {
    console.error(`Video file not found: ${videoPath}`);
    process.exit(1);
  }

  // Probe source video with ffprobe
  const probeRaw = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type,width,height,r_frame_rate,sample_rate,channels",
      "-of",
      "json",
      videoPath,
    ],
    { encoding: "utf8" }
  );
  const probe = JSON.parse(probeRaw);
  const vStream = (probe.streams || []).find((s) => s.codec_type === "video");
  const aStream = (probe.streams || []).find((s) => s.codec_type === "audio");
  const durationSec = Math.max(2, Number.parseFloat(probe.format?.duration || "10"));
  const width = vStream?.width || 1920;
  const height = vStream?.height || 1080;
  const [fpsNum, fpsDen] = String(vStream?.r_frame_rate || "24000/1001")
    .split("/")
    .map((n) => Number.parseInt(n, 10) || 1);

  // Extract lightweight 48kHz PCM sidecar for instant <50ms RAM audio auditioning (capped at 60s starter window)
  const sampleWindow = Math.min(durationSec, 60);
  const wavDir = join(dirname(outPath), ".cut-audio");
  mkdirSync(wavDir, { recursive: true });
  const wavName = `${basename(outPath, extname(outPath))}_audio.wav`;
  const wavPath = join(wavDir, wavName);
  let hasAudio = false;
  if (aStream) {
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-t",
        sampleWindow.toFixed(3),
        "-i",
        videoPath,
        "-vn",
        "-acodec",
        "pcm_s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        wavPath,
      ],
      { stdio: "pipe" }
    );
    hasAudio = true;
  }

  const { Cutfile } = await import(join(ROOT, "ts", "store.ts"));
  const { RationalTime } = await import(join(ROOT, "ts", "rational.ts"));

  rmSync(outPath, { force: true });
  const title = basename(videoPath, extname(videoPath));
  const cutfile = Cutfile.create(outPath, {
    id: title.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
    root_sequence_id: "seq_main",
    width: Math.min(1920, width),
    height: Math.min(1080, height),
    fps: { num: fpsNum, den: fpsDen },
    color_space: "rec709",
    sample_rate: 48000,
    channels: 2,
    target_lufs: -14.0,
    meta: {
      title,
      argument: `Starter Cutfile computational film built from ${basename(videoPath)}.`,
    },
  });

  const starterHtml = `<!doctype html>
<html><head><meta charset="utf-8" /><style>
  html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}
  canvas{display:block;width:100vw;height:100vh}
</style></head><body><canvas id="c"></canvas><script>
  const c=document.getElementById('c'),x=c.getContext('2d');
  const ease=t=>{const k=Math.max(0,Math.min(1,t));return 1-Math.pow(1-k,3);};
  window.renderFrame=function(t,dur,p){
    const w=window.innerWidth||1280,h=window.innerHeight||720;
    if(c.width!==w||c.height!==h){c.width=w;c.height=h;}
    x.clearRect(0,0,w,h);
    const a=Math.min(ease(t/0.35),ease((dur-t)/0.3));
    if(a<=0.001)return;
    x.save();x.globalAlpha=a;x.translate((1-ease(t/0.35))*-40,0);
    const bx=Math.round(w*0.05),by=Math.round(h*0.76),bw=Math.round(w*0.42),bh=Math.round(h*0.16);
    x.fillStyle='rgba(10,12,18,0.85)';x.beginPath();x.roundRect(bx,by,bw,bh,14);x.fill();
    x.fillStyle='#38BDF8';x.fillRect(bx,by,7,bh);
    x.fillStyle='#7DD3FC';x.font='700 '+Math.round(h*0.021)+'px -apple-system,sans-serif';
    x.fillText((p&&p.eyebrow)||'CUTFILE LIVE CODE OVERLAY',bx+24,by+Math.round(bh*0.36));
    x.fillStyle='#FFF';x.font='800 '+Math.round(h*0.040)+'px -apple-system,sans-serif';
    x.fillText((p&&p.title)||'EMBEDDED HTML/CANVAS',bx+24,by+Math.round(bh*0.76));
    x.restore();
  };
</script></body></html>`;

  const gfxSha = cutfile.putBlob(starterHtml, "text/html; charset=utf-8");

  cutfile.putAsset({
    id: "SRC_VIDEO",
    kind: "video",
    uri: videoPath,
    proxy_uri: null,
    width,
    height,
    fps: { num: fpsNum, den: fpsDen },
    color_space: "rec709",
    duration: RationalTime.fromSeconds(durationSec, 100),
    meta: { original_file: basename(videoPath) },
  });

  if (hasAudio) {
    cutfile.putAsset({
      id: "SRC_AUDIO",
      kind: "audio",
      uri: wavPath,
      sample_rate: 48000,
      channels: 2,
      duration: RationalTime.fromSeconds(sampleWindow, 100),
      meta: {},
    });
  }

  cutfile.putAsset({
    id: "GFX_TITLE",
    kind: "code",
    engine: "html_canvas",
    blob_sha256: gfxSha,
    sha256: gfxSha,
    meta: {},
  });

  const s = (sec) => ({ num: Math.round(sec * 100), den: 100 });
  const b1Full = Math.min(4.0, sampleWindow * 0.35);
  const b1Tight = Math.max(1.0, b1Full * 0.45);
  const b2Start = b1Full;
  const b2Dur = Math.min(6.0, Math.max(1.5, sampleWindow - b2Start));

  const makeNodes = (prefix, t0, t1) => {
    const list = [{ id: `${prefix}_vid`, kind: "media", asset_id: "SRC_VIDEO", in: s(t0), out: s(t1) }];
    if (hasAudio) {
      list.push({
        id: `${prefix}_fade`,
        kind: "op",
        op_name: "audio.fade",
        params: { in: [3, 100], out: [4, 100] },
        inputs: [{ id: `${prefix}_aud`, kind: "media", asset_id: "SRC_AUDIO", in: s(t0), out: s(t1) }],
      });
    }
    return list;
  };

  cutfile.putSpan("b01_open", "t1", { act: "act1", role: "HOOK", rising_action: 5.0 });
  cutfile.putTake("b01_open", "t1", RationalTime.fromSeconds(b1Full, 100), makeNodes("n_b01_t1", 0, b1Full));
  cutfile.putTake("b01_open", "t2", RationalTime.fromSeconds(b1Tight, 100), makeNodes("n_b01_t2", 0, b1Tight));

  cutfile.putSpan("b02_body", "t1", { act: "act2", role: "ESCALATE", rising_action: 8.2 });
  cutfile.putTake("b02_body", "t1", RationalTime.fromSeconds(b2Dur, 100), makeNodes("n_b02_t1", b2Start, b2Start + b2Dur));

  cutfile.putSequence("seq_end_a", { label: "Cut Straight Out" });
  cutfile.putSpan("b03_out_a", "t1", { act: "act3", role: "CLIMAX", rising_action: 9.0 });
  cutfile.putTake("b03_out_a", "t1", new RationalTime(2, 1), [
    { id: "n_b03a_card", kind: "card", params: { text: `END CARD — ${title}`, bg: "#0B0E16" } },
  ]);
  cutfile.appendSequenceItem("seq_end_a", "span", "b03_out_a");

  cutfile.putSequence("seq_end_b", { label: "Hold on Alternate Clip" });
  const altStart = Math.max(0, Math.min(sampleWindow - 3, b2Start + b2Dur));
  const altDur = Math.max(1.5, Math.min(3.5, sampleWindow - altStart));
  cutfile.putSpan("b03_out_b", "t1", { act: "act3", role: "BREATH", rising_action: 7.5 });
  cutfile.putTake("b03_out_b", "t1", RationalTime.fromSeconds(altDur, 100), makeNodes("n_b03b", altStart, altStart + altDur));
  cutfile.appendSequenceItem("seq_end_b", "span", "b03_out_b");

  cutfile.putBranchPoint("seam_ending", "branch_a", { note: "Compare End Card vs Video Closer" });
  cutfile.putBranch("seam_ending", "branch_a", "seq_end_a", { label: "Branch A: End Card" });
  cutfile.putBranch("seam_ending", "branch_b", "seq_end_b", { label: "Branch B: Video Closer" });

  cutfile.appendSequenceItem("seq_main", "span", "b01_open");
  cutfile.appendSequenceItem("seq_main", "span", "b02_body");
  cutfile.appendSequenceItem("seq_main", "branch_point", "seam_ending");

  cutfile.putOverlay({
    id: "ov_title_card",
    layer: 10,
    start_ref_span_id: "b02_body",
    start_edge: "start",
    start_offset: { num: 3, den: 10 },
    duration: { num: Math.round(Math.min(3.0, b2Dur - 0.3) * 100), den: 100 },
    node: {
      id: "n_ov_title",
      kind: "code",
      layer: 10,
      asset_id: "GFX_TITLE",
      params: { eyebrow: "CUTFILE LIVE CODE OVERLAY", title: title.toUpperCase() },
    },
  });

  cutfile.close();
  console.log(`[Cutfile] Created ${outPath} from ${basename(videoPath)} (${width}x${height}, ${durationSec.toFixed(1)}s)`);
  console.log(`Run: cutfile play ${outPathRaw}`);
}

function runSetup(args) {
  const skipCli = args.includes("--no-cli");
  const skipSkills = args.includes("--no-skills");
  const skipPython = args.includes("--no-python");
  const allAgents = args.includes("--all-agents");

  const home = process.env.HOME || homedir();
  const [major, minor] = process.versions.node.split(".").map((n) => Number.parseInt(n, 10) || 0);
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(`✗ Node.js >= 22.13 required (found v${process.versions.node}). Install via https://nodejs.org or 'brew install node'.`);
    process.exit(1);
  }
  console.log(`✓ Node.js v${process.versions.node} (built-in node:sqlite ready)`);

  // Check FFmpeg
  const ff = spawnSync("ffmpeg", ["-version"], { stdio: "pipe" });
  if (ff.status === 0) {
    console.log("✓ FFmpeg found");
  } else {
    console.log("⚠ FFmpeg not found — install it for video/audio rendering (macOS: 'brew install ffmpeg')");
  }

  // 1. Install global `cutfile` CLI
  if (!skipCli) {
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
        console.log(`✓ Global CLI linked at ${target} (make sure ~/.local/bin is in your PATH)`);
      } catch (err) {
        console.log(`⚠ Could not link global 'cutfile' CLI automatically: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      console.log("⚠ Could not run 'npm link' automatically. Run 'npm link' inside the cutfile folder.");
    }
  }

  // 2. Link Python 3 SDK via user site-packages .pth (zero pip deps)
  if (!skipPython) {
    const pyCheck = spawnSync("python3", ["-c", "import site; print(site.getusersitepackages())"], {
      encoding: "utf8",
      stdio: "pipe",
    });
    if (pyCheck.status === 0 && pyCheck.stdout.trim()) {
      try {
        const userSite = pyCheck.stdout.trim();
        mkdirSync(userSite, { recursive: true });
        const pthPath = join(userSite, "cutfile.pth");
        writeFileSync(pthPath, `${join(ROOT, "python")}\n`, "utf8");
        console.log(`✓ Python 3 SDK linked ('import cutfile' via ${pthPath})`);
      } catch (err) {
        console.log(`⚠ Could not write Python cutfile.pth: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      console.log("ℹ Python 3 not found (optional — skipped Python SDK)");
    }
  }

  // 3. Link built-in agent skill (`skills/cutfile`) into detected AI harnesses
  if (!skipSkills) {
    const skillSrc = join(ROOT, "skills", "cutfile");
    const targets = [
      { name: "Claude Code", detect: join(home, ".claude"), dest: join(home, ".claude", "skills", "cutfile") },
      { name: "Codex", detect: join(home, ".codex"), dest: join(home, ".codex", "skills", "cutfile") },
      { name: "Cursor", detect: join(home, ".cursor"), dest: join(home, ".cursor", "skills", "cutfile") },
      {
        name: "Gemini / Antigravity",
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
    // Always link ~/.agents/skills/cutfile as a universal fallback if no specific agent folder exists yet
    if (activeTargets.length === 0) {
      activeTargets.push(targets[0], targets[4]);
    }

    for (const t of activeTargets) {
      try {
        mkdirSync(dirname(t.dest), { recursive: true });
        let needLink = true;
        try {
          const st = lstatSync(t.dest);
          if (st.isSymbolicLink()) {
            const cur = readlinkSync(t.dest);
            if (pathResolve(dirname(t.dest), cur) === pathResolve(skillSrc)) {
              needLink = false;
              linked.push(`${t.name} (already linked)`);
            } else {
              unlinkSync(t.dest);
            }
          } else {
            // Do not overwrite a real user-maintained directory
            needLink = false;
            skippedExisting.push(t.name);
          }
        } catch {
          // dest does not exist yet
        }
        if (needLink) {
          symlinkSync(skillSrc, t.dest, process.platform === "win32" ? "junction" : "dir");
          linked.push(t.name);
        }
      } catch (err) {
        console.log(`⚠ Could not link skill for ${t.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (linked.length > 0) {
      console.log(`✓ Agent skill linked: ${linked.join(", ")}`);
    }
    if (skippedExisting.length > 0) {
      console.log(`ℹ Kept existing non-symlink skill folder: ${skippedExisting.join(", ")}`);
    }
  }

  console.log("\nAll set! Try:");
  console.log("  cutfile init myfilm.cut /path/to/video.mp4  # turn any video into a .cut file");
  console.log("  cutfile play myfilm.cut                     # watch & edit in your browser");
  console.log("Or just ask Claude Code / Codex / Cursor / Gemini to edit a video — it now knows Cutfile automatically.");
}

const [, , cmd, ...rest] = process.argv;

if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
  printHelp();
  process.exit(0);
}

if (cmd === "setup") {
  runSetup(rest);
  process.exit(0);
} else if (cmd === "init") {
  await initFromVideo(rest[0], rest[1]);
} else if (cmd === "play") {
  const portFlagIdx = rest.indexOf("--port");
  const port = portFlagIdx >= 0 && rest[portFlagIdx + 1] ? rest[portFlagIdx + 1] : "4173";
  openBrowser(`http://127.0.0.1:${port}`);
  runNode("web-inspector/serve.ts", rest);
} else if (["resolve", "audio", "render"].includes(cmd)) {
  runNode("ts/cli.ts", [cmd, ...rest]);
} else if (["tree", "info", "diff", "dump", "load"].includes(cmd)) {
  runNode("ts/inspect.ts", [cmd, ...rest]);
} else if (cmd === "doctor") {
  let verifyHashes = false;
  let asJson = false;
  const takeOverrides = {};
  const branchOverrides = {};
  const nodeOverrides = {};
  const pos = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--verify-hashes") {
      verifyHashes = true;
    } else if (a === "--json") {
      asJson = true;
    } else if (a === "--take") {
      if (!rest[i + 1]) {
        console.error("Missing value for --take (expected key=value)");
        process.exit(1);
      }
      const [k, v] = parseKeyValue(rest[++i], "--take");
      takeOverrides[k] = v;
    } else if (a.startsWith("--take=")) {
      const [k, v] = parseKeyValue(a.slice("--take=".length), "--take");
      takeOverrides[k] = v;
    } else if (a === "--branch") {
      if (!rest[i + 1]) {
        console.error("Missing value for --branch (expected key=value)");
        process.exit(1);
      }
      const [k, v] = parseKeyValue(rest[++i], "--branch");
      branchOverrides[k] = v;
    } else if (a.startsWith("--branch=")) {
      const [k, v] = parseKeyValue(a.slice("--branch=".length), "--branch");
      branchOverrides[k] = v;
    } else if (a === "--node") {
      if (!rest[i + 1]) {
        console.error("Missing value for --node (expected key=value)");
        process.exit(1);
      }
      const [k, v] = parseKeyValue(rest[++i], "--node");
      nodeOverrides[k] = v;
    } else if (a.startsWith("--node=")) {
      const [k, v] = parseKeyValue(a.slice("--node=".length), "--node");
      nodeOverrides[k] = v;
    } else if (a.startsWith("-")) {
      console.error(`Unknown flag '${a}'. Usage: cutfile doctor <file.cut> [--verify-hashes] [--take k=v] [--branch k=v] [--node k=v] [--json]`);
      process.exit(1);
    } else {
      pos.push(a);
    }
  }

  const [cutPathRaw] = pos;
  if (!cutPathRaw) {
    console.error("Usage: cutfile doctor <file.cut> [--verify-hashes] [--take k=v] [--branch k=v] [--node k=v] [--json]");
    process.exit(1);
  }
  const cutPath = pathResolve(process.cwd(), cutPathRaw);
  if (!existsSync(cutPath)) {
    console.error(`Cutfile not found: ${cutPath}`);
    process.exit(1);
  }

  const { Cutfile } = await import(join(ROOT, "ts", "store.ts"));
  const { diagnoseCutfile, formatDoctorReport } = await import(join(ROOT, "ts", "doctor.ts"));
  const cf = Cutfile.open(cutPath, { readOnly: true });
  let report;
  try {
    report = diagnoseCutfile(cf, {
      verifyHashes,
      resolveOptions: { takeOverrides, branchOverrides, nodeOverrides },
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

  const { Cutfile } = await import(join(ROOT, "ts", "store.ts"));
  const { gcCutfile } = await import(join(ROOT, "ts", "doctor.ts"));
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
  const takeOverrides = {};
  const branchOverrides = {};
  const nodeOverrides = {};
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
    } else if (a === "--take") {
      if (!rest[i + 1]) {
        console.error("Missing value for --take (expected key=value)");
        process.exit(1);
      }
      const [k, v] = parseKeyValue(rest[++i], "--take");
      takeOverrides[k] = v;
    } else if (a.startsWith("--take=")) {
      const [k, v] = parseKeyValue(a.slice("--take=".length), "--take");
      takeOverrides[k] = v;
    } else if (a === "--branch") {
      if (!rest[i + 1]) {
        console.error("Missing value for --branch (expected key=value)");
        process.exit(1);
      }
      const [k, v] = parseKeyValue(rest[++i], "--branch");
      branchOverrides[k] = v;
    } else if (a.startsWith("--branch=")) {
      const [k, v] = parseKeyValue(a.slice("--branch=".length), "--branch");
      branchOverrides[k] = v;
    } else if (a === "--node") {
      if (!rest[i + 1]) {
        console.error("Missing value for --node (expected key=value)");
        process.exit(1);
      }
      const [k, v] = parseKeyValue(rest[++i], "--node");
      nodeOverrides[k] = v;
    } else if (a.startsWith("--node=")) {
      const [k, v] = parseKeyValue(a.slice("--node=".length), "--node");
      nodeOverrides[k] = v;
    } else if (a === "-") {
      pos.push(a);
    } else if (a.startsWith("-")) {
      console.error(`Unknown flag '${a}'. Usage: cutfile export <file.cut> <out-file|-> [--format otio|fcpxml|srt] [--take k=v] [--branch k=v] [--node k=v]`);
      process.exit(1);
    } else {
      pos.push(a);
    }
  }

  const [cutPathRaw, outFileRaw] = pos;
  if (!cutPathRaw || !outFileRaw) {
    console.error("Usage: cutfile export <file.cut> <out-file|-> [--format otio|fcpxml|srt] [--take k=v] [--branch k=v] [--node k=v]");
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

  const { Cutfile } = await import(join(ROOT, "ts", "store.ts"));
  const { resolveFilm } = await import(join(ROOT, "ts", "resolve.ts"));
  const { exportFilm } = await import(join(ROOT, "ts", "export.ts"));
  const cf = Cutfile.open(cutPath, { readOnly: true });
  try {
    const plan = resolveFilm(cf, { takeOverrides, branchOverrides, nodeOverrides });
    const output = exportFilm(cf, plan, format);
    if (outFileRaw === "-") {
      process.stdout.write(output.endsWith("\n") || output.length === 0 ? output : `${output}\n`);
    } else {
      const outPath = pathResolve(process.cwd(), outFileRaw);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, output, "utf8");
      console.log(
        `[Cutfile Export] ${format.toUpperCase()} -> ${outPath} (${plan.spans.length} spans, ${plan.overlays.length} overlays, ${formatByteSize(Buffer.byteLength(output, "utf8"))})`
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

  const { Cutfile } = await import(join(ROOT, "ts", "store.ts"));
  const { applyEditPatch } = await import(join(ROOT, "ts", "author.ts"));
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
  const { packFilm } = await import(join(ROOT, "ts", "pack.ts"));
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
  const { relinkFilm } = await import(join(ROOT, "ts", "pack.ts"));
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
    const takeOverrides = {};
    const branchOverrides = {};
    const nodeOverrides = {};
    let profile = "master";
    let outPath = undefined;
    let asJson = false;
    let buildBlend = false;
    let hasTrust = false;
    const pos = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--take") {
        if (!args[i + 1]) {
          console.error("Missing value for --take (expected key=value)");
          process.exit(1);
        }
        const [k, v] = parseKeyValue(args[++i], "--take");
        takeOverrides[k] = v;
      } else if (a.startsWith("--take=")) {
        const [k, v] = parseKeyValue(a.slice("--take=".length), "--take");
        takeOverrides[k] = v;
      } else if (a === "--branch") {
        if (!args[i + 1]) {
          console.error("Missing value for --branch (expected key=value)");
          process.exit(1);
        }
        const [k, v] = parseKeyValue(args[++i], "--branch");
        branchOverrides[k] = v;
      } else if (a.startsWith("--branch=")) {
        const [k, v] = parseKeyValue(a.slice("--branch=".length), "--branch");
        branchOverrides[k] = v;
      } else if (a === "--node") {
        if (!args[i + 1]) {
          console.error("Missing value for --node (expected key=value)");
          process.exit(1);
        }
        const [k, v] = parseKeyValue(args[++i], "--node");
        nodeOverrides[k] = v;
      } else if (a.startsWith("--node=")) {
        const [k, v] = parseKeyValue(a.slice("--node=".length), "--node");
        nodeOverrides[k] = v;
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
      resolveOptions: { takeOverrides, branchOverrides, nodeOverrides },
      profile,
      outPath,
      asJson,
      buildBlend,
      hasTrust,
    };
  };

  const { Cutfile } = await import(join(ROOT, "ts", "store.ts"));
  const { resolveFilm } = await import(join(ROOT, "ts", "resolve.ts"));
  const {
    attachBlenderRender,
    exportBlenderProject,
    listBlenderNodes,
    renderBlenderNode,
  } = await import(join(ROOT, "ts", "blender.ts"));

  if (sub === "list") {
    const { pos, resolveOptions, asJson } = parseOverridesAndPos(bArgs);
    const [cutPathRaw] = pos;
    if (!cutPathRaw) {
      console.error("Usage: cutfile blender list <file.cut> [--take k=v] [--branch k=v] [--node k=v] [--json]");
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
      console.error("Usage: cutfile blender dump <file.cut> <node-or-asset-id> [out-dir] [--profile proxy|master] [--node k=v] [--build-blend [--trust]]");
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
      console.error("Usage: cutfile blender render <file.cut> <node-id> [--out <path>] [--profile proxy|master] [--node k=v] [--trust]");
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
      console.error("Usage: cutfile blender attach <file.cut> <node-id> <rendered.mov|mp4> [--node k=v]");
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
  const { Cutfile } = await import(join(ROOT, "ts", "store.ts"));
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
  const { Cutfile } = await import(join(ROOT, "ts", "store.ts"));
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
        console.log(`${id}  ${ts}  ${au}  ${r.message ?? ""}`);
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
  const { Cutfile } = await import(join(ROOT, "ts", "store.ts"));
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
  const { Cutfile } = await import(join(ROOT, "ts", "store.ts"));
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
  const r1 = spawnSync(process.execPath, ["--no-warnings", join(ROOT, "tests", "conformance.ts")], {
    stdio: "inherit",
  });
  if (r1.status !== 0) process.exit(r1.status ?? 1);
  const r2 = spawnSync("python3", [join(ROOT, "python", "test_cutfile.py")], { stdio: "inherit" });
  process.exit(r2.status ?? 1);
} else {
  console.error(`Unknown command '${cmd}'. Run 'cutfile help' for usage.`);
  process.exit(1);
}
