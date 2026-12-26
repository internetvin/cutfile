//! Core data types and error definitions for the Cutfile (`.cut`) format
//! (`Sequence + Stack + Switch`).
//!
//! All serialized JSON field names match `SPEC.md` 1:1 for cross-language
//! parity across TypeScript, Python, Rust, and Swift.

use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;

use crate::rational::RationalTime;

/// SQLite `PRAGMA application_id` magic constant: ASCII `"CUT1"` (`0x43555431`).
pub const CUTFILE_APP_ID: i32 = 0x4355_5431;
/// SQLite `PRAGMA user_version` for Cutfile.
pub const CUTFILE_USER_VERSION: i32 = 1;
/// Default schema version string stored in the `film` table.
pub const CUTFILE_SCHEMA_VERSION: &str = "cutfile/v1";

/// Returns an empty JSON object `{}` for `meta` / `params` defaults.
pub fn empty_json_object() -> Value {
    Value::Object(Map::new())
}

fn default_rate() -> RationalTime {
    RationalTime::ONE
}

fn default_overlay_layer() -> i32 {
    10
}

/// Errors produced by `cutfile-core`.
#[derive(Debug, Error)]
pub enum CutfileError {
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("Invalid Cutfile header: {0}")]
    InvalidHeader(String),

    #[error("Not found: {0}")]
    NotFound(String),

    #[error("Cutfile resolution error: {0}")]
    Resolution(String),

    #[error("Invalid Cutfile data: {0}")]
    InvalidData(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetKind {
    Video,
    Audio,
    Av,
    Image,
    Code,
    #[serde(rename = "3d")]
    ThreeD,
    Font,
    Lut,
}

impl AssetKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Video => "video",
            Self::Audio => "audio",
            Self::Av => "av",
            Self::Image => "image",
            Self::Code => "code",
            Self::ThreeD => "3d",
            Self::Font => "font",
            Self::Lut => "lut",
        }
    }
}

impl fmt::Display for AssetKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for AssetKind {
    type Err = CutfileError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "video" => Ok(Self::Video),
            "audio" => Ok(Self::Audio),
            "av" => Ok(Self::Av),
            "image" => Ok(Self::Image),
            "code" => Ok(Self::Code),
            "3d" => Ok(Self::ThreeD),
            "font" => Ok(Self::Font),
            "lut" => Ok(Self::Lut),
            other => Err(CutfileError::InvalidData(format!(
                "unknown asset kind '{other}'"
            ))),
        }
    }
}

impl PartialEq<&str> for AssetKind {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

impl PartialEq<str> for AssetKind {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}

/// Unified node kinds: structural/option-space (`sequence`, `stack`, `switch`)
/// and leaf/effect (`media`, `card`, `code`, `3d`, `gen`, `op`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeKind {
    Sequence,
    Stack,
    Switch,
    Media,
    Card,
    Code,
    #[serde(rename = "3d")]
    ThreeD,
    Gen,
    Op,
}

impl NodeKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sequence => "sequence",
            Self::Stack => "stack",
            Self::Switch => "switch",
            Self::Media => "media",
            Self::Card => "card",
            Self::Code => "code",
            Self::ThreeD => "3d",
            Self::Gen => "gen",
            Self::Op => "op",
        }
    }

    pub const fn is_structural(self) -> bool {
        matches!(self, Self::Sequence | Self::Stack | Self::Switch)
    }
}

impl fmt::Display for NodeKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for NodeKind {
    type Err = CutfileError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "sequence" => Ok(Self::Sequence),
            "stack" => Ok(Self::Stack),
            "switch" => Ok(Self::Switch),
            "media" => Ok(Self::Media),
            "card" => Ok(Self::Card),
            "code" => Ok(Self::Code),
            "3d" => Ok(Self::ThreeD),
            "gen" => Ok(Self::Gen),
            "op" => Ok(Self::Op),
            other => Err(CutfileError::InvalidData(format!(
                "unknown node kind '{other}'"
            ))),
        }
    }
}

impl PartialEq<&str> for NodeKind {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

impl PartialEq<str> for NodeKind {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnchorEdge {
    Start,
    End,
}

impl AnchorEdge {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::End => "end",
        }
    }
}

impl fmt::Display for AnchorEdge {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for AnchorEdge {
    type Err = CutfileError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "start" => Ok(Self::Start),
            "end" => Ok(Self::End),
            other => Err(CutfileError::InvalidData(format!(
                "unknown anchor edge '{other}'"
            ))),
        }
    }
}

impl PartialEq<&str> for AnchorEdge {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

/// How an overlay's timeline bounds were resolved.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnchorResolvedBy {
    Event,
    Edge,
    Fallback,
    Stack,
}

