# RBAC Remediation Specification

> **Status:** Draft for engineering review — documentation only  
> **Scope:** Multi-tenant user provisioning, branch/cashbox assignment, role permissions, per-user exceptions, API enforcement, UI matrix, and security verification.  
> **Implementation gate:** No schema migration, application-code change, production action, or merge is authorized by this document.

## 1. Purpose and decisions to preserve

This specification defines one coherent authorization contract for PharmaFlow Pro, using the supplied محاسب سوفت screens and workflows as the functional reference while retaining PharmaFlow's multi-tenant PostgreSQL/Prisma architecture.

The target behavior must support both operating patterns:

1. **Same branch/device:** a tenant administrator creates a second login for the same branch and assigns only the required operations (for example, purchase entry and posting, without purchase deletion, purchase returns, sales, or reports).
2. **Separate branch:** the tenant administrator creates another branch and a user assigned to that branch, then grants sales only, sales plus sales returns, or a specifically selected combination of sales, returns, purchase returns, and other permitted operations.

A user must have exactly **one active branch and one active cashbox within a tenant** under the requested محاسب سوفت operating model. A user signs in with their own credentials; permissions are resolved for that identity, not inherited from the device or the previous operator.

The administrator's examples contain plaintext sample passwords. They are illustrative only: passwords must be hashed server-side and must never be stored, logged, returned, or embedded in client data.

### 1.1 Non-goals

- No production migration or live data modification.
- No automatic conversion of every legacy permission string without a reviewed mapping.
- No redesign of invoice/accounting/FIFO business logic.
- No assumption that hiding a menu item is a security boundary.
- No platform-wide wildcard access for ordinary tenant administrators.

## 2. Current implementation findings (repository review)

The following observations are based on the current `main` source reviewed for this specification. They are findings to validate with tests during implementation, not claims that runtime behavior has already been exercised.

### 2.1 Existing Prisma RBAC structures

The schema already contains:

- `User` with a global `role` enum and relations to `TenantUser`, `BranchUser`, `UserRole`, and `UserPermissionOverride`.
- `CustomRole` and `RolePermission` for tenant-scoped custom roles and their permission links.
- `Permission` with a globally unique `key`, `module`, and `action`.
- `UserRole` with `tenantId` and optional `branchId`.
- `UserPermissionOverride` with `tenantId`, `permissionId`, and `ALLOW | DENY`, currently unique by user, permission, and tenant.

This means a complete new RBAC schema is not the first step. The first step is to reconcile the existing tables and services, then add only the missing assignment/scope data.

### 2.2 Main gaps and risks to address

| Area | Observed implementation shape | Required correction |
|---|---|---|
| User provisioning UI | `UsersTab` creates a local Dexie staff profile; its own comment says this does not create a server login. | Provide one secure server-side user-provisioning contract. Do not report a local profile as an active login. |
| Permission UI persistence | `UsersTab` reads/writes Dexie `userPermissions` with coarse module flags `read/add/edit/delete`. | Replace or explicitly bridge this legacy shape to canonical server permission keys. One source of truth must drive authorization. |
| Server permission model | Prisma has roles and ALLOW/DENY overrides; the frontend local permission record is a separate model. | Define migration/compatibility rules and remove ambiguous dual authority only after legacy data is reconciled. |
| Role evaluation | Effective permissions aggregate base role, custom roles, and user overrides. | Make branch-scoped role bindings actually constrain the effective permission set. |
| Failure handling | Several role/permission read paths catch database errors and fall back to in-memory state; effective-permission aggregation can continue after role/override read errors. | Production authorization must fail closed on unavailable or incomplete authorization data. Memory fallback is development/test-only and must not authorize production requests. |
| API route protection | RBAC routes use permission middleware inconsistently; permission catalogue and effective-permission lookup are not protected with a dedicated self/admin policy. | Every endpoint must declare authentication, tenant scope, target-user ownership, and a specific management permission. |
| Branch validation | Permission middleware derives branch context from request header/body and places that value in the identity context used for branch checks. | Never treat a caller-supplied target branch as the user's assigned branch. Load trusted membership/assignment from the database and separately validate the target resource's tenant and branch. |
| Cache | Permission caching is tenant/user oriented. | Include assignment/scope and authorization version in cache identity, and invalidate on every role, override, branch, cashbox, user-status, or membership change. |
| Permission vocabulary | Multiple legacy aliases and permission lists exist in `packages/auth`, `src/utils/permissions.ts`, and server RBAC. | Establish one canonical registry and a deterministic alias migration; prohibit new ad-hoc permission keys. |

