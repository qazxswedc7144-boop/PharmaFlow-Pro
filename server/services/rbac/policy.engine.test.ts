import { describe, expect, it, vi } from 'vitest';
import { PolicyEngine } from './policy.engine.js';
import type { UserIdentityContext } from './types.js';
import { GrantCeilingError, GrantCeilingService } from './grant-ceiling.service.js';
import { AuthorizationService } from './authorization.service.js';
import { recordRbacAuditLog } from './rbac-audit.helper.js';

const actor = (
  overrides: Partial<UserIdentityContext> = {}
): UserIdentityContext => ({
  userId: 'actor-1',
  tenantId: 'tenant-a',
  branchId: 'branch-a',
  role: 'STAFF',
  ...overrides
});

describe('PolicyEngine.canManageUser - OWNER hierarchy', () => {
  it('allows OWNER to manage another OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'OWNER' }), 'OWNER')
    ).toBe(true);
  });

  it('allows PLATFORM_OWNER to manage OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'PLATFORM_OWNER' }), 'OWNER')
    ).toBe(true);
  });

  it('allows PLATFORM_OWNER from actor.roles to manage OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ roles: ['PLATFORM_OWNER'] }), 'OWNER')
    ).toBe(true);
  });

  it('denies TENANT_ADMIN from managing OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'TENANT_ADMIN' }), 'OWNER')
    ).toBe(false);
  });

  it('denies ADMIN from managing OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'ADMIN' }), 'OWNER')
    ).toBe(false);
  });

  it('denies non-platform actors from managing PLATFORM_OWNER', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'OWNER' }), 'PLATFORM_OWNER')
    ).toBe(false);
  });

  it('allows OWNER to manage TENANT_ADMIN', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'OWNER' }), 'TENANT_ADMIN')
    ).toBe(true);
  });

  it('denies ADMIN from managing TENANT_ADMIN', () => {
    expect(
      PolicyEngine.canManageUser(actor({ role: 'ADMIN' }), 'TENANT_ADMIN')
    ).toBe(false);
  });
});

describe('PolicyEngine.canManageUserInTenant - tenant isolation', () => {
  it('allows OWNER to manage OWNER within the same tenant', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'OWNER' }),
        'OWNER',
        'tenant-a'
      )
    ).toBe(true);
  });

  it('denies OWNER from managing OWNER in another tenant', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'OWNER' }),
        'OWNER',
        'tenant-b'
      )
    ).toBe(false);
  });

  it('denies TENANT_ADMIN from managing OWNER in the same tenant', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'TENANT_ADMIN' }),
        'OWNER',
        'tenant-a'
      )
    ).toBe(false);
  });

  it('allows PLATFORM_OWNER in actor.role to manage across tenants', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'PLATFORM_OWNER', tenantId: null }),
        'OWNER',
        'tenant-b'
      )
    ).toBe(true);
  });

  it('allows PLATFORM_OWNER in actor.roles to manage across tenants', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'STAFF', roles: ['PLATFORM_OWNER'], tenantId: null }),
        'OWNER',
        'tenant-b'
      )
    ).toBe(true);
  });

  it('denies non-platform actors when actor tenant is missing', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'OWNER', tenantId: null }),
        'STAFF',
        'tenant-a'
      )
    ).toBe(false);
  });

  it('denies non-platform actors when target tenant is missing', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'OWNER' }),
        'STAFF',
        null
      )
    ).toBe(false);
  });

  it('denies non-platform actors when both tenant IDs are missing', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'OWNER', tenantId: null }),
        'STAFF',
        null
      )
    ).toBe(false);
  });

  it('denies ADMIN from managing OWNER even within the same tenant', () => {
    expect(
      PolicyEngine.canManageUserInTenant(
        actor({ role: 'ADMIN' }),
        'OWNER',
        'tenant-a'
      )
    ).toBe(false);
  });
});


