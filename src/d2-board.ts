/**
 * Plain D2, parsed into one model per board.
 *
 * Nodes keep their path, parent, children, classes, shape, and fields
 * (last write wins, with the declaration offset). Indexes are `byPath`,
 * `byClass`, and `byShape`. Edges remember direction and index.
 * `@file` imports stay as data under their prefix; they are not inlined.
 */

import { decodeEscape, type Diagnostic } from "./compiler.ts";
import type { ReadFile } from "./imports.ts";

/** One authored field. `path` is a normalized dotted name such as `style.fill`. */
export interface Field {
  path: string;
  /** Text after the colon, as written. */
  value: string;
  offset: number;
  glob: boolean;
}

export interface BoardNode {
  path: string;
  parent: string | null;
  children: string[];
  label: string | null;
  /** Byte offset of the statement that created this shape. */
  offset: number;
  /** Class names from the author's `class` field, in order. */
  classes: string[];
  /** Author-written shape. Null when the diagram leaves it unset. */
  shape: string | null;
  /**
   * Shape a selector sees: the author shape, otherwise the last class shape,
   * otherwise `rectangle`. Hyphens and underscores are aliases.
   */
  effectiveShape: string;
  fields: Field[];
  /** Every field write, including ones a later write replaced. Snapshots read this. */
  history: Field[];
  /** Indexes into `board.edges`. */
  inEdges: number[];
  outEdges: number[];
}

export interface BoardEdge {
  from: string;
  to: string;
  /** `<-` is stored as `->` with the endpoints swapped. */
  direction: "->" | "<->" | "--";
  /** Index among the same from, to, and direction, in the order d2 uses. */
  index: number;
  label: string | null;
  classes: string[];
  fields: Field[];
  /** Null when the edge was written as `a -> b`. A number is `(a -> b)[n]`. */
  declaredIndex: number | null;
  /** Byte offset of the edge, or of the import that spread it. */
  offset: number;
  /** Tie-break when two edges share an offset. */
  seq: number;
}

export interface GlobSegment {
  kind: "exact" | "star" | "glob" | "deep" | "global";
  text: string;
}

export interface AuthorGlob {
  /** Container the glob was written in. Empty is the board root. */
  scope: string;
  segments: GlobSegment[];
  global: boolean;
  filters: { negate: boolean; key: string; value: string }[];
  /** Normalized field paths this glob sets. */
  fields: string[];
  edge: null | {
    src: GlobSegment[];
    dir: "->" | "<-" | "<->" | "--";
    dst: GlobSegment[];
    index: number | "*";
  };
  /** When set, the glob applies only to these lowercase paths (an import). */
  only: Set<string> | null;
  /** Byte offset of the glob. */
  offset: number;
}

/** One segment of a board key. `quoted` is true when the author used quotes or a block string. */
export interface BoardNamePart {
  text: string;
  quoted: boolean;
}

/** Where a board's `{ ... }` sits in the text. */
export interface BoardSpan {
  /** Offset of the board key. */
  start: number;
  /** Offset of the opening `{`. */
  open: number;
  /** Offset of the closing `}`. */
  close: number;
}

/** `stylesheet: @file.d2css` recorded on the board that wrote it. */
export interface StylesheetRef {
  spec: string;
  start: number;
  end: number;
  line: number;
  column: number;
}

/**
 * A `stylesheet: { ... }` block or a `$selector` block inside a board.
 * `selector` is empty for a stylesheet block. The body is the brace contents.
 */
export interface InlineStyle {
  selector: string;
  body: string;
  line: number;
  column: number;
}

/** `x: null` removes that shape and its descendants. */
export interface NodeDelete {
  path: string;
  offset: number;
}

/** One connection edit, in source order. Indexed references are not new connections. */
export interface EdgeOp {
  kind: "add" | "delete" | "field";
  from: string;
  to: string;
  direction: BoardEdge["direction"];
  /** Null on a fresh `a -> b`. A number is an indexed reference. */
  index: number | null;
  label: string | null;
  prop: string;
  value: string;
  offset: number;
  seq: number;
}

/** A class body, with the offset of its header. Later classes of the same name replace earlier ones. */
export interface ClassOp {
  name: string;
  fields: Field[];
  offset: number;
}

/** A plain D2 import. Partial imports carry the object path after the file. */
export interface BoardImport {
  kind: "spread" | "regular";
  /** Spread lands here. A regular import is the key that receives the file. */
  prefix: string;
  spec: string;
  file: string;
  partial: string[];
  quoted: boolean;
  /** Byte offset of the import statement. Edges spread here, not after every local edge. */
  offset: number;
}

export interface Board {
  /** Null on the base board. Otherwise `layers.next`, `scenarios.name`, `steps.1`. */
  name: string | null;
  kind: "base" | "layer" | "scenario" | "step";
  /** Index of the parent board in `model.boards`. Null on the base board. */
  parent: number | null;
  /**
   * Key segments of this board, as written under `layers`, `scenarios`, or `steps`.
   * Empty on the base board. A quoted segment keeps `quoted` so a name such as
   * `"scenarios"` is not read as the scenarios keyword.
   */
  nameParts: BoardNamePart[];
  /** Byte offset of this board's key. Null on the base board. */
  nameAt: number | null;
  /** Source order among boards that share a parent. */
  order: number;
  /** Null on the base board. Otherwise the board's braces. */
  span: BoardSpan | null;
  /** Offset of the `layers` / `scenarios` / `steps` keyword that opened this board. */
  keywordAt: number | null;
  nodes: BoardNode[];
  edges: BoardEdge[];
  byPath: Map<string, BoardNode>;
  byClass: Map<string, BoardNode[]>;
  byShape: Map<string, BoardNode[]>;
  globs: AuthorGlob[];
  /** Lowercase class name to the fields in that class body. */
  classDefs: Map<string, Field[]>;
  /** Class bodies in source order, including ones a later body replaced. */
  classOrder: ClassOp[];
  /** Reserved fields written on the board itself (`direction`, a spread file's `shape`). */
  rootFields: Field[];
  imports: BoardImport[];
  /** `stylesheet: @file` imports written in this board, in source order. */
  stylesheets: StylesheetRef[];
  /** Stylesheet blocks and `$selector` blocks written in this board. */
  inlineStyles: InlineStyle[];
  /** Shapes removed with `x: null`. */
  nodeDeletes: NodeDelete[];
  /** Connection adds, deletes, and field writes, in source order. */
  edgeOps: EdgeOp[];
}

export interface BoardModel {
  /** `boards[0]` is the base board. Later boards are layers, scenarios, or steps. */
  boards: Board[];
  imports: BoardImport[];
  diagnostics: Diagnostic[];
  /** Spans of `stylesheet` and `$` blocks, and `stylesheet: @` lines, to delete from this text. */
  strips: { start: number; end: number }[];
  /** Offset of the first `layers`, `scenarios`, or `steps` block on the base board. */
  firstBoardAt: number | null;
}

export interface ParseOptions {
  /**
   * Drop a root `stylesheet` block and root `$selector` blocks from the model
   * and record them in `strips`. Used for compiled `.d2t` output.
   */
  omitStyleSyntax?: boolean;
}

const RESERVED = new Set([
  "shape",
  "style",
  "class",
  "label",
  "icon",
  "tooltip",
  "link",
  "near",
  "width",
  "height",
  "direction",
  "constraint",
  "top",
  "left",
  "grid-rows",
  "grid-columns",
  "grid-gap",
  "grid-map",
  "vertical-gap",
  "horizontal-gap",
  "layout",
]);

const KEYWORDS = new Set(["vars", "classes", "layers", "scenarios", "steps"]);

/** `sql_table` and `sql-table` are the same shape. Comparison is lowercase. */
export function canonicalShape(name: string): string {
  return unquote(name).trim().toLowerCase().replaceAll("_", "-");
}

/** `style.fill` and `Style.Fill` are one path. */
export function normalizeProp(prop: string): string {
  return prop
    .split(".")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .join(".");
}

export function parseD2(d2: string, options: ParseOptions = {}): BoardModel {
  const board = emptyBoard(null, "base");
  const model: BoardModel = { boards: [board], imports: board.imports, diagnostics: [], strips: [], firstBoardAt: null };
  const scan = new Scan(d2, model, options.omitStyleSyntax === true);
  scan.parseEntries(board, null, "map", null, options.omitStyleSyntax === true);
  finalize(board);
  for (const extra of model.boards) {
    if (extra !== board) finalize(extra);
  }
  return model;
}

/**
 * Read `@file` imports into `board` under their prefix.
 * A partial import keeps that object's subtree. Missing files are skipped.
 * The diagram text is not rewritten.
 */
export function loadImports(
  model: BoardModel,
  readFile: ReadFile,
  fromFile: string,
  resolve: (from: string, spec: string) => string | null = (from, spec) => resolveImportPath(from, spec),
): void {
  const board = model.boards[0];
  if (!board) return;
  absorbImports(board, readFile, fromFile, new Set(), 0, model.diagnostics, resolve);
  finalize(board);
}

export function globBlocksNode(board: Board, node: BoardNode, prop: string): boolean {
  const want = normalizeProp(prop);
  for (const glob of board.globs) {
    if (glob.edge || !glob.fields.includes(want)) continue;
    if (globMatchesNode(glob, node)) return true;
  }
  return false;
}

export function globBlocksEdge(board: Board, edge: BoardEdge, prop: string): boolean {
  const want = normalizeProp(prop);
  for (const glob of board.globs) {
    if (!glob.edge || !glob.fields.includes(want)) continue;
    if (globMatchesEdge(glob, edge, board)) return true;
  }
  return false;
}

