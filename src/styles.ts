import type { CompileResult, Diagnostic } from "./compiler.ts";
import { loadImports, parseD2 } from "./d2-board.ts";
import { applyRules } from "./style-apply.ts";
import { emitStyleBlock, stripStyleSpans } from "./style-block.ts";
import { collectRules, type StylePassInput, type StyleRule } from "./style-rules.ts";

export type { StylePassInput };

interface PassResult {
  d2: string;
  diagnostics: Diagnostic[];
}

/**
 * Style pass over finished plain D2: parse, collect, apply, append one block.
 * Zero writes leave the text byte for byte unchanged.
 */
export function applyStylePass(d2: string, input: StylePassInput = {}): string {
  return runStylePass(d2, input).d2;
}

/** Runs the style pass on a compile result. The same object comes back when nothing changes. */
export function styledResult(result: CompileResult, input: StylePassInput = {}): CompileResult {
  let out: PassResult;
  try {
    out = runStylePass(result.d2, { ...input, imports: input.imports ?? result.imports });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...result,
      ok: false,
      diagnostics: [...result.diagnostics, issue("error", `stylesheet: ${message}`, 1, 1)],
    };
  }
  const diagnostics = [...result.diagnostics, ...out.diagnostics];
  const ok = result.ok && !out.diagnostics.some((item) => item.severity === "error");
  if (out.d2 === result.d2 && diagnostics.length === result.diagnostics.length && ok === result.ok) return result;
  return { ...result, d2: out.d2, diagnostics, ok };
}

function runStylePass(d2: string, input: StylePassInput): PassResult {
  const omit = !!input.filename?.endsWith(".d2t");
  const model = parseD2(d2, { omitStyleSyntax: omit });
  if (input.readFile && input.filename) loadImports(model, input.readFile, input.filename);
  const rules = collectRules(model, input);
  const diagnostics: Diagnostic[] = [...model.diagnostics];
  for (const rule of rules) {
    if (rule.error) diagnostics.push(ruleIssue(rule));
  }
  const live = rules.some((rule) => !rule.error && rule.declarations.length > 0);
  if (live) {
    for (const board of model.boards) {
      if (board.kind === "base") continue;
      diagnostics.push(
        issue(
          "warning",
          `stylesheet: skipped ${board.kind} board "${board.name}"; layer, scenario, and step boards are not styled`,
          1,
          1,
        ),
      );
    }
  }
  const writes = applyRules(model, rules);
  const stripped = omit ? stripStyleSpans(d2, model.strips) : d2;
  return { d2: emitStyleBlock(stripped, writes), diagnostics };
}

function ruleIssue(rule: StyleRule): Diagnostic {
  const where = rule.origin === "file" ? "" : rule.file ? `${rule.file}:${rule.line ?? 1}:${rule.column ?? 1}: ` : "";
  return issue("error", `stylesheet: ${where}${rule.error}`, rule.origin === "file" ? (rule.line ?? 1) : 1, rule.origin === "file" ? (rule.column ?? 1) : 1);
}

function issue(severity: Diagnostic["severity"], message: string, line: number, column: number): Diagnostic {
  return { severity, message, line, column, offset: 0, length: 1 };
}
