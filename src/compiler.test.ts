import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile, collectSymbols, renameAt } from "./compiler.ts";
import { linkImports } from "./imports.ts";
import { suggest } from "./complete.ts";
import { REQUIRE_D2, TEST_D2 } from "./d2-bin.test-util.ts";
import { formatWithD2 } from "./lint.ts";
import { templateCallSpans, templateSites } from "./templates.ts";

/** d2 v0.12.0 SVG with the default dagre layout. Null when d2 writes no file. */
function dagreSvg(source: string): string | null {
  const bin = TEST_D2;
  if (!bin) {
    assert.ok(!REQUIRE_D2, "D2T_REQUIRE_D2=1 but no runnable d2 was found");
    return null;
  }
  const dir = mkdtempSync(join(tmpdir(), "d2t-svg-"));
  const file = join(dir, "in.d2");
  writeFileSync(file, source.endsWith("\n") ? source : `${source}\n`);
  const svg = join(dir, "out.svg");
  const run = spawnSync(bin, [file, svg, "--pad", "0", "--theme", "0"], { encoding: "utf8" });
  if (run.status !== 0) return null;
  try {
    return readFileSync(svg, "utf8");
  } catch {
    return null;
  }
}

function assertSameSvg(folded: string, unfolded: string): void {
  const left = dagreSvg(folded);
  const right = dagreSvg(unfolded);
  if (!TEST_D2) return;
  assert.equal(typeof left, "string");
  assert.equal(left, right);
}

function validD2(source: string, name: string, render = true) {
  const bin = TEST_D2;
  if (!bin) return;
  const dir = mkdtempSync(join(tmpdir(), "d2t-"));
  const file = join(dir, `${name}.d2`);
  writeFileSync(file, source);
  const validated = spawnSync(bin, ["validate", file], { encoding: "utf8" });
  assert.equal(
    validated.status,
    0,
    `d2 validate failed for ${name}:\n${source}\n${validated.stdout}\n${validated.stderr}`,
  );
  if (!render) return;
  const rendered = spawnSync(bin, ["--layout", "elk", "--pad", "8", file, join(dir, `${name}.svg`)], {
    encoding: "utf8",
  });
  assert.equal(rendered.status, 0, `d2 render failed for ${name}:\n${rendered.stderr}`);
}

test("paper example nests by parent id and rewrites connections", () => {
  const src = `app,: "Application" {
  api,app: "API"
  auth,api: "Authentication"
  users,api: "Users"
  db,app: "Database"
}

auth -> users
users -> db
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(
    out.d2,
    `app: "Application" {
  api: "API"
  api.auth: "Authentication"
  api.users: "Users"
  db: "Database"
}
app.api.auth -> app.api.users
app.api.users -> app.db
`,
  );
  assert.deepEqual(
    out.links.map((l) => `${l.from} ${l.arrow} ${l.to}`),
    ["auth -> users", "users -> db"],
  );
  validD2(out.d2, "paper");
});

test("flat declarations stay in source order", () => {
  const src = `auth,api: Authentication
users,api: Users
db,app: Database
api,app: API
app,: Application

auth -> users
users -> db
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(
    out.d2,
    /app\.api\.auth: Authentication\napp\.api\.users: Users\napp\.db: Database\napp\.api: API\napp: Application\napp\.api\.auth -> app\.api\.users\napp\.api\.users -> app\.db\n$/,
  );
  validD2(out.d2, "flat");
});

test("relocating is a parent-id edit; connections stay put", () => {
  const src = `app,: Application
api,app: API
auth,api: Authentication
users,api: Users
db,api: Database

auth -> users: session
users -> db: query
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /app\.api\.db: Database/);
  assert.match(out.d2, /app\.api\.users -> app\.api\.db: query/);
  validD2(out.d2, "relocate");
});

test("labels can change without changing paths", () => {
  const src = `app,: "Renamed application"
api,app: "Public API"
api -> app: calls
`;
  const out = compile(src);
  assert.equal(out.objects.find((o) => o.id === "api")?.path, "app.api");
  assert.match(out.d2, /app\.api -> app: calls/);
  validD2(out.d2, "relabel");
});

test("properties, vars, direction, and edge styles are preserved", () => {
  const src = `vars: {
  d2-config: {
    layout-engine: elk
  }
}

direction: right

app,: "Application" {
  api,app: "API" {
    shape: hexagon
  }
  db,app: "Database" {
    shape: cylinder
    style.multiple: true
  }
}

api -> db: queries {
  style.stroke: "#c4552a"
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /vars: \{\n  d2-config: \{\n    layout-engine: elk\n  \}\n\}/);
  assert.match(out.d2, /direction: right/);
  assert.match(out.d2, /shape: cylinder\n    style\.multiple: true/);
  assert.match(out.d2, /app\.api -> app\.db: queries \{\n  style\.stroke: "#c4552a"\n\}/);
  validD2(out.d2, "styles");
});

test("nested keys with no parent id inherit the enclosing shape", () => {
  const src = `vars: {
  d2-config: {
    layout-engine: tala
  }
}

direction: right

app,: "Application" {
  api: "API" {
    shape: hexagon
  }
  db,app: "Database" {
    shape: cylinder
    style.multiple: true
  }
}

api -> db: queries {
  style.stroke: "#c4552a"
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.objects.find((o) => o.id === "api")?.path, "app.api");
  assert.equal(out.objects.find((o) => o.id === "db")?.path, "app.db");
  assert.equal(out.objects.some((o) => o.id === "shape"), false);
  assert.match(out.d2, /app\.api -> app\.db: queries \{\n  style\.stroke: "#c4552a"\n\}/);
  assert.match(out.d2, /api: "API" \{\n    shape: hexagon\n  \}/);
  validD2(out.d2, "inherit");
});

test("nested plain keys chain, and sql columns stay columns", () => {
  const src = `app,: App {
  api: API {
    auth: Auth
  }
  users: {
    shape: sql_table
    id: int {constraint: primary_key}
    name: string
  }
}
auth -> api
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.objects.find((o) => o.id === "auth")?.path, "app.api.auth");
  assert.equal(out.objects.find((o) => o.id === "users")?.path, "app.users");
  assert.equal(out.objects.some((o) => o.id === "name"), false);
  assert.match(out.d2, /app\.api\.auth -> app\.api/);
  assert.match(out.d2, /name: string/);
  validD2(out.d2, "inherit-chain", false);
});

test("documents without a shape declaration pass through unchanged", () => {
  const src = "a -> b: hello\n";
  const out = compile(src);
  assert.equal(out.passthrough, true);
  assert.equal(out.d2, src);
});

test("a block string opened with text on the fence line closes at the end of a later line", () => {
  const src = "x: || meow\nmeo\n# ok\n    code\nyes ||\n";
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.diagnostics.some((d) => d.message.includes("Unterminated")), false);
  assert.match(out.d2, /yes \|\|/);
});

test("a quoted block string keeps its fence", () => {
  const src = "x: |'\n\tbs\n'|\n";
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /\|'\n\tbs\n'\|/);
});

test("a connection continued with a backslash is one arrow", () => {
  const src = "super long shape id here --\\\n  -> super long shape id even longer here\n";
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.d2, src);
});

test("a UTF-16 LE diagram is decoded before it is compiled", () => {
  const src = "\u00ff\u00fex\u0000 \u0000-\u0000>\u0000 \u0000y\u0000\n\u0000";
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /x -> y/);
  assert.equal(out.d2.includes("\u0000"), false);
});

test("a root key does not need a comma", () => {
  const src = "x: {\n  shape: circle\n}";
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.passthrough, false);
  assert.equal(out.objects.map((o) => `${o.id}=${o.path}`).join(","), "x=x");
  assert.match(out.d2, /shape: circle/);
  validD2(out.d2, "root-bare");
});

