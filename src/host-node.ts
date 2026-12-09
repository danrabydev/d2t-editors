/**
 * Node host used by the CLI.
 *
 * The caller passes the roots. This host does not derive one from the file
 * it is compiling. `read` refuses symbolic links and any path that leaves
 * those roots after symlink resolution.
 */

import type { BinaryRendererOptions } from "./render-binary.ts";
import { rendererFactories } from "./render-chain.ts";
import type { WasmLoader } from "./render-wasm.ts";
import { readConfinedBytes, readConfinedFile } from "./confine.ts";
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
  /**
   * SVG fallback. The CLI does not set this. The loader runs on the first
   * render that the binary cannot start, not when the host is created.
   */
  loadWasm?: WasmLoader;
  /** WASM only. The binary is not resolved. */
  web?: boolean;
  /** When false, `loadWasm` is ignored. Restricted Mode sets this. */
  allowWasm?: boolean;
}

function rootPaths(roots: readonly HostRoot[]): string[] {
  return roots.map((root) => toFs(root.uri) ?? root.uri);
}

function readFs(file: string, roots: readonly string[]): ReadResult {
  return readConfinedFile(file, roots);
}

export function createNodeHost(options: NodeHostOptions): Host {
  const canRead = options.canRead !== false;
  const log = options.log ?? (() => undefined);
  const resolveBinary = options.resolveBinary ?? (async () => ({ bin: null, detail: "d2 was not found" }));
  const read = (resource: string): ReadResult => {
    if (!canRead) return { ok: false, reason: "unavailable" };
    return readFs(toFs(resource) ?? resource, rootPaths(options.roots));
  };
  const readBytes = (resource: string) => {
    if (!canRead) return { ok: false as const };
    const got = readConfinedBytes(toFs(resource) ?? resource, rootPaths(options.roots));
    return got.ok ? { ok: true as const, bytes: got.bytes } : { ok: false as const };
  };
  return {
    roots: () => options.roots,
    canRead: () => canRead,
    path: fsHostPath,
    read,
    renderers() {
      return rendererFactories({
        web: options.web,
        allowWasm: options.allowWasm,
        resolveBinary,
        loadWasm: options.loadWasm,
        log,
        read,
        readBytes,
        path: fsHostPath,
        roots: () => options.roots,
        canRead: () => canRead,
      });
    },
    log,
  };
}
