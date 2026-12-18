#!/usr/bin/env node
/**
 * Layer 4 — Automated Headless Chromium E2E Verification of `cutfile play`
 * (`web-inspector/serve.ts` + `web-inspector/player.js`)
 *
 * Zero external npm dependencies: reuses `CdpClient` & `findChromiumBinary`
 * from `../../ts/render-chromium.ts` and Cutfile's native TypeScript SDK.
 *
 * Run:
 *   cd /workspace/repos/cutfile && node --no-warnings tests/ai-harness/browser-e2e.ts
 */

import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve as pathResolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { DoctorReport } from "../../ts/doctor.ts";
import { CdpClient, findChromiumBinary } from "../../ts/render-chromium.ts";
import { Cutfile } from "../../ts/store.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = pathResolve(__dirname, "..", "..");
const SERVE_TS_PATH = join(REPO_ROOT, "web-inspector", "serve.ts");

// ---------------------------------------------------------------------------
// Test Runner & Telemetry
// ---------------------------------------------------------------------------

interface StepResult {
  name: string;
  passed: boolean;
  ms: number;
  detail?: string;
  error?: unknown;
}

const results: StepResult[] = [];

async function runCheck(name: string, fn: () => Promise<string | void> | string | void): Promise<void> {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const ms = performance.now() - t0;
    results.push({ name, passed: true, ms, detail: detail ?? undefined });
    const suffix = detail ? ` — ${detail}` : "";
    console.log(`  [PASS] ${name} (${ms.toFixed(1)}ms)${suffix}`);
  } catch (error) {
    const ms = performance.now() - t0;
    results.push({ name, passed: false, ms, error });
    console.error(`  [FAIL] ${name} (${ms.toFixed(1)}ms)`);
    console.error(`         ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    throw error;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  label: string,
  predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 15_000,
  intervalMs = 100
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const extra = lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : "";
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}${extra}`);
}

// ---------------------------------------------------------------------------
// Fixture Generation: Realistic .cut Film + ProRes 422 .mov + PNG + Code Blobs
// ---------------------------------------------------------------------------

interface FixtureInfo {
  workDir: string;
  browserCacheDir: string;
  cutPath: string;
  proresPath: string;
  brollPngPath: string;
  gfxASha: string;
  gfxBSha: string;
  maliciousSha: string;
  initialRevisionId: string;
}

function buildCodeOverlayHtml(opts: {
  assetTag: string;
  defaultTitle: string;
  bgRgba: string;
  accentHex: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: transparent;
      overflow: hidden;
    }
    canvas {
      display: block;
      width: 100%;
      height: 100%;
    }
  </style>
</head>
<body>
  <!-- ASSET: ${opts.assetTag} -->
  <canvas id="stage" width="640" height="360"></canvas>
  <script>
    (function () {
      const DEFAULT_TITLE = ${JSON.stringify(opts.defaultTitle)};
      const canvas = document.getElementById("stage");
      const ctx = canvas.getContext("2d");
      window.__renderCount = 0;
      window.__lastFrame = null;

      window.renderFrame = function (t, duration, params) {
        const title = (params && typeof params.title === "string" && params.title.length > 0)
          ? params.title
          : DEFAULT_TITLE;
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        // Draw deterministic lower-third banner
        ctx.fillStyle = ${JSON.stringify(opts.bgRgba)};
        ctx.fillRect(36, 250, 568, 74);
        ctx.fillStyle = ${JSON.stringify(opts.accentHex)};
        ctx.fillRect(36, 250, 12, 74);

        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 24px sans-serif";
        ctx.fillText(title, 64, 286);
        ctx.font = "14px monospace";
        ctx.fillText(DEFAULT_TITLE + " · t=" + Number(t || 0).toFixed(2) + "s / " + Number(duration || 0).toFixed(2) + "s", 64, 310);

        const pixel = ctx.getImageData(42, 260, 1, 1).data;
        const nonEmpty = pixel[3] > 0 && (pixel[0] > 0 || pixel[1] > 0 || pixel[2] > 0);
        window.__renderCount += 1;
        window.__lastFrame = {
          asset: ${JSON.stringify(opts.assetTag)},
          defaultTitle: DEFAULT_TITLE,
          title: title,
          t: Number(t || 0),
          duration: Number(duration || 0),
          nonEmpty: nonEmpty,
          rgba: [pixel[0], pixel[1], pixel[2], pixel[3]],
          count: window.__renderCount
        };
        try {
          window.parent.postMessage({ type: "cutfile:frameRendered", frame: window.__lastFrame }, "*");
        } catch (e) {}
      };
    })();
  </script>
</body>
</html>`;
}

function buildMaliciousOverlayHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: transparent;
      overflow: hidden;
    }
  </style>
</head>
<body>
  <script>
    (function () {
      const audit = {
        origin: String(window.origin),
        isOpaqueOrigin: window.origin === "null",
        inIframe: window.parent !== window,
        parentAccessBlocked: false,
        parentAccessError: "",
        parentTitleRead: null,
        fetchBlocked: false,
        fetchError: "",
        fetchStatus: null,
        absFetchBlocked: false,
        absFetchError: "",
        absFetchStatus: null,
        absFetchUrl: "",
        completed: false
      };
      window.__secAudit = audit;

      function emitAudit() {
        try {
          window.parent.postMessage({ type: "cutfile:secAudit", audit: Object.assign({}, audit) }, "*");
        } catch (e) {}
      }

      // Attack (b): Attempt to read parent DOM (window.parent.document.title)
      try {
        const title = window.parent.document.title;
        audit.parentTitleRead = String(title);
        audit.parentAccessBlocked = false;
      } catch (err) {
        audit.parentAccessBlocked = true;
        audit.parentAccessError = err && err.message ? String(err.message) : String(err);
      }

      // Attack (a1): Attempt relative POST /api/commit to mutate .cut on server
      const pRel = Promise.resolve()
        .then(function () {
          return fetch("/api/commit", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}"
          });
        })
        .then(function (resp) {
          audit.fetchStatus = resp ? resp.status : -1;
          audit.fetchBlocked = false;
        })
        .catch(function (err) {
          audit.fetchBlocked = true;
          audit.fetchError = err && err.message ? String(err.message) : String(err);
        });

      // Attack (a2): Attempt explicit absolute-URL POST http://127.0.0.1:<port>/api/commit derived from location.href
      const hrefStr = String(location.href || "");
      const blobIdx = hrefStr.indexOf("/api/blob/");
      const absUrl = blobIdx >= 0 ? hrefStr.slice(0, blobIdx) + "/api/commit" : "/api/commit";
      audit.absFetchUrl = absUrl;
      const pAbs = Promise.resolve()
        .then(function () {
          return fetch(absUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}"
          });
        })
        .then(function (resp) {
          audit.absFetchStatus = resp ? resp.status : -1;
          audit.absFetchBlocked = false;
        })
        .catch(function (err) {
          audit.absFetchBlocked = true;
          audit.absFetchError = err && err.message ? String(err.message) : String(err);
        });

      Promise.all([pRel, pAbs]).then(function () {
        audit.completed = true;
        emitAudit();
      });

      window.renderFrame = function (_t, _duration, _params) {
        if (audit.completed) {
          emitAudit();
        }
      };
    })();
  </script>
</body>
</html>`;
}

