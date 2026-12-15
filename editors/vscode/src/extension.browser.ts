/**
 * VS Code for the Web entry.
 *
 * Highlighting, completion, rename, hover, snippets, compiler diagnostics,
 * and .d2css format run here. Compile writes the sibling .d2 through
 * `vscode.workspace.fs`. Anything that needs the d2 program reports that it
 * is not available on the web yet.
 *
 * This file does not import Node. The browser bundle check fails if it does.
 */

import * as vscode from "vscode";
import { collectSymbols, formatDiagnostic, MAX_SOURCE_BYTES, renameAt } from "../../../src/compiler.ts";
import { compileFilled, withFilledReads } from "../../../src/compile-async.ts";
import { createCompileRuns } from "../../../src/compile-runs.ts";
import { suggest } from "../../../src/complete.ts";
import type { Host } from "../../../src/host.ts";
import { FS_SYMLINK, MAX_READ_BYTES, walkWorkspacePath, type PathWalk } from "../../../src/host-workspace.ts";
import { linkImports } from "../../../src/imports.ts";
import { escapesRoot, relativeUri, normalizeUri } from "../../../src/resource-path.ts";
import { releaseBrowserD2 } from "./d2-browser.ts";
import { formatOnWeb, validateOnWeb, WebPreview, type WebPreviewSnapshot } from "./preview-browser.ts";
import { extensionHost, readThrough, resourceId, setWorkspaceLog, statWorkspace } from "./web-host.ts";
import { editorSitesAsync } from "../../../src/site-cache.ts";
import { peelTemplates, templateCallSpans, templateSites, type ForeignTemplate } from "../../../src/templates.ts";
import { parseCodeLensSettings, showCodeLens, type CodeLensSettings } from "./code-lens.ts";
import { formatD2css, utf8ByteLength } from "./format-d2css.ts";
import { d2tForStylesheet, isD2cssFile, isD2tFile, parseCompileOn, shouldCompile, siblingName, type Trigger } from "./policy.ts";
import { D2_SNIPPET_FILES, snippetBody, snippetsFromJson, typedPrefix, type SnippetDef } from "./snippets-core.ts";
import { WEB_D2_DETAIL, WEB_D2_STATUS } from "./web.ts";

const templateLegend = new vscode.SemanticTokensLegend(["d2tTemplate"]);
const decoder = new TextDecoder();
const encoder = new TextEncoder();

let output: vscode.LogOutputChannel;
let status: vscode.StatusBarItem;
let extensionContext: vscode.ExtensionContext;

const settings = () => vscode.workspace.getConfiguration("d2t");

