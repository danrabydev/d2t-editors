import { blockStringEnd } from "./block-closer.ts";

/** Loop syntax consumed while templates expand. Arrays of maps are refused. */

export const MAX_LOOP_ITERS = 1000;
export const MAX_LOOP_NEST = 8;
export const MAX_LOOP_EXPANSIONS = 10_000;
export const MAX_LOOP_BYTES = 1_000_000;

const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*/;

export interface ArrayVar {
  name: string;
  /** Null when the value is an array of maps, which v1 does not iterate. */
  items: string[] | null;
  /** Container that owns the vars block. The whole file for a root vars. */
  start: number;
  end: number;
}

export interface LoopForm {
  item: string;
  index: string | null;
  /** Variable name, when the header is not a literal array. */
  variable: string | null;
  /** Literal elements, when the header is `[a; b; c]`. */
  literal: string[] | null;
  /** The header array is an array of maps. */
  literalMap: boolean;
  headerAt: number;
  bodyStart: number;
  bodyEnd: number;
  end: number;
}

export function collectArrayVars(source: string): ArrayVar[] {
  const out: ArrayVar[] = [];
  walkContainers(source, 0, source.length, 0, source.length, out);
  return out;
}

export function lookupArray(vars: ArrayVar[], name: string, offset: number): ArrayVar | undefined {
  let found: ArrayVar | undefined;
  for (const item of vars) {
    if (item.name !== name || offset < item.start || offset >= item.end) continue;
    if (!found || item.end - item.start < found.end - found.start) found = item;
  }
  return found;
}

export function readLoop(source: string, at: number): LoopForm | null {
  if (!isForKeyword(source, at)) return null;
  let i = skipHspace(source, at + 2 + "for".length);
  const item = readIdent(source, i);
  if (!item) return null;
  i = skipHspace(source, item.end);
  let index: string | null = null;
  if (source[i] === ",") {
    i = skipHspace(source, i + 1);
    const idx = readIdent(source, i);
    if (!idx) return null;
    index = idx.name;
    i = skipHspace(source, idx.end);
  }
  if (!isKeyword(source, i, "in")) return null;
  i = skipHspace(source, i + 2);
  let variable: string | null = null;
  let literal: string[] | null = null;
  let literalMap = false;
  if (source[i] === "[") {
    const list = parseList(source, i);
    if (!list) return null;
    literalMap = list.map;
    literal = list.items;
    i = list.end;
  } else {
    const name = readIdent(source, i);
    if (!name) return null;
    variable = name.name;
    i = name.end;
  }
  i = skipHspace(source, i);
  if (!source.startsWith("]]", i)) return null;
  const bodyStart = i + 2;
  const close = findEnd(source, bodyStart);
  if (!close) return null;
  return {
    item: item.name,
    index,
    variable,
    literal,
    literalMap,
    headerAt: at,
    bodyStart,
    bodyEnd: close.body,
    end: close.end,
  };
}

export function isForKeyword(source: string, at: number): boolean {
  return source.startsWith("[[for", at) && !identChar(source[at + 5] ?? "");
}

export function isEndKeyword(source: string, at: number): boolean {
  if (!source.startsWith("[[end", at) || identChar(source[at + 5] ?? "")) return false;
  const i = skipHspace(source, at + 5);
  return source.startsWith("]]", i);
}

export function isIfKeyword(source: string, at: number): boolean {
  return source.startsWith("[[if", at) && !identChar(source[at + 4] ?? "");
}

export function isElsifKeyword(source: string, at: number): boolean {
  return source.startsWith("[[elsif", at) && !identChar(source[at + 7] ?? "");
}

export function isElseKeyword(source: string, at: number): boolean {
  return source.startsWith("[[else", at) && !identChar(source[at + 6] ?? "");
}

export interface IfBranch {
  /** Null on an `[[else]]` branch. */
  cond: string | null;
  /** Offset of the trimmed condition, or of the `[[else]]` keyword. */
  at: number;
  bodyStart: number;
  bodyEnd: number;
  /** False when this branch is a duplicate else or an elsif after else. */
  live: boolean;
}

export interface IfForm {
  at: number;
  branches: IfBranch[];
  end: number;
  errors: { at: number; length: number; message: string }[];
}

