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
import { MAX_DECL_DEPTH, collectRules, parseSelector, readStylesheets } from "./style-rules.ts";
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

function sheet(d2: string): string {
  const marker = "# d2t:styles\n";
  const at = d2.indexOf(marker);
  return at < 0 ? "" : d2.slice(at + marker.length);
}

function targetBlock(d2: string, target: string): string {
  const text = sheet(d2);
  const head = `${target}: {\n`;
  let start = text.startsWith(head) ? 0 : text.indexOf(`\n${head}`);
  if (start < 0) return "";
  if (start > 0) start += 1;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return "";
}

function hasWrite(d2: string, target: string, property: string, value: string): boolean {
  const block = targetBlock(d2, target);
  if (!block) return false;
  if (property.startsWith("style.") && property.length > "style.".length) {
    return block.includes(`\n    ${property.slice("style.".length)}: ${value}\n`);
  }
  return block.includes(`\n  ${property}: ${value}\n`);
}

function assertWrite(d2: string, target: string, property: string, value: string): void {
  assert.equal(hasWrite(d2, target, property, value), true, `${target} ${property}: ${value}\n${sheet(d2)}`);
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
  assertWrite(out, "app.api", "style.stroke", "red");
  assertWrite(out, "app.db.cache", "style.stroke", "red");
  assertWrite(out, "app.api", "style.stroke-width", "2");
  assert.equal(hasWrite(out, "app.db.cache", "style.stroke-width", "2"), false);
  assertWrite(out, "app.api", "style.opacity", "0.5");
  assertWrite(out, "app.db.cache", "style.opacity", "0.5");
  assertWrite(out, "app.log", "style.opacity", "0.5");
  assertWrite(out, "t", "style.fill", "orange");
  assertWrite(out, "(p -> q)[1]", "style.stroke", "blue");
  assert.equal(hasWrite(out, "(p -> q)[0]", "style.stroke", "blue"), false);
  assertWrite(out, "(q -> p)[0]", "style.stroke", "green");
  assertWrite(out, "(m <-> n)[0]", "style.stroke", "purple");
  assertWrite(out, "(x -- y)[0]", "style.stroke", "black");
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
  assertWrite(out, "a", "style.fill", "yellow");
  assertWrite(out, "a", "style.stroke", "black");
  assert.equal(hasWrite(out, "a", "style.opacity", "1"), false);
  assert.equal(hasWrite(out, "b", "style.fill", "yellow"), false);
  assertWrite(out, "b", "style.stroke", "black");
  assertWrite(out, "c", "style.fill", "white");
  assert.equal(hasWrite(out, "d", "style.opacity", "1"), false);
  assertWrite(out, "d", "style.fill", "yellow");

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
  assert.equal(hasWrite(filteredOut, "box", "style.fill", "blue"), false);
  assertWrite(filteredOut, "sq", "style.fill", "blue");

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
  const [body, block = ""] = styled.d2.split("# d2t:styles\n");
  assert.equal(hasWrite(styled.d2, "app.api", "style.fill", "red"), true);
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
  assertWrite(styled, "app", "style.fill", '"#ffcc00"');
  assert.equal(skipped, compiled.d2);
  const plain = run(["compile", filename, "--stdout", "--no-banner"]);
  const flagged = run(["compile", filename, "--stdout", "--no-banner", "--no-sibling-d2css"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(hasWrite(plain.stdout, "app", "style.fill", '"#ffcc00"'), true);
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
  assertWrite(spreadOut, "joe", "style.fill", '"#ffcc00"');
  assertWrite(spreadOut, "jan", "style.fill", '"#ffcc00"');
  assert.equal(spreadOut.includes("toby"), false);
  assert.equal(spreadOut.includes("employees"), false);
  assert.match(spreadOut, /^\.\.\.@people\.management$/m);
  const nestedOut = pass(nested, { filename: join(dir, "main.d2") });
  assertWrite(nestedOut, "box.api", "style.stroke", "red");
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
  assertWrite(out, "x", "style.fill", "green");
  assert.equal(hasWrite(out, "x", "style.fill", "red"), false);
  assert.equal(hasWrite(out, "x", "style.fill", "blue"), false);
  const skipped = pass(compiled.d2, { filename, source, imports: compiled.imports, skip: true });
  assertWrite(skipped, "x", "style.fill", "green");
});

test("the bottom block uses absolute paths and zero writes stay identical", () => {
  const same = "a: A { style.fill: red }\n";
  const dir = mkdtempSync(join(tmpdir(), "d2t-zero-"));
  writeFileSync(join(dir, "a.d2css"), "#a { style.fill: blue }\n");
  assert.equal(pass(same, { filename: join(dir, "a.d2") }), same);
  assert.equal(emitStyleBlock(same, []), same);
  const written = emitStyleBlock("a: A\n", [
    { target: "app.api", property: "style.stroke", value: '"#c4552a"' },
    { target: "app.api", property: "style.stroke-width", value: "2" },
    { target: "app.api", property: "label", value: "API" },
    { target: "(app.api -> app.db)[0]", property: "style.stroke", value: '"#2266aa"' },
    { target: "(app.api -> app.db)[0]", property: "source-arrowhead.shape", value: "diamond" },
    { target: "odd.name here", property: "tooltip", value: '"hi"' },
  ]);
  assert.equal(
    written,
    `a: A

# d2t:styles
app.api: {
  style: {
    stroke: "#c4552a"
    stroke-width: 2
  }
  label: API
}
(app.api -> app.db)[0]: {
  style: {
    stroke: "#2266aa"
  }
  source-arrowhead.shape: diamond
}
odd."name here": {
  tooltip: "hi"
}
`,
  );
  assert.equal(written.includes("app: {\n  api:"), false);
  const edge = emitStyleBlock("a -> b\n", [{ target: "(a -> b)[0]", property: "style.stroke", value: "red" }]);
  assert.equal(edge, "a -> b\n\n# d2t:styles\n(a -> b)[0]: {\n  style: {\n    stroke: red\n  }\n}\n");
  const again = emitStyleBlock("a\n", [
    { target: "a", property: "style.fill", value: "red" },
    { target: "b", property: "style.fill", value: "blue" },
    { target: "a", property: "style.fill", value: "green" },
  ]);
  assert.equal(again, "a\n\n# d2t:styles\na: {\n  style: {\n    fill: green\n  }\n}\nb: {\n  style: {\n    fill: blue\n  }\n}\n");
});

test("a root rule styles shapes inside a layer and a scenario", () => {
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
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assertWrite(styled.d2, "a", "style.fill", "red");
  assertWrite(styled.d2, "b", "style.fill", "red");
  assertWrite(styled.d2, "c", "style.fill", "red");
  assert.equal(styled.d2.includes("layers:"), true);
  const layerAt = styled.d2.indexOf("layers:");
  const anchor = styled.d2.indexOf("# d2t:styles");
  assert.ok(anchor >= 0 && anchor < layerAt, styled.d2);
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
  assertWrite(styled.d2, "app", "style.stroke", "red");

  const plain = "stylesheet: S { style.fill: red }\napp: App\n";
  writeFileSync(join(dir, "plain.d2css"), "#app { style.fill: blue }\n");
  const plainOut = pass(plain, { filename: join(dir, "plain.d2"), source: plain });
  assert.match(plainOut, /stylesheet: S \{ style\.fill: red \}/);
  assertWrite(plainOut, "app", "style.fill", "blue");
  assert.equal(hasWrite(plainOut, "app", "style.fill", "red"), false);
});

test("examples/style validates with d2", () => {
  const filename = join(root, "examples", "style", "app.d2t");
  const source = readFileSync(filename, "utf8");
  const before = source;
  const compiled = compile(source, { banner: false, filename, readFile });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  const styled = styledResult(compiled, { filename, source, readFile });
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assertWrite(styled.d2, "app.api", "style.stroke", '"#c4552a"');
  assertWrite(styled.d2, "app.cache", "style.fill", '"#ffcc00"');
  assert.equal(hasWrite(styled.d2, "app.db", "style.fill", '"#ffcc00"'), false);
  assertWrite(styled.d2, "app.db", "style.stroke-width", "2");
  assertWrite(styled.d2, "(app.api -> app.db)[0]", "style.stroke", '"#2266aa"');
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
  assertWrite(firstOut, "(a -> b)[0]", "style.stroke", '"#ff0000"');
  assertWrite(firstOut, "(a -> b)[1]", "style.stroke", '"#0000ff"');

  const local = "a -> b: local\n...@lib\n";
  const localModel = parseD2(local);
  loadImports(localModel, readFile, join(dir, "local.d2"));
  const localEdges = localModel.boards[0].edges.filter((edge) => edge.from === "a" && edge.to === "b");
  assert.equal(localEdges.length, 1);
  assert.equal(localEdges[0].index, 0);
  assert.equal(localEdges[0].label, "imported");
  writeFileSync(join(dir, "local.d2css"), `#a -> #b { style.stroke: "#ff0000" }\n`);
  const localOut = pass(local, { filename: join(dir, "local.d2") });
  assertWrite(localOut, "(a -> b)[0]", "style.stroke", '"#ff0000"');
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
  assertWrite(out, "a", "style.fill", '"#0000ff"');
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
  assertWrite(ruledStyled.d2, "app", "style.stroke", '"#ff0000"');
  assert.equal(ruledStyled.d2.includes("$circle"), false);
});

test("many interpolations on one line are read in linear time", () => {
  const n = 20_000;
  const value = "${a}".repeat(n);
  const css = `circle { link: ${value} }\n`;
  const start = performance.now();
  const got = readStylesheets([{ file: "sheet.d2css", origin: "sibling" }], () => ({ ok: true, text: css }));
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1000, `${elapsed.toFixed(0)}ms`);
  assert.equal(got.rules[0]?.declarations[0]?.value, value);
  assert.equal(got.rules[0]?.error, undefined);
});

