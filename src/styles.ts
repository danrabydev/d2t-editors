import path from "node:path";
import type { CompileResult, Diagnostic } from "./compiler.ts";
import { loadImports, parseD2, type Board, type BoardModel } from "./d2-board.ts";
import { applyRules, type StyleWrite } from "./style-apply.ts";
import { formatStyleChunk, stripStyleSpans } from "./style-block.ts";
import {
  cloneView,
  classesAt,
  compose,
  connCollisionKey,
  connRef,
  connsFromEdges,
  emptyView,
  materialize,
  shapeRef,
  type LiveConn,
  type LiveShape,
  type LiveView,
} from "./style-compose.ts";
import { globBlocksEdge, globBlocksNode, isNullLiteral, normalizeProp } from "./d2-board.ts";
import {
  collectRules,
  readStylesheets,
  rulesFromInline,
  siblingD2css,
  type RuleOrigin,
  type StylePassInput,
  type StyleRule,
} from "./style-rules.ts";

export type { StylePassInput };

interface PassResult {
  d2: string;
  diagnostics: Diagnostic[];
  /** Stylesheet files this pass tried to read, plus sibling sheets of imported diagrams. */
  stylesheets: string[];
}

interface ScopeRules {
  rules: StyleRule[];
  files: string[];
}

interface Painted {
  view: LiveView;
  /** Property values a reader of this board sees, keyed by shape path or connection id. */
  visible: Map<string, Map<string, Visible>>;
  writes: StyleWrite[];
  scope: ScopeRules;
}

interface Visible {
  value: string | null;
  source: "author" | "glob" | "rule" | "class" | "unset";
}

/**
 * Style pass over finished plain D2. Root and layer boards get every matching
 * write. Scenarios and steps get only what changed from the board they inherit.
 * Zero writes and zero strips leave the text byte for byte unchanged.
 */
export function applyStylePass(d2: string, input: StylePassInput = {}): string {
  return runStylePass(d2, input).d2;
}

/** Runs the style pass on a compile result. Stylesheet paths are added to `dependencies`. */
export function styledResult(result: CompileResult, input: StylePassInput = {}): CompileResult {
  let out: PassResult;
  try {
    out = runStylePass(result.d2, { ...input, imports: input.imports ?? result.imports });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...result,
      ok: false,
      diagnostics: [...result.diagnostics, issue("error", `stylesheet: ${message}`, 1, 1)],
    };
  }
  const diagnostics = [...result.diagnostics, ...out.diagnostics];
  const ok = result.ok && !out.diagnostics.some((item) => item.severity === "error");
  const dependencies = unique([...(result.dependencies ?? result.imports), ...result.imports, ...out.stylesheets]);
  const sameDeps = sameList(result.dependencies ?? result.imports, dependencies);
  if (out.d2 === result.d2 && diagnostics.length === result.diagnostics.length && ok === result.ok && sameDeps) return result;
  return { ...result, d2: out.d2, diagnostics, ok, dependencies };
}

function runStylePass(d2: string, input: StylePassInput): PassResult {
  const omit = !!input.filename?.endsWith(".d2t");
  const model = parseD2(d2, { omitStyleSyntax: omit });
  if (input.readFile && input.filename) loadImports(model, input.readFile, input.filename);
  const diagnostics: Diagnostic[] = [...model.diagnostics];
  const importScopes = assignImports(input.source ?? "", input.filename, input.imports ?? []);
  const stylesheets: string[] = [];

  const rootRules = scopeFor(model.boards[0], null, input, importScopes, diagnostics, stylesheets);
  for (const rule of rootRules.rules) {
    if (rule.error) diagnostics.push(ruleIssue(rule));
  }

  const painted = new Map<number, Painted>();
  const base = model.boards[0];
  if (base) {
    paintTree(model, base, emptyView(), new Map(), rootRules, input, importScopes, diagnostics, stylesheets, painted);
  }
  if (model.firstBoardAt != null && base && rootContentAfter(base, model.firstBoardAt)) {
    const at = lineOf(d2, model.firstBoardAt);
    diagnostics.push(
      issue(
        "warning",
        "stylesheet: root content after the first board is invisible to boards written before it",
        at.line,
        at.column,
      ),
    );
  }
  const stripped = omit || model.strips.length ? stripStyleSpans(d2, model.strips) : d2;
  return { d2: placeWrites(stripped, d2, model, painted), diagnostics, stylesheets };
}

