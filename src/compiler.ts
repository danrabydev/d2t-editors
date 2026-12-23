/**
 * d2t — stable identity preprocessor for D2.
 *
 * Source convention (already valid D2 keys; the comma is not a new token):
 *   id,parent: Label     parent is another stable id
 *   id,: Label           empty parent → root
 *   key: Label           belongs to the container it is written in
 *   child -> other       an existing id, or a shape created where the edge is written
 *
 * The first shape with a leaf owns that short id. The same leaf in another
 * container is a new shape whose id is its path, so `red` inside `red` is
 * `red.red`. A root key whose leaf already exists reopens that shape.
 * Connections use an existing id when one matches, and otherwise create the
 * missing shape. Each shape is emitted where it was written. A later block of
 * that same shape joins the one just before it only when no statement sits
 * between them. A null, a label, an edge, or any other statement ends that
 * run, and the next block is its own statement. Distinct shapes stay in the
 * order they were written, which globs and layout engines such as Tala use.
 *
 * `scenarios`, `steps`, and `layers` are boards. A scenario inherits its parent
 * board's ids. The first step inherits the parent board and each later step
 * inherits the previous step, in source order. A layer starts blank. Shapes
 * declared on a board stay there. `vars` and `classes` stay opaque.
 */

import { followsBlockFence, inlineBlockCloser } from "./block-closer.ts";
import { CalcError, resolveCalcDetailed } from "./calc.ts";
import type { Host } from "./host.ts";
import { linkImports, type ReadFile } from "./imports.ts";
import { loadJsonVars, unmaskJsonText } from "./json-vars.ts";
import { MAX_SOURCE_BYTES } from "./limits.ts";
import { isSizeFailure } from "./size-failure.ts";
import { LineIndex } from "./lexer.ts";
import { expandTemplates, locate, retargetLoopOffset } from "./templates.ts";

export interface DiagnosticLink {
  message: string;
  file?: string;
  line: number;
  column: number;
  offset: number;
  length: number;
}

export interface Diagnostic {
  severity: "error" | "warning";
  /** Stable id such as D2T081. See docs/DIAGNOSTICS.md. */
  code?: string;
  message: string;
  line: number;
  column: number;
  offset: number;
  length: number;
  /** Another place that explains this error, such as the imported template. */
  related?: DiagnosticLink[];
}

export interface CompiledObject {
  id: string;
  parent: string;
  path: string;
  label: string | null;
  line: number;
  column: number;
  childIds: string[];
}

export interface CompiledLink {
  from: string;
  to: string;
  label: string | null;
  arrow: string;
  line: number;
}

export interface SymbolUse {
  /** Stable id, or for plain D2 the full object path this token names. */
  symbol: string;
  role: "declare" | "parent" | "endpoint" | "near";
  offset: number;
  length: number;
}

export interface CompileResult {
  ok: boolean;
  passthrough: boolean;
  d2: string;
  diagnostics: Diagnostic[];
  objects: CompiledObject[];
  links: CompiledLink[];
  symbols: SymbolUse[];
  /** Absolute paths of .d2t files imported by this source, including transitive ones. */
  imports: string[];
  /**
   * Absolute paths this compile reads besides its own source: `.d2t` imports and
   * stylesheets (explicit `stylesheet: @` files, sibling `.d2css`, and the sibling
   * sheets of imported diagrams). The style pass fills in the stylesheets.
   */
  dependencies: string[];
  /** True when the file has no diagram of its own: only templates, imports of those, and comments. */
  templateOnly: boolean;
}

export { MAX_SOURCE_BYTES };
const MAX_BLOCK_DEPTH = 64;
/** Steps share ancestor id tables. A snapshot is taken every this many boards so lookup stays bounded. */
const SCOPE_JUMP = 32;

export interface CompileOptions {
  /** Prepend a "generated file" comment. Default false. */
  banner?: boolean;
  /** Filename used in the banner, diagnostics, and .d2t import paths. */
  filename?: string;
  /** Reads an absolute .d2t path while resolving `...@file.d2t`. Ignored when `host` is set. */
  readFile?: ReadFile;
  /**
   * File access, path operations, and import roots. When set, the core reads
   * imports through this host and does not derive a root from `filename`.
   */
  host?: Host;
}

const OPAQUE_KEYS = new Set(["vars", "classes"]);

/** Single-segment keys that are shape fields, not nested shapes. */
const SHAPE_FIELDS = new Set([
  "shape",
  "style",
  "class",
  "classes",
  "direction",
  "label",
  "icon",
  "tooltip",
  "link",
  "near",
  "width",
  "height",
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
  "annotation",
  "elk-layer-constraint",
  "source-arrowhead",
  "target-arrowhead",
  "vars",
]);

/** Unquoted reserved keys D2 0.12 rejects as object names or connection ends. */
const RESERVED_IDS = new Set([
  "annotation",
  "class",
  "classes",
  "constraint",
  "direction",
  "elk-layer-constraint",
  "grid-columns",
  "grid-gap",
  "grid-map",
  "grid-rows",
  "height",
  "horizontal-gap",
  "icon",
  "label",
  "layout",
  "left",
  "link",
  "near",
  "shape",
  "source-arrowhead",
  "style",
  "target-arrowhead",
  "tooltip",
  "top",
  "vars",
  "vertical-gap",
  "width",
]);

interface Seg {
  text: string;
  raw: string;
  offset: number;
}

interface KeyPath {
  segs: Seg[];
  raw: string;
}

interface Endpoint {
  single: boolean;
  text: string;
  raw: string;
  glob: boolean;
  segs: Seg[];
  /** Object id this endpoint was bound to, when it names a shape. */
  resolved?: string;
  /** Set when this end names another connection, such as `(a -> b)[0]`. */
  conn?: { endpoints: Endpoint[]; arrows: string[]; suffix: string };
}

interface EdgeRec {
  raw: string;
  column: number;
  offset: number;
  endpoints: Endpoint[];
  arrows: string[];
  hasLabel: boolean;
  labelRaw: string;
  blockRaw: string | null;
  grouped: boolean;
  groupSuffix: string;
  /**
   * When set, this edge is inside a sequence-diagram group, note, or span.
   * Endpoints are actors of that diagram ("" is the root board) and the edge
   * stays where it was written.
   */
  seqDiagram?: string;
}

type BoardKind = "layer" | "scenario" | "step";

/**
 * One board's own id writes. Ancestor ids stay on `parent` or, every
 * `SCOPE_JUMP` boards, in the shared `base` snapshot. A step does not copy
 * the parent tables.
 */
interface Scope {
  objects: Obj[];
  declared: Obj[];
  index: Map<string, Obj>;
  byScope: Map<string, Obj>;
  byLeaf: Map<string, Obj[]>;
  /** Folded ids created or copied in this layer. */
  owned: Set<string>;
  parent: Scope | null;
  depth: number;
  base: Map<string, Obj> | null;
  baseScope: Map<string, Obj> | null;
  baseLeaf: Map<string, Obj[]> | null;
}

/**
 * A scenario, step, or layer. `stmts` are the source pieces whose bodies belong
 * to this board. Nested boards are `kids`, in the order they were first named.
 */
interface BoardNode {
  kind: "base" | BoardKind;
  name: string;
  parent: BoardNode | null;
  kids: BoardNode[];
  stmts: BoardStmt[];
  scope: Scope | null;
}

/** One source statement that fills a board, or a child statement inside a group. */
interface BoardStmt {
  header: string;
  column: number;
  comments: string;
  items: Item[];
  pending: Entry[] | null;
  sourceFull: string;
  scope: Scope | null;
}

interface BoardLiteral {
  type: "literal";
  text: string;
  column: number;
  comments: string;
}

type BoardEmit = { type: "stmt"; stmt: BoardStmt } | BoardLiteral;

type Item =
  | { type: "comment"; text: string }
  | {
      type: "raw";
      text: string;
      column: number;
      nearId: string | null;
    }
  | { type: "edge"; edge: EdgeRec }
  | {
      type: "decl";
      id: string;
      hasLabel: boolean;
      labelRaw: string;
      labelColumn: number;
      column: number;
      comments: string;
      items: Item[];
      offset: number;
    }
  | {
      type: "nested";
      header: string;
      column: number;
      items: Item[];
      extracted: boolean;
      raw: string;
    }
  | {
      type: "boardgroup";
      header: string;
      column: number;
      comments: string;
      sourceFull: string;
      kids: BoardEmit[];
    }
  | {
      type: "boarddotted";
      header: string;
      column: number;
      comments: string;
      sourceFull: string;
      stmt: BoardStmt | null;
      kids: BoardEmit[] | null;
    };

interface Obj {
  id: string;
  /**
   * Identity for rename. Root shapes use `id`. A shape declared on a board uses
   * `boardPath + id`, so a layer's `app` is not the root `app`. Inherited uses
   * keep the original object's uid.
   */
  uid: string;
  /** Key segment written in the source. The path is these leaves, not the ids. */
  leaf: string;
  /** The declaration quoted this leaf, so the emitted key stays quoted. */
  quoted: boolean;
  parentId: string;
  linkedParent: string | null;
  /** Parent object in this board after linking. A copied parent stays on this board. */
  parentObj: Obj | null;
  hasLabel: boolean;
  labelRaw: string;
  labelColumn: number;
  column: number;
  comments: string;
  items: Item[];
  line: number;
  offset: number;
  order: number;
  children: Obj[];
}

interface KvEntry {
  kind: "kv";
  trivia: string;
  start: number;
  end: number;
  column: number;
  key: KeyPath;
  hasLabel: boolean;
  labelRaw: string;
  labelStart: number;
  header: string;
  full: string;
  opaque: boolean;
  block: Entry[] | null;
  blockRaw: string | null;
}

interface EdgeEntry {
  kind: "edge";
  trivia: string;
  start: number;
  end: number;
  column: number;
  edge: EdgeRec;
}

interface RawEntry {
  kind: "raw";
  trivia: string;
  start: number;
  end: number;
  column: number;
  full: string;
}

type Entry = KvEntry | EdgeEntry | RawEntry;

class Parser {
  readonly diags: Diagnostic[] = [];
  i = 0;
  depth = 0;
  readonly s: string;
  private readonly lines: LineIndex;

  constructor(s: string) {
    this.s = s;
    this.lines = new LineIndex(s);
  }

  get n() {
    return this.s.length;
  }

  ch(k = 0) {
    return this.s[this.i + k] ?? "";
  }

  pos(offset: number) {
    return this.lines.locate(Math.max(0, Math.min(offset, this.n)));
  }

  diag(offset: number, length: number, severity: Diagnostic["severity"], message: string, code: string) {
    const { line, column } = this.pos(offset);
    this.diags.push({ severity, code, message, line, column, offset, length });
  }

  hspace() {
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

  /** Padding between entries: whitespace, semicolons, comments. Returns trivia. */
  skipPadding(): string {
    const start = this.i;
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
      if (this.ch() === "\r") {
        this.i++;
        continue;
      }
      if (this.ch() === "\n") {
        this.i++;
        continue;
      }
      break;
    }
    return this.s.slice(start, this.i);
  }

  /**
   * `allowBareLeft` is set once a source key is already in hand.
   * `x <= y` and `x < y` are connections: the arrow is the single `<`.
   * A `<` that opens a key, or a `<` at the end of a line, stays text.
   */
  matchArrow(allowBareLeft = false): string | null {
    const s = this.s;
    const i = this.i;
    if (allowBareLeft && s[i] === "<" && s[i + 1] !== "-" && s[i + 1] !== ">" && s[i + 1] !== "*") {
      return bareLeftArrow(s, i) ? "<" : null;
    }
    // A backslash at the end of a line continues the arrow: `--\` then `->` is `-->`.
    const continued = (j: number): number => {
      if (s[j] !== "\\") return j;
      let k = j + 1;
      if (s[k] !== "\n" && s[k] !== "\r") return j;
      if (s[k] === "\r") k++;
      if (s[k] === "\n") k++;
      while (s[k] === " " || s[k] === "\t") k++;
      return k;
    };
    let j = i;
    const startHead = s[j] === "<" || s[j] === "*";
    if (startHead) j++;
    j = continued(j);
    if (s[j] !== "-") return null;
    let hyphens = 0;
    while (s[j] === "-") {
      hyphens++;
      j++;
      const next = continued(j);
      if (next !== j && s[next] === "-") j = next;
    }
    let endHead = s[j] === ">" || s[j] === "*";
    if (!endHead) {
      const next = continued(j);
      if (next !== j && (s[next] === ">" || s[next] === "*")) {
        j = next;
        endHead = true;
      }
    }
    if (endHead) j++;
    if (hyphens < 1) return null;
    // A single "-" is part of a key (`a-b`), not an arrow. `--`, `->`, `<-`, `<->`, `*--` are arrows.
    if (!startHead && !endHead && hyphens < 2) return null;
    if (s[i] === "*" && !endHead && hyphens < 2) return null;
    return s.slice(i, j);
  }

  isKeyStop(allowBareLeft = false): boolean {
    const c = this.ch();
    if (!c) return true;
    if ("{:};#()[]\n\r".includes(c)) return true;
    if (c === ".") return true;
    return this.matchArrow(allowBareLeft) !== null;
  }

