import { blockStringEnd } from "./block-closer.ts";
import type { BoardModel } from "./d2-board.ts";
import { canonicalShape, normalizeProp } from "./d2-board.ts";
import type { Host } from "./host.ts";
import type { ReadFile } from "./imports.ts";
import { readVarEntries, type SheetDefault } from "./sheet-vars.ts";

/** Where a stylesheet rule was collected. */
export type RuleOrigin = "import" | "sibling" | "file";

export interface StyleDeclaration {
  property: string;
  value: string;
  /** Line of the value in the sheet, when the rule came from a file. */
  line?: number;
  column?: number;
}

export type { SheetDefault };

export interface Compound {
  universal: boolean;
  shape?: string;
  path?: string;
  classes: string[];
  /** The simple selector written last in this compound. */
  right: "any" | "shape" | "path" | "class";
}

export interface NodeSelector {
  compounds: Compound[];
  combinators: ("descendant" | "child")[];
}

export interface EdgeSelector {
  src: NodeSelector;
  dir: "->" | "<-" | "<->" | "--";
  dst: NodeSelector;
  index: number | "*";
}

export interface BucketKey {
  kind: "shape" | "class" | "path" | "any";
  value: string;
}

/** One selector. A comma list becomes several of these. */
export interface ParsedSelector {
  kind: "node" | "edge";
  node?: NodeSelector;
  edge?: EdgeSelector;
  /** Rightmost simple selector, used to bucket the rule. */
  bucket: BucketKey;
}

export interface StyleRule {
  /** Selector text, as written. */
  selector: string;
  declarations: StyleDeclaration[];
  origin: RuleOrigin;
  /** Absolute path of the `.d2css` file, when the rule came from one. */
  file?: string;
  line?: number;
  column?: number;
  /** Set when the selector is invalid or the rule writes shape or class. */
  error?: string;
  parsed?: ParsedSelector;
}

/** What the style pass knows about the diagram it is styling. */
export interface StylePassInput {
  /** Input path. `.d2t` and plain `.d2` both name a sibling `.d2css`. */
  filename?: string;
  /** Original source, for a root `stylesheet` block and `$selector` lines. */
  source?: string;
  /** Imported `.d2t` paths. Their sibling `.d2css` files come first. */
  imports?: readonly string[];
  /** Do not look beside `filename` for a sibling `.d2css`. */
  skipSiblingD2css?: boolean;
  /** Reads a stylesheet. Absent, nothing on disk is opened. Ignored when `host` is set. */
  readFile?: ReadFile;
  /** File access and import roots. When set, stylesheet paths are resolved through it. */
  host?: Host;
}

/**
 * Same-name stylesheet. `index.d2` and `index.d2t` both name `index.d2css`
 * in the same directory. A plain `.d2` input uses the same rule.
 */
export function siblingD2css(file: string): string {
  if (file.endsWith(".d2t")) return `${file.slice(0, -4)}.d2css`;
  if (file.endsWith(".d2")) return `${file.slice(0, -3)}.d2css`;
  return `${file}.d2css`;
}

/**
 * Stylesheet files in collection order: each import's `.d2css`, then this
 * diagram's sibling `.d2css`. `skipSiblingD2css` drops only the sibling.
 * Rules written in the file are not paths.
 */
export function stylesheetPaths(input: StylePassInput): string[] {
  const paths: string[] = [];
  for (const file of input.imports ?? []) paths.push(siblingD2css(file));
  if (input.filename && !input.skipSiblingD2css) paths.push(siblingD2css(input.filename));
  return paths;
}

/**
 * Rules for one diagram: imported `.d2css` files, the sibling `.d2css`,
 * then rules written in a `.d2t` file. A plain `.d2` file contributes none
 * of its own text. Missing stylesheets are skipped.
 */
export function collectRules(_board: BoardModel, input: StylePassInput = {}): StyleRule[] {
  const paths = stylesheetPaths(input);
  const importCount = input.imports?.length ?? 0;
  return [...rulesFromFiles(paths, importCount, input.readFile), ...rulesFromSource(input.source, input.filename)];
}

