/**
 * The packaged renderer keeps one WASM worker whose linear memory only grows,
 * and each worker reserves about 8 GiB plus a 2 GiB guard (measured on Linux
 * as VmSize). This drives the same reuse path the extension uses.
 * Without the package installed, the test skips. The root CI job installs it.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { reuseEngine } from "./d2-session.ts";
import type { WasmD2 } from "./render-wasm.ts";

const entry = fileURLToPath(new URL("../editors/vscode/node_modules/@d2lang/d2/dist/node-esm/index.js", import.meta.url));

function sample(): { vmKB: number; rssKB: number } | undefined {
  if (!existsSync("/proc/self/status")) return undefined;
  const text = readFileSync("/proc/self/status", "utf8");
  const pick = (name: string) => Number(new RegExp("^" + name + ":\\s+(\\d+)", "m").exec(text)?.[1]);
  return { vmKB: pick("VmSize"), rssKB: pick("VmRSS") };
}

test("a few hundred renders keep one WASM instance and a bounded RSS", async (t) => {
  if (!existsSync(entry)) {
    t.skip("@d2lang/d2 is not installed");
    return;
  }
  const mod = (await import(pathToFileURL(entry).href)) as { D2: new () => WasmD2 };
  let opened = 0;
  let engine!: ReturnType<typeof reuseEngine>;
  engine = reuseEngine((onDead) => {
    opened += 1;
    if (engine.instances() !== 0) throw new Error(`worker opened while ${engine.instances()} were still live`);
    const raw = new mod.D2();
    let noted = false;
    const wrapped: WasmD2 = {
      renderSVG: (input, options) => raw.renderSVG(input, options),
      format: raw.format ? (source) => raw.format!(source) : undefined,
      validate: raw.validate ? (input, options) => raw.validate!(input, options) : undefined,
      async dispose() {
        const stopped = raw.dispose();
        if (!noted) {
          noted = true;
          onDead(Promise.resolve(stopped).then(() => undefined, () => undefined));
        }
        await stopped;
      },
    };
    return Promise.resolve(wrapped);
  }, 8);

  const source = "a -> b: hello\n";
  try {
    await engine.renderSVG(source);
    const first = sample();
    let peakVm = first?.vmKB ?? 0;
    const rssAt = new Map<number, number>();
    for (let i = 2; i <= 96; i++) {
      await engine.renderSVG(source);
      const now = sample();
      if (!now) continue;
      peakVm = Math.max(peakVm, now.vmKB);
      if (i === 8 || i === 96) rssAt.set(i, now.rssKB);
      if (first && now.vmKB - first.vmKB > 2 * 1024 * 1024) {
        throw new Error(`VmSize grew by ${Math.round((now.vmKB - first.vmKB) / 1024)} MiB, a second WASM instance`);
      }
    }
    assert.equal(engine.instances(), 1);
    assert.ok(opened >= 96 / 8, `expected the worker to be recycled, opened ${opened}`);
    assert.ok(opened <= 96 / 8 + 1, `opened ${opened} workers`);
    const early = rssAt.get(8);
    const late = rssAt.get(96);
    if (early !== undefined && late !== undefined) {
      const growth = late - early;
      assert.ok(growth < 350 * 1024, `RSS grew ${Math.round(growth / 1024)} MiB across recycled renders`);
    }
    const during = sample();
    await engine.release();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(engine.instances(), 0);
    const after = sample();
    if (during && after) {
      assert.ok(during.vmKB - after.vmKB > 4 * 1024 * 1024, `releasing the worker did not drop VmSize (${during.vmKB} -> ${after.vmKB})`);
    }
    console.log(JSON.stringify({ opened, firstVmKB: first?.vmKB, peakVmKB: peakVm, rssAt8KB: early, rssAt96KB: late, duringVmKB: during?.vmKB, afterVmKB: after?.vmKB }));
  } finally {
    await engine.release();
  }
});
