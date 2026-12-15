import * as path from "node:path";
import { scanD2Imports } from "../../../src/d2-imports.ts";
import { createBinaryRenderer } from "../../../src/render-binary.ts";
import { parseRenderError } from "../../../src/render-error.ts";
import { renderWith, type Host } from "../../../src/host.ts";
import { VIEW_EXPORTS, VIEW_JS } from "./preview-view.ts";

export { parseRenderError, scanD2Imports };

export const RENDER_TIMEOUT_MS = 30_000;
export const MAX_SVG_BYTES = 8 * 1024 * 1024;
export const REFRESH_DEBOUNCE_MS = 300;

export interface RenderSlot {
  queued: boolean;
  inflight?: Promise<void>;
}

/**
 * One preview render at a time. Further requests collapse into a single follow-up,
 * so a burst of edits does not queue a WASM render per keystroke.
 * The returned promise settles when the follow-up, if any, has finished.
 */
export function coalesceRender(slot: RenderSlot, run: () => Promise<void>): Promise<void> {
  slot.queued = true;
  if (slot.inflight) return slot.inflight;
  const holder: { loop?: Promise<void> } = {};
  const loop = (async () => {
    try {
      let failure: unknown;
      while (slot.queued) {
        slot.queued = false;
        try {
          await run();
          failure = undefined;
        } catch (err) {
          // A newer refresh arrived while this one failed. Report that failure
          // only when nothing newer is waiting, and still draw the follow-up.
          failure = err;
        }
      }
      if (failure !== undefined) throw failure;
    } finally {
      if (slot.inflight === holder.loop) slot.inflight = undefined;
    }
  })();
  holder.loop = loop;
  slot.inflight = loop;
  return loop;
}

/** The same sentence the desktop preview shows when the SVG is over the cap. */
export function oversizedSvgMessage(bytes: number): string | undefined {
  if (bytes <= MAX_SVG_BYTES) return undefined;
  return `The diagram is larger than ${MAX_SVG_BYTES / 1024 / 1024} MB, so it is not previewed`;
}

const MAX_D2_FILES = 100;
const MAX_D2_DEPTH = 16;

/** d2 appends `.d2` to an import that has no extension. */
export function resolveD2Import(spec: string, fromDir: string): string {
  const full = path.resolve(fromDir, spec);
  return path.extname(full).toLowerCase() === ".d2" ? full : `${full}.d2`;
}

/**
 * Every `.d2` file the generated text imports, directly or through other `.d2` files.
 * Paths are returned whether or not they exist, so creating a missing file triggers a refresh.
 * `.d2t` imports are not here: the compiler already reports those.
 */
export function collectD2Deps(
  d2: string,
  baseDir: string,
  read: (file: string) => string | undefined,
  resolveImport: (spec: string, fromDir: string) => string = resolveD2Import,
): string[] {
  const found = new Set<string>();
  const queue: { text: string; dir: string; depth: number }[] = [{ text: d2, dir: baseDir, depth: 0 }];
  while (queue.length) {
    const item = queue.shift() as { text: string; dir: string; depth: number };
    for (const spec of scanD2Imports(item.text)) {
      const file = resolveImport(spec, item.dir);
      if (found.has(file)) continue;
      if (found.size >= MAX_D2_FILES) return [...found];
      found.add(file);
      if (item.depth + 1 >= MAX_D2_DEPTH) continue;
      const text = read(file);
      if (text !== undefined) queue.push({ text, dir: path.dirname(file), depth: item.depth + 1 });
    }
  }
  return [...found];
}

export interface RenderIssue {
  line?: number;
  column?: number;
  message: string;
}

export type RenderResult =
  | { ok: true; svg: string }
  | { ok: false; aborted?: boolean; message: string; issues: RenderIssue[]; needsBinary?: boolean; unavailable?: boolean };

/**
 * d2 takes `D2_THEME`, `D2_LAYOUT`, `D2_PAD`, `D2_SKETCH` and friends from the environment, and they beat
 * `vars: { d2-config }` in the file. The preview drops every `D2_*` variable so the diagram's own d2-config decides.
 */
export function previewEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (!/^D2_/i.test(key)) clean[key] = value;
  return clean;
}

