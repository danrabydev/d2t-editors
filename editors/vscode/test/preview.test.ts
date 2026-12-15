import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  applyColorScheme,
  coalesceRender,
  collectD2Deps,
  type RenderSlot,
  defaultSvgPath,
  isDarkThemeKind,
  MAX_SVG_BYTES,
  oversizedSvgMessage,
  parsePageMessage,
  parseRenderError,
  previewCsp,
  previewEnv,
  previewHtml,
  renderSvg,
  resolveD2Import,
  scanD2Imports,
  svgBoardHotspots,
  svgSize,
} from "../src/preview-core.ts";
import { VIEW_EXPORTS, VIEW_JS } from "../src/preview-view.ts";

test("an SVG over 8 MB is refused with the desktop message", () => {
  assert.equal(oversizedSvgMessage(MAX_SVG_BYTES), undefined);
  assert.equal(oversizedSvgMessage(MAX_SVG_BYTES + 1), "The diagram is larger than 8 MB, so it is not previewed");
});

const REAL_D2 = process.env.D2_BIN ?? [join(process.cwd(), ".tools", "d2")].find((p) => existsSync(p));
const win = process.platform === "win32";

test("scanD2Imports finds spreads, values and quoted specs, and skips comments and strings", () => {
  const text = [
    "...@colors",
    "a: @shapes/box",
    'b: @"my file.d2"',
    "# ...@commented",
    'c: "not @quoted"',
    "d: x@y.com",
    "e: {",
    "  ...@../up",
    "}",
  ].join("\n");
  assert.deepEqual(scanD2Imports(text), ["colors", "shapes/box", "my file.d2", "../up"]);
});

test("resolveD2Import adds .d2 only when there is no .d2 extension", () => {
  const dir = resolve("/p/q");
  assert.equal(resolveD2Import("colors", dir), resolve("/p/q/colors.d2"));
  assert.equal(resolveD2Import("colors.d2", dir), resolve("/p/q/colors.d2"));
  assert.equal(resolveD2Import("../x/y", dir), resolve("/p/x/y.d2"));
});

test("collectD2Deps follows imports between .d2 files, nested directories, cycles and missing files", () => {
  const base = resolve("/ws/app");
  const files = new Map<string, string>([
    [resolve("/ws/app/a.d2"), "...@sub/b\nx: @missing\n"],
    [resolve("/ws/app/sub/b.d2"), "...@../a\n...@c\n"],
    [resolve("/ws/app/sub/c.d2"), "k: v\n"],
  ]);
  const deps = collectD2Deps("...@a\n", base, (file) => files.get(file));
  assert.deepEqual(
    deps.sort(),
    [resolve("/ws/app/a.d2"), resolve("/ws/app/missing.d2"), resolve("/ws/app/sub/b.d2"), resolve("/ws/app/sub/c.d2")].sort(),
  );
});

test("collectD2Deps is bounded", () => {
  const lines = Array.from({ length: 500 }, (_, i) => `...@f${i}`).join("\n");
  assert.ok(collectD2Deps(lines, resolve("/p"), () => undefined).length <= 100);
  const chain = (file: string) => {
    const n = Number(/f(\d+)\.d2$/.exec(file)?.[1]);
    return Number.isFinite(n) ? `...@f${n + 1}\n` : undefined;
  };
  assert.ok(collectD2Deps("...@f0\n", resolve("/p"), chain).length <= 100);
});

test("parseRenderError reads d2's compile error and maps it to the generated text", () => {
  const one = parseRenderError('err: failed to compile -: -:2:10: unknown shape "nope"\n');
  assert.equal(one.message, 'd2: generated 2:10: unknown shape "nope"');
  assert.deepEqual(one.issues, [{ line: 2, column: 10, message: 'unknown shape "nope"' }]);
  const plain = parseRenderError("err: failed to render: boom\n");
  assert.equal(plain.message, "d2: failed to render: boom");
  assert.deepEqual(plain.issues, []);
  assert.equal(parseRenderError("").message, "d2: d2 failed without a message");
});

