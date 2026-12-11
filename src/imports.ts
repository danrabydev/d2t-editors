import type { Diagnostic } from "./compiler.ts";
import { importPath } from "./import-path.ts";
import { readReasonText, readResource, type Host } from "./host.ts";
import { lex, locateOffset } from "./lexer.ts";
import { MAX_SOURCE_BYTES } from "./limits.ts";
import { isSizeFailure } from "./size-failure.ts";
import { takeWithinOutput } from "./splice-budget.ts";
import { locate, peelTemplates, type ForeignTemplate } from "./templates.ts";

export type ReadFile = (
  absPath: string,
) => { ok: true; text: string } | { ok: false; reason: "missing" | "symlink" | "directory" | "outside" | "unavailable" | "oversize" };

export interface LinkedSource {
  text: string;
  mapOffset(offset: number): number;
  isInserted(offset: number): boolean;
  foreign: ForeignTemplate[];
  diagnostics: Diagnostic[];
  /** Absolute paths of every .d2t this file imports, including transitive ones. */
  imports: string[];
  templateOnly: boolean;
}

interface Hit {
  start: number;
  end: number;
  spec: string;
  spread: boolean;
}

interface Loaded {
  spread: string;
  templates: ForeignTemplate[];
  diagnostics: Diagnostic[];
  imports: string[];
  replacements: { start: number; end: number; insert: string }[];
  /** Byte size of this file. Repeated splices add it again. */
  bytes: number;
}

const MAX_DEPTH = 32;

/**
 * `...@file.d2t` is a d2t spread. Templates from that file merge into this one,
 * and everything else in it is inserted in place of the import. `...@file.d2`,
 * `key: @file.d2`, and extensionless `@x` stay in the text for d2.
 *
 * A template defined in this file hides an imported one. When two imports define
 * the same name, the earlier import wins. Both cases are warnings.
 */
export function linkImports(source: string, filename: string | undefined, readFile: ReadFile | undefined, host?: Host): LinkedSource {
  try {
    return linkImportsBody(source, filename, readFile, host);
  } catch (err) {
    if (!isSizeFailure(err)) throw err;
    return {
      text: source,
      mapOffset: (offset) => offset,
      isInserted: () => false,
      foreign: [],
      diagnostics: [diag(source, 0, 1, "error", `Compile stopped: ${err.message}`, "D2T004")],
      imports: [],
      templateOnly: false,
    };
  }
}

function linkImportsBody(source: string, filename: string | undefined, readFile: ReadFile | undefined, host?: Host): LinkedSource {
  const blank = (diagnostics: Diagnostic[] = []): LinkedSource => ({
    text: source,
    mapOffset: (offset) => offset,
    isInserted: () => false,
    foreign: [],
    diagnostics,
    imports: [],
    templateOnly: !hasRenderable(source),
  });
  if (!scanImports(source).some((hit) => hit.spec.endsWith(".d2t"))) return blank();
  if (host && !host.canRead()) {
    const hit = scanImports(source).find((item) => item.spec.endsWith(".d2t"));
    const at = hit?.start ?? 0;
    return blank([diag(source, at, hit ? hit.end - at : 1, "error", `Cannot import "${hit?.spec ?? "file.d2t"}": ${readReasonText("unavailable")}`, "D2T100")]);
  }
  if (!filename || (!readFile && !host)) {
    const hit = scanImports(source).find((item) => item.spec.endsWith(".d2t"));
    const at = hit?.start ?? 0;
    return blank([diag(source, at, hit ? hit.end - at : 1, "error", "A .d2t import needs a filename so its path can be resolved", "D2T101")]);
  }
  const root = host ? host.path.normalize(filename) : importPath.normalize(filename);
  const loaded = loadText(root, source, [root], new Map(), readFile, host, 0);
  const replaced = applyHits(source, loaded.replacements);
  return {
    text: replaced.text,
    mapOffset: replaced.mapOffset,
    isInserted: replaced.isInserted,
    foreign: loaded.templates.filter((tpl) => tpl.file !== root),
    diagnostics: loaded.diagnostics,
    imports: loaded.imports,
    templateOnly: !hasRenderable(replaced.text),
  };
}

