/**
 * Specs of `@file` imports that stay in D2 text, such as `...@colors` and `fill: @theme`.
 * Comments and quoted strings are skipped. The same scan is used by the preview's
 * dependency watcher and by the WASM renderer when it builds a virtual file map.
 */

export function scanD2Imports(text: string): string[] {
  const specs: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = endQuote(text, i);
      continue;
    }
    if (ch === "@") {
      const prev = i === 0 ? "" : text[i - 1];
      if (prev === "" || /[\s:.]/.test(prev)) {
        const spec = readSpec(text, i + 1);
        if (spec) {
          specs.push(spec.spec);
          i = spec.end;
          continue;
        }
      }
    }
    i++;
  }
  return specs;
}

function endQuote(text: string, at: number): number {
  const quote = text[at];
  let i = at + 1;
  while (i < text.length && text[i] !== quote && text[i] !== "\n") {
    if (text[i] === "\\") i++;
    i++;
  }
  return Math.min(i + 1, text.length);
}

function readSpec(text: string, at: number): { spec: string; end: number } | null {
  if (text[at] === '"' || text[at] === "'") {
    const end = endQuote(text, at);
    if (end <= at + 1 || text[end - 1] !== text[at]) return null;
    return { spec: text.slice(at + 1, end - 1).replace(/\\(.)/g, "$1"), end };
  }
  let i = at;
  while (i < text.length && /[A-Za-z0-9_./\\-]/.test(text[i])) i++;
  return i === at ? null : { spec: text.slice(at, i), end: i };
}
