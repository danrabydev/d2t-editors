/**
 * Calc expressions: tokenizer, precedence-climbing parser, and evaluator.
 * Values come from the expression itself. Nothing here calls eval or Function.
 */

import { locateOffset } from "./lexer.ts";

export const MAX_CALC_CHARS = 1000;
export const MAX_CALC_DEPTH = 32;

export interface CalcDuration {
  readonly type: "duration";
  readonly amount: number;
  readonly unit: "ms" | "s";
}

export interface CalcRate {
  readonly type: "rate";
  readonly amount: number;
}

/** Opaque `#rrggbb`. Partial alpha is rejected; D2 wants `style.opacity`. */
export interface CalcColor {
  readonly type: "color";
  readonly hex: string;
}

/** A map or array seen by a condition. Truthy on its own; not a comparison or arithmetic operand. */
export interface CalcAggregate {
  readonly type: "array" | "map";
  readonly path: string;
}

export type CalcValue = number | string | boolean | CalcDuration | CalcRate | CalcColor | CalcAggregate;

/** `color` reads a bare name as a CSS color. `scope` looks that name up instead. */
export type CalcNames = "color" | "scope";

export interface CalcScope {
  get(name: string): CalcValue | undefined;
}

export class CalcError extends Error {
  readonly line: number;
  readonly column: number;
  readonly offset: number;
  readonly length: number;
  /** Stable diagnostic code, set where the error is raised. */
  code: string;

  constructor(message: string, line = 1, column = 1, offset = 0, length = 1, code = "D2T900") {
    super(message);
    this.name = "CalcError";
    this.line = line;
    this.column = column;
    this.offset = offset;
    this.length = length;
    this.code = code;
  }
}

export function offsetToLine(src: string, offset: number): { line: number; column: number } {
  return locateOffset(src, offset);
}

function problem(src: string, offset: number, code: string, message: string, length = 1): CalcError {
  const at = offsetToLine(src, offset);
  return new CalcError(message, at.line, at.column, offset, length, code);
}

export interface Token {
  kind: "number" | "duration" | "string" | "boolean" | "color" | "name" | "var" | "op";
  pos: number;
  end: number;
  text: string;
  num?: number;
  unit?: "ms" | "s";
  str?: string;
  bool?: boolean;
}

export type Ast =
  | { type: "number"; value: number; pos: number }
  | { type: "duration"; amount: number; unit: "ms" | "s"; pos: number }
  | { type: "string"; value: string; pos: number }
  | { type: "boolean"; value: boolean; pos: number }
  | { type: "color"; hex: string; pos: number }
  | { type: "name"; name: string; pos: number }
  | { type: "var"; name: string; pos: number }
  | { type: "unary"; op: "!" | "+" | "-"; expr: Ast; pos: number }
  | { type: "binary"; op: string; left: Ast; right: Ast; pos: number }
  | { type: "ternary"; test: Ast; then: Ast; else: Ast; pos: number }
  | { type: "call"; name: string; args: Ast[]; pos: number }
  | { type: "rate"; expr: Ast; pos: number };

const NAMED: Record<string, string> = {
  aliceblue: "#f0f8ff",
  antiquewhite: "#faebd7",
  aqua: "#00ffff",
  aquamarine: "#7fffd4",
  azure: "#f0ffff",
  beige: "#f5f5dc",
  bisque: "#ffe4c4",
  black: "#000000",
  blanchedalmond: "#ffebcd",
  blue: "#0000ff",
  blueviolet: "#8a2be2",
  brown: "#a52a2a",
  burlywood: "#deb887",
  cadetblue: "#5f9ea0",
  chartreuse: "#7fff00",
  chocolate: "#d2691e",
  coral: "#ff7f50",
  cornflowerblue: "#6495ed",
  cornsilk: "#fff8dc",
  crimson: "#dc143c",
  cyan: "#00ffff",
  darkblue: "#00008b",
  darkcyan: "#008b8b",
  darkgoldenrod: "#b8860b",
  darkgray: "#a9a9a9",
  darkgreen: "#006400",
  darkgrey: "#a9a9a9",
  darkkhaki: "#bdb76b",
  darkmagenta: "#8b008b",
  darkolivegreen: "#556b2f",
  darkorange: "#ff8c00",
  darkorchid: "#9932cc",
  darkred: "#8b0000",
  darksalmon: "#e9967a",
  darkseagreen: "#8fbc8f",
  darkslateblue: "#483d8b",
  darkslategray: "#2f4f4f",
  darkslategrey: "#2f4f4f",
  darkturquoise: "#00ced1",
  darkviolet: "#9400d3",
  deeppink: "#ff1493",
  deepskyblue: "#00bfff",
  dimgray: "#696969",
  dimgrey: "#696969",
  dodgerblue: "#1e90ff",
  firebrick: "#b22222",
  floralwhite: "#fffaf0",
  forestgreen: "#228b22",
  fuchsia: "#ff00ff",
  gainsboro: "#dcdcdc",
  ghostwhite: "#f8f8ff",
  gold: "#ffd700",
  goldenrod: "#daa520",
  gray: "#808080",
  green: "#008000",
  greenyellow: "#adff2f",
  grey: "#808080",
  honeydew: "#f0fff0",
  hotpink: "#ff69b4",
  indianred: "#cd5c5c",
  indigo: "#4b0082",
  ivory: "#fffff0",
  khaki: "#f0e68c",
  lavender: "#e6e6fa",
  lavenderblush: "#fff0f5",
  lawngreen: "#7cfc00",
  lemonchiffon: "#fffacd",
  lightblue: "#add8e6",
  lightcoral: "#f08080",
  lightcyan: "#e0ffff",
  lightgoldenrodyellow: "#fafad2",
  lightgray: "#d3d3d3",
  lightgreen: "#90ee90",
  lightgrey: "#d3d3d3",
  lightpink: "#ffb6c1",
  lightsalmon: "#ffa07a",
  lightseagreen: "#20b2aa",
  lightskyblue: "#87cefa",
  lightslategray: "#778899",
  lightslategrey: "#778899",
  lightsteelblue: "#b0c4de",
  lightyellow: "#ffffe0",
  lime: "#00ff00",
  limegreen: "#32cd32",
  linen: "#faf0e6",
  magenta: "#ff00ff",
  maroon: "#800000",
  mediumaquamarine: "#66cdaa",
  mediumblue: "#0000cd",
  mediumorchid: "#ba55d3",
  mediumpurple: "#9370db",
  mediumseagreen: "#3cb371",
  mediumslateblue: "#7b68ee",
  mediumspringgreen: "#00fa9a",
  mediumturquoise: "#48d1cc",
  mediumvioletred: "#c71585",
  midnightblue: "#191970",
  mintcream: "#f5fffa",
  mistyrose: "#ffe4e1",
  moccasin: "#ffe4b5",
  navajowhite: "#ffdead",
  navy: "#000080",
  oldlace: "#fdf5e6",
  olive: "#808000",
  olivedrab: "#6b8e23",
  orange: "#ffa500",
  orangered: "#ff4500",
  orchid: "#da70d6",
  palegoldenrod: "#eee8aa",
  palegreen: "#98fb98",
  paleturquoise: "#afeeee",
  palevioletred: "#db7093",
  papayawhip: "#ffefd5",
  peachpuff: "#ffdab9",
  peru: "#cd853f",
  pink: "#ffc0cb",
  plum: "#dda0dd",
  powderblue: "#b0e0e6",
  purple: "#800080",
  rebeccapurple: "#663399",
  red: "#ff0000",
  rosybrown: "#bc8f8f",
  royalblue: "#4169e1",
  saddlebrown: "#8b4513",
  salmon: "#fa8072",
  sandybrown: "#f4a460",
  seagreen: "#2e8b57",
  seashell: "#fff5ee",
  sienna: "#a0522d",
  silver: "#c0c0c0",
  skyblue: "#87ceeb",
  slateblue: "#6a5acd",
  slategray: "#708090",
  slategrey: "#708090",
  snow: "#fffafa",
  springgreen: "#00ff7f",
  steelblue: "#4682b4",
  tan: "#d2b48c",
  teal: "#008080",
  thistle: "#d8bfd8",
  tomato: "#ff6347",
  turquoise: "#40e0d0",
  violet: "#ee82ee",
  wheat: "#f5deb3",
  white: "#ffffff",
  whitesmoke: "#f5f5f5",
  yellow: "#ffff00",
  yellowgreen: "#9acd32",
};