function paintTree(
  model: BoardModel,
  board: Board,
  entry: LiveView,
  entryClasses: ReadonlyMap<string, FieldList>,
  inherited: ScopeRules,
  input: StylePassInput,
  importScopes: Map<string, string[]>,
  diagnostics: Diagnostic[],
  stylesheets: string[],
  painted: Map<number, Painted>,
): void {
  const scope = board.kind === "base" ? inherited : scopeFor(board, inherited, input, importScopes, diagnostics, stylesheets);
  for (const rule of scope.rules) {
    if (!rule.error || board.kind === "base") continue;
    if (inherited?.rules.includes(rule)) continue;
    diagnostics.push(ruleIssue(rule));
  }
  const layer = board.kind === "layer";
  const useParserEdges = board.kind === "base" && !board.edgeOps.some((op) => op.kind === "delete");
  const full = compose(board, layer ? emptyView() : entry, Number.POSITIVE_INFINITY, layer);
  if (layer) full.classDefs = classesAt(board, -1, entryClasses);
  if (useParserEdges) full.conns = connsFromEdges(board.edges);
  const composed = materialize(full, board.kind, board.name);
  const ruleWrites = applyRulesOn(composed.board, scope.rules);
  const visible = visibleMap(full, composed.board, ruleWrites);
  const baseVisible =
    board.kind === "scenario" || board.kind === "step"
      ? paintVisible(entry, inherited?.rules ?? [], board.kind, board.name)
      : new Map<string, Map<string, Visible>>();
  const writes =
    board.kind === "scenario" || board.kind === "step"
      ? diffWrites(entry, full, visible, baseVisible, composed.collisions, diagnostics, board)
      : emitFull(full, ruleWrites, composed.collisions, diagnostics, board);
  painted.set(model.boards.indexOf(board), { view: full, visible, writes, scope });

  const children = model.boards
    .map((item, index) => ({ item, index }))
    .filter((item) => item.item.parent === model.boards.indexOf(board) && item.item.span);
  const steps = children.filter((item) => item.item.kind === "step").sort((a, b) => (a.item.span?.start ?? 0) - (b.item.span?.start ?? 0));
  const rest = children.filter((item) => item.item.kind !== "step").sort((a, b) => (a.item.span?.start ?? 0) - (b.item.span?.start ?? 0));
  let carried: LiveView | null = null;
  let carriedRules: ScopeRules | null = null;
  const fullClasses = classesAt(board, -1, layer ? entryClasses : entry.classDefs);
  for (const step of steps) {
    const at = step.item.span?.start ?? 0;
    const snap: LiveView = carried ?? snapshotAt(board, layer ? emptyView() : entry, at, layer, useParserEdges);
    if (!carried && layer) snap.classDefs = classesAt(board, at, entryClasses);
    const parentRules: ScopeRules = carriedRules ?? scope;
    paintTree(model, step.item, snap, snap.classDefs, parentRules, input, importScopes, diagnostics, stylesheets, painted);
    const paintedStep = painted.get(step.index);
    carried = paintedStep ? cloneView(paintedStep.view) : snap;
    carriedRules = paintedStep?.scope ?? parentRules;
  }
  for (const child of rest) {
    const at = child.item.span?.start ?? 0;
    if (child.item.kind === "layer") {
      const blank = emptyView();
      blank.classDefs = fullClasses;
      paintTree(model, child.item, blank, fullClasses, scope, input, importScopes, diagnostics, stylesheets, painted);
      continue;
    }
    const snap = snapshotAt(board, layer ? emptyView() : entry, at, layer, useParserEdges);
    paintTree(model, child.item, snap, snap.classDefs, scope, input, importScopes, diagnostics, stylesheets, painted);
  }
}

function snapshotAt(board: Board, entry: LiveView, before: number, layer: boolean, parserEdges: boolean): LiveView {
  const snap = compose(board, layer ? emptyView() : entry, before, layer);
  if (parserEdges) snap.conns = connsFromEdges(board.edges.filter((edge) => edge.offset < before));
  return snap;
}

function paintVisible(view: LiveView, rules: readonly StyleRule[], kind: Board["kind"], name: string | null): Map<string, Map<string, Visible>> {
  const composed = materialize(view, kind, name);
  return visibleMap(view, composed.board, applyRulesOn(composed.board, rules));
}

type FieldList = import("./d2-board.ts").Field[];

