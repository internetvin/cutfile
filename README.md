# .cut

**An executable media container — footage, live code, color LUTs, and branching takes inside one portable file.**

`.cut` (Cutfile) is an open, cross-platform **Executable Media Container & Runtime** built on the SQLite Application File Format (`application_id = 0x43555431` / `"CUT1"`). It works natively on **macOS, Windows, Linux, iOS, Android, and Web**—built for workflows where humans and AI agents edit, branch, grade, audition, and render media together.

---

## Why `.cut`?
- **One portable database (`.cut`):** Stores your timeline, exact rational timing, universal Take Stacks (`choice` nodes, beat takes, and competing Act II/III seam branches), word/beat/shot event indexes, embedded live HTML/Canvas/3D/shader graphics, `.cube` 3D color LUTs, fonts, and generative locks inside one standard SQLite file—while keeping multi-GB raw camera originals external (with `cutfile pack` for offline single-file sharing, `cutfile relink` for automatic media repair, `cutfile doctor` for health audits, and `cutfile gc` for blob/revision compaction).
- **Word-locked reflow & rational retiming:** Anchor graphics, B-roll (`media` video/image), locked `gen`/`3d` layers, SFX, and music to exact spoken words, musical beats, or shot cuts (`events`). Trim 6 seconds off Beat 1 and every downstream overlay automatically reflows to the exact syllable. Exact rational `rate` retiming works consistently across audio, video, browser preview, and exports.
- **Native superposition (Take Stacks):** Stack competing takes on *anything*—camera angles, graphics, color grades, or entire Act II/III branches—and flip live during playback or audition in memory with `--take`, `--branch`, and `--node choice=take` without duplicating projects.
- **Declarative editing & Git-like history (`revisions`):** Apply multi-step edits atomically inside a single SQLite transaction via `cutfile edit` (JSON patch) or the `ts/author.ts` SDK. Save lightweight structural snapshots (~10 KB per commit, no duplicated media or raw chat traces) with `cutfile commit`, `log`, `checkout`, and persistent multi-step `cutfile undo` across CLI invocations (with lossless `revisions` in `dump`/`load`).
- **Non-destructive `.cube` 3D LUT grading & compositing:** Embed any `.cube` 3D LUT inside `.cut` for live 60fps WebGL grading in the browser and matching FFmpeg `lut3d` exports. Composite B-roll and locked `gen`/`3d` overlays in both `cutfile render` and `cutfile play` with `video.transform` (`x`, `y`, `scale`, `opacity`, `crop`) and `video.fade` (`in`, `out`).
- **<20ms in-RAM audio audition & loudness normalization:** Compile stereo 48 kHz radio edits (with click-free fades, room-tone cards, dialogue-ducked music, and optional `--normalize` BS.1770 LUFS targeting `film.target_lufs`) in **~9ms (Rust)** / **~19ms (Node)** on PCM `.wav` sources—or reference `.mp4`/`.mov`/`.mp3`/`.m4a` directly via transparent cached WAV decoding (`~/.cache/cutfile-audio-cache/`).
- **Live executable graphics:** Embed HTML/Canvas/shader code directly in `.cut` and render razor-sharp at 720p, 4K, or 8K via a shared headless Chromium CDP session (Windows/Linux/macOS), macOS WebKit, or `wgpu` WGSL shaders—with opaque-origin `sandbox="allow-scripts"` + `postMessage` isolation in `cutfile play`.
- **Reproducible Blender 3D recipes:** Embed lightweight `bpy` Python recipes + params directly inside `.cut` (`kind = '3d', engine = 'blender'`) so anyone with the `.cut` file can recreate, inspect, or re-render the exact 3D shot in Blender (`cutfile blender list|dump|render|attach`, requiring explicit `--trust` or `CUTFILE_TRUST_SCRIPTS=1` before running embedded scripts)—while keeping rendered `.mov`/`.mp4` video external via `locks.cached_uri` + `sha256`.
- **NLE & subtitle handoff:** Export any resolved take/branch/node cut directly to DaVinci Resolve, Premiere Pro, or Final Cut Pro via OpenTimelineIO (`.otio`), Final Cut Pro XML (`.fcpxml`), and exact timeline-synced `.srt` captions (`cutfile export`).
- **4 runtimes, bit-identical math:** **TypeScript/Node**, **Rust**, **Python 3**, and **Swift** all open the exact same `.cut` file and produce bit-identical resolved timelines.

---

## One-Command Install & Setup

Requires **Node.js ≥ 22.13** (uses built-in `node:sqlite` — **zero `npm install` needed**) and **FFmpeg** (`brew install node ffmpeg` on macOS).

```bash
git clone https://github.com/internetvin/cutfile.git && cd cutfile && ./install.sh
```

