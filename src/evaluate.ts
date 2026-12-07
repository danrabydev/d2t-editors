/** A value a calc expression can produce. */
export type CalcValue = number | string | boolean;

/**
 * Names in scope for one expression.
 * The nearest `vars` block up the container chain wins.
 */
export interface CalcScope {
  get(name: string): CalcValue | undefined;
}

/** Evaluates one calc expression. No value is produced. */
export function evaluate(expr: string, scope: CalcScope): CalcValue | undefined {
  return undefined;
}
