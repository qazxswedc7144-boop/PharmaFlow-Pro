// packages/auth/src/rbac.ts
/**
 * Compatibility Facade for PharmaFlow PRO Enterprise RBAC Layer
 * Delegates to canonical permission and role normalization mechanisms.
 *
 * IMPORTANT: this package is a client-side compatibility/UI hint only. It has
 * no tenant, branch, membership, or user-override context and MUST NOT be used
 * as a server authorization boundary. Do not treat role-only results as proof of an authenticated session. Server requests must be authorized by
 * server/services/rbac/AuthorizationService, which re-resolves TenantUser and
 * BranchUser membership and applies individual DENY overrides on every check.
 */

export type Role = 
  | 'ADMIN' 
  | 'ACCOUNTANT' 
  | 'PHARMACIST' 
  | 'CASHIER' 
  | 'AUDITOR' 
  | 'INVENTORY_MANAGER'
  | 'OWNER'
  | 'PLATFORM_OWNER'
  | 'TENANT_ADMIN'
  | 'CLERK'
  | 'USER'
  | string;

export type Permission =
  | 'invoice.create'
  | 'invoice.approve'
  | 'invoice.post'
  | 'stock.adjust'
  | 'journal.view'
  | 'audit.view'
  | 'user.manage'
  | 'branch.view'
  | 'branch.create'
  | 'branch.edit'
  | 'branch.transfer'
  | 'branch.report'
  | 'POS_ACCESS'
  | 'CREATE_INVOICE'
  | 'EDIT_INVOICE'
  | 'DELETE_INVOICE'
  | 'VIEW_REPORTS'
  | 'FINANCIAL_ACCESS'
  | 'MANAGE_SYSTEM'
  | 'sales.invoice.view'
  | 'sales.invoice.create'
  | 'sales.invoice.update'
  | 'sales.invoice.delete'
  | 'sales.invoice.approve'
  | 'sales.invoice.export'
  | 'sales.pos.access'
  | 'purchases.invoice.view'
  | 'purchases.invoice.create'
  | 'inventory.product.view'
  | 'inventory.stock.adjust'
  | 'accounting.journal.view'
  | 'accounting.journal.post'
  | 'settings.audit.view'
  | 'settings.system.manage'
  | 'users.manage'
  | 'branches.view'
  | string;

export const LEGACY_PERMISSION_ALIASES: Record<string, string> = {
  'invoice.create': 'sales.invoice.create',
  'invoice.approve': 'sales.invoice.approve',
  'invoice.post': 'accounting.journal.post',
  'stock.adjust': 'inventory.stock.adjust',
  'journal.view': 'accounting.journal.view',
  'audit.view': 'settings.audit.view',
  'user.manage': 'users.manage',
  'branch.view': 'branches.view',
  'branch.create': 'branches.create',
  'branch.edit': 'branches.update',
  'branch.transfer': 'branches.transfer',
  'branch.report': 'branches.report',
  'POS_ACCESS': 'sales.pos.access',
  'CREATE_INVOICE': 'sales.invoice.create',
  'EDIT_INVOICE': 'sales.invoice.update',
  'DELETE_INVOICE': 'sales.invoice.delete',
  'VIEW_REPORTS': 'reports.view',
  'FINANCIAL_ACCESS': 'accounting.journal.view',
  'MANAGE_SYSTEM': 'settings.system.manage'
};

export function normalizeRole(role: string | null | undefined): string {
  if (!role || typeof role !== 'string') return 'user';
  const trimmed = role.trim().toLowerCase();
  if (['admin', 'administrator', 'local-admin'].includes(trimmed)) return 'admin';
  if (['owner', 'platform_owner', 'tenant_admin'].includes(trimmed)) return trimmed;
  if (['accountant', 'inventory_manager', 'pharmacist', 'cashier', 'clerk', 'auditor'].includes(trimmed)) return trimmed;
  return trimmed || 'user';
}

export function resolveCanonicalPermission(permission: string): string {
  if (!permission) return '';
  return LEGACY_PERMISSION_ALIASES[permission] || permission;
}

