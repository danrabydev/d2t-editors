import * as fs from "node:fs";
import { cases, hooks, sleep } from "./harness.ts";
import { abs, activate, scenario, write } from "./support.ts";
import "./cases/compile.ts";
import "./cases/imports.ts";
import "./cases/editor.ts";
import "./cases/d2.ts";
import "./cases/preview.ts";
import "./cases/preview-keys.ts";

// The file watcher can take a while to start on a fresh VS Code, especially on macOS. Write a file until it is compiled.
async function waitForWatcher() {
  const deadline = Date.now() + 40_000;
  for (let i = 0; Date.now() < deadline; i++) {
    write("warmup.d2t", `warm,: Warm${i}\n`);
    await sleep(2000);
    if (fs.existsSync(abs("warmup.d2"))) break;
  }
  fs.rmSync(abs("warmup.d2t"), { force: true });
  fs.rmSync(abs("warmup.d2"), { force: true });
  await sleep(500);
}

export async function run(): Promise<void> {
  await activate();
  await waitForWatcher();
  const failures: string[] = [];
  let ran = 0;
  let skipped = 0;
  for (const c of cases) {
    if (process.env.D2T_ONLY && !c.name.includes(process.env.D2T_ONLY)) continue;
    if (c.skip || (c.only && !c.only.includes(scenario))) {
      skipped++;
      console.log(`SKIP ${c.name}`);
      continue;
    }
    ran++;
    try {
      await c.fn();
      console.log(`PASS ${c.name}`);
    } catch (err) {
      failures.push(c.name);
      console.log(`FAIL ${c.name}\n${(err as Error).stack ?? err}`);
    }
    for (const hook of hooks.afterEach) await hook();
  }
  console.log(`[${scenario}] ${ran - failures.length} passed, ${failures.length} failed, ${skipped} skipped`);
  if (failures.length) throw new Error(`${failures.length} host test(s) failed`);
}