function loadText(file: string, text: string, stack: string[], cache: Map<string, Loaded>, readFile: ReadFile | undefined, host: Host | undefined, depth: number): Loaded {
  const cuts = peelTemplates(text).cuts;
  const hits = scanImports(text).filter((hit) => !cuts.some((cut) => hit.start >= cut.start && hit.start < cut.end));
  const diagnostics: Diagnostic[] = [];
  let inputBytes = text.length;
  const imports: string[] = [];
  const incoming: ForeignTemplate[] = [];
  const replacements: { start: number; end: number; insert: string }[] = [];
  const base = (item: string) => (host ? host.path.basename(item) : importPath.basename(item));
  if (depth > MAX_DEPTH) {
    diagnostics.push(diag(text, 0, 1, "error", "Import nesting exceeds 32", "D2T010"));
  }
  for (const hit of depth > MAX_DEPTH ? [] : hits) {
    if (!hit.spec.endsWith(".d2t")) continue;
    if (!hit.spread) {
      diagnostics.push(diag(text, hit.start, hit.end - hit.start, "error", `d2t imports are spreads. Use ...@${hit.spec}`, "D2T102"));
      continue;
    }
    let resolved: string;
    let got: ReturnType<ReadFile>;
    if (host) {
      const read = readResource(host, file, hit.spec);
      resolved = read.resource;
      got = read.result;
    } else {
      resolved = importPath.resolve(file, hit.spec);
      got = (readFile as ReadFile)(resolved);
    }
    if (stack.includes(resolved)) {
      const chain = [...stack.map((item) => base(item)), base(resolved)].join(" -> ");
      diagnostics.push(diag(text, hit.start, hit.end - hit.start, "error", `Import cycle: ${chain}`, "D2T103"));
      continue;
    }
    if (!imports.includes(resolved)) imports.push(resolved);
    if (!got.ok) {
      diagnostics.push(diag(text, hit.start, hit.end - hit.start, "error", `Cannot import "${hit.spec}": ${readReasonText(got.reason)}`, "D2T100"));
      continue;
    }
    if (got.text.length > MAX_SOURCE_BYTES) {
      diagnostics.push(diag(text, hit.start, hit.end - hit.start, "error", `Cannot import "${hit.spec}": file exceeds ${MAX_SOURCE_BYTES} bytes`, "D2T100"));
      continue;
    }
    let child = cache.get(resolved);
    if (!child) {
      child = loadText(resolved, got.text, [...stack, resolved], cache, readFile, host, depth + 1);
      child.bytes = got.text.length;
      cache.set(resolved, child);
    }
    inputBytes += child.bytes;
    if (inputBytes > MAX_SOURCE_BYTES) {
      diagnostics.push(diag(text, hit.start, hit.end - hit.start, "error", `Input exceeds ${MAX_SOURCE_BYTES} bytes`, "D2T002"));
      break;
    }
    for (const dep of child.imports) if (!imports.includes(dep)) imports.push(dep);
    const childError = child.diagnostics.find((item) => item.severity === "error");
    if (childError) {
      diagnostics.push(diag(text, hit.start, hit.end - hit.start, "error", `Import "${hit.spec}" failed: ${childError.message}`, "D2T104"));
      const specific = child.diagnostics.find((item) => item.severity === "error" && item.code && item.code !== "D2T104");
      if (specific) diagnostics.push(diag(text, hit.start, hit.end - hit.start, specific.severity, specific.message, specific.code ?? "D2T900"));
    }
    for (const tpl of child.templates) {
      const prev = incoming.find((item) => item.name === tpl.name);
      if (prev) {
        diagnostics.push(
          diag(
            text,
            hit.start,
            hit.end - hit.start,
            "warning",
            `Template "${tpl.name}" from ${base(tpl.file)} is hidden by ${base(prev.file)}`,
            "D2T084",
          ),
        );
        continue;
      }
      incoming.push(tpl);
    }
    replacements.push({ start: hit.start, end: hit.end, insert: child.spread });
  }
  const locals = peelTemplates(text).templates;
  for (const own of locals) {
    const hidden = incoming.find((item) => item.name === own.name);
    if (!hidden) continue;
    diagnostics.push(
      diag(
        text,
        own.at,
        own.name.length,
        "warning",
        `Template "${own.name}" from ${base(hidden.file)} is hidden by a template in this file`,
        "D2T084",
      ),
    );
  }
  const templates = incoming.filter((tpl) => !locals.some((own) => own.name === tpl.name));
  for (const own of locals) {
    const at = locateOffset(text, own.at);
    templates.push({
      name: own.name,
      text: own.text,
      origin: own.origin,
      file,
      nameAt: own.at,
      line: at.line,
      column: at.column,
      params: own.params,
    });
  }
  const capped = takeWithinOutput(text, replacements, (rep) => rep.insert, MAX_SOURCE_BYTES);
  if (capped.overflow) {
    diagnostics.push(
      diag(text, capped.overflow.start, capped.overflow.end - capped.overflow.start, "error", `Expanded output exceeds ${MAX_SOURCE_BYTES} bytes`, "D2T003"),
    );
  }
  return {
    spread: tidy(peelTemplates(applyHits(text, capped.kept).text).body),
    templates,
    diagnostics,
    imports,
    replacements: capped.kept,
    bytes: 0,
  };
}

