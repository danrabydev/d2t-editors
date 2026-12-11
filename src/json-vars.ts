/**
 * Load `.json` into `vars` before D2 sees the file.
 * D2 treats `@team.json` as `team.d2`, so these imports are replaced here.
 */

import { blockStringEnd } from "./block-closer.ts";
import type { Diagnostic } from "./compiler.ts";
import { importPath } from "./import-path.ts";
import { readReasonText, readResource, type Host } from "./host.ts";
import type { ReadFile } from "./imports.ts";
import { MAX_SOURCE_BYTES } from "./limits.ts";
import { isSizeFailure } from "./size-failure.ts";
import { takeWithinOutput } from "./splice-budget.ts";
import { locate } from "./templates.ts";

const MAX_JSON_BYTES = 1_000_000;
const MAX_JSON_DEPTH = 32;
const MARK = "\uE000";
const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*/;
const SPEC = /[A-Za-z0-9_./\\-]/;

export interface JsonVars {
  text: string;
  mapOffset(offset: number): number;
  diagnostics: Diagnostic[];
  /** Absolute paths of the `.json` files that were loaded. */
  files: string[];
}

interface Hit {
  start: number;
  end: number;
  spec: string;
  kind: "spread" | "named";
}

class JsonVarsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonVarsError";
  }
}

/** Turn the private-use mask back into `[[` after templates have been expanded. */
export function unmaskJsonText(text: string): string {
  if (!text.includes(MARK)) return text;
  return text.replaceAll(`[${MARK}[`, "[[").replaceAll(`${MARK}${MARK}`, MARK);
}

export function loadJsonVars(
  source: string,
  filename: string | undefined,
  readFile: ReadFile | undefined,
  host?: Host,
): JsonVars {
  try {
    return loadJsonVarsBody(source, filename, readFile, host);
  } catch (err) {
    if (!isSizeFailure(err)) throw err;
    return {
      text: source,
      mapOffset: (offset) => offset,
      diagnostics: [diag(source, 0, 1, `Compile stopped: ${err.message}`, "D2T004")],
      files: [],
    };
  }
}

function loadJsonVarsBody(
  source: string,
  filename: string | undefined,
  readFile: ReadFile | undefined,
  host?: Host,
): JsonVars {
  const hits = scan(source);
  if (!hits.length) return { text: source, mapOffset: (offset) => offset, diagnostics: [], files: [] };
  const diagnostics: Diagnostic[] = [];
  const files: string[] = [];
  const reps: { start: number; end: number; text: string }[] = [];
  let inputBytes = source.length;
  for (const hit of hits) {
    const loaded = loadOne(hit, source, filename, readFile, host, diagnostics, files);
    inputBytes += loaded.bytes;
    if (inputBytes > MAX_SOURCE_BYTES) {
      diagnostics.push(diag(source, hit.start, hit.end - hit.start, `Input exceeds ${MAX_SOURCE_BYTES} bytes`, "D2T002"));
      break;
    }
    reps.push({ start: hit.start, end: hit.end, text: loaded.text });
  }
  const capped = takeWithinOutput(source, reps, (rep) => rep.text, MAX_SOURCE_BYTES);
  if (capped.overflow) {
    diagnostics.push(diag(source, capped.overflow.start, capped.overflow.end - capped.overflow.start, `Expanded output exceeds ${MAX_SOURCE_BYTES} bytes`, "D2T003"));
  }
  const applied = apply(source, capped.kept);
  return { text: applied.text, mapOffset: applied.mapOffset, diagnostics, files };
}

