import { spawnSync } from "node:child_process";
import { RationalTime } from "./rational.ts";
import type { Cutfile } from "./store.ts";
import type { EventInterval, MetaObject } from "./types.ts";

export interface WhisperImportOptions {
  /** ID prefix for generated word events (default: "w" -> "w_00001"). */
  prefix?: string;
  /** Rational quantization timescale in ticks/second (default: 48000). */
  timescale?: number;
}

export interface SrtImportOptions {
  /** ID prefix for generated caption events (default: "cap" -> "cap_00001"). */
  prefix?: string;
}

export interface BeatGridOptions {
  /** Tempo in beats per minute (must be > 0). */
  bpm: number;
  /** Asset/grid end time in seconds (must be >= 0). */
  durationSec: number;
  /** Starting offset of beat 1 in seconds (default: 0). */
  startOffsetSec?: number;
  /** Beats per musical bar / measure (default: 4). */
  beatsPerBar?: number;
  /** ID prefix for generated beat events (default: "beat" -> "beat_00001"). */
  prefix?: string;
}

export interface SceneCutOptions {
  /** FFmpeg scene change threshold in [0, 1] (default: 0.3). */
  threshold?: number;
  /** ID prefix for generated shot events (default: "shot" -> "shot_00001"). */
  prefix?: string;
}

export interface PhraseSearchOptions {
  /** Event kind to search across (default: "word"). */
  kind?: string;
  /** Zero-based occurrence index when a phrase appears multiple times (default: 0). */
  occurrence?: number;
}

export interface PhraseMatch {
  startEventId: string;
  endEventId: string;
  events: EventInterval[];
}

const INSERT_EVENT_SQL = `
  INSERT OR REPLACE INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const BATCH_SIZE = 200;
const BATCH_INSERT_EVENT_SQL = `INSERT OR REPLACE INTO events (id, asset_id, kind, label, in_num, in_den, out_num, out_den, meta) VALUES ${Array(BATCH_SIZE)
  .fill("(?,?,?,?,?,?,?,?,?)")
  .join(",")}`;

class EventBatchWriter {
  private readonly singleStmt;
  private batchStmt: ReturnType<Cutfile["db"]["prepare"]> | null = null;
  private readonly db: Cutfile["db"];
  private readonly args: (string | number)[] = new Array(BATCH_SIZE * 9);
  private buffered = 0;

  constructor(file: Cutfile) {
    this.db = file.db;
    this.singleStmt = file.db.prepare(INSERT_EVENT_SQL);
  }

  push(
    id: string,
    assetId: string,
    kind: string,
    label: string,
    inNum: number,
    inDen: number,
    outNum: number,
    outDen: number,
    metaJson: string
  ): void {
    const base = this.buffered * 9;
    this.args[base] = id;
    this.args[base + 1] = assetId;
    this.args[base + 2] = kind;
    this.args[base + 3] = label;
    this.args[base + 4] = inNum;
    this.args[base + 5] = inDen;
    this.args[base + 6] = outNum;
    this.args[base + 7] = outDen;
    this.args[base + 8] = metaJson;
    this.buffered++;

    if (this.buffered === BATCH_SIZE) {
      if (!this.batchStmt) {
        this.batchStmt = this.db.prepare(BATCH_INSERT_EVENT_SQL);
      }
      this.batchStmt.run(...this.args);
      this.buffered = 0;
    }
  }

  flush(): void {
    for (let i = 0; i < this.buffered; i++) {
      const base = i * 9;
      this.singleStmt.run(
        this.args[base],
        this.args[base + 1],
        this.args[base + 2],
        this.args[base + 3],
        this.args[base + 4],
        this.args[base + 5],
        this.args[base + 6],
        this.args[base + 7],
        this.args[base + 8]
      );
    }
    this.buffered = 0;
  }
}

function gcdInt(a: number, b: number): number {
  let x = a < 0 ? -a : a;
  let y = b < 0 ? -b : b;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

function reduceMsRational(ms: number): [number, number] {
  const g = gcdInt(ms, 1000);
  return [ms / g, 1000 / g];
}

function decimalToRational(value: number): RationalTime {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Expected finite number, got ${value}`);
  }
  if (value === 0) return RationalTime.ZERO;

  // Normalize IEEE-754 decimal artifacts (e.g. 0.1 + 0.2 -> 0.3)
  const str = Number(value.toPrecision(12)).toString();
  const match = /^(-?\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(str);
  if (!match) {
    return RationalTime.fromSeconds(value, 48000);
  }

  const intPart = match[1];
  const fracPart = match[2] ?? "";
  const exp = match[3] ? Number(match[3]) : 0;
  const digits = BigInt(intPart + fracPart);
  const totalExp = exp - fracPart.length;

  const rt =
    totalExp >= 0
      ? new RationalTime(digits * 10n ** BigInt(totalExp), 1n)
      : new RationalTime(digits, 10n ** BigInt(-totalExp));

  if (
    rt.num > BigInt(Number.MAX_SAFE_INTEGER) ||
    rt.num < BigInt(-Number.MAX_SAFE_INTEGER) ||
    rt.den > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return RationalTime.fromSeconds(value, 48000);
  }
  return rt;
}

