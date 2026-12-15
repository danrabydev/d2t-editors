import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as vscode from "vscode";
import { collectSymbols, compile, formatDiagnostic, MAX_SOURCE_BYTES, renameAt } from "../../../src/compiler.ts";
import { styledResult } from "../../../src/styles.ts";
import { suggest } from "../../../src/complete.ts";
import { linkImports } from "../../../src/imports.ts";
import { escapesRoot } from "../../../src/confine.ts";
import type { Host } from "../../../src/host.ts";
import { diagnosticsFromReport, engineFiles, formatWithEngine } from "../../../src/d2-text.ts";
import { formatWithD2Async, lintGeneratedAsync } from "../../../src/lint.ts";
import { editorSites } from "../../../src/site-cache.ts";
import { peelTemplates, templateCallSpans, templateSites, type ForeignTemplate } from "../../../src/templates.ts";
import { parseCodeLensSettings, showCodeLens, type CodeLensSettings } from "./code-lens.ts";
import { d2tForStylesheet, isD2cssFile, isD2tFile, parseCompileOn, shouldCompile, siblingName, type Trigger } from "./policy.ts";
import { PreviewManager } from "./preview.ts";
import { renderPreview } from "./preview-core.ts";
import { createVsCodeHost } from "../../../src/host-vscode.ts";
import { loadSnippets, snippetBody, typedPrefix, type SnippetDef } from "./snippets.ts";
import { D2Locator, INSTALL_ACTION, INSTALL_URL, MIN_TESTED, SET_PATH_ACTION, binaryRequiredNotice, noticeFor, previewCannotRender, type D2Notice, type D2Resolution } from "./d2.ts";
import { loadBundledD2, releaseBundledD2, reopenBundledD2 } from "./d2-wasm.ts";
import { formatD2css } from "./format-d2css.ts";

const templateLegend = new vscode.SemanticTokensLegend(["d2tTemplate"]);
let output: vscode.LogOutputChannel;
let locator: D2Locator;
let extensionContext: vscode.ExtensionContext;
let status: vscode.StatusBarItem;
let missingNoticeShown = false;
let versionMismatchShown = false;

const settings = () => vscode.workspace.getConfiguration("d2t");

