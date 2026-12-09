import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { sleep, test, waitFor } from "../harness.ts";
import { abs, diagnosticsOf, exists, isWindows, openDoc, remove, setting, settings, typeInto, uriOf, write } from "../support.ts";

interface Snapshot {
  open: boolean;
  renders: number;
  deps: string[];
  message?: { type: string; text: string };
  svg?: string;
  shown?: string;
  view?: { mode: string; zoom: number; x: number; y: number };
  ready: boolean;
  loads: number;
  canSave: boolean;
  board?: string;
  canBack?: boolean;
}

const realD2 = process.env.D2T_REAL_D2;
const spyLog = process.env.D2T_SPY_LOG as string | undefined;
const trusted = { only: ["trusted"], skip: !realD2 };

const snap = (rel: string) => vscode.commands.executeCommand<Snapshot>("d2t._previewState", abs(rel)) as Promise<Snapshot>;
const openPreview = () => vscode.commands.executeCommand("d2t.openPreview");
const showing = (rel: string, text: string) => waitFor(`${rel} preview to show ${text}`, () => snap(rel), (s) => !!s.svg && s.svg.includes(text), 15_000);

async function previewOf(rel: string, content: string) {
  write(rel, content);
  const editor = await openDoc(rel);
  await openPreview();
  return editor;
}

test("compileOn defaults to off, so nothing is written until the user asks", async () => {
  assert.equal(settings().inspect("compileOn")?.defaultValue, "off");
  await settings().update("compileOn", undefined, vscode.ConfigurationTarget.Global);
  try {
    await sleep(500);
    write("pd1.d2t", "app: App\n");
    const editor = await openDoc("pd1.d2t");
    await typeInto(editor, "db,app: DB\n");
    await vscode.workspace.saveAll(false);
    await sleep(1200);
    assert.ok(!exists("pd1.d2"), "no sibling is written by default");
    await vscode.commands.executeCommand("d2t.compileFile");
    await waitFor("the manual compile", () => exists("pd1.d2"));
  } finally {
    await settings().update("compileOn", "change", vscode.ConfigurationTarget.Global);
    await sleep(500);
  }
}, { only: ["trusted"] });

test("the preview renders the open .d2t in memory and writes no .d2", async () => {
  await setting("compileOn", "off");
  await previewOf("pv1.d2t", "app: App\napi: API\napi -> app\n");
  const shown = await showing("pv1.d2t", "<svg");
  assert.match(shown.svg ?? "", /API/);
  assert.ok(!exists("pv1.d2"), "the preview writes no sibling");
  assert.deepEqual(fs.readdirSync(abs(".")).filter((f) => f.startsWith(".d2t-lint")), []);
}, trusted);

test("the preview refreshes as you type, and an error keeps the last diagram", async () => {
  await setting("compileOn", "off");
  const editor = await previewOf("pv2.d2t", "app: App\n");
  await showing("pv2.d2t", "App");
  await typeInto(editor, "db: Database\n");
  await showing("pv2.d2t", "Database");
  await typeInto(editor, "bad: Bad {\n  shape: nope\n}\n");
  const failed = await waitFor("an error", () => snap("pv2.d2t"), (s) => s.message?.type === "error", 15_000);
  assert.match(failed.message?.text ?? "", /unknown shape/);
  assert.ok(failed.svg?.includes("Database"), "the last good diagram stays");
  const problems = await waitFor("a Problems entry", () => diagnosticsOf("pv2.d2t"), (d) => d.length > 0);
  assert.match(problems[0].message, /unknown shape/);
  const full = new vscode.Range(editor.document.positionAt(0), editor.document.positionAt(editor.document.getText().length));
  await editor.edit((edit) => edit.replace(full, "app: App\nfixed: Fixed\n"));
  const fixed = await showing("pv2.d2t", "Fixed");
  assert.equal(fixed.message, undefined);
  await waitFor("Problems to clear", () => diagnosticsOf("pv2.d2t").length, (n) => n === 0);
}, trusted);

test("a d2t compile error shows in the panel and in Problems", async () => {
  await setting("compileOn", "off");
  await previewOf("pv3.d2t", "x: X {\n  [[nope]]\n}\n");
  const state = await waitFor("an error", () => snap("pv3.d2t"), (s) => s.message?.type === "error");
  assert.match(state.message?.text ?? "", /line 2/);
  assert.equal(state.svg, undefined);
  await waitFor("a Problems entry", () => diagnosticsOf("pv3.d2t"), (d) => d.length > 0);
}, trusted);

