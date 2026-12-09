/**
 * Which board the preview is showing.
 *
 * A target is used only when it is a path in the parsed board tree.
 * The root path is the empty string. Anything else falls back to the root.
 * The history stack is the boards the user left, oldest first.
 */

export interface BoardNavNode {
  target: string;
  children?: readonly BoardNavNode[] | null;
}

export interface BoardNavState {
  /** D2 `--target`. Empty is the root board. */
  target: string;
  /** Earlier boards, oldest first. The current target is not in here. */
  history: string[];
}

export function emptyBoardNav(): BoardNavState {
  return { target: "", history: [] };
}

/** Every `--target` path in the tree, plus the root. */
export function boardTargets(node: BoardNavNode | null | undefined): Set<string> {
  const known = new Set<string>([""]);
  const walk = (item: BoardNavNode | null | undefined) => {
    if (!item || typeof item.target !== "string") return;
    known.add(item.target);
    for (const child of item.children ?? []) walk(child);
  };
  walk(node);
  return known;
}

/**
 * The board tree threw, so the previous target can no longer be checked.
 * Both previews return to the root and drop every history entry except the root.
 * The diagram still renders. The root is the empty path and does not need a tree.
 */
export function navAfterTreeFailure(state: BoardNavState): BoardNavState {
  return settleBoard(state, null);
}

/** Keep the current board when it still exists. Otherwise the root, with no error. */
export function settleBoard(state: BoardNavState, tree: BoardNavNode | null | undefined): BoardNavState {
  const known = boardTargets(tree);
  const history = state.history.filter((item) => known.has(item));
  if (known.has(state.target)) return { target: state.target, history };
  return { target: "", history };
}

/**
 * Move to `requested` when it is in the tree. An unknown path becomes the root.
 * The board being left is pushed onto the history stack.
 */
export function chooseBoard(state: BoardNavState, tree: BoardNavNode | null | undefined, requested: string): BoardNavState {
  const known = boardTargets(tree);
  const next = known.has(requested) ? requested : "";
  const settled = settleBoard(state, tree);
  if (next === settled.target) return settled;
  return { target: next, history: [...settled.history, settled.target] };
}

/** The previous board, if it still exists. Otherwise stay where the tree allows. */
export function goBack(state: BoardNavState, tree: BoardNavNode | null | undefined): BoardNavState {
  const known = boardTargets(tree);
  const history = state.history.filter((item) => known.has(item));
  const target = history.pop();
  if (target === undefined) return { target: known.has(state.target) ? state.target : "", history: [] };
  return { target, history };
}

/** A render started for an older selection must not replace the board the user picked since. */
export function acceptRender(startedToken: number, currentToken: number, startedTarget: string, currentTarget: string): boolean {
  return startedToken === currentToken && startedTarget === currentTarget;
}
