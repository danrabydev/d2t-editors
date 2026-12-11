/**
 * One classification of d2t source: comments, quotes, block strings, and holes.
 * Line numbers come from a precomputed index, so offset to line is O(log n).
 * The expander still walks holes itself. This module only marks ranges.
 */

import { followsBlockFence, inlineBlockCloser } from "./block-closer.ts";

export type TokenKind = "comment" | "blockComment" | "string" | "blockString" | "hole" | "text";

export interface Token {
  kind: TokenKind;
  start: number;
  end: number;
  /** Block-string language tag, such as `md` or `calc`. Empty when the fence has none. */
  tag?: string;
  /** `control` is `[[if]]`, `[[for]]`, `[[elsif]]`, `[[else]]`, or `[[end]]`. `call` is a template call. */
  hole?: "control" | "call";
}

export class LineIndex {
  private readonly starts: number[];

  constructor(source: string) {
    const starts = [0];
    for (let i = 0; i < source.length; i++) {
      if (source.charCodeAt(i) === 10) starts.push(i + 1);
    }
    this.starts = starts;
  }

  locate(offset: number): { line: number; column: number } {
    const at = Math.max(0, offset);
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.starts[mid] ?? 0) <= at) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: at - (this.starts[lo] ?? 0) + 1 };
  }
}

let cachedSource: string | undefined;
let cachedIndex: LineIndex | undefined;

/** Line and column for `offset`. The index is reused when `source` is the same string. */
export function locateOffset(source: string, offset: number): { line: number; column: number } {
  if (cachedSource !== source || !cachedIndex) {
    cachedSource = source;
    cachedIndex = new LineIndex(source);
  }
  const at = Math.max(0, Math.min(offset, source.length));
  return cachedIndex.locate(at);
}

export function lex(source: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let textAt = 0;
  const flush = (end: number) => {
    if (end > textAt) out.push({ kind: "text", start: textAt, end });
  };
  while (i < source.length) {
    if (source[i] === "\\" && source.startsWith("[[", i + 1)) {
      i += 3;
      continue;
    }
    const found = rangeAt(source, i);
    if (!found) {
      i++;
      continue;
    }
    flush(i);
    out.push(found);
    i = found.end;
    textAt = i;
  }
  flush(source.length);
  return out;
}

function rangeAt(source: string, i: number): Token | null {
  if (source.startsWith('"""', i)) {
    const close = source.indexOf('"""', i + 3);
    return { kind: "blockComment", start: i, end: close < 0 ? source.length : close + 3 };
  }
  if (source[i] === '"' || source[i] === "'") {
    return { kind: "string", start: i, end: stringEnd(source, i) };
  }
  if (source[i] === "#") {
    let j = i + 1;
    while (j < source.length && source[j] !== "\n") j++;
    return { kind: "comment", start: i, end: j };
  }
  const block = blockStringSpan(source, i);
  if (block) return { kind: "blockString", start: i, end: block.end, tag: block.tag };
  const control = controlHeaderEnd(source, i);
  if (control > i) return { kind: "hole", start: i, end: control, hole: "control" };
  const call = callSpan(source, i);
  if (call > i) return { kind: "hole", start: i, end: call, hole: "call" };
  return null;
}

/** End of a quote that starts at `i`, or the newline that stops it. */
export function stringEnd(source: string, i: number): number {
  const q = source[i];
  let j = i + 1;
  while (j < source.length) {
    if (source[j] === "\\") {
      j += 2;
      continue;
    }
    if (source[j] === q) return j + 1;
    if (source[j] === "\n") return j;
    j++;
  }
  return j;
}

/**
 * End of the block string at `i`, including a quote fence (`|' ... '|`).
 * Null when `i` is not a block string. An unclosed block runs to the end of the source.
 */
export function blockStringSpan(source: string, i: number): { end: number; tag: string } | null {
  if (source[i] !== "|") return null;
  let j = i + 1;
  let fences = "";
  while (source[j] === "|" || source[j] === "`") {
    fences += source[j];
    j++;
  }
  if (source[j] === "'" || source[j] === '"') {
    fences = source[j] + fences;
    j++;
  }
  let k = j;
  while (/[A-Za-z0-9_+-]/.test(source[k] ?? "")) k++;
  const nxt = source[k] ?? "";
  if (nxt && nxt !== " " && nxt !== "\t" && nxt !== "\n" && nxt !== "\r") return null;
  let p = k;
  while (source[p] === " " || source[p] === "\t") p++;
  const closer = `${fences}|`;
  const tag = source.slice(j, k);
  const broke = source[p] === "\n" || source[p] === "\r";
  if (!broke) {
    const at = inlineBlockCloser(source, p, closer);
    if (at >= 0) return { end: at + closer.length, tag };
    if (tag === "calc") {
      let end = p;
      while (end < source.length && source[end] !== "\n" && source[end] !== "\r") end++;
      return { end, tag };
    }
  } else {
    if (source[p] === "\r") p++;
    if (source[p] === "\n") p++;
  }
  while (p < source.length) {
    let q = p;
    while (source[q] === " " || source[q] === "\t") q++;
    if (source.startsWith(closer, q)) {
      let r = q + closer.length;
      while (source[r] === " " || source[r] === "\t") r++;
      if (followsBlockFence(source[r] ?? "")) return { end: q + closer.length, tag };
    }
    if (!broke) {
      let end = p;
      while (end < source.length && source[end] !== "\n" && source[end] !== "\r") end++;
      let tail = end;
      while (tail > p && (source[tail - 1] === " " || source[tail - 1] === "\t")) tail--;
      if (tail - p >= closer.length && source.slice(tail - closer.length, tail) === closer) {
        const before = tail - closer.length;
        if (before === p || source[before - 1] === " " || source[before - 1] === "\t") return { end: tail, tag };
      }
    }
    while (p < source.length && source[p] !== "\n") p++;
    if (source[p] === "\n") p++;
  }
  return { end: source.length, tag };
}