test("the preview page has a strict CSP and never embeds diagram data", () => {
  const html = previewHtml("abc123");
  assert.ok(html.includes(`content="${previewCsp("abc123")}"`));
  const csp = previewCsp("abc123");
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes("img-src data:"));
  assert.ok(!csp.includes("unsafe-inline") && !csp.includes("unsafe-eval") && !csp.includes("http"));
  assert.equal([...html.matchAll(/<script/g)].length, 1);
  assert.ok(html.includes('<script nonce="abc123">') && html.includes('<style nonce="abc123">'));
  assert.ok(!/innerHTML|insertAdjacentHTML|eval\(/.test(html), "messages are set as text and as an <img> data URI only");
  assert.ok(html.includes("textContent"));
});

test("renderSvg runs d2 with the file's folder as the working directory", { skip: win }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-render-"));
  const spy = join(dir, "d2");
  writeFileSync(spy, '#!/bin/sh\npwd > "$0.cwd"\nprintf "%s\\n" "$@" > "$0.args"\ncat > "$0.stdin"\necho "<svg></svg>"\n');
  chmodSync(spy, 0o755);
  const work = join(dir, "My Folder");
  mkdirSync(work);
  const result = await renderSvg(spy, "a -> b\n", work);
  assert.ok(result.ok);
  const read = (ext: string) => (readdirSync(dir).includes(`d2.${ext}`) ? readFileSync(join(dir, `d2.${ext}`), "utf8") : "");
  assert.equal(read("args"), "--target\n\n-\n-\n");
  assert.equal(read("stdin"), "a -> b\n");
  assert.ok(read("cwd").trim().endsWith("My Folder"));
});

test("renderSvg against a real d2: SVG for good input, a positioned error for bad input, relative imports from cwd", { skip: !REAL_D2 || win }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-render-real-"));
  writeFileSync(join(dir, "shared.d2"), "shared: Shared\n");
  const good = await renderSvg(REAL_D2 as string, "...@shared\na -> shared\n", dir);
  assert.ok(good.ok && good.svg.includes("<svg"));
  const wrongCwd = await renderSvg(REAL_D2 as string, "...@shared\n", tmpdir());
  assert.ok(!wrongCwd.ok);
  const bad = await renderSvg(REAL_D2 as string, "x: {\n  shape: nope\n}\n", dir);
  assert.ok(!bad.ok);
  assert.match(bad.message, /generated 2:\d+: unknown shape/);
  assert.equal(bad.issues[0].line, 2);
});

test("renderSvg reports a missing binary and honours an abort", async () => {
  const missing = await renderSvg(join(tmpdir(), "d2t-nope", "d2"), "a\n", tmpdir());
  assert.ok(!missing.ok);
  const ctl = new AbortController();
  ctl.abort();
  const aborted = await renderSvg(join(tmpdir(), "d2t-nope", "d2"), "a\n", tmpdir(), ctl.signal);
  assert.ok(!aborted.ok && aborted.aborted);
});

const view = new Function(`${VIEW_JS}\nreturn ${VIEW_EXPORTS};`)() as {
  ZOOM_MIN: number;
  ZOOM_MAX: number;
  clampZoom(z: number): number;
  stepZoom(z: number, dir: number): number;
  wheelZoom(z: number, dy: number): number;
  fitZoom(vw: number, vh: number, w: number, h: number, margin: number): number;
  anchoredScroll(scroll: number, pointer: number, oldZoom: number, newZoom: number): number;
  keyAction(e: Record<string, unknown>): Record<string, unknown> | null;
  sameAction(a: unknown, b: unknown): boolean;
  formatZoom(z: number): string;
  cleanView(v: unknown): { mode: string; zoom: number; x: number; y: number } | null;
};

