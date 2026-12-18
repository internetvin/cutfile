# Cutfile (`.cut`) — Computational Film Format v1

> **What Cutfile is:** A single-file, cross-platform computational film container built on the **SQLite Application File Format** (`PRAGMA application_id = 0x43555431` / ASCII `"CUT1"`).

---

## Why Single-File SQLite (`.cut`)?

1. **One portable file, zero broken links:** Small assets—HTML/CSS/Canvas/WebGL/Metal shaders, fonts, LUTs, thumbnails, waveform peaks, cached renders—live directly inside the `.cut` file as content-addressed `blobs` (`sha256`). Multi-gigabyte raw 4K/8K camera originals stay external and are referenced by `sha256` + `uri` + `proxy_uri`.
2. **O(log N) queries & <50ms RAM audio audition:** 100,000 word timestamps, musical beats, or visual events live in an indexed B-tree (`events`), not a 40 MB JSON file you have to parse on every keystroke.
3. **Native superposition & search:** Switching a beat's take or a seam's branch is an atomic single-row pointer update—or an in-memory override with zero disk writes. Filmmaking becomes a searchable tree for humans and AI agents alike.
4. **Universal native support:** Built into macOS/iOS (`libsqlite3`), Node (`node:sqlite`), Python (`sqlite3`), Rust, C, and Cloudflare Durable Objects. Every tool and AI harness can read or query a `.cut` file out of the box.
5. **Clean separation of core and metadata:** The core schema stores exact audiovisual structure (rational time, interval nodes, color/audio boundaries, content hashes, relative time constraints, and branching), while open JSON `meta` columns on every table hold editorial intent, story structure, review tags, or custom tool metadata.

---

## The 6 Core Primitives

### 1. Exact Rational Time (`num`, `den`)
Every timestamp, duration, frame rate, and offset is stored as an exact 64-bit integer ratio `num / den` (`den > 0`), reduced by GCD.
- `23.976 fps` = `24000 / 1001`
- `0.15 s` = `3 / 20`
- Exact 48 kHz sample `60109440` = `60109440 / 48000`
- Maps 1:1 to Apple `CMTime` in Swift and exact `BigInt`/`number` rationals in TypeScript. Zero floating-point drift, zero 1-frame black flashes, zero audio clicks.

### 2. Universal Interval Node (`Node([t0, t1], inputs, params) -> (Video?, Audio?)`)
Every node in Cutfile evaluates over a rational interval `[t0, t1]`—naturally supporting stateful audio DSP (fades, ducking, compression, mixing) and deterministic visuals across **7 node kinds**:

| `kind` | Meaning |
|---|---|
| `media` | Slices video and/or audio from an `asset` (`in`, `out`, optional `rate`) |
| `card` | Placeholder visual slate and/or room-tone before real media exists |
| `code` | Sandboxed deterministic program (`html_canvas`, `webgl`, `metal`, `wasm`) evaluated at time `t` |
| `3d` | Reproducible 3D scene recipe (`blender`, `usd`, `gltf`, `splat`) + camera/animation params over `[t0, t1]`; rendered video stays external via `locks.cached_uri` + `sha256` |
| `gen` | Generative video/audio/SFX (`model`, `prompt`, `seed`, `refs`) pinned in `locks`, upgradable on demand |
| `op` | Any composable operator over `inputs` (fade, gain, composite, crop, `.cube` LUT, OR a future neural mixer/relighter/transition model) |
| `choice` | Universal Take Stack over competing child nodes (camera angles, graphics, LUT grades, audio mixes, or 3D takes), overridable via `nodeOverrides` |

