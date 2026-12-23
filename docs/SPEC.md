# d2t language

This is the language. Line numbers cite `main` where the implementation is subtle. A status line under a decided rule says whether that rule is implemented.

Compile order (`compiler.ts:1817`): decode, reject a source over 1,000,000 bytes (`limits.ts:2`), normalize newlines, load `@json` into `vars`, splice `...@file.d2t`, expand holes inside `vars`, rebuild the var table, expand the rest of the templates, loops, and `[[if]]` against that table, parse the result as a diagram, then evaluate `|calc` against the same values. See (g).

## Lexical

An identifier is `[A-Za-z_][A-Za-z0-9_-]*`.

A diagram node id, a parent id, and each segment of a dotted path compare without regard to ASCII case, quoted or not (`"Quoted-api"` and `"Quoted-Api"` are one node). This is the fold D2 uses. The generated path keeps the casing of the declaration. Two shapes in different containers whose ids differ only by case are ambiguous when a bare name is used. `vars` names, template names, loop variables, and parameter names stay case-sensitive.

`#` through end of line is a comment. It is inert: `[[` inside it is copied. The one exception is a live comment, marked when the first non-space after `#` is `>` (`#>`). A live comment is recognized in a loop body and a template body, including a trailing ` #>` on a code line. A trailing `#` is inert. A value may start with `#fff`; a later `#`, or a `#` that is only a comment, ends the value (`compiler.ts:718`, `compiler.ts:757`). See (b).

