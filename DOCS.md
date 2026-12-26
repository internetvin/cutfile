# .cut (Cutfile) — Complete Documentation

> **Repository:** https://github.com/internetvin/cutfile

**An executable media container — footage, live code, color LUTs, Blender 3D recipes, and composable option spaces inside one portable SQLite file.**

`.cut` (Cutfile, `cutfile/v1`) represents a film or video project as a single, queryable **8-table SQLite database** (`application_id = 0x43555431` / `"CUT1"`, `user_version = 1`) built around one unified **Option-Space Tree (`Sequence + Stack + Switch`)**. It runs natively on **macOS, Windows, Linux, iOS, Android, and Web** for workflows where humans and AI agents edit, explore options, grade, audition, and render media together.

---

## 1. What `.cut` Is

Traditional NLE project files store static track layouts tied to one desktop application, while `.mp4` freezes everything into flat pixels. Graphics are baked into heavy renders, alternate cuts require duplicating entire timelines, and external scripts or AI agents have no clean way to inspect or reshape an edit.

`.cut` brings **footage, live executable code, and alternative edit paths into one portable database**. Timing, live switches, word and beat timestamps, HTML/Canvas/shader graphics, `.cube` 3D color LUTs, Blender `bpy` recipes, fonts, generative media locks, revision snapshots, and editorial notes live inside **one small `.cut` file**, while multi-gigabyte raw camera footage and rendered 3D/generative videos stay external and linked by hash (or optionally packed into the file for offline sharing via `cutfile pack`).

Three everyday analogies capture how Cutfile works:

1. **Formulas instead of hardcoded timestamps**
   Instead of placing a graphic at a fixed timestamp like `00:17.48`, you anchor it to a node or indexed event—for example, *"appear when the speaker says `'launch'`."* If you shorten an earlier clip by 6 seconds, every anchored graphic, sound cue, and music transition automatically reflows to stay locked to the exact moment it belongs to.
2. **Live code instead of pre-rendered overlays**
   Motion graphics, titles, and diagrams are stored as live HTML/Canvas or GPU shader code (with embedded fonts) directly inside the `.cut` file. The player executes them live over your footage, so the same file renders sharply at 720p, 4K, or 8K—and tweaking a graphic is editing a few lines of code.
3. **One Option-Space Tree instead of duplicated projects**
   Every Cutfile film is composed from just three structural building blocks—**`sequence`** (in time), **`stack`** (in parallel), and **`switch`** (a live option knob). Any clip, multi-beat ending, color grade, graphic, or full cut can sit behind a `switch` and flip live via `--set <switch>=<option>` without duplicating projects or touching raw media.

---

## 2. How Cutfile Is Designed

Cutfile reduces film representation to a minimal, durable core so any tool—desktop editor, browser player, mobile app, or AI agent—reads and mutates the same file deterministically:

- **Exact rational timing:** Every timestamp, duration, frame rate, offset, and playback rate is stored as an exact integer fraction (`num / den`, `den > 0`), eliminating floating-point drift across feature-length edits.
- **Unified Option-Space Tree (`Sequence + Stack + Switch`):** One `nodes` table unifies sequential timelines (`sequence`), simultaneous layers (`stack`), live option knobs (`switch`), and all leaf/effect elements (`media`, `card`, `code`, `3d`, `gen`, `op`).
- **One override contract (`--set <switch>=<option>`):** Every compiler, player, exporter, and auditor flips any switch in memory using the same `--set` flag (or `overrides` map) without mutating the file on disk.
- **Content-addressed assets & embedded blobs:** Small assets (HTML graphics, shaders, fonts, `.cube` LUTs, Blender `bpy` Python recipes) live directly inside the `.cut` file keyed by SHA-256 hash. Multi-GB raw camera originals and rendered 3D/generative video stay external and are referenced by URI and SHA-256 hash.
- **Indexed events & relative anchors:** Spoken words, captions, musical downbeats, shot cuts, and visual cues live in an indexed `events` table so overlays anchor cleanly to any node or event and reflow automatically.
- **Declarative atomic edits & built-in revision history (`revisions`):** Apply batched edits transactionally via `cutfile edit` (JSON patch) or `ts/author.ts`. Save compact Git-like commit snapshots (~10 KB per commit) directly inside `.cut` for history browsing, checkout, persistent multi-step `cutfile undo`, lossless `dump`/`load` round-trip, and blob/revision compaction via `cutfile gc`.
- **Container health & NLE handoff:** Audit SQLite integrity, media paths/hashes, locks, HTML contracts, anchor fallbacks, and orphaned blobs with `cutfile doctor`, and export resolved timelines to DaVinci Resolve / Premiere / Final Cut (`.otio`, `.fcpxml`) or timeline-synced `.srt` captions via `cutfile export`.
- **Open metadata (`meta`):** Every table carries an open JSON `meta` column for story thesis, act labels, pacing notes, review tags, or agent state without changing the core schema.

---

## 3. Architecture Overview

