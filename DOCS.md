# .cut (Cutfile) — Complete Documentation

> **Repository:** https://github.com/internetvin/cutfile

**An executable media container — footage, live code, color LUTs, Blender 3D recipes, and branching takes inside one portable file.**

`.cut` (Cutfile) represents a film or video project as a single, queryable SQLite database (`application_id = 0x43555431` / `"CUT1"`) that runs natively on **macOS, Windows, Linux, iOS, Android, and Web**. It is designed for workflows where humans and AI agents edit, branch, grade, audition, and render media together.

---

## 1. What `.cut` Is

Most video editing project files store static track layouts tied to one desktop application, while `.mp4` freezes everything into dead pixels. Graphics are baked into heavy files, alternate edits require duplicating timelines, and external scripts or AI agents have no clean way to inspect or modify a cut.

`.cut` brings **footage and executable code into one portable database**. Everything about a cut—timing, competing takes, story branches, word and beat timestamps, live HTML/Canvas/shader graphics, `.cube` 3D color LUTs, Blender `bpy` recipes, fonts, generative media locks, and editorial notes—lives inside **one small `.cut` file**, while multi-gigabyte raw camera footage and rendered 3D/generative videos stay external and linked by hash (or optionally packed into the file for offline sharing via `cutfile pack`).

Three everyday analogies capture how it works:

1. **Formulas instead of hardcoded timestamps**
   Instead of placing a graphic at a fixed timestamp like `00:17.48`, you anchor it to an event—for example, *"appear when the speaker says `'launch'`."* If you shorten an earlier scene by 6 seconds, every anchored graphic, sound cue, and music transition automatically shifts to stay locked to the exact moment it belongs to.
2. **Live code instead of pre-rendered overlays**
   Motion graphics, titles, and diagrams are stored as live HTML/Canvas or GPU shader code (along with embedded fonts) right inside the `.cut` file. The player executes them live over your footage, so the same file renders sharply at 720p, 4K, or 8K—and tweaking a graphic is just editing a few lines of code.
3. **One branching file instead of duplicated projects**
   Every beat in a cut can hold multiple competing takes, and any cut point can fork into multiple competing branches (such as two different endings or story orders). You can flip between versions live without copying your project or touching raw media.

---

## 2. How Cutfile Is Designed

Cutfile is built around a small, durable core so any tool—desktop editor, browser player, mobile app, or AI agent—can read and manipulate the same file reliably:

- **Exact rational timing:** Every timestamp, duration, and frame rate is stored as an exact integer fraction (`num / den`), eliminating floating-point drift across feature-length edits.
- **Interval-based media nodes:** Every visual or audio element—camera clips, placeholder slates, live HTML/Canvas graphics, 3D Blender recipes, generative media, composable operators, and universal Take Stacks (`choice`)—shares one uniform interval interface over `[t0, t1]`, supporting stateful audio (fades, ducking, mixing) and deterministic visuals alike.
- **Content-addressed assets & embedded blobs:** Small assets (HTML graphics, shaders, fonts, `.cube` LUTs, and Blender `bpy` Python recipes) live directly inside the `.cut` file keyed by SHA-256 hash, so files travel cleanly between machines without broken links. Multi-GB raw camera originals and rendered 3D/generative video stay external and are referenced by URI and SHA-256 hash.
- **Indexed events:** Spoken words, captions, musical downbeats, and shot cuts live in an indexed table inside the file so edits and graphics can anchor to stable event IDs and reflow automatically.
- **Native takes & branches:** Alternate versions are first-class primitives, and any player or compiler can audition overrides in memory before committing changes.
- **Built-in revision history (`revisions`):** Lightweight Git-like commit snapshots (~10 KB per commit) live directly inside `.cut` for instant history browsing, checkout, and undo—without duplicating media blobs or storing raw chat traces.
- **Open metadata (`meta`):** Every film, beat, take, branch, asset, and node includes an open JSON `meta` column. Teams and agents can store whatever context their workflow needs—film thesis, act labels, pacing notes, review tags, or custom tool state—without altering the core schema.

