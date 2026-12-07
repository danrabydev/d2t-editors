import type { CompileResult } from "./compiler.ts";
import { parseD2 } from "./d2-board.ts";
import { applyRules } from "./style-apply.ts";
import { emitStyleBlock } from "./style-block.ts";
import { collectRules, type StylePassInput } from "./style-rules.ts";

export type { StylePassInput };

/**
 * Style pass over finished plain D2: parse, collect, apply, append one block.
 * The block is empty, so the text is unchanged.
 */
export function applyStylePass(d2: string, input: StylePassInput = {}): string {
  const board = parseD2(d2);
  const rules = collectRules(board, input);
  const writes = applyRules(board, rules);
  return emitStyleBlock(d2, writes);
}

/** Runs the style pass on a compile result. The same object comes back when the text is unchanged. */
export function styledResult(result: CompileResult, input: StylePassInput = {}): CompileResult {
  const d2 = applyStylePass(result.d2, { ...input, imports: input.imports ?? result.imports });
  if (d2 === result.d2) return result;
  return { ...result, d2 };
}
