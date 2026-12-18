import { spawn, type ChildProcess } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve as pathResolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";
import { RationalTime, type Rational } from "./rational.ts";

export interface ChromiumSessionOptions {
  /** Optional explicit Chrome / Chromium / Edge executable path (overrides auto-detection). */
  chromeBin?: string;
  /** Optional timeout (ms) for Chrome startup and individual CDP commands (default: 30000). */
  timeoutMs?: number;
  /** Force `--no-sandbox` on Linux (also auto-enabled when running as root or on sandbox launch failure). */
  noSandbox?: boolean;
}

export interface ChromiumRenderOptions {
  /** HTML document containing `window.renderFrame(t, duration, params)`. */
  html: string;
  /** Output directory where `frame_000000.png ...` will be written. */
  outDir: string;
  /** Target pixel width (e.g. 1280, 1920, 3840, 7680). */
  width: number;
  /** Target pixel height (e.g. 720, 1080, 2160, 4320). */
  height: number;
  /** Exact rational frame rate (e.g. [24000, 1001], [30, 1], RationalTime, or { num, den }). */
  fps: Rational | RationalTime | [number, number];
  /** Exact rational overlay duration (e.g. [5, 1], RationalTime, or { num, den }). */
  duration: Rational | RationalTime | [number, number];
  /** Deterministic params object passed as 3rd argument to `window.renderFrame(t, duration, params)`. */
  params?: Record<string, unknown>;
  /** Optional explicit frame count override; defaults to `Math.max(1, duration.toFrames(fps))`. */
  frameCount?: number;
  /** Optional `@font-face` CSS injected into `<head>` before document load. */
  fontFaceCss?: string;
  /** Optional explicit Chrome / Chromium / Edge executable path (overrides auto-detection). */
  chromeBin?: string;
  /** Optional timeout (ms) for Chrome startup and individual CDP commands (default: 30000). */
  timeoutMs?: number;
}

interface CdpResponseMessage {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface PendingRequest {
  method: string;
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type CdpEventListener = (params: Record<string, unknown>, sessionId?: string) => void;

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function searchPathForBinaries(names: string[], extraDirs: string[] = []): string | null {
  const pathDirs = (process.env.PATH ?? "")
    .split(delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  const dirs = [...new Set([...pathDirs, ...extraDirs])];

  for (const name of names) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Auto-detect a local Chrome, Chromium, or Microsoft Edge binary across macOS, Windows, and Linux.
 * Respects `process.env.CUTFILE_CHROME_BIN` when set.
 */
export function findChromiumBinary(): string | null {
  const envOverride = process.env.CUTFILE_CHROME_BIN?.trim();
  if (envOverride) {
    return isExecutableFile(envOverride) ? envOverride : null;
  }

  if (process.platform === "darwin") {
    const homeApps = join(homedir(), "Applications");
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      join(homeApps, "Google Chrome.app/Contents/MacOS/Google Chrome"),
      join(homeApps, "Chromium.app/Contents/MacOS/Chromium"),
      join(homeApps, "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
    ];
    for (const candidate of candidates) {
      if (isExecutableFile(candidate)) return candidate;
    }
    return null;
  }

  if (process.platform === "win32") {
    const roots = [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LocalAppData,
    ].filter((d): d is string => Boolean(d && d.trim()));

    const relPaths = [
      join("Google", "Chrome", "Application", "chrome.exe"),
      join("Chromium", "Application", "chrome.exe"),
      join("Microsoft", "Edge", "Application", "msedge.exe"),
    ];

    for (const rel of relPaths) {
      for (const root of roots) {
        const candidate = join(root, rel);
        if (isExecutableFile(candidate)) return candidate;
      }
    }
    return searchPathForBinaries(["chrome.exe", "msedge.exe"]);
  }

  // Linux and other POSIX systems
  return searchPathForBinaries(
    [
      "chromium",
      "chromium-browser",
      "google-chrome",
      "google-chrome-stable",
      "microsoft-edge",
      "microsoft-edge-stable",
    ],
    ["/usr/bin", "/usr/local/bin", "/snap/bin"]
  );
}

/**
 * Zero-dependency Chromium DevTools Protocol (CDP) client over Node's built-in WebSocket.
 */
export class CdpClient {
  private readonly ws: WebSocket;
  private readonly defaultTimeoutMs: number;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Map<string, Set<CdpEventListener>>();

  private constructor(ws: WebSocket, defaultTimeoutMs: number) {
    this.ws = ws;
    this.defaultTimeoutMs = defaultTimeoutMs;

    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let msg: CdpResponseMessage;
      try {
        msg = JSON.parse(raw) as CdpResponseMessage;
      } catch {
        return;
      }

      if (typeof msg.id === "number") {
        const req = this.pending.get(msg.id);
        if (!req) return;
        this.pending.delete(msg.id);
        clearTimeout(req.timer);

        if (msg.error) {
          req.reject(
            new Error(`CDP error (${req.method}) [${msg.error.code}]: ${msg.error.message}`)
          );
        } else {
          req.resolve(msg.result ?? {});
        }
        return;
      }

      if (typeof msg.method === "string") {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of [...set]) {
            fn(msg.params ?? {}, msg.sessionId);
          }
        }
      }
    });

