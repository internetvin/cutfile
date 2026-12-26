# Cutfile (`.cut`) — Computational Film Format (`cutfile/v1`)

> **What Cutfile is:** A single-file, cross-platform computational film container built on the **SQLite Application File Format** (`PRAGMA application_id = 0x43555431` / ASCII `"CUT1"`, `PRAGMA user_version = 1`), modeling every edit as a unified **Option-Space Tree (`Sequence + Stack + Switch`)**.

> **Status: open draft.** `cutfile/v1` is published for feedback and real use. The schema may change in response, and any breaking change will use a new `schema_version`.

---

## 1. Binary File Identification

| Header Field | Byte Offset | Value |
|---|---|---|
| File Extension | — | `.cut` |
| SQLite Header Magic | `0..15` | `"SQLite format 3\0"` |
| `PRAGMA user_version` | `60..63` | `1` |
| `PRAGMA application_id` | `68..71` (big-endian) | `0x43555431` (ASCII `"CUT1"`, decimal `1129665585`) |
| `film.schema_version` | SQLite table `film` | `'cutfile/v1'` |

All connections opening a `.cut` file for mutation MUST enable `PRAGMA foreign_keys = ON` (except during atomic full-graph replacement in revision checkout/undo, which MUST run `PRAGMA foreign_key_check` before commit).

---

## 2. Why Single-File SQLite (`.cut`)?

1. **One portable file, zero broken links:** Small computational assets—HTML/CSS/Canvas/WebGL/Metal shaders, fonts, `.cube` LUTs, Blender `bpy` scripts, thumbnails, waveform peaks—live directly inside the `.cut` file as content-addressed `blobs` (`sha256`). Multi-gigabyte raw 4K/8K camera originals and external 3D/generative renders stay outside the database and are linked by `uri`, `proxy_uri`, and `sha256`.
2. **O(log N) queries & <20ms RAM audio audition:** 100,000+ word timestamps, musical beats, shot boundaries, or visual cues live in an indexed B-tree (`events`), avoiding full-document JSON parsing on every edit.
3. **One composable option-space primitive:** `sequence`, `stack`, and `switch` live in a single recursive `nodes` table. Flipping between alternate clips, competing endings, grades, graphics, or audio mixes is an atomic single-column update (`nodes.active_option`)—or an in-memory `--set <switch>=<option>` override with zero disk writes.
4. **Universal native support:** SQLite is built into macOS/iOS (`libsqlite3`), Node.js (`node:sqlite`), Python (`sqlite3`), Rust, C/C++, and edge runtimes. Every runtime resolves the exact same `.cut` file to a bit-identical plan.
5. **Clean separation of core and metadata:** The 8 core tables capture exact audiovisual structure (rational time, recursive nodes, content hashes, relative anchors, locks, and revisions), while open JSON `meta` columns hold editorial intent, story structure, review tags, or tool-specific state.

---

## 3. Canonical 8-Table Schema (`schema.sql`)