export function activate(context: vscode.ExtensionContext) {
  reopenBundledD2();
  output = vscode.window.createOutputChannel("d2t", { log: true });
  const diagnostics = vscode.languages.createDiagnosticCollection("d2t");
  extensionContext = context;
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  status.command = "d2t.checkD2";
  showStatus();
  status.show();
  locator = new D2Locator(
    () => settings().get<string>("d2Path", "d2"),
    () => vscode.workspace.isTrusted,
  );

  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  const inflight = new Map<string, AbortController>();
  const importsOf = new Map<string, string[]>();
  const importedBy = new Map<string, Set<string>>();
  const touchedAt = new Map<string, number>();
  const touch = (uri: vscode.Uri) => touchedAt.set(path.resolve(uri.fsPath), Date.now());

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
    const queue = [path.resolve(file)];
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
  const isOpen = (uri: vscode.Uri) => vscode.workspace.textDocuments.some((doc) => doc.uri.fsPath === uri.fsPath);

  const schedule = (uri: vscode.Uri, trigger: Trigger, text?: string) => {
    if (uri.scheme !== "file" || !isD2tFile(uri.fsPath)) return;
    if (uri.fsPath.split(path.sep).includes("node_modules")) return;
    if (!shouldCompile(trigger, policy(), isOpen(uri))) return;
    const key = uri.fsPath;
    const prev = pending.get(key);
    if (prev) clearTimeout(prev);
    pending.set(
      key,
      setTimeout(() => {
        pending.delete(key);
        inflight.get(key)?.abort();
        const controller = new AbortController();
        const startedAt = Date.now();
        inflight.set(key, controller);
        const open = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === uri.fsPath);
        writeDiagram(uri, diagnostics, controller.signal, text ?? open?.getText())
          .then((imports) => {
            if (!imports) return;
            remember(path.resolve(uri.fsPath), imports);
            // An import that changed while this compile was running was not known to be a dependency yet.
            if (imports.some((dep) => (touchedAt.get(dep) ?? 0) >= startedAt)) schedule(uri, "dependent");
          })
          .catch((err) => {
            vscode.window.showErrorMessage(`d2t: ${(err as Error).message}`);
          })
          .finally(() => {
            if (inflight.get(key) === controller) inflight.delete(key);
          });
      }, 200),
    );
  };

  const watcher = vscode.workspace.createFileSystemWatcher("**/*.d2t");
  const cssWatcher = vscode.workspace.createFileSystemWatcher("**/*.d2css");
  context.subscriptions.push(watcher, cssWatcher, diagnostics, status, output);
  context.subscriptions.push(
    watcher.onDidCreate((uri) => {
      touch(uri);
      schedule(uri, "disk");
      for (const importer of dependentsOf(uri.fsPath)) schedule(vscode.Uri.file(importer), "dependent");
    }),
    watcher.onDidChange((uri) => {
      touch(uri);
      schedule(uri, "disk");
      for (const importer of dependentsOf(uri.fsPath)) schedule(vscode.Uri.file(importer), "dependent");
    }),
  );
  context.subscriptions.push(
    watcher.onDidDelete((uri) => {
      touch(uri);
      diagnostics.delete(uri);
      for (const importer of dependentsOf(uri.fsPath)) schedule(vscode.Uri.file(importer), "dependent");
    }),
  );
  // index.d2css restyles index.d2t. Writing the .d2 does not touch the .d2css, so this cannot loop.
  const recompileStylesheet = (uri: vscode.Uri, trigger: Trigger) => {
    if (uri.scheme !== "file") return;
    const follow: Trigger = trigger === "type" ? "type" : "dependent";
    const seen = new Set<string>();
    const d2t = d2tForStylesheet(uri.fsPath);
    if (d2t && fs.existsSync(d2t)) {
      const resolved = path.resolve(d2t);
      seen.add(resolved);
      schedule(vscode.Uri.file(resolved), trigger);
    }
    for (const importer of dependentsOf(uri.fsPath)) {
      if (seen.has(importer)) continue;
      seen.add(importer);
      schedule(vscode.Uri.file(importer), follow);
    }
  };
  context.subscriptions.push(
    cssWatcher.onDidCreate((uri) => recompileStylesheet(uri, "disk")),
    cssWatcher.onDidChange((uri) => recompileStylesheet(uri, "disk")),
    cssWatcher.onDidDelete((uri) => recompileStylesheet(uri, "disk")),
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.contentChanges.length === 0) return;
      if (isD2cssFile(event.document.uri.fsPath)) {
        recompileStylesheet(event.document.uri, "type");
        return;
      }
      if (event.document.languageId !== "d2t") return;
      touch(event.document.uri);
      schedule(event.document.uri, "type", event.document.getText());
      for (const importer of dependentsOf(event.document.uri.fsPath)) schedule(vscode.Uri.file(importer), "type");
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (isD2cssFile(document.uri.fsPath)) {
        recompileStylesheet(document.uri, "save");
        return;
      }
      if (document.languageId !== "d2t") return;
      touch(document.uri);
      schedule(document.uri, "save", document.getText());
      for (const importer of dependentsOf(document.uri.fsPath)) schedule(vscode.Uri.file(importer), "save");
    }),
  );

  const compileAll = (trigger: Trigger) =>
    vscode.workspace.findFiles("**/*.d2t", "**/{node_modules,.git}/**").then((files) => {
      for (const file of files) schedule(file, trigger);
      return files.length;
    });
  void compileAll("startup");

  const preview = new PreviewManager({
    output,
    locator,
    diagnostics,
    hostFor: (file, text) => extensionHost({ path: file, text }),
    renderDiagram: (d2, cwd, signal, target) => renderPreview(extensionHost(), d2, cwd, signal, target),
    toDiagnostic,
    unavailable: reportPreviewUnavailable,
    binaryRequired: (message) => showNotice(binaryRequiredNotice(message)),
    compileIsOff: () => parseCompileOn(settings().get("compileOn")) === "off",
  });
  context.subscriptions.push(preview);

  const d2tSelector = [{ language: "d2t" }];
  const templateLenses = new TemplateLens();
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
    vscode.commands.registerCommand("d2t.checkD2", checkD2),
    vscode.commands.registerCommand("d2t.showOutput", () => output.show(true)),
    vscode.commands.registerCommand("d2t.openPreview", () => preview.open(vscode.window.activeTextEditor?.document)),
    vscode.commands.registerCommand("d2t.refreshPreview", (arg?: unknown) => preview.refreshNow(arg)),
    vscode.commands.registerCommand("d2t.saveSvg", (arg?: unknown) => preview.saveSvg(arg)),
    vscode.commands.registerCommand("d2t.previewZoomIn", (arg?: unknown) => preview.zoom("in", arg)),
    vscode.commands.registerCommand("d2t.previewZoomOut", (arg?: unknown) => preview.zoom("out", arg)),
    vscode.commands.registerCommand("d2t.previewZoomActual", (arg?: unknown) => preview.zoom("actual", arg)),
    vscode.commands.registerCommand("d2t.previewZoomFit", (arg?: unknown) => preview.zoom("fit", arg)),
    vscode.commands.registerCommand("d2t._previewKey", (action: "in" | "out" | "actual" | "fit") => preview.zoom(action, undefined, "keybinding")),
    vscode.commands.registerCommand("d2t._previewState", (file: string) => preview.snapshot(file)),
    vscode.commands.registerCommand("d2t._previewBoard", (file: string, target: string) => preview.showBoard(file, target)),
    vscode.commands.registerCommand("d2t._previewBack", (file: string) => preview.showBack(file)),
    vscode.commands.registerCommand("d2t._previewSaveTo", (file: string, target: string) => preview.saveSvg(file, vscode.Uri.file(target))),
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

  // Providers whose presence depends on a setting. Each is registered or disposed live.
  const optional = new Map<string, vscode.Disposable>();
  const syncOptional = () => {
    const forD2 = settings().get<boolean>("enableForD2Files", false);
    const format = settings().get<boolean>("format.enable", true);
    const d2Selector = [{ language: "d2" }];
    const wanted: Record<string, () => vscode.Disposable> = {};
    if (format) wanted.formatD2t = () => vscode.languages.registerDocumentFormattingEditProvider(d2tSelector, new D2Formatter());
    if (settings().get<boolean>("snippetsForD2Files", true)) wanted.snippetsD2 = () => vscode.languages.registerCompletionItemProvider(d2Selector, new D2Snippets(extensionContext.extensionPath));
    if (forD2) {
      wanted.renameD2 = () => vscode.languages.registerRenameProvider(d2Selector, new SymbolRenamer());
      wanted.highlightD2 = () => vscode.languages.registerDocumentHighlightProvider(d2Selector, new SymbolHighlighter());
      wanted.completeD2 = () => vscode.languages.registerCompletionItemProvider(d2Selector, new D2Completion(), ".", ":", "[", " ");
      wanted.tokensD2 = () => vscode.languages.registerDocumentSemanticTokensProvider(d2Selector, new TemplateTokens(), templateLegend);
      wanted.hintsD2 = () => vscode.languages.registerInlayHintsProvider(d2Selector, new TemplateArgHints());
      if (format) wanted.formatD2 = () => vscode.languages.registerDocumentFormattingEditProvider(d2Selector, new D2Formatter());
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
    { dispose: () => optional.forEach((d) => d.dispose()) },
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("d2t.enableForD2Files") || event.affectsConfiguration("d2t.format.enable") || event.affectsConfiguration("d2t.snippetsForD2Files")) syncOptional();
      if (event.affectsConfiguration("d2t.d2Path")) {
        locator.invalidate();
        missingNoticeShown = false;
        showStatus();
        recompileAll();
      }
      if (event.affectsConfiguration("d2t.validate")) {
        showStatus();
        recompileAll();
      }
      if (event.affectsConfiguration("d2t.compileOn") || event.affectsConfiguration("d2t.watch")) {
        showStatus();
        recompileAll();
      }
      if (event.affectsConfiguration("d2t.banner") || event.affectsConfiguration("d2t.sharedRoots")) recompileAll();
      if (event.affectsConfiguration("d2t.codeLens")) templateLenses.refresh();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      locator.invalidate();
      showStatus();
      recompileAll();
    }),
  );
}