function emptyBoard(name: string | null, kind: Board["kind"]): Board {
  return {
    name,
    kind,
    parent: null,
    nameParts: [],
    nameAt: null,
    order: 0,
    span: null,
    keywordAt: null,
    nodes: [],
    edges: [],
    byPath: new Map(),
    byClass: new Map(),
    byShape: new Map(),
    globs: [],
    classDefs: new Map(),
    classOrder: [],
    rootFields: [],
    imports: [],
    stylesheets: [],
    inlineStyles: [],
    nodeDeletes: [],
    edgeOps: [],
  };
}

function makeNode(nodePath: string, parent: string | null, offset = 0): BoardNode {
  return {
    path: nodePath,
    parent,
    children: [],
    label: null,
    offset,
    classes: [],
    shape: null,
    effectiveShape: "rectangle",
    fields: [],
    history: [],
    inEdges: [],
    outEdges: [],
  };
}

/** Index shapes and classes. Edge indexes stay as they are, so a composed board can keep D2's holes. */
export function indexBoard(board: Board): void {
  finalize(board, false);
}

function finalize(board: Board, reindex = true): void {
  applyEffective(board);
  const byPath = new Map(board.nodes.map((node) => [node.path.toLowerCase(), node]));
  const drop = new Set<string>();
  for (const node of board.nodes) {
    let parentPath = node.parent;
    const seen = new Set<string>();
    while (parentPath && !seen.has(parentPath.toLowerCase())) {
      seen.add(parentPath.toLowerCase());
      const parent = byPath.get(parentPath.toLowerCase());
      if (!parent) break;
      if (parent.effectiveShape === "sql-table" || parent.effectiveShape === "class") {
        drop.add(node.path.toLowerCase());
        break;
      }
      parentPath = parent.parent;
    }
  }
  if (drop.size) {
    board.nodes = board.nodes.filter((node) => !drop.has(node.path.toLowerCase()));
    board.edges = board.edges.filter(
      (edge) => !drop.has(edge.from.toLowerCase()) && !drop.has(edge.to.toLowerCase()),
    );
  }
  if (reindex) reindexEdges(board);
  rebuild(board);
}

/** Last write of each field whose offset is strictly before `before`. `before < 0` keeps every write. */
export function fieldsBefore(history: readonly Field[], before: number): Field[] {
  const latest = new Map<string, Field>();
  for (const field of history) {
    if (before >= 0 && field.offset >= before) continue;
    latest.set(field.path, field);
  }
  return [...latest.values()];
}

function applyEffective(board: Board): void {
  for (const node of board.nodes) {
    let shape = node.shape;
    if (!shape) {
      for (const name of node.classes) {
        const def = board.classDefs.get(name.toLowerCase());
        const field = def?.find((item) => item.path === "shape" && item.value);
        if (field?.value) shape = unquote(field.value);
      }
    }
    node.effectiveShape = canonicalShape(shape ?? "rectangle");
  }
}

function rebuild(board: Board): void {
  board.byPath = new Map();
  board.byClass = new Map();
  board.byShape = new Map();
  for (const node of board.nodes) {
    node.children = [];
    node.inEdges = [];
    node.outEdges = [];
    board.byPath.set(node.path.toLowerCase(), node);
  }
  for (const node of board.nodes) {
    if (!node.parent) continue;
    const parent = board.byPath.get(node.parent.toLowerCase());
    if (!parent) node.parent = null;
    else parent.children.push(node.path);
  }
  for (const node of board.nodes) {
    for (const name of node.classes) push(board.byClass, name.toLowerCase(), node);
    push(board.byShape, node.effectiveShape, node);
  }
  board.edges.forEach((edge, index) => {
    board.byPath.get(edge.from.toLowerCase())?.outEdges.push(index);
    board.byPath.get(edge.to.toLowerCase())?.inEdges.push(index);
  });
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function ensure(board: Board, parentPath: string, segments: string[], offset = 0): BoardNode {
  let path = parentPath;
  let parent: string | null = parentPath || null;
  let node: BoardNode | undefined = parentPath ? board.byPath.get(parentPath.toLowerCase()) : undefined;
  for (const seg of segments) {
    const next = path ? `${path}.${seg}` : seg;
    const found = board.byPath.get(next.toLowerCase());
    if (found) {
      node = found;
      path = found.path;
      parent = found.path;
      continue;
    }
    const created = makeNode(next, parent, offset);
    board.nodes.push(created);
    board.byPath.set(next.toLowerCase(), created);
    node = created;
    path = next;
    parent = next;
  }
  if (!node) throw new Error("d2 board: empty shape path");
  return node;
}

function setField(node: BoardNode, prop: string, value: string, offset: number): void {
  const fieldPath = normalizeProp(prop);
  const field: Field = { path: fieldPath, value, offset, glob: false };
  node.history.push(field);
  const at = node.fields.findIndex((item) => item.path === fieldPath);
  if (at >= 0) node.fields[at] = field;
  else node.fields.push(field);
  if (fieldPath === "shape") node.shape = isNullLiteral(value) ? null : unquote(value);
  if (fieldPath === "class" || fieldPath === "classes") node.classes = isNullLiteral(value) ? [] : parseClassList(value);
}

/** Unquoted `null`. A quoted `"null"` is a label. */
export function isNullLiteral(value: string | null | undefined): boolean {
  return !!value && value.trim() === "null";
}

function removeNodeTree(board: Board, nodePath: string): void {
  const key = nodePath.toLowerCase();
  const drop = new Set<string>();
  for (const node of board.nodes) {
    const pathKey = node.path.toLowerCase();
    if (pathKey === key || pathKey.startsWith(`${key}.`)) drop.add(pathKey);
  }
  if (!drop.size) return;
  board.nodes = board.nodes.filter((node) => !drop.has(node.path.toLowerCase()));
  board.edges = board.edges.filter((edge) => !drop.has(edge.from.toLowerCase()) && !drop.has(edge.to.toLowerCase()));
  for (const pathKey of drop) board.byPath.delete(pathKey);
}

function setRootField(board: Board, prop: string, value: string, offset: number): void {
  const fieldPath = normalizeProp(prop);
  const field: Field = { path: fieldPath, value, offset, glob: false };
  const at = board.rootFields.findIndex((item) => item.path === fieldPath);
  if (at >= 0) board.rootFields[at] = field;
  else board.rootFields.push(field);
}

function parseClassList(raw: string): string[] {
  const text = raw.trim();
  const inner = text.startsWith("[") ? text.slice(1, text.endsWith("]") ? -1 : undefined) : text;
  return inner
    .split(/[;\n]/)
    .map((part) => unquote(part.trim()))
    .filter(Boolean);
}

function unquote(value: string): string {
  const text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return decodeEscaped(text.slice(1, -1));
  // Single quotes keep backslashes. `b\nb` is four characters, not a newline and not `bnb`.
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1);
  return text;
}

/** Same escapes as `decodeEscape`. A trailing slash stays a slash. */
function decodeEscaped(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      out += decodeEscape(raw[i + 1]);
      i++;
      continue;
    }
    out += raw[i];
  }
  return out;
}

interface Seg {
  text: string;
  /** True when this segment was quoted or written as a block string. */
  quoted?: boolean;
  /** Unescaped `*` in an unquoted segment. A glob is not a board name. */
  glob?: boolean;
}

interface GlobBuild {
  segments: GlobSegment[];
  scope: string;
  filters: AuthorGlob["filters"];
  fields: string[];
  global: boolean;
}

type Mode = "map" | "fields" | "glob" | "classes";

/** A `<` with a source already read, when the next non-space rune is not a statement end. */
function bareLeftArrow(s: string, i: number): boolean {
  let j = i + 1;
  while (s[j] === " " || s[j] === "\t" || s[j] === "\r") j++;
  const c = s[j] ?? "";
  if (!c || "\n;#{}:.(@".includes(c)) return false;
  return true;
}

/** True when `raw` contains a `*` that is not escaped. `\*` is a literal asterisk, not a glob. */
function unescapedStar(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\") {
      i++;
      continue;
    }
    if (raw[i] === "*") return true;
  }
  return false;
}

class Scan {
  private readonly s: string;
  private readonly n: number;
  private i = 0;
  private readonly edgeCount = new Map<string, number>();

  private readonly model: BoardModel;
  /** Offset of the statement currently being read. */
  private mark = 0;
  /** Strip `stylesheet` blocks and `$selector` blocks, including inside boards. */
  private readonly stripStyle: boolean;

  constructor(text: string, model: BoardModel, stripStyle = false) {
    this.s = text;
    this.n = text.length;
    this.model = model;
    this.stripStyle = stripStyle;
  }

