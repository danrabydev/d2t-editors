/**
 * Pull diagram literals out of a D2 checkout's Go tests.
 *
 * The inputs stay in the D2 tree (MPL). This only reads them.
 * A `text` field, an `assertCompile` / `compile` argument, and a
 * `files` or `fsTexts` map are the fixtures those tests compile.
 */

export interface CorpusFile {
  path: string;
  text: string;
}

export interface CorpusCase {
  id: string;
  file: string;
  line: number;
  test: string;
  name: string;
  text: string;
  files: CorpusFile[];
}

export interface SkippedInput {
  id: string;
  file: string;
  line: number;
  test: string;
  reason: string;
}

export interface Extracted {
  cases: CorpusCase[];
  skipped: SkippedInput[];
}

const NON_LITERAL = "The test builds this input in Go rather than as a string literal, so there is no diagram text to feed through.";

export function extractGoTest(file: string, src: string): Extracted {
  const scan = new Scan(src);
  const cases: CorpusCase[] = [];
  const skipped: SkippedInput[] = [];
  let test = "";
  const names: (string | undefined)[] = [];

  const pushSkip = (line: number, reason: string) => {
    skipped.push({ id: caseId(file, line, test, ""), file, line, test, reason });
  };

  while (!scan.done()) {
    // Field names are whole identifiers. Matching in the middle of `Context` would see `text`.
    if (/[A-Za-z_]/.test(scan.peek()) && !scan.identCharBefore()) {
      if (scan.consumeFuncName()) {
        test = scan.ident;
        continue;
      }
      if (scan.consumeField("name")) {
        const value = scan.parseStringExpr();
        if (value && names.length) names[names.length - 1] = value.text;
        continue;
      }
      if (scan.consumeField("text")) {
        const line = scan.line;
        const value = scan.parseStringExpr();
        const name = currentName(names);
        if (!value) {
          pushSkip(line, NON_LITERAL);
          continue;
        }
        const files = scan.followingFileMap();
        cases.push(makeCase(file, line, test, name, value.text, files));
        continue;
      }
      if (scan.consumeCall("assertCompile") || scan.consumeCall("compile")) {
        const line = scan.line;
        // Helpers are `compile(t, diagram)`. Other `compile(...)` calls are not fixtures.
        if (!scan.consumeTestingArg()) continue;
        const value = scan.parseStringExpr();
        const name = currentName(names);
        if (!value) {
          pushSkip(line, NON_LITERAL);
          continue;
        }
        cases.push(makeCase(file, line, test, name, value.text, []));
        continue;
      }
      scan.skipIdent();
      continue;
    }
    if (scan.peek() === "{") {
      scan.bump();
      names.push(undefined);
      continue;
    }
    if (scan.peek() === "}") {
      scan.bump();
      names.pop();
      continue;
    }
    scan.bump();
  }

  return { cases, skipped };
}

export function caseId(file: string, line: number, test: string, name: string): string {
  const tail = name ? `${test}/${name}` : test || "input";
  return `${file}:${line}#${tail}`;
}

function makeCase(file: string, line: number, test: string, name: string, text: string, files: CorpusFile[]): CorpusCase {
  return { id: caseId(file, line, test, name), file, line, test, name, text, files };
}

function currentName(names: (string | undefined)[]): string {
  for (let i = names.length - 1; i >= 0; i--) if (names[i]) return names[i] as string;
  return "";
}

class Scan {
  ident = "";
  line = 1;
  private i = 0;
  private readonly src: string;

  constructor(src: string) {
    this.src = src;
  }

  done(): boolean {
    return this.i >= this.src.length;
  }

  peek(): string {
    this.skipSpace();
    return this.src[this.i] ?? "";
  }

  identCharBefore(): boolean {
    return /[A-Za-z0-9_]/.test(this.src[this.i - 1] ?? "");
  }

  skipIdent(): void {
    while (/[A-Za-z0-9_]/.test(this.src[this.i] ?? "")) this.i++;
  }

  bump(): void {
    if (this.i >= this.src.length) return;
    const ch = this.src[this.i];
    if (ch === "/" && this.src[this.i + 1] === "/") {
      this.skipLineComment();
      return;
    }
    if (ch === "/" && this.src[this.i + 1] === "*") {
      this.skipBlockComment();
      return;
    }
    if (ch === "`") {
      this.rawString();
      return;
    }
    if (ch === '"') {
      this.interpreted();
      return;
    }
    if (ch === "'") {
      this.rune();
      return;
    }
    if (ch === "\n") this.line++;
    this.i++;
  }

