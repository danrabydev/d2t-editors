import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
const manifest = read("package.json");
const root = read("../../package.json");

test("both package.json files carry the same version and license", () => {
  assert.equal(manifest.version, root.version);
  assert.equal(manifest.license, root.license);
});

test("package metadata points at danrabydev/d2t-editors", () => {
  const home = "https://github.com/danrabydev/d2t-editors";
  for (const pkg of [manifest, root]) {
    assert.equal(pkg.homepage, `${home}#readme`);
    assert.equal(pkg.bugs.url, `${home}/issues`);
    assert.equal(pkg.repository.type, "git");
    assert.equal(pkg.repository.url, `${home}.git`);
  }
});

test("d2t does not claim the d2 language, grammar or default formatter", () => {
  const languages = manifest.contributes.languages.map((l: { id: string }) => l.id);
  assert.deepEqual(languages, ["d2t", "d2css"]);
  const scopes = manifest.contributes.grammars.map((g: { scopeName: string }) => g.scopeName);
  assert.deepEqual(scopes, ["source.d2t", "source.d2css"]);
  assert.equal(manifest.configurationDefaults["[d2]"], undefined);
  assert.equal(manifest.configurationDefaults["[d2t]"]["editor.defaultFormatter"], "danrabydev.d2t");
  assert.equal(manifest.configurationDefaults["[d2css]"]["editor.defaultFormatter"], "danrabydev.d2t");
});

test("language icons and the d2css configuration are files in the package", () => {
  for (const language of manifest.contributes.languages) {
    assert.equal(typeof language.icon.light, "string", language.id);
    assert.equal(typeof language.icon.dark, "string", language.id);
    assert.ok(existsSync(join(dir, language.icon.light)), language.icon.light);
    assert.ok(existsSync(join(dir, language.icon.dark)), language.icon.dark);
    assert.ok(existsSync(join(dir, language.configuration)), language.configuration);
  }
  assert.equal(manifest.contributes.languages.find((l: { id: string }) => l.id === "d2t").configuration, "./language-configuration.json");
  assert.equal(manifest.contributes.languages.find((l: { id: string }) => l.id === "d2css").configuration, "./language-configuration.d2css.json");
});

test("the d2t grammar is self-contained", () => {
  for (const grammar of manifest.contributes.grammars) assert.ok(existsSync(join(dir, grammar.path)), grammar.path);
  const g = read("syntaxes/d2t.tmLanguage.json");
  const seen: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === "object") {
      const rec = node as Record<string, unknown>;
      if (typeof rec.include === "string") seen.push(rec.include);
      Object.values(rec).forEach(walk);
    }
  };
  walk(g);
  assert.ok(seen.length > 0);
  for (const include of seen) {
    assert.ok(include.startsWith("#"), `external include ${include}`);
    assert.ok(include.slice(1) in g.repository, `missing repository entry ${include}`);
  }
  for (const key of ["string", "arrow", "keyword", "key", "number"]) assert.ok(key in g.repository, key);
});

