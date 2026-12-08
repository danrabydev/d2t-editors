/**
 * Rebuild docs/d2t-demo.gif from scripts/demo/scenes.
 *
 * Every diagram frame is the repo compiler, the style pass, and d2.
 * Optional local tools, not npm packages: d2 0.10.x (D2_BIN or .tools/d2),
 * Chrome (D2T_CHROME or google-chrome), and ffmpeg.
 *
 *   npm run demo:gif
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "../../src/compiler.ts";
import { styledResult } from "../../src/styles.ts";
import { templateSites } from "../../src/templates.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const sceneDir = join(root, "scripts/demo/scenes");
const outGif = join(root, "docs/d2t-demo.gif");
const W = 1200;
const H = 600;
const FONT = 19;
const LH = 22;
const DIAGRAM_W = 176;

const d2bin = process.env.D2_BIN || (existsSync(join(root, ".tools/d2")) ? join(root, ".tools/d2") : "d2");
const chromeBin = process.env.D2T_CHROME || "google-chrome";

const codeH = H - 32 - 16 - 28 - 14;
const VISIBLE = Math.floor(codeH / LH);

function readScene(name) {
  return readFileSync(join(sceneDir, name), "utf8").replace(/\s+$/, "") + "\n";
}

const cache = new Map();
function build(source) {
  const key = source;
  if (cache.has(key)) return cache.get(key);
  const filename = join(sceneDir, "frame.d2t");
  const readFile = (file) => {
    try {
      return { ok: true, text: readFileSync(file, "utf8") };
    } catch {
      return { ok: false, reason: "missing" };
    }
  };
  let value;
  try {
    const result = styledResult(compile(source, { banner: false, filename, readFile }), { filename, source, readFile });
    if (!result.ok) value = null;
    else {
      const d2 = result.d2.endsWith("\n") ? result.d2 : `${result.d2}\n`;
      const dir = mkdtempSync(join(tmpdir(), "d2t-gif-"));
      const d2Path = join(dir, "f.d2");
      const svgPath = join(dir, "f.svg");
      writeFileSync(d2Path, d2);
      const run = spawnSync(d2bin, ["--layout", "elk", "--pad", "6", d2Path, svgPath], { encoding: "utf8" });
      if (run.status !== 0 || !existsSync(svgPath)) value = null;
      else {
        const svg = readFileSync(svgPath, "utf8")
          .replace(/<\?xml[^>]*>/, "")
          .replace(/preserveAspectRatio="[^"]*"/g, 'preserveAspectRatio="xMidYMid meet"');
        value = { d2, svg };
      }
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    value = null;
  }
  cache.set(key, value);
  return value;
}

const KEYWORDS = new Set(
  "shape style direction label icon tooltip link near constraint class classes vars layers scenarios steps grid-rows grid-columns grid-gap vertical-gap horizontal-gap stylesheet calc height width".split(" "),
);

function esc(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function span(cls, text) {
  return `<span class="${cls}">${esc(text)}</span>`;
}

function highlight(line) {
  let i = 0;
  let out = "";
  const n = line.length;
  while (i < n) {
    const c = line[i];
    if (c === "#" && line[i - 1] !== "$") {
      out += span("cm", line.slice(i));
      break;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      let j = i + 1;
      while (j < n && line[j] !== quote) {
        if (line[j] === "\\") j++;
        j++;
      }
      if (j < n) j++;
      out += span("st", line.slice(i, j));
      i = j;
      continue;
    }
    if (c === "|") {
      let j = i + 1;
      while (j < n && line[j] !== "|") j++;
      if (j < n) j++;
      out += highlightCalc(line.slice(i, j));
      i = j;
      continue;
    }
    if (c === "$" && line[i + 1] === "{") {
      let j = i + 2;
      while (j < n && line[j] !== "}") j++;
      if (j < n) j++;
      out += span("va", line.slice(i, j));
      i = j;
      continue;
    }
    if (c === "$" && line[i + 1] === "#") {
      let j = i + 2;
      while (j < n && /[A-Za-z0-9_.-]/.test(line[j] ?? "")) j++;
      out += span("sel", line.slice(i, j));
      i = j;
      continue;
    }
    if (line.startsWith("[[", i)) {
      const end = line.indexOf("]]", i + 2);
      const j = end < 0 ? n : end + 2;
      const inner = line.slice(i + 2, end < 0 ? n : end);
      const name = /^(\s*)([A-Za-z_][A-Za-z0-9_-]*)([\s\S]*)$/.exec(inner);
      out += esc("[[");
      if (name && !/^[0-9]+$/.test(name[2])) out += esc(name[1]) + span("fn", name[2]) + esc(name[3]);
      else out += esc(inner);
      if (end >= 0) out += esc("]]");
      i = j;
      continue;
    }
    const arrow = line.startsWith("<->", i) ? "<->" : line.startsWith("->", i) ? "->" : line.startsWith("<-", i) ? "<-" : line.startsWith("--", i) ? "--" : "";
    if (arrow) {
      out += span("op", arrow);
      i += arrow.length;
      continue;
    }
    if (/[0-9]/.test(c) && (i === 0 || !/[A-Za-z_]/.test(line[i - 1] ?? ""))) {
      let j = i;
      while (j < n && /[0-9.]/.test(line[j] ?? "")) j++;
      out += span("nu", line.slice(i, j));
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_-]/.test(line[j] ?? "")) j++;
      let k = j;
      while (line[k] === "." && /[A-Za-z_]/.test(line[k + 1] ?? "")) {
        k++;
        while (k < n && /[A-Za-z0-9_-]/.test(line[k] ?? "")) k++;
      }
      const word = line.slice(i, j);
      const tail = line.slice(k);
      if (k > j) out += span("pr", line.slice(i, k));
      else if (KEYWORDS.has(word)) out += span("kw", word);
      else if (/^\s*[,:]/.test(tail)) out += span("id", word);
      else out += esc(word);
      i = k > j ? k : j;
      continue;
    }
    if (c === "." && /[A-Za-z_]/.test(line[i + 1] ?? "")) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_-]/.test(line[j] ?? "")) j++;
      out += span("cl", line.slice(i, j));
      i = j;
      continue;
    }
    out += esc(c);
    i++;
  }
  return out;
}

function highlightCalc(raw) {
  let i = 0;
  let out = "";
  if (raw.startsWith("|calc")) {
    out += span("st", "|") + span("kw", "calc");
    i = 5;
  }
  while (i < raw.length) {
    if (raw.startsWith("${", i)) {
      let j = i + 2;
      while (j < raw.length && raw[j] !== "}") j++;
      if (j < raw.length) j++;
      out += span("va", raw.slice(i, j));
      i = j;
      continue;
    }
    if (raw[i] === '"' || raw[i] === "'") {
      const quote = raw[i];
      let j = i + 1;
      while (j < raw.length && raw[j] !== quote) j++;
      if (j < raw.length) j++;
      out += span("st", raw.slice(i, j));
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(raw[i] ?? "")) {
      let j = i + 1;
      while (j < raw.length && /[A-Za-z0-9_]/.test(raw[j] ?? "")) j++;
      const word = raw.slice(i, j);
      out += raw[j] === "(" || KEYWORDS.has(word) ? span("kw", word) : span("st", word);
      i = j;
      continue;
    }
    let j = i + 1;
    while (j < raw.length && raw[j] !== "$" && raw[j] !== '"' && raw[j] !== "'" && !/[A-Za-z_]/.test(raw[j] ?? "")) j++;
    out += span("st", raw.slice(i, j));
    i = j;
  }
  return out;
}

function linesOf(text) {
  return text.replace(/\n$/, "").split("\n");
}

function windowAt(lines, focus, rows) {
  if (lines.length <= rows) return { slice: lines, start: 0 };
  let start = Math.max(0, focus - rows + 3);
  if (start + rows > lines.length) start = lines.length - rows;
  return { slice: lines.slice(start, start + rows), start };
}

function findLine(text, needle) {
  const at = linesOf(text).findIndex((line) => line.includes(needle));
  return at < 0 ? 0 : at;
}

function diffLines(before, after) {
  const a = linesOf(before);
  const b = linesOf(after);
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "ctx", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ kind: "del", text: a[i++] });
    else out.push({ kind: "add", text: b[j++] });
  }
  while (i < n) out.push({ kind: "del", text: a[i++] });
  while (j < m) out.push({ kind: "add", text: b[j++] });
  return out;
}

const PENCIL = `<svg class="pencil" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M13.2 1.4a1 1 0 0 0-1.4 0L2.2 11V14h3l9-9a1 1 0 0 0 0-1.4l-1-1.2zM4.5 13H3.2v-1.3l6.9-6.9 1.3 1.3L4.5 13z"/></svg>`;

function codeRows(text, { focus = null, lenses = [], hover = null } = {}) {
  const lines = linesOf(text);
  const lensAt = new Map();
  for (const lens of lenses) {
    const line = text.slice(0, lens.start).split("\n").length - 1;
    const col = lens.start - (text.lastIndexOf("\n", lens.start - 1) + 1);
    const list = lensAt.get(line) ?? [];
    list.push({ ...lens, col });
    lensAt.set(line, list);
  }
  const focusLine = focus ?? lines.length - 1;
  const rows = [];
  lines.forEach((line, index) => {
    for (const lens of lensAt.get(index) ?? []) {
      rows.push({ html: `<div class="row lensrow"><span class="ln"></span><span class="code lens" style="padding-left:${lens.col}ch">${PENCIL}${esc(lens.name)}</span></div>`, focus: false });
    }
    const hot = focus != null && index >= focus && index <= focusLine ? false : false;
    rows.push({ html: `<div class="row"><span class="ln">${index + 1}</span><span class="code">${highlight(line) || " "}</span></div>`, focus: hot, index });
  });
  // Keep the caret line on screen. Lens rows sit just above their calls.
  let caret = 0;
  rows.forEach((row, i) => {
    if (row.index === focusLine) caret = i;
  });
  const view = windowAt(rows, caret, VISIBLE);
  const body = view.slice.map((row) => row.html).join("");
  const moreAbove = view.start > 0;
  const moreBelow = view.start + view.slice.length < rows.length;
  const hoverHtml =
    hover == null
      ? ""
      : `<div class="hover"><pre>${highlight(hover.expanded.replace(/\n$/, ""))}</pre></div>`;
  return `${moreAbove ? '<div class="fade top"></div>' : ""}${body}${moreBelow ? '<div class="fade bot"></div>' : ""}${hoverHtml}`;
}

function d2Rows(text, focusStart, focusEnd) {
  const lines = linesOf(text);
  const view = windowAt(lines, focusEnd ?? focusStart, VISIBLE);
  const body = view.slice
    .map((line, i) => {
      const abs = view.start + i;
      const hot = abs >= focusStart && abs <= focusEnd;
      return `<div class="row${hot ? " hot" : ""}"><span class="ln">${abs + 1}</span><span class="code">${highlight(line) || " "}</span></div>`;
    })
    .join("");
  const moreAbove = view.start > 0;
  const moreBelow = view.start + view.slice.length < lines.length;
  return `${moreAbove ? '<div class="fade top"></div>' : ""}${body}${moreBelow ? '<div class="fade bot"></div>' : ""}`;
}

function diffRows(parts) {
  const firstChange = Math.max(0, parts.findIndex((part) => part.kind !== "ctx"));
  const lead = parts.slice(Math.max(0, firstChange - 2), firstChange);
  const removed = parts.filter((part) => part.kind === "del").slice(0, 8);
  const added = parts.filter((part) => part.kind === "add");
  const slice = [...lead, ...removed, ...added].slice(0, VISIBLE);
  return slice
    .map((part) => {
      const sign = part.kind === "del" ? "-" : part.kind === "add" ? "+" : " ";
      return `<div class="row ${part.kind}"><span class="sign">${sign}</span><span class="code">${highlight(part.text) || " "}</span></div>`;
    })
    .join("");
}

const CSS = `<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; width: ${W}px; height: ${H}px; background: #14120f; overflow: hidden; }
  body { display: flex; flex-direction: column; font-family: Inter, "Noto Sans", sans-serif; }
  .cap { height: 32px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 14px; background: #1c1917; color: #f6f1e7; font-size: 15px; font-weight: 640; }
  .cap i { width: 8px; height: 8px; border-radius: 99px; background: #c4552a; display: block; }
  .panes { flex: 1; min-height: 0; display: flex; gap: 8px; padding: 8px; }
  .pane { min-width: 0; display: flex; flex-direction: column; background: #1e1e1e; border: 1px solid #2d2a26; border-radius: 8px; overflow: hidden; position: relative; }
  .codepane { flex: 1; }
  .preview { width: ${DIAGRAM_W}px; flex: none; }
  header { height: 28px; flex: none; display: flex; align-items: center; padding: 0 10px; background: #252526; color: #cccccc; font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 13px; }
  .body { flex: 1; min-height: 0; overflow: hidden; position: relative; padding-top: 4px; font-size: ${FONT}px; }
  .row { display: flex; align-items: center; height: ${LH}px; font-family: "JetBrains Mono", ui-monospace, monospace; font-size: ${FONT}px; white-space: pre; color: #d4d4d4; }
  .ln, .sign { flex: none; width: 36px; text-align: right; padding-right: 8px; color: #6e7681; }
  .sign { width: 16px; padding-right: 4px; }
  .cm { color: #6A9955; } .st { color: #CE9178; } .kw { color: #C586C0; }
  .fn { color: #DCDCAA; font-weight: 700; } .id { color: #4EC9B0; } .pr, .va { color: #9CDCFE; }
  .nu { color: #B5CEA8; } .op { color: #569CD6; } .sel, .cl { color: #D7BA7D; }
  .hot { background: rgba(196, 85, 42, 0.28); }
  .ctx { opacity: 0.45; }
  .del { background: rgba(248, 81, 73, 0.22); } .del .sign { color: #f85149; }
  .add { background: rgba(63, 185, 80, 0.22); } .add .sign { color: #3fb950; }
  .lens { color: #999999; font-size: 13px; display: inline-flex; align-items: center; gap: 4px; }
  .pencil { width: 13px; height: 13px; }
  .hover { position: absolute; right: 12px; top: 86px; z-index: 2; background: #252526; border: 1px solid #454545; border-radius: 6px; box-shadow: 0 8px 24px rgba(0,0,0,.45); padding: 4px; }
  .hover pre { margin: 0; padding: 6px 8px; background: #1e1e1e; border-radius: 4px; font-family: "JetBrains Mono", ui-monospace, monospace; font-size: ${FONT}px; line-height: 1.35; }
  .fade { position: absolute; left: 0; right: 0; height: 18px; z-index: 1; pointer-events: none; }
  .fade.top { top: 0; background: linear-gradient(#1e1e1e, transparent); }
  .fade.bot { bottom: 0; background: linear-gradient(transparent, #1e1e1e); }
  .preview .body { padding: 8px; background: #fff; display: flex; align-items: center; justify-content: center; }
  .preview svg, .preview svg svg { width: 100%; height: 100%; }
</style>`;

function page(caption, sourceHtml, midTitle, midHtml, svg) {
  const diagram = svg
    ? `<section class="pane preview"><header>Preview</header><div class="body">${svg}</div></section>`
    : `<section class="pane preview"><header>Preview</header><div class="body"></div></section>`;
  return `<!doctype html><meta charset="utf-8">${CSS}<body data-ready="1"><div class="cap"><i></i>${esc(caption)}</div><div class="panes"><section class="pane codepane"><header>app.d2t</header><div class="body">${sourceHtml}</div></section><section class="pane codepane"><header>${esc(midTitle)}</header><div class="body">${midHtml}</div></section>${diagram}</div></body>`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function launchChrome() {
  const dir = mkdtempSync(join(tmpdir(), "d2t-chrome-"));
  const proc = spawn(
    chromeBin,
    ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars", "--remote-debugging-port=0", `--user-data-dir=${dir}`, `--window-size=${W},${H}`, "about:blank"],
    { stdio: "ignore" },
  );
  const portFile = join(dir, "DevToolsActivePort");
  for (let i = 0; i < 120 && !existsSync(portFile); i++) await sleep(100);
  if (!existsSync(portFile)) throw new Error("Chrome did not open a DevTools port");
  const port = readFileSync(portFile, "utf8").split("\n")[0];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const pageTarget = targets.find((target) => target.type === "page");
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let next = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => reject(new Error(`timeout ${method}`)), 20000);
    });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  return {
    dir,
    async shoot(html, file) {
      const path = join(dir, "frame.html");
      writeFileSync(path, html);
      await send("Page.navigate", { url: `file://${path}` });
      const deadline = Date.now() + 8000;
      for (;;) {
        const reply = await send("Runtime.evaluate", { expression: "document.body?.dataset.ready || ''", returnByValue: true });
        if (reply.result?.result?.value === "1") break;
        if (Date.now() > deadline) throw new Error("page did not paint");
        await sleep(30);
      }
      await send("Runtime.evaluate", { expression: "document.fonts.ready", awaitPromise: true, returnByValue: true });
      const shot = await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: W, height: H, scale: 1 }, fromSurface: true });
      if (!shot.result?.data) throw new Error("screenshot failed");
      writeFileSync(file, Buffer.from(shot.result.data, "base64"));
    },
    close() {
      try {
        ws.close();
      } catch {}
      proc.kill();
      setTimeout(() => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {}
      }, 300);
    },
  };
}

function prefix(text, lineCount) {
  return linesOf(text).slice(0, lineCount).join("\n") + "\n";
}

function lastGood(frames) {
  for (let i = frames.length - 1; i >= 0; i--) if (frames[i].drawn) return frames[i].drawn;
  return null;
}

/** Line-by-line growth. Diagram updates only when a prefix compiles. */
function grow(caption, fromLines, toText, baseDelay, seed = null) {
  const all = linesOf(toText);
  const out = [];
  let drawn = seed;
  for (let n = fromLines; n <= all.length; n++) {
    const source = all.slice(0, n).join("\n") + "\n";
    const compiled = build(source);
    if (compiled) drawn = compiled;
    out.push({ caption, source, drawn, delay: baseDelay, focus: n - 1 });
  }
  return out;
}