  parseEntries(board: Board, node: BoardNode | null, mode: Mode, glob: GlobBuild | null, captureStrips: boolean): void {
    let guard = -1;
    for (;;) {
      this.skipPadding();
      if (this.i >= this.n || this.ch() === "}") break;
      // skipStatement stops on `)` or `]` without consuming them. Bump so the scan cannot stick.
      if (this.i === guard) {
        this.i++;
        continue;
      }
      guard = this.i;
      const start = this.i;
      this.mark = start;
      if (this.s.startsWith("...", this.i)) {
        this.parseSpread(board, node);
        continue;
      }
      if (this.ch() === "&" || this.s.startsWith("!&", this.i)) {
        if (mode === "glob" && glob) this.parseFilter(glob);
        else this.skipStatement();
        this.finishTail();
        continue;
      }
      if (this.ch() === "(") {
        if (!this.parseEdgeGroup(board, node, start)) this.skipStatement();
        continue;
      }
      const key = this.readKeyPath();
      if (!key) {
        this.skipStatement();
        this.finishTail();
        continue;
      }
      const endpoint = this.attachBoardConn(key);
      if (this.parseEdgeChain(board, node, endpoint, start)) continue;
      const head = key.length === 1 ? key[0].text : "";
      const headKey = head.toLowerCase();
      const headBoard = headKey === "layers" || headKey === "scenarios" || headKey === "steps";
      // `layers` inside a shape is a nested shape. Only a board root opens boards.
      if (mode === "map" && KEYWORDS.has(headKey) && key.length === 1 && !(node && headBoard)) {
        this.parseKeyword(board, headKey, start);
        continue;
      }
      // `layers.night:` and `scenarios.quiet:` are boards. A keyword inside a shape stays a shape.
      // `scenarios.*` is a glob, not a board named `*`.
      const dotted = key[0];
      const dottedKey = dotted && !dotted.quoted ? dotted.text.toLowerCase() : "";
      if (
        mode === "map" &&
        !node &&
        key.length > 1 &&
        (dottedKey === "layers" || dottedKey === "scenarios" || dottedKey === "steps") &&
        !key.some((seg) => seg.glob)
      ) {
        this.parseDottedBoard(board, dottedKey, key.slice(1), start);
        continue;
      }
      if (!node && mode === "map" && key.length === 1 && headKey === "stylesheet") {
        if (this.takeStylesheet(board, start)) continue;
      }
      if ((captureStrips || this.stripStyle) && !node && mode === "map" && key.length === 1 && head.startsWith("$")) {
        const dollarTail = this.readTail();
        if (dollarTail.label == null && dollarTail.block) {
          const open = this.i;
          this.consumeOpened(dollarTail);
          const body = this.s.slice(open + 1, Math.max(open + 1, this.i - 1));
          this.finishTail();
          this.model.strips.push({ start, end: this.i });
          if (board.kind !== "base") {
            const at = this.position(start);
            board.inlineStyles.push({ selector: head, body, line: at.line, column: at.column });
          }
          continue;
        }
        this.absorbMap(board, node, key, dollarTail, start);
        continue;
      }
      const tail = this.readTail();
      if (mode === "classes" && node === null) {
        const dummy = makeNode(head, null);
        if (tail.block) this.parseBlock(board, dummy, "fields", null, false);
        board.classDefs.set(head.toLowerCase(), dummy.fields);
        board.classOrder.push({ name: head.toLowerCase(), fields: dummy.fields, offset: this.mark });
        this.finishTail();
        continue;
      }
      if (mode === "glob" && glob) {
        this.absorbGlobEntry(board, glob, key, tail);
        continue;
      }
      if (mode === "fields") {
        this.absorbField(board, node, key, tail);
        continue;
      }
      this.absorbMap(board, node, key, tail, start);
    }
  }

  private absorbMap(board: Board, node: BoardNode | null, key: Seg[], tail: Tail, start: number): void {
    const globAt = key.findIndex((seg) => seg.text.includes("*"));
    const fieldAt = key.findIndex((seg) => RESERVED.has(seg.text.toLowerCase()) && !seg.text.includes("*"));
    if (globAt >= 0 && (fieldAt < 0 || globAt < fieldAt)) {
      const pattern = fieldAt < 0 ? key : key.slice(0, fieldAt);
      const built = this.startGlob(node, pattern);
      if (fieldAt >= 0 && tail.label != null) built.fields.push(normalizeProp(key.slice(fieldAt).map((seg) => seg.text).join(".")));
      if (tail.block) this.parseBlock(board, null, "glob", built, false);
      if (built.fields.length) board.globs.push(this.finishGlob(built, start));
      this.finishTail();
      return;
    }
    if (fieldAt === 0) {
      const prop = key.map((seg) => seg.text).join(".");
      if (tail.block) {
        if (node) this.parseFieldTree(node, prop);
        else {
          const holder = makeNode("", null);
          this.parseFieldTree(holder, prop);
          for (const field of holder.fields) setRootField(board, field.path, field.value, field.offset);
        }
      } else if (tail.label != null) {
        if (node) setField(node, prop, tail.label, start);
        else setRootField(board, prop, tail.label, start);
      }
      this.finishTail();
      return;
    }
    if (fieldAt > 0) {
      const target = ensure(board, node?.path ?? "", key.slice(0, fieldAt).map((seg) => seg.text), start);
      const prop = key.slice(fieldAt).map((seg) => seg.text).join(".");
      if (tail.label != null) setField(target, prop, tail.label, start);
      if (tail.block) this.parseFieldTree(target, prop);
      this.finishTail();
      return;
    }
    const shapePath = joinPath(node?.path ?? "", key.map((seg) => seg.text).join("."));
    if (isNullLiteral(tail.label) && !tail.block) {
      board.nodeDeletes.push({ path: shapePath, offset: start });
      removeNodeTree(board, shapePath);
      this.finishTail();
      return;
    }
    const target = ensure(board, node?.path ?? "", key.map((seg) => seg.text), start);
    if (tail.label != null) {
      if (tail.label.startsWith("@")) {
        const spec = readImportSpec(tail.label);
        if (spec) {
          board.imports.push({
            kind: "regular",
            prefix: target.path,
            spec: spec.spec,
            file: spec.file,
            partial: spec.partial,
            quoted: spec.quoted,
            offset: start,
          });
        } else target.label = tail.label;
      } else target.label = unquote(tail.label);
    }
    if (tail.block) this.parseBlock(board, target, "map", null, false);
    this.finishTail();
  }

  private absorbField(board: Board, node: BoardNode | null, key: Seg[], tail: Tail): void {
    const prop = key.map((seg) => seg.text).join(".");
    if (!node) {
      this.consumeOpened(tail);
      return;
    }
    if (tail.block) this.parseFieldTree(node, prop);
    else if (tail.label != null) setField(node, prop, tail.label, this.i);
    this.finishTail();
  }

  private absorbGlobEntry(board: Board, glob: GlobBuild, key: Seg[], tail: Tail): void {
    const globAt = key.findIndex((seg) => seg.text.includes("*"));
    if (globAt >= 0) {
      const nested = this.startGlob(null, key);
      nested.segments = [...glob.segments, ...nested.segments];
      nested.filters = [...glob.filters, ...nested.filters];
      nested.scope = glob.scope;
      nested.global = glob.global || nested.global;
      if (tail.block) this.parseBlock(board, null, "glob", nested, false);
      if (nested.fields.length) board.globs.push(this.finishGlob(nested, this.mark));
      this.finishTail();
      return;
    }
    const prop = key.map((seg) => seg.text).join(".");
    if (tail.block) {
      const dummy = makeNode("", null);
      this.parseFieldTree(dummy, prop);
      for (const field of dummy.fields) if (!glob.fields.includes(field.path)) glob.fields.push(field.path);
    } else if (tail.label != null) {
      const fieldPath = normalizeProp(prop);
      if (!glob.fields.includes(fieldPath)) glob.fields.push(fieldPath);
    }
    this.finishTail();
  }

  /** Read a `{ ... }` that is a nested field map, prefixing `prop`. */
  private parseFieldTree(node: BoardNode, prop: string): void {
    if (this.ch() !== "{") return;
    this.i++;
    for (;;) {
      this.skipPadding();
      if (this.i >= this.n || this.ch() === "}") break;
      const key = this.readKeyPath();
      if (!key) {
        this.skipStatement();
        continue;
      }
      const tail = this.readTail();
      const child = `${prop}.${key.map((seg) => seg.text).join(".")}`;
      if (tail.block) this.parseFieldTree(node, child);
      else if (tail.label != null) setField(node, child, tail.label, this.i);
      this.finishTail();
    }
    if (this.ch() === "}") this.i++;
  }

  /**
   * `stylesheet: @file` is always an import. A `stylesheet: { ... }` block is
   * stripped when style syntax is omitted, and kept as rules on a nested board.
   * Returns true when the entry was consumed.
   */
  private takeStylesheet(board: Board, start: number): boolean {
    const tail = this.readTail();
    const at = this.position(start);
    if (tail.label && /^\s*@/.test(tail.label)) {
      const spec = unquote(tail.label.trim().replace(/^@/, "")).trim();
      this.consumeOpened(tail);
      this.finishTail();
      board.stylesheets.push({ spec, start, end: this.i, line: at.line, column: at.column });
      this.model.strips.push({ start, end: this.i });
      return true;
    }
    if (tail.block && (this.stripStyle || board.kind !== "base")) {
      const open = this.i;
      this.consumeOpened(tail);
      const body = this.s.slice(open + 1, Math.max(open + 1, this.i - 1));
      this.finishTail();
      this.model.strips.push({ start, end: this.i });
      if (board.kind !== "base") board.inlineStyles.push({ selector: "", body, line: at.line, column: at.column });
      return true;
    }
    if (this.stripStyle || board.kind !== "base") {
      this.consumeOpened(tail);
      this.finishTail();
      this.model.strips.push({ start, end: this.i });
      return true;
    }
    this.absorbMap(board, null, [{ text: "stylesheet" }], tail, start);
    return true;
  }

  private position(offset: number): { line: number; column: number } {
    let line = 1;
    let column = 1;
    for (let i = 0; i < offset && i < this.n; i++) {
      if (this.s[i] === "\n") {
        line++;
        column = 1;
      } else column++;
    }
    return { line, column };
  }

