import { FC, useCallback, useEffect, useRef, useState } from "react";
import { useModalBehavior } from "../hooks/useModalBehavior";
import { useDraggableDialog } from "../hooks/useDraggableDialog";
import {
  X,
  Plus,
  RefreshCw,
  Wrench,
  CheckCircle,
  Copy,
  Check,
  BookOpen,
  Bot,
  Plug,
  Share2,
  Trash2,
} from "lucide-react";
import { IntegrationsPanel } from "./IntegrationsPanel";
import { Badge } from "./ui";
import { SharedAgentPanel } from "./SharedAgentPanel";
import { ActivityDot } from "./SharedAgentActivity";
import { activityState } from "../services/sharedAgentActivity";
import { useSharingStatus } from "../hooks/useSharingStatus";
import { prefetchShareStatus } from "../services/sharedAgentService";
import { totalUnread, useUnreadByDevice } from "../services/sharedAgentUnread";
import {
  getAiCliDetails,
  checkCustomAiCliPath,
  registerUserCustomAiCli,
  removeUserCustomAiCli,
  saveAiCliPathOverride,
  getAgentSetupSnippet,
  setupAgentMcp,
  versionBadgeLabel,
  AiCliDetails,
} from "../services/aiCliService";

interface AiCliPanelProps {
  isOpen: boolean;
  onClose: () => void;
  projectDir: string;
  onLaunchInTerminal?: (projectDir: string) => void;
  /** The tab to show each time the panel opens (default: AI providers). Remount (`key`) to change it. */
  initialTab?: AiCliTab;
}

export type AiCliTab = "providers" | "integrations" | "shared";

/**
 * AI Provider overview & configuration.
 * Local detection of installed AI CLI binaries, versions, auth status,
 * and kai MCP configuration with one-click Configure / Reconfigure.
 */
