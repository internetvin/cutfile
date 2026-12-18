-- Cutfile (.cut) Computational Film Format v1
-- SQLite Application File Format: application_id = 0x43555431 ("CUT1")

PRAGMA foreign_keys = ON;
PRAGMA application_id = 1129665585; -- 0x43555431 ("CUT1")
PRAGMA user_version = 1;

-- 1. Film root configuration & output physical contract
CREATE TABLE IF NOT EXISTS film (
    id              TEXT PRIMARY KEY,
    schema_version  TEXT NOT NULL DEFAULT 'cutfile/v1',
    root_sequence_id TEXT NOT NULL,
    width           INTEGER NOT NULL DEFAULT 1920,
    height          INTEGER NOT NULL DEFAULT 1080,
    fps_num         INTEGER NOT NULL DEFAULT 24000,
    fps_den         INTEGER NOT NULL DEFAULT 1001,
    color_space     TEXT NOT NULL DEFAULT 'rec709',
    sample_rate     INTEGER NOT NULL DEFAULT 48000,
    channels        INTEGER NOT NULL DEFAULT 2,
    target_lufs     REAL NOT NULL DEFAULT -14.0,
    meta            TEXT NOT NULL DEFAULT '{}',
    CHECK (fps_num > 0 AND fps_den > 0),
    CHECK (width > 0 AND height > 0),
    CHECK (sample_rate > 0 AND channels > 0)
);

-- 2. Embedded content-addressed binary blobs (code, shaders, fonts, LUTs, small media, cached gen)
CREATE TABLE IF NOT EXISTS blobs (
    sha256          TEXT PRIMARY KEY,
    mime            TEXT NOT NULL,
    byte_length     INTEGER NOT NULL,
    data            BLOB NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 3. Media & computational asset manifest
CREATE TABLE IF NOT EXISTS assets (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL CHECK (kind IN ('video', 'audio', 'av', 'image', 'code', '3d', 'font', 'lut')),
    uri             TEXT,
    proxy_uri       TEXT,
    blob_sha256     TEXT REFERENCES blobs(sha256) ON DELETE SET NULL,
    sha256          TEXT,
    engine          TEXT,          -- e.g. 'html_canvas', 'webgl', 'metal', 'usd'
    width           INTEGER,
    height          INTEGER,
    fps_num         INTEGER,
    fps_den         INTEGER,
    sample_rate     INTEGER,
    channels        INTEGER,
    color_space     TEXT,
    duration_num    INTEGER,
    duration_den    INTEGER,
    start_tc        TEXT,
    meta            TEXT NOT NULL DEFAULT '{}',
    CHECK (fps_den IS NULL OR fps_den > 0),
    CHECK (duration_den IS NULL OR duration_den > 0)
);

-- 4. Generic indexed time-interval events inside assets (words, musical beats, visual actions)
CREATE TABLE IF NOT EXISTS events (
    id              TEXT PRIMARY KEY,
    asset_id        TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL, -- 'word', 'beat', 'action', 'shot', etc.
    label           TEXT NOT NULL, -- e.g. spoken word text, bar/beat label
    in_num          INTEGER NOT NULL,
    in_den          INTEGER NOT NULL,
    out_num         INTEGER NOT NULL,
    out_den         INTEGER NOT NULL,
    meta            TEXT NOT NULL DEFAULT '{}',
    CHECK (in_den > 0 AND out_den > 0)
);
CREATE INDEX IF NOT EXISTS idx_events_asset_time ON events(asset_id, in_num, in_den);
CREATE INDEX IF NOT EXISTS idx_events_asset_label ON events(asset_id, kind, label);

-- 5. Sequences (root timeline + every branch arm is a sequence)
CREATE TABLE IF NOT EXISTS sequences (
    id              TEXT PRIMARY KEY,
    meta            TEXT NOT NULL DEFAULT '{}'
);

-- 6. Spans (atomic beats/segments with multiple takes)
CREATE TABLE IF NOT EXISTS spans (
    id              TEXT PRIMARY KEY,
    active_take_id  TEXT NOT NULL,
    meta            TEXT NOT NULL DEFAULT '{}'
);

-- 7. Takes belonging to a span
CREATE TABLE IF NOT EXISTS takes (
    id              TEXT NOT NULL,
    span_id         TEXT NOT NULL REFERENCES spans(id) ON DELETE CASCADE,
    duration_num    INTEGER NOT NULL,
    duration_den    INTEGER NOT NULL,
    meta            TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (span_id, id),
    CHECK (duration_num >= 0 AND duration_den > 0)
);

-- 8. Seam Branch Points (fork points inside any sequence)
CREATE TABLE IF NOT EXISTS branch_points (
    id               TEXT PRIMARY KEY,
    active_branch_id TEXT NOT NULL,
    meta             TEXT NOT NULL DEFAULT '{}'
);

-- 9. Competing branch arms of a branch point (each arm points to a sequence)
CREATE TABLE IF NOT EXISTS branches (
    id              TEXT NOT NULL,
    branch_point_id TEXT NOT NULL REFERENCES branch_points(id) ON DELETE CASCADE,
    sequence_id     TEXT NOT NULL REFERENCES sequences(id) ON DELETE RESTRICT,
    meta            TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (branch_point_id, id)
);

-- 10. Ordered items inside a sequence (either a span or a branch_point)
CREATE TABLE IF NOT EXISTS sequence_items (
    sequence_id     TEXT NOT NULL REFERENCES sequences(id) ON DELETE CASCADE,
    ord             INTEGER NOT NULL,
    item_kind       TEXT NOT NULL CHECK (item_kind IN ('span', 'branch_point')),
    item_id         TEXT NOT NULL,
    PRIMARY KEY (sequence_id, ord)
);
CREATE INDEX IF NOT EXISTS idx_sequence_items_lookup ON sequence_items(item_kind, item_id);

-- 11. Universal computational nodes: Node([t0, t1], inputs, params) -> (Video?, Audio?)
-- Nodes belong either to a (span_id, take_id) or to an overlay (overlay_id), or as child inputs (parent_node_id)
CREATE TABLE IF NOT EXISTS nodes (
    id              TEXT PRIMARY KEY,
    owner_kind      TEXT NOT NULL CHECK (owner_kind IN ('take', 'overlay', 'node')),
    span_id         TEXT,
    take_id         TEXT,
    overlay_id      TEXT,
    parent_node_id  TEXT REFERENCES nodes(id) ON DELETE CASCADE,
    ord             INTEGER NOT NULL DEFAULT 0,
    kind            TEXT NOT NULL CHECK (kind IN ('media', 'card', 'code', '3d', 'gen', 'op', 'choice')),
    layer           INTEGER NOT NULL DEFAULT 0,
    asset_id        TEXT REFERENCES assets(id) ON DELETE RESTRICT,
    in_num          INTEGER,
    in_den          INTEGER,
    out_num         INTEGER,
    out_den         INTEGER,
    rate_num        INTEGER NOT NULL DEFAULT 1,
    rate_den        INTEGER NOT NULL DEFAULT 1,
    op_name         TEXT,          -- for kind = 'op' (e.g. 'audio.fade', 'audio.gain', 'video.composite')
    params          TEXT NOT NULL DEFAULT '{}',
    meta            TEXT NOT NULL DEFAULT '{}',
    CHECK (in_den IS NULL OR in_den > 0),
    CHECK (out_den IS NULL OR out_den > 0),
    CHECK (rate_num > 0 AND rate_den > 0)
);
CREATE INDEX IF NOT EXISTS idx_nodes_take ON nodes(span_id, take_id, ord) WHERE owner_kind = 'take';
CREATE INDEX IF NOT EXISTS idx_nodes_overlay ON nodes(overlay_id, ord) WHERE owner_kind = 'overlay';
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_node_id, ord) WHERE owner_kind = 'node';