    ws.addEventListener("close", () => {
      this.closed = true;
      this.rejectAllPending(new Error("CDP WebSocket connection closed"));
    });

    ws.addEventListener("error", () => {
      this.rejectAllPending(new Error("CDP WebSocket transport error"));
    });
  }

  static connect(wsUrl: string, timeoutMs = 30_000): Promise<CdpClient> {
    return new Promise<CdpClient>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`Timed out connecting to CDP WebSocket after ${timeoutMs}ms: ${wsUrl}`));
      }, timeoutMs);

      ws.addEventListener(
        "open",
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(new CdpClient(ws, timeoutMs));
        },
        { once: true }
      );

      ws.addEventListener(
        "error",
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Failed to connect to CDP WebSocket: ${wsUrl}`));
        },
        { once: true }
      );
    });
  }

  send<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = this.defaultTimeoutMs
  ): Promise<T> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Cannot send CDP command '${method}': WebSocket is not open`));
    }

    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) {
      payload.sessionId = sessionId;
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        method,
        resolve: resolve as (result: Record<string, unknown>) => void,
        reject,
        timer,
      });

      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  get isClosed(): boolean {
    return this.closed || this.ws.readyState !== WebSocket.OPEN;
  }

  on(method: string, listener: CdpEventListener): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.listeners.delete(method);
      }
    };
  }

  waitForEvent(
    method: string,
    predicate?: (params: Record<string, unknown>, sessionId?: string) => boolean,
    timeoutMs = this.defaultTimeoutMs
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for CDP event '${method}' after ${timeoutMs}ms`));
      }, timeoutMs);

      const off = this.on(method, (params, sessionId) => {
        if (!predicate || predicate(params, sessionId)) {
          clearTimeout(timer);
          off();
          resolve(params);
        }
      });
    });
  }

  close(): void {
    this.closed = true;
    this.rejectAllPending(new Error("CDP client closed"));
    try {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close();
      }
    } catch {
      // ignore
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }
}

/**
 * Inject optional `@font-face` CSS into `<head>` so embedded fonts are available synchronously
 * and awaited by `document.fonts.ready`.
 */
function injectFontFaceCss(html: string, fontFaceCss?: string): string {
  if (!fontFaceCss || !fontFaceCss.trim()) {
    return html;
  }
  const safeCss = fontFaceCss.replace(/<\/style/gi, "<\\/style");
  const styleTag = `<style data-cutfile-fonts="true">\n${safeCss}\n</style>`;

  if (/<head(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(?:\s[^>]*)?>/i, (match) => `${match}\n${styleTag}`);
  }
  if (/<html(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<html(?:\s[^>]*)?>/i, (match) => `${match}\n<head>${styleTag}</head>`);
  }
  return `<head>${styleTag}</head>\n${html}`;
}

function buildSandboxScript(): string {
  return `(() => {
  window.__cutfileNowMs = 0;
  Date.now = () => window.__cutfileNowMs;
  if (typeof performance !== "undefined") {
    try {
      Object.defineProperty(performance, "now", {
        value: () => window.__cutfileNowMs,
        configurable: true,
        writable: true
      });
    } catch {
      performance.now = () => window.__cutfileNowMs;
    }
  }
  const blockedError = () => new Error("Cutfile sandbox: network disabled");
  window.fetch = () => Promise.reject(blockedError());
  if (typeof XMLHttpRequest !== "undefined") {
    XMLHttpRequest.prototype.open = function () {
      throw blockedError();
    };
    XMLHttpRequest.prototype.send = function () {
      throw blockedError();
    };
  }
  if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    navigator.sendBeacon = () => false;
  }
})();`;
}

function isSandboxLaunchFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no-sandbox|usable sandbox|sandbox_linux|zygote|setuid|suid|running as root|failed to move to new namespace|credentials\.cc|seccomp|operation not permitted|clone_newuser|signal=SIGTRAP|signal=SIGABRT/i.test(
    msg
  );
}

function shouldDefaultNoSandbox(): boolean {
  if (process.platform !== "linux") return false;
  const envVal = process.env.CUTFILE_CHROME_NO_SANDBOX?.trim().toLowerCase();
  if (envVal === "1" || envVal === "true" || envVal === "yes") return true;
  if (typeof process.getuid === "function" && process.getuid() === 0) return true;
  return false;
}

function launchChromium(
  chromeBin: string,
  userDataDir: string,
  timeoutMs: number,
  opts?: { noSandbox?: boolean }
): Promise<{ child: ChildProcess; wsUrl: string }> {
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    "--disable-extensions",
    "--disable-component-extensions-with-background-pages",
    "--disable-default-apps",
    "--disable-sync",
    "--disable-gpu-sandbox",
    "--hide-scrollbars",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
  ];
  if (process.platform === "linux") {
    args.push("--disable-dev-shm-usage");
  }
  if (opts?.noSandbox) {
    args.push("--no-sandbox", "--disable-setuid-sandbox");
  }
  args.push(`--user-data-dir=${userDataDir}`, "about:blank");

  const child = spawn(chromeBin, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Drain stdout so headless Chrome never blocks on a full stdout pipe buffer.
  child.stdout?.resume();

  return new Promise((resolve, reject) => {
    let stderrBuf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(
        new Error(
          `Timed out waiting for Chrome DevTools WebSocket after ${timeoutMs}ms.\nStderr:\n${stderrBuf}`
        )
      );
    }, timeoutMs);

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to launch Chromium '${chromeBin}': ${err.message}`));
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          `Chromium exited before DevTools became ready (code=${code}, signal=${signal}).\nStderr:\n${stderrBuf}`
        )
      );
    };

    const onStderrData = (chunk: Buffer | string) => {
      stderrBuf += chunk.toString();
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        child.off("error", onError);
        child.off("exit", onExit);
        child.stderr?.off("data", onStderrData);
        child.stderr?.resume();
        resolve({ child, wsUrl: match[1] });
      }
    };

    child.on("error", onError);
    child.on("exit", onExit);
    child.stderr?.on("data", onStderrData);
  });
}

