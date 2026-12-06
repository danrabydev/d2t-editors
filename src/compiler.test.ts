import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile, collectSymbols, renameAt } from "./compiler.ts";
import { linkImports } from "./imports.ts";
import { suggest } from "./complete.ts";
import { REQUIRE_D2, TEST_D2 } from "./d2-bin.test-util.ts";
import { formatWithD2 } from "./lint.ts";
import { templateCallSpans, templateSites } from "./templates.ts";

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

test("a root key does not need a comma", () => {
  const src = "x: {\n  shape: circle\n}";
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.passthrough, false);
  assert.equal(out.objects.map((o) => `${o.id}=${o.path}`).join(","), "x=x");
  assert.match(out.d2, /shape: circle/);
  validD2(out.d2, "root-bare");
});

test("missing parents, cycles, and unknown endpoints are errors", () => {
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
  assert.ok(messages.some((m) => m.includes('Unknown stable identifier "nope"')));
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

test("layers, classes, and vars are not scanned for stable ids", () => {
  const src = `layers: {
  draft: {
    ghost,app: Ghost
  }
}

app,: App
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.objects.map((o) => o.id).join(","), "app");
  assert.match(out.d2, /ghost,app: Ghost/);
  validD2(out.d2, "layers");
});

test("ordinary edges between non-ids are left in place", () => {
  const src = `app,: App
legend -> key: not stable
`;
  const out = compile(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /legend -> key: not stable/);
  assert.equal(out.links.length, 0);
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
  assert.match(out.d2, /a: Second/);
  assert.match(out.d2, /a: First/);
  assert.match(out.d2, /style\.opacity: 0\.4/);
  assert.match(out.d2, /external -> external\.border/);
  assert.match(out.d2, /external\.border <- external/);
  assert.match(out.d2, /a: First\na: Second/);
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
