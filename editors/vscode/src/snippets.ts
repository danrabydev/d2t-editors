import { readFileSync } from "node:fs";
import { join } from "node:path";
import { D2_SNIPPET_FILES, snippetsFromJson, type SnippetDef } from "./snippets-core.ts";

export { D2_SNIPPET_FILES, snippetBody, snippetsFromJson, typedPrefix, type SnippetDef } from "./snippets-core.ts";

export function loadSnippets(dir: string, files: string[] = D2_SNIPPET_FILES): SnippetDef[] {
  const out: SnippetDef[] = [];
  for (const file of files) out.push(...snippetsFromJson(readFileSync(join(dir, file), "utf8")));
  return out;
}
