// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DIM_PERCENT,
  DEFAULT_VOLUME,
  MUSIC_PREF_KEYS,
  PANEL_SIZE,
  clampDimPercent,
  loadDimPercent,
  loadPanelHeight,
  loadPanelWidth,
  loadPinned,
  loadVolume,
  resizedPanel,
  savePanelSize,
} from "../components/MusicPlayer/musicPanelPrefs";
import { MusicTrackRow } from "../components/MusicPlayer/MusicTrackRow";
import { MusicDimControl } from "../components/MusicPlayer/MusicDimControl";
import { useMusicPanelSize } from "../components/MusicPlayer/useMusicPanelSize";
import { MusicPanel } from "../components/MusicPlayer/MusicPanel";
import { trackFromVideo, videoThumbnail } from "../services/musicService";

/**
 * The parts lifted out of MusicPanel in Phase 5, tested directly: remembered preferences, the
 * panel's resize maths and hook, the shared track row, the dim control, and the panel's own
 * subscriptions being released on unmount. Playback itself is covered by the other music tests.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
const render = (el: ReactElement) => act(async () => root.render(el));

describe("musicPanelPrefs (remembered look and size)", () => {
  it("falls back to the defaults when nothing (or nothing valid) is saved", () => {
    expect(loadPinned()).toBe(false);
    expect(loadVolume()).toBe(DEFAULT_VOLUME);
    expect(loadDimPercent()).toBe(DEFAULT_DIM_PERCENT);
    localStorage.setItem(MUSIC_PREF_KEYS.dimPercent, "5"); // below the minimum
    expect(loadDimPercent()).toBe(DEFAULT_DIM_PERCENT);
    localStorage.setItem(MUSIC_PREF_KEYS.width, "120"); // narrower than the panel allows
    expect(loadPanelWidth(false)).toBe(PANEL_SIZE.defaultWidth);
    expect(loadPanelWidth(true)).toBe(PANEL_SIZE.expandedWidth);
  });

  it("reads saved values, clamping volume and raising an old too-small height", () => {
    localStorage.setItem(MUSIC_PREF_KEYS.pinned, "true");
    localStorage.setItem(MUSIC_PREF_KEYS.volume, "250");
    localStorage.setItem(MUSIC_PREF_KEYS.height, "330"); // allowed by older versions
    expect(loadPinned()).toBe(true);
    expect(loadVolume()).toBe(100);
    expect(loadPanelHeight()).toBe(PANEL_SIZE.minHeight);
    expect(clampDimPercent(3)).toBe(15);
    expect(clampDimPercent(300)).toBe(100);
  });

  it("saves the size and whether it counts as expanded", () => {
    savePanelSize(500, 600);
    expect(localStorage.getItem(MUSIC_PREF_KEYS.width)).toBe("500");
    expect(localStorage.getItem(MUSIC_PREF_KEYS.expanded)).toBe("true");
    savePanelSize(360, 540);
    expect(localStorage.getItem(MUSIC_PREF_KEYS.expanded)).toBe("false");
  });

  it("never throws when storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    expect(loadVolume()).toBe(DEFAULT_VOLUME);
    expect(() => savePanelSize(400, 400)).not.toThrow();
  });

  it("resizedPanel grows leftward/upward from a docked corner and stays within limits", () => {
    const start = { x: 1000, y: 700, width: 360, height: 540 };
    const viewport = { width: 1200, height: 800 };
    expect(resizedPanel("left", start, { x: 900, y: 0 }, viewport)).toEqual({
      width: 460,
      height: 540,
    });
    expect(resizedPanel("top", start, { x: 0, y: 600 }, viewport)).toEqual({
      width: 360,
      height: 640,
    });
    // Far beyond the window: capped by the viewport; far inward: floored at the minimum.
    expect(resizedPanel("corner", start, { x: -5000, y: -5000 }, viewport)).toEqual({
      width: 840,
      height: 754,
    });
    expect(resizedPanel("corner", start, { x: 5000, y: 5000 }, viewport)).toEqual({
      width: PANEL_SIZE.minWidth,
      height: PANEL_SIZE.minHeight,
    });
  });
});

describe("useMusicPanelSize", () => {
  function Panel() {
    const size = useMusicPanelSize();
    return createElement(
      "div",
      {
        id: "panel",
        "data-w": size.panelWidth,
        "data-h": size.panelHeight,
        "data-large": size.large,
      },
      createElement("button", { id: "expand", onClick: size.toggleExpand }),
      createElement("div", { id: "grip", onPointerDown: size.onResizeStart("left") })
    );
  }
  const panel = () => host.querySelector("#panel") as HTMLElement;

  it("expand / restore switches between the two sizes and remembers them", async () => {
    await render(createElement(Panel));
    expect(panel().dataset.w).toBe("360");
    await act(async () => (host.querySelector("#expand") as HTMLElement).click());
    expect(panel().dataset.w).toBe("520");
    expect(panel().dataset.large).toBe("true");
    expect(localStorage.getItem(MUSIC_PREF_KEYS.expanded)).toBe("true");
    await act(async () => (host.querySelector("#expand") as HTMLElement).click());
    expect(panel().dataset.w).toBe("360");
    expect(localStorage.getItem(MUSIC_PREF_KEYS.width)).toBe("360");
  });

  it("a drag resizes live, saves once on release, and stops listening afterwards", async () => {
    await render(createElement(Panel));
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const grip = host.querySelector("#grip") as HTMLElement;
    await act(async () => {
      grip.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientX: 800, clientY: 0 })
      );
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 700, clientY: 0 }));
    });
    expect(panel().dataset.w).toBe("460");
    expect(setItem).not.toHaveBeenCalled();
    await act(async () => window.dispatchEvent(new MouseEvent("pointerup")));
    expect(localStorage.getItem(MUSIC_PREF_KEYS.width)).toBe("460");
    await act(async () => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 100, clientY: 0 }));
    });
    expect(panel().dataset.w).toBe("460");
  });
});

describe("MusicTrackRow", () => {
  const song = trackFromVideo({ videoId: "abcdefghijk", title: "Song" });

  it("plays on click and marks the current song", async () => {
    const onPlay = vi.fn();
    await render(
      createElement(MusicTrackRow, { item: song, index: 2, isCurrent: true, list: "queue", onPlay })
    );
    const row = host.querySelector("button.music-track-item") as HTMLElement;
    expect(row.className).toContain("music-queue-item");
    expect(row.className).toContain("music-item-playing");
    expect(row.title).toBe("Restart this song");
    expect(row.querySelector(".music-item-index")?.textContent).toBe("3");
    expect(row.querySelector("img")?.getAttribute("src")).toBe(videoThumbnail("abcdefghijk"));
    expect(row.querySelector("[aria-label='Now playing']")).not.toBeNull();
    row.click();
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("a favorite plays from the keyboard, and its remove button does not play it", async () => {
    const onPlay = vi.fn();
    const onRemove = vi.fn();
    await render(
      createElement(MusicTrackRow, {
        item: { ...song, videoId: null },
        index: 0,
        isCurrent: false,
        list: "favorites",
        onPlay,
        onRemove,
      })
    );
    const row = host.querySelector("[role='button'].music-favorite-item") as HTMLElement;
    expect(row.querySelector(".music-item-thumb-placeholder")).not.toBeNull();
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    row.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(onPlay).toHaveBeenCalledTimes(2);
    (host.querySelector("button[aria-label='Remove Song from favorites']") as HTMLElement).click();
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onPlay).toHaveBeenCalledTimes(2);
  });
});

describe("MusicDimControl", () => {
  function setup(open: boolean) {
    const props = {
      open,
      onOpenChange: vi.fn(),
      isDimmed: false,
      dimPercent: 40,
      onEnable: vi.fn(),
      onDisable: vi.fn(),
      layoutKey: "360x540",
    };
    return { props, done: render(createElement(MusicDimControl, props)) };
  }

  it("the button toggles the popover; presets and the switch report the choice", async () => {
    const closed = setup(false);
    await closed.done;
    expect(document.querySelector(".music-dim-popover")).toBeNull();
    (host.querySelector("button[aria-label^='Dim player opacity']") as HTMLElement).click();
    expect(closed.props.onOpenChange).toHaveBeenCalledWith(true);

    const open = setup(true);
    await open.done;
    const popover = document.querySelector(".music-dim-popover") as HTMLElement;
    expect(popover.parentElement).toBe(document.body); // portalled: stays opaque
    (
      [...popover.querySelectorAll(".music-dim-preset-chip")].find(
        (b) => b.textContent === "60%"
      ) as HTMLElement
    ).click();
    expect(open.props.onEnable).toHaveBeenCalledWith(60);
    (popover.querySelector("button[aria-label='Turn off dimming']") as HTMLElement).click();
    expect(open.props.onDisable).toHaveBeenCalledTimes(1);
  });

  it("a press outside closes it; a press inside does not; unmount stops listening", async () => {
    const { props, done } = setup(true);
    await done;
    const popover = document.querySelector(".music-dim-popover") as HTMLElement;
    popover.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(props.onOpenChange).not.toHaveBeenCalled();
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(props.onOpenChange).toHaveBeenCalledWith(false);

    await act(async () => root.unmount());
    root = createRoot(host);
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(props.onOpenChange).toHaveBeenCalledTimes(1);
  });
});

describe("MusicPanel subscriptions", () => {
  it("removes every window listener it added when it unmounts", async () => {
    const added = new Map<string, number>();
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation((type, l, o) => {
      added.set(type, (added.get(type) ?? 0) + 1);
      add(type, l, o);
    });
    vi.spyOn(window, "removeEventListener").mockImplementation((type, l, o) => {
      added.set(type, (added.get(type) ?? 0) - 1);
      remove(type, l, o);
    });
    await render(createElement(MusicPanel, { startMuted: false, open: true, onClose: vi.fn() }));
    // Shortcuts and footer events, Escape, online/offline: all subscribed while mounted.
    expect([...added.values()].some((n) => n > 0)).toBe(true);
    await act(async () => root.unmount());
    root = createRoot(host);
    const leaked = [...added.entries()].filter(([, n]) => n !== 0);
    expect(leaked).toEqual([]);
  });

  it("restores its remembered preferences on mount", async () => {
    localStorage.setItem(MUSIC_PREF_KEYS.width, "500");
    localStorage.setItem(MUSIC_PREF_KEYS.dimmed, "true");
    localStorage.setItem(MUSIC_PREF_KEYS.pinned, "true");
    await render(createElement(MusicPanel, { startMuted: false, open: true, onClose: vi.fn() }));
    const dialog = host.querySelector(".music-panel") as HTMLElement;
    expect(dialog.style.width).toBe("500px");
    expect(dialog.className).toContain("is-dimmed");
    expect(host.querySelector("#kai-music-modal")?.className).toContain("pinned");
  });
});