test("missing parents and cycles are errors, and a missing endpoint is created", () => {
  const src = `a,: A
b,missing: Orphan
c,d: C
d,c: D
nope -> a
`;
  const out = compile(src);
  assert.equal(out.ok, false);
  const messages = out.diagnostics.map((d) => d.message);
  assert.equal(messages.some((m) => m.includes('Duplicate stable identifier "a"')), false);
  assert.ok(messages.some((m) => m.includes('Missing parent "missing"')));
  assert.ok(messages.some((m) => m.includes("Parent cycle")));
  assert.equal(messages.some((m) => m.includes('Unknown stable identifier "nope"')), false);
  assert.ok(out.objects.some((o) => o.id === "nope" && o.path === "nope"));
  assert.match(out.d2, /nope -> a/);
  assert.ok(out.d2.includes("b: Orphan"));
});

test("extra comma components warn and do not fail the compile", () => {
  const src = `app,: App
api,app,future: API
`;
  const out = compile(src);
  assert.equal(out.ok, true);
  assert.ok(out.diagnostics.some((d) => d.severity === "warning" && d.message.includes("Extra key")));
  assert.match(out.d2, /api: API/);
  validD2(out.d2, "extra");
});

test("quoted stable ids and chain connections", () => {
  const src = `"my app,": "My Application"
"my api,my app": API
"worker,my api": Worker
worker -> "my api" -> "my app": hop
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /"my app": "My Application"/);
  assert.match(out.d2, /"my app"\."my api"\.worker -> "my app"\."my api" -> "my app": hop/);
  validD2(out.d2, "quoted");
});

test("block-string labels and near: references resolve", () => {
  const src = `a,: A
b,a: B
c,a: |md
  # Cache
  redis
| {
  near: b
  shape: cylinder
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /a\.c: \|md\n  # Cache\n  redis\n\| \{/);
  assert.match(out.d2, /near: a\.b/);
  // `near: <object>` is legal D2 but neither dagre nor elk will render it.
  validD2(out.d2, "block", false);
});

test("classes and vars are not scanned for stable ids", () => {
  const src = `classes: {
  box: {
    tooltip: "ghost,app: Ghost"
  }
}
vars: {
  note: "ghost,app: Ghost"
}
app,: App
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.objects.map((o) => o.id).join(","), "app");
  assert.match(out.d2, /tooltip: "ghost,app: Ghost"/);
  assert.match(out.d2, /note: "ghost,app: Ghost"/);
  validD2(out.d2, "opaque-classes");
});

test("ordinary edges between non-ids are left in place", () => {
  const src = `app,: App
legend -> key: not stable
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /legend -> key: not stable/);
  assert.equal(out.diagnostics.length, 0);
  assert.deepEqual(
    out.links.map((l) => `${l.from} ${l.arrow} ${l.to}`),
    ["legend -> key"],
  );
  validD2(out.d2, "mixed-edge");
});

