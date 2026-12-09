import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { formatTargetSegment, parseBoardTree, type BoardTreeNode } from "./board-tree.ts";
import { compile } from "./compiler.ts";
import { TEST_D2 } from "./d2-bin.test-util.ts";
import { resolveImportPath } from "./d2-board.ts";
import { createNodeHost } from "./host-node.ts";
import type { ReadFile } from "./imports.ts";

const readFile: ReadFile = (file) => {
  try {
    return { ok: true, text: readFileSync(file, "utf8") };
  } catch {
    return { ok: false, reason: "missing" };
  }
};

function flat(node: BoardTreeNode): BoardTreeNode[] {
  return [node, ...node.children.flatMap(flat)];
}

function byTarget(node: BoardTreeNode): Map<string, BoardTreeNode> {
  return new Map(flat(node).map((item) => [item.target, item]));
}

test("a board path quotes names D2 will not take unquoted", () => {
  assert.equal(formatTargetSegment("night"), "night");
  assert.equal(formatTargetSegment("a-b"), "a-b");
  assert.equal(formatTargetSegment("WIDTH"), "WIDTH");
  assert.equal(formatTargetSegment("10"), "10");
  assert.equal(formatTargetSegment("null"), "null");
  assert.equal(formatTargetSegment("a/b"), "a/b");
  assert.equal(formatTargetSegment("a.b"), '"a.b"');
  assert.equal(formatTargetSegment("two words"), '"two words"');
  assert.equal(formatTargetSegment("a--b"), '"a--b"');
  assert.equal(formatTargetSegment("*"), '"*"');
  assert.equal(formatTargetSegment(""), '""');
  assert.equal(formatTargetSegment('has"q'), "'has\"q'");
  assert.equal(formatTargetSegment(" lead"), '" lead"');
  assert.equal(formatTargetSegment('say "hi"\rthere'), '"say \\"hi\\"\\rthere"');
});

test("resolveImportPath matches Node for absolute sources and stays relative otherwise", () => {
  const from = path.join(tmpdir(), "d2t-board", "main.d2");
  for (const spec of ["people.d2", "sub/box.d2", "../up.d2", "a/../b.d2"]) {
    assert.equal(resolveImportPath(from, spec), path.resolve(path.dirname(from), spec), spec);
  }
  assert.equal(resolveImportPath("main.d2", "lib.d2"), "lib.d2");
  assert.equal(resolveImportPath("dir/main.d2", "lib.d2"), "dir/lib.d2");
  assert.equal(resolveImportPath("dir/main.d2", "../lib.d2"), "lib.d2");
  assert.equal(resolveImportPath("dir/sub/main.d2", "../../lib.d2"), "lib.d2");
});

test("layers, scenarios, and steps on one board, in source order", () => {
  const text = `# layers: { hidden: {} }
"""
layers: { commented: {} }
"""
api: API { link: layers.night }
layers: {
  # the night board
  night: {
    cache: Cache { link: _ }
  }
  "two words": { box: Box }
}
scenarios: {
  quiet: { api.style.opacity: 0.4 }
}
steps: {
  1: { note: One }
  2: { note: Two { link: _.scenarios.quiet } }
}
`;
  const tree = parseBoardTree(text);
  assert.equal(tree.kind, "root");
  assert.equal(tree.name, "");
  assert.equal(tree.target, "");
  assert.equal(tree.position, null);
  assert.deepEqual(
    tree.children.map((child) => [child.kind, child.name, child.target]),
    [
      ["layer", "night", "layers.night"],
      ["layer", "two words", 'layers."two words"'],
      ["scenario", "quiet", "scenarios.quiet"],
      ["step", "1", "steps.1"],
      ["step", "2", "steps.2"],
    ],
  );
  assert.equal(tree.children.some((child) => child.name === "hidden" || child.name === "commented"), false);
  const night = tree.children[0];
  assert.equal(night.position?.line, text.slice(0, text.indexOf("night:")).split("\n").length);
  assert.equal(night.position?.column, text.split("\n").find((line) => line.includes("night:"))?.indexOf("night")! + 1);
  assert.deepEqual(
    tree.links.map((link) => [link.raw, link.target, link.unresolved]),
    [["layers.night", "layers.night", false]],
  );
  assert.deepEqual(
    night.links.map((link) => [link.raw, link.target, link.unresolved]),
    [["_", "", false]],
  );
  assert.deepEqual(tree.children[4].links.map((link) => [link.target, link.unresolved]), [["scenarios.quiet", false]]);
});