const templates = readScene("templates.d2t");
const styles = readScene("styles.d2t");
const calculations = readScene("calculations.d2t");
const stylesOff = readScene("styles-off.d2t");
const templateLines = linesOf(templates);
const styleLines = linesOf(styles);
const callLine = templateLines.findIndex((line) => line.includes("[[svc]]"));
const ruleLine = templateLines.findIndex((line) => line.startsWith("stylesheet:"));
const calcShape = linesOf(calculations).findIndex((line) => line.startsWith("api:"));

const frames = [];
frames.push(...grow("Templates", callLine + 1, templates, 150));
const styleFrom = templateLines.length + 1;
frames.push(...grow("Styles", styleFrom, styles, 140, build(templates)));
frames.push(...grow("Calculations", calcShape + 1, calculations, 130));

const offLines = linesOf(stylesOff);
const commentStart = offLines.findIndex((line) => line.startsWith("# stylesheet:"));
frames.push({ caption: "Styles off", source: styles, drawn: build(styles), delay: 280, focus: styleLines.length - 1 });
for (let n = commentStart + 1; n <= offLines.length; n++) {
  const source = offLines.slice(0, n).join("\n") + "\n";
  const compiled = build(source);
  const prev = frames.at(-1);
  const drawn = compiled ?? prev?.drawn ?? null;
  frames.push({
    caption: "Styles off",
    source,
    drawn,
    delay: 110,
    focus: n - 1,
    diff: compiled && !compiled.d2.includes("# d2t stylesheet") ? diffLines(build(styles).d2, compiled.d2) : null,
  });
}

