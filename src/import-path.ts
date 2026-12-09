/**
 * Path operations for a compile that has no host.
 * The browser bundle replaces this module. It does not run on the web,
 * where every compile is given a host.
 */

import path from "node:path";

export const importPath = {
  normalize: (file: string) => path.resolve(file),
  basename: (file: string) => path.basename(file),
  resolve: (file: string, spec: string) => path.resolve(path.dirname(file), spec),
};