export function activate(context: vscode.ExtensionContext) {
  extensionContext = context;
  output = vscode.window.createOutputChannel("d2t", { log: true });
  setWorkspaceLog((level, message) => {
    if (level === "error") output.error(message);
    else if (level === "warn") output.warn(message);
    else output.info(message);
  });
  const diagnostics = vscode.languages.createDiagnosticCollection("d2t");
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  status.command = "d2t.checkD2";
  showStatus();
  status.show();

  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  const runs = createCompileRuns();
  const importsOf = new Map<string, string[]>();
  const importedBy = new Map<string, Set<string>>();

  const remember = (file: string, imports: string[]) => {
    for (const dep of importsOf.get(file) ?? []) importedBy.get(dep)?.delete(file);
    importsOf.set(file, imports);
    for (const dep of imports) {
      const set = importedBy.get(dep) ?? new Set<string>();
      set.add(file);
      importedBy.set(dep, set);
    }
  };

  const dependentsOf = (file: string): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    const queue = [file];
    while (queue.length) {
      const cur = queue.pop() as string;
      for (const importer of importedBy.get(cur) ?? []) {
        if (seen.has(importer)) continue;
        seen.add(importer);
        out.push(importer);
        queue.push(importer);
      }
    }
    return out;
  };

  const policy = () => ({ compileOn: parseCompileOn(settings().get("compileOn")), watch: settings().get<boolean>("watch", true) });
  const isOpen = (uri: vscode.Uri) => vscode.workspace.textDocuments.some((doc) => doc.uri.toString() === uri.toString());
  const keyOf = (uri: vscode.Uri) => uri.toString();

  const schedule = (uri: vscode.Uri, trigger: Trigger, text?: string) => {
    if (!isD2tFile(uri.path) || uri.path.split("/").includes("node_modules")) return;
    const writing = shouldCompile(trigger, policy(), isOpen(uri));
    const diagnosing = writing || isOpen(uri) || trigger === "manual";
    if (!diagnosing) return;
    const key = keyOf(uri);
    const prev = pending.get(key);
    if (prev) clearTimeout(prev);
    pending.set(
      key,
      setTimeout(() => {
        pending.delete(key);
        const signal = runs.start(key);
        const open = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === key);
        writeDiagram(uri, diagnostics, writing, signal, text ?? open?.getText())
          .then((imports) => {
            if (signal.aborted || !imports) return;
            remember(key, imports);
          })
          .catch((err) => {
            if (signal.aborted) return;
            void vscode.window.showErrorMessage(`d2t: ${(err as Error).message}`);
          })
          .finally(() => runs.settle(key, signal));
      }, 200),
    );
  };

  const watcher = vscode.workspace.createFileSystemWatcher("**/*.d2t");
  const cssWatcher = vscode.workspace.createFileSystemWatcher("**/*.d2css");
  context.subscriptions.push(watcher, cssWatcher, diagnostics, status, output);
  const follow = (uri: vscode.Uri, trigger: Trigger) => {
    schedule(uri, trigger);
    for (const importer of dependentsOf(keyOf(uri))) schedule(vscode.Uri.parse(importer), trigger === "type" ? "type" : "dependent");
  };
  context.subscriptions.push(
    watcher.onDidCreate((uri) => follow(uri, "disk")),
    watcher.onDidChange((uri) => follow(uri, "disk")),
    watcher.onDidDelete((uri) => {
      diagnostics.delete(uri);
      for (const importer of dependentsOf(keyOf(uri))) schedule(vscode.Uri.parse(importer), "dependent");
    }),
  );
  const recompileStylesheet = (uri: vscode.Uri, trigger: Trigger) => {
    const followTrigger: Trigger = trigger === "type" ? "type" : "dependent";
    const d2t = d2tForStylesheet(uri.toString());
    if (d2t) schedule(vscode.Uri.parse(d2t), trigger);
    for (const importer of dependentsOf(keyOf(uri))) schedule(vscode.Uri.parse(importer), followTrigger);
  };
  context.subscriptions.push(
    cssWatcher.onDidCreate((uri) => recompileStylesheet(uri, "disk")),
    cssWatcher.onDidChange((uri) => recompileStylesheet(uri, "disk")),
    cssWatcher.onDidDelete((uri) => recompileStylesheet(uri, "disk")),
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.contentChanges.length === 0) return;
      if (isD2cssFile(event.document.uri.path)) {
        recompileStylesheet(event.document.uri, "type");
        return;
      }
      if (event.document.languageId !== "d2t") return;
      schedule(event.document.uri, "type", event.document.getText());
      for (const importer of dependentsOf(keyOf(event.document.uri))) schedule(vscode.Uri.parse(importer), "type");
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (isD2cssFile(document.uri.path)) {
        recompileStylesheet(document.uri, "save");
        return;
      }
      if (document.languageId !== "d2t") return;
      schedule(document.uri, "save", document.getText());
      for (const importer of dependentsOf(keyOf(document.uri))) schedule(vscode.Uri.parse(importer), "save");
    }),
  );

  const compileAll = (trigger: Trigger) =>
    vscode.workspace.findFiles("**/*.d2t", "**/{node_modules,.git}/**").then((files) => {
      for (const file of files) schedule(file, trigger);
      for (const doc of vscode.workspace.textDocuments) if (doc.languageId === "d2t") schedule(doc.uri, trigger, doc.getText());
      return files.length;
    });
  void compileAll("startup");

  const d2tSelector = [{ language: "d2t" }];
  const templateLenses = new TemplateLens();
  const preview = new WebPreview(context);
  context.subscriptions.push(
    preview,
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.contentChanges.length === 0) return;
      preview.touched(event.document.uri);
    }),
    vscode.workspace.onDidSaveTextDocument((document) => preview.touched(document.uri)),
  );
  const uriArg = (arg?: unknown): vscode.Uri | undefined => (arg instanceof vscode.Uri ? arg : typeof arg === "string" ? vscode.Uri.parse(arg) : undefined);
  context.subscriptions.push(
    templateLenses,
    vscode.languages.registerRenameProvider(d2tSelector, new SymbolRenamer()),
    vscode.languages.registerDocumentHighlightProvider(d2tSelector, new SymbolHighlighter()),
    vscode.languages.registerCompletionItemProvider(d2tSelector, new D2Completion(), ".", ":", "[", " "),
    vscode.languages.registerHoverProvider(d2tSelector, new TemplateHover()),
    vscode.languages.registerCodeLensProvider(d2tSelector, templateLenses),
    vscode.languages.registerDocumentSemanticTokensProvider(d2tSelector, new TemplateTokens(), templateLegend),
    vscode.languages.registerInlayHintsProvider(d2tSelector, new TemplateArgHints()),
    vscode.languages.registerDocumentFormattingEditProvider([{ language: "d2css" }], new D2cssFormatter()),
    vscode.commands.registerCommand("d2t.editTemplate", async (uri: vscode.Uri, offset: number) => {
      const doc = await vscode.workspace.openTextDocument(uri);
      const pos = doc.positionAt(offset);
      const editor = await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos) });
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    }),
    vscode.commands.registerCommand("d2t.checkD2", async () => {
      output.info(WEB_D2_STATUS);
      void vscode.window.showInformationMessage(`d2t: ${WEB_D2_STATUS}`);
      return { ok: false, reason: "web", message: WEB_D2_STATUS, detail: WEB_D2_DETAIL };
    }),
    vscode.commands.registerCommand("d2t.showOutput", () => output.show(true)),
    vscode.commands.registerCommand("d2t.openPreview", () => preview.open(vscode.window.activeTextEditor?.document)),
    vscode.commands.registerCommand("d2t.refreshPreview", (arg?: unknown) => preview.refresh(uriArg(arg))),
    vscode.commands.registerCommand("d2t.saveSvg", (arg?: unknown) => preview.save(uriArg(arg))),
    vscode.commands.registerCommand("d2t.previewZoomIn", (arg?: unknown) => preview.zoom("in", uriArg(arg))),
    vscode.commands.registerCommand("d2t.previewZoomOut", (arg?: unknown) => preview.zoom("out", uriArg(arg))),
    vscode.commands.registerCommand("d2t.previewZoomActual", (arg?: unknown) => preview.zoom("actual", uriArg(arg))),
    vscode.commands.registerCommand("d2t.previewZoomFit", (arg?: unknown) => preview.zoom("fit", uriArg(arg))),
    vscode.commands.registerCommand("d2t._previewState", (file: string) => preview.snapshot(file) satisfies WebPreviewSnapshot),
    vscode.commands.registerCommand("d2t._previewBoard", (file: string, target: string) => preview.showBoard(file, target)),
    vscode.commands.registerCommand("d2t._previewBack", (file: string) => preview.showBack(file)),
    vscode.commands.registerCommand("d2t.compileFile", () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!doc || doc.languageId !== "d2t") {
        void vscode.window.showInformationMessage("d2t: open a .d2t file to compile it.");
        return;
      }
      schedule(doc.uri, "manual", doc.getText());
    }),
    vscode.commands.registerCommand("d2t.compileWorkspace", async () => {
      const count = await compileAll("manual");
      void vscode.window.showInformationMessage(`d2t: compiling ${count} .d2t file${count === 1 ? "" : "s"}.`);
    }),
  );

  const optional = new Map<string, vscode.Disposable>();
  const syncOptional = () => {
    const forD2 = settings().get<boolean>("enableForD2Files", false);
    const format = settings().get<boolean>("format.enable", true);
    const d2Selector = [{ language: "d2" }];
    const wanted: Record<string, () => vscode.Disposable> = {};
    if (format) wanted.formatD2t = () => vscode.languages.registerDocumentFormattingEditProvider(d2tSelector, new WebD2Formatter());
    if (settings().get<boolean>("snippetsForD2Files", true)) wanted.snippetsD2 = () => vscode.languages.registerCompletionItemProvider(d2Selector, new D2Snippets(context));
    if (forD2) {
      wanted.renameD2 = () => vscode.languages.registerRenameProvider(d2Selector, new SymbolRenamer());
      wanted.highlightD2 = () => vscode.languages.registerDocumentHighlightProvider(d2Selector, new SymbolHighlighter());
      wanted.completeD2 = () => vscode.languages.registerCompletionItemProvider(d2Selector, new D2Completion(), ".", ":", "[", " ");
      wanted.tokensD2 = () => vscode.languages.registerDocumentSemanticTokensProvider(d2Selector, new TemplateTokens(), templateLegend);
      wanted.hintsD2 = () => vscode.languages.registerInlayHintsProvider(d2Selector, new TemplateArgHints());
      if (format) wanted.formatD2 = () => vscode.languages.registerDocumentFormattingEditProvider(d2Selector, new WebD2Formatter());
    }
    for (const [key, disposable] of optional) {
      if (!(key in wanted)) {
        disposable.dispose();
        optional.delete(key);
      }
    }
    for (const [key, make] of Object.entries(wanted)) if (!optional.has(key)) optional.set(key, make());
  };
  syncOptional();

  const recompileAll = () => void compileAll("settings");
  context.subscriptions.push(
    { dispose: () => optional.forEach((item) => item.dispose()) },
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("d2t.enableForD2Files") || event.affectsConfiguration("d2t.format.enable") || event.affectsConfiguration("d2t.snippetsForD2Files")) syncOptional();
      if (
        event.affectsConfiguration("d2t.d2Path") ||
        event.affectsConfiguration("d2t.validate") ||
        event.affectsConfiguration("d2t.compileOn") ||
        event.affectsConfiguration("d2t.watch") ||
        event.affectsConfiguration("d2t.banner") ||
        event.affectsConfiguration("d2t.sharedRoots")
      ) {
        showStatus();
        recompileAll();
      }
      if (event.affectsConfiguration("d2t.codeLens")) templateLenses.refresh();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      showStatus();
      recompileAll();
    }),
  );
}

