import { compile, type CompileOptions } from "./compiler.ts";
import { templateNames, type ForeignTemplate } from "./templates.ts";

export interface Suggestion {
  label: string;
  detail: string;
  /** Offset of the first character this suggestion replaces. */
  from: number;
  kind: "id" | "keyword" | "value" | "template";
}

const SHAPES = [
  "rectangle",
  "square",
  "page",
  "parallelogram",
  "document",
  "cylinder",
  "queue",
  "package",
  "step",
  "callout",
  "stored_data",
  "person",
  "diamond",
  "oval",
  "circle",
  "hexagon",
  "cloud",
  "text",
  "code",
  "class",
  "sql_table",
  "image",
  "sequence_diagram",
  "hierarchy",
  "port",
];

const LAYOUTS = ["auto", "hierarchical", "orthogonal", "grid", "cycle", "sequence"];

const DIRECTIONS = ["up", "down", "left", "right"];
const PATTERNS = ["none", "dots", "lines", "grain"];
const BOOLS = ["true", "false"];
const BOOL_STYLES = new Set(["bold", "italic", "underline", "double-border", "multiple", "shadow", "3d", "animated"]);

const STYLE_KEYS = [
  "opacity",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-dash",
  "fill-pattern",
  "fill-pattern.color",
  "border-radius",
  "font",
  "font-size",
  "font-color",
  "bold",
  "italic",
  "underline",
  "double-border",
  "multiple",
  "shadow",
  "3d",
  "animated",
];

const KEYWORDS = [
  ["shape", "shape"],
  ["style", "style"],
  ["direction", "direction"],
  ["near", "near"],
  ["class", "class"],
  ["icon", "icon"],
  ["tooltip", "tooltip"],
  ["link", "link"],
  ["label", "label"],
  ["width", "width"],
  ["height", "height"],
  ["constraint", "constraint"],
  ["layout", "layout"],
];

