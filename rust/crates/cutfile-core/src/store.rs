//! SQLite persistence layer for Cutfile (`.cut`) (`Sequence + Stack + Switch`).
//!
//! Embeds the canonical `schema.sql` (8 tables) directly into the binary and
//! validates the SQLite Application File Format header (`application_id = 0x43555431` /
//! `"CUT1"` and `user_version = 1`) on open.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params, params_from_iter, Connection, OpenFlags, OptionalExtension, Row};
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

use crate::base64;
use crate::rational::RationalTime;
use crate::resolve::resolve_film;
use crate::types::{
    empty_json_object, AnchorEdge, Asset, AssetKind, BlobRecord, CutfileError, EventInterval,
    FilmConfig, LockEntry, NodeKind, NodeRow, NodeSpec, OverlayRow, OverlaySpec, ResolveOverrides,
    ResolvedPlan, RevisionSummary, CUTFILE_APP_ID, CUTFILE_SCHEMA_VERSION, CUTFILE_USER_VERSION,
};

/// Embedded canonical Cutfile SQLite schema (`cutfile/schema.sql`, 8 tables).
pub const SCHEMA_SQL: &str = include_str!("../../../../schema.sql");

/// Array-valued graph tables snapshotted into `revisions.snapshot_json` (in dependency order).
/// `film` is stored separately as a single JSON object.
const SNAPSHOT_ARRAY_TABLES: &[&str] = &["assets", "events", "nodes", "overlays", "locks"];

/// All 8 canonical tables (in dependency order for restore/load).
const ALL_DUMP_ARRAY_TABLES: &[&str] = &[
    "assets",
    "events",
    "nodes",
    "overlays",
    "locks",
    "revisions",
];

