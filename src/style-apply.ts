import type { Board, BoardEdge, BoardModel, BoardNode } from "./d2-board.ts";
import { globBlocksEdge, globBlocksNode, normalizeProp } from "./d2-board.ts";
import type { EdgeSelector, NodeSelector, ParsedSelector, StyleRule } from "./style-rules.ts";

/** One declaration to emit. The source file is left untouched. */
export interface StyleWrite {
  /** D2 path of the shape, or an edge reference such as `(a -> b)[0]`. */
  target: string;
  property: string;
  value: string;
}

/**
 * One shared map for shapes and connections. Later rules replace earlier
 * ones on the same target and property. There is no specificity.
 * Author fields and author globs are left alone. Class values are not.
 */
interface WinSet {
  /** Last write for each target and property. A later win deletes and reinserts, so that property sorts later. */
  wins: Map<string, StyleWrite>;
  /** Targets in first-write order. A later win does not move a target. */
  targets: string[];
  seen: Set<string>;
}

/**
 * Applies rules to the base board. Later rules replace earlier ones on the
 * same target and property. There is no specificity.
 * Author fields and author globs are left alone. Class values are not.
 * A class-only selector also matches connections that carry those classes.
 */
export function applyRules(model: BoardModel, rules: readonly StyleRule[]): StyleWrite[] {
  const board = model.boards[0];
  if (!board) return [];
  const applied: WinSet = { wins: new Map(), targets: [], seen: new Set() };
  for (const rule of rules) {
    if (rule.error || !rule.parsed || !rule.declarations.length) continue;
    if (rule.parsed.kind === "edge" && rule.parsed.edge) applyEdge(board, rule.parsed, rule.parsed.edge, rule, applied);
    else if (rule.parsed.node) applyNode(board, rule.parsed, rule.parsed.node, rule, applied);
  }
  return writesInOrder(applied);
}

/** Targets stay in first-write order. Properties follow the wins map, which reinserts a later win. */
function writesInOrder(applied: WinSet): StyleWrite[] {
  const byTarget = new Map<string, StyleWrite[]>();
  for (const target of applied.targets) byTarget.set(target, []);
  for (const write of applied.wins.values()) byTarget.get(write.target)?.push(write);
  return applied.targets.flatMap((target) => byTarget.get(target) ?? []);
}

