# PharmaFlow Pro — Unified RBAC Permission Catalog

**Status:** Approved implementation contract  
**Baseline:** `30d3822c249b862621bd3ae7f8fbf46a5fa5c090`  
**Scope:** Tenant roles only. Platform-control permissions are isolated from tenant roles.

## 1. Canonical keys

All authorization checks, role templates, navigation guards, and server APIs must use these canonical keys. Legacy names may be accepted only through explicit, fail-closed aliases.

### Sales
- `sales.invoice.view`, `sales.invoice.create`, `sales.invoice.update`, `sales.invoice.delete`, `sales.invoice.approve`, `sales.invoice.export`
- `sales.refund`, `sales.pos.access`, `sales.price.override`

### Purchases
- `purchases.invoice.view`, `purchases.invoice.create`, `purchases.invoice.update`, `purchases.invoice.delete`, `purchases.invoice.approve`, `purchases.invoice.export`

### Inventory
- `inventory.product.view`, `inventory.product.create`, `inventory.product.update`, `inventory.product.delete`
- `inventory.adjust` (canonical; never `inventory.stock.adjust`)
- `inventory.batch.view`, `inventory.batch.manage`, `inventory.audit.view`, `inventory.audit.perform`
- `inventory.transfer.create`, `inventory.transfer.approve`

### Accounting
- `accounting.journal.view`, `accounting.journal.create`, `accounting.journal.post`
- `accounting.periods.manage`, `accounting.account.view`, `accounting.account.manage`
- `accounting.voucher.view`, `accounting.voucher.create`, `accounting.voucher.update`, `accounting.voucher.delete`
- `accounting.reconcile`

### Reports and archive
- `reports.view`, `reports.export`, `reports.export.pdf`, `reports.export.excel`
- `reports.financial.view`, `reports.financial.export`, `reports.balance_sheet.view`, `reports.profit_loss.view`, `reports.trial_balance.view`, `reports.general_ledger.view`
- `reports.inventory.view`, `reports.customer.view`, `reports.supplier.view`, `reports.tax.view`, `reports.cash_flow.view`, `reports.branch.view`, `reports.aging.view`
- `archive.view` — read-only access to the document archive; invoice permissions remain independent.

### Customers, suppliers, and partners
- Shared directory: `partners.directory.view`
- Customers: `partners.customer.view`, `partners.customer.create`, `partners.customer.update`, `partners.customer.delete`
- Suppliers: `partners.supplier.view`, `partners.supplier.create`, `partners.supplier.update`, `partners.supplier.delete`
- Business partners: `partners.partner.view`, `partners.partner.create`, `partners.partner.update`, `partners.partner.delete`

### Users and organization
- `users.view`, `users.create`, `users.update`, `users.delete`
- `users.roles.manage`, `users.permissions.override`
- `organization.view`, `organization.manage`

### Branches
- `branches.view`, `branches.create`, `branches.update`, `branches.transfer`, `branches.report`
- Do not use a blanket `branches.manage` grant for operational access.

### Settings
- `settings.view`, `settings.update`, `settings.system.manage`
- `settings.backup.manage`, `settings.security.view`, `settings.audit.view`

### Synchronization and API
- `sync.view`, `sync.trigger`, `sync.configure`, `sync.all_branches`
- `api.access`, `api.keys.manage`

### Platform-only (never tenant grants)
- `platform.dashboard.view`, `platform.tenants.read`, `platform.tenants.create`, `platform.tenants.update`, `platform.tenants.suspend`, `platform.tenants.activate`, `platform.tenants.delete`
- `platform.users.read`, `platform.users.manage`, `platform.branches.read`, `platform.branches.manage`
- `platform.subscriptions.read`, `platform.subscriptions.manage`, `platform.plans.read`, `platform.plans.manage`
- `platform.licenses.read`, `platform.licenses.create`, `platform.licenses.revoke`
- `platform.devices.read`, `platform.devices.manage`, `platform.devices.revoke`
- `platform.sync.read`, `platform.sync.manage`, `platform.audit.read`, `platform.security.read`
- `platform.system.health`, `platform.system.diagnostics`, `platform.backup.read`, `platform.backup.manage`, `platform.api.read`, `platform.api.manage`
- `system.admin_reset` is a platform emergency permission and must never be assigned to a tenant role.

## 2. Approved scope rules

1. A user has exactly one assigned branch in this phase.
2. Product, customer, and supplier directory definitions are shared at tenant level.
3. Stock quantities, batches, invoices, balances, and transactional movements are branch-scoped.
4. Tenant roles cannot grant `platform.*`, `system.admin_reset`, or `*`.
5. `users.manage` is rejected; use the exact `users.*` operation.
6. Legacy `inventory.stock.adjust` is normalized to `inventory.adjust`; the reverse mapping is forbidden.
7. Archive access is read-only and does not imply sales or purchase invoice access.

## 3. Deferred items

- Multi-branch user membership and `users.branch.assign_multiple`.
- Any wildcard tenant permission.
- A generalized `partners.*` or `users.manage` super-permission.
- Replacing the offline Dexie branch cache until the server-owned branch API and sync contract are validated.

## 4. Implementation sequence

0. Freeze this catalog and its compatibility rules.
1. Align server registry, frontend canonical resolver, built-in role grants, and navigation keys.
2. Make the server matrix authoritative and add validated, tenant-scoped matrix writes for custom roles only.
3. Persist and validate the single `branchId` when creating/updating users; use the database-generated user ID.
4. Replace legacy navigation guards in `App.tsx` with canonical permission keys.
5. Move branch CRUD authority to the server where the schema/API supports it; retain Dexie as an offline cache only.
6. Add permission-contract, branch-isolation, tenant-isolation, and regression tests.
7. Independently review the complete diff and CI results.

## 5. Safety gates

All work is isolated to `feat/iam-unified-permissions-20261206`, based on the approved review commit. PR #134 remains open and untouched. No changes to `main`, no merge, no deployment, and no live Supabase migration or mutation are permitted.
