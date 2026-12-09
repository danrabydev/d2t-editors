import { MAX_SOURCE_BYTES } from "../../../src/compiler.ts";
import { MAX_DECL_DEPTH, parseSelector, readStylesheets, type StyleRule } from "../../../src/style-rules.ts";

/**
 * Pretty-printer for `.d2css`. It does not run d2. A file larger than
 * {@link MAX_SOURCE_BYTES} bytes, or one the stylesheet parser would not
 * accept cleanly, is left unchanged (`null`). Formatting is deterministic:
 * formatting the result again yields the same text, and the compiler's
 * rules for the text do not change.
 */
export interface D2cssFormatOptions {
  /** Used when `insertSpaces` is true. One tab is used per level otherwise. */
  tabSize: number;
  insertSpaces: boolean;
  /** Line ending to write. Defaults to CRLF when the input contains CRLF. */
  newline?: "\n" | "\r\n";
}

type Mode = "top" | "block";

interface CommentHit {
  text: string;
  blankBefore: boolean;
}

interface Trivia {
  comments: CommentHit[];
  /** At least one blank line after the last comment, before the next token. */
  blankAfter: boolean;
  end: number;
  bad: boolean;
}

interface CommentNode {
  kind: "comment";
  text: string;
  blankBefore: boolean;
}

interface DeclItem {
  kind: "decl";
  key: string;
  value: string;
  trailing?: string;
}

interface NestItem {
  kind: "nest";
  key: string;
  items: Item[];
  trailing?: string;
}

interface CommentItem {
  kind: "comment";
  text: string;
}

type Item = CommentItem | DeclItem | NestItem;

interface RuleNode {
  kind: "rule";
  selector: string;
  items: Item[];
  blankBefore: boolean;
}

type Node = CommentNode | RuleNode;

/** UTF-8 length. Matches `Buffer.byteLength` for a JavaScript string, including in the browser bundle. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** `null` means do not edit the document. */
export function formatD2css(text: string, options: D2cssFormatOptions): string | null {
  if (utf8ByteLength(text) > MAX_SOURCE_BYTES) return null;
  const newline = options.newline ?? (text.includes("\r\n") ? "\r\n" : "\n");
  const resolved = { ...options, newline };
  const tree = parseDocument(text);
  if (!tree) return null;
  const once = joinLines(printDocument(tree, resolved), newline);
  const again = parseDocument(once);
  if (!again) return null;
  const twice = joinLines(printDocument(again, resolved), newline);
  if (twice !== once) return null;
  if (commentList(tree).join("\n") !== commentList(again).join("\n")) return null;
  if (ruleSignature(text) !== ruleSignature(once)) return null;
  return once;
}

function joinLines(lines: string[], newline: "\n" | "\r\n"): string {
  if (!lines.length) return "";
  return lines.join(newline) + newline;
}

function ruleSignature(text: string): string {
  const got = readStylesheets([{ file: "sheet.d2css", origin: "sibling", optional: true }], () => ({ ok: true, text }));
  return JSON.stringify(got.rules.map(signatureRule));
}

function signatureRule(rule: StyleRule): unknown {
  return {
    error: rule.error ?? null,
    parsed: rule.parsed ?? null,
    declarations: rule.declarations.map((item) => ({ property: item.property, value: item.value })),
  };
}

function commentList(nodes: readonly Node[]): string[] {
  const out: string[] = [];
  const walk = (items: readonly Item[]) => {
    for (const item of items) {
      if (item.kind === "comment") out.push(item.text);
      else if (item.kind === "decl") {
        if (item.trailing) out.push(item.trailing);
      } else {
        walk(item.items);
        if (item.trailing) out.push(item.trailing);
      }
    }
  };
  for (const node of nodes) {
    if (node.kind === "comment") out.push(node.text);
    else walk(node.items);
  }
  return out;
}

