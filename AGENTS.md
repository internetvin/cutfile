# AGENTS.md — Working with Cutfile (`.cut`) Films

This guide is for AI agents and custom Python/TS harnesses creating, inspecting, exploring options in, and rendering **Cutfile (`.cut`)** computational films.

## What `.cut` Is (`Sequence + Stack + Switch`)
- A single portable **SQLite 3** file with `PRAGMA application_id = 0x43555431` (`"CUT1"`), `PRAGMA user_version = 1`, and `film.schema_version = 'cutfile/v1'`.
- **8 SQLite tables** (canonical schema: `schema.sql`; full spec: `SPEC.md`): `film`, `blobs`, `assets`, `events`, `nodes`, `overlays`, `locks`, `revisions`.
- **Unified recursive tree (`nodes`):** `film.root_node_id` points to a root node in `nodes`.
  - Structural / Option-Space kinds: `'sequence'` (plays children sequentially), `'stack'` (plays children simultaneously in layers), `'switch'` (live option knob with `active_option`; direct children carry unique `option_key` values and can be any node kind, including another `sequence`, `stack`, or `switch`).
  - Leaf / Media / Effect kinds: `'media'`, `'card'`, `'code'`, `'3d'`, `'gen'`, `'op'`.
- **Overlays (`overlays`):** Constraint-anchored layers targeting any node (`start_ref_node_id` / `end_ref_node_id`) or indexed `events` row inside it; overlay subtrees attach via `nodes.overlay_id = overlays.id`.
- Every timestamp, duration, offset, and playback rate is an **exact rational integer ratio `(num, den)`** with `den > 0` (never floats).
- Large camera originals stay external (`assets.uri` / `assets.proxy_uri`); small assets (HTML/Canvas `code` graphics, fonts, shaders, `.cube` LUTs, 3D scripts, cached renders) are embedded directly inside `blobs` keyed by `sha256`.

## Fast CLI Inspection, Editing & Export (Start Here)
> All resolve-aware commands (`resolve`, `tree`, `diff`, `audio`, `render`, `export`, `doctor`, `blender`) accept one unified repeatable `--set <switch>=<option>` in-memory override flag (`--use <switch>=<option>` is an accepted alias).

```bash
# 1. Read the entire cut, story argument, Sequence/Stack/Switch tree, and overlays (~30 lines):
cutfile tree <film.cut> [--set <switch>=<option> ...]

# 2. See what changes when flipping one or more switches WITHOUT mutating the file:
cutfile diff <film.cut> --set hook=tight --set ending=alt --set grade=warm_lut

# 3. Apply atomic multi-step edits declaratively from a JSON patch file or stdin (`-`), and index events/LUTs/fonts:
cutfile edit <film.cut> patch.json --commit "Tighten hook, add B-roll & ducked music"
cutfile edit <film.cut> - --commit "Split beat and slow-mo" < patch.json
cutfile index <film.cut> --whisper words.json --srt captions.srt --beats 120 --shots
cutfile lut <film.cut> grade.cube
cutfile font <film.cut> font.woff2
cutfile mcp                             # Zero-dep stdio MCP server (20 tools)

# 4. Compile an in-RAM audio radio edit (optional --normalize for BS.1770 LUFS -> film.target_lufs):
cutfile audio <film.cut> /tmp/audition.wav --set ending=alt --normalize

# 5. Render finished MP4 (shared headless Chromium CDP session or macOS WebKit):
cutfile render <film.cut> /tmp/out.mp4 --profile proxy [--set <switch>=<option> ...] --normalize

# 6. Export to NLEs (DaVinci Resolve / Premiere / Final Cut) or timeline-synced SRT captions:
cutfile export <film.cut> /tmp/edit.otio [--format otio|fcpxml|srt] [--set <switch>=<option> ...]
cutfile export <film.cut> /tmp/edit.fcpxml
cutfile export <film.cut> /tmp/captions.srt

# 7. Audit integrity, media availability/hashes, locks, HTML contract, anchors & orphan blobs:
cutfile doctor <film.cut> [--verify-hashes] [--json] [--set <switch>=<option> ...]
cutfile gc <film.cut> [--keep-revisions 20] [--dry-run]

# 8. Blender 3D recipes (recipes inside .cut; rendered video stays external; --trust or CUTFILE_TRUST_SCRIPTS=1 required to execute bpy scripts):
cutfile blender list <film.cut> [--set <switch>=<option> ...] [--json]
cutfile blender dump <film.cut> <node-id> ./blender_scene [--build-blend --trust]
cutfile blender render <film.cut> <node-id> [--profile proxy|master] [--set <switch>=<option> ...] --trust
cutfile blender attach <film.cut> <node-id> ./renders/shot.mov

# 9. Built-in Git-like revision snapshots (~10 KB/commit), persistent multi-step undo & lossless JSON round-trip:
cutfile commit <film.cut> -m "Describe the editorial change"
cutfile comment <film.cut> "<text>" --at 4.5   # Feedback pinned to this exact version; read with `log --json`
cutfile log <film.cut>
cutfile checkout <film.cut> <rev-id>
cutfile undo <film.cut>                 # Persists head revision across CLI runs (repeatable multi-step undo)
cutfile dump <film.cut> backup.json     # Includes lossless `revisions` history (`cutfile/v1`)
cutfile load backup.json restored.cut
```

