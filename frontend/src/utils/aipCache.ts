/**
 * Centralized, role-isolated, AIP year-based in-memory cache (stale-while-revalidate).
 * - Never stores raw file blobs/binaries (metadata & API JSON only).
 * - Scoped by `${userId}:${role}` and cleared on logout/user switch.
 */

interface CacheEntry<T = any> {
  data: T;
  fetchedAt: number;
  year: number | 'all';
  module: string;
}

const store = new Map<string, CacheEntry>();
let activeScope = 'anon';

const DEFAULT_FRESH_MS = 60 * 1000; // 60s before background revalidation
const DEFAULT_MAX_AGE_MS = 5 * 60 * 1000; // 5m hard expiry

export function setCacheUserScope(userId?: number | null, role?: string | null): void {
  const nextScope = userId && role ? `${userId}:${role}` : 'anon';
  if (nextScope !== activeScope) {
    store.clear();
    activeScope = nextScope;
  }
}

export function clearAllCache(): void {
  store.clear();
  activeScope = 'anon';
}

export function buildCacheKey(module: string, year: number | string | null | undefined, suffix = ''): string {
  const yr = year !== undefined && year !== null && String(year).trim() !== '' ? String(year).trim() : 'all';
  return `${activeScope}::${module}::${yr}::${suffix}`;
}

export function getCachedEntry<T = any>(
  key: string,
  { freshMs = DEFAULT_FRESH_MS, maxAgeMs = DEFAULT_MAX_AGE_MS } = {}
): { data: T; isFresh: boolean } | null {
  if (activeScope === 'anon') return null;
  const entry = store.get(key);
  if (!entry) return null;

  const age = Date.now() - entry.fetchedAt;
  if (age > maxAgeMs) {
    store.delete(key);
    return null;
  }
  return {
    data: entry.data as T,
    isFresh: age <= freshMs,
  };
}

export function setCachedEntry<T = any>(
  key: string,
  data: T,
  module: string,
  year: number | string | null | undefined
): void {
  if (activeScope === 'anon') return;
  const parsedYr = year !== undefined && year !== null && /^\d{4}$/.test(String(year).trim())
    ? Number(String(year).trim())
    : 'all';
  store.set(key, {
    data,
    fetchedAt: Date.now(),
    year: parsedYr,
    module,
  });
}

export function invalidateModule(moduleName: string): void {
  for (const [k, entry] of store.entries()) {
    if (entry.module === moduleName) {
      store.delete(k);
    }
  }
}

export function invalidateYear(year?: number | string | null): void {
  const yrNum = year !== undefined && year !== null && /^\d{4}$/.test(String(year).trim())
    ? Number(String(year).trim())
    : null;

  for (const [k, entry] of store.entries()) {
    if (yrNum === null || entry.year === yrNum || entry.year === 'all') {
      store.delete(k);
    }
  }
}

export function getCacheStats(): { entries: number; scope: string } {
  return { entries: store.size, scope: activeScope };
}
