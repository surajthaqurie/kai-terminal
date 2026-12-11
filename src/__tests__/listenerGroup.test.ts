import { describe, expect, it, vi } from "vitest";
import { createListenerGroup } from "../services/listenerGroup";

/** A registration the test resolves (or rejects) when it chooses. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createListenerGroup", () => {
  it("keeps listeners until dispose, then removes each once", async () => {
    const group = createListenerGroup();
    const a = vi.fn();
    const b = vi.fn();
    await group.add(Promise.resolve(a));
    await group.add(b);
    expect(a).not.toHaveBeenCalled();

    group.dispose();
    group.dispose();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(group.disposed).toBe(true);
  });

  it("removes a listener that is registered after dispose (unmount before listen resolved)", async () => {
    const group = createListenerGroup();
    const late = deferred<() => void>();
    const added = group.add(late.promise);
    group.dispose();

    const unlisten = vi.fn();
    late.resolve(unlisten);
    await added;
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("ignores registrations that resolve to nothing (stubs outside the desktop app)", async () => {
    const group = createListenerGroup();
    await expect(group.add(Promise.resolve(undefined))).resolves.toBeUndefined();
    await expect(group.add(undefined)).resolves.toBeUndefined();
    expect(() => group.dispose()).not.toThrow();
  });

  it("reports a failed registration to a caller that awaits it, without an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const group = createListenerGroup();
      const failing = deferred<() => void>();
      void group.add(failing.promise); // ignored, like an effect does
      const awaited = group.add(Promise.reject(new Error("listen failed")));
      failing.reject(new Error("no event bus"));
      await expect(awaited).rejects.toThrow("listen failed");
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
      // The group still works for the listeners that did register.
      const ok = vi.fn();
      await group.add(ok);
      group.dispose();
      expect(ok).toHaveBeenCalledTimes(1);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("never throws out of dispose when a listener is already gone", async () => {
    const group = createListenerGroup();
    const throwing = vi.fn(() => {
      throw new Error("already removed");
    });
    const after = vi.fn();
    await group.add(throwing);
    await group.add(after);
    expect(() => group.dispose()).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
  });

  it("removes a late listener quietly even if removing it throws", async () => {
    const group = createListenerGroup();
    group.dispose();
    await expect(
      group.add(
        Promise.resolve(() => {
          throw new Error("gone");
        })
      )
    ).resolves.toBeUndefined();
  });
});
