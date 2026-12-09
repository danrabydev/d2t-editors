/**
 * One in-flight compile per file.
 *
 * Starting a run aborts the previous signal. The caller must check
 * `signal.aborted` after every await and skip diagnostics, deletes, and
 * writes when it is set, so an older compile that finishes last cannot
 * publish.
 */

export function createCompileRuns() {
  const inflight = new Map<string, AbortController>();
  return {
    start(key: string): AbortSignal {
      inflight.get(key)?.abort();
      const controller = new AbortController();
      inflight.set(key, controller);
      return controller.signal;
    },
    settle(key: string, signal: AbortSignal) {
      if (inflight.get(key)?.signal === signal) inflight.delete(key);
    },
  };
}
