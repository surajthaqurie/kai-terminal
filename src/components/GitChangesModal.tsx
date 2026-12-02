import {
  FC,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  AlertCircle,
  AlignLeft,
  Check,
  Columns,
  ExternalLink,
  FileCode,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  GitFileChange,
  GitChangesSummary,
  getGitChanges,
  getGitDiff,
  stageGitFile,
  unstageGitFile,
  discardGitFile,
  runGitAction,
} from "../services/projectService";
import { useBackdropDismiss } from "../hooks/useBackdropDismiss";
import { useDraggableDialog } from "../hooks/useDraggableDialog";
import { useModalBehavior } from "../hooks/useModalBehavior";

interface GitChangesModalProps {
  dir: string;
  onClose: () => void;
  /** Opens a file in the user's editor (binary / empty diffs offer it). */
  onOpenEditor?: (dir: string, fileRelPath?: string) => void;
}

// Diff parsing interfaces
export interface DiffLine {
  type: "context" | "add" | "delete";
  oldLineNumber?: number;
  newLineNumber?: number;
  content: string;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface ParsedDiff {
  oldHeader?: string;
  newHeader?: string;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
}

export interface SplitDiffRow {
  left?: { lineNumber?: number; content: string; type: "delete" | "context" };
  right?: { lineNumber?: number; content: string; type: "add" | "context" };
}

/**
 * Parses unified diff text into structured hunks and line entries.
 */
export function parseUnifiedDiff(rawDiff: string): ParsedDiff {
  const lines = rawDiff.split("\n");
  const hunks: DiffHunk[] = [];
  let additions = 0;
  let deletions = 0;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let oldHeader: string | undefined;
  let newHeader: string | undefined;

  for (const line of lines) {
    if (line.startsWith("--- ")) {
      oldHeader = line.slice(4).trim();
      continue;
    }
    if (line.startsWith("+++ ")) {
      newHeader = line.slice(4).trim();
      continue;
    }
    // Hunk header: @@ -oldStart,oldLines +newStart,newLines @@
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (match) {
      if (currentHunk) {
        hunks.push(currentHunk);
      }
      const oldStart = parseInt(match[1], 10);
      const oldLines = match[2] !== undefined ? parseInt(match[2], 10) : 1;
      const newStart = parseInt(match[3], 10);
      const newLines = match[4] !== undefined ? parseInt(match[4], 10) : 1;
      currentHunk = {
        header: line.trim(),
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: [],
      };
      oldLine = oldStart;
      newLine = newStart;
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    if (line.startsWith("+")) {
      additions++;
      currentHunk.lines.push({
        type: "add",
        newLineNumber: newLine++,
        content: line.slice(1),
      });
    } else if (line.startsWith("-")) {
      deletions++;
      currentHunk.lines.push({
        type: "delete",
        oldLineNumber: oldLine++,
        content: line.slice(1),
      });
    } else if (line.startsWith(" ")) {
      currentHunk.lines.push({
        type: "context",
        oldLineNumber: oldLine++,
        newLineNumber: newLine++,
        content: line.slice(1),
      });
    }
  }

  if (currentHunk) {
    hunks.push(currentHunk);
  }

  return {
    oldHeader,
    newHeader,
    hunks,
    additions,
    deletions,
  };
}

/**
 * Pairs hunk lines into side-by-side rows for split diff view.
 */
export function buildSplitRows(hunk: DiffHunk): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    const current = lines[i];
    if (current.type === "context") {
      rows.push({
        left: { lineNumber: current.oldLineNumber, content: current.content, type: "context" },
        right: { lineNumber: current.newLineNumber, content: current.content, type: "context" },
      });
      i++;
      continue;
    }

    // Collect contiguous deletes and adds
    const deletes: DiffLine[] = [];
    const adds: DiffLine[] = [];

    while (i < lines.length && (lines[i].type === "delete" || lines[i].type === "add")) {
      if (lines[i].type === "delete") {
        deletes.push(lines[i]);
      } else {
        adds.push(lines[i]);
      }
      i++;
    }

    const count = Math.max(deletes.length, adds.length);
    for (let k = 0; k < count; k++) {
      const d = deletes[k];
      const a = adds[k];
      rows.push({
        left: d ? { lineNumber: d.oldLineNumber, content: d.content, type: "delete" } : undefined,
        right: a ? { lineNumber: a.newLineNumber, content: a.content, type: "add" } : undefined,
      });
    }
  }

