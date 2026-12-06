import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compile } from "../../../src/compiler.ts";
import { REQUIRE_D2, TEST_D2 } from "../../../src/d2-bin.test-util.ts";
import { D2_SNIPPET_FILES, loadSnippets, snippetBody, typedPrefix } from "../src/snippets.ts";
import { COLORS, colorVariants, generate, iconEntries, indexText, INDEX_FILE, readIndex, SNIPPETS_DIR, type Snippet, type SnippetTable } from "../scripts/gen-snippets.ts";

type Table = SnippetTable;

const dir = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const contributed: { language: string; path: string }[] = manifest.contributes.snippets;
const load = (path: string): Table => JSON.parse(readFileSync(join(dir, path), "utf8"));
const lf = (text: string) => text.replace(/\r\n/g, "\n");
const bodyText = (s: Snippet) => (Array.isArray(s.body) ? s.body.join("\n") : s.body);

/** Block keys that repeat their parent key, or that parent's last segment (`red` inside `red`, the `red.red` case). */
function sharedParentChild(source: string): string[] {
  const bad: string[] = [];
  const stack: string[] = [];
  let i = 0;
  let lineStart = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"') {
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "$" && source[i + 1] === "{") {
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        if (source[i] === "{") depth++;
        else if (source[i] === "}") depth--;
        i++;
      }
      continue;
    }
    if (ch === "{") {
      const key = source.slice(lineStart, i).trim().split(":")[0].trim();
      const parent = stack.at(-1);
      if (parent) {
        const parentName = parent.slice(parent.lastIndexOf(".") + 1);
        if (key === parent || key === parentName) bad.push(`${parent} > ${key}`);
      }
      stack.push(key);
      i++;
      continue;
    }
    if (ch === "}") {
      stack.pop();
      i++;
      continue;
    }
    if (ch === "\n") lineStart = i + 1;
    i++;
  }
  assert.equal(stack.length, 0, "unbalanced blocks");
  return bad;
}

/** Expands VS Code snippet syntax with each placeholder's default text, and throws on syntax VS Code would read differently. */
function expand(text: string, fill = ""): string {
  const out: string[] = [];
  let i = 0;
  const readUntilClose = (): string => {
    const parts: string[] = [];
    while (i < text.length && text[i] !== "}") {
      if (text[i] === "\\" && "$}\\".includes(text[i + 1] ?? "")) {
        parts.push(text[i + 1]);
        i += 2;
      } else if (text[i] === "$") parts.push(readDollar());
      else parts.push(text[i++]);
    }
    assert.equal(text[i], "}", `unterminated placeholder in ${text}`);
    i++;
    return parts.join("");
  };
  const readDollar = (): string => {
    i++;
    const digits = /^\d+/.exec(text.slice(i))?.[0];
    if (digits) {
      i += digits.length;
      return digits === "0" ? fill : "";
    }
    assert.equal(text[i], "{", `stray $ in ${text}`);
    i++;
    const n = /^\d+/.exec(text.slice(i))?.[0];
    assert.ok(n, `placeholder without a number in ${text}`);
    i += n.length;
    if (text[i] === "}") {
      i++;
      return n === "0" ? fill : "";
    }
    assert.equal(text[i], ":", `unsupported placeholder in ${text}`);
    i++;
    return readUntilClose();
  };
  while (i < text.length) {
    if (text[i] === "\\" && "$}\\".includes(text[i + 1] ?? "")) {
      out.push(text[i + 1]);
      i += 2;
    } else if (text[i] === "$") out.push(readDollar());
    else if (text[i] === "\t") {
      out.push("  ");
      i++;
    } else out.push(text[i++]);
  }
  return out.join("");
}

const listedFile = (file: string) => contributed.some((c) => c.path === `./snippets/${file}`);
const tables = contributed.map((c) => ({ ...c, table: load(c.path) }));
const d2tTables = tables.filter((t) => t.language === "d2t");
const all = new Map<string, Snippet>();
for (const t of d2tTables) for (const [name, s] of Object.entries(t.table)) all.set(name, s);

