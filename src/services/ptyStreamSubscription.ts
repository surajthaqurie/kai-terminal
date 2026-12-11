/**
 * A terminal pane's subscription to the backend's PTY event streams (output, exit, folder
 * change). ARCH2-01: lifted out of the TerminalView mount effect so its lifecycle is tested
 * directly (src/__tests__/ptyStreamSubscription.test.ts).
 *
 * The listeners are global Tauri event listeners created asynchronously. Two rules this keeps:
 * - `ready` resolves only once all three exist: a shell must not start before that, or its
 *   first prompt is emitted to nobody (REL-09);
 * - `dispose()` called BEFORE a listener has been created still removes it once it arrives.
 *   Without that, a pane unmounted quickly leaked all three listeners, so tab churn grew memory
 *   and handled output twice.
 */
import type { PtyExitPayload, PtyOutputPayload } from "../types/terminal";
import { createListenerGroup, type Unlisten } from "./listenerGroup";

/** Where the events come from: `ptyService` in the app. */
export interface PtyStreamSource {
  onPtyOutput(callback: (payload: PtyOutputPayload) => void): Promise<Unlisten>;
  onPtyExit(callback: (payload: PtyExitPayload) => void): Promise<Unlisten>;
  onPtyCwd(callback: (payload: { id: string; cwd: string }) => void): Promise<Unlisten>;
}

/** What the pane does with each event (it routes by session id itself). */
export interface PtyStreamHandlers {
  output(payload: PtyOutputPayload): void;
  exit(payload: PtyExitPayload): void;
  cwd(payload: { id: string; cwd: string }): void;
}

export interface PtyStreamSubscription {
  /** Resolves once every listener exists; rejects if one could not be created. */
  ready: Promise<unknown>;
  /** Removes every listener, now or as soon as it is created. Safe to call more than once. */
  dispose(): void;
}

export function subscribePtyStreams(
  source: PtyStreamSource,
  handlers: PtyStreamHandlers
): PtyStreamSubscription {
  // Late listeners are removed on arrival and removal never throws: see `listenerGroup`.
  const listeners = createListenerGroup();
  const ready = Promise.all([
    listeners.add(source.onPtyOutput((payload) => handlers.output(payload))),
    listeners.add(source.onPtyExit((payload) => handlers.exit(payload))),
    listeners.add(source.onPtyCwd((payload) => handlers.cwd(payload))),
  ]);

  return {
    ready,
    dispose: () => listeners.dispose(),
  };
}
