# Branch Scope Authorization Policy

## Tenant administration

- `TENANT_ADMIN` and `OWNER` receive the same tenant-management permission set: users, role assignments, permission overrides, organization settings, and branch administration.
- Neither role is an automatic grant for sales, purchases, inventory, accounting, or synchronization.
- `ADMIN` and ordinary operational roles retain their existing permission maps; branch-scoped operations still require a verified `BranchUser` row.
- Tenant-management endpoints authorize against tenant-scoped permission keys. A branch target supplied for user creation or role assignment is independently checked against PostgreSQL and the actor's tenant-wide or target-branch grant.

## Operational branch access

- The target branch must exist, be active, and belong to the authenticated tenant.
- Sales, purchases, inventory, and accounting operations require a real `BranchUser` membership for that user and branch, plus the exact operational permission.
- JWT role, JWT branch, request branch, and UI/Dexie state are not proof of membership or permission.
- Authorization failures and unavailable RBAC data fail closed.

## Sync and Replication exception

- `sync.all_branches` is an explicit exception to `BranchUser` membership only inside Sync/Replication authorization.
- The tenant and active branch are still verified, and the permission is read from PostgreSQL RBAC sources with `DENY` taking precedence.
- A Sync mutation must still have its own required operation permission (for example, inventory or sales permission).
- `sync.all_branches` does not bypass entity-level branch-conflict checks, device branch binding, or permissions for sales, purchases, inventory, or accounting.
- REST and WebSocket Replication use the same tenant, branch, and permission rules. WebSocket sessions are revalidated before each outbound event; no time-based authorization cache is used for event delivery.

## Platform owner

- `PLATFORM_OWNER` is not a tenant role and receives no tenant-operational or Sync permissions by virtue of platform ownership.
- Any tenant operation requires an active `TenantUser` record, the required tenant/branch scope, and explicit permissions. Cross-branch Sync additionally requires an explicit `sync.all_branches` grant.
