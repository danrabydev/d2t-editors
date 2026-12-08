/**
 * Render editors/vscode/CHEATSHEET.md to docs/d2t-cheatsheet.pdf.
 * Uses headless Chrome over the DevTools protocol, the same browser the
 * preview page tests drive. Set D2T_CHROME to the binary, or leave google-chrome
 * on PATH.
 *
 *   npm run cheatsheet:pdf
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const source = join(repo, "editors/vscode/CHEATSHEET.md");
const dest = join(repo, "docs/d2t-cheatsheet.pdf");

function findChrome(): string {
  const fromEnv = process.env.D2T_CHROME;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"]) {
    const found = spawnSync("bash", ["-lc", `command -v ${name}`], { encoding: "utf8" });
    const path = found.stdout.trim();
    if (found.status === 0 && path) return path;
  }
  throw new Error("Set D2T_CHROME to a Chrome or Chromium binary, or install google-chrome.");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function inline(text: string): string {
  const parts = text.split("`");
  return parts
    .map((part, index) => (index % 2 === 1 ? `<code>${escapeHtml(part)}</code>` : formatInline(escapeHtml(part))))
    .join("");
}

function formatInline(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, href: string) => {
      const url = /^(?:[a-z]+:|#)/i.test(href) ? href : `https://github.com/danrabydev/d2t-editors/blob/main/editors/vscode/${href}`;
      return `<a href="${url}">${label}</a>`;
    })
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

function splitRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && line[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (line[i] === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += line[i];
  }
  if (current.trim()) cells.push(current.trim());
  if (cells[0] === "") cells.shift();
  if (cells[cells.length - 1] === "") cells.pop();
  return cells;
}

function isRule(line: string): boolean {
  return /^\|\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(line);
}

function renderMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim() || line.trim().startsWith("<!--")) {
      i++;
      continue;
    }
    if (line.startsWith("```")) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").startsWith("```")) {
        body.push(lines[i] ?? "");
        i++;
      }
      i++;
      blocks.push(`<pre>${escapeHtml(body.join("\n"))}</pre>`);
      continue;
    }
    if (line.startsWith("|")) {
      const rows: string[][] = [];
      let header = true;
      while (i < lines.length && (lines[i] ?? "").startsWith("|")) {
        const row = lines[i] ?? "";
        i++;
        if (isRule(row)) {
          header = false;
          continue;
        }
        rows.push(splitRow(row));
        if (rows.length > 1) header = false;
      }
      const [head, ...body] = rows;
      const headHtml = (head ?? []).map((cell) => `<th>${inline(cell)}</th>`).join("");
      const bodyHtml = (header ? [] : body)
        .map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join("")}</tr>`)
        .join("");
      const first = header ? "" : `<tr>${headHtml}</tr>`;
      blocks.push(`<table><thead>${header ? `<tr>${headHtml}</tr>` : first}</thead><tbody>${header ? "" : bodyHtml}</tbody></table>`);
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      blocks.push(`<h${level}>${inline(heading[2] ?? "")}</h${level}>`);
      i++;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && (lines[i] ?? "").trim() && !(lines[i] ?? "").startsWith("|") && !/^#{1,3}\s/.test(lines[i] ?? "")) {
      para.push(lines[i] ?? "");
      i++;
    }
    blocks.push(`<p>${inline(para.join(" "))}</p>`);
  }
  return blocks.join("\n");
}

function pageHtml(markdown: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>d2t cheatsheet</title>
<style>
  @page { size: letter; margin: 0.4in 0.46in; }
  * { box-sizing: border-box; }
  html { font: 8pt/1.25 "Liberation Sans", "Nimbus Sans", sans-serif; color: #1c1c1c; }
  body { margin: 0; }
  h1 { font-size: 15pt; line-height: 1.05; margin: 0 0 2pt; }
  h2 { font-size: 9.5pt; margin: 6pt 0 2pt; padding-bottom: 1pt; border-bottom: 0.6pt solid #c8c8c8; break-after: avoid; }
  p { margin: 0 0 3pt; }
  table { width: 100%; border-collapse: collapse; margin: 0 0 1pt; }
  th, td { border: 0.4pt solid #d5d5d5; padding: 1px 3px; vertical-align: top; text-align: left; }
  th { background: #f3f3f3; font-weight: 600; }
  code, pre { font-family: "Liberation Mono", "Nimbus Mono PS", ui-monospace, monospace; font-size: 7.4pt; }
  pre { margin: 0 0 3pt; white-space: pre-wrap; }
  a { color: inherit; text-decoration: none; }
</style>
</head>
<body>
${renderMarkdown(markdown)}
</body>
</html>`;
}

interface CdpResult {
  result?: { data?: string };
  error?: { message?: string };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function printPdf(htmlPath: string, chromePath: string, profile: string): Promise<Buffer> {
  const chrome: ChildProcess = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  try {
    const portFile = join(profile, "DevToolsActivePort");
    for (let i = 0; i < 300 && !existsSync(portFile); i++) await sleep(100);
    if (!existsSync(portFile)) throw new Error("Chrome did not open a DevTools port");
    const port = readFileSync(portFile, "utf8").split("\n")[0];
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const url = targets.find((target) => target.type === "page")?.webSocketDebuggerUrl;
    if (!url) throw new Error("Chrome did not expose a page target");
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("DevTools socket failed"));
    });
    let nextId = 0;
    const pending = new Map<number, (value: CdpResult) => void>();
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number } & CdpResult;
      if (message.id != null) pending.get(message.id)?.(message);
    };
    const send = (method: string, params: object = {}) =>
      new Promise<CdpResult>((resolve) => {
        const id = ++nextId;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    await send("Page.enable");
    const navigated = send("Page.navigate", { url: pathToFileURL(htmlPath).href });
    await navigated;
    await sleep(200);
    const printed = await send("Page.printToPDF", {
      printBackground: true,
      displayHeaderFooter: false,
      preferCSSPageSize: true,
      paperWidth: 8.5,
      paperHeight: 11,
      marginTop: 0.4,
      marginBottom: 0.4,
      marginLeft: 0.46,
      marginRight: 0.46,
    });
    ws.close();
    if (!printed.result?.data) throw new Error(printed.error?.message ?? "Chrome did not return a PDF");
    return Buffer.from(printed.result.data, "base64");
  } finally {
    chrome.kill();
    await sleep(200);
  }
}

const dir = mkdtempSync(join(tmpdir(), "d2t-cheatsheet-"));
try {
  const htmlPath = join(dir, "cheatsheet.html");
  writeFileSync(htmlPath, pageHtml(readFileSync(source, "utf8")));
  const pdf = await printPdf(htmlPath, findChrome(), join(dir, "profile"));
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, pdf);
  const pages = pdf.toString("latin1").match(/\/Count\s+(\d+)/);
  console.log(`wrote ${dest} (${pdf.length} bytes, ${pages?.[1] ?? "?"} pages)`);
} finally {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Chrome can still be releasing the profile directory. The PDF is already written.
  }
}
