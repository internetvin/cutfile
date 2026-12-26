#!/usr/bin/env node
/**
 * Cutfile MCP Stdio Server — Comprehensive End-to-End Automated Test Suite.
 *
 * Spawns `ts/mcp.ts` over real stdin/stdout pipes and verifies:
 *   - JSON-RPC 2.0 protocol lifecycle (`initialize`, `notifications/initialized`, `ping`)
 *   - Both NDJSON and Content-Length (LSP) framing auto-detection & matching replies
 *   - Pure stdout invariant (zero non-JSON-RPC log bytes ever written to stdout)
 *   - Resources (`cutfile://spec`, `cutfile://schema`, `cutfile://agents-guide`)
 *   - Prompts (`address_director_notes`, `edit_film_workflow`)
 *   - Full 20-tool inventory & end-to-end filmmaking workflow
 *   - Graceful MCP `isError: true` error handling without server crash
 *
 * Run:
 *   node --no-warnings tests/mcp.test.ts
 */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateIdentityCube } from "../ts/lut.ts";
import { addCodeOverlay } from "../ts/author.ts";
import { findChromiumBinary } from "../ts/render-chromium.ts";
import { Cutfile } from "../ts/store.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = pathResolve(__dirname, "..");
const MCP_SERVER_PATH = join(REPO_ROOT, "ts", "mcp.ts");

// ---------------------------------------------------------------------------
// Minimal Stdio MCP Test Client (NDJSON + Content-Length LSP modes)
// ---------------------------------------------------------------------------

interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: RpcError;
}

interface ToolCallResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

class McpTestClient {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly mode: "ndjson" | "lsp";
  private readonly pending = new Map<number, { resolve: (r: RpcResponse) => void; reject: (e: Error) => void }>();
  private readonly unexpectedResponses: RpcResponse[] = [];
  private readonly rawStdoutChunks: Buffer[] = [];
  private readonly stderrChunks: string[] = [];
  private stdoutBuf: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private parseFailure: Error | null = null;
  private closed = false;