/// Internal `film.meta` key used across TS, Python, Rust, and Swift to persist revision HEAD
/// without altering the canonical 8-table Cutfile schema.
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
    /// initialized with the Cutfile SQLite schema, root film row, and default root node.
    pub fn create<P: AsRef<Path>>(path: P, film: &FilmConfig) -> Result<Self, CutfileError> {
        let path_buf = path.as_ref().to_path_buf();
        let conn = if path_buf == Path::new(":memory:") {
            Connection::open_in_memory()?
        } else {
            Connection::open(&path_buf)?
        };
        Self::initialize_connection(conn, path_buf, film)
    }

    /// Create an in-memory Cutfile database initialized with the Cutfile schema.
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
        conn.execute_batch(&format!(
            "PRAGMA application_id = {CUTFILE_APP_ID}; PRAGMA user_version = {CUTFILE_USER_VERSION};"
        ))?;

        let fps = film.fps.normalized();
        let meta_json = serialize_json_object(&film.meta)?;
        conn.execute(
            "INSERT INTO film (
                id, schema_version, root_node_id,
                width, height, fps_num, fps_den, color_space,
                sample_rate, channels, target_lufs, meta
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                film.id,
                film.schema_version,
                film.root_node_id,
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

        // Ensure default root node exists (callers can upsert it to 'stack' or 'switch' via put_node)
        conn.execute(
            "INSERT OR IGNORE INTO nodes (id, kind, meta) VALUES (?1, 'sequence', '{}')",
            params![film.root_node_id],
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
        Self::open_with_flags(path, flags)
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

    /// Convenience wrapper for `resolve_film(self, overrides)`.
    pub fn resolve(&self, overrides: &ResolveOverrides) -> Result<ResolvedPlan, CutfileError> {
        resolve_film(self, overrides)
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
                "SELECT id, schema_version, root_node_id, width, height,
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
            root_node_id,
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
            root_node_id,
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

    /// Update `film.meta` while preserving internal revision HEAD tracking.
    pub fn update_film_meta(&self, meta: &Value) -> Result<(), CutfileError> {
        let film_id: String = self
            .conn
            .query_row("SELECT id FROM film LIMIT 1", [], |row| row.get(0))
            .optional()?
            .ok_or_else(|| {
                CutfileError::NotFound("Cutfile file contains no film row".to_string())
            })?;
        let head = self.read_persisted_head_revision_id()?;
        let mut new_meta = if meta.is_object() {
            meta.clone()
        } else {
            empty_json_object()
        };
        if let (Some(h), Some(obj)) = (head, new_meta.as_object_mut()) {
            obj.insert(HEAD_REVISION_META_KEY.to_string(), Value::String(h));
        }
        let meta_json = serialize_json_object(&new_meta)?;
        self.conn.execute(
            "UPDATE film SET meta = ?1 WHERE id = ?2",
            params![meta_json, film_id],
        )?;
        Ok(())
    }

    /// Insert or update an asset row without cascading deletes on `events`.
    pub fn put_asset(&self, asset: &Asset) -> Result<(), CutfileError> {
        let fps = asset.fps.map(RationalTime::normalized);
        let dur = asset.duration.map(RationalTime::normalized);
        let meta_json = serialize_json_object(&asset.meta)?;

        self.conn.execute(
            "INSERT INTO assets (
                id, kind, uri, proxy_uri, blob_sha256, sha256, engine,
                width, height, fps_num, fps_den, sample_rate, channels,
                color_space, duration_num, duration_den, start_tc, meta
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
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
                meta = excluded.meta",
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

    /// Insert or update an indexed event interval.
    pub fn put_event(&self, ev: &EventInterval) -> Result<(), CutfileError> {
        let t_in = ev.in_time.normalized();
        let t_out = ev.out_time.normalized();
        let meta_json = serialize_json_object(&ev.meta)?;
        self.conn.execute(
            "INSERT INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
                asset_id = excluded.asset_id,
                kind = excluded.kind,
                label = excluded.label,
                in_num = excluded.in_num,
                in_den = excluded.in_den,
                out_num = excluded.out_num,
                out_den = excluded.out_den,
                meta = excluded.meta",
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

    fn decode_event_row(row: &Row<'_>) -> Result<EventInterval, CutfileError> {
        let id: String = row.get(0)?;
        let asset_id: String = row.get(1)?;
        let kind: String = row.get(2)?;
        let label: String = row.get(3)?;
        let in_num: i64 = row.get(4)?;
        let in_den: i64 = row.get(5)?;
        let out_num: i64 = row.get(6)?;
        let out_den: i64 = row.get(7)?;
        let meta_raw: Option<String> = row.get(8)?;
        let in_time = RationalTime::try_new(in_num, in_den).ok_or_else(|| {
            CutfileError::InvalidData(format!("invalid event in {in_num}/{in_den}"))
        })?;
        let out_time = RationalTime::try_new(out_num, out_den).ok_or_else(|| {
            CutfileError::InvalidData(format!("invalid event out {out_num}/{out_den}"))
        })?;
        Ok(EventInterval {
            id,
            asset_id,
            kind,
            label,
            in_time,
            out_time,
            meta: parse_json_object(meta_raw)?,
        })
    }

    /// Fetch an indexed event interval by ID.
    pub fn get_event(&self, id: &str) -> Result<Option<EventInterval>, CutfileError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta
             FROM events WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(Self::decode_event_row(row)?)),
            None => Ok(None),
        }
    }

    /// List all indexed events belonging to a specific asset, ordered by `(in_num/in_den, id)`.
    pub fn list_events_for_asset(&self, asset_id: &str) -> Result<Vec<EventInterval>, CutfileError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta
             FROM events WHERE asset_id = ?1 ORDER BY CAST(in_num AS REAL) / in_den ASC, id ASC",
        )?;
        let mut rows = stmt.query(params![asset_id])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(Self::decode_event_row(row)?);
        }
        Ok(out)
    }

    /// Insert or update a single node row in the unified `nodes` table without cascading deletes.
    pub fn put_node(&self, node: &NodeRow) -> Result<(), CutfileError> {
        let t_in = node.in_time.map(RationalTime::normalized);
        let t_out = node.out_time.map(RationalTime::normalized);
        let dur = node.duration.map(RationalTime::normalized);
        let rate = node.rate.normalized();
        let params_json = serialize_json_object(&node.params)?;
        let meta_json = serialize_json_object(&node.meta)?;

        self.conn.execute(
            "INSERT INTO nodes (
                id, parent_id, overlay_id, ord, kind, layer,
                option_key, active_option, asset_id,
                in_num, in_den, out_num, out_den,
                duration_num, duration_den, rate_num, rate_den,
                op_name, params, meta
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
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
                meta = excluded.meta",
            params![
                node.id,
                node.parent_id,
                node.overlay_id,
                node.ord,
                node.kind.as_str(),
                node.layer as i64,
                node.option_key,
                node.active_option,
                node.asset_id,
                t_in.map(|r| r.num),
                t_in.map(|r| r.den),
                t_out.map(|r| r.num),
                t_out.map(|r| r.den),
                dur.map(|r| r.num),
                dur.map(|r| r.den),
                rate.num,
                rate.den,
                node.op_name,
                params_json,
                meta_json,
            ],
        )?;
        Ok(())
    }

    /// Recursively insert or update a `NodeSpec` subtree under `parent_id` or `overlay_id`.
    pub fn put_node_tree(
        &self,
        parent_id: Option<&str>,
        overlay_id: Option<&str>,
        ord: i64,
        spec: &NodeSpec,
    ) -> Result<(), CutfileError> {
        let row = NodeRow {
            id: spec.id.clone(),
            parent_id: parent_id.map(ToString::to_string),
            overlay_id: overlay_id.map(ToString::to_string),
            ord,
            kind: spec.kind,
            layer: spec.layer,
            option_key: spec.option_key.clone(),
            active_option: spec.active_option.clone(),
            asset_id: spec.asset_id.clone(),
            in_time: spec.in_time,
            out_time: spec.out_time,
            duration: spec.duration,
            rate: spec.rate.unwrap_or(RationalTime::ONE),
            op_name: spec.op_name.clone(),
            params: spec.params.clone(),
            meta: spec.meta.clone(),
        };
        self.put_node(&row)?;
        for (idx, child) in spec.children.iter().enumerate() {
            self.put_node_tree(Some(&spec.id), None, idx as i64, child)?;
        }
        Ok(())
    }

    fn decode_node_row(row: &Row<'_>) -> Result<NodeRow, CutfileError> {
        let id: String = row.get(0)?;
        let parent_id: Option<String> = row.get(1)?;
        let overlay_id: Option<String> = row.get(2)?;
        let ord: i64 = row.get(3)?;
        let kind_str: String = row.get(4)?;
        let kind = NodeKind::from_str(&kind_str)?;
        let layer: i64 = row.get(5)?;
        let option_key: Option<String> = row.get(6)?;
        let active_option: Option<String> = row.get(7)?;
        let asset_id: Option<String> = row.get(8)?;
        let in_num: Option<i64> = row.get(9)?;
        let in_den: Option<i64> = row.get(10)?;
        let out_num: Option<i64> = row.get(11)?;
        let out_den: Option<i64> = row.get(12)?;
        let dur_num: Option<i64> = row.get(13)?;
        let dur_den: Option<i64> = row.get(14)?;
        let rate_num: i64 = row.get(15)?;
        let rate_den: i64 = row.get(16)?;
        let op_name: Option<String> = row.get(17)?;
        let params = parse_json_object(row.get::<_, Option<String>>(18)?)?;
        let meta = parse_json_object(row.get::<_, Option<String>>(19)?)?;

        let in_time = match (in_num, in_den) {
            (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                CutfileError::InvalidData(format!("invalid node '{id}' in {n}/{d}"))
            })?),
            _ => None,
        };
        let out_time = match (out_num, out_den) {
            (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                CutfileError::InvalidData(format!("invalid node '{id}' out {n}/{d}"))
            })?),
            _ => None,
        };
        let duration = match (dur_num, dur_den) {
            (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                CutfileError::InvalidData(format!("invalid node '{id}' duration {n}/{d}"))
            })?),
            _ => None,
        };
        let rate = RationalTime::try_new(rate_num, rate_den).ok_or_else(|| {
            CutfileError::InvalidData(format!("invalid node '{id}' rate {rate_num}/{rate_den}"))
        })?;

        Ok(NodeRow {
            id,
            parent_id,
            overlay_id,
            ord,
            kind,
            layer: layer as i32,
            option_key,
            active_option,
            asset_id,
            in_time,
            out_time,
            duration,
            rate,
            op_name,
            params,
            meta,
        })
    }

    /// Fetch a node row by ID.
    pub fn get_node(&self, id: &str) -> Result<Option<NodeRow>, CutfileError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, parent_id, overlay_id, ord, kind, layer,
                    option_key, active_option, asset_id,
                    in_num, in_den, out_num, out_den,
                    duration_num, duration_den, rate_num, rate_den,
                    op_name, params, meta
             FROM nodes WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(Self::decode_node_row(row)?)),
            None => Ok(None),
        }
    }

    /// List direct children of `parent_id`, ordered by `(ord ASC, id ASC)`.
    pub fn list_children(&self, parent_id: &str) -> Result<Vec<NodeRow>, CutfileError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, parent_id, overlay_id, ord, kind, layer,
                    option_key, active_option, asset_id,
                    in_num, in_den, out_num, out_den,
                    duration_num, duration_den, rate_num, rate_den,
                    op_name, params, meta
             FROM nodes WHERE parent_id = ?1 ORDER BY ord ASC, id ASC",
        )?;
        let mut rows = stmt.query(params![parent_id])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(Self::decode_node_row(row)?);
        }
        Ok(out)
    }

    /// List all nodes in the film, ordered by `(ord ASC, id ASC)`.
    pub fn list_nodes(&self) -> Result<Vec<NodeRow>, CutfileError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, parent_id, overlay_id, ord, kind, layer,
                    option_key, active_option, asset_id,
                    in_num, in_den, out_num, out_den,
                    duration_num, duration_den, rate_num, rate_den,
                    op_name, params, meta
             FROM nodes ORDER BY ord ASC, id ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(Self::decode_node_row(row)?);
        }
        Ok(out)
    }

    /// List all `switch` nodes in the film, ordered by ID.
    pub fn list_switches(&self) -> Result<Vec<NodeRow>, CutfileError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, parent_id, overlay_id, ord, kind, layer,
                    option_key, active_option, asset_id,
                    in_num, in_den, out_num, out_den,
                    duration_num, duration_den, rate_num, rate_den,
                    op_name, params, meta
             FROM nodes WHERE kind = 'switch' ORDER BY id ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(Self::decode_node_row(row)?);
        }
        Ok(out)
    }

    /// Delete a node (and cascade to its children, locks, and referencing overlays).
    pub fn delete_node(&self, id: &str) -> Result<bool, CutfileError> {
        let changed = self
            .conn
            .execute("DELETE FROM nodes WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    /// Return the next sequential `ord` for appending a child under `parent_id`.
    pub fn next_child_ord(&self, parent_id: &str) -> Result<i64, CutfileError> {
        let next = self.conn.query_row(
            "SELECT COALESCE(MAX(ord), -1) + 1 FROM nodes WHERE parent_id = ?1",
            params![parent_id],
            |row| row.get::<_, i64>(0),
        )?;
        Ok(next)
    }

    /// Atomically update `active_option` on a `kind = 'switch'` node after verifying the option exists.
    pub fn set_active_option(
        &self,
        switch_id: &str,
        option_key: &str,
    ) -> Result<(), CutfileError> {
        let kind: Option<String> = self
            .conn
            .query_row(
                "SELECT kind FROM nodes WHERE id = ?1",
                params![switch_id],
                |row| row.get(0),
            )
            .optional()?;
        match kind.as_deref() {
            Some("switch") => {}
            _ => {
                return Err(CutfileError::NotFound(format!(
                    "Switch node '{switch_id}' not found"
                )));
            }
        }

        let child_exists: Option<String> = self
            .conn
            .query_row(
                "SELECT id FROM nodes WHERE parent_id = ?1 AND option_key = ?2 LIMIT 1",
                params![switch_id, option_key],
                |row| row.get(0),
            )
            .optional()?;
        if child_exists.is_none() {
            return Err(CutfileError::NotFound(format!(
                "Option '{option_key}' does not exist on switch '{switch_id}'"
            )));
        }

        self.conn.execute(
            "UPDATE nodes SET active_option = ?1 WHERE id = ?2",
            params![option_key, switch_id],
        )?;
        Ok(())
    }

    /// Insert or replace a constraint-anchored overlay and its attached node subtree(s).
    pub fn put_overlay(&self, overlay: &OverlaySpec) -> Result<(), CutfileError> {
        let s_off = overlay.start_offset.unwrap_or(RationalTime::ZERO).normalized();
        let s_fb = overlay.start_fallback_offset.map(RationalTime::normalized);
        let dur = overlay.duration.map(RationalTime::normalized);
        let e_off = overlay.end_offset.unwrap_or(RationalTime::ZERO).normalized();
        let meta_json = serialize_json_object(&overlay.meta)?;

        self.conn.execute_batch("SAVEPOINT cutfile_put_overlay;")?;
        let res = (|| -> Result<(), CutfileError> {
            self.conn.execute(
                "INSERT INTO overlays (
                    id, layer,
                    start_ref_node_id, start_event_id, start_edge,
                    start_offset_num, start_offset_den,
                    start_fallback_num, start_fallback_den,
                    duration_num, duration_den,
                    end_ref_node_id, end_event_id, end_edge,
                    end_offset_num, end_offset_den,
                    meta
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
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
                    meta = excluded.meta",
                params![
                    overlay.id,
                    overlay.layer as i64,
                    overlay.start_ref_node_id,
                    overlay.start_event_id,
                    overlay.start_edge.unwrap_or(AnchorEdge::Start).as_str(),
                    s_off.num,
                    s_off.den,
                    s_fb.map(|r| r.num),
                    s_fb.map(|r| r.den),
                    dur.map(|r| r.num),
                    dur.map(|r| r.den),
                    overlay.end_ref_node_id,
                    overlay.end_event_id,
                    overlay.end_edge.map(AnchorEdge::as_str),
                    e_off.num,
                    e_off.den,
                    meta_json,
                ],
            )?;

            self.conn.execute(
                "DELETE FROM nodes WHERE overlay_id = ?1",
                params![overlay.id],
            )?;
            for (idx, node) in overlay.nodes.iter().enumerate() {
                self.put_node_tree(None, Some(&overlay.id), idx as i64, node)?;
            }
            Ok(())
        })();

        match res {
            Ok(()) => {
                self.conn
                    .execute_batch("RELEASE SAVEPOINT cutfile_put_overlay;")?;
                Ok(())
            }
            Err(err) => {
                let _ = self.conn.execute_batch(
                    "ROLLBACK TO SAVEPOINT cutfile_put_overlay; RELEASE SAVEPOINT cutfile_put_overlay;",
                );
                Err(err)
            }
        }
    }

    fn decode_overlay_row(row: &Row<'_>) -> Result<OverlayRow, CutfileError> {
        let id: String = row.get(0)?;
        let layer: i64 = row.get(1)?;
        let start_ref_node_id: String = row.get(2)?;
        let start_event_id: Option<String> = row.get(3)?;
        let start_edge_str: String = row.get(4)?;
        let start_edge = AnchorEdge::from_str(&start_edge_str)?;
        let start_offset_num: i64 = row.get(5)?;
        let start_offset_den: i64 = row.get(6)?;
        let start_fallback_num: Option<i64> = row.get(7)?;
        let start_fallback_den: Option<i64> = row.get(8)?;
        let duration_num: Option<i64> = row.get(9)?;
        let duration_den: Option<i64> = row.get(10)?;
        let end_ref_node_id: Option<String> = row.get(11)?;
        let end_event_id: Option<String> = row.get(12)?;
        let end_edge_str: Option<String> = row.get(13)?;
        let end_offset_num: i64 = row.get(14)?;
        let end_offset_den: i64 = row.get(15)?;
        let meta = parse_json_object(row.get::<_, Option<String>>(16)?)?;

        let start_offset = RationalTime::try_new(start_offset_num, start_offset_den).ok_or_else(
            || {
                CutfileError::InvalidData(format!(
                    "invalid start_offset {start_offset_num}/{start_offset_den} on overlay '{id}'"
                ))
            },
        )?;
        let start_fallback_offset = match (start_fallback_num, start_fallback_den) {
            (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                CutfileError::InvalidData(format!(
                    "invalid start_fallback {n}/{d} on overlay '{id}'"
                ))
            })?),
            _ => None,
        };
        let duration = match (duration_num, duration_den) {
            (Some(n), Some(d)) => Some(RationalTime::try_new(n, d).ok_or_else(|| {
                CutfileError::InvalidData(format!("invalid duration {n}/{d} on overlay '{id}'"))
            })?),
            _ => None,
        };
        let end_edge = end_edge_str
            .as_deref()
            .map(AnchorEdge::from_str)
            .transpose()?;
        let end_offset = RationalTime::try_new(end_offset_num, end_offset_den).ok_or_else(|| {
            CutfileError::InvalidData(format!(
                "invalid end_offset {end_offset_num}/{end_offset_den} on overlay '{id}'"
            ))
        })?;

        Ok(OverlayRow {
            id,
            layer: layer as i32,
            start_ref_node_id,
            start_event_id,
            start_edge,
            start_offset,
            start_fallback_offset,
            duration,
            end_ref_node_id,
            end_event_id,
            end_edge,
            end_offset,
            meta,
        })
    }

    /// Fetch an overlay row by ID.
    pub fn get_overlay(&self, id: &str) -> Result<Option<OverlayRow>, CutfileError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, layer, start_ref_node_id, start_event_id, start_edge,
                    start_offset_num, start_offset_den,
                    start_fallback_num, start_fallback_den,
                    duration_num, duration_den,
                    end_ref_node_id, end_event_id, end_edge,
                    end_offset_num, end_offset_den, meta
             FROM overlays WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(Self::decode_overlay_row(row)?)),
            None => Ok(None),
        }
    }

    /// List all overlay rows ordered by `(layer ASC, id ASC)`.
    pub fn list_overlays(&self) -> Result<Vec<OverlayRow>, CutfileError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, layer, start_ref_node_id, start_event_id, start_edge,
                    start_offset_num, start_offset_den,
                    start_fallback_num, start_fallback_den,
                    duration_num, duration_den,
                    end_ref_node_id, end_event_id, end_edge,
                    end_offset_num, end_offset_den, meta
             FROM overlays ORDER BY layer ASC, id ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(Self::decode_overlay_row(row)?);
        }
        Ok(out)
    }

    /// Delete an overlay (and cascade to its attached nodes).
    pub fn delete_overlay(&self, id: &str) -> Result<bool, CutfileError> {
        let changed = self
            .conn
            .execute("DELETE FROM overlays WHERE id = ?1", params![id])?;
        Ok(changed > 0)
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

    // -------------------------------------------------------------------------
    // Revisions & Undo (6-table graph snapshots)
    // -------------------------------------------------------------------------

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

    /// Snapshot the film graph (`film`, `assets`, `events`, `nodes`, `overlays`, `locks`)
    /// into a new row in `revisions`.
    pub fn commit_revision(
        &self,
        message: &str,
        author: &str,
    ) -> Result<RevisionSummary, CutfileError> {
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
                let _ = self.conn.execute_batch(
                    "ROLLBACK TO SAVEPOINT cutfile_commit_rev; RELEASE SAVEPOINT cutfile_commit_rev;",
                );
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

    /// Restore the film graph (`film`, `assets`, `events`, `nodes`, `overlays`, `locks`)
    /// from a committed revision snapshot in one atomic transaction with FK verification.
    pub fn checkout_revision(&self, rev_id: &str) -> Result<RevisionSummary, CutfileError> {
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
                Self::verify_foreign_keys(&self.conn, &format!("checkout of revision '{id}'"))?;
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

    /// Check out the current head revision's `parent_id`, or return `Ok(None)` if none exists.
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

    // -------------------------------------------------------------------------
    // Lossless JSON Dump / Load (all 8 tables including base64 blobs)
    // -------------------------------------------------------------------------

    /// Export the entire `.cut` database losslessly to JSON (`schema_version: "cutfile/v1"`,
    /// `film`, `blobs` (base64), `assets`, `events`, `nodes`, `overlays`, `locks`, `revisions`).
    pub fn dump_json(&self) -> Result<Value, CutfileError> {
        let mut root = Map::new();
        root.insert(
            "schema_version".to_string(),
            Value::String(CUTFILE_SCHEMA_VERSION.to_string()),
        );

        let film_rows = Self::dump_table_rows(&self.conn, "film", false)?;
        let film_val = film_rows
            .into_iter()
            .next()
            .ok_or_else(|| CutfileError::NotFound("Cutfile file contains no film row".into()))?;
        root.insert("film".to_string(), film_val);

        // Dump blobs with base64-encoded payloads
        let mut blob_stmt = self.conn.prepare(
            "SELECT sha256, mime, byte_length, data, created_at FROM blobs ORDER BY rowid ASC",
        )?;
        let mut blob_rows = blob_stmt.query([])?;
        let mut blobs_out = Vec::new();
        while let Some(row) = blob_rows.next()? {
            let sha256: String = row.get(0)?;
            let mime: String = row.get(1)?;
            let byte_length: i64 = row.get(2)?;
            let data: Vec<u8> = row.get(3)?;
            let created_at: String = row.get(4)?;
            let mut obj = Map::new();
            obj.insert("sha256".to_string(), Value::String(sha256));
            obj.insert("mime".to_string(), Value::String(mime));
            obj.insert("byte_length".to_string(), Value::Number(Number::from(byte_length)));
            obj.insert("data_base64".to_string(), Value::String(base64::encode(&data)));
            obj.insert("created_at".to_string(), Value::String(created_at));
            blobs_out.push(Value::Object(obj));
        }
        root.insert("blobs".to_string(), Value::Array(blobs_out));

        for &table in ALL_DUMP_ARRAY_TABLES {
            let rows = Self::dump_table_rows(&self.conn, table, false)?;
            root.insert(table.to_string(), Value::Array(rows));
        }

        Ok(Value::Object(root))
    }

    /// Reconstruct a `.cut` file on disk (or `":memory:"`) from a lossless JSON dump.
    pub fn load_json<P: AsRef<Path>>(path: P, dump: &Value) -> Result<Self, CutfileError> {
        let path_buf = path.as_ref().to_path_buf();
        let conn = if path_buf == Path::new(":memory:") {
            Connection::open_in_memory()?
        } else {
            Connection::open(&path_buf)?
        };
        Self::load_json_into_connection(conn, path_buf, dump)
    }

    /// Reconstruct an in-memory `.cut` database from a lossless JSON dump.
    pub fn load_json_in_memory(dump: &Value) -> Result<Self, CutfileError> {
        let conn = Connection::open_in_memory()?;
        Self::load_json_into_connection(conn, PathBuf::from(":memory:"), dump)
    }

    fn load_json_into_connection(
        conn: Connection,
        path: PathBuf,
        dump: &Value,
    ) -> Result<Self, CutfileError> {
        let obj = dump.as_object().ok_or_else(|| {
            CutfileError::InvalidData("Cutfile dump must be a JSON object".to_string())
        })?;
        let version = obj
            .get("schema_version")
            .and_then(Value::as_str)
            .unwrap_or("");
        if version != CUTFILE_SCHEMA_VERSION {
            return Err(CutfileError::InvalidData(format!(
                "Unsupported Cutfile dump schema_version '{version}' (expected '{CUTFILE_SCHEMA_VERSION}')"
            )));
        }
        if obj.get("film").is_none() {
            return Err(CutfileError::InvalidData(
                "Cutfile dump is missing 'film' entry".to_string(),
            ));
        }

        conn.execute_batch(SCHEMA_SQL)?;
        conn.execute_batch(&format!(
            "PRAGMA application_id = {CUTFILE_APP_ID}; PRAGMA user_version = {CUTFILE_USER_VERSION};"
        ))?;
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;

        let tx_res = (|| -> Result<(), CutfileError> {
            conn.execute_batch("BEGIN IMMEDIATE;")?;
            let inner = (|| -> Result<(), CutfileError> {
                // Clear all 8 tables in reverse dependency order
                for table in [
                    "revisions",
                    "locks",
                    "overlays",
                    "nodes",
                    "events",
                    "assets",
                    "blobs",
                    "film",
                ] {
                    conn.execute(&format!("DELETE FROM {table}"), [])?;
                }

                // Restore film (object or 1-element array)
                if let Some(film_val) = obj.get("film") {
                    Self::insert_table_from_json(&conn, "film", film_val)?;
                }

                // Restore blobs (decoding base64 into raw SQLite BLOB)
                if let Some(blobs_val) = obj.get("blobs") {
                    let blobs = blobs_val.as_array().ok_or_else(|| {
                        CutfileError::InvalidData("Dump 'blobs' entry is not an array".to_string())
                    })?;
                    for b in blobs {
                        let b_obj = b.as_object().ok_or_else(|| {
                            CutfileError::InvalidData(
                                "Dump blob entry is not a JSON object".to_string(),
                            )
                        })?;
                        let sha256 = b_obj
                            .get("sha256")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                CutfileError::InvalidData("Dump blob missing 'sha256'".to_string())
                            })?;
                        let mime = b_obj
                            .get("mime")
                            .and_then(Value::as_str)
                            .unwrap_or("application/octet-stream");
                        let b64 = b_obj
                            .get("data_base64")
                            .or_else(|| b_obj.get("data"))
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                CutfileError::InvalidData(format!(
                                    "Dump blob '{sha256}' missing 'data_base64'"
                                ))
                            })?;
                        let data = base64::decode(b64)?;
                        let byte_length = b_obj
                            .get("byte_length")
                            .and_then(Value::as_i64)
                            .unwrap_or(data.len() as i64);
                        if let Some(created_at) = b_obj.get("created_at").and_then(Value::as_str) {
                            conn.execute(
                                "INSERT INTO blobs (sha256, mime, byte_length, data, created_at)
                                 VALUES (?1, ?2, ?3, ?4, ?5)",
                                params![sha256, mime, byte_length, data, created_at],
                            )?;
                        } else {
                            conn.execute(
                                "INSERT INTO blobs (sha256, mime, byte_length, data)
                                 VALUES (?1, ?2, ?3, ?4)",
                                params![sha256, mime, byte_length, data],
                            )?;
                        }
                    }
                }

                // Restore remaining tables
                for &table in ALL_DUMP_ARRAY_TABLES {
                    if let Some(table_val) = obj.get(table) {
                        Self::insert_table_from_json(&conn, table, table_val)?;
                    }
                }

                Self::verify_foreign_keys(&conn, "load_json")?;
                Ok(())
            })();
            if let Err(err) = inner {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(err);
            }
            conn.execute_batch("COMMIT;")?;
            Ok(())
        })();
        let fk_res = conn.execute_batch("PRAGMA foreign_keys = ON;");
        tx_res?;
        fk_res?;

        Ok(Self { conn, path })
    }

    // -------------------------------------------------------------------------
    // Internal snapshot / restore helpers
    // -------------------------------------------------------------------------

    fn verify_foreign_keys(conn: &Connection, context: &str) -> Result<(), CutfileError> {
        let mut fk_stmt = conn.prepare("PRAGMA foreign_key_check")?;
        let mut fk_rows = fk_stmt.query([])?;
        if fk_rows.next()?.is_some() {
            return Err(CutfileError::InvalidData(format!(
                "Foreign key check failed after {context}"
            )));
        }
        Ok(())
    }

    fn dump_table_rows(
        conn: &Connection,
        table: &str,
        strip_head_key: bool,
    ) -> Result<Vec<Value>, CutfileError> {
        let sql = format!("SELECT * FROM {table} ORDER BY rowid ASC");
        let mut stmt = conn.prepare(&sql)?;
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
                if strip_head_key && table == "film" && col_name == "meta" {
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
        Ok(table_rows)
    }

    fn snapshot_graph_tables(&self) -> Result<Value, CutfileError> {
        let mut root = Map::new();
        root.insert(
            "schema_version".to_string(),
            Value::String(CUTFILE_SCHEMA_VERSION.to_string()),
        );

        let film_rows = Self::dump_table_rows(&self.conn, "film", true)?;
        let film_val = film_rows.into_iter().next().unwrap_or(Value::Null);
        root.insert("film".to_string(), film_val);

        for &table in SNAPSHOT_ARRAY_TABLES {
            let rows = Self::dump_table_rows(&self.conn, table, false)?;
            root.insert(table.to_string(), Value::Array(rows));
        }
        Ok(Value::Object(root))
    }

    fn restore_graph_tables(&self, snapshot: &Map<String, Value>) -> Result<(), CutfileError> {
        for &table in SNAPSHOT_ARRAY_TABLES.iter().rev() {
            self.conn.execute(&format!("DELETE FROM {table}"), [])?;
        }
        self.conn.execute("DELETE FROM film", [])?;

        if let Some(film_val) = snapshot.get("film") {
            if !film_val.is_null() {
                Self::insert_table_from_json(&self.conn, "film", film_val)?;
            }
        }
        for &table in SNAPSHOT_ARRAY_TABLES {
            if let Some(table_val) = snapshot.get(table) {
                Self::insert_table_from_json(&self.conn, table, table_val)?;
            }
        }
        Ok(())
    }

    fn insert_table_from_json(
        conn: &Connection,
        table: &str,
        val: &Value,
    ) -> Result<(), CutfileError> {
        let row_slice: Vec<&Value> = match val {
            Value::Array(arr) => arr.iter().collect(),
            Value::Object(_) => vec![val],
            Value::Null => return Ok(()),
            _ => {
                return Err(CutfileError::InvalidData(format!(
                    "Snapshot/dump entry for table '{table}' must be a JSON object or array"
                )));
            }
        };
        if row_slice.is_empty() {
            return Ok(());
        }

        let pragma_sql = format!("PRAGMA table_info({table})");
        let mut info_stmt = conn.prepare(&pragma_sql)?;
        let valid_cols: HashSet<String> = info_stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<HashSet<_>, _>>()?;

        for row_val in row_slice {
            let row_obj = row_val.as_object().ok_or_else(|| {
                CutfileError::InvalidData(format!(
                    "Row in table '{table}' is not a JSON object"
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
            let insert_sql = format!("INSERT INTO {table} ({col_list}) VALUES ({placeholders})");
            conn.execute(&insert_sql, params_from_iter(vals))?;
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
        ValueRef::Blob(bytes) => Value::String(base64::encode(bytes)),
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