function loadOne(
  hit: Hit,
  source: string,
  filename: string | undefined,
  readFile: ReadFile | undefined,
  host: Host | undefined,
  diagnostics: Diagnostic[],
  files: string[],
): { text: string; bytes: number } {
  const fallback = hit.kind === "spread" ? "{}" : '""';
  const fail = (message: string, code = "D2T110", bytes = 0): { text: string; bytes: number } => {
    diagnostics.push(diag(source, hit.start, hit.end - hit.start, message, code));
    return { text: fallback, bytes };
  };
  if (!filename) return fail(`A .json import needs a filename so its path can be resolved`, "D2T111");
  let resolved = "";
  let text = "";
  if (host) {
    const got = readResource(host, filename, hit.spec);
    resolved = got.resource;
    if (!got.result.ok) return fail(`Cannot load "${hit.spec}": ${readReasonText(got.result.reason)}`);
    text = got.result.text;
  } else if (readFile) {
    resolved = importPath.resolve(filename, hit.spec);
    const got = readFile(resolved);
    if (!got.ok) return fail(`Cannot load "${hit.spec}": ${readReasonText(got.reason)}`);
    text = got.text;
  } else {
    return fail(`Cannot load "${hit.spec}": no file reader`);
  }
  if (text.length > MAX_JSON_BYTES) return fail(`Cannot load "${hit.spec}": file exceeds ${MAX_JSON_BYTES} bytes`);
  if (!files.includes(resolved)) files.push(resolved);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return fail(`Cannot load "${hit.spec}": ${jsonPosition(text, err)}`, "D2T110", text.length);
  }
  const root = rootName(hit.spec);
  try {
    if (hit.kind === "spread") {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return fail(`Cannot load "${hit.spec}": vars spread needs a JSON object`, "D2T110", text.length);
      }
      const obj = parsed as Record<string, unknown>;
      const parts = Object.keys(obj).map(
        (key) => `${emitKey(key)}: ${emitValue(obj[key], key, 1)}`,
      );
      return { text: `{${parts.join("; ")}}`, bytes: text.length };
    }
    return { text: emitValue(parsed, root, 1), bytes: text.length };
  } catch (err) {
    if (err instanceof JsonVarsError) return fail(`Cannot load "${hit.spec}": ${err.message}`, "D2T110", text.length);
    throw err;
  }
}

function rootName(spec: string): string {
  const base = spec.split(/[/\\]/).pop() ?? spec;
  return base.endsWith(".json") ? base.slice(0, -5) : base;
}