function parseDocument(text: string): Node[] | null {
  const nodes: Node[] = [];
  let i = 0;
  while (i < text.length) {
    const trivia = readTrivia(text, i, "top");
    if (trivia.bad) return null;
    i = trivia.end;
    for (const comment of trivia.comments) {
      nodes.push({ kind: "comment", text: comment.text, blankBefore: nodes.length > 0 && comment.blankBefore });
    }
    if (i >= text.length) break;
    const ch = text[i] ?? "";
    if (ch === "}" || ch === ";" || ch === "@" || ch === "{") return null;
    const selector = readSelectorRaw(text, i);
    if (!selector) return null;
    const canon = canonSelector(selector.text);
    if (!canon) return null;
    i = selector.end;
    const between = readTrivia(text, i, "top");
    if (between.bad) return null;
    i = between.end;
    if (text[i] !== "{") return null;
    const block = parseBlock(text, i + 1, 0);
    if (!block) return null;
    i = block.end;
    const items: Item[] = between.comments.map((comment) => ({ kind: "comment", text: comment.text }));
    items.push(...block.items);
    nodes.push({
      kind: "rule",
      selector: canon,
      items,
      blankBefore: nodes.length > 0 && trivia.blankAfter,
    });
  }
  return nodes;
}

function parseBlock(text: string, index: number, depth: number): { items: Item[]; end: number } | null {
  const items: Item[] = [];
  let i = index;
  while (i < text.length) {
    const trivia = readTrivia(text, i, "block");
    if (trivia.bad) return null;
    i = trivia.end;
    for (const comment of trivia.comments) items.push({ kind: "comment", text: comment.text });
    if (i >= text.length) return null;
    if (text[i] === "}") return { items, end: i + 1 };
    if (text[i] === ";") {
      i++;
      continue;
    }
    const key = readKey(text, i);
    if (!key) return null;
    i = skipH(text, key.end);
    if (text[i] !== ":") return null;
    i = skipH(text, i + 1);
    const name = canonKey(key.text);
    if (!name) return null;
    if (text[i] === "{") {
      if (depth >= MAX_DECL_DEPTH) return null;
      const nested = parseBlock(text, i + 1, depth + 1);
      if (!nested) return null;
      i = nested.end;
      if (text[i] === ";") i++;
      const trail = readTrailing(text, i);
      if (!trail) return null;
      i = trail.end;
      items.push({ kind: "nest", key: name, items: nested.items, trailing: trail.comment });
      continue;
    }
    const value = readValue(text, i);
    if (!value) return null;
    i = value.end;
    if (text[i] === ";") i++;
    const trail = readTrailing(text, i);
    if (!trail) return null;
    i = trail.end;
    items.push({ kind: "decl", key: name, value: value.text, trailing: trail.comment });
  }
  return null;
}

function printDocument(nodes: readonly Node[], options: D2cssFormatOptions): string[] {
  const lines: string[] = [];
  nodes.forEach((node, index) => {
    if (index > 0) {
      const prev = nodes[index - 1];
      const blank = node.blankBefore || (node.kind === "rule" && prev?.kind === "rule");
      if (blank) lines.push("");
    }
    if (node.kind === "comment") lines.push(node.text);
    else lines.push(...printRule(node, options));
  });
  return lines;
}

function printRule(node: RuleNode, options: D2cssFormatOptions): string[] {
  return [`${node.selector} {`, ...printItems(node.items, 1, options), "}"];
}

function printItems(items: readonly Item[], level: number, options: D2cssFormatOptions): string[] {
  const pad = indent(level, options);
  const lines: string[] = [];
  for (const item of items) {
    if (item.kind === "comment") {
      lines.push(pad + item.text);
      continue;
    }
    if (item.kind === "decl") {
      lines.push(pad + formatDecl(item.key, item.value, item.trailing, options.newline ?? "\n"));
      continue;
    }
    lines.push(`${pad}${item.key}: {`);
    lines.push(...printItems(item.items, level + 1, options));
    const close = `${pad}}`;
    lines.push(item.trailing ? `${close} ${item.trailing}` : close);
  }
  return lines;
}

function formatDecl(key: string, value: string, trailing: string | undefined, newline: "\n" | "\r\n"): string {
  const tail = trailing ? ` ${trailing}` : "";
  const quoted = value.startsWith('"') || value.startsWith("'");
  let shown = value;
  let stop = "";
  // The stylesheet parser keeps a CR that sits just before LF as part of an
  // unquoted value. A semicolon stops the value before that CR, so a CRLF
  // file keeps the same compiled value when a declaration moves onto its own line.
  if (newline === "\r\n" && !quoted) {
    if (shown.endsWith("\r")) shown = shown.slice(0, -1);
    else stop = ";";
  }
  if (!shown) return `${key}:${stop}${tail}`;
  return `${key}: ${shown}${stop}${tail}`;
}

