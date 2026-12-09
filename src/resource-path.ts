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

/** `%2f` and `%5c` are encoded separators. They are refused, not turned into slashes. */
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;

function decodeSegment(segment: string): string | null {
  if (ENCODED_SEPARATOR.test(segment)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return null;
  }
  if (decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) return null;
  if (ENCODED_SEPARATOR.test(decoded)) return null;
  return decoded;
}

/**
 * True when a path from `relative(root, file)` leaves `root`.
 * A name that only starts with two dots, such as `..lib`, stays inside.
 * A `..` or `.` segment in any position is an escape, as is a percent-encoded
 * separator or a segment that decodes to `..`.
 */
export function escapesRoot(rel: string): boolean {
  if (uncSpec(rel) || rel.startsWith("/") || rel.startsWith("\\")) return true;
  if (/^[A-Za-z]:[\\/]/.test(rel)) return true;
  // A different URI (the relative helper returns the resource unchanged) is not inside this root.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rel)) return true;
  if (ENCODED_SEPARATOR.test(rel)) return true;
  for (const segment of rel.split(/[/\\]/)) {
    if (segment === "" ) continue;
    if (segment === ".." || segment === ".") return true;
    const decoded = decodeSegment(segment);
    if (decoded === null || decoded === ".." || decoded === ".") return true;
  }
  return false;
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

/** Percent-decode each segment, drop `.`, and collapse `..`. Null when a segment hides a separator. */
function normalizeDecodedPath(path: string): string | null {
  const absolute = path.startsWith("/");
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    const decoded = part === ".." ? ".." : decodeSegment(part);
    if (decoded === null) return null;
    if (decoded === "." ) continue;
    if (decoded === "..") {
      if (out.length) out.pop();
      else if (!absolute) out.push("..");
      continue;
    }
    out.push(decoded);
  }
  const body = out.join("/");
  return absolute ? `/${body}` : body;
}

function formatUri(parts: UriParts, path: string): string {
  const authority = parts.authority ? `//${parts.authority}` : "//";
  // Encode the path. A decoded `#` or `?` would be a fragment or query when
  // `Uri.parse` reads the string, so `foo#bar.d2t` would not be that filename.
  const encoded = encodePath(path.startsWith("/") ? path : `/${path}`);
  return `${parts.scheme}:${authority}${encoded}`;
}

/** Resolve `spec` against the directory of a URI. Absolute filesystem specs are returned unchanged. */
export function resolveUri(from: string, spec: string): string {
  if (absoluteSpec(spec) || uncSpec(spec)) return spec;
  if (isUri(spec)) {
    const parsed = parseUri(spec);
    if (!parsed) return spec;
    const path = normalizeDecodedPath(parsed.path);
    return path === null ? spec : formatUri(parsed, path);
  }
  const base = parseUri(from);
  if (!base) return spec;
  const basePath = normalizeDecodedPath(base.path) ?? base.path;
  const joined = `${parentPath(basePath)}/${spec.replace(/\\/g, "/")}`;
  const path = normalizeDecodedPath(joined);
  return path === null ? spec : formatUri(base, path);
}

/** Path of `resource` relative to the directory URI `root`. A different scheme or authority does not stay inside. */
export function relativeUri(root: string, resource: string): string {
  const from = parseUri(root);
  const to = parseUri(resource);
  if (!from || !to || from.scheme !== to.scheme || from.authority !== to.authority) return resource;
  const leftPath = normalizeDecodedPath(from.path);
  const rightPath = normalizeDecodedPath(to.path);
  if (leftPath === null || rightPath === null) return resource;
  const left = leftPath.split("/").filter(Boolean);
  const right = rightPath.split("/").filter(Boolean);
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
  const path = normalizeDecodedPath(uri.path);
  return path === null ? resource : formatUri(uri, path);
}

export function uriBasename(resource: string): string {
  const uri = parseUri(resource);
  if (!uri) return resource;
  const cut = uri.path.lastIndexOf("/");
  return uri.path.slice(cut + 1);
}

function encodePath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ":"))
    .join("/");
}

/**
 * `file://` URI for an absolute path, a UNC path, or a URI that is already one.
 * A drive letter keeps its colon (`file:///C:/work`). Spaces are percent-encoded.
 * This is the workspace host's form of a shared root. The desktop host still
 * uses Node's `pathToFileURL`.
 */
export function fileUriFromPath(value: string): string {
  if (isUri(value)) return value;
  const raw = value.replace(/\\/g, "/");
  if (raw.startsWith("//")) {
    const body = raw.replace(/^\/+/, "");
    const slash = body.indexOf("/");
    const host = encodeURIComponent(slash < 0 ? body : body.slice(0, slash));
    const rest = slash < 0 ? "/" : body.slice(slash);
    return `file://${host}${encodePath(rest)}`;
  }
  let path = raw;
  if (/^[A-Za-z]:\//.test(path)) path = `/${path}`;
  if (!path.startsWith("/")) path = `/${path}`;
  return `file://${encodePath(path)}`;
}