This single command:
1. Installs the global `cutfile` CLI (`npm link`)
2. Links the zero-dependency Python 3 SDK (`import cutfile`)
3. Automatically links `skills/cutfile` into your installed AI agents (**Claude Code, Codex, Cursor, Gemini / Antigravity**) so you can just ask your agent *"cut this video"* and it automatically uses `.cut`

## 60-Second Quick Start

```bash
# 1. Drop ANY of your own videos (.mp4 / .mov) into a playable .cut starter film
cutfile init myfilm.cut /path/to/your_video.mp4
cutfile play myfilm.cut

# 2. Inspect timeline tree, apply atomic JSON edits, and diff takes/branches/choice nodes
cutfile tree myfilm.cut
cutfile edit myfilm.cut patch.json --commit "Tighten hook and add B-roll"
cutfile diff myfilm.cut --take b01_open=t2 --node grade_stack=warm_lut

# 3. Compile a radio edit (optional BS.1770 --normalize) or render MP4 with B-roll & HTML overlays
cutfile audio myfilm.cut /tmp/radio.wav --branch seam_ending=branch_b --normalize
cutfile render myfilm.cut /tmp/out.mp4 --profile proxy --normalize

# 4. Audit health, reclaim unused blobs/revisions, and export to NLEs or SRT captions
cutfile doctor myfilm.cut --verify-hashes
cutfile gc myfilm.cut --keep-revisions 20
cutfile export myfilm.cut /tmp/edit.otio
cutfile export myfilm.cut /tmp/captions.srt

# 5. Save lightweight revision snapshots (~10 KB per commit), inspect history, or undo multi-step
cutfile commit myfilm.cut -m "First assembly"
cutfile log myfilm.cut
cutfile checkout myfilm.cut <rev-id>
cutfile undo myfilm.cut
```

---

## Using Cutfile with AI Agents
After running `./install.sh` (or `cutfile setup`), **Claude Code, Codex, Cursor, and Gemini** automatically know Cutfile—just ask your agent to edit a video. You can also drop [AGENTS.md](./AGENTS.md) into any agent harness directly.

---

## Repository Map
| Path | Description | Dependencies |
|---|---|---|
| [`DOCS.md`](./DOCS.md) | Comprehensive guide: architecture, primitives, compilers, CLI, SDKs & benchmarks | None |
| [`SPEC.md`](./SPEC.md) & [`schema.sql`](./schema.sql) | Canonical Cutfile v1 specification & SQLite schema (`CUT1`) | None |
| [`AGENTS.md`](./AGENTS.md) | AI-agent quickstart, JSON patch schema & authoring rules | None |
| [`bin/cutfile.mjs`](./bin/cutfile.mjs) | Unified cross-platform CLI (`setup`, `init`, `play`, `edit`, `tree`, `info`, `diff`, `resolve`, `audio`, `render`, `export`, `doctor`, `gc`, `blender`, `pack`, `relink`, `commit`, `log`, `checkout`, `undo`, `dump`, `load`, `test`) | Node ≥ 22.13 |
| [`ts/`](./ts/) | TypeScript core: rational math, `.cut` store, resolver, authoring SDK & patch engine (`author.ts`), health & GC (`doctor.ts`), OTIO/FCPXML/SRT exporter (`export.ts`), RAM audio + BS.1770 LUFS, shared Chromium CDP video compiler, Blender 3D recipes (`blender.ts`), fonts, LUTs, locks, event indexers, `inspect` diff/dump | Zero npm deps |
| [`rust/`](./rust/) | Cross-platform Rust workspace: `cutfile-core`, `cutfile-audio` (~9ms RAM PCM), `cutfile-gpu` (WGSL/`wgpu`), `cutfile-cli` (`cutfile-rs`) | Cargo |
| [`python/`](./python/) | Python 3 SDK (`cutfile.py`) for Whisper, PyTorch, ComfyUI & AI pipelines | Zero pip deps |
| [`swift/`](./swift/) | Native Swift package (`SQLite3` + `CMTime` + `cutfile-cli` + macOS WebKit renderer) | Swift 5.9+ |
| [`web-inspector/`](./web-inspector/) | Live cinema video + B-roll/3D/sandboxed 60fps HTML/Canvas player, take/branch/choice switcher, rising-action curve & RAM waveform deck | Zero build step |
| [`tests/conformance.ts`](./tests/conformance.ts) | Rational math, schema constraints, resolver edge cases & 100k-event stress benchmark | Node ≥ 22.13 |

---

## Running All Tests
```bash
# TypeScript conformance (20 tests incl. 100k-event stress benchmark) + Python SDK (16 tests)
node --no-warnings bin/cutfile.mjs test

# Rust workspace (25 tests; add --features gpu for live wgpu Metal/DX12/Vulkan parity)
(cd rust && cargo test --workspace)

# Swift package
(cd swift && swift test)
```

## License
MIT — see [LICENSE](./LICENSE).
