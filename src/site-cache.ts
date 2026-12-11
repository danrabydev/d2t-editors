import { templateSites, type ForeignTemplate, type TemplateSite } from "./templates.ts";

/** How many document versions CodeLens and hover keep, including in-flight loads. */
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

interface Inflight {
  document: string;
  version: number;
  promise: Promise<EditorSites>;
}

const cache = new Map<string, EditorSites>();
const pending = new Map<string, Inflight>();
/** Highest version asked for each document. Older loads are not retained. */
const newest = new Map<string, number>();

function idOf(key: SiteCacheKey): string {
  return `${key.document}\0${key.version}`;
}

function noteVersion(document: string, version: number) {
  const prev = newest.get(document);
  if (prev === undefined || version >= prev) newest.set(document, version);
}

function isCurrent(document: string, version: number): boolean {
  return newest.get(document) === version;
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

function retain(id: string, document: string, version: number, value: EditorSites): EditorSites {
  if (!isCurrent(document, version)) return value;
  return remember(id, value);
}

function cached(id: string): EditorSites | undefined {
  const hit = cache.get(id);
  if (!hit) return undefined;
  cache.delete(id);
  cache.set(id, hit);
  return hit;
}

/** Drop older in-flight versions of this document, then keep at most {@link MAX_SITE_CACHE} loads. */
function track(id: string, document: string, version: number, promise: Promise<EditorSites>) {
  for (const [otherId, entry] of pending) {
    if (entry.document === document && entry.version < version) pending.delete(otherId);
  }
  pending.set(id, { document, version, promise });
  while (pending.size > MAX_SITE_CACHE) {
    const oldest = pending.keys().next().value;
    if (oldest === undefined || oldest === id) break;
    pending.delete(oldest);
  }
}

function finish(id: string, promise: Promise<EditorSites>) {
  if (pending.get(id)?.promise === promise) pending.delete(id);
}

/** One expansion budget per document version, shared by CodeLens and hover. */
export function editorSites(key: SiteCacheKey, load: () => Loaded): EditorSites {
  const id = idOf(key);
  noteVersion(key.document, key.version);
  const hit = cached(id);
  if (hit) return hit;
  const loaded = load();
  return retain(id, key.document, key.version, { text: loaded.text, sites: templateSites(loaded.text, loaded.foreign) });
}

export async function editorSitesAsync(key: SiteCacheKey, load: () => Promise<Loaded>): Promise<EditorSites> {
  const id = idOf(key);
  noteVersion(key.document, key.version);
  const hit = cached(id);
  if (hit) return hit;
  const inflight = pending.get(id);
  if (inflight) return inflight.promise;
  const promise = load().then(
    (loaded) => {
      finish(id, promise);
      return retain(id, key.document, key.version, { text: loaded.text, sites: templateSites(loaded.text, loaded.foreign) });
    },
    (err: unknown) => {
      finish(id, promise);
      throw err;
    },
  );
  track(id, key.document, key.version, promise);
  return promise;
}

/** In-flight loads still held by the cache. Older versions of a document are not among them. */
export function pendingSiteLoads(): number {
  return pending.size;
}

export function resetSiteCache(): void {
  cache.clear();
  pending.clear();
  newest.clear();
}
