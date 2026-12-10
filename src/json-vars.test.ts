import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import { confineReader } from "./confine.ts";
import { REQUIRE_D2, TEST_D2 } from "./d2-bin.test-util.ts";

function project(files: Record<string, string>, entry = "app.d2t") {
  const root = mkdtempSync(join(tmpdir(), "d2t-json-"));
  const stored = new Map<string, string>();
  for (const [name, text] of Object.entries(files)) stored.set(join(root, name), text);
  const readFile = confineReader(root, (file) => {
    const text = stored.get(file);
    if (text === undefined) return { ok: false, reason: "missing" };
    if (text.length > 1_000_000) return { ok: false, reason: "oversize" };
    return { ok: true, text };
  });
  return compile(stored.get(join(root, entry)) ?? "", {
    filename: join(root, entry),
    readFile,
    banner: false,
  });
}

test("a named JSON file becomes a var, including a top-level array", () => {
  const team = project({
    "app.d2t": `vars: {
  team: @team.json
}
[[for m in team.members]]
[[m.name]]
[[end]]
`,
    "team.json": `{"name":"Core","members":[{"name":"Ann"},{"name":"Bo"}]}`,
  });
  assert.equal(team.ok, true, JSON.stringify(team.diagnostics));
  assert.match(team.d2, /Ann/);
  assert.match(team.d2, /Bo/);
  assert.equal(team.dependencies.length, 1);

  const people = project({
    "app.d2t": `vars: {\n  people: @people.json\n}\n[[for p in people]]\n[[p]]\n[[end]]\n`,
    "people.json": `["Ann","Bo"]`,
  });
  assert.equal(people.ok, true, JSON.stringify(people.diagnostics));
  assert.match(people.d2, /Ann/);
  assert.match(people.d2, /Bo/);
});

test("a JSON object can be spread into vars", () => {
  const out = project({
    "app.d2t": "vars: @data.json\n",
    "data.json": `{"title":"Hi","count":2}`,
  });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /title: "Hi"/);
  assert.match(out.d2, /count: 2/);
  const array = project({
    "app.d2t": "vars: @data.json\n",
    "data.json": `[1, 2]`,
  });
  assert.ok(array.diagnostics.some((d) => d.message.includes("vars spread needs a JSON object")));
});

test("loops, if, and calc read nested JSON", () => {
  const out = project({
    "app.d2t": `vars: {
  teams: @teams.json
}
[[for t in teams]]
[[for m in t.members]]
[[m.name]]
[[for s in m.skills]]
[[s]]
[[end]]
[[if m.age > 3]]
senior
[[end]]
n: |calc [[m.age]] * 2|
[[end]]
[[end]]
`,
    "teams.json": `[{"name":"Core","members":[{"name":"Ann","age":4,"skills":["go"]}]}]`,
  });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /Ann/);
  assert.match(out.d2, /go/);
  assert.match(out.d2, /senior/);
  assert.match(out.d2, /n: 8/);
});

test("null, bad JSON, escape, and oversize are errors", () => {
  const nil = project({
    "app.d2t": "vars: {\n  team: @team.json\n}\n",
    "team.json": `{"members":[null]}`,
  });
  assert.ok(nil.diagnostics.some((d) => d.message.includes("JSON null at team.members[0]") && d.line === 2));

  const bad = project({
    "app.d2t": "vars: {\n  team: @team.json\n}\n",
    "team.json": `{,}`,
  });
  assert.ok(bad.diagnostics.some((d) => d.message.includes("bad JSON at line 1, column 2") && d.line === 2));

  const escaped = project({
    "app.d2t": "vars: {\n  team: @../secret.json\n}\n",
    "../secret.json": `{"name":"no"}`,
  });
  assert.ok(escaped.diagnostics.some((d) => d.message.includes("outside the project folder")));
  assert.equal(escaped.d2.includes("no"), false);

  const huge = "x".repeat(1_000_001);
  const over = project({
    "app.d2t": "vars: {\n  team: @team.json\n}\n",
    "team.json": huge,
  });
  assert.ok(over.diagnostics.some((d) => d.message.includes("exceeds 1000000")));
});

test("JSON strings cannot inject syntax, and __proto__ is data", () => {
  const out = project({
    "app.d2t": `vars: {
  team: @team.json
}
label: [[team.note]]
`,
    "team.json": `{"note":"say \\"hi\\"\\n[[if 1]]\\ninjected\\n[[end]] \${stolen}","__proto__":{"polluted":"yes"},"a b":1}`,
  });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /\[\[if 1\]\]/);
  assert.match(out.d2, /\\\$\{stolen\}/);
  assert.match(out.d2, /"a b"/);
  assert.equal((Object.prototype as { polluted?: string }).polluted, undefined);
  assert.equal(out.d2.split("\n").some((line) => line.trim() === "injected"), false);
  if (TEST_D2) {
    const dir = mkdtempSync(join(tmpdir(), "d2t-json-d2-"));
    const file = join(dir, "note.d2");
    writeFileSync(file, out.d2);
    const validated = spawnSync(TEST_D2, ["validate", file], { encoding: "utf8" });
    assert.equal(validated.status, 0, `${out.d2}\n${validated.stdout}\n${validated.stderr}`);
  } else {
    assert.equal(REQUIRE_D2, false);
  }
});

test("a JSON import outside vars, and one inside templates, is left for D2", () => {
  const out = project({
    "app.d2t": `vars: {
  templates: {
    card: {
      label: @team.json
    }
  }
}
x: @team.json
`,
    "team.json": `{"name":"Ann"}`,
  });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.d2.includes("@team.json"), true);
  assert.equal(out.dependencies.length, 0);
});

test("a scientific JSON number stays a number in a condition", () => {
  const out = project({
    "app.d2t": `vars: {\n  n: @n.json\n}\n[[if n == 1e+21]]\nhuge\n[[end]]\n`,
    "n.json": `1e21`,
  });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /huge/);
});

test("nesting past 32 is an error and a missing file is an error", () => {
  let deep: unknown = "leaf";
  for (let i = 0; i < 33; i++) deep = { child: deep };
  const nested = project({
    "app.d2t": "vars: {\n  team: @team.json\n}\n",
    "team.json": JSON.stringify(deep),
  });
  assert.ok(nested.diagnostics.some((d) => d.message.includes("nesting exceeds 32")));

  const missing = project({ "app.d2t": "vars: {\n  team: @team.json\n}\n" });
  assert.ok(missing.diagnostics.some((d) => d.message.includes("no such file")));
});
