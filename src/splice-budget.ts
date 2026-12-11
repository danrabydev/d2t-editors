interface Span {
  start: number;
  end: number;
}

/**
 * Keep replacements whose combined output stays within `limit`.
 * `overflow` is the first span that would cross it, in source order.
 */
export function takeWithinOutput<T extends Span>(
  source: string,
  reps: T[],
  insertOf: (rep: T) => string,
  limit: number,
): { kept: T[]; overflow?: T } {
  const sorted = [...reps].sort((a, b) => a.start - b.start);
  const kept: T[] = [];
  let size = source.length;
  let cursor = 0;
  for (const rep of sorted) {
    if (rep.start < cursor) continue;
    const next = size + insertOf(rep).length - (rep.end - rep.start);
    if (next > limit) return { kept, overflow: rep };
    size = next;
    cursor = rep.end;
    kept.push(rep);
  }
  return { kept };
}