/** Policy is folded into `defaultValue`. User and machine values are `globalValue`. */
function inspectSharedRoots() {
  return vscode.workspace.getConfiguration("d2t").inspect<string[]>("sharedRoots");
}

function resourceId(uri: vscode.Uri): string {
  return uri.scheme === "file" ? uri.fsPath : uri.toString();
}

function extensionHost(overlay?: { path: string; text: string }): Host {
  return createVsCodeHost({
    folders: () =>
      (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
        uri: folder.uri.scheme === "file" ? pathToFileURL(folder.uri.fsPath).href : folder.uri.toString(),
      })),
    trusted: () => vscode.workspace.isTrusted,
    inspectSharedRoots,
    canRead: () => true,
    web: vscode.env.uiKind === vscode.UIKind.Web,
    loadWasm: loadBundledD2,
    fileAccess: () => vscode.env.uiKind !== vscode.UIKind.Web,
    openText: (resource) => {
      if (overlay && !resource.includes("://") && path.resolve(resource) === path.resolve(overlay.path)) return overlay.text;
      if (overlay && resource === overlay.path) return overlay.text;
      const doc = vscode.workspace.textDocuments.find((item) => {
        if (!resource.includes("://") && item.uri.scheme === "file") return path.resolve(item.uri.fsPath) === path.resolve(resource);
        return item.uri.toString() === resource;
      });
      return doc?.getText();
    },
    log: (level, message) => {
      if (level === "error") output.error(message);
      else if (level === "warn") {
        output.warn(message);
        if (message.startsWith("Installed d2 is ")) showVersionMismatch(message);
      } else output.info(message);
    },
    resolveBinary: async () => {
      const found = await locator.get();
      if (!found.ok) return { bin: null, detail: found.detail, fallback: found.reason === "missing" };
      return { bin: found.bin, version: found.version };
    },
  });
}

