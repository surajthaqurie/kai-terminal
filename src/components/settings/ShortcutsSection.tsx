import type { FC, KeyboardEvent } from "react";
import { RotateCcw, Search } from "lucide-react";
import { ESCAPE_OWNER_ATTR } from "../../hooks/useModalBehavior";
import {
  findConflicts,
  findReservedConflicts,
  platformLabel,
  type AnyShortcutId,
} from "../../services/shortcuts";
import type { UserSettings } from "../../types/terminal";
import { Badge } from "../ui";
import { BINDING_LABELS, bindingFor, defaultBindingFor, shortcutsMatching } from "./settingsModel";

interface ShortcutsSectionProps {
  /** The dialog's unsaved form: the bindings shown and checked here. */
  form: UserSettings;
  isMac: boolean;
  filter: string;
  onFilterChange: (filter: string) => void;
  /** The shortcut whose recorder has focus (it takes the next key press). */
  recordingAction: string | null;
  onRecordingChange: (action: AnyShortcutId | null) => void;
  onRecordKeyDown: (action: AnyShortcutId, e: KeyboardEvent) => void;
  /** Per-action validation messages (invalid keys). */
  bindingErrors: Record<string, string>;
  onResetOne: (action: AnyShortcutId) => void;
  onResetAll: () => void;
}

/**
 * The Shortcuts section: a filter, every rebindable shortcut as a key recorder with its problems
 * (invalid, reserved by the app, or shared with another action), and the fixed shortcuts for
 * reference. The bindings and their errors stay in the dialog's form, because Save, Discard and
 * the footer's error count depend on them.
 */
export const ShortcutsSection: FC<ShortcutsSectionProps> = ({
  form,
  isMac,
  filter,
  onFilterChange,
  recordingAction,
  onRecordingChange,
  onRecordKeyDown,
  bindingErrors,
  onResetOne,
  onResetAll,
}) => {
  const conflicts = findConflicts(form.keybindings, form.fixedKeybindings);
  const conflictedActions = new Set<AnyShortcutId>(conflicts.flatMap((c) => c.actions));
  const reservedConflicts = findReservedConflicts(form.keybindings);
  const reservedFor = new Map<AnyShortcutId, string>(
    reservedConflicts.map((c) => [c.action, c.reservedFor])
  );
  const { groups, help, filtering } = shortcutsMatching(filter, form, isMac);
  const isCustomised = (action: AnyShortcutId) =>
    bindingFor(form, action) !== defaultBindingFor(action);
  // Name the other action so a conflict says what to change, not just that one exists.
  const conflictPartners = (action: AnyShortcutId): string =>
    conflicts
      .filter((c) => c.actions.includes(action))
      .flatMap((c) => c.actions.filter((a) => a !== action))
      .map((a) => `"${BINDING_LABELS[a]}"`)
      .join(", ");

  return (
    <section className="settings-tab-panel" aria-label="Shortcuts">
      <div className="settings-shortcuts-head">
        <div className="settings-search settings-search-wide">
          <Search size={14} className="settings-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="text-input modal-input shortcut-filter"
            value={filter}
            onChange={(e) => onFilterChange(e.target.value)}
            placeholder="Find a shortcut, e.g. music, split, Ctrl+T"
            aria-label="Find a shortcut"
          />
        </div>
        <button type="button" className="btn btn-secondary btn-small" onClick={onResetAll}>
          <RotateCcw size={12} aria-hidden="true" />
          <span>Reset shortcuts</span>
        </button>
      </div>
      <p className="settings-help-line">
        Click a shortcut and press the new keys. Esc cancels, Backspace clears. Use{" "}
        {isMac ? "Cmd" : "Ctrl"} or {isMac ? "Option" : "Alt"} with a key, or F1–F12 on its own.
      </p>
      {filtering && groups.length === 0 && help.length === 0 && (
        <p className="settings-empty" role="status">
          No shortcut matches “{filter.trim()}”.
        </p>
      )}

      {(conflicts.length > 0 || reservedConflicts.length > 0) && (
        <p className="error-text" role="alert">
          Conflicting shortcuts must be resolved before saving.
        </p>
      )}

      {groups.map(({ heading, actions }) => (
        <div key={heading}>
          <div className="settings-group-title">{heading}</div>
          <div className="settings-group shortcuts-table">
            {actions.map((action) => {
              const isRecording = recordingAction === action;
              const placeholder = platformLabel(defaultBindingFor(action), isMac);
              return (
                <div key={action} className="shortcut-row-item">
                  <span className="shortcut-label">{BINDING_LABELS[action]}</span>
                  <div className="shortcut-input-group">
                    <input
                      type="text"
                      className={`text-input modal-input shortcut-input ${
                        isRecording ? "recording" : ""
                      }`}
                      value={
                        isRecording
                          ? "Press shortcut..."
                          : platformLabel(bindingFor(form, action) || "", isMac)
                      }
                      // A recorder, not a text box: typing here used to write
                      // "Press shortcut...x" into the binding.
                      readOnly
                      {...{ [ESCAPE_OWNER_ATTR]: isRecording ? "true" : undefined }}
                      onKeyDown={(e) => onRecordKeyDown(action, e)}
                      onFocus={() => onRecordingChange(action)}
                      onBlur={() => {
                        if (recordingAction === action) onRecordingChange(null);
                      }}
                      placeholder={placeholder}
                      aria-label={`${BINDING_LABELS[action]} shortcut`}
                    />
                    {(bindingErrors[action] ||
                      conflictedActions.has(action) ||
                      reservedFor.has(action)) && (
                      <p className="error-text" role="alert">
                        {bindingErrors[action] ??
                          (reservedFor.has(action)
                            ? `${platformLabel(bindingFor(form, action), isMac)} is reserved for "${reservedFor.get(action)}".`
                            : `${platformLabel(
                                bindingFor(form, action),
                                isMac
                              )} is also used by ${conflictPartners(action)}. Change one of them.`)}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-small shortcut-reset"
                    onClick={() => onResetOne(action)}
                    // Always in the layout so rows stay aligned; only usable
                    // (and visible) once the shortcut differs from its default.
                    style={{ visibility: isCustomised(action) ? "visible" : "hidden" }}
                    disabled={!isCustomised(action)}
                    tabIndex={isCustomised(action) ? 0 : -1}
                    aria-label={`Reset ${BINDING_LABELS[action]} to ${platformLabel(
                      defaultBindingFor(action),
                      isMac
                    )}`}
                    title={`Reset to ${platformLabel(defaultBindingFor(action), isMac)}`}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ))}

      {help.length > 0 && (
        <div>
          <div className="settings-group-title">
            Other built-in shortcuts <Badge>fixed</Badge>
          </div>
          <div className="settings-group shortcuts-table">
            {help.map((row) => (
              <div key={row.keys} className="shortcut-row-item">
                <span className="shortcut-label">{row.label}</span>
                <kbd>{isMac ? row.keys.replace(/Ctrl/g, "Cmd") : row.keys}</kbd>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
