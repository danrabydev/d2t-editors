// Generates snippets/colors.json, snippets/icons.json and snippets/icon-sets.json.
//
//   node --experimental-strip-types editors/vscode/scripts/gen-snippets.ts           write the snippets from scripts/icons-index.json
//   node --experimental-strip-types editors/vscode/scripts/gen-snippets.ts --check   fail if the committed snippets differ
//   node --experimental-strip-types editors/vscode/scripts/gen-snippets.ts --fetch   refresh scripts/icons-index.json from icons.d2lang.com, then write
//
// Builds and tests read only the committed index, so they need no network and always give the same bytes.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const INDEX_FILE = join(here, "icons-index.json");
export const SNIPPETS_DIR = join(here, "..", "snippets");
export const INDEX_URL = "https://icons.d2lang.com/icons.json";
export const ICON_BASE = "https://icons.terrastruct.com/";

// Base colors are the CSS color keywords, so `blue` is #0000ff.
// dark = 40% toward black, light = 40% toward white, pale = 80% toward white, per channel, rounded.
export interface Snippet {
  prefix: string;
  body: string | string[];
  description: string;
}
export type SnippetTable = Record<string, Snippet>;
export interface IconEntry {
  path: string;
  catalog: string;
  slug: string;
  key: string;
  url: string;
}

/** Columns in one icon-group grid on the preview legend. */
const ICON_LEGEND_COLUMNS = 8;

export const COLORS: Record<string, string> = {
  red: "#ff0000",
  orange: "#ffa500",
  yellow: "#ffff00",
  lime: "#00ff00",
  green: "#008000",
  teal: "#008080",
  cyan: "#00ffff",
  blue: "#0000ff",
  indigo: "#4b0082",
  purple: "#800080",
  magenta: "#ff00ff",
  pink: "#ffc0cb",
  brown: "#a52a2a",
  gray: "#808080",
};
export const MODIFIERS = ["dark", "light", "pale"];

