import { FC } from "react";
import { ChevronUp, Terminal as TerminalIcon } from "lucide-react";
import { sameShellPath, shellLabel } from "../services/paneShell";
import type { ShellProfile } from "../types/terminal";
import { PopupMenu, type MenuEntry } from "./PopupMenu";

interface ShellPickerProps {
  /** Detected shells (the menu lists these). */
  shells: ShellProfile[];
  /** Shell of the focused terminal. */
  current: ShellProfile | undefined;
  /** Run the focused terminal's next commands in this shell (see `changeActiveShell`). */
  onChange: (shell: ShellProfile) => void;
}

export { shellLabel };

/**
 * Shell of the focused terminal, first item of the status bar. Opening it lists
 * the detected shells. Picking another one never stops anything: an idle terminal
 * switches shell in place (folder and output kept); one still running a command
 * is left alone and the chosen shell opens beside it.
 * Follows the focused pane, so each terminal shows and changes its own shell.
 */
export const ShellPicker: FC<ShellPickerProps> = ({ shells, current, onChange }) => {
  if (shells.length === 0 && !current) return null;

  const entries: MenuEntry[] = [
    { kind: "heading", id: "shell-heading", label: "Shell for this terminal" },
    ...shells.map((shell): MenuEntry => ({
      id: shell.id,
      label: shellLabel(shell),
      detail: shell.path,
      hint: shell.is_default ? "Default" : undefined,
      checked: sameShellPath(shell.path, current?.path),
      onSelect: () => {
        if (!sameShellPath(shell.path, current?.path)) onChange(shell);
      },
    })),
  ];

  return (
    <div className="shell-picker">
      <PopupMenu
        label="Shell for this terminal"
        side="up"
        entries={entries}
        trigger={({ open, toggle, props }) => (
          <button
            type="button"
            className={`shell-chip${open ? " is-open" : ""}`}
            onClick={toggle}
            title={
              current
                ? `Shell of this terminal: ${current.path}\nClick to run it in another shell`
                : "Choose a shell for this terminal"
            }
            aria-label={`Shell: ${current ? shellLabel(current) : "none"}. Change shell`}
            {...props}
          >
            <TerminalIcon size={12} aria-hidden="true" />
            <span className="shell-chip-name">{current ? shellLabel(current) : "Shell"}</span>
            <ChevronUp size={11} aria-hidden="true" />
          </button>
        )}
      />
    </div>
  );
};
