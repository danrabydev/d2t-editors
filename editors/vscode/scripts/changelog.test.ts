import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CHANGELOG_MD,
  CHANGELOG_YML,
  addRelease,
  parseChangelog,
  quote,
  renderChangelog,
  serializeChangelog,
  unquote,
} from "./changelog.ts";

const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

test("changelog.yml is the source of CHANGELOG.md", () => {
  const yaml = read(CHANGELOG_YML);
  const doc = parseChangelog(yaml);
  assert.equal(serializeChangelog(doc), yaml);
  assert.equal(renderChangelog(doc), read(CHANGELOG_MD));
  assert.deepEqual(doc.releases.map((release) => release.version), ["0.3.2", "0.3.1", "0.3.0", "0.1.19", "0.1.18"]);
});

test("a nested change round-trips through yaml and markdown", () => {
  const doc = parseChangelog(read(CHANGELOG_YML));
  const nested = doc.releases.find((release) => release.version === "0.1.19");
  assert.ok(nested?.changes?.[0].changes?.length);
  assert.match(renderChangelog(doc), / {2}- Colors: `colorvar-`/);
});

test("quoting keeps quotes, backslashes, and newlines", () => {
  const value = 'say "hi" \\\n\tnext';
  assert.equal(unquote(quote(value), "test"), value);
});

test("addRelease puts a newer release first and refuses a duplicate or an older one", () => {
  const doc = parseChangelog(read(CHANGELOG_YML));
  const next = addRelease(doc, { version: "0.3.3", changes: [{ text: "feat: example (#9)" }] });
  assert.equal(next.releases[0].version, "0.3.3");
  assert.equal(next.releases[1].version, "0.3.2");
  assert.match(renderChangelog(next), /^# Changelog\n\n## 0\.3\.3\n\n- feat: example \(#9\)\n\n## 0\.3\.2\n/);
  assert.throws(() => addRelease(doc, { version: "0.3.2", changes: [{ text: "again" }] }), /already has 0\.3\.2/);
  assert.throws(() => addRelease(doc, { version: "0.2.0", changes: [{ text: "older" }] }), /greater than 0\.3\.2/);
});
