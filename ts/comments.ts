/**
 * Comments live in `revisions`: each one carries a full snapshot of the film as the reviewer saw it.
 * Later edits can move or delete the moment, and the comment still says exactly what it was about.
 */

import { RationalTime, type Rational } from "./rational.ts";
import { resolveFilm } from "./resolve.ts";
import type { Cutfile } from "./store.ts";
import type { MetaObject, RevisionSummary } from "./types.ts";

export interface AddCommentOptions {
  text: string;
  /** Film time in seconds, or an exact rational. Omit for a comment about the whole film. */
  at?: number | Rational | [number, number];
  /** Switch options the reviewer was watching, if not the defaults. */
  switches?: Record<string, string>;
  author?: string;
}

export function addComment(file: Cutfile, opts: AddCommentOptions): RevisionSummary {
  const text = opts.text.trim();
  if (!text) throw new Error("Comment text is empty");
  const plan = resolveFilm(file, { switches: opts.switches ?? {} });
  const watched = Object.fromEntries(plan.switches.map((s) => [s.switch_id, s.active_option]));
  for (const [id, option] of Object.entries(opts.switches ?? {})) {
    if (watched[id] !== option) {
      throw new Error(`Switch '${id}=${option}' is not part of this version of the film`);
    }
  }

  const comment: MetaObject = { switches: watched };
  if (opts.at !== undefined) {
    if (typeof opts.at === "number" && !Number.isFinite(opts.at)) throw new Error("Comment time must be a number of seconds");
    const at = typeof opts.at === "number" ? RationalTime.fromSeconds(opts.at) : RationalTime.from(opts.at);
    const seconds = at.toSeconds();
    if (!(seconds >= 0 && seconds <= plan.duration_seconds)) {
      throw new Error(`Comment time ${seconds}s is outside the film (0 to ${plan.duration_seconds}s)`);
    }
    comment.at = [Number(at.num), Number(at.den)];
  }
  return file.commitComment(text, opts.author ?? "", { comment });
}

/** Mark a comment as handled. Its text and snapshot stay in the file. */
export function resolveComment(file: Cutfile, id: string): RevisionSummary {
  const rev = file.getRevision(id);
  const comment = rev?.meta.comment;
  if (!rev || !comment || typeof comment !== "object") throw new Error(`Comment '${id}' not found`);
  const meta: MetaObject = { ...rev.meta, comment: { ...(comment as MetaObject), resolved: true } };
  file.db.prepare("UPDATE revisions SET meta = ? WHERE id = ?").run(JSON.stringify(meta), id);
  const { snapshot_json: _snapshot, ...summary } = rev;
  return { ...summary, meta };
}

/** One-line text for `cutfile log`. */
export function describeRevision(rev: RevisionSummary): string {
  const comment = rev.meta.comment as { at?: [number, number]; resolved?: boolean } | undefined;
  if (!comment || typeof comment !== "object") return rev.message;
  const where = Array.isArray(comment.at) ? ` at ${(comment.at[0] / comment.at[1]).toFixed(3)}s` : "";
  return `[${comment.resolved ? "resolved " : ""}comment${where}] ${rev.message}`;
}