function formatEventId(prefix: string, oneBasedIndex: number): string {
  const numStr = oneBasedIndex < 10000 ? String(oneBasedIndex).padStart(5, "0") : String(oneBasedIndex);
  if (prefix.length === 0) return numStr;
  return prefix.endsWith("_") ? `${prefix}${numStr}` : `${prefix}_${numStr}`;
}

function withTransaction<T>(file: Cutfile, fn: () => T): T {
  const db = file.db as typeof file.db & { isTransaction?: boolean };
  if (db.isTransaction) {
    const sp = "cutfile_events_sp";
    file.db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      file.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      file.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      file.db.exec(`RELEASE SAVEPOINT ${sp}`);
      throw err;
    }
  }

  file.db.exec("BEGIN");
  try {
    const result = fn();
    file.db.exec("COMMIT");
    return result;
  } catch (err) {
    file.db.exec("ROLLBACK");
    throw err;
  }
}

function parseJsonMeta(raw: unknown): MetaObject {
  if (typeof raw !== "string" || raw.length === 0) return {};
  return JSON.parse(raw) as MetaObject;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/**
 * Import word-level timestamps from Whisper JSON into the `events` table (`kind = 'word'`).
 *
 * Supports OpenAI Whisper verbose JSON (`{ segments: [{ words: [...] }] }`),
 * top-level `{ words: [...] }`, and flat word arrays (`[{ word, start, end }]`).
 * Runs inside a single SQLite `BEGIN ... COMMIT` transaction with batched prepared inserts.
 */
export function importWhisperWords(
  file: Cutfile,
  assetId: string,
  whisperJson: unknown,
  opts: WhisperImportOptions = {}
): number {
  const prefix = opts.prefix ?? "w";
  const timescale = opts.timescale ?? 48000;
  if (!Number.isInteger(timescale) || timescale <= 0) {
    throw new RangeError(`timescale must be a positive integer, got ${timescale}`);
  }

  const data = typeof whisperJson === "string" ? (JSON.parse(whisperJson) as unknown) : whisperJson;
  let flatList: unknown[] | null = null;
  let segmentsList: unknown[] | null = null;

  if (Array.isArray(data)) {
    flatList = data;
  } else if (isRecord(data)) {
    if (Array.isArray(data.segments)) {
      segmentsList = data.segments;
    } else if (Array.isArray(data.words)) {
      flatList = data.words;
    }
  }

  if (flatList === null && segmentsList === null) {
    throw new TypeError(
      "Unsupported Whisper JSON format: expected { segments: [{ words: [...] }] }, { words: [...] }, or a flat word array"
    );
  }

  const idPrefix = prefix.length === 0 ? "" : prefix.endsWith("_") ? prefix : `${prefix}_`;

  return withTransaction(file, () => {
    const writer = new EventBatchWriter(file);
    let count = 0;

    const emitWord = (raw: unknown, segmentIndex?: number, segmentSpeaker?: string): void => {
      if (typeof raw !== "object" || raw === null) return;
      const obj = raw as Record<string, unknown>;
      const textRaw = typeof obj.word === "string" ? obj.word : typeof obj.text === "string" ? obj.text : null;
      if (textRaw === null) return;

      const trimmed = textRaw.trim();
      if (trimmed.length === 0) return;

      const startRaw = Number(obj.start);
      const endRaw = Number(obj.end);
      if (!Number.isFinite(startRaw) || !Number.isFinite(endRaw)) return;

      const start = startRaw < 0 ? 0 : startRaw;
      const end = endRaw < start ? start : endRaw;

      count++;
      const numStr = count < 10000 ? String(count).padStart(5, "0") : String(count);
      const id = idPrefix + numStr;

      const scaledIn = Math.round(start * timescale);
      let inNum: number;
      let inDen: number;
      if (scaledIn <= Number.MAX_SAFE_INTEGER) {
        const g = gcdInt(scaledIn, timescale);
        inNum = scaledIn / g;
        inDen = timescale / g;
      } else {
        const rt = RationalTime.fromSeconds(start, timescale);
        inNum = Number(rt.num);
        inDen = Number(rt.den);
      }

      const scaledOut = Math.round(end * timescale);
      let outNum: number;
      let outDen: number;
      if (scaledOut <= Number.MAX_SAFE_INTEGER) {
        const g = gcdInt(scaledOut, timescale);
        outNum = scaledOut / g;
        outDen = timescale / g;
      } else {
        const rt = RationalTime.fromSeconds(end, timescale);
        outNum = Number(rt.num);
        outDen = Number(rt.den);
      }

      const probRaw = obj.probability ?? obj.confidence ?? obj.score;
      const hasProb = typeof probRaw === "number" && Number.isFinite(probRaw);
      const speaker = typeof obj.speaker === "string" ? obj.speaker : segmentSpeaker;

      let metaJson = "{}";
      if (hasProb || segmentIndex !== undefined || speaker !== undefined) {
        const meta: MetaObject = {};
        if (hasProb) meta.probability = probRaw;
        if (segmentIndex !== undefined) meta.segment_index = segmentIndex;
        if (speaker !== undefined) meta.speaker = speaker;
        metaJson = JSON.stringify(meta);
      }

      writer.push(id, assetId, "word", trimmed, inNum, inDen, outNum, outDen, metaJson);
    };

    if (flatList !== null) {
      for (let i = 0; i < flatList.length; i++) {
        emitWord(flatList[i]);
      }
    } else if (segmentsList !== null) {
      for (let sIdx = 0; sIdx < segmentsList.length; sIdx++) {
        const seg = segmentsList[sIdx];
        if (!isRecord(seg)) continue;
        const segSpeaker = typeof seg.speaker === "string" ? seg.speaker : undefined;
        if (Array.isArray(seg.words)) {
          for (let wIdx = 0; wIdx < seg.words.length; wIdx++) {
            emitWord(seg.words[wIdx], sIdx, segSpeaker);
          }
        }
      }
    }

    writer.flush();
    return count;
  });
}

function parseSrtTimestampMs(hh: string, mm: string, ss: string, frac: string): number {
  const hours = Number(hh);
  const minutes = Number(mm);
  const seconds = Number(ss);
  const msStr = frac.length >= 3 ? frac.slice(0, 3) : frac.padEnd(3, "0");
  const ms = Number(msStr);
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

const SRT_TIMING_RE =
  /^\s*(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})(?:\s+.*)?$/;

/**
 * Parse standard SRT subtitles and import them into `events` (`kind = 'caption'`)
 * with exact millisecond rationals (`[ms, 1000]` reduced by GCD) inside a single transaction.
 */
export function importSrtSubtitles(
  file: Cutfile,
  assetId: string,
  srtText: string,
  opts: SrtImportOptions = {}
): number {
  const prefix = opts.prefix ?? "cap";
  const cleaned = srtText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = cleaned.split(/\n{2,}/);

  interface SrtCue {
    startMs: number;
    endMs: number;
    text: string;
    cueIndex?: number;
  }

  const cues: SrtCue[] = [];
  for (const rawBlock of blocks) {
    const lines = rawBlock.split("\n").map((line) => line.trimEnd());
    while (lines.length > 0 && lines[0].trim() === "") lines.shift();
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
    if (lines.length === 0) continue;

    let timingLineIdx = -1;
    let timingMatch: RegExpExecArray | null = null;
    for (let i = 0; i < Math.min(lines.length, 2); i++) {
      const m = SRT_TIMING_RE.exec(lines[i]);
      if (m) {
        timingLineIdx = i;
        timingMatch = m;
        break;
      }
    }
    if (!timingMatch || timingLineIdx === -1) continue;

    let cueIndex: number | undefined;
    if (timingLineIdx === 1 && /^\d+$/.test(lines[0].trim())) {
      cueIndex = Number(lines[0].trim());
    }

    const startMs = parseSrtTimestampMs(timingMatch[1], timingMatch[2], timingMatch[3], timingMatch[4]);
    const rawEndMs = parseSrtTimestampMs(timingMatch[5], timingMatch[6], timingMatch[7], timingMatch[8]);
    const endMs = Math.max(startMs, rawEndMs);

    const text = lines
      .slice(timingLineIdx + 1)
      .join("\n")
      .trim();

    cues.push({ startMs, endMs, text, cueIndex });
  }

  if (cues.length === 0) return 0;

  return withTransaction(file, () => {
    const writer = new EventBatchWriter(file);
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      const id = formatEventId(prefix, i + 1);
      const [inNum, inDen] = reduceMsRational(cue.startMs);
      const [outNum, outDen] = reduceMsRational(cue.endMs);
      const metaJson = cue.cueIndex !== undefined ? JSON.stringify({ cue_index: cue.cueIndex }) : "{}";
      writer.push(id, assetId, "caption", cue.text, inNum, inDen, outNum, outDen, metaJson);
    }
    writer.flush();
    return cues.length;
  });
}