```mermaid
flowchart TD
    CUT["Single Portable File: film.cut\n(SQLite 3 · CUT1 · user_version = 1 · 8 Tables)"]
    CUT --> R1["TypeScript / Node\n(zero npm deps)"]
    CUT --> R2["Rust Core\n(cutfile-core)"]
    CUT --> R3["Python 3 SDK\n(zero pip deps)"]
    CUT --> R4["Swift Package\n(SQLite3 + CMTime)"]

    R1 --> PLAN["Deterministic Resolver\nSequence + Stack + Switch + --set Overrides + Node/Event Anchors\n-> Flat Exact-Rational ResolvedPlan"]
    R2 --> PLAN
    R3 --> PLAN
    R4 --> PLAN

    PLAN --> T1["Target A: Fast In-RAM PCM Audio\n(~9ms Rust / ~19ms Node · Cached WAV Decode)\nWAV / M4A Radio Edit + BS.1770 LUFS"]
    PLAN --> T2["Target B: Proxy / 4K / 8K Master MP4\nShared Chromium CDP (Win/Linux/Mac) +\nB-Roll/3D Compositing · Mac WebKit · wgpu"]
    PLAN --> T3["Target C: NLE & Caption Export\nOpenTimelineIO (.otio) · FCPXML · SRT\n+ Custom Players & Editors built on the SDK"]
    PLAN --> T4["Target D: NLE & Caption Export\nOpenTimelineIO (.otio) · FCPXML (.fcpxml)\nTimeline-Synced Subtitles (.srt)"]
```

All four language runtimes (**TypeScript, Rust, Python, and Swift**) open the exact same `.cut` file and produce bit-identical `ResolvedPlan` timelines.

---

## 4. Container Format & SQLite Schema (`CUT1`)

Every `.cut` file is a standard **SQLite 3** database with standard Application File Format headers:

| Header Field | Byte Offset | Value |
|---|---|---|
| SQLite Magic | `0..15` | `"SQLite format 3\0"` |
| `PRAGMA user_version` | `60..63` | `1` |
| `PRAGMA application_id` | `68..71` | `0x43555431` (ASCII `"CUT1"`, decimal `1129665585`) |

Using SQLite as the container provides:
- **Fast lookups at scale:** Indexing 100,000+ word timestamps in a B-tree lets resolvers and search tools query specific moments in milliseconds without loading large text files into memory.
- **Atomic ACID updates:** Flipping a switch, adding an option, trimming a clip, or saving a commit runs inside a transaction so project files never corrupt.
- **Self-contained small assets:** HTML graphics, shaders, fonts, LUTs, and 3D recipes live inside `blobs` while heavy camera originals remain external.
- **Universal support:** Native SQLite ships across macOS, iOS, Windows, Linux, Node, Python, Rust, C/C++, and edge environments.

### The 8 Canonical Tables ([`schema.sql`](./schema.sql))

| Table | Purpose |
|---|---|
| `film` | Output contract (`schema_version = 'cutfile/v1'`, `root_node_id`, `width`, `height`, exact rational `fps_num/fps_den`, `color_space`, `sample_rate`, `channels`, `target_lufs`, and root `meta`). |
| `blobs` | Content-addressed binary store (`sha256` primary key, `mime`, `byte_length`, `data`, `created_at`) for embedded graphics, shaders, fonts, LUTs, 3D scripts, and small cached renders. |
| `assets` | Manifest of all external and embedded sources (`kind`: `video`, `audio`, `av`, `image`, `code`, `3d`, `font`, `lut`; `uri`, `proxy_uri`, `blob_sha256`, `sha256`, `engine`, dimensions, rational `fps`, `sample_rate`, `channels`, `color_space`, rational `duration`, `start_tc`, `meta`). |
| `events` | Indexed source-time intervals inside assets (`kind`: `word`, `caption`, `beat`, `shot`, `action`; `label`; exact rational `in_num/in_den`, `out_num/out_den`, `meta`). |
| `nodes` | Unified recursive film tree (`parent_id`, `overlay_id`, `ord`, `kind`, `layer`, `option_key`, `active_option`, `asset_id`, rational `in`, `out`, `duration`, `rate`, `op_name`, `params`, `meta`). |
| `overlays` | Constraint-anchored secondary layers (`layer`, `start_ref_node_id`, optional `start_event_id`, `start_edge`, rational `start_offset`, `start_fallback`, plus either rational `duration` or `end_ref_node_id` / `end_event_id` / `end_edge` / `end_offset`, `meta`). |
| `locks` | Reproducibility pins mapping `(node_id, input_hash)` to immutable `blob_sha256` or `cached_uri` + `sha256`, `locked_at`, and `meta`. |
| `revisions` | Lightweight Git-like history and undo snapshots (~10 KB per commit) storing `snapshot_json` of the film graph, commit message, author, timestamp, and `parent_id`—without duplicating media blobs. |

---

## 5. Core Concepts

### 5.1 Exact Rational Time (`num / den`)
Broadcast frame rates (`24000/1001`, `30000/1001`, `60000/1001`) and audio sample clocks (`48000 Hz`) drift under floating-point arithmetic over long timelines.

