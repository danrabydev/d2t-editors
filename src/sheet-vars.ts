/**
 * Default vars in a `.d2css` file, and `${path}` / `|calc|` in its values.
 * The importing diagram's vars win. Sheet defaults are only the fallback.
 * That is the reverse of a style property, where a later sheet overrides an earlier one.
 */

import { blockStringEnd } from "./block-closer.ts";
import { CalcError, MAX_CALC_CHARS, evaluate, formatCalcValue } from "./evaluate.ts";
import { DataPathError, MAX_PATH_DEPTH, descend, parseValueAt, pathSegments, scalarData, type DataValue } from "./data.ts";
import { MAX_LOOP_BYTES, MAX_LOOP_EXPANSIONS } from "./loops.ts";

/** Same combined cap as template and loop nesting. */
const MAX_VAR_DEPTH = 32;

export interface SheetDefault {
  name: string;
  raw: string;
  line: number;
  column: number;
  file: string;
}

export interface SheetVarProblem {
  message: string;
  line: number;
  column: number;
  file: string;
}

export interface SheetScope {
  resolve(value: string, at: { line: number; column: number; file: string }): string;
  problems: SheetVarProblem[];
}

/** `vars { ... }` entries. `startLine` is the line of the first character of `body`. */
export function readVarEntries(body: string, file: string, startLine: number): SheetDefault[] {
  const out: SheetDefault[] = [];
  let i = 0;
  while (i < body.length) {
    i = skipPad(body, i);
    if (i >= body.length) break;
    const key = readKey(body, i);
    if (!key) {
      i++;
      continue;
    }
    const at = lineCol(body, i, startLine);
    i = skipH(body, key.end);
    if (body[i] === ":") i = skipH(body, i + 1);
    const value = readEntryValue(body, i);
    out.push({ name: key.text, raw: value.raw, line: at.line, column: at.column, file });
    i = value.end;
    if (body[i] === ";") i++;
  }
  return out;
}

/**
 * Resolve `${}` and `|calc|` in sheet values.
 * Importer bindings replace sheet defaults of the same name.
 * Later defaults replace earlier ones. A name neither side defines is an error.
 */