function scopeFor(
  board: Board | undefined,
  inherited: ScopeRules | null,
  input: StylePassInput,
  importScopes: Map<string, string[]>,
  diagnostics: Diagnostic[],
  stylesheets: string[],
): ScopeRules {
  if (!board) return { rules: [], files: [] };
  if (board.kind === "base" && inherited) return inherited;
  const inheritedFiles = new Set(inherited?.files ?? []);
  const files: { file: string; origin: RuleOrigin; optional: boolean }[] = [];
  const scopeKey = board.name ?? "";
  if (board.kind === "base") {
    for (const file of input.imports ?? []) {
      if ((importScopes.get(scopeKey) ?? []).includes(file) || !placedImport(importScopes, file)) {
        files.push({ file: siblingD2css(file), origin: "import", optional: true });
      }
    }
    for (const file of importScopes.get(scopeKey) ?? []) files.push({ file: siblingD2css(file), origin: "import", optional: true });
  } else {
    for (const file of importScopes.get(scopeKey) ?? []) files.push({ file: siblingD2css(file), origin: "import", optional: true });
  }
  if (input.filename) {
    for (const ref of board.stylesheets) {
      const abs = path.resolve(path.dirname(input.filename), ref.spec);
      files.push({ file: abs, origin: "import", optional: false });
    }
  }
  if (board.kind === "base" && input.filename && !input.skipSiblingD2css) {
    files.push({ file: siblingD2css(input.filename), origin: "sibling", optional: true });
  }
  const chosen: { file: string; origin: RuleOrigin; optional: boolean }[] = [];
  const local = new Set<string>();
  for (const item of files) {
    if (inheritedFiles.has(item.file) || local.has(item.file)) continue;
    local.add(item.file);
    chosen.push(item);
  }
  const loaded = readStylesheets(chosen, input.readFile);
  for (const warning of loaded.warnings) {
    diagnostics.push(issue("warning", `stylesheet: ${warning.message}`, 1, 1));
  }
  for (const item of chosen) stylesheets.push(item.file);
  let inline: StyleRule[] = [];
  if (board.kind === "base") {
    inline = collectRules({ boards: [board], imports: board.imports, diagnostics: [], strips: [], firstBoardAt: null }, input).filter(
      (rule) => rule.origin === "file",
    );
  }
  else inline = rulesFromInline(board.inlineStyles, input.filename);
  const rules = [...(inherited?.rules ?? []), ...loaded.rules, ...inline];
  return { rules, files: [...inheritedFiles, ...chosen.map((item) => item.file)] };
}

function placedImport(scopes: Map<string, string[]>, file: string): boolean {
  for (const [key, list] of scopes) {
    if (!key) continue;
    if (list.includes(file)) return true;
  }
  return false;
}

function applyRulesOn(board: Board, rules: readonly StyleRule[]): StyleWrite[] {
  const model: BoardModel = { boards: [board], imports: [], diagnostics: [], strips: [], firstBoardAt: null };
  return applyRules(model, rules);
}

function emitFull(
  view: LiveView,
  writes: readonly StyleWrite[],
  collisions: Set<string>,
  diagnostics: Diagnostic[],
  board: Board,
): StyleWrite[] {
  const out: StyleWrite[] = [];
  const warned = new Set<string>();
  for (const write of writes) {
    const conn = view.conns.find((item) => connRef(item) === write.target);
    if (conn && collisions.has(connCollisionKey(conn))) {
      if (!warned.has(write.target)) {
        warned.add(write.target);
        diagnostics.push(issue("warning", collisionMessage(write.target, board), 1, 1));
      }
      continue;
    }
    out.push(write);
  }
  return out;
}

function diffWrites(
  base: LiveView,
  current: LiveView,
  visible: Map<string, Map<string, Visible>>,
  baseVisible: Map<string, Map<string, Visible>>,
  collisions: Set<string>,
  diagnostics: Diagnostic[],
  board: Board,
): StyleWrite[] {
  const out: StyleWrite[] = [];
  const warned = new Set<string>();
  for (const shape of current.shapes.values()) {
    const key = shapeKey(shape.path);
    diffTarget(out, shapeRef(shape.path), visible.get(key), baseVisible.get(key));
  }
  for (const conn of current.conns) {
    const target = connRef(conn);
    if (collisions.has(connCollisionKey(conn))) {
      if (!warned.has(target)) {
        warned.add(target);
        diagnostics.push(issue("warning", collisionMessage(target, board), 1, 1));
      }
      continue;
    }
    const baseConn = base.conns.find((item) => item.id === conn.id);
    diffTarget(out, target, visible.get(connKey(conn)), baseConn ? baseVisible.get(connKey(baseConn)) : undefined);
  }
  return out;
}