  return rows;
}

type FileGroup = "staged" | "working" | "untracked";

/** Identity of a row: the same path can be listed as staged and as changed. */
const fileKey = (f: GitFileChange) => `${f.staged ? "s" : "w"}:${f.path}`;

/** `src/components/App.tsx` → name `App.tsx`, folder `src/components`. */
export function splitPath(fullPath: string): { fileName: string; dirPath: string } {
  const parts = fullPath.split(/[/\\]/);
  const fileName = parts.pop() || fullPath;
  return { fileName, dirPath: parts.join("/") };
}

const STATUS_WORDS: Record<string, string> = {
  M: "Modified",
  A: "Added",
  D: "Deleted",
  R: "Renamed",
  C: "Copied",
  U: "Untracked",
};

/** One-letter status shown on a row and in the diff toolbar (untracked files show U). */
function statusOf(f: GitFileChange): { letter: string; word: string } {
  const letter = f.status === "?" ? "U" : f.status.toUpperCase().slice(0, 1) || "M";
  return { letter, word: STATUS_WORDS[letter] ?? "Changed" };
}

/** Sum of the known line counts (`null` when no file has counts, e.g. an older backend). */
export function totalLineCounts(
  files: readonly GitFileChange[]
): { additions: number; deletions: number } | null {
  let known = false;
  let additions = 0;
  let deletions = 0;
  for (const f of files) {
    if (typeof f.additions === "number") {
      known = true;
      additions += f.additions;
    }
    if (typeof f.deletions === "number") {
      known = true;
      deletions += f.deletions;
    }
  }
  return known ? { additions, deletions } : null;
}

/** Git reports a binary file's diff as one "Binary files … differ" line and no hunks. */
const isBinaryDiff = (raw: string) => /^Binary files .* differ$/m.test(raw);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Narrowest and widest file list (the divider drags between them). */
const SIDEBAR_MIN = 220;
const SIDEBAR_MAX = 560;