export function sheetScope(diagram: string, defaults: readonly SheetDefault[]): SheetScope {
  const importer = diagramVars(diagram);
  const fallback = new Map<string, SheetDefault>();
  for (const item of defaults) fallback.set(item.name, item);
  const memo = new Map<string, DataValue>();
  const failed = new Map<string, SheetVarError>();
  const stack: string[] = [];
  const problems: SheetVarProblem[] = [];
  const reported = new Set<string>();
  /** Declaration bytes already emitted. A render also stops when its own text would pass the cap. */
  const budget = { expansions: 0, bytes: 0 };

  function fail(message: string, at: { line: number; column: number; file: string }): never {
    throw new SheetVarError(message, at.line, at.column, at.file);
  }

  function rootValue(name: string, at: { line: number; column: number; file: string }): DataValue {
    if (importer.has(name)) return importer.get(name)!;
    const known = memo.get(name);
    if (known) return known;
    const prior = failed.get(name);
    if (prior) throw prior;
    const def = fallback.get(name);
    if (!def) fail(`Unknown var "${name}"`, at);
    if (stack.includes(name) || stack.length >= MAX_VAR_DEPTH) {
      const message = stack.includes(name)
        ? `Var cycle: ${[...stack, name].join(" → ")}`
        : `Var "${name}" nesting exceeds ${MAX_VAR_DEPTH}`;
      const err = new SheetVarError(message, def.line, def.column, def.file);
      failed.set(name, err);
      throw err;
    }
    stack.push(name);
    try {
      const text = render(def.raw, def);
      const data = dataFromRaw(text);
      memo.set(name, data);
      return data;
    } catch (err) {
      if (err instanceof SheetVarError) failed.set(name, err);
      throw err;
    } finally {
      stack.pop();
    }
  }

  function lookup(path: string, at: { line: number; column: number; file: string }): DataValue {
    const segments = pathSegments(path);
    if (segments.length > MAX_PATH_DEPTH || segments.length === 0 || !segments[0]) {
      fail(`Path [[${path}]] exceeds ${MAX_PATH_DEPTH}`, at);
    }
    let value: DataValue;
    try {
      value = descend(rootValue(segments[0]!, at), segments, "error") ?? scalarData("");
    } catch (err) {
      if (err instanceof DataPathError) fail(err.message, at);
      throw err;
    }
    return value;
  }

  function render(raw: string, at: { line: number; column: number; file: string }): string {
    const withVars = replaceVars(raw, at);
    return replaceCalcs(withVars, at);
  }

  function replaceVars(raw: string, at: { line: number; column: number; file: string }): string {
    let out = "";
    let i = 0;
    let quote = "";
    const add = (chunk: string) => {
      if (budget.bytes + out.length + chunk.length > MAX_LOOP_BYTES) {
        fail(`Expanded output exceeds ${MAX_LOOP_BYTES} bytes`, at);
      }
      out += chunk;
    };
    while (i < raw.length) {
      const c = raw[i] ?? "";
      if (quote) {
        if (c === "\\") {
          add(raw.slice(i, i + 2));
          i += 2;
          continue;
        }
        if (c === quote || (quote === "'" && c === "\n")) {
          add(c);
          quote = "";
          i++;
          continue;
        }
        if (c === "$" && raw[i + 1] === "{") {
          i = subst(i, "string", quote);
          continue;
        }
        add(c);
        i++;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        add(c);
        i++;
        continue;
      }
      if (c === "$" && raw[i + 1] === "{") {
        i = subst(i, "free", "");
        continue;
      }
      let j = i + 1;
      while (j < raw.length) {
        const next = raw[j] ?? "";
        if (next === '"' || next === "'" || (next === "$" && raw[j + 1] === "{")) break;
        j++;
      }
      add(raw.slice(i, j));
      i = j;
    }
    return out;

    function subst(start: number, mode: "free" | "string", active: string): number {
      const close = raw.indexOf("}", start + 2);
      if (close < 0) fail('Unclosed "${"', at);
      const token = raw.slice(start, close + 1);
      const path = raw.slice(start + 2, close).trim();
      const place = mode === "string" ? "string" : raw.trim() === token ? "whole" : "partial";
      add(replacement(path, at, place, active));
      return close + 1;
    }
  }

  function replacement(
    path: string,
    at: { line: number; column: number; file: string },
    place: "whole" | "partial" | "string",
    quote: string,
  ): string {
    budget.expansions++;
    if (budget.expansions > MAX_LOOP_EXPANSIONS) fail(`Expansions exceed ${MAX_LOOP_EXPANSIONS}`, at);
    const value = lookup(path, at);
    if (value.type !== "scalar") {
      const article = value.type === "array" ? "an" : "a";
      fail(`[[${path}]] is ${article} ${value.type}`, at);
    }
    return spliceScalar(value.raw.trim(), place, quote);
  }

  function replaceCalcs(text: string, at: { line: number; column: number; file: string }): string {
    let out = "";
    let i = 0;
    const add = (chunk: string) => {
      if (budget.bytes + out.length + chunk.length > MAX_LOOP_BYTES) {
        fail(`Expanded output exceeds ${MAX_LOOP_BYTES} bytes`, at);
      }
      out += chunk;
    };
    while (i < text.length) {
      if (text[i] === "|") {
        const end = blockStringEnd(text, i);
        if (end > i && isCalc(text, i)) {
          const expr = calcExpr(text, i, end);
          if (expr.length > MAX_CALC_CHARS) fail(`expression exceeds ${MAX_CALC_CHARS} characters`, at);
          try {
            add(formatCalcValue(evaluate(expr, { get: () => undefined })));
          } catch (err) {
            if (err instanceof CalcError) fail(err.message, at);
            throw err;
          }
          i = end;
          continue;
        }
      }
      const next = text.indexOf("|", i + 1);
      const end = next < 0 ? text.length : next;
      add(text.slice(i, end));
      i = end;
    }
    return out;
  }

  function note(err: unknown, at: { line: number; column: number; file: string }) {
    const message = err instanceof Error ? err.message : String(err);
    const where = err instanceof SheetVarError ? err : { ...at, message };
    const key = `${where.file}:${where.line}:${message}`;
    if (reported.has(key)) return;
    reported.add(key);
    problems.push({ message, line: where.line, column: where.column, file: where.file });
  }

  for (const [name, def] of fallback) {
    if (importer.has(name)) continue;
    try {
      rootValue(name, def);
    } catch (err) {
      note(err, def);
    }
  }

  return {
    problems,
    resolve(value, at) {
      try {
        const text = render(value, at);
        budget.bytes += text.length;
        return text;
      } catch (err) {
        note(err, at);
        throw err instanceof SheetVarError ? err : new SheetVarError(err instanceof Error ? err.message : String(err), at.line, at.column, at.file);
      }
    },
  };
}

