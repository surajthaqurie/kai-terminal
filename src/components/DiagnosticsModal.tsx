import { FC, useEffect, useState } from "react";
import { useModalBehavior } from "../hooks/useModalBehavior";
import { useDraggableDialog } from "../hooks/useDraggableDialog";
import { useBackdropDismiss } from "../hooks/useBackdropDismiss";
import { X, Copy } from "lucide-react";
import { getDiagnostics, DiagnosticsReport } from "../services/diagnosticsService";

interface DiagnosticsModalProps {
  isOpen: boolean;
  onClose: () => void;
  lastError?: string | null;
  /** Opens the dependency setup (missing Git, Node.js, AI CLIs). */
  onOpenDependencies?: () => void;
}

export const DiagnosticsModal: FC<DiagnosticsModalProps> = ({
  isOpen,
  onClose,
  lastError,
  onOpenDependencies,
}) => {
  const dialogRef = useModalBehavior(isOpen, onClose);
  // Move it by its header, resize it from its corner, double-click to re-centre.
  useDraggableDialog(dialogRef, "kai.diagnostics.placement", isOpen);
  const backdrop = useBackdropDismiss(onClose);
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setIsLoading(true);
      getDiagnostics()
        .then(setReport)
        .catch(() => setReport(null))
        .finally(() => setIsLoading(false));
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const exportText = JSON.stringify(
    {
      report,
      lastError: lastError || null,
      note: "Terminal content, env values, and credentials are never included.",
    },
    null,
    2
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(exportText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  const handleDownload = () => {
    const blob = new Blob([exportText], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `terminal-diagnostics-${Date.now()}.json`;
    a.click();
    // Not synchronously: some WebViews start the download after click() returns,
    // and a revoked URL would then save an empty or failed file.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <div
      className="modal-backdrop"
      {...backdrop}
      role="dialog"
      aria-modal="true"
      aria-label="Diagnostics and recovery"
    >
      <div
        className="settings-modal"
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        role="document"
      >
        <div className="modal-header">
          <h3>Diagnostics &amp; Recovery</h3>
          <button
            className="btn-close"
            onClick={onClose}
            title="Close"
            aria-label="Close diagnostics"
          >
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">
          {lastError && (
            <div className="setting-field">
              <label>Last session error</label>
              <p className="error-text" role="alert">
                {lastError}
              </p>
            </div>
          )}
          <div className="setting-field">
            <label>Safe diagnostic export (no terminal content or secrets)</label>
            {isLoading && !report ? (
              <p className="muted-text" role="status">
                Collecting diagnostics…
              </p>
            ) : (
              <pre
                className="muted-text diagnostics-output"
                style={{
                  whiteSpace: "pre-wrap",
                  maxHeight: "240px",
                  overflowY: "auto",
                }}
              >
                {exportText}
              </pre>
            )}
          </div>
          <p className="muted-text">
            Shells run with your OS user permissions (no sandbox). If a shell is missing, pick
            another profile or install it. If the PTY fails to start, the error above shows the
            cause without exposing secrets.
          </p>
        </div>
        <div className="modal-footer">
          <div className="footer-actions">
            <button className="btn btn-secondary" onClick={() => void handleCopy()}>
              <Copy size={14} />
              <span>{copied ? "Copied" : "Copy details"}</span>
            </button>
            <button className="btn btn-secondary" onClick={handleDownload}>
              Download (.json)
            </button>
            {onOpenDependencies && (
              <button className="btn btn-secondary" onClick={onOpenDependencies}>
                Check dependencies
              </button>
            )}
          </div>
          <button className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