---

## 3. Architecture Overview

```mermaid
flowchart TD
    CUT["Single Portable File: film.cut\n(SQLite 3 · application_id = 0x43555431 'CUT1')"]
    CUT --> R1["TypeScript / Node\n(zero npm deps)"]
    CUT --> R2["Rust Core\n(cutfile-core)"]
    CUT --> R3["Python 3 SDK\n(zero pip deps)"]
    CUT --> R4["Swift Package\n(SQLite3 + CMTime)"]

    R1 --> PLAN["Deterministic Resolver\nActive Takes + Branches + Overrides + Event Anchors\n-> Flat Exact-Rational ResolvedPlan"]
    R2 --> PLAN
    R3 --> PLAN
    R4 --> PLAN

    PLAN --> T1["Target A: Fast In-RAM PCM Audio\n(~9ms Rust / ~19ms Node)\nWAV / M4A Radio Edit"]
    PLAN --> T2["Target B: Live 60fps Browser Player\nZero-Copy HTTP Range Video +\nLive Embedded HTML/Canvas Overlays"]
    PLAN --> T3["Target C: Proxy / 4K / 8K Master MP4\nCross-Platform Chromium CDP (Win/Linux/Mac)\nMac WebKit · Rust wgpu WGSL Shaders"]
```

All four language runtimes (**TypeScript, Rust, Python, and Swift**) open the exact same `.cut` file and produce bit-identical resolved timelines.

---

## 4. Container Format & SQLite Schema (`CUT1`)

Every `.cut` file is a standard **SQLite 3** database with standard Application File Format headers:

| Header Field | Byte Offset | Value |
|---|---|---|
| SQLite Magic | `0..15` | `"SQLite format 3\0"` |
| `PRAGMA user_version` | `60..63` | `1` |
| `PRAGMA application_id` | `68..71` | `0x43555431` (ASCII `"CUT1"`, decimal `1129665585`) |

Using SQLite as the container gives Cutfile several practical advantages:
- **Fast lookups at scale:** Indexing 100,000 word timestamps in a B-tree lets resolvers and search tools query specific moments in milliseconds without loading giant text files into memory.
- **Atomic updates:** Switching a take, adding a branch, or saving a note runs inside an ACID transaction, preventing corrupted project files.
- **Self-contained small assets:** Shaders, HTML graphics, fonts, and small caches live inside the file's `blobs` table while heavy raw footage stays external.
- **Universal support:** SQLite is built into macOS, iOS, Windows, Linux, Python, Node, Rust, C/C++, and web runtimes.

### The 14 Tables ([`schema.sql`](./schema.sql))

| Table | Purpose |
|---|---|
| `film` | Output format (`width`, `height`, exact rational `fps_num/fps_den`, `color_space`, `sample_rate`, `channels`, `target_lufs`), `root_sequence_id`, and root `meta`. |
| `blobs` | Content-addressed binary store (`sha256` primary key, `mime`, `byte_length`, `data`) for embedded graphics, shaders, fonts, and cached renders. |
| `assets` | Manifest of all external and embedded sources (`kind`: `video`, `audio`, `av`, `image`, `code`, `3d`, `font`, `lut`; `uri`, `proxy_uri`, `blob_sha256`, `sha256`, dimensions, rational `fps`, `sample_rate`, `color_space`, `start_tc`). |
| `events` | Indexed time intervals inside assets (`kind`: `word`, `caption`, `beat`, `shot`, `action`; `label`; exact rational `in_num/in_den`, `out_num/out_den`). |
| `sequences` | Named ordered timelines (the root timeline and every branch arm). |
| `spans` | Atomic beats or segments holding `active_take_id` and open `meta`. |
| `takes` | Competing takes per span (`(span_id, id)` primary key) with exact rational `duration_num/duration_den`. |
| `branch_points` | Fork points inside any sequence holding `active_branch_id`. |
| `branches` | Competing branch arms (`(branch_point_id, id)` primary key), each pointing to a child `sequence_id`. |
| `sequence_items` | Ordered items (`ord`) inside a sequence—each item is either a `span` or a `branch_point`. |
| `nodes` | Computational DAG nodes (`kind`: `media`, `card`, `code`, `3d`, `gen`, `op`, `choice`) owned by a `take`, an `overlay`, or a parent `node` (`parent_node_id`). |
| `overlays` | Anchored secondary layers (`start_ref_span_id`, optional `start_event_id`, `start_edge`, rational `start_offset`, `start_fallback_offset`, plus either rational `duration` or an `end_ref_span_id` anchor). |
| `locks` | Reproducibility pins mapping `(node_id, input_hash)` to immutable `blob_sha256` or `cached_uri` + `sha256`. |
| `revisions` | Lightweight Git-like history and undo snapshots (~10 KB per commit) storing structural edit state, commit message, timestamp, and parent pointer—without duplicating media blobs or storing raw chat traces. |