function foreignOf(document: vscode.TextDocument): ForeignTemplate[] {
  const id = resourceId(document.uri);
  return linkImports(document.getText(), id, undefined, extensionHost({ path: id, text: document.getText() })).foreign;
}

async function writeDiagram(
  uri: vscode.Uri,
  diagnostics: vscode.DiagnosticCollection,
  signal: AbortSignal,
  buffer?: string,
): Promise<string[] | undefined> {
  if (uri.scheme === "file") {
    let info: fs.Stats;
    try {
      info = fs.lstatSync(uri.fsPath);
    } catch {
      diagnostics.set(uri, [note(uri, "This host cannot read files")]);
      return [];
    }
    if (info.isSymbolicLink()) {
      diagnostics.set(uri, [note(uri, "d2t skips symbolic links")]);
      return [];
    }
  }
  const source = buffer ?? (uri.scheme === "file" ? fs.readFileSync(uri.fsPath, "utf8") : undefined);
  if (source === undefined) {
    diagnostics.set(uri, [note(uri, "This host cannot read files")]);
    return [];
  }
  if (source.length > MAX_SOURCE_BYTES) {
    diagnostics.set(uri, [note(uri, `Source exceeds ${MAX_SOURCE_BYTES} bytes`)]);
    return [];
  }
  const id = resourceId(uri);
  const host = extensionHost({ path: id, text: source });
  const result = styledResult(compile(source, { banner: settings().get<boolean>("banner", true), filename: id, host }), {
    filename: id,
    source,
    host,
  });
  const dest = uri.scheme === "file" ? siblingInsideWorkspace(uri.fsPath) : null;
  const diags = result.diagnostics.map((d) => toDiagnostic(d));
  if (!dest) {
    diagnostics.set(uri, [...diags, note(uri, "d2t only writes a sibling .d2 inside the open workspace")]);
    return result.dependencies;
  }
  const name = path.basename(uri.fsPath);
  if (result.templateOnly && result.ok) {
    diagnostics.set(uri, diags);
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
    output.info(`${name}: templates only`);
    return result.dependencies;
  }
  let blocked = !result.ok;
  let bundledAfterWrite: (() => Promise<void>) | undefined;
  if (result.ok && settings().get<boolean>("validate", true)) {
    const found = await locator.get();
    showStatus(found);
    if (found.ok) {
      const items = await lintGeneratedAsync(result.d2, found.bin, dest, signal);
      for (const item of items) {
        diags.push(toDiagnostic(item));
        if (item.severity === "error") blocked = true;
      }
    } else if (found.reason !== "untrusted") {
      // The sibling is written first. Validating with the bundled renderer can
      // be slow, and a missing import in its file map must not drop the .d2.
      noteBundledRenderer();
      bundledAfterWrite = async () => {
        try {
          const engine = await loadBundledD2();
          if (!engine.validate || signal.aborted) return;
          const files = engineFiles({ read: host.read, path: host.path, roots: host.roots, canRead: host.canRead, log: host.log }, result.d2, path.dirname(dest));
          const report = await engine.validate({ fs: files.fs, inputPath: files.inputPath });
          if (signal.aborted) return;
          const extra = diagnosticsFromReport(report).map((item) => toDiagnostic(item));
          if (extra.length) diagnostics.set(uri, [...diags, ...extra]);
        } catch (err) {
          output.warn(err instanceof Error ? err.message : String(err));
        }
      };
    } else {
      reportUnavailable(found, false);
    }
  }
  if (signal.aborted) return result.dependencies;
  diagnostics.set(uri, diags);
  if (blocked) {
    output.info(`${name}: kept the last .d2`);
    return result.dependencies;
  }
  const next = result.d2.endsWith("\n") ? result.d2 : `${result.d2}\n`;
  const prev = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : "";
  if (prev !== next) {
    fs.writeFileSync(dest, next);
    output.info(`${name}: wrote ${path.basename(dest)}`);
  }
  if (bundledAfterWrite) await bundledAfterWrite();
  return result.dependencies;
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
  const diag = new vscode.Diagnostic(
    new vscode.Range(start, end),
    formatDiagnostic(d as Parameters<typeof formatDiagnostic>[0]),
    d.severity === "error" ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning,
  );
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
  return new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), message, vscode.DiagnosticSeverity.Warning);
}

