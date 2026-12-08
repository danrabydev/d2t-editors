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

const root = join(import.meta.dirname, "..");
const PDF_URL = "https://github.com/danrabydev/d2t-editors/raw/main/docs/d2t-cheatsheet.pdf";

interface Sample {
  name: string;
  files: string[];
  contains: string[];
  absent: string[];
  fences: { lang: string; body: string }[];
}

function samples(markdown: string): Sample[] {
  const out: Sample[] = [];
  let current: Sample | null = null;
  let cursor = 0;
  const re = /<!--\s*([\s\S]*?)\s*-->|```([^\n]*)\n([\s\S]*?)```/g;
  for (let match = re.exec(markdown); match; match = re.exec(markdown)) {
    const gap = markdown.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    // Prose between a marked example and a later fence ends that example.
    const broke = gap.split("\n").some((line) => {
      const text = line.trim();
      return text.length > 0 && !text.startsWith("<!--");
    });
    if (match[1] != null) {
      const text = match[1].trim();
      if (text.startsWith("example:")) {
        const rest = text.slice("example:".length).trim();
        const name = rest.split(/\s+/)[0] || "sample";
        const contains: string[] = [];
        const absent: string[] = [];
        const at = rest.indexOf("contains=");
        if (at >= 0) pushChecks(rest.slice(at + "contains=".length), contains, absent);
        current = { name, files: [], contains, absent, fences: [] };
        out.push(current);
      } else if (broke) {
        current = null;
      } else if (text.startsWith("files:")) {
        if (!current) throw new Error(`files comment before an example: ${text}`);
        current.files = text.slice("files:".length).trim().split(/\s+/);
      } else if (text.startsWith("contains:")) {
        if (!current) throw new Error(`contains comment before an example: ${text}`);
        pushChecks(text.slice("contains:".length).trim(), current.contains, current.absent);
      } else if (text.startsWith("absent:")) {
        if (!current) throw new Error(`absent comment before an example: ${text}`);
        current.absent.push(text.slice("absent:".length));
      }
      continue;
    }
    if (broke) current = null;
    if (!current) continue;
    const lang = (match[2] ?? "").trim().split(/\s+/)[0] ?? "";
    current.fences.push({ lang, body: match[3] ?? "" });
  }
  return out;
}

function pushChecks(raw: string, contains: string[], absent: string[]): void {
  for (const part of raw.split("|")) {
    if (!part) continue;
    if (part.startsWith("absent:")) absent.push(part.slice("absent:".length));
    else contains.push(part);
  }
}

const readFile: ReadFile = (file) => {
  try {
    return { ok: true, text: readFileSync(file, "utf8") };
  } catch {
    return { ok: false, reason: "missing" };
  }
};

