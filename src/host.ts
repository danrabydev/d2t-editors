/**
 * Host services for the d2t pipeline.
 *
 * The core compiles a diagram, resolves imports, and asks for a picture.
 * It does not read the disk, spawn a process, or call an editor API.
 * A host supplies roots, file reading, path and URI operations, a renderer
 * chain, and a log.
 *
 * Roots come from the host. The core never invents a root from the directory
 * that holds the `.d2t` file. Relative imports may land in any root. An
 * import spec that is an absolute path or a UNC path may land only in a
 * root the host marked `shared`.
 *
 * Each host refuses symbolic links and paths that escape a root after `..`
 * is resolved, including when a directory link points out of the root.
 * The core applies the same root check to the path it resolved, so a host
 * that returned the bytes anyway is still refused.
 *
 * A host with no filesystem returns `unavailable` from `read`, or `false`
 * from `canRead`. The import is then reported as "this host cannot read
 * files" instead of being skipped or described as a missing file.
 *
 * JetBrains is not implemented here. Its platform API already supplies the
 * content roots and whether the project is trusted. A JetBrains host passes
 * those through on `roots` and on the decision to honor shared roots; it
 * does not discover them from the file path.
 *
 * Renderers are an ordered fallback. The first factory is the native `d2`
 * binary, except on a web host, which cannot spawn and registers only the
 * WASM factory. The WASM factory imports `@d2lang/d2` from `render`, not
 * from `info` and not when the binary renders. Factories are not called
 * until a diagram is rendered, so merely loading the host does not load a
 * renderer. The core does not import the WASM package itself.
 */

import type { ReadFile } from "./imports.ts";
import { absoluteSpec, escapesRoot, uncSpec } from "./resource-path.ts";

export { absoluteSpec, escapesRoot, uncSpec };

export type ReadResult = ReturnType<ReadFile>;
export type ReadReason = Exclude<ReadResult, { ok: true }>["reason"];

/** A directory the host allows imports to be read from. `uri` is a URI. */
export interface HostRoot {
  uri: string;
  /**
   * When true, an absolute or UNC import spec may resolve inside this root.
   * Workspace folders are not shared. Only an allow-list the host was given
   * out of band (user, machine, or policy — never a workspace setting) is.
   */
  shared: boolean;
}

export interface HostPath {
  /** Collapse `.` and `..` in a file resource without dropping its final segment. */
  normalize(resource: string): string;
  /** Directory that contains `resource`. */
  dirname(resource: string): string;
  /** Last segment, for cycle messages and banners. */
  basename(resource: string): string;
  /**
   * Resolve `spec` against the directory of `from`.
   * Absolute and UNC specs stay absolute. The result is a resource id
   * this host's `read` accepts.
   */
  resolve(from: string, spec: string): string;
  /**
   * Path of `resource` relative to the root URI, or an absolute string when
   * `resource` is not under that root. The core treats `..` and absolute
   * results as leaving the root.
   */
  relative(root: string, resource: string): string;
  /** True when `spec` is an absolute filesystem path or a UNC path. */
  isAbsolute(spec: string): boolean;
  /** True when `spec` is a UNC path. */
  isUnc(spec: string): boolean;
}

export type LogLevel = "info" | "warn" | "error";

/**
 * Formats a renderer can write. The native binary reports `svg`, `png`, and
 * `pdf` when the program is present. The WASM renderer supports only `svg`.
 */
export type RenderFormat = "svg" | "png" | "pdf";

export interface RenderIssue {
  line?: number;
  column?: number;
  message: string;
}

export interface RendererInfo {
  /** Stable id, such as `binary` or `wasm`. */
  id: string;
  available: boolean;
  /** D2 version when the renderer can report one. */
  version?: string;
  /** Formats this renderer can produce. WASM is SVG only. */
  formats: readonly RenderFormat[];
  /** Why `available` is false. */
  detail?: string;
  /**
   * When true, an unavailable renderer is the final answer.
   * The chain does not try the next factory. A configured `d2` path that
   * does not exist, and Restricted Mode, set this.
   */
  terminal?: boolean;
}

export interface RenderRequest {
  /** Generated D2 text when the renderer reads stdin. */
  source?: string;
  format: RenderFormat;
  /**
   * Directory the diagram lives in, so relative `@file` imports resolve.
   * A filesystem path or a `file://` URI. Omitted when the host has no folder.
   */
  cwd?: string;
  /** Board `--target`. The empty string is the root board. */
  target?: string;
  /** Offline layout (`dagre`, `elk`, or `tala`). The caller has already rejected other names. */
  layout?: string;
  /** `.d2` path on disk. Set together with `outputFile` for CLI `--render`. */
  inputFile?: string;
  /** SVG path on disk. The renderer writes it and returns an empty `output`. */
  outputFile?: string;
  signal?: AbortSignal;
  /** Environment for a native process. The preview removes every `D2_*` variable. */
  env?: Readonly<Record<string, string | undefined>>;
}

