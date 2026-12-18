//! Core data types and error definitions for the Cutfile (`.cut`) format v1.
//!
//! All serialized JSON field names match `ts/types.ts` and `swift/Sources/Cutfile/Cutfile.swift`
//! 1:1 for cross-language bit-identical interop.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;

use crate::rational::RationalTime;

/// SQLite `PRAGMA application_id` magic constant: ASCII `"CUT1"` (`0x43555431`).
pub const CUTFILE_APP_ID: i32 = 0x4355_5431;
/// SQLite `PRAGMA user_version` for Cutfile v1.
pub const CUTFILE_USER_VERSION: i32 = 1;
/// Default schema version string stored in the `film` table.
pub const CUTFILE_SCHEMA_VERSION: &str = "cutfile/v1";

/// Returns an empty JSON object `{}` for `meta` / `params` defaults.
pub fn empty_json_object() -> Value {
    Value::Object(Map::new())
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
            other => Err(CutfileError::InvalidData(format!("unknown asset kind '{other}'"))),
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeKind {
    Media,
    Card,
    Code,
    #[serde(rename = "3d")]
    ThreeD,
    Gen,
    Op,
    Choice,
}

impl NodeKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Media => "media",
            Self::Card => "card",
            Self::Code => "code",
            Self::ThreeD => "3d",
            Self::Gen => "gen",
            Self::Op => "op",
            Self::Choice => "choice",
        }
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
            "media" => Ok(Self::Media),
            "card" => Ok(Self::Card),
            "code" => Ok(Self::Code),
            "3d" => Ok(Self::ThreeD),
            "gen" => Ok(Self::Gen),
            "op" => Ok(Self::Op),
            "choice" => Ok(Self::Choice),
            other => Err(CutfileError::InvalidData(format!("unknown node kind '{other}'"))),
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
            other => Err(CutfileError::InvalidData(format!("unknown anchor edge '{other}'"))),
        }
    }
}

impl PartialEq<&str> for AnchorEdge {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnchorSource {
    Event,
    SpanEdge,
    Fallback,
}

impl AnchorSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Event => "event",
            Self::SpanEdge => "span_edge",
            Self::Fallback => "fallback",
        }
    }
}

impl fmt::Display for AnchorSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl PartialEq<&str> for AnchorSource {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SequenceItemKind {
    Span,
    BranchPoint,
}

impl SequenceItemKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Span => "span",
            Self::BranchPoint => "branch_point",
        }
    }
}

impl fmt::Display for SequenceItemKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for SequenceItemKind {
    type Err = CutfileError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "span" => Ok(Self::Span),
            "branch_point" => Ok(Self::BranchPoint),
            other => Err(CutfileError::InvalidData(format!(
                "unknown sequence item kind '{other}'"
            ))),
        }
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
    pub root_sequence_id: String,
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
    /// Create a `FilmConfig` with Cutfile v1 defaults (1080p, 24000/1001 fps, rec709, 48kHz stereo, -14 LUFS).
    pub fn new(id: impl Into<String>, root_sequence_id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            schema_version: CUTFILE_SCHEMA_VERSION.to_string(),
            root_sequence_id: root_sequence_id.into(),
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

/// Specification for inserting a computational node DAG into a take or overlay.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeSpec {
    pub id: String,
    pub kind: NodeKind,
    #[serde(default)]
    pub layer: i32,
    pub asset_id: Option<String>,
    #[serde(rename = "in")]
    pub in_time: Option<RationalTime>,
    #[serde(rename = "out")]
    pub out_time: Option<RationalTime>,
    pub rate: Option<RationalTime>,
    pub op_name: Option<String>,
    #[serde(default = "empty_json_object")]
    pub params: Value,
    #[serde(default)]
    pub inputs: Vec<NodeSpec>,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Specification for inserting a constraint-anchored overlay (`overlays` table).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OverlaySpec {
    pub id: String,
    pub layer: i32,
    pub start_ref_span_id: String,
    pub start_event_id: Option<String>,
    pub start_edge: Option<AnchorEdge>,
    pub start_offset: Option<RationalTime>,
    pub start_fallback_offset: Option<RationalTime>,
    pub duration: Option<RationalTime>,
    pub end_ref_span_id: Option<String>,
    pub end_event_id: Option<String>,
    pub end_edge: Option<AnchorEdge>,
    pub end_offset: Option<RationalTime>,
    pub node: NodeSpec,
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

/// In-memory override options for deterministic resolution without mutating disk.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolveOptions {
    /// Override active take for specific span IDs without mutating disk.
    #[serde(default, rename = "takeOverrides")]
    pub take_overrides: HashMap<String, String>,
    /// Override active branch for specific branch_point IDs without mutating disk.
    #[serde(default, rename = "branchOverrides")]
    pub branch_overrides: HashMap<String, String>,
    /// Override active take for any universal `choice` node ID without mutating disk.
    #[serde(default, rename = "nodeOverrides")]
    pub node_overrides: BTreeMap<String, String>,
}

impl ResolveOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_take_override(
        mut self,
        span_id: impl Into<String>,
        take_id: impl Into<String>,
    ) -> Self {
        self.take_overrides.insert(span_id.into(), take_id.into());
        self
    }

    pub fn with_branch_override(
        mut self,
        branch_point_id: impl Into<String>,
        branch_id: impl Into<String>,
    ) -> Self {
        self.branch_overrides
            .insert(branch_point_id.into(), branch_id.into());
        self
    }

    pub fn with_node_override(
        mut self,
        choice_node_id: impl Into<String>,
        take_node_id: impl Into<String>,
    ) -> Self {
        self.node_overrides
            .insert(choice_node_id.into(), take_node_id.into());
        self
    }
}

