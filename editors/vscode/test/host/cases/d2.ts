import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { sleep, test, waitFor } from "../harness.ts";
import { abs, d2Of, diagnosticsOf, exists, isWindows, openDoc, read, scenario, setting, uriOf, write } from "../support.ts";

const spyLog = process.env.D2T_SPY_LOG as string | undefined;
const realD2 = process.env.D2T_REAL_D2;
const SPY = `#!/bin/sh
echo "$@" >> "$D2T_SPY_LOG"
case "$1" in
  --version) echo v0.10.1 ;;
  validate) exit 0 ;;
  fmt) cat; echo "# spy" ;;
esac
`;

function installSpy(...segments: string[]): string {
  const dir = path.join(os.tmpdir(), `d2t-spy-${process.pid}-${Math.random().toString(36).slice(2)}`, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "d2");
  fs.writeFileSync(file, SPY, { mode: 0o755 });
  return file;
}

const spyCalls = () => (spyLog && fs.existsSync(spyLog) ? fs.readFileSync(spyLog, "utf8").split("\n").filter(Boolean) : []);
const resetSpy = () => spyLog && fs.rmSync(spyLog, { force: true });
const format = (rel: string) => vscode.commands.executeCommand<vscode.TextEdit[] | undefined>("vscode.executeFormatDocumentProvider", uriOf(rel), { tabSize: 2, insertSpaces: true });

const withSpy = { only: ["trusted"], skip: isWindows };

test("d2t.d2Path with spaces is used for validate and format, and a change applies without a reload", async () => {
  resetSpy();
  const first = installSpy("My Tools", "d2 bin");
  await setting("d2Path", first, vscode.ConfigurationTarget.Global);
  write("d1.d2t", "app,: App\n");
  await waitFor("a validate call", spyCalls, (calls) => calls.some((c) => c.startsWith("validate")));
  assert.ok(spyCalls().includes("--version"));
  await openDoc("d1.d2t");
  const edits = await waitFor("a format edit", async () => (await format("d1.d2t")) ?? [], (e) => e.length > 0);
  assert.match(edits[0].newText, /# spy/);

  const second = installSpy("second");
  resetSpy();
  await setting("d2Path", second, vscode.ConfigurationTarget.Global);
  write("d1b.d2t", "app,: App\n");
  await waitFor("a call through the new path", spyCalls, (calls) => calls.some((c) => c.startsWith("validate")));
}, withSpy);

test("d2t.validate off and d2t.format.enable off stop d2 from being used", async () => {
  await setting("d2Path", installSpy("off"), vscode.ConfigurationTarget.Global);
  resetSpy();
  await setting("validate", false);
  write("d2.d2t", "app,: App\n");
  await d2Of("d2.d2t", "app: App");
  await sleep(500);
  assert.ok(!spyCalls().some((c) => c.startsWith("validate")));
  await setting("format.enable", false);
  await openDoc("d2.d2t");
  const edits = await format("d2.d2t");
  assert.ok(!edits || edits.length === 0);
}, withSpy);

test("a relative d2Path is refused and compile still writes", async () => {
  await setting("d2Path", "./bin/d2", vscode.ConfigurationTarget.Global);
  write("d3.d2t", "app,: App\n");
  await d2Of("d3.d2t", "app: App");
  await vscode.commands.executeCommand("d2t.checkD2");
}, { only: ["trusted"] });

test("an invalid d2Path warns with an Install d2 action that points at the install page", async () => {
  type Check = { ok: boolean; reason?: string; message?: string; actions?: string[]; installUrl?: string };
  for (const bad of [path.join(os.tmpdir(), "d2t-nope", "d2"), "./bin/d2"]) {
    await setting("d2Path", bad, vscode.ConfigurationTarget.Global);
    const result = await vscode.commands.executeCommand<Check>("d2t.checkD2");
    assert.equal(result?.ok, false, bad);
    assert.equal(result?.reason, "invalid", bad);
    assert.match(result?.message ?? "", /d2t\.d2Path/, bad);
    assert.deepEqual(result?.actions, ["Install d2", "Set d2 path"], bad);
    assert.equal(result?.installUrl, "https://d2lang.com/tour/install");
  }
}, { only: ["trusted"] });

test("d2 validate errors keep the last .d2", async () => {
  await setting("d2Path", realD2 as string, vscode.ConfigurationTarget.Global);
  write("d4.d2t", "x: {\n  shape: rectangle\n}\n");
  await d2Of("d4.d2t", "shape: rectangle");
  const good = read("d4.d2");
  write("d4.d2t", "x: {\n  shape: notashape\n}\n");
  const found = await waitFor("a d2 diagnostic", () => diagnosticsOf("d4.d2t"), (d) => d.length > 0);
  assert.match(found[0].message, /shape/i);
  assert.equal(read("d4.d2"), good);
}, { only: ["trusted"], skip: !realD2 });

test("format keeps [[...]] calls and colors exact", async () => {
  await setting("d2Path", realD2 as string, vscode.ConfigurationTarget.Global);
  write("d5.d2t", 'vars: {\n  templates: {\n    box: { style.fill: "[[1]]" }\n  }\n}\napp,: App {\n  [[box,"#c4552a"]]\n}\n');
  const editor = await openDoc("d5.d2t");
  const edits = (await format("d5.d2t")) ?? [];
  assert.ok(edits.length > 0, "d2 fmt should tidy the braces");
  const apply = new vscode.WorkspaceEdit();
  for (const edit of edits) apply.replace(uriOf("d5.d2t"), edit.range, edit.newText);
  await vscode.workspace.applyEdit(apply);
  const text = editor.document.getText();
  assert.match(text, /style\.fill: "\[\[1\]\]"/);
  assert.match(text, /\[\[box,\s*"#c4552a"\]\]/);
}, { only: ["trusted"], skip: !realD2 });

test("without d2 compile works, format uses the bundled renderer, and the check command offers Install d2", async () => {
  write("n1.d2t", "app,:App\n");
  await d2Of("n1.d2t", "app: App");
  const editor = await openDoc("n1.d2t");
  const edits = (await format("n1.d2t")) ?? [];
  assert.ok(edits.length > 0, "format falls back to the bundled renderer");
  const apply = new vscode.WorkspaceEdit();
  for (const edit of edits) apply.replace(uriOf("n1.d2t"), edit.range, edit.newText);
  await vscode.workspace.applyEdit(apply);
  assert.match(editor.document.getText(), /app,: App/);
  const result = await vscode.commands.executeCommand<{ ok: boolean; actions?: string[] }>("d2t.checkD2");
  assert.equal(result?.ok, false);
  assert.deepEqual(result?.actions, ["Install d2", "Set d2 path"]);
}, { only: ["nod2"] });

test("Restricted Mode compiles but never spawns d2", async () => {
  assert.equal(vscode.workspace.isTrusted, false);
  resetSpy();
  write("u1.d2t", "app,:App\n");
  await d2Of("u1.d2t", "app: App");
  await openDoc("u1.d2t");
  const edits = await format("u1.d2t");
  assert.ok(!edits || edits.length === 0, "Restricted Mode does not load the bundled renderer");
  await vscode.commands.executeCommand("d2t.checkD2");
  await sleep(600);
  assert.deepEqual(spyCalls(), [], "d2 must not be spawned in Restricted Mode");
  assert.ok(exists("u1.d2"));
}, { only: ["untrusted"] });
