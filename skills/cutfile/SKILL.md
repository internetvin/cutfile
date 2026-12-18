---
name: cutfile
description: >-
  Edit, assemble, branch, audition, audit, export, and render videos using Cutfile (.cut), a
  single-file SQLite computational film container and runtime installed globally
  as `cutfile` and `cutfile-rs`. Activate whenever the user asks to edit a video, cut an
  interview or teaser, try competing cuts or endings, add B-roll or word-locked HTML/Canvas
  motion graphics, audition a radio edit, export OTIO/FCPXML/SRT, or create/inspect/render `.cut` files.
---

# Cutfile (`.cut`) — Video Editing Workflow for Agents

Cutfile is a cross-platform CLI and SDK (`cutfile`, optional Rust `cutfile-rs`, Python `python/cutfile.py`, and zero-dependency TypeScript/Node modules under `ts/`). Run `npm link` inside the cloned repo (or `./install.sh` / `cutfile setup`) to install `cutfile` globally.

Use Cutfile (`.cut`) as the primary editing artifact whenever editing video—so the user gets **one portable `.cut` file** with competing takes, competing story branches, universal `choice` Take Stacks, B-roll & word-locked live HTML/Canvas motion graphics, instant `<20ms` RAM audio auditioning (plus transparent cached WAV decoding for `.mp4`/`.mov`/`.mp3`/`.m4a`), a live 60fps browser player (`cutfile play`), clean MP4 rendering (`cutfile render`), and NLE/SRT handoff (`cutfile export`).

---

## Quick Command Reference (Installed Globally)

> All resolve-aware commands (`resolve`, `tree`, `diff`, `audio`, `render`, `export`, `doctor`, `blender`) accept repeatable `--take span=take`, `--branch bp=branch`, and `--node choice=take` in-memory overrides.

```bash
# Starter .cut from any local video (.mp4 / .mov)
cutfile init <out.cut> <video.mp4>

# Inspect cut structure, story notes, takes, branches, choice stacks & overlays (~30 lines)
cutfile tree <film.cut> [--take span=take] [--branch bp=branch] [--node choice=take]

# Atomic declarative JSON patch editing (file or stdin `-`), optional revision commit
cutfile edit <film.cut> <patch.json|-> [--commit "<msg>"]

# Semantic diff between two cuts or take/branch/choice overrides
cutfile diff <film.cut> --take b01_open=t2 --branch seam_ending=branch_b --node grade_stack=warm_lut

# Emit flat exact-rational ResolvedPlan JSON
cutfile resolve <film.cut> [--take k=v] [--branch k=v] [--node choice=take]

# Fast in-RAM PCM radio edit (optional --normalize for BS.1770 LUFS -> film.target_lufs)
cutfile-rs audio <film.cut> /tmp/audition.wav [--take k=v] [--branch k=v] [--node choice=take]
cutfile audio <film.cut> /tmp/audition.wav [--take k=v] [--branch k=v] [--node choice=take] [--normalize]

# Launch live 60fps video + B-roll/3D + sandboxed HTML/Canvas player in the browser
cutfile play <film.cut> [--port 4173]

# Render final MP4 (720p proxy or native full-res master) with B-roll, locked 3D/gen & shared-Chromium HTML overlays
cutfile render <film.cut> <out.mp4> [--profile proxy|master] [--take k=v] [--branch k=v] [--node choice=take] [--normalize]

# NLE handoff (DaVinci Resolve / Premiere / Final Cut) & exact timeline-synced SRT captions
cutfile export <film.cut> <out.otio|out.fcpxml|out.srt> [--format otio|fcpxml|srt] [--take k=v] [--branch k=v] [--node choice=take]

# Health audit (SQLite integrity, media/hashes, locks, HTML contract, anchor fallbacks, orphan blobs) & GC
cutfile doctor <film.cut> [--verify-hashes] [--json] [--take k=v] [--branch k=v] [--node choice=take]
cutfile gc <film.cut> [--keep-revisions N] [--dry-run]

# Blender 3D recipes (--trust or CUTFILE_TRUST_SCRIPTS=1 required to execute embedded bpy scripts)
cutfile blender list <film.cut> [--node choice=take] [--json]
cutfile blender dump <film.cut> <node-id> [out-dir] [--build-blend --trust]
cutfile blender render <film.cut> <node-id> [--profile proxy|master] [--node choice=take] --trust
cutfile blender attach <film.cut> <node-id> <rendered.mov|mp4>

# Built-in Git-like revision history (~10 KB/commit), persistent multi-step undo & lossless JSON dump/load
cutfile commit <film.cut> -m "Tighten intro pacing"
cutfile log <film.cut> [--limit N] [--json]
cutfile checkout <film.cut> <rev-id>
cutfile undo <film.cut>                    # Multi-step undo persists across CLI invocations
cutfile dump <film.cut> backup.json        # Preserves full `revisions` history losslessly
cutfile load backup.json restored.cut
```

