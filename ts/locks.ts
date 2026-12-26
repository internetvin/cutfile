import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, resolve as pathResolve } from "node:path";
import { RationalTime } from "./rational.ts";
import { sha256Hex, type Cutfile } from "./store.ts";
import type {
  LockEntry,
  MetaObject,
  NodeKind,
  RationalInput,
  ResolvedNode,
  ResolvedPlan,
} from "./types.ts";

export const CUTFILE_LOCKFILE_VERSION = "cutfile-lockfile/v1";

export type LockStatus = "valid" | "stale" | "missing" | "corrupt";

export interface LockNodeFromFileOptions {
  embedBlob?: boolean;
  meta?: Record<string, unknown>;
  mime?: string;
  cachedUri?: string;
  assetHashes?: Record<string, string>;
}

export type LockNodeOwner =
  | {
      type: "segment";
      segment_id: string;
      switch_id: string | null;
      option_key: string | null;
    }
  | { type: "overlay"; overlay_id: string };

export interface LockCheckItem {
  node_id: string;
  kind: NodeKind;
  owner: LockNodeOwner;
  status: LockStatus;
  expected_input_hash: string;
  locked_input_hash: string | null;
  expected_sha256: string | null;
  actual_sha256: string | null;
  source: "blob" | "file" | null;
  reason?: string;
  lock: LockEntry | null;
}

export interface LockVerificationReport {
  ok: boolean;
  total: number;
  counts: {
    valid: number;
    stale: number;
    missing: number;
    corrupt: number;
  };
  valid: LockCheckItem[];
  stale: LockCheckItem[];
  missing: LockCheckItem[];
  corrupt: LockCheckItem[];
  items: LockCheckItem[];
}

export interface ClearLocksOptions {
  nodeIds?: string[];
  kinds?: string[];
}

export interface LockManifestEntry {
  node_id: string;
  node_kind: NodeKind | null;
  input_hash: string;
  blob_sha256: string | null;
  cached_uri: string | null;
  sha256: string;
  locked_at: string;
  meta: MetaObject;
}

export interface LockManifest {
  schema_version: string;
  film_id: string;
  exported_at: string;
  locks: LockManifestEntry[];
}

export interface ImportLockManifestOptions {
  /** Replace existing locks with the same (node_id, input_hash). Defaults to true. */
  overwrite?: boolean;
  /** Skip entries whose node_id does not exist in target .cut instead of throwing. Defaults to true. */
  skipMissingNodes?: boolean;
}

export interface LockImportResult {
  imported: number;
  skipped: number;
  missingNodes: string[];
  missingBlobs: string[];
}

const MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".exr": "image/x-exr",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".usdz": "model/vnd.usdz+zip",
};

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  return JSON.parse(raw) as T;
}

function inferMimeFromPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function rowToLockEntry(row: Record<string, unknown>): LockEntry {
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

function getExactLock(file: Cutfile, nodeId: string, inputHash: string): LockEntry | null {
  const row = file.db
    .prepare(`SELECT * FROM locks WHERE node_id = ? AND input_hash = ? LIMIT 1`)
    .get(nodeId, inputHash) as Record<string, unknown> | undefined;
  return row ? rowToLockEntry(row) : null;
}

function getLatestLockDeterministic(file: Cutfile, nodeId: string): LockEntry | null {
  const row = file.db
    .prepare(`SELECT * FROM locks WHERE node_id = ? ORDER BY locked_at DESC, rowid DESC LIMIT 1`)
    .get(nodeId) as Record<string, unknown> | undefined;
  return row ? rowToLockEntry(row) : null;
}

/**
 * Serialize any JSON-compatible value into canonical deterministic JSON with recursively sorted keys.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const prop = obj[key];
      if (prop === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(prop)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return "null";
}

function normalizeRationalTuple(
  value: RationalInput | null | undefined
): [number, number] | null {
  if (!value) return null;
  return RationalTime.from(value).toTuple();
}

function buildCanonicalNodePayload(
  node: ResolvedNode,
  assetHashes?: Record<string, string>
): Record<string, unknown> {
  const assetId = node.asset_id ?? null;
  const assetSha256 = assetId && assetHashes ? (assetHashes[assetId] ?? null) : null;

  return {
    kind: node.kind,
    asset_id: assetId,
    in: normalizeRationalTuple(node.in),
    out: normalizeRationalTuple(node.out),
    duration: normalizeRationalTuple(node.duration),
    rate: normalizeRationalTuple(node.rate) ?? [1, 1],
    op_name: node.op_name ?? null,
    params: node.params ?? {},
    children: (node.children ?? []).map((child) => buildCanonicalNodePayload(child, assetHashes)),
    asset_sha256: assetSha256,
  };
}

/**
 * Collect a map of `asset_id -> sha256` (preferring `sha256`, falling back to `blob_sha256`)
 * for every asset in the `.cut` file that carries a content hash.
 */
export function collectAssetHashes(file: Cutfile): Record<string, string> {
  const rows = file.db
    .prepare(`SELECT id, sha256, blob_sha256 FROM assets WHERE sha256 IS NOT NULL OR blob_sha256 IS NOT NULL`)
    .all() as { id: string; sha256: string | null; blob_sha256: string | null }[];

  const map: Record<string, string> = {};
  for (const row of rows) {
    const hash = row.sha256 ?? row.blob_sha256;
    if (hash) {
      map[row.id] = hash;
    }
  }
  return map;
}

/**
 * Compute a canonical deterministic SHA-256 input hash over a resolved node's
 * `{ kind, asset_id, in, out, duration, rate, op_name, params, children, asset_sha256 }`.
 * Any change to prompt, seed, params, timing, child nodes, or referenced asset hash
 * invalidates existing locks cleanly.
 */
export function computeNodeInputHash(
  node: ResolvedNode,
  assetHashes?: Record<string, string>
): string {
  const payload = buildCanonicalNodePayload(node, assetHashes);
  return sha256Hex(canonicalJson(payload));
}

/**
 * Hash a rendered media file on disk, optionally embed it into `.cut` `blobs`,
 * and write the reproducibility lock row into `locks`.
 */
export function lockNodeFromFile(
  file: Cutfile,
  node: ResolvedNode,
  mediaPath: string,
  opts: LockNodeFromFileOptions = {}
): LockEntry {
  if (!existsSync(mediaPath)) {
    throw new Error(`Cannot lock node '${node.id}': media file not found at '${mediaPath}'`);
  }

  const bytes = readFileSync(mediaPath);
  const contentSha256 = sha256Hex(bytes);
  const assetHashes = opts.assetHashes ?? collectAssetHashes(file);
  const inputHash = computeNodeInputHash(node, assetHashes);

  let blobSha256: string | null = null;
  let cachedUri: string | null;

  if (opts.embedBlob) {
    const mime = opts.mime ?? inferMimeFromPath(mediaPath);
    blobSha256 = file.putBlob(bytes, mime);
    cachedUri = opts.cachedUri ?? null;
  } else {
    cachedUri = opts.cachedUri ?? mediaPath;
  }

  file.putLock({
    node_id: node.id,
    input_hash: inputHash,
    blob_sha256: blobSha256,
    cached_uri: cachedUri,
    sha256: contentSha256,
    meta: opts.meta ?? {},
  });

  const saved = getExactLock(file, node.id, inputHash);
  if (!saved) {
    throw new Error(`Failed to persist lock row for node '${node.id}'`);
  }
  return saved;
}

/**
 * Embed rendered output bytes directly into `.cut` `blobs` and write the `locks` row.
 */
export function lockNodeFromBytes(
  file: Cutfile,
  node: ResolvedNode,
  bytes: Uint8Array,
  mime: string,
  meta?: Record<string, unknown>
): LockEntry {
  const assetHashes = collectAssetHashes(file);
  const inputHash = computeNodeInputHash(node, assetHashes);
  const blobSha256 = file.putBlob(bytes, mime);

  file.putLock({
    node_id: node.id,
    input_hash: inputHash,
    blob_sha256: blobSha256,
    cached_uri: null,
    sha256: blobSha256,
    meta: meta ?? {},
  });

  const saved = getExactLock(file, node.id, inputHash);
  if (!saved) {
    throw new Error(`Failed to persist lock row for node '${node.id}'`);
  }
  return saved;
}

/**
 * Verify every `gen` node (and any locked `code` or `3d` node) in a resolved plan.
 * Reports each checked node as `valid`, `stale`, `missing`, or `corrupt`.
 */
export function verifyLocks(
  file: Cutfile,
  plan: ResolvedPlan,
  baseDir?: string
): LockVerificationReport {
  const effectiveBaseDir =
    baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));
  const assetHashes = collectAssetHashes(file);

  const items: LockCheckItem[] = [];
  const valid: LockCheckItem[] = [];
  const stale: LockCheckItem[] = [];
  const missing: LockCheckItem[] = [];
  const corrupt: LockCheckItem[] = [];
  const seenNodeIds = new Set<string>();

  const recordItem = (item: LockCheckItem): void => {
    items.push(item);
    switch (item.status) {
      case "valid":
        valid.push(item);
        break;
      case "stale":
        stale.push(item);
        break;
      case "missing":
        missing.push(item);
        break;
      case "corrupt":
        corrupt.push(item);
        break;
    }
  };

  const inspectNode = (node: ResolvedNode, owner: LockNodeOwner): void => {
    if (!seenNodeIds.has(node.id)) {
      seenNodeIds.add(node.id);

      const expectedInputHash = computeNodeInputHash(node, assetHashes);
      const exactLock = getExactLock(file, node.id, expectedInputHash);
      const latestLock = exactLock ?? getLatestLockDeterministic(file, node.id);

      const shouldCheck =
        node.kind === "gen" ||
        ((node.kind === "code" || node.kind === "3d") && latestLock !== null);

      if (shouldCheck) {
        if (!latestLock) {
          recordItem({
            node_id: node.id,
            kind: node.kind,
            owner,
            status: "missing",
            expected_input_hash: expectedInputHash,
            locked_input_hash: null,
            expected_sha256: null,
            actual_sha256: null,
            source: null,
            reason: `Unlocked '${node.kind}' node has no entry in locks table`,
            lock: null,
          });
        } else if (!exactLock) {
          recordItem({
            node_id: node.id,
            kind: node.kind,
            owner,
            status: "stale",
            expected_input_hash: expectedInputHash,
            locked_input_hash: latestLock.input_hash,
            expected_sha256: latestLock.sha256,
            actual_sha256: null,
            source: latestLock.blob_sha256 ? "blob" : latestLock.cached_uri ? "file" : null,
            reason: `Node input_hash changed (expected ${expectedInputHash}, locked ${latestLock.input_hash})`,
            lock: latestLock,
          });
        } else if (exactLock.blob_sha256) {
          const blob = file.getBlob(exactLock.blob_sha256);
          if (!blob) {
            recordItem({
              node_id: node.id,
              kind: node.kind,
              owner,
              status: "corrupt",
              expected_input_hash: expectedInputHash,
              locked_input_hash: exactLock.input_hash,
              expected_sha256: exactLock.sha256,
              actual_sha256: null,
              source: "blob",
              reason: `Embedded blob '${exactLock.blob_sha256}' not found in blobs table`,
              lock: exactLock,
            });
          } else {
            const actualSha = sha256Hex(blob.data);
            if (actualSha !== exactLock.sha256 || actualSha !== exactLock.blob_sha256) {
              recordItem({
                node_id: node.id,
                kind: node.kind,
                owner,
                status: "corrupt",
                expected_input_hash: expectedInputHash,
                locked_input_hash: exactLock.input_hash,
                expected_sha256: exactLock.sha256,
                actual_sha256: actualSha,
                source: "blob",
                reason: `Embedded blob sha256 mismatch (expected ${exactLock.sha256}, actual ${actualSha})`,
                lock: exactLock,
              });
            } else {
              recordItem({
                node_id: node.id,
                kind: node.kind,
                owner,
                status: "valid",
                expected_input_hash: expectedInputHash,
                locked_input_hash: exactLock.input_hash,
                expected_sha256: exactLock.sha256,
                actual_sha256: actualSha,
                source: "blob",
                lock: exactLock,
              });
            }
          }
        } else if (exactLock.cached_uri) {
          const resolvedPath = isAbsolute(exactLock.cached_uri)
            ? exactLock.cached_uri
            : pathResolve(effectiveBaseDir, exactLock.cached_uri);

          if (!existsSync(resolvedPath)) {
            recordItem({
              node_id: node.id,
              kind: node.kind,
              owner,
              status: "corrupt",
              expected_input_hash: expectedInputHash,
              locked_input_hash: exactLock.input_hash,
              expected_sha256: exactLock.sha256,
              actual_sha256: null,
              source: "file",
              reason: `Cached media file not found at '${resolvedPath}'`,
              lock: exactLock,
            });
          } else {
            const actualSha = sha256Hex(readFileSync(resolvedPath));
            if (actualSha !== exactLock.sha256) {
              recordItem({
                node_id: node.id,
                kind: node.kind,
                owner,
                status: "corrupt",
                expected_input_hash: expectedInputHash,
                locked_input_hash: exactLock.input_hash,
                expected_sha256: exactLock.sha256,
                actual_sha256: actualSha,
                source: "file",
                reason: `Cached media file sha256 mismatch at '${resolvedPath}' (expected ${exactLock.sha256}, actual ${actualSha})`,
                lock: exactLock,
              });
            } else {
              recordItem({
                node_id: node.id,
                kind: node.kind,
                owner,
                status: "valid",
                expected_input_hash: expectedInputHash,
                locked_input_hash: exactLock.input_hash,
                expected_sha256: exactLock.sha256,
                actual_sha256: actualSha,
                source: "file",
                lock: exactLock,
              });
            }
          }
        } else {
          recordItem({
            node_id: node.id,
            kind: node.kind,
            owner,
            status: "corrupt",
            expected_input_hash: expectedInputHash,
            locked_input_hash: exactLock.input_hash,
            expected_sha256: exactLock.sha256,
            actual_sha256: null,
            source: null,
            reason: `Lock entry for node '${node.id}' has neither blob_sha256 nor cached_uri`,
            lock: exactLock,
          });
        }
      }
    }

    for (const child of node.children ?? []) {
      inspectNode(child, owner);
    }
  };

  for (const segment of plan.segments) {
    const owner: LockNodeOwner = {
      type: "segment",
      segment_id: segment.segment_id,
      switch_id: segment.switch_id,
      option_key: segment.option_key,
    };
    for (const node of segment.nodes) {
      inspectNode(node, owner);
    }
  }

  for (const overlay of plan.overlays) {
    const owner: LockNodeOwner = { type: "overlay", overlay_id: overlay.overlay_id };
    for (const node of overlay.nodes) {
      inspectNode(node, owner);
    }
  }

  return {
    ok: stale.length === 0 && missing.length === 0 && corrupt.length === 0,
    total: items.length,
    counts: {
      valid: valid.length,
      stale: stale.length,
      missing: missing.length,
      corrupt: corrupt.length,
    },
    valid,
    stale,
    missing,
    corrupt,
    items,
  };
}

