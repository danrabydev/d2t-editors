/**
 * Where an inline block-string fence may end.
 * `,` and `]` close a `|calc` used as a template argument (`|calc 1|,` and `|calc 1|]]`).
 * A `|` inside parentheses is not a fence, so `round(5, 2)` keeps its comma.
 */

export function followsBlockFence(after: string): boolean {
  return (
    after === "" ||
    after === "\n" ||
    after === "\r" ||
    after === "#" ||
    after === "{" ||
    after === "}" ||
    after === ";" ||
    after === ":" ||
    after === "," ||
    after === "]"
  );
}

/** Index of `closer` on this line, or -1. Parentheses and quotes hide an interior fence. */
export function inlineBlockCloser(source: string, from: number, closer: string): number {
  let lineEnd = from;
  while (lineEnd < source.length && source[lineEnd] !== "\n" && source[lineEnd] !== "\r") lineEnd++;
  let paren = 0;
  let quote = "";
  for (let p = from; p < lineEnd; p++) {
    const ch = source[p] ?? "";
    if (quote) {
      if (ch === "\\") {
        p++;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      paren++;
      continue;
    }
    if (ch === ")" && paren > 0) {
      paren--;
      continue;
    }
    if (paren > 0 || !source.startsWith(closer, p)) continue;
    let q = p + closer.length;
    while (source[q] === " " || source[q] === "\t") q++;
    if (followsBlockFence(source[q] ?? "")) return p;
  }
  return -1;
}