const sites = templateSites(templates);
const endTemplates = build(templates);
if (!endTemplates || !sites.length) throw new Error("templates scene did not compile");
frames.push({ caption: "CodeLens", source: templates, drawn: endTemplates, delay: 900, focus: callLine, lenses: sites, hover: null });
frames.push({ caption: "CodeLens", source: templates, drawn: endTemplates, delay: 1600, focus: callLine, lenses: sites, hover: sites[0] });

function beatBounds() {
  const bounds = [];
  let name = "";
  frames.forEach((frame, index) => {
    if (frame.caption !== name) {
      bounds.push({ caption: frame.caption, start: index, end: index });
      name = frame.caption;
    } else bounds[bounds.length - 1].end = index;
  });
  return bounds;
}

const targets = { Templates: 5000, Styles: 3500, Calculations: 3500, "Styles off": 4000, CodeLens: 4000 };
for (const beat of beatBounds()) {
  const group = frames.slice(beat.start, beat.end + 1);
  const hold = group[group.length - 1];
  const motion = group.slice(0, -1);
  const holdMs = beat.caption === "CodeLens" ? 0 : beat.caption === "Templates" ? 2200 : 1500;
  if (beat.caption === "CodeLens") {
    group[0].delay = 1100;
    group[1].delay = targets.CodeLens - 1100;
    continue;
  }
  const budget = targets[beat.caption] - holdMs;
  const sum = motion.reduce((total, frame) => total + frame.delay, 0) || 1;
  let used = 0;
  for (const frame of motion) {
    frame.delay = Math.max(90, Math.round((frame.delay * budget) / sum));
    used += frame.delay;
  }
  hold.delay = targets[beat.caption] - used;
}
const total = frames.reduce((sum, frame) => sum + frame.delay, 0);
console.log(
  "beats",
  beatBounds().map((beat) => `${beat.caption} ${frames.slice(beat.start, beat.end + 1).reduce((s, f) => s + f.delay, 0)}ms`),
  "total",
  total,
  "visible lines",
  VISIBLE,
);