const ALPHA_ERROR = "color alpha is below 1; use style.opacity for transparency";

function isSpace(c: string): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
}

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

function isIdentStart(c: string): boolean {
  return (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_";
}

function isIdentPart(c: string): boolean {
  return isIdentStart(c) || isDigit(c);
}

function clean(n: number): number {
  if (!Number.isFinite(n)) throw new CalcError("result is not a finite number", 1, 1, 0, 1, "D2T300");
  if (Object.is(n, -0)) return 0;
  const rounded = Math.round(n);
  if (Math.abs(n - rounded) < 1e-9) return rounded;
  const trimmed = Number(n.toPrecision(12));
  if (Object.is(trimmed, -0)) return 0;
  const again = Math.round(trimmed);
  if (Math.abs(trimmed - again) < 1e-9) return again;
  return trimmed;
}

export function formatNumber(n: number): string {
  if (Object.is(n, -0)) return "0";
  return String(clean(n));
}

function quoteD2(value: string): string {
  let out = '"';
  for (const ch of value) {
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else out += ch;
  }
  return `${out}"`;
}

export function formatCalcValue(value: CalcValue | undefined): string {
  if (value === undefined) return '""';
  if (typeof value === "number") return formatNumber(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") {
    if (value.length > MAX_CALC_CHARS) {
      throw new CalcError(`result exceeds ${MAX_CALC_CHARS} characters`, 1, 1, 0, 1, "D2T300");
    }
    return quoteD2(value);
  }
  if (value.type === "duration") return `${formatNumber(value.amount)}${value.unit}`;
  if (value.type === "rate") return `${formatNumber(value.amount)}/s`;
  if (value.type === "color") return quoteD2(value.hex);
  const article = value.type === "array" ? "an" : "a";
  throw new CalcError(`[[${value.path}]] is ${article} ${value.type}; compare a field or use it alone`, 1, 1, 0, 1, "D2T312");
}

export function tokenize(src: string): Token[] {
  if (src.length > MAX_CALC_CHARS) {
    throw problem(src, 0, "D2T012", `expression exceeds ${MAX_CALC_CHARS} characters`, src.length);
  }
  const tokens: Token[] = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i] ?? "";
    if (isSpace(c)) {
      i++;
      continue;
    }
    const pos = i;
    if (src.startsWith("${", i)) {
      i += 2;
      while (isSpace(src[i] ?? "")) i++;
      const nameStart = i;
      if (!isIdentStart(src[i] ?? "")) throw problem(src, pos, "D2T302", "empty variable name", 2);
      while (isIdentPart(src[i] ?? "") || src[i] === "-") i++;
      while (src[i] === ".") {
        const dot = i;
        i++;
        if (!isIdentStart(src[i] ?? "")) throw problem(src, dot, "D2T302", "invalid variable name", 1);
        while (isIdentPart(src[i] ?? "") || src[i] === "-") i++;
      }
      const name = src.slice(nameStart, i);
      if (name.split(".").some((seg) => seg.length === 0 || seg.startsWith("-") || seg.endsWith("-") || seg.includes("--"))) {
        throw problem(src, nameStart, "D2T302", "invalid variable name", name.length);
      }
      while (isSpace(src[i] ?? "")) i++;
      if (src[i] !== "}") throw problem(src, pos, "D2T302", "unterminated variable", i - pos);
      i++;
      tokens.push({ kind: "var", pos, end: i, text: name });
      continue;
    }
    if (c === '"' || c === "'") {
      i++;
      let value = "";
      let closed = false;
      while (i < n) {
        if (src[i] === "\\") {
          const nch = src[i + 1];
          if (!nch || nch === "\n" || nch === "\r") throw problem(src, pos, "D2T303", "unterminated string", i - pos);
          const map: Record<string, string> = { n: "\n", t: "\t", r: "\r" };
          value += map[nch] ?? nch;
          i += 2;
          continue;
        }
        if (c === "'" && src[i] === "'" && src[i + 1] === "'") {
          value += "'";
          i += 2;
          continue;
        }
        if (src[i] === c) {
          i++;
          closed = true;
          break;
        }
        if (src[i] === "\n") break;
        value += src[i];
        i++;
      }
      if (!closed) throw problem(src, pos, "D2T303", "unterminated string", i - pos);
      tokens.push({ kind: "string", pos, end: i, text: src.slice(pos, i), str: value });
      continue;
    }
    if (c === "#") {
      let j = i + 1;
      while (/[0-9a-fA-F]/.test(src[j] ?? "")) j++;
      const len = j - (i + 1);
      if (len !== 3 && len !== 4 && len !== 6 && len !== 8) {
        throw problem(src, pos, "D2T304", "invalid hex color", Math.max(1, j - pos));
      }
      tokens.push({ kind: "color", pos, end: j, text: src.slice(pos, j) });
      i = j;
      continue;
    }
    if (isDigit(c) || (c === "." && isDigit(src[i + 1] ?? ""))) {
      let j = i;
      if (src[j] === ".") j++;
      while (isDigit(src[j] ?? "")) j++;
      if (src[i] !== "." && src[j] === "." && isDigit(src[j + 1] ?? "")) {
        j++;
        while (isDigit(src[j] ?? "")) j++;
      }
      if (src[j] === "e" || src[j] === "E") {
        let k = j + 1;
        if (src[k] === "+" || src[k] === "-") k++;
        if (isDigit(src[k] ?? "")) {
          while (isDigit(src[k] ?? "")) k++;
          j = k;
        }
      }
      const num = Number(src.slice(i, j));
      if (src.startsWith("ms", j) && !isIdentPart(src[j + 2] ?? "")) {
        tokens.push({ kind: "duration", pos, end: j + 2, text: src.slice(pos, j + 2), num, unit: "ms" });
        i = j + 2;
        continue;
      }
      if (src[j] === "s" && !isIdentPart(src[j + 1] ?? "")) {
        tokens.push({ kind: "duration", pos, end: j + 1, text: src.slice(pos, j + 1), num, unit: "s" });
        i = j + 1;
        continue;
      }
      tokens.push({ kind: "number", pos, end: j, text: src.slice(pos, j), num });
      i = j;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (isIdentPart(src[j] ?? "")) j++;
      while (src[j] === "." && (isIdentStart(src[j + 1] ?? "") || isDigit(src[j + 1] ?? ""))) {
        j++;
        if (isDigit(src[j] ?? "")) while (isDigit(src[j] ?? "")) j++;
        else while (isIdentPart(src[j] ?? "")) j++;
      }
      const text = src.slice(i, j);
      if (!text.includes(".") && (text === "true" || text === "false")) {
        tokens.push({ kind: "boolean", pos, end: j, text, bool: text === "true" });
      } else tokens.push({ kind: "name", pos, end: j, text });
      i = j;
      continue;
    }
    const three = src.slice(i, i + 3);
    if (three === "===" || three === "!==") {
      tokens.push({ kind: "op", pos, end: i + 3, text: three });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "==" || two === "!=" || two === "<=" || two === ">=") {
      tokens.push({ kind: "op", pos, end: i + 2, text: two });
      i += 2;
      continue;
    }
    if ("+-*/%&|!?:(),<>".includes(c)) {
      tokens.push({ kind: "op", pos, end: i + 1, text: c });
      i++;
      continue;
    }
    throw problem(src, pos, "D2T305", `unexpected character ${JSON.stringify(c)}`);
  }
  return tokens;
}

