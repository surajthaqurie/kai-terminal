/**
 * Shared Agent activity colours: what this PC is doing, shown as a dot on the
 * AI CLI Providers button, the Shared Agent tab and the mode switch.
 *
 *   sharing  this PC shares its agents             (default: the theme's info colour)
 *   using    this PC is connected to another PC    (default: the theme's success colour)
 *   both     the dot blinks between the two
 *
 * A person can pick their own colours. They are kept in localStorage (every Kai
 * window shares it) and applied as two runtime CSS variables on the document,
 * `--sa-share-color` and `--sa-use-color`. An empty value means "theme default".
 */
import { useSyncExternalStore } from "react";

export type ActivityKind = "share" | "use";
export type ActivityState = ActivityKind | "both";
export type ActivityColors = Record<ActivityKind, string>;

const STORAGE_KEY = "kai.sharedAgent.activityColors";
const VARIABLES: Record<ActivityKind, string> = {
  share: "--sa-share-color",
  use: "--sa-use-color",
};
const HEX = /^#[0-9a-f]{6}$/i;

const EMPTY: ActivityColors = { share: "", use: "" };

function read(): ActivityColors {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<ActivityColors>;
    return {
      share: typeof raw?.share === "string" && HEX.test(raw.share) ? raw.share : "",
      use: typeof raw?.use === "string" && HEX.test(raw.use) ? raw.use : "",
    };
  } catch {
    return { ...EMPTY };
  }
}

let current: ActivityColors = typeof window === "undefined" ? { ...EMPTY } : read();
const listeners = new Set<() => void>();

function apply(colors: ActivityColors): void {
  if (typeof document === "undefined") return;
  const style = document.documentElement.style;
  for (const kind of ["share", "use"] as const) {
    if (colors[kind]) style.setProperty(VARIABLES[kind], colors[kind]);
    else style.removeProperty(VARIABLES[kind]);
  }
}

function publish(next: ActivityColors): void {
  current = next;
  apply(next);
  for (const l of listeners) l();
}

apply(current);
if (typeof window !== "undefined") {
  // Another Kai window (the popped-out chat) changed them.
  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY) publish(read());
  });
}

/** The chosen colours ("" = the theme's default for that kind). */
export const getActivityColors = (): ActivityColors => current;

/** Sets one colour (a #rrggbb value), or with "" goes back to the theme default. */
export function setActivityColor(kind: ActivityKind, color: string): void {
  const value = color && HEX.test(color) ? color.toLowerCase() : "";
  const next = { ...current, [kind]: value };
  try {
    if (next.share || next.use) localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Not saved (private mode or storage off): still used for this session.
  }
  publish(next);
}

/** Back to the theme's colours for both. */
export function resetActivityColors(): void {
  setActivityColor("share", "");
  setActivityColor("use", "");
}

export function useActivityColors(): ActivityColors {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
    () => EMPTY
  );
}

/** What the dot shows, or null when this PC neither shares nor uses another PC. */
export function activityState(sharing: boolean, using: boolean): ActivityState | null {
  if (sharing && using) return "both";
  if (sharing) return "share";
  if (using) return "use";
  return null;
}

export const ACTIVITY_LABELS: Record<ActivityState, string> = {
  share: "Sharing this PC's agents",
  use: "Connected to another PC's agent",
  both: "Sharing this PC's agents and connected to another PC",
};