/**
 * Parse one selector or a comma-separated list.
 * `#app.api` is the shape at that path. `.class` is a class. A bare word is a shape.
 * `sql_table` and `sql-table` match the same shape.
 */
export function parseSelector(input: string): { ok: true; selectors: ParsedSelector[] } | { ok: false; error: string } {
  const text = input.trim();
  if (!text) return { ok: false, error: "empty selector" };
  const selectors: ParsedSelector[] = [];
  let i = 0;
  while (i < text.length) {
    i = skipWs(text, i);
    if (i >= text.length) break;
    const one = parseOne(text, i);
    if ("error" in one) return { ok: false, error: one.error };
    selectors.push(one.selector);
    i = skipWs(text, one.end);
    if (i < text.length && text[i] === ",") {
      i++;
      continue;
    }
    if (i < text.length) return { ok: false, error: `unexpected "${text.slice(i, i + 12)}" in selector "${text}"` };
  }
  if (!selectors.length) return { ok: false, error: "empty selector" };
  return { ok: true, selectors };
}

function rulesFromFiles(paths: readonly string[], importCount: number, readFile: ReadFile | undefined): StyleRule[] {
  return readStylesheets(
    paths.map((file, index) => ({ file, origin: index < importCount ? "import" : "sibling", optional: true })),
    readFile,
  ).rules;
}

export interface StylesheetRead {
  rules: StyleRule[];
  /** Default vars from `vars` blocks, in file order. A later sheet overrides an earlier name. */
  defaults: SheetDefault[];
  /** Warnings for files that could not be read. The text does not include the `stylesheet:` prefix. */
  warnings: { file: string; message: string }[];
  /** Paths safe to watch. A file outside the project root is omitted. */
  watch: string[];
}

/**
 * Read stylesheet files in order. An explicit import that cannot be read is a
 * warning. A sibling sheet that is simply missing is skipped. A sibling that
 * exists but is refused (symlink, or outside the project) warns too.
 * A file outside the project is not returned in `watch`.
 * A `.d2css` file larger than 1000000 bytes is not applied.
 * A `.d2css` file that imports another file is an error rule.
 * The same path twice is the caller's concern.
 */
export function readStylesheets(
  files: readonly { file: string; origin: RuleOrigin; optional?: boolean }[],
  readFile: ReadFile | undefined,
): StylesheetRead {
  const warnings: StylesheetRead["warnings"] = [];
  const watch: string[] = [];
  const defaults: SheetDefault[] = [];
  if (!readFile) return { rules: [], defaults, warnings, watch };
  const rules: StyleRule[] = [];
  for (const item of files) {
    const got = readFile(item.file);
    if (!got.ok) {
      // Only a sibling that is not on disk stays quiet. A refusal still warns.
      if (!(item.optional && got.reason === "missing")) {
        const why =
          got.reason === "missing"
            ? "no such file"
            : got.reason === "symlink"
              ? "symbolic links are not read"
              : got.reason === "outside"
                ? "the file is outside the project folder"
                : got.reason === "unavailable"
                  ? "this host cannot read files"
                  : got.reason === "oversize"
                    ? "file exceeds 1000000 bytes"
                    : "not a file";
        warnings.push({ file: item.file, message: `${why}: ${item.file}` });
      }
      if (got.reason !== "outside" && got.reason !== "unavailable") watch.push(item.file);
      continue;
    }
    watch.push(item.file);
    if (got.text.length > 1_000_000) {
      rules.push(rule("", [], item.origin, item.file, { line: 1, column: 1 }, "file exceeds 1000000 bytes"));
      continue;
    }
    if (d2cssImports(got.text)) {
      rules.push(rule("", [], item.origin, item.file, { line: 1, column: 1 }, "a .d2css file cannot import other files"));
      continue;
    }
    const parsed = parseD2css(got.text, item.origin, item.file);
    rules.push(...parsed.rules);
    defaults.push(...parsed.defaults);
  }
  return { rules, defaults, warnings, watch };
}