test("comments travel with their declaration", () => {
  const src = `app,: App {
  # primary surface
  api,app: API
}
`;
  const out = compile(src);
  assert.match(out.d2, /# primary surface\n  api: API/);
  validD2(out.d2, "comments");
});

test("rewrites use parsed endpoints, not substring replacement", () => {
  const src = `# api app application author — comment must stay
app,: Application
api,app: API
api2,app: API 2
application,app: Whole application
author,app: Author
a,app: A

note,app: |md
  api is documentation, not app.api
  author and application stay words
|

api -> api2: api calls api2
api2 -> application: not the api
author -> a: author is not a
a -> api -> app: chain
api -> api2

badge,app: Badge {
  near: api
  tooltip: api
  label: application
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.deepEqual(
    out.objects.map((o) => `${o.id}=${o.path}`),
    [
      "app=app",
      "api=app.api",
      "api2=app.api2",
      "application=app.application",
      "author=app.author",
      "a=app.a",
      "note=app.note",
      "badge=app.badge",
    ],
  );
  const edges = out.d2
    .split("\n")
    .filter((line) => line.includes("->"))
    .map((line) => line.trim());
  assert.deepEqual(edges, [
    "app.api -> app.api2: api calls api2",
    "app.api2 -> app.application: not the api",
    "app.author -> app.a: author is not a",
    "app.a -> app.api -> app: chain",
    "app.api -> app.api2",
  ]);
  assert.match(out.d2, /# api app application author — comment must stay/);
  assert.match(out.d2, /api is documentation, not app\.api/);
  assert.match(out.d2, /author and application stay words/);
  assert.match(out.d2, /near: app\.api/);
  assert.match(out.d2, /tooltip: api/);
  assert.match(out.d2, /label: application/);
  assert.equal(/app\.app\b/.test(out.d2), false);
  assert.equal(out.d2.includes("app.api2"), true);
  assert.equal(out.d2.includes("app.api calls"), false);
  validD2(out.d2, "no-blind-replace", false);
});

test("symbol spans are whole tokens, including parent ids", () => {
  const src = `app,: Application
api,app: API
api2,app: API 2
auth,api: Auth
# api in a comment stays
note,app: |md
  api and application
|
auth -> api -> api2: api calls
badge,app: Badge {
  near: api
  tooltip: api
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  const slice = (symbol: string) =>
    out.symbols.filter((use) => use.symbol === symbol).map((use) => src.slice(use.offset, use.offset + use.length));
  assert.deepEqual(slice("api").sort(), ["api", "api", "api", "api"]);
  assert.deepEqual(
    out.symbols.filter((use) => use.symbol === "api").map((use) => use.role).sort(),
    ["declare", "endpoint", "near", "parent"],
  );
  assert.deepEqual(slice("api2"), ["api2", "api2"]);
  assert.equal(slice("application").length, 0);
  assert.equal(src.slice(src.indexOf("tooltip: ") + "tooltip: ".length, src.indexOf("tooltip: ") + "tooltip: ".length + 3), "api");
  const tooltipUses = out.symbols.filter((use) => src.slice(use.offset, use.offset + use.length) === "api" && use.role !== "declare" && use.role !== "parent" && use.role !== "endpoint" && use.role !== "near");
  assert.equal(tooltipUses.length, 0);

  const plain = `app.api -> app: calls
app -> app.api
`;
  const pathUses = collectSymbols(plain);
  const api = pathUses.filter((use) => plain.slice(use.offset, use.offset + use.length) === "api");
  assert.equal(api.length, 2);
  assert.ok(api.every((use) => use.symbol === "app.api"));
  const apps = pathUses.filter((use) => plain.slice(use.offset, use.offset + use.length) === "app");
  assert.ok(apps.every((use) => use.symbol === "app"));
  assert.equal(apps.length, 4);
});

test("rename touches parent ids and skips lookalike tokens", () => {
  const src = `app,: Application
api,app: API
api2,app: API 2
auth,api: Auth
auth -> api -> api2: api calls
badge,app: Badge {
  near: api
  tooltip: api
}
`;
  const at = src.indexOf("api,app");
  const renamed = renameAt(src, at, "service");
  assert.equal(renamed.ok, true);
  if (!renamed.ok) return;
  assert.match(renamed.source, /service,app: API/);
  assert.match(renamed.source, /auth,service: Auth/);
  assert.match(renamed.source, /auth -> service -> api2: api calls/);
  assert.match(renamed.source, /near: service/);
  assert.match(renamed.source, /tooltip: api/);
  assert.match(renamed.source, /api2,app: API 2/);
  assert.equal(renamed.source.includes("service2"), false);

  const plain = `x.api -> y: calls\nz -> x.api\n`;
  const path = renameAt(plain, plain.indexOf("api"), "svc");
  assert.equal(path.ok, true);
  if (!path.ok) return;
  assert.equal(path.source, `x.svc -> y: calls\nz -> x.svc\n`);
});

test("block nesting past 64 is an error", () => {
  let src = "app,: App {\n";
  for (let i = 0; i < 70; i++) src += `${"  ".repeat(i + 1)}n${i}: {\n`;
  for (let i = 70; i >= 0; i--) src += `${"  ".repeat(i)}}\n`;
  const out = compile(src);
  assert.equal(out.ok, false);
  assert.ok(out.diagnostics.some((d) => d.message.includes("nesting exceeds")));
});

test("reverse and bidirectional arrows resolve stable ids", () => {
  const src = `app,: App
api,app: API
db,app: DB
db <- api: back
api <-> db: both
(api <- db)
api <- db -> api
api<->db
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.deepEqual(
    out.links.map((l) => `${l.from} ${l.arrow} ${l.to}`),
    ["db <- api", "api <-> db", "api <- db", "api <- db", "db -> api", "api <-> db"],
  );
  assert.match(out.d2, /app\.db <- app\.api: back/);
  assert.match(out.d2, /app\.api <-> app\.db: both/);
  assert.match(out.d2, /\(app\.api <- app\.db\)/);
  assert.match(out.d2, /app\.api <- app\.db -> app\.api/);
  assert.match(out.d2, /app\.api <-> app\.db\n/);
  validD2(out.d2, "arrows");
});

test("later declarations cascade and reuse a known parent", () => {
  const src = `external: Outside
border,external: Border
external: {
  style.multiple: true
}
border: {
  shape: hexagon
}
a,: First
a,: Second {
  style.opacity: 0.4
}
external -> border
border <- external
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.deepEqual(
    out.objects.map((o) => `${o.id}=${o.path}`),
    ["external=external", "border=external.border", "a=a"],
  );
  assert.match(out.d2, /external: Outside/);
  assert.match(out.d2, /style\.multiple: true/);
  assert.match(out.d2, /border: Border/);
  assert.match(out.d2, /shape: hexagon/);
  assert.match(out.d2, /a: First\na: Second \{\n  style\.opacity: 0\.4\n\}/);
  assert.match(out.d2, /external -> external\.border/);
  assert.match(out.d2, /external\.border <- external/);
  validD2(out.d2, "cascade");
});

test("an explicit different parent is a mismatch", () => {
  const out = compile("border,external: B\nexternal,: Outside\nborder,other: C\n");
  assert.equal(out.ok, false);
  assert.ok(out.diagnostics.some((d) => d.message.includes("Parent mismatch")));
  assert.equal(out.objects.find((o) => o.id === "border")?.path, "external.border");
});

test("templates expand and are removed from the output", () => {
  const src = `vars: {
  d2-config: {
    layout-engine: elk
  }
  templates: {
    me: {
      shape: circle
      style.fill: red
    }
    row: {
      [[me]]
      direction: right
    }
  }
}

box: {
  [[row]]
}
# [[me]] stays in a comment
tooltip: "kept"
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /layout-engine: elk/);
  assert.equal(out.d2.includes("templates"), false);
  assert.match(out.d2, /shape: circle/);
  assert.match(out.d2, /style\.fill: red/);
  assert.match(out.d2, /direction: right/);
  assert.match(out.d2, /# \[\[me\]\] stays/);
  assert.match(out.d2, /tooltip: "kept"/);
  validD2(out.d2, "template");
});

test("a template can declare stable ids", () => {
  const src = `vars: {
  templates: {
    me: {
      api,app: API
    }
  }
}
app,: App {
  [[me]]
}
api -> app
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.objects.find((o) => o.id === "api")?.path, "app.api");
  assert.match(out.d2, /app\.api -> app/);
  const decl = out.symbols.find((use) => use.symbol === "api" && use.role === "declare");
  assert.ok(decl);
  assert.equal(src.slice(decl.offset, decl.offset + decl.length), "api");
  validD2(out.d2, "template-id");
});

test("template arguments are positional and quoted strings unwrap inside labels", () => {
  const src = `vars: {
  templates: {
    link: {
      [[1]] -> [[4]]: "[[3]]" {
        style.opacity: [[2]]
      }
    }
  }
}
[[link,param1,1,"aest",api]]
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /param1 -> api: "aest" \{\n  style\.opacity: 1\n\}/);
  validD2(out.d2, "template-args");
});

test("an explicit template block nests under the id and merges with a later map", () => {
  const block = compile(`vars: {
  templates: {
    team: {
      [[1]]: {
        a: A
        b: B
      }
    }
    person: {
      [[1]]: "[[2]]" {
        shape: person
        buddy,[[1]]: Buddy
      }
    }
    node: {
      [[1]]
    }
  }
}
[[team,alice]]
alice: {
  kid: Kid
}
[[person,ann,"Ann"]]
[[node,solo]]
`, { banner: false });
  assert.equal(block.ok, true, JSON.stringify(block.diagnostics));
  assert.match(block.d2, /alice: \{\n  a: A\n  b: B\n  kid: Kid\n\}/);
  assert.match(block.d2, /ann: "Ann" \{\n  shape: person\n  buddy: Buddy\n\}/);
  assert.match(block.d2, /^solo\n/m);
  const paths = block.objects.map((obj) => obj.path).sort();
  assert.deepEqual(paths, ["alice", "alice.a", "alice.b", "alice.kid", "ann", "ann.buddy", "solo"]);
  const childSrc = `vars: {
  templates: {
    team: {
      [[1]]: {
        a: A
      }
    }
  }
}
[[team,alice]]
`;
  const child = compile(childSrc, { banner: false }).symbols.find((use) => use.role === "declare" && use.symbol === "a");
  assert.ok(child);
  const renamed = renameAt(childSrc, child.offset, "alpha");
  assert.equal(renamed.ok, true);
  if (renamed.ok) assert.match(compile(renamed.source, { banner: false }).d2, /alice: \{\n  alpha: A\n\}/);
  validD2(block.d2, "template-explicit-block");
});

test("a null or a label ends a fold, and the next block is its own statement", () => {
  const src = `a: {
  x: 1
}
a: null
a: {
  y: 2
}
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.d2, src);
  assert.equal(out.d2.includes("null {"), false);
  const swallowed = `a: {
  x: 1
}
a: null {
  y: 2
}
`;
  assertSameSvg(out.d2, src);
  if (TEST_D2) assert.equal(dagreSvg(swallowed), null);

  const labeled = compile(`a: {\n  x: 1\n}\na: hello\na: {\n  y: 2\n}\n`, { banner: false });
  assert.equal(labeled.d2, `a: {\n  x: 1\n}\na: hello\na: {\n  y: 2\n}\n`);
  assertSameSvg(labeled.d2, `a: {\n  x: 1\n}\na: hello\na: {\n  y: 2\n}\n`);
});

test("a block is not folded across an edge, a comment, or another shape", () => {
  const edge = `a: {
  x: 1
}
a -> b: mid
a: {
  y: 2
}
`;
  const out = compile(edge, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.d2, edge);
  const moved = `a: {
  x: 1
  y: 2
}
a -> b: mid
`;
  assertSameSvg(out.d2, edge);
  if (TEST_D2) assert.notEqual(dagreSvg(moved), dagreSvg(edge));

  const noted = compile(`a: {\n  x: 1\n}\n# note\na: {\n  y: 2\n}\n`, { banner: false });
  assert.equal(noted.d2, `a: {\n  x: 1\n}\n# note\na: {\n  y: 2\n}\n`);

  const between = `a: {
  x: 1
}
b: {
  z: 9
}
a: {
  y: 2
}
`;
  const other = compile(between, { banner: false });
  assert.equal(other.d2, between);
  const pulled = `a: {
  x: 1
  y: 2
}
b: {
  z: 9
}
`;
  assertSameSvg(other.d2, between);
  if (TEST_D2) assert.notEqual(dagreSvg(pulled), dagreSvg(between));
});