test("nested boards, dotted keys, and quoted names", () => {
  const text = `layers: {
  L: {
    scenarios: {
      hotfix: {
        steps: {
          2: { z: Z { link: _._ } }
        }
      }
    }
  }
  "a.b": { q: Q { link: root.layers."a.b" } }
  a.b: { y: Y }
  a.c: { z: Z }
  a.scenarios.s: { inner: Inner { link: root.layers."a.b" } }
}
scenarios: {
  outer: {
    c: C { link: layers.missing }
    layers: {
      inner: { d: D { link: root.layers.L } }
    }
    steps: {
      1: { e: E { link: _.steps.2 } }
      2: { f: F { link: root } }
    }
  }
}
steps: {
  10: { g: G { link: "root.scenarios.outer" } }
}
`;
  const tree = parseBoardTree(text);
  const boards = byTarget(tree);
  for (const target of [
    "layers.L",
    "layers.L.scenarios.hotfix",
    "layers.L.scenarios.hotfix.steps.2",
    'layers."a.b"',
    "layers.a",
    "layers.a.scenarios.s",
    "scenarios.outer",
    "scenarios.outer.layers.inner",
    "scenarios.outer.steps.1",
    "scenarios.outer.steps.2",
    "steps.10",
  ]) {
    assert.ok(boards.has(target), target);
  }
  assert.equal(boards.get("layers.a")?.children.map((child) => child.target).join(","), "layers.a.scenarios.s");
  const step = boards.get("layers.L.scenarios.hotfix.steps.2");
  assert.deepEqual(step?.links.map((link) => link.target), ["layers.L"]);
  assert.deepEqual(boards.get('layers."a.b"')?.links.map((link) => [link.raw, link.target, link.unresolved]), [
    ['root.layers."a.b"', 'layers."a.b"', false],
  ]);
  assert.deepEqual(boards.get("layers.a.scenarios.s")?.links.map((link) => link.target), ['layers."a.b"']);
  const outer = boards.get("scenarios.outer");
  assert.equal(outer?.links[0].unresolved, true);
  assert.equal(outer?.links[0].target, null);
  assert.equal(outer?.links[0].raw, "layers.missing");
  assert.deepEqual(boards.get("scenarios.outer.layers.inner")?.links.map((link) => link.target), ["layers.L"]);
  assert.deepEqual(boards.get("scenarios.outer.steps.1")?.links.map((link) => link.target), ["scenarios.outer.steps.2"]);
  assert.deepEqual(boards.get("scenarios.outer.steps.2")?.links.map((link) => link.target), [""]);
  assert.deepEqual(boards.get("steps.10")?.links.map((link) => link.target), ["scenarios.outer"]);
});

test("a dotted board keyword is a board, and the same key inside a shape is not", () => {
  const nested = `layers: {
  night: {
    scenarios.quiet: {
      dim: DIM { link: _ }
    }
    steps.1: {
      note: ONE { link: _ }
    }
  }
}
`;
  const inside = parseBoardTree(nested);
  const insideBoards = byTarget(inside);
  assert.deepEqual(
    flat(inside).map((node) => node.target),
    ["", "layers.night", "layers.night.scenarios.quiet", "layers.night.steps.1"],
  );
  assert.deepEqual(insideBoards.get("layers.night.scenarios.quiet")?.links.map((link) => link.target), ["layers.night"]);
  assert.deepEqual(insideBoards.get("layers.night.steps.1")?.links.map((link) => link.target), ["layers.night"]);

  const root = `api: API { link: layers.night }
layers.night: { mark: NIGHTMARK }
scenarios.quiet: { mark: QUIETMARK }
steps.1: { mark: STEP1MARK }
layers.a.scenarios.b.steps.2: { mark: DEEPMARK { link: _ } }
`;
  const dotted = parseBoardTree(root);
  const got = byTarget(dotted);
  for (const target of ["layers.night", "scenarios.quiet", "steps.1", "layers.a", "layers.a.scenarios.b", "layers.a.scenarios.b.steps.2"]) {
    assert.ok(got.has(target), target);
  }
  assert.deepEqual(dotted.links.map((link) => [link.target, link.unresolved]), [["layers.night", false]]);
  assert.deepEqual(got.get("layers.a.scenarios.b.steps.2")?.links.map((link) => link.target), ["layers.a.scenarios.b"]);

  const shape = `x: {
  layers.night: {
    n: NEST
  }
}
`;
  assert.deepEqual(parseBoardTree(shape).children, []);

  if (!TEST_D2) return;
  const bin = TEST_D2;
  const paint = (text: string, target: string) =>
    spawnSync(bin, ["--pad", "0", "--theme", "0", "--target", target, "-", "-"], { input: text, encoding: "utf8" });
  const quiet = paint(nested, "layers.night.scenarios.quiet");
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.ok(quiet.stdout.includes("DIM"));
  assert.equal(paint(nested, "layers.night").stdout.includes("DIM"), false);
  const step = paint(nested, "layers.night.steps.1");
  assert.equal(step.status, 0, step.stderr);
  assert.ok(step.stdout.includes("ONE"));
  for (const [target, marker] of [
    ["", "API"],
    ["layers.night", "NIGHTMARK"],
    ["scenarios.quiet", "QUIETMARK"],
    ["steps.1", "STEP1MARK"],
    ["layers.a.scenarios.b.steps.2", "DEEPMARK"],
  ] as const) {
    const run = paint(root, target);
    assert.equal(run.status, 0, `${target}\n${run.stderr}`);
    assert.ok(run.stdout.includes(marker), `${target} missing ${marker}`);
  }
  assert.equal(paint(root, "").stdout.includes("NIGHTMARK"), false);
  const nest = paint(shape, "");
  assert.equal(nest.status, 0, nest.stderr);
  assert.ok(nest.stdout.includes("NEST"));
  assert.notEqual(paint(shape, "layers.night").status, 0);
});