function siblingInsideWorkspace(file: string): string | null {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
  if (!folder || folder.uri.scheme !== "file") return null;
  let root: string;
  let dir: string;
  try {
    root = fs.realpathSync(folder.uri.fsPath);
    dir = fs.realpathSync(path.dirname(file));
  } catch {
    return null;
  }
  const rel = path.relative(root, dir);
  if (escapesRoot(rel)) return null;
  return path.join(dir, siblingName(file));
}

function refuseTemplateRename(document: vscode.TextDocument, position: vscode.Position) {
  const offset = document.offsetAt(position);
  const site = templateSites(document.getText(), foreignOf(document)).find((item) => offset >= item.start && offset < item.end);
  if (!site) return;
  const where = site.file ? ` It is defined in ${path.basename(site.file)}, which this file imports.` : "";
  throw new Error(`Renaming templates is not supported.${where}`);
}

class SymbolRenamer implements vscode.RenameProvider {
  prepareRename(document: vscode.TextDocument, position: vscode.Position): vscode.Range {
    refuseTemplateRename(document, position);
    const hit = symbolAt(document, position);
    if (!hit) throw new Error("No symbol at that position.");
    return hit.range;
  }

  provideRenameEdits(document: vscode.TextDocument, position: vscode.Position, newName: string): vscode.WorkspaceEdit {
    refuseTemplateRename(document, position);
    const source = document.getText();
    const hit = symbolAt(document, position);
    if (!hit) throw new Error("No symbol at that position.");
    const renamed = renameAt(source, document.offsetAt(position), newName);
    if (!renamed.ok) throw new Error(renamed.message);
    const edit = new vscode.WorkspaceEdit();
    const uses = collectSymbols(source).filter((use) => use.symbol === hit.symbol);
    for (const use of uses) {
      edit.replace(
        document.uri,
        new vscode.Range(document.positionAt(use.offset), document.positionAt(use.offset + use.length)),
        newName,
      );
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
      .map(
        (use) =>
          new vscode.DocumentHighlight(
            new vscode.Range(document.positionAt(use.offset), document.positionAt(use.offset + use.length)),
            use.role === "declare" ? vscode.DocumentHighlightKind.Write : vscode.DocumentHighlightKind.Read,
          ),
      );
  }
}

function symbolAt(document: vscode.TextDocument, position: vscode.Position) {
  const offset = document.offsetAt(position);
  const use = collectSymbols(document.getText()).find((item) => offset >= item.offset && offset < item.offset + item.length);
  if (!use) return null;
  return {
    symbol: use.symbol,
    range: new vscode.Range(document.positionAt(use.offset), document.positionAt(use.offset + use.length)),
  };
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

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (document.languageId !== "d2t") return [];
    const prefs = codeLensPrefs();
    const text = document.getText();
    const cuts = peelTemplates(text).cuts;
    const lenses: vscode.CodeLens[] = [];
    const id = resourceId(document.uri);
    const sites = editorSites({ document: id, version: document.version }, () => {
      const linked = linkImports(text, id, undefined, extensionHost({ path: id, text }));
      return { text, foreign: linked.foreign };
    }).sites;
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
          arguments: [site.file ? vscode.Uri.file(site.file) : document.uri, site.definition],
          tooltip: site.expanded.split("\n")[0] || site.name,
        }),
      );
    }
    return lenses;
  }
}

