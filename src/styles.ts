import { attachCodes, type CompileResult, type Diagnostic } from "./compiler.ts";
import { isReadSuspend } from "./read-suspend.ts";
import { loadImports, parseD2, resolveImportPath, type Board, type BoardModel } from "./d2-board.ts";
import { readReasonText, readResolved, withinRoots, type Host } from "./host.ts";
import type { ReadFile } from "./imports.ts";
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
import { sheetScope } from "./sheet-vars.ts";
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
    if (isReadSuspend(err)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...result,
      ok: false,
      diagnostics: attachCodes([...result.diagnostics, issue("error", `stylesheet: ${message}`, 1, 1)]),
    };
  }
  const diagnostics = attachCodes([...result.diagnostics, ...out.diagnostics]);
  const ok = result.ok && !out.diagnostics.some((item) => item.severity === "error");
  const dependencies = unique([...(result.dependencies ?? result.imports), ...result.imports, ...out.stylesheets]);
  const sameDeps = sameList(result.dependencies ?? result.imports, dependencies);
  if (out.d2 === result.d2 && diagnostics.length === result.diagnostics.length && ok === result.ok && sameDeps) return result;
  return { ...result, d2: out.d2, diagnostics, ok, dependencies };
}

function runStylePass(d2: string, input: StylePassInput): PassResult {
  const omit = !!input.filename?.endsWith(".d2t");
  const model = parseD2(d2, { omitStyleSyntax: omit });
  if (input.filename && (input.host || input.readFile)) {
    const reader = input.host ? (file: string) => readResolved(input.host as Host, file) : (input.readFile as ReadFile);
    const resolve = (from: string, spec: string) => locateSpec(input.host, from, spec);
    loadImports(model, reader, input.filename, resolve);
  }
  const diagnostics: Diagnostic[] = [...model.diagnostics];
  const importScopes = assignImports(input.source ?? "", input.filename, input.readFile, input.host);
  const stylesheets: string[] = [];

  const rootRules = scopeFor(model.boards[0], null, input, importScopes, diagnostics, stylesheets, d2);
  for (const rule of rootRules.rules) {
    if (rule.error) diagnostics.push(ruleIssue(rule));
  }

  const painted = new Map<number, Painted>();
  const base = model.boards[0];
  if (base) {
    paintTree(model, base, emptyView(), new Map(), rootRules, input, importScopes, diagnostics, stylesheets, painted, d2);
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
  diagram: string,
): void {
  const scope = board.kind === "base" ? inherited : scopeFor(board, inherited, input, importScopes, diagnostics, stylesheets, diagram);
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
    paintTree(model, step.item, snap, snap.classDefs, parentRules, input, importScopes, diagnostics, stylesheets, painted, diagram);
    const paintedStep = painted.get(step.index);
    carried = paintedStep ? cloneView(paintedStep.view) : snap;
    carriedRules = paintedStep?.scope ?? parentRules;
  }
  for (const child of rest) {
    const at = child.item.span?.start ?? 0;
    if (child.item.kind === "layer") {
      const blank = emptyView();
      blank.classDefs = fullClasses;
      paintTree(model, child.item, blank, fullClasses, scope, input, importScopes, diagnostics, stylesheets, painted, diagram);
      continue;
    }
    const snap = snapshotAt(board, layer ? emptyView() : entry, at, layer, useParserEdges);
    paintTree(model, child.item, snap, snap.classDefs, scope, input, importScopes, diagnostics, stylesheets, painted, diagram);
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
  diagram: string,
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
      const abs = locateSpec(input.host, input.filename, ref.spec);
      if (!abs) {
        diagnostics.push(issue("warning", `stylesheet: Cannot read "${ref.spec}": ${readReasonText("outside")}`, 1, 1));
        continue;
      }
      files.push({ file: abs, origin: "import", optional: false });
    }
  }
  if (board.kind === "base" && input.filename && !input.skipSiblingD2css) {
    files.push({ file: siblingD2css(input.filename), origin: "sibling", optional: true });
  }
  const chosen: { file: string; origin: RuleOrigin; optional: boolean }[] = [];
  const indexOfFile = new Map<string, number>();
  for (const item of files) {
    if (inheritedFiles.has(item.file)) continue;
    const at = indexOfFile.get(item.file);
    if (at == null) {
      indexOfFile.set(item.file, chosen.length);
      chosen.push(item);
      continue;
    }
    // An explicit import of a file already queued as a sibling still has to warn.
    if (chosen[at]?.optional && !item.optional) chosen[at] = { ...chosen[at], optional: false };
  }
  const loaded = readStylesheets(chosen, input.host ? (file) => readResolved(input.host as Host, file) : input.readFile);
  bindSheetValues(loaded.rules, loaded.defaults, diagram);
  for (const warning of loaded.warnings) {
    diagnostics.push(issue("warning", `stylesheet: ${warning.message}`, 1, 1));
  }
  for (const file of loaded.watch) stylesheets.push(file);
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

