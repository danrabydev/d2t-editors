/**
 * Lexical path and URI joins shared by the core and the hosts.
 * This module does not read the disk and does not import Node.
 */

/** `\\server\share\...` or `//server/share/...`. */
export function uncSpec(spec: string): boolean {
  return spec.startsWith("\\\\") || spec.startsWith("//");
}

/**
 * True for an absolute filesystem path or a UNC path, on every platform.
 * A drive letter is absolute even when the host is not Windows, so a diagram
 * cannot treat `C:\...` as a relative name.
 */
export function absoluteSpec(spec: string): boolean {
  if (uncSpec(spec)) return true;
  if (spec.startsWith("/") || spec.startsWith("\\")) return true;
  return /^[A-Za-z]:[\\/]/.test(spec);
}

/**
 * True when a path from `relative(root, file)` leaves `root`.
 * A name that only starts with two dots, such as `..lib`, stays inside.
 */
export function escapesRoot(rel: string): boolean {
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) return true;
  if (uncSpec(rel) || rel.startsWith("/") || rel.startsWith("\\")) return true;
  if (/^[A-Za-z]:[\\/]/.test(rel)) return true;
  // A different URI (the relative helper returns the resource unchanged) is not inside this root.
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rel);
}

export interface UriParts {
  scheme: string;
  authority: string;
  path: string;
}

/** `scheme://authority/path`. File URIs use an empty authority (`file:///tmp/a`). */
export function parseUri(value: string): UriParts | null {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/.exec(value);
  if (!match) return null;
  return { scheme: match[1].toLowerCase(), authority: match[2], path: match[3] ?? "/" };
}

export function isUri(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value);
}

function parentPath(path: string): string {
  const cut = path.lastIndexOf("/");
  if (cut <= 0) return "/";
  return path.slice(0, cut);
}

function normalizePosix(path: string): string {
  const absolute = path.startsWith("/");
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length) out.pop();
      continue;
    }
    out.push(part);
  }
  const body = out.join("/");
  return absolute ? `/${body}` : body;
}

function formatUri(parts: UriParts, path: string): string {
  const authority = parts.authority ? `//${parts.authority}` : "//";
  return `${parts.scheme}:${authority}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Resolve `spec` against the directory of a URI. Absolute filesystem specs are returned unchanged. */
export function resolveUri(from: string, spec: string): string {
  if (absoluteSpec(spec) || uncSpec(spec)) return spec;
  if (isUri(spec) && parseUri(spec)) return spec;
  const base = parseUri(from);
  if (!base) return spec;
  const joined = `${parentPath(base.path)}/${spec}`;
  return formatUri(base, normalizePosix(joined.replace(/\\/g, "/")));
}

/** Path of `resource` relative to the directory URI `root`. A different scheme or authority does not stay inside. */
export function relativeUri(root: string, resource: string): string {
  const from = parseUri(root);
  const to = parseUri(resource);
  if (!from || !to || from.scheme !== to.scheme || from.authority !== to.authority) return resource;
  const left = from.path.split("/").filter(Boolean);
  const right = to.path.split("/").filter(Boolean);
  let i = 0;
  while (i < left.length && i < right.length && left[i] === right[i]) i++;
  const parts = [...Array(left.length - i).fill(".."), ...right.slice(i)];
  return parts.join("/");
}

export function uriDirname(resource: string): string {
  const uri = parseUri(resource);
  if (!uri) return resource;
  return formatUri(uri, parentPath(uri.path));
}

/** Collapse `.` and `..` in a URI without dropping the last segment. */
export function normalizeUri(resource: string): string {
  const uri = parseUri(resource);
  if (!uri) return resource;
  return formatUri(uri, normalizePosix(uri.path));
}

export function uriBasename(resource: string): string {
  const uri = parseUri(resource);
  if (!uri) return resource;
  const cut = uri.path.lastIndexOf("/");
  return uri.path.slice(cut + 1);
}
