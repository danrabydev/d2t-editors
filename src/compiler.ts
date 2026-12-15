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

const OPAQUE_KEYS = new Set(["vars", "classes", "layers", "scenarios", "steps"]);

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
  "vertical-gap",
  "horizontal-gap",
  "vars",
  "layers",
  "scenarios",
  "steps",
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
    };

interface Obj {
  id: string;
  /** Key segment written in the source. The path is these leaves, not the ids. */
  leaf: string;
  parentId: string;
  linkedParent: string | null;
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
    const first = this.readKeyPath();
    this.hspace();
    const arrow = this.matchArrow(true);
    if (!first || !arrow) {
      this.i = save;
      return null;
    }
    const endpoints: Endpoint[] = [toEndpoint(first)];
    const arrows = [arrow];
    this.i += arrow.length;
    for (;;) {
      this.hspace();
      const key = this.readKeyPath();
      if (!key) {
        this.diag(this.i, 1, "error", "Expected a connection endpoint", "D2T026");
        break;
      }
      endpoints.push(toEndpoint(key));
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

  tryEdgeChain(start: number, column: number, trivia: string, first: KeyPath): EdgeEntry | null {
    this.hspace();
    const arrow = this.matchArrow(true);
    if (!arrow) return null;
    const endpoints = [toEndpoint(first)];
    const arrows = [arrow];
    this.i += arrow.length;
    for (;;) {
      this.hspace();
      const key = this.readKeyPath();
      if (!key) {
        this.diag(this.i, 1, "error", "Expected a connection endpoint", "D2T026");
        break;
      }
      endpoints.push(toEndpoint(key));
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

    const edge = this.tryEdgeChain(start, column, trivia, key);
    if (edge) return edge;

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
  index: Map<string, Obj>;
  /** Parent id and leaf of each shape declared in that container. */
  byScope: Map<string, Obj>;
  byLeaf: Map<string, Obj[]>;
  diags: Diagnostic[];
  uses: SymbolUse[];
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

function objAt(build: Build, id: string): Obj | undefined {
  const map = build.index;
  return map.get(idFold(id));
}

function hasId(build: Build, id: string): boolean {
  const map = build.index;
  return map.has(idFold(id));
}

function remember(build: Build, obj: Obj) {
  build.index.set(idFold(obj.id), obj);
  build.byScope.set(scopeKey(obj.parentId, obj.leaf), obj);
  const key = idFold(obj.leaf);
  const list = build.byLeaf.get(key);
  if (list) list.push(obj);
  else build.byLeaf.set(key, [obj]);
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
    layer = build.objects.filter((obj) => !obj.parentId && idFold(obj.leaf) === first);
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
    build.uses.push({ symbol: id, role: "declare", offset: seg0.offset + idFrom, length: idTo - idFrom });
  }
  if (stable && stable.parent && stable.parentTo > stable.parentFrom) {
    build.uses.push({
      symbol: stable.parent,
      role: "parent",
      offset: seg0.offset + stable.parentFrom,
      length: stable.parentTo - stable.parentFrom,
    });
  }
}

function consume(entries: Entry[], build: Build, into: Item[], lexicalParent: string | null = null, atRoot = false): boolean {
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
      const parentId = stable ? stable.parent : inherit ? lexicalParent! : "";
      const sameScope = build.byScope.get(scopeKey(parentId, leaf));
      const rootOwner = !stable && atRoot ? objAt(build, leaf) : undefined;
      const prev = stable ? objAt(build, leaf) : (sameScope ?? rootOwner);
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
      ]);
      if (reserved.has(leaf)) {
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
        leaf,
        parentId,
        linkedParent: null,
        hasLabel: e.hasLabel,
        labelRaw: e.labelRaw,
        labelColumn: e.labelStart > 0 ? e.labelStart : e.start,
        column: e.column,
        comments: trivia,
        items: blockItems,
        line: loc.line,
        offset: e.start,
        order: build.objects.length,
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
        if (span) build.uses.push({ symbol: nearId, role: "near", offset: span.offset, length: span.length });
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

function itemsNeedRebuild(items: Item[], index: Map<string, Obj>): boolean {
  for (const it of items) {
    if (it.type === "decl") return true;
    if (it.type === "raw" && it.nearId) return true;
    if (it.type === "edge" && edgeRefs(it.edge, index)) return true;
    if (it.type === "nested" && (it.extracted || itemsNeedRebuild(it.items, index))) return true;
  }
  return false;
}

function edgeRefs(edge: EdgeRec, index: Map<string, Obj>): boolean {
  for (const ep of edge.endpoints) {
    if (!ep.single || ep.glob) continue;
    if ((ep.resolved && index.has(idFold(ep.resolved))) || index.has(idFold(ep.text))) return true;
  }
  return false;
}

/** A connection uses an existing id when one matches. Otherwise the missing shape is created. */
function createImplicit(build: Build, leaf: string, parentId: string, offset: number): Obj | null {
  const id = allocateId(build, leaf, parentId, offset);
  if (!id) return null;
  const loc = build.pos(offset);
  const obj: Obj = {
    id,
    leaf,
    parentId,
    linkedParent: null,
    hasLabel: false,
    labelRaw: "",
    labelColumn: offset,
    column: loc.column,
    comments: "",
    items: [],
    line: loc.line,
    offset,
    order: build.objects.length,
    children: [],
  };
  remember(build, obj);
  build.objects.push(obj);
  const parent = parentId ? objAt(build, parentId) : undefined;
  if (parent) {
    obj.linkedParent = parent.id;
    parent.children.push(obj);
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
  const build: Build = {
    objects: [],
    index: new Map(),
    byScope: new Map(),
    byLeaf: new Map(),
    diags: parser.diags,
    uses: [],
    pos: (offset) => parser.pos(offset),
  };
  const rootItems: Item[] = [];
  consume(entries, build, rootItems, null, true);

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

  if (build.objects.length === 0) {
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

  const roots: Obj[] = [];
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

  for (const obj of build.objects) {
    if (!obj.parentId) {
      roots.push(obj);
      continue;
    }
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
      roots.push(obj);
      continue;
    }
    if (parentChainHits(obj.parentId, obj.id)) {
      const cyc = cyclePath(obj.id, build.index);
      const key = [...cyc].sort().join("|");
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
      roots.push(obj);
      continue;
    }
    obj.linkedParent = parent.id;
    parent.children.push(obj);
  }

  const hoistedText: string[] = [];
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

  const rootSeq = shapeFromItems(rootItems)?.name === "sequence-diagram";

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
    take(externalShape(rootItems, chain.map((item) => item.leaf).join(".")));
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
    return shapeOf(obj)?.name === "sequence-diagram";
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
    for (const obj of build.objects) {
      if (idFold(obj.leaf) !== idFold(leaf) || !isActorObject(obj)) continue;
      if (sequenceDiagramOf(obj) !== diagramId) continue;
      if (!best || obj.order < best.order) best = obj;
    }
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
      for (const ep of it.edge.endpoints) {
        if (ep.glob) continue;
        if (!ep.single) {
          const found = ep.segs.length > 1 ? resolveChain(build, ep.segs.map((seg) => seg.text), containerId) : null;
          if (found) ep.resolved = found.id;
          continue;
        }
        if (seq !== null) {
          let actor = findSequenceActor(seq, ep.text);
          if (!actor) actor = createImplicit(build, ep.text, seq, it.edge.offset) ?? undefined;
          if (actor) ep.resolved = actor.id;
          continue;
        }
        const local = containerId ? build.byScope.get(scopeKey(containerId, ep.text)) : undefined;
        let obj = local ?? objAt(build, ep.text);
        const several = (build.byLeaf.get(idFold(ep.text))?.length ?? 0) > 1;
        if (obj && !containerId && several && !warned.has(idFold(ep.text))) {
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
        if (!obj) obj = createImplicit(build, ep.text, containerId ?? "", it.edge.offset) ?? undefined;
        if (obj) ep.resolved = obj.id;
      }
    }
  }

  function pathOf(id: string): string {
    return pathIds(id).map(quoteId).join(".");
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
      build.uses.push({
        symbol: id,
        role: "endpoint",
        offset: ep.segs[0].offset,
        length: ep.segs[0].raw.length,
      });
    }
    return edgeRefs(edge, build.index);
  }

  function renderEdge(edge: EdgeRec, container: string[]): { text: string; place: "here" | "root" } | null {
    if (!noteEdge(edge)) return null;
    const diagram = edge.seqDiagram;
    const seq = diagram !== undefined;
    const base = diagram === undefined ? container : diagram === "" ? [] : pathIds(diagram);
    let escape = false;
    const ends = edge.endpoints.map((ep) => {
      const id = boundId(ep);
      if (!id) return ep.raw;
      if (seq && ep.single && !ep.glob) return quoteId(ep.text);
      const rel = base.length ? relativeIds(id, base) : pathIds(id);
      if (!rel) {
        if (!seq) escape = true;
        return pathOf(id);
      }
      return rel.map(quoteId).join(".");
    });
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
    if (edge.blockRaw) {
      const block = projectBlock(edge.blockRaw, edge.column, "");
      rendered += ` ${block.trimStart()}`;
    }
    if (escape && container.length && !seq) {
      const absolute = edge.endpoints.map((ep) => {
        const id = boundId(ep);
        return id ? pathOf(id) : ep.raw;
      });
      rendered = absolute[0] ?? "";
      for (let a = 0; a < edge.arrows.length; a++) rendered += ` ${edge.arrows[a]} ${absolute[a + 1] ?? ""}`;
      if (edge.grouped) rendered = `(${rendered})${edge.groupSuffix.trim()}`;
      if (edge.hasLabel) rendered += `: ${edge.labelRaw}`;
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
    "layers",
    "scenarios",
    "steps",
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
        if (rendered.place === "root") hoistedText.push(rendered.text);
        else chunks.push(lined);
        continue;
      }
      if (!it.extracted && !itemsNeedRebuild(it.items, build.index)) {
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
    const scope = pathIds(decl.id);
    if (samePath(decl.id, container)) {
      const extra: string[] = [];
      if (decl.comments) extra.push(projectBlock(decl.comments, 1, indent));
      if (decl.hasLabel) extra.push(`${indent}label: ${decl.labelRaw.includes("\n") ? decl.labelRaw : decl.labelRaw}`);
      return [...extra, ...emitItems(decl.items, indent, container)].filter((s) => s.trim()).join("\n");
    }
    const rel = relativeIds(decl.id, container);
    if (!rel && container.length) {
      const parked = emitDecl(decl, "", []);
      if (parked.trim()) hoistedText.push(parked);
      return "";
    }
    const key = (rel ?? scope).map(quoteId).join(".");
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

  ensureEdges(rootItems, null);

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

  const objects: CompiledObject[] = build.objects.map((obj) => {
    const p = locate(normalized, json.mapOffset(linked.mapOffset(expansion.mapOffset(obj.offset))));
    return {
      id: obj.id,
      parent: obj.linkedParent ?? "",
      path: pathOf(obj.id),
      label: obj.hasLabel ? obj.labelRaw : null,
      line: p.line,
      column: p.column,
      childIds: obj.children.map((c) => c.id),
    };
  });

  const diagnostics = allDiags();
  const symbols = mapUses(
    build.uses
      .map((use) => {
        const obj = objAt(build, use.symbol);
        return obj ? { ...use, symbol: obj.id } : use;
      })
      .filter((use) => hasId(build, use.symbol)),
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
      for (const ep of e.edge.endpoints) addPathSegs(ep.segs, "endpoint", uses);
      continue;
    }
    if (e.kind !== "kv") continue;
    const head = e.key.segs[0];
    if (!head) continue;
    if (SHAPE_FIELDS.has(head.text) && !splitStable(head.raw, head.raw.startsWith('"') || head.raw.startsWith("'"))) {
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

function cyclePath(start: string, index: Map<string, Obj>): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = start;
  while (cur && !seen.has(idFold(cur))) {
    seen.add(idFold(cur));
    chain.push(cur);
    const parent: string | undefined = index.get(idFold(cur))?.parentId;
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
