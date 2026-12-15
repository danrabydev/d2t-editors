import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { acceptRender, chooseBoard, emptyBoardNav, goBack, navAfterTreeFailure, settleBoard, type BoardNavState } from "./board-nav.ts";
import { boardView, parseBoardTree } from "../../../src/board-tree.ts";
import { compile, MAX_SOURCE_BYTES } from "../../../src/compiler.ts";
import { siblingD2css } from "../../../src/style-rules.ts";
import type { Host } from "../../../src/host.ts";
import { styledResult } from "../../../src/styles.ts";
import { previewCannotRender, type D2Locator, type D2Resolution } from "./d2.ts";
import {
  applyColorScheme,
  coalesceRender,
  collectD2Deps,
  defaultSvgPath,
  isDarkThemeKind,
  parsePageMessage,
  previewHtml,
  type RenderSlot,
  type PreviewBoardNode,
  type PreviewMessage,
  type PreviewZoomAction,
  REFRESH_DEBOUNCE_MS,
  type RenderResult,
  svgBoardHotspots,
  svgSize,
  type ViewState,
} from "./preview-core.ts";

export interface PreviewHost {
  output: vscode.LogOutputChannel;
  locator: D2Locator;
  diagnostics: vscode.DiagnosticCollection;
  /** Host for this file, including unsaved editor text for `file`. */
  hostFor(file: string, text: string): Host;
  /** Render SVG through the host's renderer chain. */
  renderDiagram(d2: string, cwd: string, signal?: AbortSignal, target?: string): Promise<RenderResult>;
  toDiagnostic(d: {
    line: number;
    column: number;
    length: number;
    message: string;
    severity: string;
    related?: { message: string; file?: string; line: number; column: number; length: number }[];
  }): vscode.Diagnostic;
  /** Called once, when the preview is opened and d2 cannot be used. */
  unavailable(found: Extract<D2Resolution, { ok: false }>): void;
  /** PNG, PDF, or another render the bundled SVG renderer cannot do. */
  binaryRequired(message: string): void;
  /** True when auto-compile is off, so the preview owns the Problems entries for its file. */
  compileIsOff(): boolean;
}

export interface PreviewSnapshot {
  open: boolean;
  renders: number;
  deps: string[];
  message?: PreviewMessage;
  /** The last successful render, exactly as d2 wrote it. This is what Save SVG writes. */
  svg?: string;
  /** What the page was last sent: the same drawing with d2's dark rules forced on or off to match VS Code. */
  shown?: string;
  /** The zoom and pan the page last reported. */
  view?: ViewState;
  /** The page has loaded and said ready, so messages to it are being received. */
  ready: boolean;
  /** How many times the page has loaded: it loads again when the panel is hidden and shown. */
  loads: number;
  canSave: boolean;
  /** The board currently shown. Empty is the root. */
  board: string;
  /** True when Back can return to an earlier board. */
  canBack: boolean;
}

export type SaveOutcome = "saved" | "cancelled" | "nothing-to-save";

/** The VS Code color theme kind. Kept from the change event, because `activeColorTheme` can lag behind it on older VS Code. */
let themeKind: number | undefined;
const currentThemeKind = () => themeKind ?? vscode.window.activeColorTheme.kind;

const keyOf = (file: string) => {
  const full = path.resolve(file);
  return process.platform === "win32" || process.platform === "darwin" ? full.toLowerCase() : full;
};

class Panel {
  readonly panel: vscode.WebviewPanel;
  deps = new Set<string>();
  renders = 0;
  last?: PreviewMessage;
  lastSvg?: PreviewMessage;
  rendered?: string;
  boards?: PreviewBoardNode | null;
  view?: ViewState;
  ready = false;
  loads = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private disposed = false;
  private readonly slot: RenderSlot = { queued: false };
  private readonly listeners: vscode.Disposable[] = [];
  private nav: BoardNavState = emptyBoardNav();
  private renderToken = 0;
  private readonly host: PreviewHost;
  readonly file: string;
  private readonly onClose: () => void;