test("a templates-only file says so instead of rendering", async () => {
  await setting("compileOn", "off");
  await previewOf("pv4.d2t", 'vars: {\n  templates: {\n    box: { style.fill: "[[1]]" }\n  }\n}\n');
  const state = await waitFor("a note", () => snap("pv4.d2t"), (s) => s.message?.type === "note");
  assert.match(state.message?.text ?? "", /templates/);
}, trusted);

test("the preview refreshes when any transitive .d2t import changes, saved or not", async () => {
  await setting("compileOn", "off");
  write("pvlib/b.d2t", "bee: Bee1\n");
  write("pvlib/a.d2t", "...@b.d2t\naye: Aye\n");
  await previewOf("pv5.d2t", "...@pvlib/a.d2t\nroot: Root\n");
  const first = await showing("pv5.d2t", "Bee1");
  assert.ok(first.deps.some((d) => d.toLowerCase().endsWith(path.join("pvlib", "b.d2t").toLowerCase())), `deps: ${first.deps}`);
  assert.ok(first.deps.some((d) => d.toLowerCase().endsWith(path.join("pvlib", "a.d2t").toLowerCase())));
  write("pvlib/b.d2t", "bee: Bee2\n");
  await showing("pv5.d2t", "Bee2");
  const imported = await vscode.workspace.openTextDocument(uriOf("pvlib/b.d2t"));
  const edit = new vscode.WorkspaceEdit();
  edit.replace(imported.uri, new vscode.Range(imported.positionAt(0), imported.positionAt(imported.getText().length)), "bee: Bee3Unsaved\n");
  await vscode.workspace.applyEdit(edit);
  assert.ok(imported.isDirty);
  await showing("pv5.d2t", "Bee3Unsaved");
  assert.ok(!exists("pv5.d2"));
  remove("pvlib");
}, trusted);

test("relative .d2 imports resolve from the file's folder, and a changed .d2 import refreshes", async () => {
  await setting("compileOn", "off");
  write("pvdir/shared.d2", "shared: Shared1\n");
  await previewOf("pvdir/pv6.d2t", "...@shared\nlocal: Local\n");
  const first = await showing("pvdir/pv6.d2t", "Shared1");
  assert.ok(first.deps.some((d) => d.toLowerCase().endsWith(path.join("pvdir", "shared.d2").toLowerCase())), `deps: ${first.deps}`);
  write("pvdir/shared.d2", "shared: Shared2\n");
  await showing("pvdir/pv6.d2t", "Shared2");
  remove("pvdir");
}, trusted);

test("closing the preview clears the Problems entries it owns", async () => {
  await setting("compileOn", "off");
  await previewOf("pv7.d2t", "x: X {\n  [[nope]]\n}\n");
  await waitFor("a Problems entry", () => diagnosticsOf("pv7.d2t"), (d) => d.length > 0);
  const tab = await waitFor("the preview tab", () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label.startsWith("Preview:")), (t) => !!t);
  await vscode.window.tabGroups.close(tab as vscode.Tab);
  await waitFor("the panel to close", () => snap("pv7.d2t"), (s) => !s.open);
  await waitFor("Problems to clear", () => diagnosticsOf("pv7.d2t").length, (n) => n === 0);
}, trusted);

