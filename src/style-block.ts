import type { StyleWrite } from "./style-apply.ts";

/**
 * Appends one generated block at the bottom of finished D2.
 * Zero writes leave the text unchanged, including its bytes.
 * This does not modify the source file.
 */
export function emitStyleBlock(d2: string, writes: readonly StyleWrite[]): string {
  if (writes.length === 0) return d2;
  const lines = writes.map((write) => `${formatRef(write.target)}.${write.property}: ${write.value}`);
  const base = d2.length === 0 || d2.endsWith("\n") ? d2 : `${d2}\n`;
  const gap = base.length === 0 || base.endsWith("\n\n") ? "" : "\n";
  return `${base}${gap}# d2t stylesheet\n${lines.join("\n")}\n`;
}

/** Removes root `stylesheet` and `$selector` spans recorded by the parser. */
export function stripStyleSpans(d2: string, spans: readonly { start: number; end: number }[]): string {
  if (!spans.length) return d2;
  let out = d2;
  for (const span of [...spans].sort((a, b) => b.start - a.start)) {
    let end = Math.min(span.end, out.length);
    if (out[end] === "\r") end++;
    if (out[end] === "\n") end++;
    out = out.slice(0, span.start) + out.slice(end);
  }
  return out;
}

function formatRef(target: string): string {
  if (target.startsWith("(")) return target;
  return target.split(".").map(quoteSeg).join(".");
}

function quoteSeg(seg: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(seg)) return seg;
  return `"${seg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