function d2Focus(frame) {
  const d2 = frame.drawn?.d2 ?? "";
  if (frame.caption === "Calculations") {
    const start = findLine(d2, 'fill: "');
    return [start, findLine(d2, "tall:")];
  }
  if (frame.caption === "Styles") {
    const start = findLine(d2, "# d2t stylesheet");
    return [start, linesOf(d2).length - 1];
  }
  if (frame.caption === "CodeLens" || (frame.caption === "Templates" && frame.focus < ruleLine)) {
    const start = findLine(d2, "shape: hexagon");
    return [start, start + 1];
  }
  const start = findLine(d2, "# d2t stylesheet");
  return [start, linesOf(d2).length - 1];
}

function htmlFor(frame) {
  const sourceHtml = codeRows(frame.source, { focus: frame.focus, lenses: frame.lenses ?? [], hover: frame.hover });
  let midTitle = "app.d2";
  let mid = "";
  if (frame.diff) {
    midTitle = "app.d2  diff";
    mid = diffRows(frame.diff);
  } else if (frame.drawn) {
    const [a, b] = d2Focus(frame);
    mid = d2Rows(frame.drawn.d2, a, b);
  }
  return page(frame.caption, sourceHtml, midTitle, mid, frame.drawn?.svg ?? "");
}

