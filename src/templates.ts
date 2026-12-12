import { blockStringEnd } from "./block-closer.ts";
import { callSpan, controlHeaderEnd, lex, locateOffset } from "./lexer.ts";
import { calcBlockExpr, prepareCalcScopes, rootCalcScope, type CalcProgram } from "./calc.ts";
import type { Diagnostic } from "./compiler.ts";
import { DataPathError, MAX_PATH_DEPTH, descend, parseValueAt, pathSegments, readPath, scalarData, type DataValue } from "./data.ts";
import { CalcError, MAX_CALC_CHARS, evaluate, formatCalcValue, isTruthy, parseLiteral, type CalcScope, type CalcValue } from "./evaluate.ts";
import {
  MAX_LOOP_BYTES,
  MAX_LOOP_EXPANSIONS,
  MAX_LOOP_ITERS,
  MAX_LOOP_NEST,
  bindingsAt,
  collectVars,
  isElseKeyword,
  isElsifKeyword,
  isEndKeyword,
  isForKeyword,
  isIfKeyword,
  lookupVar,
  readIf,
  readLoop,
  strayControl,
  type IfBranch,
  type LoopForm,
  type StoredVar,
} from "./loops.ts";

const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*/;
const MAX_DEPTH = 32;

export interface Piece {
  text: string;
  /** Source offset of each character. -1 is synthetic (indent added at the use site). */
  origin: number[];
  /** A parameter value. Inside a quoted string its own quotes are removed, same as `[[1]]`. */
  hole?: boolean;
  /** Structured value carried into a template parameter. A map or array is not written as text. */
  data?: DataValue;
  /** Dotted path this piece came from, used when a map or array is written as a value. */
  path?: string;
}

export interface LoopSpan {
  header: number;
  headerEnd: number;
  bodyStart: number;
  bodyEnd: number;
  /** True when the loop runs more than once, so a body error is reported on the header. */
  repeated: boolean;
}

export interface Expansion {
  text: string;
  diagnostics: Diagnostic[];
  mapOffset: (offset: number) => number;
  loops: LoopSpan[];
  headers: { start: number; end: number }[];
  foreignCalls: { at: number; related: NonNullable<Diagnostic["related"]>[number] }[];
}

interface Param {
  name: string;
  /** 1-based position in the signature. */
  index: number;
  /** Written default, when the parameter has `=`. */
  defaultText?: string;
  defaultAt?: number;
}

interface Template {
  name: string;
  text: string;
  origin: number[];
  at: number;
  file?: string;
  nameAt?: number;
  nameLine?: number;
  nameColumn?: number;
  /** Null when the template has no `(...)` signature. */
  params: Param[] | null;
  /** Body range in this buffer. -1 for a template brought in from another file. */
  bodyStart: number;
  bodyEnd: number;
}

/** A template brought in by `...@file.d2t`. Errors in its body are reported at the call. */
export interface ForeignTemplate {
  name: string;
  text: string;
  /** Body-index to offset in `file`. Omitted when the body cannot be mapped. */
  origin?: number[];
  file: string;
  /** Offset of the template name in `file`. */
  nameAt: number;
  line: number;
  column: number;
  params?: Param[] | null;
}

interface Arg {
  /** Value text. For `from:a` this is `a` until a signature-less template keeps the whole token. */
  text: string;
  at: number;
  /** 1-based parameter number. `2:value` is 2; a bare value takes the next free number. */
  index: number;
  /** Set when the argument was written `2:value`. */
  named: number | null;
  /** Set when the argument was written `from:a`. */
  label: string | null;
  labelAt: number;
  /** The argument as written, including a `from:` prefix. */
  literal: string;
  literalAt: number;
}

type EvalExpr = (expr: string, at: number) => string | null;

interface LoopBinding {
  item: string;
  index: string | null;
  pair: string | null;
  itemValue: Piece;
  itemData: DataValue;
  indexValue: Piece;
  pairValue: Piece | null;
  pairData: DataValue | null;
}

interface ExpandBudget {
  expansions: number;
  bytes: number;
  byteError: boolean;
  expansionError: boolean;
  nestError: boolean;
  /** `${offset}\\0${message}` so a loop does not repeat one condition error. */
  seen: Set<string>;
}

interface ExpandState {
  budget: ExpandBudget;
  loops: LoopBinding[];
  loopDepth: number;
  vars: StoredVar[];
  /** Call site in the compiling file while a template body expands. Null in the file itself. */
  varsAt: number | null;
  scopes: CalcProgram | null;
  loopsSpans: LoopSpan[];
  headers: { start: number; end: number }[];
  foreignCalls: { at: number; related: NonNullable<Diagnostic["related"]>[number] }[];
}

function freshState(source: string): ExpandState {
  return {
    budget: { expansions: 0, bytes: 0, byteError: false, expansionError: false, nestError: false, seen: new Set() },
    loops: [],
    loopDepth: 0,
    vars: collectVars(source),
    varsAt: null,
    scopes: prepareCalcScopes(source),
    loopsSpans: [],
    headers: [],
    foreignCalls: [],
  };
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

/**
 * Expand `[[calls]]` inside `vars` blocks, then the caller rebuilds the var table
 * so `[[if]]` and `${}` read the same value. Template bodies are left for the main walk.
 */
function expandVarScalars(
  source: string,
  templates: Map<string, Template>,
  diagnostics: Diagnostic[],
  evalExpr: EvalExpr,
  state: ExpandState,
): { text: string; mapOffset: (offset: number) => number } {
  const identity = { text: source, mapOffset: (offset: number) => offset };
  if (!source.includes("vars") || !source.includes("[[")) return identity;
  const regions: { start: number; end: number }[] = [];
  collectVarInteriors(source, 0, source.length, regions);
  if (!regions.length) return identity;
  const reps: { start: number; end: number; piece: Piece }[] = [];
  for (const region of regions) {
    let i = region.start;
    while (i < region.end) {
      if (source[i] === "#") {
        while (i < region.end && source[i] !== "\n") i++;
        continue;
      }
      if (source[i] === '"' || source[i] === "'") {
        i = endQuote(source, i);
        continue;
      }
      const block = endBlockString(source, i);
      if (block > i && blockTag(source, i) !== "calc") {
        i = Math.min(block, region.end);
        continue;
      }
      if (escapedHole(source, i)) {
        i += 3;
        continue;
      }
      if (source.startsWith("[[", i)) {
        const call = readCall(source, i);
        if (call && call.end <= region.end) {
          const piece = release(
            applyCall(call, (n) => n, [], source, templates, diagnostics, [], 0, evalExpr, null, state),
            source,
            call.nameAt,
            diagnostics,
          );
          reps.push({ start: i, end: call.end, piece });
          i = call.end;
          continue;
        }
      }
      i++;
    }
  }
  if (!reps.length) return identity;
  return splicePieces(source, reps);
}

function collectVarInteriors(source: string, from: number, to: number, out: { start: number; end: number }[]) {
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
    const block = endBlockString(source, i);
    if (block > i) {
      i = block;
      continue;
    }
    if (source[i] === "{") {
      const end = matchBrace(source, i);
      collectVarInteriors(source, i + 1, Math.min(end - 1, to), out);
      i = end;
      continue;
    }
    if (isVarsAt(source, i)) {
      let j = skipHspace(source, i + 4);
      if (source[j] === ":") j = skipHspace(source, j + 1);
      if (source[j] === "{") {
        const end = matchBrace(source, j);
        pushVarsInterior(source, j + 1, end - 1, out);
        i = end;
        continue;
      }
    }
    i++;
  }
}

function pushVarsInterior(source: string, from: number, to: number, out: { start: number; end: number }[]) {
  let i = from;
  let start = from;
  while (i < to) {
    if (source[i] === "#") {
      while (i < to && source[i] !== "\n") i++;
      continue;
    }
    if (source[i] === '"' || source[i] === "'") {
      i = endQuote(source, i);
      continue;
    }
    const block = endBlockString(source, i);
    if (block > i) {
      i = Math.min(block, to);
      continue;
    }
    if (isIdentAt(source, i, "templates")) {
      let j = skipHspace(source, i + "templates".length);
      if (source[j] === ":") j = skipHspace(source, j + 1);
      if (source[j] === "{") {
        if (i > start) out.push({ start, end: i });
        i = matchBrace(source, j);
        start = i;
        continue;
      }
    }
    i++;
  }
  if (start < to) out.push({ start, end: to });
}

function isVarsAt(source: string, i: number): boolean {
  if (!source.startsWith("vars", i) || /[A-Za-z0-9_-]/.test(source[i + 4] ?? "")) return false;
  const prev = source[i - 1] ?? "";
  return !/[A-Za-z0-9_-]/.test(prev) && prev !== ".";
}

