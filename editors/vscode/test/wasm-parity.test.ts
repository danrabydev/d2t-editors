/**
 * The bundled D2 library's format and validate against the d2 binary,
 * on the diagrams shipped with the extension.
 *
 * `@d2lang/d2` lives in the extension's node_modules. The root unit job
 * runs before that install, so this test skips until the package is present.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compile } from "../../../src/compiler.ts";
import { REQUIRE_D2, TEST_D2 } from "../../../src/d2-bin.test-util.ts";
import type { WasmD2 } from "../../../src/render-wasm.ts";
import { maskTemplateCalls, unmaskTemplateCalls } from "../../../src/templates.ts";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "node_modules", "@d2lang", "d2", "dist", "node-esm", "index.js");

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...files(full));
    else if (name.endsWith(".d2t")) out.push(full);
  }
  return out;
}

test("bundled D2 format and validate match the d2 binary on the extension examples", async (t) => {
  if (!existsSync(entry)) {
    t.skip("@d2lang/d2 is not installed");
    return;
  }
  if (!TEST_D2) {
    if (REQUIRE_D2) throw new Error("d2 is required");
    t.skip();
    return;
  }
  const mod = (await import(pathToFileURL(entry).href)) as { D2: new () => WasmD2 };
  const engine = new mod.D2();
  try {
    const examples = files(join(here, "..", "examples"));
    assert.ok(examples.length >= 10);
    for (const file of examples) {
      const source = readFileSync(file, "utf8");
      const compiled = compile(source, { filename: file, banner: false });
      if (!compiled.ok || !compiled.d2.trim() || !engine.format || !engine.validate) continue;
      const masked = maskTemplateCalls(compiled.d2);
      const fmt: { status: number | null; stdout: string } = spawnSync(TEST_D2, ["fmt", "-"], { input: masked.text, encoding: "utf8" });
      const wasm = await engine.format(masked.text);
      if (fmt.status === 0) {
        assert.equal(unmaskTemplateCalls(wasm, masked.slots, masked.sentinel), unmaskTemplateCalls(fmt.stdout ?? "", masked.slots, masked.sentinel), file);
      }
      const report = await engine.validate(compiled.d2);
      const check = spawnSync(TEST_D2, ["validate", "-"], { input: compiled.d2, encoding: "utf8" });
      if (check.status === 0) assert.equal(report.valid, true, file);
      else assert.equal(report.valid, false, file);
    }
  } finally {
    await engine.dispose();
  }
});
