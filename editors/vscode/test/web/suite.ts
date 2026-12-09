/**
 * Headless smoke test for the browser extension.
 * VS Code for the Web opens the folder as a virtual workspace.
 */

import * as vscode from "vscode";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(label: string, check: () => Promise<boolean> | boolean): Promise<void> {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < 10_000) {
    try {
      if (await check()) return;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await delay(100);
  }
  throw new Error(last ? `timed out waiting for ${label}: ${last}` : `timed out waiting for ${label}`);
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension("danrabydev.d2t");
  if (!ext) throw new Error("d2t was not loaded in the web extension host");
  await ext.activate();

  const files = await vscode.workspace.findFiles("**/*.{d2t,d2css}");
  const hello = files.find((uri) => uri.path.endsWith("/hello.d2t"));
  const boards = files.find((uri) => uri.path.endsWith("/boards.d2t"));
  const bad = files.find((uri) => uri.path.endsWith("/bad.d2t"));
  const css = files.find((uri) => uri.path.endsWith("/theme.d2css"));
  if (!hello || !bad || !css || !boards) throw new Error(`fixtures missing: ${files.map((uri) => uri.path).join(", ")}`);

  const doc = await vscode.workspace.openTextDocument(hello);
  await vscode.window.showTextDocument(doc);
  await vscode.commands.executeCommand("d2t.compileFile");
  const sibling = hello.with({ path: hello.path.replace(/\.d2t$/, ".d2") });
  await waitFor("sibling .d2", async () => {
    const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(sibling));
    return text.includes("api: API");
  });

  await vscode.workspace.getConfiguration("d2t").update("compileOn", "change", vscode.ConfigurationTarget.Global);
  const broken = await vscode.workspace.openTextDocument(bad);
  const editor = await vscode.window.showTextDocument(broken);
  await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), " "));
  await waitFor("a writing compile to publish a diagnostic", () => vscode.languages.getDiagnostics(bad).some((item) => item.severity === vscode.DiagnosticSeverity.Error));
  const end = broken.lineCount;
  await editor.edit((builder) => builder.replace(new vscode.Range(new vscode.Position(0, 0), new vscode.Position(end, 0)), "api,: API\n"));
  await waitFor("a writing compile to clear diagnostics", () => vscode.languages.getDiagnostics(bad).length === 0);
  const fixed = bad.with({ path: bad.path.replace(/\.d2t$/, ".d2") });
  await waitFor("the fixed sibling", async () => {
    const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(fixed));
    return text.includes("api: API");
  });

  const checked = await vscode.commands.executeCommand("d2t.checkD2");
  const message = JSON.stringify(checked);
  if (!message.includes("not available on the web")) throw new Error(`checkD2 did not report the web state: ${message}`);

  await vscode.window.showTextDocument(doc);
  await vscode.commands.executeCommand("d2t.openPreview");
  await waitFor("svg preview", async () => {
    const state = (await vscode.commands.executeCommand("d2t._previewState", hello.toString())) as { svg?: string } | undefined;
    return !!state?.svg?.includes("<svg");
  });

  const boardDoc = await vscode.workspace.openTextDocument(boards);
  await vscode.window.showTextDocument(boardDoc);
  await vscode.commands.executeCommand("d2t.openPreview");
  await waitFor("boards preview", async () => {
    const state = (await vscode.commands.executeCommand("d2t._previewState", boards.toString())) as { svg?: string; board?: string } | undefined;
    return !!state?.svg?.includes("<svg") && state.board === "";
  });
  await vscode.commands.executeCommand("d2t._previewBoard", boards.toString(), "layers.night");
  await waitFor("the night board", async () => {
    const state = (await vscode.commands.executeCommand("d2t._previewState", boards.toString())) as { svg?: string; board?: string; canBack?: boolean } | undefined;
    return state?.board === "layers.night" && state.canBack === true && !!state.svg?.includes("<svg");
  });
  await vscode.commands.executeCommand("d2t._previewBoard", boards.toString(), "layers.night; touch /tmp/d2t-nope");
  await waitFor("an unknown board to fall back to the root", async () => {
    const state = (await vscode.commands.executeCommand("d2t._previewState", boards.toString())) as { board?: string } | undefined;
    return state?.board === "";
  });
  await vscode.commands.executeCommand("d2t._previewBack", boards.toString());
  await waitFor("back to the night board", async () => {
    const state = (await vscode.commands.executeCommand("d2t._previewState", boards.toString())) as { board?: string } | undefined;
    return state?.board === "layers.night";
  });

  const edits = (await vscode.commands.executeCommand("vscode.executeFormatDocumentProvider", css, { tabSize: 2, insertSpaces: true })) as vscode.TextEdit[] | undefined;
  const formatted = edits?.[0]?.newText ?? "";
  if (!formatted.includes("\n  style.fill:")) throw new Error(`d2css format did not indent: ${JSON.stringify(formatted)}`);
}
