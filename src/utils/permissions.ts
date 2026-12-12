// src/utils/permissions.ts
import { Permission } from '@/types';

/**
 * PharmaFlow PRO ERP — Canonical Roles
 */
export type CanonicalRole = 
  | 'platform_owner'
  | 'owner'
  | 'tenant_admin'
  | 'admin'
  | 'accountant'
  | 'inventory_manager'
  | 'pharmacist'
  | 'cashier'
  | 'clerk'
  | 'auditor'
  | 'user';

/**
 * Normalizes any role variation into a canonical lowercase role string.
 * Supports: 'ADMIN', 'Admin', 'admin', 'Administrator', 'local-admin', etc.
 */
export function normalizeRole(role: string | null | undefined): string {
  if (!role || typeof role !== 'string') return 'user';
  const trimmed = role.trim().toLowerCase();
  
  switch (trimmed) {
    case 'platform_owner':
    case 'platformowner':
    case 'superadmin':
    case 'super_admin':
      return 'platform_owner';
    case 'owner':
      return 'owner';
    case 'tenant_admin':
    case 'tenantadmin':
    case 'tenant-admin':
      return 'tenant_admin';
    case 'admin':
    case 'administrator':
    case 'local-admin':
    case 'مدير':
    case 'مدير نظام':
    case 'مدير النظام':
      return 'admin';
    case 'accountant':
      return 'accountant';
    case 'inventory_manager':
    case 'inventorymanager':
    case 'stock_manager':
      return 'inventory_manager';
    case 'pharmacist':
      return 'pharmacist';
    case 'cashier':
      return 'cashier';
    case 'clerk':
      return 'clerk';
    case 'auditor':
      return 'auditor';
    case 'user':
    default:
      return trimmed || 'user';
  }
}

/** Resolve platform identity consistently across supported legacy user field names. */
export function isPlatformOwnerUser(user: unknown): boolean {
  if (!user || typeof user !== 'object') return false;
  const candidate = user as { role?: string; Role?: string; Role_Type?: string };
  return normalizeRole(candidate.role || candidate.Role || candidate.Role_Type) === 'platform_owner';
}

/**
 * Legacy Permission Alias Mapping
 * Translates legacy uppercase & legacy package permissions into canonical domain.resource.action keys.
 */
export const LEGACY_PERMISSION_ALIASES: Record<string, string> = {
  // Legacy UI Uppercase Aliases
  'POS_ACCESS': 'sales.pos.access',
  'CREATE_INVOICE': 'sales.invoice.create',
  'EDIT_INVOICE': 'sales.invoice.update',
  'DELETE_INVOICE': 'sales.invoice.delete',
  'PURCHASE_ACCESS': 'purchases.invoice.view',
  'CREATE_VOUCHER': 'accounting.voucher.create',
  'EDIT_VOUCHER': 'accounting.voucher.update',
  'DELETE_VOUCHER': 'accounting.voucher.delete',
  'VIEW_REPORTS': 'reports.view',
  'FINANCIAL_ACCESS': 'accounting.journal.view',
  'MANAGE_SYSTEM': 'settings.system.manage',
  'FULL_ACCESS': 'accounting.journal.post',
  'INVENTORY_VIEW': 'inventory.product.view',
  'MANAGE_PARTNERS': 'partners.directory.view',
  'AUDIT_VIEW': 'settings.audit.view',
  'ARCHIVE_VIEW': 'archive.view',
  'BRANCH_VIEW': 'branches.view',
  'BRANCH_CREATE': 'branches.create',
  'BRANCH_EDIT': 'branches.update',
  'BRANCH_TRANSFER': 'branches.transfer',
  'BRANCH_REPORT': 'branches.report',

  // Legacy broad aliases are downgraded to read-only; they never imply write access.
  'partners.view': 'partners.directory.view',
  'partners.create': 'partners.legacy.write',
  'partners.update': 'partners.legacy.write',
  'partners.manage': 'partners.legacy.write',
  'branches.manage': 'branches.legacy.manage',
  'inventory.stock.adjust': 'inventory.adjust',
  'accounting.voucher.edit': 'accounting.voucher.update',

  // packages/auth legacy aliases
  'invoice.create': 'sales.invoice.create',
  'invoice.approve': 'sales.invoice.approve',
  'invoice.post': 'accounting.journal.post',
  'stock.adjust': 'inventory.adjust',
  'journal.view': 'accounting.journal.view',
  'audit.view': 'settings.audit.view',
  
  'branch.view': 'branches.view',
  'branch.create': 'branches.create',
  'branch.edit': 'branches.update',
  'branch.transfer': 'branches.transfer',
  'branch.report': 'branches.report',
  'vouchers.create': 'accounting.voucher.create',
  'vouchers.manage': 'accounting.voucher.create',
  'vouchers.delete': 'accounting.voucher.delete',
  'purchases.create': 'purchases.invoice.create',
  'purchases.edit': 'purchases.invoice.update',
  'sales.create': 'sales.invoice.create',
  'sales.edit': 'sales.invoice.update',
  'accounting.post': 'accounting.journal.post'
};