## Declarative JSON Patch Editing (`cutfile edit` / `applyEditPatch`)
Prefer `cutfile edit <film.cut> <patch.json|-> [--commit "<msg>"]` for atomic multi-op edits (all `ops` run in one SQLite transaction and roll back cleanly on any error):

```json
{
  "description": "Tighten hook into a switch option, split on keyword, slow-mo reaction, add B-roll & ducked music",
  "ops": [
    { "op": "trim_node", "nodeId": "b01_open", "trimEnd": [1, 2], "asNewOptionKey": "tight", "activate": true },
    { "op": "split_node", "nodeId": "b02_body", "phrase": "launch", "rightNodeId": "b02_after" },
    { "op": "set_retime", "nodeId": "b02_after", "rate": [1, 2] },
    { "op": "add_asset", "id": "BROLL_1", "kind": "video", "uri": "/abs/path/broll.mp4" },
    {
      "op": "add_broll",
      "overlayId": "ov_broll_launch",
      "assetId": "BROLL_1",
      "nodeId": "b02_body",
      "phrase": "launch",
      "duration": [5, 2],
      "transform": { "x": 0.52, "y": 0.08, "scale": 0.45, "opacity": 0.95 }
    },
    {
      "op": "add_music_bed",
      "overlayId": "ov_music",
      "assetId": "MUSIC_MP3",
      "startNodeId": "b01_open",
      "endNodeId": "b02_after",
      "duck": true,
      "baseDb": -12,
      "duckDb": -22
    }
  ]
}
```

Supported patch ops: `add_asset`, `add_beat`, `add_sequence`, `add_stack`, `add_switch`, `add_option`, `set_active`, `trim_node`, `split_node`, `set_retime`, `add_broll`, `add_code_overlay`, `add_music_bed`, `remove_node`, `remove_overlay`, `set_meta`, `commit`. Time fields accept rational tuples `[num, den]`, `{ num, den }`, or finite seconds.

## Creating & Editing `.cut` Programmatically
Pick the SDK that matches your runtime (all four resolve `cutfile/v1` with **100% exact rational parity**):
- **Ergonomic Agent Authoring SDK (`ts/author.ts`):**
  - `addNode(file, opts)` / `addBeat(file, opts)` — add a media, card, or stack clip (auto-computing duration & click-free `audio.fade`) into a parent `sequence`.
  - `addSequence(file, opts)` — create a `kind = 'sequence'` node for ordered beats or competing multi-beat story arcs.
  - `addStack(file, opts)` — create a `kind = 'stack'` node for simultaneous layered media, effects, and switches.
  - `addSwitch(file, opts)` — create a `kind = 'switch'` knob inside a parent, or wrap an existing node into a `switch` non-destructively.
  - `addOption(file, opts)` — attach a competing child node (`option_key`) to an existing `switch` (any node kind: `media`, `card`, `code`, `3d`, `gen`, `op`, `stack`, `sequence`, or nested `switch`).
  - `setActiveOption(file, switchId, optionKey)` — persist a switch's default `active_option`.
  - `trimNode(file, opts)` — trim `in`/`out`/`trimStart`/`trimEnd`/`duration` in place or non-destructively via `asNewOptionKey` (wrapping/adding into a `switch`).
  - `splitNode(file, opts)` — split a clip at rational offset `at` or spoken `phrase`, automatically re-anchoring overlays.
  - `setRetime(file, opts)` — set exact rational `rate` (`[1, 2]` slow-mo, `2` speed-up) and proportionally update duration.
  - `addBrollOverlay(file, opts)` — anchor `media` (video/av/image) B-roll to `nodeId` + optional `phrase` (auto `start_fallback_num`/`start_fallback_den`) with optional `transform` (`video.transform`: `x`, `y`, `scale`, `opacity`, `crop`).
  - `addCodeOverlay(file, opts)` — embed HTML into `blobs`, validate `window.renderFrame`, register `code` asset, and anchor to `nodeId` + optional `phrase` with fallback offset.
  - `addMusicBed(file, opts)` — node-anchored music overlay (`startNodeId` to `endNodeId`) with `audio.fade` and optional `audio.mix_under_dialogue` ducking (`duck`, `baseDb`, `duckDb`).
  - `removeNode(file, nodeId)` / `removeOverlay(file, overlayId)` / `setMeta(file, opts)` — structural cleanup and open semantic metadata updates.
  - `applyEditPatch(file, patch)` — execute an atomic transactional `EditPatch` (powers `cutfile edit`).