test("declaration nesting past the cap does not overflow the stack", () => {
  const nest = (levels: number, value: string) => {
    let body = `style.fill: ${value}\n`;
    for (let i = 0; i < levels; i++) body = `a: {\n${body}}`;
    return `circle {\n${body}}\n`;
  };
  const read = (text: string) => readStylesheets([{ file: "sheet.d2css", origin: "sibling" }], () => ({ ok: true, text }));
  const deep = read(nest(4_000, "red"));
  assert.equal(deep.rules.some((rule) => rule.error?.includes("block nesting exceeds")), true);
  assert.equal(deep.rules.some((rule) => rule.declarations.some((decl) => decl.value === "red")), false);
  const url = read("circle { link: https://example.com/a:b }\n");
  assert.equal(url.rules[0]?.declarations[0]?.value, "https://example.com/a:b");
  const held = read(nest(MAX_DECL_DEPTH, "blue"));
  assert.equal(held.rules[0]?.error, undefined);
  assert.equal(held.rules[0]?.declarations.some((decl) => decl.value === "blue"), true);
});

test("d2 folds path case, and import or selector depth cannot overflow the stack", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-case-"));
  writeFileSync(join(dir, "a.d2css"), `#app { style.fill: "#0000ff" }\n`);
  const out = pass("App: One\n", { filename: join(dir, "a.d2") });
  assertWrite(out, "App", "style.fill", '"#0000ff"');
  assert.equal(sheet(out).includes("\napp:"), false);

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

test("a sheet var is a default and the diagram replaces it", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-sheet-var-"));
  const filename = join(dir, "app.d2t");
  const source = `vars: {
  ink: red
  gap: 3
  team: {
    lead: {
      name: Ann
    }
  }
  box: {
    __proto__: safe
  }
}
x: X { shape: circle }
`;
  writeFileSync(filename, source);
  writeFileSync(
    join(dir, "app.d2css"),
    `vars: {
  ink: blue
  gap: 1
  extra: 4
}
circle {
  style.fill: \${ink}
  style.stroke-width: |calc \${gap} * 2|
  label: \${team.lead.name}
  tooltip: \${box.__proto__}
  link: \${extra}
}
`,
  );
  const compiled = compile(source, { banner: false, filename, readFile });
  const styled = styledResult(compiled, { filename, source, readFile });
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assertWrite(styled.d2, "x", "style.fill", "red");
  assertWrite(styled.d2, "x", "style.stroke-width", "6");
  assertWrite(styled.d2, "x", "label", "Ann");
  assertWrite(styled.d2, "x", "tooltip", "safe");
  assertWrite(styled.d2, "x", "link", "4");
  assert.equal((Object.prototype as { polluted?: string }).polluted, undefined);

  const omitted = `vars: {\n  gap: 3\n}\nx: X { shape: circle }\n`;
  const omittedFile = join(dir, "omit.d2t");
  writeFileSync(omittedFile, omitted);
  writeFileSync(join(dir, "omit.d2css"), "vars: {\n  ink: blue\n}\ncircle {\n  style.fill: ${ink}\n}\n");
  const omittedStyled = styledResult(compile(omitted, { banner: false, filename: omittedFile, readFile }), {
    filename: omittedFile,
    source: omitted,
    readFile,
  });
  assert.equal(omittedStyled.ok, true, JSON.stringify(omittedStyled.diagnostics));
  assertWrite(omittedStyled.d2, "x", "style.fill", "blue");
});