async function withDocument<T>(document: vscode.TextDocument, run: (host: Host) => T): Promise<T> {
  const overlay = { uri: resourceId(document.uri), text: document.getText() };
  const host = extensionHost();
  return withFilledReads(host, (resource) => readThrough(host, resource, overlay), run);
}

async function writeDiagram(uri: vscode.Uri, diagnostics: vscode.DiagnosticCollection, writing: boolean, signal: AbortSignal, buffer?: string): Promise<string[] | undefined> {
  if (signal.aborted) return;
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  const sourceState = await sourceFileState(uri, folder);
  if (signal.aborted) return;
  if (sourceState === "link") {
    diagnostics.set(uri, [note(uri, "d2t skips symbolic links")]);
    return [];
  }
  let source = buffer;
  if (source === undefined) {
    if (sourceState === "missing") {
      diagnostics.set(uri, [note(uri, "This host cannot read files")]);
      return [];
    }
    if (sourceState.size > MAX_SOURCE_BYTES) {
      diagnostics.set(uri, [note(uri, `Source exceeds ${MAX_SOURCE_BYTES} bytes`)]);
      return [];
    }
    const bytes = await vscode.workspace.fs.readFile(uri);
    if (signal.aborted) return;
    if (bytes.byteLength > MAX_SOURCE_BYTES) {
      diagnostics.set(uri, [note(uri, `Source exceeds ${MAX_SOURCE_BYTES} bytes`)]);
      return [];
    }
    source = decoder.decode(bytes);
  }
  if (source.length > MAX_SOURCE_BYTES) {
    diagnostics.set(uri, [note(uri, `Source exceeds ${MAX_SOURCE_BYTES} bytes`)]);
    return [];
  }
  const id = resourceId(uri);
  const overlay = { uri: id, text: source };
  const host = extensionHost();
  const result = await compileFilled(source, { banner: settings().get<boolean>("banner", true), filename: id, host }, (resource) => readThrough(host, resource, overlay));
  // A newer run may have started while this compile was reading. Drop the
  // result before it can change diagnostics or the sibling file.
  if (signal.aborted) return;
  const diags = result.diagnostics.map((item) => toDiagnostic(item));
  const dest = writing ? siblingUri(uri) : null;
  if (writing && !dest) {
    diagnostics.set(uri, [...diags, note(uri, "d2t only writes a sibling .d2 inside the open workspace")]);
    return result.dependencies;
  }
  let blocked = !result.ok;
  if (result.ok && settings().get<boolean>("validate", true) && vscode.workspace.isTrusted) {
    try {
      const items = await validateOnWeb(extensionContext, result.d2, id, host, (resource) => readThrough(host, resource, overlay));
      if (signal.aborted) return;
      for (const item of items) {
        diags.push(toDiagnostic(item));
        if (item.severity === "error") blocked = true;
      }
    } catch (err) {
      output.warn(err instanceof Error ? err.message : String(err));
    }
  }
  if (signal.aborted) return;
  if (!writing || !dest) {
    showStatus();
    diagnostics.set(uri, diags);
    return result.dependencies;
  }
  const name = uri.path.split("/").pop() ?? uri.path;
  const destState = await destinationState(folder, dest);
  if (signal.aborted) return;
  if (settings().get<boolean>("validate", true)) showStatus();
  if (destState === "refuse") {
    diagnostics.set(uri, [...diags, note(uri, "d2t skips symbolic links")]);
    return result.dependencies;
  }
  // A writing compile still owns the Problems list. Publish before any
  // return, including a failed compile that keeps the last sibling.
  diagnostics.set(uri, diags);
  if (blocked) {
    output.info(`${name}: kept the last .d2`);
    return result.dependencies;
  }
  if (result.templateOnly && result.ok) {
    if (signal.aborted) return;
    if (destState === "file") await deleteIfPresent(dest);
    if (signal.aborted) return;
    output.info(`${name}: templates only`);
    return result.dependencies;
  }
  if (!result.ok) {
    output.info(`${name}: kept the last .d2`);
    return result.dependencies;
  }
  if (destState === "oversize") {
    output.info(`${name}: kept the last .d2`);
    return result.dependencies;
  }
  const next = result.d2.endsWith("\n") ? result.d2 : `${result.d2}\n`;
  const prev = destState === "file" ? await readCapped(dest) : "";
  if (signal.aborted) return;
  if (prev === undefined) {
    output.info(`${name}: kept the last .d2`);
    return result.dependencies;
  }
  if (prev !== next) {
    const again = await destinationState(folder, dest);
    if (signal.aborted || again === "refuse" || again === "oversize") {
      if (again === "refuse") diagnostics.set(uri, [...diags, note(uri, "d2t skips symbolic links")]);
      else if (!signal.aborted) output.info(`${name}: kept the last .d2`);
      return result.dependencies;
    }
    await vscode.workspace.fs.writeFile(dest, encoder.encode(next));
    output.info(`${name}: wrote ${siblingName(uri.path)}`);
  }
  return result.dependencies;
}

