/**
 * Stable diagnostic codes. Each producer passes its code when it creates
 * the diagnostic. Numbers are not reused and are not renumbered.
 * A new diagnostic gets the next free number in its group.
 * D2T320 was a text catch-all. It is retired and not reused.
 */

export interface DiagnosticCode {
  code: string;
  summary: string;
}

export const DIAGNOSTIC_CODES: readonly DiagnosticCode[] = [
  { code: "D2T001", summary: "Source exceeds the byte cap" },
  { code: "D2T002", summary: "Spliced input exceeds the byte cap" },
  { code: "D2T003", summary: "Expanded output exceeds the byte cap" },
  { code: "D2T004", summary: "Compile stopped after a size failure" },
  { code: "D2T005", summary: "Expansion count exceeded" },
  { code: "D2T006", summary: "Loop nesting exceeded" },
  { code: "D2T007", summary: "Template and loop nesting exceeded" },
  { code: "D2T008", summary: "Loop iteration count exceeded" },
  { code: "D2T009", summary: "Diagram block nesting exceeded" },
  { code: "D2T010", summary: "Import nesting exceeded" },
  { code: "D2T011", summary: "Path is too deep" },
  { code: "D2T012", summary: "Calc expression is too long" },
  { code: "D2T013", summary: "Calc expression is nested too deeply" },
  { code: "D2T020", summary: "Unterminated diagram block" },
  { code: "D2T021", summary: "Unterminated quote" },
  { code: "D2T022", summary: "Unterminated |calc block" },
  { code: "D2T023", summary: "|calc inside another block string" },
  { code: "D2T024", summary: "|calc used as a key or id" },
  { code: "D2T025", summary: "Missing value after a colon" },
  { code: "D2T026", summary: "Connection is missing an endpoint" },
  { code: "D2T027", summary: "Import is not a spread" },
  { code: "D2T028", summary: "Unclosed [[for]]" },
  { code: "D2T029", summary: "[[elsif]] after [[else]]" },
  { code: "D2T030", summary: "Duplicate [[else]]" },
  { code: "D2T031", summary: "Stray [[elsif]]" },
  { code: "D2T032", summary: "Stray [[else]]" },
  { code: "D2T033", summary: "Stray [[end]]" },
  { code: "D2T034", summary: 'Unterminated """ block comment' },
  { code: "D2T035", summary: "Unclosed [[if]]" },
  { code: "D2T036", summary: "Unterminated block string" },
  { code: "D2T037", summary: "Invalid pairwise loop header" },
  { code: "D2T038", summary: "Pairwise loop reuses a name" },

  { code: "D2T040", summary: "Unknown template" },
  { code: "D2T041", summary: "Template cycle" },
  { code: "D2T042", summary: "Unknown template parameter" },
  { code: "D2T043", summary: "Missing template parameter" },
  { code: "D2T044", summary: "Duplicate template argument" },
  { code: "D2T045", summary: "Duplicate template" },
  { code: "D2T046", summary: "Invalid template signature" },
  { code: "D2T047", summary: "Parameter default is missing" },
  { code: "D2T048", summary: "Duplicate parameter name" },
  { code: "D2T049", summary: "Map or array written as text" },

  { code: "D2T060", summary: "Unknown key" },
  { code: "D2T061", summary: "Unknown loop variable" },
  { code: "D2T062", summary: "Loop variable is not an array" },
  { code: "D2T063", summary: "Missing parent" },
  { code: "D2T064", summary: "Parent cycle" },
  { code: "D2T065", summary: "Parent mismatch" },
  { code: "D2T066", summary: "Path id is already used" },
  { code: "D2T067", summary: "Stable id before the comma is empty" },
  { code: "D2T068", summary: "A path reads through a scalar" },

  { code: "D2T080", summary: "Comma in a multi-segment key is not a stable id" },
  { code: "D2T081", summary: "Extra stable-id components were ignored" },
  { code: "D2T082", summary: "Stable id collides with a D2 keyword" },
  { code: "D2T083", summary: "Connection target names more than one shape" },
  { code: "D2T084", summary: "Imported template is hidden" },

  { code: "D2T100", summary: "Import cannot be read" },
  { code: "D2T101", summary: "Import needs a filename" },
  { code: "D2T102", summary: "d2t import must be a spread" },
  { code: "D2T103", summary: "Import cycle" },
  { code: "D2T104", summary: "Imported file failed" },

  { code: "D2T110", summary: "JSON file cannot be loaded" },
  { code: "D2T111", summary: "JSON import needs a filename" },

  { code: "D2T120", summary: "Stylesheet warning or error" },
  { code: "D2T121", summary: "d2 rejected the generated diagram" },

  { code: "D2T300", summary: "Calc result is not finite" },
  { code: "D2T301", summary: "Empty calc expression" },
  { code: "D2T302", summary: "Calc variable name is invalid or unterminated" },
  { code: "D2T303", summary: "Unterminated calc string" },
  { code: "D2T304", summary: "Invalid hex color" },
  { code: "D2T305", summary: "Unexpected character in a calc expression" },
  { code: "D2T306", summary: "Color alpha is not allowed" },
  { code: "D2T307", summary: "Unknown color name" },
  { code: "D2T308", summary: "Unexpected calc token" },
  { code: "D2T309", summary: "Calc syntax expected a token" },
  { code: "D2T310", summary: "Calc value must be a number" },
  { code: "D2T311", summary: "Rate needs a number" },
  { code: "D2T312", summary: "Aggregate used in arithmetic or comparison" },
  { code: "D2T313", summary: "Unary operator type mismatch" },
  { code: "D2T314", summary: "Comparison type mismatch" },
  { code: "D2T315", summary: "Rate and duration mixed" },
  { code: "D2T316", summary: "Arithmetic type mismatch" },
  { code: "D2T317", summary: "Division or modulo by zero" },
  { code: "D2T318", summary: "Number and duration mixed" },
  { code: "D2T319", summary: "Calc cycle" },
  { code: "D2T321", summary: "Integer field was not rounded" },
  { code: "D2T322", summary: "Unknown calc function" },
  { code: "D2T323", summary: "Calc function has the wrong number of arguments" },
  { code: "D2T324", summary: "Round step is not a positive finite number" },
  { code: "D2T325", summary: "Calc function expected a number" },
  { code: "D2T326", summary: "[[if]] condition is empty" },
  { code: "D2T327", summary: "Calc block used as an import path" },
];

