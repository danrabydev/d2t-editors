import fs from "node:fs";
import path from "node:path";
import { escapesRoot } from "./host.ts";
import type { ReadFile } from "./imports.ts";

/** Same cap as a diagram source. Checked on the file size, before the bytes are read. */
const MAX_READ_BYTES = 1_000_000;

export { escapesRoot };

/** Resolve symlinks in the part of `file` that exists, and append the part that does not. */
export function realpathLoose(file: string): string {
  const missing: string[] = [];
  let cur = path.resolve(file);
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...missing.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(file);
      missing.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** True when `file` is `root` or inside it after resolving symbolic links in both. */
export function insideRoot(file: string, root: string): boolean {
  const rel = path.relative(realpathLoose(root), realpathLoose(file));
  return !escapesRoot(rel);
}

/** Wrap a reader so an import that resolves outside `root` is refused before it is read. */
export function confineReader(root: string | undefined, read: ReadFile): ReadFile {
  return (file) => (root && insideRoot(file, root) ? read(file) : { ok: false, reason: "outside" });
}

/**
 * Read a regular file that stays inside one of `roots`.
 *
 * The file is opened once, without following a final symlink (`O_NOFOLLOW`
 * on Linux and macOS). The bytes come from that descriptor, and the
 * descriptor's real path is checked against the roots, so a symlink swapped
 * in after a path check cannot retarget the read.
 *
 * Windows has no `O_NOFOLLOW`. There the fallback is `lstat` (a final symlink
 * is refused) and then a normal open. A symlink that replaces the file
 * between those two calls can still be followed. The descriptor path is not
 * available, so the confinement check uses `realpath` of the requested path.
 * macOS has `O_NOFOLLOW`, but `/dev/fd/N` often names the descriptor rather
 * than the file, so the same path check is used there.
 */
function readConfined(
  file: string,
  roots: readonly string[],
): { ok: true; bytes: Uint8Array } | { ok: false; reason: "missing" | "symlink" | "directory" | "outside" | "oversize" } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
  if (st.isDirectory()) return { ok: false, reason: "directory" };
  if (!st.isFile()) return { ok: false, reason: "missing" };
  const noFollow = fs.constants.O_NOFOLLOW;
  const flags = fs.constants.O_RDONLY | (typeof noFollow === "number" ? noFollow : 0);
  let fd: number;
  try {
    fd = fs.openSync(file, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") return { ok: false, reason: "symlink" };
    if (code === "EISDIR") return { ok: false, reason: "directory" };
    return { ok: false, reason: "missing" };
  }
  try {
    const real = descriptorPath(fd, file);
    if (!roots.some((root) => insideRoot(real, root))) return { ok: false, reason: "outside" };
    const opened = fs.fstatSync(fd);
    if (st.size > MAX_READ_BYTES || opened.size > MAX_READ_BYTES) return { ok: false, reason: "oversize" };
    return { ok: true, bytes: new Uint8Array(fs.readFileSync(fd)) };
  } finally {
    fs.closeSync(fd);
  }
}

/** The confined file as bytes. PNG and other icons must not be decoded as text. */
export function readConfinedBytes(
  file: string,
  roots: readonly string[],
): { ok: true; bytes: Uint8Array } | { ok: false; reason: "missing" | "symlink" | "directory" | "outside" | "oversize" } {
  return readConfined(file, roots);
}

export function readConfinedFile(
  file: string,
  roots: readonly string[],
): { ok: true; text: string } | { ok: false; reason: "missing" | "symlink" | "directory" | "outside" | "oversize" } {
  const got = readConfined(file, roots);
  if (!got.ok) return got;
  return { ok: true, text: new TextDecoder().decode(got.bytes) };
}

function descriptorPath(fd: number, fallback: string): string {
  try {
    const linked = process.platform === "linux" ? fs.readlinkSync(`/proc/self/fd/${fd}`) : process.platform === "darwin" ? fs.realpathSync(`/dev/fd/${fd}`) : "";
    // macOS often resolves the descriptor to `/dev/fd/N` itself, which is not the file.
    if (linked && !linked.startsWith("/dev/") && !linked.startsWith("/proc/")) return linked;
  } catch {
    /* use the path that was opened */
  }
  return fallback;
}