/**
 * Generate exact rational musical bar/beat events (`kind = 'beat'`, `label = 'bar_1_beat_1'`, etc.)
 * with zero cumulative floating-point drift, wrapped in a single transaction.
 */
export function generateBeatGrid(file: Cutfile, assetId: string, opts: BeatGridOptions): number {
  const { bpm, durationSec } = opts;
  const startOffsetSec = opts.startOffsetSec ?? 0;
  const beatsPerBar = opts.beatsPerBar ?? 4;
  const prefix = opts.prefix ?? "beat";

  if (!Number.isFinite(bpm) || bpm <= 0) {
    throw new RangeError(`bpm must be a positive finite number, got ${bpm}`);
  }
  if (!Number.isFinite(durationSec) || durationSec < 0) {
    throw new RangeError(`durationSec must be a non-negative finite number, got ${durationSec}`);
  }
  if (!Number.isFinite(startOffsetSec) || startOffsetSec < 0) {
    throw new RangeError(`startOffsetSec must be a non-negative finite number, got ${startOffsetSec}`);
  }
  if (!Number.isInteger(beatsPerBar) || beatsPerBar < 1) {
    throw new RangeError(`beatsPerBar must be an integer >= 1, got ${beatsPerBar}`);
  }

  const bpmRat = decimalToRational(bpm);
  const beatDur = new RationalTime(60n, 1n).div(bpmRat);
  const offsetRat = decimalToRational(startOffsetSec);
  const endRat = decimalToRational(durationSec);

  if (offsetRat.gte(endRat)) return 0;

  return withTransaction(file, () => {
    const writer = new EventBatchWriter(file);
    let count = 0;

    for (let i = 0; ; i++) {
      const tIn = offsetRat.add(beatDur.mul(new RationalTime(i, 1)));
      if (tIn.gte(endRat)) break;

      const rawOut = offsetRat.add(beatDur.mul(new RationalTime(i + 1, 1)));
      const tOut = rawOut.gt(endRat) ? endRat : rawOut;

      const bar = Math.floor(i / beatsPerBar) + 1;
      const beatInBar = (i % beatsPerBar) + 1;
      const label = `bar_${bar}_beat_${beatInBar}`;
      const id = formatEventId(prefix, i + 1);
      const metaJson = JSON.stringify({
        bar,
        beat: beatInBar,
        beat_index: i,
        is_downbeat: beatInBar === 1,
        bpm,
        beats_per_bar: beatsPerBar,
      });

      writer.push(
        id,
        assetId,
        "beat",
        label,
        Number(tIn.num),
        Number(tIn.den),
        Number(tOut.num),
        Number(tOut.den),
        metaJson
      );
      count++;
    }

    writer.flush();
    return count;
  });
}

