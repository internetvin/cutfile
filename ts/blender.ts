import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  relative as pathRelative,
  resolve as pathResolve,
} from "node:path";
import { performance } from "node:perf_hooks";
import {
  collectAssetHashes,
  computeNodeInputHash,
  lockNodeFromFile,
} from "./locks.ts";
import { RationalTime } from "./rational.ts";
import type { Cutfile } from "./store.ts";
import type {
  Asset,
  LockEntry,
  MetaObject,
  ResolvedNode,
  ResolvedPlan,
} from "./types.ts";

/**
 * Cutfile (.cut) Blender 3D Recipe Module
 *
 * Design rule:
 * - **Recipes live inside `.cut`** (tiny `bpy` Python script in `blobs`, registered as a
 *   `kind = '3d', engine = 'blender'` asset with params & version metadata).
 * - **Rendered video stays outside `.cut`** as normal external media referenced via
 *   `locks.cached_uri` + `locks.sha256` (`blob_sha256 = null`). Never bloats `.cut`.
 */

export const BLENDER_SCRIPT_MIME = "text/x-python; charset=utf-8";

export type BlenderRenderEngine = "BLENDER_EEVEE_NEXT" | "BLENDER_EEVEE" | "CYCLES" | "BLENDER_WORKBENCH" | string;

export interface EmbedBlenderRecipeOptions {
  /** Asset ID (e.g. "SCENE_3D_INTRO"). */
  id: string;
  /** Human-readable recipe name. */
  name?: string;
  /** Inline `bpy` Python script source. Provide either `script` or `scriptPath`. */
  script?: string;
  /** Path to a `.py` Blender recipe file on disk. */
  scriptPath?: string;
  /** Optional external `.blend` template file URI to open before running the recipe script. */
  blendUri?: string;
  /** Target Blender version string recorded for reproducibility (e.g. "4.2"). */
  blenderVersion?: string;
  /** Default Blender render engine (e.g. "CYCLES" or "BLENDER_EEVEE_NEXT"). */
  renderEngine?: BlenderRenderEngine;
  /** Default sample count (e.g. 64 for Cycles, 32 for EEVEE). */
  samples?: number;
  /** Whether the scene renders with a transparent film background (true for overlays). */
  transparent?: boolean;
  /** Additional open semantic metadata stored on the asset. */
  meta?: Record<string, unknown>;
}

export interface EmbeddedBlenderRecipe {
  id: string;
  name: string;
  engine: "blender";
  mime: string;
  blob_sha256: string;
  byte_length: number;
  blend_uri: string | null;
  blender_version: string | null;
  render_engine: string | null;
  samples: number | null;
  transparent: boolean;
  meta: MetaObject;
}

export interface ExtractedBlenderRecipe {
  asset: Asset;
  script: string;
  name: string;
  blend_uri: string | null;
  blender_version: string | null;
  render_engine: string | null;
  samples: number | null;
  transparent: boolean;
}

export interface BlenderNodeBinding {
  owner_type: "span" | "overlay";
  owner_id: string;
  take_id?: string;
  node: ResolvedNode;
  start: [number, number];
  end: [number, number];
  duration: [number, number];
  asset: Asset;
  input_hash: string;
  lock_status: "locked" | "stale" | "missing_file" | "unlocked";
  cached_uri: string | null;
  resolved_media_path: string | null;
}

export interface BlenderExecutionContext {
  schema: "cutfile-blender/v1";
  film_id: string;
  node_id: string;
  asset_id: string;
  owner_type: "span" | "overlay";
  owner_id: string;
  width: number;
  height: number;
  fps_num: number;
  fps_den: number;
  fps: number;
  duration_num: number;
  duration_den: number;
  duration_seconds: number;
  frame_count: number;
  params: Record<string, unknown>;
  transparent: boolean;
  render_engine: string;
  samples: number;
  blender_version: string | null;
  blend_uri: string | null;
  mode: "render" | "build_blend";
  out_dir: string | null;
  out_blend: string | null;
}