`"""` … `"""` is a block comment in the grammar. Scanners skip it the way they skip `#`, except that holes inside a block comment in a loop body or a template body still expand (issue #71). A value substituted into that comment is escaped so a `"""` in the value cannot close the comment. An unterminated `"""` is an error. See (f).

`"` and `'` run to the matching quote or a newline. `\` inside a double-quoted D2 value decodes; a single-quoted value keeps the backslash (`compiler.ts:1161`). The expander copies a backslash and the next character, except the escape in (a).

A block string is `|` or `||`, optional `` ` `` or quote fence, then a tag of `[A-Za-z0-9_+-]*`, then text, then the same fence (`compiler.ts:434`). `|md`, `|json`, and every tag other than `calc` are copied with `[[` still inside them (`templates.ts:465`). `|calc` and `||calc` are the exception: holes in the expression are filled before the expression runs (`templates.ts:1521`). An unclosed `|calc` is an error and is not evaluated.

`[[` … `]]` is a hole when it is a well-formed call. `\[[` emits a literal `[[`. A backslash anywhere else stays. See (a).

## Grammar

```ebnf
ident     = letter-or-underscore , { letter | digit | "_" | "-" } ;
number    = "1"…"9" , { digit } ;
hole      = "[[" , space , call , space , "]]" ;
call      = path | ident , { "," , space , arg } | number ;
path      = path-root , { "." , ( ident | index ) } ;
path-root = ident | number ;          (* number: positional parameter *)
index     = "0" | number ;
arg       = ( number | ident ) , ":" , space , value | value ;
value     = quoted | block-string | data | text-until-comma-or-newline ;
escape    = "\[[" ;                   (* one literal "[[" *)

template  = ident , [ "(" , [ param , { "," , param } ] , ")" ] , ":" , block ;
param     = ident , [ "=" , value ] ;

for       = "[[for" , for-bind , "in" ,
            ( named-path | array ) , "]]" , body , "[[end]]" ;
for-bind  = ident , "->" , ident | ident , [ "," , ident ] ;
if        = "[[if" , calc , "]]" , body ,
            { "[[elsif" , calc , "]]" , body } ,
            [ "[[else]]" , body ] , "[[end]]" ;
named-path = ident , { "." , ( ident | index ) } ;
body      = { source-except-the-matching-end } ;

comment   = "#>" , { not-newline }    (* live, loop and template bodies *)
          | "#" , { not-newline } ;   (* inert *)
block-cmt = '"""' , { char | hole } , '"""' ;

calc-block = ( "|" | "||" ) , "calc" , calc , ( "|" | "||" ) ;
```

`[[name]]` with no comma is a path only when a `.` follows the first name (`templates.ts:1736`). Otherwise it is a binding or a template call. Arguments after the comma are positional unless the template declared `(names)` and the argument is written `name: value` (`templates.ts:1395`). `1: value` selects a slot by number. A template without a signature treats `name: value` as the literal text `name: value`.

`[[for item, i in steps]]` binds `item` and a 0-based `i`. `[[for from -> to in nodes]]` binds `from` and `to` to each adjacent pair: length `n` runs `n - 1` times, and a length under 2 runs nothing. Both names are plain identifiers. Spaces and tabs around `->` are optional. There is no pair index and no `len()`. Each pair counts as one loop iteration and the loop counts toward the nesting cap. A repeated name is `D2T038`. A `->` header missing a name or a source is `D2T037`. The source is a named `vars` path or a literal array (`loops.ts:54`). The header does not take a positional parameter. `[[if]]` / `[[elsif]]` take a calc expression. Their headers are not hole-expanded and do not take positional syntax (`loops.ts:311`). `[[else]]` has no expression. One `[[end]]` closes the innermost `[[if]]` or `[[for]]`.

`vars: @file.json` replaces that import with the object’s fields. `key: @file.json` replaces it with one value. D2 would read `@team.json` as `team.d2`, so d2t loads the JSON first (`json-vars.ts:2`). `...@file.d2t` inserts that file and merges its templates (this file wins on a name clash). `...@file.d2`, `key: @file.d2`, and extensionless `@file` stay in the output for D2 (`imports.ts:47`).

## Boards

`scenarios`, `steps`, and `layers` are boards. Both forms are boards: `scenarios: { down: { ... } }` and `scenarios.down: { ... }`, including a chain such as `scenarios.down.steps.1:` or `steps.s1.scenarios: { s2: { ... } }`. A nested board follows the same rules from the board it is written in. A board keyword inside a shape is that shape, not a new board. A quoted keyword and a glob (`scenarios.*`) are not boards. `vars` and `classes` are not scanned for ids.

A scenario inherits the ids of its parent board, including ids written after the scenario. Shapes declared in one scenario are not visible to a sibling scenario or to the parent. The first step inherits the parent board. Each later step inherits the previous step in source order. Two statements with the same step name are one step. A layer starts with no ids. Comparison of ids inside a board ignores ASCII case, the same way it does on the root board.

A board or container is a sequence diagram when it sets `layout: sequence`, including the quoted value `layout: "sequence"`, or the older `shape: sequence-diagram` (D2 0.12 still accepts the shape, with a deprecation warning). Messages inside `edge-group`, notes, and spans stay on that diagram's actors. Quoted keys named `"layout"` or `"grid-map"` stay quoted in the generated `.d2`. A connection end may name another connection, as in `(a -> b)[0] -> c` or `talk.(a -> b)[0] -> c`. The names inside that reference stay relative to the host. A `shape: port` written inside a parent stays inside that parent when stable ids are rewritten.

## Names

Bare `[[name]]` with no arguments (`templates.ts:825`):

1. Loop binding, inner loop first (`templates.ts:843`).
2. Inside a template, a declared parameter, by name or by `[[1]]` (`templates.ts:847`, `templates.ts:861`).
3. Otherwise a template. A missing template is `Unknown template "name"` and the hole becomes empty.

A bare hole is never a `vars` lookup. `[[show]]` calls the template `show`. The var `show` is visible as `show` inside `[[if]]` and as `${show}` inside `|calc`.

`[[a.b]]` reads structured data (`templates.ts:888`): loop binding, then the current template parameter, then `vars`. `[[1.name]]` is the same read with positional parameter 1 as the root. A missing key is `Unknown key`. A path longer than 32 segments is an error (`data.ts:5`). Writing a map or array as text is an error; the same value may be passed as an argument (`templates.ts:974`). See (d).

Inside a template, a loop name shadows a parameter, which shadows a var (`conditionals.test.ts:108`). `[[if]]` uses that order, then the var table. `|calc` uses `${name}` for vars and a bare word as a CSS color (`evaluate.ts:949`). See (e) and (g).

## Values

`vars` and JSON become scalars, arrays, or maps. Holes inside `vars` expand first, and the table is rebuilt from that text before `[[if]]` and `${}` run. See (g).

A hole writes a scalar with `presentValue` (`templates.ts:2006`). A bare identifier, a number, a `${...}` token, a block string, and a value that is already quoted stay as written. A value that splits on `.` into two or more segments, where every segment matches `[A-Za-z_][A-Za-z0-9_-]*`, is also left unquoted. `c1.app1` and `c1.app-1.api_2` are container paths. `1.5` stays a number. `a..b`, `.a`, `a.`, `My App`, `a.b c`, a URL, and a name such as `a.1` stay quoted.

`[[if]]` and `|calc` share one expression language (`evaluate.ts`): numbers, `"strings"`, `true` / `false`, `#rgb` / `#rrggbb` (alpha rejected), durations (`1s`, `10ms`), rates (`3/s`), `${path}`, calls (`round`, `floor`, `ceil`, `rgb`, `rgba`, `hsl`, `lighten`, `darken`, `contrast`), and `+ - * / %`, comparisons, `==` `!=` `===` `!==`, `&&` `||` `&` `|`, `!`, and `?:`. A missing `${name}` or bare name in `[[if]]` is undefined. An expression over 1000 characters, or nesting over 32, is an error (`evaluate.ts:8`).

Truthiness matches JavaScript (`evaluate.ts:742`, `conditionals.test.ts:57`): `0`, `""`, `false`, and a missing name are false; `"0"` and `"1"` are true; a map or array, including an empty one, is true. Comparing or doing arithmetic on a map or array is an error (`evaluate.ts:979`).

`==` and `!=` coerce booleans to 0/1 and a number with a numeric string (`evaluate.ts:757`). They also treat a CSS color name or a `#hex` string as a color and compare canonical `#rrggbb`. `===` and `!==` stay strict: `1s === 1000ms` is false, and a color is not identical to a string. A missing variable stays undefined. See (c).

A var scalar is re-read by `parseLiteral` (`evaluate.ts:1242`) as `true` / `false`, a number, a duration, a rate, or a `#hex` color. A CSS color name in var text stays a string. Colors come from `#hex` and from color functions. See (e).

`|calc` prints a color as a quoted hex. Integer fields (`width`, `grid-gap`, and the set in `calc.ts:64`) are rounded when the result is a whole number.

## Comments

`#` is inert everywhere, including loop and template bodies. `#>` (first non-space after `#` is `>`) is live there, and so is a trailing ` #>` on a code line. Each live substitution counts toward the expansion budget. Newlines in the value become spaces, so the value cannot break out of the comment (`templates.ts:1962`). `[[for]]`, `[[if]]`, `[[elsif]]`, `[[else]]`, and `[[end]]` in a comment stay text (`templates.ts:1892`). See (b).

A `"""` block comment is in the grammar as a comment. Holes inside one still expand when the comment sits in a loop body or a template body. The substituted text escapes `"""`. See (f).

## Budgets

| Limit | Value | Where |
| --- | --- | --- |
| Source, spliced input, and spliced output | 1,000,000 | `limits.ts:2` |
| Expanded template output | 1,000,000 | `loops.ts:9` |
| Expansions (calls, loop iterations, `[[if]]`, each live comment hole) | 10,000 | `loops.ts:8` |
| Template and `[[if]]` depth | 32 | `templates.ts:29` |
| Loop nesting | 8 | `loops.ts:7` |
| Loop iterations | 1,000 | `loops.ts:6` |
| Path segments | 32 | `data.ts:5` |
| Array index | 0 … 100,000 | `data.ts:6` |
| Calc characters / depth | 1,000 / 32 | `evaluate.ts:8` |
| JSON file bytes / depth | 1,000,000 / 32 | `json-vars.ts:16` |
| Lint validate | 30s | `lint.ts:58` |
| Editor template-site cache | 8 document versions | `site-cache.ts:4` |

Hitting a budget adds an error and stops that expansion. Import fan-out and repeated JSON splices count toward the same 1,000,000 byte input and output caps, and a `RangeError` at the compile boundary becomes a diagnostic. CodeLens and hover share one expansion budget and a versioned cache. In-flight loads keep only the latest version of each document, and at most 8 at once (`site-cache.ts:4`). A repeated condition error inside one loop is reported once (`templates.ts:1008`).

## Errors

Diagnostics point at the `.d2t` line and carry a stable code (`D2T001` and on). The table is [DIAGNOSTICS.md](DIAGNOSTICS.md). A failed hole is removed (empty text). `ok` is false when any error remains. Warnings stay warnings; `d2t compile --strict` is what turns a warning into a non-zero exit. Unclosed `[[if]]` / `[[for]]`, a stray `[[else]]`, `[[elsif]]`, or `[[end]]`, `[[elsif]]` after `[[else]]`, a second `[[else]]`, an invalid pairwise header, and an unterminated `"""` are errors (`loops.ts:298`). The duplicate else is ignored; the first else is kept. Hitting a budget is an error, not a warning.

## Decided rules

These are the rules. The status line says whether the rule is implemented.

### (a) A literal `[[`

`\[[` emits `[[`. A backslash anywhere else stays in the source.

Status: implemented. `\[[` is copied as `[[` in the expander and the lexer. A backslash that is not followed by `[[` is copied unchanged. JSON's private marker (`json-vars.ts`) is still not source syntax.

### (b) `#` comments

`#` comments are inert everywhere. `#>` (the first non-space after `#` is `>`) marks a live comment in a loop body or a template body. A trailing ` #>` on a code line is live. A trailing `#` is not. Newline flattening stays for live comments.

Status: implemented. Only a `#>` comment expands, and only in a loop or template body. A plain `#`, including a trailing `#` on a code line, is copied. Top-level `#>` stays inert. Newlines in a substituted value are still flattened.

### (c) Colors in `[[if]]`

`==` and `!=` treat a CSS color name or a `#hex` string as a color and compare canonical hex. `===` and `!==` stay strict. A missing variable stays undefined.

Status: implemented. `==` and `!=` compare a CSS color name or a `#hex` string by canonical hex. `===` and `!==` do not. A missing variable stays undefined.

### (d) Positional parameters

`[[1.name]]` reads positional parameter 1, then `.name`. `[[if]]` and `[[for]]` headers use names only. They have no positional syntax.

Status: implemented. `[[1.name]]` reads positional parameter 1, then `.name`. A header path still starts with an identifier (`data.ts`), so `[[if]]` and `[[for]]` have no positional syntax.

### (e) Bare names

Three contexts stay. `[[name]]` is a loop binding, a parameter, or a template, never a var (`templates.ts:842`). In `|calc`, a bare name is a CSS color and `${name}` is a var (`evaluate.ts:949`). In `[[if]]`, a bare name is a var or binding. `parseLiteral` does not turn a CSS color name in var text into a color. Only `#hex` and color functions are colors. `"red"` stays a string.

Status: implemented. `parseLiteral` leaves a CSS color name as a string. `#hex` and color functions are still colors. The three contexts are unchanged.

### (f) `"""` block comments

Block comments stay in the grammar as comments (issue #71). Holes inside them keep expanding in loop and template bodies. A substituted value that contains `"""` is escaped so it cannot terminate the comment. An unterminated `"""` is an error.

Status: implemented. Expansion, escaping, and the unterminated-block error are in the preprocessor. A substituted `"""` is written as `""\"` so it cannot close the comment. An unterminated `"""` is an error mapped back to the opening. The diagram parser skips a closed block (`compiler.ts`). The editor grammar scopes `"""` … `"""` as `comment.block.d2t` and still highlights a `[[` hole inside it (`editors/vscode/syntaxes/d2t.tmLanguage.json`). TextMate cannot tell a loop or template body from other text, so the hole highlight is not limited to those bodies; expansion still is. A `#>` line is `comment.line.live.number-sign.d2t`. An unclosed quote stops at the newline, and a block string starts and ends where the lexer does.

### (g) One var table

After holes in `vars` are expanded, the var table is rebuilt and used for both `[[if]]` and `${}`, so both see one value.

Status: implemented. Holes inside `vars` expand first, the var table and calc scopes are rebuilt from that text, and both `[[if]]` and `${}` read it. A `|calc` scalar in `[[if]]` uses the same forced value `${}` uses.