const ADMIN_TENANT_PERMISSIONS = [
  'sales.invoice.view', 'sales.invoice.create', 'sales.invoice.update', 'sales.invoice.delete',
  'sales.invoice.approve', 'sales.invoice.export', 'sales.refund', 'sales.pos.access', 'sales.price.override',
  'purchases.invoice.view', 'purchases.invoice.create', 'purchases.invoice.update', 'purchases.invoice.delete',
  'purchases.invoice.approve', 'purchases.invoice.export',
  'inventory.product.view', 'inventory.product.create', 'inventory.product.update', 'inventory.product.delete',
  'inventory.adjust', 'inventory.batch.view', 'inventory.batch.manage', 'inventory.audit.view',
  'inventory.audit.perform', 'inventory.transfer.create', 'inventory.transfer.approve',
  'accounting.journal.view', 'accounting.journal.create', 'accounting.account.view',
  'accounting.voucher.create', 'accounting.voucher.view', 'accounting.reconcile',
  'reports.view', 'reports.export', 'reports.financial.view', 'reports.branch.view', 'reports.aging.view',
  'settings.view', 'settings.update', 'settings.backup.manage', 'settings.security.view', 'settings.audit.view',
  'users.view', 'users.create', 'users.update', 'branches.view', 'sync.view', 'sync.trigger', 'api.access'
];

const TENANT_ADMIN_PERMISSIONS = [
  ...ADMIN_TENANT_PERMISSIONS,
  'accounting.journal.post', 'accounting.account.manage',
  'users.delete', 'users.roles.manage', 'users.permissions.override',
  'organization.view', 'organization.manage', 'branches.manage',
  'sync.configure', 'sync.all_branches', 'api.keys.manage'
];