test("snippet files are valid JSON with the fields VS Code needs", () => {
  assert.equal(tables.length, 5);
  for (const { path, table } of tables) {
    assert.ok(existsSync(join(dir, path)), path);
    for (const [name, s] of Object.entries(table)) {
      assert.equal(typeof s.prefix, "string", `${path} ${name}`);
      assert.ok(s.prefix.length > 0, `${path} ${name}`);
      assert.ok(typeof s.body === "string" || (Array.isArray(s.body) && s.body.every((l) => typeof l === "string")), `${path} ${name} body`);
      assert.equal(typeof s.description, "string", `${path} ${name} description`);
      assert.doesNotThrow(() => expand(bodyText(s)), `${path} ${name} snippet syntax`);
    }
  }
});

test("the manifest contributes every snippet file to d2t and none to d2, which d2t does not own", () => {
  const listed = new Set(contributed.map((c) => c.path.replace("./", "")));
  for (const file of readdirSync(join(dir, "snippets"))) assert.ok(listed.has(`snippets/${file}`), `${file} is not contributed`);
  assert.deepEqual([...new Set(contributed.map((c) => c.language))], ["d2t"]);
  const prop = manifest.contributes.configuration.properties["d2t.snippetsForD2Files"];
  assert.equal(prop.type, "boolean");
  assert.equal(prop.default, true);
});

test("the snippets offered in .d2 are the non-template ones", () => {
  assert.deepEqual([...D2_SNIPPET_FILES].sort(), ["classes.json", "colors.json", "icon-sets.json", "icons.json"]);
  for (const file of D2_SNIPPET_FILES) assert.ok(listedFile(file), `${file} is contributed to d2t`);
  const defs = loadSnippets(join(dir, "snippets"));
  assert.ok(defs.length > 3000);
  for (const def of defs) assert.ok(!snippetBody(def).includes("[["), `${def.prefix} has [[ and belongs to d2t only`);
  const template = load("./snippets/templates.json");
  assert.ok(Object.keys(template).length >= 9);
  for (const def of Object.values(template)) assert.ok(!defs.some((d) => d.prefix === def.prefix), `${def.prefix} is offered in d2`);
  assert.equal(typedPrefix("  icon-aws-comp"), "icon-aws-comp");
  assert.equal(typedPrefix("x: colorvar-dark"), "colorvar-dark");
  assert.equal(typedPrefix("x: "), "");
  assert.equal(typedPrefix(""), "");
});

test("snippet names and prefixes are unique", () => {
  for (const language of ["d2t", "d2"]) {
    const names = new Set<string>();
    const prefixes = new Set<string>();
    for (const t of tables.filter((x) => x.language === language)) {
      for (const [name, s] of Object.entries(t.table)) {
        assert.ok(!names.has(name), `${language}: duplicate name ${name}`);
        assert.ok(!prefixes.has(s.prefix), `${language}: duplicate prefix ${s.prefix}`);
        names.add(name);
        prefixes.add(s.prefix);
      }
    }
  }
  const files = new Map<string, string>();
  for (const t of tables) {
    if (files.has(t.path)) continue;
    files.set(t.path, t.path);
    const raw = readFileSync(join(dir, t.path), "utf8");
    const keys = [...raw.matchAll(/^"((?:[^"\\]|\\.)*)":\{/gm)].map((m) => m[1]);
    if (keys.length) assert.equal(new Set(keys).size, keys.length, `${t.path} repeats a JSON key`);
  }
});

test("the documented snippet names exist", () => {
  const names = [
    "all-color-vars", "color-legend", "pattern-service", "pattern-link", "all-icon-classes", "icon-legend",
    "templates", "template", "[[", "param", "edgeparam", "import", "linkclass", "nodeclass", "class",
  ];
  for (const name of names) assert.ok(all.has(name), name);
  for (const color of Object.keys(COLORS)) {
    assert.ok(all.has(`palettevar-${color}`), color);
    for (const mod of ["", "dark", "light", "pale"]) {
      assert.ok(all.has(`colorvar-${mod}${color}`), `${mod}${color}`);
      assert.ok(all.has(`color-${mod}${color}`), `${mod}${color}`);
    }
  }
  for (const color of ["blue", "red", "yellow", "green", "purple", "orange", "pink", "gray", "teal"]) assert.ok(color in COLORS, color);
  assert.equal(bodyText(all.get("colorvar-blue")!), 'blue: "#0000ff"');
  assert.equal(bodyText(all.get("color-blue")!), "#0000ff");
  assert.equal(bodyText(all.get("palettevar-blue")!), 'blue: "#0000ff"\ndarkblue: "#000099"\nlightblue: "#6666ff"\npaleblue: "#ccccff"');
  assert.equal(bodyText(all.get("all-color-vars")!).split("\n").length, Object.keys(COLORS).length * 4);
});