/** True when a `.d2css` file tries to pull in another file. */
export function d2cssImports(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    i = skipCss(text, i);
    if (i >= text.length) break;
    if (text.startsWith("@import", i) && !/[A-Za-z0-9_]/.test(text[i + 7] ?? "")) return true;
    const sel = readSelector(text, i);
    if (/^stylesheet\s*:/i.test(sel.text) && /@/.test(sel.text)) return true;
    i = sel.end;
    if (text[i] === "{") {
      const block = readBrace(text, i);
      i = block.end;
    } else break;
  }
  return false;
}

/** Rules written in a board: a `stylesheet` block (`selector` empty) or a `$selector` block. */
export function rulesFromInline(
  items: readonly { selector: string; body: string; line: number; column: number }[],
  file: string | undefined,
): StyleRule[] {
  const rules: StyleRule[] = [];
  for (const item of items) {
    const at = { line: item.line, column: item.column };
    if (!item.selector) {
      const parsed = parseStylesheetBlock(item.body, 0, item.body, file);
      for (const one of parsed) {
        one.line = (one.line ?? 1) + item.line - 1;
        one.column = one.column ?? item.column;
      }
      rules.push(...parsed);
      continue;
    }
    rules.push(...rulesForBody(item.body, dollarSelector(item.selector), "file", file, at));
  }
  return rules;
}

function rulesFromSource(source: string | undefined, filename: string | undefined): StyleRule[] {
  if (!source) return [];
  if (filename && !filename.endsWith(".d2t")) return [];
  return extractD2tRules(source, filename);
}

/** Keep a broken selector out of a diagnostic. A missing `{` must not echo the whole file. */
function clipSelector(text: string): string {
  const flat = text.replace(/[\r\n\t]+/g, " ").trim();
  return flat.length <= 80 ? flat : `${flat.slice(0, 80)}...`;
}

function parseD2css(text: string, origin: RuleOrigin, file: string): { rules: StyleRule[]; defaults: SheetDefault[] } {
  const rules: StyleRule[] = [];
  const defaults: SheetDefault[] = [];
  let i = 0;
  while (i < text.length) {
    const lap = i;
    i = skipCss(text, i);
    if (i >= text.length) break;
    const at = position(text, i);
    const sel = readSelector(text, i);
    i = skipCss(text, sel.end);
    if (text[i] !== "{") {
      const shown = clipSelector(sel.text || text.slice(i, i + 12));
      rules.push(rule(shown, [], origin, file, at, `expected "{" after selector "${shown}"`));
      break;
    }
    const block = readBrace(text, i);
    const bodyLine = position(text, Math.min(text.length, i + 1)).line;
    i = stepped(text, lap, block.end);
    if (/^vars\s*:?\s*$/.test(sel.text)) {
      defaults.push(...readVarEntries(block.body, file, bodyLine));
      continue;
    }
    rules.push(...rulesForBody(block.body, sel.text, origin, file, at, true, bodyLine));
  }
  return { rules, defaults };
}