  private parseKeyword(board: Board, keyword: string, headerStart: number): void {
    const tail = this.readTail();
    if (keyword === "vars") {
      this.consumeOpened(tail);
      this.finishTail();
      return;
    }
    if (keyword === "classes") {
      if (tail.block) this.parseBlock(board, null, "classes", null, false);
      this.finishTail();
      return;
    }
    if (board.kind === "base" && this.model.firstBoardAt == null) this.model.firstBoardAt = headerStart;
    if (!tail.block) {
      this.finishTail();
      return;
    }
    this.i++;
    this.fillBoardGroup(board, keyword, headerStart);
  }

  /** Boards inside `{ ... }` of `layers`, `scenarios`, or `steps`. The caller has consumed `{`. */
  private fillBoardGroup(board: Board, keyword: string, headerStart: number): void {
    const kind = keyword === "layers" ? "layer" : keyword === "scenarios" ? "scenario" : "step";
    let order = this.model.boards.filter((item) => item.parent === this.model.boards.indexOf(board)).length;
    for (;;) {
      this.skipPadding();
      if (this.i >= this.n || this.ch() === "}") break;
      const keyStart = this.i;
      const key = this.readKeyPath();
      if (!key) {
        this.skipStatement();
        continue;
      }
      const afterKey = this.i;
      this.hspace();
      // `a -> *` is a connection in this board group, not a board named `a`.
      if (this.matchArrow(true)) {
        this.i = keyStart;
        this.skipStatement();
        this.finishTail();
        continue;
      }
      this.i = afterKey;
      // `*` and `a*` spread across boards. They are not boards.
      if (key.some((seg) => seg.glob)) {
        const globTail = this.readTail();
        this.consumeOpened(globTail);
        this.finishTail();
        continue;
      }
      const nameParts = key.map((seg) => ({ text: seg.text, quoted: seg.quoted === true }));
      const name = nameParts.map((seg) => seg.text).join(".");
      const childTail = this.readTail();
      const sub = emptyBoard(board.name ? `${board.name}.${keyword}.${name}` : `${keyword}.${name}`, kind);
      sub.nameParts = nameParts;
      sub.nameAt = keyStart;
      sub.parent = this.model.boards.indexOf(board);
      sub.keywordAt = headerStart;
      sub.order = order;
      order++;
      noteBoardImport(sub, childTail.label, keyStart);
      this.model.boards.push(sub);
      if (childTail.block) {
        const open = this.i;
        this.parseBlock(sub, null, "map", null, this.stripStyle);
        sub.span = { start: keyStart, open, close: this.i - 1 };
      }
      this.finishTail();
    }
    if (this.ch() === "}") this.i++;
    this.finishTail();
  }

  /** `layers.night:` and `layers.a.scenarios.b:` at a board root. The block belongs to that board. */
  private parseDottedBoard(board: Board, keyword: string, rest: Seg[], headerStart: number): void {
    const tail = this.readTail();
    const kind = keyword === "layers" ? "layer" : keyword === "scenarios" ? "scenario" : "step";
    if (board.kind === "base" && this.model.firstBoardAt == null) this.model.firstBoardAt = headerStart;
    // `steps.s1.scenarios: { s2: { x } }` opens scenario boards inside step s1.
    // The trailing keyword is not part of the step's name.
    const last = rest[rest.length - 1];
    const trailing = last && !last.quoted && !last.glob ? last.text.toLowerCase() : "";
    if ((trailing === "layers" || trailing === "scenarios" || trailing === "steps") && rest.length > 1 && tail.block) {
      const parent = this.addNamedBoard(board, kind, rest.slice(0, -1), headerStart);
      this.i++;
      this.fillBoardGroup(parent, trailing, headerStart);
      return;
    }
    this.addNamedBoard(board, kind, rest, headerStart, tail);
  }

  private addNamedBoard(board: Board, kind: "layer" | "scenario" | "step", parts: Seg[], headerStart: number, tail?: { label: string | null; block: boolean }): Board {
    const keyword = kind === "layer" ? "layers" : kind === "scenario" ? "scenarios" : "steps";
    const nameParts = parts.map((seg) => ({ text: seg.text, quoted: seg.quoted === true }));
    const name = nameParts.map((seg) => seg.text).join(".");
    const sub = emptyBoard(board.name ? `${board.name}.${keyword}.${name}` : `${keyword}.${name}`, kind);
    sub.nameParts = nameParts;
    sub.nameAt = headerStart;
    sub.parent = this.model.boards.indexOf(board);
    sub.keywordAt = headerStart;
    sub.order = this.model.boards.filter((item) => item.parent === sub.parent).length;
    noteBoardImport(sub, tail?.label ?? null, headerStart);
    this.model.boards.push(sub);
    if (tail?.block) {
      const open = this.i;
      this.parseBlock(sub, null, "map", null, this.stripStyle);
      sub.span = { start: headerStart, open, close: this.i - 1 };
    }
    if (tail) this.finishTail();
    return sub;
  }

  private parseSpread(board: Board, node: BoardNode | null): void {
    const offset = this.i;
    this.i += 3;
    this.hspace();
    if (this.ch() !== "@") return;
    this.i++;
    const spec = this.readSpecToken();
    if (!spec) return;
    const parts = splitSpec(spec.spec, spec.quoted);
    board.imports.push({
      kind: "spread",
      prefix: node?.path ?? "",
      spec: spec.spec,
      file: parts.file,
      partial: parts.partial,
      quoted: spec.quoted,
      offset,
    });
    this.finishTail();
  }

  private parseFilter(glob: GlobBuild): void {
    const negate = this.s.startsWith("!&", this.i);
    this.i += negate ? 2 : 1;
    this.hspace();
    const key = this.readKeyPath();
    this.hspace();
    let value = "";
    if (this.ch() === ":") {
      this.i++;
      this.hspace();
      if (this.ch() && !"{};#\n\r".includes(this.ch())) value = unquote(this.readScalar());
    }
    if (key) glob.filters.push({ negate, key: key.map((seg) => seg.text).join(".").toLowerCase(), value });
  }

  private parseEdgeGroup(board: Board, node: BoardNode | null, start: number): boolean {
    const save = this.i;
    this.i++;
    this.hspace();
    const first = this.readBoardEndpoint();
    this.hspace();
    const arrow = this.matchArrow(true);
    if (!first || !arrow) {
      this.i = save;
      return false;
    }
    const endpoints = [first];
    const arrows = [arrow];
    this.i += arrow.length;
    for (;;) {
      this.hspace();
      const next = this.readBoardEndpoint();
      if (!next) break;
      endpoints.push(next);
      this.hspace();
      if (this.ch() === ")") break;
      const op = this.matchArrow(true);
      if (!op) break;
      arrows.push(op);
      this.i += op.length;
    }
    this.hspace();
    if (this.ch() === ")") this.i++;
    let index: number | "*" | null = null;
    let field = "";
    if (this.ch() === "[") {
      const suffix = this.readBracket();
      const matched = /^\[(\*|\d+)\](?:\.(.*))?$/.exec(suffix.trim());
      if (matched) {
        index = matched[1] === "*" ? "*" : Number(matched[1]);
        field = matched[2] ?? "";
      }
    }
    while (this.ch() === "." || (this.ch() === " " && this.s.slice(this.i).match(/^\s+\./))) {
      this.hspace();
      if (this.ch() !== ".") break;
      this.i++;
      this.hspace();
      const extra = this.readKeyPath();
      if (!extra) break;
      field = field ? `${field}.${extra.map((seg) => seg.text).join(".")}` : extra.map((seg) => seg.text).join(".");
    }
    const groupEnd = this.i;
    this.hspace();
    if (this.matchArrow(true)) {
      this.i = groupEnd;
      return this.parseEdgeChain(board, node, [{ text: this.s.slice(start, groupEnd).trim() }], start);
    }
    this.i = groupEnd;
    const tail = this.readTail();
    const globbed = endpoints.some((ep) => ep.some((seg) => seg.text.includes("*")));
    if (globbed) {
      if (endpoints.length >= 2) {
        const built: GlobBuild = {
          segments: [],
          scope: (node?.path ?? "").toLowerCase(),
          filters: [],
          fields: [],
          global: false,
        };
        if (field && tail.label != null) built.fields.push(normalizeProp(field));
        if (tail.block) {
          const dummy = makeNode("", null);
          this.parseBlock(board, dummy, "fields", null, false);
          for (const item of dummy.fields) if (!built.fields.includes(item.path)) built.fields.push(item.path);
        }
        if (built.fields.length) {
          board.globs.push({
            scope: built.scope,
            segments: [],
            global: false,
            filters: [],
            fields: built.fields,
            edge: {
              src: toSegments(endpoints[0]),
              dir: canonOp(arrows[0] ?? "->"),
              dst: toSegments(endpoints[1]),
              index: index ?? "*",
            },
            only: null,
            offset: start,
          });
        }
      }
      this.finishTail();
      return true;
    }
    for (let pair = 0; pair < arrows.length; pair++) {
      const left = qualify(node?.path ?? "", endpoints[pair]);
      const right = qualify(node?.path ?? "", endpoints[pair + 1] ?? []);
      if (!left || !right) continue;
      const canon = canonEnds(left, arrows[pair] ?? "->", right);
      if (typeof index === "number" && isNullLiteral(tail.label) && !tail.block) {
        this.noteEdge(board, "delete", canon.from, canon.to, canon.direction, index, null, "", "", start);
        continue;
      }
      const edge =
        index == null || index === "*"
          ? this.addEdge(board, canon.from, canon.to, canon.direction, tail.label, start, true)
          : this.ensureEdge(board, canon.from, canon.to, canon.direction, index, tail.label, start);
      if (typeof index === "number" && tail.label != null && !isNullLiteral(tail.label) && !field) {
        this.noteEdge(board, "field", edge.from, edge.to, edge.direction, index, null, "label", unquote(tail.label), start);
      }
      if (field && tail.label != null && (index == null || index === "*" || edge.index === index)) {
        this.setEdgeField(edge, field, tail.label, start, board);
      }
      if (tail.block && pair === 0) this.parseEdgeBlock(board, edge);
    }
    this.finishTail();
    return true;
  }

