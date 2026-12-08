/**
 * VS Code host.
 *
 * Roots are the URIs of every open workspace folder, so an import may cross
 * folders in a multi-root workspace, including when the scheme is not `file`.
 * Shared roots come from `sharedSources`, which the extension fills from
 * user, machine, and policy settings only.
 *
 * File resources are read from disk, with the same symlink and `..` refusal
 * as the Node host. Any other scheme is read from an open editor, and
 * otherwise reports that this host cannot read the file.
 */

import fs from "node:fs";
import { insideRoot } from "./confine.ts";
import { fsHostPath, toFs } from "./fs-resource.ts";
import type { Host, HostPath, HostRoot, LogLevel, ReadResult, SharedRootSources } from "./host.ts";
import { sharedRootPaths } from "./host.ts";
import type { BinaryRendererOptions } from "./render-binary.ts";
import { absoluteSpec, escapesRoot, isUri, normalizeUri, relativeUri, resolveUri, uncSpec, uriBasename, uriDirname } from "./resource-path.ts";
import { pathToFileURL } from "node:url";

export interface VsCodeFolder {
  /** Workspace folder URI (`file:///...`, `vscode-vfs://...`, and so on). */
  uri: string;
}

export interface VsCodeHostOptions {
  folders(): readonly VsCodeFolder[];
  trusted(): boolean;
  sharedSources(): SharedRootSources;
  /** When false, every read reports that this host cannot read files. */
  canRead(): boolean;
  /** True when `file://` resources can be read with the Node filesystem. */
  fileAccess(): boolean;
  /** Unsaved editor text, keyed by filesystem path or by URI string. */
  openText?(resource: string): string | undefined;
  log(level: LogLevel, message: string): void;
  resolveBinary(): Promise<BinaryRendererOptions>;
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
  if (!roots.some((root) => insideRoot(file, root))) return { ok: false, reason: "outside" };
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(file);
  } catch {
    const text = openText?.(file);
    return text !== undefined ? { ok: true, text } : { ok: false, reason: "missing" };
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: "symlink" };
  if (stat.isDirectory()) return { ok: false, reason: "directory" };
  if (!stat.isFile()) return { ok: false, reason: "missing" };
  const text = openText?.(file);
  if (text !== undefined) return { ok: true, text };
  try {
    return { ok: true, text: fs.readFileSync(file, "utf8") };
  } catch {
    return { ok: false, reason: "missing" };
  }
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
    const shared = sharedRootPaths(options.sharedSources(), options.trusted()).map((value) => ({
      uri: isUri(value) ? value : pathToFileURL(value).href,
      shared: true,
    }));
    return [...folders, ...shared];
  };
  return {
    roots,
    canRead: () => options.canRead(),
    path: vscodePath,
    read(resource) {
      if (!options.canRead()) return { ok: false, reason: "unavailable" };
      const file = toFs(resource);
      if (file && options.fileAccess()) return readFileResource(file, roots().map((root) => toFs(root.uri) ?? root.uri), options.openText);
      if (file && options.openText?.(file) !== undefined && roots().some((root) => insideRoot(file, toFs(root.uri) ?? root.uri))) {
        return { ok: true, text: options.openText(file) as string };
      }
      if (file) return { ok: false, reason: "unavailable" };
      return readUriResource(resource, roots(), options.openText);
    },
    renderers() {
      return [
        async () => {
          const { createBinaryRenderer } = await import("./render-binary.ts");
          return createBinaryRenderer(options.resolveBinary);
        },
      ];
    },
    log: options.log,
  };
}