/**
 * Resolves a given permission key into its canonical representation.
 */
export function resolveCanonicalPermission(permission: string): string {
  if (!permission) return '';
  return LEGACY_PERMISSION_ALIASES[permission] || permission;
}

/**
 * SaaS Role-Based Access Control (RBAC) definitions
 * Maps canonical roles to canonical permissions.
 */
export const ROLE_PERMISSIONS: Record<string, string[]> = {
  platform_owner: [],
  owner: [],
  tenant_admin: [
    'sales.invoice.view',
    'sales.invoice.create',
    'sales.invoice.update',
    'sales.invoice.delete',
    'sales.invoice.approve',
    'sales.invoice.export',
    'sales.refund',
    'sales.pos.access',
    'sales.price.override',
    'purchases.invoice.view',
    'purchases.invoice.create',
    'purchases.invoice.update',
    'purchases.invoice.delete',
    'purchases.invoice.approve',
    'purchases.invoice.export',
    'purchases.return.create',
    'purchases.return.create',
    'inventory.product.view',
    'inventory.product.create',
    'inventory.product.update',
    'inventory.product.delete',
    'inventory.adjust',
    'inventory.batch.view',
    'inventory.batch.manage',
    'inventory.audit.view',
    'inventory.audit.perform',
    'inventory.transfer.create',
    'inventory.transfer.approve',
    'accounting.journal.view',
    'accounting.journal.create',
    'accounting.journal.post',
    'accounting.periods.manage',
    'accounting.account.view',
    'accounting.account.manage',
    'accounting.voucher.create',
    'accounting.voucher.view',
    'accounting.voucher.update',
    'accounting.voucher.delete',
    'accounting.reconcile',
    'reports.view',
    'reports.export',
    'reports.export.pdf',
    'reports.export.excel',
    'reports.financial.view',
    'reports.financial.export',
    'reports.balance_sheet.view',
    'reports.profit_loss.view',
    'reports.trial_balance.view',
    'reports.general_ledger.view',
    'reports.inventory.view',
    'reports.customer.view',
    'reports.supplier.view',
    'reports.tax.view',
    'reports.cash_flow.view',
    'reports.branch.view',
    'reports.aging.view',
    'archive.view',
    'settings.view',
    'settings.update',
    'settings.system.manage',
    'settings.backup.manage',
    'settings.security.view',
    'settings.audit.view',
    'users.view',
    'users.create',
    'users.update',
    'users.delete',
    'users.roles.manage',
    'users.permissions.override',
    'users.branch.assign',
    'organization.view',
    'organization.manage',
    'branches.view',
    'branches.create',
    'branches.update',
    'branches.transfer',
    'branches.report',
    'partners.directory.view',
    'partners.view',
    'partners.customer.view',
    'partners.customer.create',
    'partners.customer.update',
    'partners.customer.delete',
    'partners.supplier.view',
    'partners.supplier.create',
    'partners.supplier.update',
    'partners.supplier.delete',
    'partners.partner.view',
    'partners.partner.create',
    'partners.partner.update',
    'partners.partner.delete',
    'sync.view',
    'sync.trigger',
    'sync.configure',
    'sync.all_branches',
    'api.access',
    'api.keys.manage'
  ],
  admin: [
    'sales.invoice.view', 'sales.invoice.create', 'sales.invoice.update', 'sales.invoice.delete', 'sales.invoice.approve', 'sales.invoice.export', 'sales.refund', 'sales.pos.access', 'sales.price.override',
    'purchases.invoice.view', 'purchases.invoice.create', 'purchases.invoice.update', 'purchases.invoice.delete', 'purchases.invoice.approve', 'purchases.invoice.export',
    'inventory.product.view', 'inventory.product.create', 'inventory.product.update', 'inventory.product.delete', 'inventory.adjust', 'inventory.batch.view', 'inventory.batch.manage', 'inventory.audit.view', 'inventory.audit.perform', 'inventory.transfer.create', 'inventory.transfer.approve',
    'accounting.journal.view', 'accounting.journal.create', 'accounting.periods.manage', 'accounting.account.view', 'accounting.voucher.create', 'accounting.voucher.view', 'accounting.voucher.update', 'accounting.reconcile',
    'reports.view', 'reports.export', 'reports.financial.view', 'reports.branch.view', 'reports.aging.view', 'archive.view',
    'settings.view', 'settings.update', 'settings.system.manage', 'settings.backup.manage', 'settings.security.view', 'settings.audit.view',
    'users.view', 'users.create', 'users.update',
    'branches.view', 'branches.create', 'branches.update', 'branches.transfer', 'branches.report',
    'partners.directory.view', 'partners.customer.view', 'partners.customer.create', 'partners.customer.update', 'partners.customer.delete', 'partners.supplier.view', 'partners.supplier.create', 'partners.supplier.update', 'partners.supplier.delete', 'partners.partner.view', 'partners.partner.create', 'partners.partner.update', 'partners.partner.delete',
    'sync.view', 'sync.trigger', 'api.access'
  ],
  accountant: [
    'sales.invoice.view', 'sales.invoice.export',
    'purchases.invoice.view', 'purchases.invoice.export',
    'accounting.journal.view', 'accounting.journal.create', 'accounting.journal.post', 'accounting.account.view', 'accounting.account.manage', 'accounting.voucher.create', 'accounting.voucher.view', 'accounting.voucher.update', 'accounting.reconcile',
    'reports.view', 'reports.export', 'reports.financial.view', 'reports.financial.export', 'reports.aging.view', 'reports.branch.view'
  ],
  inventory_manager: [
    'inventory.product.view', 'inventory.product.create', 'inventory.product.update', 'inventory.product.delete', 'inventory.adjust', 'inventory.batch.view', 'inventory.batch.manage', 'inventory.audit.view', 'inventory.audit.perform', 'inventory.transfer.create', 'inventory.transfer.approve',
    'purchases.invoice.view', 'purchases.invoice.create', 'purchases.invoice.update',
    'reports.view', 'reports.export'
  ],
  pharmacist: [
    'sales.invoice.view', 'sales.invoice.create', 'sales.invoice.update', 'sales.invoice.export', 'sales.refund', 'sales.pos.access',
    'purchases.invoice.view', 'purchases.invoice.create',
    'inventory.product.view', 'inventory.batch.view', 'inventory.transfer.create',
    'reports.view'
  ],
  cashier: [
    'sales.pos.access', 'sales.invoice.create', 'sales.invoice.view', 'inventory.product.view'
  ],
  auditor: [
    'sales.invoice.view', 'sales.invoice.export',
    'purchases.invoice.view', 'purchases.invoice.export',
    'inventory.product.view', 'inventory.batch.view', 'inventory.audit.view',
    'accounting.journal.view', 'accounting.account.view', 'accounting.voucher.view',
    'reports.view', 'reports.export', 'reports.financial.view', 'reports.financial.export', 'reports.branch.view', 'reports.aging.view',
    'settings.audit.view', 'settings.security.view'
  ]
};