test("an unknown sheet var names the var and the sheet line", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-sheet-miss-"));
  const filename = join(dir, "app.d2t");
  const source = "x: X { shape: circle }\n";
  writeFileSync(filename, source);
  writeFileSync(join(dir, "app.d2css"), "circle {\n  style.fill: ${missing}\n}\n");
  const styled = styledResult(compile(source, { banner: false, filename, readFile }), { filename, source, readFile });
  assert.equal(styled.ok, false);
  assert.ok(
    styled.diagnostics.some(
      (d) => d.message.includes('Unknown var "missing"') && d.message.includes("app.d2css") && d.message.includes(":2:"),
    ),
    JSON.stringify(styled.diagnostics),
  );
});

test("later sheet defaults replace earlier ones, and the diagram still wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-sheet-order-"));
  const filename = join(dir, "app.d2t");
  writeFileSync(join(dir, "a.d2css"), "vars: {\n  gap: 1\n}\ncircle {\n  style.opacity: ${gap}\n}\n");
  writeFileSync(join(dir, "b.d2css"), "vars: {\n  gap: 9\n}\ncircle {\n  style.stroke-width: ${gap}\n}\n");
  const source = "stylesheet: @a.d2css\nstylesheet: @b.d2css\nx: X { shape: circle }\n";
  writeFileSync(filename, source);
  const styled = styledResult(compile(source, { banner: false, filename, readFile }), { filename, source, readFile });
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assertWrite(styled.d2, "x", "style.opacity", "9");
  assertWrite(styled.d2, "x", "style.stroke-width", "9");

  const owned = "vars: {\n  gap: 4\n}\nstylesheet: @a.d2css\nstylesheet: @b.d2css\nx: X { shape: circle }\n";
  const ownedFile = join(dir, "owned.d2t");
  writeFileSync(ownedFile, owned);
  const ownedStyled = styledResult(compile(owned, { banner: false, filename: ownedFile, readFile }), {
    filename: ownedFile,
    source: owned,
    readFile,
  });
  assert.equal(ownedStyled.ok, true, JSON.stringify(ownedStyled.diagnostics));
  assertWrite(ownedStyled.d2, "x", "style.opacity", "4");
  assertWrite(ownedStyled.d2, "x", "style.stroke-width", "4");
});