Cutfile stores every timestamp, duration, frame rate, offset, and playback rate as a GCD-reduced integer fraction `(num, den)` with `den > 0`:
- **TypeScript:** `BigInt` (`ts/rational.ts`)
- **Rust:** `i128` intermediate math (`rust/crates/cutfile-core/src/rational.rs`)
- **Python:** `fractions.Fraction` (`python/cutfile.py`)
- **Swift:** `Int64` with direct `CMTime` conversion (`swift/Sources/Cutfile/RationalTime.swift`)

Accumulating `864,000` frames at `1001/24000` seconds (a 10-hour timeline) lands on exact `36036/1` seconds (`1,729,728,000` samples at 48 kHz) with zero drift.

### 5.2 The Option-Space Tree (`Sequence + Stack + Switch`) & Leaf Nodes
Every film is a recursive tree starting at `film.root_node_id`. Every row in `nodes` has one of **9 kinds**:

#### Structural / Option-Space Nodes (3)

| `kind` | What It Does |
|---|---|
| `sequence` | Plays its children (`parent_id = node.id`, sorted by `ord ASC, id ASC`) one after another in time. Total duration equals the exact rational sum of its children. |
| `stack` | Plays its children simultaneously at the same start cursor (`ord ASC, id ASC`). Duration is explicit (`duration_num/duration_den`) or `max(0/1, ...children.duration)`. A single-beat `stack` (e.g. `[video, grade_switch, audio_fade]`) resolves to one `ResolvedSegment`; a multi-segment `stack` wrapping a `sequence` alongside parallel tracks (e.g. `[main_sequence, film_grade_switch, sound_design_switch]`) emits the sequence's `segments` plus full-duration parallel `overlays` (`overlay_id = "__stack_" + sibling.id`, `anchor_resolved_by = "stack"`). |
| `switch` | A live option knob holding named child options (`parent_id = switch.id`, each with a unique `option_key` such as `'v1'`, `'v2'`, `'teaser'`, `'warm'`). `active_option` selects the default option. An option child can be **any** node kind—a single `media` clip, a `stack`, an entire multi-beat `sequence`, an `op` grade, a `code` graphic, a `3d` scene, or another nested `switch`. |

#### Leaf / Media / Effect Nodes (6)

| `kind` | What It Does |
|---|---|
| `media` | Slices video, image, and/or audio from an `asset` over `[in, out]` at exact rational playback `rate` (e.g. `1/1` normal, `1/2` slow-mo, `2/1` speed-up). Duration defaults to `(out - in) / rate`. |
| `card` | Placeholder visual slate (`text`, `bg`) and optional low-level room-tone (`room_tone_db`) so pacing can be auditioned before footage exists. |
| `code` | Sandboxed deterministic program (`html_canvas`, `webgl`, `wgsl`, `metal`, `wasm`) evaluated over `[0, duration]`. |
| `3d` | Reproducible 3D scene recipe (`blender_py`, `usd`, `gltf`, `splat`) + camera/animation parameters over `[t0, t1]`, with rendered video kept external via `locks` and composited natively in `cutfile render`. |
| `gen` | Generative video, audio, SFX, or music (`model`, `prompt`, `seed`, `refs`), pinned via `locks` for deterministic playback and upgradable when newer models release. |
| `op` | Composable operator (`op_name`): audio (`audio.fade`, `audio.gain`, `audio.mix_under_dialogue`), color (`color.lut`, `color.grade`), and visual compositing (`video.transform` with `x`, `y`, `scale`, `opacity`, `crop`; `video.fade` with `in`, `out`). Can wrap a child subtree (`parent_id = op.id`) or act as a sibling modifier inside a `stack`. |

### 5.3 Event Anchoring & Automatic Reflow (`overlays`)
Secondary layers—motion graphics, B-roll, SFX, J/L-cuts, and music beds—are stored in `overlays` with their top-level subtree attached via `nodes.overlay_id = overlays.id`. Anchors target **any** node in the tree (`start_ref_node_id`, optional `end_ref_node_id`) and optionally an indexed event in `events`:

```
timeline_time = leaf.start + (event.in - leaf.in) / leaf.rate + start_offset
```

- **Stable event IDs:** Anchors point to stable event IDs (such as `w_00042`) rather than fragile text matching, so editing a transcript typo or repeating a phrase never breaks timing.
- **Works across media types:** Built-in importers index **Whisper spoken words** (`kind = 'word'`), **SRT subtitles** (`kind = 'caption'`), **musical BPM beat grids** (`kind = 'beat'`), and **FFmpeg scene cuts** (`kind = 'shot'`), and agents can store visual cues (`kind = 'action'`) directly in `events`.
- **Graceful fallbacks & automatic pruning:** If an edit trims past the anchored event, the resolver logs a warning and falls back to `start_fallback` (`anchor_resolved_by = "fallback"`) or the node edge (`anchor_resolved_by = "edge"`). If `start_ref_node_id` sits inside an inactive `switch` option, the overlay cleanly drops out.
- **Switches inside overlays:** An overlay's subtree can itself contain `switch` nodes; the resolver unwraps them and records them in `plan.switches`.

