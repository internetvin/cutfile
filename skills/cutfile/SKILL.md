---
name: cutfile
description: >-
  Edit, assemble, branch, audition, and render videos using Cutfile (.cut), a
  single-file SQLite computational film container and runtime installed globally
  as `cutfile` and `cutfile-rs`. Activate whenever the user asks to edit a video, cut an
  interview or teaser, try competing cuts or endings, add word-locked HTML/Canvas
  motion graphics, audition a radio edit, or create/inspect/render `.cut` files.
---

# Cutfile (`.cut`) — Video Editing Workflow for Agents

Cutfile is a cross-platform CLI and SDK (`cutfile`, optional Rust `cutfile-rs`, Python `python/cutfile.py`, and zero-dependency TypeScript/Node modules under `ts/`). Run `npm link` inside the cloned repo to install `cutfile` globally.

Use Cutfile (`.cut`) as the primary editing artifact whenever editing video—so the user gets **one portable `.cut` file** with competing takes, competing story branches, word-locked live HTML/Canvas motion graphics, instant `<20ms` RAM audio auditioning, a live 60fps browser player (`cutfile play`), and clean MP4 rendering (`cutfile render`).

---

## Quick Command Reference (Installed Globally)

```bash
# Starter .cut from any local video (.mp4 / .mov)
cutfile init <out.cut> <video.mp4>

# Inspect cut structure, story notes, takes, branches & overlays (~30 lines)
cutfile tree <film.cut> [--take span=take] [--branch bp=branch]

# Semantic diff between two cuts or branch/take overrides
cutfile diff <film.cut> --take b01_open=t2 --branch seam_ending=branch_b

# Fast in-RAM PCM radio edit (~9ms Rust / ~19ms Node)
cutfile-rs audio <film.cut> /tmp/audition.wav [--take span=take] [--branch bp=branch]
cutfile audio <film.cut> /tmp/audition.wav [--take span=take] [--branch bp=branch]

# Launch live 60fps video + embedded HTML/Canvas graphics player in the user's browser
cutfile play <film.cut> [--port 4173]

# Render final MP4 (720p proxy or native full-res master) with Chromium/WebKit HTML overlays
cutfile render <film.cut> <out.mp4> [--profile proxy|master] [--take k=v] [--branch k=v]

# Built-in Git-like revision history & undo snapshots (~10 KB per commit)
cutfile commit <film.cut> -m "Tighten intro pacing"
cutfile log <film.cut>
cutfile checkout <film.cut> <rev-id>
cutfile undo <film.cut>
```

---

## Standard Agent Video-Editing Playbook

When the user gives you raw video(s) and asks you to edit them:

1. **Link raw source video in place (NEVER replace `assets.uri` with a downgraded browser proxy):**
   - Always point `assets.uri` directly at the real, original camera/source video path on disk (leave `proxy_uri` null unless the user explicitly has separate editorial proxies).
   - **Never** transcode a lower-quality copy and put it into `assets.uri` (or `proxy_uri`) just to make a browser play it — `cutfile play` automatically caches transient browser-playable streams for ProRes, 10-bit 4:2:2, MXF, or PCM `.mov` footage in `~/.cache/cutfile-browser-cache/` without ever touching the `.cut` file.
   - Extract a lightweight 48 kHz PCM `.wav` (for the relevant clip window or whole interview) so `cutfile-rs audio` / `cutfile audio` can compile RAM radio edits in `<20ms`.
2. **Index events for exact anchoring:**
   - Transcribe speech with `mlx_whisper` or Whisper (`word_timestamps=True`) if available and import into `.cut` using `importWhisperWords()` from `ts/events.ts`.
   - Or import SRT (`importSrtSubtitles`), musical BPM beat grids (`generateBeatGrid`), or FFmpeg shot cuts (`detectSceneCuts`).
   - Find exact stable word IDs via `findPhraseEvents(file, assetId, "target phrase")`.
