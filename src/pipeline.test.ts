import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import { resolveCalc } from "./calc.ts";
import { confineReader } from "./confine.ts";
import { parseD2 } from "./d2-board.ts";
import { evaluate } from "./evaluate.ts";
import type { ReadFile } from "./imports.ts";
import { applyRules } from "./style-apply.ts";
import { emitStyleBlock } from "./style-block.ts";
import { collectRules, siblingD2css, stylesheetPaths } from "./style-rules.ts";
import { applyStylePass, styledResult } from "./styles.ts";

const root = join(import.meta.dirname, "..");
const bin = join(root, "bin", "d2t.mjs");

/** SHA-256 of each example's compiled D2 before these passes existed. */
const EXAMPLE_SHA256: Record<string, string> = {
  "block-strings.d2t": "08be289ee8e2dea0532fd67238fad421b2ea0140a8e904549f3d1f51948292fa",
  "calc.d2t": "b427f9c82d5d395b196727f1aad7f2568c318bd00dfd110cdbf796e6db434ba6",
  "classes.d2t": "e9608ae0f799c6429ca013f97c717adf69d497b3afffaf460f474dd7a1433834",
  "compose.d2t": "8874508de301ed5c9f85e7da4cbecbc6d27b1b73747c9b0b08732611b1b42083",
  "flat.d2t": "85d0d4fdf582523b5f99ddd317cdcc271b6696c0083538ede819046a390c91d8",
  "import.d2t": "61f0ef1545d0c64444afa1420ebf3d236e81469f0948bee3e59dc85f147ba8d8",
  "paper.d2t": "defeee60ed4ceeaf4f3a71f7bdd6ff76c1b687b94d2af2bc5794f2d1b540563b",
  "params.d2t": "55a6159c9302775631184b5831f4f7e51e8ae840612434c3e083b77f4ee07580",
  "relocate.d2t": "5b38bc7fd7abbb83dfc34f24626d60b27516d5a5ac00b98acb22258ea39aa389",
  "styles.d2t": "4c886640c9221eaa7d9961bd141816848529ebb68a106a8f875992eaaffb912f",
  "template.d2t": "fa8ad821f864208f557ce9670af8ddb003a18de2759cc01cc9419560bf35b41a",
  "templates.d2t": "f93ba9542cdcd7d417410263800dd1edab49c36aca2911e01ecd4edb42cd9ad2",
};

const readFile: ReadFile = (file) => {
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (st.isDirectory()) return { ok: false, reason: "directory" };
    if (!st.isFile()) return { ok: false, reason: "missing" };
    return { ok: true, text: readFileSync(file, "utf8") };
  } catch {
    return { ok: false, reason: "missing" };
  }
};

function run(args: string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", bin, ...args], {
    encoding: "utf8",
    cwd: root,
  });
}

test("calc and style passes do not change example output", () => {
  const dirs = ["examples", join("editors", "vscode", "examples")];
  for (const dir of dirs) {
    const names = readdirSync(join(root, dir)).filter((name) => name.endsWith(".d2t")).sort();
    assert.deepEqual(names, Object.keys(EXAMPLE_SHA256).sort());
    for (const name of names) {
      const filename = join(root, dir, name);
      const source = readFileSync(filename, "utf8");
      const compiled = compile(source, { banner: false, filename, readFile: confineReader(root, readFile) });
      assert.equal(compiled.ok, true, `${dir}/${name} ${JSON.stringify(compiled.diagnostics)}`);
      const input = { filename, source, imports: compiled.imports, readFile: confineReader(root, readFile) };
      const finished = applyStylePass(compiled.d2, input);
      const skipped = applyStylePass(compiled.d2, { ...input, skipSiblingD2css: true });
      assert.equal(finished, compiled.d2, `${dir}/${name}`);
      assert.equal(skipped, finished, `${dir}/${name}`);
      assert.equal(resolveCalc(compiled.d2), compiled.d2, `${dir}/${name}`);
      assert.equal(createHash("sha256").update(finished).digest("hex"), EXAMPLE_SHA256[name], `${dir}/${name}`);
      const plain = run(["compile", filename, "--stdout", "--no-banner"]);
      const flagged = run(["compile", filename, "--stdout", "--no-banner", "--no-sibling-d2css"]);
      assert.equal(flagged.status, plain.status, `${dir}/${name}\n${flagged.stderr}`);
      assert.equal(flagged.stdout, plain.stdout, `${dir}/${name}`);
      if (compiled.templateOnly) assert.equal(plain.stdout, "", name);
      else {
        assert.equal(plain.status, 0, plain.stderr);
        assert.equal(plain.stdout, finished, `${dir}/${name}`);
      }
    }
  }
});

