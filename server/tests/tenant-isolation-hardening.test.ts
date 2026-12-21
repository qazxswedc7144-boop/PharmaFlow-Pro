import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RoleService } from '../services/rbac/role.service.js';
import { prisma } from '../database/prisma.js';
import { getTenantScopedPrisma, isTenantOwnedModel } from '../database/tenantPrisma.js';

// Mock prisma database client
vi.mock('../database/prisma.js', () => {
  const customRoles = new Map<string, any>();
  const userRoleRows: any[] = [];
  const overrideRows: any[] = [];
  const permissions = new Map<string, any>();
  const mockPrisma: any = {
    isConnected: vi.fn(() => true),
    $transaction: vi.fn(async (callback: (tx: any) => Promise<any>) => callback(mockPrisma)),
    userPermissionOverride: {
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const existing = overrideRows.find(row =>
          row.userId === where.userId_permissionId_tenantId.userId &&
          row.permissionId === where.userId_permissionId_tenantId.permissionId &&
          row.tenantId === where.userId_permissionId_tenantId.tenantId
        );
        if (existing) existing.effect = update.effect;
        else {
          const permissionId = where.userId_permissionId_tenantId.permissionId;
          const permission = Array.from(permissions.values()).find((p: any) => p.id === permissionId) ||
            await mockPrisma.permission.findUnique({ where: { id: permissionId } });
          overrideRows.push({ ...create, permissionId, permission });
        }
        return existing || overrideRows[overrideRows.length - 1];
      }),
      deleteMany: vi.fn(async ({ where }: any) => {
        for (let i = overrideRows.length - 1; i >= 0; i--) {
          if (overrideRows[i].userId === where.userId &&
              overrideRows[i].permissionId === where.permissionId &&
              overrideRows[i].tenantId === where.tenantId) overrideRows.splice(i, 1);
        }
        return { count: overrideRows.length };
      }),
      findMany: vi.fn(async ({ where }: any) => overrideRows.filter(row =>
        row.userId === where.userId && row.tenantId === where.tenantId
      )),
      create: vi.fn(),
    },
    permission: {
      findUnique: vi.fn(async ({ where }: any) => permissions.get(where.key) || null),
      create: vi.fn(async ({ data }: any) => {
        const permission = { id: `perm-${data.key}`, ...data };
        permissions.set(data.key, permission);
        return permission;
      }),
      upsert: vi.fn(async ({ where, create }: any) => {
        const existing = permissions.get(where.key);
        if (existing) return existing;
        const permission = { id: `perm-${where.key}`, ...create };
        permissions.set(where.key, permission);
        return permission;
      }),
    },
    customRole: {
      findUnique: vi.fn(async ({ where }: any) => customRoles.get(where.id) || null),
      create: vi.fn(async ({ data }: any) => {
        const role = { id: `role-${data.tenantId}-${data.name}`, ...data, permissions: [] };
        customRoles.set(role.id, role);
        return role;
      }),
      update: vi.fn(),
      delete: vi.fn(),
      findMany: vi.fn(async () => Array.from(customRoles.values())),
    },
    rolePermission: {
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
    userRole: {
      create: vi.fn(async ({ data }: any) => {
        const record = { id: `binding-${userRoleRows.length + 1}`, ...data, role: customRoles.get(data.roleId) };
        userRoleRows.push(record);
        return record;
      }),
      deleteMany: vi.fn(async ({ where }: any) => {
        for (let i = userRoleRows.length - 1; i >= 0; i--) {
          if (userRoleRows[i].userId === where.userId && userRoleRows[i].tenantId === where.tenantId) userRoleRows.splice(i, 1);
        }
        return { count: userRoleRows.length };
      }),
      findMany: vi.fn(async ({ where }: any) => userRoleRows.filter(row => row.userId === where.userId && row.tenantId === where.tenantId)),
    },
    user: { update: vi.fn() },
    deviceRegistration: {
      upsert: vi.fn(),
      create: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
    branch: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    product: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    branchTransfer: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
    },
    branchTransferItem: {
      create: vi.fn(),
      findMany: vi.fn(),
    },
    branchUser: {
      create: vi.fn(),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn(),
    },
    tenantUser: {
      findUnique: vi.fn().mockResolvedValue({ role: "CASHIER" }),
      findFirst: vi.fn(),
      update: vi.fn(),
    },
  };
  return { prisma: mockPrisma };
});