/**
 * Explicit tenant permission keys used to preserve the legacy owner/admin UI.
 * Wildcards are deliberately excluded; platform permissions are never included.
 */
const TENANT_ROLE_PERMISSION_KEYS = Array.from(new Set(
  Object.values(ROLE_PERMISSIONS)
    .flat()
    .filter((key) =>
      key !== '*' &&
      !key.startsWith('platform.') &&
      key !== 'system.admin_reset'
    )
));

/**
 * Universal Permission Helper
 * Examines a tenant role template or explicit custom permissions.
 */
export function can(
  role: string | null | undefined,
  permission: Permission | string,
  customPermissions?: string[]
): boolean {
  const canonicalPerm = resolveCanonicalPermission(permission);

  // Tenant UI guards must never grant platform-control permissions or wildcards.
  if (
    !canonicalPerm ||
    canonicalPerm === '*' ||
    canonicalPerm.startsWith('platform.') ||
    canonicalPerm === 'system.admin_reset'
  ) {
    return false;
  }

  // Explicit custom permissions may grant only the requested permission.
  // A wildcard in client-side state is never trusted.
  if (Array.isArray(customPermissions)) {
    const explicitlyGranted = customPermissions.some((item) =>
      typeof item === 'string' &&
      item !== '*' &&
      resolveCanonicalPermission(item) === canonicalPerm
    );

    if (explicitlyGranted) return true;
  }

  if (!role || !role.trim()) return false;

  const normalizedRole = normalizeRole(role);

  // Platform identity is not a tenant role.
  if (normalizedRole === 'platform_owner') return false;

  // Preserve owner/tenant-admin access to known tenant permissions,
  // but do not interpret '*' as an unrestricted grant.
  const permissions =
    normalizedRole === 'owner' || normalizedRole === 'tenant_admin'
      ? TENANT_ROLE_PERMISSION_KEYS
      : ROLE_PERMISSIONS[normalizedRole];

  if (!permissions) return false;

  return permissions.some((key) =>
    key !== '*' && resolveCanonicalPermission(key) === canonicalPerm
  );
}

