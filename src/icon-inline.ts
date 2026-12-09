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
/** Raw bytes of every inlined icon in one diagram. Base64 makes this about a third larger. */
export const MAX_INLINED_ICON_BYTES = 4 * 1024 * 1024;

export interface IconBytes {
  ok: true;
  bytes: Uint8Array;
}

export function isBinaryIcon(spec: string): boolean {
  const lower = spec.toLowerCase();
  return lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".gif") || lower.endsWith(".webp");
}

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

function iconPattern(): RegExp {
  return /(^|[\s{:])icon\s*:\s*([^\s#\n]+|"[^"\n]*"|'[^'\n]*')/g;
}

/** Local icon targets in `text`. Remote and `data:` values are omitted. */
export function iconResources(text: string, from: string, host: Host): { resource: string; binary: boolean }[] {
  const out: { resource: string; binary: boolean }[] = [];
  for (const match of text.matchAll(iconPattern())) {
    const raw = match[2];
    const quoted = raw.startsWith('"') || raw.startsWith("'");
    const spec = quoted ? raw.slice(1, -1) : raw;
    if (!spec || isRemoteIcon(spec) || spec.startsWith("data:")) continue;
    const resource = host.path.resolve(from, spec);
    if (!insideAnyRoot(host, resource)) continue;
    out.push({ resource, binary: isBinaryIcon(spec) });
  }
  return out;
}

/**
 * `read` returns the confined result for one icon spec resolved from `from`.
 * A remote spec is not passed to `read`.
 */
/**
 * `readBytes` is required for PNG, JPEG, GIF, and WebP. Those files are not
 * text: decoding them and encoding the string again changes the bytes.
 * SVG stays on the text read. `budget` caps the total raw bytes inlined,
 * so one file referenced many times cannot grow without a limit.
 */
export function inlineLocalIcons(
  text: string,
  from: string,
  host: Host,
  read: (resource: string) => ReadResult = (resource) => readResolved(host, resource),
  readBytes?: (resource: string) => IconBytes | { ok: false },
  budget = MAX_INLINED_ICON_BYTES,
): string {
  let used = 0;
  return text.replace(iconPattern(), (all, lead: string, raw: string) => {
    const quoted = raw.startsWith('"') || raw.startsWith("'");
    const spec = quoted ? raw.slice(1, -1) : raw;
    if (!spec || isRemoteIcon(spec) || spec.startsWith("data:")) return all;
    const resource = host.path.resolve(from, spec);
    if (!insideAnyRoot(host, resource)) return all;
    const bytes = isBinaryIcon(spec) ? binaryBytes(readBytes, resource) : textBytes(read, resource);
    if (!bytes || bytes.byteLength > MAX_ICON_BYTES || used + bytes.byteLength > budget) return all;
    used += bytes.byteLength;
    const uri = dataUri(spec, bytes);
    return `${lead}icon: ${quoted ? `"${uri}"` : uri}`;
  });
}

function textBytes(read: (resource: string) => ReadResult, resource: string): Uint8Array | undefined {
  const got = read(resource);
  if (!got.ok) return undefined;
  return new TextEncoder().encode(got.text);
}

function binaryBytes(readBytes: ((resource: string) => IconBytes | { ok: false }) | undefined, resource: string): Uint8Array | undefined {
  if (!readBytes) return undefined;
  const got = readBytes(resource);
  return got.ok ? got.bytes : undefined;
}
