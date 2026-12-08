import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import { confineReader } from "./confine.ts";
import { TEST_D2 } from "./d2-bin.test-util.ts";
import type { ReadFile } from "./imports.ts";
import { styledResult } from "./styles.ts";

const readFile: ReadFile = (file) => {
  try {
    return { ok: true, text: readFileSync(file, "utf8") };
  } catch {
    return { ok: false, reason: "missing" };
  }
};

function dirOf(name: string): string {
  return mkdtempSync(join(tmpdir(), `d2t-${name}-`));
}

function style(source: string, filename: string, reader: ReadFile = readFile) {
  const compiled = compile(source, { banner: false, filename, readFile: reader });
  return styledResult(compiled, { filename, source, readFile: reader });
}

function warnings(result: { diagnostics: { severity: string; message: string }[] }): string[] {
  return result.diagnostics.filter((item) => item.severity === "warning").map((item) => item.message);
}

function hasBlock(d2: string, target: string, property: string, value: string): boolean {
  const needle = property.startsWith("style.")
    ? `${property.slice("style.".length)}: ${value}`
    : `${property}: ${value}`;
  const head = `${target}: {`;
  let from = 0;
  while (from < d2.length) {
    const at = d2.indexOf(head, from);
    if (at < 0) return false;
    const end = d2.indexOf("\n}", at);
    const block = d2.slice(at, end < 0 ? d2.length : end);
    if (block.includes(needle)) return true;
    from = at + head.length;
  }
  return false;
}

function boardSvg(text: string, target: string): string {
  assert.ok(TEST_D2, "d2 is required");
  const dir = dirOf("d2");
  const file = join(dir, "in.d2");
  writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
  const svg = join(dir, "out.svg");
  const run = spawnSync(TEST_D2, [file, svg, "--pad", "0", "--theme", "0", "--target", target], { encoding: "utf8" });
  assert.equal(run.status, 0, `${target}\n${run.stdout}\n${run.stderr}\n${text}`);
  return readFileSync(svg, "utf8");
}

function paints(svg: string, hex: string): boolean {
  return svg.toLowerCase().includes(hex.toLowerCase());
}