export type RenderResult =
  | { ok: true; output: string; renderer: string }
  | {
      ok: false;
      message: string;
      renderer?: string;
      /**
       * The renderer is missing or the process could not be spawned.
       * The chain tries the next renderer. A diagram error from a renderer
       * that did start is not a reason to fall through.
       */
      unavailable?: boolean;
      aborted?: boolean;
      issues?: RenderIssue[];
      /**
       * PNG, PDF, a written output file, or another operation the WASM
       * renderer cannot do. The host should offer Install d2.
       */
      needsBinary?: boolean;
    };

export interface Renderer {
  /**
   * Availability, version, and formats. This must not load a WASM module.
   * A WASM renderer loads its package from `render`, not from `info`.
   */
  info(): Promise<RendererInfo>;
  render(request: RenderRequest): Promise<RenderResult>;
}

/**
 * Builds a renderer the first time the chain needs it.
 * The factory is async so a host can `import("@d2lang/d2")` inside it.
 * Nothing may import that package at startup.
 */
export type RendererFactory = () => Promise<Renderer>;

export interface Host {
  /**
   * Roots the host allows, as URIs. Empty when no folder is open.
   * The core does not add the compiled file's directory.
   */
  roots(): readonly HostRoot[];

  /**
   * False when this host has no filesystem at all. Imports then say so,
   * instead of "no such file" or "outside the project folder".
   */
  canRead(): boolean;

  /**
   * Read a resource. The host refuses symbolic links and paths that leave
   * its roots, including through `..` and through a directory symlink.
   * A resource it cannot read because there is no disk returns `unavailable`.
   */
  read(resource: string): ReadResult;

  path: HostPath;

  /**
   * Renderers in fallback order. The native `d2` binary is first.
   * Factories run only when an earlier renderer is unavailable or fails
   * to spawn, and not before the first render.
   */
  renderers(): readonly RendererFactory[];

  log(level: LogLevel, message: string): void;
}

/** Values a host may have seen for an extra-root allow-list. Workspace values are never used. */
export interface SharedRootSources {
  /** User settings. */
  user?: unknown;
  /** Machine settings, when the editor reports them apart from the user value. */
  machine?: unknown;
  /** Enterprise policy. Wins over user and machine, including an explicit empty list. */
  policy?: unknown;
  /** Ignored, even when the editor would otherwise apply it. */
  workspace?: unknown;
  /** Ignored, even when the editor would otherwise apply it. */
  folder?: unknown;
}

/**
 * What `vscode.workspace.getConfiguration().inspect()` returns.
 * On VS Code 1.85 and later, a policy value is not a separate field: `inspect`
 * sets `defaultValue` to `policy ?? registered default` and `globalValue` to
 * the user or machine value. `policyValue` and `machineValue` stay unset.
 * Workspace fields are present so callers can prove they are ignored.
 */
export interface SettingInspect {
  defaultValue?: unknown;
  globalValue?: unknown;
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
}

/** `C:foo` is drive-relative, not absolute and not a URI. */
function driveRelative(value: string): boolean {
  return /^[A-Za-z]:[^\\/]/.test(value);
}

function normalizeRootList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (!value || driveRelative(value)) continue;
    if (!absoluteSpec(value) && !uncSpec(value) && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) continue;
    out.push(value);
  }
  return out;
}

/**
 * Absolute, UNC, and URI entries from user, machine, or policy.
 * An untrusted workspace yields nothing, including when the user value is set.
 * Relative entries, including `C:foo`, are dropped. Workspace and folder values are dropped.
 *
 * `d2t.sharedRoots` has no contributed default, so an array in `defaultValue`
 * is a policy list. An explicit empty policy list replaces the user list.
 * Otherwise the user or machine list is `globalValue`. This never reads
 * `workspaceValue`, `workspaceFolderValue`, or the merged `get()` result.
 */
export function sharedRootsFromInspect(inspected: SettingInspect | undefined, trusted: boolean): string[] {
  if (!trusted || !inspected) return [];
  if (Array.isArray(inspected.defaultValue)) return normalizeRootList(inspected.defaultValue);
  return normalizeRootList(inspected.globalValue);
}

/**
 * Absolute, UNC, and URI entries from user, machine, or policy.
 * An untrusted workspace yields nothing, including when the user value is set.
 * Relative entries are dropped. Workspace and folder values are dropped.
 */