async function launchChromiumWithFallback(
  chromeBin: string,
  userDataDir: string,
  timeoutMs: number,
  explicitNoSandbox?: boolean
): Promise<{ child: ChildProcess; wsUrl: string }> {
  const initialNoSandbox = explicitNoSandbox ?? shouldDefaultNoSandbox();
  try {
    return await launchChromium(chromeBin, userDataDir, timeoutMs, {
      noSandbox: initialNoSandbox,
    });
  } catch (err) {
    if (process.platform === "linux" && !initialNoSandbox && isSandboxLaunchFailure(err)) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
        mkdirSync(userDataDir, { recursive: true });
      } catch {
        // ignore profile directory reset errors before retry
      }
      return await launchChromium(chromeBin, userDataDir, timeoutMs, {
        noSandbox: true,
      });
    }
    throw err;
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

async function cleanupChromium(
  client: CdpClient | null,
  child: ChildProcess | null,
  userDataDir: string
): Promise<void> {
  if (client) {
    try {
      await client.send("Browser.close", {}, undefined, 2_000);
    } catch {
      // ignore close errors
    }
    client.close();
  }

  if (child && child.exitCode === null && child.signalCode === null) {
    const exitedGracefully = await waitForExit(child, 1_000);
    if (!exitedGracefully) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      const exitedAfterTerm = await waitForExit(child, 1_500);
      if (!exitedAfterTerm) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        await waitForExit(child, 1_000);
      }
    }
  }

  // Retry removal briefly in case Windows still holds a profile lock for a few ms after exit.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      rmSync(userDataDir, { recursive: true, force: true });
      break;
    } catch {
      if (attempt < 4) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
}

function formatExceptionDetails(details: Record<string, unknown>): string {
  const exception = details.exception as Record<string, unknown> | undefined;
  if (exception && typeof exception.description === "string") {
    return exception.description;
  }
  if (typeof details.text === "string") {
    return details.text;
  }
  return JSON.stringify(details);
}