  readQuoted(q: '"' | "'"): string {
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

  /** A `|calc` inside `|md` or `|js` is text, not an expression. Say so. */
  warnCalcInside(raw: string, offset: number) {
    const outer = blockTagOf(raw);
    if (outer === "calc" || outer === "") return;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] !== "|") continue;
      if (blockTagOf(raw.slice(i)) !== "calc") continue;
      const tag = outer || "block";
      this.diag(offset + i, Math.min(raw.length - i, 24), "error", `a |calc block is not evaluated inside a ${tag} string`, "D2T023");
      return;
    }
  }

  readBlockString(): string | null {
    if (this.ch() !== "|") return null;
    const save = this.i;
    const start = this.i;
    let j = this.i + 1;
    let fences = "";
    while (this.s[j] === "|" || this.s[j] === "`") {
      fences += this.s[j];
      j++;
    }
    // `|' ... '|` and `|" ... "|` are quoted block strings. The quote is part of the fence.
    if (this.s[j] === "'" || this.s[j] === '"') {
      fences = this.s[j] + fences;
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
    const tag = this.s.slice(j, k);
    if (!broke) {
      const at = this.inlineCloser(closer);
      if (at >= 0) {
        this.i = at + closer.length;
        return this.s.slice(start, this.i);
      }
      if (tag === "calc") {
        let end = this.i;
        while (end < this.n && this.s[end] !== "\n" && this.s[end] !== "\r") end++;
        this.diag(start, Math.max(1, end - start), "error", `Unterminated |calc block; add the closing ${closer}`, "D2T022");
        this.i = end;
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
        if (followsBlockFence(after)) {
          this.i = p + closer.length;
          return this.s.slice(start, this.i);
        }
      }
      // `|| meow` ... `yes ||`: the closer ends the line when the opener already held text.
      if (!broke) {
        let end = this.i;
        while (end < this.n && this.s[end] !== "\n" && this.s[end] !== "\r") end++;
        let tail = end;
        while (tail > this.i && (this.s[tail - 1] === " " || this.s[tail - 1] === "\t")) tail--;
        if (tail - this.i >= closer.length && this.s.slice(tail - closer.length, tail) === closer) {
          const before = tail - closer.length;
          if (before === this.i || this.s[before - 1] === " " || this.s[before - 1] === "\t") {
            this.i = tail;
            return this.s.slice(start, this.i);
          }
        }
      }
      while (this.i < this.n && this.ch() !== "\n") this.i++;
      if (this.ch() === "\n") this.i++;
    }
    const unfinished = tag === "calc" ? `Unterminated |calc block; add the closing ${closer}` : "Unterminated block string";
    this.diag(start, this.i - start, "error", unfinished, tag === "calc" ? "D2T022" : "D2T036");
    return this.s.slice(start, this.i);
  }

  /** A closer on the opening line. Shared with the template and calc scanners. */
  inlineCloser(closer: string): number {
    return inlineBlockCloser(this.s, this.i, closer);
  }

  readBalanced(open: string, close: string) {
    const start = this.i;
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
        const c = this.s.indexOf('"""', this.i);
        this.i = c < 0 ? this.n : c + 3;
        continue;
      }
      if (this.ch() === "#") {
        while (this.i < this.n && this.ch() !== "\n") this.i++;
        continue;
      }
      if (this.ch() === "|") {
        const b = this.readBlockString();
        if (b !== null) continue;
      }
      if (this.ch() === "\\") {
        this.i += 2;
        continue;
      }
      if (this.ch() === open) depth++;
      else if (this.ch() === close) depth--;
      this.i++;
    }
    if (depth !== 0) this.diag(start, 1, "error", `Unterminated '${open}'`, "D2T021");
  }

  /**
   * Root `$#path` is one selector key, dots included. `#` after a space stays a comment.
   * Nested keys are unchanged: only a root key that starts with `$#` takes this path.
   */
  readDollarSelectorKey(): Seg {
    const offset = this.i;
    const start = this.i;
    this.i += 2;
    while (this.i < this.n) {
      const c = this.ch();
      if (c === "\\") {
        this.i += this.ch(1) ? 2 : 1;
        continue;
      }
      if (/[A-Za-z0-9_-]/.test(c)) {
        this.i++;
        continue;
      }
      if (c === "." && /[A-Za-z_]/.test(this.ch(1))) {
        this.i++;
        continue;
      }
      break;
    }
    const raw = this.s.slice(start, this.i);
    return { raw, text: unescapeBare(raw), offset };
  }

  readUnquotedKey(): Seg | null {
    if (this.depth === 0 && this.ch() === "$" && this.s[this.i + 1] === "#") return this.readDollarSelectorKey();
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
    const text = unescapeBare(raw);
    if (text.startsWith("@")) {
      this.diag(start, raw.length, "error", `${text} is not a valid import, did you mean ...${text}?`, "D2T027");
    }
    return { raw, text, offset: start };
  }

  readKeySegment(): Seg | null {
    const offset = this.i;
    if (this.ch() === '"') {
      const raw = this.readQuoted('"');
      return { raw, text: unescapeQuoted(raw), offset };
    }
    if (this.ch() === "'") {
      const raw = this.readQuoted("'");
      return { raw, text: unescapeQuoted(raw), offset };
    }
    if (this.ch() === "|") {
      const raw = this.readBlockString();
      if (raw !== null) {
        if (blockTagOf(raw) === "calc") {
          this.diag(offset, raw.length, "error", "a |calc block cannot be a key or an id", "D2T024");
        } else this.warnCalcInside(raw, offset);
        return { raw, text: raw, offset };
      }
    }
    return this.readUnquotedKey();
  }

  readKeyPath(): KeyPath | null {
    const start = this.i;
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
    return { segs, raw: this.s.slice(start, this.i).trim() };
  }

  /** A shape path, a connection reference, or `host.(a -> b)[0]`. */
  readEndpoint(): Endpoint | null {
    const start = this.i;
    if (this.ch() === "(") {
      const conn = this.readConnEndpoint(null, start);
      if (!conn) this.i = start;
      return conn;
    }
    const key = this.readKeyPath();
    if (!key) return null;
    return this.readEndpointFromKey(key);
  }

  readEndpointFromKey(key: KeyPath): Endpoint {
    const start = key.segs[0]?.offset ?? this.i;
    const save = this.i;
    this.hspace();
    if (this.ch() === ".") {
      this.i++;
      this.hspace();
      if (this.ch() === "(") {
        const conn = this.readConnEndpoint(key, start);
        if (conn) return conn;
      }
    }
    this.i = save;
    return toEndpoint(key);
  }

  private readConnEndpoint(host: KeyPath | null, start: number): Endpoint | null {
    if (this.ch() !== "(") return null;
    this.i++;
    this.hspace();
    const first = this.readEndpoint();
    this.hspace();
    const arrow = this.matchArrow(true);
    if (!first || !arrow) return null;
    const endpoints: Endpoint[] = [first];
    const arrows = [arrow];
    this.i += arrow.length;
    for (;;) {
      this.hspace();
      const next = this.readEndpoint();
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
    const suffixStart = this.i;
    if (this.ch() === "[") this.readBalanced("[", "]");
    const suffix = this.s.slice(suffixStart, this.i);
    const raw = this.s.slice(start, this.i);
    return {
      single: false,
      text: raw.trim(),
      raw: raw.trim(),
      glob: endpoints.some((ep) => ep.glob),
      segs: host?.segs ?? [],
      conn: { endpoints, arrows, suffix },
    };
  }

  /**
   * `$` then `{` on the same line is a D2 substitution (`${n.m}`, `$ { n.m }`),
   * not the end of a scalar. The braces stay in the value for d2. A `{` that
   * is not part of one still opens a block.
   */
  consumeSubstitution(): boolean {
    if (this.ch() !== "$") return false;
    let j = this.i + 1;
    while (this.s[j] === " " || this.s[j] === "\t") j++;
    if (this.s[j] !== "{") return false;
    let i = j + 1;
    let depth = 1;
    while (i < this.n && depth > 0) {
      const c = this.s[i];
      if (c === "\\") {
        i += i + 1 < this.n ? 2 : 1;
        continue;
      }
      if (c === '"' || c === "'") {
        const q = c;
        i++;
        while (i < this.n && this.s[i] !== q && this.s[i] !== "\n" && this.s[i] !== "\r") {
          if (this.s[i] === "\\") i += i + 1 < this.n ? 2 : 1;
          else i++;
        }
        if (this.s[i] === q) i++;
        continue;
      }
      if (c === "\n" || c === "\r") break;
      if (c === "{") depth++;
      else if (c === "}") depth--;
      i++;
    }
    this.i = i;
    return true;
  }

  readScalar(): string {
    if (this.ch() === '"') return this.readQuoted('"');
    if (this.ch() === "'") return this.readQuoted("'");
    if (this.ch() === "|") {
      const at = this.i;
      const b = this.readBlockString();
      if (b !== null) {
        this.warnCalcInside(b, at);
        return b;
      }
    }
    if (this.ch() === "[") {
      const start = this.i;
      this.readBalanced("[", "]");
      return this.s.slice(start, this.i);
    }
    const from = this.i;
    // A leading `#` is part of the value (`#fff`). A later `#` starts a comment.
    if (this.ch() === "#") this.i++;
    while (this.i < this.n) {
      const c = this.ch();
      if (c === "\\") {
        this.i += this.ch(1) ? 2 : 1;
        continue;
      }
      if (this.consumeSubstitution()) continue;
      if (c === "\n" || c === "#" || c === "{" || c === "}" || c === ";") break;
      this.i++;
    }
    let end = this.i;
    while (end > from && (this.s[end - 1] === " " || this.s[end - 1] === "\t")) end--;
    this.i = end;
    return this.s.slice(from, end);
  }

  readAssignment(): {
    hasLabel: boolean;
    labelRaw: string;
    labelStart: number;
    block: Entry[] | null;
    blockRaw: string | null;
    braceAt: number;
  } {
    let hasLabel = false;
    let labelRaw = "";
    let labelStart = -1;
    let block: Entry[] | null = null;
    let blockRaw: string | null = null;
    let braceAt = -1;
    let colonAt = -1;
    this.hspace();
    if (this.ch() === ":") {
      colonAt = this.i;
      this.i++;
      this.hspace();
      // `#fff` is a color. `# comment` and a bare `#` are comments, so the value is missing.
      const hashComment =
        this.ch() === "#" &&
        (this.ch(1) === "" || " \t#\n\r".includes(this.ch(1)));
      if (this.ch() !== "{" && this.ch() !== "\n" && this.ch() !== "\r" && !hashComment && this.ch() !== ";" && this.ch() !== "}" && this.i < this.n) {
        labelStart = this.i;
        labelRaw = this.readScalar();
        hasLabel = true;
      }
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
    if (this.ch() === "{") {
      braceAt = this.i;
      const bstart = this.i;
      this.i++;
      block = this.parseEntries(true, this.depth + 1);
      if (this.ch() === "}") this.i++;
      else this.diag(bstart, 1, "error", "Unterminated block", "D2T020");
      blockRaw = this.s.slice(bstart, this.i);
    } else {
      this.i = save;
    }
    if (colonAt >= 0 && !hasLabel && !block) this.diag(colonAt, 1, "error", "missing value after colon", "D2T025");
    return { hasLabel, labelRaw, labelStart, block, blockRaw, braceAt };
  }

  finishTail() {
    this.hspace();
    if (this.ch() === "#") {
      while (this.i < this.n && this.ch() !== "\n") this.i++;
    }
  }

  tryEdgeGroup(start: number, column: number, trivia: string): EdgeEntry | null {
    const save = this.i;
    if (this.ch() !== "(") return null;
    this.i++;
    this.hspace();
    const first = this.readEndpoint();
    this.hspace();
    const arrow = this.matchArrow(true);
    if (!first || !arrow) {
      this.i = save;
      return null;
    }
    const endpoints: Endpoint[] = [first];
    const arrows = [arrow];
    this.i += arrow.length;
    for (;;) {
      this.hspace();
      const nextEnd = this.readEndpoint();
      if (!nextEnd) {
        this.diag(this.i, 1, "error", "Expected a connection endpoint", "D2T026");
        break;
      }
      endpoints.push(nextEnd);
      this.hspace();
      if (this.ch() === ")") break;
      const next = this.matchArrow(true);
      if (!next) break;
      arrows.push(next);
      this.i += next.length;
    }
    this.hspace();
    if (this.ch() === ")") this.i++;
    const suffixStart = this.i;
    if (this.ch() === "[") this.readBalanced("[", "]");
    for (;;) {
      const before = this.i;
      this.hspace();
      if (this.ch() !== ".") {
        this.i = before;
        break;
      }
      this.i++;
      this.hspace();
      if (!this.readKeyPath()) {
        this.i = before;
        break;
      }
    }
    const groupSuffix = this.s.slice(suffixStart, this.i);
    const groupedEnd: Endpoint = {
      single: false,
      text: this.s.slice(start, this.i).trim(),
      raw: this.s.slice(start, suffixStart).trim() + groupSuffix,
      glob: endpoints.some((ep) => ep.glob),
      segs: [],
      conn: { endpoints, arrows, suffix: groupSuffix },
    };
    this.hspace();
    const outer = this.matchArrow(true);
    if (outer) return this.tryEdgeChain(start, column, trivia, groupedEnd);
    const asg = this.readAssignment();
    this.finishTail();
    const edge: EdgeRec = {
      raw: this.s.slice(start, this.i),
      column,
      offset: start,
      endpoints,
      arrows,
      hasLabel: asg.hasLabel,
      labelRaw: asg.labelRaw,
      blockRaw: asg.blockRaw,
      grouped: true,
      groupSuffix,
    };
    return { kind: "edge", trivia, start, end: this.i, column, edge };
  }

  /** A `.` then `(` continues the key into an edge reference, such as `x.(a -> b)[0].style`. */
  edgeRefContinuation(): boolean {
    const save = this.i;
    this.hspace();
    if (this.ch() !== ".") {
      this.i = save;
      return false;
    }
    this.i++;
    this.hspace();
    const open = this.ch() === "(";
    this.i = save;
    return open;
  }

  tryEdgeChain(start: number, column: number, trivia: string, first: KeyPath | Endpoint): EdgeEntry | null {
    this.hspace();
    const arrow = this.matchArrow(true);
    if (!arrow) return null;
    const endpoints = ["single" in first ? first : toEndpoint(first)];
    const arrows = [arrow];
    this.i += arrow.length;
    for (;;) {
      this.hspace();
      const nextEnd = this.readEndpoint();
      if (!nextEnd) {
        this.diag(this.i, 1, "error", "Expected a connection endpoint", "D2T026");
        break;
      }
      endpoints.push(nextEnd);
      const save = this.i;
      this.hspace();
      const next = this.matchArrow(true);
      if (!next) {
        this.i = save;
        break;
      }
      arrows.push(next);
      this.i += next.length;
    }
    const asg = this.readAssignment();
    this.finishTail();
    const edge: EdgeRec = {
      raw: this.s.slice(start, this.i),
      column,
      offset: start,
      endpoints,
      arrows,
      hasLabel: asg.hasLabel,
      labelRaw: asg.labelRaw,
      blockRaw: asg.blockRaw,
      grouped: false,
      groupSuffix: "",
    };
    return { kind: "edge", trivia, start, end: this.i, column, edge };
  }

  parseOne(trivia: string): Entry | null {
    if (this.i >= this.n) return null;
    if (this.ch() === "}") return null;
    const start = this.i;
    const column = this.pos(start).column;
    if (this.s.startsWith("...", this.i) || this.ch() === "&" || this.s.startsWith("!&", this.i)) {
      const from = this.i;
      this.readRawStatement();
      this.finishTail();
      return {
        kind: "raw",
        trivia,
        start,
        end: this.i,
        column,
        full: this.s.slice(from, this.i),
      };
    }
    const grouped = this.tryEdgeGroup(start, column, trivia);
    if (grouped) return grouped;

    const key = this.readKeyPath();
    if (!key) {
      const from = this.i;
      if (this.i >= this.n || this.ch() === "}") return null;
      this.readRawStatement();
      if (this.i === from) this.i++;
      this.finishTail();
      return {
        kind: "raw",
        trivia,
        start,
        end: this.i,
        column,
        full: this.s.slice(from, this.i),
      };
    }

    const hosted = this.edgeRefContinuation() ? this.readEndpointFromKey(key) : toEndpoint(key);
    const edge = this.tryEdgeChain(start, column, trivia, hosted);
    if (edge) return edge;
    if (hosted.conn) {
      this.i = start;
      this.readRawStatement();
      this.finishTail();
      return {
        kind: "raw",
        trivia,
        start,
        end: this.i,
        column,
        full: this.s.slice(start, this.i),
      };
    }

    const opaque =
      key.segs.length === 1 && OPAQUE_KEYS.has(key.segs[0].text) && !splitStable(key.segs[0].raw, key.segs[0].raw.startsWith('"') || key.segs[0].raw.startsWith("'"));

    if (opaque) {
      this.hspace();
      if (this.ch() === ":") {
        this.i++;
        this.hspace();
        if (this.ch() !== "{" && this.ch() !== "\n" && this.ch() !== "\r" && this.ch() !== "#" && this.i < this.n) {
          this.readScalar();
        }
      }
      this.hspace();
      if (this.ch() === "\n") {
        const look = this.i;
        this.i++;
        this.hspace();
        if (this.ch() !== "{") this.i = look;
      }
      if (this.ch() === "{") this.readBalanced("{", "}");
      this.finishTail();
      return {
        kind: "raw",
        trivia,
        start,
        end: this.i,
        column,
        full: this.s.slice(start, this.i),
      };
    }

    const asg = this.readAssignment();
    const headerEnd = asg.braceAt >= 0 ? asg.braceAt : this.i;
    this.finishTail();
    const full = this.s.slice(start, this.i);
    return {
      kind: "kv",
      trivia,
      start,
      end: this.i,
      column,
      key,
      hasLabel: asg.hasLabel,
      labelRaw: asg.labelRaw,
      labelStart: asg.labelStart,
      header: this.s.slice(start, headerEnd).trimEnd(),
      full,
      opaque: false,
      block: asg.block,
      blockRaw: asg.blockRaw,
    };
  }

  readRawStatement() {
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
      if (this.s.startsWith('"""', this.i)) {
        this.i += 3;
        const c = this.s.indexOf('"""', this.i);
        this.i = c < 0 ? this.n : c + 3;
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
        this.i += this.ch(1) ? 2 : 1;
        continue;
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

  parseEntries(inBlock: boolean, depth = 0): Entry[] {
    if (depth > MAX_BLOCK_DEPTH) {
      this.diag(this.i, 1, "error", `Block nesting exceeds ${MAX_BLOCK_DEPTH}`, "D2T009");
      this.i = this.n;
      return [];
    }
    const previous = this.depth;
    this.depth = depth;
    const entries: Entry[] = [];
    try {
      for (;;) {
      const trivia = this.skipPadding();
      if (this.i >= this.n) {
        if (cleanTrivia(trivia) && entries.length === 0) {
          /* trailing comments captured by caller via a synthetic raw if needed */
        }
        if (cleanTrivia(trivia)) {
          entries.push({
            kind: "raw",
            trivia,
            start: this.i,
            end: this.i,
            column: 1,
            full: "",
          });
        }
        break;
      }
      if (inBlock && this.ch() === "}") {
        if (cleanTrivia(trivia)) {
          entries.push({
            kind: "raw",
            trivia,
            start: this.i,
            end: this.i,
            column: this.pos(this.i).column,
            full: "",
          });
        }
        break;
      }
      // A stray root `}` is not the end of a block. Step over it so the rest of the file
      // still compiles. The style pass reports the diagnostic.
      if (!inBlock && this.ch() === "}") {
        this.i++;
        continue;
      }
      const before = this.i;
      const entry = this.parseOne(trivia);
      if (!entry) {
        if (this.i === before) break;
        continue;
      }
      if (this.i === before) {
        this.i++;
        continue;
      }
      entries.push(entry);
    }
    return entries;
    } finally {
      this.depth = previous;
    }
  }
}

/** The rune after a backslash in a D2 string. Unknown escapes keep the rune and drop the slash. */
export function decodeEscape(ch: string): string {
  switch (ch) {
    case "a":
      return "\u0007";
    case "b":
      return "\u0008";
    case "f":
      return "\u000c";
    case "n":
      return "\n";
    case "r":
      return "\r";
    case "t":
      return "\t";
    case "v":
      return "\u000b";
    case "\\":
      return "\\";
    case '"':
      return '"';
    default:
      return ch;
  }
}

/** A `<` with a source already read, when the next non-space rune is not a statement end. */
function bareLeftArrow(s: string, i: number): boolean {
  let j = i + 1;
  while (s[j] === " " || s[j] === "\t" || s[j] === "\r") j++;
  const c = s[j] ?? "";
  if (!c || "\n;#{}:.(@".includes(c)) return false;
  return true;
}

function unescapeBare(raw: string): string {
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

function unescapeQuoted(raw: string): string {
  const q = raw[0];
  let inner = raw;
  if ((q === '"' || q === "'") && raw.endsWith(q) && raw.length >= 2) inner = raw.slice(1, -1);
  else if (q === '"' || q === "'") inner = raw.slice(1);
  // Single quotes keep every backslash. `\n` is a backslash and an n, not a newline.
  if (q === "'") return inner;
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      out += decodeEscape(inner[i + 1]);
      i++;
      continue;
    }
    out += inner[i];
  }
  return out;
}

/** Split an unescaped-aware key token on the first two unescaped commas. */
function splitStable(
  raw: string,
  quoted: boolean,
): {
  id: string;
  parent: string;
  extra: string | null;
  idFrom: number;
  idTo: number;
  parentFrom: number;
  parentTo: number;
} | null {
  const q = raw[0];
  const wrapped = quoted && (q === '"' || q === "'") && raw.endsWith(q) && raw.length >= 2;
  const base = wrapped ? 1 : 0;
  const end = wrapped ? raw.length - 1 : raw.length;
  const parts: { from: number; to: number; text: string }[] = [];
  let buf = "";
  let from = base;
  let saw = false;
  for (let i = base; i < end; i++) {
    if (raw[i] === "\\" && i + 1 < end) {
      const n = raw[i + 1];
      const map: Record<string, string> = { n: "\n", t: "\t", r: "\r" };
      buf += map[n] ?? n;
      i++;
      continue;
    }
    if (raw[i] === ",") {
      saw = true;
      parts.push(trimSpan(raw, from, i, buf));
      buf = "";
      from = i + 1;
      continue;
    }
    buf += raw[i];
  }
  if (!saw) return null;
  parts.push(trimSpan(raw, from, end, buf));
  const id = parts[0]?.text ?? "";
  const parent = parts[1]?.text ?? "";
  const extra = parts.length > 2 ? parts.slice(2).map((p) => p.text).join(",").trim() : null;
  const idSpan = parts[0] ?? { from: base, to: base, text: "" };
  const parentSpan = parts[1] ?? { from: end, to: end, text: "" };
  return {
    id,
    parent,
    extra: extra ? extra : null,
    idFrom: idSpan.from,
    idTo: idSpan.to,
    parentFrom: parentSpan.from,
    parentTo: parentSpan.to,
  };
}

function trimSpan(raw: string, from: number, to: number, text: string): { from: number; to: number; text: string } {
  let a = from;
  let b = to;
  while (a < b && (raw[a] === " " || raw[a] === "\t")) a++;
  while (b > a && (raw[b - 1] === " " || raw[b - 1] === "\t")) b--;
  return { from: a, to: b, text: text.trim() };
}

function toEndpoint(key: KeyPath): Endpoint {
  const single = key.segs.length === 1;
  const text = key.segs.map((s) => s.text).join(".");
  return {
    single,
    text: single ? key.segs[0].text : text,
    raw: key.raw,
    glob: key.segs.some((s) => s.text.includes("*")),
    segs: key.segs,
  };
}

function cleanTrivia(trivia: string): string {
  const lines = dropStatementSeparators(trivia)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  return lines.join("\n");
}

function blockTagOf(raw: string): string {
  let i = 0;
  while (raw[i] === "|") i++;
  while (raw[i] === "`") i++;
  const start = i;
  while (/[A-Za-z0-9_+-]/.test(raw[i] ?? "")) i++;
  return raw.slice(start, i);
}

function leadingWs(line: string): number {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  return i;
}

function projectBlock(raw: string, entryColumn: number, indent: string): string {
  const base = Math.max(0, entryColumn - 1);
  const lines = raw.replace(/\s+$/, "").split("\n");
  return lines
    .map((line, idx) => {
      if (idx === 0) return indent + line.trimStart();
      if (line.trim() === "") return "";
      const col = leadingWs(line);
      const strip = Math.min(col, base);
      return indent + line.slice(strip);
    })
    .join("\n");
}

function isBoardWord(leaf: string): boolean {
  const name = idFold(leaf);
  return name === "layers" || name === "scenarios" || name === "steps";
}

function forceQuote(id: string): string {
  const quoted = quoteId(id);
  if (quoted.startsWith('"')) return quoted;
  return `"${id.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatLeaf(obj: Obj, atBoardRoot: boolean): string {
  const board = isBoardWord(obj.leaf);
  if (board && (obj.quoted || atBoardRoot)) return forceQuote(obj.leaf);
  if (obj.quoted && RESERVED_IDS.has(obj.leaf.toLowerCase())) return forceQuote(obj.leaf);
  return quoteId(obj.leaf);
}

function emitIdent(id: string, keepUnquotedReserved = false): string {
  if (!keepUnquotedReserved && RESERVED_IDS.has(id.toLowerCase())) return forceQuote(id);
  return quoteId(id);
}

function endpointKeepsReserved(ep: Endpoint): boolean {
  return ep.single && !ep.glob && !/^\s*["']/.test(ep.raw) && RESERVED_IDS.has(ep.text.toLowerCase());
}

function quoteId(id: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(id)) return id;
  let out = "";
  for (const ch of id) {
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\u0007":
        out += "\\a";
        break;
      case "\u0008":
        out += "\\b";
        break;
      case "\u000b":
        out += "\\v";
        break;
      case "\u000c":
        out += "\\f";
        break;
      default:
        // NUL, U+2028, and U+2029 stay raw. d2's `\u` is the letter u, so `\u2028` is not that code point.
        out += ch;
    }
  }
  return `"${out}"`;
}

function bareIdent(labelRaw: string): string | null {
  const t = labelRaw.trim();
  if (!t || t.startsWith("|") || t.startsWith("[") || /\s/.test(t)) return null;
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    const text = unescapeQuoted(t);
    if (!text || /[.\s]/.test(text)) return null;
    return text;
  }
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(t)) return t;
  return null;
}

function bareIdentSpan(labelRaw: string, labelStart: number): { offset: number; length: number } | null {
  const t = labelRaw.trim();
  const lead = labelRaw.length - labelRaw.trimStart().length;
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    if (t.length < 2) return null;
    return { offset: labelStart + lead + 1, length: t.length - 2 };
  }
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(t)) return { offset: labelStart + lead, length: t.length };
  return null;
}

interface Build {
  objects: Obj[];
  /** Shapes created on the board currently being resolved. */
  declared: Obj[];
  /** Every shape this compile created, root first, then boards. */
  allDeclared: Obj[];
  index: Map<string, Obj>;
  /** Parent id and leaf of each shape declared in that container. */
  byScope: Map<string, Obj>;
  byLeaf: Map<string, Obj[]>;
  /** The board currently being resolved. Lookups walk its parents. */
  scope: Scope;
  diags: Diagnostic[];
  uses: SymbolUse[];
  /** Scope that was current when the matching `uses` entry was recorded. */
  useScopes: Scope[];
  /** Empty on the root board. Otherwise `layers.night` or `scenarios.s.steps.1`. */
  boardPath: string;
  nextOrder: number;
  pos: (offset: number) => { line: number; column: number };
}

/** ASCII lowercase, the fold D2 uses for node ids. `vars` and template names do not use this. */
function idFold(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[i];
  }
  return out;
}

function scopeKey(parentId: string, leaf: string): string {
  return `${idFold(parentId)}\0${idFold(leaf)}`;
}

function scopeGet(scope: Scope | null, id: string): Obj | undefined {
  const key = idFold(id);
  let cur = scope;
  let steps = 0;
  while (cur && steps++ <= SCOPE_JUMP + 1) {
    const hit = cur.index.get(key);
    if (hit) return hit;
    if (cur.base) return cur.base.get(key);
    cur = cur.parent;
  }
  return undefined;
}

function objAt(build: Build, id: string): Obj | undefined {
  return scopeGet(build.scope, id);
}

function hasId(build: Build, id: string): boolean {
  return scopeGet(build.scope, id) !== undefined;
}

function scopeFind(scope: Scope, parentId: string, leaf: string): Obj | undefined {
  const key = scopeKey(parentId, leaf);
  let cur: Scope | null = scope;
  let steps = 0;
  while (cur && steps++ <= SCOPE_JUMP + 1) {
    const hit = cur.byScope.get(key);
    if (hit) return scopeGet(scope, hit.id) ?? hit;
    if (cur.baseScope) {
      const baseHit = cur.baseScope.get(key);
      return baseHit ? (scopeGet(scope, baseHit.id) ?? baseHit) : undefined;
    }
    cur = cur.parent;
  }
  return undefined;
}

function leafObjects(scope: Scope, leaf: string): Obj[] {
  const key = idFold(leaf);
  const seen = new Set<string>();
  const out: Obj[] = [];
  const take = (obj: Obj) => {
    const id = idFold(obj.id);
    if (seen.has(id)) return;
    const current = scopeGet(scope, obj.id);
    if (current && current !== obj) return;
    seen.add(id);
    out.push(current ?? obj);
  };
  let cur: Scope | null = scope;
  let steps = 0;
  while (cur && steps++ <= SCOPE_JUMP + 1) {
    const list = cur.byLeaf.get(key);
    if (list) for (const obj of list) take(obj);
    if (cur.baseLeaf) {
      const baseList = cur.baseLeaf.get(key);
      if (baseList) for (const obj of baseList) take(obj);
      break;
    }
    cur = cur.parent;
  }
  return out;
}

function eachVisible(scope: Scope, visit: (obj: Obj) => void) {
  const seen = new Set<string>();
  const take = (obj: Obj) => {
    const id = idFold(obj.id);
    if (seen.has(id)) return;
    const current = scopeGet(scope, obj.id);
    if (current !== obj) return;
    seen.add(id);
    visit(obj);
  };
  let cur: Scope | null = scope;
  let steps = 0;
  while (cur && steps++ <= SCOPE_JUMP + 1) {
    for (const obj of cur.objects) take(obj);
    if (cur.base) {
      for (const obj of cur.base.values()) take(obj);
      break;
    }
    cur = cur.parent;
  }
}

function remember(build: Build, obj: Obj) {
  const key = idFold(obj.id);
  build.index.set(key, obj);
  build.byScope.set(scopeKey(obj.parentId, obj.leaf), obj);
  const leaf = idFold(obj.leaf);
  const list = build.byLeaf.get(leaf);
  if (list) list.push(obj);
  else build.byLeaf.set(leaf, [obj]);
  build.declared.push(obj);
  build.allDeclared.push(obj);
  build.scope.owned.add(key);
}

/**
 * A dotted path walks one chain from the container it is written in.
 * At the root that chain starts at a root shape, which is an absolute path.
 * A leaf that only exists under some other container is not a match.
 * Comparison ignores ASCII case. The object kept is the one that was declared.
 */
function resolveChain(build: Build, segs: string[], containerId: string | null): Obj | null {
  if (segs.length < 2 || segs.some((seg) => !seg || seg.includes("*"))) return null;
  const first = idFold(segs[0] ?? "");
  let layer: Obj[];
  if (containerId) {
    const container = objAt(build, containerId);
    layer = container ? container.children.filter((obj) => idFold(obj.leaf) === first) : [];
  } else {
    layer = [];
    eachVisible(build.scope, (obj) => {
      if (!obj.parentId && idFold(obj.leaf) === first) layer.push(obj);
    });
  }
  for (let i = 1; i < segs.length; i++) {
    const want = idFold(segs[i] ?? "");
    const next: Obj[] = [];
    for (const node of layer) {
      for (const child of node.children) {
        if (idFold(child.leaf) === want) next.push(child);
      }
    }
    layer = next;
  }
  return layer.length === 1 ? (layer[0] ?? null) : null;
}

/** Leaves from the root down to `id`, using parent ids so it works before linking. */
function ancestorLeaves(build: Build, id: string): string[] {
  const segs: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = id;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const obj = objAt(build, cur);
    if (!obj) break;
    segs.push(obj.leaf);
    cur = obj.parentId ? obj.parentId : null;
  }
  return segs.reverse();
}

/**
 * The short id when `leaf` is free. Otherwise the path (`inner.red`).
 * A path that is already an id is an error.
 */
function allocateId(build: Build, leaf: string, parentId: string, offset: number): string | null {
  if (!hasId(build, leaf)) return leaf;
  const pathId = [...ancestorLeaves(build, parentId), leaf].join(".");
  if (idFold(pathId) === idFold(leaf) || hasId(build, pathId)) {
    const p = build.pos(offset);
    build.diags.push({
      severity: "error",
      code: "D2T066",
      message: `Path id "${pathId}" is already used`,
      line: p.line,
      column: p.column,
      offset,
      length: Math.max(1, leaf.length),
    });
    return null;
  }
  return pathId;
}

function normShape(name: string): string {
  return name.toLowerCase().replace(/_/g, "-");
}

function layoutValue(text: string): string {
  const named = /^\s*layout\s*:\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))/i.exec(text);
  return (named?.[1] ?? named?.[2] ?? named?.[3] ?? "").toLowerCase();
}

function layoutFromItems(items: Item[]): string {
  let name = "";
  for (const it of items) {
    const text = it.type === "raw" ? it.text : it.type === "nested" ? it.header : "";
    const named = layoutValue(text);
    if (named) name = named;
  }
  return name;
}

function entryShapeName(entry: KvEntry): string {
  if (!entry.block) return "";
  for (const child of entry.block) {
    if (child.kind !== "kv" || child.key.segs.length !== 1 || child.key.segs[0].text.toLowerCase() !== "shape") continue;
    const raw = child.labelRaw.trim();
    const quoted = /^["']([^"']+)["']$/.exec(raw);
    return normShape(quoted?.[1] ?? raw);
  }
  return "";
}

function isSequenceItems(items: Item[]): boolean {
  const shape = shapeFromItems(items)?.name;
  return shape === "sequence-diagram" || layoutFromItems(items) === "sequence";
}

function shapeFromItems(items: Item[]): { name: string; branched: boolean } | null {
  let name = "";
  let branched = false;
  for (const it of items) {
    if (it.type === "raw") {
      const named = /^\s*shape\s*:\s*([A-Za-z0-9_-]+)/.exec(it.text);
      if (named?.[1]) name = normShape(named[1]);
      if (/^\s*shape\.branched\s*:\s*true\b/.test(it.text)) branched = true;
      continue;
    }
    if (it.type !== "nested" || !/^\s*shape\b/.test(it.header)) continue;
    const named = /^\s*shape\s*:\s*([A-Za-z0-9_-]+)/.exec(it.header);
    if (named?.[1]) name = normShape(named[1]);
    if (it.items.some((child) => child.type === "raw" && /^\s*branched\s*:\s*true\b/.test(child.text))) branched = true;
  }
  if (!name) return null;
  return { name, branched };
}

/** `leaf.shape: ...` and `leaf.shape.branched: true` written on the parent. */
function externalShape(items: Item[], leaf: string): { name: string; branched: boolean } {
  const escaped = leaf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nameRe = new RegExp(`^\\s*${escaped}\\.shape\\s*:\\s*([A-Za-z0-9_-]+)`);
  const branchRe = new RegExp(`^\\s*${escaped}\\.shape\\.branched\\s*:\\s*true\\b`);
  let name = "";
  let branched = false;
  for (const it of items) {
    const text = it.type === "raw" ? it.text : it.type === "nested" ? it.header : "";
    const named = nameRe.exec(text);
    if (named?.[1]) name = normShape(named[1]);
    if (branchRe.test(text)) branched = true;
    if (it.type === "nested" && nameRe.test(it.header)) {
      if (it.items.some((child) => child.type === "raw" && /^\s*branched\s*:\s*true\b/.test(child.text))) branched = true;
    }
  }
  return { name, branched };
}

function isRecordBlock(entries: Entry[]): boolean {
  for (const e of entries) {
    if (e.kind !== "kv" || !e.hasLabel || e.key.segs.length !== 1 || e.key.segs[0].text !== "shape") continue;
    const shape = e.labelRaw.trim().replace(/^["']|["']$/g, "");
    if (shape === "sql_table" || shape === "class") return true;
  }
  return false;
}

function noteDeclare(
  build: Build,
  seg0: Seg,
  stable: { id: string; parent: string; idFrom: number; idTo: number; parentFrom: number; parentTo: number } | null,
  id: string,
) {
  const idFrom = stable ? stable.idFrom : 0;
  const idTo = stable ? stable.idTo : seg0.raw.length;
  if (idTo > idFrom) {
    pushUse(build, { symbol: id, role: "declare", offset: seg0.offset + idFrom, length: idTo - idFrom });
  }
  if (stable && stable.parent && stable.parentTo > stable.parentFrom) {
    pushUse(build, {
      symbol: stable.parent,
      role: "parent",
      offset: seg0.offset + stable.parentFrom,
      length: stable.parentTo - stable.parentFrom,
    });
  }
}

function pushUse(build: Build, use: SymbolUse) {
  build.uses.push(use);
  build.useScopes.push(build.scope);
}

function captureScope(build: Build): Scope {
  return build.scope;
}

function installScope(build: Build, scope: Scope) {
  build.scope = scope;
  build.objects = scope.objects;
  build.declared = scope.declared;
  build.index = scope.index;
  build.byScope = scope.byScope;
  build.byLeaf = scope.byLeaf;
}

function blankScope(): Scope {
  return {
    objects: [],
    declared: [],
    index: new Map(),
    byScope: new Map(),
    byLeaf: new Map(),
    owned: new Set(),
    parent: null,
    depth: 0,
    base: null,
    baseScope: null,
    baseLeaf: null,
  };
}

function flattenIndex(scope: Scope): Map<string, Obj> {
  const layers: Scope[] = [];
  let cur: Scope | null = scope;
  let steps = 0;
  while (cur && steps++ <= SCOPE_JUMP + 1) {
    layers.push(cur);
    if (cur.base) break;
    cur = cur.parent;
  }
  const out = new Map<string, Obj>();
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    if (layer.base) for (const [key, obj] of layer.base) out.set(key, obj);
    for (const [key, obj] of layer.index) out.set(key, obj);
  }
  return out;
}

function flattenByScope(scope: Scope): Map<string, Obj> {
  const layers: Scope[] = [];
  let cur: Scope | null = scope;
  let steps = 0;
  while (cur && steps++ <= SCOPE_JUMP + 1) {
    layers.push(cur);
    if (cur.baseScope) break;
    cur = cur.parent;
  }
  const out = new Map<string, Obj>();
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    if (layer.baseScope) for (const [key, obj] of layer.baseScope) out.set(key, obj);
    for (const [key, obj] of layer.byScope) out.set(key, obj);
  }
  return out;
}

function flattenLeaf(index: Map<string, Obj>): Map<string, Obj[]> {
  const out = new Map<string, Obj[]>();
  for (const obj of index.values()) {
    const key = idFold(obj.leaf);
    const list = out.get(key);
    if (list) list.push(obj);
    else out.set(key, [obj]);
  }
  return out;
}

/** A child board. Ancestor tables stay shared until this board writes. */
function deriveScope(parent: Scope): Scope {
  const depth = parent.depth + 1;
  const jump = depth % SCOPE_JUMP === 0;
  const base = jump ? flattenIndex(parent) : null;
  return {
    objects: [],
    declared: [],
    index: new Map(),
    byScope: new Map(),
    byLeaf: new Map(),
    owned: new Set(),
    parent: jump ? null : parent,
    depth,
    base,
    baseScope: jump ? flattenByScope(parent) : null,
    baseLeaf: base ? flattenLeaf(base) : null,
  };
}

/** Copy an inherited shape before this board changes it. The parent board keeps the original. */
function cow(build: Build, obj: Obj): Obj {
  const key = idFold(obj.id);
  const local = build.index.get(key);
  if (local) return local;
  const copy: Obj = { ...obj, children: [...obj.children] };
  build.index.set(key, copy);
  build.byScope.set(scopeKey(copy.parentId, copy.leaf), copy);
  const leaf = idFold(copy.leaf);
  const list = build.byLeaf.get(leaf);
  if (list) list.push(copy);
  else build.byLeaf.set(leaf, [copy]);
  build.objects.push(copy);
  build.scope.owned.add(key);
  if (obj.parentId) {
    const parent = objAt(build, obj.parentId);
    if (parent) {
      const live = cow(build, parent);
      const idx = live.children.indexOf(obj);
      if (idx >= 0) live.children[idx] = copy;
      else if (!live.children.includes(copy)) live.children.push(copy);
    }
  }
  return copy;
}

function boardKeyword(seg: Seg): BoardKind | null {
  if (seg.raw.startsWith('"') || seg.raw.startsWith("'")) return null;
  if (seg.text.includes("*")) return null;
  const name = idFold(seg.text);
  if (name === "layers") return "layer";
  if (name === "scenarios") return "scenario";
  if (name === "steps") return "step";
  return null;
}

interface BoardChain {
  boards: { kind: BoardKind; name: string; seg: Seg }[];
  /** Segments after the board chain. They are a shape path inside the innermost board. */
  rest: Seg[];
}

/** The first segment names this board. A later unquoted keyword opens the next board. A shape suffix is not part of the name. */
function chainSteps(kind: BoardKind, segs: Seg[]): BoardChain {
  if (!segs.length) return { boards: [], rest: [] };
  const boards = [{ kind, name: segs[0].text, seg: segs[0] }];
  let i = 1;
  while (i + 1 < segs.length) {
    const kw = boardKeyword(segs[i]);
    if (!kw) break;
    boards.push({ kind: kw, name: segs[i + 1].text, seg: segs[i + 1] });
    i += 2;
  }
  return { boards, rest: segs.slice(i) };
}

function boardDepth(node: BoardNode): number {
  let depth = 0;
  let cur: BoardNode | null = node;
  while (cur) {
    depth++;
    cur = cur.parent;
  }
  return depth;
}

function ensureChain(parent: BoardNode, chain: BoardChain, at: number, build: Build): BoardNode {
  let node = parent;
  for (const step of chain.boards) {
    if (boardDepth(node) >= MAX_BLOCK_DEPTH) {
      const p = build.pos(at);
      build.diags.push({
        severity: "error",
        code: "D2T009",
        message: `Block nesting exceeds ${MAX_BLOCK_DEPTH}`,
        line: p.line,
        column: p.column,
        offset: at,
        length: Math.max(1, step.seg.raw.length),
      });
      return node;
    }
    let child = node.kids.find((item) => item.kind === step.kind && item.name === step.name);
    if (!child) {
      child = { kind: step.kind, name: step.name, parent: node, kids: [], stmts: [], scope: null };
      node.kids.push(child);
    }
    node = child;
  }
  return node;
}

function segmentQuoted(seg: Seg): boolean {
  const raw = seg.raw.trimStart();
  return raw.startsWith('"') || raw.startsWith("'");
}

/** `box.inner: { ... }` written after a board chain, as nested single-segment shapes. */
function shapeEntry(entry: KvEntry, rest: Seg[]): KvEntry {
  const leaf = rest[rest.length - 1];
  let current: KvEntry = {
    ...entry,
    key: { segs: [leaf], raw: leaf.raw },
    header: entry.hasLabel ? `${leaf.raw}: ${entry.labelRaw}` : `${leaf.raw}:`,
  };
  for (let i = rest.length - 2; i >= 0; i--) {
    const seg = rest[i];
    current = {
      kind: "kv",
      trivia: "",
      start: entry.start,
      end: entry.end,
      column: entry.column,
      key: { segs: [seg], raw: seg.raw },
      hasLabel: false,
      labelRaw: "",
      labelStart: -1,
      header: `${seg.raw}:`,
      full: entry.full,
      opaque: false,
      block: [current],
      blockRaw: entry.blockRaw,
    };
  }
  return current;
}

function makeStmt(entry: KvEntry): BoardStmt {
  return {
    header: entry.header.trim(),
    column: entry.column,
    comments: cleanTrivia(entry.trivia),
    items: [],
    pending: entry.block,
    sourceFull: entry.full,
    scope: null,
  };
}

function literalEmit(entry: Entry): BoardLiteral {
  const text = entry.kind === "edge" ? entry.edge.raw : entry.full;
  return { type: "literal", text, column: entry.column, comments: cleanTrivia(entry.trivia) };
}

/** Board key through the segment before a shape suffix, keywords included. */
function boardKeyHeader(prefix: Seg[], entry: KvEntry): string {
  const key = prefix.map((seg) => seg.raw).join(".");
  return `${key}:`;
}

function placeBoardStmt(parent: BoardNode, kind: BoardKind, segs: Seg[], entry: KvEntry, build: Build): BoardStmt {
  const chain = chainSteps(kind, segs);
  const node = ensureChain(parent, chain, entry.start, build);
  const stmt = makeStmt(entry);
  if (chain.rest.length && chain.boards.length) {
    stmt.pending = [shapeEntry(entry, chain.rest)];
    stmt.header = boardKeyHeader(segs.slice(0, segs.length - chain.rest.length), entry);
  }
  node.stmts.push(stmt);
  return stmt;
}

/** Keys inside `layers: { ... }` / `scenarios: { ... }` / `steps: { ... }`. */
function fillGroup(entries: Entry[], kind: BoardKind, parent: BoardNode, build: Build): BoardEmit[] {
  const kids: BoardEmit[] = [];
  for (const entry of entries) {
    if (entry.kind !== "kv" || entry.key.segs.some((seg) => seg.text.includes("*")) || !entry.key.segs[0]) {
      kids.push(literalEmit(entry));
      continue;
    }
    const stmt = placeBoardStmt(parent, kind, entry.key.segs, entry, build);
    kids.push({ type: "stmt", stmt });
  }
  return kids;
}

function makeGroupItem(entry: KvEntry, kind: BoardKind, parent: BoardNode, build: Build): Item {
  return {
    type: "boardgroup",
    header: entry.header.trim(),
    column: entry.column,
    comments: "",
    sourceFull: entry.full,
    kids: entry.block ? fillGroup(entry.block, kind, parent, build) : [],
  };
}

function makeDottedItem(entry: KvEntry, kind: BoardKind, parent: BoardNode, build: Build): Item {
  const segs = entry.key.segs.slice(1);
  const keyword = entry.key.segs[0];
  const last = segs[segs.length - 1];
  const trailing = last ? boardKeyword(last) : null;
  if (trailing && segs.length >= 2 && entry.block && keyword) {
    const host = ensureChain(parent, chainSteps(kind, segs.slice(0, -1)), entry.start, build);
    return {
      type: "boarddotted",
      header: entry.header.trim(),
      column: entry.column,
      comments: "",
      sourceFull: entry.full,
      stmt: null,
      kids: fillGroup(entry.block, trailing, host, build),
    };
  }
  const chain = chainSteps(kind, segs);
  const node = ensureChain(parent, chain, entry.start, build);
  const stmt = makeStmt(entry);
  if (chain.rest.length && chain.boards.length && keyword) {
    stmt.pending = [shapeEntry(entry, chain.rest)];
    const prefix = [keyword, ...segs.slice(0, segs.length - chain.rest.length)];
    stmt.header = boardKeyHeader(prefix, entry);
  }
  node.stmts.push(stmt);
  return {
    type: "boarddotted",
    header: stmt.header.trim(),
    column: entry.column,
    comments: "",
    sourceFull: entry.full,
    stmt,
    kids: null,
  };
}

function boardPathOf(node: BoardNode): string {
  const parts: string[] = [];
  let cur: BoardNode | null = node;
  while (cur && cur.kind !== "base") {
    const keyword = cur.kind === "layer" ? "layers" : cur.kind === "scenario" ? "scenarios" : "steps";
    parts.push(`${keyword}.${cur.name}`);
    cur = cur.parent;
  }
  return parts.reverse().join(".");
}

function consume(
  entries: Entry[],
  build: Build,
  into: Item[],
  lexicalParent: string | null = null,
  atRoot = false,
  board: BoardNode | null = null,
): boolean {
  let extracted = false;
  const record = isRecordBlock(entries);
  const inherit = lexicalParent !== null && !record;
  for (const e of entries) {
    const trivia = cleanTrivia(e.trivia);
    if (e.kind === "raw") {
      if (trivia) into.push({ type: "comment", text: trivia });
      if (e.full.trim()) into.push({ type: "raw", text: e.full.trim(), column: e.column, nearId: null });
      continue;
    }
    if (e.kind === "edge") {
      if (trivia) into.push({ type: "comment", text: trivia });
      into.push({ type: "edge", edge: e.edge });
      continue;
    }
    if (board) {
      const head = e.key.segs[0];
      const kind = head && !e.key.segs.some((seg) => seg.text.includes("*")) ? boardKeyword(head) : null;
      if (kind && e.key.segs.length === 1 && !splitStable(head.raw, head.raw.startsWith('"') || head.raw.startsWith("'"))) {
        if (trivia) into.push({ type: "comment", text: trivia });
        if (!e.block) {
          if (e.full.trim()) into.push({ type: "raw", text: e.full.trim(), column: e.column, nearId: null });
        } else into.push(makeGroupItem(e, kind, board, build));
        continue;
      }
      if (kind && e.key.segs.length > 1) {
        if (trivia) into.push({ type: "comment", text: trivia });
        into.push(makeDottedItem(e, kind, board, build));
        continue;
      }
    }
    const seg0 = e.key.segs[0];
    const single = e.key.segs.length === 1;
    const stable = single ? splitStable(seg0.raw, seg0.raw.startsWith('"') || seg0.raw.startsWith("'")) : null;
    const bare =
      !stable &&
      single &&
      !seg0.text.includes("*") &&
      !SHAPE_FIELDS.has(seg0.text);
    const leaf = stable ? stable.id : bare ? seg0.text : null;
    if (stable && !leaf) {
      const p = build.pos(e.start);
      build.diags.push({
        severity: "error",
        code: "D2T067",
        message: "Stable identifier before the comma is empty",
        line: p.line,
        column: p.column,
        offset: e.start,
        length: Math.max(1, e.header.length),
      });
      continue;
    }
    const shaped = !!leaf && (!!stable || (bare && !record && (inherit || atRoot)));
    if (e.key.segs.length > 1 && e.key.segs.some((seg) => splitStable(seg.raw, seg.raw.startsWith('"') || seg.raw.startsWith("'")) !== null)) {
      const p = build.pos(e.start);
      build.diags.push({
        severity: "warning",
        code: "D2T080",
        message: `Comma inside multi-segment key "${e.key.raw}" is not a stable id; left unchanged`,
        line: p.line,
        column: p.column,
        offset: e.start,
        length: e.key.raw.length,
      });
    }
    if (shaped && leaf) {
      extracted = true;
      let parentId = stable ? stable.parent : inherit ? lexicalParent! : "";
      // A port is only valid inside a shape. `place,:` still names a root in
      // other diagrams, but a port written inside a parent stays in that parent.
      if (stable && !parentId && lexicalParent && entryShapeName(e) === "port") parentId = lexicalParent;
      const sameScope = scopeFind(build.scope, parentId, leaf);
      const rootOwner = !stable && atRoot ? objAt(build, leaf) : undefined;
      let prev = stable ? objAt(build, leaf) : (sameScope ?? rootOwner);
      if (prev && build.index.get(idFold(prev.id)) !== prev) prev = cow(build, prev);
      if (stable?.extra) {
        const p = build.pos(e.start);
        build.diags.push({
          severity: "warning",
          code: "D2T081",
          message: `Extra key components after parent in "${stable.id},${stable.parent},${stable.extra}" were ignored`,
          line: p.line,
          column: p.column,
          offset: e.start,
          length: e.key.raw.length,
        });
      }
      const reserved = new Set([
        "shape",
        "style",
        "class",
        "classes",
        "direction",
        "label",
        "icon",
        "tooltip",
        "link",
        "near",
        "width",
        "height",
        "constraint",
        "vars",
        "layers",
        "scenarios",
        "steps",
        "layout",
        "grid-map",
      ]);
      if (stable && reserved.has(leaf)) {
        const p = build.pos(e.start);
        build.diags.push({
          severity: "warning",
          code: "D2T082",
          message: `Stable id "${leaf}" collides with a D2 keyword and may change meaning in the generated diagram`,
          line: p.line,
          column: p.column,
          offset: e.start,
          length: leaf.length,
        });
      }
      if (prev) {
        if (stable && idFold(stable.parent) !== idFold(prev.parentId)) {
          const p = build.pos(e.start);
          build.diags.push({
            severity: "error",
            code: "D2T065",
            message: `Parent mismatch for "${leaf}": already ${prev.parentId ? `"${prev.parentId}"` : "root"}, not ${stable.parent ? `"${stable.parent}"` : "root"}`,
            line: p.line,
            column: p.column,
            offset: e.start,
            length: e.key.raw.length,
          });
        }
        if (e.hasLabel) {
          prev.hasLabel = true;
          prev.labelRaw = e.labelRaw;
          prev.labelColumn = e.labelStart > 0 ? e.labelStart : e.start;
        }
        noteDeclare(build, seg0, stable, prev.id);
        const again: Item[] = [];
        if (e.block) consume(e.block, build, again, prev.id);
        into.push({
          type: "decl",
          id: prev.id,
          hasLabel: e.hasLabel,
          labelRaw: e.labelRaw,
          labelColumn: e.labelStart > 0 ? e.labelStart : e.start,
          column: e.column,
          comments: trivia,
          items: again,
          offset: e.start,
        });
        continue;
      }
      const id = stable ? leaf : allocateId(build, leaf, parentId, e.start);
      if (!id) continue;
      const loc = build.pos(e.start);
      const blockItems: Item[] = [];
      const obj: Obj = {
        id,
        uid: build.boardPath ? `${build.boardPath}\0${id}` : id,
        leaf,
        quoted: segmentQuoted(seg0),
        parentId,
        linkedParent: null,
        parentObj: null,
        hasLabel: e.hasLabel,
        labelRaw: e.labelRaw,
        labelColumn: e.labelStart > 0 ? e.labelStart : e.start,
        column: e.column,
        comments: trivia,
        items: blockItems,
        line: loc.line,
        offset: e.start,
        order: build.nextOrder++,
        children: [],
      };
      noteDeclare(build, seg0, stable, id);
      remember(build, obj);
      build.objects.push(obj);
      if (e.block) consume(e.block, build, blockItems, id);
      into.push({
        type: "decl",
        id,
        hasLabel: e.hasLabel,
        labelRaw: e.labelRaw,
        labelColumn: obj.labelColumn,
        column: e.column,
        comments: trivia,
        items: blockItems,
        offset: e.start,
      });
      continue;
    }

    if (trivia) into.push({ type: "comment", text: trivia });
    if (e.block) {
      const nestedItems: Item[] = [];
      const childExtracted = consume(e.block, build, nestedItems);
      into.push({
        type: "nested",
        header: e.header,
        column: e.column,
        items: nestedItems,
        extracted: childExtracted,
        raw: e.full.trim(),
      });
    } else {
      const nearId =
        e.key.segs.length === 1 && e.key.segs[0].text === "near" && e.hasLabel ? bareIdent(e.labelRaw) : null;
      if (nearId && e.labelStart >= 0) {
        const span = bareIdentSpan(e.labelRaw, e.labelStart);
        if (span) pushUse(build, { symbol: nearId, role: "near", offset: span.offset, length: span.length });
      }
      into.push({
        type: "raw",
        text: e.full.trim(),
        column: e.column,
        nearId,
      });
    }
  }
  return extracted;
}

function itemsNeedRebuild(items: Item[], scope: Scope | null): boolean {
  for (const it of items) {
    if (it.type === "decl") return true;
    if (it.type === "raw" && it.nearId) return true;
    if (it.type === "edge" && edgeRefs(it.edge, scope)) return true;
    if (it.type === "nested" && (it.extracted || itemsNeedRebuild(it.items, scope))) return true;
    if (it.type === "boardgroup" && groupNeeds(it.kids)) return true;
    if (it.type === "boarddotted" && dottedNeeds(it)) return true;
  }
  return false;
}

function stmtNeeds(stmt: BoardStmt): boolean {
  return itemsNeedRebuild(stmt.items, stmt.scope);
}

function groupNeeds(kids: BoardEmit[]): boolean {
  for (const kid of kids) {
    if (kid.type === "stmt" && stmtNeeds(kid.stmt)) return true;
  }
  return false;
}

function dottedNeeds(item: Extract<Item, { type: "boarddotted" }>): boolean {
  if (item.stmt && stmtNeeds(item.stmt)) return true;
  if (item.kids && groupNeeds(item.kids)) return true;
  return false;
}

function edgeRefs(edge: EdgeRec, scope: Scope | null): boolean {
  if (!scope) return false;
  const walk = (ep: Endpoint): boolean => {
    if (ep.conn) return ep.conn.endpoints.some(walk);
    if (!ep.single || ep.glob) return false;
    return !!((ep.resolved && scopeGet(scope, ep.resolved)) || scopeGet(scope, ep.text));
  };
  return edge.endpoints.some(walk);
}

/** A connection uses an existing id when one matches. Otherwise the missing shape is created. */
function createImplicit(build: Build, leaf: string, parentId: string, offset: number): Obj | null {
  const id = allocateId(build, leaf, parentId, offset);
  if (!id) return null;
  const loc = build.pos(offset);
  const obj: Obj = {
    id,
    uid: build.boardPath ? `${build.boardPath}\0${id}` : id,
    leaf,
    quoted: false,
    parentId,
    linkedParent: null,
    parentObj: null,
    hasLabel: false,
    labelRaw: "",
    labelColumn: offset,
    column: loc.column,
    comments: "",
    items: [],
    line: loc.line,
    offset,
    order: build.nextOrder++,
    children: [],
  };
  remember(build, obj);
  build.objects.push(obj);
  const parent = parentId ? objAt(build, parentId) : undefined;
  if (parent) {
    const live = cow(build, parent);
    obj.linkedParent = live.id;
    obj.parentObj = live;
    live.children.push(obj);
  }
  return obj;
}

function withCalc(result: CompileResult): CompileResult {
  try {
    const resolved = resolveCalcDetailed(result.d2);
    if (resolved.text === result.d2) return result;
    return { ...result, d2: resolved.text, passthrough: false };
  } catch (err) {
    if (!(err instanceof CalcError)) throw err;
    return result;
  }
}

/** Calc problems in the expanded text, already moved onto the .d2t offsets. */
function calcSourceDiagnostics(expansion: ReturnType<typeof expandTemplates>): Diagnostic[] {
  if (!expansion.text.includes("calc")) return [];
  const problems: { code: string; message: string; offset: number; length: number }[] = [];
  try {
    const resolved = resolveCalcDetailed(expansion.text);
    for (const hint of resolved.hints) problems.push({ code: hint.code, message: hint.message, offset: hint.offset, length: hint.length });
  } catch (err) {
    if (!(err instanceof CalcError)) throw err;
    problems.push({ code: err.code, message: err.message, offset: err.offset, length: err.length });
  }
  return problems.map((problem) => {
    const linked = expansion.mapOffset(problem.offset);
    const placed = retargetLoopOffset(linked, expansion.loops, expansion.headers);
    const call = expansion.foreignCalls.find((item) => item.at === placed.offset);
    return {
      severity: "error" as const,
      code: problem.code,
      message: problem.message,
      line: 1,
      column: 1,
      offset: placed.offset,
      length: placed.length ?? problem.length,
      related: call ? [call.related] : undefined,
    };
  });
}

/** D2 accepts a UTF-16 LE diagram. The bytes arrive as a string that starts with U+00FF U+00FE. */
function decodeUtf16Le(source: string): string {
  if (source.length < 4 || source.charCodeAt(0) !== 0xff || source.charCodeAt(1) !== 0xfe) return source;
  let out = "";
  for (let i = 2; i + 1 < source.length; i += 2) {
    out += String.fromCharCode(source.charCodeAt(i) | (source.charCodeAt(i + 1) << 8));
  }
  return out.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function sizeFailureResult(err: unknown): CompileResult | undefined {
  if (!isSizeFailure(err)) return undefined;
  return {
    ok: false,
    passthrough: false,
    d2: "",
    diagnostics: [
      {
        severity: "error",
        code: "D2T004",
        message: `Compile stopped: ${err.message}`,
        line: 1,
        column: 1,
        offset: 0,
        length: 1,
      },
    ],
    objects: [],
    links: [],
    symbols: [],
    imports: [],
    dependencies: [],
    templateOnly: false,
  };
}

export function attachCodes(diagnostics: Diagnostic[]): Diagnostic[] {
  for (const item of diagnostics) item.code ??= "D2T900";
  return diagnostics;
}

export function compile(source: string, options: CompileOptions = {}): CompileResult {
  try {
    const result = compileInner(source, options);
    attachCodes(result.diagnostics);
    return result;
  } catch (err) {
    const failed = sizeFailureResult(err);
    if (failed) {
      attachCodes(failed.diagnostics);
      return failed;
    }
    throw err;
  }
}

function compileInner(source: string, options: CompileOptions = {}): CompileResult {
  source = decodeUtf16Le(source);
  if (source.length > MAX_SOURCE_BYTES) {
    return {
      ok: false,
      passthrough: false,
      d2: "",
      diagnostics: [
        {
          severity: "error",
          code: "D2T001",
          message: `Source exceeds ${MAX_SOURCE_BYTES} bytes`,
          line: 1,
          column: 1,
          offset: 0,
          length: 1,
        },
      ],
      objects: [],
      links: [],
      symbols: [],
      imports: [],
      dependencies: [],
      templateOnly: false,
    };
  }
  const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const json = loadJsonVars(normalized, options.filename, options.host ? undefined : options.readFile, options.host);
  const linked = linkImports(json.text, options.filename, options.host ? undefined : options.readFile, options.host);
  const expansion = expandTemplates(linked.text, linked.foreign);
  expansion.diagnostics.push(...calcSourceDiagnostics(expansion));
  const parser = new Parser(expansion.text);
  const entries = parser.parseEntries(false);
  const rootScope = blankScope();
  const build: Build = {
    scope: rootScope,
    objects: rootScope.objects,
    declared: rootScope.declared,
    allDeclared: [],
    index: rootScope.index,
    byScope: rootScope.byScope,
    byLeaf: rootScope.byLeaf,
    diags: parser.diags,
    uses: [],
    useScopes: [],
    boardPath: "",
    nextOrder: 0,
    pos: (offset) => parser.pos(offset),
  };
  const rootItems: Item[] = [];
  const rootBoard: BoardNode = { kind: "base", name: "", parent: null, kids: [], stmts: [], scope: null };
  consume(entries, build, rootItems, null, true, rootBoard);
  rootBoard.scope = captureScope(build);

  const mapDiag = (d: Diagnostic): Diagnostic => {
    const offset = json.mapOffset(linked.mapOffset(expansion.mapOffset(d.offset)));
    const p = locate(normalized, offset);
    return { ...d, offset, line: p.line, column: p.column };
  };
  const mapUses = (uses: SymbolUse[]): SymbolUse[] => {
    const seen = new Set<string>();
    const out: SymbolUse[] = [];
    for (const use of uses) {
      const spliced = expansion.mapOffset(use.offset);
      if (linked.isInserted(spliced)) continue;
      const offset = json.mapOffset(linked.mapOffset(spliced));
      const key = `${offset}:${use.length}:${use.role}:${use.symbol}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...use, offset });
    }
    return out;
  };
  const mappedExpansion = expansion.diagnostics.map((d) => {
    const offset = json.mapOffset(linked.mapOffset(d.offset));
    const p = locate(normalized, offset);
    return { ...d, offset, line: p.line, column: p.column };
  });
  const mappedLinked = linked.diagnostics.map((d) => {
    const offset = json.mapOffset(d.offset);
    const p = locate(normalized, offset);
    return { ...d, offset, line: p.line, column: p.column };
  });
  const allDiags = () => [...json.diagnostics, ...mappedLinked, ...mappedExpansion, ...build.diags.map(mapDiag)];

  if (build.declared.length === 0 && rootBoard.kids.length === 0) {
    const diagnostics = allDiags();
    const changed = expansion.text !== normalized;
    let d2 = unmaskJsonText(changed ? expansion.text : source);
    if (changed && d2.length && !d2.endsWith("\n")) d2 += "\n";
    return withCalc({
      ok: !diagnostics.some((d) => d.severity === "error"),
      passthrough: !changed,
      d2,
      diagnostics,
      objects: [],
      links: [],
      symbols: mapUses(pathSymbols(entries)),
      imports: linked.imports,
      dependencies: [...json.files, ...linked.imports],
      templateOnly: linked.templateOnly,
    });
  }

  const cycleKeys = new Set<string>();

  function parentChainHits(startId: string, target: string): boolean {
    const seen = new Set<string>();
    let cur: string | null = startId;
    while (cur) {
      const key = idFold(cur);
      if (key === idFold(target)) return true;
      if (seen.has(key)) return true;
      seen.add(key);
      const n = objAt(build, cur);
      cur = n?.parentId ? n.parentId : null;
    }
    return false;
  }

  function linkDeclared() {
    for (const obj of [...build.declared]) {
      if (obj.parentObj || obj.linkedParent || !obj.parentId) continue;
      const parent = objAt(build, obj.parentId);
      if (!parent) {
        const p = parser.pos(obj.offset);
        build.diags.push({
          severity: "error",
          code: "D2T063",
          message: `Missing parent "${obj.parentId}" for "${obj.id}"`,
          line: p.line,
          column: p.column,
          offset: obj.offset,
          length: obj.id.length,
        });
        continue;
      }
      if (parentChainHits(obj.parentId, obj.id)) {
        const cyc = cyclePath(obj.id, (id) => objAt(build, id));
        const key = `${build.boardPath}|${[...cyc].sort().join("|")}`;
        if (!cycleKeys.has(key)) {
          cycleKeys.add(key);
          const p = parser.pos(obj.offset);
          build.diags.push({
            severity: "error",
            code: "D2T064",
            message: `Parent cycle: ${cyc.join(" → ")}`,
            line: p.line,
            column: p.column,
            offset: obj.offset,
            length: obj.id.length,
          });
        }
        continue;
      }
      const live = cow(build, parent);
      obj.linkedParent = live.id;
      obj.parentObj = live;
      live.children.push(obj);
    }
  }

  const hoistedText: string[] = [];
  let activeHoist = hoistedText;
  const links: CompiledLink[] = [];

  function pathIds(id: string): string[] {
    const segs: string[] = [];
    const seen = new Set<string>();
    let cur: string | null = id;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const obj = objAt(build, cur);
      if (!obj) break;
      segs.push(obj.leaf);
      cur = obj.linkedParent;
    }
    return segs.reverse();
  }

  function boundId(ep: Endpoint): string | null {
    if (ep.glob) return null;
    if (ep.resolved) return objAt(build, ep.resolved)?.id ?? null;
    if (!ep.single) return null;
    return objAt(build, ep.text)?.id ?? null;
  }

  let rootSeq = false;
  let activeItems: Item[] = rootItems;

  function shapeOf(obj: Obj): { name: string; branched: boolean } | null {
    const chain: Obj[] = [];
    const seen = new Set<string>();
    let cur: Obj | undefined = obj;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(cur);
      cur = cur.parentId ? objAt(build, cur.parentId) : undefined;
    }
    chain.reverse();
    let name = "";
    let branched = false;
    const take = (found: { name: string; branched: boolean }) => {
      if (found.name) name = found.name;
      if (found.branched) branched = true;
    };
    // `a.b.shape.branched` may be written in any ancestor, not only the parent.
    take(externalShape(activeItems, chain.map((item) => item.leaf).join(".")));
    for (let i = 0; i < chain.length - 1; i++) {
      take(externalShape(chain[i].items, chain.slice(i + 1).map((item) => item.leaf).join(".")));
    }
    const inside = shapeFromItems(obj.items);
    if (inside?.name) name = inside.name;
    if (inside?.branched) branched = true;
    if (!name) return null;
    return { name, branched };
  }

  function isEdgeGroup(obj: Obj): boolean {
    return shapeOf(obj)?.name === "edge-group";
  }

  function isBranchedGroup(obj: Obj): boolean {
    const shape = shapeOf(obj);
    return shape?.name === "edge-group" && shape.branched;
  }

  function isActorGroup(obj: Obj): boolean {
    return shapeOf(obj)?.name === "actor-group";
  }

  function isSequenceDiagramObj(obj: Obj): boolean {
    if (shapeOf(obj)?.name === "sequence-diagram") return true;
    if (layoutFromItems(obj.items) === "sequence") return true;
    const parentItems = obj.parentId ? objAt(build, obj.parentId)?.items : activeItems;
    if (!parentItems) return false;
    const escaped = obj.leaf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const layoutRe = new RegExp(`^\\s*${escaped}\\.layout\\s*:\\s*(?:"sequence"|'sequence'|sequence)\\b`, "i");
    return parentItems.some((it) => layoutRe.test(it.type === "raw" ? it.text : it.type === "nested" ? it.header : ""));
  }

  function isBranch(obj: Obj): boolean {
    const parent = obj.parentId ? objAt(build, obj.parentId) : undefined;
    return !!parent && isBranchedGroup(parent);
  }

  function isActorObject(obj: Obj): boolean {
    const name = shapeOf(obj)?.name ?? "";
    if (
      name === "edge-group" ||
      name === "actor-group" ||
      name === "sequence-diagram" ||
      name === "sequence-diagram-checkpoint" ||
      layoutFromItems(obj.items) === "sequence" ||
      name === "page" ||
      isBranch(obj)
    ) {
      return false;
    }
    const parent = obj.parentId ? objAt(build, obj.parentId) : undefined;
    if (parent) return isSequenceDiagramObj(parent) || isActorGroup(parent);
    return rootSeq;
  }

  function underActor(obj: Obj): boolean {
    const seen = new Set<string>();
    let cur = obj.parentId ? objAt(build, obj.parentId) : undefined;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (isActorObject(cur)) return true;
      if (isSequenceDiagramObj(cur)) return false;
      cur = cur.parentId ? objAt(build, cur.parentId) : undefined;
    }
    return false;
  }

  function containsEdge(items: Item[]): boolean {
    for (const it of items) {
      if (it.type === "edge") return true;
      if ((it.type === "decl" || it.type === "nested") && containsEdge(it.items)) return true;
    }
    return false;
  }

  function isNote(obj: Obj): boolean {
    return shapeFromItems(obj.items)?.name === "page" && underActor(obj);
  }

  function isSpan(obj: Obj): boolean {
    return !shapeFromItems(obj.items) && underActor(obj) && containsEdge(obj.items);
  }

  function inSequence(obj: Obj): boolean {
    const seen = new Set<string>();
    let cur: Obj | undefined = obj;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (isSequenceDiagramObj(cur)) return true;
      if (!cur.parentId) return rootSeq;
      cur = objAt(build, cur.parentId);
    }
    return false;
  }

  function sequenceDiagramOf(obj: Obj): string | null {
    const seen = new Set<string>();
    let cur: Obj | undefined = obj;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (isSequenceDiagramObj(cur)) return cur.id;
      if (!cur.parentId) return rootSeq ? "" : null;
      cur = objAt(build, cur.parentId);
    }
    return null;
  }

  function findSequenceActor(diagramId: string, leaf: string): Obj | undefined {
    let best: Obj | undefined;
    eachVisible(build.scope, (obj) => {
      if (idFold(obj.leaf) !== idFold(leaf) || !isActorObject(obj)) return;
      if (sequenceDiagramOf(obj) !== diagramId) return;
      if (!best || obj.order < best.order) best = obj;
    });
    return best;
  }

  /** Groups, branches, notes, and spans share the enclosing sequence diagram's actors. */
  function sequenceMessageScope(containerId: string | null): string | null {
    if (!containerId) return null;
    const obj = objAt(build, containerId);
    if (!obj || !inSequence(obj)) return null;
    if (!(isEdgeGroup(obj) || isBranch(obj) || isNote(obj) || isSpan(obj))) return null;
    return sequenceDiagramOf(obj);
  }

  function ensureEdges(items: Item[], containerId: string | null) {
    for (const it of items) {
      if (it.type === "decl") {
        ensureEdges(it.items, it.id);
        continue;
      }
      if (it.type === "nested") {
        ensureEdges(it.items, containerId);
        continue;
      }
      if (it.type !== "edge") continue;
      const seq = sequenceMessageScope(containerId);
      if (seq !== null) it.edge.seqDiagram = seq;
      const warned = new Set<string>();
      const bindEnd = (ep: Endpoint, scopeId: string | null = containerId) => {
        if (ep.conn) {
          if (ep.segs.length > 1) {
            const found = resolveChain(build, ep.segs.map((seg) => seg.text), scopeId);
            if (found) ep.resolved = found.id;
          } else if (ep.segs.length === 1) {
            const host = objAt(build, ep.segs[0].text) ?? scopeFind(build.scope, scopeId ?? "", ep.segs[0].text);
            if (host) ep.resolved = host.id;
          }
          const innerScope = ep.resolved ?? scopeId;
          for (const inner of ep.conn.endpoints) bindEnd(inner, innerScope);
          return;
        }
        if (ep.glob) return;
        if (!ep.single) {
          const found = ep.segs.length > 1 ? resolveChain(build, ep.segs.map((seg) => seg.text), scopeId) : null;
          if (found) ep.resolved = found.id;
          return;
        }
        bindShape(ep, scopeId);
      };
      const bindShape = (ep: Endpoint, scopeId: string | null) => {
        if (seq !== null) {
          let actor = findSequenceActor(seq, ep.text);
          if (!actor) actor = createImplicit(build, ep.text, seq, it.edge.offset) ?? undefined;
          if (actor) ep.resolved = actor.id;
          return;
        }
        const local = scopeId ? scopeFind(build.scope, scopeId, ep.text) : undefined;
        let obj = local ?? objAt(build, ep.text);
        const several = leafObjects(build.scope, ep.text).length > 1;
        if (obj && !scopeId && several && !warned.has(idFold(ep.text))) {
          warned.add(idFold(ep.text));
          const p = parser.pos(it.edge.offset);
          const first = objAt(build, ep.text) ?? obj;
          build.diags.push({
            severity: "warning",
            code: "D2T083",
            message: `"${ep.text}" names more than one shape; this connection uses the first, "${pathOf(first.id)}"`,
            line: p.line,
            column: p.column,
            offset: it.edge.offset,
            length: ep.raw.length,
          });
          obj = first;
        }
        if (!obj) obj = createImplicit(build, ep.text, scopeId ?? "", it.edge.offset) ?? undefined;
        if (obj) ep.resolved = obj.id;
      };
      for (const ep of it.edge.endpoints) bindEnd(ep);
    }
  }

  function pathOf(id: string): string {
    return pathObjects(id)
      .map((obj, i) => formatLeaf(obj, i === 0))
      .join(".");
  }

  function pathObjects(id: string): Obj[] {
    const objs: Obj[] = [];
    const seen = new Set<string>();
    let cur = objAt(build, id);
    while (cur && !seen.has(cur.uid)) {
      seen.add(cur.uid);
      objs.push(cur);
      cur = cur.parentObj ?? (cur.linkedParent ? objAt(build, cur.linkedParent) : undefined);
    }
    return objs.reverse();
  }

  function relativeIds(id: string, container: string[]): string[] | null {
    const abs = pathIds(id);
    if (container.length > abs.length) return null;
    for (let i = 0; i < container.length; i++) if (abs[i] !== container[i]) return null;
    const rest = abs.slice(container.length);
    return rest.length ? rest : null;
  }

  function samePath(id: string, container: string[]): boolean {
    const abs = pathIds(id);
    return abs.length === container.length && abs.every((seg, i) => seg === container[i]);
  }

  function noteEdge(edge: EdgeRec) {
    for (const ep of edge.endpoints) {
      const id = boundId(ep);
      if (!id || !ep.segs[0] || ep.segs.length !== 1) continue;
      pushUse(build, {
        symbol: id,
        role: "endpoint",
        offset: ep.segs[0].offset,
        length: ep.segs[0].raw.length,
      });
    }
    return edgeRefs(edge, build.scope);
  }

  function renderEdge(edge: EdgeRec, container: string[]): { text: string; place: "here" | "root" } | null {
    if (!noteEdge(edge)) return null;
    const diagram = edge.seqDiagram;
    const seq = diagram !== undefined;
    const base = diagram === undefined ? container : diagram === "" ? [] : pathIds(diagram);
    let escape = false;
    const renderEnd = (ep: Endpoint, absolute: boolean, within?: string[]): string => {
      if (ep.conn) {
        const hostId = ep.resolved ?? "";
        const hostLeaves = hostId ? pathIds(hostId) : ep.segs.map((seg) => seg.text);
        const host = hostLeaves.length ? `${hostLeaves.map((leaf) => emitIdent(leaf)).join(".")}.` : "";
        const innerBase = hostId ? pathIds(hostId) : (within ?? base);
        const inner = ep.conn.endpoints
          .map((item, i) => `${i ? ` ${ep.conn!.arrows[i - 1]} ` : ""}${renderEnd(item, false, innerBase)}`)
          .join("");
        return `${host}(${inner})${ep.conn.suffix.trim()}`;
      }
      const id = boundId(ep);
      if (!id) return ep.raw;
      const keep = endpointKeepsReserved(ep);
      if (seq && ep.single && !ep.glob) return emitIdent(ep.text, keep);
      if (absolute) return pathObjects(id).map((obj) => emitIdent(obj.leaf, keep && obj.leaf === ep.text)).join(".");
      const scope = within ?? base;
      const rel = scope.length ? relativeIds(id, scope) : pathIds(id);
      if (!rel) {
        if (!seq) escape = true;
        return pathObjects(id).map((obj) => emitIdent(obj.leaf, keep && obj.leaf === ep.text)).join(".");
      }
      return rel.map((leaf) => emitIdent(leaf, keep && leaf === ep.text)).join(".");
    };
    const ends = edge.endpoints.map((ep) => renderEnd(ep, false));
    let rendered = ends[0] ?? "";
    for (let a = 0; a < edge.arrows.length; a++) {
      rendered += ` ${edge.arrows[a]} ${ends[a + 1] ?? ""}`;
      const left = edge.endpoints[a] ? boundId(edge.endpoints[a]) : null;
      const right = edge.endpoints[a + 1] ? boundId(edge.endpoints[a + 1]) : null;
      if (left && right) {
        const loc = locate(normalized, json.mapOffset(linked.mapOffset(expansion.mapOffset(edge.offset))));
        links.push({
          from: left,
          to: right,
          label: edge.hasLabel ? edge.labelRaw : null,
          arrow: edge.arrows[a] ?? "->",
          line: loc.line,
        });
      }
    }
    if (edge.grouped) rendered = `(${rendered})${edge.groupSuffix.trim()}`;
    if (edge.hasLabel) rendered += `: ${edge.labelRaw}`;
    else if (edge.blockRaw) rendered += ":";
    if (edge.blockRaw) {
      const block = projectBlock(edge.blockRaw, edge.column, "");
      rendered += ` ${block.trimStart()}`;
    }
    if (escape && container.length && !seq) {
      const absolute = edge.endpoints.map((ep) => renderEnd(ep, true));
      rendered = absolute[0] ?? "";
      for (let a = 0; a < edge.arrows.length; a++) rendered += ` ${edge.arrows[a]} ${absolute[a + 1] ?? ""}`;
      if (edge.grouped) rendered = `(${rendered})${edge.groupSuffix.trim()}`;
      if (edge.hasLabel) rendered += `: ${edge.labelRaw}`;
      else if (edge.blockRaw) rendered += ":";
      if (edge.blockRaw) rendered += ` ${projectBlock(edge.blockRaw, edge.column, "").trimStart()}`;
    }
    return { text: rendered, place: escape && container.length && !seq ? "root" : "here" };
  }

  const keywordLeaf = new Set([
    "stylesheet",
    "classes",
    "class",
    "style",
    "shape",
    "vars",
    "direction",
    "label",
    "icon",
    "tooltip",
    "link",
    "near",
    "width",
    "height",
    "constraint",
    "grid-rows",
    "grid-columns",
    "grid-gap",
    "grid-map",
    "layout",
  ]);

  /**
   * Join two blocks of one shape only when they are the next statement of each
   * other. d2 walks keys in source order, so folding across an edge, a null, a
   * label, another shape, or a keyword map moves children and can change the
   * diagram. A comment between the blocks stays between them. A non-block
   * (`a: null`, `a: hello`, a bare `a`) ends the run: the next block is a new
   * statement and is not folded into the null.
   */
  function coalesceDecls(list: Item[]): Item[] {
    const out: Item[] = [];
    let open: { id: string; decl: Extract<Item, { type: "decl" }> } | null = null;
    for (const it of list) {
      if (it.type !== "decl") {
        out.push(it.type === "nested" ? { ...it, items: coalesceDecls(it.items) } : it);
        open = null;
        continue;
      }
      const nested = coalesceDecls(it.items);
      const obj = objAt(build, it.id);
      const shapeBlock = !!obj && !keywordLeaf.has(obj.leaf) && it.items.length > 0;
      // A leading comment is text written between the two blocks. Leave it there.
      if (shapeBlock && open && open.id === it.id && !it.comments.trim()) {
        if (it.hasLabel) {
          open.decl.hasLabel = true;
          open.decl.labelRaw = it.labelRaw;
          open.decl.labelColumn = it.labelColumn;
        }
        open.decl.items = coalesceDecls([...open.decl.items, ...nested]);
        continue;
      }
      const copy: Extract<Item, { type: "decl" }> = { ...it, items: nested };
      out.push(copy);
      open = shapeBlock ? { id: it.id, decl: copy } : null;
    }
    return out;
  }

  function emitItems(items: Item[], indent: string, container: string[]): string[] {
    items = coalesceDecls(items);
    const chunks: string[] = [];
    for (const it of items) {
      if (it.type === "comment") {
        chunks.push(projectBlock(it.text, 1, indent));
        continue;
      }
      if (it.type === "decl") {
        const text = emitDecl(it, indent, container);
        if (text.trim()) chunks.push(text);
        continue;
      }
      if (it.type === "raw") {
        if (it.nearId && objAt(build, it.nearId)) {
          chunks.push(`${indent}near: ${pathOf(objAt(build, it.nearId)!.id)}`);
        } else chunks.push(projectBlock(it.text, it.column, indent));
        continue;
      }
      if (it.type === "edge") {
        const rendered = renderEdge(it.edge, container);
        if (!rendered) {
          chunks.push(projectBlock(it.edge.raw.trim(), it.edge.column, indent));
          continue;
        }
        const lined = rendered.text
          .split("\n")
          .map((line) => (line.trim() ? indent + line : ""))
          .join("\n");
        if (rendered.place === "root") activeHoist.push(rendered.text);
        else chunks.push(lined);
        continue;
      }
      if (it.type === "boardgroup") {
        const text = emitGroup(it, indent);
        if (text.trim()) chunks.push(text);
        continue;
      }
      if (it.type === "boarddotted") {
        const text = emitDotted(it, indent);
        if (text.trim()) chunks.push(text);
        continue;
      }
      if (it.type !== "nested") continue;
      if (!it.extracted && !itemsNeedRebuild(it.items, build.scope)) {
        chunks.push(projectBlock(it.raw, it.column, indent));
        continue;
      }
      const head = projectBlock(it.header, it.column, indent);
      const inner = emitItems(it.items, `${indent}  `, container);
      if (!inner.length) chunks.push(head);
      else chunks.push(`${head} {\n${inner.join("\n")}\n${indent}}`);
    }
    return chunks;
  }

  function emitDecl(
    decl: Extract<Item, { type: "decl" }>,
    indent: string,
    container: string[],
  ): string {
    const objs = pathObjects(decl.id);
    const scope = objs.map((obj) => obj.leaf);
    if (samePath(decl.id, container)) {
      const extra: string[] = [];
      if (decl.comments) extra.push(projectBlock(decl.comments, 1, indent));
      if (decl.hasLabel) extra.push(`${indent}label: ${decl.labelRaw.includes("\n") ? decl.labelRaw : decl.labelRaw}`);
      return [...extra, ...emitItems(decl.items, indent, container)].filter((s) => s.trim()).join("\n");
    }
    const rel = relativeIds(decl.id, container);
    if (!rel && container.length) {
      const parked = emitDecl(decl, "", []);
      if (parked.trim()) activeHoist.push(parked);
      return "";
    }
    const relObjs = container.length ? objs.slice(container.length) : objs;
    const key = (relObjs.length ? relObjs : objs)
      .map((obj, i) => formatLeaf(obj, container.length === 0 && i === 0))
      .join(".");
    const chunks: string[] = [];
    if (decl.comments) chunks.push(projectBlock(decl.comments, 1, indent));
    const inner = emitItems(decl.items, `${indent}  `, scope).filter((s) => s.trim().length > 0);
    let head: string;
    // A shape block with no label is `id: { ... }`. A bare id stays `id`.
    // Keyword maps such as `stylesheet` keep `name { ... }`, which the style pass recognizes.
    const shape = objAt(build, decl.id);
    const colonBlock = inner.length > 0 && !!shape && !keywordLeaf.has(shape.leaf);
    if (!decl.hasLabel) head = colonBlock ? `${indent}${key}:` : `${indent}${key}`;
    else if (!decl.labelRaw.includes("\n")) head = `${indent}${key}: ${decl.labelRaw}`;
    else {
      const lines = decl.labelRaw.split("\n");
      const rest = lines.slice(1).map((line) => {
        if (!line.trim()) return "";
        const col = leadingWs(line);
        const base = Math.max(0, decl.column - 1);
        const strip = Math.min(col, base);
        return indent + line.slice(strip);
      });
      head = [`${indent}${key}: ${lines[0]}`, ...rest].join("\n");
    }
    if (!inner.length) chunks.push(head);
    else chunks.push(`${head} {\n${inner.join("\n")}\n${indent}}`);
    return chunks.join("\n");
  }

  function projectSource(text: string, column: number, indent: string, comments: string): string {
    const parts: string[] = [];
    if (comments.trim()) parts.push(projectBlock(comments, 1, indent));
    if (text.trim()) parts.push(projectBlock(text.trim(), column, indent));
    return parts.join("\n");
  }

  function emitStmt(stmt: BoardStmt, indent: string): string {
    if (!stmtNeeds(stmt)) return projectSource(stmt.sourceFull, stmt.column, indent, stmt.comments);
    const savedScope = captureScope(build);
    const savedHoist = activeHoist;
    if (stmt.scope) installScope(build, stmt.scope);
    const local: string[] = [];
    activeHoist = local;
    let inner: string[] = [];
    try {
      inner = emitItems(stmt.items, `${indent}  `, []).filter((line) => line.trim());
    } finally {
      activeHoist = savedHoist;
      installScope(build, savedScope);
    }
    for (const text of local) {
      inner.push(
        text
          .split("\n")
          .map((line) => (line.trim() ? `${indent}  ${line}` : ""))
          .join("\n"),
      );
    }
    const parts: string[] = [];
    if (stmt.comments.trim()) parts.push(projectBlock(stmt.comments, 1, indent));
    const head = projectBlock(stmt.header.trim(), stmt.column, indent);
    if (!inner.length) {
      parts.push(head);
      return parts.join("\n");
    }
    parts.push(`${head} {`);
    parts.push(inner.join("\n"));
    parts.push(`${indent}}`);
    return parts.join("\n");
  }

  function emitKid(kid: BoardEmit, indent: string): string {
    if (kid.type === "literal") return projectSource(kid.text, kid.column, indent, kid.comments);
    return emitStmt(kid.stmt, indent);
  }

  function emitGroup(group: Extract<Item, { type: "boardgroup" }>, indent: string): string {
    if (!groupNeeds(group.kids)) return projectSource(group.sourceFull, group.column, indent, group.comments);
    const inner = group.kids.map((kid) => emitKid(kid, `${indent}  `)).filter((line) => line.trim());
    const parts: string[] = [];
    if (group.comments.trim()) parts.push(projectBlock(group.comments, 1, indent));
    const head = projectBlock(group.header.trim(), group.column, indent);
    if (!inner.length) {
      parts.push(head);
      return parts.join("\n");
    }
    parts.push(`${head} {`);
    parts.push(inner.join("\n"));
    parts.push(`${indent}}`);
    return parts.join("\n");
  }

  function emitDotted(item: Extract<Item, { type: "boarddotted" }>, indent: string): string {
    if (!dottedNeeds(item)) return projectSource(item.sourceFull, item.column, indent, item.comments);
    const parts: string[] = [];
    if (item.comments.trim()) parts.push(projectBlock(item.comments, 1, indent));
    const head = projectBlock(item.header.trim(), item.column, indent);
    const inner: string[] = [];
    if (item.stmt) {
      const savedScope = captureScope(build);
      const savedHoist = activeHoist;
      if (item.stmt.scope) installScope(build, item.stmt.scope);
      const local: string[] = [];
      activeHoist = local;
      try {
        inner.push(...emitItems(item.stmt.items, `${indent}  `, []).filter((line) => line.trim()));
      } finally {
        activeHoist = savedHoist;
        installScope(build, savedScope);
      }
      for (const text of local) {
        inner.push(
          text
            .split("\n")
            .map((line) => (line.trim() ? `${indent}  ${line}` : ""))
            .join("\n"),
        );
      }
    }
    if (item.kids) inner.push(...item.kids.map((kid) => emitKid(kid, `${indent}  `)).filter((line) => line.trim()));
    if (!inner.length) {
      parts.push(head);
      return parts.join("\n");
    }
    parts.push(`${head} {`);
    parts.push(inner.join("\n"));
    parts.push(`${indent}}`);
    return parts.join("\n");
  }

  function resolveBoard(node: BoardNode, scope: Scope) {
    const savedPath = build.boardPath;
    const savedSeq = rootSeq;
    const savedItems = activeItems;
    const savedScope = captureScope(build);
    build.boardPath = boardPathOf(node);
    installScope(build, scope);
    node.scope = scope;
    try {
      const allItems: Item[] = [];
      for (const stmt of node.stmts) {
        stmt.scope = scope;
        if (stmt.pending) {
          consume(stmt.pending, build, stmt.items, null, true, node);
          stmt.pending = null;
        }
        allItems.push(...stmt.items);
      }
      linkDeclared();
      activeItems = allItems;
      rootSeq = isSequenceItems(allItems);
      ensureEdges(allItems, null);
      resolveChildren(node);
    } finally {
      build.boardPath = savedPath;
      rootSeq = savedSeq;
      activeItems = savedItems;
      installScope(build, savedScope);
    }
  }

  function resolveChildren(node: BoardNode) {
    const parentScope = node.scope;
    if (!parentScope) return;
    for (const kid of node.kids) {
      if (kid.kind === "layer") resolveBoard(kid, blankScope());
    }
    for (const kid of node.kids) {
      if (kid.kind === "scenario") resolveBoard(kid, deriveScope(parentScope));
    }
    let prev = parentScope;
    for (const kid of node.kids) {
      if (kid.kind !== "step") continue;
      resolveBoard(kid, deriveScope(prev));
      prev = kid.scope ?? prev;
    }
  }

  linkDeclared();
  rootSeq = isSequenceItems(rootItems);
  ensureEdges(rootItems, null);
  resolveChildren(rootBoard);
  installScope(build, rootBoard.scope ?? captureScope(build));

  if (build.allDeclared.length === 0) {
    const diagnostics = allDiags();
    const changed = expansion.text !== normalized;
    let d2 = unmaskJsonText(changed ? expansion.text : source);
    if (changed && d2.length && !d2.endsWith("\n")) d2 += "\n";
    return withCalc({
      ok: !diagnostics.some((d) => d.severity === "error"),
      passthrough: !changed,
      d2,
      diagnostics,
      objects: [],
      links: [],
      symbols: mapUses(pathSymbols(entries)),
      imports: linked.imports,
      dependencies: [...json.files, ...linked.imports],
      templateOnly: linked.templateOnly,
    });
  }

  const sections: string[] = [];
  if (options.banner) {
    const name = options.filename ? options.filename.replace(/\\/g, "/").split("/").pop() : "source.d2t";
    sections.push(`# Generated by d2t from ${name} — edit the .d2t source, not this file.`);
  }
  const rootText = emitItems(rootItems, "", []).filter(Boolean).join("\n");
  if (rootText.trim()) sections.push(rootText);
  if (hoistedText.length) sections.push(hoistedText.join("\n"));

  let d2 = unmaskJsonText(sections.join("\n\n"));
  if (d2.length && !d2.endsWith("\n")) d2 += "\n";

  const objects: CompiledObject[] = build.allDeclared.map((obj) => {
    const p = locate(normalized, json.mapOffset(linked.mapOffset(expansion.mapOffset(obj.offset))));
    const segs: string[] = [];
    const seen = new Set<Obj>();
    let cur: Obj | null = obj;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      segs.push(cur.leaf);
      cur = cur.parentObj;
    }
    return {
      id: obj.id,
      parent: obj.linkedParent ?? "",
      path: segs.reverse().map((leaf) => emitIdent(leaf)).join("."),
      label: obj.hasLabel ? obj.labelRaw : null,
      line: p.line,
      column: p.column,
      childIds: obj.children.map((c) => c.id),
    };
  });

  const diagnostics = allDiags();
  const symbols = mapUses(
    build.uses.flatMap((use, i) => {
      const obj = build.useScopes[i] ? scopeGet(build.useScopes[i], use.symbol) : undefined;
      return obj ? [{ ...use, symbol: obj.uid }] : [];
    }),
  );
  return withCalc({
    ok: !diagnostics.some((d) => d.severity === "error"),
    passthrough: false,
    d2,
    diagnostics,
    objects,
    links,
    symbols,
    imports: linked.imports,
    dependencies: [...json.files, ...linked.imports],
    templateOnly: linked.templateOnly,
  });
}