/**
 * Remove locks from `.cut` to trigger clean `upgrade` re-generation.
 * With no options, clears all locks. When `nodeIds` and/or `kinds` are specified,
 * deletes locks matching the provided filters.
 */
export function clearLocks(file: Cutfile, opts?: ClearLocksOptions): number {
  const hasNodeIds = opts?.nodeIds !== undefined;
  const hasKinds = opts?.kinds !== undefined;

  if (!hasNodeIds && !hasKinds) {
    const res = file.db.prepare(`DELETE FROM locks`).run();
    return Number(res.changes);
  }

  const conditions: string[] = [];
  const params: string[] = [];

  if (hasNodeIds) {
    const nodeIds = opts!.nodeIds!;
    if (nodeIds.length === 0) return 0;
    conditions.push(`node_id IN (${nodeIds.map(() => "?").join(", ")})`);
    params.push(...nodeIds);
  }

  if (hasKinds) {
    const kinds = opts!.kinds!;
    if (kinds.length === 0) return 0;
    conditions.push(`node_id IN (SELECT id FROM nodes WHERE kind IN (${kinds.map(() => "?").join(", ")}))`);
    params.push(...kinds);
  }

  const sql = `DELETE FROM locks WHERE ${conditions.join(" AND ")}`;
  const res = file.db.prepare(sql).run(...params);
  return Number(res.changes);
}

