# AGENTS.md — Working with Cutfile (`.cut`) Films

This guide is for AI agents (Claude Code, Cursor, Codex, Gemini, custom Python/TS harnesses) creating, inspecting, branching, and rendering **Cutfile (`.cut`)** computational films.

## What `.cut` Is
- A single portable **SQLite 3** file with `PRAGMA application_id = 0x43555431` (`"CUT1"`) and `PRAGMA user_version = 1`.
- Canonical schema: `schema.sql`. Full spec: `SPEC.md`.
- Every timestamp/duration/offset is an **exact rational integer ratio `(num, den)`** with `den > 0` (never floats).
- Large camera originals stay external (`assets.uri` / `assets.proxy_uri`); small assets (HTML/Canvas `code` graphics, fonts, shaders, cached renders) are embedded directly inside `blobs` keyed by `sha256`.

## Fast CLI Inspection, Editing & Export (Start Here)
> All resolve-aware commands (`resolve`, `tree`, `diff`, `audio`, `render`, `export`, `doctor`, `blender`) accept repeatable `--take span=take`, `--branch bp=branch`, and `--node choice=take` in-memory overrides.

```bash
# 1. Read the entire cut, story argument, takes, branches, choice stacks, and overlays (~30 lines):
cutfile tree <film.cut> [--take span=take] [--branch bp=branch] [--node choice=take]

# 2. See what changes when switching a take, branch, or choice node WITHOUT mutating the file:
cutfile diff <film.cut> --take b01_hook=t2 --branch seam_ending=branch_b --node grade_stack=warm_lut

# 3. Apply atomic multi-step edits declaratively from a JSON patch file or stdin (`-`):
cutfile edit <film.cut> patch.json --commit "Tighten hook, add B-roll & ducked music"
cutfile edit <film.cut> - --commit "Split beat and slow-mo" < patch.json

# 4. Compile an in-RAM audio radio edit (optional --normalize for BS.1770 LUFS -> film.target_lufs):
cutfile audio <film.cut> /tmp/audition.wav --branch seam_ending=branch_b --normalize

# 5. Launch live 60fps video + B-roll/3D + sandboxed HTML/Canvas player in the browser:
cutfile play <film.cut> [--port 4173]

# 6. Render finished MP4 (shared headless Chromium CDP session or macOS WebKit):
cutfile render <film.cut> /tmp/out.mp4 --profile proxy --normalize

# 7. Export to NLEs (DaVinci Resolve / Premiere / Final Cut) or timeline-synced SRT captions:
cutfile export <film.cut> /tmp/edit.otio [--format otio|fcpxml|srt] [--take/--branch/--node]
cutfile export <film.cut> /tmp/edit.fcpxml
cutfile export <film.cut> /tmp/captions.srt

# 8. Audit integrity, media availability/hashes, locks, HTML contract, anchors & orphan blobs:
cutfile doctor <film.cut> [--verify-hashes] [--json] [--take/--branch/--node]
cutfile gc <film.cut> [--keep-revisions 20] [--dry-run]

# 9. Blender 3D recipes (recipes inside .cut; rendered video stays external; --trust or CUTFILE_TRUST_SCRIPTS=1 required to execute bpy scripts):
cutfile blender list <film.cut> [--node choice=take] [--json]
cutfile blender dump <film.cut> <node-id> ./blender_scene [--build-blend --trust]
cutfile blender render <film.cut> <node-id> [--profile proxy|master] --trust
cutfile blender attach <film.cut> <node-id> ./renders/shot.mov

# 10. Built-in Git-like revision snapshots (~10 KB/commit), persistent multi-step undo & lossless JSON round-trip:
cutfile commit <film.cut> -m "Describe the editorial change"
cutfile log <film.cut>
cutfile checkout <film.cut> <rev-id>
cutfile undo <film.cut>                 # Persists head revision across CLI runs (repeatable multi-step undo)
cutfile dump <film.cut> backup.json     # Includes lossless `revisions` history
cutfile load backup.json restored.cut
```

## Declarative JSON Patch Editing (`cutfile edit` / `applyEditPatch`)
Prefer `cutfile edit <film.cut> <patch.json|-> [--commit "<msg>"]` for atomic multi-op edits (all `ops` run in one SQLite transaction and roll back cleanly on any error):

