/**
 * Stable diagnostic codes. Numbers are not reused and are not renumbered.
 * A new diagnostic gets the next free number in its group.
 */

export interface DiagnosticCode {
  code: string;
  summary: string;
  match: (message: string) => boolean;
}

const starts = (prefix: string) => (message: string) => message.startsWith(prefix);
const has = (needle: string) => (message: string) => message.includes(needle);

export const DIAGNOSTIC_CODES: readonly DiagnosticCode[] = [
  { code: "D2T001", summary: "Source exceeds the byte cap", match: starts("Source exceeds ") },
  { code: "D2T002", summary: "Spliced input exceeds the byte cap", match: starts("Input exceeds ") },
  { code: "D2T003", summary: "Expanded output exceeds the byte cap", match: starts("Expanded output exceeds ") },
  { code: "D2T004", summary: "Compile stopped after a size failure", match: starts("Compile stopped:") },
  { code: "D2T005", summary: "Expansion count exceeded", match: starts("Expansions exceed ") },
  { code: "D2T006", summary: "Loop nesting exceeded", match: starts("Loop nesting exceeds ") },
  { code: "D2T007", summary: "Template and loop nesting exceeded", match: starts("Template and loop nesting exceeds ") },
  { code: "D2T008", summary: "Loop iteration count exceeded", match: starts("Loop exceeds ") },
  { code: "D2T009", summary: "Diagram block nesting exceeded", match: starts("Block nesting exceeds ") },
  { code: "D2T010", summary: "Import nesting exceeded", match: starts("Import nesting exceeds ") },
  { code: "D2T011", summary: "Path is too deep", match: starts("Path [[") },
  { code: "D2T012", summary: "Calc expression is too long", match: starts("expression exceeds ") },
  { code: "D2T013", summary: "Calc expression is nested too deeply", match: starts("expression nesting exceeds ") },
  { code: "D2T020", summary: "Unterminated diagram block", match: (m) => m === "Unterminated block" },
  { code: "D2T021", summary: "Unterminated quote", match: starts("Unterminated '") },
  { code: "D2T022", summary: "Unterminated |calc block", match: starts("Unterminated |calc") },
  { code: "D2T023", summary: "|calc inside another block string", match: starts("a |calc block is not evaluated") },
  { code: "D2T024", summary: "|calc used as a key or id", match: starts("a |calc block cannot be a key") },
  { code: "D2T025", summary: "Missing value after a colon", match: (m) => m === "missing value after colon" },
  { code: "D2T026", summary: "Connection is missing an endpoint", match: (m) => m === "Expected a connection endpoint" },
  { code: "D2T027", summary: "Import is not a spread", match: has("is not a valid import") },
  { code: "D2T028", summary: "Unclosed [[for]]", match: (m) => m === "Unclosed [[for]]" },
  { code: "D2T029", summary: "[[elsif]] after [[else]]", match: (m) => m === "[[elsif]] after [[else]]" },
  { code: "D2T030", summary: "Duplicate [[else]]", match: (m) => m === "duplicate [[else]]" },
  { code: "D2T031", summary: "Stray [[elsif]]", match: starts("Stray [[elsif]]") },
  { code: "D2T032", summary: "Stray [[else]]", match: starts("Stray [[else]]") },
  { code: "D2T033", summary: "Stray [[end]]", match: starts("Stray [[end]]") },
  { code: "D2T034", summary: 'Unterminated """ block comment', match: (m) => m === 'Unterminated """' },
  { code: "D2T035", summary: "Unclosed [[if]]", match: (m) => m === "Unclosed [[if]]" },
  { code: "D2T036", summary: "Unterminated block string", match: (m) => m === "Unterminated block string" },

  { code: "D2T040", summary: "Unknown template", match: starts("Unknown template ") },
  { code: "D2T041", summary: "Template cycle", match: starts("Template cycle:") },
  { code: "D2T042", summary: "Unknown template parameter", match: starts("Unknown parameter ") },
  { code: "D2T043", summary: "Missing template parameter", match: starts("Missing parameter ") },
  { code: "D2T044", summary: "Duplicate template argument", match: starts("Duplicate template argument ") },
  { code: "D2T045", summary: "Duplicate template", match: starts("Duplicate template ") },
  { code: "D2T046", summary: "Invalid template signature", match: starts("Invalid template signature") },
  { code: "D2T047", summary: "Parameter default is missing", match: has("needs a default value") },
  { code: "D2T048", summary: "Duplicate parameter name", match: starts("Duplicate parameter ") },
  { code: "D2T049", summary: "Map or array written as text", match: (m) => m.startsWith("[[") && (m.includes(" is a map") || m.includes(" is an array")) },

  { code: "D2T060", summary: "Unknown key", match: starts("Unknown key ") },
  { code: "D2T061", summary: "Unknown loop variable", match: starts("Unknown loop variable ") },
  { code: "D2T062", summary: "Loop variable is not an array", match: starts("Loop variable ") },
  { code: "D2T063", summary: "Missing parent", match: starts("Missing parent ") },
  { code: "D2T064", summary: "Parent cycle", match: starts("Parent cycle:") },
  { code: "D2T065", summary: "Parent mismatch", match: starts("Parent mismatch ") },
  { code: "D2T066", summary: "Path id is already used", match: starts("Path id ") },

  { code: "D2T080", summary: "Comma in a multi-segment key is not a stable id", match: starts("Comma inside multi-segment key") },
  { code: "D2T081", summary: "Extra stable-id components were ignored", match: starts("Extra key components") },
  { code: "D2T082", summary: "Stable id collides with a D2 keyword", match: starts("Stable id ") },
  { code: "D2T083", summary: "Connection target names more than one shape", match: has("names more than one shape") },
  { code: "D2T084", summary: "Imported template is hidden", match: has(" is hidden by ") },

  { code: "D2T100", summary: "Import cannot be read", match: starts("Cannot import ") },
  { code: "D2T101", summary: "Import needs a filename", match: starts("A .d2t import needs a filename") },
  { code: "D2T102", summary: "d2t import must be a spread", match: starts("d2t imports are spreads") },
  { code: "D2T103", summary: "Import cycle", match: starts("Import cycle:") },
  { code: "D2T104", summary: "Imported file failed", match: starts("Import ") },

  { code: "D2T110", summary: "JSON file cannot be loaded", match: starts("Cannot load ") },
  { code: "D2T111", summary: "JSON import needs a filename", match: starts("A .json import needs a filename") },

  { code: "D2T120", summary: "Stylesheet warning or error", match: starts("stylesheet:") },
  { code: "D2T121", summary: "d2 rejected the generated diagram", match: starts("d2:") },

  { code: "D2T300", summary: "Calc result is not finite", match: (m) => m === "result is not a finite number" || m.startsWith("result exceeds ") },
  { code: "D2T301", summary: "Empty calc expression", match: (m) => m === "empty calc expression" },
  { code: "D2T302", summary: "Calc variable name is invalid or unterminated", match: (m) => m === "empty variable name" || m === "invalid variable name" || m === "unterminated variable" },
  { code: "D2T303", summary: "Unterminated calc string", match: (m) => m === "unterminated string" },
  { code: "D2T304", summary: "Invalid hex color", match: (m) => m === "invalid hex color" },
  { code: "D2T305", summary: "Unexpected character in a calc expression", match: starts("unexpected character ") },
  { code: "D2T306", summary: "Color alpha is not allowed", match: has("alpha") },
  { code: "D2T307", summary: "Unknown color name", match: starts("unknown name ") },
  { code: "D2T308", summary: "Unexpected calc token", match: starts("unexpected ") },
  { code: "D2T309", summary: "Calc syntax expected a token", match: starts("expected ") },
  { code: "D2T310", summary: "Calc value must be a number", match: has("must be a number") },
  { code: "D2T311", summary: "Rate needs a number", match: starts("a rate") },
  { code: "D2T312", summary: "Aggregate used in arithmetic or comparison", match: (m) => m.startsWith("[[") && m.includes("compare a field") },
  { code: "D2T313", summary: "Unary operator type mismatch", match: starts("unary ") },
  { code: "D2T314", summary: "Comparison type mismatch", match: starts("cannot compare ") },
  { code: "D2T315", summary: "Rate and duration mixed", match: (m) => m === "cannot mix rate and duration" },
  { code: "D2T316", summary: "Arithmetic type mismatch", match: (m) => m.startsWith("cannot add ") || m.startsWith("cannot use ") },
  { code: "D2T317", summary: "Division or modulo by zero", match: (m) => m === "division by zero" || m === "modulo by zero" },
  { code: "D2T318", summary: "Number and duration mixed", match: starts("cannot mix a number") },
  { code: "D2T319", summary: "Calc cycle", match: starts("Calc cycle:") },
  { code: "D2T320", summary: "Other calc error", match: (m) => m.startsWith("cannot ") || m.startsWith("Calc ") },
];

export function codeFor(message: string): string {
  for (const row of DIAGNOSTIC_CODES) {
    if (row.match(message)) return row.code;
  }
  return "D2T900";
}

export function codeSummary(code: string): string | undefined {
  return DIAGNOSTIC_CODES.find((row) => row.code === code)?.summary;
}
