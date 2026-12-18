import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { RationalTime } from "./rational.ts";
import {
  CUTFILE_APP_ID,
  CUTFILE_SCHEMA_VERSION,
  CUTFILE_USER_VERSION,
  type AnchorEdge,
  type Asset,
  type EventInterval,
  type FilmConfig,
  type GcBlobsOptions,
  type GcBlobsResult,
  type LockEntry,
  type MetaObject,
  type NodeSpec,
  type OverlaySpec,
  type RevisionRecord,
  type RevisionSummary,
  type SequenceItemKind,
} from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL_PATH = join(__dirname, "..", "schema.sql");
const HEAD_REVISION_META_KEY = "__cutfile_head_revision_id";

const REVISIONS_DDL = `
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
`;

const SNAPSHOT_TABLES: ReadonlyArray<{ name: string; columns: readonly string[] }> = [
  {
    name: "film",
    columns: [
      "id",
      "schema_version",
      "root_sequence_id",
      "width",
      "height",
      "fps_num",
      "fps_den",
      "color_space",
      "sample_rate",
      "channels",
      "target_lufs",
      "meta",
    ],
  },
  {
    name: "assets",
    columns: [
      "id",
      "kind",
      "uri",
      "proxy_uri",
      "blob_sha256",
      "sha256",
      "engine",
      "width",
      "height",
      "fps_num",
      "fps_den",
      "sample_rate",
      "channels",
      "color_space",
      "duration_num",
      "duration_den",
      "start_tc",
      "meta",
    ],
  },
  {
    name: "sequences",
    columns: ["id", "meta"],
  },
  {
    name: "spans",
    columns: ["id", "active_take_id", "meta"],
  },
  {
    name: "takes",
    columns: ["id", "span_id", "duration_num", "duration_den", "meta"],
  },
  {
    name: "branch_points",
    columns: ["id", "active_branch_id", "meta"],
  },
  {
    name: "branches",
    columns: ["id", "branch_point_id", "sequence_id", "meta"],
  },
  {
    name: "sequence_items",
    columns: ["sequence_id", "ord", "item_kind", "item_id"],
  },
  {
    name: "nodes",
    columns: [
      "id",
      "owner_kind",
      "span_id",
      "take_id",
      "overlay_id",
      "parent_node_id",
      "ord",
      "kind",
      "layer",
      "asset_id",
      "in_num",
      "in_den",
      "out_num",
      "out_den",
      "rate_num",
      "rate_den",
      "op_name",
      "params",
      "meta",
    ],
  },
  {
    name: "overlays",
    columns: [
      "id",
      "layer",
      "start_ref_span_id",
      "start_event_id",
      "start_edge",
      "start_offset_num",
      "start_offset_den",
      "start_fallback_num",
      "start_fallback_den",
      "duration_num",
      "duration_den",
      "end_ref_span_id",
      "end_event_id",
      "end_edge",
      "end_offset_num",
      "end_offset_den",
      "meta",
    ],
  },
  {
    name: "locks",
    columns: ["node_id", "input_hash", "blob_sha256", "cached_uri", "sha256", "locked_at", "meta"],
  },
];

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  return JSON.parse(raw) as T;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export class Cutfile {
  readonly db: DatabaseSync;
  readonly path: string;
  private headRevisionId: string | null = null;

  private constructor(db: DatabaseSync, path: string) {
    this.db = db;
    this.path = path;
  }

  /** Create a new .cut file (or :memory:) initialized with the Cutfile v1 SQLite schema. */
  static create(path: string, film: Omit<FilmConfig, "schema_version"> & { schema_version?: string }): Cutfile {
    const db = new DatabaseSync(path);
    const schemaSql = readFileSync(SCHEMA_SQL_PATH, "utf8");
    db.exec(schemaSql);

    const fps = RationalTime.from(film.fps);
    db.prepare(`
      INSERT INTO film (
        id, schema_version, root_sequence_id,
        width, height, fps_num, fps_den, color_space,
        sample_rate, channels, target_lufs, meta
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      film.id,
      film.schema_version ?? CUTFILE_SCHEMA_VERSION,
      film.root_sequence_id,
      film.width,
      film.height,
      Number(fps.num),
      Number(fps.den),
      film.color_space,
      film.sample_rate,
      film.channels,
      film.target_lufs,
      JSON.stringify(film.meta ?? {})
    );

    // Ensure root sequence exists
    db.prepare(`INSERT OR IGNORE INTO sequences (id, meta) VALUES (?, '{}')`).run(film.root_sequence_id);
    return new Cutfile(db, path);
  }

  /** Open an existing .cut file and validate its CUT1 magic header. */
  static open(path: string, options?: { readOnly?: boolean }): Cutfile {
    const db = new DatabaseSync(path, { readOnly: options?.readOnly ?? false });
    db.exec("PRAGMA foreign_keys = ON;");

    const appIdRow = db.prepare("PRAGMA application_id").get() as { application_id: number } | undefined;
    const versionRow = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;

    if (!appIdRow || appIdRow.application_id !== CUTFILE_APP_ID) {
      db.close();
      throw new Error(
        `Invalid Cutfile file '${path}': expected application_id 0x${CUTFILE_APP_ID.toString(16)} ("CUT1"), got 0x${(
          appIdRow?.application_id ?? 0
        ).toString(16)}`
      );
    }
    if (!versionRow || versionRow.user_version !== CUTFILE_USER_VERSION) {
      db.close();
      throw new Error(
        `Unsupported Cutfile version ${versionRow?.user_version ?? 0} in '${path}' (expected ${CUTFILE_USER_VERSION})`
      );
    }
    if (!(options?.readOnly ?? false)) {
      db.exec(REVISIONS_DDL);
    }
    return new Cutfile(db, path);
  }

  close(): void {
    this.db.close();
  }

  getFilm(): FilmConfig {
    const row = this.db.prepare("SELECT * FROM film LIMIT 1").get() as Record<string, unknown> | undefined;
    if (!row) throw new Error("Cutfile file contains no film row");
    const meta = parseJson<MetaObject>(row.meta, {});
    delete meta[HEAD_REVISION_META_KEY];
    return {
      id: String(row.id),
      schema_version: String(row.schema_version),
      root_sequence_id: String(row.root_sequence_id),
      width: Number(row.width),
      height: Number(row.height),
      fps: { num: Number(row.fps_num), den: Number(row.fps_den) },
      color_space: String(row.color_space),
      sample_rate: Number(row.sample_rate),
      channels: Number(row.channels),
      target_lufs: Number(row.target_lufs),
      meta,
    };
  }

  putBlob(data: Uint8Array | string, mime: string): string {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const hash = sha256Hex(bytes);
    this.db
      .prepare(`INSERT OR IGNORE INTO blobs (sha256, mime, byte_length, data) VALUES (?, ?, ?, ?)`)
      .run(hash, mime, bytes.byteLength, bytes);
    return hash;
  }

  getBlob(sha256: string): { sha256: string; mime: string; data: Uint8Array } | null {
    const row = this.db
      .prepare(`SELECT sha256, mime, data FROM blobs WHERE sha256 = ?`)
      .get(sha256) as { sha256: string; mime: string; data: Uint8Array } | undefined;
    return row ?? null;
  }

  putAsset(asset: Asset): void {
    const fps = asset.fps ? RationalTime.from(asset.fps) : null;
    const dur = asset.duration ? RationalTime.from(asset.duration) : null;
    this.db
      .prepare(`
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
      `)
      .run(
        asset.id,
        asset.kind,
        asset.uri ?? null,
        asset.proxy_uri ?? null,
        asset.blob_sha256 ?? null,
        asset.sha256 ?? null,
        asset.engine ?? null,
        asset.width ?? null,
        asset.height ?? null,
        fps ? Number(fps.num) : null,
        fps ? Number(fps.den) : null,
        asset.sample_rate ?? null,
        asset.channels ?? null,
        asset.color_space ?? null,
        dur ? Number(dur.num) : null,
        dur ? Number(dur.den) : null,
        asset.start_tc ?? null,
        JSON.stringify(asset.meta ?? {})
      );
  }

  getAsset(id: string): Asset | null {
    const row = this.db.prepare(`SELECT * FROM assets WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      kind: row.kind as Asset["kind"],
      uri: (row.uri as string | null) ?? null,
      proxy_uri: (row.proxy_uri as string | null) ?? null,
      blob_sha256: (row.blob_sha256 as string | null) ?? null,
      sha256: (row.sha256 as string | null) ?? null,
      engine: (row.engine as string | null) ?? null,
      width: row.width != null ? Number(row.width) : null,
      height: row.height != null ? Number(row.height) : null,
      fps: row.fps_num != null && row.fps_den != null ? { num: Number(row.fps_num), den: Number(row.fps_den) } : null,
      sample_rate: row.sample_rate != null ? Number(row.sample_rate) : null,
      channels: row.channels != null ? Number(row.channels) : null,
      color_space: (row.color_space as string | null) ?? null,
      duration:
        row.duration_num != null && row.duration_den != null
          ? { num: Number(row.duration_num), den: Number(row.duration_den) }
          : null,
      start_tc: (row.start_tc as string | null) ?? null,
      meta: parseJson<MetaObject>(row.meta, {}),
    };
  }

  putEvent(ev: EventInterval): void {
    const tIn = RationalTime.from(ev.in);
    const tOut = RationalTime.from(ev.out);
    this.db
      .prepare(`
        INSERT OR REPLACE INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        ev.id,
        ev.asset_id,
        ev.kind,
        ev.label,
        Number(tIn.num),
        Number(tIn.den),
        Number(tOut.num),
        Number(tOut.den),
        JSON.stringify(ev.meta ?? {})
      );
  }

  getEvent(id: string): EventInterval | null {
    const row = this.db.prepare(`SELECT * FROM events WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      asset_id: String(row.asset_id),
      kind: String(row.kind),
      label: String(row.label),
      in: { num: Number(row.in_num), den: Number(row.in_den) },
      out: { num: Number(row.out_num), den: Number(row.out_den) },
      meta: parseJson<MetaObject>(row.meta, {}),
    };
  }

  putSequence(id: string, meta: MetaObject = {}): void {
    this.db.prepare(`INSERT OR REPLACE INTO sequences (id, meta) VALUES (?, ?)`).run(id, JSON.stringify(meta));
  }

  appendSequenceItem(sequenceId: string, itemKind: SequenceItemKind, itemId: string, ord?: number): void {
    let nextOrd = ord;
    if (nextOrd === undefined) {
      const row = this.db
        .prepare(`SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM sequence_items WHERE sequence_id = ?`)
        .get(sequenceId) as { next_ord: number };
      nextOrd = Number(row.next_ord);
    }
    this.db
      .prepare(`INSERT OR REPLACE INTO sequence_items (sequence_id, ord, item_kind, item_id) VALUES (?, ?, ?, ?)`)
      .run(sequenceId, nextOrd, itemKind, itemId);
  }

  putSpan(id: string, activeTakeId: string, meta: MetaObject = {}): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO spans (id, active_take_id, meta) VALUES (?, ?, ?)`)
      .run(id, activeTakeId, JSON.stringify(meta));
  }

  putTake(
    spanId: string,
    takeId: string,
    duration: RationalTime | { num: number; den: number },
    nodes: NodeSpec[],
    meta: MetaObject = {}
  ): void {
    const d = RationalTime.from(duration);
    this.db
      .prepare(`INSERT OR REPLACE INTO takes (id, span_id, duration_num, duration_den, meta) VALUES (?, ?, ?, ?, ?)`)
      .run(takeId, spanId, Number(d.num), Number(d.den), JSON.stringify(meta));

    // Remove existing top-level nodes for this take (cascades to child input nodes)
    this.db.prepare(`DELETE FROM nodes WHERE owner_kind = 'take' AND span_id = ? AND take_id = ?`).run(spanId, takeId);
    nodes.forEach((node, idx) => this.insertNodeTree("take", { spanId, takeId }, idx, node));
  }

  setActiveTake(spanId: string, takeId: string): void {
    const exists = this.db.prepare(`SELECT 1 FROM takes WHERE span_id = ? AND id = ?`).get(spanId, takeId);
    if (!exists) throw new Error(`Take '${takeId}' does not exist on span '${spanId}'`);
    this.db.prepare(`UPDATE spans SET active_take_id = ? WHERE id = ?`).run(takeId, spanId);
  }

  putBranchPoint(id: string, activeBranchId: string, meta: MetaObject = {}): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO branch_points (id, active_branch_id, meta) VALUES (?, ?, ?)`)
      .run(id, activeBranchId, JSON.stringify(meta));
  }

  putBranch(branchPointId: string, branchId: string, sequenceId: string, meta: MetaObject = {}): void {
    this.db.prepare(`INSERT OR IGNORE INTO sequences (id, meta) VALUES (?, '{}')`).run(sequenceId);
    this.db
      .prepare(`INSERT OR REPLACE INTO branches (id, branch_point_id, sequence_id, meta) VALUES (?, ?, ?, ?)`)
      .run(branchId, branchPointId, sequenceId, JSON.stringify(meta));
  }

  setActiveBranch(branchPointId: string, branchId: string): void {
    const exists = this.db
      .prepare(`SELECT 1 FROM branches WHERE branch_point_id = ? AND id = ?`)
      .get(branchPointId, branchId);
    if (!exists) throw new Error(`Branch '${branchId}' does not exist on branch_point '${branchPointId}'`);
    this.db.prepare(`UPDATE branch_points SET active_branch_id = ? WHERE id = ?`).run(branchId, branchPointId);
  }

  /** Atomically switch the active take on any universal `choice` node. */
  setActiveNodeTake(choiceNodeId: string, takeNodeId: string): void {
    const row = this.db.prepare(`SELECT kind, params FROM nodes WHERE id = ?`).get(choiceNodeId) as
      | { kind: string; params: string }
      | undefined;
    if (!row || row.kind !== "choice") {
      throw new Error(`Choice node '${choiceNodeId}' not found`);
    }
    const child = this.db
      .prepare(`SELECT id FROM nodes WHERE parent_node_id = ? AND id = ?`)
      .get(choiceNodeId, takeNodeId);
    if (!child) {
      throw new Error(`Take '${takeNodeId}' does not exist on choice node '${choiceNodeId}'`);
    }
    const params = parseJson<Record<string, unknown>>(row.params, {});
    params.active = takeNodeId;
    this.db.prepare(`UPDATE nodes SET params = ? WHERE id = ?`).run(JSON.stringify(params), choiceNodeId);
  }

  putOverlay(overlay: OverlaySpec): void {
    const sOff = RationalTime.from(overlay.start_offset ?? { num: 0, den: 1 });
    const sFb = overlay.start_fallback_offset ? RationalTime.from(overlay.start_fallback_offset) : null;
    const dur = overlay.duration ? RationalTime.from(overlay.duration) : null;
    const eOff = RationalTime.from(overlay.end_offset ?? { num: 0, den: 1 });

    this.db
      .prepare(`
        INSERT OR REPLACE INTO overlays (
          id, layer,
          start_ref_span_id, start_event_id, start_edge,
          start_offset_num, start_offset_den,
          start_fallback_num, start_fallback_den,
          duration_num, duration_den,
          end_ref_span_id, end_event_id, end_edge,
          end_offset_num, end_offset_den,
          meta
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        overlay.id,
        overlay.layer,
        overlay.start_ref_span_id,
        overlay.start_event_id ?? null,
        overlay.start_edge ?? "start",
        Number(sOff.num),
        Number(sOff.den),
        sFb ? Number(sFb.num) : null,
        sFb ? Number(sFb.den) : null,
        dur ? Number(dur.num) : null,
        dur ? Number(dur.den) : null,
        overlay.end_ref_span_id ?? null,
        overlay.end_event_id ?? null,
        overlay.end_edge ?? null,
        Number(eOff.num),
        Number(eOff.den),
        JSON.stringify(overlay.meta ?? {})
      );

    this.db.prepare(`DELETE FROM nodes WHERE owner_kind = 'overlay' AND overlay_id = ?`).run(overlay.id);
    this.insertNodeTree("overlay", { overlayId: overlay.id }, 0, overlay.node);
  }

  putLock(entry: Omit<LockEntry, "locked_at">): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, meta)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.node_id,
        entry.input_hash,
        entry.blob_sha256 ?? null,
        entry.cached_uri ?? null,
        entry.sha256,
        JSON.stringify(entry.meta ?? {})
      );
  }

  getLatestLock(nodeId: string): LockEntry | null {
    const row = this.db
      .prepare(`SELECT * FROM locks WHERE node_id = ? ORDER BY locked_at DESC LIMIT 1`)
      .get(nodeId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      node_id: String(row.node_id),
      input_hash: String(row.input_hash),
      blob_sha256: (row.blob_sha256 as string | null) ?? null,
      cached_uri: (row.cached_uri as string | null) ?? null,
      sha256: String(row.sha256),
      locked_at: String(row.locked_at),
      meta: parseJson<MetaObject>(row.meta, {}),
    };
  }

  private insertNodeTree(
    ownerKind: "take" | "overlay" | "node",
    owner: { spanId?: string; takeId?: string; overlayId?: string; parentNodeId?: string },
    ord: number,
    node: NodeSpec
  ): void {
    const tIn = node.in ? RationalTime.from(node.in) : null;
    const tOut = node.out ? RationalTime.from(node.out) : null;
    const rate = RationalTime.from(node.rate ?? { num: 1, den: 1 });

    this.db
      .prepare(`
        INSERT INTO nodes (
          id, owner_kind, span_id, take_id, overlay_id, parent_node_id, ord,
          kind, layer, asset_id, in_num, in_den, out_num, out_den,
          rate_num, rate_den, op_name, params, meta
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        node.id,
        ownerKind,
        owner.spanId ?? null,
        owner.takeId ?? null,
        owner.overlayId ?? null,
        owner.parentNodeId ?? null,
        ord,
        node.kind,
        node.layer ?? 0,
        node.asset_id ?? null,
        tIn ? Number(tIn.num) : null,
        tIn ? Number(tIn.den) : null,
        tOut ? Number(tOut.num) : null,
        tOut ? Number(tOut.den) : null,
        Number(rate.num),
        Number(rate.den),
        node.op_name ?? null,
        JSON.stringify(node.params ?? {}),
        JSON.stringify(node.meta ?? {})
      );

    if (node.inputs && node.inputs.length > 0) {
      node.inputs.forEach((child, idx) =>
        this.insertNodeTree("node", { parentNodeId: node.id }, idx, child)
      );
    }
  }

  private hasRevisionsTable(): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'revisions'`)
      .get();
    return row !== undefined;
  }

  private readPersistedHeadRevisionId(): string | null {
    const row = this.db.prepare("SELECT meta FROM film LIMIT 1").get() as { meta?: unknown } | undefined;
    if (!row) return null;
    const meta = parseJson<MetaObject>(row.meta, {});
    const raw = meta[HEAD_REVISION_META_KEY];
    return typeof raw === "string" && raw.length > 0 ? raw : null;
  }

  private writeHeadRevisionIdToFilmMeta(revisionId: string | null): void {
    const row = this.db.prepare("SELECT id, meta FROM film LIMIT 1").get() as
      | { id: unknown; meta?: unknown }
      | undefined;
    if (!row) return;
    const meta = parseJson<MetaObject>(row.meta, {});
    if (revisionId !== null) {
      meta[HEAD_REVISION_META_KEY] = revisionId;
    } else {
      delete meta[HEAD_REVISION_META_KEY];
    }
    this.db.prepare("UPDATE film SET meta = ? WHERE id = ?").run(JSON.stringify(meta), String(row.id));
  }

  getHeadRevisionId(): string | null {
    if (!this.hasRevisionsTable()) {
      this.headRevisionId = null;
      return null;
    }

    const persisted = this.readPersistedHeadRevisionId();
    if (persisted !== null) {
      const exists = this.db.prepare(`SELECT id FROM revisions WHERE id = ?`).get(persisted) as
        | { id: string }
        | undefined;
      if (exists) {
        this.headRevisionId = String(exists.id);
        return this.headRevisionId;
      }
    }

    const latest = this.db
      .prepare(`SELECT id FROM revisions ORDER BY rowid DESC LIMIT 1`)
      .get() as { id: string } | undefined;
    this.headRevisionId = latest ? String(latest.id) : null;
    return this.headRevisionId;
  }

  commitRevision(message: string, author = "agent", meta: MetaObject = {}): RevisionSummary {
    const snapshot: Record<string, Record<string, unknown>[]> = {};
    for (const table of SNAPSHOT_TABLES) {
      const cols = table.columns.join(", ");
      const rows = this.db
        .prepare(`SELECT ${cols} FROM ${table.name} ORDER BY rowid ASC`)
        .all() as Record<string, unknown>[];
      if (table.name === "film") {
        snapshot[table.name] = rows.map((row) => {
          const metaObj = parseJson<MetaObject>(row.meta, {});
          if (HEAD_REVISION_META_KEY in metaObj) {
            const cleanMeta = { ...metaObj };
            delete cleanMeta[HEAD_REVISION_META_KEY];
            return { ...row, meta: JSON.stringify(cleanMeta) };
          }
          return row;
        });
      } else {
        snapshot[table.name] = rows;
      }
    }

    const parentId = this.getHeadRevisionId();

    const now = new Date();
    const id = `rev_${now.getTime().toString(36)}_${randomBytes(2).toString("hex")}`;
    const createdAt = now.toISOString();

    this.db.exec("SAVEPOINT cutfile_commit_rev;");
    try {
      this.db
        .prepare(`
          INSERT INTO revisions (id, parent_id, created_at, author, message, snapshot_json, meta)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(id, parentId, createdAt, author, message, JSON.stringify(snapshot), JSON.stringify(meta));
      this.writeHeadRevisionIdToFilmMeta(id);
      this.db.exec("RELEASE SAVEPOINT cutfile_commit_rev;");
    } catch (err) {
      this.db.exec("ROLLBACK TO SAVEPOINT cutfile_commit_rev;");
      this.db.exec("RELEASE SAVEPOINT cutfile_commit_rev;");
      throw err;
    }

    this.headRevisionId = id;
    return {
      id,
      parent_id: parentId,
      created_at: createdAt,
      author,
      message,
      meta,
    };
  }

  listRevisions(limit = 50): RevisionSummary[] {
    const rows = this.db
      .prepare(`SELECT id, parent_id, created_at, author, message, meta FROM revisions ORDER BY rowid DESC LIMIT ?`)
      .all(limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      parent_id: row.parent_id != null ? String(row.parent_id) : null,
      created_at: String(row.created_at),
      author: String(row.author),
      message: String(row.message),
      meta: parseJson<MetaObject>(row.meta, {}),
    }));
  }

  getRevision(id: string): RevisionRecord | null {
    const row = this.db
      .prepare(`SELECT id, parent_id, created_at, author, message, snapshot_json, meta FROM revisions WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      parent_id: row.parent_id != null ? String(row.parent_id) : null,
      created_at: String(row.created_at),
      author: String(row.author),
      message: String(row.message),
      snapshot_json: String(row.snapshot_json),
      meta: parseJson<MetaObject>(row.meta, {}),
    };
  }

  checkoutRevision(id: string): RevisionSummary {
    const rev = this.getRevision(id);
    if (!rev) {
      throw new Error(`Revision '${id}' not found`);
    }
    const snapshot = JSON.parse(rev.snapshot_json) as Record<string, Record<string, unknown>[]>;

    this.db.exec("PRAGMA foreign_keys = OFF;");
    try {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        for (const table of SNAPSHOT_TABLES) {
          this.db.prepare(`DELETE FROM ${table.name}`).run();
          const rows = snapshot[table.name] ?? [];
          if (rows.length === 0) continue;
          const cols = table.columns.join(", ");
          const placeholders = table.columns.map(() => "?").join(", ");
          const insert = this.db.prepare(`INSERT INTO ${table.name} (${cols}) VALUES (${placeholders})`);
          for (const row of rows) {
            const values = table.columns.map(
              (col) => (row[col] === undefined ? null : row[col]) as SQLInputValue
            );
            insert.run(...values);
          }
        }
        this.writeHeadRevisionIdToFilmMeta(rev.id);
        const fkErrors = this.db.prepare("PRAGMA foreign_key_check").all();
        if (fkErrors.length > 0) {
          throw new Error(`Foreign key check failed after checkout of revision '${id}': ${JSON.stringify(fkErrors)}`);
        }
        this.db.exec("COMMIT;");
      } catch (err) {
        this.db.exec("ROLLBACK;");
        throw err;
      }
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON;");
    }

    const postFkErrors = this.db.prepare("PRAGMA foreign_key_check").all();
    if (postFkErrors.length > 0) {
      throw new Error(`Foreign key check failed after checkout of revision '${id}': ${JSON.stringify(postFkErrors)}`);
    }

    this.headRevisionId = rev.id;
    return {
      id: rev.id,
      parent_id: rev.parent_id,
      created_at: rev.created_at,
      author: rev.author,
      message: rev.message,
      meta: rev.meta,
    };
  }

  undoRevision(): RevisionSummary | null {
    const headId = this.getHeadRevisionId();
    if (!headId) return null;
    const cur = this.db.prepare(`SELECT parent_id FROM revisions WHERE id = ?`).get(headId) as
      | { parent_id: string | null }
      | undefined;
    if (!cur || !cur.parent_id) return null;
    return this.checkoutRevision(String(cur.parent_id));
  }

  pruneRevisions(keepCount: number): number {
    if (!Number.isInteger(keepCount) || keepCount < 0) {
      throw new RangeError(`keepCount must be a non-negative integer, got ${keepCount}`);
    }
    if (!this.hasRevisionsTable()) {
      return 0;
    }

    const allRows = this.db
      .prepare(`SELECT id FROM revisions ORDER BY rowid DESC`)
      .all() as { id: string }[];
    if (allRows.length <= keepCount) {
      return 0;
    }

    const keepIds = new Set(allRows.slice(0, keepCount).map((r) => String(r.id)));
    const toDelete = allRows.slice(keepCount).map((r) => String(r.id));

    let nextHead: string | null | undefined;
    this.db.exec("SAVEPOINT cutfile_prune_revs;");
    try {
      const del = this.db.prepare(`DELETE FROM revisions WHERE id = ?`);
      for (let i = toDelete.length - 1; i >= 0; i--) {
        del.run(toDelete[i]);
      }
      const currentHead = this.readPersistedHeadRevisionId();
      if (currentHead !== null && !keepIds.has(currentHead)) {
        nextHead = keepCount > 0 ? String(allRows[0].id) : null;
        this.writeHeadRevisionIdToFilmMeta(nextHead);
      }
      this.db.exec("RELEASE SAVEPOINT cutfile_prune_revs;");
    } catch (err) {
      this.db.exec("ROLLBACK TO SAVEPOINT cutfile_prune_revs;");
      this.db.exec("RELEASE SAVEPOINT cutfile_prune_revs;");
      throw err;
    }

    if (nextHead !== undefined) {
      this.headRevisionId = nextHead;
    }
    return toDelete.length;
  }

  gcBlobs(opts?: GcBlobsOptions): GcBlobsResult {
    const includeRevisions = opts?.includeRevisions !== false;
    const vacuum = opts?.vacuum !== false;
    const dryRun = opts?.dryRun === true;

    const referenced = new Set<string>();

    const assetBlobs = this.db
      .prepare(`SELECT DISTINCT blob_sha256 FROM assets WHERE blob_sha256 IS NOT NULL`)
      .all() as { blob_sha256: string }[];
    for (const row of assetBlobs) {
      if (typeof row.blob_sha256 === "string" && row.blob_sha256.length > 0) {
        referenced.add(row.blob_sha256);
      }
    }

    const lockBlobs = this.db
      .prepare(`SELECT DISTINCT blob_sha256 FROM locks WHERE blob_sha256 IS NOT NULL`)
      .all() as { blob_sha256: string }[];
    for (const row of lockBlobs) {
      if (typeof row.blob_sha256 === "string" && row.blob_sha256.length > 0) {
        referenced.add(row.blob_sha256);
      }
    }

    if (includeRevisions && this.hasRevisionsTable()) {
      const revRows = this.db.prepare(`SELECT snapshot_json FROM revisions`).all() as {
        snapshot_json: string;
      }[];
      for (const revRow of revRows) {
        const parsed = parseJson<Record<string, unknown>>(revRow.snapshot_json, {});
        for (const tableKey of ["assets", "locks"] as const) {
          const rows = parsed[tableKey];
          if (!Array.isArray(rows)) continue;
          for (const item of rows) {
            if (item && typeof item === "object") {
              const sha = (item as Record<string, unknown>).blob_sha256;
              if (typeof sha === "string" && sha.length > 0) {
                referenced.add(sha);
              }
            }
          }
        }
      }
    }

    const blobRows = this.db
      .prepare(`SELECT sha256, byte_length FROM blobs`)
      .all() as { sha256: string; byte_length: number }[];

    const unreferenced: { sha256: string; byte_length: number }[] = [];
    let referencedBlobs = 0;
    let reclaimedBytes = 0;

    for (const blob of blobRows) {
      const sha = String(blob.sha256);
      if (referenced.has(sha)) {
        referencedBlobs++;
      } else {
        const byteLength = Number(blob.byte_length);
        unreferenced.push({ sha256: sha, byte_length: byteLength });
        reclaimedBytes += byteLength;
      }
    }

    const removedBlobs = unreferenced.length;
    if (!dryRun && removedBlobs > 0) {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        const del = this.db.prepare(`DELETE FROM blobs WHERE sha256 = ?`);
        for (const blob of unreferenced) {
          del.run(blob.sha256);
        }
        this.db.exec("COMMIT;");
      } catch (err) {
        this.db.exec("ROLLBACK;");
        throw err;
      }
      if (vacuum) {
        this.db.exec("VACUUM;");
      }
    }

    return {
      totalBlobs: blobRows.length,
      referencedBlobs,
      removedBlobs,
      reclaimedBytes,
      dryRun,
    };
  }
}

export type { AnchorEdge, GcBlobsOptions, GcBlobsResult, RevisionRecord, RevisionSummary };