type SourceState = "missing" | "link" | { size: number };

async function sourceFileState(uri: vscode.Uri, folder: vscode.WorkspaceFolder | undefined): Promise<SourceState> {
  if (folder) {
    const walk = await walkWorkspacePath(folder.uri.toString(), uri.toString(), (item) => statWorkspace(item));
    if (!walk.ok && (walk.reason === "symlink" || walk.reason === "outside")) return "link";
    if (!walk.ok) return "missing";
    if (walk.stat.type & FS_SYMLINK) return "link";
    return { size: walk.stat.size };
  }
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.type & vscode.FileType.SymbolicLink) return "link";
    return { size: stat.size };
  } catch {
    return "missing";
  }
}

type DestState = "absent" | "file" | "oversize" | "refuse";

async function destinationState(folder: vscode.WorkspaceFolder | undefined, dest: vscode.Uri): Promise<DestState> {
  if (!folder) return "refuse";
  const walk = await walkWorkspacePath(folder.uri.toString(), dest.toString(), (item) => statWorkspace(item));
  return classifyDestination(walk);
}

function classifyDestination(walk: PathWalk): DestState {
  if (!walk.ok) return walk.reason === "missing" && walk.parentOk ? "absent" : "refuse";
  if (walk.stat.type & FS_SYMLINK) return "refuse";
  if (walk.stat.size > MAX_READ_BYTES) return "oversize";
  return "file";
}

