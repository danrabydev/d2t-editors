/**
 * `|calc ...|` and `||calc ...||` block strings.
 * Runs at the end of compile, after imports and templates expand.
 * A calc block is evaluated wherever it sits: a vars binding, a shape field,
 * a style value, or a label. Other block-string tags are left as written.
 * `${}` is substituted only inside calc. A missing name is empty.
 */

import { followsBlockFence, inlineBlockCloser } from "./block-closer.ts";
import {
  CalcError,
  MAX_CALC_CHARS,
  type CalcScope,
  type CalcValue,
  evaluate,
  formatCalcValue,
  offsetToLine,
  parseLiteral,
} from "./evaluate.ts";

export { CalcError };

interface Container {
  parent: Container | null;
  vars: Map<string, Decl>;
  children: Container[];
  start: number;
  end: number;
}

interface Decl {
  name: string;
  container: Container;
  start: number;
  end: number;
  contentStart: number;
  /** Trimmed calc expression. Null when the binding is an ordinary D2 scalar. */
  expr: string | null;
  raw: string;
  ready: boolean;
  value?: CalcValue;
}

interface BlockHit {
  start: number;
  end: number;
  tag: string;
  contentStart: number;
  contentEnd: number;
  /** False when a `|calc` was opened and never closed. It is not evaluated. */
  closed: boolean;
}

interface FreeCalc {
  start: number;
  end: number;
  expr: string;
  contentStart: number;
  container: Container;
  /** Leaf of the key this block is a value of, when that key is known. */
  field: string | null;
}

const INTEGER_FIELDS = new Set([
  "left",
  "top",
  "width",
  "height",
  "grid-rows",
  "grid-columns",
  "grid-gap",
  "horizontal-gap",
  "vertical-gap",
]);

function failAt(src: string, offset: number, length: number, code: string, message: string): never {
  const at = offsetToLine(src, offset);
  throw new CalcError(message, at.line, at.column, offset, Math.max(1, length), code);
}

/** Same block-string shape the compiler accepts, including a same-line closer. */
function scanBlockString(s: string, i: number): BlockHit | null {
  if (s[i] !== "|") return null;
  const start = i;
  let j = i + 1;
  let fences = "";
  while (s[j] === "|" || s[j] === "`") {
    fences += s[j];
    j++;
  }
  let k = j;
  while (/[A-Za-z0-9_+-]/.test(s[k] ?? "")) k++;
  const nxt = s[k] ?? "";
  if (nxt && nxt !== " " && nxt !== "\t" && nxt !== "\n" && nxt !== "\r") return null;
  let p = k;
  while (s[p] === " " || s[p] === "\t") p++;
  const closer = `${fences}|`;
  const tag = s.slice(j, k);
  if (s[p] !== "\n" && s[p] !== "\r") {
    const at = inlineBlockCloser(s, p, closer);
    if (at >= 0) return { start, end: at + closer.length, tag, contentStart: p, contentEnd: at, closed: true };
    // An inline `|calc` with no closer on its line is unfinished. Do not take a later line's `|`.
    if (tag === "calc") {
      let lineEnd = p;
      while (lineEnd < s.length && s[lineEnd] !== "\n" && s[lineEnd] !== "\r") lineEnd++;
      return { start, end: lineEnd, tag, contentStart: p, contentEnd: lineEnd, closed: false };
    }
  } else {
    if (s[p] === "\r") p++;
    if (s[p] === "\n") p++;
  }
  const contentStart = p;
  while (p < s.length) {
    let q = p;
    while (s[q] === " " || s[q] === "\t") q++;
    if (s.startsWith(closer, q)) {
      let r = q + closer.length;
      while (s[r] === " " || s[r] === "\t") r++;
      const after = s[r] ?? "";
      if (followsBlockFence(after)) {
        return { start, end: q + closer.length, tag, contentStart, contentEnd: q, closed: true };
      }
    }
    while (p < s.length && s[p] !== "\n") p++;
    if (s[p] === "\n") p++;
  }
  return { start, end: s.length, tag, contentStart, contentEnd: s.length, closed: false };
}

