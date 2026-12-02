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
    const swatches = Array.from(container.querySelectorAll(".tab-color-swatch"));
    // 1 default swatch + every preset; Custom is its own button below them.
    expect(swatches).toHaveLength(TAB_COLOR_PRESETS.length + 1);
    const custom = container.querySelector(".tab-color-custom");
    expect(custom?.getAttribute("aria-label")).toBe("Custom tab color");
    expect(custom?.classList.contains("tab-color-swatch")).toBe(false);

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

  it("Custom opens Kai's own picker in the menu, previews live and applies the colour", async () => {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { TabBar } = await import("../components/TabBar");
    localStorage.clear();

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const calls: Array<{ id: string; color: string | undefined }> = [];
    const render = (color?: string) =>
      root.render(
        React.createElement(TabBar, {
          tabs: [makeTab("t1", "Terminal 1", color)],
          activeTabId: "t1",
          onSelectTab: () => {},
          onCloseTab: () => {},
          onNewTab: () => {},
          onSetTabColor: (id: string, c: string | undefined) => {
            calls.push({ id, color: c });
          },
        })
      );
    await React.act(async () => render());

    const tabEl = () => container.querySelector('[data-tab-id="t1"]') as HTMLElement;
    const openMenu = async () => {
      await React.act(async () => {
        tabEl().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
      return container.querySelector<HTMLButtonElement>(".tab-color-custom")!;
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
    const custom = await openMenu();
    expect(custom.textContent).toContain("Custom");
    await React.act(async () => custom.click());
    expect(container.querySelector(".tab-context-menu")).not.toBeNull();
    expect(container.querySelector(".tab-color-picker")).not.toBeNull();
    expect(custom.getAttribute("aria-expanded")).toBe("true");

    // Typing a colour shows it on the tab right away, without saving it yet.
    await typeHex("123abc");
    expect(tabEl().style.getPropertyValue("--tab-color")).toBe("#123abc");
    expect(calls).toEqual([]);

    // Cancel puts the tab back as it was.
    await React.act(async () =>
      container.querySelector<HTMLButtonElement>(".tab-color-actions .btn-secondary")!.click()
    );
    expect(container.querySelector(".tab-color-picker")).toBeNull();
    expect(tabEl().classList.contains("has-color")).toBe(false);

    // Apply saves it, closes the menu and remembers it as a recent colour.
    await React.act(async () => custom.click());
    await typeHex("#123ABC");
    await React.act(async () =>
      container.querySelector<HTMLButtonElement>(".tab-color-actions .btn-primary")!.click()
    );
    expect(calls).toEqual([{ id: "t1", color: "#123abc" }]);
    expect(container.querySelector(".tab-context-menu")).toBeNull();

    // A custom colour shows on the Custom button and in the heading, and is offered as recent.
    await React.act(async () => render("#123abc"));
    const again = await openMenu();
    expect(again.getAttribute("aria-pressed")).toBe("true");
    expect(again.title).toContain("#123abc");
    expect(container.querySelector(".tab-color-current")!.textContent).toContain("#123abc");
    await React.act(async () => again.click());
    expect(container.querySelector('[aria-label="Recent colour #123abc"]')).not.toBeNull();

    // Escape closes only the picker; the menu stays open.
    await typeHex("#ff0000");
    await React.act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".tab-color-picker")).toBeNull();
    expect(container.querySelector(".tab-context-menu")).not.toBeNull();
    expect(tabEl().style.getPropertyValue("--tab-color")).toBe("#123abc");

    root.unmount();
    container.remove();
  });
});