  private parseEdgeChain(board: Board, node: BoardNode | null, first: Seg[], offset: number): boolean {
    const save = this.i;
    this.hspace();
    const arrow = this.matchArrow(true);
    if (!arrow) {
      this.i = save;
      return false;
    }
    const endpoints = [first];
    const arrows = [arrow];
    this.i += arrow.length;
    for (;;) {
      this.hspace();
      const next = this.readBoardEndpoint();
      if (!next) break;
      endpoints.push(next);
      const mark = this.i;
      this.hspace();
      const op = this.matchArrow(true);
      if (!op) {
        this.i = mark;
        break;
      }
      arrows.push(op);
      this.i += op.length;
    }
    const tail = this.readTail();
    const globbed = endpoints.some((ep) => ep.some((seg) => seg.text.includes("*")));
    if (globbed) {
      if (endpoints.length >= 2 && (tail.block || tail.label != null)) {
        const fields: string[] = [];
        if (tail.block) {
          const dummy = makeNode("", null);
          this.parseBlock(board, dummy, "fields", null, false);
          for (const item of dummy.fields) fields.push(item.path);
        }
        if (fields.length) {
          board.globs.push({
            scope: (node?.path ?? "").toLowerCase(),
            segments: [],
            global: false,
            filters: [],
            fields,
            edge: {
              src: toSegments(endpoints[0]),
              dir: canonOp(arrows[0] ?? "->"),
              dst: toSegments(endpoints[1]),
              index: "*",
            },
            only: null,
            offset: this.mark,
          });
        }
      }
      this.finishTail();
      return true;
    }
    let shared: BoardEdge | null = null;
    for (let pair = 0; pair < arrows.length; pair++) {
      const left = qualify(node?.path ?? "", endpoints[pair]);
      const right = qualify(node?.path ?? "", endpoints[pair + 1] ?? []);
      if (!left || !right) continue;
      const canon = canonEnds(left, arrows[pair] ?? "->", right);
      const edge = this.addEdge(board, canon.from, canon.to, canon.direction, pair === 0 ? tail.label : null, offset, true);
      if (pair === 0) shared = edge;
    }
    if (shared && tail.block) this.parseEdgeBlock(board, shared);
    this.finishTail();
    return true;
  }

  private parseEdgeBlock(board: Board, edge: BoardEdge): void {
    if (this.ch() !== "{") return;
    this.i++;
    const dummy = makeNode(edge.from, null);
    this.parseEntries(board, dummy, "fields", null, false);
    if (this.ch() === "}") this.i++;
    for (const field of dummy.fields) this.setEdgeField(edge, field.path, field.value, field.offset, board);
    if (dummy.classes.length) edge.classes = dummy.classes;
    if (dummy.label && !edge.label) edge.label = dummy.label;
  }

  private addEdge(
    board: Board,
    from: string,
    to: string,
    direction: BoardEdge["direction"],
    label: string | null,
    offset: number,
    record: boolean,
  ): BoardEdge {
    const key = edgeKey(from, to, direction);
    const index = this.edgeCount.get(key) ?? 0;
    this.edgeCount.set(key, index + 1);
    ensure(board, "", from.split("."), offset);
    ensure(board, "", to.split("."), offset);
    const fromNode = board.byPath.get(from.toLowerCase());
    const toNode = board.byPath.get(to.toLowerCase());
    const edge: BoardEdge = {
      from: fromNode?.path ?? from,
      to: toNode?.path ?? to,
      direction,
      index,
      label: label == null || isNullLiteral(label) ? null : unquote(label),
      classes: [],
      fields: [],
      declaredIndex: null,
      offset,
      seq: takeSeq(),
    };
    board.edges.push(edge);
    if (record) this.noteEdge(board, "add", edge.from, edge.to, direction, null, edge.label, "", "", offset, edge.seq);
    return edge;
  }

  private noteEdge(
    board: Board,
    kind: EdgeOp["kind"],
    from: string,
    to: string,
    direction: BoardEdge["direction"],
    index: number | null,
    label: string | null,
    prop: string,
    value: string,
    offset: number,
    seq = takeSeq(),
  ): void {
    board.edgeOps.push({ kind, from, to, direction, index, label, prop, value, offset, seq });
  }

  private ensureEdge(
    board: Board,
    from: string,
    to: string,
    direction: BoardEdge["direction"],
    index: number,
    label: string | null,
    offset: number,
  ): BoardEdge {
    const found = board.edges.find(
      (edge) =>
        edge.from.toLowerCase() === from.toLowerCase() &&
        edge.to.toLowerCase() === to.toLowerCase() &&
        edge.direction === direction &&
        edge.index === index,
    );
    if (found) {
      found.declaredIndex = index;
      if (label != null && !isNullLiteral(label) && !found.label) found.label = unquote(label);
      return found;
    }
    while ((this.edgeCount.get(edgeKey(from, to, direction)) ?? 0) < index) {
      this.addEdge(board, from, to, direction, null, offset, false);
    }
    const created = this.addEdge(board, from, to, direction, label, offset, false);
    created.declaredIndex = index;
    created.index = index;
    return created;
  }

  private setEdgeField(edge: BoardEdge, prop: string, value: string, offset: number, board?: Board): void {
    const fieldPath = normalizeProp(prop);
    const field: Field = { path: fieldPath, value, offset, glob: false };
    const at = edge.fields.findIndex((item) => item.path === fieldPath);
    if (at >= 0) edge.fields[at] = field;
    else edge.fields.push(field);
    if (fieldPath === "class" || fieldPath === "classes") edge.classes = isNullLiteral(value) ? [] : parseClassList(value);
    if (fieldPath === "label" && !edge.label && !isNullLiteral(value)) edge.label = unquote(value);
    if (board) this.noteEdge(board, "field", edge.from, edge.to, edge.direction, edge.declaredIndex, null, fieldPath, value, offset);
  }

  private startGlob(node: BoardNode | null, pattern: Seg[]): GlobBuild {
    const segments = toSegments(pattern);
    return {
      segments,
      scope: (node?.path ?? "").toLowerCase(),
      filters: [],
      fields: [],
      global: segments.some((seg) => seg.kind === "global"),
    };
  }

  private finishGlob(built: GlobBuild, offset: number): AuthorGlob {
    return {
      scope: built.scope,
      segments: built.segments,
      global: built.global,
      filters: built.filters,
      fields: built.fields,
      edge: null,
      only: null,
      offset,
    };
  }

  private parseBlock(board: Board, node: BoardNode | null, mode: Mode, glob: GlobBuild | null, captureStrips: boolean): void {
    if (this.ch() !== "{") return;
    this.i++;
    if (mode === "fields" && node) {
      // Field blocks are flattened by parseFieldTree when the key is known.
      // Here the caller already consumed `{` only for map/class/glob/edge.
    }
    this.parseEntries(board, node, mode, glob, captureStrips);
    if (this.ch() === "}") this.i++;
  }

  private consumeOpened(tail: Tail): void {
    if (!tail.block || this.ch() !== "{") return;
    const start = this.i;
    this.readBalanced("{", "}");
    if (this.i === start) this.skipStatement();
  }

  private consumeRestOfEntry(): void {
    const tail = this.readTail();
    this.consumeOpened(tail);
    this.finishTail();
  }

  private readTail(): Tail {
    this.hspace();
    let label: string | null = null;
    if (this.ch() === ":") {
      this.i++;
      this.hspace();
      if (this.ch() && !"{};#\n\r".includes(this.ch())) label = this.readScalar();
    }
    const save = this.i;
    this.hspace();
    if (this.ch() === "\r" || this.ch() === "\n") {
      const look = this.i;
      if (this.ch() === "\r") this.i++;
      if (this.ch() === "\n") this.i++;
      this.hspace();
      if (this.ch() !== "{") this.i = look;
    }
    if (this.ch() === "{") return { label, block: true };
    this.i = this.ch() === "{" ? this.i : save;
    return { label, block: this.ch() === "{" };
  }

  private ch(k = 0): string {
    return this.s[this.i + k] ?? "";
  }

  private hspace(): void {
    for (;;) {
      const c = this.ch();
      if (c === " " || c === "\t") {
        this.i++;
        continue;
      }
      if (c === "\\" && (this.ch(1) === "\n" || this.ch(1) === "\r")) {
        this.i++;
        if (this.ch() === "\r") this.i++;
        if (this.ch() === "\n") this.i++;
        continue;
      }
      break;
    }
  }

  private skipPadding(): void {
    for (;;) {
      this.hspace();
      if (this.s.startsWith('"""', this.i)) {
        this.i += 3;
        const close = this.s.indexOf('"""', this.i);
        this.i = close < 0 ? this.n : close + 3;
        continue;
      }
      if (this.ch() === "#") {
        while (this.i < this.n && this.ch() !== "\n") this.i++;
        continue;
      }
      if (this.ch() === ";") {
        this.i++;
        continue;
      }
      if (this.ch() === "\r" || this.ch() === "\n") {
        this.i++;
        continue;
      }
      break;
    }
  }

