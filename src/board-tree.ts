/**
 * Board navigation tree for compiled D2 text.
 *
 * `layers` start blank. `scenarios` inherit from their parent board. `steps`
 * inherit from the previous step, and the first step inherits from the parent
 * board. One board may hold all three, and boards nest. This module only reads
 * the text: it does not apply that inheritance. A `.d2t` spread is visible
 * when d2t has already inserted it. A `.d2` import is followed when a host is
 * passed to `parseBoardTree`. The host's root confinement applies. Without a
 * host, that import stays unread.
 *
 * Target paths use D2 v0.10.1 `--target` syntax. The root path is empty.
 * A name that contains `.`, whitespace, or another character D2 will not take
 * unquoted is quoted, so `layers."a.b"` is the path for a board named `a.b`.
 * In a link, `_` is the parent board. A link that does not name a board is
 * marked unresolved.
 */

import { isNullLiteral, parseD2, type Board, type BoardModel, type BoardNamePart, type Field } from "./d2-board.ts";
import { readResource, withinRoots, type Host } from "./host.ts";

export type BoardKind = "root" | "layer" | "scenario" | "step";

export interface BoardSourcePosition {
  offset: number;
  line: number;
  column: number;
}

export interface BoardLink {
  /** Value after `link:`, trimmed, as written. */
  raw: string;
  /** `--target` path of the board this link names. Null when it does not resolve. */
  target: string | null;
  unresolved: boolean;
  offset: number;
}

export interface BoardTreeNode {
  kind: BoardKind;
  /** Unquoted board name. The root name is empty. */
  name: string;
  /** D2 `--target` path. The root path is empty. */
  target: string;
  position: BoardSourcePosition | null;
  children: BoardTreeNode[];
  links: BoardLink[];
}

/** The tree the preview shows. Positions and link offsets stay on `BoardTreeNode`. */
export interface BoardView {
  kind: BoardKind;
  name: string;
  target: string;
  children: BoardView[];
}

interface Built extends BoardTreeNode {
  parent: Built | null;
}

interface PendingLink {
  node: Built;
  raw: string;
  offset: number;
}

interface KeySeg {
  text: string;
  quoted: boolean;
}

const BOARD_KEYWORDS = new Set(["layers", "scenarios", "steps"]);

/** Characters D2 treats as special in an unquoted key. A single `-` is allowed. */
const KEY_SPECIAL = new Set(["#", ";", "\n", "\\", "{", "}", "[", "]", "'", '"', "|", ":", ".", "-", "<", ">", "*", "&", "(", ")", "@"]);

export interface BoardTreeOptions {
  /** Diagram path. Relative imports resolve from its directory. */
  filename?: string;
  /** Reads imported `.d2` files. Imports stay unread when this is omitted. */
  host?: Host;
}

const MAX_BOARD_IMPORT_DEPTH = 32;
const MAX_IMPORT_BYTES = 1_000_000;

export function parseBoardTree(d2: string, options: BoardTreeOptions = {}): BoardTreeNode {
  const model = parseD2(d2);
  if (options.host && options.filename && options.host.canRead()) {
    inlineBoardImports(model, options.host, options.filename, [], new Map());
  }
  return treeFromModel(model, d2);
}

/**
 * Boards that exist only in an imported `.d2` file are attached to the board
 * that imported them. Shape imports (`box: @file`) and partial imports stay
 * out: a `layers` block inside a shape is not a board. Reading goes through
 * the host, so a path outside the host's roots is refused.
 */