```json
{
  "description": "Tighten hook, split on keyword, slow-mo reaction, add B-roll & ducked music",
  "ops": [
    { "op": "trim_take", "spanId": "b01_open", "takeId": "t1", "trimEnd": [1, 2], "asNewTakeId": "t3", "activate": true },
    { "op": "split_span", "spanId": "b02_body", "phrase": "launch", "rightSpanId": "b02_after" },
    { "op": "set_retime", "spanId": "b02_after", "rate": [1, 2] },
    { "op": "add_asset", "id": "BROLL_1", "kind": "video", "uri": "/abs/path/broll.mp4" },
    {
      "op": "add_broll",
      "overlayId": "ov_broll_launch",
      "assetId": "BROLL_1",
      "spanId": "b02_body",
      "phrase": "launch",
      "duration": [5, 2],
      "transform": { "x": 0.52, "y": 0.08, "scale": 0.45, "opacity": 0.95 }
    },
    {
      "op": "add_music_bed",
      "overlayId": "ov_music",
      "assetId": "MUSIC_MP3",
      "startSpanId": "b01_open",
      "endSpanId": "b02_after",
      "duck": true,
      "baseDb": -12,
      "duckDb": -22
    }
  ]
}
```

Supported patch ops: `add_asset`, `add_beat`, `add_take`, `trim_take`, `split_span`, `set_active_take`, `add_branch`, `set_active_branch`, `set_active_node_take`, `add_broll`, `add_code_overlay`, `add_music_bed`, `add_choice_stack`, `set_retime`, `remove_overlay`, `set_meta`, `commit`. Time fields accept rational tuples `[num, den]`, `{ num, den }`, or finite seconds.

## Creating & Editing `.cut` Programmatically
Pick the SDK that matches your runtime (all four resolve `.cut` with **100% exact rational parity**):
- **Ergonomic Agent Authoring SDK (`ts/author.ts`):**
  - `addBeat(file, opts)` — create span + initial take (auto-computes duration & click-free `audio.fade`) and insert into sequence.
  - `addTake(file, opts)` — attach a competing take (`t2`, `t3`, ...) to an existing span without overwriting `t1`.
  - `trimTake(file, opts)` — trim `in`/`out`/`trimStart`/`trimEnd`/`duration` in place or clone non-destructively via `asNewTakeId`.
  - `splitSpan(file, opts)` — split a span at rational offset `at` or spoken `phrase`, automatically re-anchoring overlays.
  - `addBrollOverlay(file, opts)` — anchor `media` (video/av/image) B-roll to a span edge or `phrase` (auto `start_fallback_offset`) with optional `transform` (`video.transform`: `x`, `y`, `scale`, `opacity`, `crop`).
  - `addCodeOverlay(file, opts)` — embed HTML into `blobs`, validate `window.renderFrame`, register `code` asset, and anchor with fallback offset.
  - `addMusicBed(file, opts)` — span-anchored music overlay with `audio.fade` and optional `audio.mix_under_dialogue` ducking (`duck`, `baseDb`, `duckDb`).
  - `addChoiceStack(file, opts)` — attach a universal `choice` Take Stack to any take or overlay (testable with `--node choice=take`).
  - `setRetime(file, opts)` — set exact rational `rate` (`[1, 2]` slow-mo, `2` speed-up) and proportionally adjust take duration.
  - `applyEditPatch(file, patch)` — execute an atomic transactional `EditPatch` (powers `cutfile edit`).
- **Core TypeScript / Node (>=22.13, zero npm deps):** `ts/store.ts`, `ts/resolve.ts`, `ts/author.ts`, `ts/doctor.ts` (`diagnoseCutfile`, `gcCutfile`), `ts/export.ts` (`exportFilm`, `exportOtio`, `exportFcpxml`, `exportSrt`), `ts/events.ts`, `ts/fonts.ts`, `ts/lut.ts`, `ts/blender.ts`, `ts/locks.ts`, `ts/compile-audio.ts`, `ts/compile-video.ts`, `ts/inspect.ts`
- **Python 3 (zero pip deps):** `python/cutfile.py` (`Cutfile`, `RationalTime`, `resolve_film`)
- **Rust (cross-platform native + `wgpu`):** `rust/crates/cutfile-core`, `cutfile-audio`, `cutfile-gpu`, `cutfile-cli` (`cutfile-rs`)
- **Swift (macOS/iOS + `CMTime`):** `swift/Sources/Cutfile/`