test("a sheet calc that is too long names the sheet", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-sheet-cap-"));
  const filename = join(dir, "app.d2t");
  const source = "x: X { shape: circle }\n";
  writeFileSync(filename, source);
  const expr = `1${" + 1".repeat(400)}`;
  writeFileSync(join(dir, "app.d2css"), `circle {\n  style.opacity: |calc ${expr}|\n}\n`);
  const styled = styledResult(compile(source, { banner: false, filename, readFile }), { filename, source, readFile });
  assert.equal(styled.ok, false);
  assert.ok(
    styled.diagnostics.some((d) => d.message.includes("exceeds 1000") && d.message.includes("app.d2css")),
    JSON.stringify(styled.diagnostics),
  );

  const deep = `a${".b".repeat(40)}`;
  writeFileSync(join(dir, "deep.d2css"), `circle {\n  label: \${${deep}}\n}\n`);
  const deepFile = join(dir, "deep.d2t");
  const deepSource = "x: X { shape: circle }\n";
  writeFileSync(deepFile, deepSource);
  const deepStyled = styledResult(compile(deepSource, { banner: false, filename: deepFile, readFile }), {
    filename: deepFile,
    source: deepSource,
    readFile,
  });
  assert.equal(deepStyled.ok, false);
  assert.ok(
    deepStyled.diagnostics.some((d) => d.message.includes("exceeds 32") && d.message.includes("deep.d2css")),
    JSON.stringify(deepStyled.diagnostics),
  );
});

