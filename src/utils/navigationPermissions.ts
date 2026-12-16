export type PermissionCheck = (permission: string) => boolean;
export type AnyPermissionCheck = (permissions: string[]) => boolean;
export type NavigationDenied = () => void;

/** Subscription recovery routes remain reachable for blocked tenants without granting settings access. */
export function isSubscriptionRecoveryRoute(view: string, params?: any, isPlatformOwner = false): boolean {
  return (view === 'saas-portal' && isPlatformOwner) ||
    (view === 'settings' && params?.tab === 'subscription');
}

export type SubscriptionUpgradeNavigator = (
  view: string,
  params: any,
  options: { allowSubscriptionRecovery: boolean }
) => void;

/** Build the same upgrade callback passed to subscription UI controls. */
export function createSubscriptionUpgradeHandler(
  handleNav: SubscriptionUpgradeNavigator,
  isPlatformOwner: boolean
): () => void {
  return () => {
    if (isPlatformOwner) {
      handleNav('saas-portal', null, { allowSubscriptionRecovery: true });
      return;
    }
    handleNav('settings', { tab: 'subscription' }, { allowSubscriptionRecovery: true });
  };
}

export function canNavigateToSubscriptionRecovery(
  view: string,
  params: any,
  explicitlyAllowed: boolean,
  isPlatformOwner: boolean
): boolean {
  return explicitlyAllowed && isSubscriptionRecoveryRoute(view, params, isPlatformOwner);
}

export const VIEW_PERMISSION_REQUIREMENTS: Record<string, string[]> = {
  sales: ['sales.invoice.view'],
  purchases: ['purchases.invoice.view'],
  inventory: ['inventory.product.view'],
  'inventory-audit': ['inventory.audit.view'],
  suppliers: ['partners.view'],
  logs: ['settings.audit.view'],
  'audit-history': ['settings.audit.view'],
  settings: ['settings.view'],
  accounting: ['accounting.journal.view'],
  reconciliation: ['accounting.reconcile'],
  cashboxes: ['accounting.voucher.view'],
  'system-health': ['settings.security.view'],
  'sales-archive': ['sales.invoice.view'],
  'purchases-archive': ['purchases.invoice.view'],
  'invoices-archive': ['sales.invoice.view', 'purchases.invoice.view'],
  'invoice-history': ['sales.invoice.view'],
  'adjustments-archive': ['inventory.audit.view'],
  'adjustments-registry': ['inventory.audit.view'],
  'supplier-payment': ['accounting.voucher.view'],
  'customer-receipt': ['accounting.voucher.view'],
  vouchers: ['accounting.voucher.view'],
  'aging-report': ['reports.aging.view'],
  'financial-dashboard': ['reports.financial.view'],
  partners: ['partners.view'],
  reports: ['reports.view'],
  'advanced-reports': ['reports.view'],
  backup: ['settings.backup.manage'],
  'saas-portal': ['organization.view'],
  'security-audit': ['settings.security.view'],
  'fifo-audit-temp': ['inventory.audit.view'],
  branches: ['branches.view'],
  'branch-transfers': ['branches.view'],
  'branch-reports': ['reports.branch.view'],
  consolidation: ['reports.financial.view'],
  'reports/remaining-stock': ['reports.view'],
  'reports/item-profits': ['reports.view'],
  'reports/customer-profit': ['reports.view'],
  'reports/supplier-profit': ['reports.view'],
  'reports/account-movement': ['reports.view'],
  'reports/purchases-by-item': ['reports.view'],
  'reports/sales-by-item': ['reports.view'],
  'reports/item-movement-details': ['reports.view'],
  'reports/expiry-items': ['reports.view'],
  'reports/financial-engine': ['reports.financial.view']
};

export const DASHBOARD_PERMISSION_REQUIREMENTS = [
  'sales.invoice.view', 'purchases.invoice.view', 'inventory.product.view',
  'accounting.journal.view', 'reports.view', 'partners.view', 'branches.view', 'settings.view'
];

export function resolveLegacyInvoicesArchiveRoute(hasPermission: PermissionCheck): string {
  const canViewSales = hasPermission('sales.invoice.view');
  const canViewPurchases = hasPermission('purchases.invoice.view');
  if (canViewSales && canViewPurchases) return 'invoices-archive';
  if (canViewSales) return 'sales-archive';
  if (canViewPurchases) return 'purchases-archive';
  return 'invoices-archive';
}

export function hasNavigationPermission(
  view: string,
  hasPermission: PermissionCheck,
  _hasAnyPermission: AnyPermissionCheck
): boolean {
  if (['login', 'privacy', 'terms', 'dashboard'].includes(view)) return true;
  if (view === 'invoices-archive') {
    return hasPermission('sales.invoice.view') && hasPermission('purchases.invoice.view');
  }
  const required = VIEW_PERMISSION_REQUIREMENTS[view];
  return Array.isArray(required) && required.length > 0 && required.some(hasPermission);
}

export function attemptNavigation(
  view: string,
  hasPermission: PermissionCheck,
  hasAnyPermission: AnyPermissionCheck,
  onDenied: NavigationDenied
): boolean {
  if (hasNavigationPermission(view, hasPermission, hasAnyPermission)) return true;
  onDenied();
  return false;
}

export function resolveNavigationTarget(
  view: string,
  hasPermission: PermissionCheck,
  hasAnyPermission: AnyPermissionCheck,
  onDenied: NavigationDenied
): string {
  if (hasNavigationPermission(view, hasPermission, hasAnyPermission)) return view;
  onDenied();
  return 'dashboard';
}
