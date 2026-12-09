/**
 * Workspace file-system host.
 *
 * Resources are URIs (`file://`, `vscode-vfs://`, and other virtual schemes).
 * Path joins do not use Node. A read stats the file first and refuses a
 * symbolic link, a directory, a path outside the roots, and a file whose
 * size is over 1,000,000 bytes before any bytes are read.
 *
 * Shared roots come from the same inspect rules as the desktop host. An
 * untrusted workspace contributes none.
 */

import type { Host, HostPath, HostRoot, LogLevel, ReadResult, SettingInspect } from "./host.ts";
import { insideAnyRoot, sharedRootsFromInspect } from "./host.ts";
import { absoluteSpec, fileUriFromPath, isUri, normalizeUri, relativeUri, resolveUri, uncSpec, uriBasename, uriDirname } from "./resource-path.ts";

/** Same bits as `vscode.FileType`. SymbolicLink is combined with File or Directory. */
export const FS_FILE = 1;
export const FS_DIRECTORY = 2;
export const FS_SYMLINK = 64;

const MAX_READ_BYTES = 1_000_000;

export interface WorkspaceStat {
  type: number;
  size: number;
}

/** The slice of `vscode.workspace.fs` this host uses. */
export interface WorkspaceReader {
  stat(uri: string): Promise<WorkspaceStat>;
  readFile(uri: string): Promise<Uint8Array>;
}

export interface WorkspaceHostOptions {
  folders(): readonly { uri: string }[];
  trusted(): boolean;
  inspectSharedRoots(): SettingInspect | undefined;
  canRead(): boolean;
  log(level: LogLevel, message: string): void;
}

export const uriHostPath: HostPath = {
  normalize(resource) {
    return isUri(resource) ? normalizeUri(resource) : fileUriFromPath(resource);
  },
  dirname(resource) {
    return isUri(resource) ? uriDirname(resource) : fileUriFromPath(resource);
  },
  basename(resource) {
    return isUri(resource) ? uriBasename(resource) : resource.split(/[/\\]/).pop() || resource;
  },
  resolve(from, spec) {
    if (absoluteSpec(spec) || uncSpec(spec)) return fileUriFromPath(spec);
    return resolveUri(isUri(from) ? from : fileUriFromPath(from), spec);
  },
  relative(root, resource) {
    return relativeUri(root, resource);
  },
  isAbsolute: absoluteSpec,
  isUnc: uncSpec,
};

function missingError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  return code === "FileNotFound" || code === "ENOENT";
}

/**
 * Read one URI that is already inside a root.
 * `stat` runs first. A symlink, a directory, or an over-size file is refused
 * without calling `readFile`.
 */
export async function readWorkspaceFile(reader: WorkspaceReader, resource: string): Promise<ReadResult> {
  let stat: WorkspaceStat;
  try {
    stat = await reader.stat(resource);
  } catch (err) {
    if (missingError(err)) return { ok: false, reason: "missing" };
    return { ok: false, reason: "unavailable" };
  }
  if (stat.type & FS_SYMLINK) return { ok: false, reason: "symlink" };
  if (stat.type & FS_DIRECTORY) return { ok: false, reason: "directory" };
  if ((stat.type & FS_FILE) === 0) return { ok: false, reason: "missing" };
  if (stat.size > MAX_READ_BYTES) return { ok: false, reason: "oversize" };
  let bytes: Uint8Array;
  try {
    bytes = await reader.readFile(resource);
  } catch (err) {
    if (missingError(err)) return { ok: false, reason: "missing" };
    return { ok: false, reason: "unavailable" };
  }
  if (bytes.byteLength > MAX_READ_BYTES) return { ok: false, reason: "oversize" };
  return { ok: true, text: new TextDecoder().decode(bytes) };
}

/** Confine `resource` to the host's roots, then read it. An escape does not touch the reader. */
export async function readWorkspaceHost(host: Host, reader: WorkspaceReader, resource: string): Promise<ReadResult> {
  if (!host.canRead()) return { ok: false, reason: "unavailable" };
  const normalized = host.path.normalize(resource);
  if (!insideAnyRoot(host, normalized)) return { ok: false, reason: "outside" };
  return readWorkspaceFile(reader, normalized);
}

/**
 * Host for a virtual or web workspace.
 * `read` is not synchronous. Call {@link readWorkspaceHost} or `compileFilled`.
 */
export function createWorkspaceHost(options: WorkspaceHostOptions): Host {
  const roots = (): HostRoot[] => {
    const folders = options.folders().map((folder) => ({ uri: normalizeUri(folder.uri), shared: false }));
    const shared = sharedRootsFromInspect(options.inspectSharedRoots(), options.trusted()).map((value) => ({
      uri: isUri(value) ? normalizeUri(value) : fileUriFromPath(value),
      shared: true,
    }));
    return [...folders, ...shared];
  };
  return {
    roots,
    canRead: () => options.canRead(),
    path: uriHostPath,
    read() {
      throw new Error("This workspace host reads asynchronously");
    },
    renderers: () => [],
    log: options.log,
  };
}
