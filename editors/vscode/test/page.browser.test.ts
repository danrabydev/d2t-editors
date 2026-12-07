import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { applyColorScheme, previewHtml } from "../src/preview-core.ts";

/**
 * Drives the real preview page in headless Chrome over the DevTools protocol, with a stand-in for
 * acquireVsCodeApi. It needs a Chrome binary, so it runs only when D2T_CHROME names one.
 */
const chromePath = process.env.D2T_CHROME;
const W = 2000;
const H = 1500;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}"><style>.bg{fill:#ffffff}@media screen and (prefers-color-scheme:dark){.bg{fill:#102030}}</style><rect class="bg" width="${W}" height="${H}"/></svg>`;
const b64 = (text: string) => Buffer.from(text).toString("base64");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let chrome: ChildProcess;
let dir: string;
let ws: WebSocket;
let nextId = 0;
const pending = new Map<number, (value: { result?: { result?: { value?: unknown }; exceptionDetails?: unknown } }) => void>();

const send = (method: string, params: object = {}) =>
  new Promise<{ result?: { result?: { value?: unknown }; exceptionDetails?: unknown } }>((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });

async function evaluate<T>(expression: string): Promise<T> {
  const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  assert.equal(reply.result?.exceptionDetails, undefined, JSON.stringify(reply.result?.exceptionDetails));
  return reply.result?.result?.value as T;
}

interface Snap {
  w: number;
  h: number;
  sl: number;
  st: number;
  label: string;
  fit: boolean;
  save: boolean;
  vw: number;
  vh: number;
  hidden: boolean;
}
const snap = async () =>
  JSON.parse(
    await evaluate<string>(`(() => { const i = document.getElementById("img"), v = document.getElementById("viewport");
      return JSON.stringify({ w: parseFloat(i.style.width), h: parseFloat(i.style.height), sl: v.scrollLeft, st: v.scrollTop,
        label: document.getElementById("zoom").textContent, fit: document.getElementById("fit").getAttribute("aria-pressed") === "true",
        save: document.getElementById("save").disabled, vw: v.clientWidth, vh: v.clientHeight, hidden: v.hidden }); })()`),
  ) as Snap;
const posts = async () => JSON.parse(await evaluate<string>("JSON.stringify(window.__posts)")) as { type: string; view?: { mode: string; zoom: number } }[];
const click = (id: string) => evaluate(`document.getElementById("${id}").click()`);
const deliver = (message: object) => evaluate(`window.postMessage(${JSON.stringify(message)}, "*")`);
const showSvg = async (extra: object = {}, text = svg, width = W, height = H) => {
  await deliver({ type: "svg", base64: b64(text), width, height, ...extra });
  await sleep(400);
};
const CTRL = 2;
async function key(k: string, modifiers = 0, code = k) {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, modifiers });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, modifiers });
  await sleep(80);
}
const wheel = async (deltaY: number, modifiers = 0) => {
  await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 400, y: 300, deltaX: 0, deltaY, modifiers });
  await sleep(150);
};

async function load() {
  await send("Page.navigate", { url: pathToFileURL(join(dir, "page.html")).href });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await sleep(100);
    try {
      if ((await posts()).some((message) => message.type === "ready")) return;
    } catch {
      // The new document is not evaluable until navigation finishes.
    }
  }
  throw new Error("preview page did not say ready");
}

before(async () => {
  if (!chromePath) return;
  dir = mkdtempSync(join(tmpdir(), "d2t-page-"));
  writeFileSync(join(dir, "page.html"), previewHtml("testnonce"));
  chrome = spawn(
    chromePath,
    ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0", `--user-data-dir=${join(dir, "profile")}`, "--window-size=900,640", "about:blank"],
    { stdio: "ignore" },
  );
  const portFile = join(dir, "profile", "DevToolsActivePort");
  for (let i = 0; i < 300 && !existsSync(portFile); i++) await sleep(100);
  const port = readFileSync(portFile, "utf8").split("\n")[0];
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
  ws = new WebSocket(targets.find((t) => t.type === "page")?.webSocketDebuggerUrl as string);
  await new Promise((resolve) => (ws.onopen = resolve));
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 900, height: 640, deviceScaleFactor: 1, mobile: false });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "window.__posts = []; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__posts.push(m) });" });
  await load();
}, { timeout: 60_000 });