---

## Atomic JSON Patch Editing (`cutfile edit`)

Use `cutfile edit <film.cut> <patch.json|-> [--commit "<msg>"]` to apply multi-step edits inside one atomic SQLite transaction (rolls back completely on any error):

```bash
cutfile edit myfilm.cut - --commit "Tighten open, slow-mo reaction, add B-roll & music" <<'EOF'
{
  "ops": [
    { "op": "trim_take", "spanId": "b01_open", "takeId": "t1", "trimEnd": [1, 2], "asNewTakeId": "t3", "activate": true },
    { "op": "split_span", "spanId": "b02_body", "phrase": "launch", "rightSpanId": "b02_after" },
    { "op": "set_retime", "spanId": "b02_after", "rate": [1, 2] },
    { "op": "add_asset", "id": "BROLL_1", "kind": "video", "uri": "/abs/path/broll.mp4" },
    {
      "op": "add_broll",
      "overlayId": "ov_broll",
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
EOF
```

Supported ops: `add_asset`, `add_beat`, `add_take`, `trim_take`, `split_span`, `set_active_take`, `add_branch`, `set_active_branch`, `set_active_node_take`, `add_broll`, `add_code_overlay`, `add_music_bed`, `add_choice_stack`, `set_retime`, `remove_overlay`, `set_meta`, `commit`. Time values accept rational tuples `[num, den]`, `{ num, den }`, or finite seconds.

---

## Standard Agent Video-Editing Playbook

When the user gives you raw video(s) and asks you to edit them:

1. **Link raw source video in place (NEVER replace `assets.uri` with a downgraded browser proxy):**
   - Point `assets.uri` directly at the real, original camera/source file on disk (`cutfile play` automatically caches transient browser-playable streams for ProRes, 10-bit 4:2:2, MXF, or PCM `.mov` in `~/.cache/cutfile-browser-cache/` without modifying `.cut`).
   - **No manual WAV extraction required:** `audio`/`av` nodes can reference `.mp4`, `.mov`, `.mp3`, or `.m4a` directly—`compileAudioInRam` transparently decodes and caches PCM WAVs in `~/.cache/cutfile-audio-cache/` (overrideable via `CUTFILE_AUDIO_CACHE_DIR`), while `.wav` sources still hit the zero-FFmpeg `<20ms` RAM fast path.
2. **Index events for exact anchoring:**
   - Transcribe speech with `mlx_whisper` or Whisper (`word_timestamps=True`) if available and import into `.cut` using `importWhisperWords()` from `ts/events.ts`.
   - Or import SRT (`importSrtSubtitles`), musical BPM beat grids (`generateBeatGrid`), or FFmpeg shot cuts (`detectSceneCuts`).
   - Find exact stable word IDs via `findPhraseEvents(file, assetId, "target phrase")`, or pass `phrase` directly into `splitSpan`, `addBrollOverlay`, and `addCodeOverlay`.