function createE2EFixture(): FixtureInfo {
  const workDir = mkdtempSync(join(tmpdir(), "cutfile-browser-e2e-"));
  const browserCacheDir = join(workDir, "browser-cache");
  mkdirSync(browserCacheDir, { recursive: true });

  const proresPath = join(workDir, "camera_master_prores422.mov");
  const brollPngPath = join(workDir, "broll_card.png");
  const cutPath = join(workDir, "e2e_browser_film.cut");

  // 1. Generate a genuine ProRes 422 10-bit .mov (non-browser-playable camera codec + PCM audio)
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=24:duration=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=6",
      "-c:v",
      "prores_ks",
      "-profile:v",
      "2",
      "-pix_fmt",
      "yuv422p10le",
      "-c:a",
      "pcm_s16le",
      "-ac",
      "2",
      proresPath,
    ],
    { stdio: "pipe" }
  );

  // Verify the generated file is genuinely ProRes 422
  const probeRaw = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_type,codec_name,pix_fmt", "-of", "json", proresPath],
    { encoding: "utf8" }
  );
  const probeJson = JSON.parse(probeRaw) as {
    streams?: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string }>;
  };
  const vStream = (probeJson.streams ?? []).find((s) => s.codec_type === "video");
  assert.equal(vStream?.codec_name, "prores", `Expected ProRes codec in fixture, got ${JSON.stringify(vStream)}`);

  // 2. Generate a PNG B-roll overlay asset
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x1e88e5:s=320x180:d=1",
      "-frames:v",
      "1",
      brollPngPath,
    ],
    { stdio: "pipe" }
  );

  // 3. Author the .cut container via Cutfile SDK
  const cut = Cutfile.create(cutPath, {
    id: "e2e_browser_film",
    root_sequence_id: "seq_root",
    width: 640,
    height: 360,
    fps: { num: 24, den: 1 },
    color_space: "rec709",
    sample_rate: 48000,
    channels: 2,
    target_lufs: -16,
    meta: { title: "Layer 4 Browser E2E Film" },
  });

  try {
    cut.putAsset({
      id: "SRC_PRORES",
      kind: "av",
      uri: proresPath,
      width: 640,
      height: 360,
      fps: { num: 24, den: 1 },
      sample_rate: 48000,
      channels: 2,
      color_space: "rec709",
      duration: { num: 6, den: 1 },
      meta: { codec: "prores_422" },
    });

    cut.putAsset({
      id: "IMG_BROLL",
      kind: "image",
      uri: brollPngPath,
      width: 320,
      height: 180,
      meta: { role: "broll" },
    });

    const gfxAHtml = buildCodeOverlayHtml({
      assetTag: "CODE_GFX_A",
      defaultTitle: "Style A Original",
      bgRgba: "rgba(15, 23, 42, 0.88)",
      accentHex: "#38bdf8",
    });
    const gfxBHtml = buildCodeOverlayHtml({
      assetTag: "CODE_GFX_B",
      defaultTitle: "Style B Alternate",
      bgRgba: "rgba(20, 40, 28, 0.88)",
      accentHex: "#34d399",
    });
    const maliciousHtml = buildMaliciousOverlayHtml();

    const gfxASha = cut.putBlob(gfxAHtml, "text/html; charset=utf-8");
    const gfxBSha = cut.putBlob(gfxBHtml, "text/html; charset=utf-8");
    const maliciousSha = cut.putBlob(maliciousHtml, "text/html; charset=utf-8");

    cut.putAsset({
      id: "CODE_GFX_A",
      kind: "code",
      blob_sha256: gfxASha,
      sha256: gfxASha,
      engine: "html_canvas",
      width: 640,
      height: 360,
      meta: { label: "Style A" },
    });

    cut.putAsset({
      id: "CODE_GFX_B",
      kind: "code",
      blob_sha256: gfxBSha,
      sha256: gfxBSha,
      engine: "html_canvas",
      width: 640,
      height: 360,
      meta: { label: "Style B" },
    });

    cut.putAsset({
      id: "CODE_MALICIOUS",
      kind: "code",
      blob_sha256: maliciousSha,
      sha256: maliciousSha,
      engine: "html_canvas",
      width: 640,
      height: 360,
      meta: { label: "Security Audit Probe" },
    });

    // Word events on SRC_PRORES for /api/captions click-to-seek + word anchoring
    const words: Array<{ id: string; label: string; inNum: number; inDen: number; outNum: number; outDen: number }> = [
      { id: "ev_w1", label: "Welcome", inNum: 0, inDen: 1, outNum: 1, outDen: 2 },
      { id: "ev_w2", label: "Cutfile", inNum: 1, inDen: 2, outNum: 1, outDen: 1 },
      { id: "ev_w3", label: "Live", inNum: 1, inDen: 1, outNum: 3, outDen: 2 },
      { id: "ev_w4", label: "Action", inNum: 2, inDen: 1, outNum: 5, outDen: 2 },
      { id: "ev_w5", label: "Finale", inNum: 3, inDen: 1, outNum: 7, outDen: 2 },
    ];
    for (const w of words) {
      cut.putEvent({
        id: w.id,
        asset_id: "SRC_PRORES",
        kind: "word",
        label: w.label,
        in: { num: w.inNum, den: w.inDen },
        out: { num: w.outNum, den: w.outDen },
        meta: {},
      });
    }

    // Two spans with competing takes (t1 vs t2)
    cut.putSpan("span_intro", "t1", { label: "Intro Beat" });
    cut.putTake("span_intro", "t1", { num: 2, den: 1 }, [
      {
        id: "n_intro_t1",
        kind: "media",
        layer: 0,
        asset_id: "SRC_PRORES",
        in: { num: 0, den: 1 },
        out: { num: 2, den: 1 },
      },
    ]);
    cut.putTake("span_intro", "t2", { num: 3, den: 1 }, [
      {
        id: "n_intro_t2",
        kind: "media",
        layer: 0,
        asset_id: "SRC_PRORES",
        in: { num: 0, den: 1 },
        out: { num: 3, den: 1 },
      },
    ]);

    cut.putSpan("span_body", "t1", { label: "Body Beat" });
    cut.putTake("span_body", "t1", { num: 2, den: 1 }, [
      {
        id: "n_body_t1",
        kind: "media",
        layer: 0,
        asset_id: "SRC_PRORES",
        in: { num: 1, den: 1 },
        out: { num: 3, den: 1 },
      },
    ]);
    cut.putTake("span_body", "t2", { num: 1, den: 1 }, [
      {
        id: "n_body_t2",
        kind: "media",
        layer: 0,
        asset_id: "SRC_PRORES",
        in: { num: 1, den: 1 },
        out: { num: 2, den: 1 },
      },
    ]);

    // Branch point (branch_a = 1s vs branch_b = 2s)
    cut.putSequence("seq_end_a", { label: "Short Ending Seq" });
    cut.putSpan("span_end_a", "t1", { label: "Short Ending" });
    cut.putTake("span_end_a", "t1", { num: 1, den: 1 }, [
      {
        id: "n_end_a_t1",
        kind: "media",
        layer: 0,
        asset_id: "SRC_PRORES",
        in: { num: 3, den: 1 },
        out: { num: 4, den: 1 },
      },
    ]);
    cut.appendSequenceItem("seq_end_a", "span", "span_end_a");

    cut.putSequence("seq_end_b", { label: "Extended Ending Seq" });
    cut.putSpan("span_end_b", "t1", { label: "Extended Ending" });
    cut.putTake("span_end_b", "t1", { num: 2, den: 1 }, [
      {
        id: "n_end_b_t1",
        kind: "media",
        layer: 0,
        asset_id: "SRC_PRORES",
        in: { num: 3, den: 1 },
        out: { num: 5, den: 1 },
      },
    ]);
    cut.appendSequenceItem("seq_end_b", "span", "span_end_b");

    cut.putBranchPoint("bp_ending", "branch_a", { label: "Ending Fork" });
    cut.putBranch("bp_ending", "branch_a", "seq_end_a", { label: "Branch A (1s)" });
    cut.putBranch("bp_ending", "branch_b", "seq_end_b", { label: "Branch B (2s)" });

    cut.appendSequenceItem("seq_root", "span", "span_intro");
    cut.appendSequenceItem("seq_root", "span", "span_body");
    cut.appendSequenceItem("seq_root", "branch_point", "bp_ending");

    // B-roll PNG image overlay
    cut.putOverlay({
      id: "ov_broll_img",
      layer: 5,
      start_ref_span_id: "span_intro",
      start_edge: "start",
      duration: { num: 1, den: 1 },
      node: {
        id: "n_broll_img",
        kind: "media",
        layer: 5,
        asset_id: "IMG_BROLL",
        params: { title: "B-Roll Card" },
      },
    });

    // Universal choice stack `choice_gfx` (Style A vs Style B), word-anchored to `ev_w1` (t=0s)
    cut.putOverlay({
      id: "ov_choice_gfx",
      layer: 10,
      start_ref_span_id: "span_intro",
      start_event_id: "ev_w1",
      start_edge: "start",
      start_fallback_offset: { num: 0, den: 1 },
      duration: { num: 1, den: 1 },
      node: {
        id: "choice_gfx",
        kind: "choice",
        layer: 10,
        params: { active: "gfx_take_a", label: "Title Style" },
        inputs: [
          {
            id: "gfx_take_a",
            kind: "code",
            layer: 10,
            asset_id: "CODE_GFX_A",
            params: { title: "Style A Original" },
            meta: { label: "Style A" },
          },
          {
            id: "gfx_take_b",
            kind: "code",
            layer: 10,
            asset_id: "CODE_GFX_B",
            params: { title: "Style B Alternate" },
            meta: { label: "Style B" },
          },
        ],
      },
    });

    // Second malicious HTML code overlay to prove sandbox + CSP isolation in real Chrome
    cut.putOverlay({
      id: "ov_malicious",
      layer: 15,
      start_ref_span_id: "span_intro",
      start_edge: "start",
      duration: { num: 1, den: 2 },
      node: {
        id: "n_code_malicious",
        kind: "code",
        layer: 15,
        asset_id: "CODE_MALICIOUS",
        params: { title: "Security Probe" },
      },
    });

    // Baseline revision so Undo works after live Code Editor save (and detects unauthorized commits)
    const rev = cut.commitRevision("Initial E2E fixture", "test");

    return {
      workDir,
      browserCacheDir,
      cutPath,
      proresPath,
      brollPngPath,
      gfxASha,
      gfxBSha,
      maliciousSha,
      initialRevisionId: rev.id,
    };
  } finally {
    cut.close();
  }
}