  private finishTail(): void {
    this.hspace();
    if (this.ch() === "#") while (this.i < this.n && this.ch() !== "\n") this.i++;
  }

  private matchArrow(allowBareLeft = false): string | null {
    const s = this.s;
    const i = this.i;
    if (allowBareLeft && s[i] === "<" && s[i + 1] !== "-" && s[i + 1] !== ">" && s[i + 1] !== "*") {
      return bareLeftArrow(s, i) ? "<" : null;
    }
    let j = i;
    const startHead = s[j] === "<" || s[j] === "*";
    if (startHead) j++;
    if (s[j] !== "-") return null;
    const dashes = j;
    while (s[j] === "-") j++;
    const hyphens = j - dashes;
    const endHead = s[j] === ">" || s[j] === "*";
    if (endHead) j++;
    if (hyphens < 1) return null;
    if (!startHead && !endHead && hyphens < 2) return null;
    if (s[j - (endHead ? 1 : 0)] === "-" && s[i] === "*" && !endHead && hyphens < 2) return null;
    return s.slice(i, j);
  }

  private isKeyStop(allowBareLeft = false): boolean {
    const c = this.ch();
    if (!c) return true;
    if ("{:};#()[]\n\r".includes(c)) return true;
    if (c === ".") return true;
    return this.matchArrow(allowBareLeft) !== null;
  }

  private readQuoted(q: '"' | "'"): string {
    const start = this.i;
    this.i++;
    while (this.i < this.n) {
      if (this.ch() === "\\") {
        this.i += 2;
        continue;
      }
      if (this.ch() === q) {
        this.i++;
        break;
      }
      if (this.ch() === "\n") break;
      this.i++;
    }
    return this.s.slice(start, this.i);
  }

  private readBlockString(): string | null {
    if (this.ch() !== "|") return null;
    const save = this.i;
    const start = this.i;
    let j = this.i + 1;
    let fences = "";
    while (this.s[j] === "|" || this.s[j] === "`") {
      fences += this.s[j];
      j++;
    }
    let k = j;
    while (/[A-Za-z0-9_+-]/.test(this.s[k] ?? "")) k++;
    const nxt = this.s[k] ?? "";
    if (nxt && nxt !== " " && nxt !== "\t" && nxt !== "\n" && nxt !== "\r") {
      this.i = save;
      return null;
    }
    this.i = k;
    while (this.ch() === " " || this.ch() === "\t") this.i++;
    const closer = `${fences}|`;
    const broke = this.ch() === "\n" || this.ch() === "\r";
    // `|md ... |` closes on the opening line. A multiline block closes on its own line.
    if (!broke) {
      const at = this.inlineCloser(closer);
      if (at >= 0) {
        this.i = at + closer.length;
        return this.s.slice(start, this.i);
      }
    } else {
      if (this.ch() === "\r") this.i++;
      if (this.ch() === "\n") this.i++;
    }
    while (this.i < this.n) {
      let p = this.i;
      while (this.s[p] === " " || this.s[p] === "\t") p++;
      if (this.s.startsWith(closer, p)) {
        let q = p + closer.length;
        while (this.s[q] === " " || this.s[q] === "\t") q++;
        const after = this.s[q] ?? "";
        if (!after || after === "\n" || after === "\r" || after === "#" || after === "{") {
          this.i = p + closer.length;
          return this.s.slice(start, this.i);
        }
      }
      while (this.i < this.n && this.ch() !== "\n") this.i++;
      if (this.ch() === "\n") this.i++;
    }
    return this.s.slice(start, this.i);
  }

  /** A closer on the opening line, when only a statement ending follows it. */
  private inlineCloser(closer: string): number {
    let lineEnd = this.i;
    while (lineEnd < this.n && this.s[lineEnd] !== "\n" && this.s[lineEnd] !== "\r") lineEnd++;
    let p = this.i;
    while (p < lineEnd) {
      const at = this.s.indexOf(closer, p);
      if (at < 0 || at >= lineEnd) return -1;
      let q = at + closer.length;
      while (this.s[q] === " " || this.s[q] === "\t") q++;
      const after = this.s[q] ?? "";
      if (!after || after === "\n" || after === "\r" || after === "#" || after === "{" || after === "}" || after === ";") return at;
      p = at + 1;
    }
    return -1;
  }

  private readUnquoted(): Seg | null {
    if (this.i >= this.n || this.isKeyStop()) return null;
    const start = this.i;
    let end = this.i;
    while (this.i < this.n) {
      if (this.ch() === "\\") {
        this.i += this.ch(1) ? 2 : 1;
        end = this.i;
        continue;
      }
      const begun = end > start;
      if (this.ch() === " " || this.ch() === "\t") {
        let j = this.i;
        while (this.s[j] === " " || this.s[j] === "\t") j++;
        const save = this.i;
        this.i = j;
        const stop = this.isKeyStop(begun) || this.ch() === "";
        this.i = save;
        if (stop) break;
      }
      if (this.isKeyStop(begun)) break;
      this.i++;
      end = this.i;
    }
    if (end === start) return null;
    const raw = this.s.slice(start, end);
    return { text: decodeEscaped(raw), glob: unescapedStar(raw) };
  }

  private readKeySegment(): Seg | null {
    if (this.ch() === '"') return { text: unquote(this.readQuoted('"')), quoted: true };
    if (this.ch() === "'") return { text: unquote(this.readQuoted("'")), quoted: true };
    if (this.ch() === "|") {
      const raw = this.readBlockString();
      if (raw !== null) return { text: raw, quoted: true };
    }
    const plain = this.readUnquoted();
    if (!plain) return null;
    return { text: plain.text, quoted: false, glob: plain.glob };
  }

  private readKeyPath(): Seg[] | null {
    const first = this.readKeySegment();
    if (!first) return null;
    const segs = [first];
    for (;;) {
      const save = this.i;
      this.hspace();
      if (this.ch() !== ".") {
        this.i = save;
        break;
      }
      this.i++;
      this.hspace();
      const seg = this.readKeySegment();
      if (!seg) {
        this.i = save;
        break;
      }
      segs.push(seg);
    }
    return segs;
  }

  private readBoardEndpoint(): Seg[] | null {
    const start = this.i;
    if (this.ch() === "(") {
      const raw = this.readConnRef();
      if (!raw) {
        this.i = start;
        return null;
      }
      return [{ text: raw }];
    }
    const key = this.readKeyPath();
    if (!key) return null;
    return this.attachBoardConn(key);
  }

  private attachBoardConn(key: Seg[]): Seg[] {
    const save = this.i;
    this.hspace();
    if (this.ch() !== ".") return key;
    this.i++;
    this.hspace();
    if (this.ch() !== "(") {
      this.i = save;
      return key;
    }
    const raw = this.readConnRef();
    if (!raw) {
      this.i = save;
      return key;
    }
    return [{ text: `${key.map((seg) => seg.text).join(".")}.${raw}` }];
  }

  private readConnRef(): string | null {
    const start = this.i;
    if (this.ch() !== "(") return null;
    this.i++;
    let depth = 1;
    while (this.i < this.n && depth > 0) {
      const c = this.ch();
      if (c === "(") depth++;
      else if (c === ")") depth--;
      this.i++;
    }
    if (this.ch() === "[") this.readBracket();
    return this.s.slice(start, this.i).trim();
  }

  private readScalar(): string {
    if (this.ch() === '"') return this.readQuoted('"');
    if (this.ch() === "'") return this.readQuoted("'");
    if (this.ch() === "|") {
      const block = this.readBlockString();
      if (block !== null) return block;
    }
    if (this.ch() === "[") return this.readBracket();
    const from = this.i;
    while (this.i < this.n) {
      const c = this.ch();
      if (c === "\\") {
        this.i += this.ch(1) ? 2 : 1;
        continue;
      }
      if (c === "\n" || c === "#" || c === "{" || c === "}" || c === ";") break;
      this.i++;
    }
    let end = this.i;
    while (end > from && (this.s[end - 1] === " " || this.s[end - 1] === "\t")) end--;
    this.i = end;
    return this.s.slice(from, end);
  }

  private readBracket(): string {
    const start = this.i;
    this.readBalanced("[", "]");
    return this.s.slice(start, this.i);
  }

  private readBalanced(open: string, close: string): void {
    if (this.ch() !== open) return;
    this.i++;
    let depth = 1;
    while (this.i < this.n && depth > 0) {
      if (this.ch() === '"') {
        this.readQuoted('"');
        continue;
      }
      if (this.ch() === "'") {
        this.readQuoted("'");
        continue;
      }
      if (this.s.startsWith('"""', this.i)) {
        this.i += 3;
        const closeAt = this.s.indexOf('"""', this.i);
        this.i = closeAt < 0 ? this.n : closeAt + 3;
        continue;
      }
      if (this.ch() === "#") {
        while (this.i < this.n && this.ch() !== "\n") this.i++;
        continue;
      }
      if (this.ch() === "|") {
        if (this.readBlockString() !== null) continue;
      }
      if (this.ch() === "\\") {
        this.i += 2;
        continue;
      }
      if (this.ch() === open) depth++;
      else if (this.ch() === close) depth--;
      this.i++;
    }
  }

