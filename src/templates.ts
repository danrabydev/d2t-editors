import type { Diagnostic } from "./compiler.ts";

const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*/;
const MAX_DEPTH = 32;

export interface Piece {
  text: string;
  /** Source offset of each character. -1 is synthetic (indent added at the use site). */
  origin: number[];
}

export interface Expansion {
  text: string;
  diagnostics: Diagnostic[];
  mapOffset: (offset: number) => number;
}

interface Template {
  name: string;
  text: string;
  origin: number[];
  at: number;
  file?: string;
  nameAt?: number;
}

/** A template brought in by `...@file.d2t`. `at` is only used when the body must be blamed on this buffer. */
export interface ForeignTemplate {
  name: string;
  text: string;
  file: string;
  /** Offset of the template name in `file`. */
  nameAt: number;
}

interface Arg {
  text: string;
  at: number;
}

interface Call {
  name: string;
  nameAt: number;
  args: Arg[] | null;
  end: number;
}

interface Cut {
  start: number;
  end: number;
}

/** Pull `vars.templates` out of the source and replace `[[name]]` with the template body. `[[name, arg, arg]]` passes positional arguments, referenced in the body as `[[1]]`, `[[2]]`, ... */
export function expandTemplates(source: string, foreign: ForeignTemplate[] = []): Expansion {
  const diagnostics: Diagnostic[] = [];
  const found = collect(source, diagnostics);
  for (const extra of foreign) {
    if (found.templates.has(extra.name)) continue;
    found.templates.set(extra.name, {
      name: extra.name,
      text: extra.text,
      origin: extra.text.split("").map(() => -1),
      at: -1,
      file: extra.file,
      nameAt: extra.nameAt,
    });
  }
  if (found.templates.size === 0 && !source.includes("[[")) {
    return { text: source, diagnostics, mapOffset: (offset) => offset };
  }
  const cuts = mergeCuts(found.cuts);
  const segs: { exp: number; orig: number; len: number; point: boolean }[] = [];
  let text = "";
  const push = (chunk: string, orig: number, point = false) => {
    if (!chunk) return;
    segs.push({ exp: text.length, orig, len: chunk.length, point });
    text += chunk;
  };
  const trimEmitted = (n: number) => {
    for (let k = 0; k < n && text.length; k++) {
      text = text.slice(0, -1);
      const seg = segs[segs.length - 1];
      if (!seg) break;
      if (seg.len > 1) seg.len -= 1;
      else segs.pop();
    }
  };
  const pushPiece = (piece: Piece, pointAt: number) => {
    let i = 0;
    while (i < piece.text.length) {
      const o = piece.origin[i] ?? -1;
      let j = i + 1;
      if (o < 0) {
        while (j < piece.text.length && (piece.origin[j] ?? -1) < 0) j++;
        push(piece.text.slice(i, j), pointAt, true);
      } else {
        while (j < piece.text.length && piece.origin[j] === o + (j - i)) j++;
        push(piece.text.slice(i, j), o, false);
      }
      i = j;
    }
  };

  let i = 0;
  let cutAt = 0;
  while (i < source.length) {
    while (cutAt < cuts.length && cuts[cutAt].end <= i) cutAt++;
    if (cutAt < cuts.length && i >= cuts[cutAt].start && i < cuts[cutAt].end) {
      i = cuts[cutAt].end;
      continue;
    }
    if (source[i] === "#") {
      const start = i;
      while (i < source.length && source[i] !== "\n") i++;
      push(source.slice(start, i), start);
      continue;
    }
    if (source[i] === '"' || source[i] === "'") {
      const quoted = expandQuoted(source, i, (n) => n, (call) =>
        applyCall(call, (n) => n, [], source, found.templates, diagnostics, [], 0),
      );
      pushPiece(quoted.piece, i);
      i = quoted.end;
      continue;
    }
    const block = endBlockString(source, i);
    if (block > i) {
      if (blockTag(source, i) === "calc") {
        const piece = expandCalcBlock(source, i, block, (n) => n, (call) =>
          applyCall(call, (n) => n, [], source, found.templates, diagnostics, [], 0),
        );
        pushPiece(piece, i);
      } else push(source.slice(i, block), i);
      i = block;
      continue;
    }
    if (source.startsWith("[[", i)) {
      const call = readCall(source, i);
      if (call) {
        const piece = applyCall(call, (n) => n, [], source, found.templates, diagnostics, [], 0);
        const wrapped = valueBlock(source, i, call.end, piece);
        if (wrapped) {
          trimEmitted(wrapped.gap);
          pushPiece(wrapped.piece, i);
        } else pushPiece(reindent(piece, indentAt(source, i)), i);
        i = call.end;
        continue;
      }
    }
    push(source[i], i);
    i++;
  }

  return {
    text,
    diagnostics,
    mapOffset(offset: number) {
      if (!segs.length) return 0;
      let lo = 0;
      let hi = segs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (segs[mid].exp <= offset) lo = mid;
        else hi = mid - 1;
      }
      const seg = segs[lo];
      if (offset < seg.exp) return seg.orig;
      if (seg.point) return seg.orig;
      const delta = offset - seg.exp;
      if (delta >= seg.len) return seg.orig + seg.len;
      return seg.orig + delta;
    },
  };
}