test("repeated template blocks keep a colon and fold only consecutive blocks", () => {
  const src = `vars: {
  templates: {
    week: {
      week[[1]]: Week [[1]] {
        class: [week,week[[1]]]
      }
    }
    sprint: {
      sprint[[1]],: Sprint [[1]] {
        class: [sprint; sprint[[1]]]
        [[week,1]]
        [[week,2]]
        [[week,3]]
        [[week,4]]
      }
    }
    worktype: {
      sprint[[2]],: {
        week[[3]]: {
          [[1]]: {class: [worktype; [[1]]]}
        }
      }
    }
  }
}
grid-rows: 2
grid-gap: 0
sprints: {
  width: 400
  style.stroke: transparent
}
[[sprint,1]]
[[sprint,2]]
[[worktype,dev,1,1]]
[[worktype,dev,1,2]]
[[worktype, qa,1,3]]
[[worktype, qa,1,4]]
[[worktype, planning,2,3]]
[[worktype, planning,2,4]]
[[worktype, cyberreview,2,2]]
[[worktype, cyberreview,2,1]]
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  // sprint2 is written between the sprint shell and the worktypes, so each
  // sprint stays two blocks. One block would walk cyberreview before planning.
  assert.equal(out.d2.match(/^sprint1:/gm)?.length, 2);
  assert.equal(out.d2.match(/^sprint2:/gm)?.length, 2);
  assert.equal(out.d2.includes("sprint1 {"), false);
  assert.equal(out.d2.includes("week1 {"), false);
  const shell1 = out.d2.indexOf("sprint1: Sprint 1");
  const shell2 = out.d2.indexOf("sprint2: Sprint 2");
  const dev = out.d2.indexOf("\n    dev:");
  assert.ok(shell1 >= 0 && shell1 < shell2 && shell2 < dev);
  assert.match(out.d2, /week1: Week 1 \{\n    class: \[week,week1\]\n  \}/);
  assert.match(out.d2, /sprint1: \{\n  week1: \{\n    dev: \{\n      class: \[worktype; dev\]\n    \}\n  \}\n  week2: \{\n    dev: \{\n      class: \[worktype; dev\]\n    \}\n  \}/);
  assert.match(out.d2, /sprint2: \{\n  week3: \{\n    planning: \{\n      class: \[worktype; planning\]\n    \}\n  \}/);
  const paths = out.objects.map((obj) => obj.path);
  assert.equal(new Set(paths).size, paths.length);
  assert.equal(paths.filter((path) => path === "sprint1").length, 1);
  assert.equal(paths.filter((path) => path === "sprint1.week1").length, 1);
  assert.ok(paths.includes("sprint1.week1.dev"));
  assert.ok(paths.includes("sprint2.week1.cyberreview"));

  const shell = (n: number) => {
    const weeks = [1, 2, 3, 4]
      .map((week) => `  week${week}: Week ${week} {\n    class: [week,week${week}]\n  }`)
      .join("\n");
    return `sprint${n}: Sprint ${n} {\n  class: [sprint; sprint${n}]\n${weeks}\n}\n`;
  };
  const call = (sprint: number, week: number, name: string) =>
    `sprint${sprint}: {\n  week${week}: {\n    ${name}: {\n      class: [worktype; ${name}]\n    }\n  }\n}\n`;
  const head = `grid-rows: 2
grid-gap: 0
sprints: {
  width: 400
  style.stroke: transparent
}
`;
  const unfolded = head + shell(1) + shell(2) +
    call(1, 1, "dev") + call(1, 2, "dev") + call(1, 3, "qa") + call(1, 4, "qa") +
    call(2, 3, "planning") + call(2, 4, "planning") + call(2, 2, "cyberreview") + call(2, 1, "cyberreview");
  assertSameSvg(out.d2, unfolded);
  const merged = head +
    `sprint1: Sprint 1 {
  class: [sprint; sprint1]
  week1: Week 1 {
    class: [week,week1]
    dev: {
      class: [worktype; dev]
    }
  }
  week2: Week 2 {
    class: [week,week2]
    dev: {
      class: [worktype; dev]
    }
  }
  week3: Week 3 {
    class: [week,week3]
    qa: {
      class: [worktype; qa]
    }
  }
  week4: Week 4 {
    class: [week,week4]
    qa: {
      class: [worktype; qa]
    }
  }
}
sprint2: Sprint 2 {
  class: [sprint; sprint2]
  week1: Week 1 {
    class: [week,week1]
    cyberreview: {
      class: [worktype; cyberreview]
    }
  }
  week2: Week 2 {
    class: [week,week2]
    cyberreview: {
      class: [worktype; cyberreview]
    }
  }
  week3: Week 3 {
    class: [week,week3]
    planning: {
      class: [worktype; planning]
    }
  }
  week4: Week 4 {
    class: [week,week4]
    planning: {
      class: [worktype; planning]
    }
  }
}
`;
  if (TEST_D2) assert.notEqual(dagreSvg(merged), dagreSvg(unfolded));
  validD2(out.d2, "calctest-sprints");
});

test("flat templates stay flat, including a vars id and two sibling shapes", () => {
  const out = compile(`vars: {
  templates: {
    color: {
      [[1]]: [[2]]
      note: hi
    }
    pair: {
      [[1]]: Left
      [[2]]: Right
    }
  }
}
[[color,red,"#FF0000"]]
[[pair,one,two]]
`, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.d2, 'red: "#FF0000"\nnote: hi\none: Left\ntwo: Right\n');
  assert.deepEqual(out.objects.map((obj) => obj.path), ["red", "note", "one", "two"]);
  validD2(out.d2, "template-flat");
});

test("unknown templates and cycles are errors", () => {
  const missing = compile("[[nope]]\n");
  assert.equal(missing.ok, false);
  assert.ok(missing.diagnostics.some((d) => d.message.includes('Unknown template "nope"')));

  const cycle = compile(`vars: {
  templates: {
    a: {
      [[b]]
    }
    b: {
      [[a]]
    }
  }
}
[[a]]
`);
  assert.equal(cycle.ok, false);
  assert.ok(cycle.diagnostics.some((d) => d.message.includes("Template cycle")));
});

test("globs stay between the declarations they were written between", () => {
  const src = `a,: A
*: { style.fill: red }
b,: B
a -> b
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /a: A\n\*: \{ style\.fill: red \}\nb: B\na -> b\n/);
  validD2(out.d2, "glob-order");
});

test("template sites point at the definition and the expansion", () => {
  const src = `vars: {
  templates: {
    service: {
      shape: hexagon
    }
  }
}
api: API {
  [[service]]
}
`;
  const sites = templateSites(src);
  assert.equal(sites.length, 1);
  assert.equal(sites[0].name, "service");
  assert.match(sites[0].expanded, /shape: hexagon/);
  assert.equal(src.slice(sites[0].definition, sites[0].definition + "service".length), "service");
});

test("template call spans name the callee and number the arguments", () => {
  const src = `[[link,api,db,"reads"]]
# [[skip,no]]
[[1]]
[[service]]
|md
  [[hidden]]
|
`;
  const spans = templateCallSpans(src);
  assert.deepEqual(
    spans.map((call) => ({
      name: call.name,
      text: src.slice(call.nameAt, call.nameAt + call.name.length),
      args: call.args.map((arg) => `${arg.index}:${src.slice(arg.at, arg.end)}`),
    })),
    [
      { name: "link", text: "link", args: ['1:api', '2:db', '3:"reads"'] },
      { name: "service", text: "service", args: [] },
    ],
  );
});

test("completion offers shapes, connection targets, and template names", () => {
  const src = `vars: {
  templates: {
    service: { shape: hexagon }
  }
}
api,app: API
db,app: Database
api -> 
shape: hex
[[s]]
`;
  const arrowAt = src.indexOf("api -> ") + "api -> ".length;
  assert.deepEqual(
    suggest(src, arrowAt).map((item) => item.label).sort(),
    ["api", "db"],
  );
  const shapeAt = src.indexOf("shape: hex") + "shape: hex".length;
  assert.deepEqual(
    suggest(src, shapeAt).map((item) => item.label),
    ["hexagon"],
  );
  const hierarchyAt = src.indexOf("shape: hex");
  const hierarchySrc = `${src.slice(0, hierarchyAt)}shape: h`;
  assert.ok(suggest(hierarchySrc, hierarchySrc.length).some((item) => item.label === "hierarchy"));
  const layoutSrc = "layout: s";
  assert.ok(suggest(layoutSrc, layoutSrc.length).some((item) => item.label === "sequence"));
  const portSrc = "shape: p";
  assert.ok(suggest(portSrc, portSrc.length).some((item) => item.label === "port"));
  const colorSrc = "style.fill-pattern.c";
  assert.deepEqual(
    suggest(colorSrc, colorSrc.length).map((item) => item.label),
    ["fill-pattern.color"],
  );
  const callAt = src.indexOf("[[s") + "[[s".length;
  assert.deepEqual(
    suggest(src, callAt).map((item) => item.label),
    ["service"],
  );
});