function inlineBoardImports(model: BoardModel, host: Host, from: string, stack: string[], cache: Map<string, BoardModel>): void {
  if (stack.length > MAX_BOARD_IMPORT_DEPTH) return;
  const count = model.boards.length;
  for (let i = 0; i < count; i++) {
    const board = model.boards[i];
    for (const spec of board.imports) {
      if (spec.prefix || spec.partial.length || spec.file.endsWith(".d2t")) continue;
      if (!host.canRead()) continue;
      const resource = host.path.resolve(from, spec.file);
      if (!withinRoots(host, resource, spec.file) || stack.includes(resource)) continue;
      let child = cache.get(resource);
      if (!child) {
        const read = readResource(host, from, spec.file);
        // A confined host already refuses an oversized file before reading it. This drops a host that returned the text anyway.
        if (!read.result.ok || read.result.text.length > MAX_IMPORT_BYTES || read.resource !== resource) continue;
        child = parseD2(read.result.text);
        cache.set(resource, child);
        inlineBoardImports(child, host, resource, [...stack, resource], cache);
      }
      graftBoards(model, board, child);
    }
  }
}

function graftBoards(model: BoardModel, dest: Board, imported: BoardModel): void {
  const destIndex = model.boards.indexOf(dest);
  if (destIndex < 0 || imported.boards.length < 2) return;
  const map = new Map<number, number>([[0, destIndex]]);
  const shift = model.boards.filter((board) => board.parent === destIndex).length;
  for (let i = 1; i < imported.boards.length; i++) {
    const src = imported.boards[i];
    const copy: Board = {
      ...src,
      nameParts: src.nameParts.map((part) => ({ text: part.text, quoted: part.quoted })),
      imports: [],
      nameAt: null,
      parent: null,
    };
    model.boards.push(copy);
    map.set(i, model.boards.length - 1);
  }
  for (let i = 1; i < imported.boards.length; i++) {
    const copy = model.boards[map.get(i)!];
    const parentOld = imported.boards[i].parent;
    const parent = parentOld == null ? destIndex : (map.get(parentOld) ?? destIndex);
    copy.parent = parent;
    if (parent === destIndex) copy.order += shift;
  }
}

export function boardView(node: BoardTreeNode): BoardView {
  return { kind: node.kind, name: node.name, target: node.target, children: node.children.map(boardView) };
}

function treeFromModel(model: BoardModel, text: string): BoardTreeNode {
  const root = makeNode("root", "", "", null, null);
  const placed = new Map<Board, Built>();
  const pending: PendingLink[] = [];
  const base = model.boards[0];
  if (base) {
    placed.set(base, root);
    pending.push(...rawLinks(base, root));
  }
  for (const board of model.boards) {
    if (board.kind === "base") continue;
    const parentModel = board.parent == null ? base : model.boards[board.parent];
    const parent = (parentModel && placed.get(parentModel)) || root;
    const leaf = ensureChain(parent, board.kind, board.nameParts, positionAt(text, board.nameAt));
    placed.set(board, leaf);
    pending.push(...rawLinks(board, leaf));
  }
  for (const link of pending) {
    const resolved = resolveLink(link.raw, link.offset, link.node, root);
    if (resolved) link.node.links.push(resolved);
  }
  for (const node of flatten(root)) node.links.sort((a, b) => a.offset - b.offset || a.raw.localeCompare(b.raw));
  return strip(root);
}

function makeNode(kind: BoardKind, name: string, target: string, parent: Built | null, position: BoardSourcePosition | null): Built {
  return { kind, name, target, position, children: [], links: [], parent };
}

function ensureChain(parent: Built, kind: BoardKind, parts: BoardNamePart[], position: BoardSourcePosition | null): Built {
  const steps = chainSteps(kind, parts);
  let node = parent;
  for (const step of steps) {
    const existing = node.children.find((child) => child.kind === step.kind && child.name === step.name) as Built | undefined;
    if (existing) {
      node = existing;
      continue;
    }
    const target = childTarget(node.target, step.kind, step.name);
    const created = makeNode(step.kind, step.name, target, node, position);
    node.children.push(created);
    node = created;
  }
  return node;
}

/** The first segment is this board's name. A later unquoted `layers`, `scenarios`, or `steps` opens the next board. */
function chainSteps(kind: BoardKind, parts: BoardNamePart[]): { kind: BoardKind; name: string }[] {
  if (!parts.length) return [];
  const steps = [{ kind, name: parts[0].text }];
  let i = 1;
  while (i + 1 < parts.length) {
    const keyword = parts[i];
    const nested = keywordKind(keyword);
    if (!nested) break;
    steps.push({ kind: nested, name: parts[i + 1].text });
    i += 2;
  }
  return steps;
}