| # | Table | Purpose |
|---|---|---|
| 1 | `film` | Output physical contract (`id`, `schema_version = 'cutfile/v1'`, `root_node_id`, `width`, `height`, `fps_num`, `fps_den`, `color_space`, `sample_rate`, `channels`, `target_lufs`, `meta`). |
| 2 | `blobs` | Content-addressed binary store (`sha256` primary key, `mime`, `byte_length`, `data`, `created_at`). |
| 3 | `assets` | Media and computational asset manifest (`id`, `kind` in `'video' \| 'audio' \| 'av' \| 'image' \| 'code' \| '3d' \| 'font' \| 'lut'`, `uri`, `proxy_uri`, `blob_sha256`, `sha256`, `engine`, dimensions, rational `fps`, `sample_rate`, `channels`, `color_space`, rational `duration`, `start_tc`, `meta`). |
| 4 | `events` | Generic indexed time-interval events inside assets (`id`, `asset_id`, `kind`, `label`, rational `in_num/in_den`, `out_num/out_den`, `meta`). Indexed by `(asset_id, in_num, in_den)` and `(asset_id, kind, label)`. |
| 5 | `nodes` | Unified recursive film tree (`id`, `parent_id`, `overlay_id`, `ord`, `kind`, `layer`, `option_key`, `active_option`, `asset_id`, rational `in`, `out`, `duration`, `rate`, `op_name`, `params`, `meta`). Enforces `parent_id IS NULL OR overlay_id IS NULL` and unique `(parent_id, option_key)` where both are non-null (`idx_nodes_switch_option`). |
| 6 | `overlays` | Constraint-anchored secondary layers (`id`, `layer`, `start_ref_node_id`, `start_event_id`, `start_edge`, rational `start_offset`, optional `start_fallback`, plus either rational `duration` or `end_ref_node_id` / `end_event_id` / `end_edge` / `end_offset`, `meta`). |
| 7 | `locks` | Reproducibility pin table keyed by `(node_id, input_hash)` mapping to `blob_sha256` or `cached_uri` + `sha256`, `locked_at`, and `meta`. |
| 8 | `revisions` | Compact (~10 KB) Git-like structural commit snapshots (`id`, `parent_id`, `created_at`, `author`, `message`, `snapshot_json`, `meta`). |

---

## 4. Exact Rational Time (`num`, `den`)

Every timestamp, duration, offset, frame rate, and playback rate is stored as an exact reduced integer fraction `num / den` with `den > 0` (normalized by GCD, sign carried on `num`, zero canonicalized as `0 / 1`):

- `23.976 fps` = `24000 / 1001`
- `0.15 s` = `3 / 20`
- Exact 48 kHz sample `60109440` = `60109440 / 48000`
- Playback rate `rate_num / rate_den` MUST satisfy `rate_num > 0 AND rate_den > 0` (e.g. `1/2` half-speed slow motion, `2/1` double-speed).
- Explicit node durations MUST satisfy `duration_num >= 0 AND duration_den > 0`.

Runtimes use exact integer arithmetic (`BigInt` in TypeScript, `i128` in Rust, `fractions.Fraction` in Python, `Int64` + `CMTime` in Swift). Floating-point values (`*_seconds`) appear only as derived display fields in `ResolvedPlan` and never feed back into timeline math.

---

## 5. Unified Option-Space Tree (`nodes`)

Every film is a single recursive tree rooted at `film.root_node_id` (typically a `sequence`, `stack`, or `switch`). All 9 node kinds live in `nodes`:

### Structural / Option-Space Kinds (3)

| `kind` | Semantics |
|---|---|
| `sequence` | Plays direct children (`parent_id = node.id`) sequentially in `(ord ASC, id ASC)` order. Duration is the exact rational sum of its resolved children. |
| `stack` | Plays direct children (`parent_id = node.id`) simultaneously starting at the same cursor `start`, ordered by `(ord ASC, id ASC)`. Duration is explicit (`duration_num/duration_den`) if set, otherwise `max(0/1, ...children.duration)`. |
| `switch` | Live option-space knob holding named options. Each option is a direct child (`parent_id = switch.id`) with a unique `option_key` (e.g. `'v1'`, `'v2'`, `'teaser'`, `'warm'`). `active_option` stores the default selected `option_key`. An option child may be **any** node kind (`media`, `card`, `code`, `3d`, `gen`, `op`, `stack`, `sequence`, or another nested `switch`). |

### Leaf / Media / Effect Kinds (6)

