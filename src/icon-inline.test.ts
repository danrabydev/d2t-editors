import assert from "node:assert/strict";
import { test } from "node:test";
import type { Host, ReadResult } from "./host.ts";
import { inlineLocalIcons, isRemoteIcon, MAX_INLINED_ICON_BYTES } from "./icon-inline.ts";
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

test("png, jpeg, gif, and webp icons round-trip as the original bytes", () => {
  const samples: [string, Uint8Array][] = [
    ["./a.png", Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff)],
    ["./a.jpg", Uint8Array.of(0xff, 0xd8, 0xff, 0x00, 0xd9)],
    ["./a.gif", Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0xff)],
    ["./a.webp", Uint8Array.of(0x52, 0x49, 0x46, 0x46, 0xff, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50)],
  ];
  const calls: string[] = [];
  const current = host({}, calls);
  for (const [spec, bytes] of samples) {
    const next = inlineLocalIcons(`box: { icon: ${spec} }\n`, from, current, () => ({ ok: false, reason: "missing" }), () => ({ ok: true, bytes }));
    const encoded = /base64,([A-Za-z0-9+/=]+)/.exec(next)?.[1] ?? "";
    assert.deepEqual(Uint8Array.from(Buffer.from(encoded, "base64")), bytes);
    assert.equal(next.includes("icon: " + spec), false);
  }
  const svg = inlineLocalIcons("box: { icon: ./box.svg }\n", from, host({ [`${root}/dir/box.svg`]: { ok: true, text: "<svg></svg>" } }, []), () => ({ ok: true, text: "<svg></svg>" }));
  assert.match(svg, /data:image\/svg\+xml;base64,/);
});

test("binary icons are left unchanged without a byte reader, and a repeated icon stops at the byte budget", () => {
  const calls: string[] = [];
  const current = host({}, calls);
  const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0xff);
  const untouched = inlineLocalIcons("box: { icon: ./a.png }\n", from, current);
  assert.match(untouched, /icon: \.\/a\.png/);
  assert.equal(untouched.includes("data:"), false);
  const text = "box: { icon: ./a.png }\nbox2: { icon: ./a.png }\n";
  const budget = inlineLocalIcons(text, from, current, () => ({ ok: false, reason: "missing" }), () => ({ ok: true, bytes: png }), png.byteLength);
  assert.equal(budget.includes("data:image/png;base64,"), true);
  assert.match(budget, /icon: \.\/a\.png/);
  assert.ok(MAX_INLINED_ICON_BYTES > png.byteLength);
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
