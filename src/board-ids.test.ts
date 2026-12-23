import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { suggest } from "./complete.ts";
import { compile, renameAt } from "./compiler.ts";
import { TEST_D2 } from "./d2-bin.test-util.ts";

function validD2(source: string, name: string) {
  const bin = TEST_D2;
  if (!bin) return;
  const dir = mkdtempSync(join(tmpdir(), "d2t-board-"));
  const file = join(dir, `${name}.d2`);
  writeFileSync(file, source);
  const validated = spawnSync(bin, ["validate", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, `d2 validate failed for ${name}:\n${source}\n${validated.stdout}\n${validated.stderr}`);
}

test("a scenario inherits parent ids and does not leak to siblings or the parent", () => {
  const src = `scenarios: {
  down: {
    api -> app: calls
    extra,app: Extra
  }
  other: {
    api -> extra
  }
}
app,: App
api,app: API
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /app\.api -> app: calls/);
  assert.match(out.d2, /app\.extra: Extra/);
  assert.match(out.d2, /app\.api -> extra/);
  assert.equal(out.d2.includes("app.extra ->"), false);
  const extras = out.objects.filter((obj) => obj.id === "extra");
  assert.deepEqual(
    extras.map((obj) => obj.path).sort(),
    ["app.extra", "extra"],
  );
  const app = out.objects.find((obj) => obj.id === "app" && obj.path === "app");
  assert.deepEqual(app?.childIds, ["api"]);
  const api = out.objects.find((obj) => obj.id === "api");
  assert.equal(api?.line, 11);
  assert.deepEqual(
    out.links.map((link) => `${link.from} ${link.arrow} ${link.to}`),
    ["api -> app", "api -> extra"],
  );
  validD2(out.d2, "scenario-inherit");
});

test("steps inherit in declaration order and do not leak back to the parent", () => {
  const src = `app,: App
steps: {
  b: { api,app: API }
  a: { db,api: DB }
}
steps.b: { more,api: More }
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /steps: \{\n  b: \{\n    app\.api: API\n  \}\n  a: \{\n    app\.api\.db: DB\n  \}\n\}/);
  assert.match(out.d2, /steps\.b: \{\n  app\.api\.more: More\n\}/);
  assert.equal(out.objects.some((obj) => obj.path === "app.api" && obj.parent === "app"), true);
  assert.equal(out.objects.find((obj) => obj.id === "app")?.childIds.includes("api"), false);
  const reversed = compile(`steps.b: { y,: Y }\nsteps.a: { x,y: X }\n`, { banner: false });
  assert.equal(reversed.ok, true, JSON.stringify(reversed.diagnostics));
  assert.match(reversed.d2, /steps\.a: \{\n  y\.x: X\n\}/);
  validD2(out.d2, "steps-chain");
});

test("a layer starts blank and keeps its ids to itself", () => {
  const src = `app,: App
layers: {
  draft: {
    app,: Local
    ghost,app: Ghost
    ghost -> app
  }
}
ghost -> app
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.diagnostics.some((d) => d.message.includes('Missing parent "app"')), false);
  assert.match(out.d2, /layers: \{\n  draft: \{\n    app: Local\n    app\.ghost: Ghost\n    app\.ghost -> app\n  \}\n\}/);
  assert.match(out.d2, /^ghost -> app$/m);
  const roots = out.objects.filter((obj) => obj.path === "app");
  assert.equal(roots.length, 2);
  assert.equal(out.objects.filter((obj) => obj.path === "app.ghost").length, 1);
  const missing = compile(`app,: App\nlayers: { draft: { ghost,app: Ghost } }\n`, { banner: false });
  assert.equal(missing.ok, false);
  assert.ok(missing.diagnostics.some((d) => d.code === "D2T063" && d.message.includes('Missing parent "app"')));
  validD2(out.d2, "layer-blank");
});

test("nested boards inherit from the board they are written in", () => {
  const src = `app,: App
layers: {
  L: {
    local,: Local
    scenarios: {
      s: { api,local: API }
    }
  }
}
scenarios: {
  outer: {
    api,app: API
    steps: {
      1: { api -> app }
      2: { db,api: DB }
    }
  }
}
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /local\.api: API/);
  assert.equal(out.d2.includes("app.api: API\n    scenarios"), false);
  assert.match(out.d2, /outer: \{\n    app\.api: API/);
  assert.match(out.d2, /app\.api -> app/);
  assert.match(out.d2, /app\.api\.db: DB/);
  validD2(out.d2, "nested-boards");
});

