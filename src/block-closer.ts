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

/**
 * End offset of the block string that starts at `i`, or `i` when `i` is not a block string.
 * A `|` inside the body is text. The closer is the fence that opened the block.
 */
export function blockStringEnd(source: string, i: number): number {
  if (source[i] !== "|") return i;
  let j = i + 1;
  let fences = "";
  while (source[j] === "|" || source[j] === "`") {
    fences += source[j];
    j++;
  }
  let k = j;
  while (/[A-Za-z0-9_+-]/.test(source[k] ?? "")) k++;
  const nxt = source[k] ?? "";
  if (nxt && nxt !== " " && nxt !== "\t" && nxt !== "\n") return i;
  let p = k;
  while (source[p] === " " || source[p] === "\t") p++;
  const closer = `${fences}|`;
  if (source[p] !== "\n") {
    const at = inlineBlockCloser(source, p, closer);
    if (at >= 0) return at + closer.length;
    // An inline `|calc` with no closer must not swallow the next line's `|`.
    if (source.slice(j, k) === "calc") {
      let lineEnd = p;
      while (lineEnd < source.length && source[lineEnd] !== "\n") lineEnd++;
      return lineEnd;
    }
  } else p++;
  while (p < source.length) {
    let q = p;
    while (source[q] === " " || source[q] === "\t") q++;
    if (source.startsWith(closer, q)) {
      let r = q + closer.length;
      while (source[r] === " " || source[r] === "\t") r++;
      const after = source[r] ?? "";
      if (followsBlockFence(after)) return q + closer.length;
    }
    while (p < source.length && source[p] !== "\n") p++;
    if (source[p] === "\n") p++;
  }
  return source.length;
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
