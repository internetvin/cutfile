---
name: cutfile
description: >-
  Edit, assemble, explore competing options, audition, audit, export, and render videos using
  Cutfile (.cut), a single-file 8-table SQLite computational film container (`Sequence + Stack + Switch`)
  and runtime installed globally as `cutfile` and `cutfile-rs`. Activate whenever the user asks to edit
  a video, cut an interview or teaser, try competing cuts or endings, add B-roll or word-locked
  HTML/Canvas motion graphics, audition a radio edit, export OTIO/FCPXML/SRT, or create/inspect/render `.cut` files.
---

# Cutfile (`.cut`) — Video Editing Workflow for Agents

Cutfile (`cutfile/v1`, `PRAGMA user_version = 1`) is a cross-platform CLI and SDK (`cutfile`, optional Rust `cutfile-rs`, Python `python/cutfile.py`, and zero-dependency TypeScript/Node modules under `ts/`). Run `npm link` inside the cloned repo (or `./install.sh` / `cutfile setup`) to install `cutfile` globally.

Use Cutfile (`.cut`) as the primary editing artifact whenever editing video—so the user gets **one portable 8-table SQLite `.cut` file** (`film`, `blobs`, `assets`, `events`, `nodes`, `overlays`, `locks`, `revisions`) built from three unified tree primitives (**`Sequence` + `Stack` + `Switch`**), B-roll & word-locked live HTML/Canvas motion graphics, instant `<20ms` RAM audio auditioning (plus transparent cached WAV decoding for `.mp4`/`.mov`/`.mp3`/`.m4a`), clean MP4 rendering (`cutfile render`), and NLE/SRT handoff (`cutfile export`).

---

## Quick Command Reference (Installed Globally)

> All resolve-aware commands (`resolve`, `tree`, `diff`, `audio`, `render`, `export`, `doctor`, `blender`) accept one unified repeatable `--set <switch>=<option>` in-memory override flag (`--use <switch>=<option>` is an accepted alias).

```bash
# Clean full-clip .cut from one or more local videos (.mp4 / .mov)
cutfile init <out.cut> <clip1.mp4> [clip2.mov ...]

# Inspect Sequence/Stack/Switch structure, story notes, active switches, director notes & overlays (~30 lines)
cutfile tree <film.cut> [--set <switch>=<option> ...]
cutfile info <film.cut> [--json]

# Index words, captions, musical beats, or shot cuts directly into .cut for word-locked reflow
cutfile index <film.cut> --whisper words.json --srt captions.srt --beats 120 --shots

# Embed .cube 3D LUTs and custom fonts directly inside .cut
cutfile lut <film.cut> grade.cube [--id LUT_WARM]
cutfile font <film.cut> font.woff2 [--family CustomSans]

# Start the zero-dependency Cutfile MCP stdio server
cutfile mcp

# Atomic declarative JSON patch editing (file or stdin `-`), optional revision commit
cutfile edit <film.cut> <patch.json|-> [--commit "<msg>"]

# Semantic diff between two cuts or switch overrides
cutfile diff <film.cut> --set hook=tight --set ending=alt --set grade=warm_lut

# Emit flat exact-rational cutfile/v1 ResolvedPlan JSON
cutfile resolve <film.cut> [--set <switch>=<option> ...]

# Fast in-RAM PCM radio edit (optional --normalize for BS.1770 LUFS -> film.target_lufs; optional Rust `cutfile-rs` if built)
cutfile audio <film.cut> /tmp/audition.wav [--set <switch>=<option> ...] [--normalize]

# Render final MP4 (720p proxy or native full-res master) with B-roll, locked 3D/gen & shared-Chromium HTML overlays
cutfile render <film.cut> <out.mp4> [--profile proxy|master] [--set <switch>=<option> ...] [--normalize]

# NLE handoff (DaVinci Resolve / Premiere / Final Cut) & exact timeline-synced SRT captions
cutfile export <film.cut> <out.otio|out.fcpxml|out.srt> [--format otio|fcpxml|srt] [--set <switch>=<option> ...]

# Health audit (SQLite integrity, media/hashes, locks, HTML contract, anchor fallbacks, orphan blobs) & GC
cutfile doctor <film.cut> [--verify-hashes] [--json] [--set <switch>=<option> ...]
cutfile gc <film.cut> [--keep-revisions N] [--dry-run]

# Blender 3D recipes (--trust or CUTFILE_TRUST_SCRIPTS=1 required to execute embedded bpy scripts)
cutfile blender list <film.cut> [--set <switch>=<option> ...] [--json]
cutfile blender dump <film.cut> <node-id> [out-dir] [--build-blend --trust]
cutfile blender render <film.cut> <node-id> [--profile proxy|master] [--set <switch>=<option> ...] --trust
cutfile blender attach <film.cut> <node-id> <rendered.mov|mp4>

# Built-in Git-like revision history (~10 KB/commit), persistent multi-step undo & lossless JSON dump/load
cutfile commit <film.cut> -m "Tighten intro pacing"
cutfile comment <film.cut> "<text>" --at 4.5   # Feedback pinned to this exact version; read with `log --json`
cutfile log <film.cut> [--limit N] [--json]
cutfile checkout <film.cut> <rev-id>
cutfile undo <film.cut>                    # Multi-step undo persists across CLI invocations
cutfile dump <film.cut> backup.json        # Preserves full `revisions` history losslessly (`cutfile/v1`)
cutfile load backup.json restored.cut
```