test("banner option names the source file", () => {
  const out = compile("app,: App\n", { banner: true, filename: "diagrams/app.d2t" });
  assert.match(out.d2, /^# Generated by d2t from app\.d2t/);
});

test("templates expand inside classes and nested maps", () => {
  const src = `vars: {
  templates: {
    service: {
      shape: hexagon
      style.fill: "#c4552a"
    }
    paint: {
      stroke: "#c4552a"
      stroke-width: 2
    }
    hot: {
      "#c4552a"
    }
  }
}
classes: {
  service: [[service]]
}
app,: App {
  api,app: API {
    class: service
    style: {
      [[paint]]
    }
    style.stroke: [[hot,"#c4552a"]]
  }
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.d2.includes("[["), false);
  assert.match(
    out.d2,
    /classes: \{\n  service: \{\n    shape: hexagon\n    style\.fill: "#c4552a"\n  \}\n\}/,
  );
  assert.match(out.d2, /style: \{\n      stroke: "#c4552a"\n      stroke-width: 2\n    \}/);
  assert.match(out.d2, /style\.stroke: "#c4552a"/);
  validD2(out.d2, "class-template");

  const bin = TEST_D2;
  if (!bin) return;
  const formatted = formatWithD2(src, bin);
  assert.equal(formatted.ok, true, JSON.stringify(formatted));
  if (!formatted.ok) return;
  assert.match(formatted.text, /service: \[\[service\]\]/);
  assert.match(formatted.text, /\[\[paint\]\]/);
  assert.match(formatted.text, /\[\[hot,"#c4552a"\]\]/);
  assert.doesNotMatch(formatted.text, / # c4552a/);
});

test("d2 fmt leaves a live #> comment unchanged", { skip: !TEST_D2 && !REQUIRE_D2 }, () => {
  assert.ok(TEST_D2, "D2T_REQUIRE_D2=1 but no runnable d2 was found");
  const src = "a: A\n#> kept [[x]]\n";
  const formatted = formatWithD2(src, TEST_D2 as string);
  assert.equal(formatted.ok, true, JSON.stringify(formatted));
  if (!formatted.ok) return;
  assert.match(formatted.text, /#> kept \[\[x\]\]/);
  assert.equal(compile(formatted.text, { banner: false }).d2, compile(src, { banner: false }).d2);
});

/** The fake file systems below use POSIX paths; Windows resolves them against a drive. */
const posix = (file: string) => file.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");

test("d2 imports pass through and d2t spreads merge templates", () => {
  const lib = `/proj/lib.d2t`;
  const other = `/proj/other.d2t`;
  const files: Record<string, string> = {
    [lib]: `vars: {\n  templates: {\n    service: {\n      shape: circle\n    }\n    note: {\n      label: Note\n    }\n  }\n}\nlegend: Legend\n`,
    [other]: `vars: {\n  templates: {\n    service: {\n      shape: square\n    }\n  }\n}\n`,
    "/proj/mid.d2t": `...@templates.d2t\n`,
    "/proj/templates.d2t": `vars: {\n  templates: {\n    service: {\n      shape: hexagon\n      style.fill: "#c4552a"\n    }\n  }\n}\n`,
  };
  const readFile = (file: string) => (files[posix(file)] ? { ok: true as const, text: files[posix(file)] } : { ok: false as const, reason: "missing" as const });
  const src = `...@colors.d2
box: @box.d2
...@plain
...@lib.d2t
...@other.d2t
vars: {
  templates: {
    service: {
      shape: hexagon
    }
  }
}
app,: App {
  api,app: API {
    [[service]]
  }
  db,app: Database {
    [[note]]
  }
}
`;
  const out = compile(src, { filename: "/proj/app.d2t", readFile, banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /\.\.\.@colors\.d2/);
  assert.match(out.d2, /box: @box\.d2/);
  assert.match(out.d2, /\.\.\.@plain/);
  assert.equal(out.d2.includes(".d2t"), false);
  assert.match(out.d2, /legend: Legend/);
  assert.match(out.d2, /shape: hexagon/);
  assert.equal(out.d2.includes("shape: circle"), false);
  assert.equal(out.d2.includes("shape: square"), false);
  assert.match(out.d2, /label: Note/);
  assert.ok(out.diagnostics.some((d) => d.severity === "warning" && d.message.includes("hidden by a template in this file")));
  assert.ok(out.diagnostics.some((d) => d.severity === "warning" && d.message.includes("hidden by lib.d2t")));
  assert.equal(out.diagnostics.find((d) => d.message.includes("hidden by a template"))?.line, 8);
  validD2(out.d2.replace(/\.\.\.@colors\.d2\n/, "").replace(/box: @box\.d2\n/, "").replace(/\.\.\.@plain\n/, ""), "d2t-import");

  const transitive = compile(`...@mid.d2t\napp: App {\n  [[service]]\n}\n`, { filename: "/proj/app.d2t", readFile, banner: false });
  assert.equal(transitive.ok, true, JSON.stringify(transitive.diagnostics));
  assert.match(transitive.d2, /shape: hexagon/);
  assert.match(transitive.d2, /style\.fill: "#c4552a"/);
  assert.deepEqual(transitive.imports.map(posix), ["/proj/mid.d2t", "/proj/templates.d2t"]);

  const only = compile(files["/proj/templates.d2t"], { filename: "/proj/templates.d2t", readFile, banner: false });
  assert.equal(only.ok, true, JSON.stringify(only.diagnostics));
  assert.equal(only.templateOnly, true);
  assert.equal(only.d2.trim(), "");

  const missing = compile("...@missing.d2t\napp,: App\n", { filename: "/proj/app.d2t", readFile, banner: false });
  assert.equal(missing.ok, false);
  const miss = missing.diagnostics.find((d) => d.message.includes("no such file"));
  assert.ok(miss);
  assert.equal(miss?.line, 1);
  assert.equal(miss?.column, 1);

  const keyed = compile("box: @lib.d2t\n", { filename: "/proj/app.d2t", readFile, banner: false });
  assert.equal(keyed.ok, false);
  assert.ok(keyed.diagnostics.some((d) => d.message.includes("d2t imports are spreads")));

  const cycleFiles: Record<string, string> = {
    "/proj/a.d2t": "...@b.d2t\n",
    "/proj/b.d2t": "...@a.d2t\n",
  };
  const cycle = compile(cycleFiles["/proj/a.d2t"], {
    filename: "/proj/a.d2t",
    readFile: (file) => (cycleFiles[posix(file)] ? { ok: true, text: cycleFiles[posix(file)] } : { ok: false, reason: "missing" }),
    banner: false,
  });
  assert.equal(cycle.ok, false);
  assert.ok(cycle.diagnostics.some((d) => d.message.includes("Import cycle: a.d2t -> b.d2t -> a.d2t")));

  const linkedSrc = `...@lib.d2t\n[[note]]\n`;
  const foreign = linkImports(linkedSrc, "/proj/app.d2t", readFile).foreign;
  const sites = templateSites(linkedSrc, foreign);
  const note = sites.find((site) => site.name === "note");
  assert.equal(note?.file && posix(note.file), "/proj/lib.d2t");
  assert.equal(files[lib].slice(note?.definition ?? 0, (note?.definition ?? 0) + 4), "note");
  const callAt = linkedSrc.indexOf("[[n") + 3;
  const names = suggest(linkedSrc, callAt, { filename: "/proj/app.d2t", readFile }, foreign).map((item) => item.label);
  assert.deepEqual(names, ["note"]);
});

test("vars d2-config is kept, from the file and from imports, and templates are still removed", () => {
  const files: Record<string, string> = {
    "/proj/theme.d2t": `vars: {\n  d2-config: {\n    theme-id: 4\n    dark-theme-id: 200\n  }\n}\n`,
    "/proj/both.d2t": `vars: {\n  d2-config: {\n    layout-engine: elk\n  }\n  templates: {\n    box: {\n      shape: circle\n    }\n  }\n}\nz: Z\n`,
  };
  const readFile = (file: string) => (files[posix(file)] ? { ok: true as const, text: files[posix(file)] } : { ok: false as const, reason: "missing" as const });
  const local = compile(`vars: {\n  d2-config: {\n    pad: 20\n    sketch: true\n    center: true\n  }\n  templates: {\n    box: {\n      shape: circle\n    }\n  }\n}\nx: X {\n  [[box]]\n}\n`, { filename: "/proj/app.d2t", readFile, banner: false });
  assert.equal(local.ok, true, JSON.stringify(local.diagnostics));
  assert.match(local.d2, /d2-config: \{\n\s+pad: 20\n\s+sketch: true\n\s+center: true\n\s+\}/);
  assert.equal(local.d2.includes("templates"), false);
  assert.match(local.d2, /shape: circle/);

  const imported = compile(`...@theme.d2t\n...@both.d2t\nx: X\n`, { filename: "/proj/app.d2t", readFile, banner: false });
  assert.equal(imported.ok, true, JSON.stringify(imported.diagnostics));
  assert.match(imported.d2, /theme-id: 4/);
  assert.match(imported.d2, /dark-theme-id: 200/);
  assert.match(imported.d2, /layout-engine: elk/);
  assert.equal(imported.d2.includes("templates"), false);
  assert.equal(imported.d2.includes(".d2t"), false);
  assert.ok(imported.d2.indexOf("theme-id: 4") < imported.d2.indexOf("x: X"), "an import lands where it is spread");

  const config = compile(files["/proj/theme.d2t"], { filename: "/proj/theme.d2t", readFile, banner: false });
  assert.match(config.d2, /theme-id: 4/, "a file that is only d2-config still emits it");

  validD2(imported.d2, "d2-config-import", false);
});

test("format keeps a hex color inside a template call", () => {
  const bin = TEST_D2;
  if (!bin) return;
  const src = `app: App {
[[link,api,db,"reads",1,"#c4552a"]]
}
`;
  const out = formatWithD2(src, bin);
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.match(out.text, /\[\[link,api,db,"reads",1,"#c4552a"\]\]/);
  assert.doesNotMatch(out.text, / # c4552a/);
  assert.match(out.text, /app: App \{\n {2}\[\[link/);
});

test("template names are not renameable symbols, imported or not", () => {
  const src = "vars: {\n  templates: {\n    card: { shape: rectangle }\n  }\n}\napi,: A {\n  [[card]]\n}\n";
  for (const at of [src.indexOf("card:"), src.indexOf("[[card") + 3]) {
    const result = renameAt(src, at, "tile");
    assert.equal(result.ok, false);
  }
  const imported = "...@lib.d2t\napi,: A {\n  [[card]]\n}\n";
  assert.equal(renameAt(imported, imported.indexOf("[[card") + 3, "tile").ok, false);
});

test("d2 is available when the run requires it", () => {
  if (REQUIRE_D2) assert.ok(TEST_D2, "D2T_REQUIRE_D2=1 but no runnable d2 was found (set D2_BIN or put d2 on PATH)");
});

test("a sequence branch keeps its own message", () => {
  const src = "shape: sequence-diagram\nf: {shape: edge-group {branched: true}; yes: {a -> b: Yes}; no: {a -> b: No}}\n";
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /yes: \{\n\s+a -> b: Yes\n\s+\}/);
  assert.match(out.d2, /no: \{\n\s+a -> b: No\n\s+\}/);
  const yesAt = out.d2.indexOf("a -> b: Yes");
  const noAt = out.d2.indexOf("a -> b: No");
  assert.ok(yesAt >= 0 && noAt > yesAt);
  assert.ok(out.d2.indexOf("no: {") < noAt);
  assert.ok(out.d2.indexOf("no: {") > yesAt);
  assert.equal(out.d2.includes("yes.a"), false);
  assert.equal(out.d2.includes("f.yes"), false);
  assert.equal(out.objects.find((o) => o.id === "a")?.parent, "");
  assert.equal(out.objects.find((o) => o.id === "b")?.parent, "");
  assert.ok(out.links.some((l) => l.label === "No" && l.from === "a" && l.to === "b"));
  validD2(out.d2, "seq-branch");
});

test("a sequence edge-group does not prefix a later message", () => {
  const src = "shape: sequence-diagram\ng: {shape: edge-group; a.s -> b: Gone; a.n: Hi {shape: page}}\nb -> c: Kept\n";
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /a\.s -> b: Gone/);
  assert.match(out.d2, /b -> c: Kept/);
  assert.equal(out.d2.includes("g.b"), false);
  assert.equal(out.objects.find((o) => o.id === "b")?.parent, "");
  assert.equal(out.objects.find((o) => o.id === "c")?.parent, "");
  validD2(out.d2, "seq-group-edge");
});

test("nested sequence edge-groups share the diagram's actors", () => {
  const src = `shape: sequence-diagram
outer: {
  shape: edge-group
  inner: {
    shape: edge-group
    a -> b: nested
  }
  a -> b: mid
}
a -> b: top
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /a -> b: nested/);
  assert.match(out.d2, /a -> b: mid/);
  assert.match(out.d2, /a -> b: top/);
  assert.equal(out.d2.includes("outer.a"), false);
  assert.equal(out.d2.includes("inner.a"), false);
  assert.equal(out.objects.filter((o) => o.id === "a" || o.id === "b").every((o) => o.parent === ""), true);
  assert.equal(out.links.filter((l) => l.from === "a" && l.to === "b").length, 3);
  const legacy = compile(src.replaceAll("sequence-diagram", "sequence_diagram").replaceAll("edge-group", "edge_group"));
  assert.equal(legacy.ok, true, JSON.stringify(legacy.diagnostics));
  assert.match(legacy.d2, /a -> b: nested/);
  assert.equal(legacy.d2.includes("outer.a"), false);
  validD2(out.d2, "seq-nested-group");
});

