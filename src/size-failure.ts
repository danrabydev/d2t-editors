/** RangeError covers V8 stack overflows and "Invalid string length". */
export function isSizeFailure(err: unknown): err is RangeError {
  return err instanceof RangeError;
}
