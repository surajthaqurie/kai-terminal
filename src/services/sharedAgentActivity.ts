/**
 * Shared Agent activity: what this PC is doing, shown as a dot on the AI CLI
 * Providers button, the Shared Agent tab and the mode switch.
 *
 *   sharing  this PC shares its agents             (the theme's info colour)
 *   using    this PC is connected to another PC    (the theme's success colour)
 *   both     the dot blinks between the two
 */
export type ActivityKind = "share" | "use";
export type ActivityState = ActivityKind | "both";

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
