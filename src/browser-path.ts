/**
 * Path stand-in for the browser bundle.
 *
 * The preview page module imports Node's path for the desktop renderer.
 * The web preview does not call these. They exist so that import is not a
 * Node built-in in the browser bundle.
 */

function slash(file: string): string {
  return file.replace(/\\/g, "/");
}

export function dirname(file: string): string {
  const value = slash(file);
  const cut = value.lastIndexOf("/");
  return cut <= 0 ? value.slice(0, cut) : value.slice(0, cut);
}

export function basename(file: string): string {
  const value = slash(file);
  return value.slice(value.lastIndexOf("/") + 1);
}

export function extname(file: string): string {
  const base = basename(file);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot);
}

export function join(...parts: string[]): string {
  return slash(parts.filter((part) => part !== "").join("/")).replace(/\/+/g, "/");
}

export function resolve(...parts: string[]): string {
  return join(...parts);
}

export function parse(file: string): { dir: string; name: string; base: string; ext: string; root: string } {
  const base = basename(file);
  const ext = extname(file);
  const name = ext ? base.slice(0, -ext.length) : base;
  return { dir: dirname(file), name, base, ext, root: "" };
}

export function relative(from: string, to: string): string {
  return slash(to).startsWith(slash(from)) ? slash(to).slice(slash(from).length).replace(/^\//, "") : slash(to);
}

export function isAbsolute(file: string): boolean {
  return file.startsWith("/") || /^[A-Za-z]:[\\/]/.test(file);
}
