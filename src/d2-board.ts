/** One shape on a board, addressed by its D2 path. */
export interface BoardShape {
  path: string;
  label: string | null;
  classes: string[];
}

/** One connection on a board. Endpoints are D2 paths. */
export interface BoardConnection {
  from: string;
  to: string;
  label: string | null;
  classes: string[];
}

/** One D2 board. `name === null` is the base board. */
export interface Board {
  name: string | null;
  shapes: BoardShape[];
  connections: BoardConnection[];
}

/** Plain D2, split into boards. `boards[0]` is the base board. */
export interface BoardModel {
  boards: Board[];
  /** Plain D2 import specs (`...@file.d2`, `key: @file.d2`), in source order. */
  imports: string[];
}

/** Parses finished plain D2. The base board is empty. */
export function parseD2(d2: string): BoardModel {
  return {
    boards: [{ name: null, shapes: [], connections: [] }],
    imports: [],
  };
}