function indent(level: number, options: D2cssFormatOptions): string {
  if (level <= 0) return "";
  if (!options.insertSpaces) return "\t".repeat(level);
  const size = Number.isFinite(options.tabSize) ? Math.max(0, Math.floor(options.tabSize)) : 0;
  return " ".repeat(size * level);
}

function readTrivia(text: string, index: number, mode: Mode): Trivia {
  const comments: CommentHit[] = [];
  let i = index;
  let breaks = 0;
  while (i < text.length) {
    const c = text[i] ?? "";
    if (c === " " || c === "\t") {
      i++;
      continue;
    }
    if (c === "\r" || c === "\n") {
      breaks++;
      i++;
      if (c === "\r" && text[i] === "\n") i++;
      continue;
    }
    const found = commentAt(text, i, mode);
    if (!found) break;
    if ("bad" in found) return { comments, blankAfter: false, end: i, bad: true };
    comments.push({ text: found.text, blankBefore: breaks >= 2 });
    breaks = 0;
    i = found.end;
  }
  return { comments, blankAfter: breaks >= 2, end: i, bad: false };
}

/** A trailing comment on the same line, after a value or a closing brace. */
function readTrailing(text: string, index: number): { comment?: string; end: number } | null {
  let i = index;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i < text.length && (text[i] === "\n" || text[i] === "\r")) return { end: index };
  const found = commentAt(text, i, "block");
  if (!found) return { end: index };
  if ("bad" in found) return null;
  return { comment: found.text, end: found.end };
}

function commentAt(text: string, index: number, mode: Mode): { text: string; end: number } | { bad: true } | null {
  let end = index;
  if (text.startsWith("//", index)) {
    end = lineEnd(text, index);
    return { text: stripCr(text.slice(index, end)), end };
  }
  if (text[index] !== "#") return null;
  end = lineEnd(text, index);
  const line = stripCr(text.slice(index, end));
  if (isCssComment(text, index)) return { text: line, end };
  if (mode === "top") return null;
  // A `#` line inside a block is a comment, except when a brace on that line
  // would change how the compiler matches `{` `}`.
  if (line.includes("{") || line.includes("}")) return { bad: true };
  return { text: line, end };
}

function isCssComment(text: string, index: number): boolean {
  if (text[index] !== "#") return false;
  const next = text[index + 1] ?? "";
  return next === "" || next === " " || next === "\t" || next === "\n" || next === "\r";
}

function lineEnd(text: string, index: number): number {
  let i = index;
  while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
  return i;
}

function stripCr(value: string): string {
  return value.endsWith("\r") ? value.slice(0, -1) : value;
}

function readSelectorRaw(text: string, index: number): { text: string; end: number } | null {
  let i = index;
  let depth = 0;
  while (i < text.length) {
    if (text.startsWith("//", i) || (text[i] === "#" && isCssComment(text, i))) break;
    if (text[i] === '"' || text[i] === "'") {
      const quoted = readString(text, i);
      if (!quoted?.closed) return null;
      i = quoted.end;
      continue;
    }
    if (text[i] === "[") depth++;
    else if (text[i] === "]" && depth) depth--;
    else if ((text[i] === "{" || text[i] === "}") && depth === 0) break;
    i++;
  }
  const raw = text.slice(index, i).trim();
  if (!raw) return null;
  return { text: raw, end: i };
}

function readKey(text: string, index: number): { text: string; end: number } | null {
  let i = index;
  while (i < text.length && !":{}\n;#\r".includes(text[i] ?? "")) i++;
  const raw = text.slice(index, i).trim();
  if (!raw) return null;
  return { text: raw, end: i };
}

function canonKey(raw: string): string | null {
  const parts = raw
    .split(".")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (!parts.length) return null;
  return parts.join(".");
}