/** `undefined` means the existing sibling is over the cap and must be left alone. */
async function readCapped(uri: vscode.Uri): Promise<string | undefined> {
  let stat: vscode.FileStat;
  try {
    stat = await vscode.workspace.fs.stat(uri);
  } catch {
    return "";
  }
  if (stat.type & vscode.FileType.SymbolicLink) return undefined;
  if (stat.size > MAX_READ_BYTES) return undefined;
  const bytes = await vscode.workspace.fs.readFile(uri);
  if (bytes.byteLength > MAX_READ_BYTES) return undefined;
  return decoder.decode(bytes);
}

function siblingUri(uri: vscode.Uri): vscode.Uri | null {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) return null;
  const rel = relativeUri(normalizeUri(folder.uri.toString()), normalizeUri(uri.toString()));
  if (escapesRoot(rel)) return null;
  const slash = uri.path.lastIndexOf("/");
  const dir = slash >= 0 ? uri.path.slice(0, slash + 1) : "/";
  return uri.with({ path: dir + siblingName(uri.path) });
}

async function deleteIfPresent(uri: vscode.Uri) {
  try {
    await vscode.workspace.fs.delete(uri);
  } catch {
    /* already gone */
  }
}

function toDiagnostic(d: {
  line: number;
  column: number;
  length: number;
  message: string;
  severity: string;
  code?: string;
  related?: { message: string; file?: string; line: number; column: number; length: number }[];
}): vscode.Diagnostic {
  const start = new vscode.Position(Math.max(0, d.line - 1), Math.max(0, d.column - 1));
  const end = new vscode.Position(start.line, start.character + Math.max(1, d.length));
  const diag = new vscode.Diagnostic(new vscode.Range(start, end), formatDiagnostic(d as Parameters<typeof formatDiagnostic>[0]), d.severity === "error" ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
  if (d.code) diag.code = d.code;
  const related = (d.related ?? []).filter((item) => item.file);
  if (related.length) {
    diag.relatedInformation = related.map((item) => {
      const from = new vscode.Position(Math.max(0, item.line - 1), Math.max(0, item.column - 1));
      const to = new vscode.Position(from.line, from.character + Math.max(1, item.length));
      return new vscode.DiagnosticRelatedInformation(new vscode.Location(vscode.Uri.file(item.file as string), new vscode.Range(from, to)), item.message);
    });
  }
  return diag;
}

function note(uri: vscode.Uri, message: string): vscode.Diagnostic {
  void uri;
  return new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), message, vscode.DiagnosticSeverity.Warning);
}

