import { templateSites, type ForeignTemplate, type TemplateSite } from "./templates.ts";

/** How many document versions CodeLens and hover keep. */
export const MAX_SITE_CACHE = 8;

export interface SiteCacheKey {
  document: string;
  version: number;
}

export interface EditorSites {
  text: string;
  sites: TemplateSite[];
}

interface Loaded {
  text: string;
  foreign: ForeignTemplate[];
}

const cache = new Map<string, EditorSites>();
const pending = new Map<string, Promise<EditorSites>>();

function idOf(key: SiteCacheKey): string {
  return `${key.document}\0${key.version}`;
}

function remember(id: string, value: EditorSites): EditorSites {
  cache.delete(id);
  cache.set(id, value);
  while (cache.size > MAX_SITE_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return value;
}

function cached(id: string): EditorSites | undefined {
  const hit = cache.get(id);
  if (!hit) return undefined;
  cache.delete(id);
  cache.set(id, hit);
  return hit;
}

/** One expansion budget per document version, shared by CodeLens and hover. */
export function editorSites(key: SiteCacheKey, load: () => Loaded): EditorSites {
  const id = idOf(key);
  const hit = cached(id);
  if (hit) return hit;
  const loaded = load();
  return remember(id, { text: loaded.text, sites: templateSites(loaded.text, loaded.foreign) });
}

export async function editorSitesAsync(key: SiteCacheKey, load: () => Promise<Loaded>): Promise<EditorSites> {
  const id = idOf(key);
  const hit = cached(id);
  if (hit) return hit;
  const inflight = pending.get(id);
  if (inflight) return inflight;
  const promise = load().then(
    (loaded) => {
      pending.delete(id);
      return remember(id, { text: loaded.text, sites: templateSites(loaded.text, loaded.foreign) });
    },
    (err: unknown) => {
      pending.delete(id);
      throw err;
    },
  );
  pending.set(id, promise);
  return promise;
}

export function resetSiteCache(): void {
  cache.clear();
  pending.clear();
}
