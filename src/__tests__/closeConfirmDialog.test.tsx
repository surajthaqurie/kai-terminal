// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { CloseConfirmDialog } from "../components/CloseConfirmDialog";
import type { PendingClose } from "../hooks/useCloseGuard";
import { describeClose, type CloseKind } from "../services/closeGuard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const pending = (kind: CloseKind, extra: Partial<PendingClose> = {}): PendingClose => ({
  ...describeClose(kind, 3),
  kind,
  stopping: [
    { id: "t1", title: "api-server", color: "blue", running: 2 },
    { id: "t2", title: "db", running: 1 },
  ],
  confirm: vi.fn(),
  cancel: vi.fn(),
  ...extra,
});

const render = (p: PendingClose) =>
  act(async () => root.render(<CloseConfirmDialog pending={p} />));
const dialog = () => host.querySelector<HTMLElement>('[role="alertdialog"]')!;
const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("CloseConfirmDialog", () => {
  it("is an alert dialog described by its message, with no icon in the header", async () => {
    await render(pending("window"));
    const describedBy = dialog().getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain("still running");
    expect(dialog().querySelector(".modal-header svg:not(.lucide-x)")).toBeNull();
  });

  it("focuses Cancel, the safe answer", async () => {
    await render(pending("tab"));
    expect(document.activeElement).toBe(button("Cancel"));
  });

  it("names every tab whose commands would stop, with how many each runs", async () => {
    await render(pending("window"));
    const rows = [...host.querySelectorAll(".close-confirm-item")].map((r) => r.textContent);
    expect(rows).toEqual(["api-server2 running commands", "db1 running command"]);
  });

  it("leaves the list out for a pane close (it is inside the tab in view)", async () => {
    await render(pending("pane"));
    expect(host.querySelector(".close-confirm-list")).toBeNull();
  });

  it("labels the destructive button with its verb and wires both answers", async () => {
    const p = pending("workspace");
    await render(p);
    await act(async () => button("Load workspace").click());
    expect(p.confirm).toHaveBeenCalledTimes(1);
    await act(async () => button("Cancel").click());
    expect(p.cancel).toHaveBeenCalledTimes(1);
  });
});
