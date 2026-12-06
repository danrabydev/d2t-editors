export interface Case {
  name: string;
  fn: () => Promise<void>;
  only?: string[];
  skip?: boolean;
}

export const cases: Case[] = [];
export const hooks = { afterEach: [] as (() => Promise<void>)[] };

/** `only` limits a case to the named scenarios. */
export function test(name: string, fn: () => Promise<void>, options: { only?: string[]; skip?: boolean } = {}) {
  cases.push({ name, fn, ...options });
}

export function afterEach(fn: () => Promise<void>) {
  hooks.afterEach.push(fn);
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function waitFor<T>(what: string, probe: () => T | Promise<T>, accept: (value: T) => boolean = Boolean, timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  let last: T | undefined;
  for (;;) {
    last = await probe();
    if (accept(last)) return last;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}; last value: ${JSON.stringify(last)}`);
    await sleep(60);
  }
}