function readValue(text: string, index: number): { text: string; end: number } | null {
  if (text[index] === '"' || text[index] === "'") {
    const quoted = readString(text, index);
    if (!quoted?.closed) return null;
    return { text: quoted.text, end: quoted.end };
  }
  // One scan to the line end. Each later `${...}` searches only forward of itself, up to that end.
  // CR is not a boundary: the compiler keeps the CR of a CRLF line ending inside an unquoted value.
  const limit = scanLineEnd(text, index);
  let i = index;
  while (i < text.length) {
    const c = text[i] ?? "";
    if (c === "\n" || c === ";" || c === "}" || c === "#" || c === "{") break;
    if (c === "$" && text[i + 1] === "{") {
      const close = findChar(text, "}", i + 2, limit);
      if (close >= 0) {
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  let end = i;
  while (end > index && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  // Leave the gap before a same-line comment so it can stay on this declaration.
  return { text: text.slice(index, end), end };
}

function scanLineEnd(text: string, index: number): number {
  for (let i = index; i < text.length; i++) if (text[i] === "\n") return i;
  return text.length;
}

function findChar(text: string, ch: string, from: number, limit: number): number {
  const end = limit < text.length ? limit : text.length;
  for (let i = from; i < end; i++) if (text[i] === ch) return i;
  return -1;
}

function readString(text: string, index: number): { text: string; end: number; closed: boolean } | null {
  const quote = text[index];
  if (quote !== '"' && quote !== "'") return null;
  let i = index + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      if (i + 1 >= text.length) return { text: text.slice(index), end: text.length, closed: false };
      i += 2;
      continue;
    }
    if (text[i] === quote) return { text: text.slice(index, i + 1), end: i + 1, closed: true };
    if (text[i] === "\n" || text[i] === "\r") return { text: text.slice(index, i), end: i, closed: false };
    i++;
  }
  return { text: text.slice(index), end: text.length, closed: false };
}

function canonSelector(raw: string): string | null {
  const parsed = parseSelector(raw);
  if (!parsed.ok) return null;
  const text = raw.trim();
  let i = 0;
  let out = "";
  let prev: "start" | "simple" | "op" | "comma" | "paren" | "index" = "start";
  while (i < text.length) {
    const marked = i;
    i = skipWs(text, i);
    if (i >= text.length) break;
    const hadGap = i > marked;
    const dir = peekDir(text, i);
    if (dir) {
      if (out && !out.endsWith(" ")) out += " ";
      out += `${dir.dir} `;
      i += dir.length;
      prev = "op";
      continue;
    }
    const c = text[i] ?? "";
    if (c === ">") {
      if (out && !out.endsWith(" ")) out += " ";
      out += "> ";
      i++;
      prev = "op";
      continue;
    }
    if (c === ",") {
      if (out.endsWith(" ")) out = out.slice(0, -1);
      out += ", ";
      i++;
      prev = "comma";
      continue;
    }
    if (c === "(") {
      if (out.endsWith(" ")) out = out.slice(0, -1);
      if (out && prev !== "start") out += " ";
      out += "(";
      i++;
      prev = "paren";
      continue;
    }
    if (c === ")") {
      if (out.endsWith(" ")) out = out.slice(0, -1);
      out += ")";
      i++;
      prev = "index";
      continue;
    }
    if (c === "[") {
      const close = text.indexOf("]", i);
      if (close < 0) return null;
      const inner = text.slice(i + 1, close).trim();
      if (inner !== "*" && !/^\d+$/.test(inner)) return null;
      if (out.endsWith(" ")) out = out.slice(0, -1);
      out += `[${inner}]`;
      i = close + 1;
      prev = "index";
      continue;
    }
    if (hadGap && (prev === "simple" || prev === "index")) {
      if (!out.endsWith(" ")) out += " ";
    }
    if (c === "#") {
      const path = readDotPath(text, i + 1);
      if (!path.text) return null;
      out += `#${path.text}`;
      i = path.end;
      prev = "simple";
      continue;
    }
    if (c === ".") {
      const ident = readIdent(text, i + 1);
      if (!ident.text) return null;
      out += `.${ident.text}`;
      i = ident.end;
      prev = "simple";
      continue;
    }
    if (c === "*") {
      out += "*";
      i++;
      prev = "simple";
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const ident = readIdent(text, i);
      if (!ident.text) return null;
      out += ident.text;
      i = ident.end;
      prev = "simple";
      continue;
    }
    return null;
  }
  out = out.trim();
  if (!out) return null;
  const again = parseSelector(out);
  if (!again.ok || JSON.stringify(again.selectors) !== JSON.stringify(parsed.selectors)) return null;
  return out;
}

function peekDir(text: string, index: number): { dir: "<->" | "<-" | "->" | "--"; length: number } | null {
  if (text.startsWith("<->", index)) return { dir: "<->", length: 3 };
  if (text.startsWith("<-", index)) return { dir: "<-", length: 2 };
  if (text.startsWith("->", index)) return { dir: "->", length: 2 };
  if (text.startsWith("--", index)) return { dir: "--", length: 2 };
  return null;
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
