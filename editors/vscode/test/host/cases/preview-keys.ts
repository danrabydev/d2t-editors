import * as assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as vscode from "vscode";
import { sleep, test, waitFor } from "../harness.ts";
import { abs, openDoc, setting, write } from "../support.ts";

/**
 * Real key presses, sent to the X display the host test runs on. They go through VS Code's own keybinding
 * dispatch, so this covers the page's key handling together with the extension's keybindings.
 * It runs where xdotool exists (Linux under Xvfb) and is skipped elsewhere.
 */
const hasXdotool = process.platform === "linux" && spawnSync("xdotool", ["version"], { stdio: "ignore" }).status === 0;
const snap = async (rel: string) => (await vscode.commands.executeCommand("d2t._previewState", abs(rel))) as { ready: boolean; svg?: string; view?: { mode: string; zoom: number; x: number; y: number } };

test("real Ctrl+=, Ctrl+-, Ctrl+0 and F act once on the focused preview and leave the window zoom alone", async () => {
  await setting("compileOn", "off");
  write("pvk.d2t", "a: A\nb: B\na -> b\n");
  await openDoc("pvk.d2t");
  await vscode.commands.executeCommand("d2t.openPreview");
  await waitFor("the page", () => snap("pvk.d2t"), (s) => s.ready && !!s.svg, 20_000);
  const column = vscode.window.tabGroups.all.find((g) => g.tabs.some((t) => t.label.startsWith("Preview:")))?.viewColumn as number;
  const nth = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth"][column - 1];
  await vscode.commands.executeCommand(`workbench.action.focus${nth}EditorGroup`);
  await sleep(800);
  const windowZoom = vscode.workspace.getConfiguration("window").get("zoomLevel");
  type View = { mode: string; zoom: number; x: number; y: number } | undefined;
  const press = async (keys: string, expected: (v: View) => boolean) => {
    execFileSync("xdotool", ["key", "--clearmodifiers", keys], { env: process.env });
    try {
      return (await waitFor(`the view after ${keys}`, () => snap("pvk.d2t"), (s) => expected(s.view), 4000)).view;
    } catch {
      return (await snap("pvk.d2t")).view;
    }
  };
  assert.deepEqual(await press("ctrl+0", (v) => v?.zoom === 1), { mode: "manual", zoom: 1, x: 0, y: 0 });
  assert.equal((await press("ctrl+equal", (v) => v?.zoom !== 1))?.zoom, 1.25, "one press is one step, not two");
  await sleep(600);
  assert.equal((await press("ctrl+minus", (v) => v?.zoom !== 1.25))?.zoom, 1, "Ctrl+- (which VS Code binds to Go Back) zooms out");
  await sleep(600);
  assert.equal((await press("ctrl+plus", (v) => v?.zoom !== 1))?.zoom, 1.25, "Ctrl+Shift+= zooms in");
  await sleep(600);
  assert.equal((await press("f", (v) => v?.mode === "fit"))?.mode, "fit", "F fits");
  assert.equal(vscode.workspace.getConfiguration("window").get("zoomLevel"), windowZoom);
}, { only: ["trusted"], skip: !hasXdotool || !process.env.D2T_REAL_D2 });