describe('GrantCeilingService - constrained OWNER self-service', () => {
  const ownerActor = (userId = 'owner-1'): UserIdentityContext => ({
    userId, tenantId: 'tenant-a', branchId: 'branch-a', role: 'CASHIER'
  });

  const makeTx = (options: {
    actorId?: string; dbRole?: string; accountActive?: boolean;
    membershipRole?: string; membershipActive?: boolean; owners?: string[];
    lock?: () => Promise<void>;
  } = {}) => {
    const actorId = options.actorId || 'owner-1';
    return {
      $queryRawUnsafe: vi.fn(async () => { await options.lock?.(); return []; }),
      user: {
        findUnique: vi.fn(async ({ where }: any) => ({
          id: where.id,
          role: where.id === actorId ? (options.dbRole || 'USER') : 'USER',
          isActive: options.accountActive !== false
        }))
      },
      tenantUser: {
        findUnique: vi.fn(async ({ where }: any) => ({
          role: where.tenantId_userId.userId === actorId ? (options.membershipRole || 'OWNER') : 'OWNER',
          isActive: options.membershipActive !== false
        })),
        findMany: vi.fn(async () => (options.owners || [actorId]).map((userId) => ({ userId })))
      },
      branchUser: { findFirst: vi.fn(async () => null) }
    };
  };

  it('uses persisted active TenantUser OWNER identity rather than JWT role', async () => {
    await expect(GrantCeilingService.assertActorCanManageSelfOperationalPermissions(
      ownerActor(), 'tenant-a', ['sales.invoice.create'], makeTx({ dbRole: 'STAFF', membershipRole: 'OWNER' })
    )).resolves.toBe('OWNER');
  });

  it('uses persisted User.role for PLATFORM_OWNER', async () => {
    await expect(GrantCeilingService.assertActorCanManageSelfOperationalPermissions(
      ownerActor(), 'tenant-a', ['sales.invoice.view'], makeTx({ dbRole: 'PLATFORM_OWNER', membershipRole: 'CASHIER' })
    )).resolves.toBe('PLATFORM_OWNER');
  });

  it.each(['TENANT_ADMIN', 'CASHIER', 'PHARMACIST'])('rejects self override for non-owner membership %s', async (role) => {
    await expect(GrantCeilingService.assertActorCanManageSelfOperationalPermissions(
      ownerActor(), 'tenant-a', ['sales.invoice.view'], makeTx({ membershipRole: role })
    )).rejects.toMatchObject({ statusCode: 403, code: 'SELF_ESCALATION_FORBIDDEN' });
  });

  it('fails closed for inactive account or tenant membership', async () => {
    await expect(GrantCeilingService.assertActorCanManageSelfOperationalPermissions(
      ownerActor(), 'tenant-a', ['sales.invoice.view'], makeTx({ accountActive: false })
    )).rejects.toMatchObject({ code: 'SELF_ESCALATION_FORBIDDEN' });
    await expect(GrantCeilingService.assertActorCanManageSelfOperationalPermissions(
      ownerActor(), 'tenant-a', ['sales.invoice.view'], makeTx({ membershipActive: false })
    )).rejects.toMatchObject({ code: 'SELF_ESCALATION_FORBIDDEN' });
  });

  it.each(['*', 'platform.dashboard.view', 'accounting.periods.manage', 'not.in.catalog'])(
    'rejects wildcard, platform, sensitive, and out-of-catalog key %s',
    async (key) => {
      await expect(GrantCeilingService.assertActorCanManageSelfOperationalPermissions(
        ownerActor(), 'tenant-a', [key], makeTx()
      )).rejects.toMatchObject({ statusCode: 403, code: 'SELF_PERMISSION_KEY_FORBIDDEN' });
    }
  );

  it('keeps assertActorCanManageTarget self-denying for role and membership operations', async () => {
    await expect(GrantCeilingService.assertActorCanManageTarget(
      ownerActor(), 'owner-1', 'OWNER', 'tenant-a'
    )).rejects.toMatchObject({ statusCode: 403, code: 'SELF_ESCALATION_FORBIDDEN' });
  });

  it.each(['users.permissions.override', 'users.roles.manage'])(
    'protects the last active OWNER from losing %s',
    async (recoveryKey) => {
      const tx = makeTx({ owners: ['owner-1'] });
      const after = new Set(['users.permissions.override', 'users.roles.manage']);
      after.delete(recoveryKey);
      await expect(GrantCeilingService.assertLastActiveOwnerRecoveryPermissions(
        'tenant-a', 'owner-1', after, tx
      )).rejects.toMatchObject({ statusCode: 409, code: 'LAST_ACTIVE_OWNER_PROTECTED' });
    }
  );

  it('permits one OWNER to lose a recovery key only while another active OWNER retains both', async () => {
    const effectiveSpy = vi.spyOn(AuthorizationService, 'getUserEffectivePermissions')
      .mockResolvedValue(new Set(['users.permissions.override', 'users.roles.manage']) as any);
    const tx = makeTx({ actorId: 'owner-1', owners: ['owner-1', 'owner-2'] });
    await expect(GrantCeilingService.assertLastActiveOwnerRecoveryPermissions(
      'tenant-a', 'owner-1', new Set(['users.roles.manage']), tx
    )).resolves.toBeUndefined();
    effectiveSpy.mockRestore();
  });

  it('serializes concurrent owner recovery changes and blocks the second removal', async () => {
    const ownerPermissions = new Map<string, Set<string>>([
      ['owner-1', new Set(['users.permissions.override', 'users.roles.manage'])],
      ['owner-2', new Set(['users.permissions.override', 'users.roles.manage'])]
    ]);
    const effectiveSpy = vi.spyOn(AuthorizationService, 'getUserEffectivePermissions')
      .mockImplementation(async (_tenantId: string, userId: string) => new Set(ownerPermissions.get(userId) || []) as any);
    let tail = Promise.resolve();
    const makeLock = () => {
      let release!: () => void;
      return async () => {
        const previous = tail;
        tail = new Promise<void>((resolve) => { release = resolve; });
        await previous;
        return release;
      };
    };
    const change = async (userId: string, removedKey: string) => {
      let release: (() => void) | undefined;
      const tx = makeTx({ actorId: userId, owners: ['owner-1', 'owner-2'], lock: async () => { release = await makeLock()(); } });
      try {
        await GrantCeilingService.assertActorCanManageSelfOperationalPermissions(
          ownerActor(userId), 'tenant-a', ['sales.invoice.view'], tx
        );
        const after = new Set(ownerPermissions.get(userId));
        after.delete(removedKey);
        await GrantCeilingService.assertLastActiveOwnerRecoveryPermissions('tenant-a', userId, after, tx);
        ownerPermissions.set(userId, after);
        return 'committed';
      } catch (error) {
        return (error as GrantCeilingError).code;
      } finally {
        release?.();
      }
    };
    const [first, second] = await Promise.all([
      change('owner-1', 'users.roles.manage'),
      change('owner-2', 'users.permissions.override')
    ]);
    expect(first).toBe('committed');
    expect(second).toBe('LAST_ACTIVE_OWNER_PROTECTED');
    effectiveSpy.mockRestore();
  });
});

describe('recordRbacAuditLog transactional mode', () => {
  const auditInput = {
    tenantId: 'tenant-a', userId: 'owner-1', action: 'UPDATE' as const,
    entity: 'UserPermissionOverride', entityId: 'owner-1:sales.invoice.view',
    before: { allowed: false }, after: { allowed: true }
  };

  it('writes through tx.auditLog.create', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'audit-1' });
    await recordRbacAuditLog(auditInput, { auditLog: { create } });
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0].data.before).toBe(JSON.stringify({ allowed: false }));
  });

  it('propagates tx audit failures so the permission transaction rolls back', async () => {
    const create = vi.fn().mockRejectedValue(new Error('AUDIT_WRITE_FAILED'));
    await expect(recordRbacAuditLog(auditInput, { auditLog: { create } })).rejects.toThrow('AUDIT_WRITE_FAILED');
  });
});