/**
 * Export all reproducibility locks as a deterministic JSON-serializable manifest
 * suitable for archival or CI sharing.
 */
export function exportLockManifest(file: Cutfile): LockManifest {
  const film = file.getFilm();
  const rows = file.db
    .prepare(
      `
      SELECT
        l.node_id,
        n.kind AS node_kind,
        l.input_hash,
        l.blob_sha256,
        l.cached_uri,
        l.sha256,
        l.locked_at,
        l.meta
      FROM locks l
      LEFT JOIN nodes n ON n.id = l.node_id
      ORDER BY l.node_id ASC, l.input_hash ASC
    `
    )
    .all() as Record<string, unknown>[];

  return {
    schema_version: CUTFILE_LOCKFILE_VERSION,
    film_id: film.id,
    exported_at: new Date().toISOString(),
    locks: rows.map((row) => ({
      node_id: String(row.node_id),
      node_kind: (row.node_kind as NodeKind | null) ?? null,
      input_hash: String(row.input_hash),
      blob_sha256: (row.blob_sha256 as string | null) ?? null,
      cached_uri: (row.cached_uri as string | null) ?? null,
      sha256: String(row.sha256),
      locked_at: String(row.locked_at),
      meta: parseJson<MetaObject>(row.meta, {}),
    })),
  };
}