function expandHex(body: string): { hex: string; alpha: number } {
  const pair = (a: string, b?: string) => (b === undefined ? a + a : a + b);
  let r: string;
  let g: string;
  let b: string;
  let alpha = 255;
  if (body.length === 3 || body.length === 4) {
    r = pair(body[0] ?? "0");
    g = pair(body[1] ?? "0");
    b = pair(body[2] ?? "0");
    if (body.length === 4) alpha = Number.parseInt(pair(body[3] ?? "0"), 16);
  } else {
    r = body.slice(0, 2);
    g = body.slice(2, 4);
    b = body.slice(4, 6);
    if (body.length === 8) alpha = Number.parseInt(body.slice(6, 8), 16);
  }
  return { hex: `#${r}${g}${b}`.toLowerCase(), alpha: alpha / 255 };
}

export function colorFromHex(text: string, pos = 0, src = text): CalcColor {
  const body = text.startsWith("#") ? text.slice(1) : text;
  const { hex, alpha } = expandHex(body);
  if (alpha < 1 - 1e-9) throw problem(src, pos, "D2T306", ALPHA_ERROR, text.length);
  return { type: "color", hex };
}

function namedColor(name: string, pos: number, src: string): CalcColor {
  if (name.toLowerCase() === "transparent") throw problem(src, pos, "D2T306", ALPHA_ERROR, name.length);
  const hex = NAMED[name.toLowerCase()];
  if (!hex) throw problem(src, pos, "D2T307", `unknown name "${name}"`, name.length);
  return { type: "color", hex };
}

class Parser {
  private readonly tokens: Token[];
  private i = 0;
  private depth = 0;
  private readonly src: string;

  constructor(src: string) {
    this.src = src;
    this.tokens = tokenize(src);
  }

  parse(): Ast {
    if (this.src.length > MAX_CALC_CHARS) {
      throw problem(this.src, 0, "D2T012", `expression exceeds ${MAX_CALC_CHARS} characters`, this.src.length);
    }
    if (this.tokens.length === 0) throw problem(this.src, 0, "D2T301", "empty calc expression");
    const ast = this.parseTernary();
    if (!this.done()) {
      const tok = this.peek();
      throw problem(this.src, tok.pos, "D2T308", `unexpected ${tok.text}`, tok.end - tok.pos);
    }
    return ast;
  }

  private done(): boolean {
    return this.i >= this.tokens.length;
  }

