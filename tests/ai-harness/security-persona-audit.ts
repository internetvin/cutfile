/**
 * Cutfile (.cut) AI Pre-Launch Harness — Layer 5: Automated Security & Multi-Persona Pre-Launch Audit
 *
 * Run:
 *   node --no-warnings tests/ai-harness/security-persona-audit.ts
 *
 * Automated pre-launch checks across 4 critical personas:
 *   1. Security Reviewer Persona (serve.ts CSP/nosniff/bridge-strip/NUL-byte, player.js sandbox,
 *      Blender CLI --trust gate, blender.ts path traversal & nodeId sanitization, doctor.ts exfil URLs)
 *   2. Cross-Platform (Windows/Linux/macOS) Persona (zero POSIX-only rm shell calls, zero broken
 *      new URL(import.meta.url).pathname, zero duplicate JSON keys in package.json, zero dead inspector JS)
 *   3. NLE Editor Persona (J/L cuts, B-roll overlay compositing, audio+video retiming, relink+pack,
 *      OTIO/FCPXML/SRT handoff exports)
 *   4. Motion Designer Persona (window.renderFrame contract in author.ts & doctor.ts, embedded font
 *      @font-face CSS injection, shared ChromiumRendererSession support)
 */

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve as pathResolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { addBeat, addBrollOverlay, addCodeOverlay } from "../../ts/author.ts";
import {
  embedBlenderRecipe,
  renderBlenderNode,
  resolveFilePath,
  sanitizeRenderNodeId,
} from "../../ts/blender.ts";
import { compileAudioInRam, encodeWav16 } from "../../ts/compile-audio.ts";
import { compileVideo } from "../../ts/compile-video.ts";
import { diagnoseCutfile } from "../../ts/doctor.ts";
import { exportFcpxml, exportOtio, exportSrt } from "../../ts/export.ts";
import { embedFont, generateFontFaceCSS, injectFontCSSIntoHTML, listEmbeddedFonts } from "../../ts/fonts.ts";
import { packFilm, relinkFilm } from "../../ts/pack.ts";
import { RationalTime } from "../../ts/rational.ts";
import { ChromiumRendererSession } from "../../ts/render-chromium.ts";
import { resolveFilm } from "../../ts/resolve.ts";
import { Cutfile } from "../../ts/store.ts";
import type { FilmConfig } from "../../ts/types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = pathResolve(__dirname, "..", "..");

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency Async Persona Harness
// ---------------------------------------------------------------------------

interface AuditResult {
  persona: string;
  name: string;
  passed: boolean;
  ms: number;
  detail?: string;
  error?: unknown;
}

const auditResults: AuditResult[] = [];
let currentPersona = "";

async function persona(name: string, fn: () => Promise<void> | void): Promise<void> {
  currentPersona = name;
  console.log(`\n━━━ ${name} ━━━`);
  await fn();
}

