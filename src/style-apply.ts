import type { BoardModel } from "./d2-board.ts";
import type { StyleRule } from "./style-rules.ts";

/** One declaration to emit. The source file is left untouched. */
export interface StyleWrite {
  /** D2 path of the shape or connection that receives the declaration. */
  target: string;
  property: string;
  value: string;
}

/** Applies rules to a board. There are no writes. */
export function applyRules(board: BoardModel, rules: readonly StyleRule[]): StyleWrite[] {
  return [];
}