### 2.3 Important implementation implication

The current schema's `UserRole.branchId` is useful, but it does not by itself enforce one branch per user. The reviewed Prisma `User` model does not expose a direct canonical `cashboxId` assignment field. The frontend Dexie model does use `cashboxId`, but this is not proof of a corresponding server-side relational assignment.

Before adding columns or tables, inspect the complete current schema, migrations, branch membership constraints, cashbox ownership model, and existing production data. Do not add a duplicate assignment table if a suitable canonical relation already exists.

## 3. Functional reference: محاسب سوفت permission matrix

The matrix below transcribes the visible screen names from the supplied screenshots. It is a **functional reference inventory**, not yet a claim that every database screen identifier has been extracted from the محاسب سوفت ZIP/database. The ZIP/database inventory must be verified before the final legacy-to-canonical mapping is frozen.

### 3.1 Screen inventory visible in the supplied screenshots

| # | محاسب سوفت screen/function | Default action dimensions visible |
|---:|---|---|
| 1 | الحسابات | Read / Add / Edit / Delete |
| 2 | قبض/صرف | Read / Add / Edit / Delete |
| 3 | المشتريات | Read / Add / Edit / Delete |
| 4 | المبيعات | Read / Add / Edit / Delete |
| 5 | استرجاع نسخة احتياطية | Read only |
| 6 | حفظ نسخة احتياطية | Read only |
| 7 | صرف مخزني | Read / Add / Edit / Delete |
| 8 | توريد مخزني | Read / Add / Edit / Delete |
| 9 | تحويل مخزني | Read / Add / Edit / Delete |
| 10 | تسوية مخزنية | Read / Add / Edit / Delete |
| 11 | إضافة مخزن | Read / Add / Edit / Delete |
| 12 | جرد مخزني | Read / Add / Edit / Delete |
| 13 | قيد يومي | Read / Add / Edit / Delete |
| 14 | قيد افتتاحي | Read / Add / Edit / Delete |
| 15 | إضافة حساب | Read / Add / Edit / Delete |
| 16 | حركة الصندوق | Read only |
| 17 | دليل الحسابات | Read / Add / Edit / Delete |
| 18 | إقفال سنوي | Read only |
| 19 | الأصناف | Read / Add / Edit / Delete |
| 20 | أسعار البيع | Read / Add / Delete; Edit appears disabled |
| 21 | وحدات الصنف | Read / Add / Edit / Delete |
| 22 | فاتورة عرض سعر | Read / Add / Edit / Delete |
| 23 | طلب شراء | Read / Add / Edit / Delete |
| 24 | إضافة عملة | Read / Add / Edit / Delete |
| 25 | سعر العملات | Read / Add / Delete; Edit appears disabled |
| 26 | سقف الحساب | Read / Add / Edit / Delete |
| 27 | حركة الأصناف | Read only |
| 28 | ميزان المراجعة | Read only |
| 29 | قائمة الدخل | Read only |
| 30 | المركز المالي | Read only |
| 31 | تقارير أخرى | Read only |

The list above preserves the visible labels. The final import must also capture any additional screens, hidden sub-screens, action buttons, posting/return operations, and stable database identifiers found in the reference ZIP/database.

### 3.2 Mapping to PharmaFlow Pro domains

