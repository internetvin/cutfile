/**
 * Cutfile (.cut) Unified AI Pre-Launch Test Harness Runner
 *
 * Wired to `npm run test:ai`:
 *   node --no-warnings tests/ai-harness/run-all.ts [--only <name>] [--list]
 *
 * Runs all 4 AI test harness layers sequentially with live output,
 * per-layer timing telemetry, and a final pass/fail scorecard:
 *   1. tests/ai-harness/differential-fuzz.ts      (Layer 2: 4-Runtime Differential Fuzzer: TS / Python / Rust / Swift)
 *   2. tests/ai-harness/multimodal-qa.ts          (Layer 3: Synthetic Media & Multimodal Visual/Audio QA)
 *   3. tests/ai-harness/clean-room-eval.ts        (Layer 1: Clean-Room Agent Usability Evals)
 *   4. tests/ai-harness/security-persona-audit.ts (Layer 4: Security & Multi-Persona Audit)
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve as pathResolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = pathResolve(__dirname, "..", "..");

interface HarnessLayer {
  id: string;
  layerTag: string;
  label: string;
  scriptRelPath: string;
}

const LAYERS: HarnessLayer[] = [
  {
    id: "differential-fuzz",
    layerTag: "Layer 2",
    label: "4-Runtime Differential Fuzzer (TS/Py/Rust/Swift)",
    scriptRelPath: "tests/ai-harness/differential-fuzz.ts",
  },
  {
    id: "multimodal-qa",
    layerTag: "Layer 3",
    label: "Synthetic Media & Multimodal Visual/Audio QA",
    scriptRelPath: "tests/ai-harness/multimodal-qa.ts",
  },
  {
    id: "clean-room-eval",
    layerTag: "Layer 1",
    label: "Clean-Room Agent Usability Evals",
    scriptRelPath: "tests/ai-harness/clean-room-eval.ts",
  },
  {
    id: "security-persona-audit",
    layerTag: "Layer 4",
    label: "Security & Multi-Persona Audit",
    scriptRelPath: "tests/ai-harness/security-persona-audit.ts",
  },
];

interface LayerRunResult {
  layer: HarnessLayer;
  passed: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  ms: number;
  note?: string;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function parseCli(argv: string[]): { onlyFilters: string[]; listOnly: boolean; help: boolean } {
  const onlyFilters: string[] = [];
  let listOnly = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--only" && argv[i + 1]) {
      const val = argv[++i];
      onlyFilters.push(
        ...val
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      );
    } else if (arg.startsWith("--only=")) {
      const val = arg.slice("--only=".length);
      onlyFilters.push(
        ...val
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      );
    } else if (arg === "--list") {
      listOnly = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  return { onlyFilters, listOnly, help };
}

function matchesFilter(layer: HarnessLayer, filter: string): boolean {
  const haystack = [
    layer.id,
    layer.layerTag,
    layer.label,
    layer.scriptRelPath,
    layer.layerTag.replace(/\s+/g, ""),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(filter);
}

async function runLayer(layer: HarnessLayer): Promise<LayerRunResult> {
  const scriptAbsPath = join(REPO_ROOT, layer.scriptRelPath);
  const t0 = performance.now();

  if (!existsSync(scriptAbsPath)) {
    const ms = performance.now() - t0;
    console.error(`  [MISSING] ${layer.scriptRelPath} not found`);
    return {
      layer,
      passed: false,
      exitCode: 127,
      signal: null,
      ms,
      note: "script not found",
    };
  }

  const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const nodeTsFlags =
    (nodeMajor === 22 && nodeMinor < 18) || (nodeMajor === 23 && nodeMinor < 6)
      ? ["--no-warnings", "--experimental-strip-types"]
      : ["--no-warnings"];

  return await new Promise<LayerRunResult>((resolve) => {
    const child = spawn(process.execPath, [...nodeTsFlags, scriptAbsPath], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      env: process.env,
    });

    child.on("error", (err) => {
      resolve({
        layer,
        passed: false,
        exitCode: 1,
        signal: null,
        ms: performance.now() - t0,
        note: err.message,
      });
    });

    child.on("exit", (code, signal) => {
      const ms = performance.now() - t0;
      resolve({
        layer,
        passed: code === 0 && signal === null,
        exitCode: code,
        signal,
        ms,
        ...(signal ? { note: `terminated by ${signal}` } : {}),
      });
    });
  });
}

async function main(): Promise<void> {
  const { onlyFilters, listOnly, help } = parseCli(process.argv.slice(2));

  if (help) {
    console.log(`Cutfile AI Pre-Launch Harness Runner

Usage:
  npm run test:ai [-- --only <name>] [--list]
  node --no-warnings tests/ai-harness/run-all.ts [--only <name>] [--list]

Options:
  --only <name>   Run only matching layer(s) (comma-separated or repeated; matches id, layer number, or title)
  --list          List all registered harness layers and exit
  -h, --help      Show this help message
`);
    process.exit(0);
  }

  if (listOnly) {
    console.log("Registered Cutfile AI Pre-Launch Harness Layers:");
    for (let i = 0; i < LAYERS.length; i++) {
      const l = LAYERS[i];
      console.log(`  ${i + 1}. [${l.layerTag}] ${l.id} — ${l.label} (${l.scriptRelPath})`);
    }
    process.exit(0);
  }

  const selected =
    onlyFilters.length > 0
      ? LAYERS.filter((layer) => onlyFilters.some((f) => matchesFilter(layer, f)))
      : LAYERS;

  if (selected.length === 0) {
    console.error(
      `No harness layers matched --only filter(s): ${onlyFilters.join(", ")}\n` +
        `Available ids: ${LAYERS.map((l) => l.id).join(", ")}`
    );
    process.exit(2);
  }

  console.log("════════════════════════════════════════════════════════════════════════════");
  console.log(
    `Cutfile (.cut) AI Pre-Launch Test Harness — Running ${selected.length}/${LAYERS.length} Layer(s)`
  );
  console.log("════════════════════════════════════════════════════════════════════════════");

  const suiteStart = performance.now();
  const results: LayerRunResult[] = [];

  for (let i = 0; i < selected.length; i++) {
    const layer = selected[i];
    console.log(
      `\n▶ [${i + 1}/${selected.length}] ${layer.layerTag}: ${layer.label} (${layer.scriptRelPath})`
    );
    const res = await runLayer(layer);
    results.push(res);
    const statusTag = res.passed ? "PASS" : "FAIL";
    console.log(
      `◀ [${statusTag}] ${layer.layerTag}: ${layer.id} finished in ${formatDuration(res.ms)}` +
        (res.passed ? "" : ` (exit=${res.exitCode ?? "null"}${res.note ? `, ${res.note}` : ""})`)
    );
  }

  const totalMs = performance.now() - suiteStart;
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;

  console.log("\n════════════════════════════════════════════════════════════════════════════");
  console.log("Cutfile (.cut) AI Pre-Launch Harness Scorecard");
  console.log("────────────────────────────────────────────────────────────────────────────");
  for (const r of results) {
    const badge = r.passed ? "[PASS]" : "[FAIL]";
    const layerCol = `${r.layer.layerTag} (${r.layer.id})`.padEnd(34);
    const timeCol = formatDuration(r.ms).padStart(9);
    const noteCol = r.note ? `  (${r.note})` : "";
    console.log(`  ${badge}  ${layerCol}  ${timeCol}  ${r.layer.label}${noteCol}`);
  }
  console.log("────────────────────────────────────────────────────────────────────────────");
  console.log(
    `Result: ${passedCount}/${results.length} PASSED, ${failedCount} FAILED  (Total: ${formatDuration(totalMs)})`
  );
  console.log("════════════════════════════════════════════════════════════════════════════");

  if (failedCount > 0) {
    process.exit(1);
  }
}

await main();