function isArrowAt(s: string, i: number): boolean {
  let j = i;
  const startHead = s[j] === "<" || s[j] === "*";
  if (startHead) j++;
  if (s[j] !== "-") return false;
  const dashes = j;
  while (s[j] === "-") j++;
  const hyphens = j - dashes;
  const endHead = s[j] === ">" || s[j] === "*";
  if (endHead) j++;
  if (hyphens < 1) return false;
  if (!startHead && !endHead && hyphens < 2) return false;
  if (s[i] === "*" && !endHead && hyphens < 2) return false;
  return true;
}

class Cursor {
  i = 0;
  readonly s: string;
  readonly frees: FreeCalc[] = [];
  readonly hints: CalcHint[] = [];

  constructor(s: string) {
    this.s = s;
  }

  get n() {
    return this.s.length;
  }

  skipHspace() {
    while (this.s[this.i] === " " || this.s[this.i] === "\t") this.i++;
  }

  skipTrivia() {
    for (;;) {
      this.skipHspace();
      if (this.s.startsWith('"""', this.i)) {
        this.i += 3;
        const close = this.s.indexOf('"""', this.i);
        this.i = close < 0 ? this.n : close + 3;
        continue;
      }
      if (this.s[this.i] === "#") {
        while (this.i < this.n && this.s[this.i] !== "\n") this.i++;
        continue;
      }
      const c = this.s[this.i];
      if (c === ";" || c === "\n" || c === "\r") {
        this.i++;
        continue;
      }
      break;
    }
  }

  readQuoted(): string {
    const q = this.s[this.i];
    const start = this.i;
    this.i++;
    if (q === "'") {
      while (this.i < this.n) {
        if (this.s[this.i] === "'" && this.s[this.i + 1] === "'") {
          this.i += 2;
          continue;
        }
        if (this.s[this.i] === "'" || this.s[this.i] === "\n") {
          if (this.s[this.i] === "'") this.i++;
          break;
        }
        this.i++;
      }
      return this.s.slice(start, this.i);
    }
    while (this.i < this.n) {
      if (this.s[this.i] === "\\") {
        this.i += this.s[this.i + 1] ? 2 : 1;
        continue;
      }
      if (this.s[this.i] === '"' || this.s[this.i] === "\n") {
        if (this.s[this.i] === '"') this.i++;
        break;
      }
      this.i++;
    }
    return this.s.slice(start, this.i);
  }

  readKeySegment(): string | null {
    if (this.s[this.i] === '"' || this.s[this.i] === "'") {
      const raw = this.readQuoted();
      const q = raw[0];
      if ((q === '"' || q === "'") && raw.endsWith(q) && raw.length >= 2) return raw.slice(1, -1);
      return raw.slice(1);
    }
    if (this.i >= this.n || this.isStop(this.s[this.i] ?? "") || isArrowAt(this.s, this.i)) return null;
    const start = this.i;
    while (this.i < this.n) {
      if (this.s[this.i] === "\\") {
        this.i += this.s[this.i + 1] ? 2 : 1;
        continue;
      }
      if (this.s[this.i] === " " || this.s[this.i] === "\t" || this.isStop(this.s[this.i] ?? "") || isArrowAt(this.s, this.i)) break;
      this.i++;
    }
    if (this.i === start) return null;
    return this.s.slice(start, this.i);
  }

  isStop(c: string): boolean {
    return c === "." || c === ":" || c === "{" || c === "}" || c === "[" || c === "]" || c === "#" || c === ";" || c === "\n" || c === "\r" || c === "(" || c === ")" || c === ",";
  }

  readKeyPath(): string | null {
    const first = this.readKeySegment();
    if (first === null) return null;
    let name = first;
    for (;;) {
      const save = this.i;
      this.skipHspace();
      if (this.s[this.i] !== ".") {
        this.i = save;
        break;
      }
      this.i++;
      this.skipHspace();
      const seg = this.readKeySegment();
      if (seg === null) {
        this.i = save;
        break;
      }
      name += `.${seg}`;
    }
    return name;
  }