  private peek(): Token {
    return this.tokens[this.i] ?? { kind: "op", pos: this.src.length, end: this.src.length, text: "end" };
  }

  private at(text: string): boolean {
    const tok = this.tokens[this.i];
    return !!tok && tok.kind === "op" && tok.text === text;
  }

  private eat(text: string): boolean {
    if (!this.at(text)) return false;
    this.i++;
    return true;
  }

  private expect(text: string): void {
    const tok = this.peek();
    if (!this.eat(text)) throw problem(this.src, tok.pos, "D2T309", `expected '${text}'`, Math.max(1, tok.end - tok.pos));
  }

  private enter(pos: number): void {
    this.depth++;
    if (this.depth > MAX_CALC_DEPTH) {
      throw problem(this.src, pos, "D2T013", `expression nesting exceeds ${MAX_CALC_DEPTH}`);
    }
  }

  private leave(): void {
    this.depth--;
  }

  private parseTernary(): Ast {
    const test = this.parseOr();
    if (!this.eat("?")) return test;
    this.enter(test.pos);
    const then = this.parseTernary();
    this.expect(":");
    const other = this.parseTernary();
    this.leave();
    return { type: "ternary", test, then, else: other, pos: test.pos };
  }

  private parseOr(): Ast {
    let left = this.parseAnd();
    while (this.at("||") || this.at("|")) {
      const op = this.peek();
      this.i++;
      const right = this.parseAnd();
      left = { type: "binary", op: op.text, left, right, pos: op.pos };
    }
    return left;
  }

  private parseAnd(): Ast {
    let left = this.parseEq();
    while (this.at("&&") || this.at("&")) {
      const op = this.peek();
      this.i++;
      const right = this.parseEq();
      left = { type: "binary", op: op.text, left, right, pos: op.pos };
    }
    return left;
  }

  private parseEq(): Ast {
    let left = this.parseCmp();
    while (this.at("===") || this.at("!==") || this.at("==") || this.at("!=")) {
      const op = this.peek();
      this.i++;
      const right = this.parseCmp();
      left = { type: "binary", op: op.text, left, right, pos: op.pos };
    }
    return left;
  }

  private parseCmp(): Ast {
    let left = this.parseSum();
    while (this.at("<") || this.at(">") || this.at("<=") || this.at(">=")) {
      const op = this.peek();
      this.i++;
      const right = this.parseSum();
      left = { type: "binary", op: op.text, left, right, pos: op.pos };
    }
    return left;
  }

  private parseSum(): Ast {
    let left = this.parseProduct();
    while (this.at("+") || this.at("-")) {
      const op = this.peek();
      this.i++;
      const right = this.parseProduct();
      left = { type: "binary", op: op.text, left, right, pos: op.pos };
    }
    return left;
  }

  private parseProduct(): Ast {
    let left = this.parseUnary();
    while (this.at("*") || this.at("%") || (this.at("/") && !this.rateSuffix())) {
      const op = this.peek();
      this.i++;
      const right = this.parseUnary();
      left = { type: "binary", op: op.text, left, right, pos: op.pos };
    }
    return left;
  }

  private rateSuffix(): boolean {
    const slash = this.tokens[this.i];
    const unit = this.tokens[this.i + 1];
    return !!slash && slash.text === "/" && !!unit && unit.kind === "name" && unit.text === "s";
  }

