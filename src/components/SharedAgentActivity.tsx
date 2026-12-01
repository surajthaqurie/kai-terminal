import { FC } from "react";
import { ACTIVITY_LABELS, type ActivityState } from "../services/sharedAgentActivity";

/**
 * The activity dot: the theme's info colour while this PC shares, its success
 * colour while it is connected to another PC, blinking between the two when both.
 */
export const ActivityDot: FC<{ state: ActivityState | null; className?: string }> = ({
  state,
  className = "",
}) =>
  state ? (
    <span
      className={`sa-activity sa-activity-${state} ${className}`.trim()}
      role="img"
      aria-label={ACTIVITY_LABELS[state]}
      title={ACTIVITY_LABELS[state]}
    />
  ) : null;
