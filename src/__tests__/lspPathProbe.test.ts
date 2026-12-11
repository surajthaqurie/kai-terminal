import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * P6: finding a language server on PATH ran a synchronous `which` child process per
 * missing server on macOS and Linux (up to 2 s each, event loop blocked). The lookup is
 * now a PATH scan in JS, asynchronous on the detection path, with no child process.
 */
const calls = vi.hoisted(() => ({ execSync: [] as string[], exec: [] as string[] }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    execSync: ((command: string) => {
      calls.execSync.push(command);
      throw new Error("not found");
    }) as unknown as typeof actual.execSync,
    exec: ((command: string, _options: unknown, callback: (e: null, out: string) => void) => {
      calls.exec.push(command);
      setTimeout(() => callback(null, "1.0.0\n"), 1);
      return {};
    }) as unknown as typeof actual.exec,
  };
});

import {
  KNOWN_LSP_SERVERS,
  detectInstalledLspServersAsync,
  isCommandAvailable,
  isCommandAvailableAsync,
  resetLspDetectionCache,
} from "../core/lspBridge";

let binDir = "";
const saved = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT };
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;

function asPlatform(platform: string): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

beforeEach(() => {
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), "kai-lsp-path-"));
  process.env.PATH = binDir;
  calls.execSync.length = 0;
  calls.exec.length = 0;
  resetLspDetectionCache();
});

afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  process.env.PATH = saved.PATH;
  if (saved.PATHEXT === undefined) delete process.env.PATHEXT;
  else process.env.PATHEXT = saved.PATHEXT;
  fs.rmSync(binDir, { recursive: true, force: true });
});

describe("language-server PATH lookup (P6)", () => {
  it("runs no child process for a server that is not installed (Linux and macOS)", async () => {
    for (const platform of ["linux", "darwin"]) {
      asPlatform(platform);
      expect(isCommandAvailable("kai-missing-language-server")).toBe(false);
      expect(await isCommandAvailableAsync("kai-missing-language-server")).toBe(false);
    }
    const detected = await detectInstalledLspServersAsync();
    expect(detected.every((d) => !d.isAvailable)).toBe(true);
    expect(calls.execSync).toEqual([]);
    expect(calls.exec).toEqual([]);
  });

  it("finds an executable on PATH without a child process, asynchronously", async () => {
    const entry = KNOWN_LSP_SERVERS[0];
    const isWindows = process.platform === "win32";
    if (isWindows) process.env.PATHEXT = ".CMD;.EXE";
    const file = path.join(binDir, entry.command + (isWindows ? ".cmd" : ""));
    fs.writeFileSync(file, "");
    fs.chmodSync(file, 0o755);
    expect(isCommandAvailable(entry.command)).toBe(true);
    expect(await isCommandAvailableAsync(entry.command)).toBe(true);
    const detected = await detectInstalledLspServersAsync();
    expect(detected.find((d) => d.command === entry.command)?.isAvailable).toBe(true);
    expect(calls.execSync).toEqual([]);
    // Only the version probe of the server found runs a process.
    expect(calls.exec).toEqual([`${entry.command} --version`]);
  });

  it.skipIf(process.platform === "win32")(
    "does not count a file without execute permission (as `which` did not)",
    async () => {
      const entry = KNOWN_LSP_SERVERS[0];
      const file = path.join(binDir, entry.command);
      fs.writeFileSync(file, "");
      fs.chmodSync(file, 0o644);
      expect(isCommandAvailable(entry.command)).toBe(false);
      expect(await isCommandAvailableAsync(entry.command)).toBe(false);
    }
  );

  it("never accepts a name with path or shell characters", async () => {
    for (const bad of ["../x", "a b", "x;rm", "x/y"]) {
      expect(isCommandAvailable(bad)).toBe(false);
      expect(await isCommandAvailableAsync(bad)).toBe(false);
    }
  });
});
