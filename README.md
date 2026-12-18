# .cut

**An executable media container — footage, live code, color LUTs, and branching takes inside one portable file.**

`.cut` (Cutfile) is an open, cross-platform **Executable Media Container & Runtime** built on the SQLite Application File Format (`application_id = 0x43555431` / `"CUT1"`). It works natively on **macOS, Windows, Linux, iOS, Android, and Web**—built for workflows where humans and AI agents edit, branch, grade, audition, and render media together.

---

## Why `.cut`?
- **One portable database (`.cut`):** Stores your timeline, exact rational timing, universal Take Stacks (`choice` nodes, beat takes, and competing Act II/III seam branches), word/beat/shot event indexes, embedded live HTML/Canvas/3D/shader graphics, `.cube` 3D color LUTs, fonts, and generative locks inside one standard SQLite file—while keeping multi-GB raw camera originals external (with `cutfile pack` for offline single-file sharing and `cutfile relink` for automatic media repair).
- **Word-locked reflow:** Anchor graphics, B-roll, SFX, and music to exact spoken words, musical beats, or shot cuts (`events`). Trim 6 seconds off Beat 1 and every downstream graphic automatically reflows to the exact syllable.
- **Native superposition (Take Stacks):** Stack competing takes on *anything*—camera angles, graphics, color grades, or entire Act II/III branches—and flip live during playback without duplicating projects.
- **Built-in Git-like revision history (`revisions`):** Save lightweight structural snapshots (~10 KB per commit, no duplicated media or raw chat traces) directly inside `.cut` with `cutfile commit`, `log`, `checkout`, and `undo`.
- **Non-destructive `.cube` 3D LUT grading:** Embed any `.cube` 3D LUT inside `.cut` for live 60fps WebGL grading in the browser and matching FFmpeg `lut3d` exports without touching raw camera log footage.
- **<20ms in-RAM audio audition:** Compile stereo 48 kHz radio edits (with click-free fades, room-tone cards, and dialogue-ducked music) in **~9ms (Rust)** / **~19ms (Node)** without decoding video.
- **Live executable graphics:** Embed HTML/Canvas/shader code directly in `.cut` and render razor-sharp at 720p, 4K, or 8K via cross-platform Chromium CDP (Windows/Linux/macOS), macOS WebKit, or `wgpu` WGSL shaders.
- **Reproducible Blender 3D recipes:** Embed lightweight `bpy` Python recipes + params directly inside `.cut` (`kind = '3d', engine = 'blender'`) so anyone with the `.cut` file can recreate, inspect, or re-render the exact 3D shot in Blender (`cutfile blender dump|render|attach`)—while keeping rendered `.mov`/`.mp4` video external via `locks.cached_uri` + `sha256` so `.cut` stays small.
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

# 2. Inspect timeline tree & semantic diff across takes/branches
cutfile tree myfilm.cut
cutfile diff myfilm.cut --take b01_open=t2

# 3. Compile a <50ms RAM radio edit or render an MP4 with live HTML overlays
cutfile audio myfilm.cut /tmp/radio.wav --branch seam_ending=branch_b
cutfile render myfilm.cut /tmp/out.mp4 --profile proxy

# 4. Save lightweight revision snapshots (~10 KB per commit), inspect history, or undo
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
| [`AGENTS.md`](./AGENTS.md) | AI-agent quickstart & authoring rules | None |
| [`bin/cutfile.mjs`](./bin/cutfile.mjs) | Unified cross-platform CLI (`setup`, `init`, `play`, `tree`, `diff`, `audio`, `render`, `blender`, `pack`, `relink`, `commit`, `log`, `checkout`, `undo`, `test`) | Node ≥ 22.13 |
| [`ts/`](./ts/) | TypeScript core: rational math, `.cut` store, resolver, RAM audio, Chromium CDP video compiler, Blender 3D recipes (`blender.ts`), fonts, LUTs, locks, Whisper/SRT/BPM/scene event indexers, `inspect` diff/dump | Zero npm deps |
| [`rust/`](./rust/) | Cross-platform Rust workspace: `cutfile-core`, `cutfile-audio` (~9ms RAM PCM), `cutfile-gpu` (WGSL/`wgpu`), `cutfile-cli` (`cutfile-rs`) | Cargo |
| [`python/`](./python/) | Python 3 SDK (`cutfile.py`) for Whisper, PyTorch, ComfyUI & AI pipelines | Zero pip deps |
| [`swift/`](./swift/) | Native Swift package (`SQLite3` + `CMTime` + `cutfile-cli` + macOS WebKit renderer) | Swift 5.9+ |
| [`web-inspector/`](./web-inspector/) | Live cinema video + 60fps embedded HTML/Canvas player, take/branch switcher, rising-action curve & RAM waveform deck | Zero build step |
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