class TemplateHover implements vscode.HoverProvider {
  provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | null {
    const offset = document.offsetAt(position);
    const id = resourceId(document.uri);
    const text = document.getText();
    const site = editorSites({ document: id, version: document.version }, () => {
      const linked = linkImports(text, id, undefined, extensionHost({ path: id, text }));
      return { text, foreign: linked.foreign };
    }).sites.find((item) => offset >= item.start && offset < item.end);
    if (!site) return null;
    const body = site.expanded.trim() || "(empty)";
    const md = new vscode.MarkdownString();
    if (site.signature) md.appendMarkdown(`\`${site.signature}\`\n\n`);
    md.appendCodeblock(body, "d2");
    return new vscode.Hover(md, new vscode.Range(document.positionAt(site.start), document.positionAt(site.end)));
  }
}

class D2Completion implements vscode.CompletionItemProvider {
  provideCompletionItems(document: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] {
    const offset = document.offsetAt(position);
    const id = resourceId(document.uri);
    const host = extensionHost({ path: id, text: document.getText() });
    const linked = linkImports(document.getText(), id, undefined, host);
    return suggest(document.getText(), offset, { filename: id, host }, linked.foreign).map((item) => {
      const kind =
        item.kind === "id"
          ? vscode.CompletionItemKind.Variable
          : item.kind === "template"
            ? vscode.CompletionItemKind.Function
            : item.kind === "keyword"
              ? vscode.CompletionItemKind.Keyword
              : vscode.CompletionItemKind.EnumMember;
      const completion = new vscode.CompletionItem(item.label, kind);
      completion.detail = item.detail;
      const start = document.positionAt(item.from);
      completion.range = new vscode.Range(start, position);
      return completion;
    });
  }
}

class D2Snippets implements vscode.CompletionItemProvider {
  private items: { def: SnippetDef; item: vscode.CompletionItem }[] | undefined;
  constructor(private readonly extensionPath: string) {}