test("dotted boards and a trailing board group resolve through the chain", () => {
  const src = `app,: App
scenarios.down: { api,app: API }
scenarios.down.steps.1: { api -> app }
steps.s1.scenarios: {
  s2: { api,app: API }
}
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /scenarios\.down: \{\n  app\.api: API\n\}/);
  assert.match(out.d2, /scenarios\.down\.steps\.1: \{\n  app\.api -> app\n\}/);
  assert.match(out.d2, /steps\.s1\.scenarios: \{\n  s2: \{\n    app\.api: API\n  \}\n\}/);
  validD2(out.d2, "dotted-boards");
});

test("board ids are case-insensitive and a bare name can be ambiguous", () => {
  const folded = compile(`App,: Application\nscenarios: { s: { child,app: Kid\nchild -> APP } }\n`, { banner: false });
  assert.equal(folded.ok, true, JSON.stringify(folded.diagnostics));
  assert.match(folded.d2, /App\.child: Kid/);
  assert.match(folded.d2, /App\.child -> App/);
  assert.equal(folded.objects.find((obj) => obj.id === "child")?.parent, "App");
  validD2(folded.d2, "board-case");

  const ambiguous = compile(`one: { foo: A }\ntwo: { Foo: B }\nscenarios: { s: { foo -> z } }\n`, { banner: false });
  assert.equal(ambiguous.ok, true, JSON.stringify(ambiguous.diagnostics));
  assert.ok(ambiguous.diagnostics.some((d) => d.code === "D2T083" && d.message.includes("names more than one shape")));
  assert.match(ambiguous.d2, /one\.foo -> z/);
});

test("a grouped edge, a container path, and near resolve inside a scenario", () => {
  const src = `app,: App {
  api,app: API
}
api -> app
scenarios: {
  s: {
    app.api -> x: hop
    (api -> app)[0]: { style.stroke: red }
    mark,app: Mark { near: api }
  }
}
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /app\.api -> x: hop/);
  assert.match(out.d2, /\(app\.api -> app\)\[0\]: \{/);
  assert.match(out.d2, /near: app\.api/);
  assert.equal(out.objects.some((obj) => obj.id === "x"), true);
  validD2(out.d2, "board-edge");
});

test("an edge inside a reopened container uses that container's id", () => {
  const src = `app: App {
  api: API
}
box: Box {
  api: Local
}
scenarios: {
  s: {
    box: {
      api -> app
    }
  }
}
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /box\.api -> app/);
  assert.equal(out.d2.includes("app.api ->"), false);
  assert.equal(out.objects.filter((obj) => obj.path === "box.api").length, 1);
  validD2(out.d2, "board-container");
});

test("vars, classes, globs, and quoted board words are not boards", () => {
  const src = `app,: App
scenarios: {
  s: {
    vars: { note: "ghost,app: Ghost" }
    classes: {
      box: { style.fill: red }
    }
    api,app: API
  }
}
"scenarios": {
  kept,app: Kept
}
scenarios.*: {
  glob,app: Glob
}
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /note: "ghost,app: Ghost"/);
  assert.match(out.d2, /style\.fill: red/);
  assert.match(out.d2, /app\.api: API/);
  assert.match(out.d2, /app\.kept: Kept/);
  assert.match(out.d2, /scenarios\.\*: \{\n  app\.glob: Glob\n\}/);
  assert.equal(out.diagnostics.some((d) => d.code === "D2T063"), false);
  validD2(out.d2, "not-boards");
});