function extractD2tRules(source: string, filename: string | undefined): StyleRule[] {
  const rules: StyleRule[] = [];
  let i = 0;
  while (i < source.length) {
    const lap = i;
    i = skipD2(source, i);
    if (i >= source.length) break;
    const at = position(source, i);
    // `}` is not a key. skipD2Statement stops on it without consuming, which used to spin.
    if (source[i] === "}") {
      rules.push(rule("}", [], "file", filename, at, `unexpected "}"`));
      i++;
      continue;
    }
    const key = readD2Key(source, i, true);
    if (!key) {
      i = stepped(source, i, skipD2Statement(source, i));
      continue;
    }
    const keyEnd = key.end;
    i = skipH(source, key.end);
    let value: string | null = null;
    if (source[i] === ":") {
      i++;
      i = skipH(source, i);
      if (source[i] && source[i] !== "{" && source[i] !== "\n" && source[i] !== "#" && source[i] !== ";") {
        const scalar = readD2Scalar(source, i);
        value = scalar.text;
        i = scalar.end;
      }
    }
    i = skipH(source, i);
    if (source[i] === "\n") {
      const look = skipH(source, i + 1);
      if (source[look] === "{") i = look;
    }
    let block: string | null = null;
    if (source[i] === "{") {
      const body = readBrace(source, i);
      block = body.body;
      i = body.end;
    }
    i = skipD2Line(source, i);
    if (i <= keyEnd) i = stepped(source, keyEnd, i);
    const name = key.text;
    if (name === "stylesheet" && block != null) {
      const start = source.indexOf(block, keyEnd);
      rules.push(...parseStylesheetBlock(source, start < 0 ? keyEnd : start, block, filename));
      continue;
    }
    if (name.startsWith("$") && block != null && value == null) {
      rules.push(...rulesForBody(block, dollarSelector(name), "file", filename, at));
    }
    if (i === lap) i = Math.min(source.length, lap + 1);
  }
  return rules;
}

function parseStylesheetBlock(source: string, start: number, block: string, file: string | undefined): StyleRule[] {
  const rules: StyleRule[] = [];
  let i = 0;
  while (i < block.length) {
    const lap = i;
    i = skipD2(block, i);
    if (i >= block.length) break;
    const at = position(source, start + i);
    const key = readD2Key(block, i);
    if (!key) {
      i = stepped(block, i, skipD2Statement(block, i));
      continue;
    }
    i = skipH(block, key.end);
    if (block[i] === ":") {
      i++;
      i = skipH(block, i);
    }
    if (block[i] === "\n") {
      const look = skipH(block, i + 1);
      if (block[look] === "{") i = look;
    }
    if (block[i] !== "{") {
      i = stepped(block, i, skipD2Statement(block, i));
      continue;
    }
    const body = readBrace(block, i);
    i = body.end;
    rules.push(...rulesForBody(body.body, key.text, "file", file, at));
    if (i === lap) i = Math.min(block.length, lap + 1);
  }
  return rules;
}

function compileRule(
  selector: string,
  decls: StyleDeclaration[],
  origin: RuleOrigin,
  file: string | undefined,
  at: { line: number; column: number },
): StyleRule[] {
  const text = selector.trim();
  const parsed = parseSelector(text);
  if (!parsed.ok) return [rule(text, [], origin, file, at, parsed.error)];
  const banned = decls.find((decl) => forbidden(normalizeProp(decl.property)));
  const error = banned
    ? `rule "${text}" cannot set "${normalizeProp(banned.property)}"; selectors match shape and class, so a rule cannot write them`
    : undefined;
  return parsed.selectors.map((item) => ({
    selector: text,
    declarations: error ? [] : decls,
    origin,
    file,
    line: at.line,
    column: at.column,
    error,
    parsed: item,
  }));
}

function rule(
  selector: string,
  declarations: StyleDeclaration[],
  origin: RuleOrigin,
  file: string | undefined,
  at: { line: number; column: number },
  error: string,
): StyleRule {
  return { selector, declarations, origin, file, line: at.line, column: at.column, error };
}

function forbidden(prop: string): boolean {
  return prop === "shape" || prop === "class" || prop === "classes" || prop.startsWith("shape.") || prop.startsWith("class.");
}

function dollarSelector(raw: string): string {
  const body = raw.startsWith("$") ? raw.slice(1).trim() : raw.trim();
  return unquote(body).trim();
}

/** Nested `key: { }` blocks. Deeper than this is an error instead of a stack overflow. */
export const MAX_DECL_DEPTH = 64;