const hex = (n: number) => n.toString(16).padStart(2, "0");
const channels = (color: string) => [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
export function shade(base: string, modifier: string): string {
  const mix = (c: number) => {
    if (modifier === "dark") return Math.round(c * 0.6);
    if (modifier === "light") return Math.round(c + (255 - c) * 0.4);
    if (modifier === "pale") return Math.round(c + (255 - c) * 0.8);
    return c;
  };
  return `#${channels(base).map((c) => hex(mix(c))).join("")}`;
}

export function colorVariants(): { color: string; name: string; hex: string }[] {
  const out: { color: string; name: string; hex: string }[] = [];
  for (const [name, base] of Object.entries(COLORS)) {
    out.push({ color: name, name, hex: base });
    for (const modifier of MODIFIERS) out.push({ color: name, name: `${modifier}${name}`, hex: shade(base, modifier) });
  }
  return out;
}

/** VS Code reads `$` as a snippet placeholder. The backslash is removed on insert, leaving D2's `${...}`. */
function snippetSubstitution(path: string): string {
  return "\\${" + path + "}";
}

function d2Quoted(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Preview page: `vars.colors`, then one container per base color.
 * The plain shade is a child named `base`, so the container and the swatch do not share a key.
 * `legend.colors` is multi-segment so each family's `base` stays nested and passes through,
 * instead of every `base` becoming the same stable id.
 */
function colorLegend(): string[] {
  const lines = ["vars: {", "  colors: {"];
  for (const v of colorVariants()) lines.push(`    ${v.name}: "${v.hex}"`);
  lines.push("  }", "}", "", `legend.colors: "colors" {`, "  grid-columns: 1");
  for (const color of Object.keys(COLORS)) {
    lines.push(`  ${color}: "${color}" {`);
    lines.push(`    grid-columns: ${1 + MODIFIERS.length}`);
    lines.push(`    style.fill: ${snippetSubstitution(`colors.${color}`)}`);
    lines.push(`    base: "${color}" {`);
    lines.push(`      style.fill: ${snippetSubstitution(`colors.${color}`)}`);
    lines.push("    }");
    for (const modifier of MODIFIERS) {
      const name = `${modifier}${color}`;
      lines.push(`    ${name}: "${name}" {`);
      lines.push(`      style.fill: ${snippetSubstitution(`colors.${name}`)}`);
      lines.push("    }");
    }
    lines.push("  }");
  }
  lines.push("}");
  return lines;
}

export function colorSnippets(): SnippetTable {
  const variants = colorVariants();
  const snippets: SnippetTable = {};
  const add = (prefix: string, body: string | string[], description: string) => {
    snippets[prefix] = { prefix, body, description };
  };
  for (const v of variants) {
    add(`colorvar-${v.name}`, `${v.name}: "${v.hex}"`, `var line: ${v.name} ${v.hex}`);
    add(`color-${v.name}`, v.hex, `hex only: ${v.name} ${v.hex}`);
  }
  for (const color of Object.keys(COLORS)) {
    const own = variants.filter((v) => v.color === color);
    add(`palettevar-${color}`, own.map((v) => `${v.name}: "${v.hex}"`), `vars for ${own.map((v) => v.name).join(", ")}`);
  }
  add("all-color-vars", variants.map((v) => `${v.name}: "${v.hex}"`), `vars for all ${variants.length} colors (${Object.keys(COLORS).length} colors, 4 shades each)`);
  add("color-legend", colorLegend(), `preview legend of ${variants.length} colors: one container per base color, plain shade keyed base`);
  return snippets;
}

export const kebab = (path: string): string =>
  path
    .replace(/\.svg$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
export const camel = (kebabName: string): string => kebabName.split("-").map((part, i) => (i ? part[0].toUpperCase() + part.slice(1) : part)).join("");
export const iconUrl = (path: string): string => ICON_BASE + path.split("").map((ch) => (/[A-Za-z0-9\-._~]/.test(ch) ? ch : encodeURIComponent(ch).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))).join("");

export function iconEntries(paths: string[]): IconEntry[] {
  const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const seenKebab = new Set();
  const seenCamel = new Set();
  return sorted.map((path) => {
    let slug = kebab(path);
    let key = camel(slug);
    for (let n = 2; seenKebab.has(slug) || seenCamel.has(key); n++) {
      slug = `${kebab(path)}-${n}`;
      key = camel(slug);
    }
    seenKebab.add(slug);
    seenCamel.add(key);
    return { path, catalog: path.split("/")[0], slug, key, url: iconUrl(path) };
  });
}

export function iconSnippets(paths: string[]): SnippetTable {
  const snippets: SnippetTable = {};
  for (const e of iconEntries(paths)) {
    snippets[`icon-${e.slug}`] = { prefix: `icon-${e.slug}`, body: e.url, description: e.path };
    snippets[`iconclass-${e.slug}`] = { prefix: `iconclass-${e.slug}`, body: `${e.key}: { icon: ${e.url} }`, description: e.path };
  }
  return snippets;
}

function iconStem(path: string): string {
  const file = path.split("/").pop() ?? path;
  return file.replace(/\.svg$/i, "");
}

/** One catalog grid. The child key is the icon's class key, which is not the catalog name. */
function iconGrid(catalog: string, list: IconEntry[], indent: string): string[] {
  const lines = [`${indent}${catalog}: ${d2Quoted(catalog)} {`, `${indent}  grid-columns: ${ICON_LEGEND_COLUMNS}`];
  for (const e of list) {
    lines.push(`${indent}  ${e.key}: ${d2Quoted(iconStem(e.path))} {`);
    lines.push(`${indent}    icon: ${e.url}`);
    lines.push(`${indent}    tooltip: ${d2Quoted(e.path)}`);
    lines.push(`${indent}  }`);
  }
  lines.push(`${indent}}`);
  return lines;
}

function iconLegend(entries: IconEntry[]): string[] {
  const lines = [`legend.icons: "icons" {`, "  grid-columns: 1"];
  for (const catalog of [...new Set(entries.map((e) => e.catalog))].sort()) {
    lines.push(...iconGrid(catalog, entries.filter((e) => e.catalog === catalog), "  "));
  }
  lines.push("}");
  return lines;
}

export function iconSetSnippets(paths: string[]): SnippetTable {
  const entries = iconEntries(paths);
  const lines = (list: IconEntry[]) => list.map((e) => `${e.key}: { icon: ${e.url} }`);
  const snippets: SnippetTable = {
    "all-icon-classes": { prefix: "all-icon-classes", body: lines(entries), description: `classes for all ${entries.length} icons` },
  };
  for (const catalog of [...new Set(entries.map((e) => e.catalog))].sort()) {
    const list = entries.filter((e) => e.catalog === catalog);
    snippets[`all-icon-classes-${catalog}`] = { prefix: `all-icon-classes-${catalog}`, body: lines(list), description: `classes for the ${list.length} ${catalog} icons` };
  }
  snippets["icon-legend"] = {
    prefix: "icon-legend",
    body: iconLegend(entries),
    description: `preview legend of all ${entries.length} icons, one grid per catalog`,
  };
  return snippets;
}

export function readIndex(file = INDEX_FILE): string[] {
  const icons = JSON.parse(readFileSync(file, "utf8")).icons;
  if (!Array.isArray(icons) || icons.some((p: unknown) => typeof p !== "string")) throw new Error(`${file}: expected { "icons": string[] }`);
  return icons;
}

export function indexText(paths: string[]): string {
  const sorted = [...new Set(paths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{\n  "icons": [\n${sorted.map((p) => `    ${JSON.stringify(p)}`).join(",\n")}\n  ]\n}\n`;
}

export function generate(paths: string[]): Record<string, string> {
  const text = (snippets: SnippetTable) => `{\n${Object.entries(snippets).map(([name, snippet]) => `${JSON.stringify(name)}:${JSON.stringify(snippet)}`).join(",\n")}\n}\n`;
  return {
    "colors.json": text(colorSnippets()),
    "icons.json": text(iconSnippets(paths)),
    "icon-sets.json": text(iconSetSnippets(paths)),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--fetch")) {
    const response = await fetch(INDEX_URL);
    if (!response.ok) throw new Error(`${INDEX_URL}: HTTP ${response.status}`);
    writeFileSync(INDEX_FILE, indexText(((await response.json()) as { icons: string[] }).icons));
  }
  const files = generate(readIndex());
  if (args.includes("--check")) {
    const stale = Object.entries(files).filter(([name, text]) => {
      try {
        return readFileSync(join(SNIPPETS_DIR, name), "utf8").replace(/\r\n/g, "\n") !== text;
      } catch {
        return true;
      }
    });
    if (stale.length) {
      console.error(`stale snippets: ${stale.map(([name]) => name).join(", ")}. Run: node editors/vscode/scripts/gen-snippets.ts`);
      process.exit(1);
    }
    console.log("snippets are up to date");
    return;
  }
  mkdirSync(SNIPPETS_DIR, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(SNIPPETS_DIR, name), text);
  console.log(`wrote ${Object.keys(files).join(", ")}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