function uriOf(file: string, fallback: vscode.Uri): vscode.Uri {
  return file.includes("://") ? vscode.Uri.parse(file) : fallback;
}

async function foreignOf(document: vscode.TextDocument): Promise<ForeignTemplate[]> {
  const id = resourceId(document.uri);
  const linked = await withDocument(document, (host) => linkImports(document.getText(), id, undefined, host));
  return linked.foreign;
}

async function refuseTemplateRename(document: vscode.TextDocument, position: vscode.Position) {
  const offset = document.offsetAt(position);
  const site = templateSites(document.getText(), await foreignOf(document)).find((item) => offset >= item.start && offset < item.end);
  if (!site) return;
  const where = site.file ? ` It is defined in ${site.file.split("/").pop()}, which this file imports.` : "";
  throw new Error(`Renaming templates is not supported.${where}`);
}

class SymbolRenamer implements vscode.RenameProvider {
  async prepareRename(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Range> {
    await refuseTemplateRename(document, position);
    const hit = symbolAt(document, position);
    if (!hit) throw new Error("No symbol at that position.");
    return hit.range;
  }

  async provideRenameEdits(document: vscode.TextDocument, position: vscode.Position, newName: string): Promise<vscode.WorkspaceEdit> {
    await refuseTemplateRename(document, position);
    const source = document.getText();
    const hit = symbolAt(document, position);
    if (!hit) throw new Error("No symbol at that position.");
    const renamed = renameAt(source, document.offsetAt(position), newName);
    if (!renamed.ok) throw new Error(renamed.message);
    const edit = new vscode.WorkspaceEdit();
    for (const use of collectSymbols(source).filter((use) => use.symbol === hit.symbol)) {
      edit.replace(document.uri, new vscode.Range(document.positionAt(use.offset), document.positionAt(use.offset + use.length)), newName);
    }
    return edit;
  }
}

class SymbolHighlighter implements vscode.DocumentHighlightProvider {
  provideDocumentHighlights(document: vscode.TextDocument, position: vscode.Position): vscode.DocumentHighlight[] {
    const hit = symbolAt(document, position);
    if (!hit) return [];
    return collectSymbols(document.getText())
      .filter((use) => use.symbol === hit.symbol)
      .map((use) => new vscode.DocumentHighlight(new vscode.Range(document.positionAt(use.offset), document.positionAt(use.offset + use.length)), use.role === "declare" ? vscode.DocumentHighlightKind.Write : vscode.DocumentHighlightKind.Read));
  }
}

function symbolAt(document: vscode.TextDocument, position: vscode.Position) {
  const offset = document.offsetAt(position);
  const use = collectSymbols(document.getText()).find((item) => offset >= item.offset && offset < item.offset + item.length);
  if (!use) return null;
  return { symbol: use.symbol, range: new vscode.Range(document.positionAt(use.offset), document.positionAt(use.offset + use.length)) };
}

class TemplateTokens implements vscode.DocumentSemanticTokensProvider {
  provideDocumentSemanticTokens(document: vscode.TextDocument): vscode.SemanticTokens {
    const builder = new vscode.SemanticTokensBuilder(templateLegend);
    for (const call of templateCallSpans(document.getText())) {
      const start = document.positionAt(call.nameAt);
      builder.push(start.line, start.character, call.name.length, 0);
    }
    return builder.build();
  }
}

class TemplateArgHints implements vscode.InlayHintsProvider {
  provideInlayHints(document: vscode.TextDocument, range: vscode.Range): vscode.InlayHint[] {
    const hints: vscode.InlayHint[] = [];
    for (const call of templateCallSpans(document.getText())) {
      for (const arg of call.args) {
        const at = document.positionAt(arg.at);
        if (!range.contains(at)) continue;
        const hint = new vscode.InlayHint(at, `${arg.index}:`, vscode.InlayHintKind.Parameter);
        hint.paddingLeft = false;
        hint.paddingRight = false;
        hints.push(hint);
      }
    }
    return hints;
  }
}

function codeLensPrefs(): CodeLensSettings {
  return parseCodeLensSettings({
    enabled: settings().get("codeLens.enabled"),
    level: settings().get("codeLens.level"),
    edit: settings().get("codeLens.edit"),
    missing: settings().get("codeLens.missing"),
  });
}

class TemplateLens implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changes.event;