### 5.4 Live Switches & Non-Destructive Auditioning (`--set`)
Because every alternative—a tighter hook, a different camera angle, a second ending sequence, a warm vs. neutral LUT, or an alternate lower-third graphic—is just a `switch` node, there is only **one** override mechanism across the entire ecosystem:

- **CLI:** `--set <switch_id>=<option_key>` (repeatable; `--use <switch_id>=<option_key>` is also accepted as a convenience alias).
- **SDKs:** `overrides` / `{ switches: { [switch_id]: option_key } }`.
- **Zero-write auditioning:** Pass `--set` to `resolve`, `tree`, `diff`, `audio`, `render`, `export`, `doctor`, and `blender` to audition any combination in memory before persisting `nodes.active_option` atomically.

### 5.5 Live HTML/Canvas `code` Layers & Embedded Fonts
An embedded `code` graphic (`engine = "html_canvas"`) follows a minimal deterministic contract:

```html
<!doctype html>
<html>
<head>
  <style>
    html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
    canvas { display: block; width: 100vw; height: 100vh; }
  </style>
</head>
<body>
  <canvas id="c"></canvas>
  <script>
    window.renderFrame = function(t, duration, params) {
      // Deterministically draw frame at exact local seconds `t` inside [0, duration].
      // Runs inside a zero-network sandbox with a renderer-controlled clock.
    };
  </script>
</body>
</html>
```

**Isolation & cross-OS typography:**
- **Custom players** rendering `code` overlays in a browser should load each overlay inside an opaque-origin `sandbox="allow-scripts"` `<iframe>` driven via `postMessage`, isolating graphics from the host DOM, storage, and cookies.
- **`cutfile render`** reuses a single shared headless Chromium session (`ChromiumRendererSession`) across multiple HTML/Canvas overlays instead of relaunching Chromium per overlay.
- **Embedded fonts (`ts/fonts.ts`):** Embed `.woff2`, `.ttf`, or `.otf` files directly into `.cut` via `embedFont()`. Offline renderers (and custom players) inject `@font-face` data-URI rules into `<head>` for consistent typography across macOS, Windows, and Linux.

### 5.6 Reproducibility Locks (`locks`)
Because generative models (`gen`) and external 3D renderers can evolve over time, Cutfile pins outputs in `locks` (`ts/locks.ts`):
- `computeNodeInputHash(node, assetHashes)` hashes the canonical sorted JSON of the node's inputs, parameters, and source asset hashes.
- `lockNodeFromFile()` / `lockNodeFromBytes()` records the rendered output's SHA-256 hash (and `cached_uri` or `blob_sha256`).
- `verifyLocks()` classifies each locked or generative node as `valid`, `stale` (inputs changed), `missing`, or `corrupt` (hash mismatch).
- `clearLocks()` unlocks selected nodes whenever you want to re-render them.

### 5.7 Built-in Revision History (`revisions`), Multi-Step Undo & GC
Every `.cut` file carries its own lightweight Git-like history inside the `revisions` table:
- **Compact structural snapshots (~10 KB per commit):** Each revision stores a `cutfile/v1` JSON snapshot of `{ film, assets, events, nodes, overlays, locks }` along with `message`, `author`, `created_at`, and `parent_id`. Media blobs stay content-addressed in `blobs` and are never duplicated per commit.
- **Atomic restore & multi-step undo:** Save milestones with `cutfile commit`, browse history with `cutfile log`, jump to any prior state with `cutfile checkout`, or step back persistently across separate CLI invocations with `cutfile undo`. `cutfile dump` and `cutfile load` preserve the full `revisions` table losslessly.
- **Comments:** `cutfile comment <film.cut> "<text>" --at 4.5` saves feedback with a snapshot of the film as the reviewer saw it, so it keeps its meaning after the cut changes. Comments appear in `cutfile log`, survive undo and checkout, and are never pruned by `cutfile gc`. Mark one handled with `--resolve <id>`.
- **Storage hygiene (`cutfile doctor` & `cutfile gc`):** Run `cutfile doctor` to catch broken paths/hashes, stale locks, HTML contract issues, missing anchor fallbacks, or orphaned blobs; run `cutfile gc [--keep-revisions N] [--dry-run]` to prune orphaned blobs and old revisions and run SQLite `VACUUM`.

### 5.8 Non-Destructive `.cube` 3D LUT Grading (`ts/lut.ts`)
Any standard Adobe/Iridas `.cube` 3D LUT can be embedded directly inside `.cut` via `embedLut()` (`kind = 'lut'`) and applied via `color.lut` or `color.grade` `op` nodes—on a single clip, behind a `switch` (e.g. `--set grade=warm`), or in a top-level `stack` across the entire timeline:
- **GPU shader evaluation** via `rust/crates/cutfile-gpu` (or any custom WebGL/Metal player) without modifying raw log footage.
- **Matching offline export** via FFmpeg `lut3d` (applied to base footage *before* `code` HTML graphics so titles stay crisp Rec.709).