/**
 * Reusable headless Chromium browser session over a single CDP WebSocket connection.
 *
 * Launching Chrome once and calling `renderOverlay()` for each HTML/Canvas `code` overlay
 * avoids per-overlay browser startup overhead while keeping every overlay isolated in its
 * own short-lived CDP page target.
 */
export class ChromiumRendererSession {
  private readonly child: ChildProcess;
  private readonly client: CdpClient;
  private readonly userDataDir: string;
  private readonly defaultTimeoutMs: number;
  private readonly binaryPath: string;
  private closePromise: Promise<void> | null = null;
  private closed = false;

  private constructor(
    child: ChildProcess,
    client: CdpClient,
    userDataDir: string,
    defaultTimeoutMs: number,
    binaryPath: string
  ) {
    this.child = child;
    this.client = client;
    this.userDataDir = userDataDir;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.binaryPath = binaryPath;
  }

  static async launch(opts?: ChromiumSessionOptions): Promise<ChromiumRendererSession> {
    const chromeBin = opts?.chromeBin ?? findChromiumBinary();
    if (!chromeBin || !isExecutableFile(chromeBin)) {
      throw new Error(
        "Could not find a local Chrome, Chromium, or Microsoft Edge binary. " +
          "Install Chrome/Chromium/Edge or set CUTFILE_CHROME_BIN."
      );
    }

    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const userDataDir = mkdtempSync(join(tmpdir(), "cutfile-cdp-"));

    let child: ChildProcess | null = null;
    try {
      const launched = await launchChromiumWithFallback(
        chromeBin,
        userDataDir,
        timeoutMs,
        opts?.noSandbox
      );
      child = launched.child;
      const client = await CdpClient.connect(launched.wsUrl, timeoutMs);
      return new ChromiumRendererSession(child, client, userDataDir, timeoutMs, chromeBin);
    } catch (err) {
      await cleanupChromium(null, child, userDataDir);
      throw err;
    }
  }