function rulesForBody(
  body: string,
  selector: string,
  origin: RuleOrigin,
  file: string | undefined,
  at: { line: number; column: number },
  splitCommas = false,
  startLine = at.line,
): StyleRule[] {
  const flat = flattenDecls(body, startLine);
  if (flat.overflow) {
    return [rule(clipSelector(selector), [], origin, file, at, `block nesting exceeds ${MAX_DECL_DEPTH}`)];
  }
  if (!splitCommas) return compileRule(selector, flat.declarations, origin, file, at);
  const parts = splitTop(selector, ",");
  return (parts.length ? parts : [selector]).flatMap((part) => compileRule(part, flat.declarations, origin, file, at));
}

function flattenDecls(body: string, startLine = 1): { declarations: StyleDeclaration[]; overflow: boolean } {
  const out: StyleDeclaration[] = [];
  const overflow = walkDecls(body, "", out, 0, startLine);
  return { declarations: overflow ? [] : out.filter((decl) => decl.property && decl.value), overflow };
}

function lineOf(text: string, index: number, startLine: number): number {
  let line = startLine;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}

function walkDecls(body: string, prefix: string, out: StyleDeclaration[], depth: number, startLine: number): boolean {
  let i = 0;
  while (i < body.length) {
    const lap = i;
    i = skipDeclPad(body, i);
    if (i >= body.length) break;
    const key = readProp(body, i);
    if (!key) break;
    i = skipH(body, key.end);
    if (body[i] !== ":") {
      i = stepped(body, lap, key.end + 1);
      continue;
    }
    i = skipH(body, i + 1);
    const prop = prefix ? `${prefix}.${key.text}` : key.text;
    if (body[i] === "{") {
      if (depth >= MAX_DECL_DEPTH) return true;
      const nested = readBrace(body, i);
      if (walkDecls(nested.body, prop, out, depth + 1, lineOf(body, i + 1, startLine))) return true;
      i = skipDeclPad(body, nested.end);
      if (body[i] === ";") i++;
      continue;
    }
    const value = readDeclValue(body, i);
    out.push({ property: normalizeProp(prop), value: value.text, line: lineOf(body, i, startLine), column: 1 });
    i = value.end;
    if (body[i] === ";") i++;
    if (i <= lap) i = Math.min(body.length, lap + 1);
  }
  return false;
}

const MAX_SELECTOR_DEPTH = 64;

function parseOne(text: string, index: number, depth = 0): { selector: ParsedSelector; end: number } | { error: string } {
  if (depth > MAX_SELECTOR_DEPTH) return { error: `selector nesting exceeds ${MAX_SELECTOR_DEPTH}` };
  let i = skipWs(text, index);
  if (text[i] === "(") {
    const inner = parseOne(text, i + 1, depth + 1);
    if ("error" in inner) return inner;
    if (inner.selector.kind !== "edge") return { error: `expected an edge inside parentheses in "${text}"` };
    i = skipWs(text, inner.end);
    if (text[i] !== ")") return { error: `unclosed "(" in selector "${text}"` };
    i++;
    const indexed = readIndex(text, skipWs(text, i));
    if (indexed.index != null && inner.selector.edge) inner.selector.edge.index = indexed.index;
    return { selector: inner.selector, end: indexed.end };
  }
  const src = parseNode(text, i);
  if ("error" in src) return src;
  i = skipWs(text, src.end);
  const dir = peekDir(text, i);
  if (!dir) {
    return { selector: { kind: "node", node: src.node, bucket: bucketOf(src.node) }, end: src.end };
  }
  const dst = parseNode(text, i + dir.length);
  if ("error" in dst) return dst;
  const indexed = readIndex(text, skipWs(text, dst.end));
  const edge: EdgeSelector = { src: src.node, dir: dir.dir, dst: dst.node, index: indexed.index ?? "*" };
  return {
    selector: { kind: "edge", edge, bucket: bucketOf(dst.node) },
    end: indexed.end,
  };
}