export interface ExportBlenderProjectOptions {
  /** Base directory for resolving relative paths. Defaults to the `.cut` file's directory. */
  baseDir?: string;
  /** Render profile ('proxy' scales max width to 1280, 'master' uses full film resolution). */
  profile?: "proxy" | "master";
  /** If true and Blender is installed, also materialize `scene.blend` via headless Blender. */
  buildBlend?: boolean;
  /** Optional explicit Blender executable path. */
  blenderBin?: string;
}

export interface ExportBlenderProjectResult {
  outDir: string;
  recipePath: string;
  contextPath: string;
  runnerPath: string;
  blendPath: string | null;
  command: string;
  context: BlenderExecutionContext;
}

export interface RenderBlenderNodeOptions {
  /** Base directory for resolving relative paths. Defaults to the `.cut` file's directory. */
  baseDir?: string;
  /** Output external media path (.mov for alpha/transparent, .mp4 for opaque). Defaults to `.cut-renders/<nodeId>_<hash8>.<ext>`. */
  outputPath?: string;
  /** 'proxy' caps width at 1280px; 'master' renders at full film resolution. */
  profile?: "proxy" | "master";
  /** Override transparent background setting (defaults to asset meta or `true` for overlays). */
  transparent?: boolean;
  /** Optional explicit Blender executable path. */
  blenderBin?: string;
  /** Persist the external render pointer (`cached_uri` + `sha256`, `blob_sha256 = null`) into `.cut` `locks`. Default: true. */
  writeLock?: boolean;
}

export interface RenderBlenderNodeResult {
  nodeId: string;
  assetId: string;
  outputPath: string;
  cachedUri: string;
  width: number;
  height: number;
  fps: [number, number];
  frameCount: number;
  transparent: boolean;
  inputHash: string;
  lock: LockEntry | null;
  blenderBin: string;
  renderMs: number;
}

