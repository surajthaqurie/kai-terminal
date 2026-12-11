/**
 * Listeners that are registered asynchronously (Tauri `listen`, window events, the Shared Agent
 * and music mini-window channels) and must all be removed together when a component unmounts.
 *
 * Registration returns a promise of the "unlisten" function, so an effect can be cleaned up
 * BEFORE a listener exists. Every such effect used to carry its own copy of the same
 * `cancelled` flag dance (twelve of them), several without handling a failed registration.
 * This is that copy, once:
 * - a listener that arrives after {@link ListenerGroup.dispose} is removed at once, so a quick
 *   unmount never leaks one (it would keep firing into a dead component);
 * - removing a listener never throws out of a cleanup (it may already be gone);
 * - a failed registration rejects the promise `add` returns, for a caller that needs to know
 *   (`ptyStreamSubscription` waits for its listeners), and is otherwise not reported as an
 *   unhandled rejection: the effect simply has no listener, as it would outside the desktop app.
 */
export type Unlisten = () => void;

export interface ListenerGroup {
  /**
   * Keeps the listener `registration` resolves to, or removes it at once if the group is already
   * disposed. Anything that is not a function (a stub returning nothing) is ignored.
   */
  add(this: void, registration: Promise<Unlisten | void> | Unlisten | void): Promise<void>;
  /** Removes every listener, now or as soon as it is registered. Safe to call more than once. */
  dispose(this: void): void;
  /** Whether {@link dispose} has been called. */
  readonly disposed: boolean;
}

function removeQuietly(unlisten: Unlisten): void {
  try {
    unlisten();
  } catch {
    // Already removed (or its window is gone): nothing left to undo.
  }
}

export function createListenerGroup(): ListenerGroup {
  let disposed = false;
  const active: Unlisten[] = [];
  return {
    add(registration) {
      const kept = Promise.resolve(registration).then((unlisten) => {
        if (typeof unlisten !== "function") return;
        if (disposed) removeQuietly(unlisten);
        else active.push(unlisten);
      });
      // A caller that ignores the result must not get an unhandled rejection; one that awaits
      // it still sees the failure.
      kept.catch(() => {});
      return kept;
    },
    dispose() {
      disposed = true;
      for (const unlisten of active.splice(0)) removeQuietly(unlisten);
    },
    get disposed() {
      return disposed;
    },
  };
}