  private readSpecToken(): { spec: string; quoted: boolean } | null {
    if (this.ch() === '"' || this.ch() === "'") {
      const raw = this.readQuoted(this.ch() as '"' | "'");
      return { spec: unquote(raw), quoted: true };
    }
    const start = this.i;
    while (this.i < this.n && /[A-Za-z0-9_./\\-]/.test(this.ch())) this.i++;
    if (this.i === start) return null;
    return { spec: this.s.slice(start, this.i), quoted: false };
  }

  private skipStatement(): void {
    let depthB = 0;
    let depthK = 0;
    let depthP = 0;
    while (this.i < this.n) {
      if (this.ch() === '"') {
        this.readQuoted('"');
        continue;
      }
      if (this.ch() === "'") {
        this.readQuoted("'");
        continue;
      }
      if (this.ch() === "#") {
        while (this.i < this.n && this.ch() !== "\n") this.i++;
        continue;
      }
      if (this.ch() === "|") {
        if (this.readBlockString() !== null) continue;
      }
      const c = this.ch();
      if (c === "{") depthB++;
      else if (c === "}") {
        if (depthB === 0) break;
        depthB--;
      } else if (c === "[") depthK++;
      else if (c === "]") {
        if (depthK === 0) break;
        depthK--;
      } else if (c === "(") depthP++;
      else if (c === ")") {
        if (depthP === 0) break;
        depthP--;
      } else if ((c === "\n" || c === ";") && depthB === 0 && depthK === 0 && depthP === 0) break;
      this.i++;
    }
  }
}

interface Tail {
  label: string | null;
  block: boolean;
}

function toSegments(segs: Seg[]): GlobSegment[] {
  return segs.map((seg) => {
    const text = seg.text;
    if (text === "*") return { kind: "star", text };
    if (text === "**") return { kind: "deep", text };
    if (text === "***") return { kind: "global", text };
    if (text.includes("*")) return { kind: "glob", text: text.toLowerCase() };
    return { kind: "exact", text: text.toLowerCase() };
  });
}

function qualify(container: string, segs: Seg[]): string {
  const rel = segs.map((seg) => seg.text).join(".");
  if (!rel) return "";
  return container ? `${container}.${rel}` : rel;
}

function canonOp(op: string): "->" | "<-" | "<->" | "--" {
  const left = op.startsWith("<");
  const right = op.endsWith(">");
  if (left && right) return "<->";
  if (right) return "->";
  if (left) return "<-";
  return "--";
}

function canonEnds(left: string, op: string, right: string): { from: string; to: string; direction: BoardEdge["direction"] } {
  const dir = canonOp(op);
  if (dir === "<-") return { from: right, to: left, direction: "->" };
  if (dir === "<->") return { from: left, to: right, direction: "<->" };
  if (dir === "--") return { from: left, to: right, direction: "--" };
  return { from: left, to: right, direction: "->" };
}

function edgeKey(from: string, to: string, direction: string): string {
  return `${from.toLowerCase()}\0${to.toLowerCase()}\0${direction}`;
}

let edgeSerial = 0;

function takeSeq(): number {
  edgeSerial += 1;
  return edgeSerial;
}

/** Number each pair in source order. Imported edges keep the import's offset. */
function reindexEdges(board: Board): void {
  const groups = new Map<string, BoardEdge[]>();
  const sorted = [...board.edges].sort((a, b) => a.offset - b.offset || a.seq - b.seq);
  for (const edge of sorted) {
    const key = edgeKey(edge.from, edge.to, edge.direction);
    const list = groups.get(key) ?? [];
    edge.index = list.length;
    list.push(edge);
    groups.set(key, list);
  }
  board.edges = sorted;
}

const MAX_IMPORT_DEPTH = 32;

/**
 * Directory of `fromFile` plus `specFile`. Absolute specs stay absolute.
 * This stays free of Node so the board parser can load in a browser build.
 */
export function resolveImportPath(fromFile: string, specFile: string): string {
  const win = fromFile.includes("\\") || specFile.includes("\\") || /^[A-Za-z]:/.test(fromFile) || /^[A-Za-z]:/.test(specFile);
  const sep = win ? "\\" : "/";
  if (isAbsPath(specFile, win)) return normalizePath(specFile, win);
  const dir = parentDir(fromFile, win);
  // `main.d2` has no directory. Joining with a separator would invent `/lib.d2`.
  const combined = dir ? `${dir}${sep}${specFile}` : specFile;
  return normalizePath(combined, win);
}

function isAbsPath(file: string, win: boolean): boolean {
  if (win && (/^[A-Za-z]:[\\/]/.test(file) || file.startsWith("\\"))) return true;
  return file.startsWith("/");
}

function parentDir(file: string, win: boolean): string {
  const sep = win ? "\\" : "/";
  const norm = file.replace(/[/\\]/g, sep);
  const cut = norm.lastIndexOf(sep);
  if (cut < 0) return "";
  if (win && /^[A-Za-z]:$/.test(norm.slice(0, cut))) return `${norm.slice(0, cut)}${sep}`;
  if (!win && cut === 0) return sep;
  return norm.slice(0, cut);
}

