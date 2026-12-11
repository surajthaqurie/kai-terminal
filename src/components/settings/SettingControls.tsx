import type { ReactNode } from "react";

/** The Settings dialog's two building blocks, shared by every section. */

/** On / off control drawn as a switch (a real `role="switch"` button). */
export function Switch({
  checked,
  onChange,
  label,
  describedBy,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  describedBy?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      className="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-thumb" aria-hidden="true" />
    </button>
  );
}

/** One setting: its name and help on the left, its control on the right. */
export function SettingRow({
  title,
  help,
  htmlFor,
  helpId,
  error,
  errorId,
  stacked,
  children,
}: {
  title: string;
  help?: ReactNode;
  /** The control's id, so the title is its label. */
  htmlFor?: string;
  helpId?: string;
  error?: string;
  errorId?: string;
  /** The control takes the full width under the label (font family, theme…). */
  stacked?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`set-row${stacked ? " is-stacked" : ""}${error ? " is-invalid" : ""}`}>
      <div className="set-row-label">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="set-row-title">
            {title}
          </label>
        ) : (
          <span className="set-row-title">{title}</span>
        )}
        {help && (
          <span id={helpId} className="set-row-help">
            {help}
          </span>
        )}
      </div>
      <div className="set-row-control">
        {children}
        {error && (
          <p id={errorId} className="error-text set-row-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