test("a nested child with its parent's leaf is a distinct shape", () => {
  const src = `red: {
  red: {
    shape: circle
    label: nested
  }
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.diagnostics.length, 0);
  assert.equal(out.objects.find((o) => o.id === "red")?.path, "red");
  assert.equal(out.objects.find((o) => o.id === "red.red")?.path, "red.red");
  assert.equal(out.objects.find((o) => o.id === "red.red")?.parent, "red");
  assert.match(out.d2, /red: \{\n  red: \{\n    shape: circle\n    label: nested\n  \}\n\}/);
  assert.doesNotMatch(out.d2, /label: nested\n\}/);
  validD2(out.d2, "same-name-child");
});

test("the same leaf in another container is not rewritten as an absolute path", () => {
  const src = `inner: {
  red: { shape: circle }
  inner-inner: {
    red: { shape: square }
  }
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.diagnostics.some((d) => d.message.includes("absolute path")), false);
  assert.equal(out.objects.find((o) => o.id === "red")?.path, "inner.red");
  assert.equal(out.objects.find((o) => o.id === "inner.inner-inner.red")?.path, "inner.inner-inner.red");
  assert.match(out.d2, /inner-inner: \{\n    red: \{\n      shape: square\n    \}\n  \}/);
  assert.doesNotMatch(out.d2, /inner\.red/);
  validD2(out.d2, "scoped-leaf");
});