  constructor(host: PreviewHost, file: string, onClose: () => void) {
    this.host = host;
    this.file = file;
    this.onClose = onClose;
    this.panel = vscode.window.createWebviewPanel(
      "d2tPreview",
      `Preview: ${path.basename(file)}`,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: false },
    );
    this.listeners.push(
      this.panel.webview.onDidReceiveMessage((data: unknown) => this.onPageMessage(data)),
      this.panel.onDidDispose(() => this.dispose()),
    );
    this.panel.webview.html = previewHtml(randomBytes(16).toString("base64url"));
  }

  private onPageMessage(data: unknown) {
    const message = parsePageMessage(data);
    if (!message) return;
    if (message.type === "ready") {
      this.ready = true;
      this.loads++;
      const before = this.last;
      if (this.rendered) this.postSvg(true);
      if (before && before.type !== "svg") {
        this.last = before;
        void this.panel.webview.postMessage(before);
      }
    } else if (message.type === "view") {
      this.view = message.view;
    } else if (message.type === "refresh") {
      this.host.locator.invalidate();
      void this.refresh();
    } else if (message.type === "save") {
      void this.saveSvg();
    } else if (message.type === "board") {
      this.showBoard(message.target);
    } else if (message.type === "back") {
      this.showBack();
    }
  }

  /** Show a board from the tree or a hotspot. An unknown path falls back to the root. */
  showBoard(requested: string) {
    if (this.disposed) return;
    const next = chooseBoard(this.nav, this.boards, requested);
    if (next.target === this.nav.target && next.history.length === this.nav.history.length) return;
    this.nav = next;
    void this.refresh();
  }

  showBack() {
    if (this.disposed) return;
    const next = goBack(this.nav, this.boards);
    if (next.target === this.nav.target && next.history.length === this.nav.history.length) return;
    this.nav = next;
    void this.refresh();
  }

  private post(message: PreviewMessage) {
    this.last = message;
    if (message.type === "svg") this.lastSvg = message;
    else if (message.type === "note") {
      this.lastSvg = undefined;
      this.rendered = undefined;
    }
    if (!this.disposed) void this.panel.webview.postMessage(message);
  }

  /** Sends the last successful render, with d2's dark rules matched to the VS Code color theme. */
  postSvg(withView = false) {
    if (!this.rendered) return;
    const size = svgSize(this.rendered);
    const shown = applyColorScheme(this.rendered, isDarkThemeKind(currentThemeKind()));
    const message: PreviewMessage = {
      type: "svg",
      base64: Buffer.from(shown, "utf8").toString("base64"),
      width: size?.width,
      height: size?.height,
      view: withView ? this.view : undefined,
      boards: this.boards,
      links: svgBoardHotspots(this.rendered),
      board: this.nav.target,
      canBack: this.nav.history.length > 0,
    };
    this.post(message);
  }

  private busy(on: boolean) {
    if (!this.disposed) void this.panel.webview.postMessage({ type: "busy", on });
  }

  zoom(action: PreviewZoomAction, source: "command" | "keybinding" = "command") {
    if (!this.disposed) void this.panel.webview.postMessage({ type: "zoom", action, source });
  }

  /** Writes the exact SVG d2 produced. The page only asks; this is the only code that writes the file. */
  async saveSvg(target?: vscode.Uri): Promise<SaveOutcome> {
    const svg = this.rendered;
    if (!svg) {
      void vscode.window.showInformationMessage("d2t: there is no rendered diagram to save yet.");
      return "nothing-to-save";
    }
    const chosen =
      target ??
      (await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(defaultSvgPath(this.file)),
        filters: { SVG: ["svg"] },
        saveLabel: "Save SVG",
        title: "d2t: Save Preview as SVG",
      }));
    if (!chosen) return "cancelled";
    try {
      await vscode.workspace.fs.writeFile(chosen, Buffer.from(svg, "utf8"));
    } catch (err) {
      void vscode.window.showErrorMessage(`d2t: could not save the SVG: ${(err as Error).message}`);
      return "cancelled";
    }
    this.host.output.info(`Saved SVG ${chosen.fsPath}`);
    vscode.window.setStatusBarMessage(`d2t: saved ${path.basename(chosen.fsPath)}`, 4000);
    return "saved";
  }

  schedule(delay = REFRESH_DEBOUNCE_MS) {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, delay);
  }

  async refresh(): Promise<void> {
    if (this.disposed) return;
    await coalesceRender(this.slot, () => this.renderOnce());
  }

  private async renderOnce(): Promise<void> {
    if (this.disposed) return;
    const controller = new AbortController();
    this.controller = controller;
    const uri = vscode.Uri.file(this.file);
    this.busy(true);
    try {
      await this.render(uri, controller.signal);
    } catch (err) {
      if (!controller.signal.aborted && !this.disposed) this.post({ type: "error", text: `d2t: ${(err as Error).message}` });
    } finally {
      if (this.controller === controller) this.busy(false);
    }
  }

  private sourceText(): string {
    const open = vscode.workspace.textDocuments.find((doc) => keyOf(doc.uri.fsPath) === keyOf(this.file));
    return open ? open.getText() : fs.readFileSync(this.file, "utf8");
  }

  private async render(uri: vscode.Uri, signal: AbortSignal) {
    const token = ++this.renderToken;
    if (fs.lstatSync(this.file).isSymbolicLink()) {
      this.post({ type: "error", text: "d2t skips symbolic links" });
      return;
    }
    const source = this.sourceText();
    if (source.length > MAX_SOURCE_BYTES) {
      this.post({ type: "error", text: `Source exceeds ${MAX_SOURCE_BYTES} bytes` });
      return;
    }
    const diagram = this.host.hostFor(this.file, source);
    const result = styledResult(compile(source, { banner: false, filename: this.file, host: diagram }), {
      filename: this.file,
      source,
      host: diagram,
    });
    this.deps = new Set(result.dependencies.map(keyOf));
    this.deps.add(keyOf(siblingD2css(this.file)));
    for (const file of result.imports) this.deps.add(keyOf(siblingD2css(file)));
    const diagnostics = result.diagnostics.map((d) => this.host.toDiagnostic(d));
    const publish = (extra: vscode.Diagnostic[] = []) => this.host.diagnostics.set(uri, [...diagnostics, ...extra]);
    if (!result.ok) {
      publish();
      const first = result.diagnostics.find((d) => d.severity === "error") ?? result.diagnostics[0];
      this.post({ type: "error", text: first ? `d2t: line ${first.line}: ${first.message}` : "d2t: the file has errors" });
      return;
    }
    if (result.templateOnly) {
      publish();
      this.boards = null;
      this.post({ type: "boards", boards: null });
      this.post({ type: "note", text: "This file only defines templates. It has no diagram of its own to preview." });
      return;
    }
    this.publishBoards(result.d2);
    const target = this.nav.target;
    if (!vscode.workspace.isTrusted) {
      this.post({ type: "error", text: "d2t: the preview cannot render. d2t never runs d2 in Restricted Mode. Trust this workspace to preview." });
      return;
    }
    const found = await this.host.locator.get();
    if (signal.aborted) return;
    if (!found.ok && found.reason !== "missing") {
      this.post({ type: "error", text: previewCannotRender(found) });
      return;
    }
    const cwd = path.dirname(this.file);
    for (const dep of collectD2Deps(result.d2, cwd, (file) => {
      const got = diagram.read(file);
      if (!got.ok || got.text.length > MAX_SOURCE_BYTES) return undefined;
      return got.text;
    })) this.deps.add(keyOf(dep));
    const rendered = await this.host.renderDiagram(result.d2, cwd, signal, target);
    if (signal.aborted || this.disposed || !acceptRender(token, this.renderToken, target, this.nav.target)) return;
    if (rendered.ok) {
      publish();
      this.renders++;
      this.rendered = rendered.svg;
      this.postSvg();
      return;
    }
    if (rendered.needsBinary || (rendered.unavailable && !rendered.aborted)) this.host.binaryRequired(rendered.message);
    const at = rendered.issues[0];
    publish([
      new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), rendered.message, vscode.DiagnosticSeverity.Error),
    ]);
    this.post({ type: "error", text: at ? `${rendered.message}\nThe position refers to the generated d2 text.` : rendered.message });
  }

  /** The navigation tree follows the compiled text, including when d2 cannot draw it. */
  private publishBoards(d2: string) {
    try {
      this.boards = boardView(parseBoardTree(d2));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.host.output.info(`Preview board tree: ${detail}`);
      // The tree is unreadable, so the previous target is not kept. See navAfterTreeFailure.
      this.boards = null;
      this.nav = navAfterTreeFailure(this.nav);
      this.post({ type: "boards", boards: null, board: this.nav.target, canBack: this.nav.history.length > 0 });
      return;
    }
    this.nav = settleBoard(this.nav, this.boards);
    this.post({ type: "boards", boards: this.boards, board: this.nav.target, canBack: this.nav.history.length > 0 });
  }

  navTarget(): string {
    return this.nav.target;
  }

  canBack(): boolean {
    return this.nav.history.length > 0;
  }

  /** Called once after opening: tell the user if d2 is missing. */
  async checkAvailable() {
    if (!vscode.workspace.isTrusted) return;
    const found = await this.host.locator.get();
    if (!found.ok && found.reason !== "missing") this.host.unavailable(found);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.slot.queued = false;
    if (this.timer) clearTimeout(this.timer);
    this.controller?.abort();
    this.rendered = undefined;
    this.last = undefined;
    this.lastSvg = undefined;
    this.boards = undefined;
    this.deps.clear();
    if (this.host.compileIsOff()) this.host.diagnostics.delete(vscode.Uri.file(this.file));
    for (const listener of this.listeners.splice(0)) listener.dispose();
    this.panel.dispose();
    this.onClose();
  }
}