export const AiCliPanel: FC<AiCliPanelProps> = ({
  isOpen,
  onClose,
  projectDir,
  initialTab = "providers",
}) => {
  const dialogRef = useModalBehavior(isOpen, onClose);
  // Move it by its header, resize it from its corner; where it was left is remembered.
  useDraggableDialog(dialogRef, "kai.aiCliPanel.placement", isOpen);
  // Close on a click on the backdrop only when the press started there too, so
  // ending a drag or a resize outside the window never closes it.
  const pressedBackdrop = useRef(false);
  const sharedUnread = totalUnread(useUnreadByDevice());
  const sharing = useSharingStatus();
  const [activeTab, setActiveTab] = useState<AiCliTab>(initialTab);
  // The Shared Agent tab is mounted on first visit and then kept (hidden), so a chat survives tab switches.
  const [sharedVisited, setSharedVisited] = useState(initialTab === "shared");
  const [details, setDetails] = useState<AiCliDetails[]>([]);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [customPaths, setCustomPaths] = useState<Record<string, string>>({});
  const [customError, setCustomError] = useState<string | null>(null);
  const [configuringId, setConfiguringId] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  // Lazily-loaded verified manual snippets (backend `agent_setup_snippet`),
  // shown when auto-wire is declined, fails, or the user prefers hand-edit.
  const [manualOpen, setManualOpen] = useState<Record<string, boolean>>({});
  const [manualSnippet, setManualSnippet] = useState<Record<string, string>>({});
  const [manualLoading, setManualLoading] = useState<Record<string, boolean>>({});
  const [manualCopied, setManualCopied] = useState<Record<string, boolean>>({});

  // New user-defined CLI form inputs
  const [newCliName, setNewCliName] = useState("");
  const [newCliPath, setNewCliPath] = useState("");

  const refresh = useCallback((force = false) => {
    setIsRefreshing(true);
    getAiCliDetails(force ? { force: true } : undefined)
      .then(setDetails)
      .catch(() => setDetails([]))
      .finally(() => setIsRefreshing(false));
  }, []);

  useEffect(() => {
    if (isOpen) {
      refresh(false);
    } else {
      // Reset while hidden: doing it on open paints the previous tab for a
      // frame before switching, which reads as the modal flickering open.
      setActiveTab(initialTab);
      setSharedVisited(initialTab === "shared");
    }
  }, [isOpen, refresh, initialTab]);

  if (!isOpen) return null;

  const handleCheckCustom = async (id: string) => {
    const p = customPaths[id]?.trim();
    if (!p) return;
    setCustomError(null);
    try {
      const checked = await checkCustomAiCliPath(id, p);
      setDetails((prev) => prev.map((d) => (d.id === id ? checked : d)));
      if (!checked.available) {
        setCustomError(checked.diagnostic || `"${p}" is not a working ${checked.name} binary.`);
      } else if (!saveAiCliPathOverride(id, p)) {
        setCustomError("Found it, but could not remember the path: browser storage is full.");
      }
    } catch (e) {
      setCustomError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRemoveCustom = (cli: AiCliDetails) => {
    if (!removeUserCustomAiCli(cli.id.replace(/^custom:/, ""))) {
      setCustomError(`Could not remove "${cli.name}".`);
      return;
    }
    setCustomError(null);
    setDetails((prev) => prev.filter((d) => d.id !== cli.id));
  };

  const handleConfigureMcp = async (cli: AiCliDetails) => {
    setConfiguringId(cli.id);
    setCustomError(null);
    setSuccessMessage(null);
    try {
      // The backend resolves the installed CLI itself (and says so if it is missing).
      const res = await setupAgentMcp(
        cli.id,
        projectDir || ".",
        Boolean(cli.kai_wired),
        projectDir || undefined
      );
      setSuccessMessage(res.message || `Configured ${cli.name} with Kai MCP!`);
      refresh(true);
    } catch (e) {
      setCustomError(e instanceof Error ? e.message : String(e));
      // Auto-open the manual fallback so a declined/failed write still
      // leaves the user with copyable steps instead of a dead end.
      void ensureManualSnippet(cli.id, true);
    } finally {
      setConfiguringId(null);
    }
  };

  const ensureManualSnippet = async (id: string, open = true) => {
    setManualOpen((prev) => ({ ...prev, [id]: open }));
    if (!open || manualSnippet[id] || manualLoading[id]) return;
    setManualLoading((prev) => ({ ...prev, [id]: true }));
    try {
      const snippet = await getAgentSetupSnippet(id, projectDir || ".");
      setManualSnippet((prev) => ({ ...prev, [id]: snippet }));
    } catch (e) {
      // Browser/mock or backend miss: still show the terminal fallback.
      setManualSnippet((prev) => ({
        ...prev,
        [id]: `Run in a terminal for the verified snippet:\n\n  kai agent setup ${id} --print`,
      }));
      if (e instanceof Error && e.message) {
        setCustomError((prev) => prev ?? e.message);
      }
    } finally {
      setManualLoading((prev) => ({ ...prev, [id]: false }));
    }
  };

  const handleCopySnippet = async (id: string) => {
    const text = manualSnippet[id];
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setManualCopied((prev) => ({ ...prev, [id]: true }));
      setTimeout(() => setManualCopied((prev) => ({ ...prev, [id]: false })), 1500);
    } catch {
      // clipboard unavailable: text stays selectable below
    }
  };

  const handleRegisterNewCli = async () => {
    if (!newCliName.trim() || !newCliPath.trim()) {
      setCustomError("Name and executable path are required for custom AI CLI.");
      return;
    }
    setCustomError(null);
    try {
      const id = newCliName.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
      const registered = await registerUserCustomAiCli({
        id,
        name: newCliName.trim(),
        path: newCliPath.trim(),
      });
      setDetails((prev) => [...prev.filter((d) => d.id !== registered.id), registered]);
      setNewCliName("");
      setNewCliPath("");
    } catch (e) {
      setCustomError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div
      className="modal-backdrop"
      onPointerDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedBackdrop.current && e.target === e.currentTarget) onClose();
        pressedBackdrop.current = false;
      }}
      role="dialog"
      aria-modal="true"
      aria-label="AI CLI providers"
    >
      <div
        className="settings-modal settings-tabs-modal ai-cli-modal"
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        role="document"
      >
        <div className="modal-header">
          <h3>AI CLI Providers</h3>
          <button
            className="btn-close"
            onClick={onClose}
            title="Close"
            aria-label="Close AI CLI panel"
          >
            <X size={18} />
          </button>
        </div>
        <div className="modal-tabs" role="tablist" aria-label="AI CLI sections">
          <button
            type="button"
            id="ai-cli-tab-providers"
            className={`modal-tab-btn ${activeTab === "providers" ? "active" : ""}`}
            onClick={() => setActiveTab("providers")}
            role="tab"
            aria-selected={activeTab === "providers"}
          >
            <Bot size={16} />
            <span>AI Providers</span>
          </button>
          <button
            type="button"
            id="ai-cli-tab-integrations"
            className={`modal-tab-btn ${activeTab === "integrations" ? "active" : ""}`}
            onClick={() => setActiveTab("integrations")}
            role="tab"
            aria-selected={activeTab === "integrations"}
          >
            <Plug size={16} />
            <span>Integrations</span>
          </button>
          <button
            type="button"
            id="ai-cli-tab-shared"
            className={`modal-tab-btn ${activeTab === "shared" ? "active" : ""}`}
            onPointerEnter={prefetchShareStatus}
            onFocus={prefetchShareStatus}
            onClick={() => {
              setSharedVisited(true);
              setActiveTab("shared");
            }}
            role="tab"
            aria-selected={activeTab === "shared"}
          >
            <Share2 size={16} />
            <span>Shared Agent</span>
            <ActivityDot state={activityState(sharing.on, sharing.using)} />
            {sharedUnread > 0 && (
              <span
                className="sa-unread-dot"
                role="status"
                aria-label={`${sharedUnread} new message${sharedUnread === 1 ? "" : "s"}`}
                title={`${sharedUnread} new message${sharedUnread === 1 ? "" : "s"} from connected PCs`}
              />
            )}
          </button>
        </div>
        {activeTab === "integrations" && <IntegrationsPanel projectDir={projectDir} />}
        {sharedVisited && <SharedAgentPanel active={activeTab === "shared"} />}
        {/* Kept mounted but hidden on the other tab so detection state survives a tab switch. */}
        <div
          className="modal-body ai-providers-body"
          hidden={activeTab !== "providers"}
          role="tabpanel"
          aria-labelledby="ai-cli-tab-providers"
          style={{ display: activeTab === "providers" ? "flex" : "none" }}
        >
          <p className="muted-text flush">
            The terminal works with or without these tools. Everything below is detected
            automatically on this machine (binary on PATH or in well-known install locations,
            bounded version probe, local config-file presence, kai wiring). All checks are passive,
            local, and non-billable — a version response never means signed-in, and a config file
            never proves credentials are valid. Scoped to this split&apos;s directory:{" "}
            <code>{projectDir || "the active directory"}</code>.
          </p>

          <div>
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => refresh(true)}
              disabled={isRefreshing}
              title="Re-run local detection"
            >
              <RefreshCw size={13} className={isRefreshing ? "spin" : ""} />
              <span>{isRefreshing ? "Detecting…" : "Re-detect providers"}</span>
            </button>
          </div>

          {successMessage && (
            <div className="inline-notice inline-notice-success" role="status">
              <div className="row">
                <CheckCircle size={14} aria-hidden="true" />
                <span>{successMessage}</span>
              </div>
              <button
                type="button"
                className="btn-close inline-notice-close"
                onClick={() => setSuccessMessage(null)}
                aria-label="Dismiss success message"
              >
                <X size={14} />
              </button>
            </div>
          )}

          {customError && (
            <div className="inline-notice inline-notice-danger" role="alert">
              <span>{customError}</span>
              <button
                type="button"
                className="btn-close inline-notice-close"
                onClick={() => setCustomError(null)}
                aria-label="Dismiss error message"
              >
                <X size={14} />
              </button>
            </div>
          )}

          <div className="ai-provider-list">
            {details.length === 0 && (
              <p className="muted-text flush" role="status">
                {isRefreshing ? "Detecting providers…" : "No providers detected."}
              </p>
            )}
            {details.map((d) => {
              const versionLabel = d.version ? versionBadgeLabel(d.version) : null;
              return (
                <div key={d.id} className={`ai-provider-card${d.available ? " is-available" : ""}`}>
                  <div className="ai-provider-head">
                    <span className="ai-provider-name">{d.name}</span>
                    <span
                      className={`ai-provider-badge${d.available ? " found" : ""}`}
                      title={
                        d.available
                          ? d.version
                            ? `Binary detected on this system — ${d.version}`
                            : "Binary detected on this system"
                          : "Binary not found"
                      }
                    >
                      {d.available
                        ? `Found${versionLabel ? ` · ${versionLabel}` : ""}`
                        : "Not found"}
                    </span>
                  </div>
                  {d.path && <code className="ai-provider-path">{d.path}</code>}
                  <div className="ai-provider-meta">
                    <span title="Local config-file presence only — never credential validity">
                      Local config:{" "}
                      <strong>
                        {(d.auth_status === "config_present"
                          ? "file present"
                          : d.auth_status === "config_missing"
                            ? "no file"
                            : d.auth_status === "configured"
                              ? "file present"
                              : d.auth_status === "not_configured"
                                ? "no file"
                                : "unknown"
                        ).replace(/_/g, " ")}
                      </strong>
                    </span>
                    <span>
                      Kai wiring:{" "}
                      {d.kai_wired ? (
                        <Badge tone="success">Configured ✓</Badge>
                      ) : (
                        <span className="text-secondary">Not configured</span>
                      )}
                    </span>
                  </div>
                  <p className="muted-sm">{d.diagnostic}</p>
                  {!d.available && <p className="muted-sm">{d.install_guidance}</p>}

                  <div className="ai-provider-actions">
                    {/* Configure / Reconfigure button for available CLIs with a
                      known config format. Custom-registered binaries are
                      launch targets, not config owners, so they get guidance
                      instead of a button that can only fail. */}
                    {d.available && !d.id.startsWith("custom:") && (
                      <button
                        type="button"
                        className={`btn ${d.kai_wired ? "btn-secondary" : "btn-primary"} btn-small`}
                        onClick={() => void handleConfigureMcp(d)}
                        disabled={configuringId === d.id}
                        title={
                          d.id === "copilot"
                            ? `Configure ${d.name} with Kai MCP in this project (.vscode/mcp.json)`
                            : d.kai_wired
                              ? `Reconfigure ${d.name} with Kai MCP`
                              : `Configure ${d.name} with Kai MCP`
                        }
                      >
                        <Wrench size={13} />
                        <span>
                          {configuringId === d.id
                            ? "Configuring…"
                            : d.kai_wired
                              ? "Reconfigure"
                              : d.id === "copilot"
                                ? "Configure in this project"
                                : "Configure"}
                        </span>
                      </button>
                    )}
                    {d.available && d.id.startsWith("custom:") && (
                      <p className="muted-sm">
                        Registered custom binary — launch it from a terminal tab. Kai MCP wiring
                        applies to the built-in providers above.
                      </p>
                    )}
                    {d.id.startsWith("custom:") && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        onClick={() => handleRemoveCustom(d)}
                        title={`Remove ${d.name} from this list`}
                        aria-label={`Remove ${d.name}`}
                      >
                        <Trash2 size={13} />
                        <span>Remove</span>
                      </button>
                    )}

                    {/* Manual setup fallback: verified snippet + terminal
                      command, for declined writes or hand-edit preference. */}
                    {!d.id.startsWith("custom:") && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        onClick={() => void ensureManualSnippet(d.id, !manualOpen[d.id])}
                        title={`Show manual MCP setup for ${d.name}`}
                        aria-expanded={Boolean(manualOpen[d.id])}
                      >
                        <BookOpen size={13} />
                        <span>Manual setup</span>
                      </button>
                    )}

                    {/* Only show custom path input if the CLI is NOT already available/found */}
                    {!d.available && !d.id.startsWith("custom:") && (
                      <div className="row row-fill">
                        <input
                          type="text"
                          className="text-input modal-input"
                          placeholder={`Custom path to ${d.id} binary…`}
                          value={customPaths[d.id] || ""}
                          onChange={(e) =>
                            setCustomPaths({ ...customPaths, [d.id]: e.target.value })
                          }
                          aria-label={`Custom path for ${d.name}`}
                        />
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          onClick={() => void handleCheckCustom(d.id)}
                          disabled={!customPaths[d.id]?.trim()}
                        >
                          Validate
                        </button>
                      </div>
                    )}
                  </div>
                  {manualOpen[d.id] && !d.id.startsWith("custom:") && (
                    <div className="ai-manual-setup">
                      <div className="ai-manual-setup-head">
                        <span className="ai-manual-setup-title">Manual setup — {d.name}</span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          onClick={() => void handleCopySnippet(d.id)}
                          disabled={!manualSnippet[d.id] || manualLoading[d.id]}
                          title="Copy snippet to clipboard"
                        >
                          {manualCopied[d.id] ? <Check size={13} /> : <Copy size={13} />}
                          <span>{manualCopied[d.id] ? "Copied!" : "Copy"}</span>
                        </button>
                      </div>
                      <pre
                        className="ai-manual-setup-snippet"
                        tabIndex={0}
                        aria-label={`Manual MCP setup snippet for ${d.name}`}
                      >
                        {manualLoading[d.id]
                          ? "Loading verified snippet…"
                          : manualSnippet[d.id] || "No snippet yet."}
                      </pre>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="setting-field ai-register-custom">
            <label className="block-label">Register User-Defined AI Executable</label>
            <div className="setting-row row">
              <input
                type="text"
                className="text-input modal-input grow"
                placeholder="Name (e.g. Ollama, LocalLLM)"
                value={newCliName}
                onChange={(e) => setNewCliName(e.target.value)}
              />
              <input
                type="text"
                className="text-input modal-input grow-wide"
                placeholder="Executable Path (e.g. /usr/local/bin/ollama)"
                value={newCliPath}
                onChange={(e) => setNewCliPath(e.target.value)}
              />
              <button
                className="btn btn-primary"
                onClick={() => void handleRegisterNewCli()}
                disabled={!newCliName.trim() || !newCliPath.trim()}
              >
                <Plus size={14} />
                <span>Register</span>
              </button>
            </div>
          </div>
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
