/** The web bundle cannot spawn d2. The desktop module is not included. */
export function createBinaryRenderer(): never {
  throw new Error("the d2 binary is not available on the web");
}