impl AnchorResolvedBy {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Event => "event",
            Self::Edge => "edge",
            Self::Fallback => "fallback",
            Self::Stack => "stack",
        }
    }
}

impl fmt::Display for AnchorResolvedBy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl PartialEq<&str> for AnchorResolvedBy {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

/// Embedded binary blob record stored in the `blobs` table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobRecord {
    pub sha256: String,
    pub mime: String,
    pub data: Vec<u8>,
}

/// Root film configuration & output physical contract (`film` table).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FilmConfig {
    pub id: String,
    pub schema_version: String,
    pub root_node_id: String,
    pub width: u32,
    pub height: u32,
    pub fps: RationalTime,
    pub color_space: String,
    pub sample_rate: u32,
    pub channels: u32,
    pub target_lufs: f64,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

impl FilmConfig {
    /// Create a `FilmConfig` with Cutfile defaults (1080p, 24000/1001 fps, rec709, 48kHz stereo, -14 LUFS).
    pub fn new(id: impl Into<String>, root_node_id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            schema_version: CUTFILE_SCHEMA_VERSION.to_string(),
            root_node_id: root_node_id.into(),
            width: 1920,
            height: 1080,
            fps: RationalTime::new(24000, 1001),
            color_space: "rec709".to_string(),
            sample_rate: 48000,
            channels: 2,
            target_lufs: -14.0,
            meta: empty_json_object(),
        }
    }
}