function parseFfmpegDuration(stderr: string): RationalTime | null {
  const match = /Duration:\s*(\d{2,}):(\d{2}):(\d{2})\.(\d+)/.exec(stderr);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const frac = match[4];
  const scale = 10 ** frac.length;
  const totalInt = ((hours * 60 + minutes) * 60 + seconds) * scale + Number(frac);
  return new RationalTime(totalInt, scale);
}

/**
 * Detect visual shot changes in a video using `ffmpeg` `select='gt(scene,THRESHOLD)',showinfo`
 * and index them into `events` (`kind = 'shot'`) inside a single transaction.
 */
export function detectSceneCuts(
  file: Cutfile,
  assetId: string,
  videoPath: string,
  opts: SceneCutOptions = {}
): number {
  const threshold = opts.threshold ?? 0.3;
  const prefix = opts.prefix ?? "shot";

  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError(`threshold must be a finite number in [0, 1], got ${threshold}`);
  }

  const filterExpr = `select='gt(scene,${threshold})',showinfo`;
  const proc = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-nostats", "-i", videoPath, "-vf", filterExpr, "-an", "-f", "null", "-"],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }
  );

  if (proc.error) {
    throw new Error(`Failed to execute ffmpeg for scene detection: ${proc.error.message}`);
  }
  if (proc.status !== 0) {
    const tail = (proc.stderr ?? "").trim().split("\n").slice(-8).join("\n");
    throw new Error(`ffmpeg scene detection failed (exit ${proc.status}):\n${tail}`);
  }

  const stderr = proc.stderr ?? "";

  let timeBase: RationalTime | null = null;
  const tbMatch = /config in time_base:\s*(\d+)\/(\d+)/.exec(stderr);
  if (tbMatch) {
    const tbNum = Number(tbMatch[1]);
    const tbDen = Number(tbMatch[2]);
    if (tbNum > 0 && tbDen > 0) {
      timeBase = new RationalTime(tbNum, tbDen);
    }
  }

  interface DetectedCut {
    time: RationalTime;
    frameDur: RationalTime | null;
    frameN: number;
    pts: number | null;
    ptsTime: number;
  }

  const cuts: DetectedCut[] = [];
  const lineRe =
    /\[Parsed_showinfo[^\]]*\]\s+n:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\s*([0-9.eE+-]+)(?:.*?duration:\s*(\d+)\s+duration_time:\s*([0-9.eE+-]+))?/g;

  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(stderr)) !== null) {
    const frameN = Number(m[1]);
    const pts = Number(m[2]);
    const ptsTime = Number(m[3]);
    const durTicks = m[4] !== undefined ? Number(m[4]) : null;
    const durTime = m[5] !== undefined ? Number(m[5]) : null;

    let time: RationalTime;
    if (timeBase && Number.isInteger(pts) && pts >= 0) {
      time = timeBase.mul(new RationalTime(pts, 1));
    } else if (Number.isFinite(ptsTime)) {
      time = RationalTime.fromSeconds(Math.max(0, ptsTime), 48000);
    } else {
      continue;
    }

    let frameDur: RationalTime | null = null;
    if (timeBase && durTicks !== null && Number.isInteger(durTicks) && durTicks > 0) {
      frameDur = timeBase.mul(new RationalTime(durTicks, 1));
    } else if (durTime !== null && Number.isFinite(durTime) && durTime > 0) {
      frameDur = RationalTime.fromSeconds(durTime, 48000);
    }

    cuts.push({
      time,
      frameDur,
      frameN,
      pts: Number.isInteger(pts) ? pts : null,
      ptsTime: Number.isFinite(ptsTime) ? ptsTime : time.toSeconds(),
    });
  }

  if (cuts.length === 0) return 0;

  const asset = file.getAsset(assetId);
  const videoDuration = asset?.duration
    ? RationalTime.from(asset.duration)
    : parseFfmpegDuration(stderr);

  return withTransaction(file, () => {
    const writer = new EventBatchWriter(file);
    for (let i = 0; i < cuts.length; i++) {
      const cut = cuts[i];
      const tIn = cut.time;
      let tOut: RationalTime;

      if (i + 1 < cuts.length) {
        tOut = cuts[i + 1].time.gte(tIn) ? cuts[i + 1].time : tIn;
      } else if (videoDuration && videoDuration.gt(tIn)) {
        tOut = videoDuration;
      } else if (cut.frameDur) {
        tOut = tIn.add(cut.frameDur);
      } else {
        tOut = tIn;
      }

      const id = formatEventId(prefix, i + 1);
      const label = `shot_${i + 1}`;
      const metaJson = JSON.stringify({
        cut_index: i + 1,
        threshold,
        frame_n: cut.frameN,
        pts: cut.pts,
        pts_time: cut.ptsTime,
      });

      writer.push(
        id,
        assetId,
        "shot",
        label,
        Number(tIn.num),
        Number(tIn.den),
        Number(tOut.num),
        Number(tOut.den),
        metaJson
      );
    }
    writer.flush();
    return cuts.length;
  });
}

