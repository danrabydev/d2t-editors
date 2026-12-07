import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import { loadImports, parseD2 } from "./d2-board.ts";
import { TEST_D2 } from "./d2-bin.test-util.ts";
import type { ReadFile } from "./imports.ts";
import { applyRules } from "./style-apply.ts";
import { emitStyleBlock } from "./style-block.ts";
import { collectRules, parseSelector } from "./style-rules.ts";
import { applyStylePass, styledResult } from "./styles.ts";

const root = join(import.meta.dirname, "..");
const bin = join(root, "bin", "d2t.mjs");

const readFile: ReadFile = (file) => {
  try {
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

function pass(d2: string, extra: { filename?: string; source?: string; skip?: boolean; imports?: string[] } = {}) {
  return applyStylePass(d2, {
    filename: extra.filename,
    source: extra.source,
    skipSiblingD2css: extra.skip,
    imports: extra.imports,
    readFile,
  });
}

test("selectors parse shape, id, class, combinators, and edges", () => {
  const shape = parseSelector("sql_table");
  assert.equal(shape.ok, true);
  if (shape.ok) assert.deepEqual(shape.selectors[0].bucket, { kind: "shape", value: "sql-table" });
  const hyphen = parseSelector("sql-table");
  assert.equal(hyphen.ok, true);
  if (hyphen.ok) assert.equal(hyphen.selectors[0].bucket.value, "sql-table");

  const id = parseSelector("#app.api");
  assert.equal(id.ok, true);
  if (id.ok) {
    assert.equal(id.selectors[0].kind, "node");
    assert.equal(id.selectors[0].node?.compounds[0].path, "app.api");
    assert.deepEqual(id.selectors[0].bucket, { kind: "path", value: "app.api" });
  }

  const compound = parseSelector("circle.service");
  assert.equal(compound.ok, true);
  if (compound.ok) assert.deepEqual(compound.selectors[0].bucket, { kind: "class", value: "service" });

  const descendant = parseSelector("#app circle");
  assert.equal(descendant.ok, true);
  if (descendant.ok) {
    assert.deepEqual(descendant.selectors[0].node?.combinators, ["descendant"]);
    assert.equal(descendant.selectors[0].bucket.kind, "shape");
  }
  const child = parseSelector("#app > .muted");
  assert.equal(child.ok, true);
  if (child.ok) {
    assert.deepEqual(child.selectors[0].node?.combinators, ["child"]);
    assert.equal(child.selectors[0].bucket.kind, "class");
  }

  const edge = parseSelector("#a -> #b");
  assert.equal(edge.ok, true);
  if (edge.ok && edge.selectors[0].edge) {
    assert.equal(edge.selectors[0].edge.dir, "->");
    assert.equal(edge.selectors[0].edge.index, "*");
    assert.equal(edge.selectors[0].bucket.value, "b");
  }
  for (const [text, dir, index] of [
    ["#a <- #b[0]", "<-", 0],
    ["#a <-> #b[*]", "<->", "*"],
    ["#a -- #b", "--", "*"],
  ] as const) {
    const parsed = parseSelector(text);
    assert.equal(parsed.ok, true, text);
    if (parsed.ok) {
      assert.equal(parsed.selectors[0].edge?.dir, dir);
      assert.equal(parsed.selectors[0].edge?.index, index);
    }
  }

  const list = parseSelector("circle, square");
  assert.equal(list.ok, true);
  if (list.ok) assert.deepEqual(list.selectors.map((item) => item.bucket.value), ["circle", "square"]);
});

test("matching uses the board indexes and leaves missing paths alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-match-"));
  const d2 = `classes: {
  muted: { style.fill: "#eeeeee" }
}
app: App {
  api: API { shape: circle; class: muted }
  db: DB {
    cache: Cache { shape: circle; class: muted }
  }
  log: Log { class: muted }
}
t: T { shape: sql_table }
p -> q: one
p -> q: two
q -> p: back
m <-> n
x -- y
`;
  writeFileSync(
    join(dir, "in.d2css"),
    `#app circle { style.stroke: red }
#app > circle { style.stroke-width: 2 }
.muted { style.opacity: 0.5 }
sql-table { style.fill: orange }
#p -> #q[1] { style.stroke: blue }
#a <- #b { style.stroke: green }
#q -> #p[0] { style.stroke: green }
#m <-> #n { style.stroke: purple }
#x -- #y { style.stroke: black }
#missing { style.fill: red }
`,
  );
  const out = pass(d2, { filename: join(dir, "in.d2") });
  assert.match(out, /^app\.api\.style\.stroke: red$/m);
  assert.match(out, /^app\.db\.cache\.style\.stroke: red$/m);
  assert.match(out, /^app\.api\.style\.stroke-width: 2$/m);
  assert.equal(out.includes("app.db.cache.style.stroke-width"), false);
  assert.match(out, /^app\.api\.style\.opacity: 0\.5$/m);
  assert.match(out, /^app\.db\.cache\.style\.opacity: 0\.5$/m);
  assert.match(out, /^app\.log\.style\.opacity: 0\.5$/m);
  assert.match(out, /^t\.style\.fill: orange$/m);
  assert.match(out, /^\(p -> q\)\[1\]\.style\.stroke: blue$/m);
  assert.equal(out.includes("(p -> q)[0].style.stroke: blue"), false);
  assert.match(out, /^\(q -> p\)\[0\]\.style\.stroke: green$/m);
  assert.match(out, /^\(m <-> n\)\[0\]\.style\.stroke: purple$/m);
  assert.match(out, /^\(x -- y\)\[0\]\.style\.stroke: black$/m);
  assert.equal(out.includes("missing"), false);
});