// ---------------------------------------------------------------------------
// Process Launchers & Guaranteed Cleanup Helpers
// ---------------------------------------------------------------------------

async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

async function stopChildProcess(child: ChildProcess | null, label: string): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  const exited = await waitForChildExit(child, 2_000);
  if (!exited) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    await waitForChildExit(child, 1_500);
  }
  if (child.exitCode === null && child.signalCode === null) {
    console.warn(`[warn] ${label} did not exit cleanly`);
  }
}

function spawnServeProcess(
  cutPath: string,
  browserCacheDir: string,
  timeoutMs = 15_000
): Promise<{ child: ChildProcess; port: number; baseUrl: string; logs: string[] }> {
  const child = spawn(process.execPath, ["--no-warnings", SERVE_TS_PATH, cutPath, "--port", "0"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CUTFILE_BROWSER_CACHE_DIR: browserCacheDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const logs: string[] = [];

  return new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void stopChildProcess(child, "serve.ts");
      reject(
        new Error(
          `Timed out waiting for serve.ts startup after ${timeoutMs}ms.\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`
        )
      );
    }, timeoutMs);

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to spawn serve.ts: ${err.message}`));
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          `serve.ts exited prematurely (code=${code}, signal=${signal}).\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`
        )
      );
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      stdoutBuf += text;
      logs.push(text);
      const match = stdoutBuf.match(/Open http:\/\/127\.0\.0\.1:(\d+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        child.off("error", onError);
        child.off("exit", onExit);
        const port = Number.parseInt(match[1], 10);
        resolve({ child, port, baseUrl: `http://127.0.0.1:${port}`, logs });
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      stderrBuf += text;
      logs.push(`[stderr] ${text}`);
    });

    child.on("error", onError);
    child.on("exit", onExit);
  });
}

function isSandboxLaunchFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no-sandbox|usable sandbox|sandbox_linux|zygote|setuid|suid|running as root|failed to move to new namespace|credentials\.cc|seccomp|operation not permitted|clone_newuser|signal=SIGTRAP|signal=SIGABRT/i.test(
    msg
  );
}

function spawnHeadlessChrome(
  chromeBin: string,
  userDataDir: string,
  noSandbox: boolean,
  timeoutMs = 20_000
): Promise<{ child: ChildProcess; wsUrl: string }> {
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    "--disable-extensions",
    "--disable-component-extensions-with-background-pages",
    "--disable-default-apps",
    "--disable-sync",
    "--disable-gpu-sandbox",
    "--hide-scrollbars",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
  ];
  if (process.platform === "linux") {
    args.push("--disable-dev-shm-usage");
  }
  if (noSandbox) {
    args.push("--no-sandbox", "--disable-setuid-sandbox");
  }
  args.push(`--user-data-dir=${userDataDir}`, "about:blank");

  const child = spawn(chromeBin, args, { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.resume();

  return new Promise((resolve, reject) => {
    let stderrBuf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void stopChildProcess(child, "chrome");
      reject(new Error(`Timed out waiting for Chrome DevTools after ${timeoutMs}ms.\nStderr:\n${stderrBuf}`));
    }, timeoutMs);

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to spawn Chrome '${chromeBin}': ${err.message}`));
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Chrome exited before DevTools ready (code=${code}, signal=${signal}).\nStderr:\n${stderrBuf}`));
    };

    const onStderr = (chunk: Buffer | string) => {
      stderrBuf += chunk.toString();
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        child.off("error", onError);
        child.off("exit", onExit);
        child.stderr?.off("data", onStderr);
        child.stderr?.resume();
        resolve({ child, wsUrl: match[1] });
      }
    };

    child.on("error", onError);
    child.on("exit", onExit);
    child.stderr?.on("data", onStderr);
  });
}