test("every icon in the index has icon- and iconclass- snippets, and the sets cover them", () => {
  const paths = readIndex();
  const entries = iconEntries(paths);
  assert.equal(entries.length, paths.length);
  assert.ok(entries.length > 1000);
  for (const e of entries) {
    assert.equal(bodyText(all.get(`icon-${e.slug}`)!), e.url);
    assert.equal(bodyText(all.get(`iconclass-${e.slug}`)!), `${e.key}: { icon: ${e.url} }`);
    assert.match(e.key, /^[a-z][A-Za-z0-9]*$/);
    assert.match(e.url, /^https:\/\/icons\.terrastruct\.com\/[A-Za-z0-9\-._~%]+$/);
  }
  assert.equal(new Set(entries.map((e) => e.key)).size, entries.length, "class keys are unique");
  assert.equal(bodyText(all.get("all-icon-classes")!).split("\n").length, entries.length);
  const catalogs = [...new Set(entries.map((e) => e.catalog))];
  for (const expected of ["aws", "gcp", "azure", "dev", "essentials"]) assert.ok(catalogs.includes(expected), expected);
  let total = 0;
  for (const catalog of catalogs) {
    const lines = bodyText(all.get(`all-icon-classes-${catalog}`)!).split("\n");
    assert.equal(lines.length, entries.filter((e) => e.catalog === catalog).length, catalog);
    total += lines.length;
  }
  assert.equal(total, entries.length);
});

