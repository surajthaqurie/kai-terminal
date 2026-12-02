// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { useBackdropDismiss } from "../hooks/useBackdropDismiss";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Modal({ onClose }: { onClose: () => void }) {
  const backdrop = useBackdropDismiss(onClose);
  return (
    <div className="modal-backdrop" {...backdrop}>
      <div className="dialog">
        <div className="modal-header">Title</div>
      </div>
    </div>
  );
}

let host: HTMLDivElement;
let root: Root;
const onClose = vi.fn();

const press = (el: Element) =>
  el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
const click = (el: Element) => el.dispatchEvent(new MouseEvent("click", { bubbles: true }));

beforeEach(async () => {
  onClose.mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<Modal onClose={onClose} />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("useBackdropDismiss", () => {
  it("closes on a press and click that both happen on the backdrop", async () => {
    const backdrop = host.querySelector(".modal-backdrop")!;
    await act(async () => {
      press(backdrop);
      click(backdrop);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays open when the press started inside the dialog (a drag or resize ending outside)", async () => {
    const backdrop = host.querySelector(".modal-backdrop")!;
    await act(async () => {
      press(host.querySelector(".modal-header")!);
      click(backdrop);
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays open on a click inside the dialog", async () => {
    await act(async () => {
      press(host.querySelector(".modal-header")!);
      click(host.querySelector(".modal-header")!);
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("forgets an earlier backdrop press once a click has been handled", async () => {
    const backdrop = host.querySelector(".modal-backdrop")!;
    await act(async () => {
      press(backdrop);
      click(host.querySelector(".modal-header")!);
      click(backdrop);
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});
