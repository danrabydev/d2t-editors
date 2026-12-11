import { blockStringEnd } from "./block-closer.ts";

/** Dotted paths such as `t.lead.name` and `row.0`. No computed indexes. */

export const MAX_PATH_DEPTH = 32;
const MAX_INDEX = 100_000;

const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*/;
const PATH = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.(?:[A-Za-z_][A-Za-z0-9_-]*|0|[1-9][0-9]{0,5}))*/;
const INDEX = /^(?:0|[1-9][0-9]{0,5})$/;

export type DataValue =
  | { type: "scalar"; raw: string }
  | { type: "array"; items: DataValue[] }
  | { type: "map"; fields: Map<string, DataValue> };

export class DataPathError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "DataPathError";
    this.code = code;
  }
}

export function readPath(source: string, at: number): { path: string; end: number } | null {
  const match = PATH.exec(source.slice(at));
  if (!match) return null;
  return { path: match[0], end: at + match[0].length };
}

export function pathSegments(path: string): string[] {
  return path.split(".");
}

/**
 * Walk `segments` starting at `root`, which is already the value of `segments[0]`.
 * `soft` turns a missing map key or array index into `undefined`. Indexing a scalar is always an error.
 */
export function descend(root: DataValue, segments: string[], mode: "error" | "soft"): DataValue | undefined {
  if (segments.length > MAX_PATH_DEPTH) {
    throw new DataPathError(`Path [[${segments.join(".")}]] exceeds ${MAX_PATH_DEPTH}`, "D2T011");
  }
  let current = root;
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i] ?? "";
    const shown = segments.slice(0, i + 1).join(".");
    if (current.type === "scalar") throw new DataPathError(`[[${shown}]] is a scalar`, "D2T068");
    if (current.type === "array") {
      if (!INDEX.test(seg)) throw new DataPathError(`Unknown key [[${shown}]]`, "D2T060");
      const index = Number(seg);
      if (index > MAX_INDEX || index >= current.items.length) {
        if (mode === "soft") return undefined;
        throw new DataPathError(`Unknown key [[${shown}]]`, "D2T060");
      }
      current = current.items[index] ?? { type: "scalar", raw: "" };
      continue;
    }
    const next = current.fields.get(seg);
    if (!next) {
      if (mode === "soft") return undefined;
      throw new DataPathError(`Unknown key [[${shown}]]`, "D2T060");
    }
    current = next;
  }
  return current;
}

/** A `{...}` or `[...]` value. Null when `at` is not the start of one. */
export function parseValueAt(source: string, at: number): { value: DataValue; end: number } | null {
  if (source[at] === "{") return parseMap(source, at);
  if (source[at] === "[") return parseArray(source, at);
  if (source[at] === "|") {
    const end = blockStringEnd(source, at);
    if (end > at) return { value: { type: "scalar", raw: source.slice(at, end) }, end };
  }
  return null;
}

export function scalarData(raw: string): DataValue {
  return { type: "scalar", raw: raw.trim() };
}

function parseMap(source: string, open: number): { value: DataValue; end: number } | null {
  const fields = new Map<string, DataValue>();
  let i = open + 1;
  while (i < source.length) {
    const before = i;
    i = skipNoise(source, i);
    if (source[i] === "}") return { value: { type: "map", fields }, end: i + 1 };
    const key = readKey(source, i);
    if (!key) {
      if (i === before) i++;
      continue;
    }
    i = skipHspace(source, key.end);
    if (source[i] === ":") i = skipHspace(source, i + 1);
    const nested = parseValueAt(source, i);
    if (nested) {
      fields.set(key.name, nested.value);
      i = nested.end;
      continue;
    }
    const scalar = readScalar(source, i, "}");
    if (scalar.raw) fields.set(key.name, { type: "scalar", raw: scalar.raw });
    i = scalar.end === i ? i + 1 : scalar.end;
  }
  return null;
}

function parseArray(source: string, open: number): { value: DataValue; end: number } | null {
  const items: DataValue[] = [];
  let i = open + 1;
  while (i < source.length) {
    const before = i;
    i = skipNoise(source, i);
    if (source[i] === "]") return { value: { type: "array", items }, end: i + 1 };
    const nested = parseValueAt(source, i);
    if (nested) {
      items.push(nested.value);
      i = nested.end;
      continue;
    }
    const scalar = readScalar(source, i, "]");
    if (scalar.raw) items.push({ type: "scalar", raw: scalar.raw });
    i = scalar.end === i ? i + 1 : scalar.end;
    if (i === before) i++;
  }
  return null;
}

function readScalar(source: string, i: number, closer: string): { raw: string; end: number } {
  const start = i;
  while (i < source.length) {
    const c = source[i] ?? "";
    if (c === '"' || c === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (c === "#") break;
    if (c === closer || c === ";" || c === "\n" || c === "\r") break;
    if (c === "{" || c === "[") {
      const nested = c === "{" ? parseMap(source, i) : parseArray(source, i);
      if (!nested) break;
      i = nested.end;
      continue;
    }
    i++;
  }
  return { raw: unmaskJsonText(source.slice(start, i).trim()), end: i };
}

const JSON_MARK = "\uE000";

function unmaskJsonText(text: string): string {
  if (!text.includes(JSON_MARK)) return text;
  return text.replaceAll(`[${JSON_MARK}[`, "[[").replaceAll(`${JSON_MARK}${JSON_MARK}`, JSON_MARK);
}

function readKey(source: string, i: number): { name: string; end: number } | null {
  if (source[i] === '"' || source[i] === "'") {
    const end = endQuote(source, i);
    if (end <= i + 1 || source[end - 1] !== source[i]) return null;
    return { name: unquote(source.slice(i, end)), end };
  }
  return readIdent(source, i);
}

function unquote(raw: string): string {
  const quote = raw[0] ?? "";
  let out = "";
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i] ?? "";
    if (ch === "\\") {
      const next = raw[i + 1] ?? "";
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else out += next;
      i++;
      continue;
    }
    out += ch;
  }
  if (raw.at(-1) !== quote) return unmaskJsonText(raw);
  return unmaskJsonText(out);
}

function readIdent(source: string, i: number): { name: string; end: number } | null {
  const match = IDENT.exec(source.slice(i));
  if (!match) return null;
  return { name: match[0], end: i + match[0].length };
}

function skipHspace(source: string, i: number): number {
  while (source[i] === " " || source[i] === "\t") i++;
  return i;
}

function skipNoise(source: string, i: number): number {
  for (;;) {
    i = skipHspace(source, i);
    if (source[i] === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (source[i] === "\n" || source[i] === "\r" || source[i] === ";") {
      i++;
      continue;
    }
    return i;
  }
}

function endQuote(source: string, i: number): number {
  const quote = source[i] ?? "";
  i++;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] === quote) return i + 1;
    if (source[i] === "\n") return i;
    i++;
  }
  return i;
}
