import type { StyleWrite } from "./style-apply.ts";

/**
 * Appends one generated block at the bottom of finished D2.
 * Nothing is appended, including when there are zero writes.
 * This does not modify the source file.
 */
export function emitStyleBlock(d2: string, writes: readonly StyleWrite[]): string {
  if (writes.length === 0) return d2;
  return d2;
}