| `kind` | Semantics |
|---|---|
| `media` | Slices video, image, and/or audio from an `asset` over `[in, out]` at exact rational playback `rate`. |
| `card` | Placeholder visual slate (`text`, `bg`) and optional room-tone (`room_tone_db`) before real footage exists. |
| `code` | Sandboxed deterministic program (`html_canvas`, `webgl`, `wgsl`, `metal`, `wasm`) evaluated over `[0, duration]`. |
| `3d` | Reproducible 3D scene recipe (`blender_py`, `usd`, `gltf`, `splat`) + camera/animation params over `[t0, t1]`; rendered video stays external via `locks.cached_uri` + `sha256`. |
| `gen` | Generative video, audio, SFX, or music (`model`, `prompt`, `seed`, `refs`) pinned in `locks` for deterministic playback and upgradable on demand. |
| `op` | Composable audio, color, or video operator (`op_name`, e.g. `'audio.fade'`, `'audio.gain'`, `'audio.mix_under_dialogue'`, `'color.lut'`, `'color.grade'`, `'video.transform'`, `'video.fade'`). May wrap child nodes (`parent_id = op.id`) or act as a zero-duration sibling modifier inside a `stack`. |

### Overlay Subtree Attachment
- A node belongs either to the main tree via `parent_id` or as a top-level root of an overlay subtree via `overlay_id` (`CHECK (parent_id IS NULL OR overlay_id IS NULL)`).
- Top-level nodes of an overlay (`WHERE overlay_id = overlays.id`) are ordered by `(ord ASC, id ASC)`, and deeper descendants inside that overlay link upward via `parent_id`.

---

## 6. Deterministic Resolution Semantics (`resolveFilm`)

All conforming implementations (TypeScript, Python, Rust, Swift) MUST implement identical resolution semantics so every runtime produces bit-identical exact rational intervals.

### 6.1 Unified Overrides
- Resolution accepts an override map `overrides: Record<string, string>` mapping `switch_id -> option_key` (in typed SDKs: `ResolveOverrides = { switches?: Record<string, string> }`).
- CLI tools expose this via the repeatable flag `--set <switch_id>=<option_key>` (with `--use <switch_id>=<option_key>` accepted as a convenience alias).

### 6.2 Recursive Tree Walk
Starting at `film.root_node_id` at timeline cursor `t = 0/1`, maintain:
- `visited: Set<string>` — cycle guard; if a node ID is already in the current recursion path, append a warning and return `0/1` duration.
- `resolvedNodes: Map<string, { id, kind, start, end, duration }>` — exact `[start, end]` timeline interval of every active node visited along the resolved path.
- `activeSwitches: ResolvedSwitch[]` — every `switch` visited along the active path (including switches inside active overlay subtrees).