  private parseUnary(): Ast {
    if (this.at("!") || this.at("+") || this.at("-")) {
      const op = this.peek();
      this.i++;
      const expr = this.parseUnary();
      return { type: "unary", op: op.text as "!" | "+" | "-", expr, pos: op.pos };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Ast {
    const expr = this.parsePrimary();
    if (this.rateSuffix()) {
      this.i += 2;
      return { type: "rate", expr, pos: expr.pos };
    }
    return expr;
  }

  private parsePrimary(): Ast {
    const tok = this.peek();
    if (tok.kind === "number") {
      this.i++;
      return { type: "number", value: tok.num ?? 0, pos: tok.pos };
    }
    if (tok.kind === "duration") {
      this.i++;
      return { type: "duration", amount: tok.num ?? 0, unit: tok.unit ?? "ms", pos: tok.pos };
    }
    if (tok.kind === "string") {
      this.i++;
      return { type: "string", value: tok.str ?? "", pos: tok.pos };
    }
    if (tok.kind === "boolean") {
      this.i++;
      return { type: "boolean", value: tok.bool === true, pos: tok.pos };
    }
    if (tok.kind === "color") {
      this.i++;
      return { ...colorFromHex(tok.text, tok.pos, this.src), pos: tok.pos };
    }
    if (tok.kind === "var") {
      this.i++;
      return { type: "var", name: tok.text, pos: tok.pos };
    }
    if (tok.kind === "name" && this.tokens[this.i + 1]?.kind === "op" && this.tokens[this.i + 1]?.text === "(") {
      return this.parseCall(tok);
    }
    if (tok.kind === "name") {
      this.i++;
      return { type: "name", name: tok.text, pos: tok.pos };
    }
    if (this.eat("(")) {
      this.enter(tok.pos);
      const inner = this.parseTernary();
      this.expect(")");
      this.leave();
      return inner;
    }
    throw problem(this.src, tok.pos, "D2T309", "expected an expression", Math.max(1, tok.end - tok.pos));
  }

  private parseCall(name: Token): Ast {
    this.i++;
    const open = this.peek();
    this.expect("(");
    this.enter(open.pos);
    const args: Ast[] = [];
    if (!this.at(")")) {
      args.push(this.parseTernary());
      while (this.eat(",")) args.push(this.parseTernary());
    }
    this.expect(")");
    this.leave();
    return { type: "call", name: name.text, args, pos: name.pos };
  }
}

export function parse(expr: string): Ast {
  return new Parser(expr).parse();
}

function isDuration(v: CalcValue): v is CalcDuration {
  return typeof v === "object" && v.type === "duration";
}

function isRate(v: CalcValue): v is CalcRate {
  return typeof v === "object" && v.type === "rate";
}

function isColor(v: CalcValue): v is CalcColor {
  return typeof v === "object" && v.type === "color";
}

function kindOf(v: CalcValue): string {
  if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") return typeof v;
  return v.type;
}

function isPlain(value: CalcValue): boolean {
  return typeof value === "number" || typeof value === "string" || typeof value === "boolean";
}

/** JavaScript ToNumber for a number, boolean, or string. Anything else is NaN. */
function jsToNumber(value: CalcValue): number {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") return Number(value);
  return Number.NaN;
}

export function isTruthy(value: CalcValue | undefined): boolean {
  if (value === undefined || value === false) return false;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  if (typeof value === "string") return value.length > 0;
  if (typeof value === "boolean") return value;
  if (value.type === "duration" || value.type === "rate") return value.amount !== 0;
  if (value.type === "array" || value.type === "map") return true;
  return true;
}

function toMs(value: CalcDuration): number {
  return value.unit === "s" ? value.amount * 1000 : value.amount;
}

/** `==`. Numbers and strings coerce the way JavaScript does. Durations compare in milliseconds. */
function valuesEqual(left: CalcValue | undefined, right: CalcValue | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (typeof left === "boolean") return valuesEqual(left ? 1 : 0, right);
  if (typeof right === "boolean") return valuesEqual(left, right ? 1 : 0);
  if (typeof left === "number" && typeof right === "number") return left === right;
  if (typeof left === "string" && typeof right === "string") {
    const leftColor = comparableColor(left);
    const rightColor = comparableColor(right);
    if (leftColor && rightColor) return leftColor.hex === rightColor.hex;
    return left === right;
  }
  if (typeof left === "number" && typeof right === "string") return left === jsToNumber(right);
  if (typeof left === "string" && typeof right === "number") return jsToNumber(left) === right;
  if (isDuration(left) && isDuration(right)) return toMs(left) === toMs(right);
  if (isRate(left) && isRate(right)) return left.amount === right.amount;
  if (isColor(left) && isColor(right)) return left.hex === right.hex;
  const leftColor = comparableColor(left);
  const rightColor = comparableColor(right);
  if (leftColor && rightColor) return leftColor.hex === rightColor.hex;
  return false;
}

/** A CSS color name or a `#hex` string, compared by canonical hex in `==` / `!=`. */
function comparableColor(value: CalcValue | undefined): CalcColor | null {
  if (value === undefined) return null;
  if (isColor(value)) return value;
  if (typeof value !== "string") return null;
  return colorFromText(value);
}

function colorFromText(text: string): CalcColor | null {
  const raw = text.trim();
  if (raw.toLowerCase() === "transparent") return null;
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(raw)) {
    try {
      return colorFromHex(raw);
    } catch {
      return null;
    }
  }
  if (!/^[A-Za-z]+$/.test(raw)) return null;
  const hex = NAMED[raw.toLowerCase()];
  return hex ? { type: "color", hex } : null;
}

/** `===`. Same kind and same value, with no coercion. `1s === 1000ms` is false. */
function valuesIdentical(left: CalcValue | undefined, right: CalcValue | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (typeof left !== typeof right) return false;
  if (typeof left === "number" && typeof right === "number") return left === right;
  if (typeof left === "string" && typeof right === "string") return left === right;
  if (typeof left === "boolean" && typeof right === "boolean") return left === right;
  if (isDuration(left) && isDuration(right)) return left.unit === right.unit && left.amount === right.amount;
  if (isRate(left) && isRate(right)) return left.amount === right.amount;
  if (isColor(left) && isColor(right)) return left.hex === right.hex;
  return false;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  return {
    r: Number.parseInt(hex.slice(1, 3), 16),
    g: Number.parseInt(hex.slice(3, 5), 16),
    b: Number.parseInt(hex.slice(5, 7), 16),
  };
}

function rgbToHex(r: number, g: number, b: number): string {
  const byte = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const R = r / 255;
  const G = g / 255;
  const B = b / 255;
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: l * 100 };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === R) h = (G - B) / d + (G < B ? 6 : 0);
  else if (max === G) h = (B - R) / d + 2;
  else h = (R - G) / d + 4;
  return { h: h * 60, s: s * 100, l: l * 100 };
}

function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const H = ((h % 360) + 360) % 360;
  const S = Math.max(0, Math.min(100, s)) / 100;
  const L = Math.max(0, Math.min(100, l)) / 100;
  const c = (1 - Math.abs(2 * L - 1)) * S;
  const hp = H / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const m = L - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) {
    r = c;
    g = x;
  } else if (hp < 2) {
    r = x;
    g = c;
  } else if (hp < 3) {
    g = c;
    b = x;
  } else if (hp < 4) {
    g = x;
    b = c;
  } else if (hp < 5) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

function linearize(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

export function contrastRatio(bg: string, fg: string): number {
  const lighter = Math.max(relativeLuminance(bg), relativeLuminance(fg));
  const darker = Math.min(relativeLuminance(bg), relativeLuminance(fg));
  return (lighter + 0.05) / (darker + 0.05);
}

function nearestContrast(bg: string, fg: string, threshold: number): string {
  if (contrastRatio(bg, fg) + 1e-9 >= threshold) return fg;
  const { h, s, l } = rgbToHsl(hexToRgb(fg).r, hexToRgb(fg).g, hexToRgb(fg).b);
  let best: { hex: string; dist: number; ratio: number; L: number } | null = null;
  for (let L = 0; L <= 100; L++) {
    const rgb = hslToRgb(h, s, L);
    const hex = rgbToHex(rgb.r, rgb.g, rgb.b);
    const ratio = contrastRatio(bg, hex);
    if (ratio + 1e-9 < threshold) continue;
    const dist = Math.abs(L - l);
    if (
      !best ||
      dist < best.dist - 1e-9 ||
      (Math.abs(dist - best.dist) <= 1e-9 && (ratio > best.ratio + 1e-9 || (Math.abs(ratio - best.ratio) <= 1e-9 && L < best.L)))
    ) {
      best = { hex, dist, ratio, L };
    }
  }
  if (best) return best.hex;
  const black = contrastRatio(bg, "#000000");
  const white = contrastRatio(bg, "#ffffff");
  return white > black ? "#ffffff" : "#000000";
}

function asColor(value: CalcValue, src: string, pos: number): string {
  if (isColor(value)) return value.hex;
  if (typeof value === "string") {
    const text = value.trim();
    if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(text)) {
      return colorFromHex(text, pos, src).hex;
    }
    if (text.toLowerCase() === "transparent") throw problem(src, pos, "D2T306", ALPHA_ERROR, text.length);
    const named = NAMED[text.toLowerCase()];
    if (named) return named;
  }
  throw problem(src, pos, "D2T309", "expected a color");
}