test("a partial sheet splice quotes newlines and quotes", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-sheet-splice-"));
  const filename = join(dir, "app.d2t");
  const source = "x: X { shape: circle }\n";
  writeFileSync(filename, source);
  writeFileSync(
    join(dir, "app.d2css"),
    [
      "vars: {",
      "  tone: blue",
      '  note: "hello\\"',
      '  style.opacity: 0"',
      "}",
      "circle {",
      "  style.fill: x ${tone}",
      "  label: pre ${note} tail",
      '  tooltip: "pre ${note} tail"',
      "}",
      "",
    ].join("\n"),
  );
  const styled = styledResult(compile(source, { banner: false, filename, readFile }), { filename, source, readFile });
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assertWrite(styled.d2, "x", "style.fill", "x blue");
  const escaped = '"hello\\"\\n  style.opacity: 0"';
  assertWrite(styled.d2, "x", "label", `pre ${escaped} tail`);
  assertWrite(styled.d2, "x", "tooltip", `"pre hello\\"\\n  style.opacity: 0 tail"`);
  assert.equal(/\n[ \t]*opacity:[ \t]*0/.test(sheet(styled.d2)), false, sheet(styled.d2));
});

test("a sheet default chain stops at depth 32 and a cycle names the vars", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-sheet-depth-"));
  const source = "x: X { shape: circle }\n";

  const chain = (top: number) => {
    const lines = ["vars: {"];
    for (let n = top; n >= 1; n--) lines.push(`  v${n}: \${v${n - 1}}`);
    lines.push("  v0: ok", "}", "circle {", `  label: \${v${top}}`, "}");
    return lines.join("\n");
  };
  const okFile = join(dir, "ok.d2t");
  writeFileSync(okFile, source);
  writeFileSync(join(dir, "ok.d2css"), chain(31));
  const okStyled = styledResult(compile(source, { banner: false, filename: okFile, readFile }), {
    filename: okFile,
    source,
    readFile,
  });
  assert.equal(okStyled.ok, true, JSON.stringify(okStyled.diagnostics));
  assertWrite(okStyled.d2, "x", "label", "ok");

  const deepFile = join(dir, "deep.d2t");
  writeFileSync(deepFile, source);
  writeFileSync(join(dir, "deep.d2css"), chain(32));
  const deep = styledResult(compile(source, { banner: false, filename: deepFile, readFile }), {
    filename: deepFile,
    source,
    readFile,
  });
  assert.equal(deep.ok, false);
  assert.ok(
    deep.diagnostics.some(
      (d) => d.message.includes('Var "v0" nesting exceeds 32') && d.message.includes("deep.d2css") && d.message.includes(":34:"),
    ),
    JSON.stringify(deep.diagnostics),
  );

  const shallowFile = join(dir, "shallow.d2t");
  writeFileSync(shallowFile, source);
  let shallow = "vars: {\n  u0: ok\n";
  for (let n = 1; n <= 40; n++) shallow += `  u${n}: \${u${n - 1}}\n`;
  shallow += "}\ncircle {\n  label: ${u40}\n}\n";
  writeFileSync(join(dir, "shallow.d2css"), shallow);
  const shallowStyled = styledResult(compile(source, { banner: false, filename: shallowFile, readFile }), {
    filename: shallowFile,
    source,
    readFile,
  });
  assert.equal(shallowStyled.ok, true, JSON.stringify(shallowStyled.diagnostics));
  assertWrite(shallowStyled.d2, "x", "label", "ok");

  const cycleFile = join(dir, "cycle.d2t");
  writeFileSync(cycleFile, source);
  writeFileSync(join(dir, "cycle.d2css"), "vars: {\n  a: ${b}\n  b: ${a}\n}\ncircle {\n  label: ${a}\n}\n");
  const cycle = styledResult(compile(source, { banner: false, filename: cycleFile, readFile }), {
    filename: cycleFile,
    source,
    readFile,
  });
  assert.equal(cycle.ok, false);
  assert.ok(
    cycle.diagnostics.some(
      (d) => d.message.includes("Var cycle: a → b → a") && d.message.includes("cycle.d2css") && d.message.includes(":2:"),
    ),
    JSON.stringify(cycle.diagnostics),
  );
});