---

## 5. Core Concepts

### 5.1 Exact Rational Time (`num / den`)
Broadcast frame rates (`24000/1001`, `30000/1001`, `60000/1001`) and audio sample clocks (`48000 Hz`) cannot be represented cleanly in floating-point seconds without accumulating small rounding errors over long edits.

Cutfile stores every timestamp, duration, frame rate, and offset as a GCD-reduced integer fraction `(num, den)` with `den > 0`:
- **TypeScript:** `BigInt` (`ts/rational.ts`)
- **Rust:** `i128` intermediate math (`rust/crates/cutfile-core/src/rational.rs`)
- **Python:** `fractions.Fraction` (`python/cutfile.py`)
- **Swift:** `Int64` with direct `CMTime` conversion (`swift/Sources/Cutfile/RationalTime.swift`)

Accumulating `864,000` frames at `1001/24000` seconds (a 10-hour timeline) lands on exact `36036/1` seconds (`1,729,728,000` samples at 48 kHz) with zero drift.

### 5.2 Computational Nodes
Every visual or audio element in a take or overlay is a node evaluated over an interval `[t0, t1]`. There are **7 node kinds**:

| `kind` | What It Does |
|---|---|
| `media` | Slices video and/or audio from an `asset` over `[in, out]` at playback `rate` (e.g., `1/1` normal, `1/2` slow-mo, `2/1` speed-up). |
| `card` | Placeholder visual slate (`text`, `bg`) and optional warm room-tone (`room_tone_db`) so pacing can be felt before footage or B-roll exists. |
| `code` | Sandboxed deterministic program (`html_canvas`, `webgl`, `wgsl`, `metal`, `wasm`) evaluated over `[t0, t1]`. |
| `3d` | Reproducible 3D scene recipe (`blender`, `usd`, `gltf`, `splat`) + camera/animation parameters over `[t0, t1]`, with rendered video kept external via `locks`. |
| `gen` | Generative video, audio, SFX, or music (`model`, `prompt`, `seed`, `refs`), pinned via `locks` for consistent playback and upgradable when newer models release. |
| `op` | Any composable operator wrapping child `inputs` (such as `audio.fade`, `audio.gain`, `audio.mix_under_dialogue`, `color.lut`, `color.grade`, or learned audio/video processors). |
| `choice` | Universal **Take Stack** wrapping competing child nodes (camera angles, graphics, LUT grades, audio mixes, or 3D takes) so you can flip takes live on *anything* without duplicating timelines. |

### 5.3 Event Anchoring & Automatic Reflow
Secondary layers—motion graphics, B-roll, SFX, J/L-cuts, and music beds—are anchored relative to a beat and optionally to an indexed event inside `events`:

```
timeline_time = span.start + (event_edge - media_node.in) / media_node.rate + start_offset
```

