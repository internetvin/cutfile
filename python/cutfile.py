#!/usr/bin/env python3
"""
Zero-dependency Python 3 SDK for Cutfile (.cut) Computational Film Format
(Unified Option-Space Tree: Sequence + Stack + Switch).

Uses only the Python standard library (sqlite3, fractions.Fraction, hashlib,
base64, json, dataclasses) so AI/ML pipelines (Whisper, PyTorch, ComfyUI,
Blender, video/audio generation scripts) on Windows, Linux, and macOS can
natively read, create, query, mutate, snapshot, dump/load, and resolve .cut
files with exact rational time parity across all Cutfile runtimes.

CLI usage:
    python3 cutfile/python/cutfile.py resolve <file.cut> [--set switch=option ...]
    python3 cutfile/python/cutfile.py dump <file.cut> [out.json]
    python3 cutfile/python/cutfile.py load <in.json> <out.cut> [--overwrite]
"""

from __future__ import annotations

import argparse
import base64
from contextlib import contextmanager
from dataclasses import InitVar, dataclass, field
from datetime import datetime, timezone
from fractions import Fraction
import hashlib
import json
import math
from pathlib import Path
import sqlite3
from typing import Any, Iterator, Mapping, Optional, Sequence, Union
import uuid

CUTFILE_APP_ID = 0x43555431  # 1129665585 ("CUT1")
CUTFILE_USER_VERSION = 1
CUTFILE_SCHEMA_VERSION = "cutfile/v1"
CUTFILE_DUMP_FORMAT = "cutfile-dump/v1"

VALID_ASSET_KINDS: frozenset[str] = frozenset(
    {"video", "audio", "av", "image", "code", "3d", "font", "lut"}
)
VALID_NODE_KINDS: frozenset[str] = frozenset(
    {"sequence", "stack", "switch", "media", "card", "code", "3d", "gen", "op"}
)

SCHEMA_SQL = """\
-- Cutfile (.cut) Computational Film Format (`cutfile/v1`)
-- Unified Option-Space Tree: Sequence + Stack + Switch
-- SQLite Application File Format: application_id = 0x43555431 ("CUT1"), user_version = 1

PRAGMA foreign_keys = ON;
PRAGMA application_id = 1129665585; -- 0x43555431 ("CUT1")
PRAGMA user_version = 1;

-- 1. Film root configuration & output physical contract
CREATE TABLE IF NOT EXISTS film (
    id              TEXT PRIMARY KEY,
    schema_version  TEXT NOT NULL DEFAULT 'cutfile/v1',
    root_node_id    TEXT NOT NULL,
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

-- 2. Embedded content-addressed binary blobs (HTML/Canvas code, shaders, fonts, LUTs, 3D scripts, cached gen)
CREATE TABLE IF NOT EXISTS blobs (
    sha256          TEXT PRIMARY KEY,
    mime            TEXT NOT NULL,
    byte_length     INTEGER NOT NULL,
    data            BLOB NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 3. Media & computational asset manifest (large footage stays external via uri; small assets embed via blob_sha256)
CREATE TABLE IF NOT EXISTS assets (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL CHECK (kind IN ('video', 'audio', 'av', 'image', 'code', '3d', 'font', 'lut')),
    uri             TEXT,
    proxy_uri       TEXT,
    blob_sha256     TEXT REFERENCES blobs(sha256) ON DELETE SET NULL,
    sha256          TEXT,
    engine          TEXT,          -- e.g. 'html_canvas', 'webgl', 'blender_py', 'metal', 'usd'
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

-- 4. Generic indexed time-interval events inside assets (spoken words, musical beats, actions, shots)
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

-- 5. Unified recursive film tree:
--    Structural / Option-Space kinds:
--      - 'sequence': plays children sequentially in time (duration = sum of children)
--      - 'stack':    plays children simultaneously layered in time (duration = explicit or max of children)
--      - 'switch':   live knob holding named options (children with option_key); resolves active_option
--    Leaf / Media / Effect kinds:
--      - 'media', 'card', 'code', '3d', 'gen', 'op'
CREATE TABLE IF NOT EXISTS nodes (
    id              TEXT PRIMARY KEY,
    parent_id       TEXT REFERENCES nodes(id) ON DELETE CASCADE,
    overlay_id      TEXT REFERENCES overlays(id) ON DELETE CASCADE,
    ord             INTEGER NOT NULL DEFAULT 0,
    kind            TEXT NOT NULL CHECK (kind IN ('sequence', 'stack', 'switch', 'media', 'card', 'code', '3d', 'gen', 'op')),
    layer           INTEGER NOT NULL DEFAULT 0,
    option_key      TEXT,          -- set when parent is kind='switch' (e.g. 'v1', 'v2', 'teaser', 'warm')
    active_option   TEXT,          -- set when this node is kind='switch' (default selected option_key)
    asset_id        TEXT REFERENCES assets(id) ON DELETE RESTRICT,
    in_num          INTEGER,
    in_den          INTEGER,
    out_num         INTEGER,
    out_den         INTEGER,
    duration_num    INTEGER,
    duration_den    INTEGER,
    rate_num        INTEGER NOT NULL DEFAULT 1,
    rate_den        INTEGER NOT NULL DEFAULT 1,
    op_name         TEXT,          -- for kind='op' (e.g. 'audio.fade', 'audio.gain', 'color.lut', 'video.transform')
    params          TEXT NOT NULL DEFAULT '{}',
    meta            TEXT NOT NULL DEFAULT '{}',
    CHECK (in_den IS NULL OR in_den > 0),
    CHECK (out_den IS NULL OR out_den > 0),
    CHECK (duration_den IS NULL OR duration_den > 0),
    CHECK (duration_num IS NULL OR duration_num >= 0),
    CHECK (rate_num > 0 AND rate_den > 0),
    CHECK (parent_id IS NULL OR overlay_id IS NULL)
);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id, ord);
CREATE INDEX IF NOT EXISTS idx_nodes_overlay ON nodes(overlay_id, ord);
CREATE INDEX IF NOT EXISTS idx_nodes_switch ON nodes(kind) WHERE kind = 'switch';
CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_switch_option ON nodes(parent_id, option_key) WHERE parent_id IS NOT NULL AND option_key IS NOT NULL;

-- 6. Constraint-anchored overlays (B-roll, graphics, shaders, 3D, music beds, SFX, J/L-cuts)
--    Anchors target ANY node in the tree (start_ref_node_id / end_ref_node_id) or an indexed event inside it.
CREATE TABLE IF NOT EXISTS overlays (
    id                      TEXT PRIMARY KEY,
    layer                   INTEGER NOT NULL DEFAULT 10,
    -- Start anchor
    start_ref_node_id       TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    start_event_id          TEXT REFERENCES events(id) ON DELETE SET NULL,
    start_edge              TEXT NOT NULL DEFAULT 'start' CHECK (start_edge IN ('start', 'end')),
    start_offset_num        INTEGER NOT NULL DEFAULT 0,
    start_offset_den        INTEGER NOT NULL DEFAULT 1,
    start_fallback_num      INTEGER,
    start_fallback_den      INTEGER,
    -- Duration OR End anchor
    duration_num            INTEGER,
    duration_den            INTEGER,
    end_ref_node_id         TEXT REFERENCES nodes(id) ON DELETE CASCADE,
    end_event_id            TEXT REFERENCES events(id) ON DELETE SET NULL,
    end_edge                TEXT CHECK (end_edge IN ('start', 'end')),
    end_offset_num          INTEGER NOT NULL DEFAULT 0,
    end_offset_den          INTEGER NOT NULL DEFAULT 1,
    meta                    TEXT NOT NULL DEFAULT '{}',
    CHECK (start_offset_den > 0 AND end_offset_den > 0),
    CHECK (start_fallback_den IS NULL OR start_fallback_den > 0),
    CHECK (duration_den IS NULL OR duration_den > 0),
    CHECK (duration_num IS NOT NULL OR end_ref_node_id IS NOT NULL)
);

-- 7. Reproducibility lock table (pins gen / 3d renders by input_hash)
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

-- 8. Revision history snapshots (atomic ~10 KB undo/checkout of the film graph)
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
"""

_REVISIONS_TABLE_SQL = """\
CREATE TABLE IF NOT EXISTS revisions (
    id             TEXT PRIMARY KEY,
    parent_id      TEXT REFERENCES revisions(id) ON DELETE SET NULL,
    created_at     TEXT NOT NULL,
    author         TEXT NOT NULL DEFAULT '',
    message        TEXT NOT NULL,
    snapshot_json  TEXT NOT NULL,
    meta           TEXT NOT NULL DEFAULT '{}'
);"""

_REVISIONS_INDEX_SQL = "CREATE INDEX IF NOT EXISTS idx_revisions_created ON revisions(created_at);"

_REVISION_TABLES: tuple[str, ...] = (
    "film",
    "assets",
    "events",
    "nodes",
    "overlays",
    "locks",
)

_HEAD_REVISION_META_KEY = "__cutfile_head_revision_id"


def sha256_hex(data: Union[bytes, bytearray, memoryview, str]) -> str:
    """Compute lowercase hexadecimal SHA-256 digest of bytes or UTF-8 string."""
    raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)
    return hashlib.sha256(raw).hexdigest()


def _parse_json(raw: Any, fallback: Any) -> Any:
    if isinstance(raw, (dict, list)):
        return raw
    if not isinstance(raw, str) or not raw:
        return fallback
    return json.loads(raw)


def _dump_json_str(obj: Any) -> str:
    if isinstance(obj, str):
        return obj
    return json.dumps({} if obj is None else obj, separators=(",", ":"))


def _canonicalize_json(obj: Any) -> Any:
    if isinstance(obj, dict):
        return {k: _canonicalize_json(obj[k]) for k in sorted(obj.keys())}
    if isinstance(obj, list):
        return [_canonicalize_json(v) for v in obj]
    return obj


def _round_half_away_from_zero(num: int, den: int) -> int:
    """Exact integer half-away-from-zero rounding of num/den (den > 0).

    Matches TypeScript BigInt, Rust i128, and Swift Int64 rounding:
        twice = num * 2
        if twice >= 0: (twice + den) // (2 * den)
        else:         -((-twice + den) // (2 * den))
    """
    twice = num * 2
    if twice >= 0:
        return (twice + den) // (2 * den)
    return -((-twice + den) // (2 * den))


RationalInput = Union[
    "RationalTime",
    Fraction,
    int,
    tuple[int, int],
    list[int],
    Mapping[str, int],
]


class RationalTime:
    """Exact rational time backed by fractions.Fraction.

    Canonical form: integer ratio num / den with den > 0 and gcd(|num|, den) == 1.
    Guarantees zero floating-point drift across frame rates and audio sample rates.
    """

    __slots__ = ("_frac",)

    ZERO: "RationalTime"
    ONE: "RationalTime"

    def __init__(
        self,
        num: Union[int, Fraction, "RationalTime"] = 0,
        den: int = 1,
    ) -> None:
        if isinstance(num, RationalTime):
            if den != 1:
                raise TypeError("Cannot specify denominator when constructing from RationalTime")
            self._frac = num._frac
        elif isinstance(num, Fraction):
            if den != 1:
                raise TypeError("Cannot specify denominator when constructing from Fraction")
            self._frac = num
        else:
            if not isinstance(num, int) or isinstance(num, bool):
                raise TypeError(f"RationalTime numerator must be int, got {type(num).__name__}")
            if not isinstance(den, int) or isinstance(den, bool):
                raise TypeError(f"RationalTime denominator must be int, got {type(den).__name__}")
            if den == 0:
                raise ZeroDivisionError("RationalTime denominator cannot be zero")
            self._frac = Fraction(num, den)

    @property
    def num(self) -> int:
        return self._frac.numerator

    @property
    def den(self) -> int:
        return self._frac.denominator

    @property
    def fraction(self) -> Fraction:
        return self._frac

    @classmethod
    def from_value(cls, value: RationalInput) -> "RationalTime":
        """Coerce RationalTime, Fraction, int, (num, den), [num, den], or {'num': ..., 'den': ...}."""
        if isinstance(value, cls):
            return value
        if isinstance(value, Fraction):
            return cls(value)
        if isinstance(value, int) and not isinstance(value, bool):
            return cls(value, 1)
        if isinstance(value, (tuple, list)) and len(value) == 2:
            return cls(int(value[0]), int(value[1]))
        if isinstance(value, Mapping) and "num" in value and "den" in value:
            return cls(int(value["num"]), int(value["den"]))
        raise TypeError(f"Cannot convert {value!r} to RationalTime")

    @classmethod
    def from_seconds(cls, seconds: float, timescale: int = 48000) -> "RationalTime":
        """Deterministically quantize decimal seconds onto a rational grid (default 48000 Hz)."""
        if timescale <= 0:
            raise ValueError("timescale must be positive")
        # Match JS Math.round(seconds * timescale) (ties toward +infinity)
        ticks = math.floor(seconds * timescale + 0.5)
        return cls(ticks, timescale)

    def add(self, other: RationalInput) -> "RationalTime":
        o = RationalTime.from_value(other)
        return RationalTime(self._frac + o._frac)

    def sub(self, other: RationalInput) -> "RationalTime":
        o = RationalTime.from_value(other)
        return RationalTime(self._frac - o._frac)

    def mul(self, other: RationalInput) -> "RationalTime":
        o = RationalTime.from_value(other)
        return RationalTime(self._frac * o._frac)

    def div(self, other: RationalInput) -> "RationalTime":
        o = RationalTime.from_value(other)
        if o._frac == 0:
            raise ZeroDivisionError("RationalTime division by zero")
        return RationalTime(self._frac / o._frac)

    def max(self, other: RationalInput) -> "RationalTime":
        o = RationalTime.from_value(other)
        return self if self._frac >= o._frac else o

    def min(self, other: RationalInput) -> "RationalTime":
        o = RationalTime.from_value(other)
        return self if self._frac <= o._frac else o

    def to_seconds(self) -> float:
        return self.num / self.den

    def to_samples(self, sr: int) -> int:
        """Exact sample index rounded half-away-from-zero at integer sample rate `sr`."""
        if not isinstance(sr, int) or isinstance(sr, bool) or sr <= 0:
            raise ValueError("sample rate must be a positive integer")
        return _round_half_away_from_zero(self.num * sr, self.den)

    def to_frames(self, fps: RationalInput) -> int:
        """Exact frame index rounded half-away-from-zero at rational `fps`."""
        f = RationalTime.from_value(fps)
        prod = self._frac * f._frac
        return _round_half_away_from_zero(prod.numerator, prod.denominator)

    def to_tuple(self) -> tuple[int, int]:
        return (self.num, self.den)

    def to_list(self) -> list[int]:
        return [self.num, self.den]

    def to_dict(self) -> dict[str, int]:
        return {"num": self.num, "den": self.den}

    def __add__(self, other: RationalInput) -> "RationalTime":
        try:
            return self.add(other)
        except TypeError:
            return NotImplemented

    def __radd__(self, other: RationalInput) -> "RationalTime":
        try:
            return RationalTime.from_value(other).add(self)
        except TypeError:
            return NotImplemented

    def __sub__(self, other: RationalInput) -> "RationalTime":
        try:
            return self.sub(other)
        except TypeError:
            return NotImplemented

    def __rsub__(self, other: RationalInput) -> "RationalTime":
        try:
            return RationalTime.from_value(other).sub(self)
        except TypeError:
            return NotImplemented

    def __mul__(self, other: RationalInput) -> "RationalTime":
        try:
            return self.mul(other)
        except TypeError:
            return NotImplemented

    def __rmul__(self, other: RationalInput) -> "RationalTime":
        try:
            return RationalTime.from_value(other).mul(self)
        except TypeError:
            return NotImplemented

    def __truediv__(self, other: RationalInput) -> "RationalTime":
        try:
            return self.div(other)
        except TypeError:
            return NotImplemented

    def __rtruediv__(self, other: RationalInput) -> "RationalTime":
        try:
            return RationalTime.from_value(other).div(self)
        except TypeError:
            return NotImplemented

    def __neg__(self) -> "RationalTime":
        return RationalTime(-self._frac)

    def __pos__(self) -> "RationalTime":
        return self

    def __abs__(self) -> "RationalTime":
        return RationalTime(abs(self._frac))

    def __eq__(self, other: object) -> bool:
        if isinstance(other, RationalTime):
            return self._frac == other._frac
        if isinstance(other, Fraction):
            return self._frac == other
        return NotImplemented

    def __lt__(self, other: object) -> bool:
        if isinstance(other, RationalTime):
            return self._frac < other._frac
        if isinstance(other, Fraction):
            return self._frac < other
        return NotImplemented

    def __le__(self, other: object) -> bool:
        if isinstance(other, RationalTime):
            return self._frac <= other._frac
        if isinstance(other, Fraction):
            return self._frac <= other
        return NotImplemented

    def __gt__(self, other: object) -> bool:
        if isinstance(other, RationalTime):
            return self._frac > other._frac
        if isinstance(other, Fraction):
            return self._frac > other
        return NotImplemented

    def __ge__(self, other: object) -> bool:
        if isinstance(other, RationalTime):
            return self._frac >= other._frac
        if isinstance(other, Fraction):
            return self._frac >= other
        return NotImplemented

    def __hash__(self) -> int:
        return hash(self._frac)

    def __float__(self) -> float:
        return self.to_seconds()

    def __str__(self) -> str:
        return f"{self.num}/{self.den}"

    def __repr__(self) -> str:
        return f"RationalTime({self.num}, {self.den})"


RationalTime.ZERO = RationalTime(0, 1)
RationalTime.ONE = RationalTime(1, 1)


@dataclass
class FilmConfig:
    id: str
    root_node_id: str = "root"
    width: int = 1920
    height: int = 1080
    fps: RationalTime = field(default_factory=lambda: RationalTime(24000, 1001))
    color_space: str = "rec709"
    sample_rate: int = 48000
    channels: int = 2
    target_lufs: float = -14.0
    meta: dict[str, Any] = field(default_factory=dict)
    schema_version: str = CUTFILE_SCHEMA_VERSION

    def __post_init__(self) -> None:
        self.fps = RationalTime.from_value(self.fps)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "schema_version": self.schema_version,
            "root_node_id": self.root_node_id,
            "width": self.width,
            "height": self.height,
            "fps": self.fps.to_dict(),
            "color_space": self.color_space,
            "sample_rate": self.sample_rate,
            "channels": self.channels,
            "target_lufs": self.target_lufs,
            "meta": self.meta,
        }