function tidy(body: string): string {
  const trimmed = body.replace(/^\n+/, "").replace(/[ \t]+$/g, "").replace(/\n+$/, "");
  return trimmed ? `${trimmed}\n` : "";
}

function applyHits(source: string, replacements: { start: number; end: number; insert: string }[]): {
  text: string;
  mapOffset(offset: number): number;
  isInserted(offset: number): boolean;
} {
  const reps = [...replacements].sort((a, b) => a.start - b.start);
  const segs: { exp: number; orig: number; len: number; point: boolean }[] = [];
  let text = "";
  let cursor = 0;
  const push = (chunk: string, orig: number, point: boolean) => {
    if (!chunk) return;
    segs.push({ exp: text.length, orig, len: chunk.length, point });
    text += chunk;
  };
  for (const rep of reps) {
    if (rep.start < cursor) continue;
    push(source.slice(cursor, rep.start), cursor, false);
    push(rep.insert, rep.start, true);
    cursor = rep.end;
  }
  push(source.slice(cursor), cursor, false);
  const find = (offset: number) => {
    if (!segs.length) return { orig: Math.max(0, offset), point: false };
    let lo = 0;
    let hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].exp <= offset) lo = mid;
      else hi = mid - 1;
    }
    const seg = segs[lo];
    if (offset < seg.exp) return { orig: seg.orig, point: false };
    if (seg.point) return { orig: seg.orig, point: true };
    const delta = offset - seg.exp;
    if (delta >= seg.len) return { orig: seg.orig + seg.len, point: false };
    return { orig: seg.orig + delta, point: false };
  };
  return {
    text,
    mapOffset: (offset) => find(offset).orig,
    isInserted: (offset) => find(offset).point,
  };
}

function hasRenderable(source: string): boolean {
  const body = peelTemplates(source).body;
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ";") {
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < body.length && body[i] !== "\n") i++;
      continue;
    }
    return true;
  }
  return false;
}

function scanImports(source: string): Hit[] {
  const hits: Hit[] = [];
  for (const tok of lex(source)) {
    if (tok.kind !== "text") continue;
    let i = tok.start;
    while (i < tok.end) {
      if (source.startsWith("...@", i)) {
        const spec = readSpec(source, i + 4);
        if (spec) {
          hits.push({ start: i, end: spec.end, spec: spec.spec, spread: true });
          i = spec.end;
          continue;
        }
      }
      if (source[i] === "@" && source.slice(Math.max(0, i - 3), i) !== "...") {
        const spec = readSpec(source, i + 1);
        if (spec?.spec.endsWith(".d2t")) {
          hits.push({ start: i, end: spec.end, spec: spec.spec, spread: false });
          i = spec.end;
          continue;
        }
      }
      i++;
    }
  }
  return hits;
}

function readSpec(source: string, at: number): { spec: string; end: number } | null {
  if (source[at] === '"' || source[at] === "'") {
    const end = endQuote(source, at);
    if (end <= at + 1 || source[end - 1] !== source[at]) return null;
    return { spec: source.slice(at + 1, end - 1).replace(/\\(.)/g, "$1"), end };
  }
  let i = at;
  while (i < source.length && /[A-Za-z0-9_./\\-]/.test(source[i])) i++;
  if (i === at) return null;
  return { spec: source.slice(at, i), end: i };
}

function endQuote(source: string, i: number): number {
  const q = source[i];
  i++;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] === q || source[i] === "\n") return source[i] === q ? i + 1 : i;
    i++;
  }
  return i;
}

function diag(source: string, offset: number, length: number, severity: Diagnostic["severity"], message: string, code: string): Diagnostic {
  const p = locate(source, offset);
  return { severity, code, message, line: p.line, column: p.column, offset, length: Math.max(1, length) };
}