test("the preview runs the configured d2 with an empty --target from the file's folder", async () => {
  await setting("compileOn", "off");
  const dir = path.join(path.dirname(spyLog as string), "spy-preview");
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "d2");
  fs.writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo v0.10.1; exit 0; fi
{
  printf 'args:'
  printf ' [%s]' "$@"
  echo
  echo "cwd:$(pwd)"
  env | grep '^D2_' | sed 's/^/envd2:/'
} >> "$D2T_SPY_LOG"
cat > /dev/null
echo '<svg xmlns="http://www.w3.org/2000/svg">SPYSVG</svg>'
`,
    { mode: 0o755 },
  );
  fs.rmSync(spyLog as string, { force: true });
  await vscode.workspace.getConfiguration("d2t").update("d2Path", bin, vscode.ConfigurationTarget.Global);
  try {
    await previewOf("pvspy/pv8.d2t", "a: A\n");
    const state = await showing("pvspy/pv8.d2t", "SPYSVG");
    assert.ok(state.svg);
    const log = fs.readFileSync(spyLog as string, "utf8");
    assert.match(log, /^args: \[--target\] \[\] \[-\] \[-\]$/m, "only an empty --target: d2-config in the file decides");
    assert.ok(!/envd2:/.test(log), `no D2_ variable reaches d2:\n${log}`);
    assert.ok(process.env.D2_PAD === "100" || !process.env.D2T_REAL_D2, "the extension host had D2_PAD set, so this proves it was dropped");
    assert.ok(log.split("\n").some((l) => l.startsWith("cwd:") && l.trim().endsWith("pvspy")), log);
  } finally {
    await vscode.workspace.getConfiguration("d2t").update("d2Path", undefined, vscode.ConfigurationTarget.Global);
    remove("pvspy");
  }
}, { only: ["trusted"], skip: isWindows || !spyLog });

test("a board click renders that board, back returns, and an unknown target is not passed to d2", async () => {
  await setting("compileOn", "off");
  const dir = path.join(path.dirname(spyLog as string), "spy-board");
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "d2");
  fs.writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo v0.10.1; exit 0; fi
{
  printf 'args:'
  printf ' [%s]' "$@"
  echo
} >> "$D2T_SPY_LOG"
cat > /dev/null
echo '<svg xmlns="http://www.w3.org/2000/svg">SPYSVG</svg>'
`,
    { mode: 0o755 },
  );
  fs.rmSync(spyLog as string, { force: true });
  await vscode.workspace.getConfiguration("d2t").update("d2Path", bin, vscode.ConfigurationTarget.Global);
  const lastArgs = () => {
    const text = fs.existsSync(spyLog as string) ? fs.readFileSync(spyLog as string, "utf8") : "";
    return text.trim().split("\n").filter((line) => line.startsWith("args:")).pop() ?? "";
  };
  try {
    await previewOf("pvnav/draw.d2t", "x: X\nlayers: {\n  night: {\n    y: Y\n  }\n}\n");
    await showing("pvnav/draw.d2t", "SPYSVG");
    fs.rmSync(spyLog as string, { force: true });
    await vscode.commands.executeCommand("d2t._previewBoard", abs("pvnav/draw.d2t"), "layers.night");
    await waitFor("d2 to be asked for layers.night", lastArgs, (line) => line.includes("[layers.night]"));
    const shown = await snap("pvnav/draw.d2t");
    assert.equal(shown.board, "layers.night");
    assert.equal(shown.canBack, true);
    assert.match(shown.svg ?? "", /SPYSVG/);
    fs.rmSync(spyLog as string, { force: true });
    await vscode.commands.executeCommand("d2t._previewBoard", abs("pvnav/draw.d2t"), "layers.night; touch /tmp/d2t-nope");
    await waitFor("the unknown target to fall back to the root", lastArgs, (line) => line.includes("[--target] []"));
    assert.equal(lastArgs().includes("touch"), false);
    assert.equal((await snap("pvnav/draw.d2t")).board, "");
    fs.rmSync(spyLog as string, { force: true });
    await vscode.commands.executeCommand("d2t._previewBack", abs("pvnav/draw.d2t"));
    await waitFor("back to return to layers.night", lastArgs, (line) => line.includes("[layers.night]"));
    assert.equal((await snap("pvnav/draw.d2t")).board, "layers.night");
  } finally {
    await vscode.workspace.getConfiguration("d2t").update("d2Path", undefined, vscode.ConfigurationTarget.Global);
    remove("pvnav");
  }
}, { only: ["trusted"], skip: isWindows || !spyLog });

test("in Restricted Mode the preview is refused and d2 is never spawned", async () => {
  assert.equal(vscode.workspace.isTrusted, false);
  if (spyLog) fs.rmSync(spyLog, { force: true });
  write("pvu.d2t", "a: A\n");
  await openDoc("pvu.d2t");
  await openPreview();
  await sleep(1500);
  const state = await snap("pvu.d2t");
  assert.equal(state.open, false);
  assert.ok(!spyLog || !fs.existsSync(spyLog) || fs.readFileSync(spyLog, "utf8").trim() === "", "d2 must not run");
  assert.ok(!vscode.window.tabGroups.all.flatMap((g) => g.tabs).some((t) => t.label.startsWith("Preview:")));
  for (const command of ["d2t.refreshPreview", "d2t.previewZoomIn", "d2t.previewZoomOut", "d2t.previewZoomActual", "d2t.previewZoomFit"]) {
    await vscode.commands.executeCommand(command);
  }
  assert.equal(await vscode.commands.executeCommand("d2t.saveSvg"), "nothing-to-save");
  await sleep(500);
  assert.ok(!spyLog || !fs.existsSync(spyLog) || fs.readFileSync(spyLog, "utf8").trim() === "", "none of the preview commands spawns d2");
}, { only: ["untrusted"] });