-- 12. Constraint-anchored overlays (B-roll, graphics, shaders, 3D, music beds, SFX, J/L-cut tails)
CREATE TABLE IF NOT EXISTS overlays (
    id                      TEXT PRIMARY KEY,
    layer                   INTEGER NOT NULL DEFAULT 10,
    -- Start anchor
    start_ref_span_id       TEXT NOT NULL REFERENCES spans(id) ON DELETE CASCADE,
    start_event_id          TEXT REFERENCES events(id) ON DELETE SET NULL,
    start_edge              TEXT NOT NULL DEFAULT 'start' CHECK (start_edge IN ('start', 'end')),
    start_offset_num        INTEGER NOT NULL DEFAULT 0,
    start_offset_den        INTEGER NOT NULL DEFAULT 1,
    start_fallback_num      INTEGER,
    start_fallback_den      INTEGER,
    -- Duration OR End anchor
    duration_num            INTEGER,
    duration_den            INTEGER,
    end_ref_span_id         TEXT REFERENCES spans(id) ON DELETE CASCADE,
    end_event_id            TEXT REFERENCES events(id) ON DELETE SET NULL,
    end_edge                TEXT CHECK (end_edge IN ('start', 'end')),
    end_offset_num          INTEGER NOT NULL DEFAULT 0,
    end_offset_den          INTEGER NOT NULL DEFAULT 1,
    meta                    TEXT NOT NULL DEFAULT '{}',
    CHECK (start_offset_den > 0 AND end_offset_den > 0),
    CHECK (start_fallback_den IS NULL OR start_fallback_den > 0),
    CHECK (duration_den IS NULL OR duration_den > 0),
    CHECK (duration_num IS NOT NULL OR end_ref_span_id IS NOT NULL)
);

-- 13. Reproducibility lock table (pins gen / baked renders by input_hash)
CREATE TABLE IF NOT EXISTS locks (
    node_id         TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    input_hash      TEXT NOT NULL,
    blob_sha256     TEXT REFERENCES blobs(sha256) ON DELETE SET NULL,
    cached_uri      TEXT,
    sha256          TEXT NOT NULL,
    locked_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    meta            TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (node_id, input_hash)
);

-- 14. Revision history snapshots (atomic undo/checkout of the graph tables)
CREATE TABLE IF NOT EXISTS revisions (
  id             TEXT PRIMARY KEY,
  parent_id      TEXT REFERENCES revisions(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL,
  author         TEXT NOT NULL DEFAULT '',
  message        TEXT NOT NULL,
  snapshot_json  TEXT NOT NULL,
  meta           TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_revisions_created ON revisions(created_at);