  get chromeBin(): string {
    return this.binaryPath;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  getClient(): CdpClient {
    return this.client;
  }

  private waitForSessionEvent(
    method: string,
    sessionId: string,
    timeoutMs: number
  ): { promise: Promise<Record<string, unknown>>; cancel: () => void } {
    let off: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (off) {
        off();
        off = null;
      }
    };

    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Timed out waiting for CDP event '${method}' after ${timeoutMs}ms`));
      }, timeoutMs);

      off = this.client.on(method, (params, sid) => {
        if (sid === sessionId && !settled) {
          settled = true;
          cleanup();
          resolve(params);
        }
      });
    });

    return {
      promise,
      cancel: () => {
        if (settled) return;
        settled = true;
        cleanup();
      },
    };
  }

  async renderOverlay(options: ChromiumRenderOptions): Promise<number> {
    if (this.closed) {
      throw new Error("Cannot render overlay: ChromiumRendererSession is already closed");
    }
    if (this.client.isClosed) {
      throw new Error("Cannot render overlay: underlying CDP connection is closed");
    }

    const width = Math.round(options.width);
    const height = Math.round(options.height);
    if (width <= 0 || height <= 0) {
      throw new RangeError(`Invalid render dimensions: ${width}x${height}`);
    }

    const fps = RationalTime.from(options.fps);
    const duration = RationalTime.from(options.duration);
    const fpsNum = Number(fps.num);
    const fpsDen = Number(fps.den);
    const durationSec = duration.toSeconds();
    const frameCount = Math.max(1, options.frameCount ?? duration.toFrames(fps));
    const paramsJson = JSON.stringify(options.params ?? {});
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    mkdirSync(options.outDir, { recursive: true });

    let targetId: string | null = null;

    try {
      // 1. Create an isolated page target and attach with flattened session routing.
      const created = await this.client.send<{ targetId: string }>(
        "Target.createTarget",
        { url: "about:blank" },
        undefined,
        timeoutMs
      );
      targetId = created.targetId;

      const { sessionId } = await this.client.send<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId, flatten: true },
        undefined,
        timeoutMs
      );

      const pageSend = <T extends Record<string, unknown> = Record<string, unknown>>(
        method: string,
        params: Record<string, unknown> = {}
      ): Promise<T> => this.client.send<T>(method, params, sessionId, timeoutMs);

      await pageSend("Page.enable");
      await pageSend("Runtime.enable");

      // 2. Enforce exact pixel dimensions (DPR=1) and fully transparent default backdrop.
      await pageSend("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: width,
        screenHeight: height,
      });
      await pageSend("Emulation.setDefaultBackgroundColorOverride", {
        color: { r: 0, g: 0, b: 0, a: 0 },
      });

      // 3. Enforce deterministic zero-network sandbox before any page script executes.
      const sandboxScript = buildSandboxScript();
      await pageSend("Page.addScriptToEvaluateOnNewDocument", {
        source: sandboxScript,
      });

      // 4. Inject optional @font-face CSS into <head> and load HTML content.
      const finalHtml = injectFontFaceCss(options.html, options.fontFaceCss);
      const htmlBytes = Buffer.byteLength(finalHtml, "utf8");

      if (htmlBytes <= 1_400_000) {
        // Data URL triggers a full document navigation so Page.addScriptToEvaluateOnNewDocument
        // runs prior to any inline <script> and Page.loadEventFired fires reliably.
        const loadWaiter = this.waitForSessionEvent("Page.loadEventFired", sessionId, timeoutMs);
        try {
          const dataUrl = `data:text/html;charset=utf-8;base64,${Buffer.from(finalHtml, "utf8").toString("base64")}`;
          await pageSend("Page.navigate", { url: dataUrl });
          await loadWaiter.promise;
        } catch (err) {
          loadWaiter.cancel();
          throw err;
        }
      } else {
        // Fallback for very large inline HTML bundles (>1.4 MB, e.g. large base64 fonts):
        // navigate to about:blank so the new-document sandbox script executes, then set document content.
        const frameTree = await pageSend<{ frameTree: { frame: { id: string } } }>(
          "Page.getFrameTree"
        );
        const blankWaiter = this.waitForSessionEvent("Page.loadEventFired", sessionId, timeoutMs);
        try {
          await pageSend("Page.navigate", { url: "about:blank" });
          await blankWaiter.promise;
        } catch (err) {
          blankWaiter.cancel();
          throw err;
        }
        await pageSend("Page.setDocumentContent", {
          frameId: frameTree.frameTree.frame.id,
          html: finalHtml,
        });
        // Re-assert sandbox globals in case setDocumentContent reset any window bindings.
        await pageSend("Runtime.evaluate", {
          expression: sandboxScript,
          awaitPromise: false,
        });
      }

      // Wait for embedded/CSS fonts and stash params JSON in page memory once.
      const initEval = await pageSend<{ exceptionDetails?: Record<string, unknown> }>(
        "Runtime.evaluate",
        {
          expression: `(async () => {
            window.__cutfileParamsJson = ${JSON.stringify(paramsJson)};
            if (document.fonts && document.fonts.ready) {
              await document.fonts.ready;
            }
            return true;
          })()`,
          awaitPromise: true,
          returnByValue: true,
        }
      );
      if (initEval.exceptionDetails) {
        throw new Error(
          `Document initialization error: ${formatExceptionDetails(initEval.exceptionDetails)}`
        );
      }

      // 5. Step exact rational timestamps and capture transparent RGBA PNGs.
      for (let frameIdx = 0; frameIdx < frameCount; frameIdx++) {
        const t = (frameIdx * fpsDen) / fpsNum;
        const nowMs = t * 1000;

        const stepEval = await pageSend<{ exceptionDetails?: Record<string, unknown> }>(
          "Runtime.evaluate",
          {
            expression: `new Promise((resolve, reject) => {
              try {
                window.__cutfileNowMs = ${nowMs};
                if (typeof window.renderFrame === "function") {
                  const params = JSON.parse(window.__cutfileParamsJson);
                  const result = window.renderFrame(${t}, ${durationSec}, params);
                  Promise.resolve(result).then(() => {
                    requestAnimationFrame(() => resolve(true));
                  }, reject);
                } else {
                  requestAnimationFrame(() => resolve(true));
                }
              } catch (err) {
                reject(err);
              }
            })`,
            awaitPromise: true,
            returnByValue: true,
          }
        );

        if (stepEval.exceptionDetails) {
          throw new Error(
            `JS error at frame ${frameIdx} (t=${t.toFixed(6)}s): ${formatExceptionDetails(stepEval.exceptionDetails)}`
          );
        }

        const shot = await pageSend<{ data: string }>("Page.captureScreenshot", {
          format: "png",
          fromSurface: true,
          optimizeForSpeed: true,
          clip: { x: 0, y: 0, width, height, scale: 1 },
        });

        const outPath = join(options.outDir, `frame_${String(frameIdx).padStart(6, "0")}.png`);
        writeFileSync(outPath, Buffer.from(shot.data, "base64"));
      }

      return frameCount;
    } finally {
      // Cleanly close ONLY this overlay's target so the browser stays alive and leak-free.
      if (targetId && !this.closed && !this.client.isClosed) {
        try {
          await this.client.send(
            "Target.closeTarget",
            { targetId },
            undefined,
            Math.min(timeoutMs, 5_000)
          );
        } catch {
          // ignore target close errors during cleanup
        }
      }
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    this.closePromise = cleanupChromium(this.client, this.child, this.userDataDir);
    return this.closePromise;
  }
}

/**
 * Render a deterministic Cutfile HTML/Canvas `code` overlay into a transparent RGBA PNG sequence
 * (`frame_000000.png ...`) using a local Chrome / Chromium / Edge browser over CDP.
 *
 * Contract matches `cutfile-html-render`:
 * - Sets `window.__cutfileNowMs = t * 1000`
 * - Calls `window.renderFrame(t, durationSec, params)`
 * - Waits one animation frame (`requestAnimationFrame`)
 * - Captures exact `width x height` transparent RGBA PNG at `deviceScaleFactor: 1`
 *
 * Pass an existing `ChromiumRendererSession` via `options.session` to reuse one browser
 * instance across multiple overlays without closing it.
 */
export async function renderCodeWithChromium(
  options: ChromiumRenderOptions & { session?: ChromiumRendererSession }
): Promise<number> {
  if (options.session) {
    return options.session.renderOverlay(options);
  }

  const width = Math.round(options.width);
  const height = Math.round(options.height);
  if (width <= 0 || height <= 0) {
    throw new RangeError(`Invalid render dimensions: ${width}x${height}`);
  }

  const session = await ChromiumRendererSession.launch({
    chromeBin: options.chromeBin,
    timeoutMs: options.timeoutMs,
  });
  try {
    return await session.renderOverlay(options);
  } finally {
    await session.close();
  }
}

/**
 * Minimal zero-dependency PNG parser for self-test verification (IHDR + RGBA pixel sampling).
 */
function inspectPngRgba(pngBuffer: Buffer): {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  samplePixel: (x: number, y: number) => [number, number, number, number];
} {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (pngBuffer.length < 33 || !pngBuffer.subarray(0, 8).equals(sig)) {
    throw new Error("Invalid PNG signature");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 8 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuffer.length) break;

    if (type === "IHDR") {
      width = pngBuffer.readUInt32BE(dataStart);
      height = pngBuffer.readUInt32BE(dataStart + 4);
      bitDepth = pngBuffer[dataStart + 8];
      colorType = pngBuffer[dataStart + 9];
    } else if (type === "IDAT") {
      idatChunks.push(pngBuffer.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  const raw = inflateSync(Buffer.concat(idatChunks));
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * bpp;
  const pixels = Buffer.alloc(height * stride);

  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const filt = raw[rowIn + x];
      const a = x >= bpp ? pixels[rowOut + x - bpp] : 0;
      const b = y > 0 ? pixels[rowOut - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[rowOut - stride + x - bpp] : 0;
      let val = filt;
      if (filter === 1) val = (filt + a) & 0xff;
      else if (filter === 2) val = (filt + b) & 0xff;
      else if (filter === 3) val = (filt + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (filt + paeth(a, b, c)) & 0xff;
      pixels[rowOut + x] = val;
    }
  }

  return {
    width,
    height,
    bitDepth,
    colorType,
    samplePixel(x: number, y: number): [number, number, number, number] {
      const idx = y * stride + x * bpp;
      if (bpp === 4) {
        return [pixels[idx], pixels[idx + 1], pixels[idx + 2], pixels[idx + 3]];
      }
      if (bpp === 3) {
        return [pixels[idx], pixels[idx + 1], pixels[idx + 2], 255];
      }
      return [pixels[idx], pixels[idx], pixels[idx], 255];
    },
  };
}

async function runSelfTest(): Promise<void> {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    throw new Error("Self-test failed: no Chrome/Chromium/Edge binary detected.");
  }
  console.log(`[cutfile-cdp] Detected browser: ${chromeBin}`);

  const rootDir = mkdtempSync(join(tmpdir(), "cutfile-cdp-selftest-"));
  const width = 1280;
  const height = 720;
  const fps: [number, number] = [24, 1];
  const duration: [number, number] = [1, 8]; // 3 frames at 24fps

  const buildOverlayHtml = (fillColor: string, sentinelKey: string) => `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: transparent;
      overflow: hidden;
    }
    canvas { display: block; }
  </style>
</head>
<body>
  <canvas id="c" width="${width}" height="${height}"></canvas>
  <script>
    const canvas = document.getElementById("c");
    const ctx = canvas.getContext("2d");

