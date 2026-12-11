/** A tiny seeded generator. No dependency, and the same seed always yields the same stream. */

export interface Rng {
  /** Float in [0, 1). */
  next(): number;
  /** Integer in [0, max). */
  int(max: number): number;
  pick<T>(items: readonly T[]): T;
}

/** mulberry32. `seed` is taken as a 32-bit unsigned integer. */
export function rng(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(max: number) {
      return Math.floor(next() * max);
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)] as T;
    },
  };
}

const WORDS = ["box", "api", "user", "red", "n", "item", "row", "edge", "note"];
const CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-:.{};[]#\"'|\\@\n";

export interface Sample {
  source: string;
  files: Record<string, string>;
}

function word(random: Rng): string {
  return random.pick(WORDS);
}

/** Structured snippets that exercise the preprocessor, plus an in-memory import tree. */
export function structuredSample(random: Rng): Sample {
  const files: Record<string, string> = {
    "/mem/lib.d2t": "lib: Lib\n",
    "/mem/data.json": '{"n":2,"name":"Ann"}\n',
  };
  const pieces = [
    `vars: {\n  steps: [a; b]\n  templates: {\n    card: {\n      shape: circle\n      label: [[1]]\n    }\n  }\n  n: @data.json\n}`,
    `[[for item in steps]]\nlabel: [[item]]\n[[end]]`,
    `[[if n == 2]]\nyes\n[[else]]\nno\n[[end]]`,
    `[[card, ${word(random)}]]`,
    `# inert ${word(random)}`,
    `#> live [[item]]`,
    `"""\nblock ${word(random)}\n"""`,
    `shown: \\[[not a call]]`,
    `calc: |calc 1 + 2|`,
    `...@lib.d2t`,
    `${word(random)}: ${word(random)}`,
    `${word(random)} -> ${word(random)}: ${random.int(9)}`,
  ];
  const count = 3 + random.int(6);
  const lines: string[] = [];
  for (let i = 0; i < count; i++) lines.push(random.pick(pieces));
  return { source: `${lines.join("\n")}\n`, files };
}

/** Printable noise with the special tokens sprinkled in. */
export function randomSample(random: Rng): Sample {
  const specials = ["[[box]]", "[[if 1]]", "[[end]]", "[[for item in steps]]", "#>\n", "# c\n", '"""\n', "\\[[", "|calc 1|", "...@lib.d2t", "@data.json"];
  const length = 40 + random.int(280);
  let source = "";
  while (source.length < length) {
    if (random.int(5) === 0) source += random.pick(specials);
    else source += CHARS[random.int(CHARS.length)] ?? "x";
  }
  return {
    source,
    files: {
      "/mem/lib.d2t": "lib: Lib\n",
      "/mem/data.json": '{"n":1}\n',
    },
  };
}

/** Delete pieces while `fails` stays true. Used only to print a smaller input. */
export function shrink(source: string, fails: (candidate: string) => boolean): string {
  let current = source;
  const lines = () => current.split("\n");
  for (let i = 0; i < lines().length && i < 40; i++) {
    const next = lines().filter((_, index) => index !== i).join("\n");
    if (next.length > 0 && fails(next)) {
      current = next;
      i = -1;
    }
  }
  return current.length > 1500 ? `${current.slice(0, 1500)}\n…` : current;
}