/** A write to emit, or nothing when the board already shows this value. `null` clears a rule. */
function diffProp(current: Visible, base: Visible): string | undefined {
  if (current.source === "author" || current.source === "glob") return undefined;
  if (current.source === "rule") {
    if (base.value === current.value && base.source !== "unset") return undefined;
    return current.value ?? undefined;
  }
  if (current.source === "class") {
    if (base.source === "rule" && base.value !== current.value && current.value) return current.value;
    return undefined;
  }
  if (base.source === "rule") return "null";
  return undefined;
}

function diffTarget(out: StyleWrite[], target: string, current: Map<string, Visible> | undefined, base: Map<string, Visible> | undefined): void {
  const props = new Set<string>([...(current?.keys() ?? []), ...(base?.keys() ?? [])]);
  for (const prop of props) {
    const cur = current?.get(prop) ?? { value: null, source: "unset" as const };
    const prev = base?.get(prop) ?? { value: null, source: "unset" as const };
    const value = diffProp(cur, prev);
    if (value === undefined) continue;
    out.push({ target, property: prop, value });
  }
}

function shapeKey(path: string): string {
  return `shape:${path.toLowerCase()}`;
}

function connKey(conn: LiveConn): string {
  return `conn:${conn.id}`;
}

function visibleMap(view: LiveView, board: Board, writes: readonly StyleWrite[]): Map<string, Map<string, Visible>> {
  const byTarget = new Map<string, Map<string, string>>();
  for (const write of writes) {
    let props = byTarget.get(write.target);
    if (!props) {
      props = new Map();
      byTarget.set(write.target, props);
    }
    props.set(write.property, write.value);
  }
  const out = new Map<string, Map<string, Visible>>();
  for (const shape of view.shapes.values()) {
    const node = board.byPath.get(shape.path.toLowerCase());
    const rules = byTarget.get(shapeRef(shape.path)) ?? new Map<string, string>();
    out.set(shapeKey(shape.path), propsOf(shape.fields, shape.classes, view.classDefs, rules, (prop) => (node ? globBlocksNode(board, node, prop) : false)));
  }
  for (const conn of view.conns) {
    const edge = board.edges.find((item) => item.from === conn.from && item.to === conn.to && item.direction === conn.direction && item.index === conn.index && item.seq === conn.id);
    const rules = byTarget.get(connRef(conn)) ?? new Map<string, string>();
    out.set(connKey(conn), propsOf(conn.fields, conn.classes, view.classDefs, rules, (prop) => (edge ? globBlocksEdge(board, edge, prop) : false)));
  }
  return out;
}

function propsOf(
  fields: readonly { path: string; value: string }[],
  classes: readonly string[],
  classDefs: ReadonlyMap<string, FieldList>,
  rules: ReadonlyMap<string, string>,
  blocked: (prop: string) => boolean,
): Map<string, Visible> {
  const props = new Set<string>([...fields.map((field) => field.path), ...rules.keys()]);
  for (const name of classes) {
    for (const field of classDefs.get(name.toLowerCase()) ?? []) props.add(field.path);
  }
  const out = new Map<string, Visible>();
  for (const prop of props) {
    const author = fields.find((field) => field.path === prop);
    if (author) {
      out.set(prop, { value: isNullLiteral(author.value) ? null : author.value.trim(), source: "author" });
      continue;
    }
    if (blocked(prop)) {
      out.set(prop, { value: null, source: "glob" });
      continue;
    }
    const rule = rules.get(prop);
    if (rule) {
      out.set(prop, { value: rule, source: "rule" });
      continue;
    }
    const fromClass = classValue(classes, classDefs, prop);
    if (fromClass) {
      out.set(prop, { value: fromClass, source: "class" });
      continue;
    }
    out.set(prop, { value: null, source: "unset" });
  }
  return out;
}

function classValue(classes: readonly string[], classDefs: ReadonlyMap<string, FieldList>, prop: string): string | null {
  let value: string | null = null;
  for (const name of classes) {
    const field = (classDefs.get(name.toLowerCase()) ?? []).find((item) => item.path === normalizeProp(prop) && item.value.trim() && !isNullLiteral(item.value));
    if (field) value = field.value.trim();
  }
  return value;
}