  refresh(): void {
    this.changes.fire();
  }

  dispose(): void {
    this.changes.dispose();
  }

  async provideCodeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    if (document.languageId !== "d2t") return [];
    const prefs = codeLensPrefs();
    const text = document.getText();
    const cuts = peelTemplates(text).cuts;
    const id = resourceId(document.uri);
    const sites = (
      await editorSitesAsync({ document: id, version: document.version }, () =>
        withDocument(document, (host) => {
          const linked = linkImports(text, id, undefined, host);
          return { text, foreign: linked.foreign };
        }),
      )
    ).sites;
    const lenses: vscode.CodeLens[] = [];
    for (const site of sites) {
      const inside = cuts.some((cut) => site.start >= cut.start && site.start < cut.end);
      const kind = site.definition < 0 ? "missing" : "edit";
      if (!showCodeLens(kind, inside, prefs)) continue;
      const range = new vscode.Range(document.positionAt(site.start), document.positionAt(site.end));
      if (kind === "missing") {
        lenses.push(new vscode.CodeLens(range, { title: `$(warning) ${site.name}`, command: "" }));
        continue;
      }
      lenses.push(
        new vscode.CodeLens(range, {
          title: `$(edit) ${site.name}`,
          command: "d2t.editTemplate",
          arguments: [site.file ? uriOf(site.file, document.uri) : document.uri, site.definition],
          tooltip: site.expanded.split("\n")[0] || site.name,
        }),
      );
    }
    return lenses;
  }
}