/** Suggestions for the cursor at `offset`. Empty inside comments and strings. */
export function suggest(source: string, offset: number, options: CompileOptions = {}, foreign: ForeignTemplate[] = []): Suggestion[] {
  if (offset < 0 || offset > source.length) return [];
  if (closedContext(source, offset)) return [];
  const head = lineHead(source, offset);
  const bracket = bracketAt(source, offset);
  if (bracket === "name") {
    const prefix = /\[\[\s*([A-Za-z_][A-Za-z0-9_-]*)$/.exec(head)?.[1] ?? "";
    return [...holeParams(source, offset, prefix, foreign), ...templates(source, offset, prefix, foreign)];
  }
  if (bracket === "arg") {
    const prefix = /([A-Za-z_][A-Za-z0-9_-]*)$/.exec(head)?.[1] ?? "";
    return [...argumentParams(source, offset, foreign), ...ids(source, offset, prefix, options)];
  }

  const arrow = /(?:<->|-->|<--|<-|->|--)\s*([A-Za-z_][A-Za-z0-9_-]*)?$/.exec(head);
  if (arrow) return ids(source, offset, arrow[1] ?? "", options);
  const near = /(?:^|\s|\{)near:\s*([A-Za-z_][A-Za-z0-9_-]*)?$/.exec(head);
  if (near) return ids(source, offset, near[1] ?? "", options);

  const shape = /shape:\s*([A-Za-z_][A-Za-z0-9_-]*)?$/.exec(head);
  if (shape) return values(offset, shape[1] ?? "", SHAPES, "shape");
  const layout = /layout:\s*([A-Za-z_][A-Za-z0-9_-]*)?$/.exec(head);
  if (layout) return values(offset, layout[1] ?? "", LAYOUTS, "layout");
  const direction = /direction:\s*([A-Za-z_][A-Za-z0-9_-]*)?$/.exec(head);
  if (direction) return values(offset, direction[1] ?? "", DIRECTIONS, "direction");
  const pattern = /style\.fill-pattern:\s*([A-Za-z_][A-Za-z0-9_-]*)?$/.exec(head);
  if (pattern) return values(offset, pattern[1] ?? "", PATTERNS, "fill-pattern");
  const flag = /style\.([A-Za-z0-9_-]+):\s*([A-Za-z_]*)$/.exec(head);
  if (flag && BOOL_STYLES.has(flag[1])) return values(offset, flag[2] ?? "", BOOLS, flag[1]);
  const style = /style\.([A-Za-z0-9_.-]*)$/.exec(head);
  if (style) return values(offset, style[1] ?? "", STYLE_KEYS, "style");

  if (/[:>]|->|<-|--/.test(head)) return [];
  const key = /(\s|^)([A-Za-z_][A-Za-z0-9_.-]*)$/.exec(head);
  if (!key || head.includes(",")) return [];
  const prefix = key[2] ?? "";
  const from = offset - prefix.length;
  return KEYWORDS.filter(([label]) => label.startsWith(prefix)).map(([label, detail]) => ({
    label,
    detail,
    from,
    kind: "keyword" as const,
  }));
}

function templates(source: string, offset: number, prefix: string, foreign: ForeignTemplate[]): Suggestion[] {
  const from = offset - prefix.length;
  return templateNames(source, foreign)
    .filter((tpl) => tpl.name.startsWith(prefix))
    .map((tpl) => ({
      label: tpl.name,
      detail: tpl.signature ?? (tpl.file ? `template from ${tpl.file.split(/[\\/]/).pop()}` : "template"),
      from,
      kind: "template" as const,
    }));
}

function holeParams(source: string, offset: number, prefix: string, foreign: ForeignTemplate[]): Suggestion[] {
  const from = offset - prefix.length;
  const out: Suggestion[] = [];
  for (const tpl of templateNames(source, foreign)) {
    if (!tpl.params || tpl.bodyStart < 0 || offset < tpl.bodyStart || offset >= tpl.bodyEnd) continue;
    for (const param of tpl.params) {
      if (!param.name.startsWith(prefix)) continue;
      out.push({ label: param.name, detail: "parameter", from, kind: "value" });
    }
  }
  return out;
}

function argumentParams(source: string, offset: number, foreign: ForeignTemplate[]): Suggestion[] {
  const open = source.lastIndexOf("[[", offset);
  if (open < 0) return [];
  const between = source.slice(open + 2, offset);
  if (between.includes("]]") || !between.includes(",")) return [];
  const name = /^\s*([A-Za-z_][A-Za-z0-9_-]*)/.exec(between)?.[1];
  if (!name) return [];
  const tpl = templateNames(source, foreign).find((item) => item.name === name);
  if (!tpl?.params) return [];
  const arg = between.slice(between.lastIndexOf(",") + 1);
  if (arg.trim() && !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(arg.trim())) return [];
  const prefix = /^\s*([A-Za-z_][A-Za-z0-9_-]*)$/.exec(arg)?.[1] ?? "";
  const from = offset - prefix.length;
  return tpl.params
    .filter((param) => param.name.startsWith(prefix))
    .map((param) => ({
      label: param.name,
      detail: param.defaultText !== undefined ? `parameter, default ${param.defaultText}` : "parameter",
      from,
      kind: "value" as const,
    }));
}

function idPrefix(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[i];
  }
  return out;
}

function ids(source: string, offset: number, prefix: string, options: CompileOptions): Suggestion[] {
  const from = offset - prefix.length;
  const folded = idPrefix(prefix);
  const compiled = compile(source, { ...options, banner: false });
  const seen = new Set<string>();
  const out: Suggestion[] = [];
  for (const obj of compiled.objects) {
    if (seen.has(obj.id) || !idPrefix(obj.id).startsWith(folded)) continue;
    seen.add(obj.id);
    out.push({ label: obj.id, detail: obj.label || obj.path, from, kind: "id" });
  }
  for (const use of compiled.symbols) {
    if (use.role !== "declare" || seen.has(use.symbol) || !idPrefix(use.symbol).startsWith(folded)) continue;
    seen.add(use.symbol);
    out.push({ label: use.symbol, detail: "id", from, kind: "id" });
  }
  return out;
}

function values(offset: number, prefix: string, choices: string[], detail: string): Suggestion[] {
  const from = offset - prefix.length;
  return choices.filter((label) => label.startsWith(prefix)).map((label) => ({ label, detail, from, kind: "value" as const }));
}

function lineHead(source: string, offset: number): string {
  let i = offset;
  while (i > 0 && source[i - 1] !== "\n") i--;
  return source.slice(i, offset);
}

function bracketAt(source: string, offset: number): "name" | "arg" | null {
  const from = source.lastIndexOf("[[", offset);
  if (from < 0) return null;
  const between = source.slice(from, offset);
  if (between.includes("]]")) return null;
  return between.includes(",") ? "arg" : "name";
}

function closedContext(source: string, offset: number): boolean {
  const head = lineHead(source, offset);
  if (head.trimStart().startsWith("#")) return true;
  let quote = "";
  for (let i = 0; i < head.length; i++) {
    const c = head[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") quote = c;
  }
  return quote !== "";
}