export const GitChangesModal: FC<GitChangesModalProps> = ({ dir, onClose, onOpenEditor }) => {
  const [summary, setSummary] = useState<GitChangesSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<GitFileChange | null>(null);
  const [rawDiff, setRawDiff] = useState("");
  const [diffError, setDiffError] = useState<string | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
  const [filterText, setFilterText] = useState("");
  const [confirmDiscardFile, setConfirmDiscardFile] = useState<GitFileChange | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  /** An action (stage, discard…) is running: the action buttons wait for it. */
  const [working, setWorking] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(320);
  const titleId = useId();
  const listRef = useRef<HTMLDivElement | null>(null);

  // Shared dialog behaviour: Escape (capture phase, so it works even while the
  // terminal behind the modal has focus), focus in/out and a Tab trap. Escape
  // first dismisses the discard confirmation, then closes the modal.
  const modalRef = useModalBehavior(true, () => {
    if (confirmDiscardFile) setConfirmDiscardFile(null);
    else onClose();
  });
  // Same size and placement as the other large dialogs: drag the header, resize
  // from the corner, double-click the header to put it back.
  useDraggableDialog(modalRef, "kai.gitChanges.placement");
  const backdrop = useBackdropDismiss(onClose);

  // The latest selection, read by loadChanges without making it a dependency.
  const selectedRef = useRef<GitFileChange | null>(null);
  selectedRef.current = selectedFile;
  // Only the newest list request may update the modal (Refresh pressed twice, or an
  // action finishing while an older load is still running).
  const loadSeq = useRef(0);
  const statusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sidebarDragCleanup = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      if (statusTimer.current) clearTimeout(statusTimer.current);
      sidebarDragCleanup.current?.();
    },
    []
  );

  const showStatus = (msg: string) => {
    setStatusMsg(msg);
    if (statusTimer.current) clearTimeout(statusTimer.current);
    statusTimer.current = setTimeout(() => setStatusMsg(null), 2800);
  };

  const loadChanges = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const res = await getGitChanges(dir);
      if (seq !== loadSeq.current) return;
      setSummary(res);
      setLoadError(null);
      const all = [...res.staged, ...res.working_tree, ...res.untracked];
      const prev = selectedRef.current;
      // Keep the file in view: the same row, else the same file in its new group
      // (it was just staged or unstaged), else the first file.
      const next =
        (prev && all.find((f) => fileKey(f) === fileKey(prev))) ||
        (prev && all.find((f) => f.path === prev.path)) ||
        all[0] ||
        null;
      setSelectedFile(next);
      setConfirmDiscardFile((c) => (c && next && fileKey(c) === fileKey(next) ? c : null));
    } catch (err: unknown) {
      if (seq !== loadSeq.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [dir]);

  useEffect(() => {
    void loadChanges();
  }, [loadChanges]);

  // Load the diff of the selected file.
  useEffect(() => {
    setRawDiff("");
    setDiffError(null);
    if (!selectedFile) {
      setLoadingDiff(false);
      return;
    }
    let cancelled = false;
    setLoadingDiff(true);
    getGitDiff(dir, selectedFile.path, selectedFile.staged)
      .then((d) => {
        if (!cancelled) setRawDiff(d);
      })
      .catch((err: unknown) => {
        if (!cancelled) setDiffError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [dir, selectedFile]);

  const parsedDiff = useMemo(() => parseUnifiedDiff(rawDiff), [rawDiff]);

  /** Runs one git action, shows what it did, then reloads the list. */
  const runAction = async (run: () => Promise<unknown>, done: string) => {
    if (working) return;
    setWorking(true);
    setActionError(null);
    try {
      await run();
      showStatus(done);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      await loadChanges();
      setWorking(false);
    }
  };

  const stageFile = (f: GitFileChange) =>
    runAction(() => stageGitFile(dir, f.path), `Staged ${f.path}`);
  const unstageFile = (f: GitFileChange) =>
    runAction(() => unstageGitFile(dir, f.path), `Unstaged ${f.path}`);
  const stageAll = () => runAction(() => runGitAction(dir, "stage_all"), "Staged all changes");
  const unstageAll = () =>
    runAction(() => runGitAction(dir, "unstage_all"), "Unstaged all changes");
  const discardFile = (f: GitFileChange) => {
    setConfirmDiscardFile(null);
    return runAction(
      () => discardGitFile(dir, f.path),
      f.status === "U" || f.status === "?" ? `Deleted ${f.path}` : `Discarded changes in ${f.path}`
    );
  };
  /** Ask first: the confirmation shows above the diff of the file it is about. */
  const askDiscard = (f: GitFileChange) => {
    setSelectedFile(f);
    setConfirmDiscardFile(f);
  };

  const query = filterText.trim().toLowerCase();
  const matches = (f: GitFileChange) => !query || f.path.toLowerCase().includes(query);
  type Group = { id: FileGroup; title: string; files: GitFileChange[]; total: number };
  const groups: Group[] = summary
    ? (
        [
          {
            id: "staged",
            title: "Staged",
            files: summary.staged.filter(matches),
            total: summary.staged.length,
          },
          {
            id: "working",
            title: "Changes",
            files: summary.working_tree.filter(matches),
            total: summary.working_tree.length,
          },
          {
            id: "untracked",
            title: "Untracked",
            files: summary.untracked.filter(matches),
            total: summary.untracked.length,
          },
        ] satisfies Group[]
      ).filter((g) => g.total > 0)
    : [];
  const allFiles = summary
    ? [...summary.staged, ...summary.working_tree, ...summary.untracked]
    : [];
  const fileCount = new Set(allFiles.map((f) => f.path)).size;
  const totals = totalLineCounts(allFiles);
  const noMatches = query !== "" && groups.every((g) => g.files.length === 0);

  /** Up / Down move through the visible rows; Enter / Space open one. */
  const onRowKeyDown = (e: KeyboardEvent<HTMLDivElement>, f: GitFileChange) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setSelectedFile(f);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>(".git-file-row") ?? [])];
    const i = rows.indexOf(e.currentTarget);
    const next =
      e.key === "Home"
        ? rows[0]
        : e.key === "End"
          ? rows[rows.length - 1]
          : rows[i + (e.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    e.preventDefault();
    next.focus();
    next.click();
  };

  const beginSidebarResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    sidebarDragCleanup.current?.();
    const startX = e.clientX;
    const baseW = sidebarWidth;
    const move = (ev: PointerEvent) =>
      setSidebarWidth(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, baseW + ev.clientX - startX)));
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      if (sidebarDragCleanup.current === stop) sidebarDragCleanup.current = null;
    };
    sidebarDragCleanup.current = stop;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };

  const onDividerKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    setSidebarWidth((w) =>
      Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w + (e.key === "ArrowRight" ? step : -step)))
    );
  };

  const renderRowActions = (f: GitFileChange, group: FileGroup) => {
    const stop = (fn: () => void) => (e: ReactMouseEvent) => {
      e.stopPropagation();
      fn();
    };
    if (group === "staged") {
      return (
        <button
          type="button"
          className="git-icon-btn"
          disabled={working}
          onClick={stop(() => void unstageFile(f))}
          title="Unstage"
          aria-label={`Unstage ${f.path}`}
        >
          <Minus size={13} aria-hidden="true" />
        </button>
      );
    }
    const untracked = group === "untracked";
    return (
      <>
        <button
          type="button"
          className="git-icon-btn danger"
          disabled={working}
          onClick={stop(() => askDiscard(f))}
          title={untracked ? "Delete file" : "Discard changes"}
          aria-label={untracked ? `Delete ${f.path}` : `Discard changes in ${f.path}`}
        >
          {untracked ? (
            <Trash2 size={13} aria-hidden="true" />
          ) : (
            <RotateCcw size={13} aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className="git-icon-btn"
          disabled={working}
          onClick={stop(() => void stageFile(f))}
          title={untracked ? "Track (stage)" : "Stage"}
          aria-label={`Stage ${f.path}`}
        >
          <Plus size={13} aria-hidden="true" />
        </button>
      </>
    );
  };

  const renderCounts = (f: GitFileChange) => {
    if (f.additions == null && f.deletions == null) return null;
    return (
      <>
        {!!f.additions && <span className="git-add">+{f.additions}</span>}
        {!!f.deletions && <span className="git-del">−{f.deletions}</span>}
        {!f.additions && !f.deletions && <span className="git-zero">0</span>}
      </>
    );
  };

  const renderFileList = () => (
    <div ref={listRef} className="git-file-list" role="listbox" aria-label="Changed files">
      {noMatches && <p className="git-list-note">No changed files match “{filterText.trim()}”.</p>}
      {groups.map((g) => (
        <div key={g.id} className="git-file-group" role="group" aria-label={g.title}>
          <div className="git-group-head">
            <span className="git-group-title">{g.title}</span>
            <span className="git-group-count">{g.total}</span>
            {g.id === "staged" && (
              <button
                type="button"
                className="git-icon-btn"
                disabled={working}
                onClick={() => void unstageAll()}
                title="Unstage all"
                aria-label="Unstage all changes"
              >
                <Minus size={13} aria-hidden="true" />
              </button>
            )}
            {g.id === "working" && (
              <button
                type="button"
                className="git-icon-btn"
                disabled={working}
                onClick={() => void stageAll()}
                title="Stage all"
                aria-label="Stage all changes"
              >
                <Plus size={13} aria-hidden="true" />
              </button>
            )}
          </div>
          {g.files.map((f) => {
            const { fileName, dirPath } = splitPath(f.path);
            const st = statusOf(f);
            const selected = !!selectedFile && fileKey(selectedFile) === fileKey(f);
            return (
              <div
                key={fileKey(f)}
                className={`git-file-row${selected ? " selected" : ""}`}
                role="option"
                aria-selected={selected}
                tabIndex={selected || (!selectedFile && f === g.files[0]) ? 0 : -1}
                title={f.old_path ? `${f.old_path} → ${f.path}` : f.path}
                onClick={() => setSelectedFile(f)}
                onKeyDown={(e) => onRowKeyDown(e, f)}
              >
                <span className={`git-st git-st-${st.letter}`} title={st.word}>
                  {st.letter}
                </span>
                <span className="git-file-name">
                  <span className="git-file-base">{fileName}</span>
                  {dirPath && <small className="git-file-dir">{dirPath}</small>}
                </span>
                {/* Fixed-width slot: the counts, or the actions on hover / focus, so
                    the name never moves. */}
                <span className="git-file-slot">
                  <span className="git-file-stat">{renderCounts(f)}</span>
                  <span className="git-file-actions">{renderRowActions(f, g.id)}</span>
                </span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );

  const renderConfirm = (f: GitFileChange) => {
    const untracked = f.status === "U" || f.status === "?";
    const deleted = !untracked && f.status.toUpperCase() === "D";
    const { fileName } = splitPath(f.path);
    let title: string;
    let detail: string;
    let action: string;
    if (untracked) {
      title = `Delete ${fileName}?`;
      detail = "Git does not track this file, so it can't be brought back.";
      action = "Delete file";
    } else if (deleted) {
      title = `Restore ${fileName}?`;
      detail = "The deleted file comes back as it was in the last commit or the staged copy.";
      action = "Restore file";
    } else {
      const a = f.additions ?? parsedDiff.additions;
      const d = f.deletions ?? parsedDiff.deletions;
      title =
        a || d
          ? `Discard ${plural(a, "added line")} and ${plural(d, "removed line")}?`
          : "Discard the changes to this file?";
      detail = `Your edits to ${fileName} will be lost. This can't be undone.`;
      action = "Discard changes";
    }
    return (
      <div className="discard-confirm-box" role="alertdialog" aria-label={title}>
        <AlertCircle size={16} className="discard-confirm-icon" aria-hidden="true" />
        <div className="discard-confirm-text">
          <strong>{title}</strong>
          <span>{detail}</span>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-small"
          autoFocus
          onClick={() => setConfirmDiscardFile(null)}
        >
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-danger btn-small"
          disabled={working}
          onClick={() => void discardFile(f)}
        >
          {action}
        </button>
      </div>
    );
  };

  const renderDiffBody = (f: GitFileChange) => {
    if (loadingDiff) {
      return (
        <div className="git-diff-loading" role="status">
          <span className="git-loading-line">
            <RefreshCw size={14} className="spin" aria-hidden="true" />
            Loading diff…
          </span>
          {[70, 55, 82, 40, 66].map((w) => (
            <span key={w} className="git-skeleton" style={{ width: `${w}%` }} />
          ))}
        </div>
      );
    }
    if (diffError) {
      return (
        <div className="git-state">
          <AlertCircle size={28} className="git-state-icon danger" aria-hidden="true" />
          <strong>Couldn't load this diff</strong>
          <p className="git-state-detail">{diffError}</p>
        </div>
      );
    }
    if (parsedDiff.hunks.length === 0) {
      const binary = isBinaryDiff(rawDiff);
      return (
        <div className="git-state">
          <FileCode size={28} className="git-state-icon" aria-hidden="true" />
          <strong>{binary ? "Binary file: no text diff" : "No text changes to show"}</strong>
          <p className="git-state-detail">
            {binary
              ? `${f.path} is not a text file.`
              : f.status.toUpperCase() === "D"
                ? "The file was deleted."
                : "The file is empty, or only its mode or name changed."}
          </p>
          {onOpenEditor && f.status.toUpperCase() !== "D" && (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => onOpenEditor(summary?.repo_root ?? dir, f.path)}
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>Open file</span>
            </button>
          )}
        </div>
      );
    }
    if (viewMode === "unified") {
      return (
        <div className="diff-unified-view">
          {parsedDiff.hunks.map((hunk, hIdx) => (
            <div key={`hunk-${hIdx}`} className="diff-hunk">
              <div className="hunk-header-row">
                <span className="hunk-header-label">{hunk.header}</span>
              </div>
              {hunk.lines.map((line, lIdx) => (
                <div
                  key={`line-${hIdx}-${lIdx}`}
                  className={`diff-line-row diff-line-${line.type}`}
                >
                  <span className="diff-line-num old-num">{line.oldLineNumber ?? ""}</span>
                  <span className="diff-line-num new-num">{line.newLineNumber ?? ""}</span>
                  <span className="diff-line-marker">
                    {line.type === "add" ? "+" : line.type === "delete" ? "−" : " "}
                  </span>
                  <span className="diff-line-content">{line.content}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      );
    }
    return (
      <div className="diff-split-view">
        <div className="diff-split-column-headers">
          <div className="split-header-col left-header">
            <span className="split-header-tag">{f.staged ? "Last commit" : "Before"}</span>
          </div>
          <div className="split-header-col right-header">
            <span className="split-header-tag">{f.staged ? "Staged" : "Working copy"}</span>
          </div>
        </div>
        {parsedDiff.hunks.map((hunk, hIdx) => (
          <div key={`split-hunk-${hIdx}`} className="diff-split-hunk">
            <div className="hunk-header-row">
              <span className="hunk-header-label">{hunk.header}</span>
            </div>
            <div className="split-rows-table">
              {buildSplitRows(hunk).map((row, rIdx) => (
                <div key={`split-row-${hIdx}-${rIdx}`} className="split-row">
                  <div
                    className={`split-col left-col ${row.left ? `diff-line-${row.left.type}` : "empty-col"}`}
                  >
                    <span className="diff-line-num">{row.left?.lineNumber ?? ""}</span>
                    <span className="diff-line-marker">
                      {row.left?.type === "delete" ? "−" : " "}
                    </span>
                    <span className="diff-line-content">{row.left?.content ?? ""}</span>
                  </div>
                  <div
                    className={`split-col right-col ${row.right ? `diff-line-${row.right.type}` : "empty-col"}`}
                  >
                    <span className="diff-line-num">{row.right?.lineNumber ?? ""}</span>
                    <span className="diff-line-marker">
                      {row.right?.type === "add" ? "+" : " "}
                    </span>
                    <span className="diff-line-content">{row.right?.content ?? ""}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  };

  const renderDiffPane = () => {
    const f = selectedFile;
    if (!f) {
      return (
        <div className="git-state">
          <FileCode size={28} className="git-state-icon" aria-hidden="true" />
          <strong>No file selected</strong>
          <p className="git-state-detail">Pick a file on the left to see what changed.</p>
        </div>
      );
    }
    const st = statusOf(f);
    const { fileName, dirPath } = splitPath(f.path);
    const untracked = f.status === "U" || f.status === "?";
    return (
      <>
        <div className="git-diff-bar">
          <span className={`git-st git-st-${st.letter}`} title={st.word}>
            {st.letter}
          </span>
          <span className="git-diff-path" title={f.path}>
            {dirPath && <span className="git-diff-dir">{dirPath}/</span>}
            {fileName}
          </span>
          {f.staged && <span className="git-diff-tag">Staged</span>}
          <div className="git-seg" role="group" aria-label="Diff view">
            <button
              type="button"
              aria-pressed={viewMode === "unified"}
              onClick={() => setViewMode("unified")}
            >
              <AlignLeft size={13} aria-hidden="true" />
              <span>Unified</span>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "split"}
              onClick={() => setViewMode("split")}
            >
              <Columns size={13} aria-hidden="true" />
              <span>Split</span>
            </button>
          </div>
          {!f.staged && (
            <button
              type="button"
              className="btn btn-ghost btn-small git-btn-danger"
              disabled={working}
              onClick={() => askDiscard(f)}
            >
              {untracked ? (
                <Trash2 size={13} aria-hidden="true" />
              ) : (
                <RotateCcw size={13} aria-hidden="true" />
              )}
              <span>{untracked ? "Delete" : "Discard"}</span>
            </button>
          )}
          {f.staged ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              disabled={working}
              onClick={() => void unstageFile(f)}
            >
              <Minus size={13} aria-hidden="true" />
              <span>Unstage file</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={working}
              onClick={() => void stageFile(f)}
            >
              <Plus size={13} aria-hidden="true" />
              <span>Stage file</span>
            </button>
          )}
        </div>
        {confirmDiscardFile && fileKey(confirmDiscardFile) === fileKey(f) && renderConfirm(f)}
        <div
          className="diff-editor-body"
          role="region"
          tabIndex={0}
          aria-label={`Changes in ${f.path}`}
        >
          {renderDiffBody(f)}
        </div>
      </>
    );
  };

  const renderBody = () => {
    if (!summary && loading) {
      return (
        <div className="git-state" role="status">
          <RefreshCw size={22} className="spin git-state-icon" aria-hidden="true" />
          <strong>Loading changes…</strong>
        </div>
      );
    }
    if (!summary) {
      return (
        <div className="git-state">
          <AlertCircle size={28} className="git-state-icon danger" aria-hidden="true" />
          <strong>Couldn't read the changes</strong>
          <p className="git-state-detail">{loadError ?? "Unknown error."}</p>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => void loadChanges()}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>Try again</span>
          </button>
        </div>
      );
    }
    if (summary.clean) {
      return (
        <div className="git-state">
          <span className="git-state-badge" aria-hidden="true">
            <Check size={18} />
          </span>
          <strong>Working tree clean</strong>
          <p className="git-state-detail">
            No changes to review
            {summary.branch ? (
              <>
                {" "}
                on <code>{summary.branch}</code>
              </>
            ) : null}
            . Edits made here or by AI agents show up after a refresh.
          </p>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={loading}
            onClick={() => void loadChanges()}
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>
      );
    }
    return (
      <div className="git-changes-content">
        <div
          className="git-changes-sidebar"
          style={{ flexBasis: `${sidebarWidth}px`, width: `${sidebarWidth}px` }}
        >
          <div className="git-filter">
            <Search size={13} className="git-filter-icon" aria-hidden="true" />
            <input
              type="text"
              className="text-input git-filter-input"
              placeholder="Filter changed files…"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              aria-label="Filter changed files"
              spellCheck={false}
            />
          </div>
          {renderFileList()}
        </div>
        <div
          className="git-changes-divider"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize file list"
          aria-valuemin={SIDEBAR_MIN}
          aria-valuemax={SIDEBAR_MAX}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          onPointerDown={beginSidebarResize}
          onKeyDown={onDividerKeyDown}
        />
        <div className="git-diff-viewer" role="region" aria-label="Diff">
          {renderDiffPane()}
        </div>
      </div>
    );
  };

  return (
    <div className="modal-backdrop git-changes-backdrop" {...backdrop}>
      <div
        ref={modalRef}
        className="git-changes-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="modal-header git-changes-header">
          <div className="git-changes-titles">
            <h3 id={titleId} className="git-changes-title">
              Review changes
            </h3>
            {summary && (
              <p className="git-changes-subtitle">
                {summary.branch && <code className="git-branch">{summary.branch}</code>}
                {summary.branch && " · "}
                {plural(fileCount, "file")}
                {totals && (totals.additions > 0 || totals.deletions > 0) && (
                  <>
                    {" · "}
                    <span className="git-add">+{totals.additions}</span>{" "}
                    <span className="git-del">−{totals.deletions}</span>
                  </>
                )}
              </p>
            )}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => void loadChanges()}
            disabled={loading}
            title="Reload the list of changed files (e.g. after editing files outside Kai)"
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} aria-hidden="true" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            className="btn-close"
            onClick={onClose}
            title="Close (Esc)"
            aria-label="Close review changes"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="git-banners" aria-live="polite">
          {statusMsg && <div className="git-action-banner">{statusMsg}</div>}
          {(actionError || (summary && loadError)) && (
            <div className="git-error-banner" role="alert">
              <AlertCircle size={14} aria-hidden="true" />
              <span>{actionError ?? loadError}</span>
              <button
                type="button"
                className="git-icon-btn"
                aria-label="Dismiss error"
                onClick={() => {
                  setActionError(null);
                  setLoadError(null);
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        {renderBody()}
      </div>
    </div>
  );
};