test("stylesheet imports: several, commented, relative, duplicate, and a rule block", () => {
  const dir = dirOf("imp");
  mkdirSync(join(dir, "theme"));
  writeFileSync(join(dir, "theme", "a.d2css"), `circle { style.fill: "#aa0000" }\n`);
  writeFileSync(join(dir, "theme", "b.d2css"), `circle { style.stroke: "#00aa00" }\n`);
  writeFileSync(join(dir, "theme", "a.d2css"), `circle { style.fill: "#aa0000" }\n`);
  const source = `# stylesheet: @theme/missing-comment.d2css
stylesheet: @theme/a.d2css
stylesheet: @theme/b.d2css
stylesheet: @theme/a.d2css
stylesheet: {
  circle: { style.opacity: 0.4 }
}
a: A { shape: circle }
`;
  const filename = join(dir, "app.d2t");
  writeFileSync(filename, source);
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  const uncommented = styled.d2.replace(/#.+$/gm, "");
  assert.equal(uncommented.includes("stylesheet"), false, styled.d2);
  assert.equal(uncommented.includes("@theme"), false, styled.d2);
  assert.equal(hasBlock(styled.d2, "a", "style.fill", '"#aa0000"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "a", "style.stroke", '"#00aa00"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "a", "style.opacity", "0.4"), true, styled.d2);
  assert.equal(warnings(styled).some((item) => item.includes("missing-comment")), false);
  assert.ok(styled.dependencies.includes(join(dir, "theme", "a.d2css")));
  assert.ok(styled.dependencies.includes(join(dir, "theme", "b.d2css")));
});

test("a missing stylesheet warns, and one outside the project is refused", () => {
  const dir = dirOf("miss");
  const outside = dirOf("out");
  writeFileSync(join(outside, "nope.d2css"), `circle { style.fill: "#aa0000" }\n`);
  const source = `stylesheet: @missing.d2css
stylesheet: @${join(outside, "nope.d2css")}
a: A { shape: circle }
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename, confineReader(dir, readFile));
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  const text = warnings(styled).join("\n");
  assert.match(text, /no such file/);
  assert.match(text, /outside the project folder/);
  assert.equal(styled.d2.includes("stylesheet"), false);
  assert.equal(hasBlock(styled.d2, "a", "style.fill", '"#aa0000"'), false, styled.d2);
});

test("a stylesheet import inside a board is stripped, and a .d2css file cannot import", () => {
  const dir = dirOf("inboard");
  writeFileSync(join(dir, "scene.d2css"), `circle { style.fill: "#0000aa" }\n`);
  writeFileSync(join(dir, "bad.d2css"), `stylesheet: @other.d2css\ncircle { style.fill: red }\n`);
  const source = `a: A { shape: circle }
scenarios: {
  s: {
    stylesheet: @scene.d2css
    b: B { shape: circle }
  }
}
stylesheet: @bad.d2css
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.equal(styled.d2.includes("stylesheet:"), false, styled.d2);
  assert.equal(styled.d2.includes("@scene"), false, styled.d2);
  assert.equal(hasBlock(styled.d2, "b", "style.fill", '"#0000aa"'), true, styled.d2);
  assert.equal(styled.diagnostics.some((item) => item.severity === "error" && item.message.includes("cannot import")), true);
});

test("cascade order is import sibling, explicit import, own sibling, then inline", () => {
  const dir = dirOf("order");
  writeFileSync(join(dir, "lib.d2t"), "x: X { shape: circle }\n");
  writeFileSync(join(dir, "lib.d2css"), `circle { style.fill: "#111111" }\n`);
  writeFileSync(join(dir, "explicit.d2css"), `circle { style.fill: "#222222" }\n`);
  writeFileSync(join(dir, "app.d2css"), `circle { style.fill: "#333333" }\n`);
  const source = `...@lib.d2t
stylesheet: @explicit.d2css
stylesheet: {
  circle: { style.fill: "#444444" }
}
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.equal(hasBlock(styled.d2, "x", "style.fill", '"#444444"'), true, styled.d2);
});

test("stylesheets follow D2 inheritance into layers and do not leak back", () => {
  const dir = dirOf("layer");
  writeFileSync(join(dir, "app.d2css"), `circle { style.fill: "#aa0000" }\n`);
  writeFileSync(join(dir, "one.d2css"), `circle { style.stroke: "#00aa00" }\n`);
  const source = `root: R { shape: circle }
layers: {
  one: {
    stylesheet: @one.d2css
    a: A { shape: circle }
  }
  two: {
    b: B { shape: circle }
  }
}
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.equal(hasBlock(styled.d2, "root", "style.fill", '"#aa0000"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "root", "style.stroke", '"#00aa00"'), false, styled.d2);
  assert.equal(hasBlock(styled.d2, "a", "style.fill", '"#aa0000"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "a", "style.stroke", '"#00aa00"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "b", "style.fill", '"#aa0000"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "b", "style.stroke", '"#00aa00"'), false, styled.d2);
  const layersAt = styled.d2.indexOf("layers:");
  const anchor = styled.d2.indexOf("# d2t:styles");
  assert.ok(anchor >= 0 && anchor < layersAt, styled.d2);
  if (TEST_D2) {
    assert.equal(paints(boardSvg(styled.d2, ""), "#aa0000"), true);
    assert.equal(paints(boardSvg(styled.d2, "layers.one"), "#aa0000"), true);
    assert.equal(paints(boardSvg(styled.d2, "layers.one"), "#00aa00"), true);
    assert.equal(paints(boardSvg(styled.d2, "layers.two"), "#00aa00"), false);
  }
});

test("a scenario diffs against its base, and an added class or child changes the match", () => {
  const dir = dirOf("scen");
  writeFileSync(join(dir, "app.d2css"), `.hot { style.fill: "#aa0000" }\ncircle { style.stroke: "#0000aa" }\n`);
  const source = `a: A { class: hot }
box: Box
scenarios: {
  same: {}
  added: {
    a.class: quiet
    box.b: B { shape: circle }
  }
}
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.equal(hasBlock(styled.d2, "a", "style.fill", '"#aa0000"'), true, styled.d2);
  const same = styled.d2.slice(styled.d2.indexOf("same:"), styled.d2.indexOf("added:"));
  assert.equal(same.includes("# d2t:styles"), false, same);
  assert.equal(hasBlock(styled.d2, "a", "style.fill", "null"), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "box.b", "style.stroke", '"#0000aa"'), true, styled.d2);
  if (TEST_D2) {
    assert.equal(paints(boardSvg(styled.d2, "scenarios.same"), "#aa0000"), true);
    const added = boardSvg(styled.d2, "scenarios.added");
    assert.equal(paints(added, "#aa0000"), false);
    assert.equal(paints(added, "#0000aa"), true);
  }
});

test("null is written only when a rule value disappears and no class supplies it", () => {
  const dir = dirOf("null");
  writeFileSync(
    join(dir, "app.d2css"),
    `.hot { style.fill: "#aa0000" }\n.paint { style.fill: "#00aa00" }\n`,
  );
  const source = `classes: {
  paint: { style.fill: "#00aa00" }
}
only: O { class: hot }
scenarios: {
  cleared: { only.class: null }
}
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.equal(hasBlock(styled.d2, "only", "style.fill", "null"), true, styled.d2);
  const kept = `classes: {
  paint: { style.fill: "#00aa00" }
}
stylesheet: {
  .hot: { style.fill: "#aa0000" }
  .paint: { style.fill: "#00aa00" }
}
both: B { class: [hot; paint] }
scenarios: {
  falls: { both.class: paint }
}
`;
  const keptFile = join(dir, "kept.d2t");
  const keptStyled = style(kept, keptFile);
  assert.equal(hasBlock(keptStyled.d2, "both", "style.fill", "null"), false, keptStyled.d2);
  if (TEST_D2) {
    const cleared = boardSvg(styled.d2, "scenarios.cleared");
    assert.equal(paints(cleared, "#aa0000"), false);
    const falls = boardSvg(keptStyled.d2, "scenarios.falls");
    assert.equal(paints(falls, "#00aa00"), true);
    assert.equal(paints(falls, "#aa0000"), false);
  }
});

test("a deleted shape, its child, and a deleted connection are not restyled", () => {
  const dir = dirOf("del");
  writeFileSync(join(dir, "app.d2css"), `circle { style.fill: "#aa0000" }\n.flow { style.stroke: "#00aa00" }\n`);
  const source = `parent: {
  child: C { shape: circle }
}
a: A { shape: circle }
x: X
y: Y
x -> y: { class: flow }
scenarios: {
  s: {
    parent: null
    a: null
    (x -> y)[0]: null
  }
}
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  const body = styled.d2.slice(styled.d2.indexOf("s: {"));
  assert.equal(body.includes("fill:"), false, body);
  assert.equal(body.includes("stroke:"), false, body);
  assert.equal(body.includes("parent.child"), false, body);
  if (TEST_D2) {
    const svg = boardSvg(styled.d2, "scenarios.s");
    assert.equal(paints(svg, "#aa0000"), false);
    assert.equal(svg.includes(">C<"), false);
    assert.equal(svg.includes(">A<"), false);
  }
});

test("connection styles keep their index when an earlier one is removed, and a collision is skipped", () => {
  const dir = dirOf("edge");
  writeFileSync(join(dir, "app.d2css"), `.flow { style.stroke: "#aa0000" }\n`);
  const source = `a: A
b: B
a -> b: one { class: flow }
a -> b: two
a -> b: three { class: flow }
scenarios: {
  drop: {
    (a -> b)[0]: null
  }
  clash: {
    (a -> b)[1]: null
    a -> b: added { class: flow }
  }
}
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.equal(hasBlock(styled.d2, "(a -> b)[0]", "style.stroke", '"#aa0000"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "(a -> b)[2]", "style.stroke", '"#aa0000"'), true, styled.d2);
  const drop = styled.d2.slice(styled.d2.indexOf("drop:"), styled.d2.indexOf("clash:"));
  assert.equal(drop.includes("# d2t:styles"), false, drop);
  assert.match(warnings(styled).join("\n"), /more than one connection/);
  if (TEST_D2) {
    const svg = boardSvg(styled.d2, "scenarios.drop");
    assert.equal(paints(svg, "#aa0000"), true);
    assert.equal(svg.includes(">one<"), false);
    assert.equal(svg.includes(">three<"), true);
  }
});

test("an author value in a scenario wins, and steps carry imports forward", () => {
  const dir = dirOf("step");
  writeFileSync(join(dir, "step.d2css"), `circle { style.fill: "#aa0000" }\n`);
  const source = `a: A { shape: circle }
steps: {
  1: {
    stylesheet: @step.d2css
    a.style.fill: "#00aa00"
  }
  2: {
    b: B { shape: circle }
  }
}
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  const step1 = styled.d2.slice(styled.d2.indexOf("1:"), styled.d2.indexOf("2:"));
  assert.equal(step1.includes("fill: \"#aa0000\""), false, step1);
  assert.equal(hasBlock(styled.d2, "b", "style.fill", '"#aa0000"'), true, styled.d2);
  if (TEST_D2) {
    assert.equal(paints(boardSvg(styled.d2, "steps.1"), "#00aa00"), true);
    assert.equal(paints(boardSvg(styled.d2, "steps.2"), "#aa0000"), true);
    assert.equal(paints(boardSvg(styled.d2, "steps.2"), "#00aa00"), true);
  }
});

test("nested boards: a scenario in a layer, a layer in a scenario, and steps in a scenario", () => {
  const dir = dirOf("nest");
  writeFileSync(join(dir, "app.d2css"), `circle { style.fill: "#aa0000" }\n`);
  const source = `root: R { shape: circle }
layers: {
  L: {
    a: A { shape: circle }
    scenarios: {
      s: { b: B { shape: square } }
    }
  }
}
scenarios: {
  outer: {
    c: C { shape: circle }
    layers: {
      inner: { d: D { shape: circle } }
    }
    steps: {
      1: { e: E { shape: circle } }
      2: {}
    }
  }
}
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.equal(hasBlock(styled.d2, "a", "style.fill", '"#aa0000"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "d", "style.fill", '"#aa0000"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "e", "style.fill", '"#aa0000"'), true, styled.d2);
  const inner = styled.d2.slice(styled.d2.indexOf("inner:"), styled.d2.indexOf("steps:"));
  assert.equal(inner.includes("c:"), false);
  if (TEST_D2) {
    const layerScenario = boardSvg(styled.d2, "layers.L.scenarios.s");
    assert.equal(paints(layerScenario, "#aa0000"), true);
    assert.equal(layerScenario.includes(">R<"), false);
    const layerInScenario = boardSvg(styled.d2, "scenarios.outer.layers.inner");
    assert.equal(paints(layerInScenario, "#aa0000"), true);
    assert.equal(layerInScenario.includes(">C<"), false);
    const step2 = boardSvg(styled.d2, "scenarios.outer.steps.2");
    assert.equal(paints(step2, "#aa0000"), true);
    assert.equal(step2.includes(">E<"), true);
  }
});

test("a later field on an inherited shape keeps the rules that still apply", () => {
  const dir = dirOf("merge");
  writeFileSync(join(dir, "theme.d2css"), `circle { style.fill: "#336699" }\n`);
  const source = `stylesheet: @theme.d2css
api: API { shape: circle }
scenarios: {
  quiet: {
    api.style.opacity: 0.4
  }
}
`;
  const filename = join(dir, "boards.d2t");
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.equal(hasBlock(styled.d2, "api", "style.fill", "null"), false, styled.d2);
  assert.equal(hasBlock(styled.d2, "api", "style.fill", '"#336699"'), true, styled.d2);
  const quiet = styled.d2.slice(styled.d2.indexOf("quiet:"));
  assert.equal(quiet.includes("fill: null"), false, quiet);
  assert.equal(quiet.includes("opacity: 0.4"), true, quiet);
  if (TEST_D2) {
    assert.equal(paints(boardSvg(styled.d2, ""), "#336699"), true);
    assert.equal(paints(boardSvg(styled.d2, "scenarios.quiet"), "#336699"), true);
  }
});

test("a .d2t spread's stylesheet stays on that board, including quoted keys, numeric steps, and transitive files", () => {
  const dir = dirOf("spread");
  writeFileSync(join(dir, "b.d2t"), `inner: Inner { shape: circle }\n`);
  writeFileSync(join(dir, "b.d2css"), `circle { style.fill: "#112233" }\n`);
  writeFileSync(join(dir, "deep.d2css"), `circle { style.fill: "#abcdef" }\n`);
  writeFileSync(join(dir, "mid.d2t"), `...@deep.d2t\nbox: Box { shape: circle }\n`);
  writeFileSync(join(dir, "deep.d2t"), `nested: Nested { shape: circle }\n`);
  const source = `root: Root { shape: circle }
layers: {
  one: { a: A { shape: circle } }
  "two words": { ...@b.d2t }
  L: { ...@mid.d2t }
}
steps: {
  10: { ...@b.d2t }
  2: { c: C { shape: square } }
}
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  const rootOut = styled.d2.slice(0, styled.d2.indexOf("layers:"));
  const one = styled.d2.slice(styled.d2.indexOf("one:"), styled.d2.indexOf('"two words"'));
  assert.equal(rootOut.includes("#112233"), false, rootOut);
  assert.equal(rootOut.includes("#abcdef"), false, rootOut);
  assert.equal(one.includes("#112233"), false, one);
  assert.equal(one.includes("#abcdef"), false, one);
  assert.equal(hasBlock(styled.d2, "inner", "style.fill", '"#112233"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "box", "style.fill", '"#abcdef"'), true, styled.d2);
  assert.equal(hasBlock(styled.d2, "nested", "style.fill", '"#abcdef"'), true, styled.d2);
  if (TEST_D2) {
    assert.equal(paints(boardSvg(styled.d2, ""), "#112233"), false);
    assert.equal(paints(boardSvg(styled.d2, ""), "#abcdef"), false);
    assert.equal(paints(boardSvg(styled.d2, "layers.one"), "#112233"), false);
    assert.equal(paints(boardSvg(styled.d2, "layers.one"), "#abcdef"), false);
    const quoted = boardSvg(styled.d2, 'layers."two words"');
    assert.equal(paints(quoted, "#112233"), true, quoted.slice(0, 200));
    assert.equal(paints(boardSvg(styled.d2, "layers.L"), "#abcdef"), true);
    assert.equal(paints(boardSvg(styled.d2, "steps.10"), "#112233"), true);
  }
});

test("an explicit import still warns when the same path was already an optional sibling", () => {
  const dir = dirOf("upgrade");
  writeFileSync(join(dir, "lib.d2t"), `x: X { shape: circle }\n`);
  const source = `...@lib.d2t
stylesheet: @lib.d2css
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.match(warnings(styled).join("\n"), /no such file/);
  assert.match(warnings(styled).join("\n"), /lib\.d2css/);
});

test("a .d2css over 1000000 bytes is not applied, and a broken selector is clipped", () => {
  const dir = dirOf("cap");
  writeFileSync(join(dir, "huge.d2css"), `${"circle ".repeat(200_000)}{ style.fill: "#aa0000" }\n`);
  const selector = "x".repeat(500);
  writeFileSync(join(dir, "open.d2css"), `${selector}\n`);
  const huge = style(`stylesheet: @huge.d2css\na: A { shape: circle }\n`, join(dir, "huge.d2t"));
  assert.equal(huge.ok, false, JSON.stringify(huge.diagnostics));
  assert.match(huge.diagnostics.map((item) => item.message).join("\n"), /exceeds 1000000 bytes/);
  assert.equal(hasBlock(huge.d2, "a", "style.fill", '"#aa0000"'), false, huge.d2);
  const open = style(`stylesheet: @open.d2css\na: A\n`, join(dir, "open.d2t"));
  const message = open.diagnostics.map((item) => item.message).join("\n");
  assert.match(message, /expected "\{"/);
  assert.equal(message.includes(selector), false, message);
  assert.ok(message.length < 400, message);
});

test("a refused stylesheet is not a dependency, and only a missing sibling stays silent", () => {
  const dir = dirOf("watch");
  const outside = dirOf("out");
  writeFileSync(join(outside, "secret.d2css"), `circle { style.fill: "#aa0000" }\n`);
  const outsideStyled = style(`stylesheet: @${join(outside, "secret.d2css")}\na: A { shape: circle }\n`, join(dir, "out.d2t"), confineReader(dir, readFile));
  assert.match(warnings(outsideStyled).join("\n"), /outside the project folder/);
  assert.equal(outsideStyled.dependencies.some((file) => file.includes("secret.d2css")), false, outsideStyled.dependencies.join("\n"));
  const missing = style(`a: A { shape: circle }\n`, join(dir, "plain.d2t"));
  assert.equal(warnings(missing).some((item) => item.includes(".d2css")), false, warnings(missing).join("\n"));
  writeFileSync(join(dir, "real.d2css"), `circle { style.fill: "#00aa00" }\n`);
  symlinkSync(join(dir, "real.d2css"), join(dir, "link.d2css"));
  const linked = style(`a: A { shape: circle }\n`, join(dir, "link.d2t"), (file) => {
    try {
      const st = lstatSync(file);
      if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
      if (!st.isFile()) return { ok: false, reason: "missing" };
      return { ok: true, text: readFileSync(file, "utf8") };
    } catch {
      return { ok: false, reason: "missing" };
    }
  });
  assert.match(warnings(linked).join("\n"), /symbolic links are not read/);
});

test("root content after the first board warns, and the anchor sits above that board", () => {
  const dir = dirOf("late");
  writeFileSync(join(dir, "app.d2css"), `circle { style.fill: "#aa0000" }\n`);
  const source = `a: A { shape: circle }
scenarios: { early: {} }
b: B { shape: circle }
`;
  const filename = join(dir, "app.d2t");
  const styled = style(source, filename);
  assert.match(warnings(styled).join("\n"), /root content after the first board/);
  const anchor = styled.d2.indexOf("# d2t:styles");
  const board = styled.d2.indexOf("scenarios:");
  assert.ok(anchor >= 0 && anchor < board, styled.d2);
  assert.equal(hasBlock(styled.d2, "b", "style.fill", '"#aa0000"'), true, styled.d2);
  const early = styled.d2.slice(styled.d2.indexOf("early:"), styled.d2.indexOf("b:"));
  assert.equal(early.includes("fill"), false, early);
});
