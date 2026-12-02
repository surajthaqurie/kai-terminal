// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { folderNameOf, MAX_TAB_TITLE, RenameTabDialog } from "../components/RenameTabDialog";
import type { TerminalTab } from "../types/terminal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const makeTab = (extra: Partial<TerminalTab> = {}): TerminalTab => ({
  id: "t1",
  title: "Terminal 1",
  status: "connected",
  panes: [{ id: "p1", status: "connected", cwd: "C:\\code\\kai-terminal" }],
  activePaneId: "p1",
  splitDirection: "none",
  ...extra,
});

let host: HTMLDivElement;
let root: Root;
const onRename = vi.fn();
const onClose = vi.fn();

const render = (tab = makeTab()) =>
  act(async () => root.render(<RenameTabDialog tab={tab} onRename={onRename} onClose={onClose} />));
const input = () => host.querySelector<HTMLInputElement>("#rename-session-input")!;
const save = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const type = (value: string) =>
  act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
const submit = () =>
  act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

beforeEach(() => {
  onRename.mockReset();
  onClose.mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("folderNameOf", () => {
  it("takes the last segment of Windows and POSIX paths", () => {
    expect(folderNameOf("C:\\code\\kai-terminal\\")).toBe("kai-terminal");
    expect(folderNameOf("/home/me/api")).toBe("api");
    expect(folderNameOf("C:\\")).toBe("");
    expect(folderNameOf(undefined)).toBe("");
  });
});

describe("RenameTabDialog", () => {
  it("labels the field and counts characters", async () => {
    await render();
    expect(host.querySelector(`label[for="rename-session-input"]`)?.textContent).toBe(
      "Session name"
    );
    expect(host.querySelector(".dialog-count")?.textContent).toBe(`10/${MAX_TAB_TITLE}`);
  });

  it("saves a trimmed name with Enter (form submit) and closes", async () => {
    await render();
    await type("  Build  ");
    await submit();
    expect(onRename).toHaveBeenCalledWith("t1", "Build");
    expect(onClose).toHaveBeenCalled();
  });

  it("does not rename when the name is unchanged", async () => {
    await render();
    await submit();
    expect(onRename).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("an empty name resets to the folder name (the button says so)", async () => {
    await render();
    await type("   ");
    expect(save().textContent).toBe("Reset name");
    expect(host.querySelector(".dialog-help")?.textContent).toContain("kai-terminal");
    await submit();
    expect(onRename).toHaveBeenCalledWith("t1", "kai-terminal");
  });

  it("with no known folder an empty name cannot be saved", async () => {
    await render(makeTab({ panes: [{ id: "p1", status: "connected" }] }));
    await type("");
    expect(save().disabled).toBe(true);
    await submit();
    expect(onRename).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a name over the limit shows an error and disables Save", async () => {
    await render();
    await type("x".repeat(MAX_TAB_TITLE + 1));
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/40 characters/);
    expect(save().disabled).toBe(true);
    await submit();
    expect(onRename).not.toHaveBeenCalled();
  });

  it("Cancel closes without renaming", async () => {
    await render();
    await type("Other");
    const cancel = [...host.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!;
    await act(async () => cancel.click());
    expect(onRename).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});
