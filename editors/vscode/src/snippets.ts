import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface SnippetDef {
  prefix: string;
  body: string | string[];
  description: string;
}

/** The snippet files offered in .d2t by the manifest, and in .d2 by a provider. Template snippets use [[...]] and are .d2t only. */
export const D2_SNIPPET_FILES = ["colors.json", "icons.json", "icon-sets.json", "classes.json"];

export function loadSnippets(dir: string, files: string[] = D2_SNIPPET_FILES): SnippetDef[] {
  const out: SnippetDef[] = [];
  for (const file of files) {
    const table = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, SnippetDef>;
    for (const def of Object.values(table)) out.push(def);
  }
  return out;
}

export const snippetBody = (def: SnippetDef): string => (Array.isArray(def.body) ? def.body.join("\n") : def.body);

/** The characters before the cursor that a snippet prefix can match: letters, digits, `_` and `-`. */
export function typedPrefix(textBeforeCursor: string): string {
  return /[\w-]*$/.exec(textBeforeCursor)?.[0] ?? "";
}