function render(
  source: string,
  name: string,
  templates: Map<string, Template>,
  diagnostics: Diagnostic[],
  stack: string[],
  depth: number,
  at: number,
  params: Piece[],
): Piece {
  const tpl = templates.get(name);
  if (!tpl) {
    diagnostics.push(errorAt(source, at, Math.max(1, name.length), `Unknown template "${name}"`));
    return { text: "", origin: [] };
  }
  if (depth > MAX_DEPTH || stack.slice(0, -1).includes(name)) {
    diagnostics.push(errorAt(source, at, name.length, `Template cycle: ${stack.join(" -> ")}`));
    return { text: "", origin: [] };
  }
  const body = tpl.text;
  const map = (index: number) => tpl.origin[index] ?? tpl.at;
  const out: string[] = [];
  const origin: number[] = [];
  const pushPiece = (piece: Piece, fallback: number) => {
    for (let c = 0; c < piece.text.length; c++) {
      out.push(piece.text[c]);
      origin.push(piece.origin[c] < 0 ? fallback : piece.origin[c]);
    }
  };
  let i = 0;
  while (i < body.length) {
    if (body[i] === "#") {
      while (i < body.length && body[i] !== "\n") {
        out.push(body[i]);
        origin.push(map(i));
        i++;
      }
      continue;
    }
    if (body[i] === '"' || body[i] === "'") {
      const quoted = expandQuoted(body, i, map, (call) =>
        applyCall(call, map, params, source, templates, diagnostics, stack, depth),
      );
      pushPiece(quoted.piece, map(i));
      i = quoted.end;
      continue;
    }
    const block = endBlockString(body, i);
    if (block > i) {
      if (blockTag(body, i) === "calc") {
        const piece = expandCalcBlock(body, i, block, map, (call) =>
          applyCall(call, map, params, source, templates, diagnostics, stack, depth),
        );
        pushPiece(piece, map(i));
      } else {
        while (i < block) {
          out.push(body[i]);
          origin.push(map(i));
          i++;
        }
        continue;
      }
      i = block;
      continue;
    }
    if (body.startsWith("[[", i)) {
      const call = readCall(body, i);
      if (call) {
        const phAt = map(i);
        const piece = applyCall(call, map, params, source, templates, diagnostics, stack, depth);
        const wrapped = valueBlock(body, i, call.end, piece);
        if (wrapped) {
          for (let k = 0; k < wrapped.gap && out.length; k++) {
            out.pop();
            origin.pop();
          }
          pushPiece(wrapped.piece, phAt);
        } else pushPiece(piece, phAt);
        i = call.end;
        continue;
      }
    }
    out.push(body[i]);
    origin.push(map(i));
    i++;
  }
  return { text: out.join(""), origin };
}