/// Resolved computational node in a take or overlay evaluation DAG.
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
    pub rate: RationalTime,
    pub op_name: Option<String>,
    #[serde(default = "empty_json_object")]
    pub params: Value,
    pub inputs: Vec<ResolvedNode>,
    pub lock: Option<LockEntry>,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Resolved primary timeline span with exact rational bounds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedSpan {
    pub span_id: String,
    pub take_id: String,
    pub sequence_id: String,
    pub start: RationalTime,
    pub end: RationalTime,
    pub duration: RationalTime,
    pub nodes: Vec<ResolvedNode>,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
    #[serde(default = "empty_json_object")]
    pub take_meta: Value,
}

/// Resolved constraint-anchored overlay with exact rational bounds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedOverlay {
    pub overlay_id: String,
    pub layer: i32,
    pub start: RationalTime,
    pub end: RationalTime,
    pub duration: RationalTime,
    pub anchor_source: AnchorSource,
    pub node: ResolvedNode,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}

/// Record of which branch arm was selected at a branch point during resolution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedBranchChoice {
    pub branch_point_id: String,
    pub branch_id: String,
    pub sequence_id: String,
    pub available_branches: Vec<String>,
}

/// Summary of a single take option inside a universal `choice` node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedNodeChoiceTake {
    pub id: String,
    pub label: String,
    pub kind: NodeKind,
}

/// Record of which take was selected for a universal `choice` node during resolution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedNodeChoice {
    pub choice_node_id: String,
    pub label: String,
    pub active_take_id: String,
    pub available_takes: Vec<ResolvedNodeChoiceTake>,
}

/// Resolved physical output contract for rendering and playback.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedOutput {
    pub width: u32,
    pub height: u32,
    pub fps: RationalTime,
    pub color_space: String,
    pub sample_rate: u32,
    pub channels: u32,
    pub target_lufs: f64,
}

/// Flat, exact-rational evaluation plan produced by `resolve_film`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedPlan {
    pub schema_version: String,
    pub film_id: String,
    pub output: ResolvedOutput,
    pub duration: RationalTime,
    pub duration_seconds: f64,
    pub branch_choices: Vec<ResolvedBranchChoice>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub node_choices: Vec<ResolvedNodeChoice>,
    pub spans: Vec<ResolvedSpan>,
    pub overlays: Vec<ResolvedOverlay>,
    pub warnings: Vec<String>,
    #[serde(default = "empty_json_object")]
    pub meta: Value,
}
