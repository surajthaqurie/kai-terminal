import { useEffect, useId, useRef, useState } from "react";
import type { TerminalTab } from "../types/terminal";
import { Button, Dialog, Kbd } from "./ui";

interface RenameTabDialogProps {
  tab: TerminalTab;
  onRename: (tabId: string, title: string) => void;
  onClose: () => void;
}

/** Longest name that still fits on a tab. */
export const MAX_TAB_TITLE = 40;

/** Last segment of a path (`C:\a\kai-terminal\` → `kai-terminal`), or "" for none. */
export function folderNameOf(path: string | undefined): string {
  if (!path) return "";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const last = parts[parts.length - 1] ?? "";
  // A bare drive (`C:`) is not a folder name.
  return /^[a-z]:$/i.test(last) ? "" : last;
}

/** The folder the tab is in now: its active pane's live directory, else where the tab started. */
function tabFolderName(tab: TerminalTab): string {
  const pane = tab.panes.find((p) => p.id === tab.activePaneId);
  return folderNameOf(pane?.cwd) || folderNameOf(tab.cwd);
}

/**
 * Small modal that renames one tab; mount it only while renaming.
 *
 * - Over {@link MAX_TAB_TITLE} characters: an error, and Save is disabled.
 * - Empty: the tab is named after its folder again ("Reset name"); with no
 *   known folder there is nothing to reset to, so Save waits for a name.
 * - Enter saves, Escape (or Cancel) leaves the name as it was.
 */
export function RenameTabDialog({ tab, onRename, onClose }: RenameTabDialogProps) {
  const [value, setValue] = useState(tab.title);
  const inputRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  const inputId = "rename-session-input";
  const helpId = useId();
  const countId = useId();

  // Focus the field after the dialog has recorded where focus came from (not
  // `autoFocus`, which ran first and left focus nowhere when the dialog closed).
  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.select(), 0);
    return () => clearTimeout(t);
  }, []);

  const name = value.trim();
  const folder = tabFolderName(tab);
  const tooLong = name.length > MAX_TAB_TITLE;
  const resetting = name === "";
  const canSave = !tooLong && (!resetting || folder !== "");
  const nextTitle = resetting ? folder : name;

  let help = folder ? "Leave empty to use the folder name." : "Shown on the tab.";
  if (tooLong) help = `Keep it to ${MAX_TAB_TITLE} characters so it fits on the tab.`;
  else if (resetting && folder) help = `Will reset to the folder name: ${folder}`;
  else if (resetting) help = "Type a name for this session.";

  return (
    <Dialog
      open
      onClose={onClose}
      title="Rename session"
      className="dialog-compact rename-dialog"
      footer={
        <>
          <span className="dialog-hint" aria-hidden="true">
            <Kbd>Enter</Kbd> save · <Kbd>Esc</Kbd> cancel
          </span>
          <Button size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" type="submit" form={formId} disabled={!canSave}>
            {resetting && folder ? "Reset name" : "Save"}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="dialog-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!canSave) return;
          if (nextTitle !== tab.title) onRename(tab.id, nextTitle);
          onClose();
        }}
      >
        <div className={tooLong ? "dialog-field is-invalid" : "dialog-field"}>
          <label htmlFor={inputId} className="dialog-label">
            Session name
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            className="text-input modal-input"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={folder || "Session name"}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={tooLong || undefined}
            aria-describedby={`${helpId} ${countId}`}
          />
          <div className="dialog-field-meta">
            <p
              id={helpId}
              className={tooLong ? "dialog-help dialog-error" : "dialog-help"}
              role={tooLong ? "alert" : undefined}
            >
              {help}
            </p>
            <span
              id={countId}
              className={tooLong ? "dialog-count dialog-error" : "dialog-count"}
              aria-label={`${name.length} of ${MAX_TAB_TITLE} characters`}
            >
              {name.length}/{MAX_TAB_TITLE}
            </span>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