/** `[[if cond]]` through its matching `[[end]]`. Null when the header or the end is missing. */
export function readIf(source: string, at: number): IfForm | null {
  if (!isIfKeyword(source, at)) return null;
  const header = readBracketExpr(source, skipHspace(source, at + 4));
  if (!header) return null;
  const branches: IfBranch[] = [];
  const errors: IfForm["errors"] = [];
  let cond: string | null = header.expr;
  let condAt = header.exprAt;
  let bodyStart = header.end;
  let branchLive = true;
  let sawElse = false;
  let depth = 1;
  let j = bodyStart;
  const pushBranch = (bodyEnd: number) => {
    branches.push({ cond, at: condAt, bodyStart, bodyEnd, live: branchLive });
  };
  while (j < source.length) {
    if (source[j] === "#") {
      while (j < source.length && source[j] !== "\n") j++;
      continue;
    }
    if (source[j] === '"' || source[j] === "'") {
      j = endQuote(source, j);
      continue;
    }
    if (source[j] === "|") {
      const block = blockStringEnd(source, j);
      if (block > j) {
        j = block;
        continue;
      }
    }
    if (isIfKeyword(source, j) || isForKeyword(source, j)) {
      depth++;
      j += isIfKeyword(source, j) ? 4 : 5;
      continue;
    }
    if (depth === 1 && isElsifKeyword(source, j)) {
      pushBranch(j);
      if (sawElse) errors.push({ at: j, length: 7, message: "[[elsif]] after [[else]]" });
      const next = readBracketExpr(source, skipHspace(source, j + 7));
      if (!next) return null;
      cond = next.expr;
      condAt = next.exprAt;
      bodyStart = next.end;
      branchLive = !sawElse;
      j = next.end;
      continue;
    }
    if (depth === 1 && isElseKeyword(source, j)) {
      pushBranch(j);
      const close = closeBare(source, j, 6);
      if (close < 0) return null;
      if (sawElse) errors.push({ at: j, length: close - j, message: "duplicate [[else]]" });
      branchLive = !sawElse;
      sawElse = true;
      cond = null;
      condAt = j;
      bodyStart = close;
      j = close;
      continue;
    }
    if (isEndKeyword(source, j)) {
      depth--;
      const end = endKeywordEnd(source, j);
      if (depth === 0) {
        pushBranch(j);
        return { at, branches, end, errors };
      }
      j = end;
      continue;
    }
    j++;
  }
  return null;
}

/** A marker that is not the closer of the `[[if]]` or `[[for]]` currently being expanded. */
export function strayControl(source: string, at: number): { message: string; end: number } | null {
  if (isElsifKeyword(source, at)) {
    const expr = readBracketExpr(source, skipHspace(source, at + 7));
    return { message: "Stray [[elsif]]", end: expr ? expr.end : at + 7 };
  }
  if (isElseKeyword(source, at)) {
    const end = closeBare(source, at, 6);
    return { message: "Stray [[else]]", end: end < 0 ? at + 6 : end };
  }
  if (isEndKeyword(source, at)) return { message: "Stray [[end]]", end: endKeywordEnd(source, at) };
  return null;
}

