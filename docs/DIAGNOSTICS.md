# Diagnostic codes

Every error and warning has a stable code, chosen where the diagnostic is created. The CLI prints it on the diagnostic line (`file:line:col warning D2T081: ...`). The VS Code problem uses the same code as its diagnostic `code`. Numbers are not reused and are not renumbered. `D2T900` means a producer omitted a code; a test fails if one is produced. `D2T320` was a text catch-all and is retired.

`d2t compile --strict` exits non-zero when any warning is reported. Without `--strict`, warnings are printed and the exit code stays 0 unless there is an error. A budget that is hit is already an error. A missing variable stays undefined; it is not a warning.

| Code | Meaning |
| --- | --- |
| `D2T001` | Source exceeds the byte cap |
| `D2T002` | Spliced input exceeds the byte cap |
| `D2T003` | Expanded output exceeds the byte cap |
| `D2T004` | Compile stopped after a size failure |
| `D2T005` | Expansion count exceeded |
| `D2T006` | Loop nesting exceeded |
| `D2T007` | Template and loop nesting exceeded |
| `D2T008` | Loop iteration count exceeded |
| `D2T009` | Diagram block nesting exceeded |
| `D2T010` | Import nesting exceeded |
| `D2T011` | Path is too deep |
| `D2T012` | Calc expression is too long |
| `D2T013` | Calc expression is nested too deeply |
| `D2T020` | Unterminated diagram block |
| `D2T021` | Unterminated quote |
| `D2T022` | Unterminated |calc block |
| `D2T023` | |calc inside another block string |
| `D2T024` | |calc used as a key or id |
| `D2T025` | Missing value after a colon |
| `D2T026` | Connection is missing an endpoint |
| `D2T027` | Import is not a spread |
| `D2T028` | Unclosed [[for]] |
| `D2T029` | [[elsif]] after [[else]] |
| `D2T030` | Duplicate [[else]] |
| `D2T031` | Stray [[elsif]] |
| `D2T032` | Stray [[else]] |
| `D2T033` | Stray [[end]] |
| `D2T034` | Unterminated """ block comment |
| `D2T035` | Unclosed [[if]] |
| `D2T036` | Unterminated block string |
| `D2T037` | Invalid pairwise loop header |
| `D2T038` | Pairwise loop reuses a name |
| `D2T040` | Unknown template |
| `D2T041` | Template cycle |
| `D2T042` | Unknown template parameter |
| `D2T043` | Missing template parameter |
| `D2T044` | Duplicate template argument |
| `D2T045` | Duplicate template |
| `D2T046` | Invalid template signature |
| `D2T047` | Parameter default is missing |
| `D2T048` | Duplicate parameter name |
| `D2T049` | Map or array written as text |
| `D2T060` | Unknown key |
| `D2T061` | Unknown loop variable |
| `D2T062` | Loop variable is not an array |
| `D2T063` | Missing parent |
| `D2T064` | Parent cycle |
| `D2T065` | Parent mismatch |
| `D2T066` | Path id is already used |
| `D2T067` | Stable id before the comma is empty |
| `D2T068` | A path reads through a scalar |
| `D2T080` | Comma in a multi-segment key is not a stable id |
| `D2T081` | Extra stable-id components were ignored |
| `D2T082` | Stable id collides with a D2 keyword |
| `D2T083` | Connection target names more than one shape |
| `D2T084` | Imported template is hidden |
| `D2T100` | Import cannot be read |
| `D2T101` | Import needs a filename |
| `D2T102` | d2t import must be a spread |
| `D2T103` | Import cycle |
| `D2T104` | Imported file failed |
| `D2T110` | JSON file cannot be loaded |
| `D2T111` | JSON import needs a filename |
| `D2T120` | Stylesheet warning or error |
| `D2T121` | d2 rejected the generated diagram |
| `D2T300` | Calc result is not finite |
| `D2T301` | Empty calc expression |
| `D2T302` | Calc variable name is invalid or unterminated |
| `D2T303` | Unterminated calc string |
| `D2T304` | Invalid hex color |
| `D2T305` | Unexpected character in a calc expression |
| `D2T306` | Color alpha is not allowed |
| `D2T307` | Unknown color name |
| `D2T308` | Unexpected calc token |
| `D2T309` | Calc syntax expected a token |
| `D2T310` | Calc value must be a number |
| `D2T311` | Rate needs a number |
| `D2T312` | Aggregate used in arithmetic or comparison |
| `D2T313` | Unary operator type mismatch |
| `D2T314` | Comparison type mismatch |
| `D2T315` | Rate and duration mixed |
| `D2T316` | Arithmetic type mismatch |
| `D2T317` | Division or modulo by zero |
| `D2T318` | Number and duration mixed |
| `D2T319` | Calc cycle |
| `D2T321` | Integer field was not rounded |
| `D2T322` | Unknown calc function |
| `D2T323` | Calc function has the wrong number of arguments |
| `D2T324` | Round step is not a positive finite number |
| `D2T325` | Calc function expected a number |
| `D2T326` | [[if]] condition is empty |
| `D2T327` | Calc block used as an import path |