3. **Always offer real editorial choices via Takes & Seam Branches:**
   - Put alternate pacing options (e.g., tight cold open vs full beat) as competing **takes** (`putTake(spanId, "t1" | "t2", ...)`) on the same span.
   - Put competing Act II / Act III structures or endings as competing **branches** (`putBranch(bpId, "branch_a" | "branch_b", ...)`) so the user can flip between them live in `cutfile play`.
   - Store the film's title, thesis/argument, act labels, beat intent, and review tags in `meta` JSON columns.
4. **Embed live HTML/Canvas graphics locked to exact spoken words:**
   - Store HTML inside `blobs` (`putBlob(html, "text/html; charset=utf-8")`) and register an `asset` (`kind: "code"`, `engine: "html_canvas"`, `blob_sha256`).
   - Every `code` graphic MUST use `background: transparent` and expose a deterministic frame function:
     ```js
     window.renderFrame = function(t, duration, params) {
       // Deterministically draw frame at local seconds `t` in [0, duration].
       // Zero network fetches; do not rely on wall-clock timers.
     };
     ```
   - Anchor overlays with `start_ref_span_id`, `start_event_id`, `start_edge`, rational `start_offset`, and `start_fallback_offset` so trimming upstream beats automatically reflows every graphic.
   - For cross-OS font consistency, embed `.woff2`/`.ttf` fonts with `embedFont()` from `ts/fonts.ts`.
   - For **Blender 3D shots**, embed the tiny `bpy` Python recipe inside `.cut` with `embedBlenderRecipe()` from `ts/blender.ts` (defining `build_scene(ctx)`), and keep rendered `.mov`/`.mp4` video **external** via `cutfile blender render` / `cutfile blender attach` (`locks.cached_uri` + `sha256`, never embedded in `.cut` blobs). Anyone with the `.cut` file can recreate the scene via `cutfile blender dump <film.cut> <node-id>`.
5. **Audition, checkpoint, verify, and present to the user:**
   - Run `cutfile commit <film.cut> -m "..."` to save a lightweight (~10 KB) structural snapshot in the `revisions` table (never storing raw chat traces), so any pass can be inspected with `cutfile log` or rolled back with `cutfile undo` / `cutfile checkout`.
   - Run `cutfile tree <film.cut>` and `cutfile diff <film.cut> --branch ...` to verify timing and reflows.
   - Run `cutfile-rs audio <film.cut> /tmp/check.wav` to verify clean audio compilation.
   - Launch `cutfile play <film.cut>` so the user can immediately watch the live video + live HTML graphics, flip takes/branches, and click **Render MP4** on their favorite version.

---

## Programmatic Access Paths

- **TypeScript / Node (zero npm deps, run with `node --no-warnings`):**
  - `ts/store.ts` (`Cutfile`)
  - `ts/rational.ts` (`RationalTime`)
  - `ts/resolve.ts` (`resolveFilm`)
  - `ts/events.ts` (`importWhisperWords`, `importSrtSubtitles`, `generateBeatGrid`, `detectSceneCuts`, `findPhraseEvents`)
  - `ts/fonts.ts` (`embedFont`, `generateFontFaceCSS`)
  - `ts/blender.ts` (`embedBlenderRecipe`, `extractBlenderRecipe`, `listBlenderNodes`, `exportBlenderProject`, `renderBlenderNode`, `attachBlenderRender`)
  - `ts/locks.ts` (`computeNodeInputHash`, `lockNodeFromFile`, `verifyLocks`, `clearLocks`)
  - `ts/compile-audio.ts` (`compileAudioInRam`)
  - `ts/compile-video.ts` (`compileVideo`)
- **Python 3 (zero pip deps):**
  - `python/cutfile.py` (`from cutfile import Cutfile, RationalTime, resolve_film`)
- **Full Spec & Schema:**
  - `DOCS.md`
  - `SPEC.md`
  - `schema.sql`
