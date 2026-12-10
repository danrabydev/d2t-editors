/**
 * The object and connection set each board would see, following D2 0.11.0.
 *
 * Scenarios and steps inherit the parent board's shapes and connections.
 * A step continues the previous step. Layers start with no shapes and no
 * connections. Classes are copied from the parent: a layer sees every class
 * the parent defines, and a scenario or step sees classes written before it.
 * Connection indexes are not renumbered when an earlier connection is removed.
 * A new connection is numbered by how many of that pair are still live, which
 * can collide with a survivor.
 */

import type { AuthorGlob, Board, BoardEdge, BoardNode, EdgeOp, Field, NodeDelete } from "./d2-board.ts";
import { fieldsBefore, indexBoard, isNullLiteral } from "./d2-board.ts";
import { connectionRef } from "./style-apply.ts";

export interface LiveShape {
  path: string;
  parent: string | null;
  label: string | null;
  classes: string[];
  shape: string | null;
  fields: Field[];
  offset: number;
}

export interface LiveConn {
  id: number;
  from: string;
  to: string;
  direction: BoardEdge["direction"];
  index: number;
  label: string | null;
  classes: string[];
  fields: Field[];
  offset: number;
}

export interface LiveView {
  shapes: Map<string, LiveShape>;
  conns: LiveConn[];
  globs: AuthorGlob[];
  classDefs: Map<string, Field[]>;
}

export interface Composed {
  view: LiveView;
  /** A board applyRules can match against. */
  board: Board;
  /** `from\\0to\\0dir\\0index` keys where two live connections share an index. */
  collisions: Set<string>;
}

let connSerial = 1;

function nextConnId(): number {
  connSerial += 1;
  return connSerial;
}

export function emptyView(): LiveView {
  return { shapes: new Map(), conns: [], globs: [], classDefs: new Map() };
}

export function cloneView(view: LiveView): LiveView {
  return {
    shapes: new Map([...view.shapes].map(([key, shape]) => [key, cloneShape(shape)])),
    conns: view.conns.map(cloneConn),
    globs: view.globs.map((glob) => ({ ...glob, fields: [...glob.fields] })),
    classDefs: new Map([...view.classDefs].map(([name, fields]) => [name, fields.map((field) => ({ ...field }))])),
  };
}

function cloneShape(shape: LiveShape): LiveShape {
  return { ...shape, classes: [...shape.classes], fields: shape.fields.map((field) => ({ ...field })) };
}

function cloneConn(conn: LiveConn): LiveConn {
  return { ...conn, classes: [...conn.classes], fields: conn.fields.map((field) => ({ ...field })) };
}

function shapeKey(path: string): string {
  return path.toLowerCase();
}

function connKey(from: string, to: string, direction: string): string {
  return `${from.toLowerCase()}\0${to.toLowerCase()}\0${direction}`;
}

function collisionKey(conn: LiveConn): string {
  return `${connKey(conn.from, conn.to, conn.direction)}\0${conn.index}`;
}

/** Classes this board defines at `before`. A negative `before` keeps every class. */
export function classesAt(board: Board, before: number, base: ReadonlyMap<string, Field[]>): Map<string, Field[]> {
  const map = new Map([...base].map(([name, fields]) => [name, fields.map((field) => ({ ...field }))]));
  for (const item of board.classOrder) {
    if (before >= 0 && item.offset >= before) continue;
    map.set(item.name, item.fields.map((field) => ({ ...field })));
  }
  for (const [name, fields] of board.classDefs) {
    if (map.has(name)) continue;
    if (before >= 0) continue;
    map.set(name, fields.map((field) => ({ ...field })));
  }
  return map;
}

function projectShape(node: BoardNode, before: number): LiveShape {
  const history = node.history.length ? node.history : node.fields;
  const fields = fieldsBefore(history, before);
  let label = node.offset < before ? node.label : null;
  let shape: string | null = null;
  let classes: string[] = [];
  const kept: Field[] = [];
  for (const field of fields) {
    kept.push(field);
    if (isNullLiteral(field.value)) {
      if (field.path === "shape") shape = null;
      if (field.path === "label") label = null;
      if (field.path === "class" || field.path === "classes") classes = [];
      continue;
    }
    if (field.path === "shape") shape = unquote(field.value);
    if (field.path === "label") label = unquote(field.value);
    if (field.path === "class" || field.path === "classes") classes = parseClassList(field.value);
  }
  if (!shape && node.shape && !node.history.length && node.offset < before) shape = node.shape;
  if (!classes.length && node.classes.length && !node.history.some((field) => field.path === "class" || field.path === "classes") && node.offset < before) {
    classes = [...node.classes];
  }
  return { path: node.path, parent: node.parent, label, classes, shape, fields: kept, offset: node.offset };
}