| محاسب سوفت area | PharmaFlow Pro domain | Canonical permission families (proposed) |
|---|---|---|
| المبيعات / فاتورة عرض سعر | Sales | `sales.invoice.view/create/update/delete/approve/post/export`, `sales.quote.view/create/update/delete/convert` |
| مرتجعات المبيعات (operation described by owner) | Sales returns | `sales.return.view/create/approve/post/delete` |
| المشتريات / طلب شراء | Purchases | `purchases.invoice.view/create/update/delete/approve/post/export`, `purchases.order.view/create/update/approve` |
| مرتجعات المشتريات (operation described by owner) | Purchase returns | `purchases.return.view/create/approve/post/delete` |
| الأصناف / وحدات الصنف / أسعار البيع | Inventory catalogue & pricing | `inventory.product.*`, `inventory.unit.*`, `pricing.sales.*` |
| صرف / توريد / تحويل / تسوية / جرد مخزني | Inventory operations | `inventory.issue.*`, `inventory.receipt.*`, `inventory.transfer.*`, `inventory.adjustment.*`, `inventory.count.*` |
| الحسابات / دليل الحسابات / إضافة حساب | Accounting / chart of accounts | `accounting.account.*` |
| قبض/صرف / حركة الصندوق | Cash & vouchers | `accounting.cash.*`, `accounting.voucher.*`, `cashbox.movement.view` |
| قيد يومي / قيد افتتاحي / إقفال سنوي | General ledger & periods | `accounting.journal.*`, `accounting.opening.*`, `accounting.period.close` |
| ميزان المراجعة / قائمة الدخل / المركز المالي / تقارير أخرى | Reports | `reports.trial_balance.view/export`, `reports.income_statement.view/export`, `reports.balance_sheet.view/export`, `reports.other.view/export` |
| حفظ / استرجاع نسخة احتياطية | Backup & restore | `backup.create/view`, `backup.restore` (restore is a high-risk, separately gated operation) |
| إضافة مخزن | Branch/warehouse administration | `branches.view/create/update/archive` |
| إضافة عملة / سعر العملات | Currency administration | `settings.currency.view/create/update/delete`, `settings.exchange_rate.view/create/delete` |
| سقف الحساب | Credit/account limits | `accounting.credit_limit.view/create/update/delete` |

Permission keys in this table are a **target vocabulary proposal**, not confirmation that every key already exists. Before implementation, compare them with the canonical server registry and either reuse an exact existing key or add it through the approved permission catalogue migration.

## 4. Target authorization contract

### 4.1 Identity and assignment

Each authenticated user session must resolve a server-verified context containing:

- `userId`
- `tenantId`
- exactly one active `branchId` for ordinary operational users
- exactly one active `cashboxId` (where cash operations are enabled)
- active/inactive status
- assigned base role(s) and branch-scoped custom role bindings
- authorization version / session version

The client may send a requested branch or cashbox as a **target**, but it cannot set or override the trusted assigned branch/cashbox in the identity context.

For tenant administrators, cross-branch management is permitted only within their own tenant and only for explicitly administrative operations. Platform-owner cross-tenant access remains a separate, narrowly controlled control-plane capability.

### 4.2 Permission semantics

Use canonical permission keys in the form:

`<domain>.<resource>.<action>`

Required action vocabulary:

- `view`: read/list/open a resource.
- `create`: create a draft or new record.
- `update`: edit a draft or permitted mutable fields.
- `delete`: delete/cancel only where business policy permits.
- `approve`: approve a workflow transition.
- `post`: post/finalize a document and trigger its governed side effects.
- `return`: create/approve a return transaction.
- `export`: export or print where the output is sensitive.
- `manage`: administer configuration or assignments.
- `restore`: restore a backup; never infer it from ordinary backup read access.

Do not equate `create` with `post`, `update` with `delete`, or invoice access with return access. A purchase-only user can therefore receive `purchases.invoice.view`, `purchases.invoice.create`, and `purchases.invoice.post` while lacking `purchases.invoice.delete`, `purchases.return.create`, all sales permissions, and reports.

### 4.3 Evaluation order (normative)

For every protected request:

1. Authenticate the session and confirm the user is active.
2. Resolve tenant membership from trusted server-side records; reject missing or mismatched tenant context.
3. Resolve the user's active branch/cashbox assignment from the database.
4. Resolve the target resource's tenant and branch from the database (not from client-supplied claims).
5. Enforce tenant boundary, then branch assignment/scope.
6. Load canonical base-role and assigned-role permissions for the applicable tenant/branch.
7. Apply user overrides. Explicit `DENY` takes precedence over every ordinary role grant. `ALLOW` may add only a permission the actor is authorized to delegate.
8. Enforce workflow-specific gates (approval/posting/returns/backup restore) and any segregation-of-duties rules.
9. Record a security audit event for administrative changes and sensitive operations.

Any database error, missing assignment, invalid permission key, stale authorization version, or incomplete role/override load must produce a deny/error response. Never continue with a partial permission set.

### 4.4 Delegation ceiling

A tenant administrator may grant permissions only within the tenant's approved permission catalogue and their own delegation ceiling. A tenant administrator cannot grant:

