import { describe, expect, it, vi } from 'vitest';
import { attemptNavigation, canNavigateToSubscriptionRecovery, createSubscriptionUpgradeHandler, hasNavigationPermission, isSubscriptionRecoveryRoute, resolveLegacyInvoicesArchiveRoute, resolveNavigationTarget, VIEW_PERMISSION_REQUIREMENTS } from './navigationPermissions';
import { REPORT_CARDS } from '../features/reports/pages/ReportsModule';

describe('navigation authorization', () => {
  const deny = () => false;
  const allow = () => true;

  it('denies NO_ACCESS on all critical operational sections', () => {
    for (const section of ['sales', 'purchases', 'inventory', 'security-audit', 'audit-history', 'reconciliation', 'inventory-audit']) {
      expect(hasNavigationPermission(section, deny, deny)).toBe(false);
    }
  });

  it('requires read permission rather than create or POS access', () => {
    expect(hasNavigationPermission('sales', (key) => key === 'sales.invoice.view', deny)).toBe(true);
    expect(hasNavigationPermission('sales', (key) => key === 'sales.pos.access', deny)).toBe(false);
    expect(hasNavigationPermission('purchases', (key) => key === 'purchases.invoice.view', deny)).toBe(true);
    expect(hasNavigationPermission('purchases', (key) => key === 'purchases.invoice.create', deny)).toBe(false);
    expect(hasNavigationPermission('inventory', (key) => key === 'inventory.product.view', deny)).toBe(true);
    expect(hasNavigationPermission('inventory', (key) => key === 'inventory.stock.adjust', deny)).toBe(false);
    expect(hasNavigationPermission('security-audit', (key) => key === 'settings.security.view', deny)).toBe(true);
    expect(hasNavigationPermission('audit-history', (key) => key === 'settings.audit.view', deny)).toBe(true);
    expect(hasNavigationPermission('reconciliation', (key) => key === 'accounting.reconcile', deny)).toBe(true);
  });

  it('keeps dashboard as the safe authenticated landing page', () => {
    expect(hasNavigationPermission('dashboard', deny, deny)).toBe(true);
  });

  it('denies unknown routes', () => {
    expect(hasNavigationPermission('unmapped-section', allow, allow)).toBe(false);
  });

  it.each(['sales', 'purchases', 'inventory', 'security-audit', 'reconciliation', 'inventory-audit'])(
    'blocks a click on %s before opening the page and emits the exact toast',
    (section) => {
      const toast = vi.fn();
      const openPage = vi.fn();
      const allowed = attemptNavigation(section, deny, deny, () => toast('لا توجد صلاحية'));
      if (allowed) openPage(section);
      expect(allowed).toBe(false);
      expect(openPage).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledOnce();
      expect(toast).toHaveBeenCalledWith('لا توجد صلاحية');
    }
  );

  it('allows navigation when the read permission is explicitly granted', () => {
    expect(attemptNavigation('sales', (key) => key === 'sales.invoice.view', deny, vi.fn())).toBe(true);
  });
});

describe('direct URL authorization', () => {
  it.each(['sales', 'purchases', 'inventory', 'audit-history', 'reconciliation', 'inventory-audit'])(
    'redirects a direct URL for %s to dashboard and reports the same denial',
    (route) => {
      const toast = vi.fn();
      const target = resolveNavigationTarget(route, () => false, () => false, () => toast('لا توجد صلاحية'));
      expect(target).toBe('dashboard');
      expect(toast).toHaveBeenCalledOnce();
      expect(toast).toHaveBeenCalledWith('لا توجد صلاحية');
    }
  );
});


describe('subscription recovery navigation', () => {
  it('keeps subscription settings available to tenant users but reserves SaaS portal recovery for platform owners', () => {
    expect(isSubscriptionRecoveryRoute('settings', { tab: 'subscription' }, false)).toBe(true);
    expect(hasNavigationPermission('saas-portal', (permission) => permission === 'organization.view', () => false)).toBe(true);
    expect(isSubscriptionRecoveryRoute('saas-portal', null, false)).toBe(false);
    expect(isSubscriptionRecoveryRoute('saas-portal', null, true)).toBe(true);
    expect(isSubscriptionRecoveryRoute('settings', { tab: 'users' }, false)).toBe(false);
    expect(isSubscriptionRecoveryRoute('settings', { tab: 'security' }, false)).toBe(false);
  });

  it('does not weaken ordinary settings navigation requirements', () => {
    expect(hasNavigationPermission('settings', () => false, () => false)).toBe(false);
    expect(hasNavigationPermission('settings', (permission) => permission === 'settings.view', () => false)).toBe(true);
  });
});