  readScalar(): { raw: string; start: number; end: number } {
    const start = this.i;
    while (this.i < this.n) {
      const c = this.s[this.i] ?? "";
      if (c === "\\") {
        this.i += this.s[this.i + 1] ? 2 : 1;
        continue;
      }
      if (c === "$" && this.s[this.i + 1] === "{") {
        this.i += 2;
        let depth = 1;
        while (this.i < this.n && depth > 0) {
          if (this.s[this.i] === "{") depth++;
          else if (this.s[this.i] === "}") depth--;
          if (depth === 0) break;
          this.i++;
        }
        if (this.s[this.i] === "}") this.i++;
        continue;
      }
      if (c === "\n" || c === "\r" || c === "#" || c === ";" || c === "{" || c === "}") break;
      this.i++;
    }
    let end = this.i;
    while (end > start && (this.s[end - 1] === " " || this.s[end - 1] === "\t")) end--;
    return { raw: this.s.slice(start, end), start, end };
  }

  /** Consume a non-vars statement, including a nested block as its own container. */
  consumeRest(container: Container) {
    let paren = 0;
    let bracket = 0;
    while (this.i < this.n) {
      const c = this.s[this.i] ?? "";
      if (c === '"' || c === "'") {
        this.readQuoted();
        continue;
      }
      if (this.s.startsWith('"""', this.i)) {
        this.i += 3;
        const close = this.s.indexOf('"""', this.i);
        this.i = close < 0 ? this.n : close + 3;
        continue;
      }
      if (c === "|") {
        const block = scanBlockString(this.s, this.i);
        if (block) {
          this.noteFree(block, container, null);
          this.i = block.end;
          continue;
        }
      }
      if (c === "#") {
        while (this.i < this.n && this.s[this.i] !== "\n") this.i++;
        continue;
      }
      if (c === "(") {
        paren++;
        this.i++;
        continue;
      }
      if (c === ")") {
        if (paren > 0) paren--;
        this.i++;
        continue;
      }
      if (c === "[") {
        bracket++;
        this.i++;
        continue;
      }
      if (c === "]") {
        if (bracket > 0) bracket--;
        this.i++;
        continue;
      }
      if (c === "{" && paren === 0 && bracket === 0) {
        const start = this.i;
        this.i++;
        const child = makeContainer(container, start);
        container.children.push(child);
        this.parseDiagram(child);
        if (this.s[this.i] === "}") this.i++;
        child.end = this.i;
        return;
      }
      if ((c === "\n" || c === ";" || c === "}") && paren === 0 && bracket === 0) return;
      this.i++;
    }
  }

  parseDiagram(container: Container) {
    for (;;) {
      this.skipTrivia();
      if (this.i >= this.n || this.s[this.i] === "}") return;
      const before = this.i;
      this.parseDiagramStatement(container);
      if (this.i === before) this.i++;
    }
  }

  parseDiagramStatement(container: Container) {
    if (this.s.startsWith("...", this.i) || this.s[this.i] === "&" || this.s.startsWith("!&", this.i)) {
      this.consumeRest(container);
      return;
    }
    const start = this.i;
    const key = this.readKeyPath();
    if (key === null) {
      this.consumeRest(container);
      return;
    }
    this.skipHspace();
    if (isArrowAt(this.s, this.i)) {
      this.i = start;
      this.consumeRest(container);
      return;
    }
    if (this.s[this.i] === ":") {
      this.i++;
      this.skipHspace();
    }
    if (this.opensBlock()) {
      this.i++;
      this.openBlock(container, key);
      return;
    }
    if (this.s[this.i] === "|" || this.s[this.i] === '"' || this.s[this.i] === "'" || this.s[this.i] === "[") {
      this.readDiagramValue(container, key);
      if (this.opensBlock()) {
        this.i++;
        this.openBlock(container, key);
      }
      return;
    }
    if (this.s[this.i] && this.s[this.i] !== "\n" && this.s[this.i] !== "\r" && this.s[this.i] !== "#" && this.s[this.i] !== ";" && this.s[this.i] !== "}") {
      this.readScalar();
    }
  }

  opensBlock(): boolean {
    if (this.s[this.i] === "{") return true;
    if (this.s[this.i] !== "\n" && this.s[this.i] !== "\r") return false;
    const mark = this.i;
    if (this.s[this.i] === "\r") this.i++;
    if (this.s[this.i] === "\n") this.i++;
    this.skipHspace();
    if (this.s[this.i] === "{") return true;
    this.i = mark;
    return false;
  }