function asNumber(value: CalcValue, src: string, pos: number, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw problem(src, pos, "D2T310", `${what} must be a number`);
  return value;
}

function evalAst(ast: Ast, scope: CalcScope, src: string, names: CalcNames = "color"): CalcValue | undefined {
  switch (ast.type) {
    case "number":
      return ast.value;
    case "duration":
      return { type: "duration", amount: clean(ast.amount), unit: ast.unit };
    case "string":
      return ast.value;
    case "boolean":
      return ast.value;
    case "color":
      return { type: "color", hex: ast.hex };
    case "name":
      if (names === "scope") return scope.get(ast.name);
      return namedColor(ast.name, ast.pos, src);
    case "var":
      return scope.get(ast.name);
    case "unary":
      return evalUnary(ast, scope, src, names);
    case "binary":
      return evalBinary(ast, scope, src, names);
    case "ternary":
      return isTruthy(evalAst(ast.test, scope, src, names))
        ? evalAst(ast.then, scope, src, names)
        : evalAst(ast.else, scope, src, names);
    case "call":
      return evalCall(ast, scope, src, names);
    case "rate": {
      const inner = evalAst(ast.expr, scope, src, names);
      if (inner === undefined) return undefined;
      if (typeof inner !== "number") throw problem(src, ast.pos, "D2T311", "a rate (/s) needs a number");
      return { type: "rate", amount: clean(inner) };
    }
    default:
      return undefined;
  }
}

function isAggregate(value: CalcValue | undefined): value is CalcAggregate {
  return !!value && typeof value === "object" && (value.type === "array" || value.type === "map");
}

function rejectAggregate(value: CalcValue | undefined, src: string, pos: number): void {
  if (!isAggregate(value)) return;
  const article = value.type === "array" ? "an" : "a";
  throw problem(src, pos, "D2T312", `[[${value.path}]] is ${article} ${value.type}; compare a field or use it alone`);
}

function evalUnary(ast: Extract<Ast, { type: "unary" }>, scope: CalcScope, src: string, names: CalcNames = "color"): CalcValue | undefined {
  const value = evalAst(ast.expr, scope, src, names);
  if (ast.op === "!") return !isTruthy(value);
  if (value === undefined) return undefined;
  rejectAggregate(value, src, ast.pos);
  if (ast.op === "+") {
    if (typeof value === "number") return clean(value);
    if (isDuration(value) || isRate(value)) return value;
    throw problem(src, ast.pos, "D2T313", "unary plus expects a number, duration, or rate");
  }
  if (typeof value === "number") return clean(-value);
  if (isDuration(value)) return { type: "duration", amount: clean(-value.amount), unit: value.unit };
  if (isRate(value)) return { type: "rate", amount: clean(-value.amount) };
  throw problem(src, ast.pos, "D2T313", "unary minus expects a number, duration, or rate");
}

function evalBinary(ast: Extract<Ast, { type: "binary" }>, scope: CalcScope, src: string, names: CalcNames = "color"): CalcValue | undefined {
  if (ast.op === "|" || ast.op === "||" || ast.op === "&" || ast.op === "&&") {
    const left = evalAst(ast.left, scope, src, names);
    const or = ast.op === "|" || ast.op === "||";
    if (or ? isTruthy(left) : !isTruthy(left)) return left;
    return evalAst(ast.right, scope, src, names);
  }
  const left = evalAst(ast.left, scope, src, names);
  const right = evalAst(ast.right, scope, src, names);
  rejectAggregate(left, src, ast.left.pos);
  rejectAggregate(right, src, ast.right.pos);
  if (ast.op === "===") return valuesIdentical(left, right);
  if (ast.op === "!==") return !valuesIdentical(left, right);
  if (ast.op === "==") return valuesEqual(left, right);
  if (ast.op === "!=") return !valuesEqual(left, right);
  if (left === undefined || right === undefined) return undefined;
  if (ast.op === "<" || ast.op === ">" || ast.op === "<=" || ast.op === ">=") return compare(ast, left, right, src);
  return arith(ast, left, right, src);
}

function rel(op: string, delta: number): boolean {
  if (op === "<") return delta < 0;
  if (op === ">") return delta > 0;
  if (op === "<=") return delta <= 0;
  return delta >= 0;
}

function compare(ast: Extract<Ast, { type: "binary" }>, left: CalcValue, right: CalcValue, src: string): boolean {
  if (isDuration(left) && isDuration(right)) return rel(ast.op, toMs(left) - toMs(right));
  if (isRate(left) && isRate(right)) return rel(ast.op, left.amount - right.amount);
  if (isDuration(left) || isDuration(right) || isRate(left) || isRate(right) || isColor(left) || isColor(right)) {
    throw problem(src, ast.pos, "D2T314", `cannot compare ${kindOf(left)} and ${kindOf(right)}`);
  }
  if (typeof left === "string" && typeof right === "string") {
    const delta = left < right ? -1 : left > right ? 1 : 0;
    return rel(ast.op, delta);
  }
  const l = jsToNumber(left);
  const r = jsToNumber(right);
  if (Number.isNaN(l) || Number.isNaN(r)) return false;
  return rel(ast.op, l - r);
}

function mix(left: CalcValue, right: CalcValue, src: string, pos: number): void {
  const l = kindOf(left);
  const r = kindOf(right);
  if ((l === "rate" && r === "duration") || (l === "duration" && r === "rate")) {
    throw problem(src, pos, "D2T315", "cannot mix rate and duration");
  }
}