test("without d2 the preview renders SVG, including a .d2 import, and writes no file", async () => {
  await setting("compileOn", "off");
  write("wasmfb/shared.d2", "shared: FromFile\n");
  await previewOf("wasmfb/draw.d2t", "...@shared\nlocal: Local\n");
  const shown = await waitFor("the bundled renderer", () => snap("wasmfb/draw.d2t"), (s) => !!s.svg && s.svg.includes("FromFile") && s.svg.includes("Local"), 60_000);
  assert.match(shown.svg ?? "", /<svg/);
  assert.ok(!exists("wasmfb/draw.d2"));
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  remove("wasmfb");
}, { only: ["nod2"] });

const ready = (rel: string) => waitFor(`${rel} page to be ready`, () => snap(rel), (s) => s.ready, 15_000);
const viewBox = (svg: string | undefined) => (/viewBox="[^"]*"/.exec(svg ?? "")?.[0] ?? "").replace(/viewBox="|"/g, "");
const boxWidth = (svg: string | undefined) => Number(viewBox(svg).split(" ")[2]);
const config = (body: string, rest = "x: X\ny: Y\nx -> y\n") => `vars: {\n  d2-config: {\n${body}\n  }\n}\n${rest}`;

test("zoom commands reach the page, the page reports its view, and a refresh keeps the zoom", async () => {
  await setting("compileOn", "off");
  const editor = await previewOf("pvz.d2t", "app: App\napi: API\napi -> app\n");
  await showing("pvz.d2t", "App");
  await ready("pvz.d2t");
  const viewIs = (check: (v: NonNullable<Snapshot["view"]>) => boolean) => waitFor("the page to report its view", () => snap("pvz.d2t"), (s) => !!s.view && check(s.view), 10_000);
  await vscode.commands.executeCommand("d2t.previewZoomActual", abs("pvz.d2t"));
  assert.equal((await viewIs((v) => v.mode === "manual" && v.zoom === 1)).view?.zoom, 1);
  await vscode.commands.executeCommand("d2t.previewZoomIn", abs("pvz.d2t"));
  await viewIs((v) => v.zoom === 1.25);
  await vscode.commands.executeCommand("d2t.previewZoomOut", abs("pvz.d2t"));
  await viewIs((v) => v.zoom === 1);
  await vscode.commands.executeCommand("d2t.previewZoomFit", abs("pvz.d2t"));
  await viewIs((v) => v.mode === "fit");
  await vscode.commands.executeCommand("d2t.previewZoomIn", abs("pvz.d2t"));
  await viewIs((v) => v.mode === "manual");
  await vscode.commands.executeCommand("d2t.previewZoomActual", abs("pvz.d2t"));
  await viewIs((v) => v.mode === "manual" && v.zoom === 1);
  const renders = (await snap("pvz.d2t")).renders;
  await typeInto(editor, "db: Database\n");
  await waitFor("a live refresh", () => snap("pvz.d2t"), (s) => s.renders > renders && !!s.svg?.includes("Database"), 15_000);
  await vscode.commands.executeCommand("d2t.previewZoomIn", abs("pvz.d2t"));
  const after = await viewIs((v) => v.zoom === 1.25);
  assert.equal(after.view?.mode, "manual", "a live refresh did not reset the zoom");
  await vscode.commands.executeCommand("d2t._previewKey", "out");
  await viewIs((v) => v.zoom === 1);
}, trusted);