export interface AttachBlenderRenderOptions {
  /** Base directory for storing relative `cached_uri` paths. Defaults to the `.cut` file's directory. */
  baseDir?: string;
  /** Additional metadata stored on the `locks` row. */
  meta?: Record<string, unknown>;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function searchPathForBinaries(names: string[]): string | null {
  const pathDirs = (process.env.PATH ?? "")
    .split(delimiter)
    .map((d) => d.trim())
    .filter(Boolean);

  for (const name of names) {
    for (const dir of pathDirs) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Auto-detect a local Blender binary across macOS, Windows, and Linux.
 * Respects `process.env.CUTFILE_BLENDER_BIN` when set.
 */
export function findBlenderBinary(): string | null {
  const envOverride = process.env.CUTFILE_BLENDER_BIN?.trim();
  if (envOverride) {
    return isExecutableFile(envOverride) ? envOverride : null;
  }

  if (process.platform === "darwin") {
    const homeApps = join(homedir(), "Applications");
    const candidates = [
      "/Applications/Blender.app/Contents/MacOS/Blender",
      join(homeApps, "Blender.app/Contents/MacOS/Blender"),
    ];
    for (const candidate of candidates) {
      if (isExecutableFile(candidate)) return candidate;
    }
    return searchPathForBinaries(["blender", "Blender"]);
  }

  if (process.platform === "win32") {
    const roots = [
      process.env["PROGRAMFILES"],
      process.env["PROGRAMFILES(X86)"],
    ].filter((v): v is string => Boolean(v));
    for (const root of roots) {
      const foundationDir = join(root, "Blender Foundation");
      if (existsSync(foundationDir)) {
        try {
          const versions = readdirSync(foundationDir).sort().reverse();
          for (const ver of versions) {
            const candidate = join(foundationDir, ver, "blender.exe");
            if (isExecutableFile(candidate)) return candidate;
          }
        } catch {
          // ignore unreadable directories
        }
      }
    }
    return searchPathForBinaries(["blender.exe", "blender"]);
  }

  return searchPathForBinaries(["blender"]);
}

function resolveFilePath(uri: string, baseDir: string): string {
  return isAbsolute(uri) ? uri : pathResolve(baseDir, uri);
}

function formatStoredUri(filePath: string, baseDir: string): string {
  const absTarget = pathResolve(filePath);
  const absBase = pathResolve(baseDir);
  const rel = pathRelative(absBase, absTarget);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel.split("\\").join("/");
  }
  return absTarget;
}

/**
 * Embed a reproducible Blender `bpy` Python recipe inside `.cut` `blobs` (`text/x-python; charset=utf-8`)
 * and register it as a `kind = '3d', engine = 'blender'` asset.
 *
 * Rendered videos are NEVER embedded here — they stay external and are linked via `locks.cached_uri`.
 */
export function embedBlenderRecipe(
  file: Cutfile,
  opts: EmbedBlenderRecipeOptions
): EmbeddedBlenderRecipe {
  if (!opts.id || opts.id.trim().length === 0) {
    throw new Error("embedBlenderRecipe requires a non-empty asset id");
  }

  let scriptSource: string;
  if (opts.script !== undefined) {
    scriptSource = opts.script;
  } else if (opts.scriptPath !== undefined) {
    scriptSource = readFileSync(opts.scriptPath, "utf8");
  } else {
    throw new Error(`embedBlenderRecipe('${opts.id}') requires either 'script' or 'scriptPath'`);
  }

  if (scriptSource.trim().length === 0) {
    throw new Error(`embedBlenderRecipe('${opts.id}') received an empty Python script`);
  }

  const name =
    opts.name?.trim() ||
    (opts.scriptPath ? basename(opts.scriptPath, extname(opts.scriptPath)) : opts.id);
  const bytes = Buffer.from(scriptSource, "utf8");
  const blobSha256 = file.putBlob(bytes, BLENDER_SCRIPT_MIME);

  const transparent = opts.transparent ?? false;
  const blenderVersion = opts.blenderVersion ?? null;
  const renderEngine = opts.renderEngine ?? null;
  const samples = opts.samples ?? null;

  const meta: MetaObject = {
    ...(opts.meta ?? {}),
    name,
    format: "bpy",
    transparent,
    ...(blenderVersion ? { blender_version: blenderVersion } : {}),
    ...(renderEngine ? { render_engine: renderEngine } : {}),
    ...(samples !== null ? { samples } : {}),
  };

  const asset: Asset = {
    id: opts.id,
    kind: "3d",
    engine: "blender",
    uri: opts.blendUri ?? null,
    blob_sha256: blobSha256,
    sha256: blobSha256,
    meta,
  };
  file.putAsset(asset);

  return {
    id: opts.id,
    name,
    engine: "blender",
    mime: BLENDER_SCRIPT_MIME,
    blob_sha256: blobSha256,
    byte_length: bytes.byteLength,
    blend_uri: opts.blendUri ?? null,
    blender_version: blenderVersion,
    render_engine: renderEngine,
    samples,
    transparent,
    meta,
  };
}

/**
 * Extract the embedded Blender `bpy` Python recipe script and metadata from a `.cut` asset.
 */
export function extractBlenderRecipe(
  file: Cutfile,
  assetId: string,
  baseDir?: string
): ExtractedBlenderRecipe {
  const asset = file.getAsset(assetId);
  if (!asset) {
    throw new Error(`Blender recipe asset '${assetId}' not found in .cut file`);
  }
  if (asset.kind !== "3d" || (asset.engine && asset.engine !== "blender")) {
    throw new Error(
      `Asset '${assetId}' is kind='${asset.kind}' engine='${asset.engine ?? ""}', expected kind='3d' engine='blender'`
    );
  }

  let script: string | null = null;
  if (asset.blob_sha256) {
    const blob = file.getBlob(asset.blob_sha256);
    if (blob) {
      script = Buffer.from(blob.data).toString("utf8");
    }
  } else if (asset.uri && extname(asset.uri).toLowerCase() === ".py") {
    const effectiveBase =
      baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));
    script = readFileSync(resolveFilePath(asset.uri, effectiveBase), "utf8");
  }

  if (script === null) {
    throw new Error(
      `Blender asset '${assetId}' has no embedded recipe script blob (blob_sha256 is empty)`
    );
  }