async function check(name: string, fn: () => Promise<string | void> | string | void): Promise<void> {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const ms = performance.now() - t0;
    auditResults.push({ persona: currentPersona, name, passed: true, ms, detail: detail ?? undefined });
    const suffix = detail ? ` — ${detail}` : "";
    console.log(`  [PASS] ${name} (${ms.toFixed(1)}ms)${suffix}`);
  } catch (error) {
    const ms = performance.now() - t0;
    auditResults.push({ persona: currentPersona, name, passed: false, ms, error });
    console.error(`  [FAIL] ${name} (${ms.toFixed(1)}ms)`);
    console.error(`         ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }
}

function makeDefaultFilm(id: string): Omit<FilmConfig, "schema_version"> {
  return {
    id,
    root_sequence_id: "seq_root",
    width: 1920,
    height: 1080,
    fps: { num: 24000, den: 1001 },
    color_space: "rec709",
    sample_rate: 48000,
    channels: 2,
    target_lufs: -14.0,
    meta: { title: id },
  };
}

/** Recursively collect source files in a directory by extension. */
function collectSourceFiles(dir: string, exts: Set<string>): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectSourceFiles(full, exts));
    } else if (exts.has(extname(entry).toLowerCase())) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Strict raw-text JSON duplicate key detector (catches duplicate object keys that JSON.parse silently drops).
 */
function findDuplicateJsonKeys(raw: string): string[] {
  const duplicates: string[] = [];
  let i = 0;
  const n = raw.length;

  const skipWs = () => {
    while (i < n && /\s/.test(raw[i])) i++;
  };

  const readString = (): string => {
    assert.equal(raw[i], '"', `Expected '"' at offset ${i}`);
    i++;
    let out = "";
    while (i < n) {
      const ch = raw[i++];
      if (ch === "\\") {
        if (i < n) {
          out += raw[i++];
        }
      } else if (ch === '"') {
        return out;
      } else {
        out += ch;
      }
    }
    throw new Error("Unterminated JSON string");
  };

  const parseValue = (pathPrefix: string): void => {
    skipWs();
    if (i >= n) return;
    const ch = raw[i];
    if (ch === "{") {
      i++;
      const seen = new Set<string>();
      skipWs();
      if (raw[i] === "}") {
        i++;
        return;
      }
      while (i < n) {
        skipWs();
        const key = readString();
        const fullKey = pathPrefix ? `${pathPrefix}.${key}` : key;
        if (seen.has(key)) {
          duplicates.push(fullKey);
        } else {
          seen.add(key);
        }
        skipWs();
        assert.equal(raw[i], ":", `Expected ':' after key '${fullKey}'`);
        i++;
        parseValue(fullKey);
        skipWs();
        if (raw[i] === ",") {
          i++;
          continue;
        }
        if (raw[i] === "}") {
          i++;
          return;
        }
        throw new Error(`Unexpected token '${raw[i]}' in object at offset ${i}`);
      }
    } else if (ch === "[") {
      i++;
      skipWs();
      if (raw[i] === "]") {
        i++;
        return;
      }
      let idx = 0;
      while (i < n) {
        parseValue(`${pathPrefix}[${idx++}]`);
        skipWs();
        if (raw[i] === ",") {
          i++;
          continue;
        }
        if (raw[i] === "]") {
          i++;
          return;
        }
        throw new Error(`Unexpected token '${raw[i]}' in array at offset ${i}`);
      }
    } else if (ch === '"') {
      readString();
    } else {
      while (i < n && !/[\s,\}\]]/.test(raw[i])) i++;
    }
  };

  parseValue("");
  return duplicates;
}

/** Start web-inspector/serve.ts on an ephemeral port (0) and return baseUrl + stop(). */
async function startInspectorServer(
  cutPath: string
): Promise<{ baseUrl: string; stop: () => Promise<void> }> {
  const serveScript = join(REPO_ROOT, "web-inspector", "serve.ts");
  const child = spawn(process.execPath, ["--no-warnings", serveScript, cutPath, "--port", "0", "--host", "127.0.0.1"], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderrBuf = "";

  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out waiting for serve.ts startup.\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`));
    }, 10000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const m = stdoutBuf.match(/Open\s+(http:\/\/127\.0\.0\.1:\d+)/);
      if (m) {
        clearTimeout(timeout);
        resolve(m[1]);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      reject(new Error(`serve.ts exited prematurely (code=${code}, signal=${signal}).\nstderr: ${stderrBuf}`));
    });
  });

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.killed) return;
    await new Promise<void>((resolve) => {
      const killer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(killer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killer);
        resolve();
      }
    });
  };

  return { baseUrl, stop };
}

// ---------------------------------------------------------------------------
// 1. Security Reviewer Persona
// ---------------------------------------------------------------------------