export function collectSymbols(source: string): SymbolUse[] {
  return compile(source).symbols;
}

const BARE_IDENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Replace every token of the symbol at `offset`. Spans come from the parse, not a text search. */
export function renameAt(
  source: string,
  offset: number,
  newName: string,
): { ok: true; source: string } | { ok: false; message: string } {
  if (!BARE_IDENT.test(newName)) {
    return { ok: false, message: "Use a bare identifier: letters, digits, underscore, or hyphen." };
  }
  const symbols = collectSymbols(source);
  const hit = symbols.find((use) => offset >= use.offset && offset < use.offset + use.length);
  if (!hit) return { ok: false, message: "No symbol at that position." };
  const edits = symbols.filter((use) => use.symbol === hit.symbol).sort((a, b) => b.offset - a.offset);
  let next = source;
  for (const edit of edits) {
    next = next.slice(0, edit.offset) + newName + next.slice(edit.offset + edit.length);
  }
  return { ok: true, source: next };
}

function pathSymbols(entries: Entry[]): SymbolUse[] {
  const uses: SymbolUse[] = [];
  walkPaths(entries, [], uses);
  return uses;
}

function addPathSegs(segs: Seg[], role: SymbolUse["role"], uses: SymbolUse[]) {
  const acc: string[] = [];
  for (const seg of segs) {
    if (!seg.text || seg.text.includes("*")) return;
    acc.push(seg.text);
    uses.push({ symbol: acc.map(idFold).join("."), role, offset: seg.offset, length: seg.raw.length });
  }
}

