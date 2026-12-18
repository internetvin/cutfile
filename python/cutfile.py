#!/usr/bin/env python3
"""
Zero-dependency Python 3 SDK for Cutfile (.cut) Computational Film Format v1.

Uses only the Python standard library (sqlite3, fractions.Fraction, hashlib,
json, dataclasses) so AI/ML pipelines (Whisper, PyTorch, ComfyUI, video/audio
generation scripts) on Windows, Linux, and macOS can natively read, create,
query, mutate, and resolve .cut files with exact rational time parity against
the TypeScript and Swift implementations.

CLI usage:
    python3 cutfile/python/cutfile.py resolve <file.cut> [--take k=v] [--branch k=v] [--node k=v]
"""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from fractions import Fraction
import hashlib
import json
import math
from pathlib import Path
import sqlite3
import sys
from typing import Any, Iterator, Mapping, Optional, Sequence, Union
import uuid

CUTFILE_APP_ID = 0x43555431  # 1129665585 ("CUT1")
CUTFILE_USER_VERSION = 1
CUTFILE_SCHEMA_VERSION = "cutfile/v1"

SCHEMA_SQL = """\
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
    "sequences",
    "spans",
    "takes",
    "branch_points",
    "branches",
    "sequence_items",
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
    if not isinstance(raw, str) or not raw:
        return fallback
    return json.loads(raw)


def _dump_json(obj: Any) -> str:
    return json.dumps({} if obj is None else obj, separators=(",", ":"))


def _round_half_away_from_zero(num: int, den: int) -> int:
    """Exact integer half-away-from-zero rounding of num/den (den > 0).

    Matches TypeScript BigInt and Swift Int64 rounding:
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
    root_sequence_id: str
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
            "root_sequence_id": self.root_sequence_id,
            "width": self.width,
            "height": self.height,
            "fps": self.fps.to_list(),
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
            "fps": self.fps.to_list() if self.fps is not None else None,
            "sample_rate": self.sample_rate,
            "channels": self.channels,
            "color_space": self.color_space,
            "duration": self.duration.to_list() if self.duration is not None else None,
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
            "in": self.in_time.to_list(),
            "out": self.out_time.to_list(),
            "meta": self.meta,
        }


@dataclass
class NodeSpec:
    id: str
    kind: str
    layer: int = 0
    asset_id: Optional[str] = None
    in_time: Optional[RationalTime] = None
    out_time: Optional[RationalTime] = None
    rate: RationalTime = field(default_factory=lambda: RationalTime.ONE)
    op_name: Optional[str] = None
    params: dict[str, Any] = field(default_factory=dict)
    inputs: list["NodeSpec"] = field(default_factory=list)
    meta: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.in_time is not None:
            self.in_time = RationalTime.from_value(self.in_time)
        if self.out_time is not None:
            self.out_time = RationalTime.from_value(self.out_time)
        self.rate = RationalTime.from_value(self.rate)
        self.inputs = [_coerce_node(n) for n in self.inputs]


@dataclass
class OverlaySpec:
    id: str
    start_ref_span_id: str
    node: NodeSpec
    layer: int = 10
    start_event_id: Optional[str] = None
    start_edge: str = "start"
    start_offset: RationalTime = field(default_factory=lambda: RationalTime.ZERO)
    start_fallback_offset: Optional[RationalTime] = None
    duration: Optional[RationalTime] = None
    end_ref_span_id: Optional[str] = None
    end_event_id: Optional[str] = None
    end_edge: Optional[str] = None
    end_offset: RationalTime = field(default_factory=lambda: RationalTime.ZERO)
    meta: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.node = _coerce_node(self.node)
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
        return NodeSpec(
            id=str(spec["id"]),
            kind=str(spec["kind"]),
            layer=int(spec.get("layer", 0)),
            asset_id=spec.get("asset_id"),
            in_time=RationalTime.from_value(raw_in) if raw_in is not None else None,
            out_time=RationalTime.from_value(raw_out) if raw_out is not None else None,
            rate=RationalTime.from_value(spec.get("rate", RationalTime.ONE)),
            op_name=spec.get("op_name"),
            params=dict(spec.get("params") or {}),
            inputs=[_coerce_node(c) for c in (spec.get("inputs") or [])],
            meta=dict(spec.get("meta") or {}),
        )
    raise TypeError(f"Expected NodeSpec or dict, got {type(spec).__name__}")