function applyCall(
  call: Call,
  map: (index: number) => number,
  params: Piece[],
  source: string,
  templates: Map<string, Template>,
  diagnostics: Diagnostic[],
  stack: string[],
  depth: number,
): Piece {
  const at = map(call.nameAt);
  if (/^[1-9][0-9]*$/.test(call.name) && call.args === null) {
    const n = Number(call.name);
    const param = params[n - 1];
    if (!param) {
      diagnostics.push(errorAt(source, at < 0 ? 0 : at, call.name.length, `Missing parameter [[${call.name}]]`));
      return { text: "", origin: [] };
    }
    return param;
  }
  const args = (call.args ?? []).map((arg) => materialize(arg, map, params, source, templates, diagnostics, stack, depth));
  return render(source, call.name, templates, diagnostics, [...stack, call.name], depth + 1, at < 0 ? 0 : at, args);
}

function materialize(
  arg: Arg,
  map: (index: number) => number,
  params: Piece[],
  source: string,
  templates: Map<string, Template>,
  diagnostics: Diagnostic[],
  stack: string[],
  depth: number,
): Piece {
  const call = readCall(arg.text, 0);
  if (call && call.end === arg.text.length) {
    return applyCall(call, (index) => map(arg.at + index), params, source, templates, diagnostics, stack, depth);
  }
  const origin: number[] = [];
  for (let k = 0; k < arg.text.length; k++) origin.push(map(arg.at + k));
  return { text: arg.text, origin };
}

/** The language tag of a block string, such as `calc` in `|calc ...|`. Empty when there is none. */
function blockTag(source: string, i: number): string {
  if (source[i] !== "|") return "";
  let j = i + 1;
  while (source[j] === "|" || source[j] === "`") j++;
  const start = j;
  while (/[A-Za-z0-9_+-]/.test(source[j] ?? "")) j++;
  return source.slice(start, j);
}

/**
 * `|calc|` is evaluated after templates expand. Fill `[[1]]` and other calls in
 * the expression first. Other block strings stay literal.
 */
function expandCalcBlock(
  text: string,
  start: number,
  end: number,
  map: (index: number) => number,
  expand: (call: Call) => Piece,
): Piece {
  const chars: string[] = [];
  const origin: number[] = [];
  const pushPiece = (piece: Piece, fallback: number) => {
    for (let c = 0; c < piece.text.length; c++) {
      chars.push(piece.text[c]);
      origin.push(piece.origin[c] < 0 ? fallback : piece.origin[c]);
    }
  };
  let i = start;
  while (i < end) {
    if ((text[i] === '"' || text[i] === "'") && endQuote(text, i) <= end) {
      const quoted = expandQuoted(text, i, map, expand);
      pushPiece(quoted.piece, map(i));
      i = quoted.end;
      continue;
    }
    if (text.startsWith("[[", i)) {
      const call = readCall(text, i);
      if (call && call.end <= end) {
        pushPiece(expand(call), map(i));
        i = call.end;
        continue;
      }
    }
    chars.push(text[i] ?? "");
    origin.push(map(i));
    i++;
  }
  return { text: chars.join(""), origin };
}

function expandQuoted(
  text: string,
  at: number,
  map: (index: number) => number,
  expand: (call: Call) => Piece,
): { piece: Piece; end: number } {
  const quote = text[at] ?? '"';
  const chars = [quote];
  const origin = [map(at)];
  let i = at + 1;
  while (i < text.length && text[i] !== quote && text[i] !== "\n") {
    if (text[i] === "\\") {
      chars.push(text[i], text[i + 1] ?? "");
      origin.push(map(i), map(i + 1));
      i += 2;
      continue;
    }
    if (text.startsWith("[[", i)) {
      const call = readCall(text, i);
      if (call) {
        let piece = expand(call);
        if (/^[1-9][0-9]*$/.test(call.name) && call.args === null) {
          const value = piece.text;
          if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
            piece = { text: value.slice(1, -1), origin: piece.origin.slice(1, -1) };
          }
        }
        for (let c = 0; c < piece.text.length; c++) {
          chars.push(piece.text[c]);
          origin.push(piece.origin[c] ?? -1);
        }
        i = call.end;
        continue;
      }
    }
    chars.push(text[i]);
    origin.push(map(i));
    i++;
  }
  if (text[i] === quote) {
    chars.push(quote);
    origin.push(map(i));
    i++;
  }
  return { piece: { text: chars.join(""), origin }, end: i };
}

