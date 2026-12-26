import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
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
  type AssetKind,
  type AssetRecord,
  type BlobRecord,
  type BlobSummary,
  type CreateFilmOptions,
  type CutfileDump,
  type CutfileDumpBlob,
  type EventInput,
  type EventInterval,
  type FilmConfig,
  type GcBlobsOptions,
  type GcBlobsResult,
  type LockEntry,
  type LockInput,
  type MetaObject,
  type NodeKind,
  type NodeRecord,
  type NodeSpec,
  type OverlayRecord,
  type OverlaySpec,
  type RationalInput,
  type RevisionRecord,
  type RevisionSummary,
  type SwitchRecord,
} from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL_PATH = join(__dirname, "..", "schema.sql");
const HEAD_REVISION_META_KEY = "__cutfile_head_revision_id";

const FILM_COLUMNS = [
  "id",
  "schema_version",
  "root_node_id",
  "width",
  "height",
  "fps_num",
  "fps_den",
  "color_space",
  "sample_rate",
  "channels",
  "target_lufs",
  "meta",
] as const;

const ASSET_COLUMNS = [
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
] as const;

const EVENT_COLUMNS = [
  "id",
  "asset_id",
  "kind",
  "label",
  "in_num",
  "in_den",
  "out_num",
  "out_den",
  "meta",
] as const;

const NODE_COLUMNS = [
  "id",
  "parent_id",
  "overlay_id",
  "ord",
  "kind",
  "layer",
  "option_key",
  "active_option",
  "asset_id",
  "in_num",
  "in_den",
  "out_num",
  "out_den",
  "duration_num",
  "duration_den",
  "rate_num",
  "rate_den",
  "op_name",
  "params",
  "meta",
] as const;

const OVERLAY_COLUMNS = [
  "id",
  "layer",
  "start_ref_node_id",
  "start_event_id",
  "start_edge",
  "start_offset_num",
  "start_offset_den",
  "start_fallback_num",
  "start_fallback_den",
  "duration_num",
  "duration_den",
  "end_ref_node_id",
  "end_event_id",
  "end_edge",
  "end_offset_num",
  "end_offset_den",
  "meta",
] as const;

const LOCK_COLUMNS = [
  "node_id",
  "input_hash",
  "blob_sha256",
  "cached_uri",
  "sha256",
  "locked_at",
  "meta",
] as const;

const REVISION_COLUMNS = [
  "id",
  "parent_id",
  "created_at",
  "author",
  "message",
  "snapshot_json",
  "meta",
] as const;

const SNAPSHOT_ARRAY_TABLES: ReadonlyArray<{ name: string; columns: readonly string[] }> = [
  { name: "assets", columns: ASSET_COLUMNS },
  { name: "events", columns: EVENT_COLUMNS },
  { name: "nodes", columns: NODE_COLUMNS },
  { name: "overlays", columns: OVERLAY_COLUMNS },
  { name: "locks", columns: LOCK_COLUMNS },
];

const JSON_TEXT_COLUMNS = new Set(["meta", "params", "snapshot_json"]);

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  if (raw === "{}") return {} as T;
  return JSON.parse(raw) as T;
}

function normalizeSqlValue(col: string, val: unknown): SQLInputValue {
  if (val === undefined || val === null) {
    return JSON_TEXT_COLUMNS.has(col) ? "{}" : null;
  }
  if (JSON_TEXT_COLUMNS.has(col) && typeof val !== "string") {
    return JSON.stringify(val);
  }
  return val as SQLInputValue;
}