test("stylesheet paths stay beside the diagram and calc is untouched", () => {
  assert.equal(siblingD2css("/d/index.d2"), "/d/index.d2css");
  assert.equal(siblingD2css("/d/index.d2t"), "/d/index.d2css");
  assert.deepEqual(stylesheetPaths({ filename: "/d/index.d2t", imports: ["/d/lib.d2t", "/d/theme.d2t"] }), [
    "/d/lib.d2css",
    "/d/theme.d2css",
    "/d/index.d2css",
  ]);
  assert.deepEqual(stylesheetPaths({ filename: "/d/index.d2", imports: ["/d/lib.d2t"], skipSiblingD2css: true }), ["/d/lib.d2css"]);
  assert.equal(emitStyleBlock("a: A\n", []), "a: A\n");

  const dir = mkdtempSync(join(tmpdir(), "d2t-css-"));
  const filename = join(dir, "index.d2t");
  const source = "app,: App\n";
  writeFileSync(filename, source);
  writeFileSync(join(dir, "index.d2css"), "#app { style.fill: red }\n");
  const compiled = compile(source, { banner: false, filename, readFile });
  const board = parseD2(compiled.d2);
  assert.equal(board.boards[0]?.byPath.has("app"), true);
  const rules = collectRules(board, { filename, source, readFile });
  assert.equal(rules.some((rule) => rule.file === join(dir, "index.d2css") && !rule.error), true);
  assert.equal(applyRules(board, []).length, 0);
  assert.equal(emitStyleBlock(compiled.d2, []), compiled.d2);
  const finished = applyStylePass(compiled.d2, { filename, source, readFile });
  assert.match(finished, /app: \{\n  style: \{\n    fill: red\n/);
  assert.equal(applyStylePass(compiled.d2, { filename: join(dir, "index.d2"), source: compiled.d2, readFile }), finished);
  assert.equal(evaluate("1 + 1", { get: () => undefined }), 2);
});

test("calc, an id selector, and a stray } finish together", { timeout: 5000 }, () => {
  const source = `vars: {
  base: "#336699"
  unit: 4
  accent: |calc darken(\${base}, 10)|
  w: |calc \${unit} * 4|
}
$#a {
  style.fill: \${accent}
}
a: { style.stroke-width: \${w} }
# comment stays a comment
}
`;
  const dir = mkdtempSync(join(tmpdir(), "d2t-mix-"));
  const filename = join(dir, "s.d2t");
  const started = Date.now();
  const compiled = compile(source, { banner: false, filename, readFile });
  const styled = styledResult(compiled, { filename, source, readFile });
  assert.ok(Date.now() - started < 1000, `${Date.now() - started}ms`);
  const messages = styled.diagnostics.map((item) => item.message);
  assert.deepEqual(
    messages.filter((message) => message.includes('unexpected "}"')),
    ['stylesheet: unexpected "}"'],
  );
  assert.equal(messages.some((message) => /unterminated/.test(message)), false);
  assert.match(styled.d2, /accent: "#[0-9a-f]{6}"/);
  assert.match(styled.d2, /w: 16/);
  assert.match(styled.d2, /^a: \{\n  style: \{\n    fill: \$\{accent\}\n/m);
  assert.match(styled.d2, /style\.stroke-width: \$\{w}/);
  assert.equal(styled.d2.includes("$#"), false);
});

test("--help documents --no-sibling-d2css", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--no-sibling-d2css/);
  assert.match(help.stdout, /index\.d2 and index\.d2t both use index\.d2css/);
});
