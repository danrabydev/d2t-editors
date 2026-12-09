/**
 * Workspace file-system host.
 *
 * Resources are URIs (`file://`, `vscode-vfs://`, and other virtual schemes).
 * Path joins do not use Node. A read walks from the root and states every
 * component. A symbolic link (the file itself, or any parent), a directory,
 * a path outside the roots, and a file over 1,000,000 bytes are refused
 * before any bytes are read. An intermediate directory link is outside,
 * because this host cannot see where the link points.
 *
 * Shared roots come from the same inspect rules as the desktop host. An
 * untrusted workspace contributes none.
 */

import type { Host, HostPath, HostRoot, LogLevel, ReadResult, SettingInspect } from "./host.ts";
import { sharedRootsFromInspect } from "./host.ts";
import { absoluteSpec, escapesRoot, fileUriFromPath, isUri, normalizeUri, relativeUri, resolveUri, uncSpec, uriBasename, uriDirname } from "./resource-path.ts";

/** Same bits as `vscode.FileType`. SymbolicLink is combined with File or Directory. */
export const FS_FILE = 1;
export const FS_DIRECTORY = 2;
export const FS_SYMLINK = 64;

export const MAX_READ_BYTES = 1_000_000;

/**
 * Result of walking every component from a root to a resource.
 * An intermediate symbolic link is `outside`: this host cannot see the
 * target, so it will not follow a directory link out of the root.
 * The final component being a symbolic link is `symlink`.
 * `missing` with `parentOk` means every parent is a real directory and the
 * last component does not exist, so a create is still inside the root.
 */
export type PathWalk =
  | { ok: true; stat: WorkspaceStat; uri: string }
  | { ok: false; reason: "missing"; parentOk: boolean }
  | { ok: false; reason: "symlink" | "outside" | "directory" | "unavailable" };

export interface SyncWorkspaceReader {
  stat(uri: string): WorkspaceStat;
  readFile(uri: string): Uint8Array;
}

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
  /**
   * Synchronous reader for hosts that have a disk, including the conformance
   * suite. The web extension omits this and calls {@link readWorkspaceHost}.
   */
  syncReader?: SyncWorkspaceReader;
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

function childUri(dir: string, name: string): string {
  const placeholder = dir.endsWith("/") ? `${dir}placeholder` : `${dir}/placeholder`;
  return resolveUri(placeholder, name);
}

function classifyStatError(err: unknown): "missing" | "unavailable" {
  return missingError(err) ? "missing" : "unavailable";
}

/** `down` means this component is a real directory and the walk continues. */
function judgeComponent(got: WorkspaceStat | "missing" | "unavailable", isLast: boolean): "down" | PathWalk {
  if (got === "missing") return { ok: false, reason: "missing", parentOk: isLast };
  if (got === "unavailable") return { ok: false, reason: "unavailable" };
  if (got.type & FS_SYMLINK) return { ok: false, reason: isLast ? "symlink" : "outside" };
  if (!isLast) {
    if ((got.type & FS_DIRECTORY) === 0) return { ok: false, reason: "missing", parentOk: false };
    return "down";
  }
  if (got.type & FS_DIRECTORY) return { ok: false, reason: "directory" };
  if ((got.type & FS_FILE) === 0) return { ok: false, reason: "missing", parentOk: false };
  return { ok: true, stat: got, uri: "" };
}

function located(root: string, resource: string): { base: string; segments: string[] } | "outside" {
  const base = normalizeUri(isUri(root) ? root : fileUriFromPath(root));
  const target = normalizeUri(isUri(resource) ? resource : fileUriFromPath(resource));
  const rel = relativeUri(base, target);
  if (rel === target || escapesRoot(rel)) return "outside";
  return { base, segments: rel.split("/").filter(Boolean) };
}

/** The root whose URI contains `resource`, or undefined when none does. Does not stat. */
export function containingRoot(roots: readonly { uri: string }[], resource: string): string | undefined {
  const target = normalizeUri(isUri(resource) ? resource : fileUriFromPath(resource));
  for (const root of roots) {
    const base = normalizeUri(isUri(root.uri) ? root.uri : fileUriFromPath(root.uri));
    const rel = relativeUri(base, target);
    if (rel !== target && !escapesRoot(rel)) return base;
  }
  return undefined;
}

function finishWalk(current: string, judged: "down" | PathWalk): PathWalk {
  if (judged === "down") return { ok: false, reason: "missing", parentOk: false };
  if (judged.ok) return { ...judged, uri: current };
  return judged;
}

/** Walk from `root` to `resource`, stating every component. An escape does not stat. */
export function walkWorkspacePathSync(root: string, resource: string, stat: (uri: string) => WorkspaceStat): PathWalk {
  const place = located(root, resource);
  if (place === "outside") return { ok: false, reason: "outside" };
  if (place.segments.length === 0) {
    try {
      return finishWalk(place.base, judgeComponent(stat(place.base), true));
    } catch (err) {
      return finishWalk(place.base, judgeComponent(classifyStatError(err), true));
    }
  }
  let current = place.base;
  for (let i = 0; i < place.segments.length; i++) {
    current = childUri(current, place.segments[i]);
    let got: WorkspaceStat | "missing" | "unavailable";
    try {
      got = stat(current);
    } catch (err) {
      got = classifyStatError(err);
    }
    const judged = judgeComponent(got, i === place.segments.length - 1);
    if (judged !== "down") return finishWalk(current, judged);
  }
  return { ok: false, reason: "missing", parentOk: false };
}

