/**
 * Running-work protection (REL2-01, REL2-02, REL2-03): the page's half of the one policy that
 * decides whether an operation that would end terminal sessions may go ahead. The backend half,
 * and the full description, is `src-tauri/src/running_work.rs`.
 *
 * - A live session is idle (at its prompt), running (a command is running in it) or unknown
 *   (Kai could not tell). Unknown is never taken to mean idle: it is protected like running work.
 * - Nothing at risk: the operation goes ahead at once, with no question.
 * - Work at risk: the user is asked. Cancel leaves everything as it was. Confirm checks again
 *   first: if work started while the question was open, the user is asked again about it.
 * - The backend checks once more where it can (an update launch, a quit) and refuses an
 *   operation whose confirmation does not cover the work at risk at that moment.
 *
 * Every operation goes through {@link runProtected}, so shell switching, closing, updating and
 * quitting cannot each grow their own idea of what is safe.
 */

/** The live sessions an operation would end, sorted by what they are doing. */
export interface WorkReport {
  /** How many live sessions were looked at, idle ones included. */
  sessions: number;
  /** Sessions with a command running. */
  running: string[];
  /** Sessions whose state could not be determined. */
  unknown: string[];
}

/** The overall state of a report, worst first: running work outranks unknown state. */
export type WorkState = "none" | "idle" | "running" | "unknown";

export const NO_WORK: WorkReport = Object.freeze({ sessions: 0, running: [], unknown: [] });

/**
 * Stands for "every session" when the check itself failed and the sessions could not even be
 * listed: nothing is known, so everything is protected.
 */
export const ALL_SESSIONS = "*";

export function workState(report: WorkReport): WorkState {
  if (report.running.length > 0) return "running";
  if (report.unknown.length > 0) return "unknown";
  return report.sessions > 0 ? "idle" : "none";
}

/** Whether ending these sessions could end someone's work. */
export function isAtRisk(report: WorkReport): boolean {
  return report.running.length > 0 || report.unknown.length > 0;
}

/** The sessions a confirmation has to cover: running ones, then unknown ones. */
export function atRiskIds(report: WorkReport): string[] {
  return [...report.running, ...report.unknown];
}

/**
 * Whether a confirmation given for `acknowledged` still covers `report`: every session at risk
 * now is one the user agreed to end. Work that finished meanwhile needs no new question.
 */
export function coveredBy(report: WorkReport, acknowledged: readonly string[]): boolean {
  const agreed = new Set(acknowledged);
  return atRiskIds(report).every((id) => agreed.has(id));
}

/** A report for when the check failed: every one of `ids` is unknown (never idle). */
export function unknownReport(ids: readonly string[]): WorkReport {
  return { sessions: ids.length, running: [], unknown: [...ids] };
}

function isReport(value: unknown): value is WorkReport {
  const r = value as WorkReport | null;
  return (
    !!r &&
    typeof r === "object" &&
    typeof r.sessions === "number" &&
    Array.isArray(r.running) &&
    Array.isArray(r.unknown) &&
    r.running.every((id) => typeof id === "string") &&
    r.unknown.every((id) => typeof id === "string")
  );
}

/**
 * Checks `ids` (or, without `ids`, every session in every window) with `query`. A failing or
 * malformed answer protects everything that was asked about; it never reports "idle".
 */
export async function checkWork(
  query: (ids?: string[]) => Promise<unknown>,
  ids?: readonly string[]
): Promise<WorkReport> {
  if (ids && ids.length === 0) return NO_WORK;
  try {
    const report = await query(ids ? [...ids] : undefined);
    if (isReport(report)) return report;
  } catch {
    // Falls through: unknown.
  }
  return ids ? unknownReport(ids) : unknownReport([ALL_SESSIONS]);
}

/** Start of the backend's "ask the user, then try again" error (`WORK_AT_RISK_PREFIX`). */
export const WORK_AT_RISK_PREFIX = "work-at-risk:";

/** The report inside a backend refusal, or null when `err` is some other error. */
export function parseWorkAtRisk(err: unknown): WorkReport | null {
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : null;
  if (!text) return null;
  const at = text.indexOf(WORK_AT_RISK_PREFIX);
  if (at < 0) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(at + WORK_AT_RISK_PREFIX.length));
    return isReport(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** What happened to a protected operation. */
export type ProtectedOutcome =
  /** It ran. */
  | "done"
  /** The user said no: nothing was touched. */
  | "cancelled"
  /** Another protected operation is being decided right now: this request was dropped. */
  | "busy";

/** One protected operation, as {@link runProtected} needs it. */
export interface ProtectedOperation<T> {
  /** The state now, of exactly the sessions the operation would end. */
  check: () => Promise<WorkReport>;
  /** Puts the question to the user; resolves true for "go ahead". */
  ask: (report: WorkReport) => Promise<boolean>;
  /**
   * Runs the operation, given the sessions the user agreed to end (empty when nothing was at
   * risk). When the backend refuses because more work is at risk now (its error carries
   * {@link WORK_AT_RISK_PREFIX}), the user is asked again. Any other error is passed on.
   */
  proceed: (acknowledged: string[]) => Promise<T>;
}

/** How many times a question is put again before giving up (work keeps starting). */
const MAX_ROUNDS = 4;

/**
 * The shared policy, as one function. Never runs `proceed` while work the user has not agreed
 * to end is at risk; never asks when nothing is at risk.
 */
export async function runProtected<T>(
  op: ProtectedOperation<T>
): Promise<{ outcome: "done"; value: T } | { outcome: "cancelled" }> {
  let report = await op.check();
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let acknowledged: string[] = [];
    if (isAtRisk(report)) {
      if (!(await op.ask(report))) return { outcome: "cancelled" };
      acknowledged = atRiskIds(report);
      // The question may have been open for a while: look again before acting.
      const now = await op.check();
      if (!coveredBy(now, acknowledged)) {
        report = now;
        continue;
      }
    }
    try {
      return { outcome: "done", value: await op.proceed(acknowledged) };
    } catch (err) {
      const refused = parseWorkAtRisk(err);
      if (!refused) throw err;
      report = refused;
    }
  }
  // Work keeps starting faster than it can be confirmed: leave everything as it is.
  return { outcome: "cancelled" };
}

/** How the question counts what would be ended. */
export function describeWork(running: number, unknown: number): string {
  const parts: string[] = [];
  if (running > 0) {
    parts.push(
      running === 1
        ? "a command that is still running"
        : `${running} commands that are still running`
    );
  }
  if (unknown > 0) {
    parts.push(
      unknown === 1
        ? "a terminal Kai could not check for running commands"
        : `${unknown} terminals Kai could not check for running commands`
    );
  }
  return parts.join(", and ");
}
