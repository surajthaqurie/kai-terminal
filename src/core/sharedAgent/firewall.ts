/**
 * Windows Firewall and the share port.
 *
 * The most common reason "the same-network address doesn't work" is that
 * Windows Firewall drops inbound connections to the port: the host works from
 * this PC (loopback is never filtered) but not from any other. Kai can add one
 * inbound rule, limited to the local subnet, for exactly the share port. Adding
 * it needs administrator rights, so Windows asks once (UAC); checking it does
 * not. Other systems report `supported: false`.
 */
import { execFile } from "child_process";
import path from "path";
import type { FirewallStatus } from "./types";

/** The one rule Kai owns. Replaced (never duplicated) when the port changes. */
export const FIREWALL_RULE_NAME = "Kai Terminal Shared Agent";

export interface RunResult {
  code: number;
  stdout: string;
}

/** Runs a program without a shell; never throws. */
export type Runner = (file: string, args: string[], timeoutMs: number) => Promise<RunResult>;

const defaultRunner: Runner = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        const code =
          err === null
            ? 0
            : typeof (err as { code?: unknown }).code === "number"
              ? (err as { code: number }).code
              : 1;
        resolve({ code, stdout: String(stdout ?? "") });
      }
    );
  });

/** System32 tools by absolute path, so a same-named exe in the open folder is never run. */
function system32(...parts: string[]): string {
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  return path.win32.join(root, "System32", ...parts);
}

export interface FirewallDeps {
  platform?: NodeJS.Platform;
  run?: Runner;
}

const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;

/** Is Kai's inbound rule there, for this port? */
export async function firewallStatus(
  port: number,
  deps: FirewallDeps = {}
): Promise<FirewallStatus> {
  if ((deps.platform ?? process.platform) !== "win32") {
    return { supported: false, port, allowed: null, message: "" };
  }
  if (!validPort(port)) return { supported: true, port, allowed: null, message: "Unknown port." };
  const run = deps.run ?? defaultRunner;
  const res = await run(
    system32("netsh.exe"),
    ["advfirewall", "firewall", "show", "rule", `name=${FIREWALL_RULE_NAME}`, "verbose"],
    10_000
  );
  // netsh exits 1 with "No rules match the specified criteria." when there is none.
  // The labels are translated on non-English Windows; the port number is not.
  const allowed = res.code === 0 && new RegExp(`(^|[^0-9])${port}([^0-9]|$)`, "m").test(res.stdout);
  return {
    supported: true,
    port,
    allowed,
    message: allowed
      ? `Windows Firewall lets PCs on your network reach port ${port}.`
      : res.code === 0
        ? `Kai's firewall rule is for another port. Allow port ${port} so other PCs can connect.`
        : `Windows Firewall may block other PCs from reaching port ${port}.`,
  };
}

/**
 * Adds (or replaces) the inbound rule for `port`, limited to the local subnet.
 * Windows shows its administrator prompt; declining it leaves everything as it was.
 */
export async function allowThroughFirewall(
  port: number,
  deps: FirewallDeps = {}
): Promise<FirewallStatus> {
  if ((deps.platform ?? process.platform) !== "win32") {
    return { supported: false, port, allowed: null, message: "" };
  }
  if (!validPort(port)) throw new Error("Unknown port.");
  const run = deps.run ?? defaultRunner;
  const netsh = system32("netsh.exe");
  // `port` is a checked integer and the rule name a constant: nothing typed by anyone
  // reaches this command line.
  const inner =
    // Unquoted first token: cmd /c strips the outer quotes of a line that starts with one.
    `/c ${netsh} advfirewall firewall delete rule name="${FIREWALL_RULE_NAME}" >nul 2>&1 & ` +
    `${netsh} advfirewall firewall add rule name="${FIREWALL_RULE_NAME}" dir=in action=allow ` +
    `protocol=TCP localport=${port} remoteip=localsubnet profile=any`;
  const ps =
    `$ErrorActionPreference='Stop'; ` +
    `Start-Process -FilePath '${system32("cmd.exe")}' -ArgumentList '${inner.replace(/'/g, "''")}' ` +
    `-Verb RunAs -WindowStyle Hidden -Wait`;
  const res = await run(
    system32("WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
    // Under the desktop shell's 45 s request limit, so the answer always arrives.
    40_000
  );
  const after = await firewallStatus(port, { ...deps, run });
  if (after.allowed) return after;
  return {
    ...after,
    message:
      res.code !== 0
        ? "Windows did not allow the change (the administrator prompt was declined or failed). Try again, or allow the port in Windows Security → Firewall."
        : after.message,
  };
}