  readDiagramValue(container: Container, key: string) {
    if (this.s[this.i] === "|") {
      const block = scanBlockString(this.s, this.i);
      if (block) {
        const dot = key.lastIndexOf(".");
        this.noteFree(block, container, dot < 0 ? key : key.slice(dot + 1));
        this.i = block.end;
        return;
      }
    }
    if (this.s[this.i] === '"' || this.s[this.i] === "'") {
      this.readQuoted();
      return;
    }
    if (this.s[this.i] === "[") {
      let depth = 0;
      while (this.i < this.n) {
        const c = this.s[this.i] ?? "";
        if (c === '"' || c === "'") {
          this.readQuoted();
          continue;
        }
        if (c === "[") depth++;
        else if (c === "]") {
          depth--;
          this.i++;
          if (depth === 0) return;
          continue;
        }
        this.i++;
      }
    }
  }

  openBlock(container: Container, name: string) {
    if (name === "vars") {
      this.parseVars(container, "");
      if (this.s[this.i] === "}") this.i++;
      return;
    }
    const start = this.i - 1;
    const child = makeContainer(container, start);
    container.children.push(child);
    this.parseDiagram(child);
    if (this.s[this.i] === "}") this.i++;
    child.end = this.i;
  }

  parseVars(container: Container, prefix: string) {
    for (;;) {
      this.skipTrivia();
      if (this.i >= this.n || this.s[this.i] === "}") return;
      const before = this.i;
      if (this.s.startsWith("...", this.i)) {
        this.consumeRest(container);
        if (this.i === before) this.i++;
        continue;
      }
      const key = this.readKeyPath();
      if (key === null) {
        this.consumeRest(container);
        if (this.i === before) this.i++;
        continue;
      }
      const name = prefix ? `${prefix}.${key}` : key;
      this.skipHspace();
      if (this.s[this.i] === ":") {
        this.i++;
        this.skipHspace();
      }
      if (this.s[this.i] === "{") {
        this.i++;
        container.vars.delete(name);
        this.parseVars(container, name);
        if (this.s[this.i] === "}") this.i++;
        continue;
      }
      if (this.opensBlock()) {
        this.i++;
        container.vars.delete(name);
        this.parseVars(container, name);
        if (this.s[this.i] === "}") this.i++;
        continue;
      }
      this.defineValue(container, name);
      if (this.i === before) this.i++;
    }
  }

  defineValue(container: Container, name: string) {
    const c = this.s[this.i] ?? "";
    if (c === "|" ) {
      const block = scanBlockString(this.s, this.i);
      if (block) {
        this.i = block.end;
        if (block.tag === "calc" && block.closed) this.defineCalc(container, name, block);
        else this.defineScalar(container, name, this.s.slice(block.contentStart, block.contentEnd), block.start, block.end);
        return;
      }
    }
    if (c === '"' || c === "'") {
      const start = this.i;
      const raw = this.readQuoted();
      this.defineScalar(container, name, raw, start, this.i);
      return;
    }
    if (!c || c === "\n" || c === "\r" || c === "#" || c === ";" || c === "}") {
      this.defineScalar(container, name, "", this.i, this.i);
      return;
    }
    const scalar = this.readScalar();
    this.defineScalar(container, name, scalar.raw, scalar.start, scalar.end);
  }

  importBefore(index: number): boolean {
    let j = index - 1;
    while (j >= 0 && (this.s[j] === " " || this.s[j] === "\t")) j--;
    return this.s[j] === "@";
  }

  /** A calc block used as a field value or a label, not as a vars binding. */
  noteFree(block: BlockHit, container: Container, field: string | null) {
    if (block.tag !== "calc" || !block.closed) return;
    if (this.importBefore(block.start)) {
      this.hints.push({
        code: "D2T327",
        message: "a |calc block cannot be an import path",
        offset: block.start,
        length: Math.max(1, block.end - block.start),
      });
      return;
    }
    const rawInner = this.s.slice(block.contentStart, block.contentEnd);
    if (rawInner.length > MAX_CALC_CHARS) {
      failAt(this.s, block.contentStart, rawInner.length, "D2T012", `expression exceeds ${MAX_CALC_CHARS} characters`);
    }
    const lead = rawInner.length - rawInner.trimStart().length;
    const expr = rawInner.trim();
    if (!expr) failAt(this.s, block.start, block.end - block.start, "D2T301", "empty calc expression");
    this.frees.push({
      start: block.start,
      end: block.end,
      expr,
      contentStart: block.contentStart + lead,
      container,
      field,
    });
  }