test("author values beat rules, rules beat classes, and globs win", () => {
  const d2 = `classes: {
  paint: {
    style.fill: blue
    style.stroke: green
  }
}
*.style.opacity: 0.4
a: A { class: paint }
b: B {
  class: paint
  style.fill: red
}
c: C { shape: circle }
d: D
`;
  const dir = mkdtempSync(join(tmpdir(), "d2t-prec-"));
  writeFileSync(
    join(dir, "in.d2css"),
    `rectangle {
  style.fill: yellow
  style.stroke: black
  style.opacity: 1
}
circle { style.fill: white }
`,
  );
  const out = pass(d2, { filename: join(dir, "in.d2") });
  assert.match(out, /^a\.style\.fill: yellow$/m);
  assert.match(out, /^a\.style\.stroke: black$/m);
  assert.equal(out.includes("a.style.opacity"), false);
  assert.equal(out.includes("b.style.fill"), false);
  assert.match(out, /^b\.style\.stroke: black$/m);
  assert.match(out, /^c\.style\.fill: white$/m);
  assert.equal(out.includes("d.style.opacity"), false);
  assert.match(out, /^d\.style\.fill: yellow$/m);

  const nested = `**.style.fill: red
a: A { b: B }
`;
  writeFileSync(join(dir, "nest.d2css"), `rectangle { style.fill: blue }\n`);
  assert.equal(pass(nested, { filename: join(dir, "nest.d2") }), nested);

  const filtered = `*: {
  &shape: circle
  style.fill: red
}
box: { shape: circle }
sq: { shape: square }
`;
  writeFileSync(join(dir, "filt.d2css"), `circle, square { style.fill: blue }\n`);
  const filteredOut = pass(filtered, { filename: join(dir, "filt.d2") });
  assert.equal(filteredOut.includes("box.style.fill"), false);
  assert.match(filteredOut, /^sq\.style\.fill: blue$/m);

  const edges = `a -> b
(* -> *)[*].style.stroke: red
`;
  writeFileSync(join(dir, "edge.d2css"), `#a -> #b { style.stroke: blue }\n`);
  assert.equal(pass(edges, { filename: join(dir, "edge.d2") }), edges);
});

