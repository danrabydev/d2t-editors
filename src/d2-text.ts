/**
 * Format and validate through a D2 engine that speaks the `@d2lang/d2` API.
 * The desktop calls this only after the `d2` binary is missing or cannot start.
 * Template calls are masked first, the same way `d2 fmt` is called.
 */

import { attachCodes, type Diagnostic } from "./compiler.ts";
import type { WasmD2, WasmFiles } from "./render-wasm.ts";
import { diagramFiles } from "./render-wasm.ts";
import { maskTemplateCalls, unmaskTemplateCalls } from "./templates.ts";

export async function formatWithEngine(engine: WasmD2, source: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  if (!engine.format) return { ok: false, error: "the bundled renderer cannot format" };
  const masked = maskTemplateCalls(source);
  try {
    const formatted = await engine.format(masked.text);
    const text = unmaskTemplateCalls(formatted, masked.slots, masked.sentinel);
    if (text == null) return { ok: false, error: "d2 fmt dropped a template call" };
    return { ok: true, text };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

export function diagnosticsFromReport(report: { diagnostics?: { severity?: string; message?: string; line?: number; column?: number }[] } | undefined): Diagnostic[] {
  return attachCodes((report?.diagnostics ?? []).map((item) => {
    const line = item.line ?? 1;
    const column = item.column ?? 1;
    const severity = item.severity === "warning" ? "warning" : "error";
    return {
      severity,
      code: "D2T121",
      message: `d2: generated ${line}:${column}: ${item.message ?? "invalid diagram"}`,
      line: 1,
      column: 1,
      offset: 0,
      length: 1,
    };
  }));
}

/** Virtual files for validate or render. The host read is synchronous. */
export function engineFiles(files: WasmFiles, source: string, cwd: string | undefined) {
  return diagramFiles(files, source, cwd);
}