- platform control-plane permissions;
- cross-tenant access;
- permissions they are not allowed to delegate;
- protected recovery/security/bootstrap privileges unless separately authorized.

The system must prevent privilege escalation by assigning a role that contains more permissions than the acting administrator may delegate.

## 5. Data model changes and migration requirements

### 5.1 Reuse existing tables first

Retain and reconcile the existing:

- `CustomRole`
- `Permission`
- `RolePermission`
- `UserRole`
- `UserPermissionOverride`
- `BranchUser`
- `TenantUser`

Do not create duplicate `Role`, `Permission`, or `UserRole` tables.

### 5.2 Required schema capability

The final schema must enforce, at database level where feasible:

1. A user belongs to a tenant through an explicit tenant membership.
2. An ordinary user has one active branch assignment per tenant.
3. An ordinary user has one active cashbox assignment per tenant, if the cashbox belongs to the tenant and is enabled.
4. A role binding is scoped to the same tenant as both user and role.
5. A branch-scoped role binding cannot refer to a branch from another tenant.
6. An override refers to a valid permission and a user belonging to the same tenant.
7. Uniqueness prevents duplicate active assignments and duplicate role/permission links.

**Design choice to validate before migration:** either add canonical `branchId` and `cashboxId` assignment fields to a tenant membership model (preferred if a user can have different assignments across tenants), or use a dedicated `UserOperationalAssignment` relation with unique active assignment constraints. Do not put tenant-varying operational assignments directly on global `User` unless the domain guarantees a user can belong to only one tenant.

### 5.3 Branch-scoped overrides

Current `UserPermissionOverride` is tenant-scoped and has no branch scope. Because the requested operating model assigns one branch per user, tenant-scoped overrides can work only if that one-branch invariant is strictly enforced. If branch-scoped multi-role users remain supported, add nullable `branchId` to overrides and define precedence explicitly:

- branch-specific DENY overrides tenant-level ALLOW;
- branch-specific ALLOW cannot override a tenant-level DENY unless a documented administrator policy explicitly allows it;
- no override can cross tenant boundaries.

This decision must be settled after confirming the reference ZIP and existing branch-membership semantics.

### 5.4 Migration safety

- Write additive, reversible migrations where possible.
- Backfill only records whose tenant and branch ownership can be proven.
- Quarantine ambiguous/orphaned users and assignments for manual reconciliation; do not guess a branch or cashbox.
- Detect duplicate active assignments before adding unique constraints.
- Seed permission keys idempotently and preserve existing permission IDs where referenced.
- Provide preflight SQL for row counts, duplicate checks, orphan checks, and cross-tenant FK checks.
- Do not run `prisma migrate deploy` against production without separate explicit approval, a verified backup, and a successful restore rehearsal.

## 6. API contracts

All management endpoints require authentication, a verified tenant context, and server-side authorization. Request bodies must not be allowed to choose the acting user's tenant.

### 6.1 Provision a user

`POST /api/organization/users`

Request fields (conceptual):

- `username`, `displayName`
- `password` (write-only; hash on server)
- `branchId`
- `cashboxId`
- `roleId` or `roleIds` (constrained by the agreed assignment model)
- `isActive`

Server behavior:

- derive `tenantId` from the authenticated administrator's verified membership;
- validate branch and cashbox ownership against that tenant;
- enforce exactly one branch and one cashbox assignment;
- create user, tenant membership, assignment, and role binding atomically;
- reject duplicate usernames according to the agreed global/tenant uniqueness policy;
- return a safe user summary, never password/hash/token fields.

### 6.2 Read/update user assignments

- `GET /api/organization/users/:id`
- `PATCH /api/organization/users/:id/assignment`

Both must verify target-user membership in the active tenant. Assignment changes must revoke or version-out existing sessions and invalidate permission caches.

### 6.3 Read and save user permission exceptions

- `GET /api/rbac/users/:id/overrides`
- `PUT /api/rbac/users/:id/overrides` (replace the complete override set atomically)
- `DELETE /api/rbac/users/:id/overrides/:permissionKey` (remove one exception)

The response must include each key, effect, scope, and source. Saving must validate all keys against the canonical catalogue, validate delegation rights, and run in a database transaction. Replacing a set must not leave a partially saved matrix.

### 6.4 Effective permissions

- `GET /api/rbac/users/:id/effective-permissions`