function arith(ast: Extract<Ast, { type: "binary" }>, left: CalcValue, right: CalcValue, src: string): CalcValue {
  mix(left, right, src, ast.pos);
  const op = ast.op;
  if (isPlain(left) && isPlain(right)) {
    const l = jsToNumber(left);
    const r = jsToNumber(right);
    if (!Number.isFinite(l) || !Number.isFinite(r)) {
      throw problem(src, ast.pos, "D2T316", `cannot ${op === "+" ? "add" : "use"} ${kindOf(left)} and ${kindOf(right)}`);
    }
    if (op === "+") return clean(l + r);
    if (op === "-") return clean(l - r);
    if (op === "*") return clean(l * r);
    if (op === "%") {
      if (r === 0) throw problem(src, ast.pos, "D2T317", "modulo by zero");
      return clean(l % r);
    }
    if (r === 0) throw problem(src, ast.pos, "D2T317", "division by zero");
    return clean(l / r);
  }
  if (isDuration(left) && isDuration(right) && (op === "+" || op === "-")) {
    const sign = op === "+" ? 1 : -1;
    const converted = right.unit === left.unit ? right.amount : left.unit === "s" ? right.amount / 1000 : right.amount * 1000;
    return { type: "duration", amount: clean(left.amount + sign * converted), unit: left.unit };
  }
  if (isDuration(left) && isDuration(right) && op === "/") {
    const denom = toMs(right);
    if (denom === 0) throw problem(src, ast.pos, "D2T317", "division by zero");
    return clean(toMs(left) / denom);
  }
  if (isDuration(left) && typeof right === "number" && (op === "*" || op === "/")) {
    if (op === "/" && right === 0) throw problem(src, ast.pos, "D2T317", "division by zero");
    return { type: "duration", amount: clean(op === "*" ? left.amount * right : left.amount / right), unit: left.unit };
  }
  if (typeof left === "number" && isDuration(right) && op === "*") {
    return { type: "duration", amount: clean(left * right.amount), unit: right.unit };
  }
  if (isRate(left) && isRate(right) && (op === "+" || op === "-")) {
    return { type: "rate", amount: clean(op === "+" ? left.amount + right.amount : left.amount - right.amount) };
  }
  if (isRate(left) && isRate(right) && op === "/") {
    if (right.amount === 0) throw problem(src, ast.pos, "D2T317", "division by zero");
    return clean(left.amount / right.amount);
  }
  if (isRate(left) && typeof right === "number" && (op === "*" || op === "/")) {
    if (op === "/" && right === 0) throw problem(src, ast.pos, "D2T317", "division by zero");
    return { type: "rate", amount: clean(op === "*" ? left.amount * right : left.amount / right) };
  }
  if (typeof left === "number" && isRate(right) && op === "*") {
    return { type: "rate", amount: clean(left * right.amount) };
  }
  if ((kindOf(left) === "number" && kindOf(right) === "duration") || (kindOf(left) === "duration" && kindOf(right) === "number")) {
    throw problem(src, ast.pos, "D2T318", "cannot mix a number and a duration");
  }
  if ((kindOf(left) === "number" && kindOf(right) === "rate") || (kindOf(left) === "rate" && kindOf(right) === "number")) {
    throw problem(src, ast.pos, "D2T318", "cannot mix a number and a rate");
  }
  throw problem(src, ast.pos, "D2T316", `cannot ${op === "+" ? "add" : "use"} ${kindOf(left)} and ${kindOf(right)}`);
}

function needArgs(ast: Extract<Ast, { type: "call" }>, src: string, count: number, orMore = false): void {
  if (orMore ? ast.args.length < count : ast.args.length !== count) {
    throw problem(src, ast.pos, "D2T323", `${ast.name}() expects ${count} argument${count === 1 ? "" : "s"}`, ast.name.length);
  }
}

function evalCall(ast: Extract<Ast, { type: "call" }>, scope: CalcScope, src: string, names: CalcNames = "color"): CalcValue | undefined {
  const name = ast.name;
  if (name === "round" || name === "floor" || name === "ceil") return evalRoundFn(ast, scope, src, names);
  if (name === "rgb" || name === "rgba" || name === "hsl" || name === "lighten" || name === "darken" || name === "contrast") {
    return evalColorFn(ast, scope, src, names);
  }
  throw problem(src, ast.pos, "D2T322", `unknown function "${name}"`, name.length);
}

/**
 * `round` snaps half away from zero (`round(-1.5)` is `-2`). JS `Math.round` is
 * half toward +∞, so negatives are handled here and not passed to it.
 * `floor` and `ceil` use the same step. Durations and rates are rejected.
 */
function evalRoundFn(ast: Extract<Ast, { type: "call" }>, scope: CalcScope, src: string, names: CalcNames = "color"): CalcValue | undefined {
  const name = ast.name;
  if (ast.args.length < 1 || ast.args.length > 2) {
    throw problem(src, ast.pos, "D2T323", `${name}() expects 1 or 2 arguments`, name.length);
  }
  const raw = evalAst(ast.args[0] as Ast, scope, src, names);
  if (raw === undefined) return undefined;
  const value = asPlainNumber(raw, src, ast.args[0]?.pos ?? ast.pos, `${name}()`);
  let step = 1;
  if (ast.args.length === 2) {
    const rawStep = evalAst(ast.args[1] as Ast, scope, src, names);
    if (rawStep === undefined) return undefined;
    const at = ast.args[1]?.pos ?? ast.pos;
    step = asPlainNumber(rawStep, src, at, `${name}() step`);
    if (!Number.isFinite(step) || step <= 0) {
      throw problem(src, at, "D2T324", `${name}() step must be a finite number greater than 0`);
    }
  }
  const quotient = value / step;
  const snapped =
    name === "floor" ? Math.floor(quotient) : name === "ceil" ? Math.ceil(quotient) : roundHalfAway(quotient);
  return clean(snapped * step);
}

function roundHalfAway(quotient: number): number {
  const negative = quotient < 0 || Object.is(quotient, -0);
  const magnitude = Math.floor(Math.abs(quotient) + 0.5);
  return negative ? -magnitude : magnitude;
}

