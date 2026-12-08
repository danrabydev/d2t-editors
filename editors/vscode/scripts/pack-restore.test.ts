import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { packagedImageUrl } from "../pack.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const readme = join(root, "editors/vscode/README.md");
const version = JSON.parse(readFileSync(join(root, "editors/vscode/package.json"), "utf8")).version;

test("a failed package restores the source README byte for byte", () => {
  const before = readFileSync(readme);
  const result = spawnSync(process.execPath, [join(root, "editors/vscode/pack.mjs")], {
    cwd: root,
    env: { ...process.env, D2T_PACK_FAIL: "1" },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /simulated package failure/);
  assert.deepEqual(readFileSync(readme), before);
});

test("readme image paths reject absolute files and non-https schemes", () => {
  assert.throws(() => packagedImageUrl("/etc/passwd"), /relative path/);
  assert.throws(() => packagedImageUrl("http://example.com/a.gif"), /https URL/);
  assert.throws(() => packagedImageUrl("javascript:alert(1)"), /https URL/);
  assert.equal(
    packagedImageUrl("../../docs/d2t-demo.gif"),
    `https://raw.githubusercontent.com/danrabydev/d2t-editors/v${version}/docs/d2t-demo.gif`,
  );
  assert.equal(packagedImageUrl("https://example.com/a.gif"), null);
});