---

## Atomic JSON Patch Editing (`cutfile edit`)

Use `cutfile edit <film.cut> <patch.json|-> [--commit "<msg>"]` to apply multi-step edits inside one atomic SQLite transaction (rolls back completely on any error):

```bash
cutfile edit myfilm.cut - --commit "Tighten open, slow-mo reaction, add B-roll & music" <<'EOF'
{
  "ops": [
    { "op": "trim_node", "nodeId": "b01_open", "trimEnd": [1, 2], "asNewOptionKey": "tight", "activate": true },
    { "op": "split_node", "nodeId": "b02_body", "phrase": "launch", "rightNodeId": "b02_after" },
    { "op": "set_retime", "nodeId": "b02_after", "rate": [1, 2] },
    { "op": "add_asset", "id": "BROLL_1", "kind": "video", "uri": "/abs/path/broll.mp4" },
    {
      "op": "add_broll",
      "overlayId": "ov_broll",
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
EOF
```

Supported ops: `add_asset`, `add_beat`, `add_sequence`, `add_stack`, `add_switch`, `add_option`, `set_active`, `trim_node`, `split_node`, `set_retime`, `add_broll`, `add_code_overlay`, `add_music_bed`, `remove_node`, `remove_overlay`, `set_meta`, `commit`. Time values accept rational tuples `[num, den]`, `{ num, den }`, or finite seconds.

---

## Standard Agent Video-Editing Playbook

When the user gives you raw video(s) and asks you to edit them:

1. **Link raw source video in place (NEVER replace `assets.uri` with a downgraded proxy):**
   - Point `assets.uri` directly at the real, original camera/source file on disk (use `assets.proxy_uri` for optional fast proxies without overwriting `assets.uri`).
   - **No manual WAV extraction required:** `audio`/`av` nodes can reference `.mp4`, `.mov`, `.mp3`, or `.m4a` directly—`compileAudioInRam` transparently decodes and caches PCM WAVs in `~/.cache/cutfile-audio-cache/` (overrideable via `CUTFILE_AUDIO_CACHE_DIR`), while `.wav` sources still hit the zero-FFmpeg `<20ms` RAM fast path.
2. **Index events for exact anchoring:**
   - Transcribe speech with `mlx_whisper` or Whisper (`word_timestamps=True`) if available and import into `.cut` using `importWhisperWords()` from `ts/events.ts`.
   - Or import SRT (`importSrtSubtitles`), musical BPM beat grids (`generateBeatGrid`), or FFmpeg shot cuts (`detectSceneCuts`).
   - Find exact stable word IDs via `findPhraseEvents(file, assetId, "target phrase")`, or pass `phrase` directly into `splitNode`, `addBrollOverlay`, and `addCodeOverlay`.
3. **Offer real editorial choices via unified `Switch` nodes (`Sequence + Stack + Switch`):**
   - Use `ts/author.ts` (`addNode`, `addBeat`, `addSequence`, `addStack`, `addSwitch`, `addOption`, `setActiveOption`, `trimNode`, `splitNode`, `setRetime`) or `cutfile edit` rather than destructively overwriting working beats.
   - Any competing choice—an alternate camera angle, tighter trim, `.cube` color grade, title style, or entire alternate Act II/III `sequence`—is simply a `kind = 'switch'` node with named child options (`option_key`) flipped via `--set <switch>=<option>`.
   - Exact rational `rate` retiming (`setRetime`: `[1, 2]` slow-mo, `2` speed-up) works consistently across audio, video, and NLE exports.
   - Store the film's title, thesis/argument, act labels, beat intent, and review tags in `meta` JSON columns.