test("parent _, root, urls, classes, and a removed link", () => {
  const text = `classes: {
  portal: { link: layers.night }
}
home: Home { class: portal }
web: Web { link: https://example.com }
file: File { link: ./layers.pdf }
query: Query { link: layers.html?download=1 }
gone: Gone { link: layers.night; link: null }
layers: {
  night: {
    up: Up { link: _ }
    bare: Bare { link: night }
    sib: Sib { link: _.scenarios.quiet }
  }
}
scenarios: {
  quiet: {
    back: Back { link: _ }
    rel: Rel { link: layers.night }
    abs: Abs { link: root.layers.night }
  }
}
`;
  const tree = parseBoardTree(text);
  const boards = byTarget(tree);
  assert.deepEqual(tree.links.map((link) => [link.raw, link.target, link.unresolved]), [["layers.night", "layers.night", false]]);
  const night = boards.get("layers.night");
  assert.deepEqual(
    night?.links.map((link) => [link.raw, link.target, link.unresolved]),
    [
      ["_", "", false],
      ["night", null, true],
      ["_.scenarios.quiet", "scenarios.quiet", false],
    ],
  );
  const quiet = boards.get("scenarios.quiet");
  assert.deepEqual(
    quiet?.links.map((link) => [link.raw, link.target, link.unresolved]),
    [
      ["_", "", false],
      ["layers.night", null, true],
      ["root.layers.night", "layers.night", false],
    ],
  );
});

test("an edge link and a link on the root are kept, and a bad path does not throw", () => {
  const text = `a -> b: { link: steps.nope }
steps: {
  1: { x: X { link: _ } }
}
`;
  const tree = parseBoardTree(text);
  assert.deepEqual(tree.links.map((link) => [link.raw, link.unresolved]), [["steps.nope", true]]);
  assert.equal(tree.children[0].links[0].target, "");
  assert.doesNotThrow(() => parseBoardTree('layers: { "a.b": { x.link: layers. } }\n'));
  const broken = parseBoardTree('layers: { "a.b": { x.link: layers. } }\n');
  assert.equal(broken.children[0].links[0].unresolved, true);
});

test("boards brought in by a d2t spread are already in the text", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-boards-"));
  writeFileSync(path.join(dir, "piece.d2t"), "cache: Cache\nscenarios: {\n  burst: { extra: Extra { link: _ } }\n}\n");
  const source = "layers: {\n  api: {\n    ...@piece.d2t\n  }\n}\n";
  const filename = path.join(dir, "app.d2t");
  const compiled = compile(source, { banner: false, filename, readFile });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  const tree = parseBoardTree(compiled.d2);
  const boards = byTarget(tree);
  assert.ok(boards.has("layers.api"), compiled.d2);
  assert.ok(boards.has("layers.api.scenarios.burst"), compiled.d2);
  assert.deepEqual(boards.get("layers.api.scenarios.burst")?.links.map((link) => link.target), ["layers.api"]);
});