test("zoom steps are bounded and reversible, and the wheel zooms smoothly", () => {
  assert.equal(view.stepZoom(1, 1), 1.25);
  assert.equal(view.stepZoom(1.25, -1), 1);
  let z = 1;
  for (let i = 0; i < 40; i++) z = view.stepZoom(z, 1);
  assert.equal(z, view.ZOOM_MAX);
  for (let i = 0; i < 80; i++) z = view.stepZoom(z, -1);
  assert.equal(z, view.ZOOM_MIN);
  assert.ok(view.wheelZoom(1, -100) > 1);
  assert.ok(view.wheelZoom(1, 100) < 1);
  assert.equal(view.wheelZoom(1, 1e9), view.ZOOM_MIN);
  assert.equal(view.clampZoom(Number.NaN), 1);
  assert.equal(view.formatZoom(1.254), "125%");
});

test("fit scales the whole diagram into the window, both ways", () => {
  assert.equal(view.fitZoom(1000, 800, 2000, 400, 0), 0.5);
  assert.equal(view.fitZoom(1000, 800, 500, 1600, 0), 0.5);
  assert.equal(view.fitZoom(1000, 800, 500, 400, 0), 2);
  assert.equal(view.fitZoom(1024, 824, 1000, 800, 12), 1);
  assert.equal(view.fitZoom(1000, 800, 0, 0, 12), 1);
  assert.equal(view.fitZoom(10, 10, 5000, 5000, 12), view.ZOOM_MIN);
});

test("zooming keeps the point under the pointer still", () => {
  const before = { scroll: 300, pointer: 200 };
  const after = view.anchoredScroll(before.scroll, before.pointer, 1, 2);
  assert.equal((after + before.pointer) / 2, before.scroll + before.pointer);
  assert.equal(view.anchoredScroll(0, 0, 2, 1), 0);
  assert.equal(view.anchoredScroll(10, 400, 4, 1), 0);
});

test("keys: Ctrl/Cmd with +, =, -, 0, plus F and the arrows", () => {
  for (const mod of ["ctrlKey", "metaKey"]) {
    assert.deepEqual(view.keyAction({ key: "+", [mod]: true }), { type: "zoom", dir: 1 });
    assert.deepEqual(view.keyAction({ key: "=", [mod]: true }), { type: "zoom", dir: 1 });
    assert.deepEqual(view.keyAction({ key: "-", [mod]: true }), { type: "zoom", dir: -1 });
    assert.deepEqual(view.keyAction({ key: "_", [mod]: true }), { type: "zoom", dir: -1 });
    assert.deepEqual(view.keyAction({ key: "0", [mod]: true }), { type: "actual" });
    assert.equal(view.keyAction({ key: "a", [mod]: true }), null);
  }
  assert.equal(view.keyAction({ key: "+" }), null, "a bare + is not a zoom key");
  assert.equal(view.keyAction({ key: "=", ctrlKey: true, altKey: true }), null);
  assert.deepEqual(view.keyAction({ key: "f" }), { type: "fit" });
  assert.deepEqual(view.keyAction({ key: "ArrowLeft" }), { type: "scroll", dx: -48, dy: 0 });
  assert.deepEqual(view.keyAction({ key: "ArrowRight", shiftKey: true }), { type: "scroll", dx: 192, dy: 0 });
  assert.deepEqual(view.keyAction({ key: "ArrowUp" }), { type: "scroll", dx: 0, dy: -48 });
  assert.deepEqual(view.keyAction({ key: "ArrowDown" }), { type: "scroll", dx: 0, dy: 48 });
  assert.equal(view.keyAction({ key: "ArrowDown", ctrlKey: true }), null);
  assert.ok(view.sameAction({ type: "zoom", dir: 1 }, { type: "zoom", dir: 1 }));
  assert.ok(!view.sameAction({ type: "zoom", dir: 1 }, { type: "zoom", dir: -1 }));
  assert.ok(!view.sameAction(null, { type: "fit" }));
});

test("a saved view is cleaned before it is used", () => {
  assert.equal(view.cleanView(null), null);
  assert.deepEqual(view.cleanView({ mode: "manual", zoom: 2, x: 10, y: -5 }), { mode: "manual", zoom: 2, x: 10, y: 0 });
  assert.deepEqual(view.cleanView({ mode: "weird", zoom: "big", x: Number.NaN }), { mode: "fit", zoom: 1, x: 0, y: 0 });
  assert.equal(view.cleanView({ mode: "manual", zoom: 1000, x: 0, y: 0 })?.zoom, view.ZOOM_MAX);
});