Allowed only to the same user (self-read) or a tenant administrator with the appropriate management permission. The endpoint must verify the target user's tenant membership and must not accept a caller-selected tenant to read another tenant's permissions.

### 6.5 API enforcement

Every protected route must declare a canonical permission at the route or service boundary. High-risk operations require separate permissions:

- invoice create vs update vs delete vs approve vs post;
- sales return vs purchase return;
- inventory adjustment vs transfer vs count;
- backup create vs restore;
- cash movement read vs cash transaction create/update/delete;
- role management vs user assignment vs permission override management.

For update/delete/post/return operations, load the target record and validate its tenant/branch before mutation. Middleware alone cannot safely infer target ownership from a header.

## 7. Permission matrix UI requirements

The interface should preserve PharmaFlow Pro's existing visual language and RTL/mobile behavior while implementing the following:

1. User list displays username, display name, active status, assigned branch, assigned cashbox, and role.
2. User creation requires one branch and one cashbox (unless cashbox is explicitly disabled by tenant policy).
3. User permissions view is grouped by domain/module and shows explicit action columns.
4. Separate high-risk actions (post, approve, return, restore, export) rather than hiding them under generic Add/Edit/Delete.
5. Provide role templates such as:
   - Purchases entry + post only;
   - Sales only;
   - Sales + sales returns;
   - Sales + sales returns + purchase returns;
   - read-only auditor.
   Templates are convenience presets; the saved canonical permission set remains authoritative.
6. Show inherited permissions, direct ALLOW, direct DENY, and effective result distinctly.
7. DENY must visibly override inherited grants.
8. Saving must show the server-confirmed effective matrix, not only local optimistic state.
9. Display branch/cashbox context beside the user's permissions.
10. Keep cashbox movement history as a separate action/view, as in the محاسب سوفت tools icon; viewing movements must not grant permission to create or edit cash transactions.
11. A user with no permission must not see the relevant navigation action, but direct URL/API requests must still be rejected by the server.
12. Prevent saving an empty/invalid matrix accidentally; provide explicit reset-to-role and save confirmation.

## 8. Test and acceptance criteria

No RBAC remediation is complete until the following tests pass against a real PostgreSQL test database as well as isolated unit tests.

### 8.1 User and assignment lifecycle

- Create two users on the same branch/device with different credentials and different permissions.
- Login as user A, logout, then login as user B; assert no role/permission/session leakage.
- Create a second branch and assign a user to it with one cashbox.
- Reject zero or multiple active branch assignments for an ordinary user.
- Reject zero or multiple active cashbox assignments when cashbox is required.
- Reject a branch or cashbox belonging to another tenant.
- Disable a user and reject all subsequent authenticated operations.
- Change branch/cashbox assignment and ensure previous sessions/caches cannot retain old access.

### 8.2 Permission matrix behavior

- Purchase-entry user can view/create/post purchases only when explicitly granted.
- That user cannot delete purchases, create purchase returns, access sales, or access reports.
- Sales-only user can create/post sales only when separately granted and cannot access purchases.
- Sales-return permission does not imply purchase-return permission.
- Purchase-return permission does not imply purchase invoice delete.
- Read-only permissions do not permit create/update/delete/post.
- Backup read/create does not imply restore.
- Cashbox movement read does not permit cashbox transaction mutation.
- Explicit DENY overrides role ALLOW.
- Removing an override restores the inherited role result.
- Unknown permission keys are rejected, not silently created.

### 8.3 Tenant and branch isolation

- Tenant A cannot read, edit, delete, assign roles to, or override permissions for Tenant B users.
- A tenant administrator cannot assign a branch/cashbox from another tenant.
- A user assigned to Branch A cannot access Branch B by changing `x-branch-id`, request body, URL, query string, or offline payload.
- A record ID from another tenant/branch is rejected even if the caller has the same permission key.
- Branch-scoped role bindings grant no access in another branch.
- Platform-owner access is separately tested and does not weaken tenant-admin boundaries.

### 8.4 API bypass and fail-closed behavior

- Direct API calls are rejected when UI controls are bypassed.
- Missing auth, missing tenant, inactive user, invalid role, malformed scope, and unknown permission are denied.
- Database timeout/error while loading roles or overrides returns a controlled 5xx/deny; it must not fall back to a permissive in-memory role in production.
- Partial role/override retrieval never produces a grant.
- A user cannot read another user's effective permissions without management authority.
- Route inventory test ensures every sensitive endpoint has an explicit authorization declaration.
- Cache invalidation tests cover role edits, override add/remove, branch/cashbox reassignment, user deactivation, and tenant membership changes.