after(() => {
  try {
    ws?.close();
  } catch {}
  chrome?.kill();
  if (dir) setTimeout(() => rmSync(dir, { recursive: true, force: true }), 500).unref();
});

const browser = { skip: !chromePath, timeout: 30_000 };

test("page: it says ready, and Save SVG is disabled until there is a diagram", browser, async () => {
  assert.ok((await posts()).some((m) => m.type === "ready"));
  assert.equal((await snap()).save, true);
  await showSvg();
  const s = await snap();
  assert.equal(s.save, false);
  assert.ok(s.fit && s.w <= s.vw && s.h <= s.vh, "the first render fits the window");
});

test("page: toolbar, Ctrl/Cmd keys, F and the 100% and Fit buttons", browser, async () => {
  await click("zoom-in");
  let s = await snap();
  assert.equal(s.fit, false);
  const z1 = s.w / W;
  await key("=", CTRL, "Equal");
  assert.ok((await snap()).w / W > z1 * 1.2, "Ctrl+= zooms in");
  await key("-", CTRL, "Minus");
  assert.ok(Math.abs((await snap()).w / W - z1) < 0.01, "Ctrl+- zooms out");
  await key("0", CTRL, "Digit0");
  s = await snap();
  assert.ok(Math.abs(s.w - W) < 1 && s.label === "100%", "Ctrl+0 is actual size");
  await key("f", 0, "KeyF");
  assert.ok((await snap()).fit, "F fits");
  await click("actual");
  assert.ok(Math.abs((await snap()).w - W) < 1);
  await click("fit");
  assert.ok((await snap()).fit);
  await click("zoom-out");
  assert.equal((await snap()).fit, false);
});

test("page: a click on the diagram toggles Fit and 100%", browser, async () => {
  await click("fit");
  await click("img");
  assert.ok(Math.abs((await snap()).w - W) < 1);
  await click("img");
  assert.ok((await snap()).fit);
});

test("page: Ctrl/Cmd and the wheel zoom, and a plain wheel scrolls", browser, async () => {
  await click("actual");
  await wheel(-240, CTRL);
  assert.ok((await snap()).w > W * 1.3, "wheel up zooms in");
  await wheel(240, CTRL);
  assert.ok(Math.abs((await snap()).w - W) < 5, "wheel down zooms out");
  const before = await snap();
  await wheel(120);
  const after = await snap();
  assert.equal(after.w, before.w);
  assert.ok(after.st > before.st, "a plain wheel scrolls");
});

test("page: the arrow keys scroll, and dragging pans without toggling zoom", browser, async () => {
  await click("actual");
  await evaluate('document.getElementById("viewport").scrollTo(0, 0)');
  await key("ArrowDown", 0, "ArrowDown");
  await key("ArrowRight", 0, "ArrowRight");
  let s = await snap();
  assert.deepEqual([s.sl, s.st], [48, 48]);
  await key("ArrowUp", 0, "ArrowUp");
  await key("ArrowLeft", 0, "ArrowLeft");
  s = await snap();
  assert.deepEqual([s.sl, s.st], [0, 0]);
  await evaluate('document.getElementById("viewport").scrollTo(600, 600)');
  await sleep(50);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: 500, y: 400, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 450, y: 350, button: "left" });
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 420, y: 320, button: "left" });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 420, y: 320, button: "left", clickCount: 1 });
  await sleep(100);
  s = await snap();
  assert.deepEqual([s.sl, s.st], [680, 680], "dragging by 80 pans by 80");
  assert.ok(Math.abs(s.w - W) < 1, "a drag is not a click");
});

test("page: zoom and scroll survive a live refresh, even to a different size", browser, async () => {
  await click("actual");
  await click("zoom-in");
  await evaluate('document.getElementById("viewport").scrollTo(150, 90)');
  await sleep(50);
  const before = await snap();
  await showSvg();
  const after = await snap();
  assert.deepEqual([after.w, after.label, after.sl, after.st], [before.w, before.label, before.sl, before.st]);
  await showSvg({}, svg, W / 2, H / 2);
  const smaller = await snap();
  assert.ok(Math.abs(smaller.w / (W / 2) - before.w / W) < 0.01, "the zoom factor is kept");
});

