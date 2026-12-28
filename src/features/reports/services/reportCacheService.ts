import { db } from '@/core/db';
import { useAuthStore } from '@/store/authStore';
import { getReportBranchScope, type ReportBranchScope } from '../utils/reportBranchScope';
import { isForbiddenBranchId, isForbiddenTenantId, normalizeScopeId } from '@/core/security/trustedScope';

export function buildReportCacheKey(
  key: string,
  scopeOrSelectedBranchId?: ReportBranchScope | string | null
): string {
  const scope = typeof scopeOrSelectedBranchId === 'object' && scopeOrSelectedBranchId !== null
    ? scopeOrSelectedBranchId
    : getReportBranchScope(
        typeof scopeOrSelectedBranchId === 'string' ? scopeOrSelectedBranchId : undefined
      );

  const rawTenantId = normalizeScopeId(scope.tenantId);
  const tenantId = isForbiddenTenantId(rawTenantId) ? 'no-tenant' : rawTenantId;
  const rawBranchId = normalizeScopeId(scope.branchId);
  const hasTrustedTenant = !isForbiddenTenantId(rawTenantId);
  const branchId = rawBranchId
    ? (isForbiddenBranchId(rawBranchId) ? 'no-branch' : rawBranchId)
    : (hasTrustedTenant && scope.canViewCrossBranch === true ? 'all' : 'no-branch');

  return `${tenantId}_${branchId}_${key}`;
}

interface CacheEntry<T> {
  version: number;
  data: T;
  CacheTimestamp: number;
  expiresAt: number;
  size: number;
}

class ReportCacheService {
  private cache: Map<string, CacheEntry<any>> = new Map();
  private readonly DEFAULT_TTL = 30 * 60 * 1000;
  private readonly MAX_ENTRIES = 30;

  constructor() {
    if (typeof window !== 'undefined') {
      setInterval(() => this.gc(), 60000);
    }
  }

  get<T>(key: string): T | null {
    const currentDataVersion = db.getDataVersion();
    const scopedKey = buildReportCacheKey(key);
    const entry = this.cache.get(scopedKey);
    if (!entry) return null;

    const now = Date.now();
    const isExpired = now - entry.CacheTimestamp > this.DEFAULT_TTL;
    const isOldVersion = entry.version !== currentDataVersion;
    if (isExpired || isOldVersion) {
      this.cache.delete(scopedKey);
      console.debug(`[CachePurge] Entry "${key}" removed. Reason: ${isExpired ? 'Time Limit' : 'Version Update'}`);
      return null;
    }
    return entry.data as T;
  }

  set(key: string, data: any, ttl: number = this.DEFAULT_TTL): void {
    if (this.cache.size >= this.MAX_ENTRIES) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey) this.cache.delete(firstKey);
    }
    const now = Date.now();
    this.cache.set(buildReportCacheKey(key), {
      version: db.getDataVersion(),
      data,
      CacheTimestamp: now,
      expiresAt: now + ttl,
      size: JSON.stringify(data).length
    });
  }

  gc(): void {
    const now = Date.now();
    let purgedCount = 0;
    for (const [key, entry] of this.cache.entries()) {
      if (now - entry.CacheTimestamp > this.DEFAULT_TTL) {
        this.cache.delete(key);
        purgedCount++;
      }
    }
    if (purgedCount > 0) {
      console.log(`[MemoryGC] Automatic cleaning complete. Purged ${purgedCount} stale report entries.`);
    }
  }

  purge(): void {
    this.cache.clear();
    console.warn('[MemoryManager] Global report cache forced purge.');
  }

  /** Test/diagnostic visibility without exposing mutable cache contents. */
  get size(): number {
    return this.cache.size;
  }
}

export const reportCache = new ReportCacheService();

type AuthCacheIdentity = Pick<
  ReturnType<typeof useAuthStore.getState>,
  | 'tenantId'
  | 'branchId'
  | 'isAuthenticated'
  | 'permissionsLoaded'
  | 'permissions'
  | 'user'
  | 'roles'
  | 'activeBranchIds'
  | 'branchContextLoaded'
>;

let authUnsubscribe: (() => void) | null = null;

function authIdentityChanged(next: AuthCacheIdentity, previous: AuthCacheIdentity): boolean {
  return next.tenantId !== previous.tenantId ||
    next.branchId !== previous.branchId ||
    next.isAuthenticated !== previous.isAuthenticated ||
    next.permissionsLoaded !== previous.permissionsLoaded ||
    next.permissions !== previous.permissions ||
    next.user !== previous.user ||
    next.roles !== previous.roles ||
    next.activeBranchIds !== previous.activeBranchIds ||
    next.branchContextLoaded !== previous.branchContextLoaded;
}

/** Install one auth listener; returned cleanup permits controlled teardown in tests/runtime. */
export function subscribeReportCacheToAuthChanges(): () => void {
  if (!authUnsubscribe && typeof useAuthStore?.subscribe === 'function') {
    authUnsubscribe = useAuthStore.subscribe((next, previous) => {
      if (authIdentityChanged(next, previous)) reportCache.purge();
    });
  }
  return () => {
    authUnsubscribe?.();
    authUnsubscribe = null;
  };
}

subscribeReportCacheToAuthChanges();