function parseNode(text: string, index: number): { node: NodeSelector; end: number } | { error: string } {
  let i = skipWs(text, index);
  const first = parseCompound(text, i);
  if ("error" in first) return first;
  const compounds = [first.compound];
  const combinators: NodeSelector["combinators"] = [];
  i = first.end;
  for (;;) {
    const marked = i;
    i = skipWs(text, i);
    if (text[i] === ">") {
      i = skipWs(text, i + 1);
      const next = parseCompound(text, i);
      if ("error" in next) return next;
      combinators.push("child");
      compounds.push(next.compound);
      i = next.end;
      continue;
    }
    if (i !== marked && startsSimple(text, i) && !peekDir(text, i)) {
      const next = parseCompound(text, i);
      if ("error" in next) return next;
      combinators.push("descendant");
      compounds.push(next.compound);
      i = next.end;
      continue;
    }
    return { node: { compounds, combinators }, end: i === marked ? i : i };
  }
}

function parseCompound(text: string, index: number): { compound: Compound; end: number } | { error: string } {
  const compound: Compound = { universal: false, classes: [], right: "any" };
  let i = index;
  let count = 0;
  while (i < text.length && !isBreak(text, i)) {
    if (peekDir(text, i)) break;
    if (text[i] === "#") {
      const path = readDotPath(text, i + 1);
      if (!path.text) return { error: `expected a path after "#" in "${text}"` };
      compound.path = path.text;
      compound.right = "path";
      i = path.end;
      count++;
      continue;
    }
    if (text[i] === ".") {
      const ident = readIdent(text, i + 1);
      if (!ident.text) return { error: `expected a class name after "." in "${text}"` };
      compound.classes.push(ident.text);
      compound.right = "class";
      i = ident.end;
      count++;
      continue;
    }
    if (text[i] === "*") {
      compound.universal = true;
      compound.right = "any";
      i++;
      count++;
      continue;
    }
    if (/[A-Za-z_]/.test(text[i] ?? "")) {
      const ident = readIdent(text, i);
      compound.shape = canonicalShape(ident.text);
      compound.right = "shape";
      i = ident.end;
      count++;
      continue;
    }
    break;
  }
  if (!count) return { error: `expected a selector at "${text.slice(index, index + 12)}"` };
  return { compound, end: i };
}

function bucketOf(node: NodeSelector): BucketKey {
  const compound = node.compounds[node.compounds.length - 1];
  if (!compound) return { kind: "any", value: "" };
  // A leading `#a.b` is an absolute path. After a combinator the same token is the
  // element's own key, so it cannot be looked up as a root path.
  if (compound.right === "path" && compound.path && node.compounds.length === 1) return { kind: "path", value: compound.path.toLowerCase() };
  if (compound.right === "class" && compound.classes.length) {
    return { kind: "class", value: compound.classes[compound.classes.length - 1]!.toLowerCase() };
  }
  if (compound.right === "shape" && compound.shape) return { kind: "shape", value: compound.shape };
  return { kind: "any", value: "" };
}

function readIndex(text: string, index: number): { index: number | "*" | null; end: number } {
  if (text[index] !== "[") return { index: null, end: index };
  const end = text.indexOf("]", index);
  if (end < 0) return { index: null, end: index };
  const raw = text.slice(index + 1, end).trim();
  if (raw === "*") return { index: "*", end: end + 1 };
  if (/^\d+$/.test(raw)) return { index: Number(raw), end: end + 1 };
  return { index: null, end: index };
}

function peekDir(text: string, index: number): { dir: EdgeSelector["dir"]; length: number } | null {
  if (text.startsWith("<->", index)) return { dir: "<->", length: 3 };
  if (text.startsWith("<-", index)) return { dir: "<-", length: 2 };
  if (text.startsWith("->", index)) return { dir: "->", length: 2 };
  if (text.startsWith("--", index)) return { dir: "--", length: 2 };
  return null;
}

function startsSimple(text: string, index: number): boolean {
  const c = text[index] ?? "";
  return c === "#" || c === "." || c === "*" || /[A-Za-z_]/.test(c);
}

function isBreak(text: string, index: number): boolean {
  const c = text[index] ?? "";
  return c === "" || c === " " || c === "\t" || c === "\n" || c === "\r" || c === ">" || c === "," || c === "{" || c === "}" || c === "[" || c === ")" || c === "(";
}