function splicePieces(
  source: string,
  reps: { start: number; end: number; piece: Piece }[],
): { text: string; mapOffset: (offset: number) => number } {
  let text = "";
  const segs: { exp: number; orig: number; len: number; point: boolean }[] = [];
  const push = (chunk: string, orig: number, point: boolean) => {
    if (!chunk) return;
    segs.push({ exp: text.length, orig, len: chunk.length, point });
    text += chunk;
  };
  let cursor = 0;
  for (const rep of reps) {
    if (rep.start > cursor) push(source.slice(cursor, rep.start), cursor, false);
    let i = 0;
    while (i < rep.piece.text.length) {
      const o = rep.piece.origin[i] ?? -1;
      let j = i + 1;
      if (o < 0) {
        while (j < rep.piece.text.length && (rep.piece.origin[j] ?? -1) < 0) j++;
        push(rep.piece.text.slice(i, j), rep.start, true);
      } else {
        while (j < rep.piece.text.length && rep.piece.origin[j] === o + (j - i)) j++;
        push(rep.piece.text.slice(i, j), o, false);
      }
      i = j;
    }
    cursor = rep.end;
  }
  if (cursor < source.length) push(source.slice(cursor), cursor, false);
  return {
    text,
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
      if (!seg || offset < seg.exp || seg.point) return seg?.orig ?? 0;
      const delta = offset - seg.exp;
      if (delta >= seg.len) return seg.orig + seg.len;
      return seg.orig + delta;
    },
  };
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
      origin: extra.origin ?? extra.text.split("").map(() => -1),
      at: -1,
      file: extra.file,
      nameAt: extra.nameAt,
      nameLine: extra.line,
      nameColumn: extra.column,
      params: extra.params ?? null,
      bodyStart: -1,
      bodyEnd: -1,
    });
  }
  if (found.templates.size === 0 && !source.includes("[[") && !source.includes('"""')) {
    return { text: source, diagnostics, mapOffset: (offset) => offset, loops: [], headers: [], foreignCalls: [] };
  }
  const preDiags: Diagnostic[] = [];
  const state = freshState(source);
  const pre = expandVarScalars(source, found.templates, preDiags, makeEval(source), state);
  let back = (offset: number) => offset;
  if (pre.text !== source) {
    source = pre.text;
    back = pre.mapOffset;
    state.vars = collectVars(source);
    state.scopes = prepareCalcScopes(source);
    state.varsAt = null;
    state.loops.length = 0;
    state.loopDepth = 0;
    state.loopsSpans.length = 0;
    state.headers.length = 0;
    state.foreignCalls.length = 0;
    const again = collect(source, []);
    const kept = [...found.templates.values()].filter((tpl) => tpl.file);
    found.templates.clear();
    for (const [name, tpl] of again.templates) found.templates.set(name, tpl);
    for (const tpl of kept) if (!found.templates.has(tpl.name)) found.templates.set(tpl.name, tpl);
    found.cuts.splice(0, found.cuts.length, ...again.cuts);
  }
  const evalExpr = makeEval(source);
  const cuts = mergeCuts(found.cuts);
  const segs: { exp: number; orig: number; len: number; point: boolean }[] = [];
  let text = "";
  const push = (chunk: string, orig: number, point = false) => {
    if (!chunk) return;
    segs.push({ exp: text.length, orig, len: chunk.length, point });
    text += chunk;
    state.budget.bytes += chunk.length;
    if (state.budget.bytes > MAX_LOOP_BYTES && !state.budget.byteError) {
      state.budget.byteError = true;
      diagnostics.push(errorAt(source, orig < 0 ? 0 : orig, 1, `Expanded output exceeds ${MAX_LOOP_BYTES} bytes`, "D2T003"));
    }
  };
  const trimEmitted = (n: number) => {
    for (let k = 0; k < n && text.length; k++) {
      text = text.slice(0, -1);
      if (state.budget.bytes > 0) state.budget.bytes--;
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
    if (escapedHole(source, i)) {
      pushPiece({ text: "[[", origin: [i, i + 1] }, i);
      i += 3;
      continue;
    }
    const block = endBlockString(source, i);
    if (block > i) {
      if (blockTag(source, i) === "calc") {
        if (!calcClosed(source, i, block)) {
          diagnostics.push(errorAt(source, i, Math.max(1, block - i), unterminatedCalc(source, i), "D2T022"));
        }
        const piece = expandCalcBlock(source, i, block, (n) => n, (call) =>
          release(applyCall(call, (n) => n, [], source, found.templates, diagnostics, [], 0, evalExpr, null, state), source, call.nameAt, diagnostics),
        );
        pushPiece(piece, i);
      } else push(source.slice(i, block), i);
      i = block;
      continue;
    }
    if (source.startsWith('"""', i)) {
      const taken = takeBlockComment(source, i, (n) => n, (call) =>
        release(applyCall(call, (n) => n, [], source, found.templates, diagnostics, [], 0, evalExpr, null, state), source, call.nameAt, diagnostics),
        (offset, length, message) => diagnostics.push(errorAt(source, offset, length, message, "D2T034")),
      );
      pushPiece(taken.piece, i);
      i = taken.end;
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
        release(applyCall(call, (n) => n, [], source, found.templates, diagnostics, [], 0, evalExpr, null, state), source, call.nameAt, diagnostics),
      );
      pushPiece(quoted.piece, i);
      i = quoted.end;
      continue;
    }
    if (isForKeyword(source, i)) {
      const piece = expandFor(source, i, (n) => n, {
        file: source,
        text: source,
        templates: found.templates,
        diagnostics,
        stack: [],
        depth: 0,
        params: [],
        enclosing: null,
        evalExpr,
        state,
        reindentCalls: true,
      });
      pushPiece(piece, i);
      const loop = readLoop(source, i);
      i = loop ? loop.end : i + 5;
      continue;
    }
    if (isIfKeyword(source, i)) {
      const piece = expandIf(source, i, (n) => n, {
        file: source,
        text: source,
        templates: found.templates,
        diagnostics,
        stack: [],
        depth: 0,
        params: [],
        enclosing: null,
        evalExpr,
        state,
        reindentCalls: true,
      });
      pushPiece(piece, i);
      const form = readIf(source, i);
      i = form ? form.end : i + 4;
      continue;
    }
    const stray = strayControl(source, i);
    if (stray) {
      diagnostics.push(errorAt(source, i, Math.max(1, stray.end - i), stray.message, stray.code));
      i = stray.end;
      continue;
    }
    if (source.startsWith("[[", i)) {
      const call = readCall(source, i);
      if (call) {
        const piece = release(applyCall(call, (n) => n, [], source, found.templates, diagnostics, [], 0, evalExpr, null, state), source, i, diagnostics);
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
    diagnostics: [
      ...preDiags,
      ...collapseLoopDiagnostics(diagnostics, state.loopsSpans, state.headers).map((diag) => {
        const offset = back(diag.offset);
        return offset === diag.offset ? diag : { ...diag, offset };
      }),
    ],
    loops: state.loopsSpans.map((span) => ({
      header: back(span.header),
      headerEnd: back(span.headerEnd),
      bodyStart: back(span.bodyStart),
      bodyEnd: back(span.bodyEnd),
      repeated: span.repeated,
    })),
    headers: state.headers.map((header) => ({ start: back(header.start), end: back(header.end) })),
    foreignCalls: state.foreignCalls.map((call) => ({ ...call, at: back(call.at) })),
    mapOffset(offset: number) {
      if (!segs.length) return back(0);
      let lo = 0;
      let hi = segs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (segs[mid].exp <= offset) lo = mid;
        else hi = mid - 1;
      }
      const seg = segs[lo];
      if (offset < seg.exp) return back(seg.orig);
      if (seg.point) return back(seg.orig);
      const delta = offset - seg.exp;
      if (delta >= seg.len) return back(seg.orig + seg.len);
      return back(seg.orig + delta);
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
  evalExpr: EvalExpr,
  state: ExpandState,
): Piece {
  const tpl = templates.get(name);
  if (!tpl) {
    diagnostics.push(errorAt(source, at, Math.max(1, name.length), `Unknown template "${name}"`, "D2T040"));
    return { text: "", origin: [] };
  }
  if (depth > MAX_DEPTH || stack.slice(0, -1).includes(name)) {
    diagnostics.push(errorAt(source, at, name.length, `Template cycle: ${stack.join(" -> ")}`, "D2T041"));
    return { text: "", origin: [] };
  }
  state.budget.expansions++;
  if (state.budget.expansions > MAX_LOOP_EXPANSIONS) {
    if (!state.budget.expansionError) {
      state.budget.expansionError = true;
      diagnostics.push(errorAt(source, at, name.length, `Expansions exceed ${MAX_LOOP_EXPANSIONS}`, "D2T005"));
    }
    return { text: "", origin: [] };
  }
  const prevVars = state.varsAt;
  if (state.varsAt === null) state.varsAt = at;
  const diagFrom = diagnostics.length;
  const foreign = Boolean(tpl.file);
  if (foreign && tpl.file) {
    state.foreignCalls.push({
      at,
      related: {
        message: `template ${tpl.name}`,
        file: tpl.file,
        line: tpl.nameLine ?? 1,
        column: tpl.nameColumn ?? 1,
        offset: tpl.nameAt ?? 0,
        length: Math.max(1, tpl.name.length),
      },
    });
  }
  try {
  const body = tpl.text;
  const map = (index: number) => {
    if (foreign) return at;
    const origin = tpl.origin[index];
    return origin == null || origin < 0 ? tpl.at : origin;
  };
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
    if (escapedHole(body, i)) {
      pushPiece({ text: "[[", origin: [map(i), map(i + 1)] }, map(i));
      i += 3;
      continue;
    }
    const block = endBlockString(body, i);
    if (block > i) {
      if (blockTag(body, i) === "calc") {
        if (!calcClosed(body, i, block)) {
          const at = map(i);
          diagnostics.push(errorAt(source, at < 0 ? 0 : at, Math.max(1, block - i), unterminatedCalc(body, i), "D2T022"));
        }
        const piece = expandCalcBlock(body, i, block, map, (call) => {
          const at = map(call.nameAt);
          return release(applyCall(call, map, params, source, templates, diagnostics, stack, depth, evalExpr, tpl.params, state), source, at < 0 ? 0 : at, diagnostics);
        });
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
    if (body.startsWith('"""', i)) {
      const taken = takeBlockComment(body, i, map, (call) => {
        const at = map(call.nameAt);
        return release(applyCall(call, map, params, source, templates, diagnostics, stack, depth, evalExpr, tpl.params, state), source, at < 0 ? 0 : at, diagnostics);
      }, (offset, length, message) => diagnostics.push(errorAt(source, offset, length, message, "D2T034")));
      pushPiece(taken.piece, map(i));
      i = taken.end;
      continue;
    }
    if (body[i] === "#") {
      if (liveComment(body, i)) {
        const line = expandHashComment(body, i, body.length, map, (call) => {
          const at = map(call.nameAt);
          return release(applyCall(call, map, params, source, templates, diagnostics, stack, depth, evalExpr, tpl.params, state), source, at < 0 ? 0 : at, diagnostics);
        }, state, source, diagnostics);
        pushPiece(line.piece, map(i));
        i = line.end;
        continue;
      }
      while (i < body.length && body[i] !== "\n") {
        out.push(body[i]);
        origin.push(map(i));
        i++;
      }
      continue;
    }
    if (body[i] === '"' || body[i] === "'") {
      const quoted = expandQuoted(body, i, map, (call) => {
        const at = map(call.nameAt);
        return release(applyCall(call, map, params, source, templates, diagnostics, stack, depth, evalExpr, tpl.params, state), source, at < 0 ? 0 : at, diagnostics);
      });
      pushPiece(quoted.piece, map(i));
      i = quoted.end;
      continue;
    }
    if (isForKeyword(body, i)) {
      const piece = expandFor(body, i, map, {
        file: source,
        text: body,
        templates,
        diagnostics,
        stack,
        depth,
        params,
        enclosing: tpl.params,
        evalExpr,
        state,
        reindentCalls: false,
        expandComments: true,
      });
      pushPiece(piece, map(i));
      const loop = readLoop(body, i);
      i = loop ? loop.end : i + 5;
      continue;
    }
    if (isIfKeyword(body, i)) {
      const env: WalkEnv = {
        file: source,
        text: body,
        templates,
        diagnostics,
        stack,
        depth,
        params,
        enclosing: tpl.params,
        evalExpr,
        state,
        reindentCalls: false,
        expandComments: true,
      };
      const piece = expandIf(body, i, map, env);
      pushPiece(piece, map(i));
      const form = readIf(body, i);
      i = form ? form.end : i + 4;
      continue;
    }
    const stray = strayControl(body, i);
    if (stray) {
      const atEnd = map(i);
      reportOnce(
        {
          file: source,
          text: body,
          templates,
          diagnostics,
          stack,
          depth,
          params,
          enclosing: tpl.params,
          evalExpr,
          state,
          reindentCalls: false,
        },
        atEnd < 0 ? 0 : atEnd,
        Math.max(1, stray.end - i),
        stray.message,
        stray.code,
      );
      i = stray.end;
      continue;
    }
    if (body.startsWith("[[", i)) {
      const call = readCall(body, i);
      if (call) {
        const phAt = map(i);
        const raw = applyCall(call, map, params, source, templates, diagnostics, stack, depth, evalExpr, tpl.params, state);
        const atPiece = map(i);
        const piece = release(raw, source, atPiece < 0 ? 0 : atPiece, diagnostics);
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
  if (foreign && tpl.file) {
    const link = {
      message: `template ${tpl.name}`,
      file: tpl.file,
      line: tpl.nameLine ?? 1,
      column: tpl.nameColumn ?? 1,
      offset: tpl.nameAt ?? 0,
      length: Math.max(1, tpl.name.length),
    };
    for (let n = diagFrom; n < diagnostics.length; n++) {
      const item = diagnostics[n];
      if (!item || item.related) continue;
      diagnostics[n] = { ...item, related: [link] };
    }
  }
  return { text: out.join(""), origin };
  } finally {
    state.varsAt = prevVars;
  }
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
  evalExpr: EvalExpr = () => null,
  enclosing: Param[] | null = null,
  state: ExpandState = freshState(source),
): Piece {
  const at = map(call.nameAt);
  if (call.args === null && call.name.includes(".")) {
    return pathHole(call.name, map, source, diagnostics, enclosing, params, state, at < 0 ? 0 : at);
  }
  if (call.args === null) {
    const bound = loopValue(call.name, state.loops);
    if (bound) return bound;
  }
  if (call.args === null && enclosing) {
    const hole = holeOf(call.name, enclosing);
    if (hole === "unknown") {
      const owner = stack[stack.length - 1] ?? "";
      diagnostics.push(errorAt(source, at < 0 ? 0 : at, call.name.length, `Unknown parameter [[${call.name}]] in "${owner}"`, "D2T042"));
      return { text: "", origin: [] };
    }
    if (hole) {
      const given = params[hole.index - 1];
      if (given) return stamp(markHole(given), call.name);
      if (hole.defaultText !== undefined) return stamp(markHole(defaultPiece(hole)), call.name);
      diagnostics.push(errorAt(source, at < 0 ? 0 : at, call.name.length, `Missing parameter [[${hole.name}]]`, "D2T043"));
      return { text: "", origin: [] };
    }
  }
  if (/^[1-9][0-9]*$/.test(call.name) && call.args === null) {
    const n = Number(call.name);
    const param = params[n - 1];
    if (!param) {
      diagnostics.push(errorAt(source, at < 0 ? 0 : at, call.name.length, `Missing parameter [[${call.name}]]`, "D2T043"));
      return { text: "", origin: [] };
    }
    return stamp(markHole(param), call.name);
  }
  const target = templates.get(call.name);
  const bound = bindArguments(call.args ?? [], target?.params ?? null, call.name, (arg, message) => {
    diagnostics.push(errorAt(source, map(arg.label ? arg.labelAt : arg.at), Math.max(1, (arg.label ?? arg.text).length), message, "D2T042"));
  });
  const args: Piece[] = [];
  const seen = new Set<number>();
  for (const arg of bound) {
    const piece = materialize(arg, map, params, source, templates, diagnostics, stack, depth, evalExpr, enclosing, state);
    if (seen.has(arg.index)) {
      const label = arg.label ?? String(arg.index);
      diagnostics.push(errorAt(source, map(arg.at), Math.max(1, arg.text.length), `Duplicate template argument [[${label}]]`, "D2T044"));
    }
    seen.add(arg.index);
    args[arg.index - 1] = piece;
  }
  return render(source, call.name, templates, diagnostics, [...stack, call.name], depth + 1, at < 0 ? 0 : at, args, evalExpr, state);
}

function pathHole(
  path: string,
  map: (index: number) => number,
  source: string,
  diagnostics: Diagnostic[],
  enclosing: Param[] | null,
  params: Piece[],
  state: ExpandState,
  reportAt: number,
): Piece {
  const segments = pathSegments(path);
  if (segments.length > MAX_PATH_DEPTH) {
    diagnostics.push(errorAt(source, reportAt, path.length, `Path [[${path}]] exceeds ${MAX_PATH_DEPTH}`, "D2T011"));
    return { text: "", origin: [] };
  }
  const root = structuredRoot(segments[0] ?? "", enclosing, params, state, reportAt);
  if (!root) {
    diagnostics.push(errorAt(source, reportAt, path.length, `Unknown key [[${path}]]`, "D2T060"));
    return { text: "", origin: [] };
  }
  try {
    const value = descend(root, segments, "error");
    if (!value) {
      diagnostics.push(errorAt(source, reportAt, path.length, `Unknown key [[${path}]]`, "D2T060"));
      return { text: "", origin: [] };
    }
    return dataPiece(value, path, reportAt);
  } catch (err) {
    if (!(err instanceof DataPathError)) throw err;
    diagnostics.push(errorAt(source, reportAt, path.length, err.message, err.code));
    return { text: "", origin: [] };
  }
}

function dataPiece(value: DataValue, path: string, at: number): Piece {
  if (value.type !== "scalar") return { text: "", origin: [], hole: true, data: value, path };
  const text = presentValue(value.raw);
  return { text, origin: Array.from(text, () => at), hole: true, data: value, path };
}

function structuredRoot(
  name: string,
  enclosing: Param[] | null,
  params: Piece[],
  state: ExpandState,
  at: number,
): DataValue | undefined {
  for (let i = state.loops.length - 1; i >= 0; i--) {
    const loop = state.loops[i];
    if (!loop) continue;
    if (loop.item === name) return loop.itemData;
    if (loop.pair === name && loop.pairData) return loop.pairData;
    if (loop.index === name) return scalarData(loop.indexValue.text);
  }
  if (enclosing) {
    const hole = holeOf(name, enclosing);
    if (hole === "unknown") return undefined;
    if (hole) {
      const given = params[hole.index - 1];
      if (given?.data) return given.data;
      if (given) return inferData(given.text);
      if (hole.defaultText !== undefined) return inferData(presentValue(hole.defaultText));
      return scalarData("");
    }
  }
  if (/^[1-9][0-9]*$/.test(name)) {
    const given = params[Number(name) - 1];
    if (given?.data) return given.data;
    if (given) return inferData(given.text);
    return undefined;
  }
  return lookupVar(state.vars, name, at)?.value;
}

function inferData(text: string): DataValue {
  const trimmed = text.trim();
  const parsed = parseValueAt(trimmed, 0);
  if (parsed && skipHspaceEnd(trimmed, parsed.end) === trimmed.length) return parsed.value;
  return scalarData(trimmed);
}

function skipHspaceEnd(source: string, i: number): number {
  while (source[i] === " " || source[i] === "\t" || source[i] === "\n" || source[i] === "\r") i++;
  return i;
}

/** A map or array is kept on the piece for a later parameter, and refused when written as text. */
function release(piece: Piece, file: string, at: number, diagnostics: Diagnostic[]): Piece {
  if (piece.data?.type !== "map" && piece.data?.type !== "array") return piece;
  const label = piece.path ?? "value";
  const article = piece.data.type === "array" ? "an" : "a";
  diagnostics.push(errorAt(file, at < 0 ? 0 : at, Math.max(1, label.length), `[[${label}]] is ${article} ${piece.data.type}`, "D2T049"));
  return { text: "", origin: [] };
}

function loopValue(name: string, loops: LoopBinding[]): Piece | null {
  for (let i = loops.length - 1; i >= 0; i--) {
    const loop = loops[i];
    if (!loop) continue;
    if (loop.item === name) return loop.itemValue;
    if (loop.pair === name && loop.pairValue) return loop.pairValue;
    if (loop.index === name) return loop.indexValue;
  }
  return null;
}

interface WalkEnv {
  file: string;
  text: string;
  templates: Map<string, Template>;
  diagnostics: Diagnostic[];
  stack: string[];
  depth: number;
  params: Piece[];
  enclosing: Param[] | null;
  evalExpr: EvalExpr;
  state: ExpandState;
  reindentCalls: boolean;
  /** `#` comments in this walk expand `[[...]]`. Set for loop bodies and template bodies. */
  expandComments?: boolean;
}

function reportOnce(env: WalkEnv, offset: number, length: number, message: string, code: string) {
  const key = `${offset}\0${message}`;
  if (env.state.budget.seen.has(key)) return;
  env.state.budget.seen.add(key);
  env.diagnostics.push(errorAt(env.file, offset, length, message, code));
}

function expandIf(text: string, at: number, map: (index: number) => number, env: WalkEnv): Piece {
  const form = readIf(text, at);
  const where = map(at);
  const reportAt = where < 0 ? 0 : where;
  if (!form) {
    reportOnce(env, reportAt, 4, "Unclosed [[if]]", "D2T035");
    return { text: "", origin: [] };
  }
  const headerEnd = map(form.branches[0]?.bodyStart ?? at + 4);
  if (reportAt >= 0 && headerEnd > reportAt) env.state.headers.push({ start: reportAt, end: headerEnd });
  for (const err of form.errors) {
    const atErr = map(err.at);
    reportOnce(env, atErr < 0 ? 0 : atErr, err.length, err.message, err.code);
  }
  if (env.depth + 1 > MAX_DEPTH) {
    reportOnce(env, reportAt, 4, `Template and loop nesting exceeds ${MAX_DEPTH}`, "D2T007");
    return { text: "", origin: [] };
  }
  if (env.state.budget.expansions >= MAX_LOOP_EXPANSIONS) {
    if (!env.state.budget.expansionError) {
      env.state.budget.expansionError = true;
      reportOnce(env, reportAt, 4, `Expansions exceed ${MAX_LOOP_EXPANSIONS}`, "D2T005");
    }
    return { text: "", origin: [] };
  }
  env.state.budget.expansions++;
  let chosen: IfBranch | null = null;
  for (const branch of form.branches) {
    if (!branch.live) continue;
    if (branch.cond === null || conditionTrue(branch, env, map)) {
      chosen = branch;
      break;
    }
  }
  if (!chosen || chosen.bodyStart >= chosen.bodyEnd) return { text: "", origin: [] };
  return walkRange(text, chosen.bodyStart, chosen.bodyEnd, map, { ...env, depth: env.depth + 1 });
}

function conditionTrue(branch: IfBranch, env: WalkEnv, map: (index: number) => number): boolean {
  const cond = branch.cond ?? "";
  const at = map(branch.at);
  const reportAt = at < 0 ? 0 : at;
  if (!cond) {
    reportOnce(env, reportAt, 4, "Bad condition: empty expression", "D2T326");
    return false;
  }
  if (cond.length > MAX_CALC_CHARS) {
    reportOnce(env, reportAt, cond.length, `Bad condition: expression exceeds ${MAX_CALC_CHARS} characters`, "D2T012");
    return false;
  }
  try {
    return isTruthy(evaluate(cond, conditionScope(env, map(branch.at)), "scope"));
  } catch (err) {
    if (!(err instanceof CalcError)) throw err;
    const pos = map(branch.at + err.offset);
    reportOnce(env, pos < 0 ? 0 : pos, err.length, `Bad condition: ${err.message}`, err.code);
    return false;
  }
}

function conditionScope(env: WalkEnv, at: number): CalcScope {
  const varsAt = env.state.varsAt ?? (at < 0 ? 0 : at);
  const vars = env.state.scopes?.scopeAt(varsAt < 0 ? 0 : varsAt) ?? null;
  return {
    get(name: string): CalcValue | undefined {
      try {
        const segments = pathSegments(name);
        if (segments.length > MAX_PATH_DEPTH) {
          throw new CalcError(`Path [[${name}]] exceeds ${MAX_PATH_DEPTH}`, 1, 1, 0, 1, "D2T011");
        }
        const root = structuredRoot(segments[0] ?? "", env.enclosing, env.params, env.state, varsAt);
        if (root) {
          const value = descend(root, segments, "soft");
          if (!value) return undefined;
          if (value.type === "scalar" && blockTag(value.raw, 0) === "calc") {
            const forced = vars?.get(segments[0] ?? "");
            if (forced !== undefined) return forced;
          }
          if (value.type === "scalar") return parseLiteral(value.raw);
          return { type: value.type, path: name };
        }
        if (segments.length === 1) return vars?.get(name);
        return undefined;
      } catch (err) {
        if (err instanceof DataPathError) throw new CalcError(err.message, 1, 1, 0, 1, err.code);
        if (err instanceof CalcError) throw err;
        throw err;
      }
    },
  };
}

function expandFor(text: string, at: number, map: (index: number) => number, env: WalkEnv): Piece {
  const loop = readLoop(text, at);
  const where = map(at);
  const reportAt = where < 0 ? 0 : where;
  if (!loop) {
    env.diagnostics.push(errorAt(env.file, reportAt, 5, "Unclosed [[for]]", "D2T028"));
    return { text: "", origin: [] };
  }
  for (const err of loop.errors) {
    const atErr = map(err.at);
    reportOnce(env, atErr < 0 ? 0 : atErr, err.length, err.message, err.code);
  }
  if (loop.errors.length) return { text: "", origin: [] };
  if (env.state.budget.nestError) return { text: "", origin: [] };
  if (env.state.loopDepth >= MAX_LOOP_NEST) {
    env.state.budget.nestError = true;
    env.diagnostics.push(errorAt(env.file, reportAt, loop.bodyStart - at, `Loop nesting exceeds ${MAX_LOOP_NEST}`, "D2T006"));
    return { text: "", origin: [] };
  }
  if (env.depth + 1 > MAX_DEPTH) {
    env.diagnostics.push(errorAt(env.file, reportAt, loop.bodyStart - at, `Template and loop nesting exceeds ${MAX_DEPTH}`, "D2T007"));
    return { text: "", origin: [] };
  }
  const items = loopItems(text, loop, map, env);
  if (!items) return { text: "", origin: [] };
  const count = loop.pairwise ? Math.max(0, items.length - 1) : items.length;
  const header = map(loop.headerAt);
  const headerEnd = map(loop.bodyStart);
  const bodyEnd = map(loop.bodyEnd);
  if (header >= 0 && headerEnd > header) {
    env.state.loopsSpans.push({
      header,
      headerEnd,
      bodyStart: headerEnd,
      bodyEnd: Math.max(headerEnd, bodyEnd),
      repeated: count > 1,
    });
  }
  if (count > MAX_LOOP_ITERS) {
    env.diagnostics.push(errorAt(env.file, reportAt, loop.bodyStart - at, `Loop exceeds ${MAX_LOOP_ITERS} iterations`, "D2T008"));
    return { text: "", origin: [] };
  }
  const parts: string[] = [];
  const origin: number[] = [];
  let produced = 0;
  env.state.loopDepth++;
  try {
    for (let n = 0; n < count; n++) {
      if (env.state.budget.expansions >= MAX_LOOP_EXPANSIONS) {
        if (!env.state.budget.expansionError) {
          env.state.budget.expansionError = true;
          env.diagnostics.push(errorAt(env.file, reportAt, loop.bodyStart - at, `Expansions exceed ${MAX_LOOP_EXPANSIONS}`, "D2T005"));
        }
        break;
      }
      env.state.budget.expansions++;
      const itemData = items[n] ?? scalarData("");
      const pairData = loop.pairwise ? (items[n + 1] ?? scalarData("")) : null;
      const binding: LoopBinding = {
        item: loop.item,
        index: loop.index,
        pair: loop.pair,
        itemData,
        itemValue: dataPiece(itemData, loop.item, reportAt),
        indexValue: { text: String(n), origin: Array.from(String(n), () => reportAt), hole: true },
        pairData,
        pairValue: pairData && loop.pair ? dataPiece(pairData, loop.pair, reportAt) : null,
      };
      env.state.loops.push(binding);
      const piece = walkRange(text, loop.bodyStart, loop.bodyEnd, map, { ...env, depth: env.depth + 1, expandComments: true });
      env.state.loops.pop();
      if (env.state.budget.nestError) break;
      if (env.state.budget.bytes + produced + piece.text.length > MAX_LOOP_BYTES) {
        if (!env.state.budget.byteError) {
          env.state.budget.byteError = true;
          env.diagnostics.push(errorAt(env.file, reportAt, loop.bodyStart - at, `Expanded output exceeds ${MAX_LOOP_BYTES} bytes`, "D2T003"));
        }
        break;
      }
      produced += piece.text.length;
      parts.push(piece.text);
      origin.push(...piece.origin);
    }
  } finally {
    env.state.loopDepth--;
  }
  return { text: parts.join(""), origin };
}

function loopItems(text: string, loop: LoopForm, map: (index: number) => number, env: WalkEnv): DataValue[] | null {
  const at = map(loop.headerAt);
  const reportAt = at < 0 ? 0 : at;
  const headerLen = Math.max(loop.variable?.length ?? 1, map(loop.bodyStart) - reportAt);
  if (loop.variable) {
    try {
      const value = resolveLoopSource(loop.variable, env, reportAt);
      if (!value) {
        env.diagnostics.push(errorAt(env.file, reportAt, headerLen, `Unknown loop variable [[${loop.variable}]]`, "D2T061"));
        return null;
      }
      if (value.type !== "array") {
        env.diagnostics.push(errorAt(env.file, reportAt, headerLen, `Loop variable [[${loop.variable}]] is not an array`, "D2T062"));
        return null;
      }
      return value.items;
    } catch (err) {
      if (!(err instanceof DataPathError)) throw err;
      env.diagnostics.push(errorAt(env.file, reportAt, headerLen, err.message, err.code));
      return null;
    }
  }
  return loop.literal ?? [];
}

function resolveLoopSource(path: string, env: WalkEnv, at: number): DataValue | undefined {
  const segments = pathSegments(path);
  if (segments.length > MAX_PATH_DEPTH) throw new DataPathError(`Path [[${path}]] exceeds ${MAX_PATH_DEPTH}`, "D2T011");
  const root = structuredRoot(segments[0] ?? "", env.enclosing, env.params, env.state, at);
  if (!root) return undefined;
  return descend(root, segments, "error");
}

function walkRange(text: string, from: number, to: number, map: (index: number) => number, env: WalkEnv): Piece {
  const out: string[] = [];
  const origin: number[] = [];
  const pushPiece = (piece: Piece, fallback: number) => {
    for (let c = 0; c < piece.text.length; c++) {
      out.push(piece.text[c]);
      origin.push(piece.origin[c] < 0 ? fallback : piece.origin[c]);
    }
  };
  let i = from;
  while (i < to) {
    if (escapedHole(text, i)) {
      pushPiece({ text: "[[", origin: [map(i), map(i + 1)] }, map(i));
      i += 3;
      continue;
    }
    const block = endBlockString(text, i);
    if (block > i && block <= to) {
      if (blockTag(text, i) === "calc") {
        if (!calcClosed(text, i, block)) {
          const at = map(i);
          env.diagnostics.push(errorAt(env.file, at < 0 ? 0 : at, Math.max(1, block - i), unterminatedCalc(text, i), "D2T022"));
        }
        const piece = expandCalcBlock(text, i, block, map, (call) => {
          const at = map(call.nameAt);
          return release(
            applyCall(call, map, env.params, env.file, env.templates, env.diagnostics, env.stack, env.depth, env.evalExpr, env.enclosing, env.state),
            env.file,
            at < 0 ? 0 : at,
            env.diagnostics,
          );
        });
        pushPiece(piece, map(i));
      } else {
        while (i < block) {
          out.push(text[i]);
          origin.push(map(i));
          i++;
        }
        continue;
      }
      i = block;
      continue;
    }
    if (text.startsWith('"""', i)) {
      const taken = takeBlockComment(text, i, map, (call) => {
        const at = map(call.nameAt);
        return release(
          applyCall(call, map, env.params, env.file, env.templates, env.diagnostics, env.stack, env.depth, env.evalExpr, env.enclosing, env.state),
          env.file,
          at < 0 ? 0 : at,
          env.diagnostics,
        );
      }, (offset, length, message) => env.diagnostics.push(errorAt(env.file, offset, length, message, "D2T034")));
      if (taken.end > to) break;
      pushPiece(taken.piece, map(i));
      i = taken.end;
      continue;
    }
    if (text[i] === "#") {
      if (env.expandComments && liveComment(text, i)) {
        const line = expandHashComment(text, i, to, map, (call) => {
          const at = map(call.nameAt);
          return release(
            applyCall(call, map, env.params, env.file, env.templates, env.diagnostics, env.stack, env.depth, env.evalExpr, env.enclosing, env.state),
            env.file,
            at < 0 ? 0 : at,
            env.diagnostics,
          );
        }, env.state, env.file, env.diagnostics);
        pushPiece(line.piece, map(i));
        i = line.end;
        continue;
      }
      while (i < to && text[i] !== "\n") {
        out.push(text[i]);
        origin.push(map(i));
        i++;
      }
      continue;
    }
    if (text[i] === '"' || text[i] === "'") {
      const quoted = expandQuoted(text, i, map, (call) => {
        const at = map(call.nameAt);
        return release(
          applyCall(call, map, env.params, env.file, env.templates, env.diagnostics, env.stack, env.depth, env.evalExpr, env.enclosing, env.state),
          env.file,
          at < 0 ? 0 : at,
          env.diagnostics,
        );
      });
      if (quoted.end > to) break;
      pushPiece(quoted.piece, map(i));
      i = quoted.end;
      continue;
    }
    if (isForKeyword(text, i)) {
      const piece = expandFor(text, i, map, env);
      pushPiece(piece, map(i));
      const loop = readLoop(text, i);
      i = loop && loop.end <= to ? loop.end : i + 5;
      continue;
    }
    if (isIfKeyword(text, i)) {
      const piece = expandIf(text, i, map, env);
      pushPiece(piece, map(i));
      const form = readIf(text, i);
      i = form && form.end <= to ? form.end : i + 4;
      continue;
    }
    const stray = strayControl(text, i);
    if (stray && stray.end <= to) {
      const atEnd = map(i);
      reportOnce(env, atEnd < 0 ? 0 : atEnd, Math.max(1, stray.end - i), stray.message, stray.code);
      i = stray.end;
      continue;
    }
    if (text.startsWith("[[", i)) {
      const call = readCall(text, i);
      if (call && call.end <= to) {
        const phAt = map(i);
        const raw = applyCall(call, map, env.params, env.file, env.templates, env.diagnostics, env.stack, env.depth, env.evalExpr, env.enclosing, env.state);
        const atPiece = map(i);
        const piece = release(raw, env.file, atPiece < 0 ? 0 : atPiece, env.diagnostics);
        const wrapped = valueBlock(text, i, call.end, piece);
        if (wrapped) {
          for (let k = 0; k < wrapped.gap && out.length; k++) {
            out.pop();
            origin.pop();
          }
          pushPiece(wrapped.piece, phAt < 0 ? 0 : phAt);
        } else pushPiece(env.reindentCalls ? reindent(piece, indentAt(text, i)) : piece, phAt < 0 ? 0 : phAt);
        i = call.end;
        continue;
      }
    }
    out.push(text[i] ?? "");
    origin.push(map(i));
    i++;
  }
  return { text: out.join(""), origin };
}

function holeOf(name: string, signature: Param[]): Param | "unknown" | null {
  if (/^[1-9][0-9]*$/.test(name)) {
    const n = Number(name);
    return signature[n - 1] ?? "unknown";
  }
  return signature.find((param) => param.name === name) ?? null;
}

function defaultPiece(param: Param): Piece {
  const text = presentValue(param.defaultText ?? "");
  const at = param.defaultAt ?? -1;
  return { text, origin: Array.from(text, () => at), hole: true };
}

function markHole(piece: Piece): Piece {
  return piece.hole ? piece : { ...piece, hole: true };
}

function stamp(piece: Piece, path: string): Piece {
  return piece.path ? piece : { ...piece, path };
}

/** Positional arguments fill free indexes. `name:value` binds only when `signature` is set. */
function bindArguments(
  args: Arg[],
  signature: Param[] | null,
  templateName: string,
  note: (arg: Arg, message: string) => void,
): Arg[] {
  const used = new Set<number>();
  const placed: Arg[] = [];
  const pending: Arg[] = [];
  for (const arg of args) {
    if (signature && arg.label) {
      const param = signature.find((item) => item.name === arg.label);
      if (!param) {
        note(arg, `Unknown parameter [[${arg.label}]] in "${templateName}"`);
        continue;
      }
      placed.push({ ...arg, index: param.index });
      continue;
    }
    if (signature && arg.named != null && arg.named > signature.length) {
      note(arg, `Unknown parameter [[${arg.named}]] in "${templateName}"`);
      continue;
    }
    if (!signature && arg.label) {
      pending.push({ ...arg, text: arg.literal, at: arg.literalAt });
      continue;
    }
    if (arg.named != null) {
      placed.push(arg);
      continue;
    }
    pending.push(arg);
  }
  for (const arg of placed) used.add(arg.index);
  let next = 1;
  for (const arg of pending) {
    while (used.has(next)) next++;
    placed.push({ ...arg, index: next });
    used.add(next);
    next++;
  }
  return placed;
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
  evalExpr: EvalExpr,
  enclosing: Param[] | null,
  state: ExpandState,
): Piece {
  const blockEnd = endBlockString(arg.text, 0);
  if (blockEnd === arg.text.length && blockTag(arg.text, 0) === "calc") {
    const expanded = expandCalcBlock(arg.text, 0, blockEnd, (index) => map(arg.at + index), (call) => {
      const at = map(arg.at + call.nameAt);
      return release(applyCall(call, (index) => map(arg.at + index), params, source, templates, diagnostics, stack, depth, evalExpr, enclosing, state), source, at < 0 ? 0 : at, diagnostics);
    });
    const expr = calcBlockExpr(expanded.text);
    const at = map(arg.at);
    if (expr) {
      const literal = evalExpr(expr, at);
      if (literal !== null) return { text: literal, origin: Array.from(literal, () => at) };
    }
    return expanded;
  }
  const call = readCall(arg.text, 0);
  if (call && call.end === arg.text.length) {
    return applyCall(call, (index) => map(arg.at + index), params, source, templates, diagnostics, stack, depth, evalExpr, enclosing, state);
  }
  const structured = parseValueAt(arg.text, 0);
  if (structured && skipHspaceEnd(arg.text, structured.end) === arg.text.length) {
    const at = map(arg.at);
    return dataPiece(structured.value, "", at < 0 ? 0 : at);
  }
  const shown = presentValue(arg.text);
  if (shown === arg.text) {
    const origin: number[] = [];
    for (let k = 0; k < arg.text.length; k++) origin.push(map(arg.at + k));
    return { text: arg.text, origin };
  }
  const at = map(arg.at);
  return { text: shown, origin: Array.from(shown, () => at) };
}

function makeEval(source: string): EvalExpr {
  let scope: CalcScope | null | undefined;
  return (expr) => {
    if (scope === null) return null;
    if (!scope) {
      try {
        scope = rootCalcScope(source);
      } catch {
        scope = null;
        return null;
      }
    }
    try {
      return formatCalcValue(evaluate(expr, scope));
    } catch {
      return null;
    }
  };
}

/** The language tag of a block string, such as `calc` in `|calc ...|`. Empty when there is none. */
function unterminatedCalc(source: string, i: number): string {
  const fence = source.startsWith("||", i) ? "||" : "|";
  return `Unterminated |calc block; add the closing ${fence}`;
}

function calcClosed(source: string, start: number, end: number): boolean {
  const fence = source.startsWith("||", start) ? "||" : "|";
  let at = end;
  while (at > start && (source[at - 1] === " " || source[at - 1] === "\t")) at--;
  return source.slice(at - fence.length, at) === fence;
}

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
    if (escapedHole(text, i)) {
      chars.push("[", "[");
      origin.push(map(i), map(i + 1));
      i += 3;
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

/** The [[if]]/[[for]] scanner skips quotes, so these markers stay text inside a string. */
function isQuotedMarker(source: string, at: number): boolean {
  return (
    isIfKeyword(source, at) ||
    isElsifKeyword(source, at) ||
    isElseKeyword(source, at) ||
    isEndKeyword(source, at) ||
    isForKeyword(source, at)
  );
}

function escapedHole(source: string, i: number): boolean {
  return source[i] === "\\" && source.startsWith("[[", i + 1);
}

/** A `#>` comment: the first non-space after `#` is `>`. */
function liveComment(source: string, hash: number): boolean {
  let i = hash + 1;
  while (source[i] === " " || source[i] === "\t") i++;
  return source[i] === ">";
}

/** Break a `"""` inside a value so it cannot close the surrounding block comment. */
function shieldBlockQuotes(piece: Piece): Piece {
  if (!piece.text.includes('"""')) return piece;
  let text = "";
  const origin: number[] = [];
  for (let i = 0; i < piece.text.length; ) {
    if (piece.text.startsWith('"""', i)) {
      text += '""\\"';
      const at = piece.origin[i + 2] ?? piece.origin[i] ?? -1;
      origin.push(piece.origin[i] ?? -1, piece.origin[i + 1] ?? -1, at, at);
      i += 3;
      continue;
    }
    text += piece.text[i] ?? "";
    origin.push(piece.origin[i] ?? -1);
    i++;
  }
  return { ...piece, text, origin };
}

function takeBlockComment(
  text: string,
  at: number,
  map: (index: number) => number,
  expand: (call: Call) => Piece,
  fail: (offset: number, length: number, message: string) => void,
): { piece: Piece; end: number } {
  const close = text.indexOf('"""', at + 3);
  const closed = close >= 0;
  const innerEnd = closed ? close : text.length;
  if (!closed) fail(map(at) < 0 ? 0 : map(at), 3, 'Unterminated """');
  const chars: string[] = [];
  const origin: number[] = [];
  const pushChar = (ch: string, o: number) => {
    chars.push(ch);
    origin.push(o);
  };
  const pushSafe = (piece: Piece, fallback: number) => {
    const safe = shieldBlockQuotes(piece);
    for (let c = 0; c < safe.text.length; c++) {
      chars.push(safe.text[c] ?? "");
      origin.push(safe.origin[c] ?? fallback);
    }
  };
  for (let c = 0; c < 3; c++) pushChar(text[at + c] ?? '"', map(at + c));
  let i = at + 3;
  while (i < innerEnd) {
    if (escapedHole(text, i)) {
      pushChar("[", map(i));
      pushChar("[", map(i + 1));
      i += 3;
      continue;
    }
    const block = endBlockString(text, i);
    if (block > i && block <= innerEnd) {
      while (i < block) {
        pushChar(text[i] ?? "", map(i));
        i++;
      }
      continue;
    }
    if (text.startsWith("[[", i)) {
      const call = readCall(text, i);
      if (call && call.end <= innerEnd) {
        pushSafe(expand(call), map(i));
        i = call.end;
        continue;
      }
    }
    pushChar(text[i] ?? "", map(i));
    i++;
  }
  if (closed) {
    for (let c = 0; c < 3; c++) pushChar(text[close + c] ?? '"', map(close + c));
  }
  return { piece: { text: chars.join(""), origin }, end: closed ? close + 3 : text.length };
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
    if (isQuotedMarker(text, i)) {
      chars.push(text[i]);
      origin.push(map(i));
      i++;
      continue;
    }
    if (escapedHole(text, i)) {
      chars.push("[", "[");
      origin.push(map(i), map(i + 1));
      i += 3;
      continue;
    }
    if (text.startsWith("[[", i)) {
      const call = readCall(text, i);
      if (call) {
        let piece = expand(call);
        if (piece.hole) {
          const value = piece.text;
          if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
            piece = { text: value.slice(1, -1), origin: piece.origin.slice(1, -1), hole: true };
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
  if (/^[1-9][0-9]*$/.test(id.name) && source[id.end] === ".") {
    const rest = readPath(source, id.end + 1);
    if (!rest) return null;
    i = skipHspace(source, rest.end);
    if (!source.startsWith("]]", i)) return null;
    return { name: `${id.name}.${rest.path}`, nameAt: id.at, args: null, end: i + 2 };
  }
  if (source[id.end] === ".") {
    const path = readPath(source, id.at);
    if (!path) return null;
    i = skipHspace(source, path.end);
    if (!source.startsWith("]]", i)) return null;
    return { name: path.path, nameAt: id.at, args: null, end: i + 2 };
  }
  i = skipHspace(source, id.end);
  if (source.startsWith("]]", i)) return { name: id.name, nameAt: id.at, args: null, end: i + 2 };
  if (source[i] !== ",") return null;
  const args: Arg[] = [];
  const used = new Set<number>();
  let next = 1;
  while (source[i] === ",") {
    i = skipHspace(source, i + 1);
    const arg = readArg(source, i);
    if (!arg) return null;
    let index = arg.named;
    if (index == null && !arg.label) {
      while (used.has(next)) next++;
      index = next++;
      used.add(index);
    } else if (index != null) used.add(index);
    args.push({
      text: arg.text,
      at: arg.at,
      index: index ?? 0,
      named: arg.named,
      label: arg.label,
      labelAt: arg.labelAt,
      literal: arg.literal,
      literalAt: arg.literalAt,
    });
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

function readArg(source: string, i: number): {
  text: string;
  at: number;
  end: number;
  named: number | null;
  label: string | null;
  labelAt: number;
  literal: string;
  literalAt: number;
} | null {
  const rawAt = i;
  let named: number | null = null;
  let label: string | null = null;
  let labelAt = i;
  let valueAt = i;
  const numbered = /^([1-9][0-9]*):/.exec(source.slice(i));
  const word = numbered ? null : /^([A-Za-z_][A-Za-z0-9_-]*):/.exec(source.slice(i));
  if (numbered) {
    named = Number(numbered[1]);
    valueAt = skipHspace(source, i + numbered[0].length);
  } else if (word) {
    label = word[1];
    labelAt = i;
    valueAt = skipHspace(source, i + word[0].length);
  }
  if (valueAt !== i && (source[valueAt] === "," || source.startsWith("]]", valueAt) || source[valueAt] === "\n" || !source[valueAt])) {
    return null;
  }
  if (source[valueAt] === '"' || source[valueAt] === "'") {
    const end = endQuote(source, valueAt);
    if (end <= valueAt + 1 || source[end - 1] !== source[valueAt]) return null;
    return packed(source.slice(valueAt, end), valueAt, end, end);
  }
  const block = endBlockString(source, valueAt);
  if (block > valueAt) return packed(source.slice(valueAt, block), valueAt, block, block);
  const start = valueAt;
  i = valueAt;
  let depth = 0;
  while (i < source.length) {
    if (source[i] === "\\" && source.startsWith("[[", i + 1)) {
      i += 3;
      continue;
    }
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
  return packed(source.slice(start, end), start, i, end);

  function packed(text: string, at: number, end: number, literalEnd: number) {
    return {
      text,
      at,
      end,
      named,
      label,
      labelAt,
      literal: source.slice(rawAt, literalEnd),
      literalAt: rawAt,
    };
  }
}

/**
 * A `#` comment inside a loop or template body. `[[...]]` expands through the
 * same holes as everywhere else, then newlines are flattened so the value
 * stays on this line. `"""` blocks are not comments here; their placeholders
 * still use the ordinary expansion path.
 */
function expandHashComment(
  text: string,
  at: number,
  limit: number,
  map: (index: number) => number,
  expand: (call: Call) => Piece,
  state: ExpandState,
  file: string,
  diagnostics: Diagnostic[],
): { piece: Piece; end: number } {
  const chars: string[] = [];
  const origin: number[] = [];
  const pushChar = (ch: string, o: number) => {
    chars.push(ch);
    origin.push(o);
  };
  const pushFlat = (piece: Piece, fallback: number) => {
    const flat = flattenNewlines(piece);
    for (let c = 0; c < flat.text.length; c++) {
      chars.push(flat.text[c] ?? "");
      origin.push(flat.origin[c] ?? fallback);
    }
  };
  let i = at;
  while (i < limit && text[i] !== "\n") {
    const keyEnd = commentKeywordEnd(text, i, limit);
    if (keyEnd > i) {
      while (i < keyEnd) {
        pushChar(text[i] ?? "", map(i));
        i++;
      }
      continue;
    }
    if (escapedHole(text, i)) {
      pushChar("[", map(i));
      pushChar("[", map(i + 1));
      i += 3;
      continue;
    }
    if (text.startsWith("[[", i)) {
      const call = readCall(text, i);
      if (call && call.end <= limit && !text.slice(i, call.end).includes("\n")) {
        const reportAt = map(call.nameAt);
        const where = reportAt < 0 ? 0 : reportAt;
        if (chargeCommentSub(state, file, where, Math.max(1, call.name.length), diagnostics)) {
          pushFlat(expand(call), where);
        }
        i = call.end;
        continue;
      }
    }
    pushChar(text[i] ?? "", map(i));
    i++;
  }
  return { piece: { text: chars.join(""), origin }, end: i };
}

/** `[[for]]`, `[[if]]`, and `[[end]]` stay text inside a comment. */
function commentKeywordEnd(text: string, at: number, limit: number): number {
  if (
    !(
      isForKeyword(text, at) ||
      isIfKeyword(text, at) ||
      isElsifKeyword(text, at) ||
      isElseKeyword(text, at) ||
      isEndKeyword(text, at)
    )
  ) {
    return at;
  }
  const nl = text.indexOf("\n", at);
  const stop = nl >= 0 && nl < limit ? nl : limit;
  const close = text.indexOf("]]", at);
  if (close >= 0 && close + 2 <= stop) return close + 2;
  return stop;
}

function chargeCommentSub(
  state: ExpandState,
  file: string,
  at: number,
  length: number,
  diagnostics: Diagnostic[],
): boolean {
  if (state.budget.expansionError) return false;
  if (state.budget.expansions >= MAX_LOOP_EXPANSIONS) {
    state.budget.expansionError = true;
    diagnostics.push(errorAt(file, at, length, `Expansions exceed ${MAX_LOOP_EXPANSIONS}`, "D2T005"));
    return false;
  }
  state.budget.expansions++;
  return true;
}

/** One line, so a substituted value cannot end the `#` comment and inject D2. */
function flattenNewlines(piece: Piece): Piece {
  if (!piece.text.includes("\n") && !piece.text.includes("\r")) return piece;
  let text = "";
  const origin: number[] = [];
  for (let i = 0; i < piece.text.length; i++) {
    const ch = piece.text[i] ?? "";
    if (ch === "\r") {
      text += " ";
      origin.push(piece.origin[i] ?? -1);
      if (piece.text[i + 1] === "\n") i++;
      continue;
    }
    if (ch === "\n") {
      text += " ";
      origin.push(piece.origin[i] ?? -1);
      continue;
    }
    text += ch;
    origin.push(piece.origin[i] ?? -1);
  }
  return { text, origin };
}

/**
 * A value with spaces or other special characters is one id, so it is quoted.
 * A dotted path of identifiers stays unquoted so D2 reads a container path.
 * Numbers, `${...}`, and block strings stay as written.
 */
function presentValue(text: string): string {
  if (!text) return text;
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) return text;
  if (text.startsWith("|")) return text;
  if (/^\$\{[^}]*\}$/.test(text)) return text;
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(text)) return text;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) return text;
  if (isDottedIdentPath(text)) return text;
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** `c1.app1` and `c1.app-1.api_2`. Not `1.5`, `a.1`, `a..b`, `.a`, or `a.`. */
function isDottedIdentPath(text: string): boolean {
  const parts = text.split(".");
  return parts.length >= 2 && parts.every((part) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(part));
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
    if (i >= end - 1) break;
    const block = endBlockString(source, i);
    if (block > i) {
      i = block;
      continue;
    }
    if (source[i] === '"' || source[i] === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (source.startsWith("${", i)) {
      i = skipSubstitution(source, i);
      continue;
    }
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
    if (source[i] === "[") {
      i = skipNest(source, i, "[", "]");
      continue;
    }
    if (source[i] !== "{") {
      while (i < end - 1 && source[i] !== "\n" && source[i] !== ";" && source[i] !== "}") i++;
      continue;
    }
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
    let params: Param[] | null = null;
    if (source[i] === "(") {
      const sig = readSignature(source, i, key.name, diagnostics);
      params = sig.params;
      i = skipHspace(source, sig.end);
    }
    if (source[i] === ":") {
      i++;
      i = skipGap(source, i);
    }
    if (source[i] !== "{") continue;
    const bodyEnd = matchBrace(source, i);
    if (templates.has(key.name)) {
      diagnostics.push(errorAt(source, nameAt, key.name.length, `Duplicate template "${key.name}"`, "D2T045"));
    } else {
      const body = takeBody(source, i + 1, bodyEnd - 1);
      templates.set(key.name, {
        name: key.name,
        text: body.text,
        origin: body.origin,
        at: nameAt,
        params,
        bodyStart: i + 1,
        bodyEnd: bodyEnd - 1,
      });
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

function skipNest(source: string, open: number, left: string, right: string): number {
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
  return i;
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

function skipSubstitution(source: string, i: number): number {
  if (!source.startsWith("${", i)) return i;
  let depth = 1;
  i += 2;
  while (i < source.length && depth > 0) {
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
    else if (source[i] === "}") depth--;
    if (depth === 0) return i + 1;
    i++;
  }
  return i;
}

function readSignature(
  source: string,
  open: number,
  template: string,
  diagnostics: Diagnostic[],
): { params: Param[]; end: number } {
  let i = open + 1;
  const params: Param[] = [];
  const seen = new Set<string>();
  const finish = (end: number) => ({ params, end });
  while (i < source.length) {
    i = skipNoise(source, i);
    if (source[i] === ")") return finish(i + 1);
    const id = readIdentAt(source, i);
    if (!id) {
      diagnostics.push(errorAt(source, Math.min(i, source.length - 1), 1, `Invalid template signature for "${template}"`, "D2T046"));
      const close = source.indexOf(")", i);
      return finish(close < 0 ? i : close + 1);
    }
    i = skipHspace(source, id.end);
    let defaultText: string | undefined;
    let defaultAt: number | undefined;
    if (source[i] === "=") {
      i = skipHspace(source, i + 1);
      const value = readDefault(source, i);
      if (!value) diagnostics.push(errorAt(source, i, 1, `Parameter "${id.name}" needs a default value`, "D2T047"));
      else {
        defaultText = value.text;
        defaultAt = value.at;
        i = skipHspace(source, value.end);
      }
    }
    if (seen.has(id.name)) {
      diagnostics.push(errorAt(source, id.end - id.name.length, id.name.length, `Duplicate parameter "${id.name}" in "${template}"`, "D2T048"));
    } else {
      seen.add(id.name);
      params.push({ name: id.name, index: params.length + 1, defaultText, defaultAt });
    }
    if (source[i] === ",") {
      i++;
      continue;
    }
    if (source[i] === ")") return finish(i + 1);
    diagnostics.push(errorAt(source, i, 1, `Invalid template signature for "${template}"`, "D2T046"));
    const close = source.indexOf(")", i);
    return finish(close < 0 ? i : close + 1);
  }
  diagnostics.push(errorAt(source, open, 1, `Invalid template signature for "${template}"`, "D2T046"));
  return finish(i);
}

function readDefault(source: string, i: number): { text: string; at: number; end: number } | null {
  if (source[i] === '"' || source[i] === "'") {
    const end = endQuote(source, i);
    if (end <= i + 1 || source[end - 1] !== source[i]) return null;
    return { text: source.slice(i, end), at: i, end };
  }
  if (source[i] === "|") {
    const block = endBlockString(source, i);
    if (block > i) return { text: source.slice(i, block), at: i, end: block };
  }
  const start = i;
  while (i < source.length && source[i] !== "," && source[i] !== ")" && source[i] !== "\n" && source[i] !== "#") i++;
  let end = i;
  while (end > start && (source[end - 1] === " " || source[end - 1] === "\t")) end--;
  if (end <= start) return null;
  return { text: source.slice(start, end), at: start, end: i };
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
  return blockStringEnd(source, i);
}

function inside(source: string, start: number, end: number, cuts: Cut[]): string {
  let out = "";
  for (let i = start; i < end; i++) {
    if (cuts.some((c) => i >= c.start && i < c.end)) continue;
    out += source[i];
  }
  return out;
}

export function retargetLoopOffset(
  offset: number,
  loops: LoopSpan[],
  headers: { start: number; end: number }[],
): { offset: number; length: number | null } {
  for (const header of headers) {
    if (offset >= header.start && offset < header.end) return { offset, length: null };
  }
  let best: LoopSpan | undefined;
  for (const span of loops) {
    if (!span.repeated || offset < span.bodyStart || offset >= span.bodyEnd) continue;
    if (!best || span.bodyEnd - span.bodyStart <= best.bodyEnd - best.bodyStart) best = span;
  }
  if (!best) return { offset, length: null };
  return { offset: best.header, length: Math.max(1, best.headerEnd - best.header) };
}

function collapseLoopDiagnostics(
  diags: Diagnostic[],
  loops: LoopSpan[],
  headers: { start: number; end: number }[],
): Diagnostic[] {
  const seen = new Set<string>();
  const out: Diagnostic[] = [];
  for (const diag of diags) {
    const placed = retargetLoopOffset(diag.offset, loops, headers);
    const offset = placed.offset;
    const length = placed.length ?? diag.length;
    if (placed.length != null) {
      const key = `${offset}\0${diag.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(offset === diag.offset && length === diag.length ? diag : { ...diag, offset, length });
  }
  return out;
}

function errorAt(source: string, offset: number, length: number, message: string, code: string): Diagnostic {
  const p = locate(source, offset);
  return { severity: "error", code, message, line: p.line, column: p.column, offset, length };
}

export function locate(source: string, offset: number): { line: number; column: number } {
  return locateOffset(source, offset);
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
  /** `step-slot(from, to, row=0)` when the template declares names. */
  signature?: string;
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
      params: extra.params ?? null,
      bodyStart: -1,
      bodyEnd: -1,
    });
  }
  const sites: TemplateSite[] = [];
  const state = freshState(source);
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
        const owner = templateAt(found.templates, i);
        if (call.args === null && call.name.includes(".")) {
          i = call.end;
          continue;
        }
        if (!isParamHole(call, owner) && !isLoopBinding(source, call) && !/^[0-9]+$/.test(call.name)) {
          if (state.budget.expansionError || state.budget.byteError) break;
          const local: Diagnostic[] = [];
          const piece = applyCall(call, (n) => n, [], source, found.templates, local, [], 0, () => null, null, state);
          const def = found.templates.get(call.name);
          sites.push({
            start: i,
            end: call.end,
            name: call.name,
            nameAt: call.nameAt,
            definition: def?.nameAt ?? def?.at ?? -1,
            file: def?.file,
            expanded: piece.text,
            signature: signatureLabel(call.name, def?.params ?? null),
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
  const found = collect(source, []);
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
        const owner = templateAt(found.templates, i);
        if (call.args === null && call.name.includes(".")) {
          i = call.end;
          continue;
        }
        if (!isParamHole(call, owner) && !isLoopBinding(source, call) && !/^[0-9]+$/.test(call.name)) {
          const def = found.templates.get(call.name);
          const bound = bindArguments(call.args ?? [], def?.params ?? null, call.name, () => {});
          spans.push({
            name: call.name,
            nameAt: call.nameAt,
            args: bound.map((arg) => ({
              index: arg.index,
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

export interface NamedTemplate {
  name: string;
  at: number;
  file?: string;
  signature?: string;
  params: { name: string; defaultText?: string }[] | null;
  bodyStart: number;
  bodyEnd: number;
}

export function templateNames(source: string, foreign: ForeignTemplate[] = []): NamedTemplate[] {
  const found = collect(source, []);
  const out = [...found.templates.values()].map((tpl) => ({
    name: tpl.name,
    at: tpl.at,
    file: undefined as string | undefined,
    signature: signatureLabel(tpl.name, tpl.params),
    params: publishParams(tpl.params),
    bodyStart: tpl.bodyStart,
    bodyEnd: tpl.bodyEnd,
  }));
  for (const extra of foreign) {
    if (out.some((tpl) => tpl.name === extra.name)) continue;
    out.push({
      name: extra.name,
      at: extra.nameAt,
      file: extra.file,
      signature: signatureLabel(extra.name, extra.params ?? null),
      params: publishParams(extra.params ?? null),
      bodyStart: -1,
      bodyEnd: -1,
    });
  }
  return out;
}

function publishParams(params: Param[] | null): { name: string; defaultText?: string }[] | null {
  if (!params) return null;
  return params.map((param) => ({ name: param.name, defaultText: param.defaultText }));
}

function signatureLabel(name: string, params: Param[] | null): string | undefined {
  if (!params) return undefined;
  const list = params
    .map((param) => (param.defaultText !== undefined ? `${param.name}=${param.defaultText}` : param.name))
    .join(", ");
  return `${name}(${list})`;
}

function templateAt(templates: Map<string, Template>, offset: number): Template | undefined {
  let found: Template | undefined;
  for (const tpl of templates.values()) {
    if (tpl.bodyStart < 0 || offset < tpl.bodyStart || offset >= tpl.bodyEnd) continue;
    if (!found || tpl.bodyEnd - tpl.bodyStart < found.bodyEnd - found.bodyStart) found = tpl;
  }
  return found;
}

function isParamHole(call: Call, owner: Template | undefined): boolean {
  if (!owner?.params || call.args !== null) return false;
  const root = call.name.split(".")[0] ?? call.name;
  return holeOf(root, owner.params) !== null;
}

function isLoopBinding(source: string, call: Call): boolean {
  if (call.args !== null) return false;
  const root = call.name.split(".")[0] ?? call.name;
  return bindingsAt(source, call.nameAt).has(root);
}

export interface PeeledTemplate {
  name: string;
  text: string;
  at: number;
  origin: number[];
  params: Param[] | null;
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
    templates: [...found.templates.values()].map((tpl) => ({
      name: tpl.name,
      text: tpl.text,
      at: tpl.at,
      origin: tpl.origin,
      params: tpl.params,
    })),
    diagnostics,
    cuts,
  };
}

/** A marker that does not occur in `source`, so user text cannot look like a placeholder. */
function absentSentinel(source: string): string {
  for (let n = 0; ; n++) {
    const sentinel = `d2t${n.toString(36)}m`;
    if (!source.includes(sentinel)) return sentinel;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$*+?.()|[\]{}]/g, "\\$&");
}

/**
 * Replace `[[...]]` calls with tokens `d2 fmt` will not rewrite.
 * d2 fmt treats `#` inside a call as a comment and turns `"#c4552a"` into `" # c4552a"`.
 */
export function maskTemplateCalls(source: string): { text: string; slots: string[]; sentinel: string } {
  const sentinel = absentSentinel(source);
  const slots: string[] = [];
  let out = "";
  const take = (start: number, end: number) => {
    const token = `${sentinel}${slots.length}e`;
    slots.push(source.slice(start, end));
    return token;
  };
  for (const tok of lex(source)) {
    if (tok.kind === "hole" || (tok.kind === "comment" && liveCommentMarker(source, tok.start, tok.end))) {
      out += take(tok.start, tok.end);
      continue;
    }
    if (tok.kind === "string") {
      out += maskQuoted(source, tok.start, tok.end, take);
      continue;
    }
    out += source.slice(tok.start, tok.end);
  }
  return { text: out, slots, sentinel };
}

/** `#>` or `# >`: d2 fmt inserts a space and would change the compiled comment text. */
function liveCommentMarker(source: string, start: number, end: number): boolean {
  if (source[start] !== "#") return false;
  let i = start + 1;
  while (i < end && (source[i] === " " || source[i] === "\t")) i++;
  return i < end && source[i] === ">";
}

/** A quoted string, with holes inside it masked. The quote marks stay. */
function maskQuoted(source: string, start: number, end: number, take: (start: number, end: number) => string): string {
  let out = "";
  let i = start;
  while (i < end) {
    if (source.startsWith("[[", i)) {
      const header = controlHeaderEnd(source, i);
      const call = callSpan(source, i);
      const hole = header > i ? header : call;
      if (hole > i && hole <= end) {
        out += take(i, hole);
        i = hole;
        continue;
      }
    }
    if (source[i] === "\\") {
      out += source.slice(i, Math.min(end, i + 2));
      i += 2;
      continue;
    }
    out += source[i];
    i++;
  }
  return out;
}

/** One pass. The replacer return value is inserted literally, so restored text is not scanned again. */
export function unmaskTemplateCalls(formatted: string, slots: string[], sentinel: string): string | null {
  const re = new RegExp(`${escapeRegExp(sentinel)}(\\d+)e`, "g");
  const seen = new Set<number>();
  let ok = true;
  const text = formatted.replace(re, (full, digits: string) => {
    if (!/^\d+$/.test(digits)) {
      ok = false;
      return full;
    }
    const n = Number(digits);
    const value = slots[n];
    if (value === undefined) {
      ok = false;
      return full;
    }
    seen.add(n);
    return value;
  });
  if (!ok || seen.size !== slots.length) return null;
  return text;
}