/** A later field updates that field. Shape, class, label, and every other field stay. */
function mergeShape(base: LiveShape, over: LiveShape): LiveShape {
  const fields = new Map(base.fields.map((field) => [field.path, { ...field }]));
  let label = base.label;
  let shape = base.shape;
  let classes = [...base.classes];
  for (const field of over.fields) {
    if (isNullLiteral(field.value)) {
      fields.delete(field.path);
      if (field.path === "shape") shape = null;
      if (field.path === "label") label = null;
      if (field.path === "class" || field.path === "classes") classes = [];
      continue;
    }
    fields.set(field.path, { ...field });
    if (field.path === "shape") shape = unquote(field.value);
    if (field.path === "label") label = unquote(field.value);
    if (field.path === "class" || field.path === "classes") classes = parseClassList(field.value);
  }
  return { path: base.path, parent: base.parent, label, classes, shape, fields: [...fields.values()], offset: base.offset };
}

function removeTree(shapes: Map<string, LiveShape>, path: string): void {
  const key = shapeKey(path);
  for (const name of [...shapes.keys()]) {
    if (name === key || name.startsWith(`${key}.`)) shapes.delete(name);
  }
}

function lastKill(path: string, deletes: readonly NodeDelete[], before: number): number {
  let last = -1;
  const parts = path.split(".");
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join(".").toLowerCase();
    for (const del of deletes) {
      if (del.offset >= before) continue;
      if (del.path.toLowerCase() !== prefix) continue;
      if (del.offset > last) last = del.offset;
    }
  }
  return last;
}

/**
 * Shapes, connections, globs, and classes visible in `board` just before `before`.
 * `layer` drops inherited shapes, connections, and globs. Classes still come from `entry`.
 */
export function compose(board: Board, entry: LiveView, before: number, layer: boolean): LiveView {
  const shapes = new Map<string, LiveShape>();
  if (!layer) {
    for (const [key, shape] of entry.shapes) {
      if (lastKill(shape.path, board.nodeDeletes, before) >= 0) continue;
      shapes.set(key, cloneShape(shape));
    }
  }
  const events: { at: number; kind: "del" | "node"; path?: string; node?: BoardNode }[] = [];
  for (const del of board.nodeDeletes) {
    if (del.offset < before) events.push({ at: del.offset, kind: "del", path: del.path });
  }
  for (const node of board.nodes) {
    if (node.offset < before) events.push({ at: node.offset, kind: "node", node });
  }
  events.sort((a, b) => a.at - b.at || (a.kind === "del" ? 0 : 1) - (b.kind === "del" ? 0 : 1));
  for (const event of events) {
    if (event.kind === "del" && event.path) removeTree(shapes, event.path);
    else if (event.node) {
      const shape = projectShape(event.node, before);
      const key = shapeKey(shape.path);
      const prev = shapes.get(key);
      shapes.set(key, prev ? mergeShape(prev, shape) : shape);
    }
  }
  const conns = layer ? [] : entry.conns.filter((conn) => conn.offset < before).map(cloneConn);
  replayEdges(conns, board.edgeOps.filter((op) => op.offset < before));
  const livePaths = new Set(shapes.keys());
  const kept = conns.filter((conn) => livePaths.has(shapeKey(conn.from)) && livePaths.has(shapeKey(conn.to)));
  const globs = layer ? [] : entry.globs.filter((glob) => glob.offset < before).map((glob) => ({ ...glob, fields: [...glob.fields] }));
  for (const glob of board.globs) {
    if (glob.offset < before) globs.push({ ...glob, fields: [...glob.fields] });
  }
  return { shapes, conns: kept, globs, classDefs: classesAt(board, before, entry.classDefs) };
}