/**
 * Checks a permission against server-loaded effective permissions.
 * This helper fails closed until the authenticated permission load is complete.
 */
export function canWithEffectivePermissions(
  permission: Permission | string,
  trustedPermissions?: string[] | null,
  permissionsLoaded = false
): boolean {
  if (!permissionsLoaded || !Array.isArray(trustedPermissions)) return false;

  const canonicalPerm = resolveCanonicalPermission(permission);

  if (
    !canonicalPerm ||
    canonicalPerm === '*' ||
    canonicalPerm.startsWith('platform.') ||
    canonicalPerm === 'system.admin_reset'
  ) {
    return false;
  }

  return trustedPermissions.some((granted) =>
    typeof granted === 'string' &&
    granted !== '*' &&
    resolveCanonicalPermission(granted) === canonicalPerm
  );
}

/**
 * Checks if a role has a specific permission (Alias of can)
 */
export function hasPermission(role: string | null | undefined, permission: Permission | string, customPermissions?: string[]): boolean {
  return can(role, permission, customPermissions);
}

/**
 * Checks if a role has ANY of the specified permissions.
 */
export function canAny(role: string | null | undefined, permissions: (Permission | string)[], customPermissions?: string[]): boolean {
  return permissions.some(p => can(role, p, customPermissions));
}

/**
 * Alias for canAny
 */
export function hasAnyPermission(role: string | null | undefined, permissions: (Permission | string)[], customPermissions?: string[]): boolean {
  return canAny(role, permissions, customPermissions);
}

/**
 * Checks if a role has ALL of the specified permissions.
 */
export function canAll(role: string | null | undefined, permissions: (Permission | string)[], customPermissions?: string[]): boolean {
  return permissions.every(p => can(role, p, customPermissions));
}

/**
 * Alias for canAll
 */
export function hasAllPermissions(role: string | null | undefined, permissions: (Permission | string)[], customPermissions?: string[]): boolean {
  return canAll(role, permissions, customPermissions);
}

/**
 * Checks if a user's role matches any of the target roles (case-insensitive & normalization aware).
 */
export function hasRole(userRole: string | null | undefined, targetRoles: string | string[]): boolean {
  if (!userRole) return false;
  const normalizedUserRole = normalizeRole(userRole);
  const targets = Array.isArray(targetRoles) ? targetRoles : [targetRoles];
  return targets.some(target => normalizeRole(target) === normalizedUserRole);
}

