# Branch Scope Authorization Policy

## Tenant administration

- `TENANT_ADMIN` and `OWNER` receive the same tenant-management permission set: users, role assignments, permission overrides, organization settings, and branch administration.
- Neither role is an automatic grant for sales, purchases, inventory, accounting, or synchronization.
- `ADMIN` and ordinary operational roles retain their existing permission maps; branch-scoped operations still require a verified `BranchUser` row.
- Tenant-management endpoints authorize against tenant-scoped permission keys. A branch target supplied for user creation or role assignment is independently checked against PostgreSQL and the actor's tenant-wide or target-branch grant.

## Operational branch access

- The target branch must exist, be active, and belong to the authenticated tenant.
- Branch-targeted sales, purchases, inventory, and accounting actions require a real `BranchUser` membership for that user and branch, plus the exact operational permission.
- A route explicitly designed as tenant-wide may read tenant-wide data only through an explicit tenant-wide permission. A branch-scoped grant must not leak into a tenant-wide read, and neither tenant-management roles nor `sync.all_branches` create tenant-wide business permissions.
- JWT role, JWT branch, request branch, and UI/Dexie state are not proof of membership or permission.
- Authorization failures and unavailable RBAC data fail closed.

## Sync and Replication exception

- `sync.all_branches` is an explicit exception to `BranchUser` membership only inside Sync/Replication authorization.
- The tenant and active branch are still verified, and the permission is read from PostgreSQL RBAC sources with `DENY` taking precedence.
- Every Sync/Replication operation must still have its own operation permission. Branch-scoped requests use the requested operation permission in the verified branch context. Cross-branch or branchless reads require both `sync.view` and `sync.all_branches`; cross-branch triggers/broadcasts require both `sync.trigger` and `sync.all_branches`.
- `sync.all_branches` alone is never a substitute for `sync.view`, `sync.trigger`, `sync.configure`, or an entity permission such as inventory or sales permission.
- `sync.all_branches` does not bypass entity-level branch-conflict checks, device branch binding, or permissions for sales, purchases, inventory, or accounting.
- REST and WebSocket Replication use the same tenant, branch, and permission rules. WebSocket sessions are revalidated before each outbound event; no time-based authorization cache is used for event delivery.

## Platform owner

- `PLATFORM_OWNER` is not a tenant role and receives no tenant-operational or Sync permissions by virtue of platform ownership.
- Any tenant operation requires an active `TenantUser` record, the required tenant/branch scope, and explicit permissions. Cross-branch Sync additionally requires an explicit `sync.all_branches` grant.


## Management route coverage and known gap

- Tenant-management routes authorize the actor through an active PostgreSQL `TenantUser` membership and the exact tenant-wide or target-branch management permission. Client-supplied branch headers and JWT branch claims do not prove access to the target branch.
- `POST /api/auth/register` additionally verifies that the target branch is active and belongs to the authenticated tenant, requires `users.create`, and does not create platform-level roles.
- The inspected tenant organization routes expose branch listing and branch membership/user management. No tenant-scoped branch create/update/delete route was found in the current router set; `branches.manage` is present in the role map, but full tenant branch CRUD remains an implementation gap. Initial branch creation is handled by tenant onboarding/platform provisioning.