function collisionMessage(target: string, board: Board): string {
  const where = board.name ?? "root";
  return `stylesheet: ${target} is more than one connection in ${where}; that write was skipped`;
}

function rootContentAfter(board: Board, at: number): boolean {
  if (board.nodes.some((node) => node.offset > at)) return true;
  if (board.edges.some((edge) => edge.offset > at)) return true;
  if (board.globs.some((glob) => glob.offset > at)) return true;
  return false;
}

interface Slot {
  at: number;
  writes: StyleWrite[];
}

function placeWrites(stripped: string, original: string, model: BoardModel, painted: Map<number, Painted>): string {
  const inserts: Slot[] = [];
  const shift = deletionShift(original, model.strips);
  for (const [index, paint] of painted) {
    const board = model.boards[index];
    if (!board || !paint.writes.length) continue;
    if (board.kind === "base") {
      const tops = keywordStarts(original, model);
      inserts.push(...slotsFor(paint.writes, paint.view, tops, original.length));
      continue;
    }
    if (!board.span) continue;
    const nested = [
      ...new Set(
        model.boards
          .filter((item) => item.parent === index && item.keywordAt != null)
          .map((item) => item.keywordAt as number),
      ),
    ].sort((a, b) => a - b);
    inserts.push(...slotsFor(paint.writes, paint.view, nested, board.span.close));
  }
  if (!inserts.length && !model.strips.length) return original;
  const merged = new Map<number, StyleWrite[]>();
  for (const slot of inserts) {
    const at = shift(slot.at);
    const list = merged.get(at) ?? [];
    list.push(...slot.writes);
    merged.set(at, list);
  }
  const points = [...merged.entries()].sort((a, b) => b[0] - a[0]);
  let text = stripped;
  for (const [at, writes] of points) text = insertChunk(text, at, writes);
  return text;
}

/** Offsets of top-level `layers`, `scenarios`, and `steps` keywords. Styles go just above each one. */
function keywordStarts(text: string, model: BoardModel): number[] {
  const cuts: number[] = [];
  if (model.firstBoardAt != null) cuts.push(model.firstBoardAt);
  const re = /^(layers|scenarios|steps)\s*:/gm;
  for (const match of text.matchAll(re)) {
    const at = match.index ?? 0;
    if (!cuts.includes(at)) cuts.push(at);
  }
  return cuts.sort((a, b) => a - b);
}

function insertChunk(text: string, at: number, writes: readonly StyleWrite[]): string {
  const chunk = formatStyleChunk(writes);
  if (!chunk) return text;
  const pos = Math.max(0, Math.min(at, text.length));
  if (pos >= text.length) {
    const base = text.length === 0 || text.endsWith("\n") ? text : `${text}\n`;
    const gap = base.length === 0 || base.endsWith("\n\n") ? "" : "\n";
    return `${base}${gap}${chunk}`;
  }
  const padBefore = pos > 0 && text[pos - 1] !== "\n" ? "\n" : "";
  const padAfter = text[pos] !== "\n" ? "\n" : "";
  return text.slice(0, pos) + padBefore + chunk + padAfter + text.slice(pos);
}

function slotsFor(writes: readonly StyleWrite[], view: LiveView, cuts: readonly number[], fallback: number): Slot[] {
  const offsetOf = new Map<string, number>();
  for (const shape of view.shapes.values()) offsetOf.set(shapeRef(shape.path), shape.offset);
  for (const conn of view.conns) offsetOf.set(connRef(conn), conn.offset);
  const groups = new Map<number, StyleWrite[]>();
  for (const write of writes) {
    const offset = offsetOf.get(write.target) ?? fallback;
    let at = fallback;
    for (const cut of cuts) {
      if (offset < cut) {
        at = cut;
        break;
      }
    }
    const list = groups.get(at) ?? [];
    list.push(write);
    groups.set(at, list);
  }
  return [...groups.entries()].map(([at, group]) => ({ at, writes: group }));
}

function deletionShift(original: string, strips: readonly { start: number; end: number }[]): (pos: number) => number {
  const ordered = [...strips].sort((a, b) => a.start - b.start);
  return (pos) => {
    let shift = 0;
    let cursor = pos;
    for (const strip of ordered) {
      if (strip.end <= pos) {
        let end = strip.end;
        if (original[end] === "\r") end++;
        if (original[end] === "\n") end++;
        if (end <= pos) shift += end - strip.start;
        else cursor = strip.start;
      } else if (strip.start < pos) cursor = strip.start;
    }
    return cursor - shift;
  };
}

