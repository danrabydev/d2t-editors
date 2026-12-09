/**
 * Path operations for hosts that have a filesystem.
 * Resource ids are absolute filesystem paths. Root URIs are `file://` URIs.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { realpathLoose } from "./confine.ts";
import type { HostPath } from "./host.ts";
import { absoluteSpec, uncSpec } from "./resource-path.ts";

/** Filesystem path for a `file://` URI or a path. Null for any other URI. */
export function toFs(resource: string): string | null {
  if (resource.startsWith("file:")) {
    try {
      return fileURLToPath(resource);
    } catch {
      return null;
    }
  }
  // A Windows path is `C:\...`. Only a `scheme://` prefix is a non-file URI.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(resource)) return null;
  return resource;
}

export const fsHostPath: HostPath = {
  normalize(resource) {
    return path.resolve(toFs(resource) ?? resource);
  },
  dirname(resource) {
    return path.dirname(toFs(resource) ?? resource);
  },
  basename(resource) {
    return path.basename(toFs(resource) ?? resource);
  },
  resolve(from, spec) {
    const base = toFs(from) ?? from;
    return path.resolve(path.dirname(base), spec);
  },
  relative(root, resource) {
    // Compare real paths. On macOS `/var` is a symlink to `/private/var`, and a
    // lexical relative() of those two names looks like an escape.
    return path.relative(realpathLoose(toFs(root) ?? root), realpathLoose(toFs(resource) ?? resource));
  },
  isAbsolute(spec) {
    return absoluteSpec(spec);
  },
  isUnc(spec) {
    return uncSpec(spec);
  },
};