function readCall(source: string, at: number): Call | null {
  if (!source.startsWith("[[", at)) return null;
  let i = skipHspace(source, at + 2);
  const id = readName(source, i);
  if (!id) return null;
  i = skipHspace(source, id.end);
  if (source.startsWith("]]", i)) return { name: id.name, nameAt: id.at, args: null, end: i + 2 };
  if (source[i] !== ",") return null;
  const args: Arg[] = [];
  while (source[i] === ",") {
    i = skipHspace(source, i + 1);
    const arg = readArg(source, i);
    if (!arg) return null;
    args.push({ text: arg.text, at: arg.at });
    i = skipHspace(source, arg.end);
  }
  if (!source.startsWith("]]", i)) return null;
  return { name: id.name, nameAt: id.at, args, end: i + 2 };
}

function readName(source: string, i: number): { name: string; at: number; end: number } | null {
  const m = /^(?:[A-Za-z_][A-Za-z0-9_-]*|[0-9]+)/.exec(source.slice(i));
  if (!m) return null;
  return { name: m[0], at: i, end: i + m[0].length };
}

function readArg(source: string, i: number): { text: string; at: number; end: number } | null {
  if (source[i] === '"' || source[i] === "'") {
    const end = endQuote(source, i);
    if (end <= i + 1 || source[end - 1] !== source[i]) return null;
    return { text: source.slice(i, end), at: i, end };
  }
  const start = i;
  let depth = 0;
  while (i < source.length) {
    if (source.startsWith("[[", i)) {
      depth++;
      i += 2;
      continue;
    }
    if (source.startsWith("]]", i)) {
      if (depth === 0) break;
      depth--;
      i += 2;
      continue;
    }
    if ((source[i] === "," && depth === 0) || source[i] === "\n") break;
    if (source[i] === '"' || source[i] === "'") {
      i = endQuote(source, i);
      continue;
    }
    i++;
  }
  let end = i;
  while (end > start && (source[end - 1] === " " || source[end - 1] === "\t")) end--;
  if (end <= start) return null;
  return { text: source.slice(start, end), at: start, end: i };
}

function reindent(piece: Piece, indent: string): Piece {
  if (!indent || !piece.text.includes("\n")) return piece;
  const lines = piece.text.split("\n");
  const lineOrigins: number[][] = [];
  let at = 0;
  for (const line of lines) {
    const origins: number[] = [];
    for (let c = 0; c < line.length; c++) origins.push(piece.origin[at + c] ?? -1);
    lineOrigins.push(origins);
    at += line.length + 1;
  }
  const parts: string[] = [];
  const origin: number[] = [];
  for (let li = 0; li < lines.length; li++) {
    if (li > 0) {
      parts.push(`\n${indent}`);
      origin.push(-1);
      for (let c = 0; c < indent.length; c++) origin.push(-1);
    }
    parts.push(lines[li]);
    origin.push(...lineOrigins[li]);
  }
  return { text: parts.join(""), origin };
}

/**
 * A multi-line template used as a value (`key: [[name]]`) is a nested map.
 * Splicing it onto the colon line makes d2 read `[[` / `]]` as an illegal field
 * once a `#` or a line break splits the brackets.
 */
function valueBlock(source: string, at: number, end: number, piece: Piece): { gap: number; piece: Piece } | null {
  if (!piece.text.includes("\n")) return null;
  const trimmed = piece.text.trimStart();
  if (trimmed.startsWith("|") || !/^[^\n]*:/m.test(piece.text)) return null;
  let gap = 0;
  let j = at - 1;
  while (j >= 0 && (source[j] === " " || source[j] === "\t" || source[j] === "\n" || source[j] === "\r")) {
    gap++;
    j--;
  }
  if (source[j] !== ":") return null;
  let k = end;
  while (k < source.length && (source[k] === " " || source[k] === "\t")) k++;
  const after = source[k] ?? "";
  if (after !== "" && after !== "\n" && after !== "\r" && after !== ";" && after !== "}" && after !== "#") return null;
  const indent = lineIndent(source, j);
  const inner = indentEveryLine(piece, `${indent}  `);
  const open = " {\n";
  const close = `\n${indent}}`;
  return {
    gap,
    piece: {
      text: open + inner.text + close,
      origin: [...Array(open.length).fill(-1), ...inner.origin, ...Array(close.length).fill(-1)],
    },
  };
}