/// Media or computational asset declaration (`assets` table).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Asset {
    pub id: String,
    pub kind: AssetKind,
    pub uri: Option<String>,
    pub proxy_uri: Option<String>,
    pub blob_sha256: Option<String>,
    pub sha256: Option<String>,
    pub engine: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<RationalTime>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u32>,
    pub color_space: Option<String>,
    pub duration: Option<RationalTime>,
    pub start_tc: Option<String>,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Indexed source-time event interval inside an asset (`events` table).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventInterval {
    pub id: String,
    pub asset_id: String,
    pub kind: String,
    pub label: String,
    #[serde(rename = "in")]
    pub in_time: RationalTime,
    #[serde(rename = "out")]
    pub out_time: RationalTime,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Direct relational row representation of the unified `nodes` table.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub overlay_id: Option<String>,
    #[serde(default)]
    pub ord: i64,
    pub kind: NodeKind,
    #[serde(default)]
    pub layer: i32,
    pub option_key: Option<String>,
    pub active_option: Option<String>,
    pub asset_id: Option<String>,
    #[serde(rename = "in")]
    pub in_time: Option<RationalTime>,
    #[serde(rename = "out")]
    pub out_time: Option<RationalTime>,
    pub duration: Option<RationalTime>,
    #[serde(default = "default_rate")]
    pub rate: RationalTime,
    pub op_name: Option<String>,
    #[serde(default = "empty_json_object")]
    pub params: Value,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

impl NodeRow {
    pub fn new(id: impl Into<String>, kind: NodeKind) -> Self {
        Self {
            id: id.into(),
            parent_id: None,
            overlay_id: None,
            ord: 0,
            kind,
            layer: 0,
            option_key: None,
            active_option: None,
            asset_id: None,
            in_time: None,
            out_time: None,
            duration: None,
            rate: RationalTime::ONE,
            op_name: None,
            params: empty_json_object(),
            meta: empty_json_object(),
        }
    }
}

/// Recursive specification for inserting a node subtree into `nodes`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeSpec {
    pub id: String,
    pub kind: NodeKind,
    #[serde(default)]
    pub layer: i32,
    pub option_key: Option<String>,
    pub active_option: Option<String>,
    pub asset_id: Option<String>,
    #[serde(rename = "in")]
    pub in_time: Option<RationalTime>,
    #[serde(rename = "out")]
    pub out_time: Option<RationalTime>,
    pub duration: Option<RationalTime>,
    pub rate: Option<RationalTime>,
    pub op_name: Option<String>,
    #[serde(default = "empty_json_object")]
    pub params: Value,
    #[serde(default)]
    pub children: Vec<NodeSpec>,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

impl NodeSpec {
    pub fn new(id: impl Into<String>, kind: NodeKind) -> Self {
        Self {
            id: id.into(),
            kind,
            layer: 0,
            option_key: None,
            active_option: None,
            asset_id: None,
            in_time: None,
            out_time: None,
            duration: None,
            rate: Some(RationalTime::ONE),
            op_name: None,
            params: empty_json_object(),
            children: Vec::new(),
            meta: empty_json_object(),
        }
    }
}

/// Flat row representation of the `overlays` table.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OverlayRow {
    pub id: String,
    #[serde(default = "default_overlay_layer")]
    pub layer: i32,
    pub start_ref_node_id: String,
    pub start_event_id: Option<String>,
    pub start_edge: AnchorEdge,
    pub start_offset: RationalTime,
    pub start_fallback_offset: Option<RationalTime>,
    pub duration: Option<RationalTime>,
    pub end_ref_node_id: Option<String>,
    pub end_event_id: Option<String>,
    pub end_edge: Option<AnchorEdge>,
    pub end_offset: RationalTime,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Specification for inserting a constraint-anchored overlay and its attached node subtree(s).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OverlaySpec {
    pub id: String,
    #[serde(default = "default_overlay_layer")]
    pub layer: i32,
    pub start_ref_node_id: String,
    pub start_event_id: Option<String>,
    pub start_edge: Option<AnchorEdge>,
    pub start_offset: Option<RationalTime>,
    pub start_fallback_offset: Option<RationalTime>,
    pub duration: Option<RationalTime>,
    pub end_ref_node_id: Option<String>,
    pub end_event_id: Option<String>,
    pub end_edge: Option<AnchorEdge>,
    pub end_offset: Option<RationalTime>,
    #[serde(default)]
    pub nodes: Vec<NodeSpec>,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Reproducibility lock entry pinning non-deterministic/baked node output (`locks` table).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LockEntry {
    pub node_id: String,
    pub input_hash: String,
    pub blob_sha256: Option<String>,
    pub cached_uri: Option<String>,
    pub sha256: String,
    pub locked_at: String,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Summary of a committed revision snapshot in the `revisions` table.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RevisionSummary {
    pub id: String,
    pub parent_id: Option<String>,
    pub created_at: String,
    pub author: String,
    pub message: String,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Unified in-memory switch overrides (`--set <switch_id>=<option_key>`) for deterministic
/// resolution without mutating disk.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolveOverrides {
    /// Map of `switch_id -> option_key` overriding `nodes.active_option` in memory.
    #[serde(default)]
    pub switches: BTreeMap<String, String>,
}

impl ResolveOverrides {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set(
        mut self,
        switch_id: impl Into<String>,
        option_key: impl Into<String>,
    ) -> Self {
        self.switches.insert(switch_id.into(), option_key.into());
        self
    }
}

/// Resolved computational leaf or op-chain node (with all `switch`es unwrapped).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedNode {
    pub id: String,
    pub kind: NodeKind,
    pub layer: i32,
    pub asset_id: Option<String>,
    #[serde(rename = "in")]
    pub in_time: Option<RationalTime>,
    #[serde(rename = "out")]
    pub out_time: Option<RationalTime>,
    pub duration: Option<RationalTime>,
    pub rate: RationalTime,
    pub op_name: Option<String>,
    #[serde(default = "empty_json_object")]
    pub params: Value,
    #[serde(default, alias = "inputs")]
    pub children: Vec<ResolvedNode>,
    pub lock: Option<LockEntry>,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Record of an active `switch` encountered along the resolved path.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedSwitch {
    pub switch_id: String,
    pub active_option: String,
    pub default_option: String,
    pub options: Vec<String>,
    pub start: RationalTime,
    pub end: RationalTime,
    pub start_seconds: f64,
    pub end_seconds: f64,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Resolved sequential segment on the timeline with exact rational bounds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedSegment {
    pub segment_id: String,
    pub start: RationalTime,
    pub end: RationalTime,
    pub duration: RationalTime,
    pub start_seconds: f64,
    pub end_seconds: f64,
    pub duration_seconds: f64,
    pub switch_id: Option<String>,
    pub option_key: Option<String>,
    pub nodes: Vec<ResolvedNode>,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Resolved constraint-anchored or parallel-stack overlay with exact rational bounds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedOverlay {
    pub overlay_id: String,
    pub layer: i32,
    pub start: RationalTime,
    pub end: RationalTime,
    pub duration: RationalTime,
    pub start_seconds: f64,
    pub end_seconds: f64,
    pub duration_seconds: f64,
    pub anchor_resolved_by: AnchorResolvedBy,
    pub nodes: Vec<ResolvedNode>,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Flat, exact-rational evaluation plan produced by `resolve_film`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedPlan {
    pub schema_version: String,
    pub film_id: String,
    pub fps: RationalTime,
    pub width: u32,
    pub height: u32,
    pub sample_rate: u32,
    pub channels: u32,
    pub target_lufs: f64,
    pub duration: RationalTime,
    pub duration_seconds: f64,
    pub switches: Vec<ResolvedSwitch>,
    pub segments: Vec<ResolvedSegment>,
    pub overlays: Vec<ResolvedOverlay>,
    pub warnings: Vec<String>,
}
