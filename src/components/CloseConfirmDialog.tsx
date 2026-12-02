import { useId } from "react";
import type { PendingClose } from "../hooks/useCloseGuard";
import { tabColorValue } from "../theme/registry";
import { Button, Dialog } from "./ui";

const runningText = (n: number) => (n === 1 ? "1 running command" : `${n} running commands`);

/**
 * "This will end a running command" question, shown by `useCloseGuard` before a
 * tab, pane, window or workspace swap closes live work. It names the tabs whose
 * commands would stop, focuses Cancel (the safe answer) and labels the
 * destructive button with its verb. Escape, the X and a backdrop click cancel.
 */
export function CloseConfirmDialog({ pending }: { pending: PendingClose }) {
  const messageId = useId();
  // A pane close happens inside the tab the user is looking at: the list adds nothing there.
  const list = pending.kind === "pane" ? [] : pending.stopping;
  return (
    <Dialog
      open
      onClose={pending.cancel}
      title={pending.title}
      className="dialog-compact close-confirm"
      role="alertdialog"
      describedBy={messageId}
      footer={
        <>
          <Button size="sm" onClick={pending.cancel} autoFocus>
            Cancel
          </Button>
          <Button size="sm" variant="danger" onClick={pending.confirm}>
            {pending.confirmLabel}
          </Button>
        </>
      }
    >
      <p id={messageId} className="dialog-message">
        {pending.message}
      </p>
      {list.length > 0 && (
        <ul className="close-confirm-list" aria-label="Will be stopped">
          {list.map((tab) => (
            <li key={tab.id} className="close-confirm-item">
              <span
                className="close-confirm-dot"
                aria-hidden="true"
                style={tab.color ? { backgroundColor: tabColorValue(tab.color) } : undefined}
              />
              <span className="close-confirm-name">{tab.title}</span>
              <span className="close-confirm-count">{runningText(tab.running)}</span>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
