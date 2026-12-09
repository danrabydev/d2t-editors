/**
 * Replace local `icon:` paths with data URIs before a renderer sees them.
 *
 * Remote `http` and `https` icons are left as written. Fetching them from
 * the web extension host would send the browser's cookies and could be aimed
 * at an address the diagram names. The desktop `d2` binary still fetches
 * those when it renders.
 *
 * A local path is read through the host, so a symlink, a `..` escape, and a
 * file over 1,000,000 bytes are refused and the icon is left unchanged.
 */

import { insideAnyRoot, readResolved, type Host, type ReadResult } from "./host.ts";

const MAX_ICON_BYTES = 1_000_000;

function mime(spec: string): string {
  const lower = spec.toLowerCase();
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  return "application/octet-stream";
}

function dataUri(spec: string, bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:${mime(spec)};base64,${btoa(binary)}`;
}

export function isRemoteIcon(spec: string): boolean {
  return /^https?:\/\//i.test(spec.trim());
}

/**
 * `read` returns the confined result for one icon spec resolved from `from`.
 * A remote spec is not passed to `read`.
 */
export function inlineLocalIcons(text: string, from: string, host: Host, read: (resource: string) => ReadResult = (resource) => readResolved(host, resource)): string {
  return text.replace(/(^|[\s{:])icon\s*:\s*([^\s#\n]+|"[^"\n]*"|'[^'\n]*')/g, (all, lead: string, raw: string) => {
    const quoted = raw.startsWith('"') || raw.startsWith("'");
    const spec = quoted ? raw.slice(1, -1) : raw;
    if (!spec || isRemoteIcon(spec) || spec.startsWith("data:")) return all;
    const resource = host.path.resolve(from, spec);
    if (!insideAnyRoot(host, resource)) return all;
    const got = read(resource);
    if (!got.ok) return all;
    const bytes = new TextEncoder().encode(got.text);
    if (bytes.byteLength > MAX_ICON_BYTES) return all;
    const uri = dataUri(spec, bytes);
    return `${lead}icon: ${quoted ? `"${uri}"` : uri}`;
  });
}