const work = mkdtempSync(join(tmpdir(), "d2t-frames-"));
const chrome = await launchChrome();
const stills = new Map();
try {
  for (let i = 0; i < frames.length; i++) {
    const file = join(work, `f${String(i).padStart(3, "0")}.png`);
    await chrome.shoot(htmlFor(frames[i]), file);
    if (i === frames.length - 1 || frames[i + 1].caption !== frames[i].caption) stills.set(frames[i].caption, file);
    if (i % 10 === 0) console.log("frame", i + 1, "/", frames.length);
  }
} finally {
  chrome.close();
}

const sequence = [];
const fps = 10;
for (let i = 0; i < frames.length; i++) {
  const count = Math.max(1, Math.round(frames[i].delay / (1000 / fps)));
  for (let n = 0; n < count; n++) sequence.push(join(work, `f${String(i).padStart(3, "0")}.png`));
}
const list = sequence.map((file) => `file '${file}'\nduration ${1 / fps}`).join("\n") + `\nfile '${sequence.at(-1)}'\n`;
const listPath = join(work, "list.txt");
writeFileSync(listPath, list);
mkdirSync(dirname(outGif), { recursive: true });
const encoded = spawnSync(
  "ffmpeg",
  ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-vf", "split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=none:diff_mode=rectangle", "-loop", "0", outGif],
  { encoding: "utf8" },
);
if (encoded.status !== 0) {
  console.error(encoded.stderr);
  process.exit(1);
}
const qa = join(work, "qa");
mkdirSync(qa);
for (const [name, file] of stills) {
  const dest = join(qa, `${name.replace(/\s+/g, "-").toLowerCase()}.png`);
  spawnSync("ffmpeg", ["-y", "-i", file, "-vf", "scale=900:-1:flags=lanczos", dest], { encoding: "utf8" });
  console.log("qa", dest);
}
console.log("wrote", outGif, "bytes", (await import("node:fs")).statSync(outGif).size, "qa", qa);