test("a rule cannot write shape or class", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-once-"));
  const filename = join(dir, "app.d2t");
  const source = `stylesheet: {
  circle: { style.fill: red }
  sql-table: { shape: rectangle }
}
app: App {
  api: API { shape: circle }
  t: T { shape: sql_table }
}
`;
  writeFileSync(filename, source);
  const compiled = compile(source, { banner: false, filename, readFile });
  const styled = styledResult(compiled, { filename, source, readFile });
  assert.equal(styled.ok, false);
  assert.match(styled.diagnostics.map((item) => item.message).join("\n"), /cannot set "shape"/);
  const [body, block = ""] = styled.d2.split("# d2t stylesheet\n");
  assert.match(block, /^app\.api\.style\.fill: red$/m);
  assert.equal(block.includes("shape"), false);
  assert.equal(body.includes("stylesheet"), false);
  assert.equal(body.includes("$"), false);
});

test("sibling .d2css is applied, and the skip flag leaves it unread", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-sib-"));
  const filename = join(dir, "index.d2t");
  const source = "app,: App\n";
  writeFileSync(filename, source);
  writeFileSync(join(dir, "index.d2css"), "# comment\n#app {\n  style.fill: \"#ffcc00\"\n}\n");
  writeFileSync(join(dir, "other.d2css"), "#app { style.fill: blue }\n");
  const compiled = compile(source, { banner: false, filename, readFile });
  const styled = pass(compiled.d2, { filename, source });
  const skipped = pass(compiled.d2, { filename, source, skip: true });
  assert.match(styled, /^app\.style\.fill: "#ffcc00"$/m);
  assert.equal(skipped, compiled.d2);
  const plain = run(["compile", filename, "--stdout", "--no-banner"]);
  const flagged = run(["compile", filename, "--stdout", "--no-banner", "--no-sibling-d2css"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /app\.style\.fill: "#ffcc00"/);
  assert.equal(flagged.status, 0, flagged.stderr);
  assert.equal(flagged.stdout.includes("style.fill"), false);
  assert.equal(readFileSync(filename, "utf8"), source);
});

test("imports are data under a prefix, and a partial import keeps that subtree", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-imp-"));
  writeFileSync(
    join(dir, "people.d2"),
    `management: {
  joe: Joe { shape: person; class: lead }
  jan: Jan { shape: person }
  joe -> jan: manages
}
employees: { toby: Toby { shape: person } }
classes: { lead: { style.stroke: gold } }
`,
  );
  writeFileSync(join(dir, "box.d2"), "api: API { shape: hexagon }\n");
  const spread = "...@people.management\ndonuts: Donuts { shape: circle }\n";
  const spreadModel = parseD2(spread);
  loadImports(spreadModel, readFile, join(dir, "main.d2"));
  const names = spreadModel.boards[0].nodes.map((node) => node.path).sort();
  assert.deepEqual(names, ["donuts", "jan", "joe"]);
  assert.equal(spreadModel.boards[0].byPath.get("toby"), undefined);
  assert.equal(spreadModel.boards[0].byPath.get("joe")?.classes.includes("lead"), true);
  assert.deepEqual(
    spreadModel.boards[0].edges.map((edge) => `${edge.from} ${edge.direction} ${edge.to}`),
    ["joe -> jan"],
  );

  const nested = "box: @box\n";
  const nestedModel = parseD2(nested);
  loadImports(nestedModel, readFile, join(dir, "main.d2"));
  assert.equal(nestedModel.boards[0].byPath.get("box.api")?.shape, "hexagon");

  writeFileSync(join(dir, "main.d2css"), `person { style.fill: "#ffcc00" }\n#box.api { style.stroke: red }\n`);
  const spreadOut = pass(spread, { filename: join(dir, "main.d2") });
  assert.match(spreadOut, /^joe\.style\.fill: "#ffcc00"$/m);
  assert.match(spreadOut, /^jan\.style\.fill: "#ffcc00"$/m);
  assert.equal(spreadOut.includes("toby"), false);
  assert.equal(spreadOut.includes("employees"), false);
  assert.match(spreadOut, /^\.\.\.@people\.management$/m);
  const nestedOut = pass(nested, { filename: join(dir, "main.d2") });
  assert.match(nestedOut, /^box\.api\.style\.stroke: red$/m);
  assert.equal(nestedOut.startsWith("box: @box\n"), true);
});

