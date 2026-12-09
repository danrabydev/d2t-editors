import assert from "node:assert/strict";
import { test } from "node:test";
import type { Host, ReadResult } from "./host.ts";
import { inlineLocalIcons, isRemoteIcon } from "./icon-inline.ts";
import { uriHostPath } from "./host-workspace.ts";

const root = "vscode-vfs://github/owner/repo";
const from = `${root}/dir/app.d2t`;

function host(files: Record<string, ReadResult>, calls: string[]): Host {
  return {
    roots: () => [{ uri: root, shared: false }],
    canRead: () => true,
    path: uriHostPath,
    read(resource) {
      calls.push(resource);
      return files[resource] ?? { ok: false, reason: "missing" };
    },
    renderers: () => [],
    log: () => undefined,
  };
}

test("a local icon is inlined and a remote icon is not fetched", () => {
  const icon = `${root}/dir/box.svg`;
  const calls: string[] = [];
  const current = host({ [icon]: { ok: true, text: "<svg></svg>" } }, calls);
  const text = 'box: Box {\n  icon: ./box.svg\n  icon: https://icons.example/a.svg\n}\n';
  const next = inlineLocalIcons(text, from, current);
  assert.match(next, /icon: data:image\/svg\+xml;base64,/);
  assert.match(next, /icon: https:\/\/icons\.example\/a\.svg/);
  assert.deepEqual(calls, [icon]);
  assert.equal(isRemoteIcon("https://icons.example/a.svg"), true);
});

test("an icon outside the workspace is not read, and an over-size icon is not inlined", () => {
  const calls: string[] = [];
  const current = host({}, calls);
  const outside = inlineLocalIcons("box: { icon: ../../secret.svg }\n", from, current);
  assert.match(outside, /icon: \.\.\/\.\.\/secret\.svg/);
  assert.equal(calls.some((item) => item.includes("secret")), false);
  const big = `${root}/dir/big.svg`;
  const huge = "x".repeat(1_000_001);
  const sized = host({ [big]: { ok: true, text: huge } }, calls);
  const kept = inlineLocalIcons("box: { icon: ./big.svg }\n", from, sized);
  assert.match(kept, /icon: \.\/big\.svg/);
  assert.equal(kept.includes("data:"), false);
});
