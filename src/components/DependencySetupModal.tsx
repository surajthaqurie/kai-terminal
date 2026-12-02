import { FC, useCallback, useEffect, useRef, useState } from "react";
import { Copy, Download, ExternalLink, RefreshCw, X } from "lucide-react";
import { useModalBehavior } from "../hooks/useModalBehavior";
import { useDraggableDialog } from "../hooks/useDraggableDialog";
import { useBackdropDismiss } from "../hooks/useBackdropDismiss";
import {
  checkDependencies,
  DependencyReport,
  DependencyStatus,
  needsAttention,
  rememberReminderDismissed,
} from "../services/dependencyService";
import { openExternalUrl } from "../services/updateService";

interface DependencySetupModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Opens a new terminal tab titled `title` and types `command` into it. */
  onRunInTerminal: (command: string, title: string, report: DependencyReport) => void;
}

// An install was started from here this session: the next open re-reads PATH first,
// so a tool installed in that tab is found without restarting Kai.
let installStarted = false;

/**
 * "Set Up Dependencies": what a clean machine still needs for Git and the AI CLIs, with
 * one-click installs through the OS package manager. Each install runs visibly in a new
 * terminal tab, so `sudo`/UAC prompts and package-manager questions reach the user.
 */
export const DependencySetupModal: FC<DependencySetupModalProps> = ({
  isOpen,
  onClose,
  onRunInTerminal,
}) => {
  const [report, setReport] = useState<DependencyReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const reportRef = useRef<DependencyReport | null>(null);
  reportRef.current = report;

  const close = useCallback(() => {
    // Closing counts as "seen": the startup reminder stays quiet until something else
    // goes missing.
    if (reportRef.current) rememberReminderDismissed(reportRef.current);
    onClose();
  }, [onClose]);

  const dialogRef = useModalBehavior(isOpen, close);
  useDraggableDialog(dialogRef, "kai.dependencySetup.placement", isOpen);
  const backdrop = useBackdropDismiss(close);

  const load = useCallback((refresh: boolean) => {
    setLoading(true);
    setError(null);
    checkDependencies(refresh)
      .then((r) => setReport(r))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const refresh = installStarted;
    installStarted = false;
    load(refresh);
  }, [isOpen, load]);

  if (!isOpen) return null;

  const run = (command: string, title: string) => {
    if (!report) return;
    installStarted = true;
    onRunInTerminal(command, title, report);
    close();
  };

  const install = (item: DependencyStatus) => {
    if (item.install) run(item.install.command, `Install ${item.name}`);
  };

  const copy = async (item: DependencyStatus) => {
    if (!item.install) return;
    try {
      await navigator.clipboard.writeText(item.install.command);
      setCopiedId(item.id);
      setTimeout(() => setCopiedId((id) => (id === item.id ? null : id)), 1500);
    } catch {
      // Clipboard unavailable: the command is shown and selectable.
    }
  };

  const tools = report?.items.filter((i) => i.kind === "tool") ?? [];
  const clis = report?.items.filter((i) => i.kind === "ai-cli") ?? [];
  const allToolsReady = report !== null && tools.every((i) => !needsAttention(i));
  // Installing everything at once only helps when more than one tool is missing; a
  // single one keeps its own Install button.
  const installAll =
    report?.install_missing && report.install_missing.ids.length > 1
      ? report.install_missing
      : null;
  const installAllNames = installAll
    ? tools.filter((t) => installAll.ids.includes(t.id)).map((t) => t.name)
    : [];

  const card = (item: DependencyStatus) => {
    const ok = !needsAttention(item);
    const badge = ok
      ? item.version
        ? `Installed ${item.version}`
        : "Installed"
      : item.available
        ? "Needs attention"
        : "Not installed";
    return (
      <div className="ai-provider-card" key={item.id} data-testid={`dep-${item.id}`}>
        <div className="ai-provider-head">
          <span className="ai-provider-name">{item.name}</span>
          <span className={`ai-provider-badge${ok ? " found" : ""}`}>{badge}</span>
        </div>
        <p className="muted-text">{item.purpose}</p>
        {item.path && <span className="ai-provider-path">{item.path}</span>}
        {item.problem && (
          <p className="error-text" role="status">
            {item.problem}
          </p>
        )}
        {!ok && item.install && (
          <>
            <code className="ai-provider-path dependency-command">{item.install.command}</code>
            {item.install.note && <p className="muted-text">{item.install.note}</p>}
          </>
        )}
        {!ok && (
          <div className="ai-provider-actions">
            {item.install && (
              <button className="btn btn-primary btn-small" onClick={() => install(item)}>
                <Download size={14} />
                <span>Install with {item.install.via}</span>
              </button>
            )}
            {item.install && (
              <button className="btn btn-secondary btn-small" onClick={() => void copy(item)}>
                <Copy size={14} />
                <span>{copiedId === item.id ? "Copied" : "Copy command"}</span>
              </button>
            )}
            <button
              className="btn btn-secondary btn-small"
              onClick={() => void openExternalUrl(item.manual_url)}
            >
              <ExternalLink size={14} />
              <span>{item.kind === "ai-cli" ? "Docs" : "Download page"}</span>
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="modal-backdrop"
      {...backdrop}
      role="dialog"
      aria-modal="true"
      aria-label="Set up dependencies"
    >
      <div
        className="settings-modal dependency-setup-modal"
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        role="document"
      >
        <div className="modal-header">
          <h3>Set Up Dependencies</h3>
          <button
            className="btn-close"
            onClick={close}
            title="Close"
            aria-label="Close dependency setup"
          >
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">
          {error && (
            <p className="error-text" role="alert">
              Could not check this computer: {error}
            </p>
          )}
          {!report && loading && (
            <p className="muted-text" role="status">
              Checking this computer…
            </p>
          )}
          {!report && !loading && !error && (
            <p className="muted-text">Dependency checks are available in the desktop app.</p>
          )}
          {report && (
            <>
              <p className="muted-text">
                {allToolsReady
                  ? "Everything Kai uses is installed."
                  : "Kai works without these, but Git features and the AI CLIs need them."}
                {report.package_manager && ` Installs use ${report.package_manager}.`}
              </p>
              {report.notes.map((n) => (
                <p className="muted-text" key={n}>
                  {n}
                </p>
              ))}
              {installAll && (
                <div className="ai-provider-card" data-testid="dep-install-missing">
                  <div className="ai-provider-head">
                    <span className="ai-provider-name">Install everything missing</span>
                  </div>
                  <p className="muted-text">
                    {installAllNames.join(", ")}, in one terminal tab. Tools already installed are
                    skipped.
                  </p>
                  <code className="ai-provider-path dependency-command">{installAll.command}</code>
                  {installAll.note && <p className="muted-text">{installAll.note}</p>}
                  <div className="ai-provider-actions">
                    <button
                      className="btn btn-primary btn-small"
                      onClick={() => run(installAll.command, "Install dependencies")}
                    >
                      <Download size={14} />
                      <span>Install missing tools with {installAll.via}</span>
                    </button>
                  </div>
                </div>
              )}
              <h4 className="dependency-section-title">Tools</h4>
              <div className="ai-provider-list">{tools.map(card)}</div>
              <h4 className="dependency-section-title">AI coding CLIs (optional)</h4>
              <div className="ai-provider-list">{clis.map(card)}</div>
            </>
          )}
        </div>
        <div className="modal-footer">
          <button
            className="btn btn-secondary"
            onClick={() => load(true)}
            disabled={loading}
            aria-busy={loading}
          >
            <RefreshCw size={14} />
            <span>{loading ? "Checking…" : "Re-check"}</span>
          </button>
          <button className="btn btn-primary" onClick={close}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