test("rule order is import css, then sibling css, then the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-order-"));
  const lib = join(dir, "lib.d2t");
  const filename = join(dir, "app.d2t");
  writeFileSync(lib, "x,: X\n");
  writeFileSync(join(dir, "lib.d2css"), "#x { style.fill: red }\n");
  writeFileSync(join(dir, "app.d2css"), "#x { style.fill: blue }\n");
  const source = `...@lib.d2t
stylesheet: {
  "#x": { style.fill: green }
}
x,: X
`;
  writeFileSync(filename, source);
  const compiled = compile(source, { banner: false, filename, readFile });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  const out = pass(compiled.d2, { filename, source, imports: compiled.imports });
  assert.match(out, /^x\.style\.fill: green$/m);
  assert.equal(out.includes("style.fill: red"), false);
  assert.equal(out.includes("style.fill: blue"), false);
  const skipped = pass(compiled.d2, { filename, source, imports: compiled.imports, skip: true });
  assert.match(skipped, /^x\.style\.fill: green$/m);
});

test("the bottom block uses absolute paths and zero writes stay identical", () => {
  const same = "a: A { style.fill: red }\n";
  const dir = mkdtempSync(join(tmpdir(), "d2t-zero-"));
  writeFileSync(join(dir, "a.d2css"), "#a { style.fill: blue }\n");
  assert.equal(pass(same, { filename: join(dir, "a.d2") }), same);
  assert.equal(emitStyleBlock(same, []), same);
  const written = emitStyleBlock("a: A\n", [{ target: "a.b", property: "style.fill", value: '"#ffcc00"' }]);
  assert.equal(written, 'a: A\n\n# d2t stylesheet\na.b.style.fill: "#ffcc00"\n');
  const edge = emitStyleBlock("a -> b\n", [{ target: "(a -> b)[0]", property: "style.stroke", value: "red" }]);
  assert.equal(edge, "a -> b\n\n# d2t stylesheet\n(a -> b)[0].style.stroke: red\n");
});

test("layer, scenario, and step boards are skipped", () => {
  const d2 = `a: A { shape: circle }
layers: {
  next: {
    b: B { shape: circle }
  }
}
scenarios: { alt: { c: C { shape: circle } } }
`;
  const dir = mkdtempSync(join(tmpdir(), "d2t-board-"));
  const filename = join(dir, "app.d2t");
  writeFileSync(filename, d2);
  writeFileSync(join(dir, "app.d2css"), "circle { style.fill: red }\n");
  const compiled = compile(d2, { banner: false, filename, readFile });
  const styled = styledResult(compiled, { filename, source: d2, readFile });
  assert.match(styled.d2, /^a\.style\.fill: red$/m);
  assert.equal(styled.d2.includes("b.style"), false);
  assert.equal(styled.d2.includes("c.style"), false);
  const warnings = styled.diagnostics.filter((item) => item.severity === "warning").map((item) => item.message);
  assert.equal(warnings.some((message) => /layer board "layers.next"/.test(message)), true);
  assert.equal(warnings.some((message) => /scenario board "scenarios.alt"/.test(message)), true);
  assert.equal(styled.ok, true);
});