  provideCompletionItems(document: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] {
    this.items ??= loadSnippets(path.join(this.extensionPath, "snippets")).map((def) => {
      const item = new vscode.CompletionItem(def.prefix, vscode.CompletionItemKind.Snippet);
      item.insertText = new vscode.SnippetString(snippetBody(def));
      item.detail = def.description;
      item.filterText = def.prefix;
      return { def, item };
    });
    const typed = typedPrefix(document.lineAt(position.line).text.slice(0, position.character));
    const range = new vscode.Range(position.translate(0, -typed.length), position);
    for (const { item } of this.items) item.range = range;
    return this.items.map(({ item }) => item);
  }
}

class D2cssFormatter implements vscode.DocumentFormattingEditProvider {
  provideDocumentFormattingEdits(document: vscode.TextDocument, options: vscode.FormattingOptions): vscode.TextEdit[] {
    const before = document.getText();
    if (Buffer.byteLength(before) > MAX_SOURCE_BYTES) return [];
    const newline = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    const formatted = formatD2css(before, { tabSize: options.tabSize, insertSpaces: options.insertSpaces, newline });
    if (formatted == null || formatted === before) return [];
    const end = document.positionAt(before.length);
    return [vscode.TextEdit.replace(new vscode.Range(new vscode.Position(0, 0), end), formatted)];
  }
}

class D2Formatter implements vscode.DocumentFormattingEditProvider {
  async provideDocumentFormattingEdits(document: vscode.TextDocument, _options: vscode.FormattingOptions, token: vscode.CancellationToken): Promise<vscode.TextEdit[]> {
    const name = path.basename(document.fileName);
    const found = await locator.get();
    showStatus(found);
    const controller = new AbortController();
    token.onCancellationRequested(() => controller.abort());
    const version = document.version;
    const before = document.getText();
    const normalized = before.replace(/\r\n/g, "\n");
    if (!found.ok) {
      if (found.reason === "untrusted") {
        reportUnavailable(found, true);
        return [];
      }
      noteBundledRenderer();
      const bundled = await loadBundledD2().catch(() => undefined);
      if (!bundled) return [];
      const formatted = await formatWithEngine(bundled, normalized);
      if (token.isCancellationRequested || document.isClosed || document.version !== version) return [];
      if (!formatted.ok) {
        output.error(`${name}: ${formatted.error}`);
        return [];
      }
      if (formatted.text === normalized) return [];
      output.info(`${name}: formatted with the bundled renderer`);
      const end = document.positionAt(before.length);
      return [vscode.TextEdit.replace(new vscode.Range(new vscode.Position(0, 0), end), formatted.text)];
    }
    const formatted = await formatWithD2Async(normalized, found.bin, controller.signal);
    if (token.isCancellationRequested || document.isClosed || document.version !== version) return [];
    if (!formatted.ok) {
      output.error(`${name}: ${formatted.error}`);
      vscode.window.showErrorMessage(`d2t: ${formatted.error}`);
      return [];
    }
    if (formatted.text === normalized) return [];
    output.info(`${name}: formatted`);
    const end = document.positionAt(before.length);
    return [vscode.TextEdit.replace(new vscode.Range(new vscode.Position(0, 0), end), formatted.text)];
  }
}

function showStatus(found?: D2Resolution) {
  const wantsD2 = settings().get<boolean>("validate", true);
  if (!vscode.workspace.isTrusted) {
    status.text = "d2t";
    status.tooltip = "Restricted Mode: d2t compiles .d2t files but never runs d2, so validate and .d2t format are off. .d2css format stays available.";
    return;
  }
  if (wantsD2 && found && !found.ok) {
    status.text = "$(warning) d2t";
    status.tooltip = `${found.detail}. Compile still works. Click to check the d2 installation.`;
    return;
  }
  const mode = parseCompileOn(settings().get("compileOn"));
  const what =
    mode === "off"
      ? "No sibling .d2 is written automatically. Use d2t: Open Preview to the Side, or d2t: Compile File."
      : `Compiles on ${mode === "save" ? "save" : "change"}${settings().get<boolean>("watch", true) ? ", watching .d2t files" : ", open files only"}.`;
  status.text = "d2t";
  status.tooltip = found?.ok ? `d2 ${found.version} (${found.source}). ${what}` : `${what} Click to check the d2 installation.`;
}

