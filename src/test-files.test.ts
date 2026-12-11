import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

function posix(path: string): string {
  return path.split("\\").join("/");
}

/** Every `*.test.ts` under one directory the npm test script already names. */
function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...testFiles(full));
    else if (entry.name.endsWith(".test.ts")) out.push(posix(relative(root, full)));
  }
  return out;
}

test("npm test lists every test file in the directories it runs", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: { test?: string } };
  const listed = (pkg.scripts?.test ?? "")
    .split(/\s+/)
    .filter((part) => part.endsWith(".test.ts"))
    .map((part) => part.replace(/^\.\//, ""));
  const found = [...new Set(listed.map((file) => dirname(file)).flatMap((dir) => testFiles(join(root, dir))))].sort();
  const missing = found.filter((file) => !listed.includes(file));
  assert.deepEqual(missing, [], `add these to the npm test script:\n${missing.join("\n")}`);
});
