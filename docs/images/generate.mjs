#!/usr/bin/env node
/**
 * Rebuild the README feature images in docs/images.
 *
 *   node docs/images/generate.mjs
 *
 * Renders with this repo's compiler and d2 0.11.0 (D2_BIN, .tools/d2, or d2
 * on PATH). Screenshots use Chrome (D2T_CHROME or google-chrome). pngquant
 * is optional. Sources live in docs/images/src. Demo frames are extracted
 * from docs/d2t-demo.gif. The file-icon image reads the SVGs in
 * editors/vscode/icons.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const flag = "--experimental-strip-types";
if (!process.execArgv.includes(flag)) {
  const run = spawnSync(process.execPath, [flag, fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(run.status ?? 1);
}

const { compile, collectSymbols, renameAt } = await import("../../src/compiler.ts");
const { suggest } = await import("../../src/complete.ts");
const { styledResult } = await import("../../src/styles.ts");

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const imgDir = join(root, "docs/images");
const srcDir = join(imgDir, "src");
const d2bin = process.env.D2_BIN || (existsSync(join(root, ".tools/d2")) ? join(root, ".tools/d2") : "d2");
const chromeBin = process.env.D2T_CHROME || "google-chrome";

const LH = 24;
const FONT = 16;
const PAD = 10;
const CAP = 36;
const MAX_W = 1000;

const readFile = (file) => {
  try {
    return { ok: true, text: readFileSync(file, "utf8") };
  } catch {
    return { ok: false, reason: "missing" };
  }
};

function esc(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const KEYWORDS = new Set(
  "shape style direction label icon tooltip link near constraint class classes vars layers scenarios steps grid-rows grid-columns grid-gap vertical-gap horizontal-gap stylesheet calc height width".split(" "),
);

function span(cls, text) {
  return `<span class="${cls}">${esc(text)}</span>`;
}

function highlightD2css(line) {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || /^#(\s|$)/.test(trimmed)) return span("cm", line);
  let i = 0;
  let out = "";
  const n = line.length;
  const stringAt = (quote) => {
    let j = i + 1;
    let body = "";
    while (j < n && line[j] !== quote) {
      if (line[j] === "\\") {
        body += line.slice(j, j + 2);
        j += 2;
        continue;
      }
      body += line[j];
      j++;
    }
    const closed = j < n;
    const end = closed ? j + 1 : j;
    let painted = "";
    let k = 0;
    while (k < body.length) {
      const hex = /^#(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3,4})\b/.exec(body.slice(k));
      if (hex) {
        painted += span("hex", hex[0]);
        k += hex[0].length;
        continue;
      }
      if (body.startsWith("${", k)) {
        const stop = body.indexOf("}", k + 2);
        const to = stop < 0 ? body.length : stop + 1;
        painted += span("va", body.slice(k, to));
        k = to;
        continue;
      }
      let m = k + 1;
      while (m < body.length && !body.startsWith("${", m) && body[m] !== "#") m++;
      painted += span("st", body.slice(k, m));
      k = m;
    }
    out += span("st", quote) + painted + (closed ? span("st", quote) : "");
    i = end;
  };
  while (i < n) {
    const c = line[i];
    if (line.startsWith("//", i)) {
      out += span("cm", line.slice(i));
      break;
    }
    if (c === "#" && (i + 1 === n || line[i + 1] === " " || line[i + 1] === "\t")) {
      out += span("cm", line.slice(i));
      break;
    }
    if (c === '"' || c === "'") {
      stringAt(c);
      continue;
    }
    if (c === "#" && /[A-Za-z_]/.test(line[i + 1] ?? "")) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.-]/.test(line[j] ?? "")) j++;
      out += span("sel", line.slice(i, j));
      i = j;
      continue;
    }
    if (c === "." && /[A-Za-z_]/.test(line[i + 1] ?? "")) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_-]/.test(line[j] ?? "")) j++;
      out += span("cl", line.slice(i, j));
      i = j;
      continue;
    }
    const arrow = line.startsWith("<->", i) ? "<->" : line.startsWith("->", i) ? "->" : line.startsWith("<-", i) ? "<-" : line.startsWith("--", i) ? "--" : "";
    if (arrow) {
      out += span("op", arrow);
      i += arrow.length;
      continue;
    }
    if (c === ">" || c === "*") {
      out += span("op", c);
      i++;
      continue;
    }
    if ("{}:,()".includes(c)) {
      out += esc(c);
      i++;
      continue;
    }
    if (c === "[") {
      const index = /^\[(\*|\d+)\]/.exec(line.slice(i));
      if (index) {
        out += esc("[") + span("nu", index[1]) + esc("]");
        i += index[0].length;
        continue;
      }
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
      const word = line.slice(i, k);
      const tail = line.slice(k);
      const seenColon = line.slice(0, i).includes(":");
      if (/^(true|false|null)$/.test(word)) out += span("kw", word);
      else if (!seenColon && (/^\s*:/.test(tail) || word.includes("."))) out += span("pr", word);
      else if (seenColon) out += span("st", word);
      else out += span("id", word);
      i = k;
      continue;
    }
    out += esc(c);
    i++;
  }
  return out;
}

function highlight(line, lang) {
  if (lang === "d2css") return highlightD2css(line);
  let i = 0;
  let out = "";
  const n = line.length;
  while (i < n) {
    const c = line[i];
    const cssHash = lang === "d2css" && c === "#" && /[A-Za-z_.]/.test(line[i + 1] ?? "");
    if (c === "#" && !cssHash && line[i - 1] !== "$") {
      out += span("cm", line.slice(i));
      break;
    }
    if ((c === '"' || c === "'") && !cssHash) {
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
    if (c === "|" && lang !== "d2css") {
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
    if (c === "$" && (line[i + 1] === "#" || /[A-Za-z_]/.test(line[i + 1] ?? ""))) {
      let j = i + 1;
      while (j < n && /[#A-Za-z0-9_.-]/.test(line[j] ?? "")) j++;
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
    if (c === "#" && cssHash) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.-]/.test(line[j] ?? "")) j++;
      out += span("sel", line.slice(i, j));
      i = j;
      continue;
    }
    if (c === "." && /[A-Za-z_]/.test(line[i + 1] ?? "")) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_-]/.test(line[j] ?? "")) j++;
      out += span("cl", line.slice(i, j));
      i = j;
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
  } else if (raw.startsWith("||calc")) {
    out += span("st", "||") + span("kw", "calc");
    i = 6;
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
    if (/[A-Za-z_]/.test(raw[i] ?? "")) {
      let j = i + 1;
      while (j < raw.length && /[A-Za-z0-9_]/.test(raw[j] ?? "")) j++;
      const word = raw.slice(i, j);
      out += raw[j] === "(" || KEYWORDS.has(word) ? span("kw", word) : span("st", word);
      i = j;
      continue;
    }
    let j = i + 1;
    while (j < raw.length && raw[j] !== "$" && !/[A-Za-z_]/.test(raw[j] ?? "")) j++;
    out += span("st", raw.slice(i, j));
    i = j;
  }
  return out;
}

function linesOf(text) {
  return text.replace(/\n$/, "").split("\n");
}

function codeWidth(text) {
  const longest = Math.max(8, ...linesOf(text).map((line) => line.length));
  return Math.ceil(longest * FONT * 0.62) + 56;
}

function markedHtml(text, lang, marks) {
  const lines = linesOf(text);
  let offset = 0;
  return lines
    .map((line, index) => {
      const start = offset;
      offset += line.length + 1;
      const cuts = new Set([0, line.length]);
      const carets = [];
      for (const mark of marks) {
        if (mark.cls === "caret" && mark.at >= start && mark.at <= start + line.length) carets.push(mark.at - start);
        const a = Math.max(0, mark.start - start);
        const b = Math.min(line.length, mark.end - start);
        if (mark.end > mark.start && a < b) {
          cuts.add(a);
          cuts.add(b);
        }
      }
      for (const at of carets) cuts.add(at);
      const pts = [...cuts].sort((a, b) => a - b);
      let html = "";
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        if (carets.includes(a)) html += '<span class="caret"></span>';
        const mark = marks.find((item) => item.end > item.start && item.start - start <= a && item.end - start >= b);
        if (mark?.cls === "slot") html += `<span class="rename">${esc(mark.text)}</span>`;
        else {
          const chunk = highlight(line.slice(a, b), lang);
          html += mark ? `<span class="${mark.cls}">${chunk}</span>` : chunk;
        }
      }
      if (carets.includes(line.length)) html += '<span class="caret"></span>';
      return `<div class="row"><span class="ln">${index + 1}</span><span class="code">${html || " "}</span></div>`;
    })
    .join("");
}

function editor(name, text, lang = "d2t", marks = [], extra = "", minWidth = 0) {
  const width = Math.max(minWidth, codeWidth(text));
  const height = 28 + 8 + linesOf(text).length * LH + 10;
  const html = `<section class="pane" style="width:${width}px"><header>${esc(name)}</header><div class="body">${markedHtml(text, lang, marks)}${extra}</div></section>`;
  return { html, width, height };
}

function widgetTop(text, offset) {
  const lineIndex = text.slice(0, offset).split("\n").length - 1;
  return 28 + 6 + (lineIndex + 1) * LH + 2;
}

const CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; background: #14120f; }
  body { font-family: Inter, "Noto Sans", sans-serif; color: #d4d4d4; }
  .cap { height: ${CAP}px; display: flex; align-items: center; gap: 8px; padding: 0 14px; background: #1c1917; color: #f6f1e7; font-size: 15px; font-weight: 640; }
  .cap i { width: 8px; height: 8px; border-radius: 99px; background: #c4552a; display: block; }
  .panes { display: flex; gap: 8px; padding: ${PAD}px; align-items: stretch; }
  .col { display: flex; flex-direction: column; gap: 8px; }
  .pane { display: flex; flex-direction: column; background: #1e1e1e; border: 1px solid #2d2a26; border-radius: 8px; overflow: hidden; position: relative; }
  header, .cellh { height: 28px; flex: none; display: flex; align-items: center; padding: 0 10px; background: #252526; color: #cccccc; font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 13px; }
  .body { position: relative; padding: 6px 0 8px; }
  .row { display: flex; align-items: center; height: ${LH}px; font-family: "JetBrains Mono", ui-monospace, monospace; font-size: ${FONT}px; white-space: pre; color: #d4d4d4; }
  .ln { flex: none; width: 36px; text-align: right; padding-right: 10px; color: #6e7681; }
  .cm { color: #6A9955; } .st { color: #CE9178; } .kw { color: #C586C0; }
  .fn { color: #DCDCAA; font-weight: 700; } .id { color: #4EC9B0; } .pr, .va { color: #9CDCFE; }
  .nu { color: #B5CEA8; } .op { color: #569CD6; } .sel, .cl, .hex { color: #D7BA7D; }
  .err { text-decoration: underline wavy #f14c4c; text-underline-offset: 3px; }
  .warn { text-decoration: underline wavy #cca700; text-underline-offset: 3px; }
  .hit { background: rgba(173, 214, 255, 0.28); border-radius: 2px; }
  .renamed { background: rgba(63, 185, 80, 0.28); border-radius: 2px; }
  .caret { display: inline-block; width: 1px; height: 16px; background: #aeafad; margin: 0 0 -2px; vertical-align: text-bottom; }
  .preview { background: #fff; }
  .preview .stage { margin: auto; display: flex; align-items: center; justify-content: center; padding: 12px; }
  .preview svg, .preview svg svg { width: 100%; height: 100%; display: block; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .cell { background: #fff; border-radius: 8px; overflow: hidden; border: 1px solid #2d2a26; display: flex; flex-direction: column; }
  .cell .stage { flex: 1; display: flex; align-items: center; justify-content: center; padding: 8px; background: #fff; }
  .cell svg, .cell svg svg { width: 100%; height: 100%; display: block; }
  .suggest { position: absolute; z-index: 2; min-width: 280px; background: #252526; border: 1px solid #454545; box-shadow: 0 4px 16px rgba(0,0,0,.45); font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 13px; }
  .suggest .item { display: flex; gap: 8px; align-items: baseline; padding: 4px 10px; color: #cccccc; }
  .suggest .item.on { background: #04395e; color: #ffffff; }
  .suggest .k { flex: none; width: 16px; color: #dcdcaa; }
  .suggest .k.sn { color: #569cd6; }
  .suggest .d { margin-left: auto; padding-left: 16px; color: #8b8b8b; font-family: Inter, "Noto Sans", sans-serif; font-size: 12px; }
  .suggest .desc { display: block; padding: 0 10px 6px 34px; color: #9d9d9d; font-family: Inter, "Noto Sans", sans-serif; font-size: 12px; }
  .problems { background: #252526; border-top: 1px solid #2d2a26; }
  .problems h2 { margin: 0; padding: 6px 12px; font-size: 12px; font-weight: 600; color: #cccccc; letter-spacing: 0.02em; }
  .problems .pr { display: flex; gap: 10px; align-items: baseline; padding: 4px 12px 4px 10px; font-family: Inter, "Noto Sans", sans-serif; font-size: 13px; white-space: nowrap; }
  .badge { flex: none; font-size: 11px; font-weight: 700; text-transform: lowercase; }
  .badge.error { color: #f14c4c; } .badge.warning { color: #cca700; }
  .loc { margin-left: auto; color: #8b8b8b; font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 12px; white-space: nowrap; }
  .rename { display: inline-block; background: #3c3c3c; border: 1px solid #007fd4; border-radius: 2px; box-shadow: 0 0 0 1px #007fd4; font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 16px; color: #ffffff; padding: 0 4px; line-height: 20px; }
  .pv { background: #1e1e1e; color: #cccccc; }
  .pv .bar { height: 34px; display: flex; gap: 4px; align-items: center; padding: 0 8px; border-bottom: 1px solid #2b2b2b; font-family: Inter, "Noto Sans", sans-serif; font-size: 13px; }
  .pv button { font: inherit; color: #cccccc; background: #3a3d41; border: 1px solid transparent; border-radius: 2px; padding: 2px 8px; }
  .pv button.on { outline: 1px solid #007fd4; }
  .pv .zoom { min-width: 3.2em; text-align: center; font-variant-numeric: tabular-nums; }
  .pv .gap { flex: 1; }
  .pv .bar { overflow: visible; }
  .pv .stage { margin: auto; display: flex; align-items: center; justify-content: center; padding: 12px 16px 16px; }
  .pv svg, .pv svg svg { width: 100%; height: 100%; display: block; }
  .icons { display: flex; gap: 8px; padding: 10px; }
  .expl { width: 220px; border-radius: 8px; overflow: hidden; border: 1px solid #2d2a26; font-family: Inter, "Noto Sans", sans-serif; font-size: 13px; }
  .expl.dark { background: #252526; color: #cccccc; }
  .expl.light { background: #f3f3f3; color: #3b3b3b; }
  .exh { height: 28px; display: flex; align-items: center; padding: 0 12px; font-size: 11px; letter-spacing: 0.06em; }
  .expl.dark .exh { color: #bbbbbb; }
  .expl.light .exh { color: #6e6e6e; }
  .folder, .file { display: flex; align-items: center; gap: 6px; height: 22px; padding-right: 8px; }
  .folder { padding-left: 8px; }
  .file { padding-left: 22px; }
  .file svg { width: 16px; height: 16px; flex: none; }
  .twist { width: 16px; text-align: center; opacity: 0.8; }
`;

function page(title, inner, width) {
  return `<!doctype html><meta charset="utf-8"><style>${CSS}html,body{height:auto}</style><body data-ready="1" style="width:${width}px"><div class="cap"><i></i>${esc(title)}</div>${inner}</body>`;
}

function fitSvg(svg, w, h) {
  const tagged = svg.replace(/<svg\b/, '<svg style="width:100%;height:100%"');
  return `<div class="stage" style="width:${w}px;height:${h}px">${tagged}</div>`;
}

function viewBox(svg) {
  const m = /viewBox="0 0 ([0-9.]+) ([0-9.]+)"/.exec(svg);
  if (!m) throw new Error("svg has no viewBox");
  return { w: Math.ceil(Number(m[1])), h: Math.ceil(Number(m[2])) };
}

function compileFile(rel) {
  const filename = join(srcDir, rel);
  const source = readFileSync(filename, "utf8");
  const result = styledResult(compile(source, { banner: false, filename, readFile }), { filename, source, readFile });
  if (!result.ok) {
    throw new Error(`${rel} failed: ${result.diagnostics.map((d) => d.message).join("; ")}\n${result.d2}`);
  }
  return { source, result, filename };
}

function renderSvg(d2, salt, target = "") {
  const dir = mkdtempSync(join(tmpdir(), "d2t-img-"));
  const d2Path = join(dir, "in.d2");
  const svgPath = join(dir, "out.svg");
  writeFileSync(d2Path, d2.endsWith("\n") ? d2 : `${d2}\n`);
  const run = spawnSync(
    d2bin,
    ["--layout", "elk", "--pad", "16", "--theme", "0", "--no-xml-tag", "--omit-version", "--salt", salt, "--target", target, d2Path, svgPath],
    { encoding: "utf8" },
  );
  if (run.status !== 0 || !existsSync(svgPath)) {
    throw new Error(`d2 failed for ${salt} ${target}\n${run.stdout}\n${run.stderr}`);
  }
  const svg = readFileSync(svgPath, "utf8");
  rmSync(dir, { recursive: true, force: true });
  for (const bad of ["/agent", "/home/", "/tmp", "/Users", "ubuntu"]) {
    if (svg.includes(bad)) throw new Error(`render ${salt} contains ${bad}`);
  }
  return svg;
}

function mustPaint(svg, needles, label) {
  const plain = svg.replace(/data:font\/woff2;base64,[A-Za-z0-9+/=]+/g, "");
  for (const needle of needles) {
    if (!plain.includes(needle)) throw new Error(`${label} is missing ${needle}`);
  }
}

function sideBySide(title, editors, diagram, alt) {
  const codeW = Math.max(...editors.map((item) => item.width));
  const codeH = editors.reduce((sum, item) => sum + item.height, 0) + (editors.length - 1) * 8;
  const box = viewBox(diagram.svg);
  const room = MAX_W - codeW - PAD * 3 - 24;
  let scale = Math.min(1, room / box.w, 640 / box.h);
  let mode = "row";
  if (16 * scale < 14) {
    scale = Math.min(1, 640 / box.w, 640 / box.h);
    mode = "stack";
  }
  const dw = Math.round(box.w * scale);
  const dh = Math.round(box.h * scale);
  const preview = `<section class="pane preview"><header>${esc(diagram.label)}</header>${fitSvg(diagram.svg, dw, dh)}</section>`;
  const codes = `<div class="col">${editors.map((item) => item.html).join("")}</div>`;
  let width;
  let height;
  let inner;
  if (mode === "row") {
    width = codeW + dw + 24 + PAD * 3;
    height = CAP + Math.max(codeH, dh + 28) + PAD * 2;
    inner = `<div class="panes">${codes}${preview}</div>`;
  } else {
    width = Math.max(codeW, dw + 24) + PAD * 2;
    height = CAP + codeH + dh + 28 + PAD * 3;
    inner = `<div class="panes" style="flex-direction:column">${codes}${preview}</div>`;
  }
  return shot(title, inner, width, height, alt);
}

function shot(title, inner, width, height, alt) {
  return { title, html: page(title, inner, width, height), width, height, alt };
}

const catalog = [];

function buildDiagrams() {
  const jobs = [];
  const take = (rel, salt, needles, target = "") => {
    const { source, result } = compileFile(rel);
    const svg = renderSvg(result.d2, salt, target);
    mustPaint(svg, needles, salt);
    const file = join(imgDir, `${salt}.svg`);
    writeFileSync(file, svg.endsWith("\n") ? svg : `${svg}\n`);
    return { source, svg, file };
  };

  const stable = take("stable-ids.d2t", "stable-ids", [">Application<", ">Authentication<", ">reads<"]);
  jobs.push(["stable-ids.png", "Stable ids", sideBySide("Stable ids", [editor("stable-ids.d2t", stable.source)], { svg: stable.svg, label: "Render" }, "Comma keys nest Authentication under API, and the reads connection still reaches Database.")]);

  const before = take("relocate-before.d2t", "relocate-before", [">Application<", ">Database<", ">reads<"]);
  const after = take("relocate-after.d2t", "relocate-after", [">Application<", ">Database<", ">reads<"]);
  const left = editor("relocate-before.d2t", before.source);
  const right = editor("relocate-after.d2t", after.source);
  const bBox = viewBox(before.svg);
  const aBox = viewBox(after.svg);
  const dw = Math.max(bBox.w, aBox.w);
  const row = (ed, svg, box) => `<div class="panes" style="padding-bottom:0">${ed.html}<section class="pane preview"><header>Render</header>${fitSvg(svg, dw, Math.round(box.h * (dw / box.w)))}</section></div>`;
  const relW = Math.max(left.width, right.width) + dw + 24 + PAD * 3;
  const relH = CAP + left.height + right.height + bBox.h + aBox.h + PAD * 3;
  jobs.push(["relocate.png", "Move a shape", shot("Change the parent. The connection stays api -> db", `${row(left, before.svg, bBox)}${row(right, after.svg, aBox)}`, relW, relH, "Database sits beside API when its parent is app, and inside API when its parent is api. Both connections say api to db.")]);

  const plain = take("templates-before.d2t", "templates-before", [">Web<", ">API<", ">Database<"]);
  const templ = take("templates.d2t", "templates", ["#c4552a", ">Web<", ">calls<"]);
  jobs.push(["templates.png", "Templates", sideBySide("Templates", [editor("templates.d2t", templ.source)], { svg: templ.svg, label: "Render" }, "One service template is called on Web, API, and Database, and each shape renders as a filled hexagon.")]);
  const pb = viewBox(plain.svg);
  const pa = viewBox(templ.svg);
  const cmpW = pb.w + pa.w + 48 + PAD * 3;
  const cmpH = CAP + Math.max(pb.h, pa.h) + 28 + PAD * 2;
  const cmp = `<div class="panes"><section class="pane preview"><header>Before</header>${fitSvg(plain.svg, pb.w, pb.h)}</section><section class="pane preview"><header>After [[service]]</header>${fitSvg(templ.svg, pa.w, pa.h)}</section></div>`;
  jobs.push(["templates-before-after.png", "Templates", shot("Same labels and connections", cmp, cmpW, cmpH, "The same three shapes before the template, as plain boxes, and after [[service]], as filled hexagons.")]);

  const args = take("template-args.d2t", "template-args", ["#2266aa", "#c4552a", ">hits<", ">reads<"]);
  jobs.push(["template-args.png", "Template arguments", sideBySide("Template arguments", [editor("template-args.d2t", args.source)], { svg: args.svg, label: "Render" }, "One link template draws the hits edge in blue and the reads edge in orange from the arguments.")]);

  const calcs = take("calcs.d2t", "calcs", ["#0e1e2e", "#da7751", "#f7f5f2", ">API<"]);
  jobs.push(["calcs.png", "Variables and calculations", sideBySide("Variables and calculations", [editor("calcs.d2t", calcs.source)], { svg: calcs.svg, label: "Render" }, "darken, contrast, and lighten set the fills and the stroke. A missing name defaults the API width to 200.")]);

  const imported = take("imports/app.d2t", "imports", ["#17324d", "#f6d7b0", ">API<", ">Database<"]);
  const shapes = readFileSync(join(srcDir, "imports/shapes.d2t"), "utf8");
  const app = readFileSync(join(srcDir, "imports/app.d2t"), "utf8");
  jobs.push(["imports.png", "Imports", sideBySide("Imports", [editor("shapes.d2t", shapes), editor("app.d2t", app)], { svg: imported.svg, label: "Render" }, "app.d2t spreads shapes.d2t, calls its templates, and renders a hexagon API and a stacked Database.")]);

  const sheet = take("styles/app.d2t", "styles-stylesheet", ["#c4552a", "#f6d7b0", "#2266aa"]);
  const css = readFileSync(join(srcDir, "styles/theme.d2css"), "utf8");
  const sheetSrc = readFileSync(join(srcDir, "styles/app.d2t"), "utf8");
  jobs.push(["styles-stylesheet.png", "Stylesheet", sideBySide("Stylesheet", [editor("theme.d2css", css, "d2css"), editor("app.d2t", sheetSrc)], { svg: sheet.svg, label: "Render" }, "theme.d2css fills the hexagon and the cylinder and paints the queries edge.")]);

  const inline = take("styles/inline.d2t", "styles-inline", ["#ffcc00", "#f6d7b0", "#2266aa", ">API<"]);
  jobs.push(["styles-inline.png", "Inline styles", sideBySide("Inline styles", [editor("inline.d2t", inline.source)], { svg: inline.svg, label: "Render" }, "A $cylinder rule and a stylesheet block fill the shapes and color the queries edge.")]);

  const boards = compileFile("styles/boards.d2t");
  const boardSpecs = [
    ["root", "", [">API<", ">DB<", "#336699"], ["Log", "Cache", "opacity:0.4"]],
    ["layers.night", "layers.night", [">Cache<", "#336699"], ["API", "DB"]],
    ["scenarios.quiet", "scenarios.quiet", [">API<", "opacity:0.4", "#336699"], ["Log"]],
    ["steps.2", "steps.2", [">API<", ">Log<", "#c4552a", "#336699"], []],
  ];
  const cells = [];
  for (const [label, target, needles, absent] of boardSpecs) {
    const svg = renderSvg(boards.result.d2, `styles-boards-${label.replace(/\./g, "-")}`, target);
    const plain = svg.replace(/data:font\/woff2;base64,[A-Za-z0-9+/=]+/g, "");
    mustPaint(plain, needles, label);
    for (const ban of absent) {
      if (plain.includes(ban)) throw new Error(`${label} unexpectedly contains ${ban}`);
    }
    writeFileSync(join(imgDir, `styles-boards-${label.replace(/\./g, "-")}.svg`), svg.endsWith("\n") ? svg : `${svg}\n`);
    const box = viewBox(svg);
    const scale = Math.min(1, 320 / box.w, 240 / box.h);
    cells.push({ label, svg, w: Math.round(box.w * scale), h: Math.round(box.h * scale) });
  }
  const gridW = Math.max(...cells.map((cell) => cell.w)) * 2 + 8;
  const gridH = Math.max(cells[0].h, cells[1].h) + Math.max(cells[2].h, cells[3].h) + 28 * 2 + 8;
  const boardEd = editor("boards.d2t", boards.source);
  const grid = `<div class="grid" style="width:${gridW}px">${cells
    .map((cell) => `<section class="cell"><div class="cellh">${esc(cell.label)}</div><div class="stage" style="height:${cell.h}px">${cell.svg.replace(/<svg\b/, '<svg style="width:100%;height:100%"')}</div></section>`)
    .join("")}</div>`;
  const boardW = Math.max(boardEd.width, gridW) + PAD * 2;
  const boardH = CAP + boardEd.height + gridH + PAD * 3;
  jobs.push(["styles-boards.png", "Board styles", shot("Layers, scenarios, and steps", `<div class="panes" style="flex-direction:column">${boardEd.html}${grid}</div>`, boardW, boardH, "The circle rule paints the root and the night layer. Quiet fades API. Step 2 keeps the orange fill and adds a blue Log.")]);

  return jobs;
}

function snippetsOf(typed) {
  const dir = join(root, "editors/vscode/snippets");
  const out = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
    const table = JSON.parse(readFileSync(join(dir, file), "utf8"));
    for (const def of Object.values(table)) {
      if (typeof def.prefix === "string" && def.prefix.startsWith(typed)) out.push(def);
    }
  }
  return out;
}

function suggestBox(items, top, left, selected) {
  const rows = items
    .map((item, index) => {
      const on = index === selected ? " on" : "";
      const desc = item.description ? `<span class="desc">${esc(item.description)}</span>` : "";
      return `<div class="item${on}"><span class="k ${item.kind === "snippet" ? "sn" : ""}">${item.kind === "snippet" ? "{}" : "ƒ"}</span><span>${esc(item.label)}</span><span class="d">${esc(item.detail)}</span></div>${desc}`;
    })
    .join("");
  return `<div class="suggest" style="top:${top}px;left:${left}px">${rows}</div>`;
}

function buildEditor() {
  const jobs = [];
  const diagSrc = readFileSync(join(srcDir, "editor/diagnostics.d2t"), "utf8");
  const diag = compile(diagSrc, { banner: false, filename: join(srcDir, "editor/diagnostics.d2t"), readFile });
  if (diag.diagnostics.length < 3) throw new Error(`expected diagnostics, got ${diag.diagnostics.length}`);
  const marks = diag.diagnostics.map((item) => ({
    start: item.offset,
    end: item.offset + item.length,
    cls: item.severity === "warning" ? "warn" : "err",
  }));
  const sorted = [...diag.diagnostics].sort((a, b) => a.offset - b.offset);
  const problems = `<div class="problems"><h2>Problems</h2>${sorted
    .map(
      (item) =>
        `<div class="pr"><span class="badge ${item.severity}">${item.severity}</span><span>${esc(item.message)}</span><span class="loc">diagnostics.d2t:${item.line}:${item.column}</span></div>`,
    )
    .join("")}</div>`;
  const diagEd = editor("diagnostics.d2t", diagSrc, "d2t", marks, "", 760);
  const diagW = diagEd.width + PAD * 2;
  const diagH = CAP + diagEd.height + 28 + sorted.length * 28 + PAD * 2;
  jobs.push(["editor-diagnostics.png", "Diagnostics", shot("Diagnostics", `<div class="panes">${diagEd.html.replace("</section>", `${problems}</section>`)}</div>`, diagW, diagH, "The editor underlines a missing parent, a parent mismatch, and an extra key component, and lists them as problems.")]);

  const compSrc = readFileSync(join(srcDir, "editor/completion.d2t"), "utf8");
  const caret = compSrc.indexOf("[[") + 2;
  const items = suggest(compSrc, caret).filter((item) => item.kind === "template");
  if (items.length < 2) throw new Error(`expected template completions, got ${items.map((item) => item.label).join(",")}`);
  const compEd = editor("completion.d2t", compSrc, "d2t", [{ cls: "caret", at: caret }]);
  const widget = suggestBox(
    items.map((item) => ({ label: item.label, detail: item.detail, kind: "template" })),
    widgetTop(compSrc, caret),
    72,
    0,
  );
  const snipSrc = readFileSync(join(srcDir, "editor/snippets.d2t"), "utf8");
  const typedAt = snipSrc.indexOf("pattern");
  const snippets = snippetsOf("pattern");
  if (!snippets.some((item) => item.prefix === "pattern-service") || !snippets.some((item) => item.prefix === "pattern-link")) {
    throw new Error(`pattern snippets missing: ${snippets.map((item) => item.prefix).join(",")}`);
  }
  const snipEd = editor("snippets.d2t", snipSrc, "d2t", [{ cls: "caret", at: typedAt + "pattern".length }], "", 460);
  const snipWidget = suggestBox(
    snippets.map((item) => ({ label: item.prefix, detail: "snippet", description: item.description, kind: "snippet" })),
    widgetTop(snipSrc, typedAt),
    48,
    0,
  );
  const pairW = compEd.width + snipEd.width + PAD * 3;
  const pairH = CAP + Math.max(compEd.height, snipEd.height) + 160 + PAD * 2;
  const pair = `<div class="panes"><div style="position:relative">${compEd.html}${widget}</div><div style="position:relative">${snipEd.html}${snipWidget}</div></div>`;
  jobs.push(["editor-snippets.png", "Snippets and completion", shot("Snippets and completion", pair, pairW, pairH, "Typing [[ offers the service and store templates. Typing pattern offers the pattern-service and pattern-link snippets.")]);

  const renSrc = readFileSync(join(srcDir, "editor/rename.d2t"), "utf8");
  const symbols = collectSymbols(renSrc).filter((item) => item.symbol === "api");
  if (symbols.length < 4) throw new Error(`expected api symbols, got ${symbols.length}`);
  const renamed = renameAt(renSrc, symbols[0].offset, "gateway");
  if (!renamed.ok) throw new Error(renamed.message);
  if (renamed.source.includes("API") === false || renamed.source.includes("api")) throw new Error(`rename changed a label or missed a site:\n${renamed.source}`);
  const hits = symbols.map((item, index) =>
    index === 0
      ? { start: item.offset, end: item.offset + item.length, cls: "slot", text: "gateway" }
      : { start: item.offset, end: item.offset + item.length, cls: "hit" },
  );
  const beforeEd = editor("rename.d2t", renSrc, "d2t", hits);
  const afterMarks = [];
  let from = 0;
  while (from < renamed.source.length) {
    const at = renamed.source.indexOf("gateway", from);
    if (at < 0) break;
    afterMarks.push({ start: at, end: at + "gateway".length, cls: "renamed" });
    from = at + "gateway".length;
  }
  const afterEd = editor("after rename", renamed.source, "d2t", afterMarks);
  const renW = beforeEd.width + afterEd.width + PAD * 3 + 40;
  const renH = CAP + Math.max(beforeEd.height, afterEd.height) + 36 + PAD * 2;
  const ren = `<div class="panes">${beforeEd.html}${afterEd.html}</div>`;
  jobs.push(["editor-rename.png", "Rename", shot("Rename a stable id", ren, renW, renH, "Renaming api to gateway updates the declaration, the parent, near, and the connection. The labels stay API and Authentication.")]);

  const preview = compileFile("editor/preview.d2t");
  const svg = renderSvg(preview.result.d2, "preview");
  mustPaint(svg, ["#c4552a", ">Web<", ">API<"]);
  writeFileSync(join(imgDir, "preview.svg"), svg.endsWith("\n") ? svg : `${svg}\n`);
  const box = viewBox(svg);
  const ed = editor("preview.d2t", preview.source);
  const pvW = Math.max(520, box.w + 32);
  const pvH = box.h + 34 + 32;
  const toolbar = `<div class="bar"><button type="button">−</button><span class="zoom">100%</span><button type="button">+</button><button class="on" type="button">Fit</button><button type="button">100%</button><span class="gap"></span><button type="button">Refresh</button><button type="button">Save SVG</button></div>`;
  const pv = `<section class="pane pv" style="width:${pvW}px"><header>Preview</header>${toolbar}<div class="stage" style="height:${box.h + 32}px">${svg.replace(/<svg\b/, '<svg style="width:100%;height:100%"')}</div></section>`;
  const pvCardW = ed.width + pvW + PAD * 3;
  const pvCardH = CAP + Math.max(ed.height, pvH + 28) + PAD * 2;
  jobs.push(["editor-preview.png", "Preview", shot("Preview", `<div class="panes">${ed.html}${pv}</div>`, pvCardW, pvCardH, "The VS Code preview shows Fit, zoom, Refresh, and Save SVG beside the source and the rendered diagram.")]);

  const sheet = readFileSync(join(srcDir, "editor/highlight.d2css"), "utf8");
  const sheetEd = editor("theme.d2css", sheet, "d2css", [], "", 460);
  jobs.push(["editor-d2css.png", "D2CSS highlighting", shot("D2CSS", `<div class="panes">${sheetEd.html}</div>`, sheetEd.width + PAD * 2, CAP + sheetEd.height + PAD * 2, "A .d2css file in the dark editor: selectors, properties, quoted colors, numbers, and comments.")]);

  const icon = (name) => readFileSync(join(root, "editors/vscode/icons", name), "utf8");
  const tree = (theme) => {
    const d2t = icon(theme === "dark" ? "d2t-dark.svg" : "d2t-light.svg");
    const d2css = icon(theme === "dark" ? "d2css-dark.svg" : "d2css-light.svg");
    return `<section class="expl ${theme}"><div class="exh">${theme === "dark" ? "DARK" : "LIGHT"}</div><div class="folder"><span class="twist">v</span>style</div><div class="file">${d2t}app.d2t</div><div class="file">${d2css}theme.d2css</div></section>`;
  };
  const icons = `<div class="icons">${tree("dark")}${tree("light")}</div>`;
  jobs.push(["editor-file-icons.png", "File icons", shot("File icons", icons, 468, CAP + 120, "Explorer icons for .d2t and .d2css files, in the dark theme and the light theme.")]);

  return jobs;
}

function extractDemo() {
  const gif = join(root, "docs/d2t-demo.gif");
  const dir = mkdtempSync(join(tmpdir(), "d2t-gif-"));
  const run = spawnSync("ffmpeg", ["-y", "-i", gif, "-vsync", "0", join(dir, "f%03d.png")], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(run.stderr);
  const frames = readdirSync(dir).filter((name) => name.endsWith(".png")).sort();
  if (frames.length < 5) throw new Error(`expected gif frames, got ${frames.length}`);
  const last = readFileSync(join(dir, frames[frames.length - 1]));
  const prev = readFileSync(join(dir, frames[frames.length - 2]));
  if (!last.equals(prev)) throw new Error("the gif's last two frames differ; pick them by hand");
  const names = [
    ["f001.png", "demo-plain.png", "Plain shapes", "A column of Web, API, and DB, with the source, the compiled D2, and the render."],
    ["f002.png", "demo-templates.png", "Templates", "A template call expands to hexagon shapes in the compiled D2 and in the render."],
    ["f003.png", "demo-styles.png", "Styles", "One style rule fills the hexagons, and the compiled D2 shows the generated style block."],
    ["f004.png", "demo-calcs.png", "Calculations", "A calc darkens the fill. The compiled D2 keeps the variable, and the render uses the color."],
    ["f005.png", "demo-styles-off.png", "Styles", "Commenting out the stylesheet drops the fills. The diff shows the style block leaving the compiled D2."],
  ];
  for (const [frame, name, feature, alt] of names) {
    const from = frames.find((item) => item.endsWith(frame.slice(1)) || item === frame);
    if (!from) throw new Error(`missing gif frame ${frame}`);
    writeFileSync(join(imgDir, name), readFileSync(join(dir, from)));
    catalog.push({ file: name, feature, alt });
  }
  rmSync(dir, { recursive: true, force: true });
}

function optimize(file) {
  const before = readFileSync(file).length;
  if (!existsSync("/usr/bin/pngquant")) return before;
  const tmp = `${file}.opt.png`;
  const run = spawnSync("pngquant", ["--quality=65-92", "--speed", "1", "--force", "-o", tmp, file], { encoding: "utf8" });
  if (run.status === 0 && existsSync(tmp)) {
    const next = readFileSync(tmp);
    if (next.length < before) writeFileSync(file, next);
    rmSync(tmp, { force: true });
  }
  const size = readFileSync(file).length;
  if (size > 150 * 1024) {
    const tmp2 = `${file}.opt.png`;
    const again = spawnSync("pngquant", ["--quality=45-70", "--speed", "1", "--force", "-o", tmp2, file], { encoding: "utf8" });
    if (again.status === 0 && existsSync(tmp2)) writeFileSync(file, readFileSync(tmp2));
    rmSync(tmp2, { force: true });
  }
  return readFileSync(file).length;
}

function launchChrome() {
  const dir = mkdtempSync(join(tmpdir(), "d2t-chrome-"));
  const proc = spawn(
    chromeBin,
    ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--window-size=1400,1400", "about:blank"],
    { stdio: "ignore" },
  );
  return { dir, proc };
}

async function shootAll(pages) {
  const { dir, proc } = launchChrome();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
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
    for (const [name, feature, spec] of pages) {
      const htmlPath = join(dir, "frame.html");
      writeFileSync(htmlPath, spec.html);
      await send("Emulation.setDeviceMetricsOverride", { width: spec.width, height: Math.max(spec.height, 400) + 800, deviceScaleFactor: 2, mobile: false });
      await send("Page.navigate", { url: `file://${htmlPath}` });
      const deadline = Date.now() + 8000;
      for (;;) {
        const reply = await send("Runtime.evaluate", { expression: "document.body?.dataset.ready || ''", returnByValue: true });
        if (reply.result?.result?.value === "1") break;
        if (Date.now() > deadline) throw new Error(`${name} did not paint`);
        await sleep(30);
      }
      await send("Runtime.evaluate", { expression: "document.fonts.ready", awaitPromise: true, returnByValue: true });
      const measured = await send("Runtime.evaluate", {
        expression: "JSON.stringify({w: Math.ceil(document.body.scrollWidth), h: Math.ceil(document.body.scrollHeight)})",
        returnByValue: true,
      });
      const box = JSON.parse(measured.result?.result?.value || "null");
      if (!box?.w || !box?.h) throw new Error(`${name} has no size`);
      await send("Emulation.setDeviceMetricsOverride", { width: box.w, height: box.h, deviceScaleFactor: 2, mobile: false });
      await sleep(40);
      const shot = await send("Page.captureScreenshot", {
        format: "png",
        clip: { x: 0, y: 0, width: box.w, height: box.h, scale: 1 },
        fromSurface: true,
      });
      if (!shot.result?.data) throw new Error(`${name} screenshot failed`);
      const file = join(imgDir, name);
      writeFileSync(file, Buffer.from(shot.result.data, "base64"));
      const bytes = optimize(file);
      catalog.push({ file: name, feature, alt: spec.alt, bytes, w: box.w * 2, h: box.h * 2 });
      console.log(name, box.w, "x", box.h, `${(bytes / 1024).toFixed(0)} KB`);
    }
    ws.close();
  } finally {
    proc.kill();
    await sleep(300);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Chrome can keep the profile directory open for a moment after exit.
    }
  }
}

const version = spawnSync(d2bin, ["--version"], { encoding: "utf8" });
if (version.status !== 0 || !version.stdout.includes("0.11.0")) {
  throw new Error(`d2 0.11.0 is required, got ${(version.stdout || version.stderr || "missing").trim()}`);
}

extractDemo();
for (const name of catalog.map((item) => item.file)) optimize(join(imgDir, name));
const pages = [...buildDiagrams(), ...buildEditor()];
await shootAll(pages);
console.log("\n| File | Feature | Alt | Bytes |");
console.log("| --- | --- | --- | ---: |");
for (const item of catalog) {
  const bytes = item.bytes ?? readFileSync(join(imgDir, item.file)).length;
  console.log(`| docs/images/${item.file} | ${item.feature} | ${item.alt} | ${bytes} |`);
}