function keywordKind(part: BoardNamePart): BoardKind | null {
  if (part.quoted) return null;
  const text = part.text.toLowerCase();
  if (text === "layers") return "layer";
  if (text === "scenarios") return "scenario";
  if (text === "steps") return "step";
  return null;
}

function childTarget(parent: string, kind: BoardKind, name: string): string {
  const keyword = kind === "layer" ? "layers" : kind === "scenario" ? "scenarios" : "steps";
  const piece = `${keyword}.${formatTargetSegment(name)}`;
  return parent ? `${parent}.${piece}` : piece;
}

export function formatTargetSegment(text: string): string {
  if (!segmentNeedsQuotes(text)) return text;
  // A carriage return in single quotes would be a literal `\r`, which `d2 --target` does not decode.
  if (text.includes("\n") || text.includes("\r") || !text.includes('"')) {
    return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
  }
  return `'${text.replace(/'/g, "''")}'`;
}

function segmentNeedsQuotes(text: string): boolean {
  if (text === "" || /\s/u.test(text)) return true;
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === "-" && i + 1 < chars.length && chars[i + 1] !== "-") continue;
    if (KEY_SPECIAL.has(ch)) return true;
  }
  return false;
}

function rawLinks(board: Board, node: Built): PendingLink[] {
  const found: PendingLink[] = [];
  const push = (value: string, offset: number) => found.push({ node, raw: value.trim(), offset });
  for (const field of board.rootFields) {
    if (field.path === "link" && !isNullLiteral(field.value)) push(field.value, field.offset);
  }
  for (const shape of board.nodes) pushField(board, shape.fields, shape.classes, shape.offset, push);
  for (const edge of board.edges) pushField(board, edge.fields, edge.classes, edge.offset, push);
  return found;
}

function pushField(
  board: Board,
  fields: Field[],
  classes: string[],
  at: number,
  push: (value: string, offset: number) => void,
): void {
  const direct = fields.find((field) => field.path === "link");
  if (direct) {
    if (!isNullLiteral(direct.value)) push(direct.value, direct.offset);
    return;
  }
  let fromClass: Field | undefined;
  for (const name of classes) {
    const link = board.classDefs.get(name.toLowerCase())?.find((field) => field.path === "link" && !isNullLiteral(field.value));
    if (link) fromClass = link;
  }
  if (fromClass) push(fromClass.value, at);
}

function resolveLink(raw: string, offset: number, from: Built, root: Built): BoardLink | null {
  const text = unwrapQuoted(raw) ?? raw;
  if (hasScheme(text)) return null;
  const parsed = parseKey(text);
  if (!parsed) {
    if (looksLikeBoardLink(text) && !looksLikeUrl(text)) return { raw, target: null, unresolved: true, offset };
    return null;
  }
  const head = parsed[0];
  if (!head) return null;
  if (!head.quoted && head.text === "root") {
    if (parsed.length === 1) return { raw, target: root.target, unresolved: false, offset };
    const second = parsed[1];
    if (!second || second.quoted || !BOARD_KEYWORDS.has(second.text.toLowerCase())) return null;
    return finish(raw, offset, walk(root, parsed.slice(1)), text);
  }
  if (!head.quoted && (head.text === "_" || BOARD_KEYWORDS.has(head.text.toLowerCase()))) {
    let scope: Built = from;
    let i = 0;
    while (i < parsed.length && !parsed[i].quoted && parsed[i].text === "_") {
      if (!scope.parent) return { raw, target: null, unresolved: true, offset };
      scope = scope.parent;
      i++;
    }
    if (i === parsed.length) return { raw, target: scope.target, unresolved: false, offset };
    return finish(raw, offset, walk(scope, parsed.slice(i)), text);
  }
  if (parsed.length === 1 && !head.quoted && from.parent) {
    const sibling = from.parent.children.some((child) => child.kind === from.kind && child.name === head.text);
    if (sibling) return { raw, target: null, unresolved: true, offset };
  }
  return null;
}