@dataclass
class Blob:
    sha256: str
    mime: str
    byte_length: int
    data: bytes
    created_at: str = ""


@dataclass
class Asset:
    id: str
    kind: str
    uri: Optional[str] = None
    proxy_uri: Optional[str] = None
    blob_sha256: Optional[str] = None
    sha256: Optional[str] = None
    engine: Optional[str] = None
    width: Optional[int] = None
    height: Optional[int] = None
    fps: Optional[RationalTime] = None
    sample_rate: Optional[int] = None
    channels: Optional[int] = None
    color_space: Optional[str] = None
    duration: Optional[RationalTime] = None
    start_tc: Optional[str] = None
    meta: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.kind not in VALID_ASSET_KINDS:
            raise ValueError(f"Invalid asset kind '{self.kind}'")
        if self.fps is not None:
            self.fps = RationalTime.from_value(self.fps)
        if self.duration is not None:
            self.duration = RationalTime.from_value(self.duration)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "uri": self.uri,
            "proxy_uri": self.proxy_uri,
            "blob_sha256": self.blob_sha256,
            "sha256": self.sha256,
            "engine": self.engine,
            "width": self.width,
            "height": self.height,
            "fps": self.fps.to_dict() if self.fps is not None else None,
            "sample_rate": self.sample_rate,
            "channels": self.channels,
            "color_space": self.color_space,
            "duration": self.duration.to_dict() if self.duration is not None else None,
            "start_tc": self.start_tc,
            "meta": self.meta,
        }


@dataclass
class EventInterval:
    id: str
    asset_id: str
    kind: str
    label: str
    in_time: RationalTime
    out_time: RationalTime
    meta: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.in_time = RationalTime.from_value(self.in_time)
        self.out_time = RationalTime.from_value(self.out_time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "asset_id": self.asset_id,
            "kind": self.kind,
            "label": self.label,
            "in": self.in_time.to_dict(),
            "out": self.out_time.to_dict(),
            "meta": self.meta,
        }


@dataclass
class NodeSpec:
    id: str
    kind: str
    parent_id: Optional[str] = None
    overlay_id: Optional[str] = None
    ord: Optional[int] = None
    layer: int = 0
    option_key: Optional[str] = None
    active_option: Optional[str] = None
    asset_id: Optional[str] = None
    in_time: Optional[RationalTime] = None
    out_time: Optional[RationalTime] = None
    duration: Optional[RationalTime] = None
    rate: RationalTime = field(default_factory=lambda: RationalTime.ONE)
    op_name: Optional[str] = None
    params: dict[str, Any] = field(default_factory=dict)
    children: list["NodeSpec"] = field(default_factory=list)
    meta: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.kind not in VALID_NODE_KINDS:
            raise ValueError(f"Invalid node kind '{self.kind}'")
        if self.parent_id is not None and self.overlay_id is not None:
            raise ValueError(f"Node '{self.id}' cannot set both parent_id and overlay_id")
        if self.in_time is not None:
            self.in_time = RationalTime.from_value(self.in_time)
        if self.out_time is not None:
            self.out_time = RationalTime.from_value(self.out_time)
        if self.duration is not None:
            self.duration = RationalTime.from_value(self.duration)
            if self.duration.num < 0:
                raise ValueError(f"Node '{self.id}' duration must be non-negative")
        self.rate = RationalTime.from_value(self.rate)
        if self.rate.num <= 0:
            raise ValueError(f"Node '{self.id}' rate must be positive")
        self.children = [_coerce_node(c) for c in self.children]


@dataclass
class OverlaySpec:
    id: str
    start_ref_node_id: str
    nodes: list[NodeSpec] = field(default_factory=list)
    layer: int = 10
    start_event_id: Optional[str] = None
    start_edge: str = "start"
    start_offset: RationalTime = field(default_factory=lambda: RationalTime.ZERO)
    start_fallback_offset: Optional[RationalTime] = None
    duration: Optional[RationalTime] = None
    end_ref_node_id: Optional[str] = None
    end_event_id: Optional[str] = None
    end_edge: Optional[str] = None
    end_offset: RationalTime = field(default_factory=lambda: RationalTime.ZERO)
    meta: dict[str, Any] = field(default_factory=dict)
    node: InitVar[Optional[Union[NodeSpec, Mapping[str, Any]]]] = None

    def __post_init__(self, node: Optional[Union[NodeSpec, Mapping[str, Any]]]) -> None:
        if node is not None:
            if self.nodes:
                raise ValueError(f"Overlay '{self.id}': specify either 'node' or 'nodes', not both")
            self.nodes = [_coerce_node(node)]
        else:
            self.nodes = [_coerce_node(n) for n in self.nodes]
        self.start_offset = RationalTime.from_value(self.start_offset)
        if self.start_fallback_offset is not None:
            self.start_fallback_offset = RationalTime.from_value(self.start_fallback_offset)
        if self.duration is not None:
            self.duration = RationalTime.from_value(self.duration)
        self.end_offset = RationalTime.from_value(self.end_offset)


@dataclass
class LockEntry:
    node_id: str
    input_hash: str
    sha256: str
    blob_sha256: Optional[str] = None
    cached_uri: Optional[str] = None
    locked_at: str = ""
    meta: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "node_id": self.node_id,
            "input_hash": self.input_hash,
            "blob_sha256": self.blob_sha256,
            "cached_uri": self.cached_uri,
            "sha256": self.sha256,
            "locked_at": self.locked_at,
            "meta": self.meta,
        }


def _coerce_node(spec: Union[NodeSpec, Mapping[str, Any]]) -> NodeSpec:
    if isinstance(spec, NodeSpec):
        return spec
    if isinstance(spec, Mapping):
        raw_in = spec.get("in_time", spec.get("in"))
        raw_out = spec.get("out_time", spec.get("out"))
        raw_dur = spec.get("duration")
        raw_children = spec.get("children", spec.get("inputs")) or []
        return NodeSpec(
            id=str(spec["id"]),
            kind=str(spec["kind"]),
            parent_id=spec.get("parent_id"),
            overlay_id=spec.get("overlay_id"),
            ord=int(spec["ord"]) if spec.get("ord") is not None else None,
            layer=int(spec.get("layer", 0)),
            option_key=spec.get("option_key"),
            active_option=spec.get("active_option"),
            asset_id=spec.get("asset_id"),
            in_time=RationalTime.from_value(raw_in) if raw_in is not None else None,
            out_time=RationalTime.from_value(raw_out) if raw_out is not None else None,
            duration=RationalTime.from_value(raw_dur) if raw_dur is not None else None,
            rate=RationalTime.from_value(spec.get("rate", RationalTime.ONE)),
            op_name=spec.get("op_name"),
            params=dict(spec.get("params") or {}),
            children=[_coerce_node(c) for c in raw_children],
            meta=dict(spec.get("meta") or {}),
        )
    raise TypeError(f"Expected NodeSpec or dict, got {type(spec).__name__}")


def _row_to_node_spec(row: sqlite3.Row) -> NodeSpec:
    return NodeSpec(
        id=str(row["id"]),
        kind=str(row["kind"]),
        parent_id=row["parent_id"],
        overlay_id=row["overlay_id"],
        ord=int(row["ord"]),
        layer=int(row["layer"]),
        option_key=row["option_key"],
        active_option=row["active_option"],
        asset_id=row["asset_id"],
        in_time=(
            RationalTime(int(row["in_num"]), int(row["in_den"]))
            if row["in_num"] is not None and row["in_den"] is not None
            else None
        ),
        out_time=(
            RationalTime(int(row["out_num"]), int(row["out_den"]))
            if row["out_num"] is not None and row["out_den"] is not None
            else None
        ),
        duration=(
            RationalTime(int(row["duration_num"]), int(row["duration_den"]))
            if row["duration_num"] is not None and row["duration_den"] is not None
            else None
        ),
        rate=RationalTime(
            int(row["rate_num"]) if row["rate_num"] is not None else 1,
            int(row["rate_den"]) if row["rate_den"] is not None else 1,
        ),
        op_name=row["op_name"],
        params=_parse_json(row["params"], {}),
        children=[],
        meta=_parse_json(row["meta"], {}),
    )