function walkPaths(entries: Entry[], prefix: string[], uses: SymbolUse[]) {
  for (const e of entries) {
    if (e.kind === "edge") {
      const walkEnd = (ep: Endpoint) => {
        if (ep.conn) {
          for (const inner of ep.conn.endpoints) walkEnd(inner);
          return;
        }
        addPathSegs(ep.segs, "endpoint", uses);
      };
      for (const ep of e.edge.endpoints) walkEnd(ep);
      continue;
    }
    if (e.kind !== "kv") continue;
    const head = e.key.segs[0];
    if (!head) continue;
    if (
      (SHAPE_FIELDS.has(head.text) || boardKeyword(head) !== null) &&
      !splitStable(head.raw, head.raw.startsWith('"') || head.raw.startsWith("'"))
    ) {
      if (head.text === "near" && e.hasLabel) {
        const raw = e.labelRaw.trim();
        if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(raw) && !raw.includes("..") && e.labelStart >= 0) {
          const lead = e.labelRaw.length - e.labelRaw.trimStart().length;
          let at = e.labelStart + lead;
          const acc: string[] = [];
          for (const part of raw.split(".")) {
            if (!part) continue;
            acc.push(part);
            uses.push({ symbol: acc.map(idFold).join("."), role: "near", offset: at, length: part.length });
            at += part.length + 1;
          }
        }
      }
      continue;
    }
    const acc = [...prefix];
    for (const seg of e.key.segs) {
      if (!seg.text || seg.text.includes("*")) break;
      acc.push(seg.text);
      uses.push({ symbol: acc.map(idFold).join("."), role: "declare", offset: seg.offset, length: seg.raw.length });
    }
    if (e.block && !isRecordBlock(e.block)) walkPaths(e.block, acc, uses);
  }
}