let bundledNoteShown = false;

/** One non-blocking note per session. Restricted Mode never reaches this. */
function noteBundledRenderer() {
  if (bundledNoteShown) return;
  bundledNoteShown = true;
  output.info("d2 was not found. Using the bundled renderer.");
  void vscode.window.showInformationMessage("d2t: d2 was not found. Using the bundled renderer.");
}

function offerInstall(message: string, force: boolean) {
  if (!force) {
    if (missingNoticeShown || extensionContext.globalState.get<boolean>("d2t.hideMissingD2")) return;
    missingNoticeShown = true;
  }
  const install = "Install d2";
  const setPath = "Set d2 path";
  const never = "Don't show again";
  const buttons = force ? [install, setPath] : [install, setPath, never];
  void vscode.window.showInformationMessage(message, ...buttons).then((choice) => {
    if (choice === install) void vscode.env.openExternal(vscode.Uri.parse(INSTALL_URL));
    else if (choice === setPath) void vscode.commands.executeCommand("workbench.action.openSettings", "d2t.d2Path");
    else if (choice === never) void extensionContext.globalState.update("d2t.hideMissingD2", true);
  });
}

function showVersionMismatch(message: string) {
  if (versionMismatchShown) return;
  versionMismatchShown = true;
  void vscode.window.showWarningMessage(`d2t: ${message}`);
}

function reportPreviewUnavailable(found: Extract<D2Resolution, { ok: false }>) {
  output.warn(`d2: ${found.detail}`);
  const text = previewCannotRender(found);
  if (found.reason === "missing") {
    offerInstall(text, false);
    return;
  }
  if (found.reason === "untrusted") {
    void vscode.window.showWarningMessage(text);
    return;
  }
  showNotice({ level: "warning", message: text, actions: [INSTALL_ACTION, SET_PATH_ACTION] });
}

/** `explicit` is true when the user asked for something that needs d2, such as Format Document. */
function reportUnavailable(found: Extract<D2Resolution, { ok: false }>, explicit: boolean) {
  output.warn(`d2: ${found.detail}`);
  if (found.reason === "untrusted") {
    if (explicit) void vscode.window.showWarningMessage("d2t: Format needs d2, and d2t never runs d2 in Restricted Mode. Trust this workspace to enable it.");
    return;
  }
  if (found.reason === "missing") {
    offerInstall(
      explicit
        ? "d2t: Format needs the d2 command. d2 was not found. Compiling .d2t works without it."
        : "d2t: d2 was not found, so generated files are not validated. Compiling .d2t works without it.",
      explicit,
    );
    return;
  }
  if (explicit) showNotice(noticeFor(found));
}

async function checkD2() {
  locator.invalidate();
  const found = await locator.get();
  showStatus(found);
  if (found.ok) {
    const older = found.older ? ` This is older than ${MIN_TESTED}, the version d2t is tested with.` : "";
    void vscode.window.showInformationMessage(`d2t: using d2 ${found.version} from ${found.source}: ${found.bin}.${older}`);
    output.info(`d2 ${found.version} (${found.source}): ${found.bin}`);
    return { ok: true, version: found.version, source: found.source, bin: found.bin };
  }
  output.warn(`d2: ${found.detail}`);
  const notice = noticeFor(found);
  showNotice(notice);
  return { ok: false, reason: found.reason, message: notice.message, actions: notice.actions, installUrl: INSTALL_URL };
}

function showNotice(notice: D2Notice) {
  const show = notice.level === "info" ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
  void show(notice.message, ...notice.actions).then((choice) => {
    if (choice === INSTALL_ACTION) void vscode.env.openExternal(vscode.Uri.parse(INSTALL_URL));
    else if (choice === SET_PATH_ACTION) void vscode.commands.executeCommand("workbench.action.openSettings", "d2t.d2Path");
  });
}

export function deactivate(): Promise<void> {
  return releaseBundledD2();
}