await persona("Persona 1: Security Reviewer", async () => {
  await check("serve.ts sets strict CSP, nosniff, strips bridge scripts on /api/blob/update & rejects NUL-byte URIs", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_sec_serve_"));
    const cutPath = join(tmpDir, "sec_test.cut");

    const validHtml = `<!doctype html><html><body style="background:transparent"><div id="t">OK</div><script>
window.renderFrame = function(t, duration, params) { document.getElementById("t").textContent = String(t); };
</script></body></html>`;

    let htmlSha = "";
    const f = Cutfile.create(cutPath, makeDefaultFilm("sec_serve"));
    try {
      htmlSha = f.putBlob(validHtml, "text/html; charset=utf-8");
      f.putAsset({
        id: "code_sec",
        kind: "code",
        blob_sha256: htmlSha,
        sha256: htmlSha,
        engine: "html_canvas",
      });
      // Asset with embedded NUL byte in URI to verify server-side URI sanitization
      f.putAsset({
        id: "media_nul",
        kind: "video",
        uri: "clips/evil\0.mp4",
      });
      f.putSpan("s1", "t1");
      f.putTake("s1", "t1", new RationalTime(2, 1), [
        { id: "n_card", kind: "card", params: { text: "SEC" } },
      ]);
      f.appendSequenceItem("seq_root", "span", "s1");
    } finally {
      f.close();
    }

    const server = await startInspectorServer(cutPath);
    try {
      // 1. Strict CSP & X-Content-Type-Options on GET /api/blob/:sha
      const blobRes = await fetch(`${server.baseUrl}/api/blob/${htmlSha}`);
      assert.equal(blobRes.status, 200, "Expected 200 for valid HTML blob");
      const csp = blobRes.headers.get("content-security-policy") ?? "";
      const nosniff = blobRes.headers.get("x-content-type-options") ?? "";
      assert.ok(csp.includes("default-src 'none'"), `Missing default-src 'none' in CSP: ${csp}`);
      assert.ok(csp.includes("connect-src 'none'"), `Missing connect-src 'none' in CSP: ${csp}`);
      assert.equal(nosniff.toLowerCase(), "nosniff", `Expected X-Content-Type-Options: nosniff, got '${nosniff}'`);

      // 2. POST /api/blob/update strips accidental data-cutfile-bridge scripts before persisting
      const dirtyHtml = `<!doctype html><html><body style="background:transparent"><div id="x">UPDATED</div>
<script>window.renderFrame = function(t) { document.getElementById("x").textContent = t; };</script>
<script data-cutfile-bridge="true">window.__injectedSpoof = true;</script>
</body></html>`;
      const updateRes = await fetch(`${server.baseUrl}/api/blob/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetId: "code_sec", html: dirtyHtml }),
      });
      assert.equal(updateRes.status, 200, "Expected 200 on valid /api/blob/update");
      const updateJson = (await updateRes.json()) as { ok: boolean; blob_sha256: string };
      assert.equal(updateJson.ok, true);
      assert.ok(typeof updateJson.blob_sha256 === "string" && updateJson.blob_sha256.length === 64);

      // Fetch raw persisted blob (?raw=1) and confirm bridge script was stripped
      const rawRes = await fetch(`${server.baseUrl}/api/blob/${updateJson.blob_sha256}?raw=1`);
      assert.equal(rawRes.status, 200);
      const persistedHtml = await rawRes.text();
      assert.ok(persistedHtml.includes("UPDATED"), "Updated HTML body must persist");
      assert.equal(
        persistedHtml.includes("data-cutfile-bridge"),
        false,
        "POST /api/blob/update MUST strip data-cutfile-bridge scripts before storing"
      );
      assert.equal(
        persistedHtml.includes("__injectedSpoof"),
        false,
        "Bridge script body MUST be stripped on /api/blob/update"
      );

      // 3. Reject NUL-byte URIs across endpoints
      const nulPaths = [
        "/api/media/bad%00id",
        "/api/media/media_nul",
        "/api/blob/abc%00def",
        "/api/lock-media/node%00bad",
        "/api/export/otio%00bad",
      ];
      for (const p of nulPaths) {
        const res = await fetch(`${server.baseUrl}${p}`);
        assert.equal(res.status, 400, `Expected HTTP 400 rejecting NUL-byte URI at ${p}, got ${res.status}`);
      }

      return `CSP + nosniff verified, bridge script stripped, ${nulPaths.length} NUL-byte URI attacks blocked (400)`;
    } finally {
      await server.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check("web-inspector/player.js uses sandbox='allow-scripts' only (NEVER allow-same-origin)", () => {
    const playerPath = join(REPO_ROOT, "web-inspector", "player.js");
    const src = readFileSync(playerPath, "utf8");
    assert.equal(
      /allow-same-origin/i.test(src),
      false,
      "web-inspector/player.js MUST NEVER contain 'allow-same-origin'"
    );
    assert.ok(
      /setAttribute\(\s*["']sandbox["']\s*,\s*["']allow-scripts["']\s*\)/.test(src),
      "web-inspector/player.js must explicitly set sandbox='allow-scripts' on code overlay iframes"
    );
    return `0 allow-same-origin occurrences; sandbox="allow-scripts" enforced`;
  });

  await check("CLI cutfile blender render & dump --build-blend reject untrusted scripts (exit 1, 0 execs); safe dump allowed", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_sec_blender_cli_"));
    const cutPath = join(tmpDir, "untrusted_3d.cut");
    const sentinelPath = join(tmpDir, "pwned_marker.txt");
    const mockBlender = join(tmpDir, "mock_blender.sh");

    const f = Cutfile.create(cutPath, makeDefaultFilm("sec_blender_cli"));
    try {
      embedBlenderRecipe(f, {
        id: "SCENE_UNTRUSTED",
        name: "Untrusted Recipe",
        script: "import bpy\ndef build_scene(ctx):\n    pass\n",
        transparent: true,
      });
      f.putSpan("s1", "t1");
      f.putTake("s1", "t1", new RationalTime(1, 2), [
        { id: "n_bg", kind: "card", params: { text: "BASE" } },
      ]);
      f.appendSequenceItem("seq_root", "span", "s1");
      f.putOverlay({
        id: "ov_3d",
        layer: 10,
        start_ref_span_id: "s1",
        start_edge: "start",
        start_offset: { num: 0, den: 1 },
        duration: { num: 1, den: 4 },
        node: { id: "n_3d_sec", kind: "3d", layer: 10, asset_id: "SCENE_UNTRUSTED" },
      });
    } finally {
      f.close();
    }

    try {
      writeFileSync(
        mockBlender,
        `#!/bin/sh
echo "EXECUTED_UNTRUSTED" > "${sentinelPath}"
exit 0
`,
        "utf8"
      );
      chmodSync(mockBlender, 0o755);

      const cliEnv = { ...process.env, CUTFILE_BLENDER_BIN: mockBlender };
      delete cliEnv.CUTFILE_TRUST_SCRIPTS;
      const binPath = join(REPO_ROOT, "bin", "cutfile.mjs");

      // 1. `cutfile blender render` without --trust -> exit 1, zero execution
      const renderRes = spawnSync(
        process.execPath,
        ["--no-warnings", binPath, "blender", "render", cutPath, "n_3d_sec"],
        { cwd: REPO_ROOT, env: cliEnv, encoding: "utf8" }
      );
      assert.equal(renderRes.status, 1, `Expected exit 1 for untrusted blender render, got ${renderRes.status}`);
      assert.equal(existsSync(sentinelPath), false, "blender render executed script without --trust!");

      // 2. `cutfile blender dump --build-blend` without --trust -> exit 1, zero execution
      const buildDumpDir = join(tmpDir, "dump_build");
      const buildRes = spawnSync(
        process.execPath,
        ["--no-warnings", binPath, "blender", "dump", cutPath, "n_3d_sec", buildDumpDir, "--build-blend"],
        { cwd: REPO_ROOT, env: cliEnv, encoding: "utf8" }
      );
      assert.equal(buildRes.status, 1, `Expected exit 1 for untrusted blender dump --build-blend, got ${buildRes.status}`);
      assert.equal(existsSync(sentinelPath), false, "blender dump --build-blend executed script without --trust!");

      // 3. Safe `cutfile blender dump` (inspection only, no --build-blend) -> exit 0, zero execution
      const safeDumpDir = join(tmpDir, "dump_safe");
      const safeRes = spawnSync(
        process.execPath,
        ["--no-warnings", binPath, "blender", "dump", cutPath, "n_3d_sec", safeDumpDir],
        { cwd: REPO_ROOT, env: cliEnv, encoding: "utf8" }
      );
      assert.equal(safeRes.status, 0, `Safe blender dump failed (exit ${safeRes.status}): ${safeRes.stderr}`);
      assert.equal(existsSync(join(safeDumpDir, "recipe.py")), true, "Safe dump must extract recipe.py");
      assert.equal(existsSync(join(safeDumpDir, "context.json")), true, "Safe dump must extract context.json");
      assert.equal(existsSync(sentinelPath), false, "Safe blender dump must never execute Blender binary");

      return `render & dump --build-blend blocked (exit 1, 0 execs); safe dump extracted recipe.py (exit 0)`;
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check("ts/blender.ts rejects relative path traversal (../../outside.blend) & traversal node IDs (../../evil)", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_sec_traversal_"));
    const cutPath = join(tmpDir, "trav.cut");

    try {
      // 1. Direct resolveFilePath traversal rejection
      assert.throws(
        () => resolveFilePath("../../outside.blend", tmpDir, { label: "blendUri" }),
        /escapes base directory/i
      );
      assert.throws(
        () => resolveFilePath("scenes/../../../etc/passwd", tmpDir, { label: "blendUri" }),
        /escapes base directory/i
      );
      assert.throws(
        () => resolveFilePath("good\0evil.blend", tmpDir, { label: "blendUri" }),
        /NUL/i
      );

      // 2. sanitizeRenderNodeId neutralizes traversal sequences
      const sanitized = sanitizeRenderNodeId("../../evil");
      assert.equal(sanitized.includes(".."), false, `Sanitized nodeId must not contain '..': ${sanitized}`);
      assert.equal(sanitized.includes("/"), false, `Sanitized nodeId must not contain '/': ${sanitized}`);
      assert.equal(sanitized.includes("\\"), false, `Sanitized nodeId must not contain '\\\\': ${sanitized}`);
      assert.ok(/^[a-zA-Z0-9_-]+$/.test(sanitized), `Sanitized nodeId must be safe identifier: ${sanitized}`);

      // 3. End-to-end: embedBlenderRecipe with traversal blendUri rejected on renderBlenderNode,
      //    and traversal nodeId stays confined inside .cut-renders/
      const f = Cutfile.create(cutPath, makeDefaultFilm("trav_test"));
      try {
        embedBlenderRecipe(f, {
          id: "SCENE_TRAV_BLEND",
          name: "Bad Blend URI",
          script: "import bpy\ndef build_scene(ctx): pass\n",
          blendUri: "../../outside.blend",
          transparent: true,
        });
        embedBlenderRecipe(f, {
          id: "SCENE_TRAV_NODE",
          name: "Traversal Node ID",
          script: "import bpy\ndef build_scene(ctx): pass\n",
          transparent: true,
        });

        f.putSpan("s1", "t1");
        f.putTake("s1", "t1", new RationalTime(1, 2), [
          { id: "n_bg", kind: "card", params: { text: "BG" } },
        ]);
        f.appendSequenceItem("seq_root", "span", "s1");
        f.putOverlay({
          id: "ov_bad_blend",
          layer: 10,
          start_ref_span_id: "s1",
          start_edge: "start",
          start_offset: { num: 0, den: 1 },
          duration: { num: 1, den: 4 },
          node: { id: "n_bad_blend", kind: "3d", layer: 10, asset_id: "SCENE_TRAV_BLEND" },
        });
        f.putOverlay({
          id: "ov_trav_node",
          layer: 11,
          start_ref_span_id: "s1",
          start_edge: "start",
          start_offset: { num: 0, den: 1 },
          duration: { num: 1, den: 4 },
          node: { id: "../../evil", kind: "3d", layer: 11, asset_id: "SCENE_TRAV_NODE" },
        });

        const mockBlender = join(tmpDir, "mock_blender.sh");
        writeFileSync(
          mockBlender,
          `#!/bin/sh
set -e
OUT_DIR=$(python3 -c 'import json,os; print(json.load(open(os.environ["CUTFILE_CONTEXT_PATH"]))["out_dir"])')
mkdir -p "$OUT_DIR"
ffmpeg -y -loglevel error -f lavfi -i "color=c=0xEF4444@0.8:s=160x90:r=24:d=0.1,format=rgba" -frames:v 2 "$OUT_DIR/frame_%04d.png"
`,
          "utf8"
        );
        chmodSync(mockBlender, 0o755);

        const plan = resolveFilm(f);

        // Traversal blendUri MUST throw before invoking Blender
        assert.throws(
          () =>
            renderBlenderNode(f, plan, "n_bad_blend", {
              profile: "proxy",
              blenderBin: mockBlender,
              trust: true,
            }),
          /escapes base directory/i
        );

        // Traversal node ID "../../evil" must render strictly inside <tmpDir>/.cut-renders/
        const res = renderBlenderNode(f, plan, "../../evil", {
          profile: "proxy",
          blenderBin: mockBlender,
          trust: true,
        });
        const rendersRoot = pathResolve(tmpDir, ".cut-renders");
        const relOut = relative(rendersRoot, pathResolve(res.outputPath));
        assert.equal(relOut.startsWith(".."), false, `Output escaped .cut-renders/: ${res.outputPath}`);
        assert.equal(relOut.includes("/"), false, `Output must be flat inside .cut-renders/: ${relOut}`);
        assert.equal(existsSync(res.outputPath), true);

        return `../../outside.blend rejected; ../../evil confined to .cut-renders/${relOut}`;
      } finally {
        f.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check("ts/doctor.ts flags external network URLs (https://evil.example/exfil.js) inside HTML code blobs", () => {
    const f = Cutfile.create(":memory:", makeDefaultFilm("sec_doctor_exfil"));
    try {
      const exfilHtml = `<!doctype html><html><body style="background:transparent">
<script src="https://evil.example/exfil.js"></script>
<script>window.renderFrame = function(t, duration, params) {};</script>
</body></html>`;
      const sha = f.putBlob(exfilHtml, "text/html; charset=utf-8");
      f.putAsset({
        id: "code_exfil",
        kind: "code",
        blob_sha256: sha,
        sha256: sha,
        engine: "html_canvas",
      });
      f.putSpan("s1", "t1");
      f.putTake("s1", "t1", new RationalTime(2, 1), [
        { id: "n_card", kind: "card", params: { text: "OK" } },
      ]);
      f.appendSequenceItem("seq_root", "span", "s1");

      const report = diagnoseCutfile(f);
      const exfilIssue = report.issues.find((i) => i.code === "CODE_EXTERNAL_NETWORK_URL");
      assert.ok(exfilIssue, "Doctor must flag CODE_EXTERNAL_NETWORK_URL for external script URL");
      assert.ok(
        exfilIssue.message.includes("https://evil.example/exfil.js"),
        `Doctor message should cite offending URL; got: ${exfilIssue.message}`
      );
      return `flagged ${exfilIssue.code} on target '${exfilIssue.targetId}'`;
    } finally {
      f.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Cross-Platform (Windows / Linux / macOS) Persona
// ---------------------------------------------------------------------------

await persona("Persona 2: Cross-Platform (Windows / Linux / macOS)", async () => {
  await check("Static source audit: zero POSIX-only rm shell calls & zero broken new URL(import.meta.url).pathname", () => {
    const exts = new Set([".ts", ".js", ".mjs", ".cjs"]);
    const files = [
      ...collectSourceFiles(join(REPO_ROOT, "ts"), exts),
      ...collectSourceFiles(join(REPO_ROOT, "web-inspector"), exts),
      ...collectSourceFiles(join(REPO_ROOT, "bin"), exts),
    ];
    assert.ok(files.length > 0, "Expected source files to audit");

    const violations: string[] = [];
    const posixRmRe = /\b(?:execFileSync|execFile|spawnSync|spawn|execSync|exec)\(\s*["']rm(?:\s|["'])/;
    const brokenUrlPathnameRe = /new\s+URL\([^)]*import\.meta\.url[^)]*\)\s*\.pathname/;

    for (const filePath of files) {
      const rel = relative(REPO_ROOT, filePath);
      const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (posixRmRe.test(line)) {
          violations.push(`${rel}:${idx + 1}: POSIX-only shell 'rm' call -> ${line.trim()}`);
        }
        if (brokenUrlPathnameRe.test(line)) {
          violations.push(`${rel}:${idx + 1}: Windows-breaking new URL(import.meta.url).pathname -> ${line.trim()}`);
        }
      });
    }

    assert.equal(
      violations.length,
      0,
      `Found cross-platform source violations:\n  ${violations.join("\n  ")}`
    );
    return `scanned ${files.length} files across ts/, web-inspector/, bin/ (0 violations)`;
  });

  await check("package.json has zero duplicate JSON keys & valid structure", () => {
    const pkgPath = join(REPO_ROOT, "package.json");
    const raw = readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(typeof parsed.name, "string");
    const dupes = findDuplicateJsonKeys(raw);
    assert.equal(
      dupes.length,
      0,
      `Duplicate JSON keys detected in package.json: ${dupes.join(", ")}`
    );
    return `package.json valid (0 duplicate keys)`;
  });

  await check("web-inspector/ has zero unused dead JS files (app.js, live-player.js)", () => {
    const deadFiles = ["app.js", "live-player.js"];
    const found = deadFiles.filter((name) => existsSync(join(REPO_ROOT, "web-inspector", name)));
    assert.equal(
      found.length,
      0,
      `Dead web-inspector JS files must be removed: ${found.join(", ")}`
    );
    return `confirmed absent: ${deadFiles.join(", ")}`;
  });
});

// ---------------------------------------------------------------------------
// 3. NLE Editor Persona
// ---------------------------------------------------------------------------

await persona("Persona 3: NLE Editor", async () => {
  await check("J/L cuts (clamped pre-lap & trailing overhang), B-roll overlay compositing & audio/video retiming", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_nle_audit_"));
    const cutPath = join(tmpDir, "nle_edit.cut");
    const baseClip = join(tmpDir, "a_roll.mp4");
    const brollClip = join(tmpDir, "b_roll.mp4");
    const outMp4 = join(tmpDir, "nle_render.mp4");

    // Generate lightweight 2s A-roll & 2s B-roll synthetic clips via FFmpeg
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=0x1E293B:s=320x180:r=24:d=2",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        baseClip,
      ],
      { stdio: "pipe" }
    );
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=0x38BDF8:s=320x180:r=24:d=2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        brollClip,
      ],
      { stdio: "pipe" }
    );

    const file = Cutfile.create(cutPath, makeDefaultFilm("nle_persona"));
    try {
      // Synthesize WAV asset for in-RAM audio retiming + J/L cut test
      const sr = 48000;
      const ch = 2;
      const pcm = new Float32Array(sr * 2 * ch);
      for (let i = 0; i < sr * 2; i++) {
        const s = Math.sin((2 * Math.PI * 330 * i) / sr) * 0.15;
        pcm[i * ch] = s;
        pcm[i * ch + 1] = s;
      }
      const wavSha = file.putBlob(encodeWav16(pcm, sr, ch), "audio/wav");

      file.putAsset({ id: "a_roll", kind: "av", uri: "a_roll.mp4", width: 320, height: 180, fps: { num: 24, den: 1 }, duration: { num: 2, den: 1 } });
      file.putAsset({ id: "b_roll", kind: "video", uri: "b_roll.mp4", width: 320, height: 180, fps: { num: 24, den: 1 }, duration: { num: 2, den: 1 } });
      file.putAsset({ id: "vo_wav", kind: "audio", blob_sha256: wavSha, sha256: wavSha, sample_rate: sr, channels: ch, duration: { num: 2, den: 1 } });

      // Span 1: 1.0s retimed 2x video (consumes 2s of source in 1s) + retimed 2x audio
      file.putSpan("s1", "t1");
      file.putTake("s1", "t1", new RationalTime(1, 1), [
        { id: "n_a_vid", kind: "media", asset_id: "a_roll", in: { num: 0, den: 1 }, out: { num: 2, den: 1 }, rate: { num: 2, den: 1 } },
        { id: "n_vo_2x", kind: "media", asset_id: "vo_wav", in: { num: 0, den: 1 }, out: { num: 2, den: 1 }, rate: { num: 2, den: 1 } },
      ]);
      file.appendSequenceItem("seq_root", "span", "s1");

      // J-cut audio overlay with negative start offset (clamped to 0/1)
      file.putOverlay({
        id: "ov_jcut",
        layer: 5,
        start_ref_span_id: "s1",
        start_edge: "start",
        start_offset: { num: -1, den: 2 },
        duration: { num: 1, den: 2 },
        node: { id: "n_jcut", kind: "media", layer: 5, asset_id: "vo_wav", in: { num: 0, den: 1 }, out: { num: 1, den: 2 } },
      });

      // Trailing L-cut audio overlay extending 0.5s past end of s1 -> plan.duration extends to 3/2s
      file.putOverlay({
        id: "ov_lcut",
        layer: 6,
        start_ref_span_id: "s1",
        start_edge: "end",
        start_offset: { num: 0, den: 1 },
        duration: { num: 1, den: 2 },
        node: { id: "n_lcut", kind: "media", layer: 6, asset_id: "vo_wav", in: { num: 0, den: 1 }, out: { num: 1, den: 2 } },
      });

      // B-roll overlay with 2x retiming via Authoring SDK
      addBrollOverlay(file, {
        overlayId: "ov_broll",
        spanId: "s1",
        offset: [1, 4],
        duration: [1, 2],
        assetId: "b_roll",
        in: [0, 1],
        out: [1, 1],
        rate: [2, 1],
        layer: 10,
      });

      const plan = resolveFilm(file);
      assert.equal(RationalTime.from(plan.duration).eq(new RationalTime(3, 2)), true, "L-cut must extend plan.duration to 3/2s");
      const jcut = plan.overlays.find((o) => o.overlay_id === "ov_jcut");
      assert.ok(jcut && RationalTime.from(jcut.start).eq(RationalTime.ZERO), "J-cut negative offset must clamp at 0/1");

      // Verify compile-video.ts contains B-roll overlay compositing & setpts retiming
      const compileVideoSrc = readFileSync(join(REPO_ROOT, "ts", "compile-video.ts"), "utf8");
      assert.ok(compileVideoSrc.includes("setpts=(PTS-STARTPTS)/"), "compile-video.ts must support video retiming via setpts");
      assert.ok(compileVideoSrc.includes("overlay="), "compile-video.ts must composite B-roll overlays");

      // Run in-RAM retimed audio compile + real FFmpeg proxy video compile with B-roll & retiming
      const audioRes = compileAudioInRam(file, plan, { normalizeLufs: true });
      assert.equal(audioRes.totalFrames, Math.round(1.5 * sr));

      const videoRes = await compileVideo(file, plan, {
        baseDir: tmpDir,
        outputPath: outMp4,
        profile: "proxy",
        normalizeLufs: true,
      });
      assert.equal(existsSync(videoRes.outputPath), true, "compileVideo must render B-roll + retimed output MP4");

      return `J/L cuts exact (0/1 clamp, 3/2s tail), B-roll + 2x retiming audio & FFmpeg proxy MP4 verified`;
    } finally {
      file.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check("Relink + pack portable workflow & valid OTIO / FCPXML / SRT handoff exports", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cutfile_nle_relink_pack_"));
    const mediaDir = join(tmpDir, "orig_media");
    const movedDir = join(tmpDir, "moved_media");
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(movedDir, { recursive: true });

    const origClip = join(mediaDir, "interview_clip.mp4");
    const movedClip = join(movedDir, "interview_clip.mp4");
    const cutPath = join(tmpDir, "edit.cut");
    const packedPath = join(tmpDir, "edit_packed.cut");

    try {
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=0x0F172A:s=320x180:r=24:d=2",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=48000:duration=2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          origClip,
        ],
        { stdio: "pipe" }
      );

      const f = Cutfile.create(cutPath, makeDefaultFilm("nle_handoff"));
      try {
        f.putAsset({
          id: "cam_main",
          kind: "av",
          uri: "orig_media/interview_clip.mp4",
          width: 320,
          height: 180,
          fps: { num: 24, den: 1 },
          sample_rate: 48000,
          channels: 2,
          duration: { num: 2, den: 1 },
        });
        f.putEvent({
          id: "ev_sub_1",
          asset_id: "cam_main",
          kind: "caption",
          in: { num: 0, den: 1 },
          out: { num: 3, den: 2 },
          label: "Relinked and packed cleanly.",
        });
        f.putSpan("s1", "t1");
        f.putTake("s1", "t1", new RationalTime(2, 1), [
          { id: "n_cam", kind: "media", asset_id: "cam_main", in: { num: 0, den: 1 }, out: { num: 2, den: 1 } },
        ]);
        f.appendSequenceItem("seq_root", "span", "s1");
      } finally {
        f.close();
      }

      // Move media file -> simulate offline media -> relinkFilm recovers it
      renameSync(origClip, movedClip);
      const relinkRes = relinkFilm(cutPath, [movedDir]);
      assert.equal(relinkRes.relinked.length, 1, "relinkFilm must locate moved media asset");
      assert.equal(relinkRes.stillMissing.length, 0);

      // Pack into a single portable .cut container
      const packRes = packFilm(cutPath, packedPath, { maxWidth: 320 });
      assert.equal(packRes.packedAssets.length, 1, "packFilm must embed external asset into blobs");
      assert.equal(existsSync(packedPath), true);

      // Verify packed .cut passes doctor and exports valid OTIO / FCPXML / SRT
      const packed = Cutfile.open(packedPath, { readOnly: true });
      try {
        const doc = diagnoseCutfile(packed, { baseDir: tmpDir });
        assert.equal(doc.ok, true, `Packed .cut should be healthy; errors: ${JSON.stringify(doc.issues)}`);

        const plan = resolveFilm(packed);
        const otio = JSON.parse(exportOtio(packed, plan));
        assert.equal(otio.OTIO_SCHEMA, "Timeline.1");

        const fcpxml = exportFcpxml(packed, plan);
        assert.ok(fcpxml.includes('<fcpxml version="1.10">'));

        const srt = exportSrt(packed, plan);
        assert.ok(srt.includes("00:00:00,000 --> 00:00:01,500"));
        assert.ok(srt.includes("Relinked and packed cleanly."));

        return `relink (1) -> pack (${packRes.packedAssets[0].packedBytes}B blob) -> doctor OK + OTIO/FCPXML/SRT valid`;
      } finally {
        packed.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Motion Designer Persona
// ---------------------------------------------------------------------------

await persona("Persona 4: Motion Designer", async () => {
  await check("window.renderFrame(t, duration, params) contract enforced in author.ts & doctor.ts", () => {
    const f = Cutfile.create(":memory:", makeDefaultFilm("mograph_contract"));
    try {
      addBeat(f, { spanId: "s1", takeId: "t1", duration: [3, 1], card: { text: "BG" } });

      // 1. author.ts rejects HTML without window.renderFrame by default
      assert.throws(
        () =>
          addCodeOverlay(f, {
            overlayId: "ov_missing_rf",
            spanId: "s1",
            duration: [2, 1],
            html: "<html><body style='background:transparent'><div>Static</div></body></html>",
          }),
        /renderFrame/i
      );

      // 2. If bypassed via skipValidation: true, doctor.ts catches CODE_MISSING_RENDER_FRAME
      addCodeOverlay(f, {
        overlayId: "ov_bypassed",
        spanId: "s1",
        duration: [2, 1],
        html: "<html><body style='background:transparent'><div>Static</div></body></html>",
        skipValidation: true,
      });
      const diagBad = diagnoseCutfile(f);
      assert.ok(
        diagBad.issues.some((i) => i.code === "CODE_MISSING_RENDER_FRAME" && i.targetId === "code_ov_bypassed"),
        "doctor.ts must flag CODE_MISSING_RENDER_FRAME for bypassed code asset"
      );

      // 3. Compliant HTML with window.renderFrame(t, duration, params) & transparent bg succeeds cleanly
      const goodRes = addCodeOverlay(f, {
        overlayId: "ov_valid_mograph",
        spanId: "s1",
        duration: [2, 1],
        html: `<!doctype html><html><body style="background:transparent"><script>
window.renderFrame = function(t, duration, params) { document.body.dataset.p = String(t / duration); };
</script></body></html>`,
      });
      assert.ok(goodRes.blobSha256);
      const diagGood = diagnoseCutfile(f);
      const goodAssetIssues = diagGood.issues.filter((i) => i.targetId === goodRes.assetId);
      assert.equal(goodAssetIssues.length, 0, `Compliant code overlay should have 0 doctor issues, got ${JSON.stringify(goodAssetIssues)}`);

      return `author.ts rejected missing renderFrame; doctor.ts flagged bypassed asset & cleared compliant asset`;
    } finally {
      f.close();
    }
  });

  await check("Embedded font @font-face CSS generation & HTML injection", () => {
    const f = Cutfile.create(":memory:", makeDefaultFilm("mograph_fonts"));
    try {
      // Synthetic WOFF2 header ("wOF2") + payload bytes
      const syntheticWoff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0x43, 0x55, 0x54, 0x31]);
      const embedded = embedFont(f, {
        id: "font_inter_bold",
        family: "Inter Display",
        weight: 700,
        style: "normal",
        bytes: syntheticWoff2,
      });
      assert.equal(embedded.format, "woff2");
      assert.equal(embedded.mime, "font/woff2");
      assert.ok(embedded.blob_sha256);

      const fonts = listEmbeddedFonts(f);
      assert.equal(fonts.length, 1);
      assert.equal(fonts[0].family, "Inter Display");

      const css = generateFontFaceCSS(f);
      assert.ok(css.includes("@font-face"), "CSS must include @font-face rule");
      assert.ok(css.includes('font-family: "Inter Display"'), "CSS must include font-family");
      assert.ok(css.includes("data:font/woff2;base64,"), "CSS must inline base64 WOFF2 data URI");

      const rawHtml = "<!doctype html><html><head><title>GFX</title></head><body>Hi</body></html>";
      const injected = injectFontCSSIntoHTML(rawHtml, css);
      assert.ok(injected.includes("@font-face"), "Injected HTML must contain @font-face CSS");
      assert.ok(injected.indexOf("@font-face") < injected.indexOf("</head>"), "@font-face must be injected inside <head>");

      return `embedded ${embedded.byte_length}B woff2 -> @font-face data URI injected into <head>`;
    } finally {
      f.close();
    }
  });

  await check("Shared ChromiumRendererSession support in render-chromium.ts & compile-video.ts", () => {
    assert.equal(typeof ChromiumRendererSession, "function", "ChromiumRendererSession class must be exported");
    assert.equal(typeof ChromiumRendererSession.launch, "function", "ChromiumRendererSession.launch must exist");
    assert.equal(typeof ChromiumRendererSession.prototype.renderOverlay, "function", "renderOverlay method must exist");
    assert.equal(typeof ChromiumRendererSession.prototype.close, "function", "close method must exist");

    const compileVideoSrc = readFileSync(join(REPO_ROOT, "ts", "compile-video.ts"), "utf8");
    assert.ok(
      compileVideoSrc.includes("ChromiumRendererSession.launch("),
      "compile-video.ts must launch a shared ChromiumRendererSession"
    );
    assert.ok(
      compileVideoSrc.includes("chromiumSession.renderOverlay(") || compileVideoSrc.includes("session: chromiumSession"),
      "compile-video.ts must reuse the shared ChromiumRendererSession across code overlays"
    );
    assert.ok(
      compileVideoSrc.includes("chromiumSession.close()"),
      "compile-video.ts must cleanly close the shared ChromiumRendererSession"
    );
    return `ChromiumRendererSession launch/renderOverlay/close verified & wired in compile-video.ts`;
  });
});

// ---------------------------------------------------------------------------
// Final Scorecard & Exit Code
// ---------------------------------------------------------------------------

const passed = auditResults.filter((r) => r.passed).length;
const failed = auditResults.filter((r) => !r.passed).length;
const totalMs = auditResults.reduce((acc, r) => acc + r.ms, 0);

console.log("\n════════════════════════════════════════════════════════════════════");
console.log(
  `Layer 5 — Security & Multi-Persona Audit: ${passed}/${auditResults.length} PASSED, ${failed} FAILED (${totalMs.toFixed(1)}ms)`
);
console.log("════════════════════════════════════════════════════════════════════");

if (failed > 0) {
  process.exit(1);
}
