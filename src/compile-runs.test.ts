import assert from "node:assert/strict";
import { test } from "node:test";
import { createCompileRuns } from "./compile-runs.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("an older compile that finishes last does not write", async () => {
  const runs = createCompileRuns();
  const written: string[] = [];
  const compile = async (text: string, delay: number) => {
    const signal = runs.start("file.d2t");
    await wait(delay);
    if (signal.aborted) return;
    written.push(text);
  };
  const older = compile("old", 40);
  await wait(5);
  const newer = compile("new", 5);
  await older;
  await newer;
  assert.deepEqual(written, ["new"]);
});