test("layers inside a shape stay on the parent board", () => {
  const src = `app,: App
box,: Box {
  layers: {
    ghost,app: Ghost
    inner: Inner
  }
}
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.diagnostics.some((d) => d.code === "D2T063"), false);
  assert.equal(out.objects.find((obj) => obj.id === "ghost")?.path, "app.ghost");
  assert.equal(out.objects.find((obj) => obj.id === "inner")?.parent, "layers");
  assert.equal(out.objects.find((obj) => obj.id === "layers")?.parent, "box");
  validD2(out.d2, "shape-layers");
});

test("a template and a loop declare ids on the board where they expand", () => {
  const src = `vars: {
  names: [a; b]
  templates: {
    kid: {
      [[1]],app: [[1]]
    }
  }
}
app,: App
scenarios: {
  s: {
    [[kid, zoom]]
    [[for name in names]]
    [[name]],app: [[name]]
    [[end]]
  }
}
layers: {
  L: {
    [[kid, nope]]
  }
}
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, false);
  assert.match(out.d2, /scenarios: \{\n  s: \{\n    app\.zoom: zoom/);
  assert.match(out.d2, /app\.a: a/);
  assert.match(out.d2, /app\.b: b/);
  assert.ok(out.diagnostics.some((d) => d.code === "D2T063" && d.message.includes('Missing parent "app" for "nope"')));
  assert.match(out.d2, /layers: \{\n  L: \{\n    nope: nope/);
  validD2(
    compile(`vars: { templates: { kid: { [[1]],app: [[1]] } } }\napp,: App\nscenarios: { s: { [[kid, zoom]] } }\n`, { banner: false }).d2,
    "board-template",
  );
});

test("renaming a parent id updates scenario references and leaves a layer id", () => {
  const src = `app,: App
scenarios: { s: { api,app: API } }
layers: { L: { app,: Local } }
`;
  const renamed = renameAt(src, src.indexOf("app,:"), "service");
  assert.equal(renamed.ok, true);
  if (!renamed.ok) return;
  assert.match(renamed.source, /service,: App/);
  assert.match(renamed.source, /api,service: API/);
  assert.match(renamed.source, /layers: \{ L: \{ app,: Local \} \}/);
});

test("a board glob that points at an edge stays one key", () => {
  const src = `scenarios: {w: {a -> b}; v: {a -> b}}
scenarios.*.(a -> b)[0].style.stroke: red
scenarios.*.(* -> *)[*].style.stroke: blue
layers: {w: {a -> b}; v: {c -> d}}
layers.*.(* -> *)[*].style.stroke: red
box,: Box
box.(a -> b)[0].style.stroke: red
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /^scenarios\.\*\.\(a -> b\)\[0\]\.style\.stroke: red$/m);
  assert.match(out.d2, /^scenarios\.\*\.\(\* -> \*\)\[\*\]\.style\.stroke: blue$/m);
  assert.match(out.d2, /^layers\.\*\.\(\* -> \*\)\[\*\]\.style\.stroke: red$/m);
  assert.match(out.d2, /^box\.\(a -> b\)\[0\]\.style\.stroke: red$/m);
  assert.equal(out.d2.includes("\n."), false);
  const glob = compile(
    `scenarios: {w: {a -> b}; v: {a -> b}}\nscenarios.*.(a -> b)[0].style.stroke: red\n`,
    { banner: false },
  );
  assert.equal(glob.ok, true, JSON.stringify(glob.diagnostics));
  validD2(glob.d2, "board-glob-edge");
});

test("a shape named layers or scenarios is not emitted as a board keyword", () => {
  const nested = compile(`box: {\n  layers: { inner: Inner }\n}\n`, { banner: false });
  assert.equal(nested.ok, true, JSON.stringify(nested.diagnostics));
  assert.match(nested.d2, /layers: \{\n    inner: Inner\n  \}/);
  assert.equal(nested.d2.includes("layers {"), false);
  validD2(nested.d2, "shape-layers-colon");

  const quoted = compile(`"scenarios": { local: Local }\n`, { banner: false });
  assert.equal(quoted.ok, true, JSON.stringify(quoted.diagnostics));
  assert.match(quoted.d2, /"scenarios": \{\n  local: Local\n\}/);
  assert.equal(/^scenarios[: {]/m.test(quoted.d2), false);
  validD2(quoted.d2, "quoted-scenarios-shape");
});

test("a dotted shape suffix stays inside the board", () => {
  const shared = `app: App {\n  api: API\n}\nbox: Box {\n  api: Local\n}\n`;
  const block = compile(`${shared}scenarios: {\n  s: {\n    box: { api -> app }\n  }\n}\n`, { banner: false });
  const dotted = compile(`${shared}scenarios.s.box: { api -> app }\n`, { banner: false });
  assert.equal(block.ok, true, JSON.stringify(block.diagnostics));
  assert.equal(dotted.ok, true, JSON.stringify(dotted.diagnostics));
  assert.equal(dotted.diagnostics.some((d) => d.code === "D2T083"), false);
  assert.match(block.d2, /box\.api -> app/);
  assert.match(dotted.d2, /box\.api -> app/);
  assert.equal(dotted.d2.includes("app.api ->"), false);
  validD2(dotted.d2, "dotted-shape");

  const sees = compile(
    `box: Box\nscenarios.down: { api,box: API }\nscenarios.down.box: { api -> z }\n`,
    { banner: false },
  );
  assert.equal(sees.ok, true, JSON.stringify(sees.diagnostics));
  assert.equal(sees.objects.find((obj) => obj.id === "api")?.path, "box.api");
  assert.match(sees.d2, /box: \{\n    api -> z\n  \}/);
  validD2(sees.d2, "dotted-shape-sees");
});

test("a shape suffix keeps the board keywords in the emitted header", () => {
  const dotted = compile(`scenarios.down.steps.1.box: { inner: Inner }\n`, { banner: false });
  assert.equal(dotted.ok, true, JSON.stringify(dotted.diagnostics));
  assert.match(dotted.d2, /^scenarios\.down\.steps\.1: \{\n  box: \{\n    inner: Inner\n  \}\n\}/m);
  assert.equal(dotted.d2.includes("scenarios.down.1:"), false);
  validD2(dotted.d2, "dotted-keyword-chain");

  const layered = compile(`layers.a.scenarios.b.box: { inner: Inner }\n`, { banner: false });
  assert.equal(layered.ok, true, JSON.stringify(layered.diagnostics));
  assert.match(layered.d2, /^layers\.a\.scenarios\.b: \{\n  box: \{\n    inner: Inner\n  \}\n\}/m);
  assert.equal(layered.d2.includes("layers.a.b:"), false);
  validD2(layered.d2, "layer-scenario-shape");

  const group = compile(`scenarios: {\n  down.steps.1.box: { inner: Inner }\n}\n`, { banner: false });
  assert.equal(group.ok, true, JSON.stringify(group.diagnostics));
  assert.match(group.d2, /down\.steps\.1: \{\n    box: \{\n      inner: Inner\n    \}\n  \}/);
  assert.equal(group.d2.includes("\n  1:"), false);
  validD2(group.d2, "group-keyword-chain");
});

test("a shape suffix keeps its label off the board header", () => {
  const dotted = compile(`scenarios.down.box: Hello\n`, { banner: false });
  assert.equal(dotted.ok, true, JSON.stringify(dotted.diagnostics));
  assert.match(dotted.d2, /^scenarios\.down: \{\n  box: Hello\n\}/m);
  assert.equal(dotted.d2.includes("scenarios.down: Hello"), false);
  assert.equal((dotted.d2.match(/Hello/g) ?? []).length, 1);
  validD2(dotted.d2, "dotted-shape-label");

  const group = compile(`scenarios: {\n  down.steps.1.box: Hello\n}\n`, { banner: false });
  assert.equal(group.ok, true, JSON.stringify(group.diagnostics));
  assert.match(group.d2, /down\.steps\.1: \{\n    box: Hello\n  \}/);
  assert.equal(group.d2.includes("down.steps.1: Hello"), false);
  assert.equal((group.d2.match(/Hello/g) ?? []).length, 1);
  validD2(group.d2, "group-shape-label");
});

test("a dotted board chain deeper than 64 is an error", () => {
  let key = "layers.a";
  for (let i = 0; i < 80; i++) key += `.steps.s${i}`;
  const out = compile(`${key}: { x,: X }\n`, { banner: false });
  assert.equal(out.ok, false);
  assert.ok(out.diagnostics.some((d) => d.code === "D2T009"));
});

test("many steps over a large id set stay fast and bounded", () => {
  const count = 800;
  const shapes = Array.from({ length: count }, (_, i) => `s${i},: S${i}`).join("\n");
  const steps = Array.from({ length: count }, (_, i) => `steps.t${i}: { x${i},s${i}: X }`).join("\n");
  const src = `${shapes}\n${steps}\n`;
  const before = process.memoryUsage().heapUsed;
  const start = performance.now();
  const out = compile(src, { banner: false });
  const elapsed = performance.now() - start;
  const heap = process.memoryUsage().heapUsed - before;
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics.slice(0, 3)));
  assert.equal(out.objects.find((obj) => obj.id === "x0")?.parent, "s0");
  assert.equal(out.objects.find((obj) => obj.id === "x799")?.parent, "s799");
  assert.ok(elapsed < 3000, `compile took ${elapsed.toFixed(0)}ms`);
  assert.ok(heap < 80 * 1024 * 1024, `heap grew ${(heap / 1024 / 1024).toFixed(1)}MB`);
});

test("completion offers an inherited id and a layer-local id", () => {
  const src = `app,: App\nscenarios: { s: { extra,app: Extra\nextra -> } }\nlayers: { L: { draft,: Draft } }\n`;
  const at = src.indexOf("extra ->") + "extra ->".length;
  const labels = suggest(src, at).map((item) => item.label);
  assert.ok(labels.includes("app"));
  assert.ok(labels.includes("extra"));
  assert.ok(labels.includes("draft"));
});