function asPlainNumber(value: CalcValue, src: string, pos: number, what: string): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const kind = typeof value === "number" ? "non-finite number" : kindOf(value);
  throw problem(src, pos, "D2T325", `${what} expects a number, not a ${kind}`);
}

function evalColorFn(ast: Extract<Ast, { type: "call" }>, scope: CalcScope, src: string, names: CalcNames = "color"): CalcValue | undefined {
  if (ast.name === "rgb") {
    needArgs(ast, src, 3);
    const args = ast.args.map((arg) => evalAst(arg, scope, src, names));
    if (args.some((value) => value === undefined)) return undefined;
    const [r, g, b] = args.map((value, index) => asNumber(value as CalcValue, src, ast.args[index]?.pos ?? ast.pos, "rgb() channel"));
    return { type: "color", hex: rgbToHex(r ?? 0, g ?? 0, b ?? 0) };
  }
  if (ast.name === "rgba") {
    needArgs(ast, src, 4);
    const args = ast.args.map((arg) => evalAst(arg, scope, src, names));
    if (args.some((value) => value === undefined)) return undefined;
    const nums = args.map((value, index) => asNumber(value as CalcValue, src, ast.args[index]?.pos ?? ast.pos, "rgba() channel"));
    const alpha = nums[3] ?? 0;
    if (alpha > 1 + 1e-9 || alpha < -1e-9) throw problem(src, ast.args[3]?.pos ?? ast.pos, "D2T306", "rgba alpha must be between 0 and 1");
    if (alpha < 1 - 1e-9) throw problem(src, ast.args[3]?.pos ?? ast.pos, "D2T306", "rgba alpha is below 1; use style.opacity for transparency");
    return { type: "color", hex: rgbToHex(nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0) };
  }
  if (ast.name === "hsl") {
    needArgs(ast, src, 3);
    const args = ast.args.map((arg) => evalAst(arg, scope, src, names));
    if (args.some((value) => value === undefined)) return undefined;
    const [h, s, l] = args.map((value, index) => asNumber(value as CalcValue, src, ast.args[index]?.pos ?? ast.pos, "hsl() channel"));
    const rgb = hslToRgb(h ?? 0, s ?? 0, l ?? 0);
    return { type: "color", hex: rgbToHex(rgb.r, rgb.g, rgb.b) };
  }
  if (ast.name === "lighten" || ast.name === "darken") {
    needArgs(ast, src, 2);
    const color = evalAst(ast.args[0] as Ast, scope, src, names);
    const pct = evalAst(ast.args[1] as Ast, scope, src, names);
    if (color === undefined || pct === undefined) return undefined;
    const amount = asNumber(pct, src, ast.args[1]?.pos ?? ast.pos, `${ast.name}() percent`);
    const hex = asColor(color, src, ast.args[0]?.pos ?? ast.pos);
    if (amount === 0) return { type: "color", hex };
    const hsl = rgbToHsl(hexToRgb(hex).r, hexToRgb(hex).g, hexToRgb(hex).b);
    const next = Math.max(0, Math.min(100, hsl.l + (ast.name === "lighten" ? amount : -amount)));
    const rgb = hslToRgb(hsl.h, hsl.s, next);
    return { type: "color", hex: rgbToHex(rgb.r, rgb.g, rgb.b) };
  }
  if (ast.args.length < 2 || ast.args.length > 3) {
    throw problem(src, ast.pos, "D2T323", "contrast() expects 2 or 3 arguments", ast.name.length);
  }
  const bg = evalAst(ast.args[0] as Ast, scope, src, names);
  const fg = evalAst(ast.args[1] as Ast, scope, src, names);
  if (bg === undefined || fg === undefined) return undefined;
  const large = ast.args.length === 3 ? isTruthy(evalAst(ast.args[2] as Ast, scope, src, names)) : false;
  const bgHex = asColor(bg, src, ast.args[0]?.pos ?? ast.pos);
  const fgHex = asColor(fg, src, ast.args[1]?.pos ?? ast.pos);
  return { type: "color", hex: nearestContrast(bgHex, fgHex, large ? 3 : 4.5) };
}

const NUMBER = /^-?(?:\d+\.\d+|\d+\.|\.\d+|\d+)(?:[eE][+-]?\d+)?$/;
const DURATION = /^(-?(?:\d+\.\d+|\d+\.|\.\d+|\d+))(ms|s)$/;
const RATE = /^(-?(?:\d+\.\d+|\d+\.|\.\d+|\d+))\/s$/;

function unquote(raw: string): string {
  const q = raw[0];
  let inner = raw;
  if ((q === '"' || q === "'") && raw.endsWith(q) && raw.length >= 2) inner = raw.slice(1, -1);
  if (q === "'") return inner.replaceAll("''", "'");
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const n = inner[i + 1] ?? "";
      const map: Record<string, string> = { n: "\n", t: "\t", r: "\r" };
      out += map[n] ?? n;
      i++;
      continue;
    }
    out += inner[i];
  }
  return out;
}

/** A D2 scalar used as a calc variable. Quoted hex is a color; other quotes stay strings. */
export function parseLiteral(raw: string): CalcValue | undefined {
  const text = raw.trim();
  if (!text) return "";
  if (text === "true") return true;
  if (text === "false") return false;
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    const inner = unquote(text);
    if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(inner)) return colorFromHex(inner);
    return inner;
  }
  const duration = DURATION.exec(text);
  if (duration) return { type: "duration", amount: clean(Number(duration[1])), unit: duration[2] === "s" ? "s" : "ms" };
  const rate = RATE.exec(text);
  if (rate) return { type: "rate", amount: clean(Number(rate[1])) };
  if (NUMBER.test(text)) return clean(Number(text));
  if (text.toLowerCase() === "transparent") throw new CalcError(ALPHA_ERROR, 1, 1, 0, 1, "D2T306");
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(text)) return colorFromHex(text);
  return text;
}

/**
 * Evaluates one calc expression. A missing variable is `undefined` (empty and falsy).
 * `names: "scope"` looks up a bare name instead of reading it as a CSS color.
 */
export function evaluate(expr: string, scope: CalcScope, names: CalcNames = "color"): CalcValue | undefined {
  return evalAst(parse(expr), scope, expr, names);
}
