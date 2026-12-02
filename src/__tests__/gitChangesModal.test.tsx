// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import type { GitChangesSummary, GitFileChange } from "../services/projectService";

const git = vi.hoisted(() => ({
  summary: null as unknown as GitChangesSummary,
  diff: "",
  getGitChanges: vi.fn(),
  getGitDiff: vi.fn(),
  stageGitFile: vi.fn(async () => ""),
  unstageGitFile: vi.fn(async () => ""),
  discardGitFile: vi.fn(async () => ""),
  runGitAction: vi.fn(async () => ""),
}));

vi.mock("../services/projectService", () => ({
  getGitChanges: git.getGitChanges,
  getGitDiff: git.getGitDiff,
  stageGitFile: git.stageGitFile,
  unstageGitFile: git.unstageGitFile,
  discardGitFile: git.discardGitFile,
  runGitAction: git.runGitAction,
}));

import { GitChangesModal, totalLineCounts } from "../components/GitChangesModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const file = (
  path: string,
  status: string,
  staged: boolean,
  additions: number | null = 1,
  deletions: number | null = 0
): GitFileChange => ({ path, status, staged, old_path: null, additions, deletions });

const DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
-old line
+new line
 same
`;

let host: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onOpenEditor = vi.fn();

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
const render = async () => {
  await act(async () =>
    root.render(<GitChangesModal dir="/repo" onClose={onClose} onOpenEditor={onOpenEditor} />)
  );
  await flush();
};
const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);
const rows = () => [...host.querySelectorAll<HTMLElement>(".git-file-row")];
const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label
  );
const click = async (el: Element | undefined | null) => {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
  await flush();
};

beforeEach(() => {
  git.summary = {
    repo_root: "/repo",
    branch: "main",
    clean: false,
    staged: [file("docs/new.md", "A", true, 96, 0)],
    working_tree: [file("src/a.ts", "M", false, 24, 9), file("src/old.css", "D", false, 0, 28)],
    untracked: [file("notes/todo.md", "U", false, 12, 0), file("logo.png", "U", false, null, null)],
    total_changes: 5,
  };
  git.diff = DIFF;
  git.getGitChanges.mockReset().mockImplementation(async () => git.summary);
  git.getGitDiff.mockReset().mockImplementation(async () => git.diff);
  for (const fn of [git.stageGitFile, git.unstageGitFile, git.discardGitFile, git.runGitAction])
    fn.mockClear();
  onClose.mockReset();
  onOpenEditor.mockReset();
  localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("totalLineCounts", () => {
  it("adds the known counts and reports nothing when no file has any", () => {
    expect(totalLineCounts(git.summary.working_tree)).toEqual({ additions: 24, deletions: 37 });
    expect(totalLineCounts([file("x", "M", false, null, null)])).toBeNull();
  });
});

describe("GitChangesModal", () => {
  it("sums the branch, files and lines in the header subtitle", async () => {
    await render();
    expect($(".git-changes-subtitle")?.textContent).toBe("main · 5 files · +132 −37");
  });

  it("groups files as Staged / Changes / Untracked with their counts", async () => {
    await render();
    const heads = [...host.querySelectorAll(".git-group-head")].map((h) => h.textContent);
    expect(heads).toEqual(["Staged1", "Changes2", "Untracked2"]);
    expect(button("Unstage all changes")).toBeDefined();
    expect(button("Stage all changes")).toBeDefined();
  });

  it("shows each file's name, folder and line counts; a binary file shows no count", async () => {
    await render();
    const a = rows().find((r) => r.textContent?.includes("a.ts"))!;
    expect(a.querySelector(".git-file-base")?.textContent).toBe("a.ts");
    expect(a.querySelector(".git-file-dir")?.textContent).toBe("src");
    expect(a.querySelector(".git-file-stat")?.textContent).toBe("+24−9");
    const png = rows().find((r) => r.textContent?.includes("logo.png"))!;
    expect(png.querySelector(".git-file-stat")?.textContent).toBe("");
  });

  it("keeps row actions in the same fixed slot as the counts, so the name never moves", async () => {
    await render();
    const row = rows()[1];
    const slot = row.querySelector(".git-file-slot")!;
    expect(slot.querySelector(".git-file-stat")).not.toBeNull();
    expect(slot.querySelector(".git-file-actions button")).not.toBeNull();
    // Nothing between the name and the slot.
    expect(row.querySelector(".git-file-name")?.nextElementSibling).toBe(slot);
  });

  it("selects the first file and shows its diff with a toolbar", async () => {
    await render();
    expect(rows()[0].getAttribute("aria-selected")).toBe("true");
    expect(git.getGitDiff).toHaveBeenCalledWith("/repo", "docs/new.md", true);
    expect($(".git-diff-path")?.textContent).toBe("docs/new.md");
    expect(button("Unstage file")).toBeDefined();
    expect(host.querySelectorAll(".diff-line-add").length).toBe(1);
  });

  it("switches between unified and split views", async () => {
    await render();
    await click(button("Split"));
    expect(button("Split")?.getAttribute("aria-pressed")).toBe("true");
    expect($(".diff-split-view")).not.toBeNull();
    await click(button("Unified"));
    expect($(".diff-unified-view")).not.toBeNull();
  });

  it("moves through the files with the arrow keys", async () => {
    await render();
    rows()[0].focus();
    await act(async () => {
      rows()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    await flush();
    expect(rows()[1].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(rows()[1]);
  });

  it("stages a file and keeps it selected in its new group", async () => {
    await render();
    await click(rows()[1]); // src/a.ts (Changes)
    git.summary = {
      ...git.summary,
      staged: [...git.summary.staged, file("src/a.ts", "M", true, 24, 9)],
      working_tree: [file("src/old.css", "D", false, 0, 28)],
    };
    await click(button("Stage file"));
    expect(git.stageGitFile).toHaveBeenCalledWith("/repo", "src/a.ts");
    const selected = rows().find((r) => r.getAttribute("aria-selected") === "true")!;
    expect(selected.textContent).toContain("a.ts");
    expect($(".git-diff-tag")?.textContent).toBe("Staged");
    expect($(".git-action-banner")?.textContent).toBe("Staged src/a.ts");
  });

  it("asks before discarding, naming the lines that will be lost; Cancel keeps them", async () => {
    await render();
    await click(button("Discard changes in src/a.ts"));
    const box = $(".discard-confirm-box")!;
    expect(box.getAttribute("role")).toBe("alertdialog");
    expect(box.textContent).toContain("Discard 24 added lines and 9 removed lines?");
    expect(document.activeElement?.textContent).toBe("Cancel");
    await click(button("Cancel"));
    expect($(".discard-confirm-box")).toBeNull();
    expect(git.discardGitFile).not.toHaveBeenCalled();

    await click(button("Discard changes in src/a.ts"));
    await click(button("Discard changes"));
    expect(git.discardGitFile).toHaveBeenCalledWith("/repo", "src/a.ts");
  });

  it("words the confirmation for an untracked file (delete) and a deleted file (restore)", async () => {
    await render();
    await click(button("Delete notes/todo.md"));
    expect($(".discard-confirm-box")?.textContent).toContain("Delete todo.md?");
    expect(button("Delete file")).toBeDefined();
    await click(button("Discard changes in src/old.css"));
    expect($(".discard-confirm-box")?.textContent).toContain("Restore old.css?");
    expect(button("Restore file")).toBeDefined();
  });

  it("filters the list and says when nothing matches", async () => {
    await render();
    const input = $<HTMLInputElement>('input[aria-label="Filter changed files"]')!;
    const type = (v: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("todo");
    expect(rows().map((r) => r.querySelector(".git-file-base")?.textContent)).toEqual(["todo.md"]);
    await type("zzz");
    expect(rows()).toHaveLength(0);
    expect($(".git-list-note")?.textContent).toContain("zzz");
  });

  it("shows a binary file as such and offers to open it", async () => {
    git.diff = "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ";
    await render();
    expect(host.textContent).toContain("Binary file: no text diff");
    await click(button("Open file"));
    expect(onOpenEditor).toHaveBeenCalledWith("/repo", "docs/new.md");
  });

  it("shows a loading state while the diff loads", async () => {
    let resolve!: (d: string) => void;
    git.getGitDiff.mockImplementation(() => new Promise<string>((r) => (resolve = r)));
    await render();
    expect(host.textContent).toContain("Loading diff…");
    await act(async () => resolve(DIFF));
    await flush();
    expect(host.textContent).not.toContain("Loading diff…");
  });

  it("shows a clean tree with a Refresh", async () => {
    git.summary = { ...git.summary, clean: true, staged: [], working_tree: [], untracked: [] };
    await render();
    expect(host.textContent).toContain("Working tree clean");
    expect($(".git-changes-content")).toBeNull();
    git.getGitChanges.mockClear();
    await click([...host.querySelectorAll<HTMLButtonElement>(".git-state button")][0]);
    expect(git.getGitChanges).toHaveBeenCalledTimes(1);
  });

  it("a failed action shows an error that can be dismissed, and the list reloads", async () => {
    await render();
    git.stageGitFile.mockRejectedValueOnce(new Error("index.lock exists"));
    git.getGitChanges.mockClear();
    await click(button("Stage all changes"));
    await click(button("Stage src/a.ts"));
    expect($(".git-error-banner")?.textContent).toContain("index.lock exists");
    expect(git.getGitChanges).toHaveBeenCalled();
    await click(button("Dismiss error"));
    expect($(".git-error-banner")).toBeNull();
  });

  it("is a labelled, movable dialog that closes from its backdrop", async () => {
    await render();
    const dialog = $('[role="dialog"]')!;
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe(
      "Review changes"
    );
    expect(dialog.classList.contains("is-movable")).toBe(true);
    expect($(".modal-header")?.classList.contains("is-drag-handle")).toBe(true);
    const backdrop = $(".modal-backdrop")!;
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