/** Async form of {@link walkWorkspacePathSync}. */
export async function walkWorkspacePath(root: string, resource: string, stat: (uri: string) => Promise<WorkspaceStat>): Promise<PathWalk> {
  const place = located(root, resource);
  if (place === "outside") return { ok: false, reason: "outside" };
  if (place.segments.length === 0) {
    try {
      return finishWalk(place.base, judgeComponent(await stat(place.base), true));
    } catch (err) {
      return finishWalk(place.base, judgeComponent(classifyStatError(err), true));
    }
  }
  let current = place.base;
  for (let i = 0; i < place.segments.length; i++) {
    current = childUri(current, place.segments[i]);
    let got: WorkspaceStat | "missing" | "unavailable";
    try {
      got = await stat(current);
    } catch (err) {
      got = classifyStatError(err);
    }
    const judged = judgeComponent(got, i === place.segments.length - 1);
    if (judged !== "down") return finishWalk(current, judged);
  }
  return { ok: false, reason: "missing", parentOk: false };
}

function bytesToResult(bytes: Uint8Array): ReadResult {
  if (bytes.byteLength > MAX_READ_BYTES) return { ok: false, reason: "oversize" };
  return { ok: true, text: new TextDecoder().decode(bytes) };
}

function resultFromWalk(walk: PathWalk): ReadResult | undefined {
  if (!walk.ok) return { ok: false, reason: walk.reason };
  if (walk.stat.size > MAX_READ_BYTES) return { ok: false, reason: "oversize" };
  return undefined;
}

/**
 * Read one URI that stays inside `root`.
 * Every component is stated first, starting under the root. A symbolic link,
 * a directory, or an over-size file is refused without calling `readFile`.
 */
export async function readWorkspaceFile(reader: WorkspaceReader, root: string, resource: string): Promise<ReadResult> {
  const walk = await walkWorkspacePath(root, resource, (uri) => reader.stat(uri));
  const refused = resultFromWalk(walk);
  if (refused) return refused;
  if (!walk.ok) return { ok: false, reason: "missing" };
  let bytes: Uint8Array;
  try {
    bytes = await reader.readFile(walk.uri);
  } catch (err) {
    if (missingError(err)) return { ok: false, reason: "missing" };
    return { ok: false, reason: "unavailable" };
  }
  return bytesToResult(bytes);
}

/** The file bytes, without decoding. Same confinement and size cap as {@link readWorkspaceFile}. */
export async function readWorkspaceBytes(reader: WorkspaceReader, root: string, resource: string): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: "missing" | "symlink" | "outside" | "directory" | "unavailable" | "oversize" }> {
  const walk = await walkWorkspacePath(root, resource, (uri) => reader.stat(uri));
  const refused = resultFromWalk(walk);
  if (refused && !refused.ok) return refused;
  if (!walk.ok) return { ok: false, reason: "missing" };
  let bytes: Uint8Array;
  try {
    bytes = await reader.readFile(walk.uri);
  } catch (err) {
    if (missingError(err)) return { ok: false, reason: "missing" };
    return { ok: false, reason: "unavailable" };
  }
  if (bytes.byteLength > MAX_READ_BYTES) return { ok: false, reason: "oversize" };
  return { ok: true, bytes };
}

/** Synchronous read used by the conformance host. Same refusals as {@link readWorkspaceFile}. */
export function readWorkspaceFileSync(reader: SyncWorkspaceReader, root: string, resource: string): ReadResult {
  const walk = walkWorkspacePathSync(root, resource, (uri) => reader.stat(uri));
  const refused = resultFromWalk(walk);
  if (refused) return refused;
  if (!walk.ok) return { ok: false, reason: "missing" };
  let bytes: Uint8Array;
  try {
    bytes = reader.readFile(walk.uri);
  } catch (err) {
    if (missingError(err)) return { ok: false, reason: "missing" };
    return { ok: false, reason: "unavailable" };
  }
  return bytesToResult(bytes);
}

/** Confine `resource` to the host's roots, then read it. An escape does not touch the reader. */
export async function readWorkspaceHost(host: Host, reader: WorkspaceReader, resource: string): Promise<ReadResult> {
  if (!host.canRead()) return { ok: false, reason: "unavailable" };
  const root = containingRoot(host.roots(), resource);
  if (!root) return { ok: false, reason: "outside" };
  return readWorkspaceFile(reader, root, resource);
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
    read(resource: string): ReadResult {
      if (!options.syncReader) throw new Error("This workspace host reads asynchronously");
      if (!options.canRead()) return { ok: false, reason: "unavailable" };
      const root = containingRoot(roots(), resource);
      if (!root) return { ok: false, reason: "outside" };
      return readWorkspaceFileSync(options.syncReader, root, resource);
    },
    renderers: () => [],
    log: options.log,
  };
}