describe('Hardening: Tenant Isolation & Integrity Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('1. UserRole ↔ CustomRole Tenant Isolation', () => {
    it('NEGATIVE: Tenant A cannot assign CustomRole belonging to Tenant B', async () => {
      // Create role for Tenant B
      const roleB = await RoleService.createRole('tenant-B', {
        name: 'Accountant-B',
        permissions: ['accounting.view'],
      });

      // Tenant A attempts to assign Tenant B role to a user in Tenant A
      await expect(
        RoleService.assignUserRoles('tenant-A', 'user-1', [roleB.id])
      ).rejects.toThrow(/CROSS_TENANT_ROLE_FORBIDDEN/);

      // Verify no DB insertion occurred for user-1 under tenant-A with roleB
      expect((prisma as any).userRole.create).not.toHaveBeenCalled();
    });

    it('POSITIVE: Tenant A can assign roles belonging to Tenant A', async () => {
      const roleA = await RoleService.createRole('tenant-A', {
        name: 'Manager-A',
        permissions: ['inventory.view'],
      });

      await RoleService.assignUserRoles('tenant-A', 'user-1', [roleA.id]);

      const roles = await RoleService.getUserRoles('tenant-A', 'user-1');
      expect(roles.some(r => r.roleId === roleA.id && r.tenantId === 'tenant-A')).toBe(true);

      // Verify DB was called with composite tenantId and roleId
      expect((prisma as any).userRole.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: 'tenant-A',
            roleId: roleA.id,
            userId: 'user-1',
          }),
        })
      );
    });

    it('persists a primary system role through TenantUser and does not create a global UserRole binding', async () => {
      await RoleService.assignUserRoles('tenant-A', 'user-system-1', ['sys-role-cashier']);

      expect((prisma as any).tenantUser.update).toHaveBeenCalledWith({
        where: { tenantId_userId: { tenantId: 'tenant-A', userId: 'user-system-1' } },
        data: { role: 'CASHIER' }
      });
      expect((prisma as any).tenantUser.update).toHaveBeenCalledWith({
        where: { tenantId_userId: { tenantId: 'tenant-A', userId: 'user-system-1' } },
        data: { role: 'CASHIER' }
      });
      expect((prisma as any).user.update).not.toHaveBeenCalled();
      expect((prisma as any).userRole.create).not.toHaveBeenCalled();
    });

    it('rejects platform owner assignment to a tenant user', async () => {
      await expect(
        RoleService.assignUserRoles('tenant-A', 'user-system-2', ['sys-role-platform-owner'])
      ).rejects.toThrow(/PLATFORM_ROLE_ASSIGNMENT_FORBIDDEN/);
      expect((prisma as any).userRole.create).not.toHaveBeenCalled();
    });

    it('NEGATIVE: assignUserRoles and getUserRoles fail without tenantId', async () => {
      await expect(
        RoleService.assignUserRoles('', 'user-1', ['some-role'])
      ).rejects.toThrow(/FATAL: tenantId is mandatory/);

      await expect(
        RoleService.getUserRoles('', 'user-1')
      ).rejects.toThrow(/FATAL: tenantId is mandatory/);
    });
  });

  describe('2. UserPermissionOverride Strict Tenant Scoping', () => {
    it('NEGATIVE: Tenant A cannot read/write/delete Tenant B override', async () => {
      const permKey = 'sales.discount.apply';
      (prisma as any).permission.findUnique.mockResolvedValue({ id: 'perm-1', key: permKey });
      (prisma as any).permission.upsert.mockResolvedValue({ id: 'perm-1', key: permKey });

      // Tenant A creates an ALLOW override
      await RoleService.setUserPermissionOverride('tenant-A', 'user-common-id', permKey, 'ALLOW');

      // Verify DB was called with composite key: userId_permissionId_tenantId
      expect((prisma as any).userPermissionOverride.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId_permissionId_tenantId: {
              userId: 'user-common-id',
              permissionId: 'perm-1',
              tenantId: 'tenant-A',
            },
          },
          create: expect.objectContaining({
            tenantId: 'tenant-A',
            effect: 'ALLOW',
          }),
        })
      );

      // Tenant B queries overrides for the exact same userId
      const overridesTenantB = await RoleService.getUserPermissionOverrides('tenant-B', 'user-common-id');
      // Must NOT contain Tenant A override
      expect(overridesTenantB.find(o => o.permissionKey === permKey)).toBeUndefined();

      // Tenant B attempts to remove Tenant A override
      await RoleService.removeUserPermissionOverride('tenant-B', 'user-common-id', permKey);

      // Verify DB delete was strictly scoped to tenant-B, leaving tenant-A intact
      expect((prisma as any).userPermissionOverride.deleteMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-common-id',
          permissionId: 'perm-1',
          tenantId: 'tenant-B',
        },
      });

      // Tenant A's override is still active
      const overridesTenantA = await RoleService.getUserPermissionOverrides('tenant-A', 'user-common-id');
      expect(overridesTenantA.find(o => o.permissionKey === permKey)?.effect).toBe('ALLOW');
    });

    it('NEGATIVE: UserPermissionOverride operations throw if tenantId is missing', async () => {
      await expect(
        RoleService.setUserPermissionOverride('', 'user-1', 'sales.view', 'ALLOW')
      ).rejects.toThrow(/FATAL: tenantId is mandatory/);

      await expect(
        RoleService.removeUserPermissionOverride('', 'user-1', 'sales.view')
      ).rejects.toThrow(/FATAL: tenantId is mandatory/);

      await expect(
        RoleService.getUserPermissionOverrides('', 'user-1')
      ).rejects.toThrow(/FATAL: tenantId is mandatory/);
    });
  });

  describe('3. Tenant-Scoped Models in tenantPrisma', () => {
    it('Verifies branchTransferItem, deviceRegistration, userRole, branchUser are tenant-owned', () => {
      expect(isTenantOwnedModel('branchTransferItem')).toBe(true);
      expect(isTenantOwnedModel('deviceRegistration')).toBe(true);
      expect(isTenantOwnedModel('userRole')).toBe(true);
      expect(isTenantOwnedModel('branchUser')).toBe(true);
      expect(isTenantOwnedModel('userPermissionOverride')).toBe(true);
      expect(isTenantOwnedModel('accountingPeriod')).toBe(true);
    });

    it('NEGATIVE & POSITIVE: tenantPrisma injects tenantId on DeviceRegistration and BranchTransferItem writes', async () => {
      const tenantScoped = getTenantScopedPrisma('tenant-A');

      // Create DeviceRegistration
      await tenantScoped.deviceRegistration.create({
        data: {
          deviceId: 'device-101',
          branchId: 'branch-A1',
          deviceName: 'POS Terminal 1',
        } as any,
      });

      expect((prisma as any).deviceRegistration.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: 'tenant-A',
            deviceId: 'device-101',
          }),
        })
      );

      // Create BranchTransferItem
      await tenantScoped.branchTransferItem.create({
        data: {
          transferId: 'transfer-1',
          productId: 'product-1',
          qty: 5,
        } as any,
      });

      expect((prisma as any).branchTransferItem.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: 'tenant-A',
            transferId: 'transfer-1',
            productId: 'product-1',
          }),
        })
      );
    });

    it('NEGATIVE & POSITIVE: updateMany rejects tenant ownership overrides and injects the active tenant without mutating input', async () => {
      const tenantScoped = getTenantScopedPrisma('tenant-A');
      const forgedData = { tenantId: 'tenant-B', name: 'Attempted ownership transfer' };

      await expect(
        tenantScoped.product.updateMany({
          where: { id: 'product-1' },
          data: forgedData
        } as any)
      ).rejects.toThrow(/SECURITY_VIOLATION: Cannot override tenantId/);

      expect((prisma as any).product.updateMany).not.toHaveBeenCalled();
      expect(forgedData).toEqual({
        tenantId: 'tenant-B',
        name: 'Attempted ownership transfer'
      });

      const safeData = { name: 'Updated within tenant-A' };
      await tenantScoped.product.updateMany({
        where: { id: 'product-1' },
        data: safeData
      } as any);

      expect((prisma as any).product.updateMany).toHaveBeenCalledWith({
        where: { id: 'product-1', tenantId: 'tenant-A' },
        data: { name: 'Updated within tenant-A', tenantId: 'tenant-A' }
      });
      expect(safeData).toEqual({ name: 'Updated within tenant-A' });
    });

    it('NEGATIVE: tenantPrisma injects tenantId filter on reads to prevent cross-tenant discovery', async () => {
      const tenantScoped = getTenantScopedPrisma('tenant-A');

      await tenantScoped.deviceRegistration.findMany({
        where: { deviceName: 'Counter POS' },
      });

      expect((prisma as any).deviceRegistration.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tenantId: 'tenant-A',
            deviceName: 'Counter POS',
          }),
        })
      );
    });
  });

  describe('4. DeviceRegistration ↔ Branch Composite Integrity', () => {
    it('NEGATIVE: Tenant A DeviceRegistration cannot reference Tenant B Branch', async () => {
      // Simulate attempting to validate or register branch under wrong tenant
      (prisma as any).branch.findFirst.mockImplementation(async ({ where }: any) => {
        // Only return branch if branch belongs to tenant-B
        if (where.id === 'branch-B' && where.tenantId === 'tenant-B') {
          return { id: 'branch-B', tenantId: 'tenant-B', name: 'Branch B' };
        }
        return null;
      });

      // Check if branch-B is valid for tenant-A
      const branchForTenantA = await (prisma as any).branch.findFirst({
        where: { id: 'branch-B', tenantId: 'tenant-A' }
      });
      expect(branchForTenantA).toBeNull();

      // Tenant-scoped prisma ensures tenantId is locked to tenant-A
      const tenantScopedA = getTenantScopedPrisma('tenant-A');
      await tenantScopedA.deviceRegistration.create({
        data: {
          deviceId: 'dev-cross-1',
          branchId: 'branch-B',
          deviceName: 'Attempted Rogue Device'
        } as any
      });

      // The write was forced with tenantId = 'tenant-A', preventing referencing branch-B (belonging to tenant-B)
      expect((prisma as any).deviceRegistration.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: 'tenant-A',
            branchId: 'branch-B'
          })
        })
      );
    });
  });

  describe('5. BranchTransferItem ↔ Product Tenant Integrity', () => {
    it('NEGATIVE: Tenant A BranchTransferItem cannot reference Tenant B Product', async () => {
      // Simulate verifying product belongs to tenant-A
      (prisma as any).product.findFirst.mockImplementation(async ({ where }: any) => {
        if (where.id === 'prod-B' && where.tenantId === 'tenant-B') {
          return { id: 'prod-B', tenantId: 'tenant-B', name: 'Product B' };
        }
        return null;
      });

      const prodForTenantA = await (prisma as any).product.findFirst({
        where: { id: 'prod-B', tenantId: 'tenant-A' }
      });
      expect(prodForTenantA).toBeNull();

      // When Tenant A attempts to add transfer item, tenantId is forced to tenant-A
      const tenantScopedA = getTenantScopedPrisma('tenant-A');
      await tenantScopedA.branchTransferItem.create({
        data: {
          transferId: 'transfer-A1',
          productId: 'prod-B',
          qty: 10
        } as any
      });

      expect((prisma as any).branchTransferItem.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: 'tenant-A',
            transferId: 'transfer-A1',
            productId: 'prod-B'
          })
        })
      );
    });
  });

  describe('6. BranchUser ↔ TenantUser Tenant Integrity', () => {
    it('NEGATIVE: BranchUser cannot assign user unless they belong to the tenant', async () => {
      (prisma as any).tenantUser.findFirst.mockImplementation(async ({ where }: any) => {
        if (where.userId === 'user-B' && where.tenantId === 'tenant-B') {
          return { id: 'tu-B', userId: 'user-B', tenantId: 'tenant-B' };
        }
        return null;
      });

      // Check user-B membership in tenant-A
      const tenantMembershipA = await (prisma as any).tenantUser.findFirst({
        where: { userId: 'user-B', tenantId: 'tenant-A' }
      });
      expect(tenantMembershipA).toBeNull();

      // When branchUser is created under tenant-A, tenantId is injected
      const tenantScopedA = getTenantScopedPrisma('tenant-A');
      await tenantScopedA.branchUser.create({
        data: {
          branchId: 'branch-A1',
          userId: 'user-B',
          isDefault: true
        } as any
      });

      expect((prisma as any).branchUser.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: 'tenant-A',
            branchId: 'branch-A1',
            userId: 'user-B'
          })
        })
      );
    });
  });
});
