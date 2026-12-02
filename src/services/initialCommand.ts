/**
 * Typing a command into a freshly started shell (the dependency setup's Install
 * buttons). Input sent before the shell is ready can be eaten or echoed twice by
 * line editors (PSReadLine, zsh plugins, an instant prompt), so the command waits
 * until the shell has printed something and then stayed quiet briefly: its prompt
 * is up. A shell that prints nothing still gets the command after `maxMs`.
 */

export interface QuietWaitOptions {
  /** Silence after the last output that counts as "prompt is up". */
  quietMs?: number;
  /** Give up waiting and type anyway. */
  maxMs?: number;
  /** Poll interval. */
  stepMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Resolves once output was seen and then `quietMs` passed without more, or after
 * `maxMs`. `lastOutputAt()` returns the time of the latest output (0 = none yet).
 * Resolves `false` when `isCurrent()` turns false (the pane restarted or closed).
 */
export async function waitForShellQuiet(
  lastOutputAt: () => number,
  isCurrent: () => boolean,
  opts: QuietWaitOptions = {}
): Promise<boolean> {
  const quietMs = opts.quietMs ?? 400;
  const maxMs = opts.maxMs ?? 5000;
  const stepMs = opts.stepMs ?? 50;
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  for (;;) {
    if (!isCurrent()) return false;
    const t = now();
    const last = lastOutputAt();
    if (last > 0 && t - last >= quietMs) return true;
    if (t - started >= maxMs) return true;
    await sleep(stepMs);
  }
}

/** The bytes that type `command` and press Enter: one line, no control characters. */
export function commandKeystrokes(command: string): string | null {
  const line = command.trim();
  if (!line) return null;
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return `${line}\r`;
}