test("a connection inside a container binds to that container's shapes", () => {
  const src = `inner: {
  a: A
  b: B
  inner-inner: {
    a: A2
    b: B2
    a -> b: deep
  }
  a -> b: mid
}
a -> b: top
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /inner-inner: \{\n    a: A2\n    b: B2\n    a -> b: deep\n  \}/);
  assert.match(out.d2, /a -> b: mid/);
  assert.match(out.d2, /inner\.a -> inner\.b: top/);
  assert.equal(out.d2.match(/a -> b: deep/g)?.length, 1);
  assert.ok(out.diagnostics.some((d) => d.severity === "warning" && d.message.includes('"a" names more than one shape')));
  assert.ok(out.links.some((l) => l.from === "inner.inner-inner.a" && l.to === "inner.inner-inner.b" && l.label === "deep"));
  assert.ok(out.links.some((l) => l.from === "a" && l.to === "b" && l.label === "mid"));
  assert.ok(out.links.some((l) => l.from === "a" && l.to === "b" && l.label === "top"));
  validD2(out.d2, "scoped-edge");
});

test("a missing connection endpoint is created and does not fail the compile", () => {
  const root = compile(`box: Box\na: A\na -> b\n`);
  assert.equal(root.ok, true, JSON.stringify(root.diagnostics));
  assert.equal(root.diagnostics.length, 0);
  assert.equal(root.objects.find((o) => o.id === "b")?.path, "b");
  assert.match(root.d2, /a -> b/);
  validD2(root.d2, "create-root");

  const inside = compile(`box: {\n  a: A\n  a -> b\n}\n`);
  assert.equal(inside.ok, true, JSON.stringify(inside.diagnostics));
  assert.equal(inside.diagnostics.length, 0);
  assert.equal(inside.objects.find((o) => o.id === "b")?.path, "box.b");
  assert.match(inside.d2, /a -> b/);
  validD2(inside.d2, "create-inside");

  const forward = compile(`box: {\n  a -> b\n  a: A\n  b: B\n}\n`);
  assert.equal(forward.ok, true, JSON.stringify(forward.diagnostics));
  assert.equal(forward.objects.filter((o) => o.id === "a" || o.id === "b").length, 2);
  assert.deepEqual(
    forward.links.map((l) => `${l.from}->${l.to}`),
    ["a->b"],
  );
  validD2(forward.d2, "create-forward");
});

test("an edge inside a container binds to an existing id instead of creating a local shape", () => {
  const src = `app: {
  api: API
}
box: {
  api -> ghost
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.diagnostics.length, 0);
  assert.equal(out.objects.filter((o) => o.path === "box.api").length, 0);
  assert.equal(out.objects.find((o) => o.id === "ghost")?.path, "box.ghost");
  assert.match(out.d2, /app\.api -> box\.ghost/);
  assert.equal(out.d2.includes("api -> ghost"), false);
  validD2(out.d2, "bind-existing");
});

test("a root key reopens a shape that only exists nested", () => {
  const src = `inner: {
  red: circle
}
red: { shape: square }
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.objects.filter((o) => o.id === "red").length, 1);
  assert.equal(out.objects.find((o) => o.id === "red")?.path, "inner.red");
  assert.equal(out.objects.some((o) => o.path === "red"), false);
  assert.match(out.d2, /red: circle/);
  assert.match(out.d2, /inner\.red: \{\n  shape: square\n\}/);
  validD2(out.d2, "reopen-nested");
});

test("a root edge with several matches uses the first shape and warns", () => {
  const src = `inner: { a: A }
outer: { a: A2 }
a -> z
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.ok(out.diagnostics.some((d) => d.severity === "warning" && d.message.includes('"a" names more than one shape') && d.message.includes("inner.a")));
  assert.equal(out.diagnostics.filter((d) => d.message.includes('"z"')).length, 0);
  assert.deepEqual(
    out.links.map((l) => `${l.from}->${l.to}`),
    ["a->z"],
  );
  assert.match(out.d2, /inner\.a -> z/);
  validD2(out.d2, "ambiguous-root");
});

test("node ids match D2 without regard to ASCII case", () => {
  const src = `vars: {
  templates: {
    api(id): {
      [[id]]-api: API
    }
    link(a, b, label): {
      [[a]] -> [[b]]: [[label]]
    }
  }
}
Apps: {
  MyApp: {
    [[api, MyApp]]
  }
  Shared-api: Shared
  MyApp-Api -> Shared-Api
}
[[link,admin-user,MyApp-Api,reads]]
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /MyApp-api: API/);
  assert.match(out.d2, /MyApp\.MyApp-api -> Shared-api/);
  assert.match(out.d2, /admin-user -> Apps\.MyApp\.MyApp-api: reads/);
  assert.equal(out.d2.includes("MyApp-Api"), false);
  assert.equal(out.d2.includes("Shared-Api"), false);
  assert.equal(out.objects.some((obj) => obj.id === "MyApp-Api" || obj.path.includes("MyApp-Api")), false);
  validD2(out.d2, "case-id");

  const quoted = compile(`"Quoted-api": One\n"Quoted-Api": Two\n"Quoted-Api" -> other\n`, { banner: false });
  assert.equal(quoted.ok, true, JSON.stringify(quoted.diagnostics));
  assert.equal(quoted.objects.filter((obj) => idFoldTest(obj.id) === "quoted-api").length, 1);
  assert.equal(quoted.objects.find((obj) => obj.id === "Quoted-api")?.path, "Quoted-api");
  assert.match(quoted.d2, /Quoted-api: Two/);
  assert.match(quoted.d2, /Quoted-api -> other/);
  assert.equal(quoted.d2.includes("Quoted-Api"), false);
  validD2(quoted.d2, "case-quoted");

  const parent = compile(`MyApp: App\nchild,myapp: Kid\nchild -> MyApp\n`, { banner: false });
  assert.equal(parent.ok, true, JSON.stringify(parent.diagnostics));
  assert.equal(parent.objects.find((obj) => obj.id === "child")?.parent, "MyApp");
  assert.match(parent.d2, /MyApp: App\nMyApp\.child: Kid\nMyApp\.child -> MyApp/);
  validD2(parent.d2, "case-parent");

  const dotted = compile(`Apps: {\n  MyApp: {\n    MyApp-api: API\n  }\n}\nApps.MyApp.MyApp-Api -> Shared-api: hop\n`, { banner: false });
  assert.equal(dotted.ok, true, JSON.stringify(dotted.diagnostics));
  assert.match(dotted.d2, /Apps\.MyApp\.MyApp-api -> Shared-api: hop/);
  assert.equal(dotted.objects.some((obj) => obj.id === "MyApp-Api"), false);

  const ambiguous = compile(`one: { foo: A }\ntwo: { Foo: B }\nfoo -> z\n`, { banner: false });
  assert.equal(ambiguous.ok, true, JSON.stringify(ambiguous.diagnostics));
  assert.equal(ambiguous.objects.filter((obj) => idFoldTest(obj.id) === "foo" || idFoldTest(obj.id).endsWith(".foo")).length, 2);
  assert.ok(ambiguous.diagnostics.some((d) => d.code === "D2T083" && d.message.includes("names more than one shape")));

  const names = compile(`vars: { Count: { name: Ann } }\nx: [[Count.name]]\ny: [[count.name]]\n`, { banner: false });
  assert.match(names.d2, /x: Ann/);
  assert.equal(names.d2.includes("y: Ann"), false);
  assert.ok(names.diagnostics.some((d) => d.message === "Unknown key [[count.name]]"));

  const srcRename = `MyApp: App\nchild,myapp: Kid\n`;
  const renamed = renameAt(srcRename, srcRename.indexOf("MyApp"), "Service");
  assert.equal(renamed.ok, true);
  if (renamed.ok) {
    assert.match(renamed.source, /Service: App/);
    assert.match(renamed.source, /child,Service: Kid/);
  }
});

test("a dotted path stays in the container D2 would use", () => {
  const rootOnly = compile(`box: {\n  api: {\n    db: DB\n  }\n}\napi.db -> x\n`, { banner: false });
  assert.equal(rootOnly.ok, true, JSON.stringify(rootOnly.diagnostics));
  assert.match(rootOnly.d2, /^api\.db -> x$/m);
  assert.equal(rootOnly.d2.includes("box.api.db ->"), false);

  const inside = compile(`other: {\n  api: {\n    db: DB\n  }\n}\nbox: {\n  api.db -> x\n}\n`, { banner: false });
  assert.equal(inside.ok, true, JSON.stringify(inside.diagnostics));
  assert.match(inside.d2, /box: \{\n  api\.db -> x\n\}/);
  assert.equal(inside.d2.includes("other.api.db ->"), false);

  const rootChain = compile(`apps: Apps\nbox: {\n  apps: {\n    myapp: {\n      api: API\n    }\n  }\n}\napps.myapp.api -> x\n`, { banner: false });
  assert.equal(rootChain.ok, true, JSON.stringify(rootChain.diagnostics));
  assert.match(rootChain.d2, /^apps\.myapp\.api -> x$/m);
  assert.equal(rootChain.d2.includes("box.apps.myapp.api ->"), false);

  const local = compile(`box: {\n  Api: {\n    Db: DB\n  }\n  api.db -> x\n}\n`, { banner: false });
  assert.equal(local.ok, true, JSON.stringify(local.diagnostics));
  assert.match(local.d2, /Api\.Db -> x/);
  assert.equal(local.d2.includes("api.db ->"), false);
});

function idFoldTest(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

test("a path id that is already used is an error", () => {
  const src = `"inner.red,": Taken
red,: Red
inner: {
  red: Child
}
`;
  const out = compile(src);
  assert.equal(out.ok, false);
  assert.ok(out.diagnostics.some((d) => d.severity === "error" && d.message.includes('Path id "inner.red" is already used')));
  assert.equal(out.objects.filter((o) => o.path === "inner.red" && o.parent === "inner").length, 0);
});

test("shape.branched marks an edge-group's branches", () => {
  const src = `shape: sequence-diagram
f: {
  shape: edge-group
  shape.branched: true
  yes: {a -> b: Yes}
  no: {a -> b: No}
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /no: \{\n\s+a -> b: No\n\s+\}/);
  assert.equal(out.d2.includes("f.yes"), false);
  assert.equal(out.d2.includes("yes.a"), false);
  validD2(out.d2, "seq-shape-branched");

  const dotted = compile(`shape: sequence-diagram
f: {
  shape: edge-group
  yes: {a -> b: Yes}
  no: {a -> b: No}
}
f.shape.branched: true
`);
  assert.equal(dotted.ok, true, JSON.stringify(dotted.diagnostics));
  assert.match(dotted.d2, /a -> b: No/);
  assert.equal(dotted.d2.includes("f.yes"), false);
  validD2(dotted.d2, "seq-dotted-branched");
});