function validateD2(text: string, label: string): void {
  if (REQUIRE_D2) assert.ok(TEST_D2, "D2T_REQUIRE_D2=1 but no runnable d2 was found");
  if (!TEST_D2) return;
  const file = join(mkdtempSync(join(tmpdir(), "d2t-doc-")), "sample.d2");
  writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
  const validated = spawnSync(TEST_D2, ["validate", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, `${label}\n${text}\n${validated.stdout}\n${validated.stderr}`);
}

function runSample(sample: Sample): void {
  const inputs = sample.fences.filter((fence) => fence.lang === "d2t" || fence.lang === "d2css");
  const plains = sample.fences.filter((fence) => fence.lang === "d2");
  const unknown = sample.fences.filter((fence) => !["d2t", "d2css", "d2"].includes(fence.lang));
  assert.deepEqual(unknown.map((fence) => fence.lang), [], `${sample.name} has a fence that is not d2t, d2css, or d2`);
  assert.equal(inputs.length > 0 && plains.length > 0, false, `${sample.name} mixes a diagram with a plain d2 sample`);
  if (plains.length) {
    for (const plain of plains) validateD2(plain.body, sample.name);
    return;
  }
  assert.ok(inputs.length > 0, `${sample.name} has no diagram`);
  let names = sample.files;
  if (!names.length) {
    if (inputs.length === 1 && inputs[0]?.lang === "d2t") names = ["diagram.d2t"];
    else if (inputs.length === 2 && inputs[0]?.lang === "d2t" && inputs[1]?.lang === "d2css") names = ["diagram.d2t", "diagram.d2css"];
    else assert.fail(`${sample.name} needs a files comment`);
  }
  assert.equal(names.length, inputs.length, `${sample.name} file list does not match its fences`);
  const dir = mkdtempSync(join(tmpdir(), "d2t-readme-"));
  inputs.forEach((fence, index) => {
    const body = fence.body.endsWith("\n") ? fence.body : `${fence.body}\n`;
    writeFileSync(join(dir, names[index] ?? "diagram.d2t"), body);
  });
  const d2tNames = names.filter((name) => name.endsWith(".d2t"));
  const last = d2tNames[d2tNames.length - 1];
  let styledText = "";
  for (const name of d2tNames) {
    const filename = join(dir, name);
    const source = readFileSync(filename, "utf8");
    const compiled = compile(source, { banner: false, filename, readFile });
    const styled = styledResult(compiled, { filename, source, readFile });
    assert.equal(styled.ok, true, `${sample.name} ${name}\n${JSON.stringify(styled.diagnostics)}\n${styled.d2}`);
    if (name === last) styledText = styled.d2;
    if (styled.d2.trim()) validateD2(styled.d2, `${sample.name} ${name}`);
  }
  for (const part of sample.contains) assert.ok(styledText.includes(part), `${sample.name} missing ${JSON.stringify(part)}\n${styledText}`);
  for (const part of sample.absent) assert.equal(styledText.includes(part), false, `${sample.name} unexpected ${JSON.stringify(part)}\n${styledText}`);
}

/** Marked examples compile. A bare fence in the repository README is an illustration, not a file. */
function guided(markdown: string): Sample[] {
  return samples(markdown).filter((sample) => !["d2", "d2t", "d2css", "sample"].includes(sample.name));
}

test("extension guide examples compile", () => {
  const guide = guided(readFileSync(join(root, "editors/vscode/README.md"), "utf8"));
  const sheet = guided(readFileSync(join(root, "editors/vscode/CHEATSHEET.md"), "utf8"));
  const repo = guided(readFileSync(join(root, "README.md"), "utf8"));
  assert.ok(guide.length >= 8, `expected the guide examples, found ${guide.map((sample) => sample.name).join(", ")}`);
  for (const sample of [...guide, ...sheet, ...repo]) runSample(sample);
  for (const name of ["quoted-root", "quoted-child"]) {
    assert.ok(guide.some((sample) => sample.name === name), `extension guide missing ${name}`);
    assert.ok(sheet.some((sample) => sample.name === name), `cheatsheet missing ${name}`);
    assert.ok(repo.some((sample) => sample.name === name), `repository README missing ${name}`);
  }
});

test("cheatsheet and guide link the PDF, and the PDF is a one or two page file", () => {
  const guide = readFileSync(join(root, "editors/vscode/README.md"), "utf8");
  const sheet = readFileSync(join(root, "editors/vscode/CHEATSHEET.md"), "utf8");
  const repo = readFileSync(join(root, "README.md"), "utf8");
  assert.ok(guide.includes("](CHEATSHEET.md)"), "the extension guide should link the cheatsheet relatively");
  assert.ok(sheet.includes("](README.md)"), "the cheatsheet should link the guide relatively");
  assert.ok(repo.includes("](editors/vscode/CHEATSHEET.md)"), "the repository guide should link the cheatsheet");
  for (const text of [guide, sheet, repo]) assert.ok(text.includes(PDF_URL), "missing PDF download link");
  assert.ok(guided(sheet).some((sample) => sample.name === "quoted-child"), "cheatsheet quote example is not compiled");

  const pdfPath = join(root, "docs/d2t-cheatsheet.pdf");
  const pdf = readFileSync(pdfPath);
  assert.ok(pdf.subarray(0, 5).toString("latin1") === "%PDF-", "docs/d2t-cheatsheet.pdf is missing or not a PDF");
  assert.ok(pdf.length > 2000 && pdf.length < 800_000, `PDF size ${pdf.length} is outside the expected range`);
  const text = pdf.toString("latin1");
  const count = text.match(/\/Count\s+(\d+)/);
  const pages = count ? Number(count[1]) : (text.match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
  assert.ok(pages === 1 || pages === 2, `cheatsheet PDF should be 1 or 2 pages, found ${pages}`);
});
