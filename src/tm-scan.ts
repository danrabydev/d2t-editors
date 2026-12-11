/**
 * The comment, string, and block-string spans of the TextMate grammar.
 * JavaScript runs the grammar's own patterns, with the `u` flag the way the
 * in-repo tests approximate Oniguruma. A leading `(?i)` becomes the `i` flag.
 */

export interface TmSpan {
  start: number;
  end: number;
  scope: "comment" | "string" | "block-string";
}

interface Rule {
  name?: string;
  match?: string;
  begin?: string;
  end?: string;
  include?: string;
  patterns?: Rule[];
}

interface Grammar {
  patterns: Rule[];
  repository: Record<string, Rule>;
}

interface Hit {
  end: number;
  spans: TmSpan[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$*+?.()|[\]{}]/g, "\\$&");
}

function compile(source: string): RegExp | null {
  let src = source;
  let flags = "gmu";
  if (src.startsWith("(?i)")) {
    src = src.slice(4);
    flags += "i";
  }
  try {
    return new RegExp(src, flags);
  } catch {
    try {
      return new RegExp(src, flags.replace("u", ""));
    } catch {
      return null;
    }
  }
}

function scopeOf(name: string | undefined): TmSpan["scope"] | null {
  if (!name) return null;
  if (name.startsWith("comment.")) return "comment";
  if (name.startsWith("string.quoted.block")) return "block-string";
  if (name.startsWith("string.")) return "string";
  return null;
}

function matchAt(source: string, text: string, index: number): RegExpExecArray | null {
  const re = compile(source);
  if (!re) return null;
  re.lastIndex = index;
  const found = re.exec(text);
  if (!found || found.index !== index || found[0].length === 0) return null;
  return found;
}

function searchEnd(text: string, from: number, endSrc: string, groups: string[]): { start: number; end: number } | null {
  const src = endSrc.replace(/\\([1-9])/g, (_, digit: string) => escapeRegExp(groups[Number(digit) - 1] ?? ""));
  const re = compile(src);
  if (!re) return null;
  re.lastIndex = from;
  const found = re.exec(text);
  if (!found || found.index < from) return null;
  return { start: found.index, end: found.index + found[0].length };
}

function walk(grammar: Grammar, rules: Rule[], text: string, from: number, to: number): TmSpan[] {
  const spans: TmSpan[] = [];
  let i = from;
  while (i < to) {
    const hit = tryRules(grammar, rules, text, i);
    if (!hit || hit.end <= i) {
      i++;
      continue;
    }
    spans.push(...hit.spans);
    i = hit.end;
  }
  return spans;
}

function tryRules(grammar: Grammar, rules: Rule[], text: string, index: number): Hit | null {
  for (const rule of rules) {
    const hit = tryRule(grammar, resolve(grammar, rule), text, index);
    if (hit) return hit;
  }
  return null;
}

function resolve(grammar: Grammar, rule: Rule): Rule {
  if (!rule.include) return rule;
  return grammar.repository[rule.include.slice(1)] ?? rule;
}

function tryRule(grammar: Grammar, rule: Rule, text: string, index: number): Hit | null {
  if (rule.begin) {
    const found = matchAt(rule.begin, text, index);
    if (!found) return null;
    const contentFrom = index + found[0].length;
    const groups = [...found].slice(1);
    const end = rule.end ? searchEnd(text, contentFrom, rule.end, groups) : null;
    const contentTo = end ? end.start : text.length;
    const inner = rule.patterns ? walk(grammar, rule.patterns, text, contentFrom, contentTo) : [];
    const spanEnd = end ? end.end : text.length;
    const scope = scopeOf(rule.name);
    return {
      end: Math.max(spanEnd, index + found[0].length),
      spans: scope ? [{ start: index, end: spanEnd, scope }, ...inner] : inner,
    };
  }
  if (rule.match) {
    const found = matchAt(rule.match, text, index);
    if (!found) return null;
    const scope = scopeOf(rule.name);
    const end = index + found[0].length;
    return { end, spans: scope ? [{ start: index, end, scope }] : [] };
  }
  if (rule.patterns) return tryRules(grammar, rule.patterns, text, index);
  return null;
}

/** Comment, string, and block-string spans, in source order. */
export function grammarSpans(text: string, grammar: Grammar): TmSpan[] {
  return walk(grammar, grammar.patterns, text, 0, text.length);
}