test("shape.branched written above the parent still branches", () => {
  const seq = `seq: {
  shape: sequence-diagram
  f: {
    shape: edge-group
    yes: {a -> b: Yes}
    no: {a -> b: No}
  }
}
seq.f.shape.branched: true
`;
  const out = compile(seq);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /no: \{\n\s+a -> b: No\n\s+\}/);
  assert.equal(out.d2.includes("f.yes"), false);
  validD2(out.d2, "seq-ancestor-branched");

  const board = `board: {
  seq: {
    shape: sequence-diagram
    f: {
      shape: edge-group
      yes: {a -> b: Yes}
      no: {a -> b: No}
    }
  }
}
board.seq.f.shape.branched: true
`;
  const nested = compile(board);
  assert.equal(nested.ok, true, JSON.stringify(nested.diagnostics));
  assert.match(nested.d2, /no: \{\n\s+a -> b: No\n\s+\}/);
  assert.equal(nested.d2.includes("board.seq.f.yes"), false);
  assert.equal(nested.d2.includes("f.yes"), false);
  validD2(nested.d2, "board-ancestor-branched");
});

test("a nested sequence diagram honors shape.branched", () => {
  const src = `board: {
  shape: sequence-diagram
  f: {
    shape: edge-group
    shape.branched: true
    yes: {a -> b: Yes}
    no: {a -> b: No}
  }
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /no: \{\n\s+a -> b: No\n\s+\}/);
  assert.equal(out.d2.includes("board.f.yes"), false);
  assert.equal(out.d2.includes("yes.a"), false);
  assert.equal(out.objects.find((o) => o.id === "a")?.parent, "board");
  validD2(out.d2, "seq-nested-branched");
});

test("an edge-group finds actors declared in an actor-group", () => {
  const src = `shape: sequence-diagram
team: {
  shape: actor-group
  a: A
  b: B
}
g: {
  shape: edge-group
  a -> b: hi
}
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.diagnostics.some((d) => d.message.includes("already used")), false);
  assert.match(out.d2, /a -> b: hi/);
  assert.equal(out.d2.includes("team.a"), false);
  assert.ok(out.links.some((l) => l.from === "a" && l.to === "b" && l.label === "hi"));
  validD2(out.d2, "seq-actor-group");
});

test("an unquoted hex color is a value", () => {
  const src = "x: {\n  style: {\n    fill: #ffffff\n  }\n}\n";
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /#ffffff/);
  validD2(out.d2, "unquoted-hex");
  const comment = compile("x: # comment\n");
  assert.equal(comment.ok, false);
  assert.ok(comment.diagnostics.some((d) => d.message === "missing value after colon"));
});

test("a bare colon and a bare @file stay illegal", () => {
  const colon = compile("x:\n");
  assert.equal(colon.ok, false);
  assert.ok(colon.diagnostics.some((d) => d.message === "missing value after colon"));

  const file = compile("@file\n");
  assert.equal(file.ok, false);
  assert.ok(file.diagnostics.some((d) => d.message === "@file is not a valid import, did you mean ...@file?"));

  const imported = compile("x: @file\n");
  assert.equal(imported.ok, true, JSON.stringify(imported.diagnostics));
  assert.equal(imported.diagnostics.some((d) => d.message.includes("not a valid import")), false);
  assert.match(imported.d2, /x: @file/);
});

test("an escaped id keeps the D2 escape", () => {
  const newline = compile("b\\nb\n");
  assert.equal(newline.ok, true, JSON.stringify(newline.diagnostics));
  assert.equal(newline.objects[0]?.id, "b\nb");
  assert.match(newline.d2, /"b\\nb"/);
  assert.equal(newline.d2.includes("bnb"), false);
  validD2(newline.d2, "escaped-newline");

  const cr = compile("b\\rb\n");
  assert.equal(cr.ok, true, JSON.stringify(cr.diagnostics));
  assert.equal(cr.objects[0]?.id, "b\rb");
  assert.match(cr.d2, /"b\\rb"/);
  assert.equal(cr.d2.includes("brb"), false);
  validD2(cr.d2, "escaped-cr");
});

test("double quotes decode D2 escapes and single quotes keep backslashes", () => {
  const backspace = compile('"a\\ba"\n');
  assert.equal(backspace.ok, true, JSON.stringify(backspace.diagnostics));
  assert.equal(backspace.objects[0]?.id, "a\ba");
  assert.match(backspace.d2, /"a\\ba"/);
  assert.equal(backspace.d2.includes("aba"), false);
  validD2(backspace.d2, "quoted-backspace");

  const single = compile("'c\\nc'\n");
  assert.equal(single.ok, true, JSON.stringify(single.diagnostics));
  assert.equal(single.objects[0]?.id, "c\\nc");
  assert.equal(single.objects[0]?.id.includes("\n"), false);
  assert.match(single.d2, /"c\\\\nc"/);
  validD2(single.d2, "single-backslash");
});

test("x <= y stays a connection", () => {
  const src = "x <= y\n";
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.passthrough, true);
  assert.equal(out.d2, src);
  assert.equal(out.d2.includes('"x <= y"'), false);
  validD2(out.d2, "less-than-edge");
});

test("quoteId keeps NUL and Unicode line separators as raw code points", () => {
  const letters = compile("au2028b\n");
  assert.equal(letters.ok, true, JSON.stringify(letters.diagnostics));
  assert.equal(letters.objects[0]?.id, "au2028b");
  for (const [ch, name] of [
    ["\u0000", "nul"],
    ["\u2028", "line"],
    ["\u2029", "paragraph"],
  ] as const) {
    const out = compile(`"a${ch}b"\n`);
    assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
    assert.equal(out.objects[0]?.id, `a${ch}b`);
    assert.equal(out.d2.includes(ch), true, name);
    assert.equal(out.d2.includes("\\u"), false, name);
    assert.equal(out.objects[0]?.id === letters.objects[0]?.id, false);
    validD2(out.d2, `raw-${name}`);
  }
});

test("sequence parent walks stop on a parent cycle", { timeout: 2000 }, () => {
  const src = `seq,loop: {
  shape: sequence-diagram
  g: {
    shape: edge-group
    a -> b: m
  }
}
loop,seq: Loop
`;
  const out = compile(src);
  assert.equal(out.ok, false);
  assert.ok(out.diagnostics.some((d) => d.message.includes("Parent cycle")));
});
