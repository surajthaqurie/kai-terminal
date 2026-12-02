// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import type { ShellProfile } from "../types/terminal";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("../services/ptyService", () => ({ isTauriAvailable: () => true }));
const openExternalUrl = vi.fn(async (_url: string) => {});
vi.mock("../services/updateService", () => ({
  openExternalUrl: (u: string) => openExternalUrl(u),
}));

import {
  missingCoreIds,
  pickInstallShell,
  rememberReminderDismissed,
  shouldRemindAtStartup,
  type DependencyReport,
  type DependencyStatus,
} from "../services/dependencyService";
import { commandKeystrokes, waitForShellQuiet } from "../services/initialCommand";
import { DependencySetupModal } from "../components/DependencySetupModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (over: Partial<DependencyStatus>): DependencyStatus => ({
  id: "git",
  name: "Git",
  purpose: "Git features",
  kind: "tool",
  available: false,
  version: null,
  path: null,
  problem: null,
  install: null,
  manual_url: "https://git-scm.com/download/win",
  ...over,
});

const report = (
  items: DependencyStatus[],
  over: Partial<DependencyReport> = {}
): DependencyReport => ({
  platform: "windows",
  package_manager: "winget",
  flatpak: false,
  items,
  install_missing: null,
  notes: [],
  ...over,
});

const shell = (path: string, extra: Partial<ShellProfile> = {}): ShellProfile => ({
  id: path,
  name: path,
  path,
  is_default: false,
  ...extra,
});