  const meta = asset.meta ?? {};
  const blendUri =
    asset.uri && extname(asset.uri).toLowerCase() === ".blend" ? asset.uri : null;

  return {
    asset,
    script,
    name: typeof meta.name === "string" && meta.name.length > 0 ? meta.name : asset.id,
    blend_uri: blendUri,
    blender_version: typeof meta.blender_version === "string" ? meta.blender_version : null,
    render_engine: typeof meta.render_engine === "string" ? meta.render_engine : null,
    samples: typeof meta.samples === "number" ? meta.samples : null,
    transparent: Boolean(meta.transparent),
  };
}

function walkBlenderNodes(
  node: ResolvedNode,
  visit: (n: ResolvedNode) => void
): void {
  if (node.kind === "3d") {
    visit(node);
  }
  for (const child of node.inputs) {
    walkBlenderNodes(child, visit);
  }
}

/**
 * List every resolved Blender `3d` node (spans and overlays) in a plan along with its
 * deterministic `input_hash` and external render lock status.
 */
export function listBlenderNodes(
  file: Cutfile,
  plan: ResolvedPlan,
  baseDir?: string
): BlenderNodeBinding[] {
  const effectiveBase =
    baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));
  const assetHashes = collectAssetHashes(file);
  const bindings: BlenderNodeBinding[] = [];

  const inspectNode = (
    node: ResolvedNode,
    owner_type: "span" | "overlay",
    owner_id: string,
    start: [number, number],
    end: [number, number],
    duration: [number, number],
    take_id?: string
  ): void => {
    if (!node.asset_id) return;
    const asset = file.getAsset(node.asset_id);
    if (!asset || asset.kind !== "3d") return;
    if (asset.engine && asset.engine !== "blender") return;

    const inputHash = computeNodeInputHash(node, assetHashes);
    const lock = node.lock;
    let lock_status: BlenderNodeBinding["lock_status"] = "unlocked";
    let cached_uri: string | null = null;
    let resolved_media_path: string | null = null;

    if (lock) {
      cached_uri = lock.cached_uri;
      if (lock.input_hash !== inputHash) {
        lock_status = "stale";
      } else if (lock.cached_uri) {
        resolved_media_path = resolveFilePath(lock.cached_uri, effectiveBase);
        lock_status = existsSync(resolved_media_path) ? "locked" : "missing_file";
      } else {
        lock_status = "missing_file";
      }
    }

    bindings.push({
      owner_type,
      owner_id,
      ...(take_id ? { take_id } : {}),
      node,
      start,
      end,
      duration,
      asset,
      input_hash: inputHash,
      lock_status,
      cached_uri,
      resolved_media_path,
    });
  };

  for (const span of plan.spans) {
    for (const root of span.nodes) {
      walkBlenderNodes(root, (n) =>
        inspectNode(n, "span", span.span_id, span.start, span.end, span.duration, span.take_id)
      );
    }
  }

  for (const ov of plan.overlays) {
    walkBlenderNodes(ov.node, (n) =>
      inspectNode(n, "overlay", ov.overlay_id, ov.start, ov.end, ov.duration)
    );
  }

  return bindings;
}

/**
 * Find a single resolved Blender node by node ID (or by asset ID if unambiguous).
 */
export function findBlenderNode(
  file: Cutfile,
  plan: ResolvedPlan,
  nodeOrAssetId: string,
  baseDir?: string
): BlenderNodeBinding {
  const all = listBlenderNodes(file, plan, baseDir);
  const byNode = all.find((b) => b.node.id === nodeOrAssetId);
  if (byNode) return byNode;

  const byAsset = all.filter((b) => b.asset.id === nodeOrAssetId);
  if (byAsset.length === 1) return byAsset[0];
  if (byAsset.length > 1) {
    throw new Error(
      `Asset '${nodeOrAssetId}' is used by multiple 3D nodes (${byAsset.map((b) => b.node.id).join(", ")}); pass a specific node_id`
    );
  }

  throw new Error(
    `Blender 3D node '${nodeOrAssetId}' not found in active resolved plan (available: ${all.map((b) => b.node.id).join(", ") || "none"})`
  );
}