- **Core TypeScript / Node (>=22.13, zero npm deps):** `ts/store.ts`, `ts/resolve.ts`, `ts/author.ts`, `ts/doctor.ts` (`diagnoseCutfile`, `gcCutfile`), `ts/export.ts` (`exportFilm`, `exportOtio`, `exportFcpxml`, `exportSrt`), `ts/events.ts`, `ts/fonts.ts`, `ts/lut.ts`, `ts/blender.ts`, `ts/locks.ts`, `ts/compile-audio.ts`, `ts/compile-video.ts`, `ts/inspect.ts`
- **Python 3 (zero pip deps):** `python/cutfile.py` (`Cutfile`, `RationalTime`, `resolve_film`)
- **Rust (cross-platform native + `wgpu`):** `rust/crates/cutfile-core`, `cutfile-audio`, `cutfile-gpu`, `cutfile-cli` (`cutfile-rs`)
- **Swift (macOS/iOS + `CMTime`):** `swift/Sources/Cutfile/`

## Rules When Editing a Film
1. **Always link real source footage in `assets.uri`:** Never transcode a lower-quality proxy copy and write it into `assets.uri` just for previewing. `assets.uri` must always point to the real full-res source file on disk (use `assets.proxy_uri` if you want an optional fast proxy).
2. **Direct non-WAV audio works automatically:** `audio` and `av` nodes can reference `.mp4`, `.mov`, `.mp3`, or `.m4a` directly—`compileAudioInRam` transparently decodes and caches PCM WAVs in `~/.cache/cutfile-audio-cache/` (overrideable via `CUTFILE_AUDIO_CACHE_DIR`), while `.wav` sources keep the zero-FFmpeg `<20ms` RAM fast path. Use `--normalize` on `audio`/`render` for BS.1770 LUFS targeting `film.target_lufs`.
3. **Never overwrite a working beat destructively when experimenting:** Wrap the beat, effect, or arc in a `switch` (`addSwitch`) and add competing options (`addOption` / `trimNode(..., { asNewOptionKey })`)—whether it's an alternate clip, tighter trim, `.cube` color grade, title graphic, or entire alternate ending `sequence`—so any tool or human director can compare via `--set <switch>=<option>`.
4. **Overlays, compositing & retiming:**
   - B-roll (`media` video/image) and locked `gen`/`3d` overlays composite natively in `cutfile render`, supporting `video.transform` (`x`, `y`, `scale`, `opacity`, `crop`) and `video.fade` (`in`, `out`) ops.
   - Exact rational `rate` retiming works consistently in audio, video, and NLE exports.
   - Anchor overlays to `nodes(id)` (`start_ref_node_id` / `end_ref_node_id`) and indexed `events` (Whisper `importWhisperWords`, SRT `importSrtSubtitles`, BPM `generateBeatGrid`, shot cuts `detectSceneCuts`, or `findPhraseEvents`) and always include fallback offsets (`start_fallback_num` / `start_fallback_den`; `addBrollOverlay`/`addCodeOverlay` compute them automatically from `phrase`).
5. **Live HTML/Canvas `code` graphics contract:**
   - Embed HTML into `blobs` (`putBlob(html, "text/html; charset=utf-8")`) and register an `asset` with `kind: "code"`, `engine: "html_canvas"`, `blob_sha256` (or call `addCodeOverlay`).
   - HTML MUST set `background: transparent`, make zero external network requests, and expose:
     ```js
     window.renderFrame = function(t, duration, params) {
       // Draw frame at exact local seconds `t` inside [0, duration].
       // Do NOT rely on setInterval / real wall clock / external network fetches.
     };
     ```
   - `cutfile render` reuses one shared headless Chromium session across multiple `code` overlays; custom browser players should isolate overlays in opaque-origin `sandbox="allow-scripts"` iframes driven via `postMessage`.
   - Embed `.woff2`/`.ttf` fonts with `embedFont()` (`ts/fonts.ts`) for identical cross-OS typography.
6. **Open semantic `meta`:** Put story contracts (`title`, `argument`, `structure`), beat intent (`act`, `role`, `rising_action`, `intent`), and taste signals (`human_signal: { tag: "FIRE" | "KILL" | "ALT", note }`) in `meta` JSON columns—never invent custom SQLite columns.
7. **Reproducibility & trust for `gen` & Blender `3d` nodes:**
   - Store tiny `bpy` Python recipes inside `.cut` via `embedBlenderRecipe()` (`ts/blender.ts` / `Cutfile.embed_blender_recipe()` in Python) exposing `def build_scene(ctx): ...`. **Keep rendered video external** (`.mov` ProRes 4444 alpha for overlays, `.mp4` for opaque clips) pinned via `cutfile blender render --trust` or `cutfile blender attach` (`locks.cached_uri` + `sha256`, `blob_sha256 = null`). Executing embedded Blender Python scripts requires explicit `--trust` or `CUTFILE_TRUST_SCRIPTS=1`.
   - Pin `gen` outputs via `ts/locks.ts` (`sha256` + `cached_uri`).
8. **Checkpoint, audit & clean up:** Commit milestones with `cutfile commit <film.cut> -m "..."` (never storing raw chat traces; `cutfile undo` steps back across CLI runs; `dump`/`load` preserve `revisions` losslessly). Before handing off, run `cutfile doctor <film.cut>` to catch broken paths, stale locks, HTML contract issues, or missing anchor fallbacks, and `cutfile gc <film.cut>` to prune orphaned blobs or old revisions.
