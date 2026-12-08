import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyStylePass } from "../../../src/styles.ts";
import { MAX_DECL_DEPTH, readStylesheets, type StyleRule } from "../../../src/style-rules.ts";
import { formatD2css, type D2cssFormatOptions } from "../src/format-d2css.ts";

const root = join(import.meta.dirname, "..", "..", "..");
const opts = (extra: Partial<D2cssFormatOptions> = {}): D2cssFormatOptions => ({ tabSize: 2, insertSpaces: true, ...extra });

function formatted(text: string, extra: Partial<D2cssFormatOptions> = {}): string {
  const out = formatD2css(text, opts(extra));
  assert.notEqual(out, null, text);
  return out as string;
}

function signature(text: string): unknown {
  const got = readStylesheets([{ file: "sheet.d2css", origin: "sibling", optional: true }], () => ({ ok: true, text }));
  return got.rules.map((rule: StyleRule) => ({
    error: rule.error ?? null,
    parsed: rule.parsed ?? null,
    declarations: rule.declarations.map((item) => ({ property: item.property, value: item.value })),
  }));
}

function sameStyle(before: string, after: string): void {
  assert.deepEqual(signature(after), signature(before));
  const diagram = `classes: {
  hot: { style.stroke: "#c4552a" }
  flow: { style.stroke-width: 1 }
}
app: App {
  api: API { shape: circle; class: [flow; hot] }
  db: DB { shape: cylinder; class: flow }
  cache: Cache { shape: hexagon }
  api -> db: reads { class: flow }
  db -> cache: writes
}
t: T { shape: sql_table }
p -> q: one
p -> q: two
q -> p: back
m <-> n
x -- y
`;
  const read = (css: string) => (file: string) =>
    file.endsWith("app.d2css") ? { ok: true as const, text: css } : { ok: false as const, reason: "missing" as const };
  const left = applyStylePass(diagram, { filename: "/v/app.d2", readFile: read(before) });
  const right = applyStylePass(diagram, { filename: "/v/app.d2", readFile: read(after) });
  assert.equal(right, left);
}

function idempotent(text: string, extra: Partial<D2cssFormatOptions> = {}): string {
  const once = formatted(text, extra);
  const twice = formatted(once, extra);
  assert.equal(twice, once);
  sameStyle(text, once);
  return once;
}

test("an empty or blank file stays empty", () => {
  assert.equal(formatD2css("", opts()), "");
  assert.equal(formatD2css("   \n\n\t", opts()), "");
  assert.equal(formatD2css("\r\n\r\n", opts()), "");
});