class Cutfile:
    """Native Python SQLite wrapper for reading, creating, querying, and mutating Cutfile (.cut) files."""

    def __init__(self, conn: sqlite3.Connection, path: str, read_only: bool = False) -> None:
        self.conn = conn
        self.path = path
        self.read_only = read_only
        self._savepoint_seq = 0

    @classmethod
    def create(
        cls,
        path: Union[str, Path],
        film_id: Union[str, FilmConfig, Mapping[str, Any]] = "film",
        root_node_id: str = "root",
        *,
        root_kind: str = "sequence",
        width: int = 1920,
        height: int = 1080,
        fps: RationalInput = (24000, 1001),
        color_space: str = "rec709",
        sample_rate: int = 48000,
        channels: int = 2,
        target_lufs: float = -14.0,
        meta: Optional[Mapping[str, Any]] = None,
        schema_version: str = CUTFILE_SCHEMA_VERSION,
        overwrite: bool = False,
        create_root_node: bool = True,
    ) -> "Cutfile":
        """Create a new .cut file (or ':memory:') initialized with the Cutfile schema."""
        path_str = str(path)
        if path_str != ":memory:":
            p = Path(path_str)
            if p.exists():
                if overwrite:
                    p.unlink()
                else:
                    raise FileExistsError(
                        f"Cutfile file already exists: '{path_str}' (pass overwrite=True to replace)"
                    )
            p.parent.mkdir(parents=True, exist_ok=True)

        if isinstance(film_id, FilmConfig):
            cfg = film_id
        elif isinstance(film_id, Mapping):
            cfg = FilmConfig(
                id=str(film_id["id"]),
                root_node_id=str(film_id.get("root_node_id", root_node_id)),
                width=int(film_id.get("width", width)),
                height=int(film_id.get("height", height)),
                fps=RationalTime.from_value(film_id.get("fps", fps)),
                color_space=str(film_id.get("color_space", color_space)),
                sample_rate=int(film_id.get("sample_rate", sample_rate)),
                channels=int(film_id.get("channels", channels)),
                target_lufs=float(film_id.get("target_lufs", target_lufs)),
                meta=dict(film_id.get("meta") or {}),
                schema_version=str(film_id.get("schema_version", schema_version)),
            )
        else:
            cfg = FilmConfig(
                id=str(film_id),
                root_node_id=root_node_id,
                width=width,
                height=height,
                fps=RationalTime.from_value(fps),
                color_space=color_space,
                sample_rate=sample_rate,
                channels=channels,
                target_lufs=target_lufs,
                meta=dict(meta or {}),
                schema_version=schema_version,
            )

        if create_root_node and root_kind not in VALID_NODE_KINDS:
            raise ValueError(f"Invalid root_kind '{root_kind}'")

        conn = sqlite3.connect(path_str, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.executescript(SCHEMA_SQL)
            conn.execute("PRAGMA foreign_keys = ON;")
            conn.execute(f"PRAGMA application_id = {CUTFILE_APP_ID};")
            conn.execute(f"PRAGMA user_version = {CUTFILE_USER_VERSION};")
            conn.execute(
                """
                INSERT INTO film (
                    id, schema_version, root_node_id,
                    width, height, fps_num, fps_den, color_space,
                    sample_rate, channels, target_lufs, meta
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    cfg.id,
                    cfg.schema_version,
                    cfg.root_node_id,
                    cfg.width,
                    cfg.height,
                    cfg.fps.num,
                    cfg.fps.den,
                    cfg.color_space,
                    cfg.sample_rate,
                    cfg.channels,
                    cfg.target_lufs,
                    _dump_json_str(cfg.meta),
                ),
            )
            if create_root_node:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO nodes (id, parent_id, overlay_id, ord, kind, layer, params, meta)
                    VALUES (?, NULL, NULL, 0, ?, 0, '{}', '{}')
                    """,
                    (cfg.root_node_id, root_kind),
                )
        except Exception:
            conn.close()
            raise

        return cls(conn, path_str, read_only=False)

    @classmethod
    def open(cls, path: Union[str, Path], read_only: bool = False) -> "Cutfile":
        """Open an existing Cutfile .cut file and validate its CUT1 application_id and user_version = 1."""
        path_str = str(path)
        if path_str != ":memory:":
            p = Path(path_str)
            if not p.exists():
                raise FileNotFoundError(f"Cutfile file not found: '{path_str}'")
            if read_only:
                uri = f"{p.resolve().as_uri()}?mode=ro"
                conn = sqlite3.connect(uri, uri=True, isolation_level=None)
            else:
                conn = sqlite3.connect(path_str, isolation_level=None)
        else:
            conn = sqlite3.connect(path_str, isolation_level=None)

        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys = ON;")
            app_row = conn.execute("PRAGMA application_id").fetchone()
            ver_row = conn.execute("PRAGMA user_version").fetchone()

            app_id = int(app_row[0]) if app_row is not None else 0
            user_version = int(ver_row[0]) if ver_row is not None else 0

            if app_id != CUTFILE_APP_ID:
                raise ValueError(
                    f"Invalid Cutfile file '{path_str}': expected application_id "
                    f"0x{CUTFILE_APP_ID:08x} ('CUT1'), got 0x{app_id & 0xFFFFFFFF:08x}"
                )
            if user_version != CUTFILE_USER_VERSION:
                raise ValueError(
                    f"Unsupported Cutfile user_version {user_version} in '{path_str}' "
                    f"(expected {CUTFILE_USER_VERSION})"
                )
            if not read_only:
                conn.execute(_REVISIONS_TABLE_SQL)
                conn.execute(_REVISIONS_INDEX_SQL)
        except Exception:
            conn.close()
            raise

        return cls(conn, path_str, read_only=read_only)

    def close(self) -> None:
        self.conn.close()

    def __enter__(self) -> "Cutfile":
        return self

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        self.close()

    @contextmanager
    def transaction(self) -> Iterator[None]:
        """Run a group of mutations atomically (supports nesting via SAVEPOINT)."""
        self._savepoint_seq += 1
        sp = f"cut_sp_{self._savepoint_seq}"
        self.conn.execute(f"SAVEPOINT {sp}")
        try:
            yield
        except Exception:
            self.conn.execute(f"ROLLBACK TO SAVEPOINT {sp}")
            self.conn.execute(f"RELEASE SAVEPOINT {sp}")
            raise
        else:
            self.conn.execute(f"RELEASE SAVEPOINT {sp}")

    def get_film(self) -> FilmConfig:
        row = self.conn.execute("SELECT * FROM film LIMIT 1").fetchone()
        if row is None:
            raise ValueError("Cutfile file contains no film row")
        meta = _parse_json(row["meta"], {})
        if isinstance(meta, dict):
            meta = dict(meta)
            meta.pop(_HEAD_REVISION_META_KEY, None)
        return FilmConfig(
            id=str(row["id"]),
            schema_version=str(row["schema_version"]),
            root_node_id=str(row["root_node_id"]),
            width=int(row["width"]),
            height=int(row["height"]),
            fps=RationalTime(int(row["fps_num"]), int(row["fps_den"])),
            color_space=str(row["color_space"]),
            sample_rate=int(row["sample_rate"]),
            channels=int(row["channels"]),
            target_lufs=float(row["target_lufs"]),
            meta=meta,
        )

    def set_root_node_id(self, root_node_id: str) -> None:
        """Update film.root_node_id to point to an existing node."""
        exists = self.conn.execute("SELECT 1 FROM nodes WHERE id = ?", (root_node_id,)).fetchone()
        if exists is None:
            raise ValueError(f"Root node '{root_node_id}' does not exist in nodes table")
        self.conn.execute("UPDATE film SET root_node_id = ?", (root_node_id,))

    # ------------------------------------------------------------------
    # Blobs
    # ------------------------------------------------------------------

    def put_blob(self, data: Union[bytes, bytearray, memoryview, str], mime: str) -> str:
        raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)
        digest = sha256_hex(raw)
        self.conn.execute(
            "INSERT OR IGNORE INTO blobs (sha256, mime, byte_length, data) VALUES (?, ?, ?, ?)",
            (digest, mime, len(raw), sqlite3.Binary(raw)),
        )
        return digest

    def get_blob(self, sha256: str) -> Optional[Blob]:
        row = self.conn.execute(
            "SELECT sha256, mime, byte_length, data, created_at FROM blobs WHERE sha256 = ?",
            (sha256,),
        ).fetchone()
        if row is None:
            return None
        return Blob(
            sha256=str(row["sha256"]),
            mime=str(row["mime"]),
            byte_length=int(row["byte_length"]),
            data=bytes(row["data"]),
            created_at=str(row["created_at"]),
        )

    # ------------------------------------------------------------------
    # Assets & Blender Recipes
    # ------------------------------------------------------------------

    def put_asset(
        self,
        asset: Union[Asset, Mapping[str, Any], str],
        kind: Optional[str] = None,
        *,
        uri: Optional[str] = None,
        proxy_uri: Optional[str] = None,
        blob_sha256: Optional[str] = None,
        sha256: Optional[str] = None,
        engine: Optional[str] = None,
        width: Optional[int] = None,
        height: Optional[int] = None,
        fps: Optional[RationalInput] = None,
        sample_rate: Optional[int] = None,
        channels: Optional[int] = None,
        color_space: Optional[str] = None,
        duration: Optional[RationalInput] = None,
        start_tc: Optional[str] = None,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        if isinstance(asset, Asset):
            a = asset
        elif isinstance(asset, Mapping):
            a = Asset(
                id=str(asset["id"]),
                kind=str(asset["kind"]),
                uri=asset.get("uri"),
                proxy_uri=asset.get("proxy_uri"),
                blob_sha256=asset.get("blob_sha256"),
                sha256=asset.get("sha256"),
                engine=asset.get("engine"),
                width=asset.get("width"),
                height=asset.get("height"),
                fps=RationalTime.from_value(asset["fps"]) if asset.get("fps") is not None else None,
                sample_rate=asset.get("sample_rate"),
                channels=asset.get("channels"),
                color_space=asset.get("color_space"),
                duration=RationalTime.from_value(asset["duration"]) if asset.get("duration") is not None else None,
                start_tc=asset.get("start_tc"),
                meta=dict(asset.get("meta") or {}),
            )
        else:
            if kind is None:
                raise ValueError("kind is required when passing asset id as string")
            a = Asset(
                id=str(asset),
                kind=kind,
                uri=uri,
                proxy_uri=proxy_uri,
                blob_sha256=blob_sha256,
                sha256=sha256,
                engine=engine,
                width=width,
                height=height,
                fps=RationalTime.from_value(fps) if fps is not None else None,
                sample_rate=sample_rate,
                channels=channels,
                color_space=color_space,
                duration=RationalTime.from_value(duration) if duration is not None else None,
                start_tc=start_tc,
                meta=dict(meta or {}),
            )

        self.conn.execute(
            """
            INSERT INTO assets (
                id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
                width, height, fps_num, fps_den, sample_rate, channels,
                color_space, duration_num, duration_den, start_tc, meta
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind,
                uri = excluded.uri,
                proxy_uri = excluded.proxy_uri,
                blob_sha256 = excluded.blob_sha256,
                sha256 = excluded.sha256,
                engine = excluded.engine,
                width = excluded.width,
                height = excluded.height,
                fps_num = excluded.fps_num,
                fps_den = excluded.fps_den,
                sample_rate = excluded.sample_rate,
                channels = excluded.channels,
                color_space = excluded.color_space,
                duration_num = excluded.duration_num,
                duration_den = excluded.duration_den,
                start_tc = excluded.start_tc,
                meta = excluded.meta
            """,
            (
                a.id,
                a.kind,
                a.uri,
                a.proxy_uri,
                a.blob_sha256,
                a.sha256,
                a.engine,
                a.width,
                a.height,
                a.fps.num if a.fps is not None else None,
                a.fps.den if a.fps is not None else None,
                a.sample_rate,
                a.channels,
                a.color_space,
                a.duration.num if a.duration is not None else None,
                a.duration.den if a.duration is not None else None,
                a.start_tc,
                _dump_json_str(a.meta),
            ),
        )

    def get_asset(self, asset_id: str) -> Optional[Asset]:
        row = self.conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        if row is None:
            return None
        return Asset(
            id=str(row["id"]),
            kind=str(row["kind"]),
            uri=row["uri"],
            proxy_uri=row["proxy_uri"],
            blob_sha256=row["blob_sha256"],
            sha256=row["sha256"],
            engine=row["engine"],
            width=int(row["width"]) if row["width"] is not None else None,
            height=int(row["height"]) if row["height"] is not None else None,
            fps=(
                RationalTime(int(row["fps_num"]), int(row["fps_den"]))
                if row["fps_num"] is not None and row["fps_den"] is not None
                else None
            ),
            sample_rate=int(row["sample_rate"]) if row["sample_rate"] is not None else None,
            channels=int(row["channels"]) if row["channels"] is not None else None,
            color_space=row["color_space"],
            duration=(
                RationalTime(int(row["duration_num"]), int(row["duration_den"]))
                if row["duration_num"] is not None and row["duration_den"] is not None
                else None
            ),
            start_tc=row["start_tc"],
            meta=_parse_json(row["meta"], {}),
        )

    def embed_blender_recipe(
        self,
        asset_id: str,
        *,
        script: Optional[str] = None,
        script_path: Optional[Union[str, Path]] = None,
        name: Optional[str] = None,
        blend_uri: Optional[str] = None,
        blender_version: Optional[str] = None,
        render_engine: Optional[str] = None,
        samples: Optional[int] = None,
        transparent: bool = False,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> str:
        """Embed a reproducible Blender `bpy` Python recipe inside `.cut` `blobs` and register
        it as a `kind='3d', engine='blender'` asset. Rendered video always stays external."""
        if not asset_id or not asset_id.strip():
            raise ValueError("embed_blender_recipe requires a non-empty asset_id")
        if script is None:
            if script_path is None:
                raise ValueError("embed_blender_recipe requires either script or script_path")
            script = Path(script_path).read_text(encoding="utf-8")
        if not script.strip():
            raise ValueError(f"embed_blender_recipe('{asset_id}') received an empty Python script")

        recipe_name = name or (Path(script_path).stem if script_path is not None else asset_id)
        blob_sha = self.put_blob(script.encode("utf-8"), "text/x-python; charset=utf-8")
        asset_meta: dict[str, Any] = dict(meta or {})
        asset_meta.update(
            {
                "name": recipe_name,
                "format": "bpy",
                "transparent": bool(transparent),
            }
        )
        if blender_version is not None:
            asset_meta["blender_version"] = blender_version
        if render_engine is not None:
            asset_meta["render_engine"] = render_engine
        if samples is not None:
            asset_meta["samples"] = int(samples)

        self.put_asset(
            asset_id,
            "3d",
            uri=blend_uri,
            blob_sha256=blob_sha,
            sha256=blob_sha,
            engine="blender",
            meta=asset_meta,
        )
        return blob_sha

    def extract_blender_recipe(self, asset_id: str) -> dict[str, Any]:
        """Extract an embedded Blender `bpy` Python recipe and metadata from a `.cut` asset."""
        asset = self.get_asset(asset_id)
        if asset is None:
            raise KeyError(f"Blender recipe asset '{asset_id}' not found")
        if asset.kind != "3d" or (asset.engine and asset.engine not in ("blender", "blender_py")):
            raise ValueError(
                f"Asset '{asset_id}' is kind='{asset.kind}' engine='{asset.engine}', expected kind='3d' engine='blender'"
            )
        if not asset.blob_sha256:
            raise ValueError(f"Blender asset '{asset_id}' has no embedded recipe script blob")
        blob = self.get_blob(asset.blob_sha256)
        if blob is None:
            raise ValueError(f"Blob '{asset.blob_sha256}' for Blender asset '{asset_id}' is missing")
        script = blob.data.decode("utf-8")
        meta = asset.meta or {}
        return {
            "asset": asset,
            "script": script,
            "name": meta.get("name") or asset.id,
            "blend_uri": asset.uri if (asset.uri and asset.uri.lower().endswith(".blend")) else None,
            "blender_version": meta.get("blender_version"),
            "render_engine": meta.get("render_engine"),
            "samples": meta.get("samples"),
            "transparent": bool(meta.get("transparent", False)),
        }

    # ------------------------------------------------------------------
    # Events
    # ------------------------------------------------------------------

    def put_event(
        self,
        event: Union[EventInterval, Mapping[str, Any], str],
        asset_id: Optional[str] = None,
        kind: Optional[str] = None,
        label: Optional[str] = None,
        in_time: Optional[RationalInput] = None,
        out_time: Optional[RationalInput] = None,
        *,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        if isinstance(event, EventInterval):
            ev = event
        elif isinstance(event, Mapping):
            raw_in = event.get("in_time", event.get("in"))
            raw_out = event.get("out_time", event.get("out"))
            if raw_in is None or raw_out is None:
                raise ValueError("Event dict requires 'in'/'out' (or 'in_time'/'out_time')")
            ev = EventInterval(
                id=str(event["id"]),
                asset_id=str(event["asset_id"]),
                kind=str(event["kind"]),
                label=str(event["label"]),
                in_time=RationalTime.from_value(raw_in),
                out_time=RationalTime.from_value(raw_out),
                meta=dict(event.get("meta") or {}),
            )
        else:
            if asset_id is None or kind is None or label is None or in_time is None or out_time is None:
                raise ValueError("asset_id, kind, label, in_time, and out_time are required")
            ev = EventInterval(
                id=str(event),
                asset_id=asset_id,
                kind=kind,
                label=label,
                in_time=RationalTime.from_value(in_time),
                out_time=RationalTime.from_value(out_time),
                meta=dict(meta or {}),
            )

        self.conn.execute(
            """
            INSERT INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                asset_id = excluded.asset_id,
                kind = excluded.kind,
                label = excluded.label,
                in_num = excluded.in_num,
                in_den = excluded.in_den,
                out_num = excluded.out_num,
                out_den = excluded.out_den,
                meta = excluded.meta
            """,
            (
                ev.id,
                ev.asset_id,
                ev.kind,
                ev.label,
                ev.in_time.num,
                ev.in_time.den,
                ev.out_time.num,
                ev.out_time.den,
                _dump_json_str(ev.meta),
            ),
        )

    def _row_to_event(self, row: sqlite3.Row) -> EventInterval:
        return EventInterval(
            id=str(row["id"]),
            asset_id=str(row["asset_id"]),
            kind=str(row["kind"]),
            label=str(row["label"]),
            in_time=RationalTime(int(row["in_num"]), int(row["in_den"])),
            out_time=RationalTime(int(row["out_num"]), int(row["out_den"])),
            meta=_parse_json(row["meta"], {}),
        )

    def get_event(self, event_id: str) -> Optional[EventInterval]:
        row = self.conn.execute("SELECT * FROM events WHERE id = ?", (event_id,)).fetchone()
        if row is None:
            return None
        return self._row_to_event(row)

    def find_events(
        self,
        *,
        asset_id: Optional[str] = None,
        kind: Optional[str] = None,
        label: Optional[str] = None,
        label_contains: Optional[str] = None,
        start_time: Optional[RationalInput] = None,
        end_time: Optional[RationalInput] = None,
        limit: Optional[int] = None,
    ) -> list[EventInterval]:
        """Query indexed events by asset, kind, label, and/or exact rational time range."""
        clauses: list[str] = []
        params: list[Any] = []
        if asset_id is not None:
            clauses.append("asset_id = ?")
            params.append(asset_id)
        if kind is not None:
            clauses.append("kind = ?")
            params.append(kind)
        if label is not None:
            clauses.append("label = ?")
            params.append(label)
        if label_contains is not None:
            clauses.append("LOWER(label) LIKE LOWER(?)")
            params.append(f"%{label_contains}%")

        sql = "SELECT * FROM events"
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)

        rows = self.conn.execute(sql, params).fetchall()
        events = [self._row_to_event(r) for r in rows]

        if start_time is not None:
            t_start = RationalTime.from_value(start_time)
            events = [ev for ev in events if ev.out_time >= t_start]
        if end_time is not None:
            t_end = RationalTime.from_value(end_time)
            events = [ev for ev in events if ev.in_time <= t_end]

        events.sort(key=lambda ev: (ev.in_time, ev.out_time, ev.id))
        if limit is not None:
            events = events[:limit]
        return events

    # ------------------------------------------------------------------
    # Unified Recursive Tree: Sequence + Stack + Switch + Leaves
    # ------------------------------------------------------------------

    def _next_child_ord(self, parent_id: Optional[str], overlay_id: Optional[str], node_id: str) -> int:
        existing = self.conn.execute(
            "SELECT ord, parent_id, overlay_id FROM nodes WHERE id = ?",
            (node_id,),
        ).fetchone()
        if (
            existing is not None
            and existing["parent_id"] == parent_id
            and existing["overlay_id"] == overlay_id
        ):
            return int(existing["ord"])
        if parent_id is not None:
            row = self.conn.execute(
                "SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM nodes WHERE parent_id = ?",
                (parent_id,),
            ).fetchone()
            return int(row["next_ord"])
        if overlay_id is not None:
            row = self.conn.execute(
                "SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM nodes WHERE overlay_id = ?",
                (overlay_id,),
            ).fetchone()
            return int(row["next_ord"])
        return 0

    def _upsert_node_recursive(
        self,
        node: NodeSpec,
        *,
        parent_id: Optional[str] = None,
        overlay_id: Optional[str] = None,
        ord: Optional[int] = None,
    ) -> str:
        eff_parent_id = parent_id if parent_id is not None else node.parent_id
        eff_overlay_id = overlay_id if overlay_id is not None else node.overlay_id
        if eff_parent_id is not None and eff_overlay_id is not None:
            raise ValueError(f"Node '{node.id}' cannot have both parent_id and overlay_id")

        if ord is not None:
            eff_ord = int(ord)
        elif node.ord is not None:
            eff_ord = int(node.ord)
        else:
            eff_ord = self._next_child_ord(eff_parent_id, eff_overlay_id, node.id)

        self.conn.execute(
            """
            INSERT INTO nodes (
                id, parent_id, overlay_id, ord, kind, layer,
                option_key, active_option, asset_id,
                in_num, in_den, out_num, out_den,
                duration_num, duration_den,
                rate_num, rate_den, op_name, params, meta
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                parent_id = excluded.parent_id,
                overlay_id = excluded.overlay_id,
                ord = excluded.ord,
                kind = excluded.kind,
                layer = excluded.layer,
                option_key = excluded.option_key,
                active_option = excluded.active_option,
                asset_id = excluded.asset_id,
                in_num = excluded.in_num,
                in_den = excluded.in_den,
                out_num = excluded.out_num,
                out_den = excluded.out_den,
                duration_num = excluded.duration_num,
                duration_den = excluded.duration_den,
                rate_num = excluded.rate_num,
                rate_den = excluded.rate_den,
                op_name = excluded.op_name,
                params = excluded.params,
                meta = excluded.meta
            """,
            (
                node.id,
                eff_parent_id,
                eff_overlay_id,
                eff_ord,
                node.kind,
                node.layer,
                node.option_key,
                node.active_option,
                node.asset_id,
                node.in_time.num if node.in_time is not None else None,
                node.in_time.den if node.in_time is not None else None,
                node.out_time.num if node.out_time is not None else None,
                node.out_time.den if node.out_time is not None else None,
                node.duration.num if node.duration is not None else None,
                node.duration.den if node.duration is not None else None,
                node.rate.num,
                node.rate.den,
                node.op_name,
                _dump_json_str(node.params),
                _dump_json_str(node.meta),
            ),
        )

        for idx, child in enumerate(node.children):
            child_ord = child.ord if child.ord is not None else idx
            self._upsert_node_recursive(child, parent_id=node.id, overlay_id=None, ord=child_ord)

        return node.id

    def put_node(
        self,
        node: Union[NodeSpec, Mapping[str, Any]],
        *,
        parent_id: Optional[str] = None,
        overlay_id: Optional[str] = None,
        ord: Optional[int] = None,
    ) -> str:
        """Upsert a node (and any nested children) into the unified node tree."""
        spec = _coerce_node(node)
        with self.transaction():
            return self._upsert_node_recursive(
                spec,
                parent_id=parent_id,
                overlay_id=overlay_id,
                ord=ord,
            )

    def get_node(self, node_id: str, *, include_children: bool = False) -> Optional[NodeSpec]:
        row = self.conn.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
        if row is None:
            return None
        spec = _row_to_node_spec(row)
        if include_children:
            spec.children = self._load_children_recursive(node_id, {node_id})
        return spec

    def _load_children_recursive(self, parent_id: str, visited: set[str]) -> list[NodeSpec]:
        rows = self.conn.execute(
            "SELECT * FROM nodes WHERE parent_id = ? ORDER BY ord ASC, id ASC",
            (parent_id,),
        ).fetchall()
        out: list[NodeSpec] = []
        for r in rows:
            cid = str(r["id"])
            child = _row_to_node_spec(r)
            if cid not in visited:
                visited.add(cid)
                child.children = self._load_children_recursive(cid, visited)
                visited.discard(cid)
            out.append(child)
        return out

    def get_children(self, parent_id: str) -> list[NodeSpec]:
        rows = self.conn.execute(
            "SELECT * FROM nodes WHERE parent_id = ? ORDER BY ord ASC, id ASC",
            (parent_id,),
        ).fetchall()
        return [_row_to_node_spec(r) for r in rows]

    def delete_node(self, node_id: str) -> None:
        self.conn.execute("DELETE FROM nodes WHERE id = ?", (node_id,))

    def put_sequence(
        self,
        node_id: str,
        *,
        parent_id: Optional[str] = None,
        overlay_id: Optional[str] = None,
        ord: Optional[int] = None,
        option_key: Optional[str] = None,
        layer: int = 0,
        meta: Optional[Mapping[str, Any]] = None,
        children: Optional[Sequence[Union[NodeSpec, Mapping[str, Any]]]] = None,
    ) -> str:
        """Create or update a `kind='sequence'` structural node."""
        return self.put_node(
            NodeSpec(
                id=node_id,
                kind="sequence",
                parent_id=parent_id,
                overlay_id=overlay_id,
                ord=ord,
                layer=layer,
                option_key=option_key,
                children=[_coerce_node(c) for c in (children or [])],
                meta=dict(meta or {}),
            )
        )

    def put_stack(
        self,
        node_id: str,
        *,
        parent_id: Optional[str] = None,
        overlay_id: Optional[str] = None,
        ord: Optional[int] = None,
        option_key: Optional[str] = None,
        layer: int = 0,
        duration: Optional[RationalInput] = None,
        meta: Optional[Mapping[str, Any]] = None,
        children: Optional[Sequence[Union[NodeSpec, Mapping[str, Any]]]] = None,
    ) -> str:
        """Create or update a `kind='stack'` structural node."""
        return self.put_node(
            NodeSpec(
                id=node_id,
                kind="stack",
                parent_id=parent_id,
                overlay_id=overlay_id,
                ord=ord,
                layer=layer,
                option_key=option_key,
                duration=RationalTime.from_value(duration) if duration is not None else None,
                children=[_coerce_node(c) for c in (children or [])],
                meta=dict(meta or {}),
            )
        )

    def put_switch(
        self,
        node_id: str,
        active_option: str,
        *,
        parent_id: Optional[str] = None,
        overlay_id: Optional[str] = None,
        ord: Optional[int] = None,
        option_key: Optional[str] = None,
        layer: int = 0,
        meta: Optional[Mapping[str, Any]] = None,
        options: Optional[
            Union[
                Mapping[str, Union[NodeSpec, Mapping[str, Any]]],
                Sequence[Union[NodeSpec, Mapping[str, Any]]],
            ]
        ] = None,
    ) -> str:
        """Create or update a `kind='switch'` option-space knob node and optional option children."""
        coerced_children: list[NodeSpec] = []
        if isinstance(options, Mapping):
            for idx, (opt_key, child_raw) in enumerate(options.items()):
                child = _coerce_node(child_raw)
                child.option_key = str(opt_key)
                if child.ord is None:
                    child.ord = idx
                coerced_children.append(child)
        elif options is not None:
            for idx, child_raw in enumerate(options):
                child = _coerce_node(child_raw)
                if child.ord is None:
                    child.ord = idx
                coerced_children.append(child)

        return self.put_node(
            NodeSpec(
                id=node_id,
                kind="switch",
                parent_id=parent_id,
                overlay_id=overlay_id,
                ord=ord,
                layer=layer,
                option_key=option_key,
                active_option=active_option,
                children=coerced_children,
                meta=dict(meta or {}),
            )
        )

    def put_option(
        self,
        switch_id: str,
        option_key: str,
        node: Union[NodeSpec, Mapping[str, Any]],
        *,
        ord: Optional[int] = None,
        activate: bool = False,
    ) -> str:
        """Attach a competing option child (`option_key`) to an existing `switch` node."""
        sw = self.conn.execute("SELECT kind FROM nodes WHERE id = ?", (switch_id,)).fetchone()
        if sw is None or str(sw["kind"]) != "switch":
            raise ValueError(f"Switch node '{switch_id}' not found")
        spec = _coerce_node(node)
        spec.option_key = option_key
        with self.transaction():
            self._upsert_node_recursive(spec, parent_id=switch_id, overlay_id=None, ord=ord)
            if activate:
                self.conn.execute(
                    "UPDATE nodes SET active_option = ? WHERE id = ?",
                    (option_key, switch_id),
                )
        return spec.id

    def set_active_option(self, switch_id: str, option_key: str) -> None:
        """Atomically switch the active_option on a `kind='switch'` node."""
        sw = self.conn.execute("SELECT kind FROM nodes WHERE id = ?", (switch_id,)).fetchone()
        if sw is None or str(sw["kind"]) != "switch":
            raise ValueError(f"Switch node '{switch_id}' not found")
        child = self.conn.execute(
            "SELECT id FROM nodes WHERE parent_id = ? AND option_key = ?",
            (switch_id, option_key),
        ).fetchone()
        if child is None:
            raise ValueError(f"Option '{option_key}' does not exist on switch '{switch_id}'")
        self.conn.execute(
            "UPDATE nodes SET active_option = ? WHERE id = ?",
            (option_key, switch_id),
        )

    def list_switches(self) -> list[dict[str, Any]]:
        """List all `switch` nodes defined in the file along with their available option_keys."""
        rows = self.conn.execute(
            "SELECT id, active_option, layer, meta FROM nodes WHERE kind = 'switch' ORDER BY id ASC"
        ).fetchall()
        out: list[dict[str, Any]] = []
        for r in rows:
            sw_id = str(r["id"])
            opt_rows = self.conn.execute(
                "SELECT id, option_key, kind FROM nodes WHERE parent_id = ? ORDER BY ord ASC, id ASC",
                (sw_id,),
            ).fetchall()
            out.append(
                {
                    "switch_id": sw_id,
                    "active_option": r["active_option"],
                    "layer": int(r["layer"]),
                    "options": [str(o["option_key"] if o["option_key"] is not None else o["id"]) for o in opt_rows],
                    "meta": _parse_json(r["meta"], {}),
                }
            )
        return out

    # ------------------------------------------------------------------
    # Overlays
    # ------------------------------------------------------------------

    def put_overlay(
        self,
        overlay: Union[OverlaySpec, Mapping[str, Any], str],
        *,
        layer: int = 10,
        start_ref_node_id: Optional[str] = None,
        start_event_id: Optional[str] = None,
        start_edge: str = "start",
        start_offset: RationalInput = (0, 1),
        start_fallback_offset: Optional[RationalInput] = None,
        duration: Optional[RationalInput] = None,
        end_ref_node_id: Optional[str] = None,
        end_event_id: Optional[str] = None,
        end_edge: Optional[str] = None,
        end_offset: RationalInput = (0, 1),
        node: Optional[Union[NodeSpec, Mapping[str, Any]]] = None,
        nodes: Optional[Sequence[Union[NodeSpec, Mapping[str, Any]]]] = None,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        if isinstance(overlay, OverlaySpec):
            ov = overlay
        elif isinstance(overlay, Mapping):
            raw_nodes = overlay.get("nodes")
            raw_single = overlay.get("node")
            if raw_nodes is not None:
                ov_nodes = [_coerce_node(n) for n in raw_nodes]
            elif raw_single is not None:
                ov_nodes = [_coerce_node(raw_single)]
            else:
                ov_nodes = []
            ov = OverlaySpec(
                id=str(overlay["id"]),
                layer=int(overlay.get("layer", 10)),
                start_ref_node_id=str(overlay["start_ref_node_id"]),
                start_event_id=overlay.get("start_event_id"),
                start_edge=str(overlay.get("start_edge", "start")),
                start_offset=RationalTime.from_value(overlay.get("start_offset", RationalTime.ZERO)),
                start_fallback_offset=(
                    RationalTime.from_value(overlay["start_fallback_offset"])
                    if overlay.get("start_fallback_offset") is not None
                    else None
                ),
                duration=(
                    RationalTime.from_value(overlay["duration"])
                    if overlay.get("duration") is not None
                    else None
                ),
                end_ref_node_id=overlay.get("end_ref_node_id"),
                end_event_id=overlay.get("end_event_id"),
                end_edge=overlay.get("end_edge"),
                end_offset=RationalTime.from_value(overlay.get("end_offset", RationalTime.ZERO)),
                nodes=ov_nodes,
                meta=dict(overlay.get("meta") or {}),
            )
        else:
            if start_ref_node_id is None:
                raise ValueError("start_ref_node_id is required")
            if node is not None and nodes is not None:
                raise ValueError("Specify either 'node' or 'nodes', not both")
            if nodes is not None:
                ov_nodes = [_coerce_node(n) for n in nodes]
            elif node is not None:
                ov_nodes = [_coerce_node(node)]
            else:
                raise ValueError("node or nodes is required")
            ov = OverlaySpec(
                id=str(overlay),
                layer=layer,
                start_ref_node_id=start_ref_node_id,
                start_event_id=start_event_id,
                start_edge=start_edge,
                start_offset=RationalTime.from_value(start_offset),
                start_fallback_offset=(
                    RationalTime.from_value(start_fallback_offset)
                    if start_fallback_offset is not None
                    else None
                ),
                duration=RationalTime.from_value(duration) if duration is not None else None,
                end_ref_node_id=end_ref_node_id,
                end_event_id=end_event_id,
                end_edge=end_edge,
                end_offset=RationalTime.from_value(end_offset),
                nodes=ov_nodes,
                meta=dict(meta or {}),
            )

        with self.transaction():
            self.conn.execute(
                """
                INSERT INTO overlays (
                    id, layer,
                    start_ref_node_id, start_event_id, start_edge,
                    start_offset_num, start_offset_den,
                    start_fallback_num, start_fallback_den,
                    duration_num, duration_den,
                    end_ref_node_id, end_event_id, end_edge,
                    end_offset_num, end_offset_den,
                    meta
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    layer = excluded.layer,
                    start_ref_node_id = excluded.start_ref_node_id,
                    start_event_id = excluded.start_event_id,
                    start_edge = excluded.start_edge,
                    start_offset_num = excluded.start_offset_num,
                    start_offset_den = excluded.start_offset_den,
                    start_fallback_num = excluded.start_fallback_num,
                    start_fallback_den = excluded.start_fallback_den,
                    duration_num = excluded.duration_num,
                    duration_den = excluded.duration_den,
                    end_ref_node_id = excluded.end_ref_node_id,
                    end_event_id = excluded.end_event_id,
                    end_edge = excluded.end_edge,
                    end_offset_num = excluded.end_offset_num,
                    end_offset_den = excluded.end_offset_den,
                    meta = excluded.meta
                """,
                (
                    ov.id,
                    ov.layer,
                    ov.start_ref_node_id,
                    ov.start_event_id,
                    ov.start_edge,
                    ov.start_offset.num,
                    ov.start_offset.den,
                    ov.start_fallback_offset.num if ov.start_fallback_offset is not None else None,
                    ov.start_fallback_offset.den if ov.start_fallback_offset is not None else None,
                    ov.duration.num if ov.duration is not None else None,
                    ov.duration.den if ov.duration is not None else None,
                    ov.end_ref_node_id,
                    ov.end_event_id,
                    ov.end_edge,
                    ov.end_offset.num,
                    ov.end_offset.den,
                    _dump_json_str(ov.meta),
                ),
            )
            self.conn.execute("DELETE FROM nodes WHERE overlay_id = ?", (ov.id,))
            for idx, ov_node in enumerate(ov.nodes):
                node_ord = ov_node.ord if ov_node.ord is not None else idx
                self._upsert_node_recursive(ov_node, parent_id=None, overlay_id=ov.id, ord=node_ord)

    def delete_overlay(self, overlay_id: str) -> None:
        self.conn.execute("DELETE FROM overlays WHERE id = ?", (overlay_id,))

    # ------------------------------------------------------------------
    # Locks
    # ------------------------------------------------------------------

    def put_lock(
        self,
        entry: Union[LockEntry, Mapping[str, Any], str],
        input_hash: Optional[str] = None,
        sha256: Optional[str] = None,
        *,
        blob_sha256: Optional[str] = None,
        cached_uri: Optional[str] = None,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        if isinstance(entry, LockEntry):
            lk = entry
        elif isinstance(entry, Mapping):
            lk = LockEntry(
                node_id=str(entry["node_id"]),
                input_hash=str(entry["input_hash"]),
                sha256=str(entry["sha256"]),
                blob_sha256=entry.get("blob_sha256"),
                cached_uri=entry.get("cached_uri"),
                meta=dict(entry.get("meta") or {}),
            )
        else:
            if input_hash is None or sha256 is None:
                raise ValueError("input_hash and sha256 are required")
            lk = LockEntry(
                node_id=str(entry),
                input_hash=input_hash,
                sha256=sha256,
                blob_sha256=blob_sha256,
                cached_uri=cached_uri,
                meta=dict(meta or {}),
            )

        self.conn.execute(
            """
            INSERT INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, meta)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(node_id, input_hash) DO UPDATE SET
                blob_sha256 = excluded.blob_sha256,
                cached_uri = excluded.cached_uri,
                sha256 = excluded.sha256,
                locked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                meta = excluded.meta
            """,
            (
                lk.node_id,
                lk.input_hash,
                lk.blob_sha256,
                lk.cached_uri,
                lk.sha256,
                _dump_json_str(lk.meta),
            ),
        )

    def get_latest_lock(self, node_id: str) -> Optional[LockEntry]:
        row = self.conn.execute(
            "SELECT * FROM locks WHERE node_id = ? ORDER BY locked_at DESC, rowid DESC LIMIT 1",
            (node_id,),
        ).fetchone()
        if row is None:
            return None
        return LockEntry(
            node_id=str(row["node_id"]),
            input_hash=str(row["input_hash"]),
            blob_sha256=row["blob_sha256"],
            cached_uri=row["cached_uri"],
            sha256=str(row["sha256"]),
            locked_at=str(row["locked_at"]),
            meta=_parse_json(row["meta"], {}),
        )

    # ------------------------------------------------------------------
    # Revisions (History & Undo) & Blob Garbage Collection
    # ------------------------------------------------------------------

    def _has_revisions_table(self) -> bool:
        row = self.conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'revisions'"
        ).fetchone()
        return row is not None

    def _read_persisted_head_revision_id(self) -> Optional[str]:
        row = self.conn.execute("SELECT meta FROM film LIMIT 1").fetchone()
        if row is None:
            return None
        meta = _parse_json(row["meta"], {})
        if isinstance(meta, dict):
            raw = meta.get(_HEAD_REVISION_META_KEY)
            if isinstance(raw, str) and raw:
                return raw
        return None

    def _write_head_revision_id(self, rev_id: Optional[str]) -> None:
        row = self.conn.execute("SELECT id, meta FROM film LIMIT 1").fetchone()
        if row is None:
            return
        meta = _parse_json(row["meta"], {})
        if not isinstance(meta, dict):
            meta = {}
        if rev_id is not None:
            meta[_HEAD_REVISION_META_KEY] = rev_id
        else:
            meta.pop(_HEAD_REVISION_META_KEY, None)
        self.conn.execute(
            "UPDATE film SET meta = ? WHERE id = ?",
            (_dump_json_str(meta), str(row["id"])),
        )

    def get_head_revision_id(self) -> Optional[str]:
        """Return the current persisted head revision ID, falling back to the latest revision."""
        if not self._has_revisions_table():
            return None

        persisted = self._read_persisted_head_revision_id()
        if persisted is not None:
            exists = self.conn.execute(
                "SELECT id FROM revisions WHERE id = ?",
                (persisted,),
            ).fetchone()
            if exists is not None:
                return str(exists["id"])

        latest = self.conn.execute(
            "SELECT id FROM revisions ORDER BY rowid DESC LIMIT 1"
        ).fetchone()
        return str(latest["id"]) if latest is not None else None

    def commit_revision(
        self,
        message: str,
        author: str = "agent",
        meta: Optional[Mapping[str, Any]] = None,
    ) -> dict[str, Any]:
        """Snapshot the film graph tables (film, assets, events, nodes, overlays, locks)
        into `revisions` and advance the persisted head revision pointer."""
        rev_id = f"rev_{uuid.uuid4().hex[:12]}"
        created_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
        meta_dict = dict(meta or {})

        with self.transaction():
            parent_id = self.get_head_revision_id()

            film_row = self.conn.execute("SELECT * FROM film LIMIT 1").fetchone()
            if film_row is None:
                raise ValueError("Cannot commit revision: missing film row")
            film_rec = dict(film_row)
            film_meta = _parse_json(film_rec.get("meta"), {})
            if isinstance(film_meta, dict) and _HEAD_REVISION_META_KEY in film_meta:
                film_meta = dict(film_meta)
                film_meta.pop(_HEAD_REVISION_META_KEY, None)
                film_rec["meta"] = _dump_json_str(film_meta)

            snapshot: dict[str, Any] = {
                "schema_version": CUTFILE_SCHEMA_VERSION,
                "film": film_rec,
            }
            for table in ("assets", "events", "nodes", "overlays", "locks"):
                rows = self.conn.execute(f"SELECT * FROM {table} ORDER BY rowid ASC").fetchall()
                snapshot[table] = [dict(r) for r in rows]

            snapshot_json = json.dumps(snapshot, separators=(",", ":"))
            self.conn.execute(
                """
                INSERT INTO revisions (id, parent_id, created_at, author, message, snapshot_json, meta)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    rev_id,
                    parent_id,
                    created_at,
                    author,
                    message,
                    snapshot_json,
                    _dump_json_str(meta_dict),
                ),
            )
            self._write_head_revision_id(rev_id)

        return {
            "id": rev_id,
            "parent_id": parent_id,
            "created_at": created_at,
            "author": author,
            "message": message,
            "meta": meta_dict,
        }

    def list_revisions(self, limit: int = 50) -> list[dict[str, Any]]:
        """Return revision summaries newest first."""
        try:
            rows = self.conn.execute(
                """
                SELECT id, parent_id, created_at, author, message, meta
                FROM revisions
                ORDER BY rowid DESC
                LIMIT ?
                """,
                (int(limit),),
            ).fetchall()
        except sqlite3.OperationalError as exc:
            if "no such table" in str(exc).lower():
                return []
            raise

        return [
            {
                "id": str(row["id"]),
                "parent_id": str(row["parent_id"]) if row["parent_id"] is not None else None,
                "created_at": str(row["created_at"]),
                "author": str(row["author"]),
                "message": str(row["message"]),
                "meta": _parse_json(row["meta"], {}),
            }
            for row in rows
        ]

    def checkout_revision(self, rev_id: str) -> dict[str, Any]:
        """Atomically restore the film graph tables from the given revision snapshot.

        Preserves any assets still referenced by events when a snapshot omits `events`,
        or restores `assets` + `events` cleanly together, running `PRAGMA foreign_key_check`
        before committing.
        """
        row = self.conn.execute(
            """
            SELECT id, parent_id, created_at, author, message, snapshot_json, meta
            FROM revisions
            WHERE id = ?
            """,
            (rev_id,),
        ).fetchone()
        if row is None:
            raise ValueError(f"Revision '{rev_id}' not found")

        snapshot = json.loads(row["snapshot_json"])
        if not isinstance(snapshot, dict):
            raise ValueError(f"Invalid snapshot_json in revision '{rev_id}'")

        target_id = str(row["id"])
        has_events_in_snapshot = "events" in snapshot and isinstance(snapshot["events"], list)

        # PRAGMA foreign_keys must be toggled outside any active transaction in SQLite.
        self.conn.execute("PRAGMA foreign_keys = OFF;")
        try:
            with self.transaction():
                self.conn.execute("DELETE FROM locks")
                self.conn.execute("DELETE FROM overlays")
                self.conn.execute("DELETE FROM nodes")
                if has_events_in_snapshot:
                    self.conn.execute("DELETE FROM events")
                    self.conn.execute("DELETE FROM assets")
                else:
                    self.conn.execute(
                        "DELETE FROM assets WHERE id NOT IN (SELECT DISTINCT asset_id FROM events)"
                    )
                self.conn.execute("DELETE FROM film")

                # Restore film (accept either dict per spec or 1-element list)
                raw_film = snapshot.get("film")
                film_rows: list[dict[str, Any]]
                if isinstance(raw_film, dict):
                    film_rows = [raw_film]
                elif isinstance(raw_film, list):
                    film_rows = [r for r in raw_film if isinstance(r, dict)]
                else:
                    film_rows = []

                for rec in film_rows:
                    rec_copy = dict(rec)
                    if "meta" in rec_copy:
                        film_meta = _parse_json(rec_copy.get("meta"), {})
                        if isinstance(film_meta, dict):
                            film_meta = dict(film_meta)
                            film_meta.pop(_HEAD_REVISION_META_KEY, None)
                            rec_copy["meta"] = _dump_json_str(film_meta)
                    self._insert_row_dict("film", rec_copy)

                restore_tables = (
                    ("assets", "events", "nodes", "overlays", "locks")
                    if has_events_in_snapshot
                    else ("assets", "nodes", "overlays", "locks")
                )
                for table in restore_tables:
                    table_rows = snapshot.get(table) or []
                    insert_verb = (
                        "INSERT OR REPLACE INTO"
                        if (table == "assets" and not has_events_in_snapshot)
                        else "INSERT INTO"
                    )
                    for rec in table_rows:
                        rec_copy = dict(rec)
                        if "meta" in rec_copy and not isinstance(rec_copy["meta"], str):
                            rec_copy["meta"] = _dump_json_str(rec_copy["meta"])
                        if "params" in rec_copy and not isinstance(rec_copy["params"], str):
                            rec_copy["params"] = _dump_json_str(rec_copy["params"])
                        self._insert_row_dict(table, rec_copy, insert_verb=insert_verb)

                self._write_head_revision_id(target_id)

                fk_errors = self.conn.execute("PRAGMA foreign_key_check").fetchall()
                if fk_errors:
                    raise ValueError(
                        f"Foreign key check failed after checkout of revision '{target_id}': "
                        f"{[dict(e) for e in fk_errors]}"
                    )
        finally:
            self.conn.execute("PRAGMA foreign_keys = ON;")

        return {
            "id": target_id,
            "parent_id": str(row["parent_id"]) if row["parent_id"] is not None else None,
            "created_at": str(row["created_at"]),
            "author": str(row["author"]),
            "message": str(row["message"]),
            "meta": _parse_json(row["meta"], {}),
        }

    def _insert_row_dict(
        self,
        table: str,
        rec: Mapping[str, Any],
        *,
        insert_verb: str = "INSERT INTO",
    ) -> None:
        cols = list(rec.keys())
        col_list = ", ".join(f'"{c}"' for c in cols)
        placeholders = ", ".join("?" for _ in cols)
        self.conn.execute(
            f"{insert_verb} {table} ({col_list}) VALUES ({placeholders})",
            [rec[c] for c in cols],
        )

    def undo_revision(self) -> Optional[dict[str, Any]]:
        """Check out the current head revision's parent_id, or return None if none exists."""
        head_id = self.get_head_revision_id()
        if head_id is None:
            return None
        row = self.conn.execute(
            "SELECT parent_id FROM revisions WHERE id = ?",
            (head_id,),
        ).fetchone()
        if row is None or row["parent_id"] is None:
            return None
        return self.checkout_revision(str(row["parent_id"]))

    def gc_blobs(
        self,
        include_revisions: bool = True,
        vacuum: bool = True,
        dry_run: bool = False,
    ) -> dict[str, Any]:
        """Garbage-collect unreferenced blobs from the `blobs` table.

        Marks blobs referenced by live `assets.blob_sha256`, live `locks.blob_sha256`,
        and (when `include_revisions=True`) `assets`/`locks` inside `revisions.snapshot_json`.
        """
        referenced: set[str] = set()

        for row in self.conn.execute(
            "SELECT DISTINCT blob_sha256 FROM assets WHERE blob_sha256 IS NOT NULL"
        ).fetchall():
            sha = row["blob_sha256"]
            if isinstance(sha, str) and sha:
                referenced.add(sha)

        for row in self.conn.execute(
            "SELECT DISTINCT blob_sha256 FROM locks WHERE blob_sha256 IS NOT NULL"
        ).fetchall():
            sha = row["blob_sha256"]
            if isinstance(sha, str) and sha:
                referenced.add(sha)

        if include_revisions and self._has_revisions_table():
            for rev_row in self.conn.execute("SELECT snapshot_json FROM revisions").fetchall():
                parsed = _parse_json(rev_row["snapshot_json"], {})
                if not isinstance(parsed, dict):
                    continue
                for table_key in ("assets", "locks"):
                    items = parsed.get(table_key)
                    if not isinstance(items, list):
                        continue
                    for item in items:
                        if isinstance(item, dict):
                            sha = item.get("blob_sha256")
                            if isinstance(sha, str) and sha:
                                referenced.add(sha)

        blob_rows = self.conn.execute("SELECT sha256, byte_length FROM blobs").fetchall()

        unreferenced: list[tuple[str, int]] = []
        referenced_blobs = 0
        reclaimed_bytes = 0
        for blob in blob_rows:
            sha = str(blob["sha256"])
            if sha in referenced:
                referenced_blobs += 1
            else:
                byte_length = int(blob["byte_length"])
                unreferenced.append((sha, byte_length))
                reclaimed_bytes += byte_length

        removed_blobs = len(unreferenced)
        if not dry_run and removed_blobs > 0:
            with self.transaction():
                self.conn.executemany(
                    "DELETE FROM blobs WHERE sha256 = ?",
                    [(sha,) for sha, _ in unreferenced],
                )
            if vacuum and not self.conn.in_transaction:
                self.conn.execute("VACUUM;")

        return {
            "total_blobs": len(blob_rows),
            "referenced_blobs": referenced_blobs,
            "removed_blobs": removed_blobs,
            "reclaimed_bytes": reclaimed_bytes,
            "dry_run": bool(dry_run),
        }

    # ------------------------------------------------------------------
    # Lossless JSON Dump & Load
    # ------------------------------------------------------------------

    def dump_json(self) -> dict[str, Any]:
        """Export the complete Cutfile database (all 8 tables, with base64 blobs) to a deterministic JSON dict."""
        film_row = self.conn.execute("SELECT * FROM film LIMIT 1").fetchone()
        if film_row is None:
            raise ValueError("Cannot dump Cutfile file: missing film row")

        film_obj: dict[str, Any] = {
            "id": str(film_row["id"]),
            "schema_version": str(film_row["schema_version"]),
            "root_node_id": str(film_row["root_node_id"]),
            "width": int(film_row["width"]),
            "height": int(film_row["height"]),
            "fps_num": int(film_row["fps_num"]),
            "fps_den": int(film_row["fps_den"]),
            "color_space": str(film_row["color_space"]),
            "sample_rate": int(film_row["sample_rate"]),
            "channels": int(film_row["channels"]),
            "target_lufs": float(film_row["target_lufs"]),
            "meta": _canonicalize_json(_parse_json(film_row["meta"], {})),
        }

        blobs_list: list[dict[str, Any]] = [
            {
                "sha256": str(r["sha256"]),
                "mime": str(r["mime"]),
                "byte_length": int(r["byte_length"]),
                "data_base64": base64.b64encode(bytes(r["data"])).decode("ascii"),
                "created_at": str(r["created_at"]),
            }
            for r in self.conn.execute(
                "SELECT sha256, mime, byte_length, data, created_at FROM blobs ORDER BY sha256 ASC"
            ).fetchall()
        ]

        assets_list: list[dict[str, Any]] = [
            {
                "id": str(r["id"]),
                "kind": str(r["kind"]),
                "uri": r["uri"],
                "proxy_uri": r["proxy_uri"],
                "blob_sha256": r["blob_sha256"],
                "sha256": r["sha256"],
                "engine": r["engine"],
                "width": int(r["width"]) if r["width"] is not None else None,
                "height": int(r["height"]) if r["height"] is not None else None,
                "fps_num": int(r["fps_num"]) if r["fps_num"] is not None else None,
                "fps_den": int(r["fps_den"]) if r["fps_den"] is not None else None,
                "sample_rate": int(r["sample_rate"]) if r["sample_rate"] is not None else None,
                "channels": int(r["channels"]) if r["channels"] is not None else None,
                "color_space": r["color_space"],
                "duration_num": int(r["duration_num"]) if r["duration_num"] is not None else None,
                "duration_den": int(r["duration_den"]) if r["duration_den"] is not None else None,
                "start_tc": r["start_tc"],
                "meta": _canonicalize_json(_parse_json(r["meta"], {})),
            }
            for r in self.conn.execute("SELECT * FROM assets ORDER BY id ASC").fetchall()
        ]

        events_list: list[dict[str, Any]] = [
            {
                "id": str(r["id"]),
                "asset_id": str(r["asset_id"]),
                "kind": str(r["kind"]),
                "label": str(r["label"]),
                "in_num": int(r["in_num"]),
                "in_den": int(r["in_den"]),
                "out_num": int(r["out_num"]),
                "out_den": int(r["out_den"]),
                "meta": _canonicalize_json(_parse_json(r["meta"], {})),
            }
            for r in self.conn.execute("SELECT * FROM events ORDER BY id ASC").fetchall()
        ]

        nodes_list: list[dict[str, Any]] = [
            {
                "id": str(r["id"]),
                "parent_id": r["parent_id"],
                "overlay_id": r["overlay_id"],
                "ord": int(r["ord"]),
                "kind": str(r["kind"]),
                "layer": int(r["layer"]),
                "option_key": r["option_key"],
                "active_option": r["active_option"],
                "asset_id": r["asset_id"],
                "in_num": int(r["in_num"]) if r["in_num"] is not None else None,
                "in_den": int(r["in_den"]) if r["in_den"] is not None else None,
                "out_num": int(r["out_num"]) if r["out_num"] is not None else None,
                "out_den": int(r["out_den"]) if r["out_den"] is not None else None,
                "duration_num": int(r["duration_num"]) if r["duration_num"] is not None else None,
                "duration_den": int(r["duration_den"]) if r["duration_den"] is not None else None,
                "rate_num": int(r["rate_num"]),
                "rate_den": int(r["rate_den"]),
                "op_name": r["op_name"],
                "params": _canonicalize_json(_parse_json(r["params"], {})),
                "meta": _canonicalize_json(_parse_json(r["meta"], {})),
            }
            for r in self.conn.execute("SELECT * FROM nodes ORDER BY id ASC").fetchall()
        ]

        overlays_list: list[dict[str, Any]] = [
            {
                "id": str(r["id"]),
                "layer": int(r["layer"]),
                "start_ref_node_id": str(r["start_ref_node_id"]),
                "start_event_id": r["start_event_id"],
                "start_edge": str(r["start_edge"]),
                "start_offset_num": int(r["start_offset_num"]),
                "start_offset_den": int(r["start_offset_den"]),
                "start_fallback_num": int(r["start_fallback_num"]) if r["start_fallback_num"] is not None else None,
                "start_fallback_den": int(r["start_fallback_den"]) if r["start_fallback_den"] is not None else None,
                "duration_num": int(r["duration_num"]) if r["duration_num"] is not None else None,
                "duration_den": int(r["duration_den"]) if r["duration_den"] is not None else None,
                "end_ref_node_id": r["end_ref_node_id"],
                "end_event_id": r["end_event_id"],
                "end_edge": r["end_edge"],
                "end_offset_num": int(r["end_offset_num"]),
                "end_offset_den": int(r["end_offset_den"]),
                "meta": _canonicalize_json(_parse_json(r["meta"], {})),
            }
            for r in self.conn.execute("SELECT * FROM overlays ORDER BY id ASC").fetchall()
        ]

        locks_list: list[dict[str, Any]] = [
            {
                "node_id": str(r["node_id"]),
                "input_hash": str(r["input_hash"]),
                "blob_sha256": r["blob_sha256"],
                "cached_uri": r["cached_uri"],
                "sha256": str(r["sha256"]),
                "locked_at": str(r["locked_at"]),
                "meta": _canonicalize_json(_parse_json(r["meta"], {})),
            }
            for r in self.conn.execute(
                "SELECT * FROM locks ORDER BY node_id ASC, input_hash ASC"
            ).fetchall()
        ]

        revisions_list: list[dict[str, Any]] = []
        if self._has_revisions_table():
            revisions_list = [
                {
                    "id": str(r["id"]),
                    "parent_id": str(r["parent_id"]) if r["parent_id"] is not None else None,
                    "created_at": str(r["created_at"]),
                    "author": str(r["author"]),
                    "message": str(r["message"]),
                    "snapshot_json": str(r["snapshot_json"]),
                    "meta": _canonicalize_json(_parse_json(r["meta"], {})),
                }
                for r in self.conn.execute(
                    "SELECT id, parent_id, created_at, author, message, snapshot_json, meta "
                    "FROM revisions ORDER BY rowid ASC"
                ).fetchall()
            ]

        return {
            "format": CUTFILE_DUMP_FORMAT,
            "schema_version": film_obj["schema_version"],
            "film": film_obj,
            "blobs": blobs_list,
            "assets": assets_list,
            "events": events_list,
            "nodes": nodes_list,
            "overlays": overlays_list,
            "locks": locks_list,
            "revisions": revisions_list,
        }

    @classmethod
    def load_json(
        cls,
        path: Union[str, Path],
        dump: Mapping[str, Any],
        *,
        overwrite: bool = False,
    ) -> "Cutfile":
        """Reconstruct a valid Cutfile `.cut` SQLite file losslessly from a dump JSON dict."""
        if not isinstance(dump, Mapping) or not isinstance(dump.get("film"), Mapping):
            raise ValueError("Invalid Cutfile dump object: missing 'film' dictionary")
        schema_ver = dump.get("schema_version")
        if schema_ver != CUTFILE_SCHEMA_VERSION:
            raise ValueError(
                f"Unsupported Cutfile dump schema_version '{schema_ver}' (expected '{CUTFILE_SCHEMA_VERSION}')"
            )
        fmt = dump.get("format")
        if fmt is not None and fmt != CUTFILE_DUMP_FORMAT:
            raise ValueError(
                f"Unsupported Cutfile dump format '{fmt}' (expected '{CUTFILE_DUMP_FORMAT}')"
            )

        f_obj = dump["film"]
        fps_num = int(f_obj.get("fps_num", 24000))
        fps_den = int(f_obj.get("fps_den", 1001))

        file = cls.create(
            path,
            film_id=str(f_obj["id"]),
            root_node_id=str(f_obj["root_node_id"]),
            width=int(f_obj.get("width", 1920)),
            height=int(f_obj.get("height", 1080)),
            fps=(fps_num, fps_den),
            color_space=str(f_obj.get("color_space", "rec709")),
            sample_rate=int(f_obj.get("sample_rate", 48000)),
            channels=int(f_obj.get("channels", 2)),
            target_lufs=float(f_obj.get("target_lufs", -14.0)),
            meta=_parse_json(f_obj.get("meta"), {}),
            schema_version=str(f_obj.get("schema_version", CUTFILE_SCHEMA_VERSION)),
            overwrite=overwrite,
            create_root_node=False,
        )

        try:
            file.conn.execute("PRAGMA foreign_keys = OFF;")
            with file.transaction():
                # 1. Blobs (verify SHA-256 & byte_length integrity)
                for b in dump.get("blobs") or []:
                    b64 = b.get("data_base64", b.get("data"))
                    if not isinstance(b64, str):
                        raise ValueError(f"Blob '{b.get('sha256')}' missing base64 data")
                    raw = base64.b64decode(b64.encode("ascii"))
                    actual_sha = sha256_hex(raw)
                    expected_sha = str(b["sha256"])
                    if actual_sha != expected_sha:
                        raise ValueError(
                            f"Blob SHA-256 mismatch on load: expected {expected_sha}, computed {actual_sha}"
                        )
                    expected_len = int(b.get("byte_length", len(raw)))
                    if len(raw) != expected_len:
                        raise ValueError(
                            f"Blob byte_length mismatch for {expected_sha}: expected {expected_len}, got {len(raw)}"
                        )
                    if b.get("created_at") is not None:
                        file.conn.execute(
                            "INSERT INTO blobs (sha256, mime, byte_length, data, created_at) VALUES (?, ?, ?, ?, ?)",
                            (expected_sha, str(b["mime"]), expected_len, sqlite3.Binary(raw), str(b["created_at"])),
                        )
                    else:
                        file.conn.execute(
                            "INSERT INTO blobs (sha256, mime, byte_length, data) VALUES (?, ?, ?, ?)",
                            (expected_sha, str(b["mime"]), expected_len, sqlite3.Binary(raw)),
                        )

                # 2. Assets
                for a in dump.get("assets") or []:
                    file.conn.execute(
                        """
                        INSERT INTO assets (
                            id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
                            width, height, fps_num, fps_den, sample_rate, channels,
                            color_space, duration_num, duration_den, start_tc, meta
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            str(a["id"]),
                            str(a["kind"]),
                            a.get("uri"),
                            a.get("proxy_uri"),
                            a.get("blob_sha256"),
                            a.get("sha256"),
                            a.get("engine"),
                            a.get("width"),
                            a.get("height"),
                            a.get("fps_num"),
                            a.get("fps_den"),
                            a.get("sample_rate"),
                            a.get("channels"),
                            a.get("color_space"),
                            a.get("duration_num"),
                            a.get("duration_den"),
                            a.get("start_tc"),
                            _dump_json_str(a.get("meta", {})),
                        ),
                    )

                # 3. Events
                for ev in dump.get("events") or []:
                    file.conn.execute(
                        """
                        INSERT INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            str(ev["id"]),
                            str(ev["asset_id"]),
                            str(ev["kind"]),
                            str(ev["label"]),
                            int(ev["in_num"]),
                            int(ev["in_den"]),
                            int(ev["out_num"]),
                            int(ev["out_den"]),
                            _dump_json_str(ev.get("meta", {})),
                        ),
                    )

                # 4. Nodes
                for n in dump.get("nodes") or []:
                    file.conn.execute(
                        """
                        INSERT INTO nodes (
                            id, parent_id, overlay_id, ord, kind, layer,
                            option_key, active_option, asset_id,
                            in_num, in_den, out_num, out_den,
                            duration_num, duration_den,
                            rate_num, rate_den, op_name, params, meta
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            str(n["id"]),
                            n.get("parent_id"),
                            n.get("overlay_id"),
                            int(n.get("ord", 0)),
                            str(n["kind"]),
                            int(n.get("layer", 0)),
                            n.get("option_key"),
                            n.get("active_option"),
                            n.get("asset_id"),
                            n.get("in_num"),
                            n.get("in_den"),
                            n.get("out_num"),
                            n.get("out_den"),
                            n.get("duration_num"),
                            n.get("duration_den"),
                            int(n.get("rate_num", 1)),
                            int(n.get("rate_den", 1)),
                            n.get("op_name"),
                            _dump_json_str(n.get("params", {})),
                            _dump_json_str(n.get("meta", {})),
                        ),
                    )

                # 5. Overlays
                for ov in dump.get("overlays") or []:
                    file.conn.execute(
                        """
                        INSERT INTO overlays (
                            id, layer,
                            start_ref_node_id, start_event_id, start_edge,
                            start_offset_num, start_offset_den,
                            start_fallback_num, start_fallback_den,
                            duration_num, duration_den,
                            end_ref_node_id, end_event_id, end_edge,
                            end_offset_num, end_offset_den,
                            meta
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            str(ov["id"]),
                            int(ov.get("layer", 10)),
                            str(ov["start_ref_node_id"]),
                            ov.get("start_event_id"),
                            str(ov.get("start_edge", "start")),
                            int(ov.get("start_offset_num", 0)),
                            int(ov.get("start_offset_den", 1)),
                            ov.get("start_fallback_num"),
                            ov.get("start_fallback_den"),
                            ov.get("duration_num"),
                            ov.get("duration_den"),
                            ov.get("end_ref_node_id"),
                            ov.get("end_event_id"),
                            ov.get("end_edge"),
                            int(ov.get("end_offset_num", 0)),
                            int(ov.get("end_offset_den", 1)),
                            _dump_json_str(ov.get("meta", {})),
                        ),
                    )

                # 6. Locks
                for lk in dump.get("locks") or []:
                    if lk.get("locked_at") is not None:
                        file.conn.execute(
                            """
                            INSERT INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta)
                            VALUES (?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                str(lk["node_id"]),
                                str(lk["input_hash"]),
                                lk.get("blob_sha256"),
                                lk.get("cached_uri"),
                                str(lk["sha256"]),
                                str(lk["locked_at"]),
                                _dump_json_str(lk.get("meta", {})),
                            ),
                        )
                    else:
                        file.conn.execute(
                            """
                            INSERT INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, meta)
                            VALUES (?, ?, ?, ?, ?, ?)
                            """,
                            (
                                str(lk["node_id"]),
                                str(lk["input_hash"]),
                                lk.get("blob_sha256"),
                                lk.get("cached_uri"),
                                str(lk["sha256"]),
                                _dump_json_str(lk.get("meta", {})),
                            ),
                        )

                # 7. Revisions
                for rev in dump.get("revisions") or []:
                    file.conn.execute(
                        """
                        INSERT INTO revisions (id, parent_id, created_at, author, message, snapshot_json, meta)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            str(rev["id"]),
                            rev.get("parent_id"),
                            str(rev["created_at"]),
                            str(rev.get("author", "")),
                            str(rev["message"]),
                            str(rev["snapshot_json"]),
                            _dump_json_str(rev.get("meta", {})),
                        ),
                    )

                fk_errors = file.conn.execute("PRAGMA foreign_key_check").fetchall()
                if fk_errors:
                    raise ValueError(
                        f"Foreign key check failed while loading Cutfile dump: {[dict(e) for e in fk_errors]}"
                    )
        except Exception:
            file.close()
            raise
        finally:
            try:
                file.conn.execute("PRAGMA foreign_keys = ON;")
            except sqlite3.Error:
                pass

        return file


def dump_json(file: Cutfile) -> dict[str, Any]:
    """Module-level helper to dump a Cutfile handle into a lossless JSON dict."""
    return file.dump_json()


def load_json(
    path: Union[str, Path],
    dump: Mapping[str, Any],
    *,
    overwrite: bool = False,
) -> Cutfile:
    """Module-level helper to reconstruct a Cutfile handle from a lossless JSON dict."""
    return Cutfile.load_json(path, dump, overwrite=overwrite)


# ======================================================================
# Deterministic Cutfile Semantic Resolver (Sequence + Stack + Switch)
# ======================================================================


@dataclass
class _ActiveMediaLeaf:
    node_id: str
    asset_id: str
    start: RationalTime
    end: RationalTime
    in_time: RationalTime
    out_time: RationalTime
    rate: RationalTime


@dataclass
class _ResolvedNodeInterval:
    id: str
    kind: str
    start: RationalTime
    end: RationalTime
    duration: RationalTime
    media_leaves: list[_ActiveMediaLeaf] = field(default_factory=list)


@dataclass
class _WalkResult:
    duration: RationalTime
    segments: list[dict[str, Any]] = field(default_factory=list)
    nodes: list[dict[str, Any]] = field(default_factory=list)
    overlays: list[dict[str, Any]] = field(default_factory=list)
    media_leaves: list[_ActiveMediaLeaf] = field(default_factory=list)
    switch_entries: list[dict[str, Any]] = field(default_factory=list)
    node_ids: list[str] = field(default_factory=list)
    is_sequence: bool = False


def _normalize_overrides(
    overrides: Optional[Mapping[str, Any]] = None,
    switches: Optional[Mapping[str, str]] = None,
) -> dict[str, str]:
    out: dict[str, str] = {}
    if overrides is not None:
        if "switches" in overrides and isinstance(overrides["switches"], Mapping):
            for k, v in overrides["switches"].items():
                out[str(k)] = str(v)
        else:
            for k, v in overrides.items():
                out[str(k)] = str(v)
    if switches is not None:
        for k, v in switches.items():
            out[str(k)] = str(v)
    return out


def _is_color_only_overlay(nodes: Sequence[dict[str, Any]]) -> bool:
    if not nodes:
        return False
    return all(
        n.get("kind") == "op"
        and isinstance(n.get("op_name"), str)
        and str(n["op_name"]).startswith("color.")
        for n in nodes
    )


def resolve_film(
    file: Cutfile,
    overrides: Optional[Mapping[str, Any]] = None,
    *,
    switches: Optional[Mapping[str, str]] = None,
) -> dict[str, Any]:
    """Deterministic semantic resolver for Cutfile (`Sequence + Stack + Switch`).

    Evaluates the recursive node tree starting at `film.root_node_id` at `t = 0/1`,
    resolving active switch options (with optional in-memory overrides), flattening
    `sequence` / `stack` / `switch` into exact-rational `segments`, parallel stack
    overlays, and constraint-anchored `overlays`.

    `overrides` accepts either a flat `{switch_id: option_key}` mapping or
    `{"switches": {switch_id: option_key}}`.
    """
    conn = file.conn
    film = file.get_film()
    switch_overrides = _normalize_overrides(overrides, switches)

    warnings: list[str] = []
    active_switches: list[dict[str, Any]] = []
    resolved_nodes: dict[str, _ResolvedNodeInterval] = {}

    # Bulk-load nodes & locks once to avoid N+1 queries
    all_node_rows = conn.execute("SELECT * FROM nodes").fetchall()
    nodes_by_id: dict[str, sqlite3.Row] = {}
    children_by_parent: dict[str, list[sqlite3.Row]] = {}
    nodes_by_overlay: dict[str, list[sqlite3.Row]] = {}

    for row in all_node_rows:
        nid = str(row["id"])
        nodes_by_id[nid] = row
        pid = row["parent_id"]
        oid = row["overlay_id"]
        if pid is not None:
            children_by_parent.setdefault(str(pid), []).append(row)
        if oid is not None:
            nodes_by_overlay.setdefault(str(oid), []).append(row)

    for lst in children_by_parent.values():
        lst.sort(key=lambda r: (int(r["ord"]), str(r["id"])))
    for lst in nodes_by_overlay.values():
        lst.sort(key=lambda r: (int(r["ord"]), str(r["id"])))

    latest_lock_by_node: dict[str, dict[str, Any]] = {}
    for row in conn.execute("SELECT * FROM locks ORDER BY locked_at DESC, rowid DESC").fetchall():
        nid = str(row["node_id"])
        if nid not in latest_lock_by_node:
            latest_lock_by_node[nid] = LockEntry(
                node_id=nid,
                input_hash=str(row["input_hash"]),
                blob_sha256=row["blob_sha256"],
                cached_uri=row["cached_uri"],
                sha256=str(row["sha256"]),
                locked_at=str(row["locked_at"]),
                meta=_parse_json(row["meta"], {}),
            ).to_dict()

    event_cache: dict[str, Optional[EventInterval]] = {}

    def get_event_cached(event_id: str) -> Optional[EventInterval]:
        if event_id not in event_cache:
            event_cache[event_id] = file.get_event(event_id)
        return event_cache[event_id]

    visited: set[str] = set()

    def build_leaf_dict(
        row: sqlite3.Row,
        inputs: list[dict[str, Any]],
    ) -> dict[str, Any]:
        nid = str(row["id"])
        t_in = (
            RationalTime(int(row["in_num"]), int(row["in_den"])).to_dict()
            if row["in_num"] is not None and row["in_den"] is not None
            else None
        )
        t_out = (
            RationalTime(int(row["out_num"]), int(row["out_den"])).to_dict()
            if row["out_num"] is not None and row["out_den"] is not None
            else None
        )
        t_dur = (
            RationalTime(int(row["duration_num"]), int(row["duration_den"])).to_dict()
            if row["duration_num"] is not None and row["duration_den"] is not None
            else None
        )
        rate = RationalTime(
            int(row["rate_num"]) if row["rate_num"] is not None else 1,
            int(row["rate_den"]) if row["rate_den"] is not None else 1,
        ).to_dict()
        return {
            "id": nid,
            "kind": str(row["kind"]),
            "layer": int(row["layer"]) if row["layer"] is not None else 0,
            "asset_id": row["asset_id"],
            "in": t_in,
            "out": t_out,
            "duration": t_dur,
            "rate": rate,
            "op_name": row["op_name"],
            "params": _parse_json(row["params"], {}),
            "inputs": inputs,
            "lock": latest_lock_by_node.get(nid),
            "meta": _parse_json(row["meta"], {}),
        }

    def make_segment(
        segment_id: str,
        start: RationalTime,
        end: RationalTime,
        nodes: list[dict[str, Any]],
        meta: dict[str, Any],
        switch_id: Optional[str] = None,
        option_key: Optional[str] = None,
    ) -> dict[str, Any]:
        dur = end - start
        return {
            "segment_id": segment_id,
            "start": start.to_dict(),
            "end": end.to_dict(),
            "duration": dur.to_dict(),
            "start_seconds": start.to_seconds(),
            "end_seconds": end.to_seconds(),
            "duration_seconds": dur.to_seconds(),
            "switch_id": switch_id,
            "option_key": option_key,
            "nodes": nodes,
            "meta": meta,
        }

    def stretch_zero_duration_subtree(
        res: _WalkResult,
        stack_start: RationalTime,
        stack_end: RationalTime,
    ) -> None:
        """Inherit parent stack duration on 0/1 modifier subtrees (e.g. color.lut ops/switches)."""
        stack_dur = stack_end - stack_start
        for sw_entry in res.switch_entries:
            if (
                sw_entry["start"] == stack_start.to_dict()
                and sw_entry["end"] == stack_start.to_dict()
            ):
                sw_entry["end"] = stack_end.to_dict()
                sw_entry["end_seconds"] = stack_end.to_seconds()
        for nid in res.node_ids:
            info = resolved_nodes.get(nid)
            if info is not None and info.duration == RationalTime.ZERO and info.start == stack_start:
                info.end = stack_end
                info.duration = stack_dur

    def walk_node(node_id: str, start: RationalTime) -> _WalkResult:
        if node_id in visited:
            warnings.append(f"Cycle detected at node '{node_id}'; returning 0/1 duration")
            return _WalkResult(duration=RationalTime.ZERO)

        row = nodes_by_id.get(node_id)
        if row is None:
            warnings.append(f"Missing node '{node_id}'")
            return _WalkResult(duration=RationalTime.ZERO)

        visited.add(node_id)
        try:
            kind = str(row["kind"])
            meta = _parse_json(row["meta"], {})
            children = children_by_parent.get(node_id, [])

            # ---- SEQUENCE ----
            if kind == "sequence":
                cursor = start
                all_segments: list[dict[str, Any]] = []
                all_nodes: list[dict[str, Any]] = []
                all_overlays: list[dict[str, Any]] = []
                all_leaves: list[_ActiveMediaLeaf] = []
                all_sw: list[dict[str, Any]] = []
                all_nids: list[str] = [node_id]

                for child_row in children:
                    child_res = walk_node(str(child_row["id"]), cursor)
                    cursor = cursor + child_res.duration
                    all_segments.extend(child_res.segments)
                    all_nodes.extend(child_res.nodes)
                    all_overlays.extend(child_res.overlays)
                    all_leaves.extend(child_res.media_leaves)
                    all_sw.extend(child_res.switch_entries)
                    all_nids.extend(child_res.node_ids)

                dur = cursor - start
                resolved_nodes[node_id] = _ResolvedNodeInterval(
                    id=node_id,
                    kind=kind,
                    start=start,
                    end=cursor,
                    duration=dur,
                    media_leaves=all_leaves,
                )
                return _WalkResult(
                    duration=dur,
                    segments=all_segments,
                    nodes=all_nodes,
                    overlays=all_overlays,
                    media_leaves=all_leaves,
                    switch_entries=all_sw,
                    node_ids=all_nids,
                    is_sequence=True,
                )

            # ---- STACK ----
            if kind == "stack":
                child_results: list[tuple[sqlite3.Row, _WalkResult]] = []
                max_child_dur = RationalTime.ZERO
                all_leaves: list[_ActiveMediaLeaf] = []
                all_sw: list[dict[str, Any]] = []
                all_nids: list[str] = [node_id]

                for child_row in children:
                    c_res = walk_node(str(child_row["id"]), start)
                    child_results.append((child_row, c_res))
                    if c_res.duration > max_child_dur:
                        max_child_dur = c_res.duration
                    all_leaves.extend(c_res.media_leaves)
                    all_sw.extend(c_res.switch_entries)
                    all_nids.extend(c_res.node_ids)

                if row["duration_num"] is not None and row["duration_den"] is not None:
                    stack_dur = RationalTime(int(row["duration_num"]), int(row["duration_den"]))
                else:
                    stack_dur = max_child_dur
                stack_end = start + stack_dur

                # Propagate parent stack span to 0/1 modifier children (e.g. color.lut ops/switches)
                if stack_dur > RationalTime.ZERO:
                    for _, c_res in child_results:
                        if c_res.duration == RationalTime.ZERO:
                            stretch_zero_duration_subtree(c_res, start, stack_end)

                resolved_nodes[node_id] = _ResolvedNodeInterval(
                    id=node_id,
                    kind=kind,
                    start=start,
                    end=stack_end,
                    duration=stack_dur,
                    media_leaves=all_leaves,
                )

                # Determine whether a child expands into a sequence / multi-segment spine
                spine_idx: Optional[int] = None
                for i, (_, c_res) in enumerate(child_results):
                    if c_res.is_sequence:
                        spine_idx = i
                        break

                if spine_idx is not None:
                    spine_res = child_results[spine_idx][1]
                    emitted_segments = list(spine_res.segments)
                    emitted_overlays: list[dict[str, Any]] = list(spine_res.overlays)
                    all_nodes: list[dict[str, Any]] = list(spine_res.nodes)

                    for i, (sib_row, sib_res) in enumerate(child_results):
                        if i == spine_idx:
                            continue
                        emitted_overlays.extend(sib_res.overlays)
                        all_nodes.extend(sib_res.nodes)
                        sib_id = str(sib_row["id"])
                        sib_layer_raw = int(sib_row["layer"]) if sib_row["layer"] is not None else 0
                        sib_layer = sib_layer_raw if sib_layer_raw != 0 else 10
                        if sib_res.is_sequence:
                            for seg in sib_res.segments:
                                if not seg["nodes"]:
                                    continue
                                emitted_overlays.append(
                                    {
                                        "overlay_id": f"__stack_{sib_id}_{seg['segment_id']}",
                                        "layer": sib_layer,
                                        "start": seg["start"],
                                        "end": seg["end"],
                                        "duration": seg["duration"],
                                        "start_seconds": seg["start_seconds"],
                                        "end_seconds": seg["end_seconds"],
                                        "duration_seconds": seg["duration_seconds"],
                                        "anchor_resolved_by": "stack",
                                        "nodes": seg["nodes"],
                                        "meta": seg["meta"],
                                    }
                                )
                        elif sib_res.nodes:
                            emitted_overlays.append(
                                {
                                    "overlay_id": f"__stack_{sib_id}",
                                    "layer": sib_layer,
                                    "start": start.to_dict(),
                                    "end": stack_end.to_dict(),
                                    "duration": stack_dur.to_dict(),
                                    "start_seconds": start.to_seconds(),
                                    "end_seconds": stack_end.to_seconds(),
                                    "duration_seconds": stack_dur.to_seconds(),
                                    "anchor_resolved_by": "stack",
                                    "nodes": sib_res.nodes,
                                    "meta": _parse_json(sib_row["meta"], {}),
                                }
                            )

                    return _WalkResult(
                        duration=stack_dur,
                        segments=emitted_segments,
                        nodes=all_nodes,
                        overlays=emitted_overlays,
                        media_leaves=all_leaves,
                        switch_entries=all_sw,
                        node_ids=all_nids,
                        is_sequence=True,
                    )

                # Single-beat stack: emit one ResolvedSegment combining all active leaf + op nodes
                combined_nodes: list[dict[str, Any]] = []
                combined_overlays: list[dict[str, Any]] = []
                for _, c_res in child_results:
                    combined_nodes.extend(c_res.nodes)
                    combined_overlays.extend(c_res.overlays)

                emitted_seg = (
                    [make_segment(node_id, start, stack_end, combined_nodes, meta)]
                    if (combined_nodes or stack_dur > RationalTime.ZERO)
                    else []
                )
                return _WalkResult(
                    duration=stack_dur,
                    segments=emitted_seg,
                    nodes=combined_nodes,
                    overlays=combined_overlays,
                    media_leaves=all_leaves,
                    switch_entries=all_sw,
                    node_ids=all_nids,
                    is_sequence=False,
                )

            # ---- SWITCH ----
            if kind == "switch":
                option_pairs: list[tuple[str, sqlite3.Row]] = [
                    (
                        str(c["option_key"]) if c["option_key"] is not None else str(c["id"]),
                        c,
                    )
                    for c in children
                ]
                option_keys = [k for k, _ in option_pairs]
                default_opt = (
                    str(row["active_option"])
                    if row["active_option"] is not None
                    else (option_keys[0] if option_keys else "")
                )

                if not option_pairs:
                    warnings.append(f"Switch '{node_id}' has no option children")
                    sw_entry = {
                        "switch_id": node_id,
                        "active_option": default_opt,
                        "default_option": default_opt,
                        "options": [],
                        "start": start.to_dict(),
                        "end": start.to_dict(),
                        "start_seconds": start.to_seconds(),
                        "end_seconds": start.to_seconds(),
                        "meta": meta,
                    }
                    active_switches.append(sw_entry)
                    resolved_nodes[node_id] = _ResolvedNodeInterval(
                        id=node_id,
                        kind=kind,
                        start=start,
                        end=start,
                        duration=RationalTime.ZERO,
                        media_leaves=[],
                    )
                    return _WalkResult(
                        duration=RationalTime.ZERO,
                        switch_entries=[sw_entry],
                        node_ids=[node_id],
                    )

                requested = switch_overrides.get(node_id)
                chosen_key = requested if requested is not None else default_opt
                chosen_row = next((r for k, r in option_pairs if k == chosen_key), None)

                if chosen_row is None:
                    if requested is not None:
                        warnings.append(
                            f"Switch '{node_id}': requested option '{requested}' not found; "
                            f"falling back to '{default_opt}'"
                        )
                        chosen_key = default_opt
                        chosen_row = next((r for k, r in option_pairs if k == default_opt), None)
                    if chosen_row is None:
                        fallback_key, fallback_row = option_pairs[0]
                        warnings.append(
                            f"Switch '{node_id}': active option '{default_opt}' not found; "
                            f"falling back to '{fallback_key}'"
                        )
                        chosen_key = fallback_key
                        chosen_row = fallback_row

                # Record switch entry in pre-order before recursing into chosen option
                sw_entry = {
                    "switch_id": node_id,
                    "active_option": chosen_key,
                    "default_option": default_opt,
                    "options": option_keys,
                    "start": start.to_dict(),
                    "end": start.to_dict(),
                    "start_seconds": start.to_seconds(),
                    "end_seconds": start.to_seconds(),
                    "meta": meta,
                }
                active_switches.append(sw_entry)

                child_res = walk_node(str(chosen_row["id"]), start)
                sw_end = start + child_res.duration
                sw_entry["end"] = sw_end.to_dict()
                sw_entry["end_seconds"] = sw_end.to_seconds()

                resolved_nodes[node_id] = _ResolvedNodeInterval(
                    id=node_id,
                    kind=kind,
                    start=start,
                    end=sw_end,
                    duration=child_res.duration,
                    media_leaves=child_res.media_leaves,
                )

                if len(child_res.segments) == 1 and child_res.segments[0]["switch_id"] is None:
                    child_res.segments[0]["switch_id"] = node_id
                    child_res.segments[0]["option_key"] = chosen_key

                return _WalkResult(
                    duration=child_res.duration,
                    segments=child_res.segments,
                    nodes=child_res.nodes,
                    overlays=child_res.overlays,
                    media_leaves=child_res.media_leaves,
                    switch_entries=[sw_entry, *child_res.switch_entries],
                    node_ids=[node_id, *child_res.node_ids],
                    is_sequence=child_res.is_sequence,
                )

            # ---- LEAF & EFFECT NODES ('media', 'card', 'code', '3d', 'gen', 'op') ----
            rate = RationalTime(
                int(row["rate_num"]) if row["rate_num"] is not None else 1,
                int(row["rate_den"]) if row["rate_den"] is not None else 1,
            )
            child_inputs: list[dict[str, Any]] = []
            child_leaves: list[_ActiveMediaLeaf] = []
            child_overlays: list[dict[str, Any]] = []
            child_sw: list[dict[str, Any]] = []
            child_nids: list[str] = [node_id]
            child_results_list: list[_WalkResult] = []

            for c_row in children:
                c_res = walk_node(str(c_row["id"]), start)
                child_results_list.append(c_res)
                child_inputs.extend(c_res.nodes)
                child_leaves.extend(c_res.media_leaves)
                child_overlays.extend(c_res.overlays)
                child_sw.extend(c_res.switch_entries)
                child_nids.extend(c_res.node_ids)

            if row["duration_num"] is not None and row["duration_den"] is not None:
                dur = RationalTime(int(row["duration_num"]), int(row["duration_den"]))
            elif (
                row["in_num"] is not None
                and row["in_den"] is not None
                and row["out_num"] is not None
                and row["out_den"] is not None
            ):
                t_in = RationalTime(int(row["in_num"]), int(row["in_den"]))
                t_out = RationalTime(int(row["out_num"]), int(row["out_den"]))
                dur = ((t_out - t_in) / rate).max(RationalTime.ZERO)
            elif kind == "op" and child_results_list:
                dur = child_results_list[0].duration
            else:
                dur = RationalTime.ZERO

            end = start + dur
            leaves: list[_ActiveMediaLeaf] = list(child_leaves)
            if (
                kind == "media"
                and row["asset_id"] is not None
                and row["in_num"] is not None
                and row["in_den"] is not None
            ):
                leaf_in = RationalTime(int(row["in_num"]), int(row["in_den"]))
                if row["out_num"] is not None and row["out_den"] is not None:
                    leaf_out = RationalTime(int(row["out_num"]), int(row["out_den"]))
                else:
                    leaf_out = leaf_in + dur * rate
                leaves.append(
                    _ActiveMediaLeaf(
                        node_id=node_id,
                        asset_id=str(row["asset_id"]),
                        start=start,
                        end=end,
                        in_time=leaf_in,
                        out_time=leaf_out,
                        rate=rate,
                    )
                )

            resolved_nodes[node_id] = _ResolvedNodeInterval(
                id=node_id,
                kind=kind,
                start=start,
                end=end,
                duration=dur,
                media_leaves=leaves,
            )

            resolved_leaf = build_leaf_dict(row, child_inputs)
            seg = make_segment(node_id, start, end, [resolved_leaf], meta)
            return _WalkResult(
                duration=dur,
                segments=[seg],
                nodes=[resolved_leaf],
                overlays=child_overlays,
                media_leaves=leaves,
                switch_entries=child_sw,
                node_ids=child_nids,
                is_sequence=False,
            )
        finally:
            visited.discard(node_id)

    # Walk from film.root_node_id at t = 0/1
    if film.root_node_id in nodes_by_id:
        root_res = walk_node(film.root_node_id, RationalTime.ZERO)
    else:
        warnings.append(f"Root node '{film.root_node_id}' not found")
        root_res = _WalkResult(duration=RationalTime.ZERO)

    resolved_segments = list(root_res.segments)
    resolved_overlays: list[dict[str, Any]] = list(root_res.overlays)

    # Resolve constraint-anchored overlays from the `overlays` table
    def resolve_anchor_point(
        overlay_id: str,
        ref_node_id: str,
        event_id: Optional[str],
        edge: str,
        offset: RationalTime,
        fallback_offset: Optional[RationalTime],
    ) -> Optional[tuple[RationalTime, str]]:
        ref = resolved_nodes.get(ref_node_id)
        if ref is None:
            # Referenced node is inside an inactive switch option — skip cleanly
            return None

        if event_id:
            ev = get_event_cached(event_id)
            if ev is not None:
                matched_leaf: Optional[_ActiveMediaLeaf] = None
                for leaf in ref.media_leaves:
                    if leaf.asset_id != ev.asset_id:
                        continue
                    if leaf.in_time <= ev.in_time and ev.out_time <= leaf.out_time:
                        matched_leaf = leaf
                        break

                if matched_leaf is not None:
                    ev_point = ev.out_time if edge == "end" else ev.in_time
                    local_offset = (ev_point - matched_leaf.in_time) / matched_leaf.rate
                    timeline_point = matched_leaf.start + local_offset + offset
                    return (timeline_point, "event")

                has_asset_leaf = any(l.asset_id == ev.asset_id for l in ref.media_leaves)
                if has_asset_leaf:
                    warnings.append(
                        f"Overlay '{overlay_id}': event '{event_id}' lies outside active media range under node '{ref_node_id}'"
                    )
                else:
                    warnings.append(
                        f"Overlay '{overlay_id}': no active media leaf for asset '{ev.asset_id}' under node '{ref_node_id}'"
                    )
            else:
                warnings.append(f"Overlay '{overlay_id}': event '{event_id}' not found")

            if fallback_offset is not None:
                return (ref.start + fallback_offset, "fallback")
            base = ref.end if edge == "end" else ref.start
            return (base + offset, "edge")

        base = ref.end if edge == "end" else ref.start
        return (base + offset, "edge")

    overlay_rows = conn.execute("SELECT * FROM overlays ORDER BY layer ASC, id ASC").fetchall()
    for ov_row in overlay_rows:
        overlay_id = str(ov_row["id"])
        start_offset = RationalTime(
            int(ov_row["start_offset_num"]) if ov_row["start_offset_num"] is not None else 0,
            int(ov_row["start_offset_den"]) if ov_row["start_offset_den"] is not None else 1,
        )
        start_fallback = (
            RationalTime(int(ov_row["start_fallback_num"]), int(ov_row["start_fallback_den"]))
            if ov_row["start_fallback_num"] is not None and ov_row["start_fallback_den"] is not None
            else None
        )

        start_point = resolve_anchor_point(
            overlay_id,
            str(ov_row["start_ref_node_id"]),
            ov_row["start_event_id"],
            str(ov_row["start_edge"]) if ov_row["start_edge"] is not None else "start",
            start_offset,
            start_fallback,
        )
        if start_point is None:
            continue
        start_time, anchor_resolved_by = start_point

        explicit_dur = (
            RationalTime(int(ov_row["duration_num"]), int(ov_row["duration_den"]))
            if ov_row["duration_num"] is not None and ov_row["duration_den"] is not None
            else None
        )

        end_time: Optional[RationalTime] = None
        if ov_row["end_ref_node_id"] is not None:
            end_offset = RationalTime(
                int(ov_row["end_offset_num"]) if ov_row["end_offset_num"] is not None else 0,
                int(ov_row["end_offset_den"]) if ov_row["end_offset_den"] is not None else 1,
            )
            end_point = resolve_anchor_point(
                overlay_id,
                str(ov_row["end_ref_node_id"]),
                ov_row["end_event_id"],
                str(ov_row["end_edge"]) if ov_row["end_edge"] is not None else "end",
                end_offset,
                None,
            )
            if end_point is not None:
                end_time = end_point[0]
            elif explicit_dur is not None:
                warnings.append(
                    f"Overlay '{overlay_id}': end_ref_node_id '{ov_row['end_ref_node_id']}' inactive; falling back to duration"
                )
                end_time = start_time + explicit_dur
            else:
                warnings.append(
                    f"Overlay '{overlay_id}': end_ref_node_id '{ov_row['end_ref_node_id']}' inactive and no duration; skipping"
                )
                continue
        elif explicit_dur is not None:
            end_time = start_time + explicit_dur
        else:
            warnings.append(f"Overlay '{overlay_id}' has neither duration nor end_ref_node_id")
            continue

        start_time = start_time.max(RationalTime.ZERO)
        end_time = end_time.max(start_time)
        dur = end_time - start_time

        top_ov_nodes = nodes_by_overlay.get(overlay_id, [])
        if not top_ov_nodes:
            warnings.append(f"Overlay '{overlay_id}' has no attached nodes")
            continue

        ov_resolved_nodes: list[dict[str, Any]] = []
        for n_row in top_ov_nodes:
            n_res = walk_node(str(n_row["id"]), start_time)
            if dur > RationalTime.ZERO and n_res.duration == RationalTime.ZERO:
                stretch_zero_duration_subtree(n_res, start_time, end_time)
            ov_resolved_nodes.extend(n_res.nodes)

        resolved_overlays.append(
            {
                "overlay_id": overlay_id,
                "layer": int(ov_row["layer"]) if ov_row["layer"] is not None else 10,
                "start": start_time.to_dict(),
                "end": end_time.to_dict(),
                "duration": dur.to_dict(),
                "start_seconds": start_time.to_seconds(),
                "end_seconds": end_time.to_seconds(),
                "duration_seconds": dur.to_seconds(),
                "anchor_resolved_by": anchor_resolved_by,
                "nodes": ov_resolved_nodes,
                "meta": _parse_json(ov_row["meta"], {}),
            }
        )

    resolved_overlays.sort(key=lambda o: (int(o["layer"]), str(o["overlay_id"])))

    # Total film duration covers root tree plus any trailing non-color overlays
    total_duration = root_res.duration
    for ov in resolved_overlays:
        if _is_color_only_overlay(ov["nodes"]):
            continue
        ov_end = RationalTime.from_value(ov["end"])
        if ov_end > total_duration:
            total_duration = ov_end

    return {
        "schema_version": film.schema_version,
        "film_id": film.id,
        "fps": film.fps.to_dict(),
        "width": film.width,
        "height": film.height,
        "sample_rate": film.sample_rate,
        "channels": film.channels,
        "target_lufs": film.target_lufs,
        "duration": total_duration.to_dict(),
        "duration_seconds": total_duration.to_seconds(),
        "switches": active_switches,
        "segments": resolved_segments,
        "overlays": resolved_overlays,
        "warnings": warnings,
    }


# ======================================================================
# CLI Entrypoint
# ======================================================================


def _parse_kv_overrides(pairs: Sequence[str], flag_name: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for pair in pairs:
        if "=" not in pair:
            raise ValueError(f"Invalid {flag_name} override '{pair}': expected switch=option")
        k, v = pair.split("=", 1)
        if not k or not v:
            raise ValueError(f"Invalid {flag_name} override '{pair}': switch and option must be non-empty")
        out[k] = v
    return out


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="cutfile.py",
        description="Cutfile (.cut) zero-dependency Python 3 CLI (Sequence + Stack + Switch)",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    p_resolve = subparsers.add_parser("resolve", help="Resolve a .cut file into an exact-rational JSON plan")
    p_resolve.add_argument("file", help="Path to .cut file")
    p_resolve.add_argument(
        "--set",
        "--use",
        dest="set_overrides",
        action="append",
        default=[],
        metavar="SWITCH=OPTION",
        help="Override active option for a switch node (repeatable)",
    )

    p_dump = subparsers.add_parser("dump", help="Dump a .cut file to lossless JSON")
    p_dump.add_argument("file", help="Path to .cut file")
    p_dump.add_argument("out", nargs="?", help="Optional output JSON path (defaults to stdout)")

    p_load = subparsers.add_parser("load", help="Reconstruct a .cut file from lossless JSON")
    p_load.add_argument("input_json", help="Path to input dump JSON file")
    p_load.add_argument("output_cut", help="Path to output .cut file")
    p_load.add_argument("--overwrite", action="store_true", help="Overwrite existing output .cut file")

    args = parser.parse_args(argv)

    if args.command == "resolve":
        switch_overrides = _parse_kv_overrides(args.set_overrides, "--set")
        with Cutfile.open(args.file, read_only=True) as cf:
            plan = resolve_film(cf, switch_overrides)
        print(json.dumps(plan, indent=2))
        return 0

    if args.command == "dump":
        with Cutfile.open(args.file, read_only=True) as cf:
            dumped = cf.dump_json()
        text = json.dumps(dumped, indent=2)
        if args.out:
            Path(args.out).write_text(text + "\n", encoding="utf-8")
        else:
            print(text)
        return 0

    if args.command == "load":
        payload = json.loads(Path(args.input_json).read_text(encoding="utf-8"))
        with Cutfile.load_json(args.output_cut, payload, overwrite=args.overwrite):
            pass
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