/**
 * Import a previously exported JSON lock manifest into a `.cut` file.
 * Handles foreign-key safety when nodes or embedded blobs are absent in the target file.
 */
export function importLockManifest(
  file: Cutfile,
  manifest: LockManifest | string,
  opts: ImportLockManifestOptions = {}
): LockImportResult {
  const parsed: LockManifest =
    typeof manifest === "string" ? (JSON.parse(manifest) as LockManifest) : manifest;

  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.locks)) {
    throw new Error("Invalid lock manifest: expected an object with a 'locks' array");
  }

  const overwrite = opts.overwrite ?? true;
  const skipMissingNodes = opts.skipMissingNodes ?? true;

  const nodeExistsStmt = file.db.prepare(`SELECT 1 FROM nodes WHERE id = ?`);
  const blobExistsStmt = file.db.prepare(`SELECT 1 FROM blobs WHERE sha256 = ?`);
  const insertStmt = file.db.prepare(
    overwrite
      ? `
        INSERT OR REPLACE INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `
      : `
        INSERT OR IGNORE INTO locks (node_id, input_hash, blob_sha256, cached_uri, sha256, locked_at, meta)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `
  );

  let imported = 0;
  let skipped = 0;
  const missingNodes: string[] = [];
  const missingBlobs: string[] = [];

  for (const entry of parsed.locks) {
    const nodeExists = nodeExistsStmt.get(entry.node_id);
    if (!nodeExists) {
      if (!skipMissingNodes) {
        throw new Error(`Cannot import lock for missing node '${entry.node_id}'`);
      }
      missingNodes.push(entry.node_id);
      skipped++;
      continue;
    }

    let blobSha: string | null = entry.blob_sha256 ?? null;
    if (blobSha && !blobExistsStmt.get(blobSha)) {
      missingBlobs.push(blobSha);
      blobSha = null;
    }

    const lockedAt = entry.locked_at || new Date().toISOString();
    const res = insertStmt.run(
      entry.node_id,
      entry.input_hash,
      blobSha,
      entry.cached_uri ?? null,
      entry.sha256,
      lockedAt,
      JSON.stringify(entry.meta ?? {})
    );

    if (Number(res.changes) > 0) {
      imported++;
    } else {
      skipped++;
    }
  }

  return {
    imported,
    skipped,
    missingNodes,
    missingBlobs,
  };
}