function emitValue(value: unknown, path: string, depth: number): string {
  if (depth > MAX_JSON_DEPTH) throw new JsonVarsError(`JSON nesting exceeds ${MAX_JSON_DEPTH} at ${path}`);
  if (value === null) throw new JsonVarsError(`JSON null at ${path}`);
  if (typeof value === "string") return quoteD2(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new JsonVarsError(`JSON number is not finite at ${path}`);
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) {
    const items = value.map((item, index) => emitValue(item, `${path}[${index}]`, depth + 1));
    return `[${items.join("; ")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const parts = Object.keys(obj).map((key) => {
      const next = path ? `${path}.${key}` : key;
      return `${emitKey(key)}: ${emitValue(obj[key], next, depth + 1)}`;
    });
    return `{${parts.join("; ")}}`;
  }
  throw new JsonVarsError(`JSON value at ${path} cannot be loaded`);
}

function emitKey(key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) ? key : quoteD2(key);
}

/** Quote for D2. `$` is escaped so D2 does not substitute, and `[[` is masked until expansion finishes. */
function quoteD2(value: string): string {
  const masked = value.replaceAll(MARK, `${MARK}${MARK}`).replaceAll("[[", `[${MARK}[`);
  let out = '"';
  for (const ch of masked) {
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "$") out += "\\$";
    else out += ch;
  }
  return `${out}"`;
}

function jsonPosition(text: string, err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  const found = /position (\d+)/.exec(message);
  if (!found) return "bad JSON";
  const offset = Number(found[1]);
  let line = 1;
  let column = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      column = 1;
    } else column++;
  }
  return `bad JSON at line ${line}, column ${column}`;
}

function scan(source: string): Hit[] {
  const hits: Hit[] = [];
  const n = source.length;
  let i = 0;
  let brace = 0;
  let array = 0;
  const frames: number[] = [];
  while (i < n) {
    const c = source[i] ?? "";
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if (c === "#") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (c === '"' || c === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (c === "|") {
      const end = blockStringEnd(source, i);
      i = end > i ? end : i + 1;
      continue;
    }
    if (c === "{") {
      brace++;
      i++;
      continue;
    }
    if (c === "}") {
      brace = Math.max(0, brace - 1);
      while (frames.length && (frames.at(-1) ?? 0) > brace) frames.pop();
      i++;
      continue;
    }
    if (c === "[") {
      array++;
      i++;
      continue;
    }
    if (c === "]") {
      array = Math.max(0, array - 1);
      i++;
      continue;
    }
    const ident = readIdent(source, i);
    if (ident && boundary(source, i)) {
      if (ident.name === "vars") {
        let j = skipSpace(source, ident.end);
        if (source[j] === ":") j = skipSpace(source, j + 1);
        const spec = source[j] === "@" ? readSpec(source, j) : null;
        if (spec?.spec.endsWith(".json")) {
          hits.push({ start: j, end: spec.end, spec: spec.spec, kind: "spread" });
          i = spec.end;
          continue;
        }
        if (source[j] === "{") {
          brace++;
          frames.push(brace);
          i = j + 1;
          continue;
        }
      }
      if (frames.at(-1) === brace && array === 0) {
        let j = skipSpace(source, ident.end);
        if (source[j] === ":") {
          j = skipSpace(source, j + 1);
          if (ident.name === "templates" && source[j] === "{") {
            i = skipBalanced(source, j);
            continue;
          }
          const spec = source[j] === "@" ? readSpec(source, j) : null;
          if (spec?.spec.endsWith(".json")) {
            hits.push({ start: j, end: spec.end, spec: spec.spec, kind: "named" });
            i = spec.end;
            continue;
          }
        }
      }
      i = ident.end;
      continue;
    }
    i++;
  }
  return hits;
}

function readSpec(source: string, at: number): { spec: string; end: number } | null {
  let i = at + 1;
  const q = source[i];
  if (q === '"' || q === "'") {
    const end = endQuote(source, i);
    if (source[end - 1] !== q) return null;
    return { spec: source.slice(i + 1, end - 1), end };
  }
  const start = i;
  while (SPEC.test(source[i] ?? "")) i++;
  if (i === start) return null;
  return { spec: source.slice(start, i), end: i };
}

function readIdent(source: string, i: number): { name: string; end: number } | null {
  const match = IDENT.exec(source.slice(i));
  if (!match) return null;
  return { name: match[0], end: i + match[0].length };
}

function boundary(source: string, i: number): boolean {
  return !/[A-Za-z0-9_-]/.test(source[i - 1] ?? "");
}

function skipSpace(source: string, i: number): number {
  while (source[i] === " " || source[i] === "\t" || source[i] === "\n" || source[i] === "\r") i++;
  return i;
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

function skipBalanced(source: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < source.length) {
    const c = source[i] ?? "";
    if (c === '"' || c === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (c === "|") {
      const end = blockStringEnd(source, i);
      i = end > i ? end : i + 1;
      continue;
    }
    if (c === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return source.length;
}

function apply(
  source: string,
  reps: { start: number; end: number; text: string }[],
): { text: string; mapOffset(offset: number): number } {
  let out = "";
  let cursor = 0;
  const cuts: { outAt: number; outEnd: number; srcAt: number; grown: number }[] = [];
  let grown = 0;
  for (const rep of reps) {
    out += source.slice(cursor, rep.start);
    const outAt = out.length;
    out += rep.text;
    grown += rep.text.length - (rep.end - rep.start);
    cuts.push({ outAt, outEnd: out.length, srcAt: rep.start, grown });
    cursor = rep.end;
  }
  out += source.slice(cursor);
  return {
    text: out,
    mapOffset(offset: number): number {
      let prev = 0;
      for (const cut of cuts) {
        if (offset < cut.outAt) return offset - prev;
        if (offset < cut.outEnd) return cut.srcAt;
        prev = cut.grown;
      }
      return offset - prev;
    },
  };
}

function diag(text: string, offset: number, length: number, message: string, code: string): Diagnostic {
  const pos = locate(text, offset);
  return { severity: "error", code, message, line: pos.line, column: pos.column, offset, length: Math.max(1, length) };
}
