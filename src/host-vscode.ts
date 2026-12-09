/**
 * VS Code host.
 *
 * Roots are the URIs of every open workspace folder, so an import may cross
 * folders in a multi-root workspace, including when the scheme is not `file`.
 * Shared roots come from `inspect("sharedRoots")`. Policy is the array in
 * `defaultValue`. The user or machine list is `globalValue`.
 *
 * File resources are read from disk, with the same symlink and `..` refusal
 * as the Node host. Any other scheme is read from an open editor, and
 * otherwise reports that this host cannot read the file.
 */

import { insideRoot, readConfinedBytes, readConfinedFile } from "./confine.ts";
import { fsHostPath, toFs } from "./fs-resource.ts";
import type { Host, HostPath, HostRoot, LogLevel, ReadResult, SettingInspect } from "./host.ts";
import { sharedRootsFromInspect } from "./host.ts";
import type { BinaryRendererOptions } from "./render-binary.ts";
import { rendererFactories } from "./render-chain.ts";
import type { WasmLoader } from "./render-wasm.ts";
import { absoluteSpec, escapesRoot, isUri, normalizeUri, relativeUri, resolveUri, uncSpec, uriBasename, uriDirname } from "./resource-path.ts";
import { pathToFileURL } from "node:url";

export interface VsCodeFolder {
  /** Workspace folder URI (`file:///...`, `vscode-vfs://...`, and so on). */
  uri: string;
}

export interface VsCodeHostOptions {
  folders(): readonly VsCodeFolder[];
  trusted(): boolean;
  /** The `inspect("sharedRoots")` object. Workspace fields are ignored. */
  inspectSharedRoots(): SettingInspect | undefined;
  /** When false, every read reports that this host cannot read files. */
  canRead(): boolean;
  /** True when `file://` resources can be read with the Node filesystem. */
  fileAccess(): boolean;
  /** Unsaved editor text, keyed by filesystem path or by URI string. */
  openText?(resource: string): string | undefined;
  log(level: LogLevel, message: string): void;
  resolveBinary(): Promise<BinaryRendererOptions>;
  /**
   * Loads `@d2lang/d2` the first time SVG is rendered without a binary.
   * Omitted by a host that has not bundled the package.
   */
  loadWasm?: WasmLoader;
  /** VS Code for the Web. The binary factory is omitted and `resolveBinary` is not called. */
  web?: boolean;
}

function folderUri(uri: string): string {
  const fsPath = toFs(uri);
  if (fsPath && !uri.startsWith("file:")) return pathToFileURL(fsPath).href;
  return uri;
}

const vscodePath: HostPath = {
  normalize(resource) {
    return toFs(resource) ? fsHostPath.normalize(resource) : normalizeUri(resource);
  },
  dirname(resource) {
    return toFs(resource) ? fsHostPath.dirname(resource) : uriDirname(resource);
  },
  basename(resource) {
    return toFs(resource) ? fsHostPath.basename(resource) : uriBasename(resource);
  },
  resolve(from, spec) {
    if (toFs(from)) return fsHostPath.resolve(from, spec);
    if (absoluteSpec(spec) || uncSpec(spec)) return spec;
    if (!isUri(from)) return fsHostPath.resolve(from, spec);
    return resolveUri(from, spec);
  },
  relative(root, resource) {
    const left = toFs(root);
    const right = toFs(resource);
    if (left && right) return fsHostPath.relative(root, resource);
    if (isUri(root) && isUri(resource)) return relativeUri(root, resource);
    return resource;
  },
  isAbsolute: absoluteSpec,
  isUnc: uncSpec,
};

function readFileResource(file: string, roots: readonly string[], openText?: (resource: string) => string | undefined): ReadResult {
  const text = openText?.(file);
  if (text !== undefined) {
    const got = readConfinedFile(file, roots);
    if (got.ok || (got.reason === "missing" && roots.some((root) => insideRoot(file, root)))) return { ok: true, text };
    return got.reason === "missing" ? { ok: false, reason: "outside" } : got;
  }
  return readConfinedFile(file, roots);
}

function readUriResource(resource: string, roots: readonly HostRoot[], openText?: (resource: string) => string | undefined): ReadResult {
  const inside = roots.some((root) => !escapesRoot(vscodePath.relative(root.uri, resource)));
  if (!inside) return { ok: false, reason: "outside" };
  const text = openText?.(resource);
  if (text !== undefined) return { ok: true, text };
  return { ok: false, reason: "unavailable" };
}

export function createVsCodeHost(options: VsCodeHostOptions): Host {
  const roots = (): HostRoot[] => {
    const folders = options.folders().map((folder) => ({ uri: folderUri(folder.uri), shared: false }));
    const shared = sharedRootsFromInspect(options.inspectSharedRoots(), options.trusted()).map((value) => ({
      uri: isUri(value) ? value : pathToFileURL(value).href,
      shared: true,
    }));
    return [...folders, ...shared];
  };
  const read = (resource: string): ReadResult => {
    if (!options.canRead()) return { ok: false, reason: "unavailable" };
    const file = toFs(resource);
    if (file && (options.fileAccess() || options.openText?.(file) !== undefined)) {
      return readFileResource(file, roots().map((root) => toFs(root.uri) ?? root.uri), options.openText);
    }
    if (file) return { ok: false, reason: "unavailable" };
    return readUriResource(resource, roots(), options.openText);
  };
  const readBytes = (resource: string) => {
    if (!options.canRead() || !options.fileAccess()) return { ok: false as const };
    const file = toFs(resource);
    if (!file) return { ok: false as const };
    const got = readConfinedBytes(file, roots().map((root) => toFs(root.uri) ?? root.uri));
    return got.ok ? { ok: true as const, bytes: got.bytes } : { ok: false as const };
  };
  return {
    roots,
    canRead: () => options.canRead(),
    path: vscodePath,
    read,
    renderers() {
      return rendererFactories({
        web: options.web,
        allowWasm: options.trusted(),
        resolveBinary: options.resolveBinary,
        loadWasm: options.loadWasm,
        log: options.log,
        read,
        readBytes,
        path: vscodePath,
        roots,
        canRead: () => options.canRead(),
      });
    },
    log: options.log,
  };
}