/** First segments that set a field. Anything else is a new object, which d2 would render as a shape. */
const FIELD_ROOT = new Set([
  "style",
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

function writableField(property: string): boolean {
  const root = property.split(".")[0] ?? "";
  return FIELD_ROOT.has(root);
}

/** A connection can take these. Width, height, grid, top, left, near, direction, and constraint stay on shapes. */
const CONNECTION_FIELD = new Set(["style", "label", "tooltip", "link", "icon"]);

function connectionField(property: string): boolean {
  const root = property.split(".")[0] ?? "";
  return CONNECTION_FIELD.has(root);
}

/**
 * `.flow` and `.flow.hot`: one compound, classes only.
 * A combinator, `#path`, shape word, or `*` does not match connections.
 */
function classOnly(selector: NodeSelector): string[] | null {
  if (selector.combinators.length !== 0 || selector.compounds.length !== 1) return null;
  const compound = selector.compounds[0];
  if (!compound || compound.universal || compound.path || compound.shape || compound.classes.length === 0) return null;
  return compound.classes;
}

function edgeHasClasses(edge: BoardEdge, classes: readonly string[]): boolean {
  return classes.every((name) => edge.classes.some((item) => item.toLowerCase() === name.toLowerCase()));
}

function applyNode(board: Board, parsed: ParsedSelector, selector: NodeSelector, rule: StyleRule, applied: WinSet): void {
  for (const node of candidateNodes(board, parsed.bucket)) {
    if (!matchesNode(selector, node, board)) continue;
    writeFields(applied, rule, node.path, node.fields, (property) => globBlocksNode(board, node, property), () => true);
  }
  const classes = classOnly(selector);
  if (!classes) return;
  for (const edge of board.edges) {
    if (!edgeHasClasses(edge, classes)) continue;
    writeFields(applied, rule, edgeRef(edge), edge.fields, (property) => globBlocksEdge(board, edge, property), connectionField);
  }
}

function applyEdge(board: Board, parsed: ParsedSelector, selector: EdgeSelector, rule: StyleRule, applied: WinSet): void {
  const destBucket = parsed.bucket;
  const dests = new Set(candidateNodes(board, destBucket).map((node) => node.path.toLowerCase()));
  for (const edge of board.edges) {
    const dest = selector.dir === "<-" ? edge.from : edge.to;
    if (!dests.has(dest.toLowerCase())) continue;
    if (!matchesEdge(selector, edge, board)) continue;
    writeFields(applied, rule, edgeRef(edge), edge.fields, (property) => globBlocksEdge(board, edge, property), () => true);
  }
}

function writeFields(
  applied: WinSet,
  rule: StyleRule,
  target: string,
  fields: readonly { path: string }[],
  blocked: (property: string) => boolean,
  allow: (property: string) => boolean,
): void {
  for (const decl of rule.declarations) {
    const property = normalizeProp(decl.property);
    if (!property || !decl.value.trim() || !writableField(property) || !allow(property)) continue;
    if (fields.some((field) => field.path === property)) continue;
    if (blocked(property)) continue;
    put(applied, target, property, decl.value.trim());
  }
}

function candidateNodes(board: Board, bucket: ParsedSelector["bucket"]): BoardNode[] {
  if (bucket.kind === "path") {
    const node = board.byPath.get(bucket.value);
    return node ? [node] : [];
  }
  if (bucket.kind === "class") return board.byClass.get(bucket.value) ?? [];
  if (bucket.kind === "shape") return board.byShape.get(bucket.value) ?? [];
  return board.nodes;
}

/** Rightmost compound first, then the combinator to its left. */
function matchesNode(selector: NodeSelector, node: BoardNode, board: Board): boolean {
  return matchFrom(selector, selector.compounds.length - 1, node, board);
}

function matchFrom(selector: NodeSelector, index: number, node: BoardNode, board: Board): boolean {
  const compound = selector.compounds[index];
  if (!compound) return false;
  const rooted = index === 0;
  // `#a.b` after a combinator is the path from the previous step, not from the root.
  if (!rooted && compound.path?.includes(".")) {
    if (!compoundMatches(compound, node, "suffix")) return false;
    const anchor = anchorOf(node, compound.path, board);
    if (!anchor || selector.combinators[index - 1] === "child" || !isAncestor(anchor, node, board)) return false;
    return matchFrom(selector, index - 1, anchor, board);
  }
  const pathMode = !rooted && compound.path ? "key" : "absolute";
  if (!compoundMatches(compound, node, pathMode)) return false;
  if (index === 0) return true;
  const combinator = selector.combinators[index - 1];
  const parent = node.parent ? board.byPath.get(node.parent.toLowerCase()) : undefined;
  if (combinator === "child") return !!parent && matchFrom(selector, index - 1, parent, board);
  const seen = new Set<string>();
  let current = parent;
  while (current && !seen.has(current.path.toLowerCase())) {
    seen.add(current.path.toLowerCase());
    if (matchFrom(selector, index - 1, current, board)) return true;
    current = current.parent ? board.byPath.get(current.parent.toLowerCase()) : undefined;
  }
  return false;
}

function ownKey(node: BoardNode): string {
  const at = node.path.lastIndexOf(".");
  return at < 0 ? node.path : node.path.slice(at + 1);
}

/** The shape just outside a relative `#a.b`: `wrap` for `wrap.a.b`. */
function anchorOf(node: BoardNode, rel: string, board: Board): BoardNode | null {
  const nodeParts = node.path.split(".");
  const relParts = rel.split(".");
  if (nodeParts.length <= relParts.length) return null;
  for (let i = 0; i < relParts.length; i++) {
    if (nodeParts[nodeParts.length - relParts.length + i]!.toLowerCase() !== relParts[i]!.toLowerCase()) return null;
  }
  const prefix = nodeParts.slice(0, nodeParts.length - relParts.length).join(".");
  return board.byPath.get(prefix.toLowerCase()) ?? null;
}

function isAncestor(ancestor: BoardNode, node: BoardNode, board: Board): boolean {
  const seen = new Set<string>();
  let current = node.parent ? board.byPath.get(node.parent.toLowerCase()) : undefined;
  while (current && !seen.has(current.path.toLowerCase())) {
    if (current.path.toLowerCase() === ancestor.path.toLowerCase()) return true;
    seen.add(current.path.toLowerCase());
    current = current.parent ? board.byPath.get(current.parent.toLowerCase()) : undefined;
  }
  return false;
}

function pathTailIs(nodePath: string, rel: string): boolean {
  const nodeParts = nodePath.toLowerCase().split(".");
  const relParts = rel.toLowerCase().split(".");
  if (nodeParts.length <= relParts.length) return false;
  return relParts.every((part, index) => nodeParts[nodeParts.length - relParts.length + index] === part);
}

function compoundMatches(compound: NodeSelector["compounds"][number], node: BoardNode, pathMode: "absolute" | "key" | "suffix"): boolean {
  if (compound.path) {
    const want = compound.path.toLowerCase();
    if (pathMode === "absolute" && want !== node.path.toLowerCase()) return false;
    if (pathMode === "key" && want !== ownKey(node).toLowerCase()) return false;
    if (pathMode === "suffix" && !pathTailIs(node.path, compound.path)) return false;
  }
  if (compound.shape && compound.shape !== node.effectiveShape) return false;
  for (const name of compound.classes) {
    if (!node.classes.some((item) => item.toLowerCase() === name.toLowerCase())) return false;
  }
  return compound.universal || !!compound.path || !!compound.shape || compound.classes.length > 0;
}

function matchesEdge(selector: EdgeSelector, edge: BoardEdge, board: Board): boolean {
  if (selector.index !== "*" && selector.index !== edge.index) return false;
  let srcPath = edge.from;
  let dstPath = edge.to;
  if (selector.dir === "<-") {
    if (edge.direction !== "->") return false;
    srcPath = edge.to;
    dstPath = edge.from;
  } else if (edge.direction !== selector.dir) return false;
  const src = board.byPath.get(srcPath.toLowerCase());
  const dst = board.byPath.get(dstPath.toLowerCase());
  if (!src || !dst) return false;
  return matchesNode(selector.src, src, board) && matchesNode(selector.dst, dst, board);
}

function put(applied: WinSet, target: string, property: string, value: string): void {
  if (!applied.seen.has(target)) {
    applied.seen.add(target);
    applied.targets.push(target);
  }
  const key = `${target}\0${property}`;
  applied.wins.delete(key);
  applied.wins.set(key, { target, property, value });
}

export function connectionRef(from: string, direction: string, to: string, index: number): string {
  return `(${quotePath(from)} ${direction} ${quotePath(to)})[${index}]`;
}

function edgeRef(edge: BoardEdge): string {
  return connectionRef(edge.from, edge.direction, edge.to, edge.index);
}

function quotePath(nodePath: string): string {
  return nodePath.split(".").map(quoteSeg).join(".");
}

function quoteSeg(seg: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(seg)) return seg;
  return `"${seg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