  constructor(mode: "ndjson" | "lsp" = "ndjson") {
    this.mode = mode;
    this.proc = spawn(process.execPath, ["--no-warnings", MCP_SERVER_PATH], {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrChunks.push(chunk.toString("utf8"));
    });

    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.rawStdoutChunks.push(chunk);
      this.stdoutBuf = this.stdoutBuf.length === 0 ? chunk : Buffer.concat([this.stdoutBuf, chunk]);
      try {
        this.drainStdout();
      } catch (err) {
        this.parseFailure = err instanceof Error ? err : new Error(String(err));
        for (const waiter of this.pending.values()) {
          waiter.reject(this.parseFailure);
        }
        this.pending.clear();
      }
    });

    this.proc.on("exit", (code, signal) => {
      this.closed = true;
      if (this.pending.size > 0) {
        const err = new Error(
          `MCP server exited unexpectedly (code=${code}, signal=${signal}). stderr:\n${this.stderrChunks.join("")}`
        );
        for (const waiter of this.pending.values()) {
          waiter.reject(err);
        }
        this.pending.clear();
      }
    });
  }

  private drainStdout(): void {
    if (this.mode === "ndjson") {
      while (true) {
        const nlIdx = this.stdoutBuf.indexOf(0x0a);
        if (nlIdx === -1) break;
        const line = this.stdoutBuf.subarray(0, nlIdx).toString("utf8");
        this.stdoutBuf = this.stdoutBuf.subarray(nlIdx + 1);
        if (line.length === 0) {
          throw new Error("Received unexpected blank line on stdout in NDJSON mode");
        }
        let msg: RpcResponse;
        try {
          msg = JSON.parse(line) as RpcResponse;
        } catch (err) {
          throw new Error(`Invalid JSON frame on stdout: ${JSON.stringify(line)} (${String(err)})`);
        }
        this.deliver(msg);
      }
      return;
    }

    // LSP Content-Length framing verification
    while (this.stdoutBuf.length > 0) {
      const sepIdx = this.stdoutBuf.indexOf("\r\n\r\n");
      if (sepIdx === -1) break;
      const header = this.stdoutBuf.subarray(0, sepIdx).toString("ascii");
      const match = /^Content-Length:\s*(\d+)$/i.exec(header.trim());
      if (!match) {
        throw new Error(`Invalid LSP header on stdout: ${JSON.stringify(header)}`);
      }
      const len = Number.parseInt(match[1], 10);
      const bodyStart = sepIdx + 4;
      if (this.stdoutBuf.length < bodyStart + len) break;
      const body = this.stdoutBuf.subarray(bodyStart, bodyStart + len).toString("utf8");
      this.stdoutBuf = this.stdoutBuf.subarray(bodyStart + len);
      const msg = JSON.parse(body) as RpcResponse;
      this.deliver(msg);
    }
  }

  private deliver(msg: RpcResponse): void {
    assert.equal(msg.jsonrpc, "2.0", "Every stdout frame must be JSON-RPC 2.0");
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const waiter = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      waiter.resolve(msg);
    } else {
      this.unexpectedResponses.push(msg);
    }
  }

  private writeFrame(payload: string): void {
    if (this.mode === "lsp") {
      const bytes = Buffer.byteLength(payload, "utf8");
      this.proc.stdin.write(`Content-Length: ${bytes}\r\n\r\n${payload}`);
    } else {
      this.proc.stdin.write(`${payload}\n`);
    }
  }

  writeRaw(raw: string | Buffer): void {
    this.proc.stdin.write(raw);
  }

  sendNotification(method: string, params?: unknown): void {
    const req: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) req.params = params;
    this.writeFrame(JSON.stringify(req));
  }

  request(method: string, params?: unknown): Promise<RpcResponse> {
    if (this.parseFailure) {
      return Promise.reject(this.parseFailure);
    }
    const id = this.nextId++;
    const req: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) req.params = params;

    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Timeout waiting for MCP response to '${method}' (id=${id})`));
        }
      }, 60_000); // Starting Chrome for the first time on a CI machine can take over 15 seconds

      this.pending.set(id, {
        resolve: (resp) => {
          clearTimeout(timer);
          resolve(resp);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.writeFrame(JSON.stringify(req));
    });
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolCallResult> {
    const resp = await this.request("tools/call", { name, arguments: args });
    assert.equal(resp.error, undefined, `tools/call '${name}' returned unexpected RPC error: ${JSON.stringify(resp.error)}`);
    const result = resp.result as ToolCallResult;
    assert.ok(result && Array.isArray(result.content) && result.content.length > 0, `Tool '${name}' must return content[]`);
    assert.equal(result.content[0].type, "text");
    return result;
  }

  async callToolJson<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await this.callTool(name, args);
    assert.notEqual(res.isError, true, `Tool '${name}' failed unexpectedly: ${res.content[0].text}`);
    return JSON.parse(res.content[0].text) as T;
  }

  async callToolText(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const res = await this.callTool(name, args);
    assert.notEqual(res.isError, true, `Tool '${name}' failed unexpectedly: ${res.content[0].text}`);
    return res.content[0].text;
  }

  takeUnexpectedResponses(): RpcResponse[] {
    return this.unexpectedResponses.splice(0, this.unexpectedResponses.length);
  }

  assertCleanStdout(): void {
    assert.equal(this.parseFailure, null, `Stdout framing error: ${this.parseFailure?.message}`);
    assert.equal(
      this.stdoutBuf.length,
      0,
      `Leftover unparsed bytes on stdout: ${JSON.stringify(this.stdoutBuf.toString("utf8"))}`
    );
    const full = Buffer.concat(this.rawStdoutChunks).toString("utf8");
    assert.ok(full.length > 0, "Expected non-empty stdout frames");
  }

  async close(): Promise<number | null> {
    if (this.closed) return this.proc.exitCode;
    return await new Promise<number | null>((resolve) => {
      this.proc.once("exit", (code) => resolve(code));
      this.proc.stdin.end();
    });
  }
}

// ---------------------------------------------------------------------------
// Test Runner Harness
// ---------------------------------------------------------------------------

interface TestCase {
  name: string;
  fn: () => Promise<void>;
}

const tests: TestCase[] = [];
function test(name: string, fn: () => Promise<void>): void {
  tests.push({ name, fn });
}

function hasFfmpegAndFfprobe(): boolean {
  const f = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  const p = spawnSync("ffprobe", ["-version"], { stdio: "ignore" });
  return f.status === 0 && p.status === 0;
}

const EXPECTED_TOOLS = [
  "cutfile_create",
  "cutfile_tree",
  "cutfile_info",
  "cutfile_resolve",
  "cutfile_diff",
  "cutfile_edit",
  "cutfile_notes_list",
  "cutfile_notes_set",
  "cutfile_events_import",
  "cutfile_events_search",
  "cutfile_doctor",
  "cutfile_gc",
  "cutfile_audio",
  "cutfile_render",
  "cutfile_export",
  "cutfile_revisions",
  "cutfile_lut_embed",
  "cutfile_font_embed",
  "cutfile_pack",
  "cutfile_relink",
] as const;

// ---------------------------------------------------------------------------
// Test 1: Full NDJSON Lifecycle, Resources, Prompts, and End-to-End Workflow
// ---------------------------------------------------------------------------

test("NDJSON MCP lifecycle, resources, prompts, and complete end-to-end Cutfile workflow", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "cutfile-mcp-test-"));
  const client = new McpTestClient("ndjson");

  try {
    // 1. initialize
    const initResp = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "cutfile-test-harness", version: "1.0.0" },
    });
    assert.equal(initResp.error, undefined);
    const initResult = initResp.result as {
      protocolVersion: string;
      capabilities: { tools?: unknown; resources?: unknown; prompts?: unknown };
      serverInfo: { name: string; version: string };
    };
    assert.equal(initResult.protocolVersion, "2025-03-26");
    assert.ok(initResult.capabilities.tools !== undefined);
    assert.ok(initResult.capabilities.resources !== undefined);
    assert.ok(initResult.capabilities.prompts !== undefined);
    assert.equal(initResult.serverInfo.name, "cutfile");
    assert.ok(initResult.serverInfo.version.length > 0);

    // 2. notifications/initialized -> must NOT produce a response
    client.sendNotification("notifications/initialized");

    // 3. ping -> {}
    const pingResp = await client.request("ping");
    assert.equal(pingResp.error, undefined);
    assert.deepEqual(pingResp.result, {});
    assert.equal(client.takeUnexpectedResponses().length, 0, "Notification must not emit any response");

    // 4. tools/list -> all 20 Cutfile tools with schemas & parameter descriptions
    const toolsResp = await client.request("tools/list");
    assert.equal(toolsResp.error, undefined);
    const toolsList = (toolsResp.result as {
      tools: Array<{
        name: string;
        description: string;
        inputSchema: { type: string; properties: Record<string, { description?: string }> };
      }>;
    }).tools;
    const toolNames = new Set(toolsList.map((t) => t.name));
    assert.equal(toolsList.length, EXPECTED_TOOLS.length, `Expected ${EXPECTED_TOOLS.length} tools`);
    for (const expected of EXPECTED_TOOLS) {
      assert.ok(toolNames.has(expected), `Missing tool '${expected}' in tools/list`);
    }
    for (const tool of toolsList) {
      assert.ok(tool.description.length > 10, `Tool '${tool.name}' needs a clear description`);
      assert.equal(tool.inputSchema.type, "object");
      for (const [paramName, paramSchema] of Object.entries(tool.inputSchema.properties)) {
        assert.ok(
          typeof paramSchema.description === "string" && paramSchema.description.length > 0,
          `Tool '${tool.name}' parameter '${paramName}' is missing a description`
        );
      }
    }

    // 5. resources/list & resources/read
    const resListResp = await client.request("resources/list");
    assert.equal(resListResp.error, undefined);
    const resources = (resListResp.result as { resources: Array<{ uri: string; mimeType: string }> }).resources;
    const resUris = resources.map((r) => r.uri).sort();
    assert.deepEqual(resUris, ["cutfile://agents-guide", "cutfile://schema", "cutfile://spec"]);

    for (const uri of resUris) {
      const readResp = await client.request("resources/read", { uri });
      assert.equal(readResp.error, undefined, `resources/read failed for ${uri}`);
      const contents = (readResp.result as { contents: Array<{ uri: string; mimeType: string; text: string }> })
        .contents;
      assert.equal(contents.length, 1);
      assert.equal(contents[0].uri, uri);
      assert.ok(contents[0].text.length > 200, `Resource ${uri} content unexpectedly short`);
    }
    const schemaRead = await client.request("resources/read", { uri: "cutfile://schema" });
    const schemaText = (schemaRead.result as { contents: Array<{ text: string }> }).contents[0].text;
    assert.ok(schemaText.includes("CREATE TABLE"), "cutfile://schema should contain SQL schema");

    // 6. prompts/list & prompts/get
    const promptsListResp = await client.request("prompts/list");
    assert.equal(promptsListResp.error, undefined);
    const prompts = (promptsListResp.result as { prompts: Array<{ name: string }> }).prompts;
    assert.deepEqual(prompts.map((p) => p.name).sort(), ["address_director_notes", "edit_film_workflow"]);

    const filmPath = join(workDir, "demo.cut");
    const p1Resp = await client.request("prompts/get", {
      name: "address_director_notes",
      arguments: { path: filmPath, focus: "KILL" },
    });
    assert.equal(p1Resp.error, undefined);
    const p1 = p1Resp.result as { messages: Array<{ role: string; content: { type: string; text: string } }> };
    assert.equal(p1.messages[0].role, "user");
    assert.ok(p1.messages[0].content.text.includes(filmPath));
    assert.ok(p1.messages[0].content.text.includes("KILL"));

    const p2Resp = await client.request("prompts/get", {
      name: "edit_film_workflow",
      arguments: { path: filmPath, goal: "Tighten the opening hook" },
    });
    assert.equal(p2Resp.error, undefined);
    const p2 = p2Resp.result as { messages: Array<{ content: { text: string } }> };
    assert.ok(p2.messages[0].content.text.includes("Tighten the opening hook"));

    // 7. cutfile_create
    const created = await client.callToolJson<{
      path: string;
      film: { id: string; width: number; height: number; root_node_id: string };
      revision: { id: string; message: string };
    }>("cutfile_create", {
      path: filmPath,
      id: "mcp_demo",
      title: "MCP Demo Cut",
      argument: "Prove full MCP workflow over stdio.",
      width: 1920,
      height: 1080,
      fps: [24, 1],
      commitMessage: "Initial empty film",
    });
    assert.equal(created.film.id, "mcp_demo");
    assert.equal(created.film.width, 1920);
    assert.ok(created.revision.id.startsWith("rev_"));
    assert.ok(existsSync(filmPath));

    // 8. cutfile_edit: add synthetic asset, beats, switch + competing option + commit
    // Create a small real dummy file for asset URI so doctor media check passes cleanly
    const dummyMediaPath = join(workDir, "interview_a.mp4");
    writeFileSync(dummyMediaPath, Buffer.from("fake-mp4-header-for-metadata-test"));

    const editRes = await client.callToolJson<{
      applied: number;
      revision?: { id: string; message: string };
    }>("cutfile_edit", {
      path: filmPath,
      patch: {
        description: "Add opening card, switch with competing options, and interview beat",
        ops: [
          {
            op: "add_asset",
            id: "CAM_A",
            kind: "video",
            uri: dummyMediaPath,
            width: 1920,
            height: 1080,
            fps: [24, 1],
            duration: [12, 1],
          },
          {
            op: "add_beat",
            nodeId: "b01_open",
            card: { text: "Opening Hook (Full)", bg: "#101820", roomTone: true },
            duration: [4, 1],
            meta: { act: "act1", role: "HOOK" },
          },
          {
            op: "add_switch",
            switchId: "sw_hook",
            wrapNodeId: "b01_open",
            wrapOptionKey: "full",
            label: "Hook Pacing",
          },
          {
            op: "add_option",
            switchId: "sw_hook",
            optionKey: "tight",
            nodeId: "b01_open_tight",
            card: { text: "Opening Hook (Tight)", bg: "#182430", roomTone: true },
            duration: [2, 1],
          },
          {
            op: "add_beat",
            nodeId: "b02_interview",
            assetId: "CAM_A",
            in: [0, 1],
            out: [6, 1],
            meta: { act: "act2", role: "BODY" },
          },
        ],
      },
      commitMessage: "Add hook switch and interview beat",
      author: "mcp-test",
    });
    assert.equal(editRes.applied, 5);
    assert.ok(editRes.revision?.id.startsWith("rev_"));

    // 9. cutfile_info
    const info = await client.callToolJson<{
      film_id: string;
      resolved_duration_seconds: number;
      counts: { assets: number; switches: number; switch_options: number; revisions: number };
    }>("cutfile_info", { path: filmPath });
    assert.equal(info.film_id, "mcp_demo");
    assert.equal(info.resolved_duration_seconds, 10);
    assert.equal(info.counts.assets, 1);
    assert.equal(info.counts.switches, 1);
    assert.equal(info.counts.switch_options, 2);
    assert.equal(info.counts.revisions, 2);

    // 10. cutfile_notes_set & cutfile_notes_list
    const setNote1 = await client.callToolJson<{ nodeId: string; cleared: boolean; human_signal: { tag: string; note: string } }>(
      "cutfile_notes_set",
      {
        path: filmPath,
        nodeId: "b01_open",
        tag: "ALT",
        note: "Try the tighter 2-second hook",
      }
    );
    assert.equal(setNote1.cleared, false);
    assert.equal(setNote1.human_signal.tag, "ALT");

    await client.callToolJson("cutfile_notes_set", {
      path: filmPath,
      nodeId: "b02_interview",
      tag: "FIRE",
      note: "Great delivery — lock this beat!",
    });

    const notesList = await client.callToolJson<{
      count: number;
      notes: Array<{ nodeId: string; tag: string; note: string }>;
    }>("cutfile_notes_list", { path: filmPath });
    assert.equal(notesList.count, 2);
    const byId = new Map(notesList.notes.map((n) => [n.nodeId, n]));
    assert.equal(byId.get("b01_open")?.tag, "ALT");
    assert.equal(byId.get("b02_interview")?.tag, "FIRE");

    // 11. cutfile_tree (default + override)
    const treeDefault = await client.callToolText("cutfile_tree", { path: filmPath });
    assert.ok(treeDefault.includes("CUTFILE FILM: MCP Demo Cut"));
    assert.ok(treeDefault.includes("sw_hook"));
    assert.ok(treeDefault.includes("10/1s"));
    assert.ok(treeDefault.includes("FIRE"));

    const treeTight = await client.callToolText("cutfile_tree", {
      path: filmPath,
      switches: { sw_hook: "tight" },
    });
    assert.ok(treeTight.includes("8/1s"));
    assert.ok(treeTight.includes("[override]"));

    // 12. cutfile_resolve
    const planDefault = await client.callToolJson<{ duration: { num: number; den: number }; segments: unknown[] }>(
      "cutfile_resolve",
      { path: filmPath }
    );
    assert.deepEqual(planDefault.duration, { num: 10, den: 1 });
    assert.equal(planDefault.segments.length, 2);

    const planTight = await client.callToolJson<{ duration: { num: number; den: number } }>("cutfile_resolve", {
      path: filmPath,
      switches: { sw_hook: "tight" },
    });
    assert.deepEqual(planTight.duration, { num: 8, den: 1 });

    // 13. cutfile_diff (text + json)
    const diffText = await client.callToolText("cutfile_diff", {
      path: filmPath,
      switches: { sw_hook: "tight" },
      format: "text",
    });
    assert.ok(diffText.includes("CUTFILE PLAN DIFF"));
    assert.ok(diffText.includes("sw_hook: full -> tight"));

    const diffJson = await client.callToolJson<{
      identical: boolean;
      duration: { delta: { num: number; den: number } };
      switches: Array<{ switch_id: string; from_option: string; to_option: string }>;
    }>("cutfile_diff", {
      path: filmPath,
      switches: { sw_hook: "tight" },
      format: "json",
    });
    assert.equal(diffJson.identical, false);
    assert.deepEqual(diffJson.duration.delta, { num: -2, den: 1 });
    assert.equal(diffJson.switches[0].switch_id, "sw_hook");

    // 14. cutfile_events_import (SRT + beats + Whisper) & cutfile_events_search
    const srtText = [
      "1",
      "00:00:00,500 --> 00:00:02,500",
      "Welcome to launch day everyone.",
      "",
      "2",
      "00:00:03,000 --> 00:00:05,500",
      "This single SQLite file is the entire film.",
      "",
    ].join("\n");

    const srtImp = await client.callToolJson<{ imported: number }>("cutfile_events_import", {
      path: filmPath,
      assetId: "CAM_A",
      mode: "srt",
      srtText,
    });
    assert.equal(srtImp.imported, 2);

    const beatsImp = await client.callToolJson<{ imported: number }>("cutfile_events_import", {
      path: filmPath,
      assetId: "CAM_A",
      mode: "beats",
      bpm: 120,
      durationSec: 4,
    });
    assert.equal(beatsImp.imported, 8);

    // Search phrase across imported SRT captions (auto-fallback from word -> caption when kind omitted)
    const capSearch = await client.callToolJson<{
      kind: string;
      count: number;
      matches: Array<{ startEventId: string; events: Array<{ label: string }> }>;
    }>("cutfile_events_search", {
      path: filmPath,
      assetId: "CAM_A",
      phrase: "launch day",
    });
    assert.equal(capSearch.kind, "caption");
    assert.equal(capSearch.count, 1);
    assert.equal(capSearch.matches[0].startEventId, "cap_00001");

    // List beat events filtered by kind
    const beatList = await client.callToolJson<{ total: number; returned: number; events: Array<{ kind: string }> }>(
      "cutfile_events_search",
      {
        path: filmPath,
        assetId: "CAM_A",
        kind: "beat",
        limit: 4,
      }
    );
    assert.equal(beatList.total, 8);
    assert.equal(beatList.returned, 4);
    assert.equal(beatList.events[0].kind, "beat");

    // Import Whisper word-level timestamps & search multi-word phrase across words
    const whisperImp = await client.callToolJson<{ imported: number }>("cutfile_events_import", {
      path: filmPath,
      assetId: "CAM_A",
      mode: "whisper",
      whisperJson: {
        words: [
          { word: "Cutfile", start: 0.5, end: 0.9 },
          { word: "ships", start: 0.9, end: 1.2 },
          { word: "today!", start: 1.2, end: 1.6 },
        ],
      },
    });
    assert.equal(whisperImp.imported, 3);

    const wordSearch = await client.callToolJson<{ kind: string; count: number; matches: Array<{ startEventId: string; endEventId: string }> }>(
      "cutfile_events_search",
      {
        path: filmPath,
        assetId: "CAM_A",
        phrase: "ships today",
        kind: "word",
      }
    );
    assert.equal(wordSearch.kind, "word");
    assert.equal(wordSearch.count, 1);
    assert.equal(wordSearch.matches[0].startEventId, "w_00002");
    assert.equal(wordSearch.matches[0].endEventId, "w_00003");

    // 15. cutfile_doctor (json + text)
    const doctorJson = await client.callToolJson<{ ok: boolean; summary: { errors: number } }>("cutfile_doctor", {
      path: filmPath,
      format: "json",
    });
    assert.equal(doctorJson.ok, true);
    assert.equal(doctorJson.summary.errors, 0);

    const doctorText = await client.callToolText("cutfile_doctor", { path: filmPath });
    assert.ok(doctorText.includes("Cutfile Doctor Report"));

    // 16. cutfile_export (OTIO direct, FCPXML direct, SRT direct & file)
    const otioRaw = await client.callToolText("cutfile_export", {
      path: filmPath,
      format: "otio",
    });
    const otio = JSON.parse(otioRaw) as { OTIO_SCHEMA: string; tracks: { children: unknown[] } };
    assert.equal(otio.OTIO_SCHEMA, "Timeline.1");
    assert.ok(otio.tracks.children.length >= 1);

    const fcpxmlRaw = await client.callToolText("cutfile_export", {
      path: filmPath,
      format: "fcpxml",
    });
    assert.ok(fcpxmlRaw.includes("<fcpxml"));

    const srtExportDirect = await client.callToolText("cutfile_export", {
      path: filmPath,
      format: "srt",
    });
    assert.ok(srtExportDirect.includes("Welcome to launch day everyone."));
    assert.ok(srtExportDirect.includes("00:00:04,500 --> 00:00:06,500"));

    const srtOutPath = join(workDir, "out.srt");
    const srtExportFile = await client.callToolJson<{ path: string; format: string; bytes: number }>("cutfile_export", {
      path: filmPath,
      format: "srt",
      outPath: srtOutPath,
    });
    assert.equal(srtExportFile.format, "srt");
    assert.ok(srtExportFile.bytes > 0);
    assert.equal(readFileSync(srtOutPath, "utf8"), srtExportDirect);

    // 17. cutfile_lut_embed & cutfile_font_embed
    const cubePath = join(workDir, "identity.cube");
    writeFileSync(cubePath, generateIdentityCube(5), "utf8");
    const lutRes = await client.callToolJson<{ id: string; size: number; blob_sha256: string }>("cutfile_lut_embed", {
      path: filmPath,
      assetId: "LUT_ID",
      cubePath,
      name: "Identity 5",
    });
    assert.equal(lutRes.id, "LUT_ID");
    assert.equal(lutRes.size, 5);
    assert.ok(lutRes.blob_sha256.length === 64);

    // Minimal valid TrueType header bytes (\x00\x01\x00\x00...)
    const fontPath = join(workDir, "DemoSans.ttf");
    writeFileSync(fontPath, Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x10]));
    const fontRes = await client.callToolJson<{ id: string; family: string; format: string; blob_sha256: string }>(
      "cutfile_font_embed",
      {
        path: filmPath,
        assetId: "FONT_DEMO",
        fontPath,
        family: "Demo Sans",
        weight: 700,
      }
    );
    assert.equal(fontRes.id, "FONT_DEMO");
    assert.equal(fontRes.family, "Demo Sans");
    assert.equal(fontRes.format, "ttf");

    // 18. cutfile_audio (compiles room-tone WAV radio edit purely in RAM, zero ffmpeg!)
    const wavOut = join(workDir, "audition.wav");
    const audioRes = await client.callToolJson<{
      outputPath: string;
      sampleRate: number;
      channels: number;
      durationSeconds: number;
      byteLength: number;
    }>("cutfile_audio", {
      path: filmPath,
      outPath: wavOut,
      switches: { sw_hook: "tight" },
    });
    assert.equal(audioRes.sampleRate, 48000);
    assert.equal(audioRes.channels, 2);
    assert.equal(audioRes.durationSeconds, 8);
    assert.ok(existsSync(wavOut));
    assert.ok(statSync(wavOut).size > 44);

    // 19. cutfile_relink (move dummy media to a new subfolder and relink it)
    const movedDir = join(workDir, "relocated");
    mkdirSync(movedDir, { recursive: true });
    const movedMediaPath = join(movedDir, "interview_a.mp4");
    writeFileSync(movedMediaPath, readFileSync(dummyMediaPath));
    rmSync(dummyMediaPath);

    const relinkDry = await client.callToolJson<{ relinked: Array<{ assetId: string }>; stillMissing: string[] }>(
      "cutfile_relink",
      {
        path: filmPath,
        searchDirs: [movedDir],
        dryRun: true,
      }
    );
    assert.equal(relinkDry.relinked.length, 1);
    assert.equal(relinkDry.relinked[0].assetId, "CAM_A");

    const relinkReal = await client.callToolJson<{ relinked: Array<{ assetId: string; newUri: string }> }>(
      "cutfile_relink",
      {
        path: filmPath,
        searchDirs: [movedDir],
      }
    );
    assert.equal(relinkReal.relinked.length, 1);
    assert.ok(relinkReal.relinked[0].newUri.includes("interview_a.mp4"));

    // 20. Clear a director note with tag: null
    const cleared = await client.callToolJson<{ cleared: boolean; human_signal: null }>("cutfile_notes_set", {
      path: filmPath,
      nodeId: "b01_open",
      tag: null,
    });
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.human_signal, null);

    const notesAfterClear = await client.callToolJson<{ count: number }>("cutfile_notes_list", { path: filmPath });
    assert.equal(notesAfterClear.count, 1);

    // 21. cutfile_revisions (commit, log, undo, checkout)
    const commitRes = await client.callToolJson<{ revision: { id: string; message: string } }>("cutfile_revisions", {
      path: filmPath,
      action: "commit",
      message: "After LUT, font, events, and note cleanup",
      author: "mcp-test",
    });
    const rev3Id = commitRes.revision.id;

    const logRes = await client.callToolJson<{
      headRevisionId: string;
      revisions: Array<{ id: string; message: string }>;
    }>("cutfile_revisions", {
      path: filmPath,
      action: "log",
      limit: 10,
    });
    assert.equal(logRes.headRevisionId, rev3Id);
    assert.equal(logRes.revisions.length, 3);

    const undoRes = await client.callToolJson<{ undone: boolean; revision: { id: string; message: string } }>(
      "cutfile_revisions",
      {
        path: filmPath,
        action: "undo",
      }
    );
    assert.equal(undoRes.undone, true);
    assert.equal(undoRes.revision.message, "Add hook switch and interview beat");

    // Checkout back to rev3Id
    const checkoutRes = await client.callToolJson<{ revision: { id: string } }>("cutfile_revisions", {
      path: filmPath,
      action: "checkout",
      revId: rev3Id,
    });
    assert.equal(checkoutRes.revision.id, rev3Id);

    // 22. cutfile_gc (insert an orphan blob directly, verify dryRun + real gc + keepRevisions)
    const cf = Cutfile.open(filmPath);
    try {
      cf.putBlob("orphan-blob-payload-to-reclaim", "text/plain");
    } finally {
      cf.close();
    }

    const gcDry = await client.callToolJson<{
      dryRun: boolean;
      removedBlobs: number;
      removedRevisions: number;
    }>("cutfile_gc", {
      path: filmPath,
      keepRevisions: 1,
      dryRun: true,
    });
    assert.equal(gcDry.dryRun, true);
    assert.equal(gcDry.removedBlobs, 1);
    assert.equal(gcDry.removedRevisions, 2);

    const gcReal = await client.callToolJson<{
      dryRun: boolean;
      removedBlobs: number;
      reclaimedBlobBytes: number;
      removedRevisions: number;
    }>("cutfile_gc", {
      path: filmPath,
      keepRevisions: 1,
      dryRun: false,
    });
    assert.equal(gcReal.dryRun, false);
    assert.equal(gcReal.removedBlobs, 1);
    assert.ok(gcReal.reclaimedBlobBytes > 0);
    assert.equal(gcReal.removedRevisions, 2);

    // 23. Error resilience: unknown tool, bad params, missing file, unknown method, invalid JSON
    const unknownTool = await client.callTool("cutfile_nonexistent_tool", {});
    assert.equal(unknownTool.isError, true);
    assert.ok(unknownTool.content[0].text.includes("Unknown tool"));

    const badParams = await client.callTool("cutfile_notes_set", {
      path: filmPath,
      nodeId: "b01_open",
      tag: "INVALID_TAG",
    });
    assert.equal(badParams.isError, true);

    const missingFile = await client.callTool("cutfile_tree", {
      path: join(workDir, "does-not-exist.cut"),
    });
    assert.equal(missingFile.isError, true);

    const badEditPatch = await client.callTool("cutfile_edit", {
      path: filmPath,
      patch: { ops: [{ op: "totally_fake_op" }] },
    });
    assert.equal(badEditPatch.isError, true);

    const unknownMethod = await client.request("cutfile/does_not_exist");
    assert.ok(unknownMethod.error);
    assert.equal(unknownMethod.error!.code, -32601);

    // Send malformed JSON line and verify server returns -32700 and stays alive
    client.writeRaw("not-valid-json\n");
    const stillAlive = await client.request("ping");
    assert.equal(stillAlive.error, undefined);
    assert.deepEqual(stillAlive.result, {});
    const parseErrs = client.takeUnexpectedResponses();
    assert.equal(parseErrs.length, 1);
    assert.equal(parseErrs[0].error?.code, -32700);

    client.assertCleanStdout();
    const exitCode = await client.close();
    assert.equal(exitCode, 0);
  } finally {
    await client.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 2: Content-Length (LSP) Framing with Multi-Byte UTF-8 & Chunked Reads
// ---------------------------------------------------------------------------

test("Content-Length (LSP) framing auto-detection, UTF-8 byte lengths, and chunked delivery", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "cutfile-mcp-lsp-"));
  const client = new McpTestClient("lsp");

  try {
    const initResp = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "lsp-client", version: "0.1" },
    });
    assert.equal(initResp.error, undefined);
    const initResult = initResp.result as { protocolVersion: string; serverInfo: { name: string } };
    assert.equal(initResult.protocolVersion, "2024-11-05");
    assert.equal(initResult.serverInfo.name, "cutfile");

    client.sendNotification("notifications/initialized");

    // Create a film with multi-byte UTF-8 characters (em-dash, emoji, Japanese) to prove byte-length framing
    const filmPath = join(workDir, "utf8.cut");
    const created = await client.callToolJson<{ film: { meta: { title: string } } }>("cutfile_create", {
      path: filmPath,
      title: "東京ナイト — Neon Cut 🎬",
    });
    assert.equal(created.film.meta.title, "東京ナイト — Neon Cut 🎬");

    const treeText = await client.callToolText("cutfile_tree", { path: filmPath });
    assert.ok(treeText.includes("東京ナイト — Neon Cut 🎬"));

    // Send a manually chunked Content-Length frame split mid-header and mid-body
    const chunkedReq = JSON.stringify({ jsonrpc: "2.0", id: 999, method: "ping" });
    const fullFrame = `Content-Length: ${Buffer.byteLength(chunkedReq, "utf8")}\r\n\r\n${chunkedReq}`;
    client.writeRaw(fullFrame.slice(0, 10));
    await new Promise((r) => setTimeout(r, 20));
    client.writeRaw(fullFrame.slice(10, 26));
    await new Promise((r) => setTimeout(r, 20));
    client.writeRaw(fullFrame.slice(26));

    // Wait for follow-up ping to ensure chunked message was processed ahead of it
    const afterChunk = await client.request("ping");
    assert.deepEqual(afterChunk.result, {});
    const extras = client.takeUnexpectedResponses();
    assert.equal(extras.length, 1);
    assert.equal(extras[0].id, 999);
    assert.deepEqual(extras[0].result, {});

    client.assertCleanStdout();
    const exitCode = await client.close();
    assert.equal(exitCode, 0);
  } finally {
    await client.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 3: Media-backed cutfile_create (ffprobe), cutfile_pack & cutfile_render
// ---------------------------------------------------------------------------

test("Media-backed cutfile_create (real ffprobe link), cutfile_pack, and cutfile_render", async () => {
  if (!hasFfmpegAndFfprobe()) {
    console.log("  [skip] ffmpeg/ffprobe not available in PATH");
    return;
  }

  const workDir = mkdtempSync(join(tmpdir(), "cutfile-mcp-media-"));
  const client = new McpTestClient("ndjson");

  try {
    await client.request("initialize", { protocolVersion: "2025-03-26" });
    client.sendNotification("notifications/initialized");

    // Generate a tiny real 1.5s test MP4 with tone audio
    const sampleMp4 = join(workDir, "sample_clip.mp4");
    const gen = spawnSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=0x1e293b:s=320x180:r=24:d=1.5",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=1.5",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        sampleMp4,
      ],
      { stdio: "pipe" }
    );
    assert.equal(gen.status, 0, `ffmpeg failed generating fixture: ${gen.stderr?.toString("utf8")}`);

    const filmPath = join(workDir, "from_video.cut");
    const created = await client.callToolJson<{
      assets: Array<{ id: string; kind: string; uri: string; duration_seconds: number }>;
      beats: Array<{ nodeId: string }>;
      resolved_duration_seconds: number;
    }>("cutfile_create", {
      path: filmPath,
      videoPaths: [sampleMp4],
      title: "Probed Video Film",
    });

    assert.equal(created.assets.length, 1);
    assert.equal(created.assets[0].kind, "av");
    assert.equal(created.assets[0].uri, sampleMp4);
    assert.ok(Math.abs(created.resolved_duration_seconds - 1.5) < 0.15);
    assert.equal(created.beats.length, 1);

    // Pack into offline self-contained .cut
    const packedPath = join(workDir, "packed.cut");
    const packRes = await client.callToolJson<{
      outputPath: string;
      packedAssets: Array<{ assetId: string }>;
      totalBlobBytes: number;
    }>("cutfile_pack", {
      path: filmPath,
      outPath: packedPath,
    });
    assert.equal(packRes.outputPath, packedPath);
    assert.equal(packRes.packedAssets.length, 1);
    assert.ok(packRes.totalBlobBytes > 0);
    assert.ok(existsSync(packedPath));

    // Render proxy MP4 via cutfile_render
    const renderPath = join(workDir, "rendered.mp4");
    const renderRes = await client.callToolJson<{
      outputPath: string;
      durationSeconds: number;
      warnings: string[];
    }>("cutfile_render", {
      path: filmPath,
      outPath: renderPath,
      profile: "proxy",
    });
    assert.equal(renderRes.outputPath, renderPath);
    assert.ok(existsSync(renderPath));
    assert.ok(statSync(renderPath).size > 1000);
    assert.deepEqual(renderRes.warnings, [], "A complete film must render without warnings");

    // Everything the renderer leaves out must be reported
    const cut = Cutfile.open(filmPath);
    const beatId = created.beats[0].nodeId;
    const anchor = { start_ref_node_id: beatId, duration: { num: 1, den: 2 } };
    cut.putOverlay({ id: "ov_3d", layer: 10, ...anchor, node: { id: "shot_3d", kind: "3d" } });
    cut.putAsset({ id: "gone", kind: "video", uri: join(workDir, "gone.mp4") });
    cut.putOverlay({ id: "ov_gone", layer: 11, ...anchor, node: { id: "broll_gone", kind: "media", asset_id: "gone" } });
    cut.putOverlay({
      id: "ov_op",
      layer: 12,
      ...anchor,
      node: { id: "custom_op", kind: "op", op_name: "com.example.film_burn" },
    });
    cut.close();
    const partial = await client.callToolJson<{ warnings: string[] }>("cutfile_render", {
      path: filmPath,
      outPath: join(workDir, "partial.mp4"),
      profile: "proxy",
    });
    for (const id of ["shot_3d", "broll_gone", "com.example.film_burn"]) {
      assert.equal(partial.warnings.filter((w) => w.includes(id)).length, 1, `Expected one warning naming ${id}`);
    }

    const commented = await client.callTool("cutfile_revisions", {
      path: filmPath,
      action: "comment",
      message: "Hold this a beat longer",
      at: 0.5,
    });
    assert.match(JSON.stringify(commented), /Hold this a beat longer/);
    assert.ok(!commented.isError);

    // Scenes are run, not pre-judged. A real failure names the scene, its start time and the original error.
    if (findChromiumBinary()) {
      const failing = Cutfile.open(filmPath);
      addCodeOverlay(failing, {
        overlayId: "ov_fail",
        html: '<script>window.renderFrame = () => { throw new Error("secure=" + isSecureContext); };</script>',
        nodeId: beatId,
        duration: 1,
      });
      failing.close();
      const failedPath = join(workDir, "failed.mp4");
      const failure = await client.callTool("cutfile_render", {
        path: filmPath,
        outPath: failedPath,
        profile: "proxy",
        codeRenderer: "chromium",
      });
      assert.equal(failure.isError, true);
      assert.match(JSON.stringify(failure), /ov_fail.*0\.000s.*secure=true/);
      assert.equal(existsSync(failedPath), false);
    }

    client.assertCleanStdout();
    const exitCode = await client.close();
    assert.equal(exitCode, 0);
  } finally {
    await client.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Execute Suite
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  let passed = 0;
  let failed = 0;

  for (const t of tests) {
    const t0 = performance.now();
    try {
      await t.fn();
      const ms = (performance.now() - t0).toFixed(1);
      console.log(`PASS  ${t.name} (${ms}ms)`);
      passed++;
    } catch (err) {
      failed++;
      console.error(`FAIL  ${t.name}`);
      console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    }
  }

  console.log(`\nCutfile MCP Test Suite: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

await main();