### 5.9 Reproducible Blender 3D Recipes (`ts/blender.ts` & `python/cutfile.py`)
Cutfile follows one clean rule for Blender 3D shots: **the recipe lives inside `.cut`; rendered video always stays external.**
- **Embedded recipe (`blobs` + `assets(kind='3d', engine='blender_py')`):** Store the lightweight `bpy` Python script (`def build_scene(ctx): ...`), parameters, and target render settings inside `.cut` via `embedBlenderRecipe()` (TS) or `embed_blender_recipe()` (Python). Unpack a runnable project (`recipe.py`, `context.json`, `run_blender.py`) via `cutfile blender dump`.
- **Safe-by-default execution (`--trust`):** Running embedded Blender Python scripts (`cutfile blender render` or `cutfile blender dump --build-blend`) requires explicit opt-in via `--trust` or `CUTFILE_TRUST_SCRIPTS=1`.
- **External rendered video (`locks.cached_uri` + `sha256`, `blob_sha256 = NULL`):** `cutfile blender render --trust` runs headless Blender (`blender --background`), outputs transparent ProRes 4444 `.mov` (for overlays) or `.mp4` (for opaque clips) outside the `.cut` file, and pins its URI and SHA-256 hash in `locks`. Existing renders can also be pinned with `cutfile blender attach`.
- **Automatic staleness & compositing:** Editing the recipe or params changes `input_hash`, flagging stale renders in `cutfile blender list`, `cutfile doctor`, and `verifyLocks()`. `cutfile render` composites locked external 3D clips and transparent alpha overlays seamlessly.

---

## 6. Compilation & Playback Targets

### Target A — Fast In-RAM PCM Audio Radio Edit
Builds a complete stereo 48 kHz mix directly in memory without decoding video:
- **Zero-FFmpeg fast path + cached WAV decode:** Reads required `[in, out]` byte slices directly from 16/24/32-bit PCM or 32-bit float `.wav` files (or embedded blobs) in `<20ms`. Non-WAV `audio`/`av` sources (`.mp4`, `.mov`, `.mp3`, `.m4a`) decode once into `~/.cache/cutfile-audio-cache/` (overrideable via `CUTFILE_AUDIO_CACHE_DIR`) and slice in RAM thereafter.
- Supports exact rational `rate` retiming (`1/2`, `2/1`, etc.), deterministic low-level room tone on `card` placeholders, raised-cosine click-free fades (`audio.fade`), gain (`audio.gain`), and real-time envelope-following ducking (`audio.mix_under_dialogue`).
- **BS.1770 Loudness Normalization (`--normalize`):** Measures integrated LUFS and normalizes toward `film.target_lufs` (e.g. `-14 LUFS`), followed by a transparent soft limiter.

### Target B — Cross-Platform Proxy & 4K/8K Master Renderer
This section describes the bundled `cutfile render`. It is one implementation, not a requirement of the format. See "Conforming Renderers" in [SPEC.md](./SPEC.md).

- **Shared Headless Chromium CDP Session (`ts/render-chromium.ts`):** Zero-dependency Chrome DevTools Protocol driver using Node's built-in `WebSocket`. Auto-detects Chrome, Chromium, or Edge on Windows, Linux, and macOS; reuses one browser session across multiple HTML/Canvas overlays; locks `Date.now`/`performance.now`; blocks network access; and captures exact transparent RGBA PNG frames.
- **Full Video Compositing (`ts/compile-video.ts`):** Composites resolved segments, B-roll (`media` video/image), locked `gen`/`3d` overlays, and HTML/Canvas overlays with exact rational `rate` retiming, `video.transform`, `video.fade`, `.cube` LUTs/`color.grade`, and optional `--normalize` BS.1770 RAM audio.
- **macOS WebKit Fallback (`swift/Sources/CutfileHTMLRender`):** Native offscreen transparent `WKWebView` renderer on macOS when Chromium is unavailable.
- **Cross-Platform GPU Shaders (`rust/crates/cutfile-gpu`):** WGSL compute shaders (`composite.wgsl`, `color_convert.wgsl` with S-Log3 → S-Gamut3.Cine → Rec.709 + 3D `.cube` LUT sampling, and `procedural_card.wgsl`) running via `wgpu` on Metal, DirectX 12, and Vulkan alongside an exact CPU reference implementation.

- **Nothing skipped silently:** Every scene is run as written, including WebGL and WebGPU where the machine supports them. If a scene fails, the render stops and names the scene, its start time, and the error. Anything else left out, such as a 3D shot with no saved render, missing B-roll, or an unknown effect, is printed as a warning and returned in `warnings`.

