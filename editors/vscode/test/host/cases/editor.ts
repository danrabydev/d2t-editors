import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { test } from "../harness.ts";
import { openDoc, uriOf, write } from "../support.ts";

test("d2t contributes its own language and not d2", async () => {
  const languages = await vscode.languages.getLanguages();
  assert.ok(languages.includes("d2t"));
  assert.ok(!languages.includes("d2"), "d2 must be left to a real D2 extension");
});

test("rename updates every use of an id and leaves look-alikes", async () => {
  write("e1.d2t", "app,: App\napi,app: API {\n  label: api2\n}\nauth,api: Auth\napi2,app: Other\napi -> app\n");
  const editor = await openDoc("e1.d2t");
  const at = editor.document.positionAt(editor.document.getText().indexOf("api,app") + 1);
  const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>("vscode.executeDocumentRenameProvider", uriOf("e1.d2t"), at, "svc");
  const entries = edit.get(uriOf("e1.d2t"));
  assert.ok(entries.length >= 3, `expected 3 or more edits, got ${entries.length}`);
  const apply = new vscode.WorkspaceEdit();
  for (const entry of entries) apply.replace(uriOf("e1.d2t"), entry.range, entry.newText);
  await vscode.workspace.applyEdit(apply);
  const text = editor.document.getText();
  assert.match(text, /svc,app: API/);
  assert.match(text, /auth,svc: Auth/);
  assert.match(text, /svc -> app/);
  assert.match(text, /api2,app: Other/);
});

test("rename rejects an invalid name and a template call", async () => {
  write("e2.d2t", "vars: {\n  templates: {\n    card: { shape: rectangle }\n  }\n}\napi,: A {\n  [[card]]\n}\n");
  const editor = await openDoc("e2.d2t");
  const text = editor.document.getText();
  const id = editor.document.positionAt(text.indexOf("api,") + 1);
  await assert.rejects(Promise.resolve(vscode.commands.executeCommand("vscode.executeDocumentRenameProvider", uriOf("e2.d2t"), id, "not valid!")));
  const call = editor.document.positionAt(text.indexOf("[[card") + 3);
  await assert.rejects(Promise.resolve(vscode.commands.executeCommand("vscode.executeDocumentRenameProvider", uriOf("e2.d2t"), call, "tile")));
}, { only: ["trusted"] });

test("completion offers ids after an arrow and template names after [[", async () => {
  write("e3.d2t", "vars: {\n  templates: {\n    card: { shape: rectangle }\n  }\n}\napp,: App\napi,app: API\napi -> \n[[");
  const editor = await openDoc("e3.d2t");
  const text = editor.document.getText();
  const arrow = editor.document.positionAt(text.indexOf("api -> ") + "api -> ".length);
  const ids = await vscode.commands.executeCommand<vscode.CompletionList>("vscode.executeCompletionItemProvider", uriOf("e3.d2t"), arrow);
  assert.ok(ids.items.some((item) => String(typeof item.label === "string" ? item.label : item.label.label).startsWith("app")));
  const bracket = editor.document.positionAt(text.length);
  const names = await vscode.commands.executeCommand<vscode.CompletionList>("vscode.executeCompletionItemProvider", uriOf("e3.d2t"), bracket);
  assert.ok(names.items.some((item) => String(typeof item.label === "string" ? item.label : item.label.label) === "card"));
}, { only: ["trusted"] });

test("hover shows what a template call expands to", async () => {
  write("e4.d2t", "vars: {\n  templates: {\n    card: { shape: rectangle }\n  }\n}\napi,: A {\n  [[card]]\n}\n");
  const editor = await openDoc("e4.d2t");
  const at = editor.document.positionAt(editor.document.getText().indexOf("[[card") + 3);
  const hovers = await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", uriOf("e4.d2t"), at);
  const body = hovers.flatMap((h) => h.contents.map((c) => (typeof c === "string" ? c : c.value))).join("\n");
  assert.match(body, /shape: rectangle/);
}, { only: ["trusted"] });

const labelOf = (item: vscode.CompletionItem) => (typeof item.label === "string" ? item.label : item.label.label);

test("the contributed snippets are offered in .d2t, and VS Code expands them to the expected text", async () => {
  write("s1.d2t", "pa");
  const editor = await openDoc("s1.d2t");
  const end = editor.document.positionAt(editor.document.getText().length);
  const list = await vscode.commands.executeCommand<vscode.CompletionList>("vscode.executeCompletionItemProvider", uriOf("s1.d2t"), end);
  const snippets = list.items.filter((item) => item.kind === vscode.CompletionItemKind.Snippet).map(labelOf);
  assert.ok(snippets.includes("palettevar-blue"), `snippets offered: ${snippets.slice(0, 20).join(", ")}`);
  assert.ok(snippets.includes("pattern-service"));
  assert.ok(snippets.includes("palettevar-purple"));

  const file = vscode.extensions.getExtension("danrabydev.d2t")!.extensionPath;
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(file, "snippets", name), "utf8"));
  const body = (b: string | string[]) => (Array.isArray(b) ? b.join("\n") : b);

  await editor.edit((edit) => edit.delete(new vscode.Range(editor.document.positionAt(0), end)));
  await editor.insertSnippet(new vscode.SnippetString(body(read("colors.json")["palettevar-blue"].body)));
  assert.equal(editor.document.getText().replace(/\r\n/g, "\n").replace(/\s+$/, ""), 'blue: "#0000ff"\ndarkblue: "#000099"\nlightblue: "#6666ff"\npaleblue: "#ccccff"');

  await editor.edit((edit) => edit.delete(new vscode.Range(editor.document.positionAt(0), editor.document.positionAt(editor.document.getText().length))));
  await editor.insertSnippet(new vscode.SnippetString(body(read("templates.json").linkclass.body)));
  const text = editor.document.getText().replace(/\r\n/g, "\n");
  assert.match(text, /^linkclass: \{\n\s+style\.stroke: "\[\[1\]\]"\n\s+style\.stroke-width: \[\[2\]\]\n\s+icon\.shape: \[\[3\]\]\n\s+icon\.style\.animated: \[\[4\]\]\n\}$/);

  write("s2.d2t", "x: colorvar-dark");
  const dashed = await openDoc("s2.d2t");
  const dashedEnd = dashed.document.positionAt(dashed.document.getText().length);
  const dashedList = await vscode.commands.executeCommand<vscode.CompletionList>("vscode.executeCompletionItemProvider", uriOf("s2.d2t"), dashedEnd);
  assert.ok(dashedList.items.map(labelOf).includes("colorvar-darkblue"), "a prefix with a dash still matches");
});