/**
 * `d2 --target '' - -`: generated text in, SVG of the root board out.
 * An empty target renders the root board alone, so a file with layers,
 * scenarios, or steps does not fail with "multiboard output cannot be written
 * to stdout". A file with one board matches `d2 - -`. No other flags, so
 * `vars: { d2-config }` decides theme, layout, pad, and sketch. Relative
 * imports resolve from `cwd`.
 */
/** Render SVG through the host's renderer chain. The native binary is first. */
export async function renderPreview(host: Host, d2: string, cwd: string, signal?: AbortSignal, target = ""): Promise<RenderResult> {
  const result = await renderWith(host, {
    source: d2,
    format: "svg",
    cwd,
    target,
    signal,
    env: previewEnv(process.env),
  });
  if (result.ok) {
    const tooBig = oversizedSvgMessage(Buffer.byteLength(result.output));
    if (tooBig) return { ok: false, message: tooBig, issues: [] };
    return { ok: true, svg: result.output };
  }
  return {
    ok: false,
    aborted: result.aborted,
    message: result.message,
    issues: result.issues ?? [],
    needsBinary: result.needsBinary,
    unavailable: result.unavailable,
  };
}

/** Render with one native binary. Tests and callers that already resolved `d2` use this. */
export async function renderSvg(bin: string, d2: string, cwd: string, signal?: AbortSignal): Promise<RenderResult> {
  const host: Host = {
    roots: () => [],
    canRead: () => true,
    read: () => ({ ok: false, reason: "unavailable" }),
    path: {
      normalize: path.resolve,
      dirname: path.dirname,
      basename: path.basename,
      resolve: (from, spec) => path.resolve(path.dirname(from), spec),
      relative: path.relative,
      isAbsolute: path.isAbsolute,
      isUnc: (spec) => spec.startsWith("\\\\") || spec.startsWith("//"),
    },
    renderers: () => [async () => createBinaryRenderer({ bin, version: "preview" })],
    log: () => undefined,
  };
  return renderPreview(host, d2, cwd, signal);
}

/**
 * Rectangles for internal board links in a single-board SVG.
 * d2 writes those links as `href="root"` or `href="root.layers.name"`.
 * Fractions are of the outer diagram, so they sit on the preview image at any zoom.
 */
export function svgBoardHotspots(svg: string): PreviewHotspot[] {
  const tags = [...svg.matchAll(/<svg\b[^>]*>/g)].map((match) => match[0]);
  const outer = tags[0] ? svgFrame(tags[0]) : null;
  if (!outer || !(outer.vw > 0) || !(outer.vh > 0)) return [];
  const inner = tags[1] ? svgFrame(tags[1]) : null;
  const spots: PreviewHotspot[] = [];
  const open = /<a\b([^>]*)>/g;
  let match: RegExpExecArray | null;
  while ((match = open.exec(svg))) {
    const href = svgAttr(match[1], "href") ?? svgAttr(match[1], "xlink:href");
    const target = boardTargetFromHref(href ? decodeXml(href) : "");
    if (target == null) continue;
    const close = svg.indexOf("</a>", match.index);
    if (close < 0) continue;
    const body = svg.slice(match.index, close);
    const rect = /<rect\b([^>]*)>/i.exec(body);
    if (!rect) continue;
    const x = svgNum(svgAttr(rect[1], "x"));
    const y = svgNum(svgAttr(rect[1], "y"));
    const w = svgNum(svgAttr(rect[1], "width"));
    const h = svgNum(svgAttr(rect[1], "height"));
    if (w == null || h == null || w <= 0 || h <= 0) continue;
    const mapped = mapRect(x ?? 0, y ?? 0, w, h, inner, outer);
    if (mapped) spots.push({ target, ...mapped });
  }
  return spots;
}

function boardTargetFromHref(href: string): string | null {
  if (href === "root") return "";
  if (href.startsWith("root.")) return href.slice("root.".length);
  return null;
}

