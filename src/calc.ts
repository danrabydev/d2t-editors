/**
 * `|calc ...|` and `||calc ...||` block strings inside `vars`.
 * This runs at the end of compile, after imports and templates expand.
 * The text is returned unchanged.
 */
export function resolveCalc(d2: string): string {
  return d2;
}