- **Stable IDs:** Anchors point to stable event IDs (such as `w_00042`) rather than fragile text matching, so editing a transcript typo or repeating a phrase never breaks timing.
- **Works across media types:** Built-in importers index **Whisper spoken words** (`kind = 'word'`), **SRT subtitles** (`kind = 'caption'`), **musical BPM beat grids** (`kind = 'beat'`), and **FFmpeg scene cuts** (`kind = 'shot'`).
- **Live-action visual cues (`action`):** Agents populate `events` on demand—transcribing speech or peeking frames only for footage they touch—and can save visual descriptions/cues (`kind = 'action'`, framing, energy, actions) directly into `events` so visual and dialogue memory persists across chats and agents.
- **Graceful fallbacks:** If a take trims past the anchored event, the resolver logs a warning and falls back to `start_fallback_offset`. If the referenced span is on an inactive branch, the overlay automatically drops out.

### 5.4 Takes & Seam Branches
- **Beat-level takes:** Any span holds multiple takes (`t1`, `t2`, ...) with independent durations and node trees.
- **Seam-level branches:** Any `branch_point` inside a sequence forks into competing child sequences (`branch_a`, `branch_b`, ...), including nested branches with cycle detection.
- **Non-destructive auditioning:** Pass `takeOverrides` and `branchOverrides` at resolve, playback, or render time to compare versions immediately without modifying the `.cut` file. Persist your chosen cut atomically whenever you're ready.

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

**Consistent fonts across operating systems:** Embed `.woff2`, `.ttf`, or `.otf` files directly into `.cut` via `embedFont()` (`ts/fonts.ts`). Both the browser player and offline renderers automatically inject `@font-face` data-URI rules into `<head>` so typography matches cleanly across macOS, Windows, and Linux.

### 5.6 Reproducibility Locks (`locks`)
Because generative models (`gen`) and external renderers can change over time, Cutfile includes a built-in lock table (`ts/locks.ts`):
- `computeNodeInputHash(node, assetHashes)` hashes the canonical sorted JSON of `{ kind, asset_id, in, out, rate, op_name, params, inputs, asset_sha256 }`.
- `lockNodeFromFile()` / `lockNodeFromBytes()` records the rendered output's SHA-256 hash (and optionally embeds the bytes inside `blobs`).
- `verifyLocks()` reports each locked or generative node as `valid`, `stale` (inputs changed), `missing`, or `corrupt` (hash mismatch).
- `clearLocks()` unlocks selected nodes whenever you want to re-generate them on a newer model.

### 5.7 Built-in Revision History (`revisions`)
Every `.cut` file carries its own lightweight Git-like history inside the `revisions` table—no external repository or duplicated project folders required:
- **Compact structural snapshots (~10 KB per commit):** Each revision records the film's structural state (sequences, spans, takes, branches, nodes, overlays, and metadata) along with a concise message, timestamp, and parent revision. Media blobs stay content-addressed in `blobs` and are never duplicated per commit, and raw chat traces are never stored.
- **Instant history & rollback:** Save milestones with `cutfile commit`, browse history with `cutfile log`, jump to any prior state with `cutfile checkout`, or step back immediately with `cutfile undo`.

### 5.8 Non-Destructive `.cube` 3D LUT Grading (`ts/lut.ts`)
Any standard Adobe/Iridas `.cube` 3D LUT can be embedded directly inside `.cut` via `embedLut()` (`kind = 'lut'`) and applied via `color.lut` or `color.grade` `op` nodes—on a single clip, a Take Stack (`choice`), or across the whole timeline:
- **Live 60fps WebGL grading** in `cutfile play` without touching raw camera log footage.
- **Matching offline export** via FFmpeg `lut3d` (applied to base footage *before* `code` HTML graphics so titles stay crisp Rec.709).

