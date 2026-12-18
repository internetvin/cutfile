//! SQLite persistence layer for Cutfile (`.cut`) files.
//!
//! Embeds the canonical `schema.sql` directly into the binary and validates the
//! SQLite Application File Format header (`application_id = 0x43555431` / `"CUT1"`
//! and `user_version = 1`) on open.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params, params_from_iter, Connection, OpenFlags, OptionalExtension, Row};
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

use crate::rational::RationalTime;
use crate::resolve::resolve_film;
use crate::types::{
    empty_json_object, AnchorEdge, Asset, AssetKind, BlobRecord, CutfileError, EventInterval,
    FilmConfig, LockEntry, NodeSpec, OverlaySpec, ResolveOptions, ResolvedPlan, RevisionSummary,
    SequenceItemKind, CUTFILE_APP_ID, CUTFILE_USER_VERSION,
};

/// Embedded canonical Cutfile v1 SQLite schema (`cutfile/schema.sql`).
pub const SCHEMA_SQL: &str = include_str!("../../../../schema.sql");

/// Canonical `revisions` table DDL (ensured on creation and mutable open).
const REVISIONS_TABLE_SQL: &str = "\
CREATE TABLE IF NOT EXISTS revisions (
    id TEXT PRIMARY KEY,
    parent_id TEXT REFERENCES revisions(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_revisions_created ON revisions(created_at DESC);";

/// The 11 canonical graph tables snapshotted into `revisions.snapshot_json`.
const SNAPSHOT_TABLES: &[&str] = &[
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
];

/// Internal `film.meta` key used across TS, Python, and Rust to persist revision HEAD
/// without altering the canonical 14-table Cutfile schema.
const HEAD_REVISION_META_KEY: &str = "__cutfile_head_revision_id";

/// Compute lowercase hex SHA-256 digest of arbitrary bytes.
pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

pub(crate) fn parse_json_object(raw: Option<String>) -> Result<Value, CutfileError> {
    match raw {
        Some(s) if !s.is_empty() => Ok(serde_json::from_str(&s)?),
        _ => Ok(empty_json_object()),
    }
}

fn serialize_json_object(val: &Value) -> Result<String, CutfileError> {
    if val.is_null() {
        Ok("{}".to_string())
    } else {
        Ok(serde_json::to_string(val)?)
    }
}

/// Handle to a Cutfile (`.cut`) SQLite database file.
pub struct Cutfile {
    conn: Connection,
    path: PathBuf,
}

impl Cutfile {
    /// Create a new `.cut` file at `path` (or `":memory:"` for an in-memory database)
    /// initialized with the Cutfile v1 SQLite schema and root film row.
    pub fn create<P: AsRef<Path>>(path: P, film: &FilmConfig) -> Result<Self, CutfileError> {
        let path_buf = path.as_ref().to_path_buf();
        let conn = if path_buf == Path::new(":memory:") {
            Connection::open_in_memory()?
        } else {
            Connection::open(&path_buf)?
        };
        Self::initialize_connection(conn, path_buf, film)
    }

    /// Create an in-memory Cutfile database initialized with the Cutfile v1 schema.
    pub fn create_in_memory(film: &FilmConfig) -> Result<Self, CutfileError> {
        let conn = Connection::open_in_memory()?;
        Self::initialize_connection(conn, PathBuf::from(":memory:"), film)
    }

    fn initialize_connection(
        conn: Connection,
        path: PathBuf,
        film: &FilmConfig,
    ) -> Result<Self, CutfileError> {
        conn.execute_batch(SCHEMA_SQL)?;
        conn.execute_batch(REVISIONS_TABLE_SQL)?;

        let fps = film.fps.normalized();
        let meta_json = serialize_json_object(&film.meta)?;
        conn.execute(
            "INSERT INTO film (
                id, schema_version, root_sequence_id,
                width, height, fps_num, fps_den, color_space,
                sample_rate, channels, target_lufs, meta
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                film.id,
                film.schema_version,
                film.root_sequence_id,
                film.width as i64,
                film.height as i64,
                fps.num,
                fps.den,
                film.color_space,
                film.sample_rate as i64,
                film.channels as i64,
                film.target_lufs,
                meta_json,
            ],
        )?;

        // Ensure root sequence exists
        conn.execute(
            "INSERT OR IGNORE INTO sequences (id, meta) VALUES (?1, '{}')",
            params![film.root_sequence_id],
        )?;

        Ok(Self { conn, path })
    }

    /// Open an existing `.cut` file in read-only mode and validate its CUT1 header.
    pub fn open_read_only<P: AsRef<Path>>(path: P) -> Result<Self, CutfileError> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        Self::open_with_flags(path, flags)
    }

    /// Open an existing `.cut` file in read-write mode and validate its CUT1 header.
    pub fn open_read_write<P: AsRef<Path>>(path: P) -> Result<Self, CutfileError> {
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let cutfile = Self::open_with_flags(path, flags)?;
        cutfile.conn.execute_batch(REVISIONS_TABLE_SQL)?;
        Ok(cutfile)
    }

    fn open_with_flags<P: AsRef<Path>>(path: P, flags: OpenFlags) -> Result<Self, CutfileError> {
        let path_buf = path.as_ref().to_path_buf();
        let path_display = path_buf.to_string_lossy();
        let conn = Connection::open_with_flags(&path_buf, flags)?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        Self::validate_header(&conn, &path_display)?;
        Ok(Self {
            conn,
            path: path_buf,
        })
    }

    fn validate_header(conn: &Connection, path: &str) -> Result<(), CutfileError> {
        let app_id: i32 = conn.query_row("PRAGMA application_id", [], |row| row.get(0))?;
        if app_id != CUTFILE_APP_ID {
            return Err(CutfileError::InvalidHeader(format!(
                "Invalid Cutfile file '{path}': expected application_id 0x{CUTFILE_APP_ID:08x} (\"CUT1\"), got 0x{app_id:08x}"
            )));
        }
        let user_version: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if user_version != CUTFILE_USER_VERSION {
            return Err(CutfileError::InvalidHeader(format!(
                "Unsupported Cutfile version {user_version} in '{path}' (expected {CUTFILE_USER_VERSION})"
            )));
        }
        Ok(())
    }

    /// Borrow the underlying `rusqlite::Connection`.
    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    /// Path used to open or create this file (or `":memory:"`).
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Convenience wrapper for `resolve_film(self, options)`.
    pub fn resolve(&self, options: &ResolveOptions) -> Result<ResolvedPlan, CutfileError> {
        resolve_film(self, options)
    }

    /// Store a content-addressed binary blob and return its SHA-256 hex digest.
    pub fn put_blob(&self, data: &[u8], mime: &str) -> Result<String, CutfileError> {
        let hash = sha256_hex(data);
        self.conn.execute(
            "INSERT OR IGNORE INTO blobs (sha256, mime, byte_length, data) VALUES (?1, ?2, ?3, ?4)",
            params![hash, mime, data.len() as i64, data],
        )?;
        Ok(hash)
    }

    /// Fetch an embedded binary blob by its SHA-256 hex digest.
    pub fn get_blob(&self, sha256: &str) -> Result<Option<BlobRecord>, CutfileError> {
        self.conn
            .query_row(
                "SELECT sha256, mime, data FROM blobs WHERE sha256 = ?1",
                params![sha256],
                |row| {
                    Ok(BlobRecord {
                        sha256: row.get(0)?,
                        mime: row.get(1)?,
                        data: row.get(2)?,
                    })
                },
            )
            .optional()
            .map_err(CutfileError::from)
    }

    /// Read the root `film` configuration row.
    pub fn get_film(&self) -> Result<FilmConfig, CutfileError> {
        let row_opt = self
            .conn
            .query_row(
                "SELECT id, schema_version, root_sequence_id, width, height,
                        fps_num, fps_den, color_space, sample_rate, channels,
                        target_lufs, meta
                 FROM film LIMIT 1",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, i64>(8)?,
                        row.get::<_, i64>(9)?,
                        row.get::<_, f64>(10)?,
                        row.get::<_, Option<String>>(11)?,
                    ))
                },
            )
            .optional()?;

        let (
            id,
            schema_version,
            root_sequence_id,
            width,
            height,
            fps_num,
            fps_den,
            color_space,
            sample_rate,
            channels,
            target_lufs,
            meta_raw,
        ) = row_opt.ok_or_else(|| {
            CutfileError::NotFound("Cutfile file contains no film row".to_string())
        })?;

        let fps = RationalTime::try_new(fps_num, fps_den).ok_or_else(|| {
            CutfileError::InvalidData(format!("invalid film fps {fps_num}/{fps_den}"))
        })?;

        let mut meta = parse_json_object(meta_raw)?;
        if let Some(obj) = meta.as_object_mut() {
            obj.remove(HEAD_REVISION_META_KEY);
        }

        Ok(FilmConfig {
            id,
            schema_version,
            root_sequence_id,
            width: u32::try_from(width)
                .map_err(|_| CutfileError::InvalidData(format!("invalid film width {width}")))?,
            height: u32::try_from(height)
                .map_err(|_| CutfileError::InvalidData(format!("invalid film height {height}")))?,
            fps,
            color_space,
            sample_rate: u32::try_from(sample_rate).map_err(|_| {
                CutfileError::InvalidData(format!("invalid film sample_rate {sample_rate}"))
            })?,
            channels: u32::try_from(channels).map_err(|_| {
                CutfileError::InvalidData(format!("invalid film channels {channels}"))
            })?,
            target_lufs,
            meta,
        })
    }

    /// Insert or replace an asset row.
    pub fn put_asset(&self, asset: &Asset) -> Result<(), CutfileError> {
        let fps = asset.fps.map(RationalTime::normalized);
        let dur = asset.duration.map(RationalTime::normalized);
        let meta_json = serialize_json_object(&asset.meta)?;

        self.conn.execute(
            "INSERT OR REPLACE INTO assets (
                id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
                width, height, fps_num, fps_den, sample_rate, channels,
                color_space, duration_num, duration_den, start_tc, meta
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
            params![
                asset.id,
                asset.kind.as_str(),
                asset.uri,
                asset.proxy_uri,
                asset.blob_sha256,
                asset.sha256,
                asset.engine,
                asset.width.map(|v| v as i64),
                asset.height.map(|v| v as i64),
                fps.map(|r| r.num),
                fps.map(|r| r.den),
                asset.sample_rate.map(|v| v as i64),
                asset.channels.map(|v| v as i64),
                asset.color_space,
                dur.map(|r| r.num),
                dur.map(|r| r.den),
                asset.start_tc,
                meta_json,
            ],
        )?;
        Ok(())
    }

    fn decode_asset_row(row: &Row<'_>) -> Result<Asset, CutfileError> {
        let id: String = row.get(0)?;
        let kind_str: String = row.get(1)?;
        let kind = AssetKind::from_str(&kind_str)?;
        let uri: Option<String> = row.get(2)?;
        let proxy_uri: Option<String> = row.get(3)?;
        let blob_sha256: Option<String> = row.get(4)?;
        let sha256: Option<String> = row.get(5)?;
        let engine: Option<String> = row.get(6)?;
        let width = row
            .get::<_, Option<i64>>(7)?
            .map(|v| {
                u32::try_from(v)
                    .map_err(|_| CutfileError::InvalidData(format!("invalid asset width {v}")))
            })
            .transpose()?;
        let height = row
            .get::<_, Option<i64>>(8)?
            .map(|v| {
                u32::try_from(v)
                    .map_err(|_| CutfileError::InvalidData(format!("invalid asset height {v}")))
            })
            .transpose()?;
        let fps_num: Option<i64> = row.get(9)?;
        let fps_den: Option<i64> = row.get(10)?;
        let fps = match (fps_num, fps_den) {
            (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                CutfileError::InvalidData(format!("invalid asset fps {n}/{d}"))
            })?),
            _ => None,
        };
        let sample_rate = row
            .get::<_, Option<i64>>(11)?
            .map(|v| {
                u32::try_from(v).map_err(|_| {
                    CutfileError::InvalidData(format!("invalid asset sample_rate {v}"))
                })
            })
            .transpose()?;
        let channels = row
            .get::<_, Option<i64>>(12)?
            .map(|v| {
                u32::try_from(v)
                    .map_err(|_| CutfileError::InvalidData(format!("invalid asset channels {v}")))
            })
            .transpose()?;
        let color_space: Option<String> = row.get(13)?;
        let dur_num: Option<i64> = row.get(14)?;
        let dur_den: Option<i64> = row.get(15)?;
        let duration = match (dur_num, dur_den) {
            (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                CutfileError::InvalidData(format!("invalid asset duration {n}/{d}"))
            })?),
            _ => None,
        };
        let start_tc: Option<String> = row.get(16)?;
        let meta = parse_json_object(row.get::<_, Option<String>>(17)?)?;

        Ok(Asset {
            id,
            kind,
            uri,
            proxy_uri,
            blob_sha256,
            sha256,
            engine,
            width,
            height,
            fps,
            sample_rate,
            channels,
            color_space,
            duration,
            start_tc,
            meta,
        })
    }

    /// Fetch an asset by ID.
    pub fn get_asset(&self, id: &str) -> Result<Option<Asset>, CutfileError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
                    width, height, fps_num, fps_den, sample_rate, channels,
                    color_space, duration_num, duration_den, start_tc, meta
             FROM assets WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(Self::decode_asset_row(row)?)),
            None => Ok(None),
        }
    }

    /// List all assets ordered by ID.
    pub fn list_assets(&self) -> Result<Vec<Asset>, CutfileError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
                    width, height, fps_num, fps_den, sample_rate, channels,
                    color_space, duration_num, duration_den, start_tc, meta
             FROM assets ORDER BY id ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(Self::decode_asset_row(row)?);
        }
        Ok(out)
    }

    /// Insert or replace an indexed event interval.
    pub fn put_event(&self, ev: &EventInterval) -> Result<(), CutfileError> {
        let t_in = ev.in_time.normalized();
        let t_out = ev.out_time.normalized();
        let meta_json = serialize_json_object(&ev.meta)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                ev.id,
                ev.asset_id,
                ev.kind,
                ev.label,
                t_in.num,
                t_in.den,
                t_out.num,
                t_out.den,
                meta_json,
            ],
        )?;
        Ok(())
    }

    /// Fetch an indexed event interval by ID.
    pub fn get_event(&self, id: &str) -> Result<Option<EventInterval>, CutfileError> {
        let row_opt = self
            .conn
            .query_row(
                "SELECT id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta
                 FROM events WHERE id = ?1",
                params![id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, i64>(7)?,
                        row.get::<_, Option<String>>(8)?,
                    ))
                },
            )
            .optional()?;

        match row_opt {
            None => Ok(None),
            Some((id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta_raw)) => {
                let in_time = RationalTime::try_new(in_num, in_den).ok_or_else(|| {
                    CutfileError::InvalidData(format!("invalid event in {in_num}/{in_den}"))
                })?;
                let out_time = RationalTime::try_new(out_num, out_den).ok_or_else(|| {
                    CutfileError::InvalidData(format!("invalid event out {out_num}/{out_den}"))
                })?;
                Ok(Some(EventInterval {
                    id,
                    asset_id,
                    kind,
                    label,
                    in_time,
                    out_time,
                    meta: parse_json_object(meta_raw)?,
                }))
            }
        }
    }

    /// Insert or replace a lock entry (if `locked_at` is empty, uses SQLite's default timestamp).
    pub fn put_lock(&self, entry: &LockEntry) -> Result<(), CutfileError> {
        let meta_json = serialize_json_object(&entry.meta)?;
        if entry.locked_at.is_empty() {
            self.conn.execute(
                "INSERT OR REPLACE INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, meta)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    entry.node_id,
                    entry.input_hash,
                    entry.blob_sha256,
                    entry.cached_uri,
                    entry.sha256,
                    meta_json,
                ],
            )?;
        } else {
            self.conn.execute(
                "INSERT OR REPLACE INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    entry.node_id,
                    entry.input_hash,
                    entry.blob_sha256,
                    entry.cached_uri,
                    entry.sha256,
                    entry.locked_at,
                    meta_json,
                ],
            )?;
        }
        Ok(())
    }

    /// Fetch the most recent lock entry for a node (`ORDER BY locked_at DESC, rowid DESC LIMIT 1`).
    pub fn get_latest_lock(&self, node_id: &str) -> Result<Option<LockEntry>, CutfileError> {
        let row_opt = self
            .conn
            .query_row(
                "SELECT node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta
                 FROM locks WHERE node_id = ?1 ORDER BY locked_at DESC, rowid DESC LIMIT 1",
                params![node_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, Option<String>>(6)?,
                    ))
                },
            )
            .optional()?;

        match row_opt {
            None => Ok(None),
            Some((node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta_raw)) => {
                Ok(Some(LockEntry {
                    node_id,
                    input_hash,
                    blob_sha256,
                    cached_uri,
                    sha256,
                    locked_at,
                    meta: parse_json_object(meta_raw)?,
                }))
            }
        }
    }

    /// Insert or replace a sequence.
    pub fn put_sequence(&self, id: &str, meta: &Value) -> Result<(), CutfileError> {
        let meta_json = serialize_json_object(meta)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO sequences (id, meta) VALUES (?1, ?2)",
            params![id, meta_json],
        )?;
        Ok(())
    }

    /// Append (or place at `ord`) an item (`span` or `branch_point`) inside a sequence.
    pub fn append_sequence_item(
        &self,
        sequence_id: &str,
        item_kind: SequenceItemKind,
        item_id: &str,
        ord: Option<i64>,
    ) -> Result<(), CutfileError> {
        let next_ord = match ord {
            Some(o) => o,
            None => self.conn.query_row(
                "SELECT COALESCE(MAX(ord), -1) + 1 FROM sequence_items WHERE sequence_id = ?1",
                params![sequence_id],
                |row| row.get::<_, i64>(0),
            )?,
        };
        self.conn.execute(
            "INSERT OR REPLACE INTO sequence_items (sequence_id, ord, item_kind, item_id)
             VALUES (?1, ?2, ?3, ?4)",
            params![sequence_id, next_ord, item_kind.as_str(), item_id],
        )?;
        Ok(())
    }

    /// Insert or replace a span.
    pub fn put_span(
        &self,
        id: &str,
        active_take_id: &str,
        meta: &Value,
    ) -> Result<(), CutfileError> {
        let meta_json = serialize_json_object(meta)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO spans (id, active_take_id, meta) VALUES (?1, ?2, ?3)",
            params![id, active_take_id, meta_json],
        )?;
        Ok(())
    }

    /// Insert or replace a take on a span along with its node DAGs.
    pub fn put_take(
        &self,
        span_id: &str,
        take_id: &str,
        duration: RationalTime,
        nodes: &[NodeSpec],
        meta: &Value,
    ) -> Result<(), CutfileError> {
        let d = duration.normalized();
        let meta_json = serialize_json_object(meta)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO takes (id, span_id, duration_num, duration_den, meta)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![take_id, span_id, d.num, d.den, meta_json],
        )?;
        self.conn.execute(
            "DELETE FROM nodes WHERE owner_kind = 'take' AND span_id = ?1 AND take_id = ?2",
            params![span_id, take_id],
        )?;
        for (idx, node) in nodes.iter().enumerate() {
            self.insert_node_tree("take", Some(span_id), Some(take_id), None, None, idx as i64, node)?;
        }
        Ok(())
    }

    /// Atomically switch the active take for a span after verifying the take exists.
    pub fn set_active_take(&self, span_id: &str, take_id: &str) -> Result<(), CutfileError> {
        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM takes WHERE span_id = ?1 AND id = ?2",
                params![span_id, take_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(CutfileError::NotFound(format!(
                "Take '{take_id}' does not exist on span '{span_id}'"
            )));
        }
        self.conn.execute(
            "UPDATE spans SET active_take_id = ?1 WHERE id = ?2",
            params![take_id, span_id],
        )?;
        Ok(())
    }

    /// Insert or replace a branch point.
    pub fn put_branch_point(
        &self,
        id: &str,
        active_branch_id: &str,
        meta: &Value,
    ) -> Result<(), CutfileError> {
        let meta_json = serialize_json_object(meta)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO branch_points (id, active_branch_id, meta) VALUES (?1, ?2, ?3)",
            params![id, active_branch_id, meta_json],
        )?;
        Ok(())
    }

    /// Insert or replace a branch arm on a branch point (ensuring its target sequence exists).
    pub fn put_branch(
        &self,
        branch_point_id: &str,
        branch_id: &str,
        sequence_id: &str,
        meta: &Value,
    ) -> Result<(), CutfileError> {
        let meta_json = serialize_json_object(meta)?;
        self.conn.execute(
            "INSERT OR IGNORE INTO sequences (id, meta) VALUES (?1, '{}')",
            params![sequence_id],
        )?;
        self.conn.execute(
            "INSERT OR REPLACE INTO branches (id, branch_point_id, sequence_id, meta)
             VALUES (?1, ?2, ?3, ?4)",
            params![branch_id, branch_point_id, sequence_id, meta_json],
        )?;
        Ok(())
    }

    /// Atomically switch the active branch for a branch point after verifying the branch exists.
    pub fn set_active_branch(
        &self,
        branch_point_id: &str,
        branch_id: &str,
    ) -> Result<(), CutfileError> {
        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM branches WHERE branch_point_id = ?1 AND id = ?2",
                params![branch_point_id, branch_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(CutfileError::NotFound(format!(
                "Branch '{branch_id}' does not exist on branch_point '{branch_point_id}'"
            )));
        }
        self.conn.execute(
            "UPDATE branch_points SET active_branch_id = ?1 WHERE id = ?2",
            params![branch_id, branch_point_id],
        )?;
        Ok(())
    }

    /// Atomically switch the active take on any universal `choice` node.
    pub fn set_active_node_take(
        &self,
        choice_node_id: &str,
        take_node_id: &str,
    ) -> Result<(), CutfileError> {
        let row_opt: Option<(String, Option<String>)> = self
            .conn
            .query_row(
                "SELECT kind, params FROM nodes WHERE id = ?1",
                params![choice_node_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((kind, params_raw)) = row_opt else {
            return Err(CutfileError::NotFound(format!(
                "Choice node '{choice_node_id}' not found"
            )));
        };
        if kind != "choice" {
            return Err(CutfileError::NotFound(format!(
                "Choice node '{choice_node_id}' not found"
            )));
        }
        let child_exists: Option<String> = self
            .conn
            .query_row(
                "SELECT id FROM nodes WHERE parent_node_id = ?1 AND id = ?2",
                params![choice_node_id, take_node_id],
                |row| row.get(0),
            )
            .optional()?;
        if child_exists.is_none() {
            return Err(CutfileError::NotFound(format!(
                "Take '{take_node_id}' does not exist on choice node '{choice_node_id}'"
            )));
        }
        let mut params_val = parse_json_object(params_raw)?;
        if !params_val.is_object() {
            params_val = empty_json_object();
        }
        if let Some(obj) = params_val.as_object_mut() {
            obj.insert("active".to_string(), Value::String(take_node_id.to_string()));
        }
        let params_json = serialize_json_object(&params_val)?;
        self.conn.execute(
            "UPDATE nodes SET params = ?1 WHERE id = ?2",
            params![params_json, choice_node_id],
        )?;
        Ok(())
    }

    /// Insert or replace a constraint-anchored overlay and its node DAG.
    pub fn put_overlay(&self, overlay: &OverlaySpec) -> Result<(), CutfileError> {
        let s_off = overlay.start_offset.unwrap_or(RationalTime::ZERO).normalized();
        let s_fb = overlay.start_fallback_offset.map(RationalTime::normalized);
        let dur = overlay.duration.map(RationalTime::normalized);
        let e_off = overlay.end_offset.unwrap_or(RationalTime::ZERO).normalized();
        let meta_json = serialize_json_object(&overlay.meta)?;

        self.conn.execute(
            "INSERT OR REPLACE INTO overlays (
                id, layer,
                start_ref_span_id, start_event_id, start_edge,
                start_offset_num, start_offset_den,
                start_fallback_num, start_fallback_den,
                duration_num, duration_den,
                end_ref_span_id, end_event_id, end_edge,
                end_offset_num, end_offset_den,
                meta
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
            params![
                overlay.id,
                overlay.layer as i64,
                overlay.start_ref_span_id,
                overlay.start_event_id,
                overlay.start_edge.unwrap_or(AnchorEdge::Start).as_str(),
                s_off.num,
                s_off.den,
                s_fb.map(|r| r.num),
                s_fb.map(|r| r.den),
                dur.map(|r| r.num),
                dur.map(|r| r.den),
                overlay.end_ref_span_id,
                overlay.end_event_id,
                overlay.end_edge.map(AnchorEdge::as_str),
                e_off.num,
                e_off.den,
                meta_json,
            ],
        )?;

        self.conn.execute(
            "DELETE FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ?1",
            params![overlay.id],
        )?;
        self.insert_node_tree("overlay", None, None, Some(&overlay.id), None, 0, &overlay.node)?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_node_tree(
        &self,
        owner_kind: &str,
        span_id: Option<&str>,
        take_id: Option<&str>,
        overlay_id: Option<&str>,
        parent_node_id: Option<&str>,
        ord: i64,
        node: &NodeSpec,
    ) -> Result<(), CutfileError> {
        let t_in = node.in_time.map(RationalTime::normalized);
        let t_out = node.out_time.map(RationalTime::normalized);
        let rate = node.rate.unwrap_or(RationalTime::ONE).normalized();
        let params_json = serialize_json_object(&node.params)?;
        let meta_json = serialize_json_object(&node.meta)?;

        self.conn.execute(
            "INSERT INTO nodes (
                id, owner_kind, span_id, take_id, overlay_id, parent_node_id, ord,
                kind, layer, asset_id, in_num, in_den, out_num, out_den,
                rate_num, rate_den, op_name, params, meta
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
            params![
                node.id,
                owner_kind,
                span_id,
                take_id,
                overlay_id,
                parent_node_id,
                ord,
                node.kind.as_str(),
                node.layer as i64,
                node.asset_id,
                t_in.map(|r| r.num),
                t_in.map(|r| r.den),
                t_out.map(|r| r.num),
                t_out.map(|r| r.den),
                rate.num,
                rate.den,
                node.op_name,
                params_json,
                meta_json,
            ],
        )?;

        for (idx, child) in node.inputs.iter().enumerate() {
            self.insert_node_tree(
                "node",
                None,
                None,
                None,
                Some(&node.id),
                idx as i64,
                child,
            )?;
        }
        Ok(())
    }

    fn has_revisions_table(&self) -> Result<bool, CutfileError> {
        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'revisions'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        Ok(exists.is_some())
    }

    fn read_persisted_head_revision_id(&self) -> Result<Option<String>, CutfileError> {
        let meta_raw: Option<Option<String>> = self
            .conn
            .query_row("SELECT meta FROM film LIMIT 1", [], |row| row.get(0))
            .optional()?;
        let Some(meta_raw) = meta_raw else {
            return Ok(None);
        };
        let meta = parse_json_object(meta_raw)?;
        Ok(meta
            .get(HEAD_REVISION_META_KEY)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string))
    }

    fn write_head_revision_id(&self, rev_id: Option<&str>) -> Result<(), CutfileError> {
        let row_opt: Option<(String, Option<String>)> = self
            .conn
            .query_row("SELECT id, meta FROM film LIMIT 1", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?;
        let Some((film_id, meta_raw)) = row_opt else {
            return Ok(());
        };
        let mut meta = parse_json_object(meta_raw)?;
        if !meta.is_object() {
            meta = empty_json_object();
        }
        if let Some(obj) = meta.as_object_mut() {
            match rev_id {
                Some(id) => {
                    obj.insert(
                        HEAD_REVISION_META_KEY.to_string(),
                        Value::String(id.to_string()),
                    );
                }
                None => {
                    obj.remove(HEAD_REVISION_META_KEY);
                }
            }
        }
        let meta_json = serialize_json_object(&meta)?;
        self.conn.execute(
            "UPDATE film SET meta = ?1 WHERE id = ?2",
            params![meta_json, film_id],
        )?;
        Ok(())
    }

    /// Return the persisted head revision ID, falling back to the latest revision row.
    pub fn get_head_revision_id(&self) -> Result<Option<String>, CutfileError> {
        if !self.has_revisions_table()? {
            return Ok(None);
        }
        if let Some(persisted) = self.read_persisted_head_revision_id()? {
            let exists: Option<String> = self
                .conn
                .query_row(
                    "SELECT id FROM revisions WHERE id = ?1",
                    params![persisted],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_some() {
                return Ok(exists);
            }
        }
        self.conn
            .query_row(
                "SELECT id FROM revisions ORDER BY rowid DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(CutfileError::from)
    }

    /// List committed revisions ordered newest-first, up to `limit` entries.
    pub fn list_revisions(&self, limit: usize) -> Result<Vec<RevisionSummary>, CutfileError> {
        if !self.has_revisions_table()? {
            return Ok(Vec::new());
        }
        let mut stmt = self.conn.prepare(
            "SELECT id, parent_id, created_at, author, message, meta
             FROM revisions
             ORDER BY rowid DESC
             LIMIT ?1",
        )?;
        let mut rows = stmt.query(params![limit as i64])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(RevisionSummary {
                id: row.get(0)?,
                parent_id: row.get(1)?,
                created_at: row.get(2)?,
                author: row.get(3)?,
                message: row.get(4)?,
                meta: parse_json_object(row.get::<_, Option<String>>(5)?)?,
            });
        }
        Ok(out)
    }

    /// Snapshot the 11 canonical graph tables into a new row in `revisions`.
    pub fn commit_revision(
        &self,
        message: &str,
        author: &str,
    ) -> Result<RevisionSummary, CutfileError> {
        self.conn.execute_batch(REVISIONS_TABLE_SQL)?;

        let parent_id = self.get_head_revision_id()?;

        let rev_count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM revisions", [], |row| row.get(0))?;

        let created_at: String = self.conn.query_row(
            "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
            [],
            |row| row.get(0),
        )?;

        let snapshot_val = self.snapshot_graph_tables()?;
        let snapshot_json = serde_json::to_string(&snapshot_val)?;

        let id_seed = format!(
            "{}|{}|{}|{}|{}|{}",
            parent_id.as_deref().unwrap_or(""),
            rev_count,
            created_at,
            author,
            message,
            snapshot_json
        );
        let id = format!("rev_{}", &sha256_hex(id_seed.as_bytes())[..12]);
        let meta = empty_json_object();
        let meta_json = serialize_json_object(&meta)?;

        self.conn.execute_batch("SAVEPOINT cutfile_commit_rev;")?;
        let commit_res = (|| -> Result<(), CutfileError> {
            self.conn.execute(
                "INSERT INTO revisions (id, parent_id, created_at, author, message, snapshot_json, meta)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![id, parent_id, created_at, author, message, snapshot_json, meta_json],
            )?;
            self.write_head_revision_id(Some(&id))?;
            Ok(())
        })();
        match commit_res {
            Ok(()) => {
                self.conn
                    .execute_batch("RELEASE SAVEPOINT cutfile_commit_rev;")?;
            }
            Err(err) => {
                let _ = self
                    .conn
                    .execute_batch("ROLLBACK TO SAVEPOINT cutfile_commit_rev; RELEASE SAVEPOINT cutfile_commit_rev;");
                return Err(err);
            }
        }

        Ok(RevisionSummary {
            id,
            parent_id,
            created_at,
            author: author.to_string(),
            message: message.to_string(),
            meta,
        })
    }

    /// Restore the 11 canonical graph tables from a committed revision snapshot.
    pub fn checkout_revision(&self, rev_id: &str) -> Result<RevisionSummary, CutfileError> {
        if !self.has_revisions_table()? {
            return Err(CutfileError::NotFound(format!(
                "Revision '{rev_id}' not found"
            )));
        }

        let exact = self
            .conn
            .query_row(
                "SELECT id, parent_id, created_at, author, message, snapshot_json, meta
                 FROM revisions WHERE id = ?1",
                params![rev_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, Option<String>>(6)?,
                    ))
                },
            )
            .optional()?;

        let (id, parent_id, created_at, author, message, snapshot_json, meta_raw) = match exact {
            Some(row) => row,
            None => {
                // Support unambiguous prefix lookup (e.g. short revision hash)
                let mut stmt = self.conn.prepare(
                    "SELECT id, parent_id, created_at, author, message, snapshot_json, meta
                     FROM revisions WHERE id LIKE ?1 || '%' LIMIT 2",
                )?;
                let mut rows = stmt.query(params![rev_id])?;
                let first = rows.next()?.map(|row| -> rusqlite::Result<_> {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, Option<String>>(6)?,
                    ))
                });
                let second = rows.next()?;
                match (first, second) {
                    (Some(Ok(row)), None) => row,
                    (Some(Err(e)), _) => return Err(e.into()),
                    (Some(Ok(_)), Some(_)) => {
                        return Err(CutfileError::InvalidData(format!(
                            "Revision prefix '{rev_id}' is ambiguous"
                        )));
                    }
                    (None, _) => {
                        return Err(CutfileError::NotFound(format!(
                            "Revision '{rev_id}' not found"
                        )));
                    }
                }
            }
        };

        let snapshot_val: Value = serde_json::from_str(&snapshot_json)?;
        let snapshot_obj = snapshot_val.as_object().ok_or_else(|| {
            CutfileError::InvalidData(format!(
                "Revision '{id}' snapshot_json is not a JSON object"
            ))
        })?;

        self.conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        let tx_res = (|| -> Result<(), CutfileError> {
            self.conn.execute_batch("BEGIN IMMEDIATE;")?;
            let inner = (|| -> Result<(), CutfileError> {
                self.restore_graph_tables(snapshot_obj)?;
                self.write_head_revision_id(Some(&id))?;
                let mut fk_stmt = self.conn.prepare("PRAGMA foreign_key_check")?;
                let mut fk_rows = fk_stmt.query([])?;
                if fk_rows.next()?.is_some() {
                    return Err(CutfileError::InvalidData(format!(
                        "Foreign key check failed after checkout of revision '{id}'"
                    )));
                }
                Ok(())
            })();
            if let Err(err) = inner {
                let _ = self.conn.execute_batch("ROLLBACK;");
                return Err(err);
            }
            self.conn.execute_batch("COMMIT;")?;
            Ok(())
        })();
        let fk_res = self.conn.execute_batch("PRAGMA foreign_keys = ON;");
        tx_res?;
        fk_res?;

        Ok(RevisionSummary {
            id,
            parent_id,
            created_at,
            author,
            message,
            meta: parse_json_object(meta_raw)?,
        })
    }

    /// Check out the current head revision's parent_id, or return `Ok(None)` if none exists.
    pub fn undo_revision(&self) -> Result<Option<RevisionSummary>, CutfileError> {
        let Some(head_id) = self.get_head_revision_id()? else {
            return Ok(None);
        };
        let parent_id: Option<Option<String>> = self
            .conn
            .query_row(
                "SELECT parent_id FROM revisions WHERE id = ?1",
                params![head_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(Some(parent)) = parent_id else {
            return Ok(None);
        };
        self.checkout_revision(&parent).map(Some)
    }

    fn snapshot_graph_tables(&self) -> Result<Value, CutfileError> {
        let mut root = Map::new();
        for &table in SNAPSHOT_TABLES {
            let sql = format!("SELECT * FROM {table} ORDER BY rowid ASC");
            let mut stmt = self.conn.prepare(&sql)?;
            let col_names: Vec<String> = stmt
                .column_names()
                .into_iter()
                .map(|s| s.to_string())
                .collect();
            let mut rows = stmt.query([])?;
            let mut table_rows = Vec::new();
            while let Some(row) = rows.next()? {
                let mut obj = Map::with_capacity(col_names.len());
                for (idx, col_name) in col_names.iter().enumerate() {
                    let vref = row.get_ref(idx)?;
                    let mut val = sql_value_ref_to_json(vref);
                    if table == "film" && col_name == "meta" {
                        if let Value::String(ref raw) = val {
                            let mut parsed = parse_json_object(Some(raw.clone()))?;
                            if let Some(m) = parsed.as_object_mut() {
                                if m.remove(HEAD_REVISION_META_KEY).is_some() {
                                    val = Value::String(serialize_json_object(&parsed)?);
                                }
                            }
                        }
                    }
                    obj.insert(col_name.clone(), val);
                }
                table_rows.push(Value::Object(obj));
            }
            root.insert(table.to_string(), Value::Array(table_rows));
        }
        Ok(Value::Object(root))
    }

    fn restore_graph_tables(&self, snapshot: &Map<String, Value>) -> Result<(), CutfileError> {
        for &table in SNAPSHOT_TABLES.iter().rev() {
            let delete_sql = format!("DELETE FROM {table}");
            self.conn.execute(&delete_sql, [])?;
        }

        for &table in SNAPSHOT_TABLES {
            let Some(table_val) = snapshot.get(table) else {
                continue;
            };
            let rows = table_val.as_array().ok_or_else(|| {
                CutfileError::InvalidData(format!(
                    "Snapshot entry for table '{table}' is not a JSON array"
                ))
            })?;
            if rows.is_empty() {
                continue;
            }

            // Query actual schema columns so we only bind valid columns for this table.
            let pragma_sql = format!("PRAGMA table_info({table})");
            let mut info_stmt = self.conn.prepare(&pragma_sql)?;
            let valid_cols: HashSet<String> = info_stmt
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<Result<HashSet<_>, _>>()?;

            for row_val in rows {
                let row_obj = row_val.as_object().ok_or_else(|| {
                    CutfileError::InvalidData(format!(
                        "Snapshot row in table '{table}' is not a JSON object"
                    ))
                })?;

                let mut cols: Vec<&str> = Vec::with_capacity(row_obj.len());
                let mut vals: Vec<SqlValue> = Vec::with_capacity(row_obj.len());
                for (k, v) in row_obj {
                    if valid_cols.contains(k.as_str()) {
                        cols.push(k.as_str());
                        vals.push(json_to_sql_value(v));
                    }
                }
                if cols.is_empty() {
                    continue;
                }

                let col_list = cols
                    .iter()
                    .map(|c| format!("\"{c}\""))
                    .collect::<Vec<_>>()
                    .join(", ");
                let placeholders = (1..=cols.len())
                    .map(|i| format!("?{i}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let insert_sql =
                    format!("INSERT INTO {table} ({col_list}) VALUES ({placeholders})");
                self.conn.execute(&insert_sql, params_from_iter(vals))?;
            }
        }
        Ok(())
    }
}

fn sql_value_ref_to_json(vref: ValueRef<'_>) -> Value {
    match vref {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::Number(Number::from(i)),
        ValueRef::Real(f) => Number::from_f64(f)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => Value::String(hex::encode(bytes)),
    }
}

fn json_to_sql_value(v: &Value) -> SqlValue {
    match v {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlValue::Integer(i)
            } else if let Some(u) = n.as_u64() {
                SqlValue::Integer(u as i64)
            } else if let Some(f) = n.as_f64() {
                SqlValue::Real(f)
            } else {
                SqlValue::Null
            }
        }
        Value::String(s) => SqlValue::Text(s.clone()),
        Value::Array(_) | Value::Object(_) => SqlValue::Text(v.to_string()),
    }
}
