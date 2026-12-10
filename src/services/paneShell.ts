import type { ShellProfile } from "../types/terminal";
import { withSkipProfileArgs } from "./shellArgs";
import { workState, type WorkReport } from "./runningWork";

/** Footer label for a shell: its name, minus the marker a custom path adds. */
export function shellLabel(shell: ShellProfile): string {
  return shell.name.replace(/ \(custom\)$/, "") + (shell.is_wsl ? " (WSL)" : "");
}

/** Same binary regardless of slash style or Windows letter case. */
export function sameShellPath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => p.trim().replace(/\\/g, "/").toLowerCase();
  return norm(a) === norm(b);
}

/**
 * The shell a pane runs. A pane remembers only the binary it was opened with
 * (`shellPath`, also what a saved session restores), so this maps it back to a
 * full profile (name, args, WSL flag):
 * - no recorded shell, or one no longer installed -> the app-wide shell
 *   (`fallback`, which already carries the custom path and fast-launch flags);
 * - the app-wide shell's own binary -> `fallback` itself;
 * - any other detected shell -> that profile, with the fast-launch flags applied.
 */
export function resolvePaneShell(
  shellPath: string | undefined,
  shells: ShellProfile[],
  fallback: ShellProfile | undefined,
  skipProfile: boolean
): ShellProfile | undefined {
  if (!shellPath) return fallback;
  if (fallback && sameShellPath(fallback.path, shellPath)) return fallback;
  const profile = shells.find((s) => sameShellPath(s.path, shellPath));
  return profile ? withSkipProfileArgs(profile, skipProfile) : fallback;
}

/**
 * The shell new terminals use: the configured default if it is detected, else
 * the system's default, else the first detected shell. An empty or unknown
 * configured id therefore means "System Default" at startup AND when saved.
 */
export function pickDefaultShell(
  shells: ShellProfile[],
  configuredId: string | undefined
): ShellProfile | undefined {
  return shells.find((s) => s.id === configuredId) || shells.find((s) => s.is_default) || shells[0];
}

/**
 * How the footer picker switches a terminal's shell (REL2-01), given what its session is doing
 * now (`services/runningWork.ts`) and whether the pane still shows the session that was checked.
 *
 * - `"in-place"`: the shell is idle at its prompt (or has already gone): the terminal restarts
 *   in the chosen shell, same pane, same folder, its output kept on screen.
 * - `"beside"`: a command is running, Kai could not tell, or the pane's session changed while
 *   it was being checked. The terminal is left alone and the chosen shell opens next to it.
 *
 * Switching therefore never ends running work and never needs a question.
 */
export function shellSwitchPlan(report: WorkReport, sameSession: boolean): "in-place" | "beside" {
  if (!sameSession) return "beside";
  const state = workState(report);
  return state === "idle" || state === "none" ? "in-place" : "beside";
}