test("$ rules and a plain .d2 file", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-dollar-"));
  const filename = join(dir, "app.d2t");
  const source = `$circle {
  style.stroke: red
}
app: App { shape: circle }
`;
  writeFileSync(filename, source);
  const compiled = compile(source, { banner: false, filename, readFile });
  const styled = styledResult(compiled, { filename, source, readFile });
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.equal(styled.d2.includes("$circle"), false);
  assert.match(styled.d2, /^app\.style\.stroke: red$/m);

  const plain = "stylesheet: S { style.fill: red }\napp: App\n";
  writeFileSync(join(dir, "plain.d2css"), "#app { style.fill: blue }\n");
  const plainOut = pass(plain, { filename: join(dir, "plain.d2"), source: plain });
  assert.match(plainOut, /stylesheet: S \{ style\.fill: red \}/);
  assert.match(plainOut, /^app\.style\.fill: blue$/m);
  assert.equal(plainOut.includes("app.style.fill: red"), false);
});

test("examples/style validates with d2", () => {
  const filename = join(root, "examples", "style", "app.d2t");
  const source = readFileSync(filename, "utf8");
  const before = source;
  const compiled = compile(source, { banner: false, filename, readFile });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  const styled = styledResult(compiled, { filename, source, readFile });
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.match(styled.d2, /^app\.api\.style\.stroke: "#c4552a"$/m);
  assert.match(styled.d2, /^app\.cache\.style\.fill: "#ffcc00"$/m);
  assert.equal(styled.d2.includes("app.db.style.fill"), false);
  assert.match(styled.d2, /^app\.db\.style\.stroke-width: 2$/m);
  assert.match(styled.d2, /^\(app\.api -> app\.db\)\[0\]\.style\.stroke: "#2266aa"$/m);
  assert.equal(readFileSync(filename, "utf8"), before);
  const bare = pass(compiled.d2, { filename, source, skip: true });
  assert.equal(bare, compiled.d2);

  if (!TEST_D2) return;
  const file = join(mkdtempSync(join(tmpdir(), "d2t-val-")), "app.d2");
  writeFileSync(file, styled.d2);
  const validated = spawnSync(TEST_D2, ["validate", "--warn", "overwritten-style", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, validated.stdout + validated.stderr);
  assert.equal(/overwritten|warning/i.test(`${validated.stdout}\n${validated.stderr}`), false);
});

test("imported edges use d2's indexes", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-eidx-"));
  writeFileSync(join(dir, "lib.d2"), "a -> b: imported\n");
  const first = "...@lib\na -> b: local\n";
  const firstModel = parseD2(first);
  loadImports(firstModel, readFile, join(dir, "first.d2"));
  const firstEdges = firstModel.boards[0].edges.filter((edge) => edge.from === "a" && edge.to === "b");
  assert.deepEqual(
    firstEdges.map((edge) => [edge.index, edge.label]),
    [
      [0, "imported"],
      [1, "local"],
    ],
  );
  writeFileSync(join(dir, "first.d2css"), `#a -> #b[0] { style.stroke: "#ff0000" }\n#a -> #b[1] { style.stroke: "#0000ff" }\n`);
  const firstOut = pass(first, { filename: join(dir, "first.d2") });
  assert.match(firstOut, /^\(a -> b\)\[0\]\.style\.stroke: "#ff0000"$/m);
  assert.match(firstOut, /^\(a -> b\)\[1\]\.style\.stroke: "#0000ff"$/m);

  const local = "a -> b: local\n...@lib\n";
  const localModel = parseD2(local);
  loadImports(localModel, readFile, join(dir, "local.d2"));
  const localEdges = localModel.boards[0].edges.filter((edge) => edge.from === "a" && edge.to === "b");
  assert.equal(localEdges.length, 1);
  assert.equal(localEdges[0].index, 0);
  assert.equal(localEdges[0].label, "imported");
  writeFileSync(join(dir, "local.d2css"), `#a -> #b { style.stroke: "#ff0000" }\n`);
  const localOut = pass(local, { filename: join(dir, "local.d2") });
  assert.match(localOut, /^\(a -> b\)\[0\]\.style\.stroke: "#ff0000"$/m);
  assert.equal(localOut.includes("[1]"), false);
  if (TEST_D2) {
    const outputs: Array<[string, string]> = [
      ["first.d2", firstOut],
      ["local.d2", localOut],
    ];
    for (const [name, text] of outputs) {
      const file = join(dir, name);
      writeFileSync(file, text);
      const validated: { status: number | null; stdout: string; stderr: string } = spawnSync(TEST_D2, ["validate", file], {
        encoding: "utf8",
      });
      assert.equal(validated.status, 0, `${name}\n${validated.stdout}\n${validated.stderr}`);
    }
  }
});