describe("pickInstallShell", () => {
  const ps = shell("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  const pwsh = shell("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  const wsl = shell("C:\\Windows\\System32\\wsl.exe", { is_wsl: true });
  const gitBash = shell("C:\\Program Files\\Git\\bin\\bash.exe");

  it("keeps a PowerShell or cmd default on Windows", () => {
    expect(pickInstallShell("windows", [ps, pwsh], pwsh)).toBe(pwsh.path);
  });

  it("never types a Windows install into WSL or Git Bash", () => {
    expect(pickInstallShell("windows", [wsl, gitBash, pwsh, ps], wsl)).toBe(ps.path);
    expect(pickInstallShell("windows", [gitBash, pwsh], gitBash)).toBe(pwsh.path);
  });

  it("uses the default POSIX shell elsewhere and avoids shells without &&", () => {
    const zsh = shell("/bin/zsh");
    const nu = shell("/usr/bin/nu");
    const bash = shell("/bin/bash");
    expect(pickInstallShell("macos", [zsh], zsh)).toBe("/bin/zsh");
    expect(pickInstallShell("linux", [nu, bash], nu)).toBe("/bin/bash");
    expect(pickInstallShell("linux", [], undefined)).toBeUndefined();
  });
});

describe("startup reminder", () => {
  beforeEach(() => localStorage.clear());

  it("reminds only for missing core tools, once per missing set", () => {
    const r = report([
      item({ id: "node" }),
      item({ id: "git" }),
      item({ id: "claude", kind: "ai-cli" }),
    ]);
    expect(missingCoreIds(r)).toEqual(["git", "node"]);
    expect(shouldRemindAtStartup(r)).toBe(true);
    rememberReminderDismissed(r);
    expect(shouldRemindAtStartup(r)).toBe(false);
    // Git got installed, then something else broke: a new set, so remind again.
    const later = report([item({ id: "node", available: true, problem: "too old" })]);
    expect(shouldRemindAtStartup(later)).toBe(true);
  });

  it("stays quiet when only optional AI CLIs are missing", () => {
    const r = report([
      item({ id: "git", available: true }),
      item({ id: "claude", kind: "ai-cli" }),
    ]);
    expect(shouldRemindAtStartup(r)).toBe(false);
  });
});

describe("initial command typing", () => {
  it("waits for the prompt to go quiet, then types", async () => {
    let t = 0;
    let last = 0;
    const sleep = async (ms: number) => {
      t += ms;
      if (t === 100) last = 100; // the prompt prints at 100 ms
    };
    const ok = await waitForShellQuiet(
      () => last,
      () => true,
      {
        now: () => t,
        sleep,
        quietMs: 400,
      }
    );
    expect(ok).toBe(true);
    expect(t).toBe(500);
  });

  it("types anyway after the limit when the shell prints nothing", async () => {
    let t = 0;
    const ok = await waitForShellQuiet(
      () => 0,
      () => true,
      { now: () => t, sleep: async (ms) => void (t += ms), maxMs: 1000 }
    );
    expect(ok).toBe(true);
    expect(t).toBe(1000);
  });

  it("gives up when the pane restarted or closed", async () => {
    expect(
      await waitForShellQuiet(
        () => 0,
        () => false
      )
    ).toBe(false);
  });

  it("sends exactly one line and refuses control characters", () => {
    expect(commandKeystrokes("  winget install --id Git.Git ")).toBe(
      "winget install --id Git.Git\r"
    );
    expect(commandKeystrokes("a\nb")).toBeNull();
    expect(commandKeystrokes("x\x1b[2J")).toBeNull();
    expect(commandKeystrokes("   ")).toBeNull();
  });
});

describe("DependencySetupModal", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    invoke.mockReset();
    openExternalUrl.mockClear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  const button = (label: string, scope: ParentNode = host) =>
    [...scope.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes(label)
    )!;

  const gitPlan = {
    command: "winget install --id Git.Git -e --source winget",
    via: "winget",
    needs_admin: false,
    note: "Windows may ask for permission to install.",
  };

  it("lists what is missing and runs an install in a new terminal tab", async () => {
    const r = report([
      item({ install: gitPlan }),
      item({ id: "node", name: "Node.js and npm", available: true, version: "22.11.0" }),
      item({
        id: "claude",
        name: "Claude Code",
        kind: "ai-cli",
        manual_url: "https://docs.anthropic.com/en/docs/claude-code",
      }),
    ]);
    invoke.mockResolvedValue(r);
    const onRun = vi.fn();
    const onClose = vi.fn();
    await act(async () =>
      root.render(<DependencySetupModal isOpen onClose={onClose} onRunInTerminal={onRun} />)
    );
    expect(invoke).toHaveBeenCalledWith("check_dependencies_cmd", { refresh: false });

    const git = host.querySelector<HTMLElement>('[data-testid="dep-git"]')!;
    expect(git.textContent).toContain("Not installed");
    expect(git.textContent).toContain(gitPlan.command);
    const node = host.querySelector<HTMLElement>('[data-testid="dep-node"]')!;
    expect(node.textContent).toContain("Installed 22.11.0");
    expect(node.querySelector("button")).toBeNull();

    await act(async () => button("Install with winget", git).click());
    expect(onRun).toHaveBeenCalledWith(gitPlan.command, "Install Git", r);
    expect(onClose).toHaveBeenCalled();
    // Closing marks this missing set as seen for the startup reminder.
    expect(shouldRemindAtStartup(r)).toBe(false);
  });

  it("installs every missing core tool from one tab, skipping installed ones", async () => {
    const all = {
      ids: ["git", "node"],
      command: 'cmd /c "winget install --id Git.Git & winget install --id OpenJS.NodeJS.LTS"',
      via: "winget",
      needs_admin: false,
      note: "Windows may ask for permission to install.",
    };
    const r = report(
      [
        item({ install: gitPlan }),
        item({ id: "node", name: "Node.js and npm", install: { ...gitPlan, command: "n" } }),
      ],
      { install_missing: all }
    );
    invoke.mockResolvedValue(r);
    const onRun = vi.fn();
    await act(async () =>
      root.render(<DependencySetupModal isOpen onClose={vi.fn()} onRunInTerminal={onRun} />)
    );
    const card = host.querySelector<HTMLElement>('[data-testid="dep-install-missing"]')!;
    expect(card.textContent).toContain("Git, Node.js and npm");
    await act(async () => button("Install missing tools with winget", card).click());
    expect(onRun).toHaveBeenCalledWith(all.command, "Install dependencies", r);
  });

  it("shows no combined install when only one tool is missing", async () => {
    const r = report(
      [
        item({ install: gitPlan }),
        item({ id: "node", name: "Node.js and npm", available: true, version: "22.11.0" }),
      ],
      { install_missing: { ...gitPlan, ids: ["git"] } }
    );
    invoke.mockResolvedValue(r);
    await act(async () =>
      root.render(<DependencySetupModal isOpen onClose={vi.fn()} onRunInTerminal={vi.fn()} />)
    );
    expect(host.querySelector('[data-testid="dep-install-missing"]')).toBeNull();
  });

  it("re-reads PATH on the next open after an install, and on Re-check", async () => {
    const r = report([item({ install: gitPlan })]);
    invoke.mockResolvedValue(r);
    const props = { onClose: vi.fn(), onRunInTerminal: vi.fn() };
    await act(async () => root.render(<DependencySetupModal isOpen {...props} />));
    await act(async () => button("Install with winget").click());
    await act(async () => root.render(<DependencySetupModal isOpen={false} {...props} />));
    invoke.mockClear();
    await act(async () => root.render(<DependencySetupModal isOpen {...props} />));
    expect(invoke).toHaveBeenCalledWith("check_dependencies_cmd", { refresh: true });

    invoke.mockClear();
    await act(async () => button("Re-check").click());
    expect(invoke).toHaveBeenCalledWith("check_dependencies_cmd", { refresh: true });
  });

  it("offers the download page when no package manager can install it", async () => {
    invoke.mockResolvedValue(
      report([item({})], { package_manager: null, notes: ["No package manager found."] })
    );
    await act(async () =>
      root.render(<DependencySetupModal isOpen onClose={vi.fn()} onRunInTerminal={vi.fn()} />)
    );
    expect(host.textContent).toContain("No package manager found.");
    expect(button("Install with")).toBeUndefined();
    await act(async () => button("Download page").click());
    expect(openExternalUrl).toHaveBeenCalledWith("https://git-scm.com/download/win");
  });
});