export class PreviewManager implements vscode.Disposable {
  private readonly panels = new Map<string, Panel>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly host: PreviewHost;

  constructor(host: PreviewHost) {
    this.host = host;
    const touch = (uri: vscode.Uri) => this.touched(uri.fsPath);
    const d2tWatcher = vscode.workspace.createFileSystemWatcher("**/*.d2t");
    const d2Watcher = vscode.workspace.createFileSystemWatcher("**/*.d2");
    const cssWatcher = vscode.workspace.createFileSystemWatcher("**/*.d2css");
    for (const watcher of [d2tWatcher, d2Watcher, cssWatcher]) {
      this.subscriptions.push(watcher, watcher.onDidChange(touch), watcher.onDidCreate(touch), watcher.onDidDelete(touch));
    }
    this.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length === 0) return;
        const file = event.document.uri.fsPath;
        if (event.document.languageId === "d2t" || file.toLowerCase().endsWith(".d2css")) this.touched(file);
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => this.touched(doc.uri.fsPath)),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("d2t.d2Path")) {
          this.host.locator.invalidate();
          this.refreshAll();
        }
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.refreshAll()),
      vscode.window.onDidChangeActiveColorTheme((theme) => {
        themeKind = theme.kind;
        for (const panel of this.panels.values()) panel.postSvg();
      }),
    );
  }

  /** `d2t.openPreview`: one panel per file, to the side of the editor. */
  async open(document: vscode.TextDocument | undefined): Promise<void> {
    if (!document || document.languageId !== "d2t") {
      void vscode.window.showInformationMessage("d2t: open a .d2t file to preview it.");
      return;
    }
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage("d2t: the preview cannot render. d2t never runs d2 in Restricted Mode. Trust this workspace to preview.");
      return;
    }
    if (document.uri.scheme !== "file") {
      void vscode.window.showInformationMessage("d2t: save the file to disk first. The preview runs d2 from the file's folder.");
      return;
    }
    const key = keyOf(document.uri.fsPath);
    const existing = this.panels.get(key);
    if (existing) {
      existing.panel.reveal(undefined, true);
      void existing.refresh();
      return;
    }
    const panel = new Panel(this.host, document.uri.fsPath, () => this.panels.delete(key));
    this.panels.set(key, panel);
    void panel.checkAvailable();
    await panel.refresh();
  }

  /** A file changed on disk or in an editor. Refresh every preview that shows it or imports it. */
  touched(file: string) {
    const key = keyOf(file);
    for (const panel of this.panels.values()) {
      if (keyOf(panel.file) === key || panel.deps.has(key) || keyOf(siblingD2css(panel.file)) === key) panel.schedule();
    }
  }

  refreshAll() {
    for (const panel of this.panels.values()) panel.schedule(0);
  }

  /** The panel a command acts on: the file it was given, the focused preview, or the one for the active .d2t. */
  private target(arg?: unknown): Panel | undefined {
    const file = typeof arg === "string" ? arg : arg instanceof vscode.Uri ? arg.fsPath : undefined;
    if (file) return this.panels.get(keyOf(file));
    const all = [...this.panels.values()];
    const doc = vscode.window.activeTextEditor?.document;
    return all.find((p) => p.panel.active) ?? (doc ? this.panels.get(keyOf(doc.uri.fsPath)) : undefined) ?? all.find((p) => p.panel.visible);
  }

  private needPanel(arg: unknown): Panel | undefined {
    const panel = this.target(arg);
    if (!panel) void vscode.window.showInformationMessage("d2t: open a preview first (d2t: Open Preview to the Side).");
    return panel;
  }

  /** `d2t.refreshPreview`: render again now. Re-resolves d2 and re-reads imported .d2 files from disk. */
  async refreshNow(arg?: unknown): Promise<void> {
    const panel = this.needPanel(arg);
    if (!panel) return;
    this.host.locator.invalidate();
    await panel.refresh();
  }

  async saveSvg(arg?: unknown, target?: vscode.Uri): Promise<SaveOutcome> {
    const panel = this.needPanel(arg);
    return panel ? panel.saveSvg(target) : "nothing-to-save";
  }

  zoom(action: PreviewZoomAction, arg?: unknown, source: "command" | "keybinding" = "command") {
    this.needPanel(arg)?.zoom(action, source);
  }

  /** Internal, for the host tests. The target is validated against the board tree. */
  showBoard(file: string, target: string) {
    this.panels.get(keyOf(file))?.showBoard(target);
  }

  /** Internal, for the host tests. */
  showBack(file: string) {
    this.panels.get(keyOf(file))?.showBack();
  }

  /** Internal, for the host tests. */
  snapshot(file: string): PreviewSnapshot {
    const panel = this.panels.get(keyOf(file));
    if (!panel) return { open: false, renders: 0, deps: [], ready: false, loads: 0, canSave: false, board: "", canBack: false };
    return {
      open: true,
      renders: panel.renders,
      deps: [...panel.deps].sort(),
      message: panel.last && panel.last.type !== "svg" ? panel.last : undefined,
      svg: panel.rendered,
      shown: panel.lastSvg?.type === "svg" ? Buffer.from(panel.lastSvg.base64, "base64").toString("utf8") : undefined,
      view: panel.view,
      ready: panel.ready,
      loads: panel.loads,
      canSave: !!panel.rendered,
      board: panel.navTarget(),
      canBack: panel.canBack(),
    };
  }

  dispose() {
    for (const panel of [...this.panels.values()]) panel.dispose();
    for (const d of this.subscriptions) d.dispose();
  }
}