function svgFrame(tag: string): { vx: number; vy: number; vw: number; vh: number; px: number; py: number; pw: number; ph: number } | null {
  const box = svgAttr(tag, "viewBox")?.trim().split(/[\s,]+/).map(Number);
  const width = svgNum(svgAttr(tag, "width"));
  const height = svgNum(svgAttr(tag, "height"));
  const view = box && box.length === 4 && box[2] > 0 && box[3] > 0 && box.every(Number.isFinite) ? box : null;
  const pw = width && width > 0 ? width : view?.[2];
  const ph = height && height > 0 ? height : view?.[3];
  if (!pw || !ph) return null;
  return {
    vx: view?.[0] ?? 0,
    vy: view?.[1] ?? 0,
    vw: view?.[2] ?? pw,
    vh: view?.[3] ?? ph,
    px: svgNum(svgAttr(tag, "x")) ?? 0,
    py: svgNum(svgAttr(tag, "y")) ?? 0,
    pw,
    ph,
  };
}

function mapRect(
  x: number,
  y: number,
  w: number,
  h: number,
  inner: ReturnType<typeof svgFrame>,
  outer: NonNullable<ReturnType<typeof svgFrame>>,
): { x: number; y: number; w: number; h: number } | null {
  let left = x;
  let top = y;
  let width = w;
  let height = h;
  if (inner && inner.vw > 0 && inner.vh > 0) {
    left = ((x - inner.vx) / inner.vw) * inner.pw + inner.px;
    top = ((y - inner.vy) / inner.vh) * inner.ph + inner.py;
    width = (w / inner.vw) * inner.pw;
    height = (h / inner.vh) * inner.ph;
  }
  const fx = (left - outer.vx) / outer.vw;
  const fy = (top - outer.vy) / outer.vh;
  const fw = width / outer.vw;
  const fh = height / outer.vh;
  if (![fx, fy, fw, fh].every(Number.isFinite) || fw <= 0 || fh <= 0) return null;
  return { x: fx, y: fy, w: fw, h: fh };
}

function svgAttr(tag: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)(?:xlink:)?${name}\\s*=\\s*"([^"]*)"`, "i").exec(tag)?.[1];
}

