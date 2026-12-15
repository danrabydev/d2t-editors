/**
 * Preview for VS Code for the Web.
 *
 * Rendering goes through the packaged D2 worker. The page is the same one the
 * desktop preview uses. PNG and PDF are not offered: the worker only returns SVG.
 */

import * as vscode from "vscode";
import { acceptRender, chooseBoard, emptyBoardNav, goBack, navAfterTreeFailure, settleBoard, type BoardNavState } from "./board-nav.ts";
import { boardView, parseBoardTree } from "../../../src/board-tree.ts";
import { compileFilled, withFilledReads } from "../../../src/compile-async.ts";
import { diagnosticsFromReport, engineFiles, formatWithEngine } from "../../../src/d2-text.ts";
import type { Host } from "../../../src/host.ts";
import { iconResources, inlineLocalIcons } from "../../../src/icon-inline.ts";
import { uriDirname } from "../../../src/resource-path.ts";
import { MAX_SOURCE_BYTES } from "../../../src/compiler.ts";
import { siblingD2css } from "../../../src/style-rules.ts";
import {
  applyColorScheme,
  coalesceRender,
  isDarkThemeKind,
  parsePageMessage,
  type RenderSlot,
  oversizedSvgMessage,
  previewHtml,
  REFRESH_DEBOUNCE_MS,
  svgBoardHotspots,
  svgSize,
  type PreviewBoardNode,
  type PreviewMessage,
  type PreviewZoomAction,
  type ViewState,
} from "./preview-core.ts";
import { loadBrowserD2 } from "./d2-browser.ts";
import { extensionHost, readBytesThrough, readThrough, resourceId, type ReadOverlay } from "./web-host.ts";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function nonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64(text: string): string {
  const bytes = encoder.encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export interface WebPreviewSnapshot {
  open: boolean;
  renders: number;
  svg?: string;
  ready: boolean;
  message?: string;
  board: string;
  canBack: boolean;
}

class Panel {
  readonly panel: vscode.WebviewPanel;
  renders = 0;
  rendered?: string;
  ready = false;
  private boards?: PreviewBoardNode | null;
  private view?: ViewState;
  private last?: PreviewMessage;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private readonly slot: RenderSlot = { queued: false };
  private readonly listeners: vscode.Disposable[] = [];
  private nav: BoardNavState = emptyBoardNav();
  private renderToken = 0;
  readonly file: vscode.Uri;

  constructor(
    file: vscode.Uri,
    private readonly context: vscode.ExtensionContext,
    private readonly onClose: () => void,
  ) {
    this.file = file;
    this.panel = vscode.window.createWebviewPanel("d2tPreview", `Preview: ${file.path.split("/").pop()}`, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: false });
    this.listeners.push(
      this.panel.webview.onDidReceiveMessage((data: unknown) => this.onPageMessage(data)),
      this.panel.onDidDispose(() => this.dispose()),
    );
    this.panel.webview.html = previewHtml(nonce());
  }

  private onPageMessage(data: unknown) {
    const message = parsePageMessage(data);
    if (!message) return;
    if (message.type === "ready") {
      this.ready = true;
      if (this.rendered) this.postSvg(true);
      else if (this.last && this.last.type !== "svg") void this.panel.webview.postMessage(this.last);
    } else if (message.type === "view") this.view = message.view;
    else if (message.type === "refresh") void this.refresh();
    else if (message.type === "save") void this.saveSvg();
    else if (message.type === "board") this.showBoard(message.target);
    else if (message.type === "back") this.showBack();
  }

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
    if (!this.disposed) void this.panel.webview.postMessage(message);
  }

  postSvg(withView = false) {
    if (!this.rendered) return;
    const size = svgSize(this.rendered);
    const shown = applyColorScheme(this.rendered, isDarkThemeKind(vscode.window.activeColorTheme.kind));
    this.post({
      type: "svg",
      base64: base64(shown),
      width: size?.width,
      height: size?.height,
      view: withView ? this.view : undefined,
      boards: this.boards,
      links: svgBoardHotspots(this.rendered),
      board: this.nav.target,
      canBack: this.nav.history.length > 0,
    });
  }

  zoom(action: PreviewZoomAction) {
    if (!this.disposed) void this.panel.webview.postMessage({ type: "zoom", action, source: "command" });
  }

  async saveSvg(target?: vscode.Uri): Promise<"saved" | "cancelled" | "nothing-to-save"> {
    const svg = this.rendered;
    if (!svg) {
      void vscode.window.showInformationMessage("d2t: there is no rendered diagram to save yet.");
      return "nothing-to-save";
    }
    const slash = this.file.path.lastIndexOf("/");
    const dir = slash >= 0 ? this.file.path.slice(0, slash + 1) : "/";
    const name = this.file.path.slice(slash + 1).replace(/\.d2t$/i, "") + ".svg";
    const chosen =
      target ??
      (await vscode.window.showSaveDialog({
        defaultUri: this.file.with({ path: dir + name }),
        filters: { SVG: ["svg"] },
        saveLabel: "Save SVG",
        title: "d2t: Save Preview as SVG",
      }));
    if (!chosen) return "cancelled";
    await vscode.workspace.fs.writeFile(chosen, encoder.encode(svg));
    vscode.window.setStatusBarMessage(`d2t: saved ${chosen.path.split("/").pop()}`, 4000);
    return "saved";
  }

  schedule() {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, REFRESH_DEBOUNCE_MS);
  }

  async refresh(): Promise<void> {
    if (this.disposed) return;
    await coalesceRender(this.slot, () => this.renderOnce());
  }

  private async renderOnce(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.draw();
    } catch (err) {
      if (this.disposed) return;
      this.post({ type: "error", text: err instanceof Error ? err.message : String(err) });
    }
  }

  private async draw(): Promise<void> {
    if (this.disposed) return;
    const token = ++this.renderToken;
    if (!vscode.workspace.isTrusted) {
      this.post({ type: "error", text: "d2t never runs the bundled renderer in Restricted Mode. Trust this workspace to preview." });
      return;
    }
    const open = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === this.file.toString());
    const source = open?.getText() ?? decoder.decode(await vscode.workspace.fs.readFile(this.file));
    if (source.length > MAX_SOURCE_BYTES) {
      this.post({ type: "error", text: `Source exceeds ${MAX_SOURCE_BYTES} bytes` });
      return;
    }
    const id = resourceId(this.file);
    const overlay: ReadOverlay = { uri: id, text: source };
    const host = extensionHost();
    const result = await compileFilled(source, { banner: false, filename: id, host }, (resource) => readThrough(host, resource, overlay));
    if (token !== this.renderToken || this.disposed) return;
    if (!result.ok) {
      const first = result.diagnostics.find((item) => item.severity === "error") ?? result.diagnostics[0];
      this.post({ type: "error", text: first ? `d2t: line ${first.line}: ${first.message}` : "d2t: the file has errors" });
      return;
    }
    if (result.templateOnly) {
      this.rendered = undefined;
      this.post({ type: "note", text: "This file only defines templates. It has no diagram of its own to preview." });
      return;
    }
    try {
      this.boards = boardView(await withFilledReads(host, (resource) => readThrough(host, resource, overlay), (filled) => parseBoardTree(result.d2, { filename: id, host: filled })));
      if (token !== this.renderToken || this.disposed) return;
      this.nav = settleBoard(this.nav, this.boards);
      this.post({ type: "boards", boards: this.boards, board: this.nav.target, canBack: this.nav.history.length > 0 });
    } catch {
      if (token !== this.renderToken || this.disposed) return;
      // Same rule as the desktop preview: an unreadable tree returns to the root.
      this.boards = null;
      this.nav = navAfterTreeFailure(this.nav);
      this.post({ type: "boards", boards: null, board: this.nav.target, canBack: this.nav.history.length > 0 });
    }
    const cwd = uriDirname(id);
    const iconBytes = new Map<string, Uint8Array>();
    for (const icon of iconResources(result.d2, id, host)) {
      if (!icon.binary) continue;
      const got = await readBytesThrough(host, icon.resource);
      if (got) iconBytes.set(host.path.normalize(icon.resource), got);
    }
    const prepared = await withFilledReads(host, (resource) => readThrough(host, resource, overlay), (filled) => {
      const inlined = inlineLocalIcons(result.d2, id, filled, (resource) => filled.read(resource), (resource) => {
        const got = iconBytes.get(filled.path.normalize(resource));
        return got ? { ok: true, bytes: got } : { ok: false };
      });
      const files = engineFiles({ read: filled.read, path: filled.path, roots: filled.roots, canRead: filled.canRead, log: filled.log }, inlined, cwd);
      return { inlined, files };
    });
    if (this.disposed) return;
    const engine = await loadBrowserD2(this.context);
    if (this.disposed) return;
    const target = this.nav.target;
    try {
      const svg = await engine.renderSVG({ fs: prepared.files.fs, inputPath: prepared.files.inputPath, options: { target } });
      if (this.disposed || !acceptRender(token, this.renderToken, target, this.nav.target)) return;
      if (!svg.includes("<svg")) throw new Error("the bundled renderer did not return an SVG");
      const tooBig = oversizedSvgMessage(encoder.encode(svg).byteLength);
      if (tooBig) {
        this.rendered = undefined;
        this.post({ type: "error", text: tooBig });
        return;
      }
      this.rendered = svg;
      this.renders++;
      this.postSvg();
    } catch (err) {
      if (!acceptRender(token, this.renderToken, target, this.nav.target)) return;
      this.post({ type: "error", text: err instanceof Error ? err.message : String(err) });
    }
  }

  snapshot(): WebPreviewSnapshot {
    return {
      open: !this.disposed,
      renders: this.renders,
      svg: this.rendered,
      ready: this.ready,
      board: this.nav.target,
      canBack: this.nav.history.length > 0,
      message: this.last && this.last.type !== "svg" ? (this.last.type === "error" || this.last.type === "note" ? this.last.text : undefined) : undefined,
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.slot.queued = false;
    if (this.timer) clearTimeout(this.timer);
    this.rendered = undefined;
    this.last = undefined;
    this.boards = undefined;
    this.view = undefined;
    for (const listener of this.listeners.splice(0)) listener.dispose();
    this.panel.dispose();
    this.onClose();
  }
}

