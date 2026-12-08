/**
 * Node host used by the CLI.
 *
 * The caller passes the roots. This host does not derive one from the file
 * it is compiling. `read` refuses symbolic links and any path that leaves
 * those roots after symlink resolution.
 */

import fs from "node:fs";
import type { BinaryRendererOptions } from "./render-binary.ts";
import { insideRoot } from "./confine.ts";
import { fsHostPath, toFs } from "./fs-resource.ts";
import type { Host, HostRoot, LogLevel } from "./host.ts";
import type { ReadResult } from "./host.ts";

export interface NodeHostOptions {
  /** Allowed roots. `uri` is a `file://` URI. */
  roots: readonly HostRoot[];
  /** When false, every read reports that this host cannot read files. */
  canRead?: boolean;
  log?: (level: LogLevel, message: string) => void;
  /**
   * Resolves the native `d2` binary the first time a diagram is rendered.
   * The factory does not import the renderer module until then.
   */
  resolveBinary?: () => Promise<BinaryRendererOptions>;
}

function rootPaths(roots: readonly HostRoot[]): string[] {
  return roots.map((root) => toFs(root.uri) ?? root.uri);
}

function insideAny(file: string, roots: readonly string[]): boolean {
  return roots.some((root) => insideRoot(file, root));
}

function readFs(file: string, roots: readonly string[]): ReadResult {
  if (!insideAny(file, roots)) return { ok: false, reason: "outside" };
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (st.isDirectory()) return { ok: false, reason: "directory" };
    if (!st.isFile()) return { ok: false, reason: "missing" };
    return { ok: true, text: fs.readFileSync(file, "utf8") };
  } catch {
    return { ok: false, reason: "missing" };
  }
}

export function createNodeHost(options: NodeHostOptions): Host {
  const canRead = options.canRead !== false;
  const log = options.log ?? (() => undefined);
  const resolveBinary = options.resolveBinary ?? (async () => ({ bin: null, detail: "d2 was not found" }));
  return {
    roots: () => options.roots,
    canRead: () => canRead,
    path: fsHostPath,
    read(resource) {
      if (!canRead) return { ok: false, reason: "unavailable" };
      return readFs(toFs(resource) ?? resource, rootPaths(options.roots));
    },
    renderers() {
      return [
        async () => {
          const { createBinaryRenderer } = await import("./render-binary.ts");
          return createBinaryRenderer(resolveBinary);
        },
      ];
    },
    log,
  };
}
