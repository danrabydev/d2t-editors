import type { BoardModel } from "./d2-board.ts";
import type { ReadFile } from "./imports.ts";

/** Where a stylesheet rule was collected. */
export type RuleOrigin = "import" | "sibling" | "file";

export interface StyleDeclaration {
  property: string;
  value: string;
}

export interface StyleRule {
  /** Selector text, as written. */
  selector: string;
  declarations: StyleDeclaration[];
  origin: RuleOrigin;
  /** Absolute path of the `.d2css` file, when the rule came from one. */
  file?: string;
}

/** What the style pass knows about the diagram it is styling. */
export interface StylePassInput {
  /** Input path. `.d2t` and plain `.d2` both name a sibling `.d2css`. */
  filename?: string;
  /** Original source, for a root `stylesheet` block and `$selector` lines. */
  source?: string;
  /** Imported `.d2t` paths. Their sibling `.d2css` files come first. */
  imports?: readonly string[];
  /** Do not look beside `filename` for a sibling `.d2css`. */
  skipSiblingD2css?: boolean;
  /** Reads a stylesheet. Absent, nothing on disk is opened. */
  readFile?: ReadFile;
}

/**
 * Same-name stylesheet. `index.d2` and `index.d2t` both name `index.d2css`
 * in the same directory. A plain `.d2` input uses the same rule.
 */
export function siblingD2css(file: string): string {
  if (file.endsWith(".d2t")) return `${file.slice(0, -4)}.d2css`;
  if (file.endsWith(".d2")) return `${file.slice(0, -3)}.d2css`;
  return `${file}.d2css`;
}

/**
 * Stylesheet files in collection order: each import's `.d2css`, then this
 * diagram's sibling `.d2css`. `skipSiblingD2css` drops only the sibling.
 * Rules written in the file are not paths.
 */
export function stylesheetPaths(input: StylePassInput): string[] {
  const paths: string[] = [];
  for (const file of input.imports ?? []) paths.push(siblingD2css(file));
  if (input.filename && !input.skipSiblingD2css) paths.push(siblingD2css(input.filename));
  return paths;
}

/**
 * Rules for one diagram: imported `.d2css` files, the sibling `.d2css`,
 * then rules in the file. Nothing is read, so the list is empty.
 */
export function collectRules(board: BoardModel, input: StylePassInput = {}): StyleRule[] {
  return [...rulesFromFiles(stylesheetPaths(input), input.readFile), ...rulesFromSource(board, input.source)];
}

function rulesFromFiles(paths: readonly string[], readFile: ReadFile | undefined): StyleRule[] {
  return [];
}

function rulesFromSource(board: BoardModel, source: string | undefined): StyleRule[] {
  return [];
}