### 3. Content-Addressed Assets & Embedded Blobs (`blobs`, `assets`, `locks`)
- **`blobs`**: Content-addressed binary store (`sha256` -> `bytes`, `mime`) embedded inside `.cut`.
- **`assets`**: Declares every external or embedded media source (`kind`, `uri`, `proxy_uri`, `blob_sha256`, `sha256`, `fps_num/den`, `sample_rate`, `channels`, `color_space`, `width`, `height`).
- **`locks`**: Pins non-deterministic `gen` or external `3d` (Blender) outputs by `(node_id, input_hash)` -> `cached_uri` + `sha256` (or `blob_sha256` for small caches) so a `.cut` file renders bit-identically years later and detects stale renders automatically whenever the recipe changes.

### 4. Generic Event Index (`events`)
Every asset can store indexed time intervals inside the `events` table:
- Spoken words from ASR (`kind = 'word'`)
- Musical bars/beats (`kind = 'beat'`)
- Shot changes / visual actions (`kind = 'action'`)

Every event has a stable `id` (`w_4821`) and exact source-time interval `[in_num/in_den, out_num/out_den]`. Correcting a typo in a word's text or repeating a phrase twice never breaks an anchor.

### 5. Native Superposition (`sequences`, `sequence_items`, `spans`, `takes`, `branches`)
- A **Sequence** is an ordered list of items (`ord`).
- Each item is either a **Span** (a beat/segment) or a **Branch Point** (a seam fork).
- Every **Span** holds `N` **Takes** (`takes`) and an `active_take_id`.
- Every **Branch Point** holds `N` competing child **Sequences** (`branches`) and an `active_branch_id`.
- Any compiler or player can override `takeOverrides` or `branchOverrides` in memory to audition competing edits side by side without mutating the file.

### 6. Constraint-Anchored Overlays (`overlays`)
Secondary layers (B-roll, `code` graphics, 3D overlays, SFX, music beds, J/L-cut tails) anchor relative to any span or indexed event:
- `start_ref_span_id`, optional `start_event_id`, `start_edge` (`'start' | 'end'`), `start_offset` (rational), `start_fallback_offset` (rational)
- Either explicit rational `duration` OR an `end_ref_span_id` + `end_event_id` + `end_edge` + `end_offset` (for music beds / spanning layers).
- Trim Beat 1 by 4 seconds -> every anchored graphic, SFX, and J-cut reflows deterministically to the exact word/beat it belongs to.

### 7. Open Semantic Layer (`meta`)
Every table (`film`, `assets`, `spans`, `takes`, `branches`, `nodes`, `overlays`) carries a `meta` JSON column (`'{}'` default). Story contracts (`argument`, `structure`), narrative geometry (`act`, `role`, `rising_action`), human taste signals (`FIRE` / `KILL` / `BRANCH`), and future agent representations live here with full SQLite `json_extract` queryability and zero renderer coupling.

### 8. Built-in Revision History (`revisions`)
Lightweight Git-like commit and undo snapshots live directly inside `.cut` as the 14th table (`revisions`). Each revision stores a compact (~10 KB) structural snapshot of the edit state (film settings, sequences, spans, takes, branches, nodes, overlays, and editorial metadata) along with a commit message, timestamp, and parent pointer—never duplicating media blobs, raw footage, or storing raw chat traces. Any tool or agent can `commit`, inspect `log`, `checkout` a prior state, or `undo` atomically without external version-control repositories.

---

## Compiler Pipeline

```
  film.cut (SQLite CUT1)
        │
        ▼
  1. Resolve (active takes/branches + overrides + constraint anchors)
        │
        ▼
  ResolvedPlan (flat exact rational [t0, t1] intervals + node DAGs)
        │
        ├──▶ Target A: <50ms In-RAM PCM Radio Edit (.wav / .m4a)
        ├──▶ Target B: 60fps Real-Time Proxy Player (Metal / Web)
        └──▶ Target C: Native 4K/8K Master Render (.mp4 / ProRes)
```

---

## Binary File Identification
- File extension: `.cut`
- SQLite Header magic (bytes 0–15): `"SQLite format 3\0"`
- SQLite `application_id` (bytes 68–71, big-endian): `0x43555431` (`"CUT1"`)
- SQLite `user_version` (bytes 60–63): `1`