function finish(raw: string, offset: number, node: Built | null, text: string): BoardLink | null {
  if (node) return { raw, target: node.target, unresolved: false, offset };
  // `layers.html?download=1` is a URL that happens to start with a board keyword.
  if (looksLikeUrl(text) && !text.startsWith("_.")) return null;
  return { raw, target: null, unresolved: true, offset };
}

function walk(start: Built, parts: KeySeg[]): Built | null {
  let node: Built = start;
  let i = 0;
  while (i < parts.length) {
    if (i + 1 >= parts.length) return null;
    const keyword = parts[i];
    const name = parts[i + 1];
    if (keyword.quoted || !BOARD_KEYWORDS.has(keyword.text.toLowerCase())) return null;
    const kind = keyword.text.toLowerCase() === "layers" ? "layer" : keyword.text.toLowerCase() === "scenarios" ? "scenario" : "step";
    const child = node.children.find((item) => item.kind === kind && item.name === name.text) as Built | undefined;
    if (!child) return null;
    node = child;
    i += 2;
  }
  return node;
}

function looksLikeBoardLink(text: string): boolean {
  const head = text.split(".", 1)[0]?.trim().toLowerCase() ?? "";
  return head === "root" || head === "_" || BOARD_KEYWORDS.has(head);
}

function looksLikeUrl(text: string): boolean {
  if (hasScheme(text)) return true;
  return !text.includes('"') && !text.includes("'") && /[/?#]/.test(text);
}

function hasScheme(text: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(text);
}

/** A value that is one quoted string, such as `"layers.api"`. A path with an inner quote stays as written. */
function unwrapQuoted(text: string): string | null {
  if (text.length < 2) return null;
  const quote = text[0];
  if ((quote !== '"' && quote !== "'") || text[text.length - 1] !== quote) return null;
  const body = text.slice(1, -1);
  if (quote === '"' && body.includes('"')) return null;
  if (quote === "'" && body.includes("'")) return null;
  return body.replace(/\\(.)/g, "$1");
}

function parseKey(text: string): KeySeg[] | null {
  let i = 0;
  const segs: KeySeg[] = [];
  const skip = () => {
    while (text[i] === " " || text[i] === "\t") i++;
  };
  const read = (): KeySeg | null => {
    skip();
    if (text[i] === '"' || text[i] === "'") {
      const quote = text[i];
      i++;
      let body = "";
      while (i < text.length && text[i] !== quote && text[i] !== "\n") {
        if (text[i] === "\\" && i + 1 < text.length) {
          body += text[i + 1];
          i += 2;
          continue;
        }
        body += text[i];
        i++;
      }
      if (text[i] !== quote) return null;
      i++;
      return { text: body, quoted: true };
    }
    const start = i;
    while (i < text.length && text[i] !== "." && text[i] !== " " && text[i] !== "\t") i++;
    if (i === start) return null;
    return { text: text.slice(start, i), quoted: false };
  };
  const first = read();
  if (!first) return null;
  segs.push(first);
  for (;;) {
    const save = i;
    skip();
    if (text[i] !== ".") {
      i = save;
      break;
    }
    i++;
    const next = read();
    if (!next) return null;
    segs.push(next);
  }
  skip();
  return i === text.length ? segs : null;
}

function positionAt(text: string, offset: number | null): BoardSourcePosition | null {
  if (offset == null || offset < 0) return null;
  let line = 1;
  let column = 1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i++) {
    if (text[i] === "\n") {
      line++;
      column = 1;
    } else column++;
  }
  return { offset, line, column };
}

function flatten(node: Built): Built[] {
  return [node, ...node.children.flatMap((child) => flatten(child as Built))];
}

function strip(node: Built): BoardTreeNode {
  return {
    kind: node.kind,
    name: node.name,
    target: node.target,
    position: node.position,
    links: node.links,
    children: node.children.map((child) => strip(child as Built)),
  };
}