/**
 * `.d2t` spreads in source, keyed by the board scope they were written in.
 * An empty key is the root. Transitive spreads follow the file that pulled them in.
 */
export function assignImports(source: string, filename: string | undefined, imports: readonly string[]): Map<string, string[]> {
  const found = filename ? scanSpreads(source, filename) : [];
  const byScope = new Map<string, string[]>();
  const claimed = new Set<string>();
  for (const hit of found) {
    const list = byScope.get(hit.scope) ?? [];
    for (const file of [hit.file, ...hit.nested]) {
      if (claimed.has(file)) continue;
      claimed.add(file);
      list.push(file);
    }
    byScope.set(hit.scope, list);
  }
  const root = byScope.get("") ?? [];
  for (const file of imports) {
    if (claimed.has(file)) continue;
    root.push(file);
  }
  byScope.set("", root);
  return byScope;
}

function scanSpreads(source: string, filename: string): { scope: string; file: string; nested: string[] }[] {
  const out: { scope: string; file: string; nested: string[] }[] = [];
  const stack: { keyword: string; name: string }[] = [];
  let i = 0;
  let depth = 0;
  const scopeOf = () => stack.map((item) => `${item.keyword}.${item.name}`).join(".");
  while (i < source.length) {
    if (source[i] === '"' || source[i] === "'") {
      i = endQuote(source, i);
      continue;
    }
    if (source.startsWith('"""', i)) {
      const close = source.indexOf('"""', i + 3);
      i = close < 0 ? source.length : close + 3;
      continue;
    }
    if (source[i] === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (source[i] === "{") {
      depth++;
      i++;
      continue;
    }
    if (source[i] === "}") {
      depth = Math.max(0, depth - 1);
      if (stack.length && stack[stack.length - 1] && depth < stack.length) stack.pop();
      i++;
      continue;
    }
    if (source.startsWith("...@", i)) {
      const spec = readSpec(source, i + 4);
      if (spec.endsWith(".d2t")) {
        const file = path.resolve(path.dirname(filename), spec);
        out.push({ scope: scopeOf(), file, nested: [] });
      }
      i += 4 + spec.length;
      continue;
    }
    const word = readWord(source, i);
    if (word && (word === "layers" || word === "scenarios" || word === "steps") && depth === stack.length) {
      const name = peekBoardName(source, i + word.length);
      if (name) stack.push({ keyword: word, name });
    }
    i += word ? word.length : 1;
  }
  return out;
}

function readSpec(text: string, index: number): string {
  if (text[index] === '"' || text[index] === "'") {
    const end = endQuote(text, index);
    return unquote(text.slice(index, end));
  }
  let i = index;
  while (i < text.length && /[A-Za-z0-9_./\\-]/.test(text[i] ?? "")) i++;
  return text.slice(index, i);
}

function readWord(text: string, index: number): string {
  if (!/[A-Za-z_]/.test(text[index] ?? "")) return "";
  let i = index + 1;
  while (i < text.length && /[A-Za-z0-9_-]/.test(text[i] ?? "")) i++;
  return text.slice(index, i);
}

function peekBoardName(text: string, index: number): string | null {
  let i = index;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === ":")) i++;
  if (text[i] !== "{") return null;
  i++;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) i++;
  if (text[i] === "#") return null;
  const word = readWord(text, i);
  return word || null;
}

function endQuote(text: string, index: number): number {
  const q = text[index];
  let i = index + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === q) return i + 1;
    if (text[i] === "\n") return i;
    i++;
  }
  return i;
}

function unquote(value: string): string {
  const text = value.trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1);
  }
  return text;
}

function unique(items: string[]): string[] {
  const out: string[] = [];
  for (const item of items) if (!out.includes(item)) out.push(item);
  return out;
}

function sameList(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}

function lineOf(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      column = 1;
    } else column++;
  }
  return { line, column };
}

function ruleIssue(rule: StyleRule): Diagnostic {
  const where = rule.origin === "file" ? "" : rule.file ? `${rule.file}:${rule.line ?? 1}:${rule.column ?? 1}: ` : "";
  return issue("error", `stylesheet: ${where}${rule.error}`, rule.origin === "file" ? (rule.line ?? 1) : 1, rule.origin === "file" ? (rule.column ?? 1) : 1);
}

function issue(severity: Diagnostic["severity"], message: string, line: number, column: number): Diagnostic {
  return { severity, message, line, column, offset: 0, length: 1 };
}