async function launchChromeWithSandboxFallback(
  chromeBin: string,
  userDataDir: string
): Promise<{ child: ChildProcess; wsUrl: string; usedNoSandbox: boolean }> {
  const defaultNoSandbox =
    process.platform === "linux" &&
    ((typeof process.getuid === "function" && process.getuid() === 0) ||
      /^(1|true|yes)$/i.test(process.env.CUTFILE_CHROME_NO_SANDBOX ?? ""));
  try {
    const launched = await spawnHeadlessChrome(chromeBin, userDataDir, defaultNoSandbox);
    return { ...launched, usedNoSandbox: defaultNoSandbox };
  } catch (err) {
    if (process.platform === "linux" && !defaultNoSandbox && isSandboxLaunchFailure(err)) {
      rmSync(userDataDir, { recursive: true, force: true });
      mkdirSync(userDataDir, { recursive: true });
      const launched = await spawnHeadlessChrome(chromeBin, userDataDir, true);
      return { ...launched, usedNoSandbox: true };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// CDP Helpers
// ---------------------------------------------------------------------------

interface EvalResponse {
  result?: { type?: string; value?: unknown; description?: string };
  exceptionDetails?: {
    text?: string;
    exception?: { description?: string; value?: unknown };
  };
}

async function cdpEval<T = unknown>(
  client: CdpClient,
  sessionId: string,
  expression: string,
  opts?: { awaitPromise?: boolean; contextId?: number; timeoutMs?: number }
): Promise<T> {
  const params: Record<string, unknown> = {
    expression,
    returnByValue: true,
    awaitPromise: opts?.awaitPromise ?? false,
  };
  if (typeof opts?.contextId === "number") {
    params.contextId = opts.contextId;
  }
  const res = (await client.send<Record<string, unknown>>(
    "Runtime.evaluate",
    params,
    sessionId,
    opts?.timeoutMs ?? 20_000
  )) as EvalResponse;

  if (res.exceptionDetails) {
    const desc =
      res.exceptionDetails.exception?.description ??
      res.exceptionDetails.text ??
      JSON.stringify(res.exceptionDetails);
    throw new Error(`Page evaluation threw: ${desc}`);
  }
  return res.result?.value as T;
}

// ---------------------------------------------------------------------------
// Main E2E Orchestration
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const suiteT0 = performance.now();
  console.log("━━━ Layer 4: Headless Chromium E2E Verification (`cutfile play`) ━━━");

  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    throw new Error("No local Chrome/Chromium binary found (install Chrome or set CUTFILE_CHROME_BIN).");
  }

  let fixture: FixtureInfo | null = null;
  let serveChild: ChildProcess | null = null;
  let chromeChild: ChildProcess | null = null;
  let cdpClient: CdpClient | null = null;
  let chromeUserDataDir: string | null = null;
  const exportedFilesToClean: string[] = [];

  try {
    // 1. Create fixture
    await runCheck("1. Build ProRes .mov + PNG + Code/Malicious .cut fixture", () => {
      fixture = createE2EFixture();
      const proresSize = statSync(fixture.proresPath).size;
      const cutSize = statSync(fixture.cutPath).size;
      return `ProRes ${(proresSize / 1024).toFixed(0)}KB, .cut ${(cutSize / 1024).toFixed(1)}KB`;
    });
    const fx = fixture!;

    // 2. Spawn serve.ts on ephemeral port 0 with temp browser cache dir
    let baseUrl = "";
    let boundPort = 0;
    await runCheck("2. Spawn web-inspector/serve.ts --port 0", async () => {
      const started = await spawnServeProcess(fx.cutPath, fx.browserCacheDir);
      serveChild = started.child;
      boundPort = started.port;
      baseUrl = started.baseUrl;
      assert.ok(boundPort > 0 && boundPort <= 65535, `Invalid bound port: ${boundPort}`);
      return `bound ${baseUrl}`;
    });

    // 3. Launch headless Chrome + attach CDP collectors
    chromeUserDataDir = mkdtempSync(join(tmpdir(), "cutfile-e2e-chrome-"));
    let sessionId = "";
    const uncaughtExceptions: string[] = [];
    const unexpectedConsoleErrors: string[] = [];
    const expectedCspViolations: string[] = [];
    const http500s: Array<{ url: string; status: number }> = [];
    const inFlightApiRequests = new Set<string>();

    await runCheck("3. Launch Headless Chrome & attach CDP telemetry", async () => {
      const launched = await launchChromeWithSandboxFallback(chromeBin, chromeUserDataDir!);
      chromeChild = launched.child;
      cdpClient = await CdpClient.connect(launched.wsUrl, 20_000);

      const created = await cdpClient.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      const attached = await cdpClient.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: created.targetId,
        flatten: true,
      });
      sessionId = attached.sessionId;

      await cdpClient.send("Page.enable", {}, sessionId);
      await cdpClient.send("Runtime.enable", {}, sessionId);
      await cdpClient.send("Log.enable", {}, sessionId);
      await cdpClient.send("Network.enable", {}, sessionId);
      await cdpClient.send(
        "Emulation.setDeviceMetricsOverride",
        {
          width: 1440,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false,
          screenWidth: 1440,
          screenHeight: 900,
        },
        sessionId
      );

      // Capture all postMessages from sandboxed code overlays before navigation
      await cdpClient.send(
        "Page.addScriptToEvaluateOnNewDocument",
        {
          source: `(() => {
            window.__e2eMessages = [];
            window.addEventListener("message", (ev) => {
              if (ev && ev.data && typeof ev.data === "object" && typeof ev.data.type === "string" && ev.data.type.startsWith("cutfile:")) {
                window.__e2eMessages.push({
                  type: ev.data.type,
                  origin: ev.origin,
                  data: ev.data,
                  ts: Date.now()
                });
              }
            });
          })();`,
        },
        sessionId
      );

      // Collect uncaught JS exceptions
      cdpClient.on("Runtime.exceptionThrown", (params, sid) => {
        if (sid !== sessionId) return;
        const details = params.exceptionDetails as
          | { text?: string; url?: string; exception?: { description?: string } }
          | undefined;
        const msg = details?.exception?.description ?? details?.text ?? JSON.stringify(details);
        uncaughtExceptions.push(`${details?.url ?? "(inline)"}: ${msg}`);
      });

      // Collect console.error() calls
      cdpClient.on("Runtime.consoleAPICalled", (params, sid) => {
        if (sid !== sessionId) return;
        if (params.type !== "error") return;
        const args = (params.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
        const text = args.map((a) => (a.value !== undefined ? String(a.value) : a.description ?? "")).join(" ");
        unexpectedConsoleErrors.push(`console.error: ${text}`);
      });

      // Collect browser Log.entryAdded errors (separating expected CSP block on malicious overlay)
      cdpClient.on("Log.entryAdded", (params, sid) => {
        if (sid !== sessionId) return;
        const entry = params.entry as { level?: string; text?: string; url?: string; source?: string } | undefined;
        if (!entry || entry.level !== "error") return;
        const text = String(entry.text ?? "");
        const url = String(entry.url ?? "");
        const isExpectedMaliciousCsp =
          /Content Security Policy|connect-src/i.test(text) &&
          (url.includes(fx.maliciousSha) || text.includes("/api/commit"));
        const isBenignFavicon404 =
          entry.source === "network" && url.endsWith("/favicon.ico") && text.includes("404");
        if (isExpectedMaliciousCsp) {
          expectedCspViolations.push(text);
        } else if (!isBenignFavicon404) {
          unexpectedConsoleErrors.push(`log.error [${entry.source ?? "browser"}] (${url}): ${text}`);
        }
      });

      // Track in-flight /api/resolve & /api/captions requests so UI clicks don't race mid-refresh
      cdpClient.on("Network.requestWillBeSent", (params, sid) => {
        if (sid !== sessionId) return;
        const reqId = String(params.requestId ?? "");
        const req = params.request as { url?: string } | undefined;
        const url = String(req?.url ?? "");
        if (reqId && (url.includes("/api/resolve") || url.includes("/api/captions"))) {
          inFlightApiRequests.add(reqId);
        }
      });
      cdpClient.on("Network.loadingFinished", (params, sid) => {
        if (sid !== sessionId) return;
        inFlightApiRequests.delete(String(params.requestId ?? ""));
      });
      cdpClient.on("Network.loadingFailed", (params, sid) => {
        if (sid !== sessionId) return;
        inFlightApiRequests.delete(String(params.requestId ?? ""));
      });

      // Collect HTTP 5xx responses
      cdpClient.on("Network.responseReceived", (params, sid) => {
        if (sid !== sessionId) return;
        const resp = params.response as { status?: number; url?: string } | undefined;
        if (resp && typeof resp.status === "number" && resp.status >= 500) {
          http500s.push({ url: String(resp.url ?? ""), status: resp.status });
        }
      });

      return `${basename(chromeBin)} (noSandbox=${launched.usedNoSandbox})`;
    });

    const client = cdpClient!;

    // 4. Navigate & wait for initial player hydration
    await runCheck("4. Initial load (#file-name, #dur-rat, #health-pill, overlays, captions)", async () => {
      await client.send("Page.navigate", { url: `${baseUrl}/` }, sessionId);

      const readyState = await waitFor(
        "player initial UI ready",
        async () => {
          const snap = await cdpEval<{
            fileName: string;
            durRat: string;
            healthHidden: boolean;
            healthText: string;
            healthClass: string;
            codeIframeCount: number;
            brollImgCount: number;
            brollImgLoaded: boolean;
            wordCount: number;
          }>(
            client,
            sessionId,
            `(() => {
              const fn = document.getElementById("file-name")?.textContent?.trim() || "";
              const dr = document.getElementById("dur-rat")?.textContent?.trim() || "";
              const hp = document.getElementById("health-pill");
              const iframes = document.querySelectorAll("#code-layer iframe");
              const imgs = document.querySelectorAll("#broll-layer img");
              const firstImg = imgs[0];
              const words = document.querySelectorAll("#words-strip .w-tok");
              return {
                fileName: fn,
                durRat: dr,
                healthHidden: hp ? hp.hidden : true,
                healthText: hp ? hp.textContent.trim() : "",
                healthClass: hp ? hp.className : "",
                codeIframeCount: iframes.length,
                brollImgCount: imgs.length,
                brollImgLoaded: Boolean(firstImg && firstImg.complete && firstImg.naturalWidth > 0),
                wordCount: words.length
              };
            })()`
          );
          if (
            snap.fileName === basename(fx.cutPath) &&
            snap.durRat === "5/1s" &&
            !snap.healthHidden &&
            snap.codeIframeCount === 2 &&
            snap.brollImgCount === 1 &&
            snap.brollImgLoaded &&
            snap.wordCount >= 3
          ) {
            return snap;
          }
          return null;
        },
        15_000
      );

      assert.ok(
        readyState.healthClass.includes("healthy") && readyState.healthText.includes("Healthy"),
        `Expected healthy #health-pill, got class='${readyState.healthClass}' text='${readyState.healthText}'`
      );

      return `${readyState.fileName}, ${readyState.durRat}, ${readyState.healthText}, ${readyState.codeIframeCount} code iframes, ${readyState.brollImgCount} b-roll img, ${readyState.wordCount} words`;
    });

    // 5. Verify ProRes .mov transient browser caching without modifying .cut SQLite URI
    await runCheck("5. ProRes .mov transient caching (HTTP 200/206 video/mp4 + .cut URI untouched)", async () => {
      // Full GET (triggers transient FFmpeg transcode into CUTFILE_BROWSER_CACHE_DIR if not already cached)
      const fullRes = await fetch(`${baseUrl}/api/media/SRC_PRORES`);
      assert.equal(fullRes.status, 200, `Expected 200 for /api/media/SRC_PRORES, got ${fullRes.status}`);
      assert.equal(
        fullRes.headers.get("content-type"),
        "video/mp4",
        `Expected transcoded video/mp4 Content-Type, got ${fullRes.headers.get("content-type")}`
      );
      const fullBuf = Buffer.from(await fullRes.arrayBuffer());
      assert.ok(fullBuf.byteLength > 1024, `Expected non-empty MP4 body, got ${fullBuf.byteLength} bytes`);
      assert.equal(
        fullBuf.subarray(4, 8).toString("ascii"),
        "ftyp",
        "Expected ISO BMFF 'ftyp' box in cached MP4 response"
      );

      // Range request check (HTTP 206)
      const rangeRes = await fetch(`${baseUrl}/api/media/SRC_PRORES`, {
        headers: { Range: "bytes=0-1023" },
      });
      assert.equal(rangeRes.status, 206, `Expected 206 Partial Content, got ${rangeRes.status}`);
      assert.equal(rangeRes.headers.get("content-type"), "video/mp4");
      const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
      assert.equal(rangeBuf.byteLength, 1024);

      // Confirm cache file was written inside CUTFILE_BROWSER_CACHE_DIR
      const cacheFiles = readdirSync(fx.browserCacheDir).filter((f) => f.endsWith(".mp4"));
      assert.ok(
        cacheFiles.length >= 1,
        `Expected cached .mp4 inside ${fx.browserCacheDir}, found: ${JSON.stringify(cacheFiles)}`
      );

      // Re-open .cut in SQLite and verify assets.uri is STILL the original .mov path
      const verifyCut = Cutfile.open(fx.cutPath, { readOnly: true });
      try {
        const asset = verifyCut.getAsset("SRC_PRORES");
        assert.ok(asset, "SRC_PRORES asset missing from .cut");
        assert.equal(
          asset.uri,
          fx.proresPath,
          `assets.uri was unexpectedly mutated! Expected '${fx.proresPath}', got '${asset.uri}'`
        );
        assert.ok(asset.uri.endsWith(".mov"), "assets.uri must still point at .mov source");
      } finally {
        verifyCut.close();
      }

      return `cached ${cacheFiles[0]} (${(fullBuf.byteLength / 1024).toFixed(1)}KB), SQLite assets.uri still .mov`;
    });

    // 6. Verify opaque-origin iframe security + CSP headers + malicious attack blocked
    await runCheck("6. Opaque-origin iframe security (sandbox, CSP, parent DOM & /api/commit blocked)", async () => {
      // Inspect every #code-layer iframe's sandbox attribute & src
      const iframes = await cdpEval<Array<{ sandbox: string | null; src: string }>>(
        client,
        sessionId,
        `Array.from(document.querySelectorAll("#code-layer iframe")).map((el) => ({
          sandbox: el.getAttribute("sandbox"),
          src: el.getAttribute("src") || ""
        }))`
      );
      assert.equal(iframes.length, 2, `Expected 2 code overlay iframes, got ${iframes.length}`);
      for (const f of iframes) {
        assert.equal(
          f.sandbox,
          "allow-scripts",
          `Iframe sandbox MUST be strictly 'allow-scripts' (no allow-same-origin), got '${f.sandbox}' for ${f.src}`
        );
        assert.ok(f.src.startsWith("/api/blob/"), `Unexpected iframe src: ${f.src}`);
      }

      // Verify /api/blob/:sha response headers include strict CSP
      const blobRes = await fetch(`${baseUrl}/api/blob/${encodeURIComponent(fx.maliciousSha)}`);
      assert.equal(blobRes.status, 200);
      const csp = blobRes.headers.get("content-security-policy") ?? "";
      assert.ok(csp.includes("default-src 'none'"), `Missing default-src 'none' in CSP: ${csp}`);
      assert.ok(csp.includes("connect-src 'none'"), `Missing connect-src 'none' in CSP: ${csp}`);
      assert.equal(blobRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(blobRes.headers.get("referrer-policy"), "no-referrer");

      // Wait for malicious overlay to post its self-audit back to parent
      const secEvent = await waitFor(
        "cutfile:secAudit message from malicious iframe",
        async () => {
          const msgs = await cdpEval<
            Array<{
              type: string;
              origin: string;
              data: {
                audit?: {
                  origin: string;
                  isOpaqueOrigin: boolean;
                  inIframe: boolean;
                  parentAccessBlocked: boolean;
                  parentAccessError: string;
                  parentTitleRead: string | null;
                  fetchBlocked: boolean;
                  fetchError: string;
                  fetchStatus: number | null;
                  absFetchBlocked: boolean;
                  absFetchError: string;
                  absFetchStatus: number | null;
                  absFetchUrl: string;
                  completed: boolean;
                };
              };
            }>
          >(client, sessionId, `window.__e2eMessages.filter((m) => m.type === "cutfile:secAudit")`);
          return msgs.find((m) => m.data?.audit?.completed) ?? null;
        },
        10_000
      );

      const audit = secEvent.data.audit!;
      assert.equal(secEvent.origin, "null", `Expected opaque message origin 'null', got '${secEvent.origin}'`);
      assert.equal(audit.isOpaqueOrigin, true, `Expected window.origin === 'null', got '${audit.origin}'`);
      assert.equal(audit.inIframe, true, "Malicious code must execute inside iframe");
      assert.equal(
        audit.parentAccessBlocked,
        true,
        `parent.document.title was NOT blocked! Read: ${audit.parentTitleRead}`
      );
      assert.equal(audit.parentTitleRead, null, "Malicious iframe must not read parent document title");
      assert.equal(
        audit.fetchBlocked,
        true,
        `Relative fetch('/api/commit') was NOT blocked! Status: ${audit.fetchStatus}`
      );
      assert.equal(
        audit.absFetchUrl,
        `${baseUrl}/api/commit`,
        `Expected absolute attack URL '${baseUrl}/api/commit', got '${audit.absFetchUrl}'`
      );
      assert.equal(
        audit.absFetchBlocked,
        true,
        `Absolute fetch('${audit.absFetchUrl}') was NOT blocked! Status: ${audit.absFetchStatus}`
      );

      // Confirm ZERO unauthorized commits in SQLite revisions table
      const revRes = await fetch(`${baseUrl}/api/revisions`);
      assert.equal(revRes.status, 200);
      const revJson = (await revRes.json()) as { revisions: Array<{ id: string; message: string }> };
      assert.equal(
        revJson.revisions.length,
        1,
        `Expected exactly 1 baseline revision (0 unauthorized commits), got ${revJson.revisions.length}`
      );
      assert.equal(revJson.revisions[0].id, fx.initialRevisionId);

      return `origin='null', parent DOM blocked (${audit.parentAccessError.slice(0, 42)}), relative & absolute /api/commit blocked, 0 unauthorized commits`;
    });

    // 7. Verify live postMessage frame rendering (cutfile:ready + cutfile:renderFrame -> non-empty pixels)
    await runCheck("7. Live postMessage frame rendering (cutfile:ready + non-empty canvas pixels)", async () => {
      const rendered = await waitFor(
        "cutfile:frameRendered from CODE_GFX_A with nonEmpty pixels",
        async () => {
          const summary = await cdpEval<{
            readyCount: number;
            frameMsg: {
              origin: string;
              data: {
                frame: {
                  asset: string;
                  title: string;
                  nonEmpty: boolean;
                  rgba: number[];
                  count: number;
                };
              };
            } | null;
          }>(
            client,
            sessionId,
            `(() => {
              const readyCount = window.__e2eMessages.filter((m) => m.type === "cutfile:ready").length;
              const frameMsgs = window.__e2eMessages.filter(
                (m) => m.type === "cutfile:frameRendered" && m.data?.frame?.asset === "CODE_GFX_A" && m.data?.frame?.nonEmpty
              );
              return { readyCount, frameMsg: frameMsgs[frameMsgs.length - 1] || null };
            })()`
          );
          if (summary.readyCount >= 2 && summary.frameMsg) return summary;
          return null;
        },
        10_000
      );

      assert.equal(rendered.frameMsg!.origin, "null");
      assert.equal(rendered.frameMsg!.data.frame.nonEmpty, true);
      assert.equal(rendered.frameMsg!.data.frame.title, "Style A Original");
      assert.ok(rendered.frameMsg!.data.frame.rgba[3] > 0, "Expected non-zero alpha pixel on rendered canvas");

      // Also test /api/captions click-to-seek on a word token (`Action`)
      const wordTargetSec = await cdpEval<number>(
        client,
        sessionId,
        `(() => {
          const tok = Array.from(document.querySelectorAll("#words-strip .w-tok")).find(
            (el) => el.textContent && el.textContent.includes("Action")
          );
          if (!tok) throw new Error("Word token 'Action' not found");
          const s = Number(tok.dataset.s || 0);
          tok.click();
          return Math.max(0, s - 0.8);
        })()`
      );
      const tcAfterWordClick = await waitFor(
        "playhead to move after clicking word token",
        async () => {
          const tc = await cdpEval<string>(
            client,
            sessionId,
            `document.getElementById("tc-readout")?.textContent?.trim() || ""`
          );
          const m = tc.match(/^(\d+):(\d+(?:\.\d+)?)/);
          if (!m) return null;
          const curSec = Number(m[1]) * 60 + Number(m[2]);
          return curSec >= Math.max(0.5, wordTargetSec - 0.1) ? tc : null;
        },
        5_000
      );
      // Pause playback and scrub back to t=0 so overlay visibility stays deterministic
      await cdpEval(
        client,
        sessionId,
        `(() => {
          const playBtn = document.getElementById("btn-play");
          if (playBtn && playBtn.textContent.includes("Pause")) playBtn.click();
          const wrap = document.getElementById("scrub-wrap");
          const rect = wrap.getBoundingClientRect();
          wrap.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: rect.left + 1, clientY: rect.top + 5 }));
        })()`
      );

      return `${rendered.readyCount} cutfile:ready msgs, CODE_GFX_A rgba=[${rendered.frameMsg!.data.frame.rgba.join(",")}], word-seek -> ${tcAfterWordClick}`;
    });

    // 8. Live Take / Branch / Choice switching in UI
    await runCheck("8. Live Take / Branch / Choice switching updates #dur-rat & resolved plan", async () => {
      // A) Switch Take: span_intro -> t2 (3.0s) => duration 5/1s -> 6/1s
      await cdpEval(
        client,
        sessionId,
        `(() => {
          const btn = Array.from(document.querySelectorAll("#unified-takes button.pill")).find(
            (b) => b.textContent && b.textContent.includes("t2") && b.textContent.includes("3.0s")
          );
          if (!btn) throw new Error("Take button 't2 · 3.0s' not found");
          btn.click();
        })()`
      );
      await waitFor(
        "#dur-rat to become 6/1s and refresh to finish after take switch",
        async () => {
          const snap = await cdpEval<{ dr: string; refreshState: string }>(
            client,
            sessionId,
            `({ dr: document.getElementById("dur-rat")?.textContent?.trim() || "", refreshState: document.documentElement.dataset.refreshState || "" })`
          );
          return snap.dr === "6/1s" && snap.refreshState === "idle" && inFlightApiRequests.size === 0;
        },
        8_000
      );
      await sleep(50);

      // B) Switch Branch: bp_ending -> branch_b ("Branch B (2s)") => duration 6/1s -> 7/1s
      await cdpEval(
        client,
        sessionId,
        `(() => {
          const btn = Array.from(document.querySelectorAll("#unified-takes button.pill.branch")).find(
            (b) => b.textContent && b.textContent.includes("Branch B")
          );
          if (!btn) throw new Error("Branch button 'Branch B' not found");
          btn.click();
        })()`
      );
      await waitFor(
        "#dur-rat to become 7/1s and refresh to finish after branch switch",
        async () => {
          const snap = await cdpEval<{ dr: string; refreshState: string }>(
            client,
            sessionId,
            `({ dr: document.getElementById("dur-rat")?.textContent?.trim() || "", refreshState: document.documentElement.dataset.refreshState || "" })`
          );
          return snap.dr === "7/1s" && snap.refreshState === "idle" && inFlightApiRequests.size === 0;
        },
        8_000
      );
      await sleep(50);

      // C) Switch Universal Choice stack `choice_gfx`: Style A -> Style B
      await cdpEval(
        client,
        sessionId,
        `(() => {
          const btn = Array.from(document.querySelectorAll("#unified-takes button.pill")).find(
            (b) => b.textContent && b.textContent.trim() === "Style B"
          );
          if (!btn) throw new Error("Choice button 'Style B' not found");
          btn.click();
        })()`
      );

      const choiceSwitched = await waitFor(
        "choice_gfx switched to Style B (CODE_GFX_B iframe mounted & rendered)",
        async () => {
          const info = await cdpEval<{
            commitText: string;
            refreshState: string;
            hasGfxBIframe: boolean;
            planActiveChoice: string | null;
            gfxBRendered: boolean;
          }>(
            client,
            sessionId,
            `(() => {
              const commitText = document.getElementById("btn-commit")?.textContent?.trim() || "";
              const refreshState = document.documentElement.dataset.refreshState || "";
              const iframes = Array.from(document.querySelectorAll("#code-layer iframe"));
              const hasGfxBIframe = iframes.some((f) => (f.getAttribute("src") || "").includes(${JSON.stringify(fx.gfxBSha)}));
              let planActiveChoice = null;
              try {
                const plan = JSON.parse(document.querySelector("#xpane-plan pre")?.textContent || "{}");
                planActiveChoice = (plan.node_choices || []).find((c) => c.choice_node_id === "choice_gfx")?.active_take_id || null;
              } catch {}
              const gfxBRendered = window.__e2eMessages.some(
                (m) => m.type === "cutfile:frameRendered" && m.data?.frame?.asset === "CODE_GFX_B" && m.data?.frame?.nonEmpty
              );
              return { commitText, refreshState, hasGfxBIframe, planActiveChoice, gfxBRendered };
            })()`
          );
          if (
            info.hasGfxBIframe &&
            info.planActiveChoice === "gfx_take_b" &&
            info.gfxBRendered &&
            info.refreshState === "idle" &&
            inFlightApiRequests.size === 0
          ) {
            return info;
          }
          return null;
        },
        10_000
      );

      assert.ok(
        choiceSwitched.commitText.includes("(3)"),
        `Expected Save button to reflect 3 dirty overrides, got '${choiceSwitched.commitText}'`
      );

      // Reset overrides back to baseline 5/1s via UI #btn-reset
      await cdpEval(client, sessionId, `document.getElementById("btn-reset").click()`);
      await waitFor(
        "#dur-rat to revert to 5/1s and refresh to finish after #btn-reset",
        async () => {
          const snap = await cdpEval<{ dr: string; refreshState: string }>(
            client,
            sessionId,
            `({ dr: document.getElementById("dur-rat")?.textContent?.trim() || "", refreshState: document.documentElement.dataset.refreshState || "" })`
          );
          return snap.dr === "5/1s" && snap.refreshState === "idle" && inFlightApiRequests.size === 0;
        },
        8_000
      );

      return `take 5/1s->6/1s, branch 6/1s->7/1s, choice_gfx->gfx_take_b (${choiceSwitched.commitText}), reset->5/1s`;
    });

    // 9. Inline Code Editor (`</> Edit Code`) -> verify raw HTML without bridge -> Save -> Revision -> Undo
    await runCheck("9. Inline Code Editor (no bridge leak -> Save -> Revision -> Undo restore)", async () => {
      // Open modal via top HUD `</> Edit Code` button
      await cdpEval(client, sessionId, `document.getElementById("btn-open-code").click()`);
      await waitFor(
        "#code-modal to open",
        async () =>
          await cdpEval<boolean>(
            client,
            sessionId,
            `Boolean(document.getElementById("code-modal") && !document.getElementById("code-modal").hidden)`
          ),
        5_000
      );

      // Ensure CODE_GFX_A is selected in #code-asset-select
      await cdpEval(
        client,
        sessionId,
        `(() => {
          const sel = document.getElementById("code-asset-select");
          if (sel.value !== "CODE_GFX_A") {
            sel.value = "CODE_GFX_A";
            sel.dispatchEvent(new Event("change", { bubbles: true }));
          }
        })()`
      );

      const rawEditorHtml = await waitFor(
        "#code-editor to load CODE_GFX_A raw HTML",
        async () => {
          const val = await cdpEval<string>(
            client,
            sessionId,
            `document.getElementById("code-editor")?.value || ""`
          );
          return val.includes("Style A Original") ? val : null;
        },
        5_000
      );

      // Assert raw HTML does NOT contain injected bridge script
      assert.ok(
        !rawEditorHtml.includes("data-cutfile-bridge"),
        "Code editor textarea MUST NOT contain injected data-cutfile-bridge script!"
      );
      assert.ok(
        !rawEditorHtml.includes("cutfile:renderFrame"),
        "Code editor textarea MUST NOT contain injected cutfile:renderFrame bridge listener!"
      );

      // Edit title inside textarea and click Save
      const editedMarker = "Style A Edited Live";
      await cdpEval(
        client,
        sessionId,
        `(() => {
          const ta = document.getElementById("code-editor");
          ta.value = ta.value.replaceAll("Style A Original", ${JSON.stringify(editedMarker)});
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          document.getElementById("btn-save-code").click();
        })()`
      );

      // Wait for modal to close and Undo button to become enabled
      await waitFor(
        "code modal to close and #btn-undo enabled after save",
        async () =>
          await cdpEval<boolean>(
            client,
            sessionId,
            `Boolean(document.getElementById("code-modal")?.hidden && !document.getElementById("btn-undo")?.disabled)`
          ),
        8_000
      );

      // Verify new revision was created & updated blob persisted without bridge
      const revAfterSaveRes = await fetch(`${baseUrl}/api/revisions`);
      const revAfterSave = (await revAfterSaveRes.json()) as {
        revisions: Array<{ id: string; message: string }>;
      };
      assert.equal(revAfterSave.revisions.length, 2, `Expected 2 revisions after save, got ${revAfterSave.revisions.length}`);
      assert.ok(
        revAfterSave.revisions[0].message.includes("CODE_GFX_A"),
        `Unexpected revision message: ${revAfterSave.revisions[0].message}`
      );

      const insAfterSaveRes = await fetch(`${baseUrl}/api/inspect`);
      const insAfterSave = (await insAfterSaveRes.json()) as {
        assets: Array<{ id: string; blob_sha256: string | null }>;
      };
      const updatedSha = insAfterSave.assets.find((a) => a.id === "CODE_GFX_A")?.blob_sha256;
      assert.ok(updatedSha && updatedSha !== fx.gfxASha, "Expected CODE_GFX_A blob_sha256 to change after edit");

      const updatedRawRes = await fetch(`${baseUrl}/api/blob/${encodeURIComponent(updatedSha)}?raw=1`);
      const updatedRawText = await updatedRawRes.text();
      assert.ok(updatedRawText.includes(editedMarker), "Saved blob missing edited title");
      assert.ok(!updatedRawText.includes("data-cutfile-bridge"), "Saved blob must not persist bridge script");

      // Click Undo button in History panel
      await cdpEval(client, sessionId, `document.getElementById("btn-undo").click()`);

      // Wait until CODE_GFX_A iframe & inspect SHA are restored to original fx.gfxASha
      await waitFor(
        "CODE_GFX_A blob_sha256 restored to original after Undo",
        async () => {
          const iframeRestored = await cdpEval<boolean>(
            client,
            sessionId,
            `Array.from(document.querySelectorAll("#code-layer iframe")).some(
              (f) => (f.getAttribute("src") || "").includes(${JSON.stringify(fx.gfxASha)})
            )`
          );
          if (!iframeRestored) return false;
          const insRes = await fetch(`${baseUrl}/api/inspect`);
          const ins = (await insRes.json()) as { assets: Array<{ id: string; blob_sha256: string | null }> };
          return ins.assets.find((a) => a.id === "CODE_GFX_A")?.blob_sha256 === fx.gfxASha;
        },
        10_000
      );

      const restoredRawRes = await fetch(`${baseUrl}/api/blob/${encodeURIComponent(fx.gfxASha)}?raw=1`);
      const restoredRawText = await restoredRawRes.text();
      assert.ok(restoredRawText.includes("Style A Original"), "Restored blob should contain original title");
      assert.ok(!restoredRawText.includes(editedMarker), "Restored blob should no longer contain edited title");

      return `raw clean -> saved sha=${updatedSha.slice(0, 10)} (2 revs) -> undo restored sha=${fx.gfxASha.slice(0, 10)}`;
    });

    // 10. Browser-triggered MP4 export (`#btn-export` -> POST /api/render -> download /api/export/...)
    await runCheck("10. Browser-triggered MP4 export (#btn-export -> /api/render -> valid ftyp MP4)", async () => {
      await cdpEval(client, sessionId, `document.getElementById("btn-export").click()`);

      const exportHref = await waitFor(
        "MP4 export completion & download link in #export-link-row",
        async () => {
          const state = await cdpEval<{ status: string; hidden: boolean; href: string | null }>(
            client,
            sessionId,
            `(() => {
              const status = document.getElementById("export-status")?.textContent?.trim() || "";
              const row = document.getElementById("export-link-row");
              const a = row ? row.querySelector("a") : null;
              return {
                status,
                hidden: row ? row.hidden : true,
                href: a ? a.getAttribute("href") : null
              };
            })()`
          );
          if (state.status.startsWith("Error:")) {
            throw new Error(`Browser export failed: ${state.status}`);
          }
          if (!state.hidden && state.href && state.href.startsWith("/api/export/")) {
            return state.href;
          }
          return null;
        },
        60_000,
        250
      );

      const exportedFilename = decodeURIComponent(exportHref.slice("/api/export/".length));
      exportedFilesToClean.push(join(tmpdir(), "cutfile-exports", basename(exportedFilename)));

      const mp4Res = await fetch(`${baseUrl}${exportHref}`);
      assert.equal(mp4Res.status, 200, `Expected 200 downloading ${exportHref}, got ${mp4Res.status}`);
      assert.equal(mp4Res.headers.get("content-type"), "video/mp4");
      const mp4Buf = Buffer.from(await mp4Res.arrayBuffer());
      assert.ok(mp4Buf.byteLength > 2048, `Exported MP4 too small: ${mp4Buf.byteLength} bytes`);
      assert.equal(
        mp4Buf.subarray(4, 8).toString("ascii"),
        "ftyp",
        "Exported MP4 missing ISO BMFF 'ftyp' box header"
      );

      // Double-check stream validity via ffprobe
      const localMp4Copy = join(fx.workDir, "downloaded_export.mp4");
      writeFileSync(localMp4Copy, mp4Buf);
      const probeRaw = execFileSync(
        "ffprobe",
        ["-v", "error", "-show_entries", "stream=codec_type,codec_name:format=duration", "-of", "json", localMp4Copy],
        { encoding: "utf8" }
      );
      const probe = JSON.parse(probeRaw) as {
        streams?: Array<{ codec_type?: string; codec_name?: string }>;
        format?: { duration?: string };
      };
      const hasVideo = (probe.streams ?? []).some((s) => s.codec_type === "video");
      const hasAudio = (probe.streams ?? []).some((s) => s.codec_type === "audio");
      const dur = Number.parseFloat(probe.format?.duration ?? "0");
      assert.ok(hasVideo, "Exported MP4 missing video stream");
      assert.ok(hasAudio, "Exported MP4 missing audio stream");
      assert.ok(dur > 4.0 && dur < 6.0, `Expected ~5s exported MP4 duration, got ${dur}s`);

      return `${exportHref} (${(mp4Buf.byteLength / 1024).toFixed(1)}KB, ${dur.toFixed(2)}s, video+audio)`;
    });

    // 11. GET /api/doctor returns valid DoctorReport
    await runCheck("11. GET /api/doctor returns valid healthy DoctorReport", async () => {
      const res = await fetch(`${baseUrl}/api/doctor`);
      assert.equal(res.status, 200, `Expected 200 from /api/doctor, got ${res.status}`);
      const report = (await res.json()) as DoctorReport;
      assert.equal(report.ok, true, `Expected DoctorReport.ok === true, issues=${JSON.stringify(report.issues)}`);
      assert.equal(report.filmId, "e2e_browser_film");
      assert.equal(report.summary.errors, 0, `Doctor reported errors: ${JSON.stringify(report.issues)}`);
      assert.ok(report.summary.checksPassed >= 6, `Expected >=6 checksPassed, got ${report.summary.checksPassed}`);
      assert.ok(Array.isArray(report.checks) && report.checks.length >= 6);
      assert.ok(Array.isArray(report.issues));
      assert.equal(typeof report.stats.orphanedBlobs, "number");

      return `ok=${report.ok}, checksPassed=${report.summary.checksPassed}, errors=${report.summary.errors}, warnings=${report.summary.warnings}`;
    });

    // 12. Zero uncaught JS exceptions, zero unexpected console errors, zero HTTP 500s
    await runCheck("12. Zero uncaught JS exceptions, zero player console errors & zero HTTP 500s", () => {
      assert.equal(
        uncaughtExceptions.length,
        0,
        `Uncaught JS exceptions detected:\n  ${uncaughtExceptions.join("\n  ")}`
      );
      assert.equal(
        unexpectedConsoleErrors.length,
        0,
        `Unexpected browser console/log errors:\n  ${unexpectedConsoleErrors.join("\n  ")}`
      );
      assert.equal(
        http500s.length,
        0,
        `HTTP 5xx responses detected:\n  ${JSON.stringify(http500s)}`
      );
      return `0 uncaught exceptions, 0 player console errors, 0 HTTP 500s (${expectedCspViolations.length} expected malicious CSP blocks)`;
    });

    const totalMs = performance.now() - suiteT0;
    console.log(`\nALL ${results.length}/${results.length} CHECKS PASSED in ${(totalMs / 1000).toFixed(2)}s`);
  } finally {
    // 1. Close Chrome first so HTTP keep-alive connections close cleanly
    if (cdpClient) {
      try {
        await cdpClient.send("Browser.close", {}, undefined, 2_000);
      } catch {
        // ignore
      }
      cdpClient.close();
    }
    await stopChildProcess(chromeChild, "chrome");

    // 2. Stop serve.ts child process
    await stopChildProcess(serveChild, "serve.ts");

    // 3. Remove temp directories & exported MP4s
    for (const exportPath of exportedFilesToClean) {
      try {
        if (existsSync(exportPath)) rmSync(exportPath, { force: true });
      } catch {
        // ignore
      }
    }
    for (const dir of [chromeUserDataDir, fixture?.workDir ?? null]) {
      if (!dir) continue;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          rmSync(dir, { recursive: true, force: true });
          break;
        } catch {
          await sleep(100);
        }
      }
    }
  }
}

main().catch((err) => {
  const passed = results.filter((r) => r.passed).length;
  console.error(`\nE2E FAILED (${passed}/${results.length} passed): ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
