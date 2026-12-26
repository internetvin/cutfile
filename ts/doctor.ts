import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyLocks } from "./locks.ts";
import { resolveFilm } from "./resolve.ts";
import type { Cutfile } from "./store.ts";
import {
  CUTFILE_APP_ID,
  CUTFILE_SCHEMA_VERSION,
  CUTFILE_USER_VERSION,
  type AssetKind,
  type MetaObject,
  type NodeKind,
  type ResolvedPlan,
  type ResolveOverrides,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Exported Types
// ---------------------------------------------------------------------------

export type DoctorSeverity = "error" | "warning" | "info";

export type DoctorCheckCategory =
  | "sqlite_integrity"
  | "resolution"
  | "media_assets"
  | "locks"
  | "code_contract"
  | "overlay_anchors"
  | "orphaned_blobs";

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export interface DoctorOptions {
  /** Base directory for resolving relative external asset and lock paths. Defaults to dirname(file.path) or cwd for :memory:. */
  baseDir?: string;
  /** When true, recomputes SHA-256 of existing external assets that declare `asset.sha256` and flags mismatches. */
  verifyHashes?: boolean;
  /** Optional switch overrides (`--set <switch>=<option>`) passed through to `resolveFilm()`. */
  overrides?: ResolveOverrides;
  /** Alias for `overrides` passed through to `resolveFilm()`. */
  resolveOptions?: ResolveOverrides;
}

export interface DoctorIssue {
  category: DoctorCheckCategory;
  severity: DoctorSeverity;
  code: string;
  message: string;
  targetId?: string;
  suggestion?: string;
}

export interface DoctorCheckResult {
  id: DoctorCheckCategory;
  name: string;
  status: DoctorCheckStatus;
  summary: string;
  errorCount: number;
  warningCount: number;
  infoCount: number;
}

export interface DoctorReport {
  ok: boolean;
  filePath: string;
  filmId: string;
  summary: {
    errors: number;
    warnings: number;
    info: number;
    checksPassed: number;
  };
  checks: DoctorCheckResult[];
  issues: DoctorIssue[];
  stats: {
    orphanedBlobs: number;
    orphanedBytes: number;
  };
}

export interface GcOptions {
  /** Keep only the most recent N revisions, pruning older revisions (0 deletes all revisions). */
  keepRevisions?: number;
  /** Preserve blobs referenced by retained `revisions.snapshot_json` entries. Defaults to true. */
  includeRevisionBlobs?: boolean;
  /** Report what would be removed without mutating the database or running VACUUM. Defaults to false. */
  dryRun?: boolean;
  /** Run SQLite VACUUM after deleting blobs or revisions. Defaults to true. */
  vacuum?: boolean;
}

export interface GcReport {
  dryRun: boolean;
  removedBlobs: number;
  reclaimedBlobBytes: number;
  removedRevisions: number;
  fileBytesBefore: number;
  fileBytesAfter: number;
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

interface AssetRow {
  id: string;
  kind: AssetKind;
  uri: string | null;
  proxy_uri: string | null;
  blob_sha256: string | null;
  sha256: string | null;
  engine: string | null;
}

interface OverlayAnchorRow {
  id: string;
  start_ref_node_id: string;
  start_event_id: string;
  start_fallback_num: number | null;
  start_fallback_den: number | null;
}

interface NodeGraphRow {
  id: string;
  parent_id: string | null;
  kind: NodeKind;
  option_key: string | null;
  active_option: string | null;
}

const REQUIRED_TABLES = [
  "film",
  "blobs",
  "assets",
  "events",
  "nodes",
  "overlays",
  "locks",
  "revisions",
] as const;

const HEAD_REVISION_META_KEY = "__cutfile_head_revision_id";

interface RevisionRow {
  id: string;
  parent_id: string | null;
  snapshot_json: string;
}

interface BlobRow {
  sha256: string;
  byte_length: number;
}

const WAV_MIMES = new Set(["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"]);

const RENDER_FRAME_PATTERN =
  /\b(?:async\s+)?function\s+renderFrame\b|(?:window|globalThis|self)\s*(?:\.\s*renderFrame|\[\s*['"]renderFrame['"]\s*\])\s*=|\b(?:const|let|var)\s+renderFrame\s*=|\brenderFrame\s*=/;

const TRANSPARENT_BG_PATTERN = /background(?:-color)?\s*:\s*transparent\b/i;

const EXTERNAL_URL_PATTERNS: ReadonlyArray<RegExp> = [
  /<script\b[^>]*\bsrc\s*=\s*(?:"\s*(https?:\/\/[^"\s>]+)\s*"|'\s*(https?:\/\/[^'\s>]+)\s*'|(https?:\/\/[^\s"'<>]+))/gi,
  /<link\b[^>]*\bhref\s*=\s*(?:"\s*(https?:\/\/[^"\s>]+)\s*"|'\s*(https?:\/\/[^'\s>]+)\s*'|(https?:\/\/[^\s"'<>]+))/gi,
  /\bfetch\s*\(\s*(?:"\s*(https?:\/\/[^"\s)]+)\s*"|'\s*(https?:\/\/[^'\s)]+)\s*'|`\s*(https?:\/\/[^`\s)]+)\s*`)/gi,
  /\burl\s*\(\s*(?:"\s*(https?:\/\/[^"\s)]+)\s*"|'\s*(https?:\/\/[^'\s)]+)\s*'|(https?:\/\/[^\s"')]+))/gi,
];

function hasTable(file: Cutfile, tableName: string): boolean {
  const row = file.db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName);
  return row !== undefined;
}