function svgNum(value: string | undefined): number | null {
  if (value == null || !/^[-+]?\d*\.?\d+(px)?$/.test(value.trim())) return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function decodeXml(text: string): string {
  return text
    .replace(/&#34;|&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** The drawing's size in CSS pixels: the outer `width` and `height` if present, else its viewBox. */
export function svgSize(svg: string): { width: number; height: number } | null {
  const tag = /<svg\b[^>]*>/.exec(svg)?.[0];
  if (!tag) return null;
  const attr = (name: string) => new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];
  const number = (value: string | undefined) => (value && /^\s*[\d.]+(px)?\s*$/.test(value) ? Number.parseFloat(value) : undefined);
  const width = number(attr("width"));
  const height = number(attr("height"));
  if (width && height) return { width, height };
  const box = attr("viewBox")?.trim().split(/[\s,]+/).map(Number);
  if (box && box.length === 4 && box[2] > 0 && box[3] > 0 && box.every(Number.isFinite)) return { width: box[2], height: box[3] };
  return null;
}

const DARK_QUERY = /@media\s+screen\s+and\s+\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{/g;

/**
 * d2 puts its `dark-theme-id` colors under `@media (prefers-color-scheme: dark)`, which follows the operating
 * system and not the VS Code color theme. For display, make that rule always apply or never apply to match VS Code.
 * Save SVG writes the original text, not this one.
 */
export function applyColorScheme(svg: string, dark: boolean): string {
  return svg.replace(DARK_QUERY, dark ? "@media all{" : "@media not all{");
}

/** vscode.ColorThemeKind: Light 1, Dark 2, HighContrast 3, HighContrastLight 4. */
export const isDarkThemeKind = (kind: number) => kind === 2 || kind === 3;

/** The save dialog starts at `<name>.svg` next to the `.d2t`. */
export function defaultSvgPath(file: string): string {
  const parsed = path.parse(file);
  return path.join(parsed.dir, `${parsed.name}.svg`);
}

export interface ViewState {
  mode: "fit" | "manual";
  zoom: number;
  x: number;
  y: number;
}

/** One board in the preview's navigation tree. `target` is a D2 `--target` path; the root is empty. */
export interface PreviewBoardNode {
  kind: string;
  name: string;
  target: string;
  children: PreviewBoardNode[];
}

/** A clickable rectangle over an internal board link in the rendered diagram, in fractions of its size. */
export interface PreviewHotspot {
  target: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type PreviewMessage =
  | { type: "svg"; base64: string; width?: number; height?: number; view?: ViewState; boards?: PreviewBoardNode | null; links?: PreviewHotspot[]; board?: string; canBack?: boolean }
  | { type: "boards"; boards: PreviewBoardNode | null; board?: string; canBack?: boolean }
  | { type: "error"; text: string }
  | { type: "note"; text: string };

export type PreviewZoomAction = "in" | "out" | "actual" | "fit";

/** Messages the page sends the extension. The page cannot write files; it only asks. */
export type PageMessage =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "save" }
  | { type: "back" }
  | { type: "view"; view: ViewState }
  | { type: "board"; target: string };

export function parsePageMessage(data: unknown): PageMessage | null {
  if (!data || typeof data !== "object") return null;
  const m = data as Record<string, unknown>;
  if (m.type === "ready" || m.type === "refresh" || m.type === "save" || m.type === "back") return { type: m.type };
  if (m.type === "board" && typeof m.target === "string" && m.target.length <= 2048 && !/[\u0000-\u001f\u2028\u2029]/.test(m.target)) {
    return { type: "board", target: m.target };
  }
  if (m.type === "view" && m.view && typeof m.view === "object") {
    const v = m.view as Record<string, unknown>;
    const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
    const zoom = num(v.zoom);
    if (zoom <= 0) return null;
    return { type: "view", view: { mode: v.mode === "manual" ? "manual" : "fit", zoom, x: Math.max(0, num(v.x)), y: Math.max(0, num(v.y)) } };
  }
  return null;
}

export const previewCsp = (nonce: string) => `default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`;

const PAGE_CSS = `
  html, body { height: 100%; }
  body { margin: 0; padding: 0; display: flex; flex-direction: column; overflow: hidden; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  #toolbar { flex: none; display: flex; flex-wrap: wrap; gap: 4px; align-items: center; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); }
  #toolbar .gap { flex: 1; }
  button { font: inherit; padding: 2px 8px; min-width: 24px; border: 1px solid transparent; border-radius: 2px; cursor: pointer; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  button:disabled { opacity: 0.5; cursor: default; }
  button[aria-pressed="true"] { outline: 1px solid var(--vscode-focusBorder); }
  #zoom { min-width: 4.5em; text-align: center; font-variant-numeric: tabular-nums; }
  #status { font-size: 12px; color: var(--vscode-descriptionForeground); }
  #msg { display: none; flex: none; padding: 6px 12px; font-size: 12px; border-bottom: 1px solid var(--vscode-panel-border); white-space: pre-wrap; }
  #msg.error { display: block; color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground); }
  #viewport { flex: 1; min-height: 0; overflow: auto; cursor: grab; outline: none; }
  #viewport.panning { cursor: grabbing; user-select: none; }
  #viewport.stale img { opacity: 0.45; }
  #viewport[hidden] { display: none; }
  #stage { display: grid; box-sizing: border-box; min-width: 100%; min-height: 100%; width: max-content; padding: 12px; }
  #frame { position: relative; width: fit-content; margin: auto; }
  img { display: block; margin: 0; max-width: none; user-select: none; }
  #hotspots { position: absolute; inset: 0; }
  #hotspots button { position: absolute; margin: 0; padding: 0; border: 0; background: transparent; min-width: 0; }
  #hotspots button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  #empty { padding: 24px; color: var(--vscode-descriptionForeground); }
  #workspace { flex: 1; min-height: 0; display: flex; }
  #boards { flex: none; width: 220px; min-height: 0; display: flex; flex-direction: column; border-right: 1px solid var(--vscode-panel-border); background: var(--vscode-sideBar-background, transparent); }
  #boards.collapsed { width: 32px; }
  #boards.collapsed #board-tree { display: none; }
  #boards-head { flex: none; display: flex; align-items: center; gap: 4px; padding: 4px 6px; border-bottom: 1px solid var(--vscode-panel-border); }
  #boards-title { flex: 1; font-size: 12px; color: var(--vscode-descriptionForeground); }
  #boards.collapsed #boards-title { display: none; }
  #board-toggle { min-width: 0; padding: 0 6px; }
  #board-tree { flex: 1; overflow: auto; margin: 0; padding: 4px 0 8px; list-style: none; }
  #board-tree ul { margin: 0; padding: 0 0 0 14px; list-style: none; }
  .board-row { display: flex; align-items: center; gap: 2px; min-width: 0; }
  .twist, .twist-spacer { flex: none; width: 16px; min-width: 16px; padding: 0; }
  .board-name { flex: 1; min-width: 0; display: flex; gap: 6px; align-items: baseline; text-align: left; background: transparent; border-color: transparent; }
  .board-name[aria-current="true"] { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .kind-label { flex: none; font-size: 11px; color: var(--vscode-descriptionForeground); }
  .board-name[aria-current="true"] .kind-label { color: inherit; }
  .board-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #maincol { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
  #crumbs { flex: none; display: flex; flex-wrap: wrap; gap: 2px; align-items: center; min-height: 24px; padding: 2px 8px; border-bottom: 1px solid var(--vscode-panel-border); }
  #crumbs button { background: transparent; border-color: transparent; padding: 0 2px; }
  #crumbs .sep { color: var(--vscode-descriptionForeground); }
`;

const PAGE_JS = `
  const api = acquireVsCodeApi();
  const V = (() => {${VIEW_JS}
    return ${VIEW_EXPORTS};
  })();
  const $ = (id) => document.getElementById(id);
  const msg = $("msg"), viewport = $("viewport"), img = $("img"), empty = $("empty"), zoomLabel = $("zoom"), status = $("status");
  const buttons = { out: $("zoom-out"), in: $("zoom-in"), actual: $("actual"), fit: $("fit"), refresh: $("refresh"), save: $("save") };
  const MARGIN = 12;
  let size = null, mode = "fit", zoom = 1, hasSvg = false, restored = false, seq = 0, lastKey = null, panned = false, reportTimer = 0;
  // VS Code 1.85 holds messages sent before the frame loads and then delivers them in one burst,
  // so a zoom often arrives in the same turn as the svg, before the image has decoded (size is
  // still null). Those commands are kept and run once the image is shown. A refresh must not
  // clear a view report that is still waiting to be sent.
  let pending = [];
  const treeRoot = $("board-tree"), crumbs = $("crumbs"), hotspots = $("hotspots"), boardsPanel = $("boards"), boardToggle = $("board-toggle"), backBtn = $("board-back");
  let boards = null;
  const closed = new Set();
  let shownTarget = "";
  let canBack = false;

  function postBoard(target) {
    if (typeof target !== "string") return;
    api.postMessage({ type: "board", target: target });
  }
  function applyNav(target, back) {
    if (typeof target === "string") shownTarget = target;
    canBack = !!back;
    if (backBtn) backBtn.disabled = !canBack;
    renderBoards();
    renderCrumbs();
  }
  if (backBtn) backBtn.addEventListener("click", () => api.postMessage({ type: "back" }));
  function boardText(node) {
    if (!node || node.kind === "root" || !node.name) return "root";
    return node.kind + " " + node.name;
  }
  function addBoard(node, list) {
    if (!node || typeof node !== "object" || typeof node.target !== "string") return;
    const li = document.createElement("li");
    const row = document.createElement("div");
    row.className = "board-row";
    const kids = Array.isArray(node.children) ? node.children : [];
    if (kids.length) {
      const twist = document.createElement("button");
      twist.type = "button";
      twist.className = "twist";
      const open = !closed.has(node.target);
      twist.textContent = open ? "\u25be" : "\u25b8";
      twist.setAttribute("aria-expanded", String(open));
      twist.setAttribute("aria-label", (open ? "Collapse " : "Expand ") + boardText(node));
      twist.addEventListener("click", () => {
        if (closed.has(node.target)) closed.delete(node.target);
        else closed.add(node.target);
        renderBoards();
      });
      row.append(twist);
    } else {
      const spacer = document.createElement("span");
      spacer.className = "twist-spacer";
      row.append(spacer);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "board-name";
    const kind = document.createElement("span");
    kind.className = "kind-label";
    kind.textContent = typeof node.kind === "string" ? node.kind : "board";
    btn.append(kind);
    if (node.kind !== "root" && node.name) {
      const label = document.createElement("span");
      label.className = "board-label";
      label.textContent = node.name;
      btn.append(label);
    }
    if (node.target === shownTarget) btn.setAttribute("aria-current", "true");
    btn.addEventListener("click", () => postBoard(node.target));
    row.append(btn);
    li.append(row);
    if (kids.length && !closed.has(node.target)) {
      const ul = document.createElement("ul");
      for (const child of kids) addBoard(child, ul);
      li.append(ul);
    }
    list.append(li);
  }
  function renderBoards() {
    treeRoot.replaceChildren();
    if (boards) addBoard(boards, treeRoot);
  }
  function renderCrumbs() {
    crumbs.replaceChildren();
    const path = [];
    const find = (node, acc) => {
      if (!node || typeof node.target !== "string") return false;
      const next = acc.concat(node);
      if (node.target === shownTarget) {
        for (const item of next) path.push(item);
        return true;
      }
      const kids = Array.isArray(node.children) ? node.children : [];
      for (const child of kids) if (find(child, next)) return true;
      return false;
    };
    if (boards) find(boards, []);
    path.forEach((node, index) => {
      if (index) {
        const sep = document.createElement("span");
        sep.className = "sep";
        sep.textContent = "/";
        crumbs.append(sep);
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = boardText(node);
      btn.addEventListener("click", () => postBoard(node.target));
      crumbs.append(btn);
    });
  }
  function placeLinks(links) {
    hotspots.replaceChildren();
    if (!Array.isArray(links)) return;
    for (const link of links) {
      if (!link || typeof link.target !== "string") continue;
      if (![link.x, link.y, link.w, link.h].every((n) => typeof n === "number" && isFinite(n))) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "hotspot";
      b.style.left = (link.x * 100) + "%";
      b.style.top = (link.y * 100) + "%";
      b.style.width = (link.w * 100) + "%";
      b.style.height = (link.h * 100) + "%";
      b.setAttribute("aria-label", link.target ? "Board " + link.target : "Root board");
      b.addEventListener("mousedown", (e) => e.stopPropagation());
      b.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        postBoard(link.target);
      });
      hotspots.append(b);
    }
  }
  function setBoards(next) {
    boards = next && typeof next === "object" ? next : null;
    renderBoards();
    renderCrumbs();
  }
  boardToggle.addEventListener("click", () => {
    const collapsed = boardsPanel.classList.toggle("collapsed");
    boardToggle.setAttribute("aria-expanded", String(!collapsed));
    boardToggle.textContent = collapsed ? "Show" : "Hide";
    boardToggle.title = collapsed ? "Show boards" : "Hide boards";
    if (mode === "fit") apply();
  });

  function sendView() {
    api.postMessage({ type: "view", view: { mode, zoom, x: viewport.scrollLeft, y: viewport.scrollTop } });
  }
  function report(wait) {
    clearTimeout(reportTimer);
    reportTimer = 0;
    if (wait) reportTimer = setTimeout(sendView, 120);
    else sendView();
  }
  function whenReady(run) {
    if (size) run();
    else pending.push(run);
  }
  function apply() {
    if (!size) return;
    if (mode === "fit") zoom = V.fitZoom(viewport.clientWidth, viewport.clientHeight, size.w, size.h, MARGIN);
    img.style.width = size.w * zoom + "px";
    img.style.height = size.h * zoom + "px";
    zoomLabel.textContent = V.formatZoom(zoom);
    buttons.fit.setAttribute("aria-pressed", String(mode === "fit"));
    buttons.out.disabled = zoom <= V.ZOOM_MIN;
    buttons.in.disabled = zoom >= V.ZOOM_MAX;
  }
  function setZoom(next, pointer) {
    whenReady(() => {
      const old = zoom;
      mode = "manual";
      zoom = V.clampZoom(next);
      const at = pointer || { x: viewport.clientWidth / 2, y: viewport.clientHeight / 2 };
      const left = viewport.scrollLeft, top = viewport.scrollTop;
      apply();
      viewport.scrollLeft = V.anchoredScroll(left, at.x, old, zoom);
      viewport.scrollTop = V.anchoredScroll(top, at.y, old, zoom);
      report(false);
    });
  }
  function fit() {
    whenReady(() => {
      mode = "fit";
      apply();
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
      report(false);
    });
  }
  function perform(action) {
    whenReady(() => {
      if (action.type === "zoom") setZoom(V.stepZoom(zoom, action.dir));
      else if (action.type === "actual") setZoom(1);
      else if (action.type === "fit") fit();
      else if (action.type === "scroll") { viewport.scrollBy(action.dx, action.dy); report(true); }
    });
  }
  function setSaveEnabled() { buttons.save.disabled = !hasSvg; }

  buttons.out.addEventListener("click", () => perform({ type: "zoom", dir: -1 }));
  buttons.in.addEventListener("click", () => perform({ type: "zoom", dir: 1 }));
  buttons.actual.addEventListener("click", () => perform({ type: "actual" }));
  buttons.fit.addEventListener("click", () => perform({ type: "fit" }));
  buttons.refresh.addEventListener("click", () => api.postMessage({ type: "refresh" }));
  buttons.save.addEventListener("click", () => { if (hasSvg) api.postMessage({ type: "save" }); });

  img.draggable = false;
  img.addEventListener("dragstart", (e) => e.preventDefault());
  img.addEventListener("click", () => {
    if (panned) { panned = false; return; }
    perform(mode === "fit" ? { type: "actual" } : { type: "fit" });
  });
  viewport.addEventListener("scroll", () => report(true));
  viewport.addEventListener("wheel", (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const box = viewport.getBoundingClientRect();
    setZoom(V.wheelZoom(zoom, e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY), { x: e.clientX - box.left, y: e.clientY - box.top });
  }, { passive: false });
  viewport.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    viewport.focus();
    const start = { x: e.clientX, y: e.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
    let moved = false;
    const move = (ev) => {
      const dx = ev.clientX - start.x, dy = ev.clientY - start.y;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      moved = true;
      viewport.classList.add("panning");
      viewport.scrollLeft = start.left - dx;
      viewport.scrollTop = start.top - dy;
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      viewport.classList.remove("panning");
      if (moved) panned = true;
      setTimeout(() => { panned = false; }, 0);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  });
  document.addEventListener("keydown", (e) => {
    const action = V.keyAction(e);
    if (!action) return;
    e.preventDefault();
    lastKey = { action, at: Date.now() };
    perform(action);
  });
  window.addEventListener("resize", () => { if (mode === "fit") apply(); });

  function show(m) {
    if (size) report(false);
    const token = ++seq;
    const next = new Image();
    next.onload = () => {
      if (token !== seq) return;
      const left = viewport.scrollLeft, top = viewport.scrollTop;
      size = { w: m.width > 0 ? m.width : next.naturalWidth || 300, h: m.height > 0 ? m.height : next.naturalHeight || 150 };
      const view = !restored ? V.cleanView(m.view) : null;
      restored = true;
      if (view) { mode = view.mode; if (view.mode === "manual") zoom = view.zoom; }
      img.src = next.src;
      hasSvg = true;
      setSaveEnabled();
      viewport.hidden = false;
      empty.hidden = true;
      viewport.className = "";
      msg.className = "";
      msg.textContent = "";
      apply();
      viewport.scrollLeft = view ? view.x : left;
      viewport.scrollTop = view ? view.y : top;
      const queued = pending.splice(0, pending.length);
      for (const run of queued) run();
      if (!queued.length) report(false);
    };
    next.onerror = () => {
      if (token !== seq) return;
      msg.className = "error";
      msg.textContent = "The preview could not display this diagram.";
    };
    next.src = "data:image/svg+xml;base64," + m.base64;
  }

  window.addEventListener("message", (event) => {
    const m = event.data;
    if (!m || typeof m !== "object") return;
    if (m.type === "svg" && typeof m.base64 === "string") {
      if (Object.prototype.hasOwnProperty.call(m, "boards")) setBoards(m.boards);
      if (typeof m.board === "string") applyNav(m.board, m.canBack);
      placeLinks(m.links);
      show(m);
    } else if (m.type === "boards") {
      setBoards(m.boards);
      if (typeof m.board === "string") applyNav(m.board, m.canBack);
    }
    else if (m.type === "error" && typeof m.text === "string") {
      msg.className = "error";
      msg.textContent = m.text;
      viewport.classList.add("stale");
      if (viewport.hidden) { empty.hidden = false; empty.textContent = "No diagram to show yet."; }
    } else if (m.type === "note" && typeof m.text === "string") {
      seq++;
      hasSvg = false;
      size = null;
      setSaveEnabled();
      msg.className = "";
      msg.textContent = "";
      viewport.hidden = true;
      empty.hidden = false;
      empty.textContent = m.text;
    } else if (m.type === "busy") {
      status.textContent = m.on ? "Rendering..." : "";
    } else if (m.type === "zoom" && typeof m.action === "string") {
      const map = { in: { type: "zoom", dir: 1 }, out: { type: "zoom", dir: -1 }, actual: { type: "actual" }, fit: { type: "fit" } };
      const action = map[m.action];
      if (!action) return;
      if (m.source === "keybinding" && lastKey && Date.now() - lastKey.at < 400 && V.sameAction(lastKey.action, action)) return;
      perform(action);
    }
  });
  setSaveEnabled();
  // Ready means this document can receive messages. VS Code 1.85 flushes messages it queued
  // during load on the load event, or after 200ms if it missed that event. Say ready then,
  // once, so the diagram is sent to a frame that is actually listening.
  let saidReady = false;
  function sayReady() {
    if (saidReady) return;
    saidReady = true;
    api.postMessage({ type: "ready" });
  }
  window.addEventListener("load", sayReady);
  setTimeout(sayReady, 200);
`;

/**
 * The page never contains diagram data. The SVG arrives by message and is shown as an img with a data: URI,
 * so script inside a diagram cannot run, and the CSP allows only this page's own nonce'd style and script.
 * WebAssembly runs in the extension host's worker, not in this page, so the page does not allow wasm-unsafe-eval or worker-src.
 * Messages carry text that is set with textContent, never as HTML. The page cannot write files: Save SVG
 * and Refresh are requests to the extension.
 */
export function previewHtml(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${previewCsp(nonce)}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>d2t preview</title>
<style nonce="${nonce}">${PAGE_CSS}</style>
</head>
<body>
<div id="toolbar" role="toolbar" aria-label="Preview">
  <button id="board-back" type="button" title="Previous board" aria-label="Previous board" disabled>Back</button>
  <button id="zoom-out" type="button" title="Zoom out (Ctrl/Cmd and -)" aria-label="Zoom out">&minus;</button>
  <span id="zoom" aria-label="Zoom level">100%</span>
  <button id="zoom-in" type="button" title="Zoom in (Ctrl/Cmd and +)" aria-label="Zoom in">+</button>
  <button id="fit" type="button" title="Fit to window (F)" aria-pressed="true">Fit</button>
  <button id="actual" type="button" title="Actual size, 100% (Ctrl/Cmd and 0)">100%</button>
  <span class="gap"></span>
  <span id="status" role="status"></span>
  <button id="refresh" type="button" title="Render again and re-read imported .d2 files">Refresh</button>
  <button id="save" type="button" title="Save the diagram as an SVG file" disabled>Save SVG</button>
</div>
<div id="workspace">
<aside id="boards" aria-label="Boards">
  <div id="boards-head">
    <span id="boards-title">Boards</span>
    <button id="board-toggle" type="button" aria-expanded="true" aria-controls="board-tree" title="Hide boards">Hide</button>
  </div>
  <ul id="board-tree"></ul>
</aside>
<div id="maincol">
<nav id="crumbs" aria-label="Board"></nav>
<div id="msg" role="status"></div>
<div id="viewport" tabindex="0" hidden aria-label="Diagram. Drag to pan. Arrow keys scroll."><div id="stage"><div id="frame"><img id="img" alt="Diagram preview"><div id="hotspots"></div></div></div></div>
<div id="empty">Rendering...</div>
</div>
</div>
<script nonce="${nonce}">${PAGE_JS}</script>
</body>
</html>
`;
}
