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

function requireD2(): string {
  if (!TEST_D2) {
    assert.ok(!REQUIRE_D2, "D2T_REQUIRE_D2=1 but no runnable d2 was found");
    return "";
  }
  const version = spawnSync(TEST_D2, ["--version"], { encoding: "utf8" });
  assert.match(`${version.stdout}\n${version.stderr}`, /0\.12\.0/, version.stdout + version.stderr);
  return TEST_D2;
}

function validate(bin: string, text: string, name: string): void {
  const file = join(mkdtempSync(join(tmpdir(), "d2t-012-")), name);
  writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
  const validated = spawnSync(bin, ["validate", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, `${text}\n${validated.stdout}\n${validated.stderr}`);
}

test("D2 0.12.0 still accepts the 0.11 hierarchy shape, decimal stroke width, fill-pattern color, and diagram title", () => {
  const bin = requireD2();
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
  const out = compile(direct, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /shape: hierarchy \{\n\s*orthogonal: false/);
  assert.match(out.d2, /stroke-width: 1\.5/);
  assert.match(out.d2, /fill-pattern\.color: "#336699"/);
  if (!bin) return;
  validate(bin, out.d2, "legacy-hierarchy.d2");
});

test("D2 0.12.0 layout, sequence, ports, and connection endpoints compile and validate", () => {
  const bin = requireD2();
  const src = `layout: sequence
usr,: User
api,: API
f: {
  shape: edge-group { branched: true }
  yes: { usr -> api: Yes }
  no: { usr -> api: No }
}
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /yes: \{\n\s+usr -> api: Yes\n\s+\}/);
  assert.match(out.d2, /no: \{\n\s+usr -> api: No\n\s+\}/);
  assert.equal(out.d2.includes("f.yes"), false);
  if (bin) validate(bin, out.d2, "layout-sequence.d2");

  const hier = compile(`org,: Org {\n  layout: hierarchical {\n    orthogonal: false\n  }\n  a: A\n  b: B\n  a -> b\n}\n`, { banner: false });
  assert.equal(hier.ok, true, JSON.stringify(hier.diagnostics));
  assert.match(hier.d2, /layout: hierarchical/);
  if (bin) validate(bin, hier.d2, "layout-hierarchical.d2");

  const ports = compile(`orders,: Orders {\n  place: Place { shape: port }\n}\nstore,: Store\nstore -> orders.place\n`, { banner: false });
  assert.equal(ports.ok, true, JSON.stringify(ports.diagnostics));
  assert.match(ports.d2, /shape: port/);
  if (bin) validate(bin, ports.d2, "ports.d2");

  const conn = compile(`packed,: Packed\nshipped,: Shipped\ntrack,: Tracking\npacked -> shipped: Pickup\n(packed -> shipped)[0] -> track\n`, { banner: false });
  assert.equal(conn.ok, true, JSON.stringify(conn.diagnostics));
  assert.match(conn.d2, /\(packed -> shipped\)\[0\] -> track/);
  if (bin) validate(bin, conn.d2, "conn-on-conn.d2");

  const hosted = compile(`talk: {\n  a: A\n  b: B\n  a -> b: hi\n}\nc: C\ntalk.(a -> b)[0] -> c\n`, { banner: false });
  assert.equal(hosted.ok, true, JSON.stringify(hosted.diagnostics));
  assert.match(hosted.d2, /talk\.\(a -> b\)\[0\] -> c/);
  assert.equal(hosted.d2.includes("talk.a -> talk.b"), false);
  if (bin) validate(bin, hosted.d2, "hosted-conn.d2");

  const hostedIds = compile(`talk,: Talk {\n  aa,talk: A\n  bb,talk: B\n  aa -> bb: hi\n}\ncc,: C\ntalk.(aa -> bb)[0] -> cc\n`, { banner: false });
  assert.equal(hostedIds.ok, true, JSON.stringify(hostedIds.diagnostics));
  assert.match(hostedIds.d2, /talk\.\(aa -> bb\)\[0\] -> cc/);
  if (bin) validate(bin, hostedIds.d2, "hosted-conn-ids.d2");

  const quotedLayout = compile(`layout: "sequence"\nusr,: User\napi,: API\nf: {\n  shape: edge-group { branched: true }\n  yes: { usr -> api: Yes }\n  no: { usr -> api: No }\n}\n`, { banner: false });
  assert.equal(quotedLayout.ok, true, JSON.stringify(quotedLayout.diagnostics));
  assert.match(quotedLayout.d2, /yes: \{\n\s+usr -> api: Yes\n\s+\}/);
  assert.match(quotedLayout.d2, /no: \{\n\s+usr -> api: No\n\s+\}/);
  if (bin) validate(bin, quotedLayout.d2, "quoted-layout-sequence.d2");

  const port = compile(`orders,: Orders {\n  place,: Place { shape: port }\n}\nstore,: Store\nstore -> orders.place\n`, { banner: false });
  assert.equal(port.ok, true, JSON.stringify(port.diagnostics));
  assert.match(port.d2, /orders: Orders \{\n\s+place: Place \{\n\s+shape: port/);
  assert.equal(/^place:/m.test(port.d2), false);
  if (bin) validate(bin, port.d2, "stable-port.d2");
});

test("quoted layout and grid-map names stay quoted after a stable-id rewrite", () => {
  const bin = requireD2();
  const src = `"layout": Hello
"grid-map": Map
box,: Box
"layout" -> box
"grid-map" -> box
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /"layout": Hello/);
  assert.match(out.d2, /"grid-map": Map/);
  assert.match(out.d2, /"layout" -> box/);
  assert.match(out.d2, /"grid-map" -> box/);
  if (!bin) return;
  validate(bin, out.d2, "quoted-reserved.d2");
});

test("legacy sequence-diagram input still compiles for D2 0.12.0", () => {
  const bin = requireD2();
  const src = `shape: sequence-diagram
usr,: User
api,: API
usr -> api: hi
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /shape: sequence-diagram/);
  if (!bin) return;
  validate(bin, out.d2, "legacy-sequence.d2");
});

test("the same 0.12.0 fields validate when the styles come from d2css", () => {
  const bin = requireD2();
  const dir = mkdtempSync(join(tmpdir(), "d2t-012-css-"));
  const filename = join(dir, "app.d2t");
  const source = `vars: {
  d2-config: {
    title: "Org chart"
    description: "A hierarchy"
  }
}
org: Org {
  layout: hierarchical {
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
  assert.match(styled.d2, /layout: hierarchical \{\n\s*orthogonal: false/);
  if (!bin) return;
  validate(bin, styled.d2, "styled.d2");
});
