# Security boundary

This document describes what the preprocessor and the VS Code extension are allowed to do.

The CLI has no npm dependencies and no install script. The VS Code extension bundles `@d2lang/d2` 0.4.0 (D2 v0.11.0, SVG only) and does not download it. Neither phones home. A diagram that names an `icon:` URL is still fetched by the renderer that draws it, the same way `d2` does today.

What it is allowed to do:

| Action | When |
| --- | --- |
| Read `.d2t` you pointed it at, and the `.d2t` files it imports | Always. Imports are read only from inside the project folder (see Refused) |
| Write a sibling `.d2`, or a file under `--out` / `-o` | After a compile that is not refused |
| Spawn `d2 validate` on the generated text | CLI and extension, when `d2` is found, before the `.d2` is written |
| Spawn `d2 fmt` | Extension, on Format Document |
| Spawn `d2` to render | CLI, only with `--render` |
| Spawn `d2 - -` to render the preview | Extension, in a trusted workspace, when you open **d2t: Open Preview to the Side** and `d2` can be started. The generated text goes in on stdin and SVG comes out on stdout. The working directory is the previewed file's folder, so `d2` resolves relative `.d2` imports from the project. No flags are passed, and every `D2_*` environment variable is removed from the child process, so `vars: { d2-config }` in the diagram decides theme, layout, pad and sketch. A diagram can ask for `layout-engine: tala`, in which case an installed D2 0.11.0 `d2` uses the TALA built into that program. The preview writes no file. **Save SVG** is the one exception, and the extension (never the preview page) writes it, only to the path you pick in a save dialog. `d2` itself downloads `icon:` URLs over the network while it renders |
| Render SVG with the bundled WASM library | Extension, in a trusted workspace, only when `d2` is missing or the spawn fails. The package is loaded on that first render, not at activation, and not when the binary succeeds. Imports are read through the host. The library writes SVG only. PNG, PDF, validate, and format still require the `d2` binary and say so, with **Install d2**. A diagram that sets `layout-engine: tala` is drawn with dagre instead, and the preview says so once. Asking this preview for the `tala` layout directly is still refused and needs the `d2` binary. VS Code for the Web uses only this renderer |
| Spawn `d2 --version` | Extension, to find `d2`, and only in a trusted workspace |

Compiling does not need `d2`. With no `d2`, validate and format are skipped, and the SVG preview uses the bundled renderer.

`d2` is invoked with an argument array and `shell: false`. `D2_BIN` and the extension's `d2t.d2Path` setting are accepted only as an absolute path whose filename is `d2` or `d2.exe`. `d2t.d2Path` is a machine-scoped setting and is also listed in the extension's restricted configurations, so a workspace cannot set it. `--layout` accepts only `dagre` and `elk`. `tala` is refused here because this package does not vouch for it.

Refused:

- Symbolic links, so a link cannot retarget a write
- A path that would resolve outside the input root or the `--out` directory
- A `...@file.d2t` import that resolves outside the allowed roots, after following symbolic links in the path. In the extension the roots are every open workspace folder (any URI scheme, so a web workspace has roots too). An absolute or UNC import is allowed only inside `d2t.sharedRoots`, which is read from user, machine, and policy settings, never from a workspace settings file, and is ignored in an untrusted workspace. In the CLI the root is `--import-root`, else the current directory when the input is inside it, else the input's own folder
- Input over 1,000,000 bytes
- Block nesting deeper than 64

The VS Code extension spawns `d2` as in the table above, and only with the same argument-array, `shell: false` rules. It only writes a sibling `.d2` whose real path stays in that workspace, and it does so only when you set `d2t.compileOn` to `save` or `change`, or run **d2t: Compile File**. `d2t.compileOn` is a restricted configuration: in Restricted Mode a workspace settings file cannot turn sibling writes on. A user or default value of `save` or `change` still writes, and **d2t: Compile File** still writes, because those are the user's own actions. Writes are not otherwise gated on trust. On the web, the host states every path component and refuses a symbolic link in any of them before it reads, writes, or deletes. An intermediate directory link is refused rather than followed, because the workspace file system does not reveal the link target. The preview panel is a webview with a strict content security policy (`default-src 'none'`, no remote content, no local resource roots). The diagram is shown only as an `<img>` with a `data:` URI, so a script inside an SVG cannot run, and messages are inserted as text. The page can only send the extension four requests (ready, refresh, save, and its zoom position). It cannot name a path, and the extension validates each message. The dark-theme switch edits a copy of the SVG text, never the saved file. In Restricted Mode (an untrusted workspace) it supports a limited mode: it still compiles `.d2t` and offers editor features, but it never looks for or spawns `d2` and it does not load the bundled WASM renderer, so validate, format and the preview are off. Trusting the workspace turns them on without a reload. The WASM renderer is refused there because it still executes the diagram: layout, imports, and any `icon:` fetch the engine performs. The preview was already refused in Restricted Mode, and that stays the rule.

## Reporting a problem

Do not open a public issue for a security problem. Use this repository's private vulnerability reporting (the Security tab on GitHub).

## Restricted environments

The publisher does not separately code-sign the VSIX. The Visual Studio Marketplace signs packages when it publishes them. A VSIX downloaded from GitHub Releases is not that signature. Each release attaches `SHA256SUMS` next to the VSIX. Check that file against the hash published with the release before you install a downloaded VSIX. Node.js 22.18 or newer is required for the CLI.