describe('subscription recovery permission boundary', () => {
  it('allows the explicitly requested recovery route without granting other settings tabs', () => {
    expect(canNavigateToSubscriptionRecovery('settings', { tab: 'subscription' }, true, false)).toBe(true);
    expect(canNavigateToSubscriptionRecovery('settings', { tab: 'users' }, true, false)).toBe(false);
    expect(canNavigateToSubscriptionRecovery('settings', { tab: 'security' }, true, false)).toBe(false);
    expect(canNavigateToSubscriptionRecovery('saas-portal', null, true, false)).toBe(false);
    expect(canNavigateToSubscriptionRecovery('saas-portal', null, true, true)).toBe(true);
  });
});

describe('subscription upgrade action routing', () => {
  it.each([
    [false, 'settings', { tab: 'subscription' }],
    [true, 'saas-portal', null],
  ] as const)('routes upgrade action for platformOwner=%s to the correct recovery destination', (isPlatformOwner, expectedView, expectedParams) => {
    const toast = vi.fn();
    const handleNav = vi.fn((view: string, params: any, options: { allowSubscriptionRecovery: boolean }) => {
      const isRecovery = canNavigateToSubscriptionRecovery(
        view, params, options.allowSubscriptionRecovery, isPlatformOwner
      );
      if (!isRecovery) {
        attemptNavigation(view, () => false, () => false, () => toast('لا توجد صلاحية'));
      }
    });

    const handleUpgradeTrial = createSubscriptionUpgradeHandler(handleNav, isPlatformOwner);
    // This is the callback supplied to SubscriptionBlockadeBackdrop's "اشترك الآن" button.
    handleUpgradeTrial();

    expect(handleNav).toHaveBeenCalledOnce();
    expect(handleNav).toHaveBeenCalledWith(expectedView, expectedParams, { allowSubscriptionRecovery: true });
    expect(toast).not.toHaveBeenCalled();
  });
});


describe('reports center navigation authorization', () => {
  const reportRoutes = [...REPORT_CARDS.map((card) => card.route), 'advanced-reports'];

  it.each(reportRoutes)('recognizes %s and enforces reports permissions with fail-closed denial', (route) => {
    expect(VIEW_PERMISSION_REQUIREMENTS[route]).toBeDefined();

    const hasReportsPermission = (permission: string) =>
      permission === 'reports.view' || permission === 'reports.financial.view' || permission === 'reports.aging.view';

    expect(hasNavigationPermission(route, hasReportsPermission, (keys) => keys.some(hasReportsPermission))).toBe(true);

    const toast = vi.fn();
    expect(hasNavigationPermission(route, () => false, () => false)).toBe(false);
    expect(attemptNavigation(route, () => false, () => false, () => toast('لا توجد صلاحية'))).toBe(false);
    expect(toast).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith('لا توجد صلاحية');
  });
});

describe('sales and purchases archive authorization boundary', () => {
  const saleOnly = (permission: string) => permission === 'sales.invoice.view';
  const purchaseOnly = (permission: string) => permission === 'purchases.invoice.view';
  const both = (permission: string) => saleOnly(permission) || purchaseOnly(permission);
  const none = () => false;

  it('requires the matching section permission for each separated archive', () => {
    expect(VIEW_PERMISSION_REQUIREMENTS['sales-archive']).toEqual(['sales.invoice.view']);
    expect(VIEW_PERMISSION_REQUIREMENTS['purchases-archive']).toEqual(['purchases.invoice.view']);
    expect(hasNavigationPermission('sales-archive', saleOnly, () => false)).toBe(true);
    expect(hasNavigationPermission('sales-archive', purchaseOnly, () => false)).toBe(false);
    expect(hasNavigationPermission('purchases-archive', purchaseOnly, () => false)).toBe(true);
    expect(hasNavigationPermission('purchases-archive', saleOnly, () => false)).toBe(false);
  });

  it('locks legacy archive routes to the only permitted section and reserves mixed access for both', () => {
    expect(resolveLegacyInvoicesArchiveRoute(saleOnly)).toBe('sales-archive');
    expect(resolveLegacyInvoicesArchiveRoute(purchaseOnly)).toBe('purchases-archive');
    expect(resolveLegacyInvoicesArchiveRoute(both)).toBe('invoices-archive');
    expect(resolveLegacyInvoicesArchiveRoute(none)).toBe('invoices-archive');
    expect(hasNavigationPermission('invoices-archive', none, () => false)).toBe(false);
    expect(hasNavigationPermission('invoices-archive', saleOnly, () => false)).toBe(false);
    expect(hasNavigationPermission('invoices-archive', purchaseOnly, () => false)).toBe(false);
    expect(hasNavigationPermission('invoices-archive', both, () => false)).toBe(true);
  });

  it('denies users with only the opposite section permission or no archive permission', () => {
    expect(attemptNavigation('sales-archive', purchaseOnly, () => false, vi.fn())).toBe(false);
    expect(attemptNavigation('purchases-archive', saleOnly, () => false, vi.fn())).toBe(false);
    expect(attemptNavigation('sales-archive', none, () => false, vi.fn())).toBe(false);
    expect(attemptNavigation('purchases-archive', none, () => false, vi.fn())).toBe(false);
  });
});