/**
 * Compute the exact execution context JSON passed to a Blender recipe.
 */
export function buildBlenderContext(
  plan: ResolvedPlan,
  binding: BlenderNodeBinding,
  recipe: ExtractedBlenderRecipe,
  opts: {
    profile?: "proxy" | "master";
    transparent?: boolean;
    mode: "render" | "build_blend";
    outDir?: string | null;
    outBlend?: string | null;
  }
): BlenderExecutionContext {
  const profile = opts.profile ?? "master";
  const width = profile === "proxy" ? Math.min(1280, plan.output.width) : plan.output.width;
  const height =
    profile === "proxy"
      ? Math.round((width * plan.output.height) / plan.output.width / 2) * 2
      : plan.output.height;
  const fps = RationalTime.from(plan.output.fps);
  const duration = RationalTime.from(binding.duration);
  const frameCount = Math.max(1, duration.toFrames(fps));

  const transparent =
    opts.transparent ??
    (typeof binding.node.params.transparent === "boolean"
      ? binding.node.params.transparent
      : binding.owner_type === "overlay"
        ? true
        : recipe.transparent);

  const renderEngine =
    typeof binding.node.params.render_engine === "string"
      ? binding.node.params.render_engine
      : recipe.render_engine ?? "CYCLES";

  const samples =
    typeof binding.node.params.samples === "number"
      ? Math.max(1, Math.round(binding.node.params.samples))
      : recipe.samples ?? (profile === "proxy" ? 16 : 64);

  return {
    schema: "cutfile-blender/v1",
    film_id: plan.film_id,
    node_id: binding.node.id,
    asset_id: binding.asset.id,
    owner_type: binding.owner_type,
    owner_id: binding.owner_id,
    width,
    height,
    fps_num: Number(fps.num),
    fps_den: Number(fps.den),
    fps: fps.toSeconds(),
    duration_num: Number(duration.num),
    duration_den: Number(duration.den),
    duration_seconds: duration.toSeconds(),
    frame_count: frameCount,
    params: binding.node.params ?? {},
    transparent,
    render_engine: renderEngine,
    samples,
    blender_version: recipe.blender_version,
    blend_uri: recipe.blend_uri,
    mode: opts.mode,
    out_dir: opts.outDir ?? null,
    out_blend: opts.outBlend ?? null,
  };
}

/**
 * Generate the deterministic Blender runner script (`run_blender.py`) that loads `context.json`,
 * configures exact rational FPS/resolution/frames/transparency, executes `recipe.py` (calling
 * `build_scene(ctx)` when present), and either renders RGBA PNG frames or saves `scene.blend`.
 */
