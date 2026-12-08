import type { StyleWrite } from "./style-apply.ts";

/**
 * Appends one generated block at the bottom of finished D2.
 * Each full target path is one root block. `style.*` is nested under `style`.
 * Other fields sit directly on the target. Containers are not nested, so a
 * write cannot create a shape. Zero writes leave the text unchanged, including
 * its bytes. This does not modify the source file.
 */
export function emitStyleBlock(d2: string, writes: readonly StyleWrite[]): string {
  if (writes.length === 0) return d2;
  const lines = formatGroups(writes);
  const base = d2.length === 0 || d2.endsWith("\n") ? d2 : `${d2}\n`;
  const gap = base.length === 0 || base.endsWith("\n\n") ? "" : "\n";
  return `${base}${gap}${STYLE_ANCHOR}\n${lines.join("\n")}\n`;
}

/** Comment that marks a generated style block. Boards only see blocks written above them. */
export const STYLE_ANCHOR = "# d2t:styles";

/** One style block, including its anchor line. Empty when there is nothing to write. */
export function formatStyleChunk(writes: readonly StyleWrite[]): string {
  if (!writes.length) return "";
  return `${STYLE_ANCHOR}\n${formatGroups(writes).join("\n")}\n`;
}

interface GroupProp {
  property: string;
  value: string;
}

/**
 * Targets follow their first write. A repeated property is deleted and pushed
 * again, so the later value sorts later inside that target.
 */
function formatGroups(writes: readonly StyleWrite[]): string[] {
  const order: string[] = [];
  const props = new Map<string, GroupProp[]>();
  for (const write of writes) {
    let list = props.get(write.target);
    if (!list) {
      list = [];
      props.set(write.target, list);
      order.push(write.target);
    }
    const at = list.findIndex((item) => item.property === write.property);
    if (at >= 0) list.splice(at, 1);
    list.push({ property: write.property, value: write.value });
  }
  const lines: string[] = [];
  for (const target of order) lines.push(...formatTarget(target, props.get(target) ?? []));
  return lines;
}

function formatTarget(target: string, props: readonly GroupProp[]): string[] {
  const lines = [`${formatRef(target)}: {`];
  const styleProps = props.filter((prop) => isStyleProp(prop.property));
  let styleEmitted = false;
  for (const prop of props) {
    if (isStyleProp(prop.property)) {
      if (styleEmitted) continue;
      lines.push("  style: {");
      for (const style of styleProps) lines.push(`    ${formatKey(style.property.slice("style.".length))}: ${style.value}`);
      lines.push("  }");
      styleEmitted = true;
      continue;
    }
    lines.push(`  ${formatKey(prop.property)}: ${prop.value}`);
  }
  lines.push("}");
  return lines;
}

function isStyleProp(property: string): boolean {
  return property.startsWith("style.") && property.length > "style.".length;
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
  return formatKey(target);
}

function formatKey(key: string): string {
  return key.split(".").map(quoteSeg).join(".");
}

function quoteSeg(seg: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(seg)) return seg;
  return `"${seg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
