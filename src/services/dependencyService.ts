import { invoke } from "@tauri-apps/api/core";
import { isTauriAvailable } from "./ptyService";
import type { ShellProfile } from "../types/terminal";

/** One install step from the backend (`src-tauri/src/dependencies.rs`). */
export interface InstallPlan {
  command: string;
  via: string;
  needs_admin: boolean;
  note: string | null;
}

export interface DependencyStatus {
  id: string;
  name: string;
  purpose: string;
  kind: "tool" | "ai-cli";
  available: boolean;
  version: string | null;
  path: string | null;
  problem: string | null;
  install: InstallPlan | null;
  manual_url: string;
}

export interface DependencyReport {
  platform: "windows" | "macos" | "linux";
  package_manager: string | null;
  flatpak: boolean;
  items: DependencyStatus[];
  /**
   * One command for every core tool (Git, Node.js and npm) that is missing and can be
   * installed here; tools already installed are left out. `null` when there is none.
   */
  install_missing: (InstallPlan & { ids: string[] }) | null;
  notes: string[];
}

/**
 * What this machine still needs. `refresh` first picks up tools installed since Kai
 * started (the Re-check button); it can take a few seconds. `null` outside the app.
 */
export async function checkDependencies(refresh = false): Promise<DependencyReport | null> {
  if (!isTauriAvailable()) return null;
  return invoke<DependencyReport>("check_dependencies_cmd", { refresh });
}

/** A tool (not an optional AI CLI) that is missing or unusable. */
export function needsAttention(item: DependencyStatus): boolean {
  return !item.available || item.problem !== null;
}

/** Ids of the core tools that need attention, sorted: the startup reminder's key. */
export function missingCoreIds(report: DependencyReport): string[] {
  return report.items
    .filter((i) => i.kind === "tool" && needsAttention(i))
    .map((i) => i.id)
    .sort();
}

const REMINDER_KEY = "kai.dependencySetup.dismissed";

/**
 * Whether to open the setup at launch: some core tool needs attention, and the user has
 * not already closed the setup for this exact set (so it never nags every launch, but
 * does come back if something else goes missing).
 */
export function shouldRemindAtStartup(report: DependencyReport): boolean {
  const missing = missingCoreIds(report);
  if (missing.length === 0) return false;
  try {
    return localStorage.getItem(REMINDER_KEY) !== missing.join(",");
  } catch {
    return true;
  }
}

/** Remembers that the user saw (and closed) the setup for what is missing now. */
export function rememberReminderDismissed(report: DependencyReport): void {
  try {
    localStorage.setItem(REMINDER_KEY, missingCoreIds(report).join(","));
  } catch {
    // Storage unavailable: the reminder may show again next launch.
  }
}

const baseName = (p: string) =>
  p
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/\.exe$/, "");

const POSIX_SHELLS = new Set(["bash", "zsh", "sh", "fish", "dash", "ksh"]);

/**
 * The shell an install command is typed into. Install commands are written for
 * PowerShell/cmd on Windows and for POSIX-style shells elsewhere, so the user's
 * default is used when it is one of those, and a matching shell otherwise (a WSL or
 * Git Bash default on Windows would install into the wrong system, and Nushell does
 * not read `&&`). `undefined` means "the default shell".
 */
export function pickInstallShell(
  platform: DependencyReport["platform"],
  shells: ShellProfile[],
  current: ShellProfile | undefined
): string | undefined {
  if (platform === "windows") {
    const ok = (s: ShellProfile) =>
      !s.is_wsl && ["powershell", "pwsh", "cmd"].includes(baseName(s.path));
    if (current && ok(current)) return current.path;
    const pick =
      shells.find((s) => !s.is_wsl && baseName(s.path) === "powershell") ??
      shells.find((s) => !s.is_wsl && baseName(s.path) === "pwsh") ??
      shells.find(ok);
    return pick?.path;
  }
  if (!current || POSIX_SHELLS.has(baseName(current.path))) return current?.path;
  return shells.find((s) => POSIX_SHELLS.has(baseName(s.path)))?.path;
}