### 5.9 Reproducible Blender 3D Recipes (`ts/blender.ts` & `python/cutfile.py`)
Cutfile follows one clean rule for Blender 3D shots: **the recipe lives inside `.cut`; rendered video always stays external.**
- **Embedded recipe (`blobs` + `assets(kind='3d', engine='blender')`):** Store the lightweight `bpy` Python script (`def build_scene(ctx): ...`), parameters, and target Blender version/render settings inside `.cut` via `embedBlenderRecipe()` (TS) or `embed_blender_recipe()` (Python). Anyone with the `.cut` file can unpack a runnable project (`recipe.py`, `context.json`, `run_blender.py`) via `cutfile blender dump` to inspect, remix, or re-render the exact shot in Blender.
- **External rendered video (`locks.cached_uri` + `sha256`, `blob_sha256 = null`):** `cutfile blender render` runs headless Blender (`blender --background`), encodes transparent ProRes 4444 `.mov` (for overlays) or `.mp4` (for opaque spans) *outside* the `.cut` file (`.cut-renders/`), and pins its path and SHA-256 hash in `locks`. You can also pin an already-rendered clip with `cutfile blender attach`.
- **Automatic staleness & compositing:** Editing the recipe or params changes the node’s `input_hash` so `cutfile blender list` and `verifyLocks()` immediately flag the render as `stale`. `cutfile render` composites locked external Blender spans and transparent alpha overlays seamlessly into the final MP4.

---

## 6. Compilation & Playback Targets

### Target A — Fast In-RAM PCM Audio Radio Edit
Builds a complete stereo 48 kHz mix directly in memory without decoding video:
- Reads only the required `[in, out]` byte slices from 16/24/32-bit PCM or 32-bit float WAV files (or embedded blobs).
- Generates deterministic low-level room tone on `card` placeholders.
- Applies raised-cosine click-free fades (`audio.fade`), gain (`audio.gain`), and real-time envelope-following ducking (`audio.mix_under_dialogue`) that dips music under dialogue automatically.
- Applies a transparent soft limiter (`|x| <= 0.95` linear, smooth `tanh` ceiling above).
- **Performance:** ~9 ms in Rust (`cutfile-rs audio`), ~19 ms warm in Node (`ts/compile-audio.ts`).

### Target B — Live 60fps Browser Video & Graphics Player (`web-inspector/`)
- Streams large 4K MP4/MOV source files straight from disk using **HTTP `206 Partial Content` byte-range requests** (no file duplication).
- **Double-buffered `<video>` playback** pre-seeks upcoming spans for seamless cuts.
- Renders embedded HTML/Canvas `code` layers live at 60fps in transparent sandboxed `<iframe>` overlays directly over the video.
- Includes live highlighted word captions, interactive rising-action visualization, instant take/branch flip controls, an interactive RAM-compiled audio waveform scrubber, and one-click MP4 export.

### Target C — Cross-Platform Proxy & 4K/8K Master Renderer
- **Chromium CDP Renderer (`ts/render-chromium.ts`):** Zero-dependency Chrome DevTools Protocol driver using Node's built-in `WebSocket`. Auto-detects Chrome, Chromium, or Edge on **Windows, Linux, and macOS**, locks `Date.now`/`performance.now`, blocks network access, captures exact transparent RGBA PNG frames (`deviceScaleFactor: 1`), and composites over video with FFmpeg.
- **macOS WebKit Fallback (`swift/Sources/CutfileHTMLRender`):** Native offscreen transparent `WKWebView` renderer when Chromium is not installed on macOS.
- **Cross-Platform GPU Shaders (`rust/crates/cutfile-gpu`):** WGSL compute shaders (`composite.wgsl`, `color_convert.wgsl` with S-Log3 → S-Gamut3.Cine → Rec.709 + 3D `.cube` LUT sampling, and `procedural_card.wgsl`) running via `wgpu` on **Metal (Mac/iOS), DirectX 12 / Vulkan (Windows), and Vulkan (Linux)** alongside an exact CPU reference implementation.

---

## 7. CLI Reference (`cutfile` & `cutfile-rs`)

Requires **Node.js ≥ 22.13** (uses built-in `node:sqlite`, zero `npm install` needed) and **FFmpeg**:

