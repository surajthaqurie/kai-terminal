// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import type { TerminalTab } from "../types/terminal";
import { TAB_COLOR_PRESETS } from "../components/TabBar";

function makeTab(id: string, title: string, color?: string): TerminalTab {
  return {
    id,
    title,
    color,
    status: "connected",
    panes: [{ id: `${id}-p1`, status: "connected" }],
    activePaneId: `${id}-p1`,
    splitDirection: "none",
    layout: { kind: "pane", paneId: `${id}-p1` },
  };
}

describe("TabBar tab color", () => {
  it("marks colored tabs so the active pill uses the custom color", async () => {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { TabBar } = await import("../components/TabBar");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const noop = () => {};

    await React.act(async () => {
      root.render(
        React.createElement(TabBar, {
          tabs: [makeTab("t1", "Terminal 1", "#f38ba8"), makeTab("t2", "Terminal 2")],
          activeTabId: "t1",
          onSelectTab: noop,
          onCloseTab: noop,
          onNewTab: noop,
        })
      );
    });

    const items = Array.from(container.querySelectorAll(".tab-item"));
    expect(items).toHaveLength(2);
    // Colored tab: has-color class + --tab-color var (drives the active pill). The
    // stored preset hex is painted as the current theme's colour of the same name.
    expect(items[0]?.classList.contains("has-color")).toBe(true);
    expect((items[0] as HTMLElement).style.getPropertyValue("--tab-color")).toBe(
      "var(--tab-color-red)"
    );
    // The colour lives in the top strip / active pill only; no separate dot.
    expect(container.querySelector(".tab-color-dot")).toBeNull();
    // Plain tab: no marker.
    expect(items[1]?.classList.contains("has-color")).toBe(false);

    root.unmount();
    container.remove();
  });

  it("offers every preset plus a clear-to-default swatch and Custom in the context menu", async () => {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { TabBar } = await import("../components/TabBar");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const calls: Array<{ id: string; color: string | undefined }> = [];

    await React.act(async () => {
      root.render(
        React.createElement(TabBar, {
          tabs: [makeTab("t1", "Terminal 1")],
          activeTabId: "t1",
          onSelectTab: () => {},
          onCloseTab: () => {},
          onNewTab: () => {},
          onSetTabColor: (id: string, color: string | undefined) => {
            calls.push({ id, color });
          },
        })
      );
    });

    const tabEl = container.querySelector('[data-tab-id="t1"]') as HTMLElement;
    expect(tabEl).not.toBeNull();
    await React.act(async () => {
      tabEl.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const swatches = Array.from(
      container.querySelectorAll(".tab-color-swatches .tab-color-swatch")
    );
    // 1 default swatch + every preset on one line; Custom is its own swatch on the next.
    expect(swatches).toHaveLength(TAB_COLOR_PRESETS.length + 1);
    const custom = container.querySelector(".tab-color-custom");
    expect(custom?.getAttribute("aria-label")).toBe("Custom tab color");
    expect(custom?.closest(".tab-color-swatches")).toBeNull();

    // Pick the first preset.
    await React.act(async () => {
      (swatches[1] as HTMLElement).click();
    });
    expect(calls).toEqual([{ id: "t1", color: TAB_COLOR_PRESETS[0] }]);

    root.unmount();
    container.remove();
  });

  it("clearing a color calls back with undefined", async () => {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { TabBar } = await import("../components/TabBar");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const calls: Array<{ id: string; color: string | undefined }> = [];

    await React.act(async () => {
      root.render(
        React.createElement(TabBar, {
          tabs: [makeTab("t1", "Terminal 1", "#f38ba8")],
          activeTabId: "t1",
          onSelectTab: () => {},
          onCloseTab: () => {},
          onNewTab: () => {},
          onSetTabColor: (id: string, color: string | undefined) => {
            calls.push({ id, color });
          },
        })
      );
    });

    const tabEl = container.querySelector('[data-tab-id="t1"]') as HTMLElement;
    await React.act(async () => {
      tabEl.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const swatches = Array.from(container.querySelectorAll(".tab-color-swatch"));
    await React.act(async () => {
      (swatches[0] as HTMLElement).click();
    });
    expect(calls).toEqual([{ id: "t1", color: undefined }]);

    root.unmount();
    container.remove();
  });

  it("Custom opens Kai's own picker in the menu and every change applies at once", async () => {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { TabBar } = await import("../components/TabBar");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const calls: Array<{ id: string; color: string | undefined }> = [];
    let color: string | undefined;
    const render = () =>
      root.render(
        React.createElement(TabBar, {
          tabs: [makeTab("t1", "Terminal 1", color)],
          activeTabId: "t1",
          onSelectTab: () => {},
          onCloseTab: () => {},
          onNewTab: () => {},
          onSetTabColor: (id: string, c: string | undefined) => {
            calls.push({ id, color: c });
            color = c;
            render();
          },
        })
      );
    await React.act(async () => render());

    const tabEl = () => container.querySelector('[data-tab-id="t1"]') as HTMLElement;
    const custom = () => container.querySelector<HTMLButtonElement>(".tab-color-custom")!;
    const openMenu = async () => {
      await React.act(async () => {
        tabEl().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
      return custom();
    };
    const typeHex = async (value: string) => {
      const input = container.querySelector<HTMLInputElement>(".tab-color-hex")!;
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await React.act(async () => {
        setValue.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    // The system colour dialog is gone: Custom opens the picker inside the menu.
    expect(container.querySelector('input[type="color"]')).toBeNull();
    await openMenu();
    // A swatch of its own, on the line below the presets, showing Kai blue until one is picked.
    expect(custom().classList.contains("tab-color-swatch")).toBe(true);
    expect(custom().parentElement!.classList.contains("tab-color-swatches")).toBe(false);
    expect(
      custom().querySelector<HTMLElement>(".tab-color-custom-fill")!.style.backgroundColor
    ).toBe("rgb(137, 180, 250)");
    await React.act(async () => custom().click());
    expect(container.querySelector(".tab-context-menu")).not.toBeNull();
    expect(container.querySelector(".tab-color-picker")).not.toBeNull();
    expect(custom().getAttribute("aria-expanded")).toBe("true");

    // No Apply / Cancel and no Recent row.
    expect(container.querySelector(".tab-color-picker button")).toBeNull();
    expect(container.textContent).not.toContain("Recent");

    // Typing a colour applies it to the tab at once; the menu stays open for more changes.
    await typeHex("123abc");
    expect(calls).toEqual([{ id: "t1", color: "#123abc" }]);
    expect(tabEl().style.getPropertyValue("--tab-color")).toBe("#123abc");
    expect(container.querySelector(".tab-color-picker")).not.toBeNull();
    expect(custom().getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".tab-color-current")!.textContent).toContain("#123abc");

    // An arrow key on the hue bar applies too.
    const hue = container.querySelector<HTMLElement>(".tab-color-hue")!;
    await React.act(async () => {
      hue.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].color).not.toBe("#123abc");

    // Escape closes only the picker and keeps the applied colour.
    await React.act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".tab-color-picker")).toBeNull();
    expect(container.querySelector(".tab-context-menu")).not.toBeNull();
    expect(tabEl().style.getPropertyValue("--tab-color")).toBe(calls[1].color);

    // Enter in the hex field means done: the menu closes.
    await React.act(async () => custom().click());
    await typeHex("#ff0000");
    await React.act(async () => {
      container
        .querySelector<HTMLInputElement>(".tab-color-hex")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(calls[calls.length - 1].color).toBe("#ff0000");
    expect(container.querySelector(".tab-context-menu")).toBeNull();

    root.unmount();
    container.remove();
  });

  it("a drag on the colour square shows the colour live and applies it on release", async () => {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { TabBar } = await import("../components/TabBar");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const calls: Array<string | undefined> = [];
    await React.act(async () =>
      root.render(
        React.createElement(TabBar, {
          tabs: [makeTab("t1", "Terminal 1")],
          activeTabId: "t1",
          onSelectTab: () => {},
          onCloseTab: () => {},
          onNewTab: () => {},
          onSetTabColor: (_id: string, c: string | undefined) => calls.push(c),
        })
      )
    );
    const tabEl = container.querySelector('[data-tab-id="t1"]') as HTMLElement;
    await React.act(async () => {
      tabEl.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await React.act(async () =>
      container.querySelector<HTMLButtonElement>(".tab-color-custom")!.click()
    );

    const sv = container.querySelector<HTMLElement>(".tab-color-sv")!;
    sv.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 }) as DOMRect;
    const pointer = (type: string, x: number, y: number) => {
      const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperty(e, "pointerId", { value: 1 });
      return e;
    };
    await React.act(async () => {
      sv.dispatchEvent(pointer("pointerdown", 100, 0));
      sv.dispatchEvent(pointer("pointermove", 50, 50));
    });
    // Live on the tab, not applied yet.
    expect(calls).toEqual([]);
    expect(tabEl.style.getPropertyValue("--tab-color")).not.toBe("");
    const live = tabEl.style.getPropertyValue("--tab-color");
    await React.act(async () => {
      sv.dispatchEvent(pointer("pointerup", 50, 50));
    });
    expect(calls).toEqual([live]);

    root.unmount();
    container.remove();
  });
});