4. **Composite B-roll, locked `gen`/`3d`, and live HTML/Canvas overlays:**
   - **B-roll (`media` video/image) & locked `gen`/`3d` overlays** composite natively in `cutfile render`, with `video.transform` (`x`, `y`, `scale`, `opacity`, `crop`) and `video.fade` (`in`, `out`) ops (`addBrollOverlay` handles `start_ref_node_id` anchoring + `start_fallback_num`/`start_fallback_den` + `video.transform` automatically).
   - **Live HTML/Canvas `code` graphics** (`addCodeOverlay` or `putBlob` + `kind: "code"`, `engine: "html_canvas"`): MUST set `background: transparent`, make zero external network requests, and expose:
     ```js
     window.renderFrame = function(t, duration, params) {
       // Deterministically draw frame at local seconds `t` in [0, duration].
       // Zero network fetches; do not rely on wall-clock timers.
     };
     ```
     `cutfile render` reuses a shared headless Chromium session across multiple `code` overlays; custom browser players should isolate overlays in opaque-origin `sandbox="allow-scripts"` iframes driven via `postMessage`. Embed `.woff2`/`.ttf` fonts with `embedFont()` (`ts/fonts.ts`) for cross-OS typography parity.
   - **Music beds:** Use `addMusicBed` for node-anchored music (`startNodeId` to `endNodeId`) with `audio.fade` and optional `audio.mix_under_dialogue` ducking.
   - **Blender 3D shots:** Embed the tiny `bpy` Python recipe inside `.cut` via `embedBlenderRecipe()` (`ts/blender.ts`, defining `build_scene(ctx)`), and keep rendered `.mov`/`.mp4` video **external** via `cutfile blender render --trust` / `cutfile blender attach` (`locks.cached_uri` + `sha256`, never embedded in `.cut` blobs). Executing embedded Blender Python scripts requires `--trust` or `CUTFILE_TRUST_SCRIPTS=1`.
5. **Audit, audition, checkpoint, export, and present to the user:**
   - Run `cutfile doctor <film.cut>` to verify SQLite integrity, media availability/hashes, locks, HTML `code` contract, overlay fallback offsets, and orphaned blobs (and `cutfile gc <film.cut>` to prune orphaned blobs/old revisions).
   - Run `cutfile commit <film.cut> -m "..."` for lightweight (~10 KB) structural checkpoints (never storing raw chat traces); `cutfile undo` steps back across CLI invocations and `dump`/`load` preserve `revisions` losslessly.
   - Run `cutfile tree <film.cut>`, `cutfile diff <film.cut> --set <switch>=<option>`, and `cutfile audio <film.cut> /tmp/check.wav --normalize` to verify pacing, reflows, and BS.1770 loudness (`film.target_lufs`).
   - Export NLE timelines (`.otio`, `.fcpxml`) or exact captions (`.srt`) with `cutfile export`, or render MP4s with `cutfile render`.

---

## Programmatic Access Paths

- **TypeScript / Node (zero npm deps, run with `node --no-warnings`):**
  - `ts/author.ts` (`addNode`, `addBeat`, `addSequence`, `addStack`, `addSwitch`, `addOption`, `setActiveOption`, `trimNode`, `splitNode`, `setRetime`, `addBrollOverlay`, `addCodeOverlay`, `addMusicBed`, `removeNode`, `removeOverlay`, `setMeta`, `applyEditPatch`)
  - `ts/doctor.ts` (`diagnoseCutfile`, `formatDoctorReport`, `gcCutfile`)
  - `ts/export.ts` (`exportFilm`, `exportOtio`, `exportFcpxml`, `exportSrt`)
  - `ts/store.ts` (`Cutfile`), `ts/rational.ts` (`RationalTime`), `ts/resolve.ts` (`resolveFilm`)
  - `ts/events.ts` (`importWhisperWords`, `importSrtSubtitles`, `generateBeatGrid`, `detectSceneCuts`, `findPhraseEvents`)
  - `ts/fonts.ts` (`embedFont`, `generateFontFaceCSS`), `ts/lut.ts` (`embedLut`)
  - `ts/blender.ts` (`embedBlenderRecipe`, `extractBlenderRecipe`, `listBlenderNodes`, `exportBlenderProject`, `renderBlenderNode`, `attachBlenderRender`, `isScriptTrusted`)
  - `ts/locks.ts` (`computeNodeInputHash`, `lockNodeFromFile`, `verifyLocks`, `clearLocks`)
  - `ts/compile-audio.ts` (`compileAudioInRam`, `measureIntegratedLufs`)
  - `ts/compile-video.ts` (`compileVideo`), `ts/render-chromium.ts` (`ChromiumRendererSession`, `renderCodeWithChromium`)
  - `ts/inspect.ts` (`formatFilmTree`, `diffPlans`, `formatPlanDiff`, `dumpFilmToJson`, `loadFilmFromJson`, `queryStats`)
- **Python 3 (zero pip deps):**
  - `python/cutfile.py` (`from cutfile import Cutfile, RationalTime, resolve_film`)
- **Full Spec & Schema:**
  - `DOCS.md`
  - `SPEC.md`
  - `schema.sql`