test("d2 renders every parsed target", { skip: !TEST_D2 }, () => {
  const text = `rootmark: ROOTMARK { link: layers.night }
layers: {
  night: { nightmark: NIGHTMARK { link: _ } }
  "two words": { wordmark: WORDMARK }
  "a.b": { dotmark: DOTMARK }
  a-b: { hyphenmark: HYPHENMARK }
  "a--b": { dashmark: DASHMARK }
  "*": { starmark: STARMARK }
}
scenarios: {
  outer: {
    outermark: OUTERMARK
    layers: { inner: { innermark: INNERMARK } }
    steps: {
      1: { step1mark: STEP1MARK }
      2: { step2mark: STEP2MARK }
    }
  }
}
steps: {
  10: { step10mark: STEP10MARK }
}
`;
  const tree = parseBoardTree(text);
  const markers = new Map<string, string>([
    ["", "ROOTMARK"],
    ["layers.night", "NIGHTMARK"],
    ['layers."two words"', "WORDMARK"],
    ['layers."a.b"', "DOTMARK"],
    ["layers.a-b", "HYPHENMARK"],
    ['layers."a--b"', "DASHMARK"],
    ['layers."*"', "STARMARK"],
    ["scenarios.outer", "OUTERMARK"],
    ["scenarios.outer.layers.inner", "INNERMARK"],
    ["scenarios.outer.steps.1", "STEP1MARK"],
    ["scenarios.outer.steps.2", "STEP2MARK"],
    ["steps.10", "STEP10MARK"],
  ]);
  const bin = TEST_D2;
  assert.ok(bin);
  const seen = flat(tree).map((node) => node.target);
  assert.deepEqual(seen.sort(), [...markers.keys()].sort());
  for (const node of flat(tree)) {
    const marker = markers.get(node.target);
    assert.ok(marker, node.target);
    const rendered: SpawnSyncReturns<string> = spawnSync(bin, ["--pad", "0", "--theme", "0", "--target", node.target, "-", "-"], {
      input: text,
      encoding: "utf8",
    });
    assert.equal(rendered.status, 0, `${node.target}\n${rendered.stderr}`);
    assert.ok(rendered.stdout.includes(marker), `${node.target} did not paint ${marker}`);
  }
});

test("an inline markdown block does not hide the next step", () => {
  const text = `steps: {
  read: {
    annotation: |md Read the [database](db). |
    db.style.opacity: 0
  }
  show: {
    annotation: |md See the [database](db). |
    db.style.opacity: 1
  }
}
`;
  assert.deepEqual(
    parseBoardTree(text).children.map((child) => child.target),
    ["steps.read", "steps.show"],
  );
});

test("layers inside a shape are not boards", () => {
  const text = `layers: {
  asdf: {
    qwer: {
      layers: {
        ok: {
          bok
        }
      }
    }
  }
  wert: {
    classes: @classes
  }
}
`;
  const tree = parseBoardTree(text);
  assert.deepEqual(
    flat(tree).map((node) => node.target),
    ["", "layers.asdf", "layers.wert"],
  );
});

test("a scenarios block opened under a step is that step's board", () => {
  const text = `* -> t0
steps: {s1: {y}}
steps.s1.scenarios: {s2: {x}}
`;
  const targets = flat(parseBoardTree(text)).map((node) => node.target);
  assert.ok(targets.includes("steps.s1"), targets.join(","));
  assert.ok(targets.includes("steps.s1.scenarios.s2"), targets.join(","));
  assert.equal(targets.includes("steps.s1.scenarios"), false);
});

test("a nested steps block opened with a dotted key is a board, and a glob is not", () => {
  const text = `steps.*: {a -> b}
steps.s1.steps: {s3: {y}}
steps.*: {c -> d}
`;
  const targets = flat(parseBoardTree(text)).map((node) => node.target);
  assert.deepEqual(targets.filter((target) => target !== ""), ["steps.s1", "steps.s1.steps.s3"]);
});

test("globs and connections inside a board group are not boards", () => {
  const text = `scenarios: {
  *: { x.style.opacity: 0 }
  a -> *
  quiet: { q: Q }
}
scenarios.*: { y: Y }
steps: { (* -> *)[*].style.stroke: red; s1: { a: A } }
layers: { "*": { star: STAR } }
`;
  assert.deepEqual(
    flat(parseBoardTree(text)).map((node) => node.target),
    ["", "scenarios.quiet", "steps.s1", 'layers."*"'],
  );
});