### Target C — NLE, Caption Export & Custom Players (`ts/export.ts`)
- **OpenTimelineIO (`.otio`) & Final Cut Pro XML (`.fcpxml`):** Exports any resolved cut (honoring `--set sw=opt`) with exact rational timebases, multi-track B-roll/audio overlay lanes, retiming (`LinearTimeWarp` / `timeMap`), color/transform metadata, and segment/code-overlay markers for **DaVinci Resolve, Adobe Premiere Pro, and Final Cut Pro**.
- **Exact Subtitles (`.srt`):** Maps indexed `caption` or `word` events through active switches, trims, and exact rational `rate` retiming into overlap-free `.srt` cues.
- **Custom Players & Editors:** Because `.cut` resolves to a flat, deterministic `ResolvedPlan` JSON via `cutfile resolve` or any of the 4 SDKs, you can build bespoke review players, switch boards, or domain-specific editors directly on top of the format.

---

## 7. CLI Reference (`cutfile` & `cutfile-rs`)

Requires **Node.js ≥ 22.13** (uses built-in `node:sqlite`, zero `npm install` needed) and **FFmpeg**:

### One-Command Setup
```bash
git clone https://github.com/internetvin/cutfile.git && cd cutfile && ./install.sh
```
Installs the global `cutfile` CLI, links the Python 3 SDK (`import cutfile`), and links `skills/cutfile` into your local coding agents.

### Unified Override Flag
Every resolve-aware command accepts repeatable `--set <switch_id>=<option_key>` (and `--use <switch_id>=<option_key>` as a convenience alias):

```bash
# Create a starter .cut film from any local video
cutfile init myfilm.cut /path/to/video.mp4

# Apply atomic declarative JSON patch edits (from file or stdin `-`), with optional commit
cutfile edit myfilm.cut patch.json [--commit "Tighten hook & add B-roll"]
cutfile edit myfilm.cut - --commit "Split on phrase" < patch.json

# Print the resolved Option-Space Tree, switches, segments, overlays, and metadata
cutfile tree myfilm.cut [--set middle=v2] [--set grade=warm]

# Show container statistics (assets, embedded blobs, events, switches, locks, revisions)
cutfile info myfilm.cut [--json]

# Semantic diff between two .cut files or two switch configurations
cutfile diff myfilm.cut --set middle=v2 --set ending=alt

# Emit the flat exact-rational ResolvedPlan JSON
cutfile resolve myfilm.cut [--set sw=opt ...]

# Compile an in-RAM PCM radio edit (.wav or .m4a; --normalize targets film.target_lufs via BS.1770)
cutfile audio myfilm.cut /tmp/radio.wav [--set sw=opt ...] [--normalize]

# Render an MP4 (720p proxy or full-res master) with B-roll, locked 3D/gen & shared-Chromium HTML overlays
cutfile render myfilm.cut /tmp/out.mp4 [--profile proxy|master] [--set sw=opt ...] [--normalize]

# Export to NLEs (OpenTimelineIO / Final Cut Pro XML) or timeline-synced SRT captions
cutfile export myfilm.cut /tmp/out.otio [--format otio|fcpxml|srt] [--set sw=opt ...]
cutfile export myfilm.cut /tmp/out.fcpxml [--set sw=opt ...]
cutfile export myfilm.cut /tmp/captions.srt [--set sw=opt ...]

# Audit container health (SQLite integrity, media/hashes, locks, HTML contract, anchors, orphan blobs)
cutfile doctor myfilm.cut [--verify-hashes] [--json] [--set sw=opt ...]

# Reclaim orphaned blobs and old revisions + SQLite VACUUM
cutfile gc myfilm.cut [--keep-revisions N] [--dry-run]

# Single-file offline sharing & automatic media relinking
cutfile pack myfilm.cut myfilm_packed.cut
cutfile relink myfilm.cut /path/to/media [--dry-run]

# Blender 3D recipes (recipes inside .cut; rendered video stays external; --trust or CUTFILE_TRUST_SCRIPTS=1 to run bpy)
cutfile blender list myfilm.cut [--set sw=opt ...] [--json]
cutfile blender dump myfilm.cut <node-id> [out-dir] [--profile proxy|master] [--build-blend --trust]
cutfile blender render myfilm.cut <node-id> [--out <path>] [--profile proxy|master] [--set sw=opt ...] --trust
cutfile blender attach myfilm.cut <node-id> ./renders/shot.mov

# Built-in Git-like revision history & persistent multi-step undo (~10 KB per commit)
cutfile commit myfilm.cut -m "Tighten cold open and lock graphics"
cutfile comment myfilm.cut "Hold this a beat longer" --at 4.5 [--set <switch>=<option> ...]
cutfile log myfilm.cut [--limit N] [--json]
cutfile checkout myfilm.cut <rev-id>
cutfile undo myfilm.cut

# Lossless JSON export / import round-trip (preserves full `revisions` history)
cutfile dump myfilm.cut backup.json
cutfile load backup.json restored.cut

# Run conformance & multi-runtime test suites
cutfile test
```

