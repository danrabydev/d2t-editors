import type { RenderIssue } from "./host.ts";

/** Reads d2's stderr. Positions refer to the generated text, which arrives on stdin as `-`. */
export function parseRenderError(stderr: string): { message: string; issues: RenderIssue[] } {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const issues: RenderIssue[] = [];
  for (const line of lines) {
    const at = /^(?:err: )?(?:failed to compile -: )?-:(\d+):(\d+): (.+)$/.exec(line);
    if (at) issues.push({ line: Number(at[1]), column: Number(at[2]), message: at[3] });
  }
  const first = lines.find((line) => line.startsWith("err:")) ?? lines[0] ?? "d2 failed without a message";
  const message = issues.length ? `generated ${issues[0].line}:${issues[0].column}: ${issues[0].message}` : first.replace(/^err:\s*/, "");
  return { message: `d2: ${message}`, issues };
}