export function buildBlenderRunnerScript(): string {
  return `#!/usr/bin/env python3
"""Cutfile (.cut) deterministic Blender recipe runner."""
import json
import os
import sys
from pathlib import Path

import bpy


def _configure_render(scene, ctx):
    r = scene.render
    r.resolution_x = int(ctx["width"])
    r.resolution_y = int(ctx["height"])
    r.resolution_percentage = 100

    fps_num = int(ctx["fps_num"])
    fps_den = int(ctx["fps_den"])
    fps_base = max(1, round(fps_num / fps_den))
    r.fps = fps_base
    r.fps_base = (fps_base * fps_den) / float(fps_num)

    frame_count = max(1, int(ctx["frame_count"]))
    scene.frame_start = 1
    scene.frame_end = frame_count
    scene.frame_current = 1

    r.film_transparent = bool(ctx.get("transparent", False))
    r.image_settings.file_format = "PNG"
    r.image_settings.color_mode = "RGBA" if r.film_transparent else "RGB"
    r.image_settings.color_depth = "8"

    requested_engine = str(ctx.get("render_engine") or "CYCLES")
    try:
        r.engine = requested_engine
    except Exception:
        # Handle EEVEE rename across Blender 4.1 (BLENDER_EEVEE) vs 4.2+ (BLENDER_EEVEE_NEXT)
        fallbacks = ["BLENDER_EEVEE_NEXT", "BLENDER_EEVEE", "CYCLES"]
        for eng in fallbacks:
            try:
                r.engine = eng
                break
            except Exception:
                continue

    samples = max(1, int(ctx.get("samples") or 32))
    if r.engine == "CYCLES" and hasattr(scene, "cycles"):
        scene.cycles.samples = samples
    elif hasattr(scene, "eevee"):
        if hasattr(scene.eevee, "taa_render_samples"):
            scene.eevee.taa_render_samples = samples


def main():
    here = Path(__file__).resolve().parent
    ctx_path = Path(os.environ.get("CUTFILE_CONTEXT_PATH", str(here / "context.json")))
    recipe_path = Path(os.environ.get("CUTFILE_RECIPE_PATH", str(here / "recipe.py")))

    ctx = json.loads(ctx_path.read_text(encoding="utf-8"))
    scene = bpy.context.scene
    _configure_render(scene, ctx)

    # Execute user recipe with CUTFILE_CONTEXT in globals
    recipe_code = recipe_path.read_text(encoding="utf-8")
    ns = {
        "__name__": "__cutfile_recipe__",
        "__file__": str(recipe_path),
        "CUTFILE_CONTEXT": ctx,
    }
    exec(compile(recipe_code, str(recipe_path), "exec"), ns)

    build_fn = ns.get("build_scene")
    if callable(build_fn):
        build_fn(ctx)

    # Re-apply exact frame count/resolution guardrails unless recipe explicitly opted out
    if not ctx.get("params", {}).get("_preserve_render_settings"):
        scene = bpy.context.scene
        scene.frame_start = 1
        scene.frame_end = max(1, int(ctx["frame_count"]))
        scene.render.resolution_x = int(ctx["width"])
        scene.render.resolution_y = int(ctx["height"])

    mode = ctx.get("mode", "render")
    out_blend = ctx.get("out_blend")
    if out_blend:
        Path(out_blend).parent.mkdir(parents=True, exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=str(out_blend))

    if mode == "render":
        out_dir = ctx.get("out_dir")
        if not out_dir:
            raise RuntimeError("CUTFILE_CONTEXT.out_dir is required in render mode")
        out_path = Path(out_dir)
        out_path.mkdir(parents=True, exist_ok=True)
        bpy.context.scene.render.filepath = str(out_path / "frame_")
        bpy.ops.render.render(animation=True)


if __name__ == "__main__":
    main()
`;
}

/**
 * Export a self-contained reproducible Blender project folder (`recipe.py`, `context.json`,
 * `run_blender.py`, and optionally `scene.blend`) from any `.cut` Blender node or asset.
 */
