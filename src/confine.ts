import fs from "node:fs";
import path from "node:path";
import { escapesRoot } from "./host.ts";
import type { ReadFile } from "./imports.ts";

export { escapesRoot };

/** Resolve symlinks in the part of `file` that exists, and append the part that does not. */
function realpathLoose(file: string): string {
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