  defineCalc(container: Container, name: string, block: BlockHit) {
    const rawInner = this.s.slice(block.contentStart, block.contentEnd);
    if (rawInner.length > MAX_CALC_CHARS) {
      failAt(this.s, block.contentStart, rawInner.length, "D2T012", `expression exceeds ${MAX_CALC_CHARS} characters`);
    }
    const lead = rawInner.length - rawInner.trimStart().length;
    const expr = rawInner.trim();
    if (!expr) failAt(this.s, block.start, block.end - block.start, "D2T301", "empty calc expression");
    this.defineScalar(container, name, "", block.start, block.end);
    const decl = container.vars.get(name);
    if (!decl) return;
    decl.expr = expr;
    decl.contentStart = block.contentStart + lead;
    decl.raw = "";
  }

  defineScalar(container: Container, name: string, raw: string, start: number, end: number) {
    for (const key of [...container.vars.keys()]) {
      if (key === name || key.startsWith(`${name}.`)) container.vars.delete(key);
    }
    container.vars.set(name, {
      name,
      container,
      start,
      end,
      contentStart: start,
      expr: null,
      raw,
      ready: false,
    });
  }
}

function makeContainer(parent: Container | null, start = 0): Container {
  return { parent, vars: new Map(), children: [], start, end: start };
}

function lookup(container: Container | null, name: string): Decl | undefined {
  for (let cursor = container; cursor; cursor = cursor.parent) {
    const decl = cursor.vars.get(name);
    if (decl) return decl;
  }
  return undefined;
}

function scopeFor(src: string, stack: Decl[], container: Container): CalcScope {
  return {
    get(name: string) {
      const decl = lookup(container, name);
      if (!decl) return undefined;
      return force(src, decl, stack, (next) => scopeFor(src, stack, next));
    },
  };
}

export interface CalcHint {
  code: string;
  message: string;
  offset: number;
  length: number;
}

function resolveAll(src: string, root: Container, frees: FreeCalc[]): { reps: { start: number; end: number; text: string }[]; hints: CalcHint[] } {
  const stack: Decl[] = [];
  const visit = (container: Container) => {
    for (const decl of container.vars.values()) {
      if (decl.expr !== null) force(src, decl, stack, (next) => scopeFor(src, stack, next));
    }
    for (const child of container.children) visit(child);
  };
  visit(root);
  const reps: { start: number; end: number; text: string }[] = [];
  const hints: CalcHint[] = [];
  for (const free of frees) {
    try {
      const value = evaluate(free.expr, scopeFor(src, stack, free.container));
      reps.push({ start: free.start, end: free.end, text: boundedCalcText(src, free.start, free.end - free.start, free.field, value) });
      if (typeof value === "number" && free.field && INTEGER_FIELDS.has(free.field) && !Number.isInteger(cleanNumber(value))) {
        hints.push({
          code: "D2T321",
          message: `\`${free.field}\` must be an integer; use round()`,
          offset: free.start,
          length: Math.max(1, free.end - free.start),
        });
      }
    } catch (err) {
      if (!(err instanceof CalcError)) throw err;
      if (err.message.startsWith("Calc cycle")) throw err;
      failAt(src, free.contentStart + err.offset, err.length, err.code, `Calc error: ${err.message}`);
    }
  }
  const collect = (container: Container) => {
    for (const decl of container.vars.values()) {
      if (decl.expr === null) continue;
      reps.push({
        start: decl.start,
        end: decl.end,
        text: boundedCalcText(src, decl.start, decl.end - decl.start, decl.name, decl.value),
      });
    }
    for (const child of container.children) collect(child);
  };
  collect(root);
  return { reps, hints };
}

function boundedCalcText(
  src: string,
  offset: number,
  length: number,
  name: string | null,
  value: CalcValue | undefined,
): string {
  try {
    return formatCalcValue(value);
  } catch (err) {
    if (err instanceof CalcError && err.message.startsWith("result exceeds")) {
      const who = name ? ` for \`${name}\`` : "";
      failAt(src, offset, length, "D2T300", `Calc result${who} exceeds ${MAX_CALC_CHARS} characters`);
    }
    throw err;
  }
}

/** Same integer check `clean` uses, without formatting. */
function cleanNumber(n: number): number {
  if (!Number.isFinite(n)) return n;
  const rounded = Math.round(n);
  if (Math.abs(n - rounded) < 1e-9) return rounded;
  return n;
}