### Native Rust CLI (`cutfile-rs`)
```bash
cd rust && cargo build --release --workspace
./target/release/cutfile-rs resolve  ../myfilm.cut --set middle=v2 --set grade=warm
./target/release/cutfile-rs audio    ../myfilm.cut /tmp/radio.wav --set ending=alt --set grade=warm
./target/release/cutfile-rs info     ../myfilm.cut [--set sw=opt ...]
./target/release/cutfile-rs commit   ../myfilm.cut -m "Snapshot"
./target/release/cutfile-rs log      ../myfilm.cut [--limit N] [--json]
./target/release/cutfile-rs checkout ../myfilm.cut <rev-id>
./target/release/cutfile-rs undo     ../myfilm.cut
./target/release/cutfile-rs shader-test /tmp/frame.ppm --width 1280 --height 720 --t 1.25
```

---

## 8. Multi-Language SDK Examples

### TypeScript / Node (`ts/`)
```ts
import {
  Cutfile,
  resolveFilm,
  compileAudioInRam,
  importWhisperWords,
  addBeat,
  addSwitch,
  addOption,
  splitNode,
  setRetime,
  addBrollOverlay,
  addMusicBed,
  diagnoseCutfile,
  gcCutfile,
  exportFilm,
} from "@cutfile/cli";

const file = Cutfile.open("film.cut");
importWhisperWords(file, "INTERVIEW_AV", whisperJson);

addBeat(file, { nodeId: "opening", assetId: "INTERVIEW_AV", in: 0, out: 6, meta: { role: "HOOK" } });
splitNode(file, { nodeId: "opening", phrase: "launch", rightNodeId: "after_launch" });
setRetime(file, { nodeId: "after_launch", rate: [1, 2] });

addSwitch(file, { switchId: "hook_ver", wrapNodeId: "opening", optionKey: "v1" });
addOption(file, { switchId: "hook_ver", optionKey: "v2", assetId: "INTERVIEW_AV", in: 1, out: 5 });

addBrollOverlay(file, {
  overlayId: "ov_broll",
  assetId: "BROLL_MP4",
  nodeId: "opening",
  phrase: "launch",
  duration: [5, 2],
  transform: { x: 0.52, y: 0.08, scale: 0.45, opacity: 0.95 },
});
addMusicBed(file, {
  overlayId: "ov_music",
  assetId: "MUSIC_MP3",
  startNodeId: "opening",
  endNodeId: "after_launch",
  duck: true,
});

const plan = resolveFilm(file, {
  switches: { hook_ver: "v2", ending: "alt", grade: "warm" },
});
const audio = compileAudioInRam(file, plan, { outputPath: "/tmp/audition.wav", normalizeLufs: true });
const otioJson = exportFilm(file, plan, "otio");
const health = diagnoseCutfile(file, { verifyHashes: true });
const gc = gcCutfile(file, { keepRevisions: 20, dryRun: true });
console.log(
  `Compiled ${audio.durationSeconds.toFixed(2)}s (${audio.measuredLufs.toFixed(1)} LUFS) | ok=${health.ok} | reclaimable=${gc.reclaimedBlobBytes}B`
);
file.close();
```

#### Authoring SDK (`ts/author.ts`) & Declarative JSON Patch (`cutfile edit`)
High-level transactional helpers accept `RationalTime`, `[num, den]`, `{ num, den }`, or finite seconds:
- **Tree & Option-Space Builders:** `addNode`, `addBeat`, `addSequence`, `addStack`, `addSwitch` (create a switch or wrap an existing node into one), `addOption`, `setActiveOption`.
- **Editorial Operations:** `trimNode` (in-place or non-destructive via `asNewOptionKey` wrapping/adding into a `switch`), `splitNode` (at rational offset `at` or spoken `phrase`, automatically re-anchoring overlays), `setRetime` (exact rational `rate` with proportional duration update).
- **Overlays:** `addBrollOverlay`, `addCodeOverlay` (embeds HTML into `blobs` and validates `window.renderFrame`), `addMusicBed` (with `audio.fade` and optional `audio.mix_under_dialogue` ducking).
- **Atomic JSON Patch (`applyEditPatch` / `cutfile edit`):** Executes a batch of ops inside one SQLite transaction: `add_asset`, `add_beat`, `add_sequence`, `add_stack`, `add_switch`, `add_option`, `set_active`, `trim_node`, `split_node`, `set_retime`, `add_broll`, `add_code_overlay`, `add_music_bed`, `remove_node`, `remove_overlay`, `set_meta`, `commit`.

```json
{
  "description": "Add tighter hook option, split on keyword, slow-mo reaction, add B-roll & ducked music",
  "ops": [
    { "op": "trim_node", "nodeId": "opening", "trimEnd": [1, 2], "asNewOptionKey": "tight", "activate": true },
    { "op": "split_node", "nodeId": "body", "phrase": "launch", "rightNodeId": "body_after" },
    { "op": "set_retime", "nodeId": "body_after", "rate": [1, 2] },
    { "op": "add_asset", "id": "BROLL_1", "kind": "video", "uri": "/abs/path/broll.mp4" },
    {
      "op": "add_broll",
      "overlayId": "ov_broll_launch",
      "assetId": "BROLL_1",
      "nodeId": "body",
      "phrase": "launch",
      "duration": [5, 2],
      "transform": { "x": 0.52, "y": 0.08, "scale": 0.45, "opacity": 0.95 }
    },
    {
      "op": "add_music_bed",
      "overlayId": "ov_music",
      "assetId": "MUSIC_MP3",
      "startNodeId": "opening",
      "endNodeId": "body_after",
      "duck": true,
      "baseDb": -12,
      "duckDb": -22
    }
  ]
}
```