export function exportBlenderProject(
  file: Cutfile,
  plan: ResolvedPlan,
  nodeOrAssetId: string,
  outDir: string,
  opts: ExportBlenderProjectOptions = {}
): ExportBlenderProjectResult {
  const baseDir = opts.baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));
  const absOutDir = pathResolve(outDir);
  mkdirSync(absOutDir, { recursive: true });

  // Support either a resolved node ID or a raw asset ID even if not currently active on timeline
  let binding: BlenderNodeBinding | null = null;
  try {
    binding = findBlenderNode(file, plan, nodeOrAssetId, baseDir);
  } catch {
    const asset = file.getAsset(nodeOrAssetId);
    if (!asset || asset.kind !== "3d") {
      throw new Error(`Blender node or asset '${nodeOrAssetId}' not found in .cut file`);
    }
    const fallbackNode: ResolvedNode = {
      id: nodeOrAssetId,
      kind: "3d",
      layer: 0,
      asset_id: asset.id,
      in: null,
      out: null,
      rate: [1, 1],
      op_name: null,
      params: {},
      inputs: [],
      lock: null,
      meta: {},
    };
    binding = {
      owner_type: "span",
      owner_id: "standalone",
      node: fallbackNode,
      start: [0, 1],
      end: [3, 1],
      duration: [3, 1],
      asset,
      input_hash: computeNodeInputHash(fallbackNode, collectAssetHashes(file)),
      lock_status: "unlocked",
      cached_uri: null,
      resolved_media_path: null,
    };
  }

  const recipe = extractBlenderRecipe(file, binding.asset.id, baseDir);
  const blendPath = opts.buildBlend ? join(absOutDir, "scene.blend") : null;
  const framesDir = join(absOutDir, "frames");

  const context = buildBlenderContext(plan, binding, recipe, {
    profile: opts.profile ?? "master",
    mode: opts.buildBlend ? "build_blend" : "render",
    outDir: framesDir,
    outBlend: blendPath,
  });

  const recipePath = join(absOutDir, "recipe.py");
  const contextPath = join(absOutDir, "context.json");
  const runnerPath = join(absOutDir, "run_blender.py");

  writeFileSync(recipePath, recipe.script, "utf8");
  writeFileSync(contextPath, JSON.stringify(context, null, 2) + "\n", "utf8");
  writeFileSync(runnerPath, buildBlenderRunnerScript(), "utf8");

  const blendArg = recipe.blend_uri
    ? `"${resolveFilePath(recipe.blend_uri, baseDir)}"`
    : "--factory-startup";
  const command = `blender --background ${blendArg} --python "${runnerPath}"`;

  if (opts.buildBlend) {
    const blenderBin = opts.blenderBin ?? findBlenderBinary();
    if (!blenderBin) {
      throw new Error(
        "Blender executable not found. Install Blender or set CUTFILE_BLENDER_BIN to build scene.blend."
      );
    }
    const args = ["--background"];
    if (recipe.blend_uri) {
      args.push(resolveFilePath(recipe.blend_uri, baseDir));
    } else {
      args.push("--factory-startup");
    }
    args.push("--python", runnerPath);
    execFileSync(blenderBin, args, { stdio: "pipe" });
  }

  return {
    outDir: absOutDir,
    recipePath,
    contextPath,
    runnerPath,
    blendPath,
    command,
    context,
  };
}

/**
 * Attach an externally rendered Blender video file (`.mov` / `.mp4`) to a resolved `3d` node's
 * current recipe hash in `locks`. Strictly external (`blob_sha256 = null`, `cached_uri` + `sha256`).
 */
export function attachBlenderRender(
  file: Cutfile,
  plan: ResolvedPlan,
  nodeId: string,
  mediaPath: string,
  opts: AttachBlenderRenderOptions = {}
): LockEntry {
  const baseDir = opts.baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));
  const absMediaPath = pathResolve(mediaPath);
  if (!existsSync(absMediaPath)) {
    throw new Error(`Rendered Blender media file not found: '${absMediaPath}'`);
  }

  const binding = findBlenderNode(file, plan, nodeId, baseDir);
  const cachedUri = formatStoredUri(absMediaPath, baseDir);

  return lockNodeFromFile(file, binding.node, absMediaPath, {
    embedBlob: false,
    cachedUri,
    meta: {
      engine: "blender",
      asset_id: binding.asset.id,
      ...(opts.meta ?? {}),
    },
  });
}

/**
 * Execute a `.cut` Blender `3d` recipe headlessly via `blender --background`, encode the
 * rendered frame sequence to an **external** `.mov` (ProRes 4444 alpha when transparent) or `.mp4`,
 * and pin its external `cached_uri` + `sha256` in `locks` (`embedBlob: false` — never bloats `.cut`).
 */