test("a rule cannot introduce an object, and sql columns are not shapes", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-obj-"));
  writeFileSync(join(dir, "a.d2css"), `rectangle {\n  extra: hello\n  style.fill: "#0000ff"\n}\n`);
  const out = pass("a: A\n", { filename: join(dir, "a.d2") });
  assert.match(out, /^a\.style\.fill: "#0000ff"$/m);
  assert.equal(out.includes("extra"), false);

  const table = "t: {\n  shape: sql_table\n  id: int { constraint: primary_key }\n}\n";
  writeFileSync(join(dir, "t.d2css"), "rectangle { style.fill: red }\n");
  const tableOut = pass(table, { filename: join(dir, "t.d2") });
  assert.equal(tableOut, table);
});

test("only a bare $selector block is a style rule", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-dollar-keep-"));
  const filename = join(dir, "app.d2t");
  const source = `$price: Price {
  shape: circle
}
$circle: red
app: App
`;
  writeFileSync(filename, source);
  const compiled = compile(source, { banner: false, filename, readFile });
  const styled = styledResult(compiled, { filename, source, readFile });
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.equal(styled.d2, compiled.d2);
  assert.match(styled.d2, /\$price/);
  assert.match(styled.d2, /\$circle/);

  const ruled = `$circle {
  style.stroke: "#ff0000"
}
app: App { shape: circle }
`;
  const ruledFile = join(dir, "ruled.d2t");
  writeFileSync(ruledFile, ruled);
  const ruledCompiled = compile(ruled, { banner: false, filename: ruledFile, readFile });
  const ruledStyled = styledResult(ruledCompiled, { filename: ruledFile, source: ruled, readFile });
  assert.match(ruledStyled.d2, /^app\.style\.stroke: "#ff0000"$/m);
  assert.equal(ruledStyled.d2.includes("$circle"), false);
});

test("d2 folds path case, and import or selector depth cannot overflow the stack", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-case-"));
  writeFileSync(join(dir, "a.d2css"), `#app { style.fill: "#0000ff" }\n`);
  const out = pass("App: One\n", { filename: join(dir, "a.d2") });
  assert.match(out, /^App\.style\.fill: "#0000ff"$/m);
  assert.equal(out.includes("\napp.style"), false);

  let name = "n0.d2";
  writeFileSync(join(dir, name), "x: X\n");
  for (let i = 1; i <= 40; i++) {
    const next = `n${i}.d2`;
    writeFileSync(join(dir, next), `...@n${i - 1}\n`);
    name = next;
  }
  assert.doesNotThrow(() => pass(`...@${name}\n`, { filename: join(dir, "top.d2") }));
  const nested = `${"(".repeat(80)}#a -> #b${")".repeat(80)}`;
  const parsed = parseSelector(nested);
  assert.equal(parsed.ok, false);
});

test("later rules replace earlier ones in one block", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-last-"));
  writeFileSync(join(dir, "a.d2css"), "circle { style.fill: red }\ncircle { style.fill: blue }\n");
  const out = pass("a: A { shape: circle }\n", { filename: join(dir, "a.d2") });
  assert.equal(out, 'a: A { shape: circle }\n\n# d2t stylesheet\na.style.fill: blue\n');
  const model = parseD2("a: A { shape: circle }\n");
  assert.equal(applyRules(model, []).length, 0);
  const rules = collectRules(model, { filename: join(dir, "a.d2"), readFile });
  assert.equal(rules.filter((rule) => !rule.error).length, 2);
});