test("sheet substitutions share the expansion and output budgets", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-sheet-budget-"));
  const source = "x: X { shape: circle }\n";
  const manyFile = join(dir, "many.d2t");
  writeFileSync(manyFile, source);
  writeFileSync(join(dir, "many.d2css"), `vars: {\n  a: x\n}\ncircle {\n  label: ${"${a}".repeat(10_001)}\n}\n`);
  const many = styledResult(compile(source, { banner: false, filename: manyFile, readFile }), {
    filename: manyFile,
    source,
    readFile,
  });
  assert.equal(many.ok, false);
  assert.ok(
    many.diagnostics.some((d) => d.message.includes("Expansions exceed 10000") && d.message.includes("many.d2css")),
    JSON.stringify(many.diagnostics),
  );

  const wideFile = join(dir, "wide.d2t");
  writeFileSync(wideFile, source);
  writeFileSync(join(dir, "wide.d2css"), `vars: {\n  a: ${"y".repeat(600_000)}\n}\ncircle {\n  label: \${a}\${a}\n}\n`);
  const wide = styledResult(compile(source, { banner: false, filename: wideFile, readFile }), {
    filename: wideFile,
    source,
    readFile,
  });
  assert.equal(wide.ok, false);
  assert.ok(
    wide.diagnostics.some((d) => d.message.includes("Expanded output exceeds 1000000 bytes") && d.message.includes("wide.d2css")),
    JSON.stringify(wide.diagnostics),
  );
});

test("later rules replace earlier ones in one block", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-last-"));
  writeFileSync(join(dir, "a.d2css"), "circle { style.fill: red }\ncircle { style.fill: blue }\n");
  const out = pass("a: A { shape: circle }\n", { filename: join(dir, "a.d2") });
  assert.equal(out, "a: A { shape: circle }\n\n# d2t:styles\na: {\n  style: {\n    fill: blue\n  }\n}\n");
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
  assertWrite(out, "a.b.c", "style.fill", '"#112233"');
  assertWrite(out, "a.b.c", "style.stroke", "red");
  assertWrite(out, "a.b", "style.stroke-width", "2");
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
  assertWrite(styled.d2, "a.b", "style.fill", '"#112233"');
  assertWrite(styled.d2, "a.c", "style.stroke", "red");
  assertWrite(styled.d2, "a.d", "style.opacity", "0.5");
});