function lineIndent(source: string, index: number): string {
  let line = index;
  while (line > 0 && source[line - 1] !== "\n") line--;
  let indent = "";
  for (let i = line; i < index && (source[i] === " " || source[i] === "\t"); i++) indent += source[i];
  return indent;
}

function indentEveryLine(piece: Piece, indent: string): Piece {
  const lines = piece.text.split("\n");
  const rows: number[][] = [];
  let at = 0;
  for (const line of lines) {
    const row: number[] = [];
    for (let c = 0; c < line.length; c++) row.push(piece.origin[at + c] ?? -1);
    rows.push(row);
    at += line.length + 1;
  }
  const parts: string[] = [];
  const origin: number[] = [];
  for (let li = 0; li < lines.length; li++) {
    if (li > 0) {
      parts.push("\n");
      origin.push(-1);
    }
    if (!lines[li]) continue;
    parts.push(indent + lines[li]);
    for (let c = 0; c < indent.length; c++) origin.push(-1);
    origin.push(...rows[li]);
  }
  return { text: parts.join(""), origin };
}

function indentAt(source: string, index: number): string {
  let line = index;
  while (line > 0 && source[line - 1] !== "\n") line--;
  let col = 0;
  for (let i = line; i < index; i++) col += source[i] === "\t" ? 2 : 1;
  return " ".repeat(col);
}

function collect(source: string, diagnostics: Diagnostic[]): { templates: Map<string, Template>; cuts: Cut[] } {
  const templates = new Map<string, Template>();
  const cuts: Cut[] = [];
  let i = 0;
  while (i < source.length) {
    const start = statementStart(source, i);
    if (start < 0) break;
    i = start;
    if (!isIdentAt(source, i, "vars")) {
      i++;
      continue;
    }
    const keyAt = i;
    i += 4;
    i = skipHspace(source, i);
    if (source[i] === ":") {
      i++;
      i = skipHspace(source, i);
    }
    if (source[i] !== "{") continue;
    const blockEnd = walkVars(source, i, templates, cuts, diagnostics);
    if (inside(source, i + 1, blockEnd - 1, cuts).trim() === "") {
      let end = blockEnd;
      if (source[end] === "\n") end++;
      cuts.push({ start: keyAt, end });
    }
    i = blockEnd;
  }
  return { templates, cuts };
}

function statementStart(source: string, from: number): number {
  let depth = 0;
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
    const block = endBlockString(source, i);
    if (block > i) {
      i = block;
      continue;
    }
    if (source[i] === "{") {
      depth++;
      i++;
      continue;
    }
    if (source[i] === "}") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0 && isIdentAt(source, i, "vars")) return i;
    i++;
  }
  return -1;
}

function walkVars(
  source: string,
  open: number,
  templates: Map<string, Template>,
  cuts: Cut[],
  diagnostics: Diagnostic[],
): number {
  let i = open + 1;
  const end = matchBrace(source, open);
  while (i < end - 1) {
    i = skipNoise(source, i);
    if (i >= end - 1 || source[i] === "}") break;
    const key = readIdentAt(source, i);
    if (!key) {
      i++;
      continue;
    }
    const keyAt = i;
    i = key.end;
    i = skipHspace(source, i);
    if (source[i] === ":") {
      i++;
      i = skipGap(source, i);
    }
    if (source[i] !== "{") continue;
    if (key.name !== "templates") {
      i = matchBrace(source, i);
      continue;
    }
    const templatesEnd = matchBrace(source, i);
    readTemplates(source, i, templatesEnd, templates, diagnostics);
    let cutStart = keyAt;
    let line = keyAt;
    while (line > 0 && source[line - 1] !== "\n") line--;
    if (source.slice(line, keyAt).trim() === "") cutStart = line;
    let cutEnd = templatesEnd;
    if (source[cutEnd] === "\n") cutEnd++;
    cuts.push({ start: cutStart, end: cutEnd });
    i = templatesEnd;
  }
  return end;
}

