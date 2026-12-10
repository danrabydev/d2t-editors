import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import { REQUIRE_D2, TEST_D2 } from "./d2-bin.test-util.ts";
import type { ReadFile } from "./imports.ts";
import { styledResult } from "./styles.ts";

const readFile: ReadFile = (file) => {
  try {
    return { ok: true, text: readFileSync(file, "utf8") };
  } catch {
    return { ok: false, reason: "missing" };
  }
};

const direct = `vars: {
  d2-config: {
    title: "Org chart"
    description: "A hierarchy"
  }
}
org: {
  shape: hierarchy {
    orthogonal: false
  }
  style.stroke-width: 1.5
  style.fill-pattern: dots
  style.fill-pattern.color: "#336699"
}
`;

function requireD2(): string {
  if (!TEST_D2) {
    assert.ok(!REQUIRE_D2, "D2T_REQUIRE_D2=1 but no runnable d2 was found");
    return "";
  }
  const version = spawnSync(TEST_D2, ["--version"], { encoding: "utf8" });
  assert.match(`${version.stdout}\n${version.stderr}`, /0\.11\.0/, version.stdout + version.stderr);
  return TEST_D2;
}

function validate(bin: string, text: string, name: string): void {
  const file = join(mkdtempSync(join(tmpdir(), "d2t-011-")), name);
  writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
  const validated = spawnSync(bin, ["validate", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, `${text}\n${validated.stdout}\n${validated.stderr}`);
}

test("D2 0.11.0 accepts hierarchy, decimal stroke width, fill-pattern color, and diagram title", () => {
  const bin = requireD2();
  const out = compile(direct, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /shape: hierarchy \{\n\s*orthogonal: false/);
  assert.match(out.d2, /stroke-width: 1\.5/);
  assert.match(out.d2, /fill-pattern\.color: "#336699"/);
  assert.match(out.d2, /title: "Org chart"/);
  assert.match(out.d2, /description: "A hierarchy"/);
  if (!bin) return;
  validate(bin, out.d2, "direct.d2");
});

test("the same 0.11.0 fields validate when the styles come from d2css", () => {
  const bin = requireD2();
  const dir = mkdtempSync(join(tmpdir(), "d2t-011-css-"));
  const filename = join(dir, "app.d2t");
  const source = `vars: {
  d2-config: {
    title: "Org chart"
    description: "A hierarchy"
  }
}
org: Org {
  shape: hierarchy {
    orthogonal: false
  }
}
`;
  writeFileSync(filename, source);
  writeFileSync(
    join(dir, "app.d2css"),
    `#org {
  style.stroke-width: 1.5
  style.fill-pattern: dots
  style.fill-pattern.color: "#336699"
}
`,
  );
  const compiled = compile(source, { banner: false, filename, readFile });
  const styled = styledResult(compiled, { filename, source, readFile });
  assert.equal(styled.ok, true, JSON.stringify(styled.diagnostics));
  assert.match(styled.d2, /shape: hierarchy \{\n\s*orthogonal: false/);
  assert.match(styled.d2, /stroke-width: 1\.5/);
  assert.match(styled.d2, /fill-pattern\.color: "#336699"/);
  assert.match(styled.d2, /title: "Org chart"/);
  assert.match(styled.d2, /description: "A hierarchy"/);
  if (!bin) return;
  validate(bin, styled.d2, "styled.d2");
});
