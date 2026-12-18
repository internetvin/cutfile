# AGENTS.md — Working with Cutfile (`.cut`) Films

This guide is for AI agents (Claude Code, Cursor, Codex, Gemini, custom Python/TS harnesses) creating, inspecting, branching, and rendering **Cutfile (`.cut`)** computational films.

## What `.cut` Is
- A single portable **SQLite 3** file with `PRAGMA application_id = 0x43555431` (`"CUT1"`) and `PRAGMA user_version = 1`.
- Canonical schema: `schema.sql`. Full spec: `SPEC.md`.
- Every timestamp/duration/offset is an **exact rational integer ratio `(num, den)`** with `den > 0` (never floats).
- Large camera originals stay external (`assets.uri` / `assets.proxy_uri`); small assets (HTML/Canvas `code` graphics, fonts, shaders, cached renders) are embedded directly inside `blobs` keyed by `sha256`.

## Fast CLI Inspection (Start Here)
```bash
# 1. Read the entire cut, story argument, takes, branches, and overlays in ~30 lines:
node --no-warnings bin/cutfile.mjs tree <film.cut>

# 2. See what changes when switching a take or branch WITHOUT mutating the file:
node --no-warnings bin/cutfile.mjs diff <film.cut> --take b01_hook=t2 --branch seam_ending=branch_b

# 3. Compile a <50ms RAM audio radio edit to listen/evaluate pacing:
node --no-warnings bin/cutfile.mjs audio <film.cut> /tmp/audition.wav --branch seam_ending=branch_b

# 4. Launch the live video + 60fps HTML graphics player in the user's browser:
node --no-warnings bin/cutfile.mjs play <film.cut>

# 5. Render a finished MP4 (cross-platform Chromium CDP or macOS WebKit):
node --no-warnings bin/cutfile.mjs render <film.cut> /tmp/out.mp4 --profile proxy

# 6. Blender 3D recipes (recipes embedded inside .cut; rendered video stays external):
node --no-warnings bin/cutfile.mjs blender list <film.cut>
node --no-warnings bin/cutfile.mjs blender dump <film.cut> <node-id> ./blender_scene
node --no-warnings bin/cutfile.mjs blender render <film.cut> <node-id> [--profile proxy|master]
node --no-warnings bin/cutfile.mjs blender attach <film.cut> <node-id> ./renders/shot.mov

# 7. Built-in Git-like revision snapshots (~10 KB per commit) & instant rollback:
node --no-warnings bin/cutfile.mjs commit <film.cut> -m "Describe the editorial change"
node --no-warnings bin/cutfile.mjs log <film.cut>
node --no-warnings bin/cutfile.mjs checkout <film.cut> <rev-id>
node --no-warnings bin/cutfile.mjs undo <film.cut>
```

## Creating & Editing `.cut` Programmatically
Pick the SDK that matches your runtime (all four resolve `.cut` with **100% exact rational parity**):
- **TypeScript / Node (>=22.13, zero npm deps):** `ts/store.ts`, `ts/resolve.ts`, `ts/events.ts`, `ts/fonts.ts`, `ts/lut.ts`, `ts/blender.ts`, `ts/locks.ts`, `ts/compile-audio.ts`, `ts/compile-video.ts`
- **Python 3 (zero pip deps):** `python/cutfile.py` (`Cutfile`, `RationalTime`, `resolve_film`)
- **Rust (cross-platform native + `wgpu`):** `rust/crates/cutfile-core`, `cutfile-audio`, `cutfile-gpu`, `cutfile-cli` (`cutfile-rs`)
- **Swift (macOS/iOS + `CMTime`):** `swift/Sources/Cutfile/`

## Rules When Editing a Film
1. **Always link real source footage in `assets.uri`:** Never transcode a lower-quality browser copy and write it into `assets.uri` (or `proxy_uri`) just to play in Chrome/Safari. `assets.uri` must always point to the real full-res source file on disk — `cutfile play` automatically caches transient browser-playable streams for ProRes / 10-bit 4:2:2 / MXF / PCM `.mov` files inside `~/.cache/cutfile-browser-cache/` without modifying the `.cut` file.
2. **Never overwrite a working beat destructively when experimenting** — add a new take (`putTake(spanId, "t2", ...)`) or fork a competing path at a `branch_point` (`putBranch(...)`) so the human director can compare both live.
3. **Anchor overlays to indexed events, not global timestamps:**
   - Import Whisper words (`importWhisperWords`), SRT captions (`importSrtSubtitles`), BPM beat grids (`generateBeatGrid`), or FFmpeg shot cuts (`detectSceneCuts`) into `events`.
   - Use `findPhraseEvents(file, assetId, "your phrase")` to get stable `startEventId`/`endEventId`, and always include `start_fallback_offset` in case a future trim removes that word.
4. **Live HTML/Canvas `code` graphics contract:**
   - Embed HTML into `blobs` (`putBlob(html, "text/html; charset=utf-8")`) and register an `asset` with `kind: "code"`, `engine: "html_canvas"`, `blob_sha256`.
   - HTML MUST have `background: transparent` and expose a deterministic frame function:
     ```js
     window.renderFrame = function(t, duration, params) {
       // Draw frame at exact local seconds `t` inside [0, duration].
       // Do NOT rely on setInterval / real wall clock / external network fetches.
     };
     ```
   - For identical typography across Windows, Linux, and macOS, embed `.woff2`/`.ttf` fonts using `embedFont()` from `ts/fonts.ts`.
5. **Open semantic `meta`:** Put story contracts (`title`, `argument`, `structure`), beat intent (`act`, `role`, `rising_action`, `intent`), and taste signals (`human_signal: { tag: "FIRE" | "KILL" | "BRANCH", note }`) in `meta` JSON columns—never invent custom SQLite columns.
6. **Reproducibility for `gen` & Blender `3d` nodes:**
   - For **Blender 3D shots**: store the tiny `bpy` Python recipe inside `.cut` via `embedBlenderRecipe()` (`ts/blender.ts` / `Cutfile.embed_blender_recipe()` in Python) exposing `def build_scene(ctx): ...`. **Keep rendered video external** (`.mov` ProRes 4444 alpha for transparent overlays, `.mp4` for opaque spans) pinned via `cutfile blender render` or `cutfile blender attach` (`locks.cached_uri` + `sha256`, `blob_sha256 = null`)—never stuff rendered video files into `.cut`.
   - For **`gen` nodes**: pin rendered video/audio/music via `ts/locks.ts` (`sha256` + `cached_uri`).
7. **Commit clean checkpoints (`revisions`):** Save lightweight structural snapshots (~10 KB per commit in the 14th table, `revisions`) using `cutfile commit <film.cut> -m "..."` before or after major structural passes so edits can be reviewed with `cutfile log` and rolled back instantly with `cutfile undo` or `cutfile checkout <rev-id>`. Keep commit messages crisp and editorial—never store raw chat traces inside `.cut`.