function normalizePath(file: string, win: boolean): string {
  const sep = win ? "\\" : "/";
  let rest = file.replace(/[/\\]/g, sep);
  let drive = "";
  if (win && /^[A-Za-z]:/.test(rest)) {
    drive = rest.slice(0, 2);
    rest = rest.slice(2);
  }
  const absolute = rest.startsWith(sep);
  const out: string[] = [];
  for (const part of rest.split(sep)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  const body = out.join(sep);
  if (drive) return body ? `${drive}${sep}${body}` : `${drive}${sep}`;
  if (absolute) return body ? `${sep}${body}` : sep;
  return body;
}

/**
 * d2 merges an imported edge into the same index when that connection already
 * exists earlier in the file. Extra imported edges are inserted at the import,
 * ahead of edges written after it.
 */
function spliceImportedEdges(board: Board, importOffset: number, incoming: BoardEdge[]): void {
  const groups = new Map<string, BoardEdge[]>();
  for (const edge of incoming) {
    const key = edgeKey(edge.from, edge.to, edge.direction);
    const list = groups.get(key) ?? [];
    list.push(edge);
    groups.set(key, list);
  }
  for (const [key, group] of groups) {
    group.sort((a, b) => a.index - b.index || a.seq - b.seq);
    const prior = board.edges
      .filter((edge) => edgeKey(edge.from, edge.to, edge.direction) === key && edge.offset < importOffset)
      .sort((a, b) => a.offset - b.offset || a.seq - b.seq);
    for (let i = 0; i < group.length; i++) {
      const src = group[i];
      if (i < prior.length) {
        const dst = prior[i];
        if (src.label != null) dst.label = src.label;
        for (const field of src.fields) {
          const at = dst.fields.findIndex((item) => item.path === field.path);
          if (at >= 0) dst.fields[at] = { ...field };
          else dst.fields.push({ ...field });
        }
        if (src.classes.length) dst.classes = [...src.classes];
      } else {
        board.edges.push({
          ...src,
          fields: src.fields.map((field) => ({ ...field })),
          classes: [...src.classes],
          offset: importOffset,
          seq: takeSeq(),
        });
      }
    }
  }
}

function splitSpec(spec: string, quoted: boolean): { file: string; partial: string[] } {
  if (quoted) {
    const file = spec.endsWith(".d2") || spec.endsWith(".d2t") ? spec : `${spec}.d2`;
    return { file, partial: [] };
  }
  const marked = /^(.*\.d2)(?:\.(.*))?$/.exec(spec);
  if (marked) return { file: marked[1], partial: marked[2] ? marked[2].split(".").filter(Boolean) : [] };
  const slash = Math.max(spec.lastIndexOf("/"), spec.lastIndexOf("\\"));
  const base = spec.slice(slash + 1);
  const dot = base.indexOf(".");
  if (dot < 0) return { file: spec.endsWith(".d2t") ? spec : `${spec}.d2`, partial: [] };
  return {
    file: `${spec.slice(0, slash + 1)}${base.slice(0, dot)}.d2`,
    partial: base.slice(dot + 1).split(".").filter(Boolean),
  };
}

/** `ok: @file` fills that board from the file. A partial path selects one object, not the file's boards. */
function noteBoardImport(board: Board, label: string | null, offset: number): void {
  if (!label) return;
  const spec = readImportSpec(label);
  if (!spec || spec.partial.length) return;
  board.imports.push({
    kind: "regular",
    prefix: "",
    spec: spec.spec,
    file: spec.file,
    partial: [],
    quoted: spec.quoted,
    offset,
  });
}

function readImportSpec(label: string): { spec: string; file: string; partial: string[]; quoted: boolean } | null {
  const text = label.trim();
  if (!text.startsWith("@")) return null;
  const body = text.slice(1).trim();
  const quoted = (body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'"));
  const spec = quoted ? unquote(body) : body;
  const parts = splitSpec(spec, quoted);
  return { spec, file: parts.file, partial: parts.partial, quoted };
}

function globMatchesNode(glob: AuthorGlob, node: BoardNode): boolean {
  if (glob.only && !glob.only.has(node.path.toLowerCase())) return false;
  if (!filtersOk(glob, node)) return false;
  if (glob.global) return true;
  return matchParts(glob.segments, relativeParts(glob.scope, node.path));
}

function globMatchesEdge(glob: AuthorGlob, edge: BoardEdge, board: Board): boolean {
  if (!glob.edge) return false;
  if (glob.edge.index !== "*" && glob.edge.index !== edge.index) return false;
  const dir = glob.edge.dir;
  let src = edge.from;
  let dst = edge.to;
  let direction = edge.direction;
  if (dir === "<-") {
    src = edge.to;
    dst = edge.from;
    direction = "->";
  }
  if (dir === "<-" && edge.direction !== "->") return false;
  if (dir !== "<-" && dir !== direction) return false;
  if (glob.only && (!glob.only.has(src.toLowerCase()) || !glob.only.has(dst.toLowerCase()))) return false;
  const srcNode = board.byPath.get(src.toLowerCase());
  const dstNode = board.byPath.get(dst.toLowerCase());
  if (!srcNode || !dstNode) return false;
  return matchParts(glob.edge.src, relativeParts(glob.scope, src)) && matchParts(glob.edge.dst, relativeParts(glob.scope, dst));
}

function filtersOk(glob: AuthorGlob, node: BoardNode): boolean {
  for (const filter of glob.filters) {
    let match = false;
    if (filter.key === "shape") match = node.effectiveShape === canonicalShape(filter.value);
    else if (filter.key === "class") match = node.classes.some((name) => name.toLowerCase() === filter.value.toLowerCase());
    else return false;
    if (filter.negate) match = !match;
    if (!match) return false;
  }
  return true;
}

function relativeParts(scope: string, nodePath: string): string[] {
  const pathKey = nodePath.toLowerCase();
  const scopeKey = scope.toLowerCase();
  const rel = !scopeKey ? pathKey : pathKey === scopeKey ? "" : pathKey.startsWith(`${scopeKey}.`) ? pathKey.slice(scopeKey.length + 1) : null;
  if (rel == null) return ["\u0000"];
  return rel ? rel.split(".") : [];
}

function matchParts(segments: GlobSegment[], parts: string[]): boolean {
  return matchAt(segments, parts, 0, 0);
}

function matchAt(segments: GlobSegment[], parts: string[], seg: number, part: number): boolean {
  if (seg === segments.length) return part === parts.length;
  const current = segments[seg];
  if (current.kind === "global") return matchAt(segments, parts, seg + 1, part) || parts.length > 0;
  if (current.kind === "deep") {
    for (let k = part + 1; k <= parts.length; k++) if (matchAt(segments, parts, seg + 1, k)) return true;
    return false;
  }
  if (part >= parts.length) return false;
  if (current.kind === "star") return matchAt(segments, parts, seg + 1, part + 1);
  if (current.kind === "exact") return parts[part] === current.text && matchAt(segments, parts, seg + 1, part + 1);
  return globText(current.text, parts[part]) && matchAt(segments, parts, seg + 1, part + 1);
}

function globText(pattern: string, text: string): boolean {
  const body = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`, "i").test(text);
}

function absorbImports(
  board: Board,
  readFile: ReadFile,
  fromFile: string,
  stack: Set<string>,
  depth: number,
  diagnostics: Diagnostic[],
  resolve: (from: string, spec: string) => string | null,
): void {
  const pending = [...board.imports].sort((a, b) => a.offset - b.offset);
  for (const spec of pending) {
    if (spec.file.endsWith(".d2t")) continue;
    const abs = resolve(fromFile, spec.file);
    if (!abs || stack.has(abs)) continue;
    const got = readFile(abs);
    if (!got.ok) continue;
    const parsed = parseD2(got.text);
    const imported = parsed.boards[0];
    if (!imported) continue;
    if (depth + 1 >= MAX_IMPORT_DEPTH) {
      if (imported.imports.some((item) => !item.file.endsWith(".d2t"))) {
        diagnostics.push({
          severity: "warning",
          code: "D2T120",
          message: `stylesheet: import nesting exceeds ${MAX_IMPORT_DEPTH}`,
          line: 1,
          column: 1,
          offset: 0,
          length: 1,
        });
      }
    } else {
      absorbImports(imported, readFile, abs, new Set([...stack, abs]), depth + 1, diagnostics, resolve);
    }
    finalize(imported);
    mergeImport(board, imported, spec);
  }
}

function mergeImport(board: Board, imported: Board, spec: BoardImport): void {
  const root = spec.partial.join(".");
  const target = root ? imported.byPath.get(root.toLowerCase()) : null;
  if (root && !target) return;
  const fields = root ? (target?.fields ?? []) : imported.rootFields;
  const taken = root ? descendants(imported, target!) : [...imported.nodes];
  const takenRoot = root;
  const dest = spec.prefix;
  if (spec.kind === "regular") {
    const node = ensure(board, "", dest.split(".").filter(Boolean));
    applyImportedFields(node, fields);
  } else if (spec.prefix) {
    const node = board.byPath.get(spec.prefix.toLowerCase());
    if (node) applyImportedFields(node, fields);
  }
  const mapPath = new Map<string, string>();
  const ordered = root ? taken : imported.nodes;
  for (const node of ordered) {
    if (root && node.path.toLowerCase() === root.toLowerCase()) continue;
    const rel = relativePath(node.path, takenRoot);
    if (rel == null) continue;
    const next = joinPath(dest, rel);
    mapPath.set(node.path.toLowerCase(), next);
    const existing = board.byPath.get(next.toLowerCase());
    if (!existing) {
      const parentRel = node.parent ? relativePath(node.parent, takenRoot) : null;
      const parent = parentRel == null ? dest || null : joinPath(dest, parentRel) || null;
      const created = makeNode(next, parent || null, spec.offset);
      created.label = node.label;
      created.classes = [...node.classes];
      created.shape = node.shape;
      created.fields = node.fields.map((field) => ({ ...field }));
      created.history = created.fields.map((field) => ({ ...field }));
      board.nodes.push(created);
      board.byPath.set(next.toLowerCase(), created);
    } else applyImportedFields(existing, node.fields);
  }
  const incoming: BoardEdge[] = [];
  for (const edge of [...imported.edges].sort((a, b) => a.index - b.index || a.seq - b.seq)) {
    const from = rewriteEnd(edge.from, takenRoot, dest, mapPath);
    const to = rewriteEnd(edge.to, takenRoot, dest, mapPath);
    if (!from || !to) continue;
    if (!board.byPath.has(from.toLowerCase())) ensure(board, "", from.split("."));
    if (!board.byPath.has(to.toLowerCase())) ensure(board, "", to.split("."));
    incoming.push({
      from: board.byPath.get(from.toLowerCase())?.path ?? from,
      to: board.byPath.get(to.toLowerCase())?.path ?? to,
      direction: edge.direction,
      index: edge.index,
      label: edge.label,
      classes: [...edge.classes],
      fields: edge.fields.map((field) => ({ ...field })),
      declaredIndex: null,
      offset: spec.offset,
      seq: edge.seq,
    });
  }
  spliceImportedEdges(board, spec.offset, incoming);
  const only = new Set<string>([...mapPath.values()].map((item) => item.toLowerCase()));
  if (spec.kind === "regular") only.add(dest.toLowerCase());
  for (const glob of imported.globs) {
    if (!glob.global && root && glob.scope && !glob.scope.startsWith(root.toLowerCase()) && glob.scope !== root.toLowerCase()) continue;
    const scopeRel = glob.global ? "" : relativePath(glob.scope, takenRoot.toLowerCase());
    const scope = glob.global ? "" : joinPath(dest, scopeRel ?? "").toLowerCase();
    board.globs.push({
      ...glob,
      scope,
      filters: glob.filters.map((filter) => ({ ...filter })),
      fields: [...glob.fields],
      segments: glob.segments.map((seg) => ({ ...seg })),
      edge: glob.edge
        ? { ...glob.edge, src: glob.edge.src.map((seg) => ({ ...seg })), dst: glob.edge.dst.map((seg) => ({ ...seg })) }
        : null,
      only: glob.global ? null : only,
      offset: spec.offset,
    });
  }
  for (const [name, classFields] of imported.classDefs) {
    if (!board.classDefs.has(name)) {
      const fields = classFields.map((field) => ({ ...field }));
      board.classDefs.set(name, fields);
      board.classOrder.push({ name, fields, offset: spec.offset });
    }
  }
}

function applyImportedFields(node: BoardNode, fields: Field[]): void {
  for (const field of fields) {
    if (node.fields.some((item) => item.path === field.path)) continue;
    setField(node, field.path, field.value, field.offset);
  }
  if (!node.label) {
    const label = fields.find((field) => field.path === "label");
    if (label) node.label = unquote(label.value);
  }
}

function descendants(board: Board, root: BoardNode): BoardNode[] {
  const out: BoardNode[] = [];
  const walk = (nodePath: string) => {
    const node = board.byPath.get(nodePath.toLowerCase());
    if (!node) return;
    out.push(node);
    for (const child of node.children) walk(child);
  };
  for (const child of root.children) walk(child);
  return out;
}

function relativePath(full: string, root: string): string | null {
  if (!root) return full;
  const pathKey = full.toLowerCase();
  const rootKey = root.toLowerCase();
  if (pathKey === rootKey) return "";
  if (!pathKey.startsWith(`${rootKey}.`)) return null;
  return full.slice(root.length + 1);
}

function joinPath(prefix: string, rel: string): string {
  if (!prefix) return rel;
  if (!rel) return prefix;
  return `${prefix}.${rel}`;
}

function rewriteEnd(end: string, root: string, dest: string, mapPath: Map<string, string>): string | null {
  const mapped = mapPath.get(end.toLowerCase());
  if (mapped) return mapped;
  if (!root && dest) return joinPath(dest, end);
  if (!root && !dest) return end;
  const rel = relativePath(end, root);
  if (rel == null) return null;
  return joinPath(dest, rel);
}