### One-Command Setup
```bash
git clone https://github.com/internetvin/cutfile.git && cd cutfile && ./install.sh
```
Installs the global `cutfile` CLI, links the Python 3 SDK (`import cutfile`), and automatically links `skills/cutfile` into your installed AI agents (**Claude Code, Codex, Cursor, Gemini / Antigravity**).

```bash
# Create a playable multi-take, multi-branch .cut starter film from any local video
cutfile init myfilm.cut /path/to/video.mp4

# Launch the live 60fps browser video + HTML graphics player
cutfile play myfilm.cut [--port 4173]

# Print the cut structure, takes, branches, overlays, and metadata
cutfile tree myfilm.cut [--take span=take] [--branch bp=branch]

# Show container statistics (assets, embedded blobs, events, locks)
cutfile info myfilm.cut [--json]

# Semantic diff between two .cut files or two take/branch configurations
cutfile diff myfilm.cut --take b01_open=t2 --branch seam_ending=branch_b

# Emit the flat exact-rational ResolvedPlan JSON
cutfile resolve myfilm.cut [--take k=v] [--branch k=v]

# Compile an in-RAM PCM radio edit (.wav or .m4a)
cutfile audio myfilm.cut /tmp/radio.wav [--branch seam_ending=branch_b]

# Render an MP4 (720p proxy or full-res master) with live HTML/Canvas & locked 3D overlays
cutfile render myfilm.cut /tmp/out.mp4 [--profile proxy|master]

# Single-file offline sharing & automatic media relinking
cutfile pack myfilm.cut myfilm_packed.cut
cutfile relink myfilm.cut /path/to/media [--dry-run]

# Blender 3D recipes (recipes inside .cut; rendered video stays external)
cutfile blender list myfilm.cut [--json]
cutfile blender dump myfilm.cut <node-id> [out-dir]
cutfile blender render myfilm.cut <node-id> [--out <path>] [--profile proxy|master]
cutfile blender attach myfilm.cut <node-id> ./renders/shot.mov

# Built-in Git-like revision history & undo snapshots (~10 KB per commit)
cutfile commit myfilm.cut -m "Tighten cold open and lock graphics"
cutfile log myfilm.cut
cutfile checkout myfilm.cut <rev-id>
cutfile undo myfilm.cut

# Lossless JSON export / import round-trip
cutfile dump myfilm.cut backup.json
cutfile load backup.json restored.cut

# Run conformance (including 100k-event stress benchmark) + Python SDK tests
cutfile test
```

### Native Rust CLI (`cutfile-rs`)
```bash
cd rust && cargo build --release --workspace
./target/release/cutfile-rs resolve ../myfilm.cut --take b01_open=t2
./target/release/cutfile-rs audio   ../myfilm.cut /tmp/radio.wav --branch seam_ending=branch_b
./target/release/cutfile-rs info    ../myfilm.cut
./target/release/cutfile-rs shader-test /tmp/frame.ppm --width 1280 --height 720 --t 1.25
```

---

## 8. Multi-Language SDK Examples

### TypeScript / Node (`ts/`)
```ts
import { Cutfile } from "./ts/store.ts";
import { resolveFilm } from "./ts/resolve.ts";
import { compileAudioInRam } from "./ts/compile-audio.ts";
import { importWhisperWords, findPhraseEvents } from "./ts/events.ts";

const file = Cutfile.open("film.cut");
importWhisperWords(file, "INTERVIEW_WAV", whisperJson);
const match = findPhraseEvents(file, "INTERVIEW_WAV", "key phrase");

const plan = resolveFilm(file, {
  takeOverrides: { b01_open: "t2" },
  branchOverrides: { seam_ending: "branch_b" },
});
const audio = compileAudioInRam(file, plan, { outputPath: "/tmp/audition.wav" });
console.log(`Compiled ${audio.durationSeconds.toFixed(2)}s in ${audio.ramCompileMs.toFixed(2)}ms`);
file.close();
```