function readTemplates(
  source: string,
  open: number,
  end: number,
  templates: Map<string, Template>,
  diagnostics: Diagnostic[],
) {
  let i = open + 1;
  while (i < end - 1) {
    i = skipNoise(source, i);
    if (i >= end - 1 || source[i] === "}") break;
    const key = readIdentAt(source, i);
    if (!key) {
      i++;
      continue;
    }
    const nameAt = i;
    i = key.end;
    i = skipHspace(source, i);
    if (source[i] === ":") {
      i++;
      i = skipGap(source, i);
    }
    if (source[i] !== "{") continue;
    const bodyEnd = matchBrace(source, i);
    if (templates.has(key.name)) {
      diagnostics.push(errorAt(source, nameAt, key.name.length, `Duplicate template "${key.name}"`));
    } else {
      const body = takeBody(source, i + 1, bodyEnd - 1);
      templates.set(key.name, { name: key.name, text: body.text, origin: body.origin, at: nameAt });
    }
    i = bodyEnd;
  }
}

function takeBody(source: string, start: number, end: number): Piece {
  let rawStart = start;
  let rawEnd = end;
  if (source[rawStart] === "\n") rawStart++;
  while (rawEnd > rawStart && (source[rawEnd - 1] === " " || source[rawEnd - 1] === "\t" || source[rawEnd - 1] === "\n")) rawEnd--;
  const lines: { text: string; at: number }[] = [];
  let i = rawStart;
  while (i <= rawEnd) {
    const at = i;
    while (i < rawEnd && source[i] !== "\n") i++;
    lines.push({ text: source.slice(at, i), at });
    if (source[i] === "\n") i++;
    else break;
  }
  let min = Infinity;
  for (const line of lines) {
    if (!line.text.trim()) continue;
    let n = 0;
    while (n < line.text.length && (line.text[n] === " " || line.text[n] === "\t")) n++;
    if (n < min) min = n;
  }
  if (!Number.isFinite(min)) min = 0;
  const text: string[] = [];
  const origin: number[] = [];
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const cut = line.text.trim() ? min : Math.min(min, line.text.length);
    const use = line.text.slice(cut);
    for (let c = 0; c < use.length; c++) {
      text.push(use[c]);
      origin.push(line.at + cut + c);
    }
    if (li < lines.length - 1) {
      text.push("\n");
      origin.push(line.at + line.text.length);
    }
  }
  return { text: text.join(""), origin };
}

