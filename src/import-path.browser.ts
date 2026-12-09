/**
 * Browser stand-in for the no-host path helper.
 * The web extension always compiles with a host, so these are not called.
 */

function unavailable(): never {
  throw new Error("This host resolves imports without a Node path module");
}

export const importPath = {
  normalize: unavailable,
  basename: unavailable,
  resolve: unavailable,
};