test("hiding and showing the preview brings the page back with its zoom", async () => {
  await setting("compileOn", "off");
  const editor = await previewOf("pvh.d2t", "app: App\napi: API\napi -> app\n");
  await showing("pvh.d2t", "App");
  await ready("pvh.d2t");
  await vscode.commands.executeCommand("d2t.previewZoomActual", abs("pvh.d2t"));
  await waitFor("the view", () => snap("pvh.d2t"), (s) => s.view?.zoom === 1);
  await vscode.commands.executeCommand("d2t.previewZoomIn", abs("pvh.d2t"));
  await waitFor("the view", () => snap("pvh.d2t"), (s) => s.view?.zoom === 1.25);
  const loads = (await snap("pvh.d2t")).loads;
  const tab = vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label.startsWith("Preview:"));
  const column = vscode.window.tabGroups.all.find((g) => g.tabs.includes(tab as vscode.Tab))?.viewColumn;
  assert.ok(column && column !== editor.viewColumn, "the preview is beside the editor");
  write("pvh-other.d2t", "other: Other\n");
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uriOf("pvh-other.d2t")), { viewColumn: column, preview: false });
  await sleep(500);
  await vscode.commands.executeCommand("workbench.action.previousEditor");
  const back = await waitFor("the page to load again", () => snap("pvh.d2t"), (s) => s.loads > loads && s.ready, 15_000);
  assert.ok(back.svg?.includes("App"));
  await sleep(800);
  await vscode.commands.executeCommand("d2t.previewZoomIn", abs("pvh.d2t"));
  await waitFor("the zoom to continue from where it was", () => snap("pvh.d2t"), (s) => s.view?.zoom === 1.563, 15_000);
}, trusted);

test("d2t.refreshPreview renders again, once, and sees a changed .d2 import at once", async () => {
  await setting("compileOn", "off");
  write("pvr/shared.d2", "shared: Before\n");
  await previewOf("pvr/pvr.d2t", "...@shared\nlocal: Local\n");
  await showing("pvr/pvr.d2t", "Before");
  await ready("pvr/pvr.d2t");
  const first = await snap("pvr/pvr.d2t");
  fs.writeFileSync(abs("pvr/shared.d2"), "shared: After\n");
  await vscode.commands.executeCommand("d2t.refreshPreview", abs("pvr/pvr.d2t"));
  const next = await showing("pvr/pvr.d2t", "After");
  assert.ok(next.renders > first.renders);
  const renders = next.renders;
  await sleep(1200);
  const settled = (await snap("pvr/pvr.d2t")).renders;
  await vscode.commands.executeCommand("d2t.refreshPreview", abs("pvr/pvr.d2t"));
  await waitFor("one more render", () => snap("pvr/pvr.d2t"), (s) => s.renders === settled + 1, 15_000);
  await sleep(800);
  assert.equal((await snap("pvr/pvr.d2t")).renders, settled + 1, "one command is one render");
  assert.ok(renders >= 1);
  remove("pvr");
}, trusted);

test("Save SVG writes the exact rendered SVG where it is told, and only when there is a render", async () => {
  await setting("compileOn", "off");
  await previewOf("pvs.d2t", "app: App\nsave: Save\n");
  const shown = await showing("pvs.d2t", "Save");
  assert.equal(shown.canSave, true);
  const out = abs("saved/out.svg");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  assert.equal(await vscode.commands.executeCommand("d2t._previewSaveTo", abs("pvs.d2t"), out), "saved");
  assert.equal(fs.readFileSync(out, "utf8"), shown.svg, "byte for byte what d2 wrote");
  assert.ok(!exists("pvs.svg"), "nothing is written beside the .d2t unless the dialog says so");
  assert.ok(!shown.svg?.includes("@media all") && !shown.svg?.includes("@media not all"), "the saved text is the original, not the themed copy");
  remove("saved");

  write("pvs2.d2t", "x: X {\n  [[nope]]\n}\n");
  await openDoc("pvs2.d2t");
  await openPreview();
  const failed = await waitFor("an error", () => snap("pvs2.d2t"), (s) => s.message?.type === "error");
  assert.equal(failed.canSave, false);
  assert.equal(await vscode.commands.executeCommand("d2t.saveSvg", abs("pvs2.d2t")), "nothing-to-save", "no dialog opens without a render");
  assert.equal(await vscode.commands.executeCommand("d2t._previewSaveTo", abs("pvs2.d2t"), abs("never.svg")), "nothing-to-save");
  assert.ok(!exists("never.svg"));

  write("pvs3.d2t", 'vars: {\n  templates: {\n    box: { style.fill: "[[1]]" }\n  }\n}\n');
  await openDoc("pvs3.d2t");
  await openPreview();
  await waitFor("a note", () => snap("pvs3.d2t"), (s) => s.message?.type === "note");
  assert.equal(await vscode.commands.executeCommand("d2t.saveSvg", abs("pvs3.d2t")), "nothing-to-save");
}, trusted);