function bindSheetValues(rules: StyleRule[], defaults: readonly import("./sheet-vars.ts").SheetDefault[], diagram: string): void {
  const scope = sheetScope(diagram, defaults);
  for (const problem of scope.problems) {
    rules.push({
      selector: "vars",
      declarations: [],
      origin: "sibling",
      file: problem.file,
      line: problem.line,
      column: problem.column,
      error: problem.message,
    });
  }
  for (const rule of rules) {
    if (rule.origin === "file" || rule.error || !rule.file) continue;
    try {
      rule.declarations = rule.declarations.map((decl) => ({
        ...decl,
        value: scope.resolve(decl.value, {
          line: decl.line ?? rule.line ?? 1,
          column: decl.column ?? rule.column ?? 1,
          file: rule.file ?? "",
        }),
      }));
    } catch (err) {
      const line = err instanceof Error && "line" in err && typeof err.line === "number" ? err.line : (rule.line ?? 1);
      const column = err instanceof Error && "column" in err && typeof err.column === "number" ? err.column : (rule.column ?? 1);
      rule.error = err instanceof Error ? err.message : String(err);
      rule.line = line;
      rule.column = column;
      rule.declarations = [];
    }
  }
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
 * `.d2t` spreads in source, keyed by the board they were written in.
 * An empty key is the root. The board parser owns the location, so numeric
 * and quoted board keys count. A spread inside an imported file stays in the
 * scope that imported it, including spreads that file reaches in turn.
 */
export function assignImports(source: string, filename: string | undefined, readFile?: ReadFile, host?: Host): Map<string, string[]> {
  const byScope = new Map<string, string[]>();
  if (!filename) return byScope;
  walkSpreads(source, filename, "", readFile, host, byScope, new Set());
  return byScope;
}

function locateSpec(host: Host | undefined, from: string, spec: string): string | null {
  if (!host) return resolveImportPath(from, spec);
  const resolved = host.path.resolve(from, spec);
  if (!host.canRead()) return resolved;
  return withinRoots(host, resolved, spec) ? resolved : null;
}

function walkSpreads(
  text: string,
  filename: string,
  mount: string,
  readFile: ReadFile | undefined,
  host: Host | undefined,
  byScope: Map<string, string[]>,
  stack: Set<string>,
): void {
  if (stack.has(filename)) return;
  const next = new Set(stack);
  next.add(filename);
  const model = parseD2(text);
  for (const board of model.boards) {
    const scope = joinScope(mount, board.name ?? "");
    for (const item of board.imports) {
      if (item.kind !== "spread" || !item.spec.endsWith(".d2t")) continue;
      const abs = locateSpec(host, filename, item.spec);
      if (!abs) continue;
      const list = byScope.get(scope) ?? [];
      if (!list.includes(abs)) list.push(abs);
      byScope.set(scope, list);
      if (next.has(abs)) continue;
      const got = host ? readResolved(host, abs) : readFile?.(abs);
      if (!got || !got.ok || got.text.length > 1_000_000) continue;
      walkSpreads(got.text, abs, scope, readFile, host, byScope, next);
    }
  }
}

function joinScope(mount: string, name: string): string {
  if (!mount) return name;
  if (!name) return mount;
  return `${mount}.${name}`;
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

function issue(severity: Diagnostic["severity"], message: string, line: number, column: number, code = "D2T120"): Diagnostic {
  return { severity, code, message, line, column, offset: 0, length: 1 };
}