class SheetVarError extends Error {
  readonly line: number;
  readonly column: number;
  readonly file: string;

  constructor(message: string, line: number, column: number, file: string) {
    super(message);
    this.name = "SheetVarError";
    this.line = line;
    this.column = column;
    this.file = file;
  }
}

function diagramVars(source: string): Map<string, DataValue> {
  const out = new Map<string, DataValue>();
  let i = 0;
  let depth = 0;
  while (i < source.length) {
    const c = source[i] ?? "";
    if (c === '"' || c === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (c === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (c === "|") {
      const end = blockStringEnd(source, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (c === "{") {
      depth++;
      i++;
      continue;
    }
    if (c === "}") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0) {
      const key = readKey(source, i);
      if (key && key.text === "vars" && boundary(source, i)) {
        let j = skipH(source, key.end);
        if (source[j] === ":") j = skipH(source, j + 1);
        if (source[j] === "{") {
          const block = readBalanced(source, j);
          const entries = readVarEntries(block.body, "", lineCol(source, j + 1, 1).line);
          for (const entry of entries) out.set(entry.name, dataFromRaw(entry.raw));
          i = block.end;
          continue;
        }
      }
    }
    i++;
  }
  return out;
}

function dataFromRaw(raw: string): DataValue {
  const trimmed = raw.trim();
  if (!trimmed) return scalarData("");
  const parsed = parseValueAt(trimmed, 0);
  if (parsed) {
    let end = parsed.end;
    while (trimmed[end] === " " || trimmed[end] === "\t" || trimmed[end] === "\n" || trimmed[end] === "\r" || trimmed[end] === ";") end++;
    if (end >= trimmed.length) return parsed.value;
  }
  return scalarData(trimmed);
}

function readEntryValue(text: string, index: number): { raw: string; end: number } {
  if (text[index] === "{" || text[index] === "[") {
    const block = readBalanced(text, index);
    return { raw: text.slice(index, block.end), end: block.end };
  }
  if (text[index] === "|") {
    const end = blockStringEnd(text, index);
    if (end > index) return { raw: text.slice(index, end), end };
  }
  if (text[index] === '"' || text[index] === "'") {
    const end = endQuote(text, index);
    return { raw: text.slice(index, end), end };
  }
  let i = index;
  while (i < text.length) {
    const c = text[i] ?? "";
    if (c === "\n" || c === "\r" || c === ";" || c === "}" || c === "#") break;
    // `${name}` is one token. A later `}` still ends the value.
    if (c === "$" && text[i + 1] === "{") {
      const close = text.indexOf("}", i + 2);
      let lineEnd = i;
      while (lineEnd < text.length && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd++;
      if (close >= 0 && close < lineEnd) {
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  let end = i;
  while (end > index && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return { raw: text.slice(index, end), end: i };
}

function readBalanced(text: string, index: number): { body: string; end: number } {
  const open = text[index];
  if (open !== "{" && open !== "[") return { body: "", end: index };
  let depth = 0;
  let i = index;
  while (i < text.length) {
    const c = text[i] ?? "";
    if (c === '"' || c === "'") {
      i = endQuote(text, i);
      continue;
    }
    if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return { body: text.slice(index + 1, i), end: i + 1 };
    }
    i++;
  }
  return { body: text.slice(index + 1), end: text.length };
}

function readKey(text: string, index: number): { text: string; end: number } | null {
  if (text[index] === '"' || text[index] === "'") {
    const end = endQuote(text, index);
    return { text: unquote(text.slice(index, end)), end };
  }
  if (!/[A-Za-z_]/.test(text[index] ?? "")) return null;
  let i = index + 1;
  while (/[A-Za-z0-9_-]/.test(text[i] ?? "")) i++;
  return { text: text.slice(index, i), end: i };
}

function boundary(text: string, index: number): boolean {
  return !/[A-Za-z0-9_-]/.test(text[index - 1] ?? "");
}

function isCalc(text: string, index: number): boolean {
  let i = index + 1;
  while (text[i] === "|" || text[i] === "`") i++;
  return text.startsWith("calc", i) && !/[A-Za-z0-9_]/.test(text[i + 4] ?? "");
}

function calcExpr(text: string, index: number, end: number): string {
  const slice = text.slice(index, end);
  const open = slice.indexOf("calc");
  if (open < 0) return slice.trim();
  let start = open + 4;
  while (slice[start] === " " || slice[start] === "\t" || slice[start] === "\n" || slice[start] === "\r") start++;
  let stop = slice.length;
  while (stop > start && (slice[stop - 1] === "|" || slice[stop - 1] === "`" || slice[stop - 1] === " " || slice[stop - 1] === "\t")) stop--;
  return slice.slice(start, stop).trim();
}

/**
 * A whole `${path}` keeps its D2 token. A partial splice quotes and escapes
 * like a template hole, so a newline or `"` cannot close the value.
 * Inside a string the inner text is escaped and not quoted again.
 */
function spliceScalar(raw: string, place: "whole" | "partial" | "string", quote: string): string {
  if (place === "string") return escapeInString(unquote(raw), quote);
  if (place === "whole" && (raw.startsWith("|") || (!raw.includes("\n") && !raw.includes("\r")))) return raw;
  return presentSplice(raw);
}

/** Match `presentValue`: keep a bare id, number, dotted identifier path, quoted token, or block. Escape the rest. */
function presentSplice(text: string): string {
  if (!text) return text;
  const quoted = (text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"));
  if (quoted && !text.includes("\n") && !text.includes("\r")) return text;
  if (!quoted && text.startsWith("|") && !text.includes("\n") && !text.includes("\r")) return text;
  if (!quoted && /^\$\{[^}]*\}$/.test(text)) return text;
  if (!quoted && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(text)) return text;
  if (!quoted && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) return text;
  if (!quoted && dottedIdentPath(text)) return text;
  return quoteD2(quoted ? unquote(text) : text);
}

/** Same path rule as `presentValue`: every `.` segment is an identifier. */
function dottedIdentPath(text: string): boolean {
  const parts = text.split(".");
  return parts.length >= 2 && parts.every((part) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(part));
}

function quoteD2(text: string): string {
  return `"${escapeInString(text, '"')}"`;
}

function escapeInString(text: string, quote: string): string {
  let out = "";
  for (const ch of text) {
    if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === quote) out += `\\${ch}`;
    else out += ch;
  }
  return out;
}

function unquote(raw: string): string {
  if (raw.length < 2) return raw;
  const q = raw[0];
  if ((q !== '"' && q !== "'") || raw.at(-1) !== q) return raw;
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
  return out;
}

function endQuote(text: string, index: number): number {
  const quote = text[index] ?? "";
  let i = index + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    if (text[i] === "\n" && quote === "'") return i;
    i++;
  }
  return i;
}

function skipH(text: string, index: number): number {
  let i = index;
  while (text[i] === " " || text[i] === "\t") i++;
  return i;
}

function skipPad(text: string, index: number): number {
  let i = index;
  for (;;) {
    i = skipH(text, i);
    if (text[i] === "#" || text.startsWith("//", i)) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (text[i] === "\n" || text[i] === "\r" || text[i] === ";") {
      i++;
      continue;
    }
    return i;
  }
}

function lineCol(text: string, index: number, startLine: number): { line: number; column: number } {
  let line = startLine;
  let column = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      column = 1;
    } else column++;
  }
  return { line, column };
}