### Python 3 (`python/cutfile.py` — stdlib only)
```python
from cutfile import Cutfile, resolve_film

with Cutfile.open("film.cut", read_only=True) as f:
    plan = resolve_film(
        f,
        take_overrides={"b01_open": "t2"},
        branch_overrides={"seam_ending": "branch_b"},
    )
    print(plan["duration"], plan["overlays"])
```

### Rust (`rust/crates/cutfile-core` & `cutfile-audio`)
```rust
use cutfile_core::{Cutfile, ResolveOptions, resolve_film};
use cutfile_audio::{compile_audio_in_ram, AudioCompileOptions};

let file = Cutfile::open_read_only("film.cut")?;
let opts = ResolveOptions::default().with_branch_override("seam_ending", "branch_b");
let plan = resolve_film(&file, &opts)?;
let res = compile_audio_in_ram(&file, &plan, &AudioCompileOptions::default())?;
println!("Compiled {:.2}s in {:.2}ms", res.duration_seconds, res.ram_compile_ms);
```

### Swift (`swift/Sources/Cutfile` — macOS / iOS with `CMTime`)
```swift
import Cutfile

let file = try Cutfile(path: "film.cut")
let plan = try file.resolve(options: ResolveOptions(takeOverrides: ["b01_open": "t2"]))
let cmDuration = plan.duration.cmTime // Native CoreMedia CMTime for AVFoundation / Metal
```

---

## 9. Working with AI Agents

Cutfile includes [`AGENTS.md`](./AGENTS.md) at the repository root so coding and multimodal agents (Claude Code, Cursor, Codex, Gemini) can immediately inspect, edit, and render `.cut` films:

1. **Inspect:** Run `cutfile tree film.cut` to read the cut's structure, editorial notes, takes, branches, and overlays in a compact text view.
2. **Branch instead of overwriting:** Add alternative edits as new takes (`putTake`) or competing branches (`putBranch`) so a human director can compare versions side by side.
3. **Anchor live graphics to events:** Embed deterministic HTML/Canvas animations (`window.renderFrame`) into `blobs` and anchor them to spoken words, beats, or shot cuts via `findPhraseEvents()`.
4. **Verify before handing off:** Run `cutfile diff` to inspect exact timing reflows and `cutfile audio` to audition pacing in milliseconds before opening the cut in `cutfile play`.
5. **Checkpoint with `revisions`:** Record clean milestones with `cutfile commit` so every structural pass can be reviewed via `cutfile log` and rolled back with `cutfile undo` or `cutfile checkout`.

---

## 10. Verified Benchmarks & Test Coverage

| Check | Measured Result |
|---|---|
| **4-Runtime Parity** | TypeScript, Rust, Python, and Swift resolve `.cut` files identically across takes, branches, and event-anchored reflows |
| **Rust In-RAM Audio (`cutfile-rs`)** | `9.13 ms` for an 8.0s 48 kHz stereo WAV with click-free fades and real-time dialogue ducking |
| **Node In-RAM Audio (`ts/compile-audio.ts`)** | `19.0 ms` warm for a 9.5s 48 kHz stereo WAV |
| **100,000-Event Stress Test** | `100,000` indexed events, `500` spans (`1,000` takes), `10` branch points, `50` anchored overlays: full resolve in **`25.4 ms`**, all-branch switch in **`28.5 ms`**, full 50-overlay reflow in **`29.2 ms`** |
| **10-Hour Rational Drift Test** | `864,000` frames at `24000/1001` fps = exact `36036/1s` (`1,729,728,000` samples at 48 kHz) with `0.0` drift |
| **GPU Compute Parity (`wgpu`)** | WGSL compute shaders verified on Apple Metal against CPU reference (`≤ 1 LSB` difference across all shaders) |
| **Automated Suites** | Conformance `20/20 PASS` · Python `16/16 PASS` · Rust `25/25 PASS` · Swift `3/3 PASS` · Cross-Platform Chromium CDP (720p & 4K) `PASS` |