#### Leaf Duration Rules (`media`, `card`, `code`, `3d`, `gen`, `op`)
1. If `duration_num != null`: `dur = Rational(duration_num, duration_den)`.
2. Else if `in_num != null && out_num != null`: `dur = max(0/1, (out - in) / rate)`.
3. Else if `kind == 'op'` and the node has children: resolve the first child's duration (wrapping operator chain, e.g. `audio.fade` wrapping `media`).
4. Else: `dur = 0/1` (e.g. a sibling modifier `op` such as `color.lut` inside a `stack`, which inherits its parent `stack`'s duration).

#### `sequence` Rule
- Sort children by `(ord ASC, id ASC)`.
- Initialize `cursor = start`. For each child, resolve at `cursor` and advance `cursor = cursor + child.duration`.
- Total duration is `cursor - start`. Record `resolvedNodes[node.id] = [start, cursor]`.

#### `stack` Rule
- Sort children by `(ord ASC, id ASC)`.
- Resolve all children starting at the same `start`.
- Stack duration is explicit `Rational(duration_num, duration_den)` if `duration_num != null`, else `max(0/1, ...children.duration)`.
- **Segment vs. Parallel Overlay Composition Rule:**
  - **Single-beat `stack`** (no child expands into multiple sequential segments — e.g. `[video, color_switch, audio_fade, title]`): emits **one `ResolvedSegment`** with `segment_id = stack.id`, `[start, start + dur]`, containing all resolved active leaf and `op` nodes from its children.
  - **Multi-segment `stack`** (contains a child that expands into a multi-segment `sequence` — e.g. `root = stack([main_sequence, film_grade_switch, sound_design_switch])`): the `sequence` child emits its sequential `segments`, and each parallel sibling child of the `stack` is emitted as a full-duration parallel `ResolvedOverlay`:
    - `overlay_id = "__stack_" + sibling.id`
    - `start = stack.start`, `end = stack.end`, `duration = stack.duration`
    - `layer = sibling.layer || 10`
    - `anchor_resolved_by = "stack"`
    - `nodes = resolved_sibling_nodes`

#### `switch` Rule
- Let `requested = overrides[node.id]` and `chosenKey = requested ?? node.active_option`.
- Locate the direct child whose `option_key == chosenKey`.
- If `requested` is not found among the switch's children: append a warning and fall back to `node.active_option` (or the first child ordered by `ord ASC, id ASC` if `active_option` is also missing).
- Resolve **only** the chosen child at `start`.
- Append a `ResolvedSwitch` entry to `activeSwitches` and record `resolvedNodes[node.id] = [start, end]`.
- If the chosen child yields a single segment whose `switch_id` is unset, tag that segment with `switch_id = node.id` and `option_key = chosenKey`.

### 6.3 Constraint-Anchored Overlay Resolution (`overlays`)
Iterate all rows in `overlays` ordered by `(layer ASC, id ASC)`:
1. Look up `start_ref_node_id` in `resolvedNodes`. If absent (for example, inside an inactive `switch` option), skip the overlay cleanly without error.
2. Compute `startTime`:
   - If `start_event_id` is set: look up the event in `events` and search active `media` leaves under `start_ref_node_id` for a leaf where `leaf.asset_id == event.asset_id` and the leaf covers `[event.in, event.out]` within `[leaf.in, leaf.out]`.
     - If matched:
       `localOffset = (event.in - leaf.in) / leaf.rate`
       `startTime = leaf.start + localOffset + start_offset`
       `anchor_resolved_by = "event"`
     - Else if `start_fallback_num != null`:
       `startTime = ref.start + Rational(start_fallback_num, start_fallback_den)`
       `anchor_resolved_by = "fallback"` (append warning)
     - Else:
       `startTime = (start_edge == 'end' ? ref.end : ref.start) + start_offset`
       `anchor_resolved_by = "edge"` (append warning)
   - Else:
     `startTime = (start_edge == 'end' ? ref.end : ref.start) + start_offset`
     `anchor_resolved_by = "edge"`
3. Compute `endTime`:
   - If `end_ref_node_id` is set: resolve the end anchor identically against `resolvedNodes`. If `end_ref_node_id` is absent, fall back to `startTime + duration` if `duration_num != null`, otherwise skip with warning.
   - Else: `endTime = startTime + Rational(duration_num, duration_den)`.
4. Clamp `startTime = max(0/1, startTime)` and `endTime = max(startTime, endTime)`.
5. Resolve the overlay's attached node subtree (`WHERE overlay_id = ov.id ORDER BY ord ASC, id ASC`), resolving any `switch`es inside the overlay and appending them to `plan.switches`.

### 6.4 Canonical `ResolvedPlan` JSON Shape
Every runtime emits the exact same JSON structure:

```json
{
  "schema_version": "cutfile/v1",
  "film_id": "demo_film",
  "fps": { "num": 24, "den": 1 },
  "width": 1920,
  "height": 1080,
  "sample_rate": 48000,
  "channels": 2,
  "target_lufs": -14.0,
  "duration": { "num": 18, "den": 1 },
  "duration_seconds": 18.0,
  "switches": [
    {
      "switch_id": "middle",
      "active_option": "v1",
      "default_option": "v1",
      "options": ["v1", "v2"],
      "start": { "num": 5, "den": 1 },
      "end": { "num": 11, "den": 1 },
      "start_seconds": 5.0,
      "end_seconds": 11.0,
      "meta": {}
    }
  ],
  "segments": [
    {
      "segment_id": "opening",
      "start": { "num": 0, "den": 1 },
      "end": { "num": 5, "den": 1 },
      "duration": { "num": 5, "den": 1 },
      "start_seconds": 0.0,
      "end_seconds": 5.0,
      "duration_seconds": 5.0,
      "switch_id": null,
      "option_key": null,
      "nodes": [],
      "meta": {}
    }
  ],
  "overlays": [
    {
      "overlay_id": "ov_title",
      "layer": 10,
      "start": { "num": 12, "den": 1 },
      "end": { "num": 15, "den": 1 },
      "duration": { "num": 3, "den": 1 },
      "start_seconds": 12.0,
      "end_seconds": 15.0,
      "duration_seconds": 3.0,
      "anchor_resolved_by": "event",
      "nodes": [],
      "meta": {}
    }
  ],
  "warnings": []
}
```

`anchor_resolved_by` MUST be one of `"event"`, `"edge"`, `"fallback"`, or `"stack"`.

---

## 7. Blobs, Events, Locks, Metadata & Revisions

### 7.1 Content-Addressed Assets & Locks (`blobs`, `assets`, `locks`)
- **`blobs`**: Immutable SHA-256 content-addressed binary store embedded in `.cut` for HTML/Canvas `code` graphics, shaders, `.woff2`/`.ttf` fonts, `.cube` LUTs, and Blender `bpy` scripts.
- **`assets`**: Declares every external or embedded media source (`uri`, `proxy_uri`, `blob_sha256`, `sha256`, `engine`, physical format metadata).
- **`locks`**: Pins non-deterministic `gen` or external `3d` outputs by `(node_id, input_hash)` to `cached_uri` + `sha256` (or `blob_sha256` for small caches). Modifying a node's recipe or parameters changes `input_hash`, allowing tools to detect stale renders deterministically.

### 7.2 Generic Event Index (`events`)
Every asset may store indexed source-time intervals in `events` (`kind = 'word' | 'caption' | 'beat' | 'shot' | 'action' | ...`) with a stable primary-key `id` and exact rational `[in_num/in_den, out_num/out_den]`. Anchoring to stable event IDs prevents transcript edits or repeated phrases from breaking timing.

### 7.3 Open Semantic Layer (`meta`)
Every core table (`film`, `assets`, `events`, `nodes`, `overlays`, `locks`, `revisions`) includes a `meta` JSON text column (`'{}'` default) queryable via SQLite `json_extract` without coupling the renderer to editorial taxonomies.

#### Extension Names
Anyone may extend a `.cut` file without asking permission. To avoid clashes, extensions use a reverse-domain prefix that their author controls:

- **Where:** `meta` keys, `events.kind`, `assets.engine`, and `nodes.op_name`.
- **Form:** `<reverse-domain>.<name>`, for example `com.example.mood` or `com.example.film_burn`.
- **Reserved:** Names without a reverse-domain prefix belong to this specification, including built-in operators such as `audio.fade`. New extensions MUST NOT use them.
- **Unknown `meta` keys and event kinds:** Tools MUST preserve them when editing a film and MUST NOT treat them as errors.
- **Unknown engines and operators:** Tools MUST preserve them. Renderers MUST report them, because they can change what the audience sees or hears (see 8.1).

```json
{ "title": "Opening", "com.example.mood": "restless" }
```

Dotted keys need quoting in SQLite: `json_extract(meta, '$."com.example.mood"')`.

### 7.4 Revision Snapshots (`revisions`) & Lossless Dump/Load
Each row in `revisions` stores a compact structural snapshot in `snapshot_json` without duplicating media blobs:

```json
{
  "schema_version": "cutfile/v1",
  "film": {},
  "assets": [],
  "events": [],
  "nodes": [],
  "overlays": [],
  "locks": []
}
```

- Checkout / undo replaces the film graph atomically inside one SQLite transaction (`PRAGMA foreign_keys = OFF` during replace, verified with `PRAGMA foreign_key_check` before `COMMIT`).
- **Comments** are revisions whose `meta` has a `comment` object: `{ "comment": { "at": [9, 2], "switches": { "ending": "alt" }, "resolved": false } }`. `message` holds the text and `snapshot_json` holds the film exactly as the reviewer saw it. `at` is film time (omitted for the whole film) and `switches` lists the options they were watching. Adding a comment MUST NOT move HEAD, and pruning old revisions MUST keep comments.
- Lossless JSON exchange (`cutfile dump` / `cutfile load`) serializes `schema_version: "cutfile/v1"`, `film`, `blobs` (base64), `assets`, `events`, `nodes`, `overlays`, `locks`, and `revisions`.

---

## 8. Execution & Trust Contracts

### 8.1 Conforming Renderers
This specification defines what a film is, not which tools draw it. Any renderer may use any browser, GPU API, media library, or hardware encoder. A conforming renderer MUST:
- Start from the `ResolvedPlan`: exact rational timing, active switch options, overlay anchors, and layer order.
- Evaluate `code` assets at the exact local time of each frame, never from a wall clock.
- Report any node, `op`, or `engine` it does not support. It MUST NOT silently skip it or substitute different output.

Pixel-level results are not yet fully specified. Text layout, antialiasing, and filter behavior can differ slightly between renderers.

`cutfile render` is one implementation, not part of the format. Its tool choices are documented in [DOCS.md](./DOCS.md).

### 8.2 HTML/Canvas `code` Sandbox Contract
Embedded `code` assets (`engine = 'html_canvas'`) MUST:
- Set a transparent viewport background (`background: transparent`).
- Make zero external network requests.
- Expose a deterministic render callback driven solely by renderer-supplied time:
  ```js
  window.renderFrame = function(t, duration, params) {
    // Draw exact frame at local seconds t in [0, duration].
  };
  ```
- Real-time players isolate `code` overlays inside opaque-origin `sandbox="allow-scripts"` iframes driven via `postMessage`.

#### What a Scene May Use
This specification sets no list of allowed drawing technologies. A scene may use anything its author chooses, including technology that does not exist yet. The contract is only the callback above: given a time, draw that frame.

- A renderer SHOULD try to run every scene. It MUST NOT refuse one because of a label, a missing label, or a guess about its source code.
- If a scene fails, the renderer MUST name the scene, its start time, and the actual error.
- `assets.engine` tells a renderer how to start a scene. It is an open value: new engines need no change to this specification (see Extension Names in 7.3).

### 8.3 Blender `3d` Recipe Contract
- Lightweight `bpy` Python recipes (`def build_scene(ctx): ...`) are embedded in `blobs` with `assets.kind = '3d'` and `engine = 'blender_py'` (or `'blender'`).
- Rendered video stays external (`.mov` ProRes 4444 alpha for overlays, `.mp4` for opaque clips) pinned via `locks.cached_uri` + `sha256` (`blob_sha256 = NULL`).
- Executing embedded Blender Python scripts MUST require explicit opt-in (`--trust` or `CUTFILE_TRUST_SCRIPTS=1`).

---

## 9. Compiler Pipeline

```
  film.cut (SQLite CUT1 · user_version = 1 · 8 tables)
        │
        ▼
  1. Resolve (Sequence + Stack + Switch + --set overrides + node/event anchors)
        │
        ▼
  ResolvedPlan (exact rational segments, overlays, active switches, warnings)
        │
        ├──▶ Target A: Fast In-RAM PCM Radio Edit (.wav / .m4a + BS.1770 LUFS)
        ├──▶ Target B: 60fps Live Browser Player (Range Video + Sandboxed Code + Live Switches)
        ├──▶ Target C: Native Proxy / 4K / 8K Master Render (.mp4 / ProRes · any conforming renderer, see 8.1)
        └──▶ Target D: NLE & Caption Export (.otio / .fcpxml / .srt)
```