function compileStyled(source: string, name = "s.d2t") {
  const dir = mkdtempSync(join(tmpdir(), "d2t-fast-"));
  const filename = join(dir, name);
  writeFileSync(filename, source);
  const started = Date.now();
  const compiled = compile(source, { banner: false, filename, readFile });
  const styled = styledResult(compiled, { filename, source, readFile });
  return { styled, ms: Date.now() - started, filename };
}

test("a stray root } finishes and names that brace", { timeout: 3000 }, () => {
  const { styled, ms } = compileStyled("a: A\n}\nb: B\n");
  assert.ok(ms < 1000, `${ms}ms`);
  const messages = styled.diagnostics.map((item) => item.message);
  assert.deepEqual(messages.filter((message) => message.includes('unexpected "}"')), ['stylesheet: unexpected "}"']);
  assert.match(styled.d2, /a: A/);
  assert.match(styled.d2, /b: B/);
});

test("compile does not hang on a stray root }", { timeout: 5000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-hang-"));
  const file = join(dir, "s.d2t");
  writeFileSync(file, "a\n}\n");
  const started = Date.now();
  const result = spawnSync(process.execPath, ["--experimental-strip-types", bin, "compile", file, "--stdout", "--no-banner"], {
    encoding: "utf8",
    timeout: 3000,
    cwd: root,
  });
  assert.ok(Date.now() - started < 3000, "compile hung");
  assert.equal(result.error, undefined);
  assert.match(result.stderr, /unexpected "}"/);
});

test("#id after a combinator matches that element's own key", () => {
  const d2 = `classes: {
  node: { style.fill: "#eeeeee" }
}
a: {
  class: node
  b: {
    c: { class: node }
  }
}
`;
  const dir = mkdtempSync(join(tmpdir(), "d2t-rel-"));
  writeFileSync(
    join(dir, "a.d2css"),
    `.node > #b > .node { style.fill: "#112233" }
.node > * > .node { style.stroke: red }
#b { style.opacity: 0.2 }
#a.b { style.stroke-width: 2 }
`,
  );
  const out = pass(d2, { filename: join(dir, "a.d2") });
  assert.match(out, /^a\.b\.c\.style\.fill: "#112233"$/m);
  assert.match(out, /^a\.b\.c\.style\.stroke: red$/m);
  assert.match(out, /^a\.b\.style\.stroke-width: 2$/m);
  assert.equal(out.includes("opacity"), false);
});

test("$#id is an id selector, and the quoted forms match it", { timeout: 3000 }, () => {
  const source = `$#a.b {
  style.fill: "#112233"
}
"$#a.c": {
  style.stroke: red
}
stylesheet: {
  "#a.d": {
    style.opacity: 0.5
  }
}
# this is a comment
a: {
  b: B
  c: C
  d: D
}
`;
  const { styled, ms } = compileStyled(source);
  assert.ok(ms < 1000, `${ms}ms`);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.equal(styled.d2.includes("$#"), false);
  assert.doesNotMatch(styled.d2, /^stylesheet\b/m);
  assert.match(styled.d2, /^a\.b\.style\.fill: "#112233"$/m);
  assert.match(styled.d2, /^a\.c\.style\.stroke: red$/m);
  assert.match(styled.d2, /^a\.d\.style\.opacity: 0\.5$/m);
});

test("a half-typed $# block finishes with an unterminated block", { timeout: 3000 }, () => {
  const { styled, ms } = compileStyled("$#a.b {\n  style.fill: red\n");
  assert.ok(ms < 1000, `${ms}ms`);
  const messages = styled.diagnostics.map((item) => item.message).join("\n");
  assert.match(messages, /Unterminated block/);
  assert.doesNotMatch(messages, /unterminated variable|unterminated string/);
});