class TemplateHover implements vscode.HoverProvider {
  async provideHover(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Hover | null> {
    const offset = document.offsetAt(position);
    const id = resourceId(document.uri);
    const text = document.getText();
    const site = (
      await editorSitesAsync({ document: id, version: document.version }, () =>
        withDocument(document, (host) => {
          const linked = linkImports(text, id, undefined, host);
          return { text, foreign: linked.foreign };
        }),
      )
    ).sites.find((item) => offset >= item.start && offset < item.end);
    if (!site) return null;
    const md = new vscode.MarkdownString();
    if (site.signature) md.appendMarkdown(`\`${site.signature}\`\n\n`);
    md.appendCodeblock(site.expanded.trim() || "(empty)", "d2");
    return new vscode.Hover(md, new vscode.Range(document.positionAt(site.start), document.positionAt(site.end)));
  }
}

class D2Completion implements vscode.CompletionItemProvider {
  async provideCompletionItems(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.CompletionItem[]> {
    const offset = document.offsetAt(position);
    const id = resourceId(document.uri);
    return withDocument(document, (host) => {
      const linked = linkImports(document.getText(), id, undefined, host);
      return suggest(document.getText(), offset, { filename: id, host, banner: false }, linked.foreign);
    }).then((items) => items.map((item) => {
      const kind =
        item.kind === "id" ? vscode.CompletionItemKind.Variable : item.kind === "template" ? vscode.CompletionItemKind.Function : item.kind === "keyword" ? vscode.CompletionItemKind.Keyword : vscode.CompletionItemKind.EnumMember;
      const completion = new vscode.CompletionItem(item.label, kind);
      completion.detail = item.detail;
      completion.range = new vscode.Range(document.positionAt(item.from), position);
      return completion;
    }));
  }
}

class D2Snippets implements vscode.CompletionItemProvider {
  private pending: Promise<SnippetDef[]> | undefined;
  constructor(private readonly context: vscode.ExtensionContext) {}

  async provideCompletionItems(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.CompletionItem[]> {
    this.pending ??= loadExtensionSnippets(this.context);
    const defs = await this.pending;
    const typed = typedPrefix(document.lineAt(position.line).text.slice(0, position.character));
    const range = new vscode.Range(position.translate(0, -typed.length), position);
    return defs.map((def) => {
      const item = new vscode.CompletionItem(def.prefix, vscode.CompletionItemKind.Snippet);
      item.insertText = new vscode.SnippetString(snippetBody(def));
      item.detail = def.description;
      item.filterText = def.prefix;
      item.range = range;
      return item;
    });
  }
}

async function loadExtensionSnippets(context: vscode.ExtensionContext): Promise<SnippetDef[]> {
  const out: SnippetDef[] = [];
  for (const file of D2_SNIPPET_FILES) {
    const uri = vscode.Uri.joinPath(context.extensionUri, "snippets", file);
    out.push(...snippetsFromJson(decoder.decode(await vscode.workspace.fs.readFile(uri))));
  }
  return out;
}

class D2cssFormatter implements vscode.DocumentFormattingEditProvider {
  provideDocumentFormattingEdits(document: vscode.TextDocument, options: vscode.FormattingOptions): vscode.TextEdit[] {
    const before = document.getText();
    if (utf8ByteLength(before) > MAX_SOURCE_BYTES) return [];
    const newline = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    const formatted = formatD2css(before, { tabSize: options.tabSize, insertSpaces: options.insertSpaces, newline });
    if (formatted == null || formatted === before) return [];
    return [vscode.TextEdit.replace(new vscode.Range(new vscode.Position(0, 0), document.positionAt(before.length)), formatted)];
  }
}

class WebD2Formatter implements vscode.DocumentFormattingEditProvider {
  async provideDocumentFormattingEdits(document: vscode.TextDocument, _options: vscode.FormattingOptions, token: vscode.CancellationToken): Promise<vscode.TextEdit[]> {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage("d2t: Format needs the bundled renderer, and d2t does not load it in Restricted Mode.");
      return [];
    }
    const version = document.version;
    const before = document.getText();
    const normalized = before.replace(/\r\n/g, "\n");
    const formatted = await formatOnWeb(extensionContext, normalized);
    if (token.isCancellationRequested || document.isClosed || document.version !== version) return [];
    if (!formatted.ok) {
      output.error(formatted.error);
      void vscode.window.showErrorMessage(`d2t: ${formatted.error}`);
      return [];
    }
    if (formatted.text === normalized) return [];
    return [vscode.TextEdit.replace(new vscode.Range(new vscode.Position(0, 0), document.positionAt(before.length)), formatted.text)];
  }
}

function showStatus() {
  const mode = parseCompileOn(settings().get("compileOn"));
  const what =
    mode === "off"
      ? "No sibling .d2 is written automatically. Use d2t: Compile File."
      : `Compiles on ${mode === "save" ? "save" : "change"}${settings().get<boolean>("watch", true) ? ", watching .d2t files" : ", open files only"}.`;
  status.text = "d2t";
  status.tooltip = `${WEB_D2_STATUS} ${what}`;
  // PNG and PDF stay on the desktop binary. The status line is the notice.
}

export function deactivate(): Promise<void> {
  return releaseBrowserD2();
}