function matchBrace(source: string, open: number): number {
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
    const block = endBlockString(source, i);
    if (block > i) {
      i = block;
      continue;
    }
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return source.length;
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

function skipGap(source: string, i: number): number {
  const save = i;
  i = skipHspace(source, i);
  if (source[i] === "\n") {
    const next = skipHspace(source, i + 1);
    if (source[next] === "{") return next;
  }
  return save === i ? i : skipHspace(source, save);
}

function skipHspace(source: string, i: number): number {
  while (source[i] === " " || source[i] === "\t") i++;
  return i;
}

function readIdentAt(source: string, i: number): { name: string; end: number } | null {
  const m = IDENT.exec(source.slice(i));
  if (!m || m.index !== 0) return null;
  return { name: m[0], end: i + m[0].length };
}

function isIdentAt(source: string, i: number, name: string): boolean {
  if (!source.startsWith(name, i)) return false;
  const after = source[i + name.length] ?? "";
  return !/[A-Za-z0-9_-]/.test(after);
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

function endBlockString(source: string, i: number): number {
  if (source[i] !== "|") return i;
  let j = i + 1;
  let fences = "";
  while (source[j] === "|" || source[j] === "`") {
    fences += source[j];
    j++;
  }
  let k = j;
  while (/[A-Za-z0-9_+-]/.test(source[k] ?? "")) k++;
  const nxt = source[k] ?? "";
  if (nxt && nxt !== " " && nxt !== "\t" && nxt !== "\n") return i;
  let p = k;
  while (source[p] === " " || source[p] === "\t") p++;
  const closer = `${fences}|`;
  if (source[p] !== "\n") {
    const at = inlineBlockCloser(source, p, closer);
    if (at >= 0) return at + closer.length;
  } else p++;
  while (p < source.length) {
    let q = p;
    while (source[q] === " " || source[q] === "\t") q++;
    if (source.startsWith(closer, q)) {
      let r = q + closer.length;
      while (source[r] === " " || source[r] === "\t") r++;
      const after = source[r] ?? "";
      if (!after || after === "\n" || after === "#" || after === "{") return q + closer.length;
    }
    while (p < source.length && source[p] !== "\n") p++;
    if (source[p] === "\n") p++;
  }
  return source.length;
}

/** A closer on the opening line, when only a statement ending follows it. */
function inlineBlockCloser(source: string, from: number, closer: string): number {
  let lineEnd = from;
  while (lineEnd < source.length && source[lineEnd] !== "\n") lineEnd++;
  let p = from;
  while (p < lineEnd) {
    const at = source.indexOf(closer, p);
    if (at < 0 || at >= lineEnd) return -1;
    let q = at + closer.length;
    while (source[q] === " " || source[q] === "\t") q++;
    const after = source[q] ?? "";
    if (!after || after === "\n" || after === "#" || after === "{" || after === "}" || after === ";") return at;
    p = at + 1;
  }
  return -1;
}

function inside(source: string, start: number, end: number, cuts: Cut[]): string {
  let out = "";
  for (let i = start; i < end; i++) {
    if (cuts.some((c) => i >= c.start && i < c.end)) continue;
    out += source[i];
  }
  return out;
}

function errorAt(source: string, offset: number, length: number, message: string): Diagnostic {
  const p = locate(source, offset);
  return { severity: "error", message, line: p.line, column: p.column, offset, length };
}

export function locate(source: string, offset: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  const n = Math.min(Math.max(0, offset), source.length);
  for (let i = 0; i < n; i++) {
    if (source[i] === "\n") {
      line++;
      column = 1;
    } else column++;
  }
  return { line, column };
}

function mergeCuts(cuts: Cut[]): Cut[] {
  const sorted = cuts.filter((c) => c.end > c.start).sort((a, b) => a.start - b.start);
  const out: Cut[] = [];
  for (const cut of sorted) {
    const prev = out[out.length - 1];
    if (prev && cut.start <= prev.end) prev.end = Math.max(prev.end, cut.end);
    else out.push({ ...cut });
  }
  return out;
}

export interface TemplateSite {
  start: number;
  end: number;
  name: string;
  nameAt: number;
  /** Offset of the template's name in `file`, or in this buffer when `file` is absent. -1 when it is not defined. */
  definition: number;
  /** Absolute path of the file that defines the template, when that file is not this buffer. */
  file?: string;
  expanded: string;
}

/** Every `[[name]]` or `[[name, ...]]` call, with the text it expands to. Parameter holes are not calls. */
export function templateSites(source: string, foreign: ForeignTemplate[] = []): TemplateSite[] {
  const found = collect(source, []);
  for (const extra of foreign) {
    if (found.templates.has(extra.name)) continue;
    found.templates.set(extra.name, {
      name: extra.name,
      text: extra.text,
      origin: [],
      at: -1,
      file: extra.file,
      nameAt: extra.nameAt,
    });
  }
  const sites: TemplateSite[] = [];
  let i = 0;
  while (i < source.length) {
    if (source[i] === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    const block = endBlockString(source, i);
    if (block > i) {
      i = block;
      continue;
    }
    if (source.startsWith("[[", i)) {
      const call = readCall(source, i);
      if (call) {
        if (!/^[0-9]+$/.test(call.name)) {
          const local: Diagnostic[] = [];
          const piece = applyCall(call, (n) => n, [], source, found.templates, local, [], 0);
          sites.push({
            start: i,
            end: call.end,
            name: call.name,
            nameAt: call.nameAt,
            definition: found.templates.get(call.name)?.nameAt ?? found.templates.get(call.name)?.at ?? -1,
            file: found.templates.get(call.name)?.file,
            expanded: piece.text,
          });
        }
        i = call.end;
        continue;
      }
    }
    i++;
  }
  return sites;
}

export interface TemplateArgSpan {
  index: number;
  at: number;
  end: number;
}

export interface TemplateCallSpan {
  name: string;
  nameAt: number;
  args: TemplateArgSpan[];
}

/** Calls for the editor. Parameter holes are omitted. Does not change the source. */
export function templateCallSpans(source: string): TemplateCallSpan[] {
  const spans: TemplateCallSpan[] = [];
  let i = 0;
  while (i < source.length) {
    if (source[i] === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    const block = endBlockString(source, i);
    if (block > i) {
      i = block;
      continue;
    }
    if (source.startsWith("[[", i)) {
      const call = readCall(source, i);
      if (call) {
        if (!/^[0-9]+$/.test(call.name)) {
          spans.push({
            name: call.name,
            nameAt: call.nameAt,
            args: (call.args ?? []).map((arg, index) => ({
              index: index + 1,
              at: arg.at,
              end: arg.at + arg.text.length,
            })),
          });
        }
        i = call.end;
        continue;
      }
    }
    i++;
  }
  return spans;
}

export function templateNames(source: string, foreign: ForeignTemplate[] = []): { name: string; at: number; file?: string }[] {
  const found = collect(source, []);
  const out = [...found.templates.values()].map((tpl) => ({ name: tpl.name, at: tpl.at, file: undefined as string | undefined }));
  for (const extra of foreign) {
    if (out.some((tpl) => tpl.name === extra.name)) continue;
    out.push({ name: extra.name, at: extra.nameAt, file: extra.file });
  }
  return out;
}

export interface PeeledTemplate {
  name: string;
  text: string;
  at: number;
}

/** Template definitions, and the source with those `vars.templates` blocks removed. */
export function peelTemplates(source: string): {
  body: string;
  templates: PeeledTemplate[];
  diagnostics: Diagnostic[];
  cuts: { start: number; end: number }[];
} {
  const diagnostics: Diagnostic[] = [];
  const found = collect(source, diagnostics);
  const cuts = mergeCuts(found.cuts);
  let body = "";
  let cursor = 0;
  for (const cut of cuts) {
    body += source.slice(cursor, cut.start);
    cursor = cut.end;
  }
  body += source.slice(cursor);
  return {
    body,
    templates: [...found.templates.values()].map((tpl) => ({ name: tpl.name, text: tpl.text, at: tpl.at })),
    diagnostics,
    cuts,
  };
}

/**
 * Replace `[[...]]` calls with tokens `d2 fmt` will not rewrite.
 * d2 fmt treats `#` inside a call as a comment and turns `"#c4552a"` into `" # c4552a"`.
 */
export function maskTemplateCalls(source: string): { text: string; slots: string[] } {
  const slots: string[] = [];
  let out = "";
  let i = 0;
  const tokenFor = (start: number, end: number) => {
    const token = `d2th${slots.length}end`;
    slots.push(source.slice(start, end));
    out += token;
    i = end;
  };
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      out += ch;
      i++;
      while (i < source.length && source[i] !== ch && source[i] !== "\n") {
        if (source[i] === "\\") {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (source.startsWith("[[", i)) {
          const call = readCall(source, i);
          if (call) {
            tokenFor(i, call.end);
            continue;
          }
        }
        out += source[i];
        i++;
      }
      if (source[i] === ch) {
        out += ch;
        i++;
      }
      continue;
    }
    if (ch === "#") {
      const start = i;
      while (i < source.length && source[i] !== "\n") i++;
      out += source.slice(start, i);
      continue;
    }
    const block = endBlockString(source, i);
    if (block > i) {
      out += source.slice(i, block);
      i = block;
      continue;
    }
    if (source.startsWith("[[", i)) {
      const call = readCall(source, i);
      if (call) {
        tokenFor(i, call.end);
        continue;
      }
    }
    out += source[i];
    i++;
  }
  return { text: out, slots };
}

export function unmaskTemplateCalls(formatted: string, slots: string[]): string | null {
  let text = formatted;
  for (let n = 0; n < slots.length; n++) {
    const token = `d2th${n}end`;
    if (!text.includes(token)) return null;
    text = text.replaceAll(token, () => slots[n]);
  }
  return text;
}