test("a half-typed $# block finishes with an unterminated block", { timeout: 3000 }, () => {
  const { styled, ms } = compileStyled("$#a.b {\n  style.fill: red\n");
  assert.ok(ms < 1000, `${ms}ms`);
  const messages = styled.diagnostics.map((item) => item.message).join("\n");
  assert.match(messages, /Unterminated block/);
  assert.doesNotMatch(messages, /unterminated variable|unterminated string/);
});

test("a class selector styles connections and skips shape-only fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-class-edge-"));
  const d2 = `direction: right
a -> b: { class: [Flow; hot] }
wrap: {
  c -> d: { class: flow }
}
e -> f: { class: flow }
m <-> n: { class: flow }
x -- y: { class: FLOW }
box: Box { class: Flow }
only: Only { class: hot }
plain: Plain
plain -> box
`;
  writeFileSync(
    join(dir, "in.d2css"),
    `.flow {
  style.stroke: red
  style.opacity: 0.5
  label: hi
  label.near: outside
  tooltip: tip
  link: https://example.com
  icon: https://example.com/a.svg
  width: 100
  height: 40
  top: 1
  left: 2
  near: top-center
  direction: right
  constraint: left
  grid-rows: 1
  grid-columns: 2
  grid-gap: 3
  vertical-gap: 4
  horizontal-gap: 5
  extra: no
}
.flow.hot { style.stroke-width: 2 }
`,
  );
  const out = pass(d2, { filename: join(dir, "in.d2") });
  for (const target of ["(a -> b)[0]", "(wrap.c -> wrap.d)[0]", "(e -> f)[0]", "(m <-> n)[0]", "(x -- y)[0]"]) {
    assertWrite(out, target, "style.stroke", "red");
    assertWrite(out, target, "label", "hi");
    assertWrite(out, target, "label.near", "outside");
    assertWrite(out, target, "tooltip", "tip");
    assertWrite(out, target, "link", "https://example.com");
    assertWrite(out, target, "icon", "https://example.com/a.svg");
    for (const field of ["width", "height", "top", "left", "near", "direction", "constraint", "grid-rows", "grid-columns", "grid-gap", "vertical-gap", "horizontal-gap", "extra"]) {
      assert.equal(targetBlock(out, target).includes(`\n  ${field}:`), false, `${target} ${field}`);
    }
  }
  assertWrite(out, "(a -> b)[0]", "style.stroke-width", "2");
  assert.equal(hasWrite(out, "(e -> f)[0]", "style.stroke-width", "2"), false);
  assertWrite(out, "box", "style.stroke", "red");
  assertWrite(out, "box", "width", "100");
  assertWrite(out, "box", "grid-rows", "1");
  assert.equal(hasWrite(out, "only", "style.stroke", "red"), false);
  assert.equal(targetBlock(out, "(plain -> box)[0]"), "");
  assert.equal(out.includes("extra:"), false);

  writeFileSync(join(dir, "mix.d2css"), `.flow { style.stroke: red }\n.flow { style.stroke: blue }\n`);
  const mixed = `s: S { class: flow }\na -> b: { class: flow }\n`;
  const mixedOut = pass(mixed, { filename: join(dir, "mix.d2") });
  assertWrite(mixedOut, "s", "style.stroke", "blue");
  assertWrite(mixedOut, "(a -> b)[0]", "style.stroke", "blue");
  assert.equal(sheet(mixedOut).indexOf("s: {"), sheet(mixedOut).lastIndexOf("s: {"));

  writeFileSync(join(dir, "order.d2css"), `.one { style.fill: red }\n.two { style.fill: blue }\n.one { style.fill: green }\n`);
  const ordered = pass(`s: S { class: one }\na -> b: { class: one }\nt: T { class: two }\n`, { filename: join(dir, "order.d2") });
  const orderedSheet = sheet(ordered);
  assert.ok(orderedSheet.indexOf("s: {") < orderedSheet.indexOf("(a -> b)[0]: {"));
  assert.ok(orderedSheet.indexOf("(a -> b)[0]: {") < orderedSheet.indexOf("t: {"));
  assertWrite(ordered, "s", "style.fill", "green");
  assertWrite(ordered, "(a -> b)[0]", "style.fill", "green");
  assertWrite(ordered, "t", "style.fill", "blue");

  writeFileSync(
    join(dir, "guard.d2css"),
    `.flow { style.stroke: red; style.opacity: 0.5 }\n`,
  );
  const guarded = `a -> b: {\n  class: flow\n  style.stroke: green\n}\nbox: Box { class: flow }\n`;
  const guardedOut = pass(guarded, { filename: join(dir, "guard.d2") });
  assert.equal(hasWrite(guardedOut, "(a -> b)[0]", "style.stroke", "red"), false);
  assertWrite(guardedOut, "(a -> b)[0]", "style.opacity", "0.5");
  assertWrite(guardedOut, "box", "style.stroke", "red");

  const globbed = `(* -> *)[*].style.stroke: black\na -> b: { class: flow }\nbox: Box { class: flow }\n`;
  writeFileSync(join(dir, "glob.d2css"), `.flow { style.stroke: red; style.opacity: 0.4 }\n`);
  const globOut = pass(globbed, { filename: join(dir, "glob.d2") });
  assert.equal(hasWrite(globOut, "(a -> b)[0]", "style.stroke", "red"), false);
  assertWrite(globOut, "(a -> b)[0]", "style.opacity", "0.4");
  assertWrite(globOut, "box", "style.stroke", "red");

  const nodeGlob = `*.style.stroke: black\na -> b: { class: flow }\nbox: Box { class: flow }\n`;
  writeFileSync(join(dir, "nglob.d2css"), `.flow { style.stroke: blue }\n`);
  const nodeGlobOut = pass(nodeGlob, { filename: join(dir, "nglob.d2") });
  assert.equal(hasWrite(nodeGlobOut, "box", "style.stroke", "blue"), false);
  assertWrite(nodeGlobOut, "(a -> b)[0]", "style.stroke", "blue");

  writeFileSync(
    join(dir, "skip.d2css"),
    `* { style.fill: "#eeeeee" }
#wrap.box { style.stroke: black }
.flow > .flow { style.opacity: 0.2 }
circle.flow { style.stroke-dash: 3 }
#wrap .flow { style.font-size: 12 }
`,
  );
  const skipped = `wrap: {
  box: Box { class: flow; shape: circle }
  a -> b: { class: flow }
}
`;
  const skippedOut = pass(skipped, { filename: join(dir, "skip.d2") });
  assertWrite(skippedOut, "wrap.box", "style.fill", '"#eeeeee"');
  assertWrite(skippedOut, "wrap.box", "style.stroke", "black");
  assert.equal(targetBlock(skippedOut, "(wrap.a -> wrap.b)[0]"), "");

  writeFileSync(join(dir, "arrow.d2css"), `.flow -> .hot { style.stroke: purple }\n`);
  const arrow = `a: A { class: flow }\nb: B { class: hot }\na -> b\nc -> d: { class: flow }\n`;
  const arrowOut = pass(arrow, { filename: join(dir, "arrow.d2") });
  assertWrite(arrowOut, "(a -> b)[0]", "style.stroke", "purple");
  assert.equal(targetBlock(arrowOut, "(c -> d)[0]"), "");

  if (!TEST_D2) return;
  const file = join(dir, "valid.d2");
  writeFileSync(file, mixedOut);
  const validated = spawnSync(TEST_D2, ["validate", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, validated.stdout + validated.stderr);
});

test("later writes stay on the first target and sort later inside it", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-group-"));
  writeFileSync(
    join(dir, "a.d2css"),
    `circle {
  style.stroke: red
  label: Box
  style.fill: white
}
circle { style.stroke: blue }
`,
  );
  const out = pass("a: A { shape: circle }\n", { filename: join(dir, "a.d2") });
  assert.equal(
    sheet(out),
    `a: {
  label: Box
  style: {
    fill: white
    stroke: blue
  }
}
`,
  );
});
