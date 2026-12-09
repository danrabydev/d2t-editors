/**
 * Run the synchronous compiler against an asynchronous reader.
 *
 * `compile` and the style pass stay synchronous, so a desktop compile is the
 * same function and the same bytes. A web host cannot read during that call.
 * The first time the compiler asks for a file that is not cached, `read`
 * throws {@link ReadSuspend}. This driver reads it, remembers the result,
 * and runs the same function again. The run that finishes is an ordinary
 * synchronous compile whose reads all came from that cache.
 */

import type { CompileOptions, CompileResult } from "./compiler.ts";
import { compile } from "./compiler.ts";
import type { Host, ReadResult } from "./host.ts";
import { isReadSuspend, ReadSuspend } from "./read-suspend.ts";
import { styledResult } from "./styles.ts";

const MAX_READS = 10_000;

export async function withFilledReads<T>(host: Host, read: (resource: string) => Promise<ReadResult>, run: (host: Host) => T): Promise<T> {
  const cache = new Map<string, ReadResult>();
  const filled: Host = {
    roots: () => host.roots(),
    canRead: () => host.canRead(),
    path: host.path,
    renderers: () => host.renderers(),
    log: (level, message) => host.log(level, message),
    read(resource) {
      const hit = cache.get(resource);
      if (hit) return hit;
      throw new ReadSuspend(resource);
    },
  };
  for (let n = 0; n < MAX_READS; n++) {
    try {
      return run(filled);
    } catch (err) {
      if (!isReadSuspend(err)) throw err;
      if (cache.has(err.resource)) throw new Error(`read did not use the cached file: ${err.resource}`);
      cache.set(err.resource, await read(err.resource));
    }
  }
  throw new Error("too many file reads");
}

/**
 * Compile and apply styles. With a host, file reads go through `read`.
 * Without a host, this is the synchronous compile the CLI and tests use.
 */
export async function compileFilled(source: string, options: CompileOptions, read: (resource: string) => Promise<ReadResult>): Promise<CompileResult> {
  const finish = (host: Host | undefined): CompileResult => {
    const compiled = compile(source, host ? { ...options, host } : options);
    return styledResult(compiled, { filename: options.filename, source, host, readFile: options.readFile });
  };
  if (!options.host) return finish(undefined);
  return withFilledReads(options.host, read, finish);
}