function readDotPath(text: string, index: number): { text: string; end: number } {
  const first = readIdent(text, index);
  if (!first.text) return { text: "", end: index };
  const parts = [first.text];
  let i = first.end;
  while (text[i] === ".") {
    const next = readIdent(text, i + 1);
    if (!next.text) break;
    parts.push(next.text);
    i = next.end;
  }
  return { text: parts.join("."), end: i };
}

function readIdent(text: string, index: number): { text: string; end: number } {
  if (!/[A-Za-z_]/.test(text[index] ?? "")) return { text: "", end: index };
  let i = index + 1;
  while (i < text.length) {
    const c = text[i] ?? "";
    if (/[A-Za-z0-9_]/.test(c)) {
      i++;
      continue;
    }
    if (c === "-" && /[A-Za-z0-9_]/.test(text[i + 1] ?? "")) {
      i++;
      continue;
    }
    break;
  }
  return { text: text.slice(index, i), end: i };
}

function readSelector(text: string, index: number): { text: string; end: number } {
  let i = index;
  let depth = 0;
  while (i < text.length) {
    if (text.startsWith("//", i)) break;
    if (text[i] === "#" && isCssComment(text, i)) break;
    if (text[i] === '"' || text[i] === "'") {
      i = endQuote(text, i);
      continue;
    }
    if (text[i] === "[") depth++;
    else if (text[i] === "]" && depth) depth--;
    else if (text[i] === "{" && depth === 0) break;
    i++;
  }
  return { text: text.slice(index, i).trim(), end: i };
}

function readProp(text: string, index: number): { text: string; end: number } | null {
  let i = index;
  const start = i;
  while (i < text.length && !":{}\n;#".includes(text[i] ?? "")) i++;
  const textValue = text.slice(start, i).trim();
  if (!textValue) return null;
  return { text: textValue, end: i };
}