test("messages from the page are validated, and the page can only ask", () => {
  assert.deepEqual(parsePageMessage({ type: "ready" }), { type: "ready" });
  assert.deepEqual(parsePageMessage({ type: "refresh" }), { type: "refresh" });
  assert.deepEqual(parsePageMessage({ type: "save" }), { type: "save" });
  assert.deepEqual(parsePageMessage({ type: "back" }), { type: "back" });
  assert.deepEqual(parsePageMessage({ type: "save", path: "/etc/passwd" }), { type: "save" }, "a path from the page is ignored");
  assert.deepEqual(parsePageMessage({ type: "board", target: "layers.night" }), { type: "board", target: "layers.night" });
  assert.deepEqual(parsePageMessage({ type: "board", target: "" }), { type: "board", target: "" });
  assert.deepEqual(parsePageMessage({ type: "board", target: "layers.night", path: "/tmp/x" }), { type: "board", target: "layers.night" });
  assert.equal(parsePageMessage({ type: "board", target: 1 }), null);
  assert.equal(parsePageMessage({ type: "board", target: "a\nb" }), null);
  assert.equal(parsePageMessage({ type: "board", target: "a\u2028b" }), null);
  assert.equal(parsePageMessage({ type: "board", target: "a\u2029b" }), null);
  assert.deepEqual(parsePageMessage({ type: "view", view: { mode: "manual", zoom: 2, x: 5, y: 6 } }), { type: "view", view: { mode: "manual", zoom: 2, x: 5, y: 6 } });
  assert.equal(parsePageMessage({ type: "view", view: { zoom: 0 } }), null);
  for (const bad of [null, undefined, 3, "save", [], { type: "write" }, { type: "view" }]) assert.equal(parsePageMessage(bad), null);
});

