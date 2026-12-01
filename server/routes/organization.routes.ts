// server/routes/organization.routes.ts
import { Router, Response } from "express";
import bcrypt from "bcryptjs";
import { Role } from "@prisma/client";
import { authenticateToken, AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { requireTenantPermission } from "../middleware/permission.middleware.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { prisma } from "../database/prisma.js";
import { RoleService } from "../services/rbac/role.service.js";
import { PermissionService } from "../services/rbac/permission.service.js";

const router = Router();

// Middleware chain
router.use(authenticateToken);
router.use(tenantContextMiddleware);

/**
 * GET /api/organization/dashboard
 * Summary stats for organization management
 */
router.get("/dashboard", requireTenantPermission("organization.view"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) return res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });

    const roles = await RoleService.getRoles(tenantId);
    
    // In-memory or database metrics
    let userCount = 4;
    let branchCount = 2;
    let tenantName = "مجموعة صيدليات فارمافلو الدولية";
    let plan = "ENTERPRISE";

    if (prisma.isConnected && prisma.isConnected()) {
      try {
        if ((prisma as any).user) {
          userCount = await (prisma as any).user.count({ where: { tenantUsers: { some: { tenantId } } } });
        }
        if ((prisma as any).branch) {
          branchCount = await (prisma as any).branch.count({ where: { tenantId } });
        }
        if ((prisma as any).tenant) {
          const t = await (prisma as any).tenant.findUnique({ where: { id: tenantId } });
          if (t) {
            tenantName = t.name;
          }
        }
      } catch (err) {
        console.warn('[OrgRoutes] DB count error:', (err as Error).message);
      }
    }

    return res.json({
      success: true,
      data: {
        tenantId,
        tenantName,
        plan,
        stats: {
          totalUsers: userCount,
          totalBranches: branchCount,
          totalRoles: roles.length,
          activePolicies: 48,
          complianceScore: 98.5
        },
        subscription: {
          status: "ACTIVE",
          maxBranches: 10,
          maxUsers: 50,
          offlineSync: true,
          auditRetentionDays: 365
        }
      }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/organization/users
 * List users for tenant
 */
router.get("/branches", async (req, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const tenantId = authReq.user?.tenantId || (req as any).tenantId;
  if (!tenantId || !authReq.user?.userId) {
    res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
    return;
  }
  try {
    const allowed = await AuthorizationService.canAny(
      { userId: authReq.user.userId, tenantId, role: authReq.user.role },
      ["branches.view", "users.view"],
      { tenantId },
    );
    if (!allowed) {
      res.status(403).json({ success: false, error: "PERMISSION_DENIED" });
      return;
    }
    if (!prisma.isConnected?.() || !prisma.branch) {
      res.status(503).json({ success: false, error: "DATABASE_UNAVAILABLE" });
      return;
    }
    const branches = await prisma.branch.findMany({
      where: { tenantId, isActive: true },
      select: { id: true, name: true, isActive: true },
      orderBy: { name: "asc" },
    });
    res.json({ success: true, data: branches });
  } catch (error: any) {
    res.status(503).json({ success: false, error: "BRANCH_DATA_UNAVAILABLE" });
  }
});

router.get("/users", requireTenantPermission("users.view"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;

    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }

    if (!prisma.isConnected || !prisma.isConnected() || !prisma.user) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
      return;
    }

    let usersList: any[] = [];
    try {
      usersList = await prisma.user.findMany({
        where: {
          tenantUsers: {
            some: { tenantId }
          }
        },
        select: {
          id: true,
          username: true,
          role: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
          tenantUsers: { where: { tenantId }, select: { role: true } },
          branchUsers: { where: { tenantId }, include: { branch: { select: { id: true, name: true } } } },
        }
      });
    } catch (err) {
      console.warn('[OrgRoutes] DB users fetch failed:', (err as Error).message);
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
      return;
    }

    // Attach roles and overrides
    const enriched = await Promise.all(
      usersList.map(async (u) => {
        // Include disabled users without invoking active-target RBAC helpers.
        const [roles, overridesCount] = await Promise.all([
          prisma.userRole.findMany({ where: { tenantId, userId: u.id }, select: { roleId: true } }),
          prisma.userPermissionOverride.count({ where: { tenantId, userId: u.id } }),
        ]);
        return {
          ...u,
          role: u.tenantUsers?.[0]?.role || "STAFF",
          branchId: u.branchUsers?.[0]?.branchId || null,
          branchName: u.branchUsers?.[0]?.branch?.name || null,
          assignedRoles: roles.map((binding: any) => binding.roleId),
          overridesCount,
        };
      })
    );

    return res.json({ success: true, data: enriched });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/organization/users
 * Create user
 */
router.post("/users", async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) {
      return res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
    }

    const { username, password, role = Role.CASHIER, branchId, isActive = true, roleIds } = req.body || {};
    if (typeof username !== "string" || username.trim().length < 3) {
      return res.status(400).json({ success: false, error: "INVALID_USERNAME" });
    }
    if (typeof password !== "string" || password.length < 6) {
      return res.status(400).json({ success: false, error: "PASSWORD_REQUIRED" });
    }
    const assignableRoles: Role[] = [Role.ACCOUNTANT, Role.PHARMACIST, Role.CASHIER, Role.AUDITOR, Role.INVENTORY_MANAGER];
    if (!assignableRoles.includes(role as Role)) {
      return res.status(403).json({ success: false, error: "PRIVILEGED_GLOBAL_ROLE_FORBIDDEN" });
    }
    if (typeof isActive !== "boolean") {
      return res.status(400).json({ success: false, error: "INVALID_ACTIVE_STATE" });
    }
    if (branchId !== undefined && (typeof branchId !== "string" || !branchId.trim())) {
      return res.status(400).json({ success: false, error: "INVALID_BRANCH_ID" });
    }
    if (roleIds !== undefined && (!Array.isArray(roleIds) || roleIds.some((id: unknown) => typeof id !== "string" || !id.trim()))) {
      return res.status(400).json({ success: false, error: "INVALID_ROLE_IDS" });
    }
    if (branchId) {
      const targetBranch = await prisma.branch.findFirst({
        where: { id: branchId, tenantId, isActive: true },
        select: { id: true },
      });
      if (!targetBranch) {
        return res.status(403).json({ success: false, error: "BRANCH_SCOPE_FORBIDDEN" });
      }
    }
    const actorContext = {
      userId: authReq.user?.userId || "",
      tenantId,
      role: authReq.user?.role,
    };
    const canCreateTenantWide = await AuthorizationService.can(actorContext, "users.create", { tenantId, bypassCache: true });
    const canCreateInBranch = branchId
      ? await AuthorizationService.can(actorContext, "users.create", { tenantId, branchId, bypassCache: true })
      : false;
    if (!branchId && Array.isArray(roleIds) && roleIds.length > 0 && !canCreateTenantWide) {
      return res.status(403).json({ success: false, error: "ROLE_ASSIGNMENT_REQUIRES_BRANCH_SCOPE" });
    }
    if (!canCreateTenantWide && !canCreateInBranch) {
      return res.status(403).json({ success: false, error: "USER_CREATE_FORBIDDEN" });
    }
    // Creating a user does not implicitly grant the ability to assign custom
    // roles. Role assignments require the separate users.roles.manage grant
    // and an explicit branch scope; otherwise a branch creator could create
    // tenant-wide (branchId=null) role bindings for the new account.
    if (Array.isArray(roleIds) && roleIds.length > 0) {
      if (!branchId) {
        return res.status(403).json({ success: false, error: "ROLE_ASSIGNMENT_REQUIRES_BRANCH_SCOPE" });
      }
      const canManageTenantRoles = await AuthorizationService.can(actorContext, "users.roles.manage", { tenantId, bypassCache: true });
      const canManageBranchRoles = await AuthorizationService.can(actorContext, "users.roles.manage", { tenantId, branchId, bypassCache: true });
      if (!canManageTenantRoles && !canManageBranchRoles) {
        return res.status(403).json({ success: false, error: "ROLE_ASSIGNMENT_FORBIDDEN" });
      }
    }
    if (!prisma.isConnected?.() || !prisma.user || !prisma.tenantUser) {
      return res.status(503).json({ success: false, error: "DATABASE_UNAVAILABLE" });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const created = await prisma.$transaction(async (tx: any) => {
      if (branchId) {
        const branch = await tx.branch.findFirst({
          where: { id: branchId, tenantId, isActive: true },
          select: { id: true },
        });
        if (!branch) throw new Error("BRANCH_NOT_IN_TENANT");
      }

      const user = await tx.user.create({
        data: {
          username: username.trim(),
          passwordHash,
          role: role as Role,
          isActive,
        },
        select: { id: true, username: true, role: true, isActive: true, createdAt: true },
      });

      await tx.tenantUser.create({
        data: { tenantId, userId: user.id, role: role as Role },
      });

      if (branchId) {
        await tx.branchUser.create({
          data: { tenantId, userId: user.id, branchId, isDefault: true },
        });
      }

      if (roleIds !== undefined) {
        await RoleService.assignUserRolesInTransaction(tx, tenantId, user.id, roleIds, branchId || null);
      }

      await tx.auditLog.create({
        data: {
          tenantId,
          userId: authReq.user?.userId || null,
          action: "USER_REGISTER",
          entity: "User",
          entityId: user.id,
          before: null,
          after: JSON.stringify({ id: user.id, username: user.username, role: user.role, branchId: branchId || null }),
          ipAddress: req.ip,
        },
      });

      return { ...user, branchId: branchId || null };
    }, { isolationLevel: "Serializable" });

    PermissionService.invalidateUserCache(tenantId, created.id);
    return res.status(201).json({ success: true, data: created, message: "تم إنشاء المستخدم بنجاح" });
  } catch (error: any) {
    if (error?.code === "P2002") {
      return res.status(409).json({ success: false, error: "USER_ALREADY_EXISTS" });
    }
    if (error?.message === "BRANCH_NOT_IN_TENANT") {
      return res.status(400).json({ success: false, error: "BRANCH_NOT_IN_TENANT" });
    }
    if (error?.message?.startsWith("RBAC_")) {
      const status = error.message.includes("FORBIDDEN") ? 403 : 400;
      return res.status(status).json({ success: false, error: error.message });
    }
    console.error("[OrgRoutes] User creation failed closed:", error);
    return res.status(500).json({ success: false, error: "USER_CREATION_FAILED" });
  }
});

