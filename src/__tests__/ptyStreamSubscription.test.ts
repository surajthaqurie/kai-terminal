/**
 * A pane's subscription to the PTY event streams (src/services/ptyStreamSubscription.ts):
 * readiness before a shell may start (REL-09), and no leaked global listener when a pane goes
 * away before its listeners exist.
 */
import { describe, it, expect, vi } from "vitest";
import {
  subscribePtyStreams,
  type PtyStreamHandlers,
  type PtyStreamSource,
} from "../services/ptyStreamSubscription";

type Kind = "output" | "exit" | "cwd";

/** A stand-in for `ptyService` whose listeners are created when the test says so. */
function controllableSource() {
  const pending = new Map<
    Kind,
    { resolve: (u: () => void) => void; reject: (e: unknown) => void }
  >();
  const callbacks = new Map<Kind, (payload: never) => void>();
  const removed: Kind[] = [];
  const listen = (kind: Kind) => (callback: (payload: never) => void) =>
    new Promise<() => void>((resolve, reject) => {
      callbacks.set(kind, callback);
      pending.set(kind, { resolve, reject });
    });
  const source = {
    onPtyOutput: listen("output"),
    onPtyExit: listen("exit"),
    onPtyCwd: listen("cwd"),
  } as unknown as PtyStreamSource;
  return {
    source,
    removed,
    /** Creates the listener for `kind` (as Tauri's `listen` resolving). */
    create(kind: Kind) {
      pending.get(kind)!.resolve(() => removed.push(kind));
    },
    fail(kind: Kind, error: unknown) {
      pending.get(kind)!.reject(error);
    },
    emit(kind: Kind, payload: unknown) {
      callbacks.get(kind)!(payload as never);
    },
  };
}

const handlers = () =>
  ({
    output: vi.fn(),
    exit: vi.fn(),
    cwd: vi.fn(),
  }) satisfies PtyStreamHandlers;

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("subscribePtyStreams", () => {
  it("is ready only once all three listeners exist", async () => {
    const src = controllableSource();
    const sub = subscribePtyStreams(src.source, handlers());
    let ready = false;
    void sub.ready.then(() => {
      ready = true;
    });
    src.create("output");
    src.create("exit");
    await settle();
    expect(ready).toBe(false);
    src.create("cwd");
    await settle();
    expect(ready).toBe(true);
  });

  it("delivers each stream's events to its handler", async () => {
    const src = controllableSource();
    const h = handlers();
    const sub = subscribePtyStreams(src.source, h);
    (["output", "exit", "cwd"] as const).forEach((k) => src.create(k));
    await sub.ready;
    src.emit("output", { id: "a", data: "hi" });
    src.emit("exit", { id: "a", exit_code: 0 });
    src.emit("cwd", { id: "a", cwd: "/x" });
    expect(h.output).toHaveBeenCalledWith({ id: "a", data: "hi" });
    expect(h.exit).toHaveBeenCalledWith({ id: "a", exit_code: 0 });
    expect(h.cwd).toHaveBeenCalledWith({ id: "a", cwd: "/x" });
  });

  it("removes every listener on dispose", async () => {
    const src = controllableSource();
    const sub = subscribePtyStreams(src.source, handlers());
    (["output", "exit", "cwd"] as const).forEach((k) => src.create(k));
    await sub.ready;
    sub.dispose();
    expect(src.removed.sort()).toEqual(["cwd", "exit", "output"]);
    sub.dispose(); // twice is harmless and removes nothing again
    expect(src.removed).toHaveLength(3);
  });

  it("removes a listener created AFTER dispose (a pane closed while still subscribing)", async () => {
    const src = controllableSource();
    const sub = subscribePtyStreams(src.source, handlers());
    src.create("output");
    await settle();
    sub.dispose();
    expect(src.removed).toEqual(["output"]);
    // The other two arrive after the pane is gone: removed at once, never kept.
    src.create("exit");
    src.create("cwd");
    await sub.ready;
    expect(src.removed.sort()).toEqual(["cwd", "exit", "output"]);
  });

  it("rejects ready when a listener cannot be created (the pane then does not start a shell blind)", async () => {
    const src = controllableSource();
    const sub = subscribePtyStreams(src.source, handlers());
    src.create("output");
    src.fail("exit", new Error("listen refused"));
    src.create("cwd");
    await expect(sub.ready).rejects.toThrow("listen refused");
    sub.dispose();
    expect(src.removed.sort()).toEqual(["cwd", "output"]);
  });

  it("keeps removing the rest when one unlisten throws", async () => {
    const order: string[] = [];
    const source: PtyStreamSource = {
      onPtyOutput: async () => () => {
        order.push("output");
        throw new Error("already gone");
      },
      onPtyExit: async () => () => void order.push("exit"),
      onPtyCwd: async () => () => void order.push("cwd"),
    };
    const sub = subscribePtyStreams(source, handlers());
    await sub.ready;
    expect(() => sub.dispose()).not.toThrow();
    expect(order).toEqual(["output", "exit", "cwd"]);
  });
});