test("the page has the toolbar, and it cannot write files or load anything remote", () => {
  const html = previewHtml("n0nce");
  for (const id of ["board-back", "zoom-out", "zoom-in", "fit", "actual", "refresh", "save", "board-tree", "crumbs", "hotspots", "boards"]) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /id="save"[^>]*disabled/, "Save SVG starts disabled");
  assert.ok(!/https?:\/\//.test(html.replace(/xmlns="[^"]*"/g, "")), "no URLs in the page");
  assert.ok(!/\bsrc="(?!data:)/.test(html.replace(/<img id="img"[^>]*>/, "")), "no external src");
  assert.ok(!/fetch\(|XMLHttpRequest|WebSocket|importScripts|\.write\(|innerHTML|eval\(/.test(html));
  const script = /<script nonce="n0nce">([\s\S]*)<\/script>/.exec(html)?.[1] as string;
  assert.ok(script);
  assert.doesNotThrow(() => new Function("acquireVsCodeApi", script), "the page script parses");
  assert.equal(script.includes('postMessage({ type: "save" })'), true);
  assert.equal(script.includes('postMessage({ type: "board", target: target })'), true);
});

test("svgSize reads width and height, or the viewBox d2 writes", () => {
  assert.deepEqual(svgSize('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 268"><svg width="1" height="1">'), { width: 256, height: 268 });
  assert.deepEqual(svgSize('<svg width="120px" height="80" viewBox="0 0 1 1">'), { width: 120, height: 80 });
  assert.deepEqual(svgSize('<svg viewBox="-10 -10 40.5 20">'), { width: 40.5, height: 20 });
  assert.equal(svgSize("<svg>"), null);
  assert.equal(svgSize('<svg width="100%" height="100%">'), null);
  assert.equal(svgSize("not svg"), null);
});

test("d2's dark rules follow the VS Code color theme, and the original text is untouched", () => {
  const svg = "<style>.a{fill:#fff}@media screen and (prefers-color-scheme:dark){.a{fill:#000}}</style>";
  assert.equal(applyColorScheme(svg, true), "<style>.a{fill:#fff}@media all{.a{fill:#000}}</style>");
  assert.equal(applyColorScheme(svg, false), "<style>.a{fill:#fff}@media not all{.a{fill:#000}}</style>");
  assert.equal(applyColorScheme("<svg></svg>", true), "<svg></svg>");
  assert.equal(applyColorScheme("@media screen and ( prefers-color-scheme : dark ) {", true), "@media all{");
  assert.ok(svg.includes("prefers-color-scheme"));
  assert.deepEqual([1, 2, 3, 4].map(isDarkThemeKind), [false, true, true, false]);
});

test("Save SVG defaults to <name>.svg next to the .d2t", () => {
  assert.equal(defaultSvgPath(join("/w", "sub dir", "my.diagram.d2t")), join("/w", "sub dir", "my.diagram.svg"));
  assert.equal(defaultSvgPath(join("/w", "a.d2t")), join("/w", "a.svg"));
});

test("the preview drops every D2_ variable so d2-config in the file decides", () => {
  const clean = previewEnv({ PATH: "/bin", HOME: "/h", D2_THEME: "4", d2_layout: "elk", D2_PAD: "1", D2_SKETCH: "true", D2_BIN: "/x/d2", D2_DARK_THEME: "200", D2_CENTER: "1" });
  assert.deepEqual(clean, { PATH: "/bin", HOME: "/h" });
});

test("renderSvg passes only an empty --target and no D2_ variables, so vars d2-config is not overridden", { skip: win }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-render-env-"));
  const spy = join(dir, "d2");
  writeFileSync(spy, '#!/bin/sh\nprintf "argc=%s\\n" "$#" > "$0.log"\nprintf "arg=%s\\n" "$@" >> "$0.log"\nenv | grep -i "^D2_" >> "$0.log"\ncat > /dev/null\necho "<svg></svg>"\n');
  chmodSync(spy, 0o755);
  const saved = { ...process.env };
  Object.assign(process.env, { D2_THEME: "4", D2_LAYOUT: "elk", D2_PAD: "1", D2_SKETCH: "true", D2_DARK_THEME: "200" });
  try {
    assert.ok((await renderSvg(spy, "vars: {\n  d2-config: {\n    pad: 5\n  }\n}\nx\n", dir)).ok);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  assert.equal(readFileSync(`${spy}.log`, "utf8"), "argc=4\narg=--target\narg=\narg=-\narg=-\n");
});

test("d2-config in the file wins: theme, pad, sketch, layout and dark theme, even with D2_ variables set", { skip: !REAL_D2 || win }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-render-config-"));
  const config = (body: string) => `vars: {\n  d2-config: {\n${body}\n  }\n}\nx: X\ny: Y\nx -> y\n`;
  const box = (svg: string) => /viewBox="([^"]+)"/.exec(svg)?.[1];
  const fills = (svg: string) => [...svg.replace(/url\(data:[^)]*\)/g, "").matchAll(/fill="(#[0-9A-Fa-f]{6})"/g)].map((m) => m[1]).join(",");
  const saved = { D2_PAD: process.env.D2_PAD, D2_THEME: process.env.D2_THEME };
  const run = async (text: string) => {
    const result = await renderSvg(REAL_D2 as string, text, dir);
    assert.ok(result.ok, result.ok ? "" : result.message);
    return (result as { svg: string }).svg;
  };
  try {
    const plain = await run("x: X\ny: Y\nx -> y\n");
    const padded = await run(config("    pad: 5"));
    assert.notEqual(box(padded), box(plain), "pad from d2-config applies");
    process.env.D2_PAD = "100";
    process.env.D2_THEME = "1";
    assert.equal(box(await run(config("    pad: 5"))), box(padded), "an environment pad does not beat d2-config");
    delete process.env.D2_PAD;
    delete process.env.D2_THEME;
    assert.notEqual(fills(await run(config("    theme-id: 4"))), fills(plain), "theme-id applies");
    assert.notEqual(await run(config("    sketch: true")), plain, "sketch applies");
    assert.notEqual(box(await run(config("    layout-engine: elk"))), undefined);
    const dark = await run(config("    theme-id: 4\n    dark-theme-id: 200"));
    assert.match(dark, /prefers-color-scheme:dark/, "dark-theme-id adds d2's dark rules");
    assert.ok(!(await run(config("    theme-id: 4"))).includes("prefers-color-scheme:dark"));
    const bad = await renderSvg(REAL_D2 as string, config("    bogus: 1"), dir);
    assert.ok(!bad.ok);
    assert.match(bad.message, /not a valid config/);
    const single = "x: X\ny: Y\nx -> y\n";
    const direct = spawnSync(REAL_D2 as string, ["-", "-"], { input: single, encoding: "utf8", cwd: dir });
    assert.equal(await run(single), direct.stdout, "one board matches d2 with no --target");
    const multi = "api: API { link: layers.night }\nlayers: {\n  night: { cache: Cache }\n}\n";
    const drawn = await run(multi);
    assert.match(drawn, /API/);
    assert.equal(drawn.includes(">Cache<"), false);
    const spots = svgBoardHotspots(drawn);
    assert.ok(spots.some((spot) => spot.target === "layers.night" && spot.w > 0 && spot.h > 0), JSON.stringify(spots));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("svgBoardHotspots maps a root link through d2's nested viewBox and skips ordinary urls", () => {
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 238 85">',
    '<svg width="238" height="85" viewBox="-1 -18 238 85">',
    '<a href="root.layers.&#34;a.b&#34;" xlink:href="root.layers.&#34;a.b&#34;"><g><rect x="0" y="0" width="69" height="66"/></g></a>',
    '<a href="https://example.com"><rect x="1" y="1" width="4" height="4"/></a>',
    '<a href="root"><rect x="10" y="0" width="20" height="10"/></a>',
    "</svg></svg>",
  ].join("");
  const spots = svgBoardHotspots(svg);
  assert.deepEqual(
    spots.map((spot) => spot.target),
    ['layers."a.b"', ""],
  );
  assert.ok(Math.abs(spots[0].x - 1 / 238) < 1e-9);
  assert.ok(Math.abs(spots[0].y - 18 / 85) < 1e-9);
  assert.ok(Math.abs(spots[0].w - 69 / 238) < 1e-9);
  assert.ok(Math.abs(spots[0].h - 66 / 85) < 1e-9);
  assert.ok(Math.abs(spots[1].x - 11 / 238) < 1e-9);
  assert.ok(Math.abs(spots[1].y - 18 / 85) < 1e-9);
});

test("coalesceRender runs one follow-up for a burst and resolves when that follow-up finishes", async () => {
  const slot: RenderSlot = { queued: false };
  let active = 0;
  let max = 0;
  let runs = 0;
  const gate: { open: () => void } = { open: () => undefined };
  const first = coalesceRender(slot, async () => {
    active += 1;
    max = Math.max(max, active);
    runs += 1;
    if (runs === 1) await new Promise<void>((resolve) => {
      gate.open = resolve;
    });
    active -= 1;
  });
  const second = coalesceRender(slot, async () => {
    throw new Error("a second loop must not start");
  });
  const third = coalesceRender(slot, async () => {
    throw new Error("a second loop must not start");
  });
  assert.equal(second, first);
  assert.equal(third, first);
  assert.equal(runs, 1);
  gate.open();
  await first;
  assert.equal(runs, 2);
  assert.equal(max, 1);
  assert.equal(slot.inflight, undefined);
});

test("coalesceRender reports a rejection and still runs a follow-up queued during it", async () => {
  const slot: RenderSlot = { queued: false };
  let runs = 0;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const done = coalesceRender(slot, async () => {
    runs += 1;
    if (runs === 1) {
      await held;
      throw new Error("read failed");
    }
  });
  const again = coalesceRender(slot, async () => {
    throw new Error("a second loop must not start");
  });
  assert.equal(again, done);
  release();
  await done;
  assert.equal(runs, 2);
  assert.equal(slot.queued, false);
  assert.equal(slot.inflight, undefined);

  const lone = coalesceRender(slot, async () => {
    throw new Error("read failed");
  });
  await assert.rejects(lone, /read failed/);
  assert.equal(slot.inflight, undefined);
});