/**
 * Normalize text into lowercase alphanumeric tokens, stripping punctuation and apostrophes
 * (so "don't", "don’t", and "dont" match, and "launch-day." matches "launch day").
 */
function tokenizeForMatch(text: string): string[] {
  const normalized = text.toLowerCase().replace(/[\u2018\u2019\u2032']/g, "");
  const tokens = normalized.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);
  return tokens;
}

interface LightEventRow {
  id: string;
  label: string;
  in_num: number;
  in_den: number;
  out_num: number;
  out_den: number;
}

function compareRationalPairs(aNum: number, aDen: number, bNum: number, bDen: number): number {
  const lhs = BigInt(aNum) * BigInt(bDen);
  const rhs = BigInt(bNum) * BigInt(aDen);
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

/**
 * Match a multi-word phrase (e.g. `"launch day"`) across consecutive events of an asset
 * (case-insensitive, punctuation-tolerant, supporting 0-based `occurrence` selection)
 * and return the exact stable `startEventId`, `endEventId`, and matched `EventInterval[]`.
 */
export function findPhraseEvents(
  file: Cutfile,
  assetId: string,
  phrase: string,
  opts: PhraseSearchOptions = {}
): PhraseMatch | null {
  const kind = opts.kind ?? "word";
  const occurrence = opts.occurrence ?? 0;

  if (!Number.isInteger(occurrence) || occurrence < 0) {
    return null;
  }

  const targetTokens = tokenizeForMatch(phrase);
  if (targetTokens.length === 0) return null;

  const rows = file.db
    .prepare(
      `
      SELECT id, label, in_num, in_den, out_num, out_den
      FROM events
      WHERE asset_id = ? AND kind = ?
      ORDER BY (in_num * 1.0 / in_den) ASC, (out_num * 1.0 / out_den) ASC, id ASC
    `
    )
    .all(assetId, kind) as unknown as LightEventRow[];

  if (rows.length === 0) return null;

  // Refine ordering on any floating-point ties using exact rational comparison
  let hasTie = false;
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const curr = rows[i];
    if (prev.in_num / prev.in_den === curr.in_num / curr.in_den) {
      hasTie = true;
      break;
    }
  }
  if (hasTie) {
    rows.sort((a, b) => {
      const cIn = compareRationalPairs(a.in_num, a.in_den, b.in_num, b.in_den);
      if (cIn !== 0) return cIn;
      const cOut = compareRationalPairs(a.out_num, a.out_den, b.out_num, b.out_den);
      if (cOut !== 0) return cOut;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  // Flatten event labels into a token stream preserving source event indices
  const flatTokens: string[] = [];
  const flatEventIdx: number[] = [];

  for (let i = 0; i < rows.length; i++) {
    const toks = tokenizeForMatch(rows[i].label);
    for (let j = 0; j < toks.length; j++) {
      flatTokens.push(toks[j]);
      flatEventIdx.push(i);
    }
  }

  const targetLen = targetTokens.length;
  if (flatTokens.length < targetLen) return null;

  const firstTarget = targetTokens[0];
  let matchCount = 0;

  for (let i = 0; i <= flatTokens.length - targetLen; i++) {
    if (flatTokens[i] !== firstTarget) continue;

    let matched = true;
    for (let j = 1; j < targetLen; j++) {
      if (flatTokens[i + j] !== targetTokens[j]) {
        matched = false;
        break;
      }
    }

    if (matched) {
      if (matchCount === occurrence) {
        const startRowIdx = flatEventIdx[i];
        const endRowIdx = flatEventIdx[i + targetLen - 1];
        const matchedIds = rows.slice(startRowIdx, endRowIdx + 1).map((r) => r.id);

        const placeholders = matchedIds.map(() => "?").join(", ");
        const fullRows = file.db
          .prepare(`SELECT * FROM events WHERE id IN (${placeholders})`)
          .all(...matchedIds) as Record<string, unknown>[];

        const byId = new Map<string, EventInterval>();
        for (const r of fullRows) {
          const ev: EventInterval = {
            id: String(r.id),
            asset_id: String(r.asset_id),
            kind: String(r.kind),
            label: String(r.label),
            in: { num: Number(r.in_num), den: Number(r.in_den) },
            out: { num: Number(r.out_num), den: Number(r.out_den) },
            meta: parseJsonMeta(r.meta),
          };
          byId.set(ev.id, ev);
        }

        const events = matchedIds.map((id) => byId.get(id)!);
        return {
          startEventId: events[0].id,
          endEventId: events[events.length - 1].id,
          events,
        };
      }
      matchCount++;
      i += targetLen - 1; // Advance past matched phrase (non-overlapping)
    }
  }

  return null;
}