function readBracketExpr(source: string, i: number): { expr: string; exprAt: number; end: number } | null {
  const start = i;
  while (i < source.length) {
    if (source[i] === '"' || source[i] === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (source.startsWith("]]", i)) {
      const raw = source.slice(start, i);
      const lead = raw.length - raw.trimStart().length;
      return { expr: raw.trim(), exprAt: start + lead, end: i + 2 };
    }
    i++;
  }
  return null;
}

function closeBare(source: string, at: number, word: number): number {
  const i = skipHspace(source, at + word);
  return source.startsWith("]]", i) ? i + 2 : -1;
}

export function endKeywordEnd(source: string, at: number): number {
  const i = skipHspace(source, at + 5);
  return source.startsWith("]]", i) ? i + 2 : at;
}

/** Names bound by loops whose bodies contain `offset`. Inner names are included. */
export function bindingsAt(source: string, offset: number): Set<string> {
  const names = new Set<string>();
  scan(source, 0, source.length, offset, names);
  return names;
}

function scan(source: string, from: number, to: number, offset: number, names: Set<string>) {
  let i = from;
  while (i < to) {
    if (source[i] === "#") {
      while (i < to && source[i] !== "\n") i++;
      continue;
    }
    if (source[i] === '"' || source[i] === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (source[i] === "|") {
      const block = blockStringEnd(source, i);
      if (block > i) {
        i = block;
        continue;
      }
    }
    if (isForKeyword(source, i)) {
      const loop = readLoop(source, i);
      if (loop) {
        if (offset >= loop.bodyStart && offset < loop.bodyEnd) {
          names.add(loop.item);
          if (loop.index) names.add(loop.index);
        }
        scan(source, loop.bodyStart, loop.bodyEnd, offset, names);
        i = loop.end;
        continue;
      }
    }
    i++;
  }
}

function walkContainers(
  source: string,
  from: number,
  to: number,
  containerStart: number,
  containerEnd: number,
  out: ArrayVar[],
) {
  let i = from;
  while (i < to) {
    if (source[i] === "#") {
      while (i < to && source[i] !== "\n") i++;
      continue;
    }
    if (source[i] === '"' || source[i] === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (source[i] === "{") {
      const end = matchBrace(source, i);
      walkContainers(source, i + 1, Math.min(end - 1, to), i, end, out);
      i = end;
      continue;
    }
    if (isVarsKey(source, i)) {
      let j = skipHspace(source, i + 4);
      if (source[j] === ":") j = skipHspace(source, j + 1);
      if (source[j] === "{") {
        readVarsArrays(source, j, containerStart, containerEnd, out);
        i = matchBrace(source, j);
        continue;
      }
    }
    i++;
  }
}

function readVarsArrays(source: string, open: number, containerStart: number, containerEnd: number, out: ArrayVar[]) {
  const end = matchBrace(source, open);
  let i = open + 1;
  while (i < end - 1) {
    i = skipNoise(source, i);
    if (i >= end - 1) break;
    if (source[i] === '"' || source[i] === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (source[i] === "{") {
      i = matchBrace(source, i);
      continue;
    }
    const key = readIdent(source, i);
    if (!key) {
      i++;
      continue;
    }
    if (key.name === "templates") {
      i = key.end;
      i = skipHspace(source, i);
      if (source[i] === ":") i = skipHspace(source, i + 1);
      if (source[i] === "{") i = matchBrace(source, i);
      continue;
    }
    i = skipHspace(source, key.end);
    if (source[i] === ":") i = skipHspace(source, i + 1);
    if (source[i] === "[") {
      const list = parseList(source, i);
      if (list) {
        out.push({
          name: key.name,
          items: list.map ? null : list.items,
          start: containerStart,
          end: containerEnd,
        });
        i = list.end;
        continue;
      }
    }
    if (source[i] === "{") {
      readVarsArrays(source, i, containerStart, containerEnd, out);
      i = matchBrace(source, i);
      continue;
    }
    i++;
  }
}

function parseList(source: string, open: number): { items: string[]; map: boolean; end: number } | null {
  if (source[open] !== "[") return null;
  let i = open + 1;
  let current = "";
  const items: string[] = [];
  let map = false;
  const push = () => {
    const text = current.trim();
    current = "";
    if (!text) return;
    if (text.startsWith("{")) map = true;
    items.push(text);
  };
  while (i < source.length) {
    const c = source[i];
    if (c === "#") {
      push();
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const end = endQuote(source, i);
      current += source.slice(i, end);
      i = end;
      continue;
    }
    if (c === "[") {
      const nested = matchPair(source, i, "[", "]");
      current += source.slice(i, nested);
      i = nested;
      continue;
    }
    if (c === "{") {
      const nested = matchPair(source, i, "{", "}");
      current += source.slice(i, nested);
      i = nested;
      continue;
    }
    if (c === "]" ) {
      push();
      return { items, map, end: i + 1 };
    }
    if (c === ";" || c === "\n") {
      push();
      i++;
      continue;
    }
    current += c;
    i++;
  }
  return null;
}

function findEnd(source: string, from: number): { body: number; end: number } | null {
  let depth = 1;
  let i = from;
  while (i < source.length) {
    if (source[i] === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (source[i] === '"' || source[i] === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (source[i] === "|") {
      const block = blockStringEnd(source, i);
      if (block > i) {
        i = block;
        continue;
      }
    }
    if (isIfKeyword(source, i) || isForKeyword(source, i)) {
      depth++;
      i += isIfKeyword(source, i) ? 4 : 5;
      continue;
    }
    if (isEndKeyword(source, i)) {
      depth--;
      const end = endKeywordEnd(source, i);
      if (depth === 0) return { body: i, end };
      i = end;
      continue;
    }
    i++;
  }
  return null;
}

function isVarsKey(source: string, i: number): boolean {
  if (!source.startsWith("vars", i) || identChar(source[i + 4] ?? "")) return false;
  const prev = source[i - 1] ?? "";
  return !identChar(prev) && prev !== ".";
}

function isKeyword(source: string, i: number, word: string): boolean {
  return source.startsWith(word, i) && !identChar(source[i + word.length] ?? "");
}

function readIdent(source: string, i: number): { name: string; end: number } | null {
  const m = IDENT.exec(source.slice(i));
  if (!m) return null;
  return { name: m[0], end: i + m[0].length };
}

function identChar(c: string): boolean {
  return /[A-Za-z0-9_-]/.test(c);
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
    if (source[i] === "\n" || source[i] === ";") {
      i++;
      continue;
    }
    return i;
  }
}

function endQuote(source: string, i: number): number {
  const q = source[i];
  i++;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] === q) return i + 1;
    if (source[i] === "\n") return i;
    i++;
  }
  return i;
}

function matchBrace(source: string, open: number): number {
  return matchPair(source, open, "{", "}");
}

function matchPair(source: string, open: number, left: string, right: string): number {
  let depth = 0;
  let i = open;
  while (i < source.length) {
    if (source[i] === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (source[i] === '"' || source[i] === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (source[i] === left) depth++;
    else if (source[i] === right) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return source.length;
}