function rowToAsset(row: Record<string, unknown>): AssetRecord {
  return {
    id: String(row.id),
    kind: row.kind as AssetKind,
    uri: (row.uri as string | null) ?? null,
    proxy_uri: (row.proxy_uri as string | null) ?? null,
    blob_sha256: (row.blob_sha256 as string | null) ?? null,
    sha256: (row.sha256 as string | null) ?? null,
    engine: (row.engine as string | null) ?? null,
    width: row.width != null ? Number(row.width) : null,
    height: row.height != null ? Number(row.height) : null,
    fps:
      row.fps_num != null && row.fps_den != null
        ? { num: Number(row.fps_num), den: Number(row.fps_den) }
        : null,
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

function rowToEvent(row: Record<string, unknown>): EventInterval {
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

function rowToNode(row: Record<string, unknown>): NodeRecord {
  return {
    id: String(row.id),
    parent_id: (row.parent_id as string | null) ?? null,
    overlay_id: (row.overlay_id as string | null) ?? null,
    ord: Number(row.ord ?? 0),
    kind: row.kind as NodeKind,
    layer: Number(row.layer ?? 0),
    option_key: (row.option_key as string | null) ?? null,
    active_option: (row.active_option as string | null) ?? null,
    asset_id: (row.asset_id as string | null) ?? null,
    in:
      row.in_num != null && row.in_den != null
        ? { num: Number(row.in_num), den: Number(row.in_den) }
        : null,
    out:
      row.out_num != null && row.out_den != null
        ? { num: Number(row.out_num), den: Number(row.out_den) }
        : null,
    duration:
      row.duration_num != null && row.duration_den != null
        ? { num: Number(row.duration_num), den: Number(row.duration_den) }
        : null,
    rate: { num: Number(row.rate_num ?? 1), den: Number(row.rate_den ?? 1) },
    op_name: (row.op_name as string | null) ?? null,
    params: parseJson<Record<string, unknown>>(row.params, {}),
    meta: parseJson<MetaObject>(row.meta, {}),
  };
}

function rowToOverlay(row: Record<string, unknown>): OverlayRecord {
  return {
    id: String(row.id),
    layer: Number(row.layer ?? 10),
    start_ref_node_id: String(row.start_ref_node_id),
    start_event_id: (row.start_event_id as string | null) ?? null,
    start_edge: (row.start_edge as AnchorEdge) ?? "start",
    start_offset: { num: Number(row.start_offset_num ?? 0), den: Number(row.start_offset_den ?? 1) },
    start_fallback_offset:
      row.start_fallback_num != null && row.start_fallback_den != null
        ? { num: Number(row.start_fallback_num), den: Number(row.start_fallback_den) }
        : null,
    duration:
      row.duration_num != null && row.duration_den != null
        ? { num: Number(row.duration_num), den: Number(row.duration_den) }
        : null,
    end_ref_node_id: (row.end_ref_node_id as string | null) ?? null,
    end_event_id: (row.end_event_id as string | null) ?? null,
    end_edge: (row.end_edge as AnchorEdge | null) ?? null,
    end_offset: { num: Number(row.end_offset_num ?? 0), den: Number(row.end_offset_den ?? 1) },
    meta: parseJson<MetaObject>(row.meta, {}),
  };
}

function rowToLock(row: Record<string, unknown>): LockEntry {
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

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export class Cutfile {
  readonly db: DatabaseSync;
  readonly path: string;
  private headRevisionId: string | null = null;
  private savepointSeq = 0;

  private constructor(db: DatabaseSync, path: string) {
    this.db = db;
    this.path = path;
  }

  private withSavepoint<T>(prefix: string, fn: () => T): T {
    const sp = `${prefix}_${++this.savepointSeq}`;
    this.db.exec(`SAVEPOINT ${sp};`);
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp};`);
      return result;
    } catch (err) {
      this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
      this.db.exec(`RELEASE SAVEPOINT ${sp};`);
      throw err;
    }
  }

  /** Create a new .cut file (or :memory:) initialized with the Cutfile SQLite schema. */
  static create(path: string, opts: CreateFilmOptions): Cutfile {
    const db = new DatabaseSync(path);
    try {
      const schemaSql = readFileSync(SCHEMA_SQL_PATH, "utf8");
      db.exec(schemaSql);

      const rootNodeId = opts.root_node_id ?? "root";
      const fps = RationalTime.from(opts.fps ?? { num: 24000, den: 1001 });
      const width = opts.width ?? 1920;
      const height = opts.height ?? 1080;
      const colorSpace = opts.color_space ?? "rec709";
      const sampleRate = opts.sample_rate ?? 48000;
      const channels = opts.channels ?? 2;
      const targetLufs = opts.target_lufs ?? -14.0;
      const schemaVersion = opts.schema_version ?? CUTFILE_SCHEMA_VERSION;
      const meta = opts.meta ?? {};

      db.prepare(`
        INSERT INTO film (
          id, schema_version, root_node_id,
          width, height, fps_num, fps_den, color_space,
          sample_rate, channels, target_lufs, meta
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        opts.id,
        schemaVersion,
        rootNodeId,
        width,
        height,
        Number(fps.num),
        Number(fps.den),
        colorSpace,
        sampleRate,
        channels,
        targetLufs,
        JSON.stringify(meta)
      );

      if (opts.createRootNode !== false) {
        const rootKind = opts.root_kind ?? "sequence";
        db.prepare(`
          INSERT OR IGNORE INTO nodes (
            id, parent_id, overlay_id, ord, kind, layer,
            option_key, active_option, asset_id,
            in_num, in_den, out_num, out_den,
            duration_num, duration_den, rate_num, rate_den,
            op_name, params, meta
          ) VALUES (?, NULL, NULL, 0, ?, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, 1, NULL, '{}', '{}')
        `).run(rootNodeId, rootKind);
      }

      return new Cutfile(db, path);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  /** Open an existing .cut file and validate its CUT1 magic header and user_version. */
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
      root_node_id: String(row.root_node_id),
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

  updateFilm(
    patch: Partial<{
      root_node_id: string;
      width: number;
      height: number;
      fps: RationalInput;
      color_space: string;
      sample_rate: number;
      channels: number;
      target_lufs: number;
      meta: MetaObject;
    }>
  ): FilmConfig {
    const row = this.db.prepare("SELECT * FROM film LIMIT 1").get() as Record<string, unknown> | undefined;
    if (!row) throw new Error("Cutfile file contains no film row");

    const existingMeta = parseJson<MetaObject>(row.meta, {});
    const headRev = existingMeta[HEAD_REVISION_META_KEY];
    const nextMeta: MetaObject = patch.meta !== undefined ? { ...patch.meta } : { ...existingMeta };
    if (typeof headRev === "string" && headRev.length > 0) {
      nextMeta[HEAD_REVISION_META_KEY] = headRev;
    }

    const fps =
      patch.fps !== undefined
        ? RationalTime.from(patch.fps)
        : new RationalTime(Number(row.fps_num), Number(row.fps_den));

    this.db
      .prepare(`
        UPDATE film SET
          root_node_id = ?,
          width = ?,
          height = ?,
          fps_num = ?,
          fps_den = ?,
          color_space = ?,
          sample_rate = ?,
          channels = ?,
          target_lufs = ?,
          meta = ?
        WHERE id = ?
      `)
      .run(
        patch.root_node_id ?? String(row.root_node_id),
        patch.width ?? Number(row.width),
        patch.height ?? Number(row.height),
        Number(fps.num),
        Number(fps.den),
        patch.color_space ?? String(row.color_space),
        patch.sample_rate ?? Number(row.sample_rate),
        patch.channels ?? Number(row.channels),
        patch.target_lufs ?? Number(row.target_lufs),
        JSON.stringify(nextMeta),
        String(row.id)
      );

    return this.getFilm();
  }

  // ---------------------------------------------------------------------------
  // Blobs
  // ---------------------------------------------------------------------------

  putBlob(data: Uint8Array | string, mime: string): string {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const hash = sha256Hex(bytes);
    this.db
      .prepare(`INSERT OR IGNORE INTO blobs (sha256, mime, byte_length, data) VALUES (?, ?, ?, ?)`)
      .run(hash, mime, bytes.byteLength, bytes);
    return hash;
  }

  getBlob(sha256: string): BlobRecord | null {
    const row = this.db
      .prepare(`SELECT sha256, mime, byte_length, data FROM blobs WHERE sha256 = ?`)
      .get(sha256) as { sha256: string; mime: string; byte_length: number; data: Uint8Array } | undefined;
    if (!row) return null;
    return {
      sha256: String(row.sha256),
      mime: String(row.mime),
      byte_length: Number(row.byte_length),
      data: row.data,
    };
  }

  listBlobs(): BlobSummary[] {
    const rows = this.db
      .prepare(`SELECT sha256, mime, byte_length, created_at FROM blobs ORDER BY sha256 ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      sha256: String(row.sha256),
      mime: String(row.mime),
      byte_length: Number(row.byte_length),
      created_at: String(row.created_at),
    }));
  }

  // ---------------------------------------------------------------------------
  // Assets
  // ---------------------------------------------------------------------------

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

  getAsset(id: string): AssetRecord | null {
    const row = this.db.prepare(`SELECT * FROM assets WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? rowToAsset(row) : null;
  }

  listAssets(kind?: AssetKind): AssetRecord[] {
    const rows = (
      kind
        ? this.db.prepare(`SELECT * FROM assets WHERE kind = ? ORDER BY id ASC`).all(kind)
        : this.db.prepare(`SELECT * FROM assets ORDER BY id ASC`).all()
    ) as Record<string, unknown>[];
    return rows.map(rowToAsset);
  }

  deleteAsset(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM assets WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  putEvent(ev: EventInput): void {
    const tIn = RationalTime.from(ev.in);
    const tOut = RationalTime.from(ev.out);
    this.db
      .prepare(`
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
    return row ? rowToEvent(row) : null;
  }

  listEvents(filter?: string | { asset_id?: string; kind?: string; label?: string }): EventInterval[] {
    const conds: string[] = [];
    const params: SQLInputValue[] = [];
    if (typeof filter === "string") {
      conds.push("asset_id = ?");
      params.push(filter);
    } else if (filter) {
      if (filter.asset_id !== undefined) {
        conds.push("asset_id = ?");
        params.push(filter.asset_id);
      }
      if (filter.kind !== undefined) {
        conds.push("kind = ?");
        params.push(filter.kind);
      }
      if (filter.label !== undefined) {
        conds.push("label = ?");
        params.push(filter.label);
      }
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM events ${where} ORDER BY asset_id ASC, CAST(in_num AS REAL) / in_den ASC, id ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(rowToEvent);
  }

  deleteEvent(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM events WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // Unified Node Tree (`sequence | stack | switch | media | card | code | 3d | gen | op`)
  // ---------------------------------------------------------------------------

  private resolveInsertOrd(nodeId: string, parentId: string | null, overlayId: string | null, explicitOrd?: number): number {
    if (explicitOrd !== undefined) {
      return explicitOrd;
    }
    const existing = this.db
      .prepare(`SELECT parent_id, overlay_id, ord FROM nodes WHERE id = ?`)
      .get(nodeId) as { parent_id: string | null; overlay_id: string | null; ord: number } | undefined;
    if (existing && (existing.parent_id ?? null) === parentId && (existing.overlay_id ?? null) === overlayId) {
      return Number(existing.ord);
    }
    if (parentId !== null) {
      const row = this.db
        .prepare(`SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM nodes WHERE parent_id = ?`)
        .get(parentId) as { next_ord: number };
      return Number(row.next_ord);
    }
    if (overlayId !== null) {
      const row = this.db
        .prepare(`SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM nodes WHERE overlay_id = ?`)
        .get(overlayId) as { next_ord: number };
      return Number(row.next_ord);
    }
    return 0;
  }

  /**
   * Upsert a node into the tree. Uses ON CONFLICT(id) DO UPDATE so existing
   * children, overlays, and locks referencing this node are preserved.
   * If `node.children` is provided, recursively upserts those children under `parent_id = node.id`.
   */
  putNode(node: NodeSpec): void {
    const parentId = node.parent_id ?? null;
    const overlayId = node.overlay_id ?? null;
    if (parentId !== null && overlayId !== null) {
      throw new Error(`Node '${node.id}' cannot specify both parent_id ('${parentId}') and overlay_id ('${overlayId}')`);
    }

    const tIn = node.in != null ? RationalTime.from(node.in) : null;
    const tOut = node.out != null ? RationalTime.from(node.out) : null;
    const dur = node.duration != null ? RationalTime.from(node.duration) : null;
    const rate = RationalTime.from(node.rate ?? { num: 1, den: 1 });
    if (rate.num <= 0n || rate.den <= 0n) {
      throw new RangeError(`Node '${node.id}' rate must be strictly positive, got ${rate.toString()}`);
    }
    if (dur !== null && dur.num < 0n) {
      throw new RangeError(`Node '${node.id}' duration cannot be negative, got ${dur.toString()}`);
    }

    const runUpsert = (): void => {
      const ord = this.resolveInsertOrd(node.id, parentId, overlayId, node.ord);
      this.db
        .prepare(`
          INSERT INTO nodes (
            id, parent_id, overlay_id, ord, kind, layer,
            option_key, active_option, asset_id,
            in_num, in_den, out_num, out_den,
            duration_num, duration_den, rate_num, rate_den,
            op_name, params, meta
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
        `)
        .run(
          node.id,
          parentId,
          overlayId,
          ord,
          node.kind,
          node.layer ?? 0,
          node.option_key ?? null,
          node.active_option ?? null,
          node.asset_id ?? null,
          tIn ? Number(tIn.num) : null,
          tIn ? Number(tIn.den) : null,
          tOut ? Number(tOut.num) : null,
          tOut ? Number(tOut.den) : null,
          dur ? Number(dur.num) : null,
          dur ? Number(dur.den) : null,
          Number(rate.num),
          Number(rate.den),
          node.op_name ?? null,
          JSON.stringify(node.params ?? {}),
          JSON.stringify(node.meta ?? {})
        );

      if (node.children && node.children.length > 0) {
        node.children.forEach((child, idx) => {
          this.putNode({
            ...child,
            parent_id: node.id,
            overlay_id: null,
            ord: child.ord ?? idx,
          });
        });
      }
    };

    if (node.children && node.children.length > 0) {
      this.withSavepoint("cutfile_put_node", runUpsert);
    } else {
      runUpsert();
    }
  }

  getNode(id: string): NodeRecord | null {
    const row = this.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? rowToNode(row) : null;
  }

  listNodes(): NodeRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM nodes ORDER BY ord ASC, id ASC`)
      .all() as Record<string, unknown>[];
    return rows.map(rowToNode);
  }

  listChildren(parentId: string): NodeRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE parent_id = ? ORDER BY ord ASC, id ASC`)
      .all(parentId) as Record<string, unknown>[];
    return rows.map(rowToNode);
  }

  listOverlayNodes(overlayId: string): NodeRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE overlay_id = ? ORDER BY ord ASC, id ASC`)
      .all(overlayId) as Record<string, unknown>[];
    return rows.map(rowToNode);
  }

  listSwitches(): SwitchRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE kind = 'switch' ORDER BY ord ASC, id ASC`)
      .all() as Record<string, unknown>[];
    const childStmt = this.db.prepare(
      `SELECT id, option_key FROM nodes WHERE parent_id = ? ORDER BY ord ASC, id ASC`
    );
    return rows.map((row) => {
      const node = rowToNode(row) as SwitchRecord;
      const children = childStmt.all(node.id) as { id: string; option_key: string | null }[];
      node.options = children.map((c) =>
        c.option_key != null && c.option_key.length > 0 ? String(c.option_key) : String(c.id)
      );
      return node;
    });
  }

  setActiveOption(switchId: string, optionKey: string): void {
    const sw = this.db.prepare(`SELECT kind FROM nodes WHERE id = ?`).get(switchId) as
      | { kind: string }
      | undefined;
    if (!sw) {
      throw new Error(`Switch node '${switchId}' not found`);
    }
    if (sw.kind !== "switch") {
      throw new Error(`Node '${switchId}' is kind '${sw.kind}', expected 'switch'`);
    }
    const opt = this.db
      .prepare(`SELECT id FROM nodes WHERE parent_id = ? AND option_key = ?`)
      .get(switchId, optionKey);
    if (!opt) {
      throw new Error(`Option '${optionKey}' does not exist on switch '${switchId}'`);
    }
    this.db.prepare(`UPDATE nodes SET active_option = ? WHERE id = ?`).run(optionKey, switchId);
  }

  deleteNode(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM nodes WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // Constraint-Anchored Overlays
  // ---------------------------------------------------------------------------

  putOverlay(overlay: OverlaySpec): void {
    const sOff = RationalTime.from(overlay.start_offset ?? { num: 0, den: 1 });
    const sFb = overlay.start_fallback_offset != null ? RationalTime.from(overlay.start_fallback_offset) : null;
    const dur = overlay.duration != null ? RationalTime.from(overlay.duration) : null;
    const eOff = RationalTime.from(overlay.end_offset ?? { num: 0, den: 1 });

    const attachedNodes: NodeSpec[] | null =
      overlay.nodes !== undefined ? overlay.nodes : overlay.node !== undefined ? [overlay.node] : null;

    this.withSavepoint("cutfile_put_overlay", () => {
      this.db
        .prepare(`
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
        `)
        .run(
          overlay.id,
          overlay.layer ?? 10,
          overlay.start_ref_node_id,
          overlay.start_event_id ?? null,
          overlay.start_edge ?? "start",
          Number(sOff.num),
          Number(sOff.den),
          sFb ? Number(sFb.num) : null,
          sFb ? Number(sFb.den) : null,
          dur ? Number(dur.num) : null,
          dur ? Number(dur.den) : null,
          overlay.end_ref_node_id ?? null,
          overlay.end_event_id ?? null,
          overlay.end_edge ?? null,
          Number(eOff.num),
          Number(eOff.den),
          JSON.stringify(overlay.meta ?? {})
        );

      if (attachedNodes !== null) {
        this.db.prepare(`DELETE FROM nodes WHERE overlay_id = ?`).run(overlay.id);
        attachedNodes.forEach((n, idx) => {
          this.putNode({
            ...n,
            parent_id: null,
            overlay_id: overlay.id,
            ord: n.ord ?? idx,
          });
        });
      }
    });
  }

  getOverlay(id: string): OverlayRecord | null {
    const row = this.db.prepare(`SELECT * FROM overlays WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? rowToOverlay(row) : null;
  }

  listOverlays(): OverlayRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM overlays ORDER BY layer ASC, id ASC`)
      .all() as Record<string, unknown>[];
    return rows.map(rowToOverlay);
  }

  deleteOverlay(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM overlays WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // Reproducibility Locks
  // ---------------------------------------------------------------------------

  putLock(entry: LockInput): void {
    if (entry.locked_at !== undefined) {
      this.db
        .prepare(`
          INSERT INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(node_id, input_hash) DO UPDATE SET
            blob_sha256 = excluded.blob_sha256,
            cached_uri = excluded.cached_uri,
            sha256 = excluded.sha256,
            locked_at = excluded.locked_at,
            meta = excluded.meta
        `)
        .run(
          entry.node_id,
          entry.input_hash,
          entry.blob_sha256 ?? null,
          entry.cached_uri ?? null,
          entry.sha256,
          entry.locked_at,
          JSON.stringify(entry.meta ?? {})
        );
    } else {
      this.db
        .prepare(`
          INSERT INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, meta)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(node_id, input_hash) DO UPDATE SET
            blob_sha256 = excluded.blob_sha256,
            cached_uri = excluded.cached_uri,
            sha256 = excluded.sha256,
            locked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            meta = excluded.meta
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
  }

  getLock(nodeId: string, inputHash?: string): LockEntry | null {
    const row = (
      inputHash !== undefined
        ? this.db
            .prepare(`SELECT * FROM locks WHERE node_id = ? AND input_hash = ?`)
            .get(nodeId, inputHash)
        : this.db
            .prepare(`SELECT * FROM locks WHERE node_id = ? ORDER BY locked_at DESC, rowid DESC LIMIT 1`)
            .get(nodeId)
    ) as Record<string, unknown> | undefined;
    return row ? rowToLock(row) : null;
  }

  getLatestLock(nodeId: string): LockEntry | null {
    return this.getLock(nodeId);
  }

  listLocks(nodeId?: string): LockEntry[] {
    const rows = (
      nodeId !== undefined
        ? this.db
            .prepare(`SELECT * FROM locks WHERE node_id = ? ORDER BY locked_at DESC, rowid DESC`)
            .all(nodeId)
        : this.db
            .prepare(`SELECT * FROM locks ORDER BY node_id ASC, locked_at DESC, rowid DESC`)
            .all()
    ) as Record<string, unknown>[];
    return rows.map(rowToLock);
  }

  deleteLock(nodeId: string, inputHash?: string): number {
    const res =
      inputHash !== undefined
        ? this.db.prepare(`DELETE FROM locks WHERE node_id = ? AND input_hash = ?`).run(nodeId, inputHash)
        : this.db.prepare(`DELETE FROM locks WHERE node_id = ?`).run(nodeId);
    return Number(res.changes);
  }

  // ---------------------------------------------------------------------------
  // Built-in Revision History & Persistent Multi-Step Undo
  // ---------------------------------------------------------------------------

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
    return this.insertRevision(message, author, meta, true);
  }

  /** Save a comment with a snapshot of the film. HEAD does not move, so undo skips comments. */
  commitComment(message: string, author: string, meta: MetaObject): RevisionSummary {
    // Readers without a HEAD fall back to the newest revision, so make sure a real one exists first.
    if (this.getHeadRevisionId() === null) this.commitRevision("Before first comment");
    return this.insertRevision(message, author, meta, false);
  }

  private insertRevision(message: string, author: string, meta: MetaObject, moveHead: boolean): RevisionSummary {
    const filmRow = this.db
      .prepare(`SELECT ${FILM_COLUMNS.join(", ")} FROM film LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    if (!filmRow) {
      throw new Error("Cannot commit revision: film row is missing");
    }

    const cleanFilmMeta = parseJson<MetaObject>(filmRow.meta, {});
    delete cleanFilmMeta[HEAD_REVISION_META_KEY];
    const cleanFilmRow: Record<string, unknown> = {
      ...filmRow,
      meta: JSON.stringify(cleanFilmMeta),
    };

    const snapshot: Record<string, unknown> = {
      schema_version: CUTFILE_SCHEMA_VERSION,
      film: cleanFilmRow,
    };

    for (const table of SNAPSHOT_ARRAY_TABLES) {
      const cols = table.columns.join(", ");
      snapshot[table.name] = this.db
        .prepare(`SELECT ${cols} FROM ${table.name} ORDER BY rowid ASC`)
        .all() as Record<string, unknown>[];
    }

    const parentId = this.getHeadRevisionId();
    const now = new Date();
    const id = `rev_${now.getTime().toString(36)}_${randomBytes(2).toString("hex")}`;
    const createdAt = now.toISOString();

    this.withSavepoint("cutfile_commit_rev", () => {
      this.db
        .prepare(`
          INSERT INTO revisions (id, parent_id, created_at, author, message, snapshot_json, meta)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(id, parentId, createdAt, author, message, JSON.stringify(snapshot), JSON.stringify(meta));
      if (moveHead) this.writeHeadRevisionIdToFilmMeta(id);
      else if (parentId !== null) this.writeHeadRevisionIdToFilmMeta(parentId);
    });

    if (moveHead) this.headRevisionId = id;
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
    const snapshot = JSON.parse(rev.snapshot_json) as Record<string, unknown>;
    const hasEventsInSnapshot = Array.isArray(snapshot.events);

    const filmRows: Record<string, unknown>[] = Array.isArray(snapshot.film)
      ? (snapshot.film as Record<string, unknown>[])
      : snapshot.film && typeof snapshot.film === "object"
        ? [snapshot.film as Record<string, unknown>]
        : [];
    if (filmRows.length === 0) {
      throw new Error(`Revision '${id}' snapshot is missing film data`);
    }

    this.db.exec("PRAGMA foreign_keys = OFF;");
    try {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        // Restore film
        this.db.prepare(`DELETE FROM film`).run();
        const filmCols = FILM_COLUMNS.join(", ");
        const filmPlaceholders = FILM_COLUMNS.map(() => "?").join(", ");
        const insertFilm = this.db.prepare(`INSERT INTO film (${filmCols}) VALUES (${filmPlaceholders})`);
        for (const fRow of filmRows) {
          insertFilm.run(...FILM_COLUMNS.map((c) => normalizeSqlValue(c, fRow[c])));
        }

        // Restore assets, events, nodes, overlays, locks
        for (const table of SNAPSHOT_ARRAY_TABLES) {
          if (table.name === "events" && !hasEventsInSnapshot) {
            // Preserve existing events if a snapshot omitted them
            continue;
          }
          if (table.name === "assets" && !hasEventsInSnapshot) {
            // Keep assets still referenced by existing `events` so FK check passes
            this.db.prepare(`DELETE FROM assets WHERE id NOT IN (SELECT DISTINCT asset_id FROM events)`).run();
          } else {
            this.db.prepare(`DELETE FROM ${table.name}`).run();
          }

          const rows = Array.isArray(snapshot[table.name])
            ? (snapshot[table.name] as Record<string, unknown>[])
            : [];
          if (rows.length === 0) continue;

          const cols = table.columns.join(", ");
          const placeholders = table.columns.map(() => "?").join(", ");
          const verb = table.name === "assets" && !hasEventsInSnapshot ? "INSERT OR REPLACE INTO" : "INSERT INTO";
          const insert = this.db.prepare(`${verb} ${table.name} (${cols}) VALUES (${placeholders})`);
          for (const row of rows) {
            insert.run(...table.columns.map((c) => normalizeSqlValue(c, row[c])));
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
      .prepare(`SELECT id FROM revisions WHERE json_type(meta, '$.comment') IS NULL ORDER BY rowid DESC`)
      .all() as { id: string }[];
    if (allRows.length <= keepCount) {
      return 0;
    }

    const keepIds = new Set(allRows.slice(0, keepCount).map((r) => String(r.id)));
    const toDelete = allRows.slice(keepCount).map((r) => String(r.id));

    let nextHead: string | null | undefined;
    this.withSavepoint("cutfile_prune_revs", () => {
      const del = this.db.prepare(`DELETE FROM revisions WHERE id = ?`);
      for (let i = toDelete.length - 1; i >= 0; i--) {
        del.run(toDelete[i]);
      }
      const currentHead = this.readPersistedHeadRevisionId();
      if (currentHead !== null && !keepIds.has(currentHead)) {
        nextHead = keepCount > 0 ? String(allRows[0].id) : null;
        this.writeHeadRevisionIdToFilmMeta(nextHead);
      }
    });

    if (nextHead !== undefined) {
      this.headRevisionId = nextHead;
    }
    return toDelete.length;
  }

  // ---------------------------------------------------------------------------
  // Orphan Blob Garbage Collection
  // ---------------------------------------------------------------------------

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

  // ---------------------------------------------------------------------------
  // Lossless Canonical JSON Dump / Load (Cutfile)
  // ---------------------------------------------------------------------------

  dumpToJson(): CutfileDump {
    const filmRow = this.db
      .prepare(`SELECT ${FILM_COLUMNS.join(", ")} FROM film LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    if (!filmRow) {
      throw new Error("Cannot dump Cutfile: missing film row");
    }

    const blobRows = this.db
      .prepare(`SELECT sha256, mime, byte_length, data, created_at FROM blobs ORDER BY sha256 ASC`)
      .all() as { sha256: string; mime: string; byte_length: number; data: Uint8Array; created_at: string }[];

    const blobs: CutfileDumpBlob[] = blobRows.map((b) => ({
      sha256: String(b.sha256),
      mime: String(b.mime),
      byte_length: Number(b.byte_length),
      data_base64: Buffer.from(b.data).toString("base64"),
      created_at: String(b.created_at),
    }));

    const assets = this.db
      .prepare(`SELECT ${ASSET_COLUMNS.join(", ")} FROM assets ORDER BY id ASC`)
      .all() as Record<string, unknown>[];

    const events = this.db
      .prepare(`SELECT ${EVENT_COLUMNS.join(", ")} FROM events ORDER BY asset_id ASC, id ASC`)
      .all() as Record<string, unknown>[];

    const nodes = this.db
      .prepare(`SELECT ${NODE_COLUMNS.join(", ")} FROM nodes ORDER BY rowid ASC`)
      .all() as Record<string, unknown>[];

    const overlays = this.db
      .prepare(`SELECT ${OVERLAY_COLUMNS.join(", ")} FROM overlays ORDER BY layer ASC, id ASC`)
      .all() as Record<string, unknown>[];

    const locks = this.db
      .prepare(`SELECT ${LOCK_COLUMNS.join(", ")} FROM locks ORDER BY node_id ASC, input_hash ASC`)
      .all() as Record<string, unknown>[];

    const revisions = this.hasRevisionsTable()
      ? (this.db
          .prepare(`SELECT ${REVISION_COLUMNS.join(", ")} FROM revisions ORDER BY rowid ASC`)
          .all() as Record<string, unknown>[])
      : [];

    return {
      schema_version: CUTFILE_SCHEMA_VERSION,
      film: filmRow,
      blobs,
      assets,
      events,
      nodes,
      overlays,
      locks,
      revisions,
    };
  }

  static loadFromJson(outPath: string, dump: CutfileDump): Cutfile {
    if (!dump || dump.schema_version !== CUTFILE_SCHEMA_VERSION || !dump.film) {
      throw new Error(`Invalid Cutfile dump: expected schema_version '${CUTFILE_SCHEMA_VERSION}' and a film object`);
    }

    // Verify all embedded blob SHA-256 checksums before touching disk
    const decodedBlobs: Array<{
      sha256: string;
      mime: string;
      byte_length: number;
      bytes: Buffer;
      created_at: string;
    }> = [];
    for (const b of dump.blobs ?? []) {
      const bytes = Buffer.from(b.data_base64, "base64");
      const actualSha = sha256Hex(bytes);
      if (actualSha !== b.sha256) {
        throw new Error(`Blob SHA-256 mismatch on load: expected ${b.sha256}, computed ${actualSha}`);
      }
      if (b.byte_length !== undefined && bytes.byteLength !== Number(b.byte_length)) {
        throw new Error(
          `Blob byte_length mismatch for ${b.sha256}: expected ${b.byte_length}, got ${bytes.byteLength}`
        );
      }
      decodedBlobs.push({
        sha256: b.sha256,
        mime: b.mime,
        byte_length: bytes.byteLength,
        bytes,
        created_at: b.created_at ?? new Date().toISOString(),
      });
    }

    if (outPath !== ":memory:" && existsSync(outPath)) {
      rmSync(outPath, { force: true });
    }

    const db = new DatabaseSync(outPath);
    try {
      const schemaSql = readFileSync(SCHEMA_SQL_PATH, "utf8");
      db.exec(schemaSql);

      db.exec("PRAGMA foreign_keys = OFF;");
      try {
        db.exec("BEGIN IMMEDIATE;");
        try {
          // 1. Film
          const filmCols = FILM_COLUMNS.join(", ");
          const filmPlaceholders = FILM_COLUMNS.map(() => "?").join(", ");
          db.prepare(`INSERT INTO film (${filmCols}) VALUES (${filmPlaceholders})`).run(
            ...FILM_COLUMNS.map((c) => normalizeSqlValue(c, dump.film[c]))
          );

          // 2. Blobs
          const insertBlob = db.prepare(
            `INSERT INTO blobs (sha256, mime, byte_length, data, created_at) VALUES (?, ?, ?, ?, ?)`
          );
          for (const b of decodedBlobs) {
            insertBlob.run(b.sha256, b.mime, b.byte_length, b.bytes, b.created_at);
          }

          // 3. Graph & metadata tables
          const tablesToLoad: Array<{
            name: string;
            columns: readonly string[];
            rows: Record<string, unknown>[];
          }> = [
            { name: "assets", columns: ASSET_COLUMNS, rows: dump.assets ?? [] },
            { name: "events", columns: EVENT_COLUMNS, rows: dump.events ?? [] },
            { name: "nodes", columns: NODE_COLUMNS, rows: dump.nodes ?? [] },
            { name: "overlays", columns: OVERLAY_COLUMNS, rows: dump.overlays ?? [] },
            { name: "locks", columns: LOCK_COLUMNS, rows: dump.locks ?? [] },
            { name: "revisions", columns: REVISION_COLUMNS, rows: dump.revisions ?? [] },
          ];

          for (const t of tablesToLoad) {
            if (t.rows.length === 0) continue;
            const cols = t.columns.join(", ");
            const placeholders = t.columns.map(() => "?").join(", ");
            const stmt = db.prepare(`INSERT INTO ${t.name} (${cols}) VALUES (${placeholders})`);
            for (const row of t.rows) {
              stmt.run(...t.columns.map((c) => normalizeSqlValue(c, row[c])));
            }
          }

          const fkErrors = db.prepare("PRAGMA foreign_key_check").all();
          if (fkErrors.length > 0) {
            throw new Error(`Foreign key check failed while loading Cutfile JSON: ${JSON.stringify(fkErrors)}`);
          }
          db.exec("COMMIT;");
        } catch (err) {
          db.exec("ROLLBACK;");
          throw err;
        }
      } finally {
        db.exec("PRAGMA foreign_keys = ON;");
      }

      return new Cutfile(db, outPath);
    } catch (err) {
      db.close();
      throw err;
    }
  }
}

export function dumpToJson(file: Cutfile): CutfileDump {
  return file.dumpToJson();
}

export function loadFromJson(outPath: string, dump: CutfileDump): Cutfile {
  return Cutfile.loadFromJson(outPath, dump);
}

export type {
  AnchorEdge,
  Asset,
  AssetKind,
  AssetRecord,
  BlobRecord,
  BlobSummary,
  CreateFilmOptions,
  CutfileDump,
  CutfileDumpBlob,
  EventInput,
  EventInterval,
  FilmConfig,
  GcBlobsOptions,
  GcBlobsResult,
  LockEntry,
  LockInput,
  NodeKind,
  NodeRecord,
  NodeSpec,
  OverlayRecord,
  OverlaySpec,
  RevisionRecord,
  RevisionSummary,
  SwitchRecord,
};