  consumeFuncName(): boolean {
    this.skipSpace();
    const start = this.i;
    if (!this.keyword("func")) return false;
    this.skipSpace();
    if (!this.readIdent()) {
      this.i = start;
      return false;
    }
    return true;
  }

  consumeField(name: string): boolean {
    this.skipSpace();
    const start = this.i;
    const startLine = this.line;
    if (!this.readIdent() || this.ident !== name) {
      this.i = start;
      this.line = startLine;
      return false;
    }
    this.skipSpace();
    if (this.src[this.i] !== ":") {
      this.i = start;
      this.line = startLine;
      return false;
    }
    this.i++;
    return true;
  }

  consumeCall(name: string): boolean {
    this.skipSpace();
    const start = this.i;
    const startLine = this.line;
    if (!this.readIdent() || this.ident !== name) {
      this.i = start;
      this.line = startLine;
      return false;
    }
    this.skipSpace();
    if (this.src[this.i] !== "(") {
      this.i = start;
      this.line = startLine;
      return false;
    }
    this.i++;
    return true;
  }

  /** `t` or `tb`, the testing handle those helpers take before the diagram. */
  consumeTestingArg(): boolean {
    this.skipSpace();
    const start = this.i;
    const startLine = this.line;
    if (!this.readIdent() || (this.ident !== "t" && this.ident !== "tb")) {
      this.i = start;
      this.line = startLine;
      return false;
    }
    this.skipSpace();
    if (this.src[this.i] !== ",") {
      this.i = start;
      this.line = startLine;
      return false;
    }
    this.i++;
    return true;
  }

  parseStringExpr(): { text: string } | null {
    this.skipSpace();
    const first = this.parseOneString();
    if (!first) return null;
    let text = first;
    for (;;) {
      this.skipSpace();
      if (this.src[this.i] !== "+") break;
      const plus = this.i;
      this.i++;
      this.skipSpace();
      const next = this.parseOneString();
      if (next == null) {
        this.i = plus;
        break;
      }
      text += next;
    }
    return { text };
  }

  /** A `files` or `fsTexts` map in the same composite literal, if it follows. */
  followingFileMap(): CorpusFile[] {
    const mark = this.i;
    const markLine = this.line;
    this.skipSpace();
    if (this.src[this.i] === ",") this.i++;
    this.skipSpace();
    const field = this.readIdent() ? this.ident : "";
    if (field !== "files" && field !== "fsTexts") {
      this.i = mark;
      this.line = markLine;
      return [];
    }
    this.skipSpace();
    if (this.src[this.i] !== ":") {
      this.i = mark;
      this.line = markLine;
      return [];
    }
    this.i++;
    this.skipSpace();
    if (!this.keyword("map")) {
      this.i = mark;
      this.line = markLine;
      return [];
    }
    this.skipSpace();
    if (this.src[this.i] !== "[") {
      this.i = mark;
      this.line = markLine;
      return [];
    }
    const files = this.parseFileMap();
    if (!files) {
      this.i = mark;
      this.line = markLine;
      return [];
    }
    return files;
  }

  private parseFileMap(): CorpusFile[] | null {
    let depth = 0;
    while (this.i < this.src.length) {
      if (this.src[this.i] === "[") depth++;
      else if (this.src[this.i] === "]") {
        depth--;
        this.i++;
        if (depth === 0) break;
        continue;
      } else if (this.src[this.i] === "`" || this.src[this.i] === '"' || this.src[this.i] === "'" || this.src[this.i] === "/") {
        const before = this.i;
        this.bump();
        if (this.i === before) this.i++;
        continue;
      }
      this.i++;
    }
    this.skipSpace();
    while (/[A-Za-z0-9_*]/.test(this.src[this.i] ?? "")) this.i++;
    this.skipSpace();
    if (this.src[this.i] !== "{") return null;
    this.i++;
    const files: CorpusFile[] = [];
    for (;;) {
      this.skipSpace();
      if (this.src[this.i] === "}") {
        this.i++;
        break;
      }
      const key = this.parseStringExpr();
      if (!key) return null;
      this.skipSpace();
      if (this.src[this.i] !== ":") return null;
      this.i++;
      const value = this.parseStringExpr();
      if (!value) return null;
      if (isSafeRelative(key.text)) files.push({ path: key.text, text: value.text });
      this.skipSpace();
      if (this.src[this.i] === ",") {
        this.i++;
        continue;
      }
      if (this.src[this.i] === "}") {
        this.i++;
        break;
      }
      return null;
    }
    return files;
  }