const CONTROL = ["elsif", "else", "for", "end", "if"] as const;

function identChar(c: string): boolean {
  return /[A-Za-z0-9_-]/.test(c);
}

/** End of a `[[if]]`, `[[for]]`, `[[elsif]]`, `[[else]]`, or `[[end]]` header. `i` when it is not one. */
export function controlHeaderEnd(source: string, i: number): number {
  if (!source.startsWith("[[", i)) return i;
  const rest = source.slice(i + 2);
  let word = "";
  for (const name of CONTROL) {
    if (rest.startsWith(name) && !identChar(rest[name.length] ?? "")) {
      word = name;
      break;
    }
  }
  if (!word) return i;
  let j = i + 2 + word.length;
  if (word === "else" || word === "end") {
    while (source[j] === " " || source[j] === "\t") j++;
    return source.startsWith("]]", j) ? j + 2 : i;
  }
  while (j < source.length) {
    if (source[j] === '"' || source[j] === "'") {
      j = stringEnd(source, j);
      continue;
    }
    const block = blockStringSpan(source, j);
    if (block && block.end > j) {
      j = block.end;
      continue;
    }
    if (source.startsWith("]]", j)) return j + 2;
    j++;
  }
  return i;
}

/** End of a template call at `i`, or `i` when the brackets are not a call. */
export function callSpan(source: string, at: number): number {
  if (!source.startsWith("[[", at)) return at;
  let i = hspace(source, at + 2);
  const id = nameAt(source, i);
  if (!id) return at;
  if (source[id.end] === ".") {
    const indexed = /^[1-9][0-9]*$/.test(source.slice(id.at, id.end));
    const path = indexed ? pathEnd(source, id.end + 1) : pathEnd(source, id.at);
    if (path === (indexed ? id.end + 1 : id.at)) return at;
    i = hspace(source, path);
    return source.startsWith("]]", i) ? i + 2 : at;
  }
  i = hspace(source, id.end);
  if (source.startsWith("]]", i)) return i + 2;
  if (source[i] !== ",") return at;
  while (source[i] === ",") {
    i = hspace(source, i + 1);
    const arg = argEnd(source, i);
    if (arg < 0) return at;
    i = hspace(source, arg);
  }
  return source.startsWith("]]", i) ? i + 2 : at;
}

function hspace(source: string, i: number): number {
  while (source[i] === " " || source[i] === "\t") i++;
  return i;
}

function nameAt(source: string, i: number): { at: number; end: number } | null {
  const m = /^(?:[A-Za-z_][A-Za-z0-9_-]*|[0-9]+)/.exec(source.slice(i));
  if (!m) return null;
  return { at: i, end: i + m[0].length };
}

function pathEnd(source: string, at: number): number {
  const m = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.(?:[A-Za-z_][A-Za-z0-9_-]*|0|[1-9][0-9]{0,5}))*/.exec(source.slice(at));
  return m ? at + m[0].length : at;
}

function argEnd(source: string, i: number): number {
  let valueAt = i;
  const numbered = /^[1-9][0-9]*:/.exec(source.slice(i));
  const word = numbered ? null : /^[A-Za-z_][A-Za-z0-9_-]*:/.exec(source.slice(i));
  if (numbered) valueAt = hspace(source, i + numbered[0].length);
  else if (word) valueAt = hspace(source, i + word[0].length);
  if (valueAt !== i && (source[valueAt] === "," || source.startsWith("]]", valueAt) || source[valueAt] === "\n" || !source[valueAt])) {
    return -1;
  }
  if (source[valueAt] === '"' || source[valueAt] === "'") {
    const end = stringEnd(source, valueAt);
    if (end <= valueAt + 1 || source[end - 1] !== source[valueAt]) return -1;
    return end;
  }
  const block = blockStringSpan(source, valueAt);
  if (block && block.end > valueAt) return block.end;
  const start = valueAt;
  let j = valueAt;
  let depth = 0;
  while (j < source.length) {
    if (source[j] === "\\" && source.startsWith("[[", j + 1)) {
      j += 3;
      continue;
    }
    if (source.startsWith("[[", j)) {
      depth++;
      j += 2;
      continue;
    }
    if (source.startsWith("]]", j)) {
      if (depth === 0) break;
      depth--;
      j += 2;
      continue;
    }
    if ((source[j] === "," && depth === 0) || source[j] === "\n") break;
    if (source[j] === '"' || source[j] === "'") {
      j = stringEnd(source, j);
      continue;
    }
    j++;
  }
  let trimmed = j;
  while (trimmed > start && (source[trimmed - 1] === " " || source[trimmed - 1] === "\t")) trimmed--;
  if (trimmed <= start) return -1;
  return j;
}