export const ROLE_PERMISSIONS: Record<string, string[]> = {
  ADMIN: ADMIN_TENANT_PERMISSIONS,
  admin: ADMIN_TENANT_PERMISSIONS,
  OWNER: TENANT_ADMIN_PERMISSIONS,
  owner: TENANT_ADMIN_PERMISSIONS,
  PLATFORM_OWNER: [],
  platform_owner: [],
  TENANT_ADMIN: TENANT_ADMIN_PERMISSIONS,
  tenant_admin: TENANT_ADMIN_PERMISSIONS,
  ACCOUNTANT: [
    'invoice.create', 'invoice.approve', 'invoice.post', 'journal.view', 'branch.view', 'branch.report',
    'sales.invoice.view', 'sales.invoice.export', 'purchases.invoice.view', 'purchases.invoice.export',
    'accounting.journal.view', 'accounting.journal.create', 'accounting.journal.post', 'accounting.account.view',
    'accounting.voucher.create', 'accounting.voucher.view', 'accounting.voucher.update', 'accounting.reconcile',
    'reports.view', 'reports.export', 'reports.financial.view', 'reports.financial.export', 'reports.aging.view', 'reports.branch.view',
    'branches.view', 'branches.report'
  ],
  accountant: [
    'invoice.create', 'invoice.approve', 'invoice.post', 'journal.view', 'branch.view', 'branch.report',
    'sales.invoice.view', 'sales.invoice.export', 'purchases.invoice.view', 'purchases.invoice.export',
    'accounting.journal.view', 'accounting.journal.create', 'accounting.journal.post', 'accounting.account.view',
    'accounting.voucher.create', 'accounting.voucher.view', 'accounting.voucher.update', 'accounting.reconcile',
    'reports.view', 'reports.export', 'reports.financial.view', 'reports.financial.export', 'reports.aging.view', 'reports.branch.view',
    'branches.view', 'branches.report'
  ],
  PHARMACIST: [
    'invoice.create', 'stock.adjust', 'branch.view', 'branch.transfer', 'branch.report',
    'sales.invoice.view', 'sales.invoice.create', 'sales.invoice.update', 'sales.invoice.export', 'sales.refund', 'sales.pos.access',
    'purchases.invoice.view', 'purchases.invoice.create',
    'inventory.product.view', 'inventory.batch.view', 'inventory.transfer.create',
    'reports.view', 'branches.view', 'branches.transfer', 'branches.report', 'partners.manage'
  ],
  pharmacist: [
    'invoice.create', 'stock.adjust', 'branch.view', 'branch.transfer', 'branch.report',
    'sales.invoice.view', 'sales.invoice.create', 'sales.invoice.update', 'sales.invoice.export', 'sales.refund', 'sales.pos.access',
    'purchases.invoice.view', 'purchases.invoice.create',
    'inventory.product.view', 'inventory.batch.view', 'inventory.transfer.create',
    'reports.view', 'branches.view', 'branches.transfer', 'branches.report', 'partners.manage'
  ],
  CASHIER: [
    'invoice.create', 'branch.view',
    'sales.pos.access', 'sales.invoice.create', 'sales.invoice.view',
    'inventory.product.view', 'branches.view'
  ],
  cashier: [
    'invoice.create', 'branch.view',
    'sales.pos.access', 'sales.invoice.create', 'sales.invoice.view',
    'inventory.product.view', 'branches.view'
  ],
  AUDITOR: [
    'journal.view', 'audit.view', 'branch.view', 'branch.report',
    'sales.invoice.view', 'sales.invoice.export', 'purchases.invoice.view', 'purchases.invoice.export',
    'inventory.product.view', 'inventory.batch.view', 'inventory.audit.view',
    'accounting.journal.view', 'accounting.account.view', 'accounting.voucher.view',
    'reports.view', 'reports.export', 'reports.financial.view', 'reports.financial.export', 'reports.branch.view', 'reports.aging.view',
    'settings.audit.view', 'settings.security.view'
  ],
  auditor: [
    'journal.view', 'audit.view', 'branch.view', 'branch.report',
    'sales.invoice.view', 'sales.invoice.export', 'purchases.invoice.view', 'purchases.invoice.export',
    'inventory.product.view', 'inventory.batch.view', 'inventory.audit.view',
    'accounting.journal.view', 'accounting.account.view', 'accounting.voucher.view',
    'reports.view', 'reports.export', 'reports.financial.view', 'reports.financial.export', 'reports.branch.view', 'reports.aging.view',
    'settings.audit.view', 'settings.security.view'
  ],
  INVENTORY_MANAGER: [
    'stock.adjust', 'branch.view', 'branch.transfer',
    'inventory.product.view', 'inventory.product.create', 'inventory.product.update', 'inventory.product.delete', 'inventory.stock.adjust', 'inventory.batch.view', 'inventory.batch.manage', 'inventory.audit.view', 'inventory.audit.perform', 'inventory.transfer.create', 'inventory.transfer.approve',
    'purchases.invoice.view', 'purchases.invoice.create', 'purchases.invoice.update',
    'reports.view', 'reports.export', 'branches.view', 'branches.transfer', 'branches.report'
  ],
  inventory_manager: [
    'stock.adjust', 'branch.view', 'branch.transfer',
    'inventory.product.view', 'inventory.product.create', 'inventory.product.update', 'inventory.product.delete', 'inventory.stock.adjust', 'inventory.batch.view', 'inventory.batch.manage', 'inventory.audit.view', 'inventory.audit.perform', 'inventory.transfer.create', 'inventory.transfer.approve',
    'purchases.invoice.view', 'purchases.invoice.create', 'purchases.invoice.update',
    'reports.view', 'reports.export', 'branches.view', 'branches.transfer', 'branches.report'
  ],
};

/**
 * Checks if a specific role contains a given permission (with canonical alias & normalization).
 */
export function hasPermission(role: string | Role, permission: Permission): boolean {
  if (!role) return false;
  const normalized = normalizeRole(role);
  const canonical = resolveCanonicalPermission(permission);
  if (!canonical || canonical === '*') return false;
  const list = ROLE_PERMISSIONS[normalized] || ROLE_PERMISSIONS[String(role).toUpperCase()] || [];
  return list.some(
    key => key !== '*' && (key === permission || resolveCanonicalPermission(key) === canonical)
  );
}

/**
 * Alias for hasPermission.
 */
export function can(role: string | Role, permission: Permission): boolean {
  return hasPermission(role, permission);
}

/**
 * Validates a list of permissions against a role (ALL must match).
 */
export function hasAllPermissions(role: string | Role, permissions: Permission[]): boolean {
  return permissions.every(p => hasPermission(role, p));
}

/**
 * Validates if ANY permission matches the role.
 */
export function hasAnyPermission(role: string | Role, permissions: Permission[]): boolean {
  return permissions.some(p => hasPermission(role, p));
}