export function sharedRootPaths(sources: SharedRootSources, trusted: boolean): string[] {
  if (!trusted) return [];
  const chosen = sources.policy !== undefined ? sources.policy : sources.machine !== undefined ? sources.machine : sources.user;
  return normalizeRootList(chosen);
}

export function readReasonText(reason: ReadReason): string {
  switch (reason) {
    case "missing":
      return "no such file";
    case "symlink":
      return "symbolic links are not imported";
    case "outside":
      return "the file is outside the project folder";
    case "unavailable":
      return "this host cannot read files";
    case "oversize":
      return "file exceeds 1000000 bytes";
    default:
      return "not a file";
  }
}

/** True when `resource` stays inside a root the spec is allowed to use. */
export function withinRoots(host: Host, resource: string, spec: string): boolean {
  const restricted = host.path.isAbsolute(spec) || host.path.isUnc(spec);
  const roots = host.roots().filter((root) => (restricted ? root.shared : true));
  if (!roots.length) return false;
  return roots.some((root) => !escapesRoot(host.path.relative(root.uri, resource)));
}

/** True when `resource` stays inside any root, shared or not. The spec was already checked. */
export function insideAnyRoot(host: Host, resource: string): boolean {
  const roots = host.roots();
  if (!roots.length) return false;
  return roots.some((root) => !escapesRoot(host.path.relative(root.uri, resource)));
}

/**
 * Resolve `spec` against `from` and read it.
 * The core rejects a root escape here, before and after the host reads,
 * including an absolute or UNC spec that is not inside a shared root.
 */
export function readResource(host: Host, from: string, spec: string): { resource: string; result: ReadResult } {
  if (!host.canRead()) return { resource: from, result: { ok: false, reason: "unavailable" } };
  const resource = host.path.resolve(from, spec);
  if (!withinRoots(host, resource, spec)) return { resource, result: { ok: false, reason: "outside" } };
  const result = host.read(resource);
  if (result.ok && !withinRoots(host, resource, spec)) return { resource, result: { ok: false, reason: "outside" } };
  return { resource, result };
}

/** Read a path that was already resolved and accepted as a spec. Still refuses a root escape. */
export function readResolved(host: Host, resource: string): ReadResult {
  if (!host.canRead()) return { ok: false, reason: "unavailable" };
  if (!insideAnyRoot(host, resource)) return { ok: false, reason: "outside" };
  const result = host.read(resource);
  if (result.ok && !insideAnyRoot(host, resource)) return { ok: false, reason: "outside" };
  return result;
}

/** PNG, PDF, and the other outputs the bundled renderer cannot write. */
export function exportNeedsBinary(format: string): string {
  return `${format.toUpperCase()} export needs the d2 binary. The bundled WASM renderer only writes SVG.`;
}

/**
 * Try each renderer until one produces the picture.
 * A renderer that is unavailable or whose process cannot be spawned yields
 * to the next factory, unless it is `terminal`. A diagram error does not.
 * A format the available binary cannot be asked to write, and that WASM
 * cannot write either, says the d2 binary is required.
 */
export async function renderWith(host: Host, request: RenderRequest): Promise<RenderResult> {
  const factories = host.renderers();
  let last: RenderResult | undefined;
  let binaryAvailable = false;
  for (let i = 0; i < factories.length; i++) {
    let renderer: Renderer;
    try {
      renderer = await factories[i]();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      last = { ok: false, unavailable: true, message };
      continue;
    }
    const info = await renderer.info();
    if (info.id === "binary" && info.available) binaryAvailable = true;
    if (!info.available) {
      const failure: RenderResult = {
        ok: false,
        unavailable: !info.terminal,
        renderer: info.id,
        message: info.detail ?? `${info.id} is not available`,
      };
      if (info.terminal) return failure;
      last = failure;
      continue;
    }
    if (!info.formats.includes(request.format)) {
      last = last ?? { ok: false, unavailable: true, renderer: info.id, message: `${info.id} does not write ${request.format}` };
      continue;
    }
    const result = await renderer.render(request);
    if (result.ok) return { ...result, renderer: result.renderer || info.id };
    if (result.aborted) return result;
    if (result.needsBinary) return { ...result, renderer: result.renderer ?? info.id };
    if (result.unavailable) {
      last = { ...result, renderer: result.renderer ?? info.id };
      if (i + 1 < factories.length) host.log("info", `${info.id} could not start. Trying the next renderer.`);
      continue;
    }
    return { ...result, renderer: result.renderer ?? info.id };
  }
  if (request.format !== "svg" && !binaryAvailable) {
    return { ok: false, needsBinary: true, unavailable: true, message: exportNeedsBinary(request.format) };
  }
  return last ?? { ok: false, unavailable: true, message: "No renderer is available." };
}