function readDeclValue(text: string, index: number): { text: string; end: number } {
  if (text[index] === "|") {
    const end = blockStringEnd(text, index);
    if (end > index) return { text: text.slice(index, end), end };
  }
  if (text[index] === '"' || text[index] === "'") {
    const end = endQuote(text, index);
    return { text: text.slice(index, end), end };
  }
  // One scan to the line end. Each later `${...}` searches only forward of itself, up to that end.
  const limit = scanLineEnd(text, index, false);
  let i = index;
  while (i < text.length) {
    const c = text[i] ?? "";
    if (c === "\n" || c === ";" || c === "}" || c === "#") break;
    // `${name}` is one value. A bare `{` still ends the value.
    if (c === "$" && text[i + 1] === "{") {
      const close = findChar(text, "}", i + 2, limit);
      if (close >= 0) {
        i = close + 1;
        continue;
      }
    }
    if (c === "{") break;
    i++;
  }
  let end = i;
  while (end > index && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return { text: text.slice(index, end), end: i };
}

function scanLineEnd(text: string, index: number, crBreaks: boolean): number {
  for (let i = index; i < text.length; i++) {
    const c = text[i];
    if (c === "\n" || (crBreaks && c === "\r")) return i;
  }
  return text.length;
}

function findChar(text: string, ch: string, from: number, limit: number): number {
  const end = limit < text.length ? limit : text.length;
  for (let i = from; i < end; i++) if (text[i] === ch) return i;
  return -1;
}

function readD2Key(text: string, index: number, rootDollar = false): { text: string; end: number } | null {
  let i = index;
  if (text[i] === '"' || text[i] === "'") {
    const end = endQuote(text, i);
    return { text: unquote(text.slice(i, end)), end };
  }
  // Root `$#a.b` is the selector `#a.b`. A `#` after whitespace is still a comment.
  if (rootDollar && text[i] === "$" && text[i + 1] === "#") {
    let j = i + 2;
    while (j < text.length) {
      const c = text[j] ?? "";
      if (/[A-Za-z0-9_-]/.test(c)) {
        j++;
        continue;
      }
      if (c === "." && /[A-Za-z_]/.test(text[j + 1] ?? "")) {
        j++;
        continue;
      }
      break;
    }
    return { text: text.slice(i, j), end: j };
  }
  const start = i;
  while (i < text.length) {
    const c = text[i] ?? "";
    if ("{:};#()[]\n\r".includes(c)) break;
    if (c === "." && i > start) break;
    i++;
  }
  // A dotted path is one selector (`circle.service`), not nested keys.
  while (text[i] === ".") {
    const next = i + 1;
    let j = next;
    while (j < text.length && !"{:};#()[]\n\r. ".includes(text[j] ?? "")) j++;
    if (j === next) break;
    i = j;
  }
  const raw = text.slice(start, i).trim();
  if (!raw) return null;
  return { text: raw.startsWith("$") ? raw : unquote(raw), end: i };
}

function readD2Scalar(text: string, index: number): { text: string; end: number } {
  if (text[index] === '"' || text[index] === "'") {
    const end = endQuote(text, index);
    return { text: text.slice(index, end), end };
  }
  let i = index;
  while (i < text.length && !"{};#\n\r".includes(text[i] ?? "")) i++;
  let end = i;
  while (end > index && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return { text: text.slice(index, end), end: i };
}

function readBrace(text: string, index: number): { body: string; end: number } {
  if (text[index] !== "{") return { body: "", end: index };
  let depth = 0;
  let i = index;
  while (i < text.length) {
    if (text[i] === '"' || text[i] === "'") {
      i = endQuote(text, i);
      continue;
    }
    if (text.startsWith("//", i) || (text[i] === "#" && isCssComment(text, i))) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return { body: text.slice(index + 1, i), end: i + 1 };
    }
    i++;
  }
  return { body: text.slice(index + 1), end: text.length };
}

function skipCss(text: string, index: number): number {
  let i = index;
  for (;;) {
    i = skipWs(text, i);
    if (text.startsWith("//", i) || (text[i] === "#" && isCssComment(text, i))) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    return i;
  }
}

function isCssComment(text: string, index: number): boolean {
  if (text[index] !== "#") return false;
  const next = text[index + 1] ?? "";
  return next === "" || next === " " || next === "\t" || next === "\n" || next === "\r";
}

function skipDeclPad(text: string, index: number): number {
  let i = index;
  for (;;) {
    i = skipWs(text, i);
    if (text[i] === "#" || text.startsWith("//", i)) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (text[i] === ";") {
      i++;
      continue;
    }
    return i;
  }
}

function skipD2(text: string, index: number): number {
  let i = index;
  for (;;) {
    i = skipWs(text, i);
    if (text[i] === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (text[i] === ";") {
      i++;
      continue;
    }
    return i;
  }
}

function skipD2Line(text: string, index: number): number {
  let i = skipH(text, index);
  if (text[i] === "#") while (i < text.length && text[i] !== "\n") i++;
  return i;
}

function skipD2Statement(text: string, index: number): number {
  let i = index;
  let depth = 0;
  while (i < text.length) {
    if (text[i] === '"' || text[i] === "'") {
      i = endQuote(text, i);
      continue;
    }
    if (text[i] === "#" && depth === 0) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      if (depth === 0) break;
      depth--;
    } else if ((text[i] === "\n" || text[i] === ";") && depth === 0) break;
    i++;
  }
  return i;
}

/** A scanner that did not move must step one character. Otherwise a stuck index spins. */
function stepped(text: string, before: number, next: number): number {
  return next > before ? next : Math.min(text.length, before + 1);
}

function skipWs(text: string, index: number): number {
  let i = index;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  return i;
}

function skipH(text: string, index: number): number {
  let i = index;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  return i;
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
    return text.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return text;
}

function splitTop(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "[") depth++;
    else if (text[i] === "]" && depth) depth--;
    else if (text[i] === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function position(text: string, offset: number): { line: number; column: number } {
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