test("d2-config in the file and in an import decides the rendering, even with D2_ variables set in the host", async () => {
  await setting("compileOn", "off");
  assert.equal(process.env.D2_PAD, "100", "the host runs with D2_PAD=100 and D2_THEME=1");
  write("pvcfg/plain.d2t", "x: X\ny: Y\nx -> y\n");
  await previewOf("pvcfg/plain.d2t", "x: X\ny: Y\nx -> y\n");
  const plain = await showing("pvcfg/plain.d2t", "<svg");
  assert.ok(boxWidth(plain.svg) > 0);

  write("pvcfg/local.d2t", config("    pad: 5\n    theme-id: 4\n    dark-theme-id: 200"));
  await previewOf("pvcfg/local.d2t", config("    pad: 5\n    theme-id: 4\n    dark-theme-id: 200"));
  const local = await showing("pvcfg/local.d2t", "<svg");
  assert.ok(boxWidth(local.svg) < boxWidth(plain.svg), `pad 5 beat D2_PAD=100: ${viewBox(local.svg)} vs ${viewBox(plain.svg)}`);
  assert.match(local.svg ?? "", /prefers-color-scheme:dark/, "dark-theme-id reached d2");

  write("pvcfg/theme.d2t", config("    pad: 5", ""));
  await previewOf("pvcfg/viaimport.d2t", "...@theme.d2t\nx: X\ny: Y\nx -> y\n");
  const imported = await showing("pvcfg/viaimport.d2t", "<svg");
  assert.equal(viewBox(imported.svg), viewBox(local.svg), "d2-config from an imported .d2t is kept");
  write("pvcfg/theme.d2t", config("    pad: 60", ""));
  await waitFor("the import's pad to apply", () => snap("pvcfg/viaimport.d2t"), (s) => boxWidth(s.svg) > boxWidth(local.svg) && boxWidth(s.svg) < boxWidth(plain.svg), 15_000);
  remove("pvcfg");
}, trusted);

test("the preview matches d2's dark rules to the VS Code color theme and follows a theme change", async () => {
  await setting("compileOn", "off");
  const workbench = vscode.workspace.getConfiguration("workbench");
  const original = workbench.inspect("colorTheme")?.globalValue;
  const wants = (dark: boolean) => (dark ? "@media all{" : "@media not all{");
  const isDark = () => vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark || vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast;
  try {
    await previewOf("pvt.d2t", config("    theme-id: 4\n    dark-theme-id: 200"));
    const first = await showing("pvt.d2t", "<svg");
    assert.ok(first.shown?.includes(wants(isDark())), "the first render already matches the current theme");
    assert.ok(!first.shown?.includes("prefers-color-scheme"));
    assert.match(first.svg ?? "", /prefers-color-scheme:dark/, "the stored render is the original");
    const target = isDark() ? "Default Light Modern" : "Default Dark Modern";
    const goingDark = !isDark();
    await workbench.update("colorTheme", target, vscode.ConfigurationTarget.Global);
    const changed = await waitFor("VS Code to apply the theme", () => isDark(), (dark) => dark === goingDark, 20_000).then(
      () => true,
      () => false,
    );
    if (!changed) {
      console.log(`note: this VS Code did not switch to ${target} here, so the follow-a-change half is not exercised`);
      return;
    }
    await waitFor("the preview to follow", () => snap("pvt.d2t"), (s) => !!s.shown?.includes(wants(goingDark)), 15_000);
    await workbench.update("colorTheme", original, vscode.ConfigurationTarget.Global);
    await waitFor("VS Code to switch back", () => isDark(), (dark) => dark === !goingDark, 20_000).catch(() => undefined);
  } finally {
    await workbench.update("colorTheme", original, vscode.ConfigurationTarget.Global);
  }
}, trusted);

test("with an invalid d2Path the preview opens and says what is wrong, and writes nothing", async () => {
  await setting("compileOn", "off");
  const bad = path.join(path.dirname(spyLog ?? abs("x")), "nope", "d2");
  await vscode.workspace.getConfiguration("d2t").update("d2Path", path.resolve(bad), vscode.ConfigurationTarget.Global);
  try {
    await previewOf("pvn.d2t", "a: A\n");
    const state = await waitFor("an error", () => snap("pvn.d2t"), (s) => s.message?.type === "error", 15_000);
    assert.match(state.message?.text ?? "", /d2t\.d2Path/);
    assert.equal(state.svg, undefined);
    assert.ok(!exists("pvn.d2"));
  } finally {
    await vscode.workspace.getConfiguration("d2t").update("d2Path", undefined, vscode.ConfigurationTarget.Global);
  }
}, trusted);