3. **Offer real editorial choices via Takes, Branches & Choice Stacks:**
   - Use `ts/author.ts` (`addBeat`, `addTake`, `trimTake`, `splitSpan`, `setRetime`, `addChoiceStack`, `addBranch`) or `cutfile edit` rather than destructively overwriting working beats.
   - Exact rational `rate` retiming (`setRetime`: `[1, 2]` slow-mo, `2` speed-up) works consistently across audio, video, browser preview, and exports.
   - Store the film's title, thesis/argument, act labels, beat intent, and review tags in `meta` JSON columns.
4. **Composite B-roll, locked `gen`/`3d`, and live HTML/Canvas overlays:**
   - **B-roll (`media` video/image) & locked `gen`/`3d` overlays** composite natively in both `cutfile render` and `cutfile play`, with `video.transform` (`x`, `y`, `scale`, `opacity`, `crop`) and `video.fade` (`in`, `out`) ops (`addBrollOverlay` handles anchoring + `start_fallback_offset` + `video.transform` automatically).
   - **Live HTML/Canvas `code` graphics** (`addCodeOverlay` or `putBlob` + `kind: "code"`, `engine: "html_canvas"`): MUST set `background: transparent`, make zero external network requests, and expose:
     ```js
     window.renderFrame = function(t, duration, params) {
       // Deterministically draw frame at local seconds `t` in [0, duration].
       // Zero network fetches; do not rely on wall-clock timers.
     };
     ```
     `cutfile play` runs overlays in opaque-origin `sandbox="allow-scripts"` iframes driven via `postMessage`; `cutfile render` reuses a shared headless Chromium session across multiple `code` overlays. Embed `.woff2`/`.ttf` fonts with `embedFont()` (`ts/fonts.ts`) for cross-OS typography parity.
   - **Music beds:** Use `addMusicBed` for span-anchored music with `audio.fade` and optional `audio.mix_under_dialogue` ducking.
   - **Blender 3D shots:** Embed the tiny `bpy` Python recipe inside `.cut` via `embedBlenderRecipe()` (`ts/blender.ts`, defining `build_scene(ctx)`), and keep rendered `.mov`/`.mp4` video **external** via `cutfile blender render --trust` / `cutfile blender attach` (`locks.cached_uri` + `sha256`, never embedded in `.cut` blobs). Executing embedded Blender Python scripts requires `--trust` or `CUTFILE_TRUST_SCRIPTS=1`.
5. **Audit, audition, checkpoint, export, and present to the user:**
   - Run `cutfile doctor <film.cut>` to verify SQLite integrity, media availability/hashes, locks, HTML `code` contract, overlay fallback offsets, and orphaned blobs (and `cutfile gc <film.cut>` to prune orphaned blobs/old revisions).
   - Run `cutfile commit <film.cut> -m "..."` for lightweight (~10 KB) structural checkpoints (never storing raw chat traces); `cutfile undo` steps back across CLI invocations and `dump`/`load` preserve `revisions` losslessly.
   - Run `cutfile tree <film.cut>`, `cutfile diff <film.cut> --branch ... --node ...`, and `cutfile audio <film.cut> /tmp/check.wav --normalize` to verify pacing, reflows, and BS.1770 loudness (`film.target_lufs`).
   - Export NLE timelines (`.otio`, `.fcpxml`) or exact captions (`.srt`) with `cutfile export`, or launch `cutfile play <film.cut>` for live review and MP4 export.

---

## Programmatic Access Paths

- **TypeScript / Node (zero npm deps, run with `node --no-warnings`):**
  - `ts/author.ts` (`addBeat`, `addTake`, `trimTake`, `splitSpan`, `addBrollOverlay`, `addCodeOverlay`, `addMusicBed`, `addChoiceStack`, `setRetime`, `applyEditPatch`, `addBranch`, `removeOverlay`, `setMeta`)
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
