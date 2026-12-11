import fs from "fs";
import path from "path";
import { normalizeCanonicalForIdentity } from "./registry";

/**
 * Reading a file that the security policy has already cleared (SEC2-02, Step 6), so that a
 * link swapped in after the checks is not followed. Its own module so that the ignore-file
 * reader (`./gitignore`) can use it without an import cycle; `./securityPolicy` re-exports it.
 */

export type VerifiedRead =
  | { ok: true; buf: Buffer; stat: fs.Stats }
  | { ok: false; reason: "missing" | "not_file" | "too_large" | "changed"; stat?: fs.Stats };

export interface VerifiedReadOptions {
  /**
   * Canonical project root. When given, the file must still resolve inside it at the moment
   * it is read (a parent folder swapped for a link that leads out is refused).
   */
  root?: string;
  /** For tests: the platform whose case rules compare paths. */
  platform?: string;
}

const sameId = (a: fs.BigIntStats, b: fs.BigIntStats): boolean =>
  a.ino === b.ino && a.dev === b.dev;

/** Whether `p` names `root` or something below it (both canonical; case as the platform compares it). */
function isWithin(root: string, p: string, platform?: string): boolean {
  const r = normalizeCanonicalForIdentity(root, platform);
  const t = normalizeCanonicalForIdentity(p, platform);
  return t === r || t.startsWith(r === "/" ? "/" : r + "/");
}

/**
 * The path the kernel holds for an open descriptor, where the platform exposes it without
 * a native addon (Linux `/proc/self/fd`), else null.
 */
function descriptorPath(fd: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    return fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return null;
  }
}

/**
 * Whether `canonicalPath` still names the file through no link (S5): `lstat` and the
 * identity check below follow links in the PARENT folders, so a parent swapped for a
 * junction after the caller resolved the path would otherwise pass.
 *  - Linux: the kernel's own path for the open descriptor must be the path.
 *  - With a root: the path must be inside it, and no folder between the root and the file
 *    may be a link now (`lstat` of each, usually two or three; no `realpath`, whose cost
 *    per file the walks avoid).
 *  - Otherwise: `realpath` of the path must be the path.
 */
function pathStillCanonical(fd: number, canonicalPath: string, opts: VerifiedReadOptions): boolean {
  const platform = opts.platform;
  const same = (a: string, b: string): boolean =>
    normalizeCanonicalForIdentity(a, platform) === normalizeCanonicalForIdentity(b, platform);
  const held = descriptorPath(fd);
  if (held !== null && !same(held, canonicalPath)) return false;
  if (opts.root !== undefined) {
    if (!isWithin(opts.root, canonicalPath, platform)) return false;
    try {
      for (
        let dir = path.dirname(canonicalPath);
        !same(dir, opts.root) && isWithin(opts.root, dir, platform);
        dir = path.dirname(dir)
      ) {
        if (fs.lstatSync(dir).isSymbolicLink()) return false;
      }
    } catch {
      return false;
    }
    return true;
  }
  if (held !== null) return true;
  try {
    return same(fs.realpathSync(canonicalPath), canonicalPath);
  } catch {
    return false;
  }
}

/**
 * Read a file the caller has already cleared, so that a link swapped in after the checks
 * is not followed. The file is opened, then the open descriptor is compared with what the
 * path names right now, and only then read, up to `maxBytes`:
 *  - the path must still be a regular file, not a link (`lstat`);
 *  - it must be the same file (device and inode, compared exactly as 64-bit values: a
 *    Windows file id does not fit a double) as the one that was opened;
 *  - the path must still name the file through no link (`pathStillCanonical`; S5: `lstat`
 *    follows links in the parent folders, so a parent swapped for a junction after the
 *    caller resolved the path used to pass). Pass `opts.root` (the canonical project root):
 *    the path must then be inside it and no folder below it may be a link.
 * Pass a CANONICAL path (from `realpath`, or a parent's canonical path plus a name), so no
 * part of it is a link the caller did not judge. Throws only on unexpected I/O errors
 * (permission denied, a lock): callers treat that as unreadable.
 *
 * Residual: on Windows and macOS, where Node cannot ask for a descriptor's path, a folder
 * swapped for a link and back again between two of these checks (microseconds apart, by
 * someone who can already write inside the project) is not seen.
 */
export function readVerifiedFile(
  canonicalPath: string,
  maxBytes: number,
  opts: VerifiedReadOptions = {}
): VerifiedRead {
  let fd: number;
  try {
    fd = fs.openSync(canonicalPath, "r");
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "missing" };
    if (code === "EISDIR") return { ok: false, reason: "not_file" };
    throw err;
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return { ok: false, reason: "not_file", stat: opened };
    // Identity is compared on exact 64-bit values; sizes and times come from `opened`.
    const openedId = fs.fstatSync(fd, { bigint: true });
    const changed: VerifiedRead = { ok: false, reason: "changed", stat: opened };
    // The folders on the way first, the file's identity second: a parent that was a link
    // when the file was opened and is a real folder again now cannot pass both.
    if (!pathStillCanonical(fd, canonicalPath, opts)) return changed;
    let now: fs.BigIntStats;
    try {
      now = fs.lstatSync(canonicalPath, { bigint: true });
    } catch {
      return changed;
    }
    if (now.isSymbolicLink() || !sameId(now, openedId)) return changed;
    const size = opened.size;
    if (size > maxBytes) return { ok: false, reason: "too_large", stat: opened };
    // Read what is there, never more than the cap (the file may grow meanwhile).
    const buf = Buffer.alloc(Math.min(maxBytes + 1, Math.max(size, 0) + 1));
    let total = 0;
    for (;;) {
      if (total === buf.length) break;
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: "too_large", stat: opened };
    return { ok: true, buf: buf.subarray(0, total), stat: opened };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // nothing useful to do
    }
  }
}
