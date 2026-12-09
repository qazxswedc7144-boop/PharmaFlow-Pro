import { describe, expect, it, vi } from 'vitest';
import { attemptNavigation, canNavigateToSubscriptionRecovery, hasNavigationPermission, isSubscriptionRecoveryRoute, resolveNavigationTarget } from './navigationPermissions';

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
  it('recognizes only the subscription tab and SaaS portal as recovery routes', () => {
    expect(isSubscriptionRecoveryRoute('settings', { tab: 'subscription' })).toBe(true);
    expect(isSubscriptionRecoveryRoute('saas-portal')).toBe(true);
    expect(isSubscriptionRecoveryRoute('settings', { tab: 'users' })).toBe(false);
    expect(isSubscriptionRecoveryRoute('settings', { tab: 'security' })).toBe(false);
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