/**
 * PUT /api/organization/users/:id/status
 * Toggle user active/deactivated
 */
router.put("/users/:id/status", requireTenantPermission("users.update"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { id } = req.params;
    const { isActive } = req.body;

    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }

    if (!id) {
      res.status(400).json({ success: false, error: "معرف المستخدم مطلوب" });
      return;
    }

    if (typeof isActive !== "boolean") {
      res.status(400).json({ success: false, error: "حالة التفعيل غير صالحة" });
      return;
    }

    if (!prisma.isConnected || !prisma.isConnected() || !prisma.user) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
      return;
    }

    const updateResult = await prisma.user.updateMany({
      where: {
        id,
        tenantUsers: {
          some: { tenantId },
          every: { tenantId }
        }
      },
      data: { isActive }
    });

    if (!updateResult || updateResult.count === 0) {
      res.status(404).json({ success: false, error: "المستخدم غير موجود" });
      return;
    }

    // Invalidate user cache immediately
    PermissionService.invalidateUserCache(tenantId, id);

    return res.json({
      success: true,
      message: isActive ? "تم تفعيل حساب المستخدم بنجاح" : "تم تعطيل حساب المستخدم وإلغاء جلساته الفعالة",
      data: { id, isActive }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/organization/users/:id/roles
 * Assign roles to user
 */
router.post("/users/:id/roles", async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) return res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
    const { id } = req.params;
    const { roleIds, branchId } = req.body;

    if (!id) {
      res.status(400).json({ success: false, error: "معرف المستخدم مطلوب" });
      return;
    }

    if (!Array.isArray(roleIds)) {
      res.status(400).json({ success: false, error: "قائمة الأدوار غير صالحة" });
      return;
    }

    // Tenant-wide grants can manage any branch. Branch-scoped grants can manage
    // only a target branch for which the actor has a real BranchUser membership.
    const actorContext = {
      userId: authReq.user?.userId || "",
      tenantId,
      role: authReq.user?.role,
    };
    const canManageTenantRoles = await AuthorizationService.can(actorContext, "users.roles.manage", { tenantId, bypassCache: true });
    const canManageTargetBranchRoles = branchId
      ? await AuthorizationService.can(actorContext, "users.roles.manage", { tenantId, branchId, bypassCache: true })
      : false;
    if (!canManageTenantRoles && !canManageTargetBranchRoles) {
      res.status(403).json({ success: false, error: branchId ? "ROLE_ASSIGNMENT_FORBIDDEN" : "TENANT_WIDE_ROLE_ASSIGNMENT_FORBIDDEN" });
      return;
    }

    await RoleService.assignUserRoles(tenantId, id, roleIds, branchId);
    PermissionService.invalidateUserCache(tenantId, id);

    return res.json({
      success: true,
      message: "تم تحديث أدوار المستخدم بنجاح"
    });
  } catch (error: any) {
    if (error?.message?.startsWith("RBAC_")) {
      const status = error.message.includes("FORBIDDEN") || error.message.includes("MEMBERSHIP_REQUIRED") ? 403 : 400;
      return res.status(status).json({ success: false, error: error.message });
    }
    return res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