function force(
  src: string,
  decl: Decl,
  stack: Decl[],
  scopeFor: (container: Container) => CalcScope,
): CalcValue | undefined {
  if (decl.ready) return decl.value;
  if (stack.includes(decl)) {
    const at = stack.indexOf(decl);
    const names = [...stack.slice(at).map((item) => item.name), decl.name];
    failAt(src, decl.start, decl.end - decl.start, "D2T319", `Calc cycle: ${names.join(" → ")}`);
  }
  stack.push(decl);
  try {
    let value: CalcValue | undefined;
    if (decl.expr === null) {
      try {
        value = parseLiteral(decl.raw);
      } catch (err) {
        if (!(err instanceof CalcError)) throw err;
        failAt(src, decl.start, Math.max(1, decl.end - decl.start), err.code, `Calc error in \`${decl.name}\`: ${err.message}`);
      }
    } else {
      try {
        value = evaluate(decl.expr, scopeFor(decl.container));
      } catch (err) {
        if (!(err instanceof CalcError)) throw err;
        if (err.message.startsWith("Calc cycle")) throw err;
        const offset = decl.contentStart + err.offset;
        failAt(src, offset, err.length, err.code, `Calc error in \`${decl.name}\`: ${err.message}`);
      }
    }
    decl.ready = true;
    decl.value = value;
    return value;
  } finally {
    stack.pop();
  }
}

/**
 * The inner expression of a calc block that occupies all of `text`.
 * Null when `text` is not exactly one `|calc ...|` or `||calc ...||` block.
 */
export function calcBlockExpr(text: string): string | null {
  if (!text.startsWith("|")) return null;
  const block = scanBlockString(text, 0);
  if (!block || !block.closed || block.tag !== "calc" || block.end !== text.length) return null;
  const expr = text.slice(block.contentStart, block.contentEnd).trim();
  return expr || null;
}

export interface CalcProgram {
  /** The vars block that contains `offset`, including vars inherited from outer blocks. */
  scopeAt(offset: number): CalcScope;
}

/** Parse `source` once so a condition can read the vars in scope at an offset. */
export function prepareCalcScopes(source: string): CalcProgram | null {
  try {
    const cursor = new Cursor(source);
    const root = makeContainer(null, 0);
    cursor.parseDiagram(root);
    root.end = source.length;
    const stack: Decl[] = [];
    return {
      scopeAt(offset: number) {
        const container = containerAt(root, offset) ?? root;
        return scopeFor(source, stack, container);
      },
    };
  } catch {
    return null;
  }
}

function containerAt(container: Container, offset: number): Container | null {
  for (let i = container.children.length - 1; i >= 0; i--) {
    const child = container.children[i];
    if (!child || offset < child.start || offset >= child.end) continue;
    return containerAt(child, offset) ?? child;
  }
  if (offset >= container.start && offset < container.end) return container;
  return null;
}

/** Vars in `source`, after their own calc bindings have been forced. Throws `CalcError`. */
export function rootCalcScope(source: string): CalcScope {
  const cursor = new Cursor(source);
  const root = makeContainer(null);
  cursor.parseDiagram(root);
  const stack: Decl[] = [];
  const visit = (container: Container) => {
    for (const decl of container.vars.values()) force(source, decl, stack, (next) => scopeFor(source, stack, next));
    for (const child of container.children) visit(child);
  };
  visit(root);
  return scopeFor(source, stack, root);
}

/** Replace every closed calc block with a D2 literal. An unfinished `|calc` is left in place. */
export function resolveCalcDetailed(d2: string): { text: string; hints: CalcHint[] } {
  const cursor = new Cursor(d2);
  const root = makeContainer(null);
  cursor.parseDiagram(root);
  const { reps, hints } = resolveAll(d2, root, cursor.frees);
  const all = [...cursor.hints, ...hints];
  if (reps.length === 0) return { text: d2, hints: all };
  reps.sort((a, b) => b.start - a.start);
  let text = d2;
  for (const rep of reps) text = text.slice(0, rep.start) + rep.text + text.slice(rep.end);
  return { text, hints: all };
}

export function resolveCalc(d2: string): string {
  return resolveCalcDetailed(d2).text;
}