    // Verify clean target isolation across overlays in a shared session
    if (window.__cutfileOverlaySentinel && window.__cutfileOverlaySentinel !== ${JSON.stringify(sentinelKey)}) {
      throw new Error("Target isolation broken: leaked sentinel " + window.__cutfileOverlaySentinel);
    }
    window.__cutfileOverlaySentinel = ${JSON.stringify(sentinelKey)};

    window.renderFrame = function (t, duration, params) {
      // Verify deterministic sandbox invariants
      if (Math.abs(Date.now() - t * 1000) > 1e-6) {
        throw new Error("Date.now mismatch: " + Date.now() + " vs " + (t * 1000));
      }
      if (Math.abs(performance.now() - t * 1000) > 1e-6) {
        throw new Error("performance.now mismatch: " + performance.now());
      }
      let xhrBlocked = false;
      try {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", "https://example.com");
      } catch {
        xhrBlocked = true;
      }
      if (!xhrBlocked) {
        throw new Error("XMLHttpRequest was not blocked by sandbox");
      }

      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // Draw a translucent lower-third bar in the bottom region (leaving top-left fully transparent)
      const progress = duration > 0 ? t / duration : 0;
      ctx.fillStyle = ${JSON.stringify(fillColor)};
      ctx.fillRect(100, 520, Math.round(400 + progress * 400), 120);

      ctx.fillStyle = "rgba(255, 255, 255, 1.0)";
      ctx.font = "600 42px CutfileTestSans, sans-serif";
      ctx.fillText(String(params.title || "Cutfile") + " t=" + t.toFixed(3) + "s", 130, 595);
    };
  </script>
</body>
</html>`;

  const htmlBlue = buildOverlayHtml("rgba(24, 144, 255, 0.85)", "overlay-blue");
  const htmlCrimson = buildOverlayHtml("rgba(220, 38, 38, 0.85)", "overlay-crimson");

  const fontFaceCss = `
    @font-face {
      font-family: "CutfileTestSans";
      src: local("Helvetica Neue"), local("Arial"), local("Liberation Sans");
      font-weight: 600;
    }
  `;

  const verifyFrames = (
    outDir: string,
    expectedCount: number,
    label: string,
    checkBarPixel?: (rgba: [number, number, number, number]) => void
  ) => {
    for (let i = 0; i < expectedCount; i++) {
      const framePath = join(outDir, `frame_${String(i).padStart(6, "0")}.png`);
      const buf = readFileSync(framePath);
      const info = inspectPngRgba(buf);
      const corner = info.samplePixel(10, 10);
      const bar = info.samplePixel(110, 550);

      if (info.width !== width || info.height !== height) {
        throw new Error(
          `[${label}] Frame ${i} dimension mismatch: got ${info.width}x${info.height}, expected ${width}x${height}`
        );
      }
      if (info.colorType !== 6 || info.bitDepth !== 8) {
        throw new Error(
          `[${label}] Frame ${i} is not 8-bit RGBA PNG (colorType=${info.colorType}, bitDepth=${info.bitDepth})`
        );
      }
      if (corner[3] !== 0) {
        throw new Error(
          `[${label}] Frame ${i} top-left pixel (10,10) expected alpha=0, got rgba(${corner.join(",")})`
        );
      }
      if (bar[3] === 0) {
        throw new Error(
          `[${label}] Frame ${i} overlay bar pixel (110,550) expected non-zero alpha, got rgba(${bar.join(",")})`
        );
      }
      checkBarPixel?.(bar);

      console.log(
        `[cutfile-cdp] [${label}] frame_${String(i).padStart(6, "0")}.png: ${info.width}x${info.height} RGBA8 (${buf.length} bytes), corner=rgba(${corner.join(",")}), bar=rgba(${bar.join(",")})`
      );
    }
  };

  try {
    // Part 1: Two separate browser launches via renderCodeWithChromium (no shared session)
    const separateDir1 = join(rootDir, "separate-1");
    const separateDir2 = join(rootDir, "separate-2");
    const tSep0 = performance.now();
    const sepCount1 = await renderCodeWithChromium({
      html: htmlBlue,
      outDir: separateDir1,
      width,
      height,
      fps,
      duration,
      params: { title: "CDP Separate #1" },
      fontFaceCss,
      chromeBin,
    });
    const sepCount2 = await renderCodeWithChromium({
      html: htmlCrimson,
      outDir: separateDir2,
      width,
      height,
      fps,
      duration,
      params: { title: "CDP Separate #2" },
      fontFaceCss,
      chromeBin,
    });
    const separateElapsedMs = performance.now() - tSep0;

    if (sepCount1 !== 3 || sepCount2 !== 3) {
      throw new Error(`Expected 3 frames each for separate launches, got ${sepCount1}, ${sepCount2}`);
    }
    verifyFrames(separateDir1, sepCount1, "separate-1", (bar) => {
      if (bar[2] <= bar[0]) {
        throw new Error(`Expected blue-dominant bar pixel, got rgba(${bar.join(",")})`);
      }
    });
    verifyFrames(separateDir2, sepCount2, "separate-2", (bar) => {
      if (bar[0] <= bar[2]) {
        throw new Error(`Expected red-dominant bar pixel, got rgba(${bar.join(",")})`);
      }
    });

    // Part 2: Two overlays rendered in a single reusable ChromiumRendererSession
    const sharedDir1 = join(rootDir, "shared-1");
    const sharedDir2 = join(rootDir, "shared-2");
    const tShared0 = performance.now();
    const session = await ChromiumRendererSession.launch({ chromeBin });
    try {
      const beforeTargets = await session
        .getClient()
        .send<{ targetInfos: Array<{ type: string }> }>("Target.getTargets");
      const initialPageTargets = beforeTargets.targetInfos.filter((t) => t.type === "page").length;

      const sharedCount1 = await session.renderOverlay({
        html: htmlBlue,
        outDir: sharedDir1,
        width,
        height,
        fps,
        duration,
        params: { title: "CDP Shared #1" },
        fontFaceCss,
      });
      const sharedCount2 = await renderCodeWithChromium({
        html: htmlCrimson,
        outDir: sharedDir2,
        width,
        height,
        fps,
        duration,
        params: { title: "CDP Shared #2" },
        fontFaceCss,
        session,
      });

      const afterTargets = await session
        .getClient()
        .send<{ targetInfos: Array<{ type: string }> }>("Target.getTargets");
      const finalPageTargets = afterTargets.targetInfos.filter((t) => t.type === "page").length;
      if (finalPageTargets !== initialPageTargets) {
        throw new Error(
          `Target leak detected: page targets before=${initialPageTargets}, after=${finalPageTargets}`
        );
      }

      if (sharedCount1 !== 3 || sharedCount2 !== 3) {
        throw new Error(
          `Expected 3 frames each for shared session, got ${sharedCount1}, ${sharedCount2}`
        );
      }
    } finally {
      await session.close();
      // Verify close() is idempotent
      await session.close();
    }
    const sharedElapsedMs = performance.now() - tShared0;

    verifyFrames(sharedDir1, 3, "shared-1", (bar) => {
      if (bar[2] <= bar[0]) {
        throw new Error(`Expected blue-dominant bar pixel, got rgba(${bar.join(",")})`);
      }
    });
    verifyFrames(sharedDir2, 3, "shared-2", (bar) => {
      if (bar[0] <= bar[2]) {
        throw new Error(`Expected red-dominant bar pixel, got rgba(${bar.join(",")})`);
      }
    });

    const speedup = separateElapsedMs / sharedElapsedMs;
    console.log(
      `[cutfile-cdp] Timing: 2 separate launches=${separateElapsedMs.toFixed(1)}ms vs 1 shared session (2 overlays)=${sharedElapsedMs.toFixed(1)}ms (${speedup.toFixed(2)}x)`
    );
    if (sharedElapsedMs >= separateElapsedMs) {
      throw new Error(
        `Expected shared session (${sharedElapsedMs.toFixed(1)}ms) to be faster than 2 separate launches (${separateElapsedMs.toFixed(1)}ms)`
      );
    }

    console.log(
      `[cutfile-cdp] PASS: Verified one-shot & reusable ChromiumRendererSession transparent RGBA PNG rendering`
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

const isDirectRun =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(pathResolve(process.argv[1])).href;

if (isDirectRun) {
  runSelfTest().catch((err) => {
    console.error("[cutfile-cdp] Self-test failed:", err);
    process.exit(1);
  });
}
