import { type Connection } from 'mongoose';

export interface RequiredIndexSpec {
  collection: string;
  /** Index name. If omitted, a matching index is searched by key+options. */
  name?: string;
  keys: Record<string, 1 | -1>;
  unique?: boolean;
  sparse?: boolean;
}

export interface IndexCheckResult {
  collection: string;
  name: string;
  ok: boolean;
  reason?: string;
}

export interface IndexReadinessSnapshot {
  status: 'pending' | 'ok' | 'error';
  checkedAt?: string;
  cacheAgeMs?: number;
  checks: IndexCheckResult[];
  error?: string;
}

interface CacheState {
  expiresAt: number;
  snapshot: IndexReadinessSnapshot;
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const MIN_CACHE_TTL_MS = 1_000;

function normalizeKeys(keys: Record<string, unknown>): Record<string, 1 | -1> {
  const normalized: Record<string, 1 | -1> = {};
  for (const [key, value] of Object.entries(keys)) {
    if (value === 1 || value === -1) normalized[key] = value;
  }
  return normalized;
}

function sameKeys(expected: Record<string, 1 | -1>, actual: Record<string, unknown>): boolean {
  const actualNormalized = normalizeKeys(actual);
  const expectedEntries = Object.entries(expected);
  const actualEntries = Object.entries(actualNormalized);
  if (expectedEntries.length !== actualEntries.length) return false;
  return expectedEntries.every(([key, value], index) => {
    const actualEntry = actualEntries[index];
    return actualEntry?.[0] === key && actualEntry?.[1] === value;
  });
}

export class IndexReadinessVerifier {
  private cache?: CacheState;
  private inFlight?: Promise<IndexReadinessSnapshot>;
  private readonly cacheTtlMs: number;

  constructor(
    private readonly getConnection: () => Connection,
    private readonly specs: readonly RequiredIndexSpec[],
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  ) {
    this.cacheTtlMs =
      Number.isSafeInteger(cacheTtlMs) && cacheTtlMs >= MIN_CACHE_TTL_MS
        ? cacheTtlMs
        : DEFAULT_CACHE_TTL_MS;
  }

  getSpecs(): readonly RequiredIndexSpec[] {
    return this.specs;
  }

  invalidate(): void {
    this.cache = undefined;
  }

  async getSnapshot(now = Date.now()): Promise<IndexReadinessSnapshot> {
    if (this.specs.length === 0) {
      return { status: 'ok', checks: [], checkedAt: new Date(now).toISOString(), cacheAgeMs: 0 };
    }

    const cached = this.cache;
    if (cached && cached.expiresAt > now) {
      return {
        ...cached.snapshot,
        cacheAgeMs: Math.max(
          0,
          now - Date.parse(cached.snapshot.checkedAt ?? new Date(now).toISOString()),
        ),
      };
    }

    if (!this.inFlight) {
      this.inFlight = this.verify(now).finally(() => {
        this.inFlight = undefined;
      });
    }

    // Never report healthy before a completed verification.
    if (!cached) {
      return this.inFlight;
    }

    // Stale cache: perform one refresh (deduped) and return its result.
    return this.inFlight;
  }

  async verify(now = Date.now()): Promise<IndexReadinessSnapshot> {
    const checks: IndexCheckResult[] = [];
    try {
      const connection = this.getConnection();
      if (connection.readyState !== 1 || !connection.db) {
        const snapshot: IndexReadinessSnapshot = {
          status: 'error',
          checkedAt: new Date(now).toISOString(),
          cacheAgeMs: 0,
          checks: [],
          error: 'MongoDB connection is not ready for index verification',
        };
        this.cache = { expiresAt: now + this.cacheTtlMs, snapshot };
        return snapshot;
      }

      const byCollection = new Map<string, RequiredIndexSpec[]>();
      for (const spec of this.specs) {
        const list = byCollection.get(spec.collection) ?? [];
        list.push(spec);
        byCollection.set(spec.collection, list);
      }

      for (const [collection, specs] of byCollection.entries()) {
        const existing = (await connection.db.collection(collection).indexes()) as Array<{
          name?: string;
          key?: Record<string, unknown>;
          unique?: boolean;
          sparse?: boolean;
        }>;

        for (const spec of specs) {
          const found = spec.name
            ? existing.find((index) => String(index.name) === spec.name)
            : existing.find((index) => {
                if (!sameKeys(spec.keys, index.key ?? {})) return false;
                const expectedUnique = spec.unique === true;
                const actualUnique = index.unique === true;
                if (expectedUnique !== actualUnique) return false;
                const expectedSparse = spec.sparse === true;
                const actualSparse = index.sparse === true;
                return expectedSparse === actualSparse;
              });

          const displayName = spec.name ?? Object.keys(spec.keys).join('_');
          if (!found) {
            checks.push({ collection, name: displayName, ok: false, reason: 'missing' });
            continue;
          }
          if (!sameKeys(spec.keys, found.key ?? {})) {
            checks.push({ collection, name: displayName, ok: false, reason: 'key_mismatch' });
            continue;
          }
          const expectedUnique = spec.unique === true;
          const actualUnique = found.unique === true;
          if (expectedUnique !== actualUnique) {
            checks.push({ collection, name: displayName, ok: false, reason: 'unique_mismatch' });
            continue;
          }
          const expectedSparse = spec.sparse === true;
          const actualSparse = found.sparse === true;
          if (expectedSparse !== actualSparse) {
            checks.push({ collection, name: displayName, ok: false, reason: 'sparse_mismatch' });
            continue;
          }
          checks.push({ collection, name: String(found.name ?? displayName), ok: true });
        }
      }

      const ok = checks.every((check) => check.ok);
      const snapshot: IndexReadinessSnapshot = {
        status: ok ? 'ok' : 'error',
        checkedAt: new Date(now).toISOString(),
        cacheAgeMs: 0,
        checks,
        ...(ok ? {} : { error: 'Required MongoDB indexes are missing or incompatible' }),
      };
      this.cache = { expiresAt: now + this.cacheTtlMs, snapshot };
      return snapshot;
    } catch (error) {
      const snapshot: IndexReadinessSnapshot = {
        status: 'error',
        checkedAt: new Date(now).toISOString(),
        cacheAgeMs: 0,
        checks,
        error: error instanceof Error ? error.message : String(error),
      };
      // Cache failures briefly to avoid hammering DB on every probe, but keep unhealthy.
      this.cache = { expiresAt: now + this.cacheTtlMs, snapshot };
      return snapshot;
    }
  }
}