function getFileBytes(filePath: string): number {
  if (!filePath || filePath === ":memory:") return 0;
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[idx]}`;
}

function isRemoteHttpUri(uri: string): boolean {
  return /^https?:\/\//i.test(uri.trim());
}

function resolveExternalPath(uri: string, baseDir: string): string {
  const trimmed = uri.trim();
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      // Fall through to path resolution
    }
  }
  return isAbsolute(trimmed) ? trimmed : pathResolve(baseDir, trimmed);
}

function hashFileSha256(filePath: string): string {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function isRiffWav(buf: Uint8Array): boolean {
  return (
    buf.byteLength >= 12 &&
    buf[0] === 0x52 && // R
    buf[1] === 0x49 && // I
    buf[2] === 0x46 && // F
    buf[3] === 0x46 && // F
    buf[8] === 0x57 && // W
    buf[9] === 0x41 && // A
    buf[10] === 0x56 && // V
    buf[11] === 0x45 // E
  );
}

function isHtmlCodeAsset(engine: string | null, mime: string, text: string): boolean {
  const mimeLower = mime.toLowerCase();
  if (mimeLower.includes("html")) return true;
  const engineLower = (engine ?? "").toLowerCase();
  if (engineLower === "html_canvas" || engineLower === "html") return true;
  return /<!doctype\s+html|<html\b/i.test(text);
}

function detectExternalNetworkUrls(html: string): string[] {
  const found = new Set<string>();
  for (const pattern of EXTERNAL_URL_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(html)) !== null) {
      const url = match[1] ?? match[2] ?? match[3];
      if (url) found.add(url);
    }
  }
  return [...found];
}

function extractTargetFromWarning(warning: string): string | undefined {
  const match = warning.match(
    /^(?:Overlay|Switch|Root node|Cycle detected in node tree at)\s+'([^']+)'/
  );
  return match ? match[1] : undefined;
}

function collectBlobHashesFromSnapshotJson(snapshotJson: string, out: Set<string>): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshotJson);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  const snapshot = parsed as Record<string, unknown>;
  for (const tableRows of Object.values(snapshot)) {
    if (!Array.isArray(tableRows)) continue;
    for (const row of tableRows) {
      if (!row || typeof row !== "object") continue;
      const sha = (row as Record<string, unknown>).blob_sha256;
      if (typeof sha === "string" && sha.length > 0) {
        out.add(sha);
      }
    }
  }
}

function collectReferencedBlobHashes(
  file: Cutfile,
  includeRevisionBlobs: boolean,
  overrideRevisions?: ReadonlyArray<Pick<RevisionRow, "snapshot_json">>
): Set<string> {
  const refs = new Set<string>();

  if (hasTable(file, "assets")) {
    const assetRows = file.db
      .prepare(`SELECT DISTINCT blob_sha256 FROM assets WHERE blob_sha256 IS NOT NULL`)
      .all() as Array<{ blob_sha256: string }>;
    for (const row of assetRows) {
      if (row.blob_sha256) refs.add(String(row.blob_sha256));
    }
  }

  if (hasTable(file, "locks")) {
    const lockRows = file.db
      .prepare(`SELECT DISTINCT blob_sha256 FROM locks WHERE blob_sha256 IS NOT NULL`)
      .all() as Array<{ blob_sha256: string }>;
    for (const row of lockRows) {
      if (row.blob_sha256) refs.add(String(row.blob_sha256));
    }
  }

  if (includeRevisionBlobs) {
    if (overrideRevisions) {
      for (const rev of overrideRevisions) {
        collectBlobHashesFromSnapshotJson(rev.snapshot_json, refs);
      }
    } else if (hasTable(file, "revisions")) {
      const revRows = file.db
        .prepare(`SELECT snapshot_json FROM revisions`)
        .all() as Array<{ snapshot_json: string }>;
      for (const rev of revRows) {
        collectBlobHashesFromSnapshotJson(String(rev.snapshot_json), refs);
      }
    }
  }

  return refs;
}

function findOrphanedBlobs(
  file: Cutfile,
  includeRevisionBlobs: boolean,
  overrideRevisions?: ReadonlyArray<Pick<RevisionRow, "snapshot_json">>
): BlobRow[] {
  if (!hasTable(file, "blobs")) return [];
  const referenced = collectReferencedBlobHashes(file, includeRevisionBlobs, overrideRevisions);
  const allBlobs = file.db
    .prepare(`SELECT sha256, byte_length FROM blobs ORDER BY sha256 ASC`)
    .all() as Array<{ sha256: string; byte_length: number }>;

  const orphaned: BlobRow[] = [];
  for (const row of allBlobs) {
    const sha = String(row.sha256);
    if (!referenced.has(sha)) {
      orphaned.push({ sha256: sha, byte_length: Number(row.byte_length) });
    }
  }
  return orphaned;
}

// ---------------------------------------------------------------------------
// 1. diagnoseCutfile
// ---------------------------------------------------------------------------

/**
 * Run a comprehensive health & hygiene audit on a `.cut` Cutfile database.
 * Powers `cutfile doctor` / `cutfile check`.
 */
export function diagnoseCutfile(file: Cutfile, opts: DoctorOptions = {}): DoctorReport {
  const effectiveBaseDir =
    opts.baseDir ?? (file.path === ":memory:" ? process.cwd() : dirname(file.path));

  let filmId = "";
  try {
    filmId = file.getFilm().id;
  } catch {
    filmId = "";
  }

  const issues: DoctorIssue[] = [];
  const checks: DoctorCheckResult[] = [];

  const runCheck = (
    id: DoctorCheckCategory,
    name: string,
    fn: (addIssue: (issue: Omit<DoctorIssue, "category">) => void) => string
  ): void => {
    const startIdx = issues.length;
    const addIssue = (issue: Omit<DoctorIssue, "category">): void => {
      issues.push({ category: id, ...issue });
    };

    const summary = fn(addIssue);
    let errorCount = 0;
    let warningCount = 0;
    let infoCount = 0;
    for (let i = startIdx; i < issues.length; i++) {
      const sev = issues[i].severity;
      if (sev === "error") errorCount++;
      else if (sev === "warning") warningCount++;
      else infoCount++;
    }

    const status: DoctorCheckStatus =
      errorCount > 0 ? "fail" : warningCount > 0 ? "warn" : "pass";

    checks.push({
      id,
      name,
      status,
      summary,
      errorCount,
      warningCount,
      infoCount,
    });
  };

  // 1. SQLite integrity, schema version & foreign key checks
  runCheck("sqlite_integrity", "SQLite Integrity & Schema", (addIssue) => {
    let integrityOk = true;
    try {
      const rows = file.db.prepare("PRAGMA integrity_check").all() as Array<
        Record<string, unknown>
      >;
      const messages = rows.map((r) => String(Object.values(r)[0] ?? ""));
      const failures = messages.filter((m) => m.toLowerCase() !== "ok");
      if (messages.length === 0 || failures.length > 0) {
        integrityOk = false;
        addIssue({
          severity: "error",
          code: "SQLITE_INTEGRITY_FAILED",
          message: `SQLite integrity_check failed: ${failures.join("; ") || "empty response"}`,
          suggestion:
            "Back up the .cut file and recover it with SQLite '.recover' or restore an earlier backup",
        });
      }
    } catch (err) {
      integrityOk = false;
      addIssue({
        severity: "error",
        code: "SQLITE_INTEGRITY_ERROR",
        message: `Failed to execute PRAGMA integrity_check: ${err instanceof Error ? err.message : String(err)}`,
        suggestion: "Verify the .cut file is a readable, uncorrupted SQLite database",
      });
    }

    let appIdOk = true;
    try {
      const appIdRow = file.db.prepare("PRAGMA application_id").get() as
        | { application_id?: number }
        | undefined;
      const appId = Number(appIdRow?.application_id ?? 0);
      if (appId !== CUTFILE_APP_ID) {
        appIdOk = false;
        addIssue({
          severity: "error",
          code: "SQLITE_APP_ID_MISMATCH",
          message: `Expected PRAGMA application_id = 0x${CUTFILE_APP_ID.toString(16)} ("CUT1"), got 0x${appId.toString(16)}`,
          suggestion: `Run 'PRAGMA application_id = ${CUTFILE_APP_ID};' or recreate the file with Cutfile`,
        });
      }
    } catch (err) {
      appIdOk = false;
      addIssue({
        severity: "error",
        code: "SQLITE_APP_ID_ERROR",
        message: `Failed to read PRAGMA application_id: ${err instanceof Error ? err.message : String(err)}`,
        suggestion: "Verify the .cut file is a valid Cutfile SQLite database",
      });
    }

    let userVersion = 0;
    let userVersionOk = true;
    try {
      const versionRow = file.db.prepare("PRAGMA user_version").get() as
        | { user_version?: number }
        | undefined;
      userVersion = Number(versionRow?.user_version ?? 0);
      if (userVersion !== CUTFILE_USER_VERSION) {
        userVersionOk = false;
        addIssue({
          severity: "error",
          code: "SQLITE_USER_VERSION_MISMATCH",
          message: `Expected PRAGMA user_version = ${CUTFILE_USER_VERSION} (${CUTFILE_SCHEMA_VERSION}), got ${userVersion}`,
          suggestion: `Ensure this .cut file uses Cutfile schema ${CUTFILE_SCHEMA_VERSION} (user_version = ${CUTFILE_USER_VERSION})`,
        });
      }
    } catch (err) {
      userVersionOk = false;
      addIssue({
        severity: "error",
        code: "SQLITE_USER_VERSION_ERROR",
        message: `Failed to read PRAGMA user_version: ${err instanceof Error ? err.message : String(err)}`,
        suggestion: "Verify the .cut file is a valid Cutfile SQLite database",
      });
    }

    const missingTables: string[] = [];
    for (const table of REQUIRED_TABLES) {
      if (!hasTable(file, table)) {
        missingTables.push(table);
        addIssue({
          severity: "error",
          code: "SQLITE_MISSING_TABLE",
          targetId: table,
          message: `Required Cutfile table '${table}' is missing`,
          suggestion: "Re-initialize the database against canonical Cutfile schema.sql",
        });
      }
    }

    if (hasTable(file, "film")) {
      try {
        const filmRow = file.db.prepare("SELECT schema_version FROM film LIMIT 1").get() as
          | { schema_version?: string }
          | undefined;
        if (!filmRow) {
          addIssue({
            severity: "error",
            code: "FILM_ROW_MISSING",
            message: "Cutfile database has no row in 'film' table",
            suggestion: "Create a valid film root row in the 'film' table",
          });
        } else if (String(filmRow.schema_version) !== CUTFILE_SCHEMA_VERSION) {
          addIssue({
            severity: "error",
            code: "FILM_SCHEMA_VERSION_MISMATCH",
            message: `Expected film.schema_version = '${CUTFILE_SCHEMA_VERSION}', got '${String(filmRow.schema_version)}'`,
            suggestion: `Update film.schema_version to '${CUTFILE_SCHEMA_VERSION}'`,
          });
        }
      } catch (err) {
        addIssue({
          severity: "error",
          code: "FILM_QUERY_ERROR",
          message: `Failed to inspect 'film' table: ${err instanceof Error ? err.message : String(err)}`,
          suggestion: "Verify schema integrity of the 'film' table",
        });
      }
    }

    let fkViolations = 0;
    try {
      const fkRows = file.db.prepare("PRAGMA foreign_key_check").all() as Array<{
        table: string;
        rowid: number;
        parent: string;
        fkid: number;
      }>;
      fkViolations = fkRows.length;
      for (const row of fkRows) {
        addIssue({
          severity: "error",
          code: "SQLITE_FOREIGN_KEY_VIOLATION",
          targetId: `${row.table}:${row.rowid}`,
          message: `Foreign key violation in table '${row.table}' (rowid ${row.rowid}) referencing '${row.parent}' (fkid ${row.fkid})`,
          suggestion:
            "Repair dangling foreign key references or check out a clean revision with 'cutfile checkout'",
        });
      }
    } catch (err) {
      fkViolations = 1;
      addIssue({
        severity: "error",
        code: "SQLITE_FOREIGN_KEY_ERROR",
        message: `Failed to execute PRAGMA foreign_key_check: ${err instanceof Error ? err.message : String(err)}`,
        suggestion: "Verify schema integrity of the .cut database",
      });
    }

    return integrityOk && appIdOk && userVersionOk && missingTables.length === 0 && fkViolations === 0
      ? `PRAGMA integrity_check ok; user_version=${userVersion}; 0 foreign key violations`
      : `Integrity ${integrityOk ? "ok" : "failed"}; user_version=${userVersion}; ${missingTables.length} missing table(s); ${fkViolations} foreign key violation(s)`;
  });

  // 2. Resolution health & node tree audits (cycles, dangling active_option, empty switches)
  let resolvedPlan: ResolvedPlan | null = null;
  runCheck("resolution", "Timeline Resolution & Option Space", (addIssue) => {
    const reportedCycleNodes = new Set<string>();
    const reportedEmptySwitches = new Set<string>();
    const reportedDanglingSwitches = new Set<string>();
    let missingRootNodeId: string | null = null;

    if (hasTable(file, "nodes") && hasTable(file, "film")) {
      const nodeRows = file.db
        .prepare(`SELECT id, parent_id, kind, option_key, active_option FROM nodes ORDER BY ord ASC, id ASC`)
        .all() as Record<string, unknown>[];

      const nodesById = new Map<string, NodeGraphRow>();
      const childrenByParent = new Map<string, NodeGraphRow[]>();

      for (const r of nodeRows) {
        const node: NodeGraphRow = {
          id: String(r.id),
          parent_id: (r.parent_id as string | null) ?? null,
          kind: r.kind as NodeKind,
          option_key: (r.option_key as string | null) ?? null,
          active_option: (r.active_option as string | null) ?? null,
        };
        nodesById.set(node.id, node);
        if (node.parent_id !== null) {
          let list = childrenByParent.get(node.parent_id);
          if (!list) {
            list = [];
            childrenByParent.set(node.parent_id, list);
          }
          list.push(node);
        }
      }

      // Check film.root_node_id exists
      try {
        const film = file.getFilm();
        if (!nodesById.has(film.root_node_id)) {
          missingRootNodeId = film.root_node_id;
          addIssue({
            severity: "error",
            code: "MISSING_ROOT_NODE",
            targetId: film.root_node_id,
            message: `Root node '${film.root_node_id}' referenced by film.root_node_id does not exist in 'nodes'`,
            suggestion: `Create root node '${film.root_node_id}' or update film.root_node_id to a valid node`,
          });
        }
      } catch {
        // Already reported in sqlite_integrity check
      }

      // Detect cycles across the entire `nodes` parent_id graph (including inactive switch branches)
      const visitState = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
      for (const startNode of nodesById.values()) {
        if (visitState.has(startNode.id)) continue;
        const path: string[] = [];
        const pathIndex = new Map<string, number>();
        let cur: NodeGraphRow | undefined = startNode;

        while (cur) {
          const state = visitState.get(cur.id);
          if (state === 2) break;
          if (state === 1) {
            const cycleStartIdx = pathIndex.get(cur.id) ?? 0;
            const cycleIds = path.slice(cycleStartIdx);
            const canonicalStart = [...cycleIds].sort()[0] ?? cur.id;
            if (!reportedCycleNodes.has(canonicalStart)) {
              for (const cid of cycleIds) reportedCycleNodes.add(cid);
              addIssue({
                severity: "error",
                code: "NODE_CYCLE",
                targetId: canonicalStart,
                message: `Cycle detected in node tree: ${[...cycleIds, cur.id].join(" -> ")}`,
                suggestion: `Break the parent_id cycle involving node '${canonicalStart}'`,
              });
            }
            break;
          }

          visitState.set(cur.id, 1);
          pathIndex.set(cur.id, path.length);
          path.push(cur.id);
          cur = cur.parent_id !== null ? nodesById.get(cur.parent_id) : undefined;
        }

        for (const visitedId of path) {
          visitState.set(visitedId, 2);
        }
      }

      // Audit every `switch` node for empty options, dangling active_option, and duplicate option_key
      for (const node of nodesById.values()) {
        if (node.kind !== "switch") continue;
        const children = childrenByParent.get(node.id) ?? [];

        if (children.length === 0) {
          reportedEmptySwitches.add(node.id);
          addIssue({
            severity: "warning",
            code: "EMPTY_SWITCH",
            targetId: node.id,
            message: `Switch '${node.id}' has no option children`,
            suggestion: `Add at least one option child under switch '${node.id}' or remove the empty switch`,
          });
          continue;
        }

        const optionKeys = new Set<string>();
        const duplicateKeys = new Set<string>();
        for (const child of children) {
          const key =
            child.option_key != null && child.option_key.length > 0 ? child.option_key : child.id;
          if (optionKeys.has(key)) {
            duplicateKeys.add(key);
          } else {
            optionKeys.add(key);
          }
        }

        for (const dupKey of duplicateKeys) {
          addIssue({
            severity: "warning",
            code: "SWITCH_DUPLICATE_OPTION_KEY",
            targetId: node.id,
            message: `Switch '${node.id}' has duplicate option_key '${dupKey}' across multiple children`,
            suggestion: `Assign distinct option_key values to each child of switch '${node.id}'`,
          });
        }

        if (
          node.active_option !== null &&
          node.active_option.length > 0 &&
          !optionKeys.has(node.active_option)
        ) {
          reportedDanglingSwitches.add(node.id);
          addIssue({
            severity: "error",
            code: "SWITCH_DANGLING_ACTIVE_OPTION",
            targetId: node.id,
            message: `Switch '${node.id}' has dangling active_option '${node.active_option}' (available options: ${[...optionKeys].join(", ")})`,
            suggestion: `Set active_option on switch '${node.id}' to one of: ${[...optionKeys].join(", ")}`,
          });
        }
      }
    }

    const effectiveOverrides = opts.overrides ?? opts.resolveOptions;
    try {
      resolvedPlan = resolveFilm(file, effectiveOverrides);
    } catch (err) {
      resolvedPlan = null;
      addIssue({
        severity: "error",
        code: "RESOLUTION_FAILED",
        message: `resolveFilm() failed: ${err instanceof Error ? err.message : String(err)}`,
        suggestion:
          "Fix broken nodes, missing root node, switch options, or film metadata and re-run 'cutfile doctor'",
      });
      return "Resolution threw an error";
    }

    for (const warning of resolvedPlan.warnings) {
      const targetId = extractTargetFromWarning(warning);

      // Avoid double-reporting static graph errors already recorded above
      if (missingRootNodeId && warning.startsWith(`Root node '${missingRootNodeId}'`)) {
        continue;
      }
      if (targetId && reportedCycleNodes.has(targetId) && warning.startsWith("Cycle detected in node tree")) {
        continue;
      }
      if (targetId && reportedEmptySwitches.has(targetId) && warning.includes("has no option children")) {
        continue;
      }
      if (targetId && reportedDanglingSwitches.has(targetId) && warning.includes("active_option '")) {
        continue;
      }

      addIssue({
        severity: "warning",
        code: "RESOLUTION_WARNING",
        targetId,
        message: warning,
        suggestion:
          "Inspect the referenced node, switch override, event, or overlay anchor so it resolves cleanly without fallback or skip",
      });
    }

    return `Resolved ${resolvedPlan.segments.length} segment(s), ${resolvedPlan.switches.length} switch(es), ${resolvedPlan.overlays.length} overlay(s), ${resolvedPlan.warnings.length} warning(s)`;
  });

  // 3. Media asset availability & hash check
  runCheck("media_assets", "Media Assets & Hashes", (addIssue) => {
    if (!hasTable(file, "assets")) {
      return "No assets table";
    }

    const assetRows = file.db
      .prepare(
        `SELECT id, kind, uri, proxy_uri, blob_sha256, sha256, engine FROM assets ORDER BY id ASC`
      )
      .all() as unknown as AssetRow[];

    let externalChecked = 0;
    let hashesVerified = 0;

    for (const asset of assetRows) {
      const id = String(asset.id);
      const kind = asset.kind;
      const uri = asset.uri ?? null;
      const proxyUri = asset.proxy_uri ?? null;
      const blobSha = asset.blob_sha256 ?? null;
      const expectedSha = asset.sha256 ?? null;

      if (blobSha === null) {
        externalChecked++;
        let resolvedUriPath: string | null = null;
        let uriExists = false;

        if (uri !== null && uri.trim().length > 0) {
          if (isRemoteHttpUri(uri)) {
            addIssue({
              severity: "warning",
              code: "ASSET_REMOTE_URI",
              targetId: id,
              message: `Asset '${id}' (${kind}) points to remote URL '${uri}' instead of a local file or embedded blob`,
              suggestion: "Download the asset locally or embed it into the .cut file for offline reliability",
            });
          } else {
            resolvedUriPath = resolveExternalPath(uri, effectiveBaseDir);
            uriExists = existsSync(resolvedUriPath);
            if (!uriExists) {
              addIssue({
                severity: "error",
                code: "ASSET_MISSING",
                targetId: id,
                message: `External asset '${id}' (${kind}) not found at '${resolvedUriPath}'`,
                suggestion: `Run 'cutfile relink' to locate moved media for '${id}'`,
              });
            }
          }
        }

        let resolvedProxyPath: string | null = null;
        let proxyExists = false;
        if (proxyUri !== null && proxyUri.trim().length > 0) {
          if (isRemoteHttpUri(proxyUri)) {
            addIssue({
              severity: "warning",
              code: "ASSET_REMOTE_PROXY_URI",
              targetId: id,
              message: `Asset '${id}' (${kind}) proxy_uri points to remote URL '${proxyUri}'`,
              suggestion: "Use a local proxy file or embed the proxy in the .cut file",
            });
          } else {
            resolvedProxyPath = resolveExternalPath(proxyUri, effectiveBaseDir);
            proxyExists = existsSync(resolvedProxyPath);
            if (!proxyExists) {
              addIssue({
                severity: "error",
                code: "ASSET_PROXY_MISSING",
                targetId: id,
                message: `External asset '${id}' (${kind}) proxy not found at '${resolvedProxyPath}'`,
                suggestion: `Run 'cutfile relink' or update proxy_uri for '${id}'`,
              });
            }
          }
        }

        // Optional SHA-256 verification against existing primary file (or proxy if uri absent)
        const hashTargetPath =
          uriExists && resolvedUriPath
            ? resolvedUriPath
            : !uri && proxyExists && resolvedProxyPath
              ? resolvedProxyPath
              : null;

        if (opts.verifyHashes && expectedSha && hashTargetPath) {
          hashesVerified++;
          try {
            const actualSha = hashFileSha256(hashTargetPath);
            if (actualSha.toLowerCase() !== expectedSha.toLowerCase()) {
              addIssue({
                severity: "error",
                code: "ASSET_HASH_MISMATCH",
                targetId: id,
                message: `SHA-256 mismatch for asset '${id}' at '${hashTargetPath}' (expected ${expectedSha}, actual ${actualSha})`,
                suggestion:
                  "Verify the media file has not been altered or run 'cutfile relink' to locate the original file",
              });
            }
          } catch (err) {
            addIssue({
              severity: "error",
              code: "ASSET_HASH_READ_ERROR",
              targetId: id,
              message: `Could not read asset '${id}' at '${hashTargetPath}' for SHA-256 verification: ${err instanceof Error ? err.message : String(err)}`,
              suggestion: "Check file permissions and disk health",
            });
          }
        }

        // Non-WAV audio/av check
        if (kind === "audio" || kind === "av") {
          const pathForExt = uri ?? proxyUri ?? "";
          const ext = extname(pathForExt).toLowerCase();
          if (ext !== ".wav") {
            addIssue({
              severity: "info",
              code: "ASSET_NON_WAV_AUDIO",
              targetId: id,
              message: `Asset '${id}' (${kind}) is non-WAV (${ext || "no extension"}); a transient decoded WAV cache will be used during audio compilation`,
              suggestion:
                "Transcode to PCM WAV if you want zero-transcode audio rendering without transient caching",
            });
          }
        }
      } else {
        const blob = file.getBlob(blobSha);
        if (!blob) {
          addIssue({
            severity: "error",
            code: "ASSET_BLOB_MISSING",
            targetId: id,
            message: `Embedded asset '${id}' (${kind}) references missing blob '${blobSha}'`,
            suggestion: `Re-embed asset '${id}' or restore from a backup/dump`,
          });
        } else if (kind === "audio" || kind === "av") {
          // Embedded audio/av asset non-WAV check
          const isWavMime = WAV_MIMES.has(blob.mime.toLowerCase().split(";")[0].trim());
          const isWavBytes = isRiffWav(blob.data);
          if (!isWavMime && !isWavBytes) {
            addIssue({
              severity: "info",
              code: "ASSET_NON_WAV_AUDIO",
              targetId: id,
              message: `Embedded asset '${id}' (${kind}, ${blob.mime}) is non-WAV; a transient decoded WAV cache will be used during audio compilation`,
              suggestion:
                "Store audio as PCM WAV if you want zero-transcode audio rendering without transient caching",
            });
          }
        }
      }
    }

    const hashSummary = opts.verifyHashes ? `, ${hashesVerified} hash(es) verified` : "";
    return `Checked ${assetRows.length} asset(s) (${externalChecked} external${hashSummary})`;
  });

  // 4. Reproducibility locks
  runCheck("locks", "Reproducibility Locks", (addIssue) => {
    if (!resolvedPlan) {
      addIssue({
        severity: "info",
        code: "LOCKS_SKIPPED",
        message: "Skipped lock verification because timeline resolution failed",
        suggestion: "Fix timeline resolution errors first, then re-run 'cutfile doctor'",
      });
      return "Skipped (resolution failed)";
    }

    const lockReport = verifyLocks(file, resolvedPlan, effectiveBaseDir);

    for (const item of lockReport.corrupt) {
      addIssue({
        severity: "error",
        code: "LOCK_CORRUPT",
        targetId: item.node_id,
        message: `Lock for ${item.kind} node '${item.node_id}' is corrupt: ${item.reason ?? "integrity check failed"}`,
        suggestion: `Clear and re-lock node '${item.node_id}' (e.g. 'cutfile lock clear' then re-render and lock)`,
      });
    }

    for (const item of lockReport.stale) {
      addIssue({
        severity: "warning",
        code: "LOCK_STALE",
        targetId: item.node_id,
        message: `Lock for ${item.kind} node '${item.node_id}' is stale: ${item.reason ?? "node inputs changed"}`,
        suggestion: `Re-render and update the lock for node '${item.node_id}' to match current inputs`,
      });
    }

    for (const item of lockReport.missing) {
      addIssue({
        severity: "warning",
        code: "LOCK_MISSING",
        targetId: item.node_id,
        message: `Unlocked ${item.kind} node '${item.node_id}' has no reproducibility lock`,
        suggestion: `Lock node '${item.node_id}' output so renders are deterministic and reproducible`,
      });
    }

    return `${lockReport.counts.valid} valid, ${lockReport.counts.stale} stale, ${lockReport.counts.missing} missing, ${lockReport.counts.corrupt} corrupt`;
  });

  // 5. HTML/Canvas `code` asset contract audit
  runCheck("code_contract", "HTML/Canvas Code Contract", (addIssue) => {
    if (!hasTable(file, "assets")) {
      return "No code assets";
    }

    const codeAssets = file.db
      .prepare(
        `SELECT id, engine, blob_sha256 FROM assets WHERE kind = 'code' AND blob_sha256 IS NOT NULL ORDER BY id ASC`
      )
      .all() as Array<{ id: string; engine: string | null; blob_sha256: string }>;

    let auditedCount = 0;

    for (const asset of codeAssets) {
      const id = String(asset.id);
      const blob = file.getBlob(String(asset.blob_sha256));
      if (!blob) continue;

      const html = Buffer.from(blob.data).toString("utf8");
      if (!isHtmlCodeAsset(asset.engine ?? null, blob.mime, html)) {
        continue;
      }

      auditedCount++;

      if (!RENDER_FRAME_PATTERN.test(html)) {
        addIssue({
          severity: "warning",
          code: "CODE_MISSING_RENDER_FRAME",
          targetId: id,
          message: `HTML code asset '${id}' does not define 'renderFrame'`,
          suggestion: `Define 'window.renderFrame = function(t, duration, params) { ... }' in '${id}' for deterministic frame stepping`,
        });
      }

      if (!TRANSPARENT_BG_PATTERN.test(html)) {
        addIssue({
          severity: "warning",
          code: "CODE_MISSING_TRANSPARENT_BG",
          targetId: id,
          message: `HTML code asset '${id}' is missing 'background: transparent' or 'background-color: transparent'`,
          suggestion: `Add 'html, body { background: transparent; }' to '${id}' so alpha compositing works cleanly`,
        });
      }

      const externalUrls = detectExternalNetworkUrls(html);
      if (externalUrls.length > 0) {
        addIssue({
          severity: "warning",
          code: "CODE_EXTERNAL_NETWORK_URL",
          targetId: id,
          message: `HTML code asset '${id}' references external network URL(s): ${externalUrls.join(", ")} (violates offline deterministic sandbox)`,
          suggestion: `Inline or embed external scripts, stylesheets, fonts, and media as '.cut' blobs for deterministic offline rendering`,
        });
      }
    }

    return `Audited ${auditedCount} HTML/Canvas code asset(s)`;
  });

  // 6. Overlay event anchor hygiene
  runCheck("overlay_anchors", "Overlay Anchor Hygiene", (addIssue) => {
    if (!hasTable(file, "overlays")) {
      return "No overlays";
    }

    const eventOverlays = file.db
      .prepare(
        `
        SELECT id, start_ref_node_id, start_event_id, start_fallback_num, start_fallback_den
        FROM overlays
        WHERE start_event_id IS NOT NULL
        ORDER BY id ASC
      `
      )
      .all() as unknown as OverlayAnchorRow[];

    let missingFallback = 0;
    for (const row of eventOverlays) {
      if (row.start_fallback_num === null || row.start_fallback_den === null) {
        missingFallback++;
        const id = String(row.id);
        addIssue({
          severity: "warning",
          code: "OVERLAY_MISSING_FALLBACK",
          targetId: id,
          message: `Overlay '${id}' anchors to event '${row.start_event_id}' on node '${row.start_ref_node_id}' without a 'start_fallback_offset'`,
          suggestion: `Add 'start_fallback_offset' to overlay '${id}' so future trims degrade gracefully`,
        });
      }
    }

    return `Checked ${eventOverlays.length} event-anchored overlay(s); ${missingFallback} missing fallback`;
  });

  // 7. Orphaned blobs
  let orphanedBlobs = 0;
  let orphanedBytes = 0;
  runCheck("orphaned_blobs", "Blob Storage Hygiene", (addIssue) => {
    const orphans = findOrphanedBlobs(file, true);
    orphanedBlobs = orphans.length;
    orphanedBytes = orphans.reduce((sum, b) => sum + b.byte_length, 0);

    if (orphanedBlobs > 0) {
      addIssue({
        severity: "info",
        code: "ORPHANED_BLOBS",
        message: `Found ${orphanedBlobs} orphaned blob(s) occupying ${formatBytes(orphanedBytes)} (${orphanedBytes} bytes)`,
        suggestion: "Run 'cutfile gc' to reclaim unused blob storage",
      });
      return `${orphanedBlobs} orphaned blob(s) (${formatBytes(orphanedBytes)} reclaimable)`;
    }

    return "0 orphaned blobs";
  });

  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const issue of issues) {
    if (issue.severity === "error") errors++;
    else if (issue.severity === "warning") warnings++;
    else info++;
  }
  const checksPassed = checks.filter((c) => c.status === "pass").length;

  return {
    ok: errors === 0,
    filePath: file.path,
    filmId,
    summary: {
      errors,
      warnings,
      info,
      checksPassed,
    },
    checks,
    issues,
    stats: {
      orphanedBlobs,
      orphanedBytes,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. formatDoctorReport
// ---------------------------------------------------------------------------

/**
 * Format a `DoctorReport` as crisp, deterministic human- and LLM-readable text.
 */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  const statusLabel = report.ok
    ? report.summary.warnings > 0
      ? "OK (with warnings)"
      : "HEALTHY"
    : "UNHEALTHY";

  lines.push(`Cutfile Doctor Report — ${statusLabel}`);
  lines.push(
    `File: ${report.filePath}${report.filmId ? `  |  Film: ${report.filmId}` : ""}`
  );
  lines.push(
    `Summary: ${report.summary.checksPassed}/${report.checks.length} checks passed | ${report.summary.errors} error(s), ${report.summary.warnings} warning(s), ${report.summary.info} info`
  );

  lines.push("");
  lines.push("Checks:");
  for (const check of report.checks) {
    const tag =
      check.status === "pass" ? "PASS" : check.status === "warn" ? "WARN" : "FAIL";
    lines.push(`  [${tag}] ${check.name} — ${check.summary}`);
  }

  if (report.issues.length > 0) {
    const severityOrder: Record<DoctorSeverity, number> = {
      error: 0,
      warning: 1,
      info: 2,
    };
    const sorted = [...report.issues].sort(
      (a, b) => severityOrder[a.severity] - severityOrder[b.severity]
    );

    lines.push("");
    lines.push("Issues:");
    for (const issue of sorted) {
      const sevTag = issue.severity.toUpperCase();
      const targetPart = issue.targetId ? ` (target: ${issue.targetId})` : "";
      lines.push(`  [${sevTag}] ${issue.code}${targetPart}`);
      lines.push(`    ${issue.message}`);
      if (issue.suggestion) {
        lines.push(`    Suggestion: ${issue.suggestion}`);
      }
    }
  } else {
    lines.push("");
    lines.push("No issues found.");
  }

  if (report.stats.orphanedBlobs > 0) {
    lines.push("");
    lines.push(
      `Reclaimable Storage: ${report.stats.orphanedBlobs} orphaned blob(s), ${formatBytes(report.stats.orphanedBytes)} (${report.stats.orphanedBytes} bytes)`
    );
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 3. gcCutfile
// ---------------------------------------------------------------------------

/**
 * Garbage-collect old revisions and unreferenced content-addressed blobs from a `.cut` file,
 * optionally compacting the SQLite database with `VACUUM`.
 * Powers `cutfile gc`.
 */
export function gcCutfile(file: Cutfile, opts: GcOptions = {}): GcReport {
  const dryRun = opts.dryRun === true;
  const includeRevisionBlobs = opts.includeRevisionBlobs !== false;
  const shouldVacuum = opts.vacuum !== false;
  const fileBytesBefore = getFileBytes(file.path);

  let removedRevisions = 0;
  let retainedRevisions: RevisionRow[] | undefined;

  // 1. Optional revision pruning
  if (
    opts.keepRevisions !== undefined &&
    Number.isFinite(opts.keepRevisions) &&
    opts.keepRevisions >= 0 &&
    hasTable(file, "revisions")
  ) {
    const keep = Math.floor(opts.keepRevisions);
    const allRevs = file.db
      .prepare(
        `SELECT id, parent_id, snapshot_json, json_type(meta, '$.comment') IS NOT NULL AS is_comment
         FROM revisions ORDER BY rowid DESC`
      )
      .all() as unknown as (RevisionRow & { is_comment: number })[];

    // Comments are feedback, not old versions, so pruning always keeps them.
    const versions = allRevs.filter((r) => !r.is_comment);
    const prunedRevisions = versions.slice(keep);
    retainedRevisions = [...versions.slice(0, keep), ...allRevs.filter((r) => r.is_comment)];
    removedRevisions = prunedRevisions.length;

    if (!dryRun && prunedRevisions.length > 0) {
      const prunedIds = new Set(prunedRevisions.map((r) => String(r.id)));
      file.db.exec("BEGIN IMMEDIATE;");
      try {
        const clearParentStmt = file.db.prepare(
          `UPDATE revisions SET parent_id = NULL WHERE id = ?`
        );
        for (const rev of retainedRevisions) {
          if (rev.parent_id !== null && prunedIds.has(String(rev.parent_id))) {
            clearParentStmt.run(String(rev.id));
          }
        }

        const deleteRevStmt = file.db.prepare(`DELETE FROM revisions WHERE id = ?`);
        for (const rev of prunedRevisions) {
          deleteRevStmt.run(String(rev.id));
        }

        // Keep persisted head revision pointer in film.meta valid if head was pruned
        if (hasTable(file, "film")) {
          const filmRow = file.db.prepare(`SELECT id, meta FROM film LIMIT 1`).get() as
            | { id: string; meta?: string }
            | undefined;
          if (filmRow) {
            let filmMeta: MetaObject = {};
            try {
              filmMeta = filmRow.meta ? (JSON.parse(filmRow.meta) as MetaObject) : {};
            } catch {
              filmMeta = {};
            }
            const curHead = filmMeta[HEAD_REVISION_META_KEY];
            if (typeof curHead === "string" && prunedIds.has(curHead)) {
              if (retainedRevisions.length > 0) {
                filmMeta[HEAD_REVISION_META_KEY] = String(retainedRevisions[0].id);
              } else {
                delete filmMeta[HEAD_REVISION_META_KEY];
              }
              file.db
                .prepare(`UPDATE film SET meta = ? WHERE id = ?`)
                .run(JSON.stringify(filmMeta), String(filmRow.id));
            }
          }
        }

        file.db.exec("COMMIT;");
      } catch (err) {
        file.db.exec("ROLLBACK;");
        throw err;
      }
    }
  }

  // 2. Find & delete unreferenced blobs
  const orphaned = findOrphanedBlobs(file, includeRevisionBlobs, retainedRevisions);
  const removedBlobs = orphaned.length;
  const reclaimedBlobBytes = orphaned.reduce((sum, b) => sum + b.byte_length, 0);

  if (!dryRun && orphaned.length > 0) {
    file.db.exec("BEGIN IMMEDIATE;");
    try {
      const deleteBlobStmt = file.db.prepare(`DELETE FROM blobs WHERE sha256 = ?`);
      for (const blob of orphaned) {
        deleteBlobStmt.run(blob.sha256);
      }
      file.db.exec("COMMIT;");
    } catch (err) {
      file.db.exec("ROLLBACK;");
      throw err;
    }
  }

  // 3. Compact SQLite file with VACUUM when rows were actually removed
  if (shouldVacuum && !dryRun && (removedBlobs > 0 || removedRevisions > 0)) {
    file.db.exec("VACUUM;");
  }

  const fileBytesAfter = getFileBytes(file.path);

  return {
    dryRun,
    removedBlobs,
    reclaimedBlobBytes,
    removedRevisions,
    fileBytesBefore,
    fileBytesAfter,
  };
}