## Rules When Editing a Film
1. **Always link real source footage in `assets.uri`:** Never transcode a lower-quality browser copy and write it into `assets.uri` (or `proxy_uri`) just to play in Chrome/Safari. `assets.uri` must always point to the real full-res source file on disk — `cutfile play` automatically caches transient browser-playable streams inside `~/.cache/cutfile-browser-cache/` without modifying the `.cut` file.
2. **Direct non-WAV audio works automatically:** `audio` and `av` nodes can reference `.mp4`, `.mov`, `.mp3`, or `.m4a` directly—`compileAudioInRam` transparently decodes and caches PCM WAVs in `~/.cache/cutfile-audio-cache/` (overrideable via `CUTFILE_AUDIO_CACHE_DIR`), while `.wav` sources keep the zero-FFmpeg `<20ms` RAM fast path. Use `--normalize` on `audio`/`render` for BS.1770 LUFS targeting `film.target_lufs`.
3. **Never overwrite a working beat destructively when experimenting:** Add a competing take (`addTake` / `trimTake(..., { asNewTakeId })`), stack choices (`addChoiceStack`), or fork a competing path at a `branch_point` (`addBranch` / `putBranch`) so the human director can compare live via `--take`, `--branch`, and `--node choice=take`.
4. **Overlays, compositing & retiming:**
   - B-roll (`media` video/image) and locked `gen`/`3d` overlays composite natively in both `cutfile render` and `cutfile play`, supporting `video.transform` (`x`, `y`, `scale`, `opacity`, `crop`) and `video.fade` (`in`, `out`) ops.
   - Exact rational `rate` retiming works consistently in audio, video, browser preview, and exports.
   - Anchor overlays to indexed `events` (Whisper `importWhisperWords`, SRT `importSrtSubtitles`, BPM `generateBeatGrid`, shot cuts `detectSceneCuts`, or `findPhraseEvents`) and always include `start_fallback_offset` (`addBrollOverlay`/`addCodeOverlay` compute it automatically from `phrase`).
5. **Live HTML/Canvas `code` graphics contract:**
   - Embed HTML into `blobs` (`putBlob(html, "text/html; charset=utf-8")`) and register an `asset` with `kind: "code"`, `engine: "html_canvas"`, `blob_sha256` (or call `addCodeOverlay`).
   - HTML MUST set `background: transparent`, make zero external network requests, and expose:
     ```js
     window.renderFrame = function(t, duration, params) {
       // Draw frame at exact local seconds `t` inside [0, duration].
       // Do NOT rely on setInterval / real wall clock / external network fetches.
     };
     ```
   - `cutfile play` isolates overlays in opaque-origin `sandbox="allow-scripts"` iframes driven via `postMessage`; `cutfile render` reuses one shared headless Chromium session across multiple `code` overlays.
   - Embed `.woff2`/`.ttf` fonts with `embedFont()` (`ts/fonts.ts`) for identical cross-OS typography.
6. **Open semantic `meta`:** Put story contracts (`title`, `argument`, `structure`), beat intent (`act`, `role`, `rising_action`, `intent`), and taste signals (`human_signal: { tag: "FIRE" | "KILL" | "BRANCH", note }`) in `meta` JSON columns—never invent custom SQLite columns.
7. **Reproducibility & trust for `gen` & Blender `3d` nodes:**
   - Store tiny `bpy` Python recipes inside `.cut` via `embedBlenderRecipe()` (`ts/blender.ts` / `Cutfile.embed_blender_recipe()` in Python) exposing `def build_scene(ctx): ...`. **Keep rendered video external** (`.mov` ProRes 4444 alpha for overlays, `.mp4` for opaque spans) pinned via `cutfile blender render --trust` or `cutfile blender attach` (`locks.cached_uri` + `sha256`, `blob_sha256 = null`). Executing embedded Blender Python scripts requires explicit `--trust` or `CUTFILE_TRUST_SCRIPTS=1`.
   - Pin `gen` outputs via `ts/locks.ts` (`sha256` + `cached_uri`).
8. **Checkpoint, audit & clean up:** Commit milestones with `cutfile commit <film.cut> -m "..."` (never storing raw chat traces; `cutfile undo` steps back across CLI runs; `dump`/`load` preserve `revisions` losslessly). Before handing off, run `cutfile doctor <film.cut>` to catch broken paths, stale locks, HTML contract issues, or missing anchor fallbacks, and `cutfile gc <film.cut>` to prune orphaned blobs or old revisions.