### 8.5 Data and concurrency

- Concurrent role/override saves do not create duplicates or partial matrices.
- Database constraints reject cross-tenant role/branch/cashbox relations.
- Audit records capture actor, target user, tenant, branch, change set, timestamp, and outcome without recording passwords or tokens.
- Existing accounting, inventory, FIFO/FEFO, invoice posting, and sync tests remain green; RBAC changes must not alter financial calculations.

### 8.6 Acceptance gate

A release candidate is acceptable only when:

- canonical permission catalogue and alias map are reviewed;
- migration preflight and backfill report are reviewed;
- PostgreSQL integration tests pass;
- API route authorization coverage is complete;
- frontend and backend effective-permission results agree;
- tenant/branch/cashbox isolation and bypass tests pass;
- no critical/high RBAC findings remain open;
- rollback and operational runbook are reviewed.

## 9. Phased implementation plan

| Phase | Deliverable | Exit condition |
|---|---|---|
| 0. Reference inventory | Extract complete screen/action identifiers from محاسب سوفت ZIP/database and compare to the screenshot transcription above. | Every legacy screen/action has a stable source identifier and owner-approved mapping. |
| 1. Canonical catalogue | One permission registry, alias/deprecation map, and role templates. | No ambiguous duplicate keys; all referenced keys resolve. |
| 2. Data model | Confirm tenant membership, single branch/cashbox assignment, role binding scope, override scope, and constraints. | Migration design and data preflight reviewed; no migration executed yet. |
| 3. Authorization core | Trusted identity context, fail-closed loading, branch/resource validation, cache versioning. | Unit + PostgreSQL authorization tests pass. |
| 4. API hardening | Secure user provisioning, assignment, role, override, effective-permission routes. | Sensitive route inventory has explicit checks and bypass tests pass. |
| 5. UI integration | Replace local-only permission writes with server-backed matrix and safe login provisioning. | UI and API return the same effective permission set. |
| 6. Data reconciliation | Dry-run mapping/backfill report and manual orphan review. | Owner approves data reconciliation plan. |
| 7. Release verification | PostgreSQL integration, tenant/branch tests, full regression, rollback rehearsal. | All acceptance criteria pass and owner separately approves release. |

## 10. Decisions requiring confirmation before implementation

The following decisions are deliberately left open rather than guessed:

1. **Reference artifact:** confirm the exact محاسب سوفت ZIP/database version and extract its stable screen/action IDs. The screenshots establish visible behavior, but they do not prove the complete database inventory.
2. **Assignment cardinality:** confirm that one branch and one cashbox per user is a hard tenant-wide rule, including users who are members of multiple tenants.
3. **Cashbox model:** confirm whether each branch owns one or many cashboxes, and whether a user may view only their assigned cashbox or also a branch-level consolidated movement report.
4. **Posting model:** decide whether invoice posting is an independent permission from create/approve in every transaction family.
5. **Returns:** confirm exact return families and whether each return requires separate create, approve, and post permissions.
6. **Delete semantics:** confirm whether posted documents can ever be deleted, or only cancelled/reversed with audit trail.
7. **Delegation policy:** define which permissions a tenant administrator may grant to subordinate users.
8. **Username uniqueness:** decide whether usernames are globally unique or unique within a tenant.

## 11. Repository touchpoints reviewed

- `prisma/schema.prisma`
- `server/services/rbac/types.ts`
- `server/services/rbac/role.service.ts`
- `server/services/rbac/permission.service.ts`
- `server/services/rbac/authorization.service.ts`
- `server/services/rbac/policy.engine.ts`
- `server/middleware/permission.middleware.ts`
- `server/routes/rbac.routes.ts`
- `src/features/settings/components/tabs/UsersTab.tsx`
- `src/features/organization/components/PermissionMatrix.tsx`
- `src/utils/permissions.ts`
- `packages/auth/src/rbac.ts`

**Review limitation:** this specification uses the supplied محاسب سوفت screenshots and the repository source paths above. The complete محاسب سوفت ZIP/database was not available in the searchable project/library results during this review, so Phase 0 remains mandatory before declaring the mapping exhaustive.
