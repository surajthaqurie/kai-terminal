// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { parseUnifiedDiff, buildSplitRows } from "../components/GitChangesModal";

describe("Unified Diff Parser", () => {
  it("parses standard unified diff with additions, deletions, and context", () => {
    const sampleDiff = `--- a/src/App.tsx
+++ b/src/App.tsx
@@ -10,6 +10,8 @@ import { useState } from "react";
 const x = 1;
-const y = 2;
+const y = 20;
+const z = 30;
 const w = 4;
`;
    const parsed = parseUnifiedDiff(sampleDiff);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(1);

    const hunk = parsed.hunks[0];
    expect(hunk.oldStart).toBe(10);
    expect(hunk.newStart).toBe(10);
    expect(hunk.lines).toHaveLength(5);

    // Context line 1
    expect(hunk.lines[0]).toEqual({
      type: "context",
      oldLineNumber: 10,
      newLineNumber: 10,
      content: "const x = 1;",
    });

    // Deletion
    expect(hunk.lines[1]).toEqual({
      type: "delete",
      oldLineNumber: 11,
      content: "const y = 2;",
    });

    // Additions
    expect(hunk.lines[2]).toEqual({
      type: "add",
      newLineNumber: 11,
      content: "const y = 20;",
    });
    expect(hunk.lines[3]).toEqual({
      type: "add",
      newLineNumber: 12,
      content: "const z = 30;",
    });

    // Context line 2
    expect(hunk.lines[4]).toEqual({
      type: "context",
      oldLineNumber: 12,
      newLineNumber: 13,
      content: "const w = 4;",
    });
  });

  it("handles newly added untracked files with all additions", () => {
    const newFileDiff = `--- /dev/null
+++ b/src/newFile.ts
@@ -0,0 +1,3 @@
+export const hello = "world";
+export const count = 42;
+console.log(hello);
`;
    const parsed = parseUnifiedDiff(newFileDiff);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.additions).toBe(3);
    expect(parsed.deletions).toBe(0);
    expect(parsed.hunks[0].lines.every((l) => l.type === "add")).toBe(true);
  });

  it("handles deleted files with all deletions", () => {
    const deletedDiff = `--- a/src/oldFile.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-const old1 = 1;
-const old2 = 2;
`;
    const parsed = parseUnifiedDiff(deletedDiff);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.additions).toBe(0);
    expect(parsed.deletions).toBe(2);
    expect(parsed.hunks[0].lines.every((l) => l.type === "delete")).toBe(true);
  });

  it("handles empty or blank diff gracefully", () => {
    const parsed = parseUnifiedDiff("");
    expect(parsed.hunks).toHaveLength(0);
    expect(parsed.additions).toBe(0);
    expect(parsed.deletions).toBe(0);
  });
});

describe("Split (Side-by-Side) Diff Builder", () => {
  it("aligns modifications into side-by-side rows", () => {
    const sampleDiff = `@@ -1,3 +1,3 @@
 context 1
-deleted line
+added line
 context 2
`;
    const parsed = parseUnifiedDiff(sampleDiff);
    expect(parsed.hunks).toHaveLength(1);

    const splitRows = buildSplitRows(parsed.hunks[0]);
    expect(splitRows).toHaveLength(3);

    // Row 0: Context
    expect(splitRows[0].left?.content).toBe("context 1");
    expect(splitRows[0].right?.content).toBe("context 1");

    // Row 1: Modified (delete on left, add on right)
    expect(splitRows[1].left?.type).toBe("delete");
    expect(splitRows[1].left?.content).toBe("deleted line");
    expect(splitRows[1].right?.type).toBe("add");
    expect(splitRows[1].right?.content).toBe("added line");

    // Row 2: Context
    expect(splitRows[2].left?.content).toBe("context 2");
    expect(splitRows[2].right?.content).toBe("context 2");
  });

  it("handles unequal number of additions and deletions", () => {
    const sampleDiff = `@@ -1,2 +1,4 @@
-del 1
-del 2
+add 1
+add 2
+add 3
`;
    const parsed = parseUnifiedDiff(sampleDiff);
    const splitRows = buildSplitRows(parsed.hunks[0]);
    // Max of 2 deletes and 3 adds = 3 rows
    expect(splitRows).toHaveLength(3);
    expect(splitRows[0].left?.content).toBe("del 1");
    expect(splitRows[0].right?.content).toBe("add 1");
    expect(splitRows[1].left?.content).toBe("del 2");
    expect(splitRows[1].right?.content).toBe("add 2");
    expect(splitRows[2].left).toBeUndefined();
    expect(splitRows[2].right?.content).toBe("add 3");
  });
});

describe("Project Git Changes Service APIs", () => {
  it("rejects getGitChanges outside Tauri environment with actionable error", async () => {
    const { getGitChanges } = await import("../services/projectService");
    await expect(getGitChanges("/tmp")).rejects.toThrow(
      "Git actions are only available inside the desktop app."
    );
  });

  it("rejects getGitDiff outside Tauri environment with actionable error", async () => {
    const { getGitDiff } = await import("../services/projectService");
    await expect(getGitDiff("/tmp", "file.ts")).rejects.toThrow(
      "Git actions are only available inside the desktop app."
    );
  });

  it("rejects stageGitFile outside Tauri environment with actionable error", async () => {
    const { stageGitFile } = await import("../services/projectService");
    await expect(stageGitFile("/tmp", "file.ts")).rejects.toThrow(
      "Git actions are only available inside the desktop app."
    );
  });

  it("rejects unstageGitFile outside Tauri environment with actionable error", async () => {
    const { unstageGitFile } = await import("../services/projectService");
    await expect(unstageGitFile("/tmp", "file.ts")).rejects.toThrow(
      "Git actions are only available inside the desktop app."
    );
  });

  it("rejects discardGitFile outside Tauri environment with actionable error", async () => {
    const { discardGitFile } = await import("../services/projectService");
    await expect(discardGitFile("/tmp", "file.ts")).rejects.toThrow(
      "Git actions are only available inside the desktop app."
    );
  });
});