test("color-legend and icon-legend do not give a child its parent's name", () => {
  const colors = expand(bodyText(all.get("color-legend")!));
  const icons = expand(bodyText(all.get("icon-legend")!));
  assert.deepEqual(sharedParentChild(colors), []);
  assert.deepEqual(sharedParentChild(icons), []);
  assert.match(bodyText(all.get("color-legend")!), /\\\$\{colors\.red\}/);
  assert.equal(colors.split("${colors.red}").length - 1, 2);
  assert.equal(colors.split("\n").filter((line) => /^\s*base:/.test(line)).length, Object.keys(COLORS).length);
  for (const color of Object.keys(COLORS)) {
    assert.match(colors, new RegExp(`^  ${color}: "${color}" \\{`, "m"));
    assert.match(colors, new RegExp(`^    base: "${color}" \\{`, "m"));
    assert.match(colors, new RegExp(`^    style\\.fill: \\$\\{colors\\.${color}\\}$`, "m"));
    for (const mod of ["dark", "light", "pale"]) {
      assert.match(colors, new RegExp(`^    ${mod}${color}: "${mod}${color}" \\{`, "m"));
      assert.notEqual(`${mod}${color}`, color);
    }
  }
  const entries = iconEntries(readIndex());
  const catalogs = [...new Set(entries.map((e) => e.catalog))].sort();
  assert.match(icons, /^legend\.icons: "icons" \{\n  grid-columns: 1\n/);
  for (const catalog of catalogs) assert.match(icons, new RegExp(`^  ${catalog}: "${catalog}" \\{\\n    grid-columns: 8\\n`, "m"));
  for (const e of entries) {
    const stem = e.path.split("/").pop()!.replace(/\.svg$/i, "");
    assert.ok(icons.includes(`${e.key}: "${stem}" {`), e.key);
    assert.ok(icons.includes(`icon: ${e.url}`), e.url);
    assert.ok(icons.includes(`tooltip: "${e.path}"`), e.path);
    assert.notEqual(e.key, e.catalog);
  }
});

test("color shades follow one scheme", () => {
  const v = Object.fromEntries(colorVariants().map((c) => [c.name, c.hex]));
  assert.deepEqual([v.blue, v.darkblue, v.lightblue, v.paleblue], ["#0000ff", "#000099", "#6666ff", "#ccccff"]);
  assert.deepEqual([v.red, v.darkred, v.lightred, v.palered], ["#ff0000", "#990000", "#ff6666", "#ffcccc"]);
  assert.deepEqual([v.gray, v.darkgray, v.lightgray, v.palegray], ["#808080", "#4d4d4d", "#b3b3b3", "#e6e6e6"]);
  for (const c of colorVariants()) assert.match(c.hex, /^#[0-9a-f]{6}$/);
  assert.equal(new Set(colorVariants().map((c) => c.name)).size, colorVariants().length);
});

test("the generator is reproducible and the committed output is current", () => {
  const paths = readIndex();
  const first = generate(paths);
  assert.deepEqual(generate(paths), first);
  assert.deepEqual(generate([...paths].reverse()), first, "input order does not matter");
  for (const [name, text] of Object.entries(first)) assert.equal(lf(readFileSync(join(SNIPPETS_DIR, name), "utf8")), text, `${name} is stale: run node editors/vscode/scripts/gen-snippets.ts`);
  assert.equal(lf(readFileSync(INDEX_FILE, "utf8")), indexText(paths), "icons-index.json is sorted and normalized");
  const rerun = spawnSync(process.execPath, ["--experimental-strip-types", join(dir, "scripts", "gen-snippets.ts"), "--check"], { encoding: "utf8" });
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(Object.values(first).join("")), "no timestamps in output");
});

const sandbox = TEST_D2 ? mkdtempSync(join(tmpdir(), "d2t-snippets-")) : "";
let counter = 0;

function d2Check(source: string, name: string, render = true): string {
  const bin = TEST_D2!;
  const base = join(sandbox, `${String(counter++).padStart(3, "0")}-${name.replace(/[^a-z0-9]+/gi, "_")}`);
  writeFileSync(`${base}.d2`, source);
  const validated = spawnSync(bin, ["validate", `${base}.d2`], { encoding: "utf8" });
  assert.equal(validated.status, 0, `d2 validate failed for ${name}:\n${source.slice(0, 1500)}\n${validated.stderr}`);
  if (!render) return "";
  const rendered = spawnSync(bin, ["--bundle=false", `${base}.d2`, `${base}.svg`], { encoding: "utf8" });
  assert.equal(rendered.status, 0, `d2 render failed for ${name}:\n${rendered.stderr}`);
  return readFileSync(`${base}.svg`, "utf8");
}

function d2tCheck(source: string, name: string, files: Record<string, string> = {}): string {
  const root = join(sandbox, `files-${counter}`);
  const result = compile(source, {
    filename: join(root, "main.d2t"),
    readFile: (abs) => {
      const text = files[abs.slice(root.length + 1)];
      return text === undefined ? { ok: false, reason: "missing" } : { ok: true, text };
    },
  });
  assert.equal(result.ok, true, `d2t compile failed for ${name}: ${JSON.stringify(result.diagnostics)}\n${source}`);
  return d2Check(result.d2, name);
}

const skipD2 = TEST_D2 ? false : "d2 is not installed";
test("d2 is available when required", () => {
  if (REQUIRE_D2) assert.ok(TEST_D2, "D2T_REQUIRE_D2=1 but no d2 runs");
});

test("color snippets parse, render, and paint with the inserted color", { skip: skipD2 }, () => {
  const upper = (svg: string) => svg.toUpperCase();
  for (const c of colorVariants()) {
    const line = expand(bodyText(all.get(`colorvar-${c.name}`)!));
    const svg = d2Check(`vars: {\n  ${line}\n}\nx: {style.fill: \${${c.name}}}\n`, `colorvar-${c.name}`);
    assert.ok(upper(svg).includes(c.hex.toUpperCase()), `colorvar-${c.name} did not paint ${c.hex}`);
    const hexOnly = d2Check(`x: {style.fill: "${expand(bodyText(all.get(`color-${c.name}`)!))}"}\n`, `color-${c.name}`, false);
    assert.equal(hexOnly, "");
  }
  for (const color of Object.keys(COLORS)) {
    const lines = expand(bodyText(all.get(`palettevar-${color}`)!)).split("\n");
    const names = lines.map((l) => l.split(":")[0]);
    assert.deepEqual(names, [color, `dark${color}`, `light${color}`, `pale${color}`]);
    const uses = names.map((n) => `${n}: {style.fill: \${${n}}}`).join("\n");
    d2Check(`vars: {\n${lines.map((l) => `  ${l}`).join("\n")}\n}\n${uses}\n`, `palettevar-${color}`);
  }
  const lines = expand(bodyText(all.get("all-color-vars")!)).split("\n");
  const names = lines.map((l) => l.split(":")[0]);
  const uses = names.map((n) => `${n}: {style.fill: \${${n}}}`).join("\n");
  d2Check(`vars: {\n${lines.map((l) => `  ${l}`).join("\n")}\n}\n${uses}\n`, "all-color-vars");
});

test("color and icon legends compile, and the preview renders", { skip: skipD2 }, () => {
  const colors = expand(bodyText(all.get("color-legend")!));
  const colorCompiled = compile(colors);
  assert.equal(colorCompiled.ok, true, JSON.stringify(colorCompiled.diagnostics));
  assert.equal(colorCompiled.passthrough, true, "repeated base keys must stay nested D2");
  assert.deepEqual(colorCompiled.diagnostics, []);
  assert.equal(colorCompiled.d2, colors);
  const colorSvg = d2Check(colorCompiled.d2, "color-legend").toUpperCase();
  for (const c of colorVariants()) {
    const painted = colorSvg.split(c.hex.toUpperCase()).length - 1;
    assert.ok(painted >= (c.name === c.color ? 2 : 1), `${c.name} painted ${painted} time(s)`);
  }

  const icons = expand(bodyText(all.get("icon-legend")!));
  const iconCompiled = compile(icons);
  assert.equal(iconCompiled.ok, true, JSON.stringify(iconCompiled.diagnostics));
  assert.equal(iconCompiled.passthrough, true);
  assert.deepEqual(iconCompiled.diagnostics, []);
  assert.equal(iconCompiled.d2, icons);
  const iconSvg = d2Check(iconCompiled.d2, "icon-legend");
  const entries = iconEntries(readIndex());
  for (const catalog of new Set(entries.map((e) => e.catalog))) {
    const sample = entries.find((e) => e.catalog === catalog)!;
    assert.ok(iconSvg.includes(sample.url), catalog);
  }

  const pageCompiled = compile(`${colors}\n${icons}\n`);
  assert.equal(pageCompiled.ok, true, JSON.stringify(pageCompiled.diagnostics));
  assert.equal(pageCompiled.passthrough, true);
  const pageSvg = d2Check(pageCompiled.d2, "legend-page");
  assert.ok(pageSvg.toUpperCase().includes("#FF0000"));
  assert.ok(pageSvg.includes("icons.terrastruct.com"));
});

test("icon snippets parse for every icon, and a sample per catalog renders", { skip: skipD2 }, () => {
  const entries = iconEntries(readIndex());
  const nodes = entries.map((e, i) => `n${i}: {icon: ${expand(bodyText(all.get(`icon-${e.slug}`)!))}}`).join("\n");
  d2Check(`${nodes}\n`, "icon-all", false);
  // d2 caps the work spent expanding classes, so apply them in chunks.
  for (let start = 0; start < entries.length; start += 100) {
    const chunk = entries.slice(start, start + 100);
    const classes = chunk.map((e) => `  ${expand(bodyText(all.get(`iconclass-${e.slug}`)!))}`).join("\n");
    const applied = chunk.map((e, i) => `n${i}.class: ${e.key}`).join("\n");
    d2Check(`classes: {\n${classes}\n}\n${applied}\n`, `iconclass-${start}`, false);
  }
  for (const catalog of new Set(entries.map((e) => e.catalog))) {
    const sample = entries.find((e) => e.catalog === catalog)!;
    const icon = d2Check(`x: {icon: ${expand(bodyText(all.get(`icon-${sample.slug}`)!))}}\n`, `icon-${sample.slug}`);
    assert.ok(icon.includes(sample.url), `icon-${sample.slug} is not in the svg`);
    const cls = d2Check(`classes: {\n  ${expand(bodyText(all.get(`iconclass-${sample.slug}`)!))}\n}\nx.class: ${sample.key}\n`, `iconclass-${sample.slug}`);
    assert.ok(cls.includes(sample.url), `iconclass-${sample.slug} is not in the svg`);
  }
});

test("all-icon-classes and every per-catalog variant parse, and render", { skip: skipD2 }, () => {
  const entries = iconEntries(readIndex());
  const names = ["all-icon-classes", ...[...new Set(entries.map((e) => e.catalog))].map((c) => `all-icon-classes-${c}`)];
  for (const name of names) {
    const lines = expand(bodyText(all.get(name)!)).split("\n");
    const keys = lines.map((l) => l.split(":")[0]);
    assert.equal(new Set(keys).size, keys.length, `${name} repeats a class`);
    const first = keys[0];
    const last = keys[keys.length - 1];
    const svg = d2Check(`classes: {\n${lines.map((l) => `  ${l}`).join("\n")}\n}\na.class: ${first}\nb.class: ${last}\n`, name);
    assert.ok(svg.includes("icons.terrastruct.com"), name);
  }
});

test("class snippets parse and render", { skip: skipD2 }, () => {
  const classes = expand(bodyText(all.get("classes")!), "shape: hexagon");
  d2Check(`${classes}\nx.class: name\n`, "classes");
  const node = expand(bodyText(all.get("nodeclass")!)).split("\n").map((l) => `  ${l}`).join("\n");
  const svg = d2Check(`classes: {\n${node}\n}\nx: {\n  ${expand(bodyText(all.get("class")!)).replace("name", "node")}\n}\n`, "nodeclass");
  assert.ok(svg.toUpperCase().includes("#FFFFFF"));
});

test("d2t template snippets compile with d2t and render with d2", { skip: skipD2 }, () => {
  const get = (name: string, fill = "") => expand(bodyText(all.get(name)!), fill);
  const indent = (text: string, by: string) => text.split("\n").map((l) => `${by}${l}`).join("\n");

  const block = get("templates", "shape: hexagon");
  assert.match(block, /^vars: \{\n  templates: \{\n    service: \{/);
  d2tCheck(`${block}\nx: {\n  [[service]]\n}\n`, "templates");

  const template = get("template", "shape: hexagon");
  d2tCheck(`vars: {\n  templates: {\n${indent(template, "    ")}\n  }\n}\nx: {\n  [[name]]\n}\n`, "template");

  assert.equal(get("[["), "[[name]]");
  d2tCheck(`vars: {\n  templates: {\n    name: {\n      shape: cylinder\n    }\n  }\n}\nx: {\n  ${get("[[")}\n}\n`, "hole");

  assert.equal(get("param"), "[[1]]");
  d2tCheck(`vars: {\n  templates: {\n    paint: {\n      style.fill: "${get("param")}"\n    }\n  }\n}\nx: {\n  [[paint,"#c4552a"]]\n}\n`, "param");

  assert.equal(get("edgeparam"), '"[[3]]"');
  d2tCheck(`vars: {\n  templates: {\n    link: {\n      [[1]] -> [[2]]: ${get("edgeparam")}\n    }\n  }\n}\n[[link,a,b,"reads"]]\n`, "edgeparam");

  assert.equal(get("import"), "...@templates.d2t");
  d2tCheck(`${get("import")}\nx: {\n  [[service]]\n}\n`, "import", {
    "templates.d2t": 'vars: {\n  templates: {\n    service: {\n      shape: hexagon\n    }\n  }\n}\n',
  });

  const linkclass = get("linkclass");
  assert.match(linkclass, /style\.stroke: "\[\[1\]\]"\n  style\.stroke-width: \[\[2\]\]\n  icon\.shape: \[\[3\]\]\n  icon\.style\.animated: \[\[4\]\]/);
  const svg = d2tCheck(
    `vars: {\n  templates: {\n${indent(linkclass, "    ")}\n  }\n}\nclasses: {\n  hot: [[linkclass,"#c4552a",3,circle,true]]\n}\na -> b: {\n  class: hot\n}\n`,
    "linkclass",
  );
  assert.ok(svg.toUpperCase().includes("#C4552A"));

  const service = get("pattern-service");
  const link = get("pattern-link");
  assert.equal(service, 'service: {\n  shape: hexagon\n  style.fill: "#c4552a"\n}');
  assert.equal(link, 'link: {\n  [[1]] -> [[2]]: "[[3]]"\n}');
  d2tCheck(
    `vars: {\n  templates: {\n${indent(service, "    ")}\n${indent(link, "    ")}\n  }\n}\napi: {\n  [[service]]\n}\ndb\n[[link,api,db,"reads"]]\n`,
    "patterns",
  );
});