test("nesting is indented and stays nested", () => {
  const source = `circle{style:{fill:"#336699";stroke:red}label:"hi"}`;
  const out = idempotent(source);
  assert.equal(
    out,
    `circle {
  style: {
    fill: "#336699"
    stroke: red
  }
  label: "hi"
}
`,
  );
  const wide = idempotent(source, { tabSize: 4 });
  assert.match(wide, /\n {4}style: \{\n {8}fill:/);
  const tabs = idempotent(source, { insertSpaces: false, tabSize: 4 });
  assert.match(tabs, /\n\tstyle: \{\n\t\tfill:/);
  assert.equal(tabs.includes("    "), false);
});

test("comments stay, including # and //", () => {
  const source = `# header
circle { # inside
  style.fill: red // warm
}
// slash
#app.db {
  style.stroke: blue
}
# tail
`;
  const out = idempotent(source);
  for (const comment of ["# header", "# inside", "// warm", "// slash", "# tail"]) {
    assert.ok(out.includes(comment), comment);
  }
  assert.match(out, /style\.fill: red \/\/ warm/);
});

test("strings keep braces, semicolons, and quotes", () => {
  const source = `circle {
  label: "{a;b}"
  tooltip: "say \\"hi\\""
  link: 'it\\'s a } brace'
  note: "line \\\\ end"
}
`;
  const out = idempotent(source);
  assert.match(out, /label: "\{a;b\}"/);
  assert.match(out, /tooltip: "say \\"hi\\""/);
  assert.match(out, /link: 'it\\'s a \} brace'/);
  assert.match(out, /note: "line \\\\ end"/);
});

test("blank lines collapse inside a block and stay one between rules", () => {
  const source = `circle {

  style.fill: red


  style.stroke: blue
}



square { style.fill: white }
`;
  const out = idempotent(source);
  assert.equal(
    out,
    `circle {
  style.fill: red
  style.stroke: blue
}

square {
  style.fill: white
}
`,
  );
  const headed = idempotent(`# a

# b
circle { style.opacity: 0.5 }
`);
  assert.equal(headed, `# a\n\n# b\ncircle {\n  style.opacity: 0.5\n}\n`);
});

test("selectors, numbers, booleans, and colors round-trip", () => {
  const source = `#app  >  .muted,#a->#b[ 1 ], ( #m <-> #n )[ * ] {
  style.opacity: 0.5
  style.animated: true
  style.fill: "#336699"
  style.stroke: null
  label: \${name}
}
sql_table, * { style.fill: orange }
`;
  const out = idempotent(source);
  assert.match(out, /#app > \.muted, #a -> #b\[1\], \(#m <-> #n\)\[\*\] \{/);
  assert.match(out, /style\.opacity: 0\.5/);
  assert.match(out, /style\.animated: true/);
  assert.match(out, /style\.fill: "#336699"/);
  assert.match(out, /style\.stroke: null/);
  assert.match(out, /label: \$\{name\}/);
  assert.match(out, /sql_table, \* \{/);
});

test("a CRLF end-of-line number keeps the compiled value", () => {
  const source = "hexagon {\r\n  style.stroke-width: 2\r\n}\r\n";
  const out = idempotent(source);
  assert.match(out, /style\.stroke-width: 2\r\n/);
  assert.equal(out.includes("2;"), false);
});

test("CRLF input is formatted with CRLF and the same rules", () => {
  const source = "circle {\r\nstyle.fill: \"#ffcc00\"\r\n}\r\n\r\nsquare { style.stroke: blue }\r\n";
  const out = idempotent(source, { newline: "\r\n" });
  assert.equal(out.includes("\n") && !out.includes("\r\n"), false);
  assert.match(out, /circle \{\r\n {2}style\.fill: "#ffcc00"\r\n\}\r\n\r\nsquare \{\r\n {2}style\.stroke: blue;\r\n\}\r\n/);
  const detected = formatted(source);
  assert.equal(detected, out);
});

test("a file that cannot be parsed is not edited", () => {
  for (const bad of [
    "circle {",
    "circle { style.fill: red",
    "circle { style.fill: \"unterminated }",
    "}",
    "@import \"theme.d2css\"\ncircle { style.fill: red }\n",
    "stylesheet: @theme.d2css\ncircle { style.fill: red }\n",
    "%%%\n",
    "circle { style.fill: red }\n??? { style.fill: blue }\n",
    "circle { #not {\n  style.fill: red\n}\n",
  ]) {
    assert.equal(formatD2css(bad, opts()), null, bad);
  }
});

test("a file over 1000000 bytes is not edited", () => {
  const big = `circle { style.fill: red }\n${" ".repeat(1_000_000)}`;
  assert.ok(Buffer.byteLength(big) > 1_000_000);
  assert.equal(formatD2css(big, opts()), null);
  const boundary = `# ${"x".repeat(1_000_000 - 2)}`;
  assert.equal(Buffer.byteLength(boundary), 1_000_000);
  // A trailing newline would cross the cap, and the compiler would then refuse the file.
  assert.equal(formatD2css(boundary, opts()), null);
});

test("tens of thousands of interpolations on one line stay linear", () => {
  const n = 20_000;
  const value = "${a}".repeat(n);
  const source = `circle {\n  link: ${value}\n}\n`;
  const start = performance.now();
  const out = formatted(source);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1000, `${elapsed.toFixed(0)}ms`);
  assert.equal(formatted(out), out);
  sameStyle(source, out);
  assert.ok(out.includes(value));
});

test("an unquoted value keeps slashes and colons", () => {
  const source = "circle {\n  link: https://example.com/a:b\n}\n";
  const out = idempotent(source);
  assert.match(out, /link: https:\/\/example\.com\/a:b/);
  const before = signature(source) as { declarations: { value: string }[] }[];
  const after = signature(out) as { declarations: { value: string }[] }[];
  assert.equal(before[0]?.declarations[0]?.value, "https://example.com/a:b");
  assert.deepEqual(after, before);
});

test("a few thousand nested blocks are left unedited", () => {
  const nest = (levels: number) => {
    let body = "style.fill: red\n";
    for (let i = 0; i < levels; i++) body = `a: {\n${body}}`;
    return `circle {\n${body}}\n`;
  };
  const deep = nest(4_000);
  assert.doesNotThrow(() => {
    assert.equal(formatD2css(deep, opts()), null);
  });
  const badSelector = `??? {\n${"a: {\n".repeat(4_000)}style.fill: red\n${"}".repeat(4_000)}\n`;
  assert.doesNotThrow(() => {
    assert.equal(formatD2css(badSelector, opts()), null);
  });
  const within = nest(MAX_DECL_DEPTH);
  const out = idempotent(within);
  assert.match(out, /style\.fill: red/);
});

test("example stylesheets keep their compiled style output", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name === "node_modules" || name === "dist" || name === ".git") continue;
        walk(path);
        continue;
      }
      if (name.endsWith(".d2css")) files.push(path);
    }
  };
  walk(root);
  assert.ok(files.length >= 2, files.join("\n"));
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    idempotent(text);
  }
});
