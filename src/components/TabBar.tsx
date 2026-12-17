import { CSSProperties, FC, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { SessionStatus, ShellProfile, TerminalTab } from "../types/terminal";
import { X, Plus, ChevronDown, LoaderCircle, CircleAlert, CircleSlash } from "lucide-react";
import { TAB_COLORS, tabColorName, tabColorValue } from "../theme/registry";
import { PopupMenu, type MenuEntry } from "./PopupMenu";
import { KaiMark } from "./KaiMark";
import { TabColorPicker } from "./TabColorPicker";
import { WindowControls } from "./WindowControls";
import { isTauriAvailable } from "../services/ptyService";
import { terminalWindowName } from "../services/terminalWindows";
import { useShortcutTitle } from "../hooks/useShortcutHints";
import { isMacPlatform } from "../services/shortcuts";

interface TabBarProps {
  /** The window's close button (asks first when commands are running). */
  onCloseWindow?: () => void;
  tabs: TerminalTab[];
  activeTabId: string;
  /** Unread Teams messages per tab id (`kai teams` running in it); shown as a badge. */
  unreadByTab?: Readonly<Record<string, number>>;
  onSelectTab: (id: string) => void;
  /**
   * A mouse click picked a tab: typing should land in its terminal, not on the
   * tab button. Keyboard roving (arrow keys) does not call this, so focus stays
   * in the tab strip while the user moves through it.
   */
  onTabClicked?: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewTab: () => void;
  onRenameTab?: (id: string, title: string) => void;
  onMoveTab?: (id: string, dir: -1 | 1) => void;
  onReorderTabs?: (fromId: string, toId: string) => void;
  /** Preferred reorder path: move tab to an absolute index. Works on all OSes. */
  onMoveTabToIndex?: (id: string, toIndex: number) => void;
  onSetTabColor?: (id: string, color: string | undefined) => void;
  /**
   * Move a tab, with its running shells, into a new window. Called when a tab is
   * dragged out of the strip and released (`screenX/Y` is where, for placing the
   * window), and from the tab's menu (no position). Needs at least two tabs.
   */
  onDetachTab?: (id: string, screenX?: number, screenY?: number) => void;
  /**
   * The other open terminal windows (labels). A tab can be moved into one of them
   * from its menu, or dragged out and dropped on it; with other windows open even
   * the only tab can be dragged out (its window then closes).
   */
  otherWindows?: readonly string[];
  /** A tab's menu opened: the moment `otherWindows` has to be up to date. */
  onTabMenuOpen?: () => void;
  /** Moves a tab, with its running shells, into another open window. */
  onMoveTabToWindow?: (id: string, target: string) => void;
  /** Moves every other window's tabs into this one. */
  onMergeAllWindows?: () => void;
  /** Shell profiles for the "+ ▾" picker; the picker is hidden without them. */
  shells?: ShellProfile[];
  selectedShellId?: string;
  onNewTabWithShell?: (shell: ShellProfile) => void;
  /** Right-hand header content, placed between the drag strip and the window controls. */
  children?: ReactNode;
}

const NO_WINDOWS: readonly string[] = [];

/** Stored tab colour values (hex keys kept for saved sessions); painted per theme. */
export const TAB_COLOR_PRESETS: ReadonlyArray<string> = TAB_COLORS.map((c) => c.key);

/** Where the custom picker starts when the tab has no custom colour yet (Kai blue). */
const DEFAULT_CUSTOM_COLOR = "#89b4fa";

/** Plain words for each session state, shown in the tab tooltip. */
const STATUS_TEXT: Record<SessionStatus, string> = {
  connecting: "starting",
  connected: "running",
  disconnected: "exited",
  error: "failed to start",
};

/**
 * Leading tab icon. Each state has its own shape (not only its own colour):
 * a spinner while the shell starts, an alert when it failed, a slashed circle
 * once it exited, the Kai logo while it runs (dimmed until the shell is started).
 */
function TabStatusIcon({ status, shown }: { status: SessionStatus; shown: boolean }) {
  const props = { size: 14, className: "tab-icon", "aria-hidden": true } as const;
  switch (status) {
    case "connecting":
      // A tab that is not on screen has not started its shell yet (hidden tabs start when first
      // shown, so ten restored tabs do not spawn ten shells at launch): show it as idle, not as
      // a spinner that would turn forever (FUNC-08).
      return shown ? (
        <LoaderCircle {...props} className="tab-icon tab-icon-spin" />
      ) : (
        <KaiMark {...props} className="tab-icon tab-icon-kai tab-icon-idle" />
      );
    case "error":
      return <CircleAlert {...props} />;
    case "disconnected":
      return <CircleSlash {...props} />;
    default:
      return <KaiMark {...props} className="tab-icon tab-icon-kai" />;
  }
}

interface MenuState {
  tabId: string;
  x: number;
  y: number;
  /** Where the menu's pointer sits, from its left edge, so it points at the tab. */
  arrowX?: number;
}

/** Width of the tab menu (keep in step with `.tab-context-menu` in tab-bar.css). */
const MENU_WIDTH = 252;

/** Touch/pen fallback: press-and-hold this long picks the tab up. */
const LONG_PRESS_MS = 500;
/** Pointer may wander this far during the hold and still count as a press. */
const HOLD_SLOP_PX = 12;
/** Mouse: a drag past this slop picks the tab up immediately (no hold needed)
 *  — using the standard press-and-drag gesture everyone expects. The slop
 *  keeps a plain click (or a few pixels of wiggle) selecting the tab. */
const MOUSE_DRAG_SLOP_PX = 8;
/** A dragged tab this far above or below the tab strip (or outside the window) opens a new window on release. */
const DETACH_MARGIN_PX = 48;

/**
 * Whether a drag at this pointer position should tear the tab off into its own
 * window: clearly above or below the strip, or beyond the window's sides.
 * Moving along the header (toward the buttons) stays an ordinary reorder.
 */
export function isTearOffZone(
  pointer: { clientX: number; clientY: number },
  strip: { top: number; bottom: number },
  viewportWidth: number
): boolean {
  return (
    pointer.clientY > strip.bottom + DETACH_MARGIN_PX ||
    pointer.clientY < strip.top - DETACH_MARGIN_PX ||
    pointer.clientX < 0 ||
    pointer.clientX > viewportWidth
  );
}

export const TabBar: FC<TabBarProps> = ({
  tabs,
  activeTabId,
  unreadByTab,
  onSelectTab,
  onTabClicked,
  onCloseTab,
  onCloseWindow,
  onNewTab,
  onRenameTab,
  onMoveTab,
  onReorderTabs,
  onMoveTabToIndex,
  onSetTabColor,
  onDetachTab,
  otherWindows = NO_WINDOWS,
  onTabMenuOpen,
  onMoveTabToWindow,
  onMergeAllWindows,
  shells = [],
  selectedShellId,
  onNewTabWithShell,
  children,
}) => {
  const shortcutTitle = useShortcutTitle();
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  // The dragged tab is far enough outside the strip that releasing opens a new window.
  const [detachArmed, setDetachArmed] = useState(false);
  const detachArmedRef = useRef(false);
  const onDetachTabRef = useRef(onDetachTab);
  onDetachTabRef.current = onDetachTab;
  const menuRef = useRef<HTMLDivElement | null>(null);
  /** The custom colour picker is open inside the menu. */
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerOpenRef = useRef(false);
  pickerOpenRef.current = pickerOpen;
  /** The colour being tried in the picker, shown on its tab until Apply or Cancel. */
  const [previewColor, setPreviewColor] = useState<string | null>(null);
  /** A picker drag is in progress: releasing outside the menu must not close it. */
  const pickerDragging = useRef(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pendingRef = useRef<{
    id: string;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    pointerId: number;
    pointerType: string | null;
  } | null>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragIdRef = useRef<string | null>(null);
  const dropIndexRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  // Tabs snapshot for pointer handlers (avoids stale closures on window listeners).
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const otherWindowsRef = useRef(otherWindows);
  otherWindowsRef.current = otherWindows;

  const cancelDrag = useCallback(() => {
    pendingRef.current = null;
    dragIdRef.current = null;
    dropIndexRef.current = null;
    detachArmedRef.current = false;
    setDragId(null);
    setDropIndex(null);
    setDetachArmed(false);
    document.body.classList.remove("tab-dragging");
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  const computeDropIndex = useCallback((clientX: number): number => {
    const container = containerRef.current;
    const currentTabs = tabsRef.current;
    if (!container) return currentTabs.length;
    const items = Array.from(container.querySelectorAll<HTMLElement>("[data-tab-id]"));
    for (let i = 0; i < currentTabs.length; i++) {
      const el = items.find((n) => n.getAttribute("data-tab-id") === currentTabs[i].id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (clientX < rect.left + rect.width / 2) return i;
    }
    return currentTabs.length;
  }, []);

  const commitDrag = useCallback(() => {
    const fromId = dragIdRef.current;
    const target = dropIndexRef.current;
    const currentTabs = tabsRef.current;
    if (!fromId || target == null) {
      cancelDrag();
      return;
    }
    const fromIdx = currentTabs.findIndex((t) => t.id === fromId);
    if (fromIdx < 0) {
      cancelDrag();
      return;
    }
    // dropIndex is measured against the pre-drag order (dragged tab still in place).
    let adjusted = target;
    if (fromIdx < target) adjusted = target - 1;
    adjusted = Math.max(0, Math.min(currentTabs.length - 1, adjusted));
    if (adjusted !== fromIdx) {
      if (onMoveTabToIndex) {
        onMoveTabToIndex(fromId, adjusted);
      } else if (onReorderTabs) {
        const toId = currentTabs[adjusted]?.id;
        if (toId && toId !== fromId) onReorderTabs(fromId, toId);
      }
      // A real reorder happened: swallow the click that pointer-up would fire.
      suppressClickRef.current = true;
    }
    cancelDrag();
  }, [cancelDrag, onMoveTabToIndex, onReorderTabs]);

  // Long-press pickup (touch/pen): holding the pointer (nearly) still for
  // LONG_PRESS_MS lifts the tab into drag mode before any movement, so the
  // cursor flips to the move cursor while the button is still held down.
  // Mouse presses bypass the hold entirely — see `onMove` below.
  const armDrag = useCallback((id: string) => {
    if (dragIdRef.current) return;
    dragIdRef.current = id;
    setDragId(id);
    document.body.classList.add("tab-dragging");
  }, []);

  const armDragFromHold = useCallback(
    (id: string) => {
      const pending = pendingRef.current;
      if (!pending || pending.id !== id || dragIdRef.current) return;
      if (Math.hypot(pending.lastX - pending.startX, pending.lastY - pending.startY) > HOLD_SLOP_PX)
        return;
      // Don't arm while renaming.
      const tabEl = containerRef.current?.querySelector(`[data-tab-id="${pending.id}"] input`);
      if (tabEl) {
        pendingRef.current = null;
        return;
      }
      armDrag(pending.id);
    },
    [armDrag]
  );
  // Window-level pointer tracking: started on tab pointer-down, so dragging
  // keeps working even when the cursor leaves the tab bar. This is what makes
  // reordering reliable on Windows (WebView2), macOS (WKWebView) and Linux
  // (WebKitGTK), where native HTML5 drag-and-drop is flaky and shows a
  // "not-allowed" cursor.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMove = (e: PointerEvent) => {
      const pending = pendingRef.current;
      if (!pending) return;
      if (e.pointerId !== pending.pointerId && e.pointerType !== "touch") return;
      pending.lastX = e.clientX;
      pending.lastY = e.clientY;
      const dx = e.clientX - pending.startX;
      const dy = e.clientY - pending.startY;
      if (!dragIdRef.current) {
        // Mouse picks the tab up as soon as the press moves past a small
        // slop — the standard press-and-drag gesture. Touch/pen keeps the
        // hold-to-lift path below so a swipe/scroll can't reorder by accident.
        if (pending.pointerType === "mouse") {
          if (Math.hypot(dx, dy) <= MOUSE_DRAG_SLOP_PX) return;
          if (holdTimerRef.current) {
            clearTimeout(holdTimerRef.current);
            holdTimerRef.current = null;
          }
          armDrag(pending.id);
          // No return: this same move already counts for where the drop lands
          // (a quick flick straight out of the bar is a tear-off at once).
        } else {
          // Long-press only: moving before the hold completes is NOT a drag
          // (a plain swipe/click-and-wiggle must never reorder). Once the
          // pointer leaves the press slop, drop the pending hold so the tab
          // can't lift later from a press the user already moved away from.
          if (Math.hypot(dx, dy) > HOLD_SLOP_PX) {
            if (holdTimerRef.current) {
              clearTimeout(holdTimerRef.current);
              holdTimerRef.current = null;
            }
            pendingRef.current = null;
          }
          return;
        }
      }
      // Dragged well clear of the strip: releasing here opens a new window (or
      // merges into another Kai window under the pointer), so stop offering a
      // reorder slot and say what will happen instead. Needs a handler, and a
      // second tab or another window to drop it on (a window is never left empty
      // unless its last tab went to another window).
      const container = containerRef.current;
      const canDetach =
        Boolean(onDetachTabRef.current) &&
        (tabsRef.current.length > 1 || otherWindowsRef.current.length > 0);
      const armed =
        canDetach &&
        isTearOffZone(
          e,
          container?.getBoundingClientRect() ?? { top: 0, bottom: 0 },
          window.innerWidth
        );
      if (armed !== detachArmedRef.current) {
        detachArmedRef.current = armed;
        setDetachArmed(armed);
      }
      if (armed) {
        dropIndexRef.current = null;
        setDropIndex(null);
        return;
      }
      const idx = computeDropIndex(e.clientX);
      dropIndexRef.current = idx;
      setDropIndex(idx);
      // Auto-scroll the strip when hovering near its edges.
      if (container) {
        const rect = container.getBoundingClientRect();
        const EDGE = 28;
        const SPEED = 12;
        if (e.clientX < rect.left + EDGE) container.scrollLeft -= SPEED;
        else if (e.clientX > rect.right - EDGE) container.scrollLeft += SPEED;
      }
    };
    const onUp = (e: PointerEvent) => {
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      const pending = pendingRef.current;
      if (!pending) return;
      if (e.type === "pointercancel") {
        // The browser took the touch over (a scroll) or the system interrupted the pointer:
        // nothing was released anywhere, so put the tab back instead of committing the drop
        // slot the gesture happened to be over (FUNC-13).
        cancelDrag();
        return;
      }
      if (e.pointerId !== pending.pointerId) return;
      if (dragIdRef.current) {
        if (detachArmedRef.current && e.type === "pointerup") {
          // Released outside the strip: move the tab to a new window.
          const id = dragIdRef.current;
          cancelDrag();
          // Swallow the click the release would otherwise send to a tab.
          suppressClickRef.current = true;
          onDetachTabRef.current?.(id, e.screenX, e.screenY);
          return;
        }
        // Refresh the target from the release point before committing.
        dropIndexRef.current = computeDropIndex(e.clientX);
        commitDrag();
      } else {
        pendingRef.current = null;
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelDrag();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("keydown", onKey);
    };
  }, [armDrag, cancelDrag, commitDrag, computeDropIndex]);

  // Touch: `touch-action` is fixed when the finger goes down, and the strip allows panning (a
  // swipe scrolls it). Once a hold has lifted the tab, the browser would turn the next finger
  // move into a scroll and cancel the drag; cancelling the move keeps it a drag. Before the hold
  // completes nothing is cancelled, so a swipe still scrolls. Attached to the strip (not the
  // window) so a non-passive listener does not slow down scrolling anywhere else (FUNC-13).
  useEffect(() => {
    const strip = containerRef.current;
    if (!strip) return;
    const onTouchMove = (e: TouchEvent) => {
      if (dragIdRef.current && e.cancelable) e.preventDefault();
    };
    strip.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => strip.removeEventListener("touchmove", onTouchMove);
  }, []);

  useEffect(() => {
    if (!menu) return;
    const close = () => {
      if (!pickerDragging.current) setMenu(null);
    };
    // Capture phase: the terminal stops Escape bubbling, so a bubble listener
    // never saw it while the terminal had focus.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      // Escape in the picker only closes the picker (and drops the colour being tried).
      if (pickerOpenRef.current) {
        setPickerOpen(false);
        setPreviewColor(null);
        menuRef.current?.querySelector<HTMLElement>(".tab-color-custom")?.focus();
        return;
      }
      // Keyboard users opened this from the tab: put them back on it.
      const owner = Array.from(
        containerRef.current?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? []
      ).find((el) => el.dataset.tabId === menu.tabId);
      setMenu(null);
      if (menuRef.current?.contains(document.activeElement)) owner?.focus();
    };
    window.addEventListener("click", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);

  // A new menu (or none) starts with the picker closed and nothing being tried.
  useEffect(() => {
    setPickerOpen(false);
    setPreviewColor(null);
  }, [menu?.tabId]);

  // The menu takes focus when it opens, so the arrow keys work for anyone who opened it from the
  // keyboard (the context-menu key, Shift+F10) and not only for a mouse (FUNC-13).
  useEffect(() => {
    if (menu) menuRef.current?.focus();
  }, [menu]);

  /** Up/Down (and Left/Right on the colour swatches) move between the menu's buttons. */
  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    const root = menuRef.current;
    if (!root) return;
    // The picker's square, hue bar and hex field use the arrow keys themselves.
    if ((e.target as HTMLElement).closest(".tab-color-picker")) return;
    const items = Array.from(root.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const onSwatch = !!(document.activeElement as HTMLElement | null)?.closest(
      ".tab-color-swatches"
    );
    let next: number | null = null;
    if (e.key === "ArrowDown" || (onSwatch && e.key === "ArrowRight")) {
      next = at < 0 ? 0 : (at + 1) % items.length;
    } else if (e.key === "ArrowUp" || (onSwatch && e.key === "ArrowLeft")) {
      next = at <= 0 ? items.length - 1 : at - 1;
    } else if (e.key === "Home") {
      next = 0;
    } else if (e.key === "End") {
      next = items.length - 1;
    }
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    items[next].focus();
  };

  // Clear drag state if tabs unmount mid-drag.
  useEffect(() => cancelDrag, [cancelDrag]);

  const focusTab = (id: string) => {
    // Roving focus follows keyboard selection between tabs.
    document.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)?.focus();
  };

  const handleTabKeyDown = (e: React.KeyboardEvent, index: number) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelectTab(tabs[index].id);
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      // Alt+Arrow reorders the tab; plain arrows just move selection.
      if (e.altKey) {
        e.preventDefault();
        onMoveTab?.(tabs[index].id, e.key === "ArrowRight" ? 1 : -1);
        requestAnimationFrame(() => focusTab(tabs[index].id));
      } else {
        e.preventDefault();
        const dir = e.key === "ArrowRight" ? 1 : -1;
        const next = tabs[(index + dir + tabs.length) % tabs.length];
        onSelectTab(next.id);
        focusTab(next.id);
      }
    } else if (e.key === "Home") {
      e.preventDefault();
      onSelectTab(tabs[0].id);
      focusTab(tabs[0].id);
    } else if (e.key === "End") {
      e.preventDefault();
      onSelectTab(tabs[tabs.length - 1].id);
      focusTab(tabs[tabs.length - 1].id);
    }
  };

  const startEditing = (tab: TerminalTab) => {
    cancelDrag();
    setEditingTabId(tab.id);
    setEditTitle(tab.title);
  };

  const finishEditing = (tabId: string) => {
    if (editingTabId === tabId && editTitle.trim()) {
      onRenameTab?.(tabId, editTitle.trim());
    }
    setEditingTabId(null);
  };

  const openMenu = (e: React.MouseEvent, tab: TerminalTab) => {
    e.preventDefault();
    e.stopPropagation();
    cancelDrag();
    onTabMenuOpen?.();
    // Open under the tab itself (the pointer can be anywhere on it), kept inside the window.
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const fromTab = rect.width > 0 || rect.height > 0;
    const left = fromTab ? rect.left : e.clientX;
    const x = Math.max(8, Math.min(left, window.innerWidth - MENU_WIDTH - 8));
    if (!fromTab) {
      setMenu({ tabId: tab.id, x, y: e.clientY });
      return;
    }
    const arrowX = Math.max(12, Math.min(left + 16 - x, MENU_WIDTH - 22));
    setMenu({ tabId: tab.id, x, y: rect.bottom + 6, arrowX });
  };

  const beginPotentialDrag = (e: React.PointerEvent, tab: TerminalTab) => {
    // Only the primary button starts a drag. Right/middle clicks, the close
    // button, and the rename input must never start one.
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (editingTabId === tab.id) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest?.(".tab-close-btn, input, button")) {
      // Close/add buttons handle their own clicks; still allow drag when the
      // press starts on the tab body itself.
      if (target.closest(".tab-close-btn")) return;
    }
    pendingRef.current = {
      id: tab.id,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      pointerId: e.pointerId,
      pointerType: e.pointerType ?? "mouse",
    };
    // Hold-to-pick-up (touch/pen): a press held (nearly) still lifts the tab
    // and flips the cursor to the move cursor before any movement — reachable
    // without moving the mouse at all. A mouse press arms on first movement
    // instead (see onMove), so a plain click stays a plain click.
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      armDragFromHold(tab.id);
    }, LONG_PRESS_MS);
  };

  const handleTabClick = (tabId: string, clickCount = 1) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (dragIdRef.current) return;
    onSelectTab(tabId);
    // Only a single click: the second click of a double-click opens rename,
    // whose input must keep focus.
    if (clickCount <= 1) onTabClicked?.(tabId);
  };

  const shellEntries: MenuEntry[] = [
    { kind: "heading", id: "shell-heading", label: "New tab with…" },
    ...shells.map((shell): MenuEntry => ({
      id: shell.id,
      label: shell.name + (shell.is_wsl ? " (WSL)" : ""),
      detail: shell.path,
      hint: shell.is_default ? "Default" : undefined,
      checked: shell.id === selectedShellId,
      onSelect: () => onNewTabWithShell?.(shell),
    })),
  ];

  const menuTab = menu ? tabs.find((t) => t.id === menu.tabId) : undefined;
  /** A colour picked with the picker rather than one of the presets. */
  const customColor = !!menuTab?.color && !TAB_COLOR_PRESETS.includes(menuTab.color.toLowerCase());
  /** The colour on the Custom swatch: the one being dragged, the tab's custom colour, else Kai blue. */
  const customFill =
    (pickerOpen && previewColor) ||
    (customColor && menuTab?.color ? menuTab.color : DEFAULT_CUSTOM_COLOR);
  /** What the menu head shows: the colour being dragged, else the tab's colour. */
  const shownMenuColor = (pickerOpen && previewColor) || menuTab?.color;
  const menuIndex = menuTab ? tabs.findIndex((t) => t.id === menuTab.id) : -1;

  return (
    <div className={`tab-bar${isTauriAvailable() && isMacPlatform() ? " has-traffic-lights" : ""}`}>
      <div
        ref={containerRef}
        className={`tabs-container${dragId ? " dragging" : ""}`}
        role="tablist"
        aria-label="Terminal sessions"
      >
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeTabId;
          const shownColor =
            pickerOpen && previewColor && menu?.tabId === tab.id ? previewColor : tab.color;
          const isEditing = editingTabId === tab.id;
          const isDragging = dragId === tab.id;
          const unread = unreadByTab?.[tab.id] ?? 0;
          const unreadText =
            unread > 0 ? `${unread} unread Teams message${unread === 1 ? "" : "s"}` : "";
          return (
            <div key={tab.id} style={{ display: "contents" }}>
              {dragId && dropIndex === index && (
                <div className="tab-drop-indicator" aria-hidden="true" />
              )}
              <div
                data-tab-id={tab.id}
                role="tab"
                aria-selected={isActive}
                aria-label={`${tab.title}, ${tab.status === "connecting" && !isActive ? "not started" : tab.status}${unreadText ? `, ${unreadText}` : ""}`}
                tabIndex={isActive ? 0 : -1}
                className={`tab-item ${isActive ? "active" : ""} status-${tab.status}${
                  shownColor ? " has-color" : ""
                }${unread > 0 ? " has-unread" : ""}${isDragging ? " dragging" : ""}${
                  isDragging && detachArmed ? " detach-armed" : ""
                }`}
                style={
                  shownColor
                    ? ({ "--tab-color": tabColorValue(shownColor) } as CSSProperties)
                    : undefined
                }
                onPointerDown={(e) => beginPotentialDrag(e, tab)}
                onContextMenu={(e) => openMenu(e, tab)}
                onClick={(e) => handleTabClick(tab.id, e.detail)}
                onKeyDown={(e) => handleTabKeyDown(e, index)}
              >
                <TabStatusIcon status={tab.status} shown={isActive} />
                {isEditing ? (
                  <input
                    type="text"
                    className="text-input tab-rename-input"
                    value={editTitle}
                    autoFocus
                    maxLength={80}
                    onChange={(e) => setEditTitle(e.target.value)}
                    onBlur={() => finishEditing(tab.id)}
                    onKeyDown={(e) => {
                      // The tab's own handler treats Space/arrows/Home/End as
                      // tab navigation and preventDefault()s them, which would
                      // block typing spaces and moving the caret in this field.
                      e.stopPropagation();
                      if (e.key === "Enter") {
                        finishEditing(tab.id);
                      } else if (e.key === "Escape") {
                        setEditingTabId(null);
                      }
                    }}
                    onClick={(e) => e.stopPropagation()}
                    onPointerDown={(e) => e.stopPropagation()}
                    aria-label="Tab title"
                  />
                ) : (
                  <span
                    className="tab-title"
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      startEditing(tab);
                    }}
                    title={`${tab.title} (${tab.status === "connecting" && !isActive ? "not started yet, starts when opened" : STATUS_TEXT[tab.status]}). Drag to reorder${
                      !onDetachTab
                        ? ""
                        : otherWindows.length > 0
                          ? tabs.length > 1
                            ? " or out of the bar for a new window (drop it on another Kai window to move it there)"
                            : " onto another Kai window to move it there"
                          : tabs.length > 1
                            ? " or out of the bar for a new window"
                            : ""
                    }; double-click or right-click to rename`}
                  >
                    {tab.title}
                  </span>
                )}
                {unread > 0 && (
                  <span
                    key={unread}
                    className="tab-unread-badge"
                    title={unreadText}
                    aria-hidden="true"
                  >
                    {unread > 99 ? "99+" : unread}
                  </span>
                )}
                {tabs.length > 1 && (
                  <button
                    className="tab-close-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.id);
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    title={shortcutTitle("Close tab", "closeTab")}
                    aria-label={`Close ${tab.title}`}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {dragId && dropIndex === tabs.length && (
          <div className="tab-drop-indicator" aria-hidden="true" />
        )}
      </div>

      {/* Outside the scrolling tab list so the shell menu is never clipped. */}
      <div className="tab-add-group">
        <button
          type="button"
          className="tab-add-btn"
          onClick={onNewTab}
          title={shortcutTitle("New tab", "newTab")}
          aria-label="New terminal tab"
        >
          <Plus size={16} />
        </button>
        {onNewTabWithShell && shells.length > 0 && (
          <PopupMenu
            label="New tab with shell"
            entries={shellEntries}
            trigger={({ toggle, props }) => (
              <button
                type="button"
                className="tab-add-btn tab-add-chevron"
                onClick={toggle}
                title="Choose a shell for the new tab"
                aria-label="Choose shell for new tab"
                {...props}
              >
                <ChevronDown size={12} />
              </button>
            )}
          />
        )}
      </div>

      {detachArmed && (
        <div className="tab-detach-hint" role="status">
          {otherWindows.length === 0
            ? "Release to open this tab in a new window"
            : tabs.length > 1
              ? "Release for a new window, or over another Kai window to move it there"
              : "Release over another Kai window to move this tab there"}
        </div>
      )}

      {/* Empty strip that moves the window (and maximizes on double-click). */}
      <div className="tab-bar-drag" data-tauri-drag-region />
      {children}
      <WindowControls onClose={onCloseWindow} />

      {menu && menuTab && (
        <div
          ref={menuRef}
          className="tab-context-menu"
          role="menu"
          aria-label={`Actions for ${menuTab.title}`}
          tabIndex={-1}
          style={
            {
              left: menu.x,
              top: menu.y,
              "--menu-arrow-x": menu.arrowX != null ? `${menu.arrowX}px` : undefined,
            } as CSSProperties
          }
          data-anchored={menu.arrowX != null ? "" : undefined}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={onMenuKeyDown}
        >
          <button
            type="button"
            role="menuitem"
            className="tab-menu-item"
            onClick={() => {
              setMenu(null);
              onSelectTab(menuTab.id);
              startEditing(menuTab);
            }}
          >
            Rename session
          </button>
          <div className="tab-menu-row" aria-label="Tab color">
            <div className="tab-menu-row-head">
              <span className="tab-menu-label">Color</span>
              <span className="tab-color-current">
                {shownMenuColor ? (
                  <>
                    <i
                      className="tab-color-dot"
                      style={{ backgroundColor: tabColorValue(shownMenuColor) }}
                    />
                    {tabColorName(shownMenuColor)}
                    {!TAB_COLOR_PRESETS.includes(shownMenuColor.toLowerCase()) &&
                      ` ${shownMenuColor}`}
                  </>
                ) : (
                  "Default"
                )}
              </span>
            </div>
            <div className="tab-color-swatches">
              <button
                type="button"
                className={`tab-color-swatch${!menuTab.color ? " selected" : ""}`}
                title="Default (no color)"
                aria-label="Default tab color"
                aria-pressed={!menuTab.color}
                onClick={() => {
                  onSetTabColor?.(menuTab.id, undefined);
                  setMenu(null);
                }}
              />
              {TAB_COLOR_PRESETS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`tab-color-swatch${menuTab.color === c ? " selected" : ""}`}
                  style={{ backgroundColor: tabColorValue(c) }}
                  title={tabColorName(c)}
                  aria-label={`Tab color ${tabColorName(c)}`}
                  aria-pressed={menuTab.color === c}
                  onClick={() => {
                    onSetTabColor?.(menuTab.id, c);
                    setMenu(null);
                  }}
                />
              ))}
              <button
                type="button"
                className={`tab-color-swatch tab-color-custom${customColor ? " selected" : ""}`}
                title={
                  customColor
                    ? `Custom (${menuTab.color}): pick any colour`
                    : "Pick a custom colour"
                }
                aria-label="Custom tab color"
                aria-pressed={customColor}
                aria-expanded={pickerOpen}
                onClick={() => {
                  setPreviewColor(null);
                  setPickerOpen((open) => !open);
                }}
              >
                <span
                  className="tab-color-custom-fill"
                  aria-hidden="true"
                  style={{ backgroundColor: customFill }}
                />
              </button>
            </div>
            {pickerOpen && (
              <TabColorPicker
                initial={customColor && menuTab.color ? menuTab.color : DEFAULT_CUSTOM_COLOR}
                draggingRef={pickerDragging}
                onPreview={setPreviewColor}
                onChange={(hex) => {
                  setPreviewColor(null);
                  onSetTabColor?.(menuTab.id, hex);
                }}
                onDone={() => setMenu(null)}
              />
            )}
          </div>
          <button
            type="button"
            role="menuitem"
            className="tab-menu-item"
            disabled={menuIndex <= 0}
            onClick={() => {
              onMoveTab?.(menuTab.id, -1);
              setMenu(null);
            }}
          >
            Move left
          </button>
          <button
            type="button"
            role="menuitem"
            className="tab-menu-item"
            disabled={menuIndex < 0 || menuIndex >= tabs.length - 1}
            onClick={() => {
              onMoveTab?.(menuTab.id, 1);
              setMenu(null);
            }}
          >
            Move right
          </button>
          {onDetachTab && tabs.length > 1 && (
            <button
              type="button"
              role="menuitem"
              className="tab-menu-item"
              onClick={() => {
                setMenu(null);
                onDetachTab(menuTab.id);
              }}
            >
              Move to new window
            </button>
          )}
          {onMoveTabToWindow &&
            otherWindows.map((label) => (
              <button
                key={label}
                type="button"
                role="menuitem"
                className="tab-menu-item"
                onClick={() => {
                  setMenu(null);
                  onMoveTabToWindow(menuTab.id, label);
                }}
              >
                Move to {terminalWindowName(label)}
              </button>
            ))}
          {onMergeAllWindows && otherWindows.length > 0 && (
            <button
              type="button"
              role="menuitem"
              className="tab-menu-item"
              onClick={() => {
                setMenu(null);
                onMergeAllWindows();
              }}
            >
              Merge all windows here
            </button>
          )}
          {tabs.length > 1 && (
            <button
              type="button"
              role="menuitem"
              className="tab-menu-item danger"
              onClick={() => {
                setMenu(null);
                onCloseTab(menuTab.id);
              }}
            >
              Close tab
            </button>
          )}
        </div>
      )}
    </div>
  );
};