test("the d2css grammar only includes its own repository", () => {
  const g = read("syntaxes/d2css.tmLanguage.json");
  const seen: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === "object") {
      const rec = node as Record<string, unknown>;
      if (typeof rec.include === "string") seen.push(rec.include);
      Object.values(rec).forEach(walk);
    }
  };
  walk(g);
  assert.ok(seen.length > 0);
  for (const include of seen) {
    assert.ok(include.startsWith("#"), `external include ${include}`);
    assert.ok(include.slice(1) in g.repository, `missing repository entry ${include}`);
  }
  for (const key of ["comment", "string", "declaration", "unquoted-value", "number", "block", "at-import"]) assert.ok(key in g.repository, key);
  const block = g.repository.block.patterns.map((item: { include: string }) => item.include);
  assert.deepEqual(block, ["#string", "#comment-decl", "#declaration", "#block", "#value"]);
  const declaration = g.repository.declaration;
  const inner = declaration.patterns.map((item: { include: string }) => item.include);
  assert.deepEqual(inner, ["#string", "#interpolation", "#boolean", "#named-color", "#number", "#unquoted-value"]);
  assert.equal(inner.includes("#comment"), false);
  assert.equal(inner.includes("#comment-decl"), false);
  assert.match(declaration.end, /#/);
  assert.match(declaration.end, /\{/);
  assert.equal(g.repository["unquoted-value"].match.includes("/"), false);
  assert.match(g.repository["unquoted-value"].match, /\[/);
});

test("activation events are not ones VS Code generates itself", () => {
  const implied = new Set<string>();
  for (const l of manifest.contributes.languages) implied.add(`onLanguage:${l.id}`);
  for (const c of manifest.contributes.commands ?? []) implied.add(`onCommand:${c.command}`);
  for (const event of manifest.activationEvents) assert.ok(!implied.has(event), `${event} is implied`);
  assert.ok(manifest.activationEvents.includes("workspaceContains:**/*.d2t"));
  assert.ok(!manifest.activationEvents.includes("onStartupFinished"));
});

test("manifest declares remote, virtual workspace and settings behavior", () => {
  assert.deepEqual(manifest.extensionKind, ["workspace"]);
  assert.equal(manifest.main, "./dist/extension.js");
  assert.equal(manifest.browser, "./dist/extension.browser.js");
  assert.equal(manifest.capabilities.virtualWorkspaces.supported, "limited");
  assert.match(manifest.capabilities.virtualWorkspaces.description, /VS Code for the Web/);
  assert.match(manifest.capabilities.virtualWorkspaces.description, /not available in the browser yet/);
  const prop = manifest.contributes.configuration.properties["d2t.enableForD2Files"];
  assert.equal(prop.default, false);
  assert.equal(manifest.contributes.semanticTokenTypes[0].superType, "function");
});

test("every setting the extension reads is declared, with the planned defaults", () => {
  const props = manifest.contributes.configuration.properties;
  const src = readFileSync(join(dir, "src/extension.ts"), "utf8");
  const read = [...src.matchAll(/settings\(\)\.get(?:<[^>]*>)?\(\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(read.length >= 6);
  for (const key of read) assert.ok(`d2t.${key}` in props, `d2t.${key} is read but not declared`);
  assert.equal(props["d2t.compileOn"].default, "off");
  assert.deepEqual(props["d2t.compileOn"].enum, ["change", "save", "off"]);
  for (const key of ["watch", "banner", "validate", "format.enable"]) assert.equal(props[`d2t.${key}`].default, true, key);
  assert.equal(props["d2t.d2Path"].scope, "machine");
  assert.equal(props["d2t.sharedRoots"].scope, "machine");
  assert.equal(props["d2t.sharedRoots"].default, undefined);
  assert.equal(props["d2t.sharedRoots"].policy.name, "D2tSharedRoots");
  assert.deepEqual(manifest.capabilities.untrustedWorkspaces.restrictedConfigurations, ["d2t.d2Path", "d2t.sharedRoots", "d2t.compileOn"]);
});

test("the preview is a command with an editor title button, and there are no layout or theme settings", () => {
  const commands = manifest.contributes.commands.map((c: { command: string }) => c.command);
  assert.ok(commands.includes("d2t.openPreview"));
  assert.equal(manifest.contributes.menus["editor/title"][0].command, "d2t.openPreview");
  assert.match(manifest.contributes.menus["editor/title"][0].when, /resourceLangId == d2t/);
  for (const key of Object.keys(manifest.contributes.configuration.properties)) assert.ok(!/layout|theme|sketch|render/i.test(key), key);
});

test("refresh, save, and zoom are commands, in the palette, with keybindings that only apply in the preview", () => {
  const commands = manifest.contributes.commands.map((c: { command: string }) => c.command);
  const palette = manifest.contributes.menus.commandPalette.map((m: { command: string }) => m.command);
  for (const id of ["d2t.refreshPreview", "d2t.saveSvg", "d2t.previewZoomIn", "d2t.previewZoomOut", "d2t.previewZoomActual", "d2t.previewZoomFit"]) {
    assert.ok(commands.includes(id), id);
    assert.ok(palette.includes(id), `${id} is in the palette`);
  }
  const src = readFileSync(join(dir, "src/extension.ts"), "utf8");
  const viewType = /createWebviewPanel\(\s*"([^"]+)"/.exec(readFileSync(join(dir, "src/preview.ts"), "utf8"))?.[1];
  assert.equal(viewType, "d2tPreview");
  const keybindings = manifest.contributes.keybindings as { command: string; args: string; key: string; mac: string; when: string }[];
  assert.ok(src.includes('registerCommand("d2t._previewKey"'));
  for (const k of keybindings) {
    assert.equal(k.command, "d2t._previewKey");
    assert.ok(["in", "out", "actual"].includes(k.args));
    assert.equal(k.when, `activeWebviewPanelId == ${viewType}`, "never active outside the preview");
    assert.ok(k.key.startsWith("ctrl+") && k.mac === k.key.replace("ctrl+", "cmd+"), k.key);
  }
  for (const [args, key] of [["in", "ctrl+="], ["in", "ctrl+shift+="], ["out", "ctrl+-"], ["actual", "ctrl+0"]]) {
    assert.ok(keybindings.some((k) => k.args === args && k.key === key), `${args} ${key}`);
  }
});

test("every contributed command is registered by the extension", () => {
  const src = readFileSync(join(dir, "src/extension.ts"), "utf8");
  for (const c of manifest.contributes.commands) assert.ok(src.includes(`registerCommand("${c.command}"`), c.command);
});