export class WebPreview implements vscode.Disposable {
  private readonly panels = new Map<string, Panel>();
  constructor(private readonly context: vscode.ExtensionContext) {}

  dispose(): void {
    for (const panel of [...this.panels.values()]) panel.dispose();
    this.panels.clear();
  }

  async open(document: vscode.TextDocument | undefined): Promise<void> {
    if (!document || document.languageId !== "d2t") {
      void vscode.window.showInformationMessage("d2t: open a .d2t file to preview it.");
      return;
    }
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage("d2t: the preview cannot render. d2t does not load the bundled renderer in Restricted Mode. Trust this workspace to preview.");
      return;
    }
    const key = document.uri.toString();
    const existing = this.panels.get(key);
    if (existing) {
      existing.panel.reveal(undefined, true);
      await existing.refresh();
      return;
    }
    const panel = new Panel(document.uri, this.context, () => this.panels.delete(key));
    this.panels.set(key, panel);
    await panel.refresh();
  }

  touched(uri: vscode.Uri) {
    const key = uri.toString();
    for (const panel of this.panels.values()) {
      if (panel.file.toString() === key || siblingD2css(panel.file.toString()) === key) panel.schedule();
    }
  }

  refresh(uri?: vscode.Uri) {
    const panel = this.target(uri);
    if (!panel) return;
    void panel.refresh();
  }

  async save(uri?: vscode.Uri, target?: vscode.Uri) {
    const panel = this.target(uri);
    if (!panel) return "nothing-to-save" as const;
    return panel.saveSvg(target);
  }

  zoom(action: PreviewZoomAction, uri?: vscode.Uri) {
    this.target(uri)?.zoom(action);
  }

  showBoard(file: string, target: string) {
    this.panels.get(file)?.showBoard(target);
  }

  showBack(file: string) {
    this.panels.get(file)?.showBack();
  }

  snapshot(file: string): WebPreviewSnapshot {
    return this.panels.get(file)?.snapshot() ?? { open: false, renders: 0, ready: false, board: "", canBack: false };
  }

  private target(uri?: vscode.Uri): Panel | undefined {
    if (uri) return this.panels.get(uri.toString());
    const active = vscode.window.activeTextEditor?.document;
    return [...this.panels.values()].find((panel) => panel.panel.active) ?? (active ? this.panels.get(active.uri.toString()) : undefined) ?? [...this.panels.values()].find((panel) => panel.panel.visible);
  }
}

export async function formatOnWeb(context: vscode.ExtensionContext, source: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  if (!vscode.workspace.isTrusted) return { ok: false, error: "Restricted Mode does not load the bundled renderer" };
  try {
    const engine = await loadBrowserD2(context);
    return await formatWithEngine(engine, source);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function validateOnWeb(context: vscode.ExtensionContext, d2: string, filename: string, host: Host, read: (resource: string) => Promise<import("../../../src/host.ts").ReadResult>) {
  const cwd = uriDirname(filename);
  const prepared: { fs: Record<string, string>; inputPath: string } = await withFilledReads(host, read, (filled) =>
    engineFiles({ read: filled.read, path: filled.path, roots: filled.roots, canRead: filled.canRead, log: filled.log }, d2, cwd),
  );
  const engine = await loadBrowserD2(context);
  if (!engine.validate) return [];
  const report = await engine.validate({ fs: prepared.fs, inputPath: prepared.inputPath });
  return diagnosticsFromReport(report);
}