function replayEdges(conns: LiveConn[], ops: readonly EdgeOp[]): void {
  const ordered = [...ops].sort((a, b) => a.offset - b.offset || a.seq - b.seq);
  for (const op of ordered) {
    if (op.kind === "delete" && op.index != null) {
      for (let i = conns.length - 1; i >= 0; i--) {
        const conn = conns[i];
        if (conn && sameEnd(conn, op) && conn.index === op.index) conns.splice(i, 1);
      }
      continue;
    }
    if (op.kind === "add") {
      const index = conns.filter((conn) => sameEnd(conn, op)).length;
      conns.push({
        id: nextConnId(),
        from: op.from,
        to: op.to,
        direction: op.direction,
        index,
        label: op.label,
        classes: [],
        fields: [],
        offset: op.offset,
      });
      continue;
    }
    const targets =
      op.index == null
        ? lastAdded(conns, op)
        : conns.filter((conn) => sameEnd(conn, op) && conn.index === op.index);
    for (const conn of targets) applyConnField(conn, op.prop, op.value, op.offset);
  }
}

function lastAdded(conns: readonly LiveConn[], op: EdgeOp): LiveConn[] {
  for (let i = conns.length - 1; i >= 0; i--) {
    const conn = conns[i];
    if (conn && sameEnd(conn, op)) return [conn];
  }
  return [];
}

function sameEnd(conn: LiveConn, op: EdgeOp): boolean {
  return connKey(conn.from, conn.to, conn.direction) === connKey(op.from, op.to, op.direction);
}

function applyConnField(conn: LiveConn, prop: string, value: string, offset: number): void {
  if (!prop) return;
  if (isNullLiteral(value)) {
    conn.fields = conn.fields.filter((field) => field.path !== prop);
    if (prop === "class" || prop === "classes") conn.classes = [];
    if (prop === "label") conn.label = null;
    return;
  }
  const field: Field = { path: prop, value, offset, glob: false };
  const at = conn.fields.findIndex((item) => item.path === prop);
  if (at >= 0) conn.fields[at] = field;
  else conn.fields.push(field);
  if (prop === "class" || prop === "classes") conn.classes = parseClassList(value);
  if (prop === "label") conn.label = unquote(value);
}

/** Parser edges, used for a board that does not delete a connection. Indexes match source order. */
export function connsFromEdges(edges: readonly BoardEdge[]): LiveConn[] {
  return edges.map((edge) => ({
    id: nextConnId(),
    from: edge.from,
    to: edge.to,
    direction: edge.direction,
    index: edge.index,
    label: edge.label,
    classes: [...edge.classes],
    fields: edge.fields.map((field) => ({ ...field })),
    offset: edge.offset,
  }));
}

export function collisionsOf(conns: readonly LiveConn[]): Set<string> {
  const counts = new Map<string, number>();
  for (const conn of conns) {
    const key = collisionKey(conn);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const out = new Set<string>();
  for (const [key, count] of counts) if (count > 1) out.add(key);
  return out;
}

export function connCollisionKey(conn: LiveConn): string {
  return collisionKey(conn);
}

export function materialize(view: LiveView, kind: Board["kind"], name: string | null): Composed {
  const board = blankBoard(kind, name);
  board.globs = view.globs.map((glob) => ({ ...glob, fields: [...glob.fields] }));
  board.classDefs = new Map([...view.classDefs].map(([key, fields]) => [key, fields.map((field) => ({ ...field }))]));
  for (const shape of view.shapes.values()) {
    const node: BoardNode = {
      path: shape.path,
      parent: shape.parent,
      children: [],
      label: shape.label,
      offset: shape.offset,
      classes: [...shape.classes],
      shape: shape.shape,
      effectiveShape: "rectangle",
      fields: shape.fields.map((field) => ({ ...field })),
      history: shape.fields.map((field) => ({ ...field })),
      inEdges: [],
      outEdges: [],
    };
    board.nodes.push(node);
  }
  for (const conn of view.conns) {
    board.edges.push({
      from: conn.from,
      to: conn.to,
      direction: conn.direction,
      index: conn.index,
      label: conn.label,
      classes: [...conn.classes],
      fields: conn.fields.map((field) => ({ ...field })),
      declaredIndex: conn.index,
      offset: conn.offset,
      seq: conn.id,
    });
  }
  indexBoard(board);
  return { view, board, collisions: collisionsOf(view.conns) };
}

function blankBoard(kind: Board["kind"], name: string | null): Board {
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

export function shapeRef(path: string): string {
  return path.split(".").map(quoteSeg).join(".");
}

export function connRef(conn: LiveConn): string {
  return connectionRef(conn.from, conn.direction, conn.to, conn.index);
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
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return text;
}

function quoteSeg(seg: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(seg)) return seg;
  return `"${seg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
