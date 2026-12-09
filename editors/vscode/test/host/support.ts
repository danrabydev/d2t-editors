import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { afterEach, sleep, waitFor } from "./harness.ts";

export const scenario = process.env.D2T_SCENARIO ?? "trusted";
export const workspace = process.env.D2T_WS as string;
export const isWindows = process.platform === "win32";

export const abs = (rel: string) => path.join(workspace, rel);
export const uriOf = (rel: string) => vscode.Uri.file(abs(rel));
export const siblingOf = (rel: string) => abs(rel.replace(/\.d2t$/i, ".d2"));
export const exists = (rel: string) => fs.existsSync(abs(rel));
export const read = (rel: string) => fs.readFileSync(abs(rel), "utf8");

const created = new Set<string>();

export function write(rel: string, text: string) {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
  fs.writeFileSync(abs(rel), text);
  created.add(rel);
}

export function remove(rel: string) {
  const target = abs(rel);
  const opts = { recursive: true, force: true, maxRetries: 20, retryDelay: 100 } as const;
  try {
    fs.rmSync(target, opts);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY") throw err;
    // Windows can refuse to delete a folder the preview still has open, and
    // still allow a rename. Moving it aside frees the fixture path.
    const aside = `${target}.gone-${process.pid}-${Date.now()}`;
    try {
      fs.renameSync(target, aside);
    } catch {
      throw err;
    }
    try {
      fs.rmSync(aside, opts);
    } catch {
      /* the renamed folder is outside the fixture name */
    }
  }
}

export const settings = () => vscode.workspace.getConfiguration("d2t");

const touched = new Map<string, vscode.ConfigurationTarget>();

export async function setting(key: string, value: unknown, target = vscode.ConfigurationTarget.Workspace) {
  // compileOn is restricted. A workspace value is ignored in Restricted Mode,
  // so tests set the user value, which still applies there. The harness default is change.
  const where = key === "compileOn" ? vscode.ConfigurationTarget.Global : target;
  await settings().update(key, value, where);
  touched.set(key, where);
}

export async function openDoc(rel: string): Promise<vscode.TextEditor> {
  const doc = await vscode.workspace.openTextDocument(uriOf(rel));
  return vscode.window.showTextDocument(doc);
}

export async function typeInto(editor: vscode.TextEditor, text: string) {
  const end = editor.document.positionAt(editor.document.getText().length);
  await editor.edit((edit) => edit.insert(end, text));
}

export async function replaceAll(editor: vscode.TextEditor, text: string) {
  const full = new vscode.Range(editor.document.positionAt(0), editor.document.positionAt(editor.document.getText().length));
  await editor.edit((edit) => edit.replace(full, text));
}

export function diagnosticsOf(rel: string): vscode.Diagnostic[] {
  return vscode.languages.getDiagnostics(uriOf(rel)).filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning);
}

export async function d2Of(rel: string, includes: string, timeoutMs?: number): Promise<string> {
  return waitFor(`${rel} to contain ${JSON.stringify(includes)}`, () => (fs.existsSync(siblingOf(rel)) ? fs.readFileSync(siblingOf(rel), "utf8") : ""), (text) => text.includes(includes), timeoutMs);
}

export async function staysUnchanged(rel: string, ms = 900) {
  const sibling = siblingOf(rel);
  const before = fs.existsSync(sibling) ? fs.readFileSync(sibling, "utf8") : null;
  await sleep(ms);
  const after = fs.existsSync(sibling) ? fs.readFileSync(sibling, "utf8") : null;
  return { before, after };
}

export async function saveAll() {
  await vscode.workspace.saveAll(false);
}

afterEach(async () => {
  for (const [key, target] of touched) await settings().update(key, key === "compileOn" ? "change" : undefined, target);
  touched.clear();
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  for (const rel of created) {
    remove(rel);
    remove(rel.replace(/\.d2t$/i, ".d2"));
  }
  created.clear();
  await sleep(250);
});

export async function activate() {
  const ext = vscode.extensions.getExtension("danrabydev.d2t");
  if (!ext) throw new Error("danrabydev.d2t is not loaded");
  await ext.activate();
}