class Cutfile:
    """Native Python SQLite wrapper for reading, creating, querying, and mutating .cut files."""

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
        root_sequence_id: str = "seq_main",
        *,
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
    ) -> "Cutfile":
        """Create a new .cut file (or ':memory:') initialized with the Cutfile v1 schema."""
        path_str = str(path)
        if path_str != ":memory:":
            p = Path(path_str)
            if p.exists():
                if overwrite:
                    p.unlink()
                else:
                    raise FileExistsError(f"Cutfile file already exists: '{path_str}' (pass overwrite=True to replace)")
            p.parent.mkdir(parents=True, exist_ok=True)

        if isinstance(film_id, FilmConfig):
            cfg = film_id
        elif isinstance(film_id, Mapping):
            cfg = FilmConfig(
                id=str(film_id["id"]),
                root_sequence_id=str(film_id.get("root_sequence_id", root_sequence_id)),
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
                root_sequence_id=root_sequence_id,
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
                    id, schema_version, root_sequence_id,
                    width, height, fps_num, fps_den, color_space,
                    sample_rate, channels, target_lufs, meta
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    cfg.id,
                    cfg.schema_version,
                    cfg.root_sequence_id,
                    cfg.width,
                    cfg.height,
                    cfg.fps.num,
                    cfg.fps.den,
                    cfg.color_space,
                    cfg.sample_rate,
                    cfg.channels,
                    cfg.target_lufs,
                    _dump_json(cfg.meta),
                ),
            )
            conn.execute(
                "INSERT OR IGNORE INTO sequences (id, meta) VALUES (?, '{}')",
                (cfg.root_sequence_id,),
            )
        except Exception:
            conn.close()
            raise

        return cls(conn, path_str, read_only=False)

    @classmethod
    def open(cls, path: Union[str, Path], read_only: bool = False) -> "Cutfile":
        """Open an existing .cut file and validate its CUT1 application_id and user_version."""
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
        sp = f"rxd_sp_{self._savepoint_seq}"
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
            meta.pop(_HEAD_REVISION_META_KEY, None)
        return FilmConfig(
            id=str(row["id"]),
            schema_version=str(row["schema_version"]),
            root_sequence_id=str(row["root_sequence_id"]),
            width=int(row["width"]),
            height=int(row["height"]),
            fps=RationalTime(int(row["fps_num"]), int(row["fps_den"])),
            color_space=str(row["color_space"]),
            sample_rate=int(row["sample_rate"]),
            channels=int(row["channels"]),
            target_lufs=float(row["target_lufs"]),
            meta=meta,
        )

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
    # Assets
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
                _dump_json(a.meta),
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
        if asset.kind != "3d" or (asset.engine and asset.engine != "blender"):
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
                _dump_json(ev.meta),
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
    # Sequences, Spans, Takes, Branch Points, Branches
    # ------------------------------------------------------------------

    def put_sequence(self, sequence_id: str, meta: Optional[Mapping[str, Any]] = None) -> None:
        self.conn.execute(
            """
            INSERT INTO sequences (id, meta) VALUES (?, ?)
            ON CONFLICT(id) DO UPDATE SET meta = excluded.meta
            """,
            (sequence_id, _dump_json(meta)),
        )

    def append_sequence_item(
        self,
        sequence_id: str,
        item_kind: str,
        item_id: str,
        ord: Optional[int] = None,
    ) -> int:
        if ord is None:
            row = self.conn.execute(
                "SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM sequence_items WHERE sequence_id = ?",
                (sequence_id,),
            ).fetchone()
            next_ord = int(row["next_ord"])
        else:
            next_ord = int(ord)

        self.conn.execute(
            """
            INSERT INTO sequence_items (sequence_id, ord, item_kind, item_id)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(sequence_id, ord) DO UPDATE SET
                item_kind = excluded.item_kind,
                item_id = excluded.item_id
            """,
            (sequence_id, next_ord, item_kind, item_id),
        )
        return next_ord

    def put_span(
        self,
        span_id: str,
        active_take_id: str,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        self.conn.execute(
            """
            INSERT INTO spans (id, active_take_id, meta) VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                active_take_id = excluded.active_take_id,
                meta = excluded.meta
            """,
            (span_id, active_take_id, _dump_json(meta)),
        )

    def put_take(
        self,
        span_id: str,
        take_id: str,
        duration: RationalInput,
        nodes: Sequence[Union[NodeSpec, Mapping[str, Any]]],
        meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        dur = RationalTime.from_value(duration)
        coerced_nodes = [_coerce_node(n) for n in nodes]
        with self.transaction():
            self.conn.execute(
                """
                INSERT INTO takes (id, span_id, duration_num, duration_den, meta)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(span_id, id) DO UPDATE SET
                    duration_num = excluded.duration_num,
                    duration_den = excluded.duration_den,
                    meta = excluded.meta
                """,
                (take_id, span_id, dur.num, dur.den, _dump_json(meta)),
            )
            self.conn.execute(
                "DELETE FROM nodes WHERE owner_kind = 'take' AND span_id = ? AND take_id = ?",
                (span_id, take_id),
            )
            for idx, node in enumerate(coerced_nodes):
                self._insert_node_tree("take", idx, node, span_id=span_id, take_id=take_id)

    def set_active_take(self, span_id: str, take_id: str) -> None:
        exists = self.conn.execute(
            "SELECT 1 FROM takes WHERE span_id = ? AND id = ?",
            (span_id, take_id),
        ).fetchone()
        if exists is None:
            raise ValueError(f"Take '{take_id}' does not exist on span '{span_id}'")
        self.conn.execute(
            "UPDATE spans SET active_take_id = ? WHERE id = ?",
            (take_id, span_id),
        )

    def put_branch_point(
        self,
        branch_point_id: str,
        active_branch_id: str,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        self.conn.execute(
            """
            INSERT INTO branch_points (id, active_branch_id, meta) VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                active_branch_id = excluded.active_branch_id,
                meta = excluded.meta
            """,
            (branch_point_id, active_branch_id, _dump_json(meta)),
        )

    def put_branch(
        self,
        branch_point_id: str,
        branch_id: str,
        sequence_id: str,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        with self.transaction():
            self.conn.execute(
                "INSERT OR IGNORE INTO sequences (id, meta) VALUES (?, '{}')",
                (sequence_id,),
            )
            self.conn.execute(
                """
                INSERT INTO branches (id, branch_point_id, sequence_id, meta)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(branch_point_id, id) DO UPDATE SET
                    sequence_id = excluded.sequence_id,
                    meta = excluded.meta
                """,
                (branch_id, branch_point_id, sequence_id, _dump_json(meta)),
            )

    def set_active_branch(self, branch_point_id: str, branch_id: str) -> None:
        exists = self.conn.execute(
            "SELECT 1 FROM branches WHERE branch_point_id = ? AND id = ?",
            (branch_point_id, branch_id),
        ).fetchone()
        if exists is None:
            raise ValueError(f"Branch '{branch_id}' does not exist on branch_point '{branch_point_id}'")
        self.conn.execute(
            "UPDATE branch_points SET active_branch_id = ? WHERE id = ?",
            (branch_id, branch_point_id),
        )

    def set_active_node_take(self, choice_node_id: str, take_node_id: str) -> None:
        """Atomically switch the active take on any universal `choice` node."""
        row = self.conn.execute(
            "SELECT kind, params FROM nodes WHERE id = ?",
            (choice_node_id,),
        ).fetchone()
        if row is None or str(row["kind"]) != "choice":
            raise ValueError(f"Choice node '{choice_node_id}' not found")
        child = self.conn.execute(
            "SELECT id FROM nodes WHERE parent_node_id = ? AND id = ?",
            (choice_node_id, take_node_id),
        ).fetchone()
        if child is None:
            raise ValueError(f"Take '{take_node_id}' does not exist on choice node '{choice_node_id}'")
        params = _parse_json(row["params"], {})
        if not isinstance(params, dict):
            params = {}
        params["active"] = take_node_id
        self.conn.execute(
            "UPDATE nodes SET params = ? WHERE id = ?",
            (_dump_json(params), choice_node_id),
        )

    # ------------------------------------------------------------------
    # Overlays
    # ------------------------------------------------------------------

    def put_overlay(
        self,
        overlay: Union[OverlaySpec, Mapping[str, Any], str],
        *,
        layer: int = 10,
        start_ref_span_id: Optional[str] = None,
        start_event_id: Optional[str] = None,
        start_edge: str = "start",
        start_offset: RationalInput = (0, 1),
        start_fallback_offset: Optional[RationalInput] = None,
        duration: Optional[RationalInput] = None,
        end_ref_span_id: Optional[str] = None,
        end_event_id: Optional[str] = None,
        end_edge: Optional[str] = None,
        end_offset: RationalInput = (0, 1),
        node: Optional[Union[NodeSpec, Mapping[str, Any]]] = None,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        if isinstance(overlay, OverlaySpec):
            ov = overlay
        elif isinstance(overlay, Mapping):
            ov = OverlaySpec(
                id=str(overlay["id"]),
                layer=int(overlay.get("layer", 10)),
                start_ref_span_id=str(overlay["start_ref_span_id"]),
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
                end_ref_span_id=overlay.get("end_ref_span_id"),
                end_event_id=overlay.get("end_event_id"),
                end_edge=overlay.get("end_edge"),
                end_offset=RationalTime.from_value(overlay.get("end_offset", RationalTime.ZERO)),
                node=_coerce_node(overlay["node"]),
                meta=dict(overlay.get("meta") or {}),
            )
        else:
            if start_ref_span_id is None or node is None:
                raise ValueError("start_ref_span_id and node are required")
            ov = OverlaySpec(
                id=str(overlay),
                layer=layer,
                start_ref_span_id=start_ref_span_id,
                start_event_id=start_event_id,
                start_edge=start_edge,
                start_offset=RationalTime.from_value(start_offset),
                start_fallback_offset=(
                    RationalTime.from_value(start_fallback_offset)
                    if start_fallback_offset is not None
                    else None
                ),
                duration=RationalTime.from_value(duration) if duration is not None else None,
                end_ref_span_id=end_ref_span_id,
                end_event_id=end_event_id,
                end_edge=end_edge,
                end_offset=RationalTime.from_value(end_offset),
                node=_coerce_node(node),
                meta=dict(meta or {}),
            )

        with self.transaction():
            self.conn.execute(
                """
                INSERT INTO overlays (
                    id, layer,
                    start_ref_span_id, start_event_id, start_edge,
                    start_offset_num, start_offset_den,
                    start_fallback_num, start_fallback_den,
                    duration_num, duration_den,
                    end_ref_span_id, end_event_id, end_edge,
                    end_offset_num, end_offset_den,
                    meta
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    layer = excluded.layer,
                    start_ref_span_id = excluded.start_ref_span_id,
                    start_event_id = excluded.start_event_id,
                    start_edge = excluded.start_edge,
                    start_offset_num = excluded.start_offset_num,
                    start_offset_den = excluded.start_offset_den,
                    start_fallback_num = excluded.start_fallback_num,
                    start_fallback_den = excluded.start_fallback_den,
                    duration_num = excluded.duration_num,
                    duration_den = excluded.duration_den,
                    end_ref_span_id = excluded.end_ref_span_id,
                    end_event_id = excluded.end_event_id,
                    end_edge = excluded.end_edge,
                    end_offset_num = excluded.end_offset_num,
                    end_offset_den = excluded.end_offset_den,
                    meta = excluded.meta
                """,
                (
                    ov.id,
                    ov.layer,
                    ov.start_ref_span_id,
                    ov.start_event_id,
                    ov.start_edge,
                    ov.start_offset.num,
                    ov.start_offset.den,
                    ov.start_fallback_offset.num if ov.start_fallback_offset is not None else None,
                    ov.start_fallback_offset.den if ov.start_fallback_offset is not None else None,
                    ov.duration.num if ov.duration is not None else None,
                    ov.duration.den if ov.duration is not None else None,
                    ov.end_ref_span_id,
                    ov.end_event_id,
                    ov.end_edge,
                    ov.end_offset.num,
                    ov.end_offset.den,
                    _dump_json(ov.meta),
                ),
            )
            self.conn.execute(
                "DELETE FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ?",
                (ov.id,),
            )
            self._insert_node_tree("overlay", 0, ov.node, overlay_id=ov.id)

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
                _dump_json(lk.meta),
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
            (_dump_json(meta), str(row["id"])),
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
        """Snapshot the 11 graph tables into the revisions table and return its summary."""
        rev_id = f"rev_{uuid.uuid4().hex[:12]}"
        created_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
        meta_dict = dict(meta or {})

        with self.transaction():
            parent_id = self.get_head_revision_id()

            snapshot: dict[str, list[dict[str, Any]]] = {}
            for table in _REVISION_TABLES:
                rows = self.conn.execute(f"SELECT * FROM {table} ORDER BY rowid ASC").fetchall()
                if table == "film":
                    cleaned: list[dict[str, Any]] = []
                    for r in rows:
                        rec = dict(r)
                        film_meta = _parse_json(rec.get("meta"), {})
                        if isinstance(film_meta, dict) and _HEAD_REVISION_META_KEY in film_meta:
                            film_meta.pop(_HEAD_REVISION_META_KEY, None)
                            rec["meta"] = _dump_json(film_meta)
                        cleaned.append(rec)
                    snapshot[table] = cleaned
                else:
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
                    _dump_json(meta_dict),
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
        """Atomically restore the 11 graph tables from the given revision snapshot."""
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
        # PRAGMA foreign_keys must be toggled outside any active transaction in SQLite.
        self.conn.execute("PRAGMA foreign_keys = OFF;")
        try:
            with self.transaction():
                for table in _REVISION_TABLES:
                    self.conn.execute(f"DELETE FROM {table}")
                for table in _REVISION_TABLES:
                    table_rows = snapshot.get(table) or []
                    for rec in table_rows:
                        rec_copy = dict(rec)
                        if table == "film" and "meta" in rec_copy:
                            film_meta = _parse_json(rec_copy.get("meta"), {})
                            if isinstance(film_meta, dict) and _HEAD_REVISION_META_KEY in film_meta:
                                film_meta.pop(_HEAD_REVISION_META_KEY, None)
                                rec_copy["meta"] = _dump_json(film_meta)
                        cols = list(rec_copy.keys())
                        col_list = ", ".join(f'"{c}"' for c in cols)
                        placeholders = ", ".join("?" for _ in cols)
                        self.conn.execute(
                            f"INSERT INTO {table} ({col_list}) VALUES ({placeholders})",
                            [rec_copy[c] for c in cols],
                        )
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
    # Internal node tree helper
    # ------------------------------------------------------------------

    def _insert_node_tree(
        self,
        owner_kind: str,
        ord: int,
        node: NodeSpec,
        *,
        span_id: Optional[str] = None,
        take_id: Optional[str] = None,
        overlay_id: Optional[str] = None,
        parent_node_id: Optional[str] = None,
    ) -> None:
        self.conn.execute(
            """
            INSERT INTO nodes (
                id, owner_kind, span_id, take_id, overlay_id, parent_node_id, ord,
                kind, layer, asset_id, in_num, in_den, out_num, out_den,
                rate_num, rate_den, op_name, params, meta
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                node.id,
                owner_kind,
                span_id,
                take_id,
                overlay_id,
                parent_node_id,
                ord,
                node.kind,
                node.layer,
                node.asset_id,
                node.in_time.num if node.in_time is not None else None,
                node.in_time.den if node.in_time is not None else None,
                node.out_time.num if node.out_time is not None else None,
                node.out_time.den if node.out_time is not None else None,
                node.rate.num,
                node.rate.den,
                node.op_name,
                _dump_json(node.params),
                _dump_json(node.meta),
            ),
        )
        for idx, child in enumerate(node.inputs):
            self._insert_node_tree("node", idx, child, parent_node_id=node.id)


# ======================================================================
# Deterministic Semantic Resolver (100% parity with TypeScript & Swift)
# ======================================================================


@dataclass
class _ActiveSpanContext:
    span_id: str
    start: RationalTime
    end: RationalTime
    nodes: list[dict[str, Any]]


def _find_media_node_for_asset(
    nodes: Sequence[dict[str, Any]],
    asset_id: str,
) -> Optional[dict[str, Any]]:
    """Recursively search a node DAG for a `media` node referencing `asset_id`."""
    for n in nodes:
        if n["kind"] == "media" and n["asset_id"] == asset_id and n["in"] is not None:
            return n
        inputs = n.get("inputs") or []
        if inputs:
            found = _find_media_node_for_asset(inputs, asset_id)
            if found is not None:
                return found
    return None


def resolve_film(
    file: Cutfile,
    take_overrides: Optional[Mapping[str, str]] = None,
    branch_overrides: Optional[Mapping[str, str]] = None,
    node_overrides: Optional[Mapping[str, str]] = None,
) -> dict[str, Any]:
    """Deterministic semantic resolver for Cutfile (.cut).

    Compiles active takes, active branches (with optional in-memory overrides),
    and relative span/event anchors into a flat, exact-rational evaluation plan
    matching the TypeScript and Swift resolvers.
    """
    conn = file.conn
    film = file.get_film()
    t_overrides = dict(take_overrides or {})
    b_overrides = dict(branch_overrides or {})
    n_overrides = dict(node_overrides or {})

    warnings: list[str] = []
    branch_choices: list[dict[str, Any]] = []
    node_choices: list[dict[str, Any]] = []
    seen_choices: set[str] = set()
    resolved_spans: list[dict[str, Any]] = []
    span_map: dict[str, _ActiveSpanContext] = {}

    def load_node_tree(row: sqlite3.Row) -> dict[str, Any]:
        node_id = str(row["id"])
        kind = str(row["kind"])
        params = _parse_json(row["params"], {})
        meta = _parse_json(row["meta"], {})
        children = conn.execute(
            "SELECT * FROM nodes WHERE owner_kind = 'node' AND parent_node_id = ? ORDER BY ord ASC",
            (node_id,),
        ).fetchall()

        # Universal Take Stack (`kind = 'choice'`): unwrap transparently to its active child take
        if kind == "choice" and children:
            if node_id in n_overrides:
                requested_id = n_overrides[node_id]
            elif isinstance(params, dict) and isinstance(params.get("active"), str):
                requested_id = params["active"]
            else:
                requested_id = str(children[0]["id"])
            chosen_row = next((c for c in children if str(c["id"]) == requested_id), children[0])
            chosen_id = str(chosen_row["id"])

            if node_id not in seen_choices:
                seen_choices.add(node_id)
                if isinstance(params, dict) and isinstance(params.get("label"), str):
                    choice_label = params["label"]
                elif isinstance(meta, dict) and isinstance(meta.get("label"), str):
                    choice_label = meta["label"]
                else:
                    choice_label = node_id

                available_takes: list[dict[str, Any]] = []
                for c in children:
                    cm = _parse_json(c["meta"], {})
                    cp = _parse_json(c["params"], {})
                    if isinstance(cm, dict) and isinstance(cm.get("label"), str):
                        take_label = cm["label"]
                    elif isinstance(cp, dict) and isinstance(cp.get("title"), str):
                        take_label = cp["title"]
                    else:
                        take_label = str(c["id"])
                    available_takes.append(
                        {
                            "id": str(c["id"]),
                            "label": take_label,
                            "kind": str(c["kind"]),
                        }
                    )

                node_choices.append(
                    {
                        "choice_node_id": node_id,
                        "label": choice_label,
                        "active_take_id": chosen_id,
                        "available_takes": available_takes,
                    }
                )

            resolved_child = load_node_tree(chosen_row)
            child_meta = dict(resolved_child.get("meta") or {})
            child_meta["choice_node_id"] = node_id
            child_meta["choice_take_id"] = chosen_id
            resolved_child["meta"] = child_meta
            return resolved_child

        t_in = (
            RationalTime(int(row["in_num"]), int(row["in_den"])).to_list()
            if row["in_num"] is not None and row["in_den"] is not None
            else None
        )
        t_out = (
            RationalTime(int(row["out_num"]), int(row["out_den"])).to_list()
            if row["out_num"] is not None and row["out_den"] is not None
            else None
        )
        rate = RationalTime(
            int(row["rate_num"]) if row["rate_num"] is not None else 1,
            int(row["rate_den"]) if row["rate_den"] is not None else 1,
        ).to_list()

        lock_entry = file.get_latest_lock(node_id)
        return {
            "id": node_id,
            "kind": kind,
            "layer": int(row["layer"]) if row["layer"] is not None else 0,
            "asset_id": row["asset_id"],
            "in": t_in,
            "out": t_out,
            "rate": rate,
            "op_name": row["op_name"],
            "params": params,
            "inputs": [load_node_tree(c) for c in children],
            "lock": lock_entry.to_dict() if lock_entry is not None else None,
            "meta": meta,
        }

    cursor = RationalTime.ZERO
    visited_sequences: set[str] = set()

    def walk_sequence(sequence_id: str) -> None:
        nonlocal cursor
        if sequence_id in visited_sequences:
            raise ValueError(f"Cycle detected in Cutfile sequences at '{sequence_id}'")
        visited_sequences.add(sequence_id)
        try:
            items = conn.execute(
                "SELECT item_kind, item_id FROM sequence_items WHERE sequence_id = ? ORDER BY ord ASC",
                (sequence_id,),
            ).fetchall()

            for item in items:
                item_kind = str(item["item_kind"])
                item_id = str(item["item_id"])

                if item_kind == "span":
                    span_row = conn.execute(
                        "SELECT * FROM spans WHERE id = ?",
                        (item_id,),
                    ).fetchone()
                    if span_row is None:
                        warnings.append(f"Missing span '{item_id}' in sequence '{sequence_id}'")
                        continue

                    span_id = str(span_row["id"])
                    take_id = t_overrides.get(span_id, str(span_row["active_take_id"]))
                    take_row = conn.execute(
                        "SELECT * FROM takes WHERE span_id = ? AND id = ?",
                        (span_id, take_id),
                    ).fetchone()
                    if take_row is None:
                        raise ValueError(f"Active take '{take_id}' not found on span '{span_id}'")

                    duration = RationalTime(int(take_row["duration_num"]), int(take_row["duration_den"]))
                    start = cursor
                    end = cursor + duration
                    cursor = end

                    top_nodes = conn.execute(
                        "SELECT * FROM nodes WHERE owner_kind = 'take' AND span_id = ? AND take_id = ? ORDER BY ord ASC",
                        (span_id, take_id),
                    ).fetchall()
                    nodes = [load_node_tree(r) for r in top_nodes]

                    resolved_spans.append(
                        {
                            "span_id": span_id,
                            "take_id": take_id,
                            "sequence_id": sequence_id,
                            "start": start.to_list(),
                            "end": end.to_list(),
                            "duration": duration.to_list(),
                            "nodes": nodes,
                            "meta": _parse_json(span_row["meta"], {}),
                            "take_meta": _parse_json(take_row["meta"], {}),
                        }
                    )
                    span_map[span_id] = _ActiveSpanContext(
                        span_id=span_id,
                        start=start,
                        end=end,
                        nodes=nodes,
                    )

                elif item_kind == "branch_point":
                    bp_row = conn.execute(
                        "SELECT * FROM branch_points WHERE id = ?",
                        (item_id,),
                    ).fetchone()
                    if bp_row is None:
                        warnings.append(f"Missing branch_point '{item_id}' in sequence '{sequence_id}'")
                        continue

                    bp_id = str(bp_row["id"])
                    branch_id = b_overrides.get(bp_id, str(bp_row["active_branch_id"]))
                    all_branches = conn.execute(
                        "SELECT id, sequence_id FROM branches WHERE branch_point_id = ? ORDER BY id ASC",
                        (bp_id,),
                    ).fetchall()
                    chosen = next((b for b in all_branches if str(b["id"]) == branch_id), None)
                    if chosen is None:
                        raise ValueError(f"Active branch '{branch_id}' not found on branch_point '{bp_id}'")

                    chosen_seq_id = str(chosen["sequence_id"])
                    branch_choices.append(
                        {
                            "branch_point_id": bp_id,
                            "branch_id": str(chosen["id"]),
                            "sequence_id": chosen_seq_id,
                            "available_branches": [str(b["id"]) for b in all_branches],
                        }
                    )
                    walk_sequence(chosen_seq_id)
        finally:
            visited_sequences.discard(sequence_id)

    walk_sequence(film.root_sequence_id)

    def resolve_anchor_point(
        overlay_id: str,
        ref_span_id: str,
        event_id: Optional[str],
        edge: str,
        offset: RationalTime,
        fallback_offset: Optional[RationalTime],
    ) -> Optional[tuple[RationalTime, str]]:
        span_ctx = span_map.get(ref_span_id)
        if span_ctx is None:
            # Referenced span is on an inactive branch — overlay cleanly drops out
            return None

        if event_id:
            ev = file.get_event(event_id)
            if ev is not None:
                media_node = _find_media_node_for_asset(span_ctx.nodes, ev.asset_id)
                if media_node is not None and media_node["in"] is not None:
                    media_in = RationalTime.from_value(media_node["in"])
                    rate = RationalTime.from_value(media_node["rate"])
                    ev_point = ev.out_time if edge == "end" else ev.in_time
                    rel_in_media = (ev_point - media_in) / rate
                    timeline_point = span_ctx.start + rel_in_media + offset

                    # Check whether event lies inside the active trimmed span
                    unshifted = span_ctx.start + rel_in_media
                    if span_ctx.start <= unshifted <= span_ctx.end:
                        return (timeline_point.max(RationalTime.ZERO), "event")
                    warnings.append(
                        f"Overlay '{overlay_id}': event '{event_id}' lies outside active take of span '{ref_span_id}'; using fallback"
                    )
                else:
                    warnings.append(
                        f"Overlay '{overlay_id}': no media node for asset '{ev.asset_id}' in span '{ref_span_id}'; using fallback"
                    )
            else:
                warnings.append(f"Overlay '{overlay_id}': event '{event_id}' not found; using fallback")

            if fallback_offset is not None:
                return ((span_ctx.start + fallback_offset).max(RationalTime.ZERO), "fallback")
            return None

        base = span_ctx.end if edge == "end" else span_ctx.start
        return ((base + offset).max(RationalTime.ZERO), "span_edge")

    overlay_rows = conn.execute("SELECT * FROM overlays ORDER BY layer ASC, id ASC").fetchall()
    resolved_overlays: list[dict[str, Any]] = []

    for row in overlay_rows:
        overlay_id = str(row["id"])
        start_offset = RationalTime(
            int(row["start_offset_num"]) if row["start_offset_num"] is not None else 0,
            int(row["start_offset_den"]) if row["start_offset_den"] is not None else 1,
        )
        start_fallback = (
            RationalTime(int(row["start_fallback_num"]), int(row["start_fallback_den"]))
            if row["start_fallback_num"] is not None and row["start_fallback_den"] is not None
            else None
        )

        start_point = resolve_anchor_point(
            overlay_id,
            str(row["start_ref_span_id"]),
            row["start_event_id"],
            str(row["start_edge"]) if row["start_edge"] is not None else "start",
            start_offset,
            start_fallback,
        )
        if start_point is None:
            continue
        start_time, anchor_source = start_point

        if row["duration_num"] is not None and row["duration_den"] is not None:
            dur_val = RationalTime(int(row["duration_num"]), int(row["duration_den"]))
            end_time = start_time + dur_val
        elif row["end_ref_span_id"]:
            end_offset = RationalTime(
                int(row["end_offset_num"]) if row["end_offset_num"] is not None else 0,
                int(row["end_offset_den"]) if row["end_offset_den"] is not None else 1,
            )
            end_point = resolve_anchor_point(
                overlay_id,
                str(row["end_ref_span_id"]),
                row["end_event_id"],
                str(row["end_edge"]) if row["end_edge"] is not None else "end",
                end_offset,
                None,
            )
            if end_point is None:
                continue
            end_time = end_point[0]
        else:
            warnings.append(f"Overlay '{overlay_id}' has neither duration nor end_ref_span_id")
            continue

        if end_time <= start_time:
            warnings.append(f"Overlay '{overlay_id}' resolved to non-positive duration; skipping")
            continue

        node_row = conn.execute(
            "SELECT * FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ? ORDER BY ord ASC LIMIT 1",
            (overlay_id,),
        ).fetchone()
        if node_row is None:
            warnings.append(f"Overlay '{overlay_id}' has no attached node")
            continue

        dur = end_time - start_time
        resolved_overlays.append(
            {
                "overlay_id": overlay_id,
                "layer": int(row["layer"]) if row["layer"] is not None else 10,
                "start": start_time.to_list(),
                "end": end_time.to_list(),
                "duration": dur.to_list(),
                "anchor_source": anchor_source,
                "node": load_node_tree(node_row),
                "meta": _parse_json(row["meta"], {}),
            }
        )

    # Total film duration covers main sequence and any trailing media/code overlays (not global color-grade passes)
    total_duration = cursor
    for ov in resolved_overlays:
        node = ov["node"]
        if (
            node.get("kind") == "op"
            and isinstance(node.get("op_name"), str)
            and node["op_name"].startswith("color.")
        ):
            continue
        ov_end = RationalTime.from_value(ov["end"])
        if ov_end > total_duration:
            total_duration = ov_end

    plan: dict[str, Any] = {
        "schema_version": film.schema_version,
        "film_id": film.id,
        "output": {
            "width": film.width,
            "height": film.height,
            "fps": film.fps.to_list(),
            "color_space": film.color_space,
            "sample_rate": film.sample_rate,
            "channels": film.channels,
            "target_lufs": film.target_lufs,
        },
        "duration": total_duration.to_list(),
        "duration_seconds": total_duration.to_seconds(),
        "branch_choices": branch_choices,
    }
    if node_choices:
        plan["node_choices"] = node_choices
    plan["spans"] = resolved_spans
    plan["overlays"] = resolved_overlays
    plan["warnings"] = warnings
    plan["meta"] = film.meta
    return plan


# ======================================================================
# CLI Entrypoint
# ======================================================================


def _parse_kv_overrides(pairs: Sequence[str], flag_name: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for pair in pairs:
        if "=" not in pair:
            raise ValueError(f"Invalid {flag_name} override '{pair}': expected key=value")
        k, v = pair.split("=", 1)
        if not k or not v:
            raise ValueError(f"Invalid {flag_name} override '{pair}': key and value must be non-empty")
        out[k] = v
    return out


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="cutfile.py",
        description="Cutfile (.cut) zero-dependency Python 3 CLI",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    p_resolve = subparsers.add_parser("resolve", help="Resolve a .cut file into an exact-rational JSON plan")
    p_resolve.add_argument("file", help="Path to .cut file")
    p_resolve.add_argument(
        "--take",
        action="append",
        default=[],
        metavar="SPAN=TAKE",
        help="Override active take for a span (repeatable)",
    )
    p_resolve.add_argument(
        "--branch",
        action="append",
        default=[],
        metavar="BRANCH_POINT=BRANCH",
        help="Override active branch for a branch point (repeatable)",
    )
    p_resolve.add_argument(
        "--node",
        action="append",
        default=[],
        metavar="CHOICE=TAKE",
        help="Override active take for a choice node (repeatable)",
    )

    args = parser.parse_args(argv)

    if args.command == "resolve":
        take_overrides = _parse_kv_overrides(args.take, "--take")
        branch_overrides = _parse_kv_overrides(args.branch, "--branch")
        node_overrides = _parse_kv_overrides(args.node, "--node")
        with Cutfile.open(args.file, read_only=True) as rxd:
            plan = resolve_film(
                rxd,
                take_overrides=take_overrides,
                branch_overrides=branch_overrides,
                node_overrides=node_overrides,
            )
        print(json.dumps(plan, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