  private parseOneString(): string | null {
    this.skipSpace();
    if (this.src[this.i] === "`") return this.rawString();
    if (this.src[this.i] === '"') return this.interpreted();
    return null;
  }

  private rawString(): string {
    this.i++;
    let out = "";
    while (this.i < this.src.length && this.src[this.i] !== "`") {
      if (this.src[this.i] === "\n") this.line++;
      out += this.src[this.i];
      this.i++;
    }
    if (this.src[this.i] === "`") this.i++;
    return out;
  }

  private interpreted(): string | null {
    this.i++;
    let out = "";
    while (this.i < this.src.length && this.src[this.i] !== '"') {
      if (this.src[this.i] === "\n") return null;
      if (this.src[this.i] !== "\\") {
        out += this.src[this.i];
        this.i++;
        continue;
      }
      const escaped = this.escape();
      if (escaped == null) return null;
      out += escaped;
    }
    if (this.src[this.i] === '"') this.i++;
    return out;
  }

  private escape(): string | null {
    this.i++;
    const ch = this.src[this.i];
    if (!ch) return null;
    const simple: Record<string, string> = { a: "\u0007", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"' };
    if (simple[ch] != null) {
      this.i++;
      return simple[ch];
    }
    if (ch === "x") return this.hex(2);
    if (ch === "u") return this.hex(4);
    if (ch === "U") return this.hex(8);
    if (ch >= "0" && ch <= "7") return this.octal();
    return null;
  }

  private hex(digits: number): string | null {
    this.i++;
    const raw = this.src.slice(this.i, this.i + digits);
    if (!/^[0-9a-fA-F]+$/.test(raw) || raw.length !== digits) return null;
    this.i += digits;
    const code = Number.parseInt(raw, 16);
    if (digits === 2) return String.fromCharCode(code);
    return String.fromCodePoint(code);
  }

  private octal(): string | null {
    const raw = this.src.slice(this.i, this.i + 3);
    if (!/^[0-7]{3}$/.test(raw)) return null;
    this.i += 3;
    return String.fromCharCode(Number.parseInt(raw, 8));
  }

  private rune(): void {
    this.i++;
    if (this.src[this.i] === "\\") this.i++;
    while (this.i < this.src.length && this.src[this.i] !== "'") {
      if (this.src[this.i] === "\n") this.line++;
      this.i++;
    }
    if (this.src[this.i] === "'") this.i++;
  }

  private skipLineComment(): void {
    while (this.i < this.src.length && this.src[this.i] !== "\n") this.i++;
  }

  private skipBlockComment(): void {
    this.i += 2;
    while (this.i < this.src.length && !(this.src[this.i] === "*" && this.src[this.i + 1] === "/")) {
      if (this.src[this.i] === "\n") this.line++;
      this.i++;
    }
    if (this.src[this.i] === "*") this.i += 2;
  }

  private keyword(word: string): boolean {
    if (!this.src.startsWith(word, this.i)) return false;
    const after = this.src[this.i + word.length] ?? "";
    if (/[A-Za-z0-9_]/.test(after)) return false;
    this.i += word.length;
    return true;
  }

  private readIdent(): boolean {
    this.skipSpace();
    const start = this.i;
    if (!/[A-Za-z_]/.test(this.src[this.i] ?? "")) return false;
    this.i++;
    while (/[A-Za-z0-9_]/.test(this.src[this.i] ?? "")) this.i++;
    this.ident = this.src.slice(start, this.i);
    return true;
  }

  private skipSpace(): void {
    while (this.i < this.src.length) {
      const ch = this.src[this.i];
      if (ch === "/" && this.src[this.i + 1] === "/") {
        this.skipLineComment();
        continue;
      }
      if (ch === "/" && this.src[this.i + 1] === "*") {
        this.skipBlockComment();
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        if (ch === "\n") this.line++;
        this.i++;
        continue;
      }
      break;
    }
  }
}

function isSafeRelative(file: string): boolean {
  if (!file || file.startsWith("/") || file.includes("\0")) return false;
  const parts = file.split(/[/\\]/);
  return parts.every((part) => part !== ".." && part !== "");
}
