/**
 * The ordered renderer list a host registers.
 *
 * Desktop puts the native binary first and the WASM factory after it.
 * The WASM factory is not called when the binary renders. A web host
 * registers only the WASM factory and does not resolve a binary.
 * Restricted Mode omits the WASM factory: the preview stays refused,
 * and d2 is not spawned.
 */

import type { Host, RendererFactory } from "./host.ts";
import type { BinaryRendererOptions } from "./render-binary.ts";
import { noteBinaryVersion, type WasmFiles, type WasmLoader } from "./render-wasm.ts";

export interface RendererChainOptions extends WasmFiles {
  /** No native binary. `resolveBinary` is not called. */
  web?: boolean;
  /**
   * When false, the WASM factory is left out even if `loadWasm` is set.
   * Restricted Mode passes false.
   */
  allowWasm?: boolean;
  resolveBinary?: () => Promise<BinaryRendererOptions>;
  loadWasm?: WasmLoader;
}

export function rendererFactories(options: RendererChainOptions): RendererFactory[] {
  const factories: RendererFactory[] = [];
  if (!options.web) {
    const resolveBinary = options.resolveBinary ?? (async () => ({ bin: null, detail: "d2 was not found" }));
    factories.push(async () => {
      const { createBinaryRenderer } = await import("./render-binary.ts");
      return createBinaryRenderer(async () => {
        const resolved = await resolveBinary();
        if (resolved.bin && resolved.version) noteBinaryVersion(options.log, resolved.version);
        return resolved;
      });
    });
  }
  if (options.allowWasm !== false && options.loadWasm) {
    const loadWasm = options.loadWasm;
    factories.push(async () => {
      const { createWasmRenderer } = await import("./render-wasm.ts");
      return createWasmRenderer(loadWasm, options);
    });
  }
  return factories;
}