test("page: an error dims the last diagram, and the next good render clears it", browser, async () => {
  await deliver({ type: "error", text: "d2: boom" });
  await sleep(100);
  const info = JSON.parse(
    await evaluate<string>(`JSON.stringify({ text: document.getElementById("msg").textContent, stale: document.getElementById("viewport").classList.contains("stale"), hidden: document.getElementById("viewport").hidden })`),
  );
  assert.deepEqual(info, { text: "d2: boom", stale: true, hidden: false });
  assert.equal((await snap()).save, false, "an earlier good render can still be saved");
  await showSvg();
  const cleared = JSON.parse(await evaluate<string>(`JSON.stringify({ text: document.getElementById("msg").textContent, stale: document.getElementById("viewport").classList.contains("stale") })`));
  assert.deepEqual(cleared, { text: "", stale: false });
});

test("page: a keybinding echo is ignored once, a later one and a command zoom apply", browser, async () => {
  await key("=", CTRL, "Equal");
  const afterKey = (await snap()).w;
  await deliver({ type: "zoom", action: "in", source: "keybinding" });
  await sleep(100);
  assert.equal((await snap()).w, afterKey, "the same press reaching the page twice zooms once");
  await sleep(500);
  await deliver({ type: "zoom", action: "in", source: "keybinding" });
  await sleep(100);
  assert.ok((await snap()).w > afterKey);
  await deliver({ type: "zoom", action: "fit", source: "command" });
  await sleep(100);
  assert.ok((await snap()).fit);
});

test("page: Refresh and Save SVG are requests to the extension, and the view is reported", browser, async () => {
  await click("zoom-out");
  await sleep(300);
  await click("refresh");
  await click("save");
  const sent = await posts();
  assert.ok(sent.some((m) => m.type === "refresh"));
  assert.ok(sent.some((m) => m.type === "save"));
  const view = sent.filter((m) => m.type === "view").pop();
  assert.equal(view?.view?.mode, "manual");
});

test("page: a templates-only note hides the diagram and disables Save SVG", browser, async () => {
  await deliver({ type: "note", text: "templates only" });
  await sleep(100);
  const s = await snap();
  assert.equal(s.hidden, true);
  assert.equal(s.save, true);
});

test("page: a saved view is restored on a fresh load", browser, async () => {
  await load();
  await showSvg({ view: { mode: "manual", zoom: 1.5, x: 120, y: 80 } });
  const s = await snap();
  assert.ok(Math.abs(s.w / W - 1.5) < 0.01);
  assert.deepEqual([s.sl, s.st], [120, 80]);
});

test("page: d2's dark rules follow the VS Code theme, not the operating system", browser, async () => {
  const pixel = (text: string) =>
    evaluate<string>(`new Promise((resolve) => { const im = new Image(); im.onload = () => { const c = document.createElement("canvas"); c.width = 10; c.height = 10;
      const x = c.getContext("2d"); x.drawImage(im, 0, 0, 10, 10); resolve(JSON.stringify([...x.getImageData(1, 1, 1, 1).data])); };
      im.src = "data:image/svg+xml;base64,${b64(text)}"; })`);
  assert.deepEqual(JSON.parse(await pixel(applyColorScheme(svg, true))).slice(0, 3), [16, 32, 48]);
  assert.deepEqual(JSON.parse(await pixel(applyColorScheme(svg, false))).slice(0, 3), [255, 255, 255]);
});

test("page: a zoom that arrives before the diagram decodes is applied when the image loads", browser, async () => {
  await load();
  await deliver({ type: "zoom", action: "actual", source: "command" });
  await deliver({ type: "zoom", action: "in", source: "command" });
  const fresh = svg.replace("<svg ", '<svg data-once="zoom-before-decode" ');
  await deliver({ type: "svg", base64: b64(fresh), width: W, height: H });
  let width = 0;
  for (let i = 0; i < 40 && !(width > W * 1.2); i++) {
    width = (await snap()).w;
    if (!(width > W * 1.2)) await sleep(50);
  }
  assert.ok(Math.abs(width / W - 1.25) < 0.02, `queued zoom applied, width ${width}`);
  const view = (await posts()).filter((m) => m.type === "view").pop();
  assert.equal(view?.view?.mode, "manual");
  assert.equal(view?.view?.zoom, 1.25);
});
