import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, waitFor } from "../harness.ts";
import { abs, d2Of, diagnosticsOf, exists, isWindows, openDoc, read, replaceAll, write } from "../support.ts";

const TPL = (shape: string) => `vars: {\n  templates: {\n    service: { shape: ${shape} }\n  }\n}\n`;
const MAIN = "...@lib/tpl.d2t\napp,: App {\n  [[service]]\n}\n";

test("a spread merges templates and recompiles importers when the imported file changes on disk", async () => {
  write("lib/tpl.d2t", TPL("hexagon"));
  write("i1.d2t", MAIN.replace("lib/tpl", "lib/tpl"));
  await d2Of("i1.d2t", "hexagon");
  assert.ok(!exists("lib/tpl.d2"), "a templates-only file writes no .d2");
  write("lib/tpl.d2t", TPL("cylinder"));
  await d2Of("i1.d2t", "cylinder");
});

test("an unsaved edit in an imported file recompiles importers", async () => {
  write("lib/tpl.d2t", TPL("hexagon"));
  write("i2.d2t", MAIN);
  await d2Of("i2.d2t", "hexagon");
  const lib = await openDoc("lib/tpl.d2t");
  await replaceAll(lib, TPL("queue"));
  assert.ok(lib.document.isDirty);
  await d2Of("i2.d2t", "queue");
});

test("a missing import and an import cycle are errors on the import line", async () => {
  write("i3.d2t", "...@nope/missing.d2t\napp,: App\n");
  const missing = await waitFor("a diagnostic", () => diagnosticsOf("i3.d2t"), (d) => d.length > 0);
  assert.match(missing[0].message, /no such file/);
  assert.equal(missing[0].range.start.line, 0);
  write("cy/a.d2t", "...@b.d2t\napp,: A\n");
  write("cy/b.d2t", "...@a.d2t\nx,: X\n");
  for (const file of ["cy/a.d2t", "cy/b.d2t"]) {
    const cycle = await waitFor(`a cycle diagnostic on ${file}`, () => diagnosticsOf(file), (d) => d.some((x) => /cycle/i.test(x.message)));
    assert.equal(cycle[0].range.start.line, 0);
  }
});

test("an import outside the workspace folder is refused", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "d2t-outside-"));
  fs.writeFileSync(path.join(outside, "lib.d2t"), TPL("hexagon"));
  const rel = path.relative(abs("."), path.join(outside, "lib.d2t")).split(path.sep).join("/");
  write("i4.d2t", `...@${rel}\napp,: App\n`);
  const found = await waitFor("a diagnostic", () => diagnosticsOf("i4.d2t"), (d) => d.length > 0);
  assert.match(found[0].message, /outside the project folder/);
  assert.ok(!exists("i4.d2") || !read("i4.d2").includes("hexagon"));
});

test("an import through a directory symlink that leaves the workspace is refused", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "d2t-outside-"));
  fs.writeFileSync(path.join(outside, "lib.d2t"), TPL("hexagon"));
  fs.symlinkSync(outside, abs("vendor"), "dir");
  write("i5.d2t", "...@vendor/lib.d2t\napp,: App\n");
  const found = await waitFor("a diagnostic", () => diagnosticsOf("i5.d2t"), (d) => d.length > 0);
  assert.match(found[0].message, /outside the project folder/);
  fs.rmSync(abs("vendor"), { force: true });
}, { skip: isWindows });

test("a symlinked .d2t import is refused", async () => {
  write("real.d2t", TPL("hexagon"));
  fs.symlinkSync(abs("real.d2t"), abs("link.d2t"));
  write("i6.d2t", "...@link.d2t\napp,: App\n");
  const found = await waitFor("a diagnostic", () => diagnosticsOf("i6.d2t"), (d) => d.length > 0);
  assert.match(found[0].message, /symbolic links are not imported/);
  fs.rmSync(abs("link.d2t"), { force: true });
}, { skip: isWindows });

test("d2 imports pass through unchanged", async () => {
  write("shared.d2", "shared: Shared\n");
  write("other.d2", "other: Other\n");
  write("i7.d2t", "...@shared.d2\nbox: @other.d2\napp,: App\n");
  const text = await d2Of("i7.d2t", "app: App");
  assert.match(text, /\.\.\.@shared\.d2/);
  assert.match(text, /box: @other\.d2/);
});

test("deleting and recreating an imported file updates importers", async () => {
  write("lib/del.d2t", TPL("hexagon"));
  write("i8.d2t", MAIN.replace("lib/tpl","lib/del"));
  await d2Of("i8.d2t", "hexagon");
  fs.rmSync(abs("lib/del.d2t"));
  const found = await waitFor("a missing-import diagnostic", () => diagnosticsOf("i8.d2t"), (d) => d.some((x) => /no such file/.test(x.message)));
  assert.ok(found.length > 0);
  write("lib/del.d2t", TPL("cylinder"));
  await d2Of("i8.d2t", "cylinder");
  await waitFor("the diagnostic to clear", () => diagnosticsOf("i8.d2t"), (d) => d.length === 0);
});