### Python 3 (`python/cutfile.py` — stdlib only)
```python
from cutfile import Cutfile, resolve_film

with Cutfile.open("film.cut", read_only=True) as f:
    plan = resolve_film(
        f,
        overrides={"hook_ver": "v2", "ending": "alt"},
    )
    print(plan["duration"], plan["switches"], plan["overlays"])
```

### Rust (`rust/crates/cutfile-core` & `cutfile-audio`)
```rust
use cutfile_core::{Cutfile, ResolveOptions, resolve_film};
use cutfile_audio::{compile_audio_in_ram, AudioCompileOptions};

let file = Cutfile::open_read_only("film.cut")?;
let opts = ResolveOptions::default()
    .with_switch("hook_ver", "v2")
    .with_switch("ending", "alt");
let plan = resolve_film(&file, &opts)?;
let res = compile_audio_in_ram(&file, &plan, &AudioCompileOptions::default())?;
println!("Compiled {:.2}s in {:.2}ms", res.duration_seconds, res.ram_compile_ms);
```

### Swift (`swift/Sources/Cutfile` — macOS / iOS with `CMTime`)
```swift
import Cutfile

let file = try Cutfile(path: "film.cut")
let plan = try file.resolve(options: ResolveOptions(switches: ["hook_ver": "v2", "ending": "alt"]))
let cmDuration = plan.duration.cmTime // Native CoreMedia CMTime for AVFoundation / Metal
```

---

## 9. Working with AI Agents

Cutfile includes [`AGENTS.md`](./AGENTS.md) at the repository root so coding and multimodal agents can inspect, edit, explore options, and render `.cut` films directly:

1. **Inspect:** Run `cutfile tree film.cut` to read the Option-Space Tree, active switches, segments, overlays, and editorial metadata in a compact text view.
2. **Edit atomically & explore non-destructively:** Apply batched edits with `cutfile edit film.cut patch.json --commit "..."` (or `ts/author.ts` helpers such as `addBeat`, `addSequence`, `addStack`, `addSwitch`, `addOption`, `trimNode`, `splitNode`, `addBrollOverlay`, `addCodeOverlay`, `addMusicBed`, `setRetime`) so competing options live side by side behind `switch` nodes and compare via `--set <switch>=<option>`.
3. **Anchor live graphics & B-roll to events:** Embed deterministic HTML/Canvas animations (`window.renderFrame`) into `blobs` or overlay B-roll (`media` video/image) and locked `gen`/`3d` clips with `video.transform` / `video.fade`, anchored via `findPhraseEvents()` with fallback offsets.
4. **Verify, audit & hand off:** Run `cutfile doctor film.cut` to catch missing media, stale locks, HTML contract issues, or missing anchor fallbacks; `cutfile diff --set ...` to inspect timing reflows; `cutfile audio --normalize` to audition pacing at `film.target_lufs`; `cutfile gc` to compact unused blobs and revisions; and `cutfile render` or `cutfile export` (`.otio`, `.fcpxml`, `.srt`) for delivery and review.
5. **Checkpoint with `revisions`:** Record clean milestones with `cutfile commit` so every editorial pass can be inspected with `cutfile log`, stepped back persistently with multi-step `cutfile undo`, restored via `cutfile checkout`, and preserved losslessly across `dump`/`load`.

---

## 10. Cross-Runtime Parity & Performance Characteristics

| Dimension | Cutfile Design Guarantee |
|---|---|
| **4-Runtime Parity** | TypeScript, Rust, Python, and Swift resolve `cutfile/v1` trees identically across `sequence`, `stack`, `switch`, `--set` overrides, and node/event-anchored overlay reflows. |
| **In-RAM Audio Compilation** | Direct PCM `.wav` slicing compiles stereo 48 kHz radio edits in milliseconds (~9 ms Rust / ~19 ms warm Node) with click-free fades, rational retiming, dialogue ducking, and BS.1770 LUFS normalization. |
| **Indexed Event Scale** | B-tree indexes on `events(asset_id, in_num, in_den)` and `events(asset_id, kind, label)` resolve 100,000+ indexed word/beat events and dozens of anchored overlays in tens of milliseconds. |
| **10-Hour Zero-Drift Rational Math** | `864,000` frames at `24000/1001` fps resolve to exact `36036/1s` (`1,729,728,000` samples at 48 kHz) with `0.0` drift. |
| **GPU Compute Parity (`wgpu`)** | WGSL compute shaders (`composite.wgsl`, `color_convert.wgsl`, `procedural_card.wgsl`) match the CPU reference implementation within `≤ 1 LSB`. |
| **Self-Contained Portability** | 8 SQLite tables, content-addressed `blobs`, ~10 KB structural `revisions`, and lossless `dump`/`load` JSON exchange. |