test("boards in an imported .d2 file are kept, and a path outside the root is not", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-board-import-"));
  const outside = mkdtempSync(path.join(tmpdir(), "d2t-board-outside-"));
  writeFileSync(path.join(dir, "ok.d2"), "steps: {\n  1: { step1: STEP }\n}\n");
  writeFileSync(path.join(dir, "x.d2"), "layers: {\n  b: { d: D }\n}\n");
  writeFileSync(path.join(outside, "secret.d2"), "steps: {\n  hidden: { z: Z }\n}\n");
  const host = createNodeHost({ roots: [{ uri: pathToFileURL(dir).href, shared: false }] });
  const filename = path.join(dir, "index.d2");
  const nested = parseBoardTree("layers: {\n  ok: @ok\n  x: {...@x}\n}\n", { filename, host });
  const targets = flat(nested).map((node) => node.target);
  assert.ok(targets.includes("layers.ok.steps.1"), targets.join(","));
  assert.ok(targets.includes("layers.x.layers.b"), targets.join(","));
  assert.equal(targets.includes("steps.hidden"), false);

  const escaped = parseBoardTree(`layers: {\n  bad: @${path.join(outside, "secret.d2")}\n}\n`, { filename, host });
  assert.deepEqual(
    flat(escaped).map((node) => node.target),
    ["", "layers.bad"],
  );
  const relative = parseBoardTree("layers: {\n  bad: @../secret\n}\n", { filename, host });
  assert.equal(flat(relative).some((node) => node.name === "hidden"), false);

  const unread = parseBoardTree("layers: {\n  ok: @ok\n}\n");
  assert.deepEqual(
    flat(unread).map((node) => node.target),
    ["", "layers.ok"],
  );
});

test("a board name with a quote and a carriage return is a target d2 can find", () => {
  const text = `steps: {\n  "say \\"hi\\"\\rthere": { mark: QUOTECR }\n}\n`;
  const target = 'steps."say \\"hi\\"\\rthere"';
  assert.equal(byTarget(parseBoardTree(text)).get(target)?.name, 'say "hi"\rthere');
  if (!TEST_D2) return;
  const run = spawnSync(TEST_D2, ["--pad", "0", "--theme", "0", "--target", target, "-", "-"], { input: text, encoding: "utf8" });
  assert.equal(run.status, 0, `${target}\n${run.stderr}`);
  assert.ok(run.stdout.includes("QUOTECR"), run.stdout);
});

test("escaped board names stay distinct and d2 can target them", () => {
  const text = `steps: {
  "b\\nb": { mark: NEWLINE }
  'c\\nc': { mark: SLASH }
  d\\nd: { mark: BARE }
}
`;
  const boards = byTarget(parseBoardTree(text));
  assert.equal(boards.get('steps."b\\nb"')?.name, "b\nb");
  assert.equal(boards.get('steps."c\\\\nc"')?.name, "c\\nc");
  assert.equal(boards.get('steps."d\\nd"')?.name, "d\nd");
  if (!TEST_D2) return;
  const bin = TEST_D2;
  for (const [target, marker] of [
    ['steps."b\\nb"', "NEWLINE"],
    ['steps."c\\\\nc"', "SLASH"],
    ['steps."d\\nd"', "BARE"],
  ] as const) {
    const run = spawnSync(bin, ["--pad", "0", "--theme", "0", "--target", target, "-", "-"], { input: text, encoding: "utf8" });
    assert.equal(run.status, 0, `${target}\n${run.stderr}`);
    assert.ok(run.stdout.includes(marker), `${target} missing ${marker}`);
  }
});

test("a binary import dag is parsed once per file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-board-dag-"));
  const depth = 12;
  for (let level = 0; level < depth; level++) {
    for (const side of ["A", "B"]) {
      const body = level + 1 === depth ? "leaf: LEAF\n" : `layers: {\n  a: @L${level + 1}A\n  b: @L${level + 1}B\n}\n`;
      writeFileSync(path.join(dir, `L${level}${side}.d2`), body);
    }
  }
  const inner = createNodeHost({ roots: [{ uri: pathToFileURL(dir).href, shared: false }] });
  let reads = 0;
  const host = {
    roots: () => inner.roots(),
    canRead: () => inner.canRead(),
    path: inner.path,
    read(resource: string) {
      reads += 1;
      return inner.read(resource);
    },
    renderers: () => [],
    log: () => undefined,
  };
  const tree = parseBoardTree("layers: {\n  a: @L0A\n  b: @L0B\n}\n", { filename: path.join(dir, "index.d2"), host });
  assert.equal(reads, depth * 2, String(reads));
  const deepest = (node: BoardTreeNode): number => node.children.reduce((max, child) => Math.max(max, deepest(child) + 1), 0);
  assert.equal(deepest(tree), depth);
});