function cyclePath(start: string, lookup: (id: string) => Obj | undefined): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = start;
  while (cur && !seen.has(idFold(cur))) {
    seen.add(idFold(cur));
    chain.push(cur);
    const parent: string | undefined = lookup(cur)?.parentId;
    if (!parent) break;
    if (idFold(parent) === idFold(start) || chain.some((item) => idFold(item) === idFold(parent))) {
      chain.push(parent);
      const at = chain.findIndex((item) => idFold(item) === idFold(parent));
      return chain.slice(at);
    }
    cur = parent;
  }
  return chain.length ? chain : [start];
}

export function formatDiagnostic(d: Diagnostic, filename?: string): string {
  const where = `${filename ? `${filename}:` : ""}${d.line}:${d.column}`;
  const code = d.code ?? "D2T900";
  return `${where} ${d.severity} ${code}: ${d.message}`;
}

/**
 * `;` between statements is padding, the same as a newline, and must not be
 * emitted as its own line. A `;` inside a `#` comment or a `"""` block stays.
 */
function dropStatementSeparators(trivia: string): string {
  let out = "";
  let i = 0;
  while (i < trivia.length) {
    if (trivia.startsWith('"""', i)) {
      const close = trivia.indexOf('"""', i + 3);
      const end = close < 0 ? trivia.length : close + 3;
      out += trivia.slice(i, end);
      i = end;
      continue;
    }
    if (trivia[i] === "#") {
      const nl = trivia.indexOf("\n", i);
      const end = nl < 0 ? trivia.length : nl;
      out += trivia.slice(i, end);
      i = end;
      continue;
    }
    if (trivia[i] === ";") {
      i++;
      continue;
    }
    out += trivia[i] ?? "";
    i++;
  }
  return out;
}