export function renderBlenderNode(
  file: Cutfile,
  plan: ResolvedPlan,
  nodeId: string,
  opts: RenderBlenderNodeOptions = {}
): RenderBlenderNodeResult {
  const t0 = performance.now();
  const baseDir = opts.baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));
  const blenderBin = opts.blenderBin ?? findBlenderBinary();
  if (!blenderBin) {
    throw new Error(
      "Blender executable not found. Install Blender (https://www.blender.org) or set CUTFILE_BLENDER_BIN."
    );
  }

  const binding = findBlenderNode(file, plan, nodeId, baseDir);
  const recipe = extractBlenderRecipe(file, binding.asset.id, baseDir);
  const profile = opts.profile ?? "master";
  const workDir = join(
    tmpdir(),
    `cutfile_blender_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  );
  const framesDir = join(workDir, "frames");
  mkdirSync(framesDir, { recursive: true });

  const context = buildBlenderContext(plan, binding, recipe, {
    profile,
    transparent: opts.transparent,
    mode: "render",
    outDir: framesDir,
    outBlend: null,
  });

  const ext = context.transparent ? ".mov" : ".mp4";
  const defaultOutDir = join(baseDir, ".cut-renders");
  const safeNodeId = binding.node.id.replace(/[^a-zA-Z0-9_-]/g, "_");
  const outputPath = opts.outputPath
    ? pathResolve(opts.outputPath)
    : join(defaultOutDir, `${safeNodeId}_${binding.input_hash.slice(0, 8)}${ext}`);

  try {
    const recipePath = join(workDir, "recipe.py");
    const contextPath = join(workDir, "context.json");
    const runnerPath = join(workDir, "run_blender.py");
    writeFileSync(recipePath, recipe.script, "utf8");
    writeFileSync(contextPath, JSON.stringify(context, null, 2) + "\n", "utf8");
    writeFileSync(runnerPath, buildBlenderRunnerScript(), "utf8");

    const blenderArgs = ["--background"];
    if (recipe.blend_uri) {
      blenderArgs.push(resolveFilePath(recipe.blend_uri, baseDir));
    } else {
      blenderArgs.push("--factory-startup");
    }
    blenderArgs.push("--python", runnerPath);

    execFileSync(blenderBin, blenderArgs, {
      stdio: "pipe",
      env: {
        ...process.env,
        CUTFILE_CONTEXT_PATH: contextPath,
        CUTFILE_RECIPE_PATH: recipePath,
      },
    });

    const renderedPngs = readdirSync(framesDir)
      .filter((f) => f.toLowerCase().endsWith(".png"))
      .sort();
    if (renderedPngs.length === 0) {
      throw new Error(
        `Blender recipe '${binding.asset.id}' finished without writing PNG frames into '${framesDir}'`
      );
    }

    // Encode rendered PNG sequence to an external video file (ProRes 4444 alpha if transparent, H.264 if opaque)
    mkdirSync(dirname(outputPath), { recursive: true });
    const fpsExpr = `${context.fps_num}/${context.fps_den}`;
    const ffmpegArgs: string[] = [
      "-y",
      "-loglevel",
      "error",
      "-framerate",
      fpsExpr,
      "-start_number",
      "1",
      "-i",
      join(framesDir, "frame_%04d.png"),
    ];

    if (context.transparent) {
      ffmpegArgs.push(
        "-c:v",
        "prores_ks",
        "-profile:v",
        "4444",
        "-pix_fmt",
        "yuva444p10le",
        outputPath
      );
    } else {
      ffmpegArgs.push(
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        outputPath
      );
    }
    execFileSync("ffmpeg", ffmpegArgs, { stdio: "pipe" });

    const cachedUri = formatStoredUri(outputPath, baseDir);
    let lock: LockEntry | null = null;
    if (opts.writeLock !== false) {
      lock = lockNodeFromFile(file, binding.node, outputPath, {
        embedBlob: false,
        cachedUri,
        meta: {
          engine: "blender",
          asset_id: binding.asset.id,
          profile,
          transparent: context.transparent,
          width: context.width,
          height: context.height,
          fps: [context.fps_num, context.fps_den],
          frame_count: context.frame_count,
          render_engine: context.render_engine,
          samples: context.samples,
          ...(context.blender_version ? { blender_version: context.blender_version } : {}),
        },
      });
    }

    return {
      nodeId: binding.node.id,
      assetId: binding.asset.id,
      outputPath,
      cachedUri,
      width: context.width,
      height: context.height,
      fps: [context.fps_num, context.fps_den],
      frameCount: context.frame_count,
      transparent: context.transparent,
      inputHash: binding.input_hash,
      lock,
      blenderBin,
      renderMs: performance.now() - t0,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