describe("GitChangesModal header", () => {
  it("says what it is, with no icon, no repo path and no fullscreen toggle; a failed load offers a retry", async () => {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { GitChangesModal } = await import("../components/GitChangesModal");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await React.act(async () => {
      root.render(
        React.createElement(GitChangesModal, {
          dir: "/home/user/project",
          onClose: () => {},
        })
      );
      // Flush the mount-time loadChanges rejection (no Tauri in jsdom).
      await Promise.resolve();
    });

    const header = container.querySelector(".git-changes-header")!;
    expect(header.querySelector(".git-changes-title")?.textContent).toBe("Review changes");
    // The only icons in the header are inside its buttons (Refresh, Close).
    expect([...header.querySelectorAll("svg")].every((svg) => svg.closest("button"))).toBe(true);
    expect(container.querySelector(".git-path-badge")).toBeNull();
    expect(container.querySelector('[aria-label="Enter fullscreen"]')).toBeNull();
    expect(container.querySelector(".git-resize-handle")).toBeNull();
    // Refresh is a labelled button.
    const refresh = [...header.querySelectorAll("button")].find((b) => b.textContent === "Refresh");
    expect(refresh).toBeDefined();

    // Outside the desktop app the list can't load: say so and offer a retry.
    expect(container.textContent).toContain("Couldn't read the changes");
    const retry = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Try again"
    );
    expect(retry).toBeDefined();

    root.unmount();
    container.remove();
  });
});

describe("StatusBar Footer with Active Split Directory, Mode and Git", () => {
  it("renders code mode and git branch in the footer, with no path", async () => {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { StatusBar } = await import("../components/StatusBar");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await React.act(async () => {
      root.render(
        React.createElement(StatusBar, {
          gitBranch: "feature/split-terminal",
          gitDirty: true,
          gitRepoRoot: "/home/user/workspace/kai",
          projectDir: "/home/user/workspace/kai",
          appVersion: "1.0.0",
          updateAvailable: false,
          onViewUpdate: () => {},
          mode: "code",
        })
      );
    });

    // 1. The footer carries no working-directory path.
    expect(container.querySelector(".status-dir")).toBeNull();
    expect(container.textContent).not.toContain("/home/user/workspace/kai");

    // 2. Code mode pill is displayed
    const modePill = container.querySelector(".status-mode-pill");
    expect(modePill?.textContent).toContain("Code Mode");

    // 3. Git branch and dirty dot are displayed
    const branchText = container.querySelector(".status-git-branch");
    expect(branchText?.textContent).toBe("feature/split-terminal");

    const gitDot = container.querySelector(".status-git-dot");
    expect(gitDot?.classList.contains("dirty")).toBe(true);

    // 4. Order is strictly mode pill -> git
    const statusLeftChildren = Array.from(container.querySelector(".status-left")?.children || []);
    expect(statusLeftChildren[0]?.classList.contains("status-mode-pill")).toBe(true);
    expect(statusLeftChildren[1]?.classList.contains("status-git-wrap")).toBe(true);
    expect(statusLeftChildren).toHaveLength(2);

    // 5. Footer git menu removed: branch is display-only, no Changes menu.
    expect(container.querySelector(".status-git-menu")).toBeNull();
    expect(container.querySelector("button.status-git-btn")).toBeNull();

    root.unmount();
    container.remove();
  });

  it("never shows a project name: a pane outside the project renders the Terminal pill", async () => {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { StatusBar } = await import("../components/StatusBar");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await React.act(async () => {
      root.render(
        React.createElement(StatusBar, {
          gitBranch: "main",
          gitDirty: false,
          gitRepoRoot: "/home/user/other",
          projectDir: "/home/user/other",
          appVersion: "1.0.0",
          updateAvailable: false,
          onViewUpdate: () => {},
          mode: "terminal",
        })
      );
    });

    const pill = container.querySelector<HTMLElement>(".status-mode-pill");
    expect(pill).not.toBeNull();
    expect(pill?.tagName).toBe("SPAN");
    expect(pill?.textContent).toBe("Terminal");
    expect(container.querySelector(".status-mode-elsewhere")).toBeNull();

    root.unmount();
    container.remove();
  });

  it("shows the Code Mode pill as display-only text, not a button", async () => {
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { StatusBar } = await import("../components/StatusBar");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await React.act(async () => {
      root.render(
        React.createElement(StatusBar, {
          gitBranch: null,
          gitDirty: false,
          projectDir: "/repo",
          appVersion: "1.0.0",
          updateAvailable: false,
          mode: "code",
        })
      );
    });

    const pill = container.querySelector<HTMLElement>(".status-mode-pill");
    expect(pill?.tagName).toBe("SPAN");
    expect(pill?.textContent).toContain("Code Mode");
    expect(container.querySelector("button.status-mode-pill")).toBeNull();
    // A click leaves it in Code Mode: only the agent ending (or `kai stop`) clears it.
    pill?.click();
    expect(container.querySelector(".status-mode-pill")?.textContent).toContain("Code Mode");

    root.unmount();
    container.remove();
  });
});
