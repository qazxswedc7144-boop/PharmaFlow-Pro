import { vi } from 'vitest';
import { TokenProvider } from '@/services/auth/tokenProvider';

// Phase C only: replace HTTP boundaries required by in-memory workflow tests.
// No production transport, authorization, accounting, or inventory code is mocked.
const originalFetch = globalThis.fetch.bind(globalThis);

vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
  const requestUrl = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url;
  const pathname = requestUrl.startsWith('http')
    ? new URL(requestUrl).pathname
    : requestUrl.split('?')[0];
  const headers = new Headers(init?.headers);
  const session = TokenProvider.getCurrentSession();
  // UnifiedTransport currently emits both canonical and lower-case spellings.
  // Fetch coalesces identical names into comma-separated values; preserve and
  // validate every value, then use the authenticated session as the authority.
  const tenantHeaderValues = (headers.get('X-Tenant-ID') || '').split(',').map(value => value.trim()).filter(Boolean);
  const branchHeaderValues = (headers.get('X-Branch-ID') || '').split(',').map(value => value.trim()).filter(Boolean);
  const trustedTenantId = session.tenantId || '';
  const branchId = session.branchId || session.user?.branchId || session.user?.branch_id || '';

  if (pathname === '/api/accounting/periods') {
    const body = init?.body && typeof init.body === 'string'
      ? (() => { try { return JSON.parse(init.body); } catch { return {}; } })()
      : {};
    const bodyTenantId = typeof body?.tenantId === 'string' ? body.tenantId.trim() : '';
    if (
      !session.isAuthenticated ||
      !session.token ||
      !trustedTenantId ||
      tenantHeaderValues.some(value => value !== trustedTenantId) ||
      (bodyTenantId && bodyTenantId !== trustedTenantId)
    ) {
      return new Response(JSON.stringify({ success: false, error: 'TENANT_CONTEXT_MISMATCH' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    const scopedTenant = trustedTenantId;
    const periodId = `phase-c-open-period-${scopedTenant.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    return new Response(JSON.stringify({
      success: true,
      periods: [{
        id: periodId,
        clientId: periodId,
        startDate: '2000-01-01T00:00:00.000Z',
        endDate: '2100-12-31T23:59:59.999Z',
        isLocked: false,
        lockedBy: null,
        lockedAt: null
      }]
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (pathname === '/api/auth/branch-context') {
    // The simulated server derives ownership from the authenticated session,
    // never by echoing caller-supplied tenant/branch headers.
    const trustedTenantId = session.tenantId || session.user?.tenantId || session.user?.tenant_id || '';
    const trustedBranchId = session.branchId || session.user?.branchId || session.user?.branch_id || '';
    if (
      !session.isAuthenticated ||
      !session.token ||
      !trustedTenantId ||
      !trustedBranchId ||
      tenantHeaderValues.some(value => value !== trustedTenantId) ||
      branchHeaderValues.some(value => value !== trustedBranchId)
    ) {
      return new Response(JSON.stringify({
        success: false,
        error: 'BRANCH_MEMBERSHIP_REQUIRED'
      }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({
      success: true,
      data: {
        id: trustedBranchId,
        code: trustedBranchId,
        name: 'Phase C Test Branch',
        tenantId: trustedTenantId,
        isActive: true
      },
      contextCorrected: false
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (pathname === '/api/saas/subscription-status') {
    // Authenticated Phase C endpoint stub; scope is derived from the session,
    // never from an untrusted request payload or tenant header.
    if (
      !session.isAuthenticated ||
      !session.token ||
      !trustedTenantId ||
      tenantHeaderValues.some(value => value !== trustedTenantId)
    ) {
      return new Response(JSON.stringify({ success: false, error: 'TENANT_CONTEXT_MISMATCH' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({
      success: true,
      data: {
        tenantId: trustedTenantId,
        tenantName: 'Phase C Test Tenant',
        branchName: null,
        plan: 'BUSINESS',
        planName: 'Phase C Test Plan',
        subscriptionStatus: 'ACTIVE',
        currentUsage: 0,
        transactionLimit: -1,
        warningThreshold: 180,
        maxBranches: 100,
        maxUsers: 1000,
        startsAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2100-01-01T00:00:00.000Z',
        isTrial: false,
        isBlocked: false,
        isWarning: false,
        isPlatformOwnerExempt: false
      }
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (pathname === '/api/invoices/sales-policy') {
    if (!session.isAuthenticated || !session.token || !session.tenantId) {
      return new Response(JSON.stringify({ success: false, error: 'TENANT_REQUIRED' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({
      success: true,
      policy: {
        tenantId: session.tenantId,
        maxDiscountPercent: '100',
        taxRatePercent: '0',
        taxMode: 'NONE',
        updatedAt: '2026-11-23T00:00:00.000Z'
      }
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // Do not let an unconfigured relative API call hang on network retries.
  if (pathname.startsWith('/api/')) {
    throw new Error(`Unexpected API request in Phase C test harness: ${pathname}`);
  }

  return originalFetch(input, init);
});
