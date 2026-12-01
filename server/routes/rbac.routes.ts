// server/routes/rbac.routes.ts
import { Router, Response } from "express";
import { authenticateToken, AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { requireTenantPermission } from "../middleware/permission.middleware.js";
import { PermissionService } from "../services/rbac/permission.service.js";
import { RoleService } from "../services/rbac/role.service.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { prisma } from "../database/prisma.js";

const router = Router();

router.use(authenticateToken);
router.use(tenantContextMiddleware);

/**
 * GET /api/rbac/permissions
 * List all available enterprise permissions
 */
router.get("/permissions", async (_req, res: Response) => {
  try {
    const permissions = PermissionService.getAllPermissions();
    const byModule = PermissionService.getPermissionsByModule();
    res.json({
      success: true,
      data: {
        permissions,
        byModule
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/rbac/roles
 * List system & tenant-custom roles
 */
router.get("/roles", requireTenantPermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      return;
    }
    const roles = await RoleService.getRoles(tenantId);
    res.json({ success: true, data: roles });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/rbac/roles
 * Create custom role
 */
router.post("/roles", requireTenantPermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      return;
    }
    const { name, description, permissions = [] } = req.body;

    if (!name || !name.trim()) {
      res.status(400).json({ success: false, error: "اسم الدور مطلوب" });
      return;
    }

    const created = await RoleService.createRole(tenantId, {
      name,
      description,
      permissions
    });

    res.status(201).json({
      success: true,
      message: "تم إنشاء الدور المخصص بنجاح",
      data: created
    });
  } catch (error: any) {
    const code = error?.message || "RBAC_ROLE_CREATE_FAILED";
    const status = code.includes("UNAVAILABLE") ? 503
      : code.includes("FORBIDDEN") ? 403
      : code.includes("PERMISSION_KEY_UNKNOWN") || code.includes("WILDCARD") || code.includes("PLATFORM_PERMISSION") || code.includes("INVALID") ? 400
      : 500;
    res.status(status).json({ success: false, error: code });
  }
});

/**
 * PUT /api/rbac/roles/:id
 * Update custom role
 */
router.put("/roles/:id", requireTenantPermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      return;
    }
    const { id } = req.params;
    const { name, description, permissions } = req.body;

    if (!id) {
      res.status(400).json({ success: false, error: "معرف الدور مطلوب" });
      return;
    }

    const updated = await RoleService.updateRole(tenantId, id, {
      name,
      description,
      permissions
    });

    res.json({
      success: true,
      message: "تم تحديث الدور وصلاحياته بنجاح",
      data: updated
    });
  } catch (error: any) {
    const code = error?.message || "RBAC_ROLE_UPDATE_FAILED";
    const status = code.includes("UNAVAILABLE") ? 503
      : code.includes("FORBIDDEN") ? 403
      : code.includes("PERMISSION_KEY_UNKNOWN") || code.includes("WILDCARD") || code.includes("PLATFORM_PERMISSION") || code.includes("INVALID") ? 400
      : 500;
    res.status(status).json({ success: false, error: code });
  }
});

/**
 * POST /api/rbac/roles/:id/duplicate
 * Clone an existing role
 */
router.post("/roles/:id/duplicate", requireTenantPermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      return;
    }
    const { id } = req.params;
    const { name } = req.body;

    if (!id) {
      res.status(400).json({ success: false, error: "معرف الدور مطلوب" });
      return;
    }

    if (!name || !name.trim()) {
      res.status(400).json({ success: false, error: "اسم الدور الجديد مطلوب" });
      return;
    }

    const duplicated = await RoleService.duplicateRole(tenantId, id, name.trim());
    res.status(201).json({
      success: true,
      message: "تم استنساخ الدور بنجاح",
      data: duplicated
    });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/rbac/roles/:id
 * Delete custom role
 */
router.delete("/roles/:id", requireTenantPermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      return;
    }
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ success: false, error: "معرف الدور مطلوب" });
      return;
    }

    const ok = await RoleService.deleteRole(tenantId, id);
    if (!ok) {
      res.status(404).json({ success: false, error: "الدور غير موجود" });
      return;
    }

    res.json({
      success: true,
      message: "تم حذف الدور المخصص بنجاح"
    });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/rbac/matrix
 * Get matrix of all roles and permissions
 */
router.get("/matrix", requireTenantPermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      return;
    }

    const permissions = PermissionService.getAllPermissions();
    const roles = await RoleService.getRoles(tenantId);

    const matrix: Record<string, Record<string, boolean>> = {};
    for (const role of roles) {
      const roleMap: Record<string, boolean> = {};
      const isWildcard = role.permissions.includes("*");
      for (const p of permissions) {
        roleMap[p.key] = isWildcard || role.permissions.includes(p.key);
      }
      matrix[role.name] = roleMap;
    }

    res.json({
      success: true,
      data: {
        permissions,
        roles: roles.map(r => ({ id: r.id, name: r.name, isSystemRole: r.isSystemRole })),
        matrix
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/rbac/users/:id/overrides
 * Set custom permission override
 */
router.get("/users/:id/overrides", requireTenantPermission("users.view"), async (req, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const tenantId = authReq.user?.tenantId || (req as any).tenantId;
  const targetUserId = req.params.id;
  if (!tenantId || !authReq.user?.userId || !targetUserId) {
    res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
    return;
  }
  try {
    const actorMembership = await prisma.tenantUser.findFirst({
      where: { tenantId, userId: authReq.user.userId, user: { isActive: true } },
      select: { userId: true },
    });
    if (!actorMembership) {
      res.status(403).json({ success: false, error: "ACTOR_NOT_IN_TENANT" });
      return;
    }
    const records = await RoleService.getUserPermissionOverrides(tenantId, targetUserId);
    res.json({ success: true, data: records.map(({ permissionKey, effect }) => ({ permissionKey, effect })) });
  } catch (error: any) {
    const status = error.message === "RBAC_TARGET_MEMBERSHIP_REQUIRED" ? 404 : 503;
    res.status(status).json({ success: false, error: error.message });
  }
});

router.put("/users/:id/overrides", requireTenantPermission("users.permissions.override"), async (req, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const tenantId = authReq.user?.tenantId || (req as any).tenantId;
  const targetUserId = req.params.id;
  const overrides = req.body?.overrides;
  if (!tenantId || !authReq.user?.userId || !targetUserId) {
    res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
    return;
  }
  try {
    await RoleService.replaceUserPermissionOverrides(tenantId, targetUserId, authReq.user.userId, overrides);
    res.json({ success: true, data: { userId: targetUserId, count: overrides.length } });
  } catch (error: any) {
    const code = error.message || "RBAC_OVERRIDE_REPLACE_FAILED";
    const status = code.includes("ACTOR_FORBIDDEN") || code.includes("MEMBERSHIP_REQUIRED") ? 403
      : code.includes("UNAVAILABLE") ? 503
      : code.includes("NOT_FOUND") ? 404
      : 400;
    res.status(status).json({ success: false, error: code });
  }
});

router.post("/users/:id/overrides", requireTenantPermission("users.permissions.override"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      return;
    }
    const { id } = req.params;
    const { permissionKey, effect } = req.body;

    if (!id || !permissionKey || !["ALLOW", "DENY"].includes(effect)) {
      res.status(400).json({ success: false, error: "بيانات الاستثناء غير صالحة" });
      return;
    }

    await RoleService.setUserPermissionOverride(tenantId, id, permissionKey, effect, authReq.user?.userId || "");

    res.json({
      success: true,
      message: `تم ضبط استثناء الصلاحية (${permissionKey}) إلى ${effect} بنجاح`
    });
  } catch (error: any) {
    const code = error?.message || "RBAC_OVERRIDE_WRITE_FAILED";
    const status = code.startsWith("RBAC_") ? (code.includes("UNAVAILABLE") ? 503 : (code.includes("FORBIDDEN") || code.includes("MEMBERSHIP_REQUIRED")) ? 403 : 400) : 500;
    res.status(status).json({ success: false, error: code });
  }
});

/**
 * DELETE /api/rbac/users/:id/overrides/:permissionKey
 * Remove permission override
 */
router.delete("/users/:id/overrides/:permissionKey", requireTenantPermission("users.permissions.override"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId || (req as any).tenantId;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      return;
    }
    const { id, permissionKey } = req.params;

    if (!id || !permissionKey) {
      res.status(400).json({ success: false, error: "المعطيات غير مكتملة" });
      return;
    }

    await RoleService.removeUserPermissionOverride(tenantId, id, permissionKey);

    res.json({
      success: true,
      message: "تم إلغاء الاستثناء واستعادة الصلاحية الافتراضية للدور"
    });
  } catch (error: any) {
    const code = error?.message || "RBAC_OVERRIDE_DELETE_FAILED";
    const status = code.startsWith("RBAC_") ? (code.includes("UNAVAILABLE") ? 503 : code.includes("MEMBERSHIP_REQUIRED") ? 403 : 400) : 500;
    res.status(status).json({ success: false, error: code });
  }
});

/**
 * GET /api/rbac/users/:id/effective-permissions
 * Get user computed effective permissions
 */
router.get("/users/:id/effective-permissions", async (req, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const actor = authReq.user;
  if (!actor) {
    res.status(401).json({ success: false, error: "UNAUTHORIZED" });
    return;
  }

  try {
    const tenantId = actor.tenantId;
    const targetUserId = req.params.id;
    const branchId = typeof req.query.branchId === "string" ? req.query.branchId.trim() : "";
    const permissionKey = typeof req.query.permissionKey === "string" ? req.query.permissionKey.trim() : "";
    const hasBranchEvaluation = Boolean(branchId || permissionKey);

    if (!tenantId || !targetUserId) {
      res.status(403).json({ success: false, error: "TENANT_CONTEXT_REQUIRED" });
      return;
    }
    if (hasBranchEvaluation && (!branchId || !permissionKey || !PermissionService.isKnownPermissionKey(permissionKey))) {
      res.status(400).json({ success: false, error: "BRANCH_PERMISSION_EVALUATION_INPUT_INVALID" });
      return;
    }

    const actorMembership = await prisma.tenantUser.findFirst({
      where: {
        tenantId,
        userId: actor.userId,
        user: { isActive: true },
      },
      select: { userId: true, role: true },
    });
    if (!actorMembership) {
      res.status(403).json({ success: false, error: "ACTOR_NOT_IN_TENANT" });
      return;
    }

    const isSelfRead = actor.userId === targetUserId;
    if (!isSelfRead) {
      const actorDecision = await AuthorizationService.evaluate(
        {
          userId: actor.userId,
          username: actor.username,
          role: actorMembership.role,
          tenantId,
          isActive: true,
        },
        "users.view",
        { tenantId, bypassCache: true },
      );
      if (!actorDecision.allowed) {
        if (actorDecision.reason === "RBAC_PERMISSION_DATA_UNAVAILABLE" || actorDecision.reason === "PLATFORM_IDENTITY_UNAVAILABLE") {
          res.status(503).json({ success: false, error: "RBAC_DATA_UNAVAILABLE", reasonCode: actorDecision.reason });
          return;
        }
        res.status(403).json({ success: false, error: "PERMISSION_DENIED", reasonCode: "ACTOR_USERS_VIEW_REQUIRED" });
        return;
      }
    }

    const targetUser = await prisma.user.findFirst({
      where: {
        id: targetUserId,
        isActive: true,
        tenantUsers: { some: { tenantId } },
      },
      select: {
        id: true,
        tenantUsers: { where: { tenantId }, select: { role: true } },
      },
    });

    const resourceNotFound = () => res.json({
      success: true,
      data: {
        userId: targetUserId,
        branchId,
        permissionKey,
        outcome: "RESOURCE_NOT_FOUND",
        allowed: false,
        reasonCode: "RESOURCE_NOT_FOUND",
        permissionSource: null,
      },
    });

    if (!targetUser) {
      if (hasBranchEvaluation) { resourceNotFound(); return; }
      res.status(404).json({ success: false, error: "USER_NOT_FOUND_IN_TENANT" });
      return;
    }

    if (hasBranchEvaluation) {
      const branch = await prisma.branch.findFirst({
        where: { id: branchId, tenantId, isActive: true },
        select: { id: true },
      });
      if (!branch) { resourceNotFound(); return; }

      const branchMembership = await prisma.branchUser.findFirst({
        where: { tenantId, userId: targetUser.id, branchId },
        select: { branchId: true },
      });
      const allowCrossBranchSync = permissionKey.startsWith("sync.");
      if (!branchMembership && !allowCrossBranchSync) {
        res.json({
          success: true,
          data: {
            userId: targetUser.id,
            branchId,
            permissionKey,
            outcome: "BRANCH_MEMBERSHIP_REQUIRED",
            allowed: false,
            reasonCode: "BRANCH_MEMBERSHIP_REQUIRED",
            permissionSource: null,
          },
        });
        return;
      }

      const targetRole = targetUser.tenantUsers[0]?.role;
      if (!targetRole) { resourceNotFound(); return; }
      const evaluationContext = {
        tenantId,
        branchId,
        bypassCache: true,
        ...(allowCrossBranchSync ? { allowCrossBranchSync: true } : {}),
      };
      const decision = await AuthorizationService.evaluate(
        { userId: targetUser.id, tenantId, role: targetRole, isActive: true },
        permissionKey,
        evaluationContext,
      );
      if (decision.reason === "RBAC_PERMISSION_DATA_UNAVAILABLE" || decision.reason === "PLATFORM_IDENTITY_UNAVAILABLE") {
        res.status(503).json({ success: false, error: "RBAC_DATA_UNAVAILABLE", reasonCode: decision.reason });
        return;
      }
      const resourceMissing = [
        "RBAC_BRANCH_NOT_IN_TENANT",
        "RBAC_TARGET_MEMBERSHIP_REQUIRED",
        "RBAC_TARGET_MEMBERSHIP_MISSING_OR_INACTIVE",
      ].includes(decision.reason || "");
      const permissionSources = resourceMissing
        ? []
        : await AuthorizationService.getPermissionSources(
            tenantId,
            targetUser.id,
            permissionKey,
            branchId,
            allowCrossBranchSync,
          );
      const outcome = decision.allowed
        ? "ALLOWED"
        : decision.reason === "RBAC_BRANCH_MEMBERSHIP_REQUIRED"
          ? "BRANCH_MEMBERSHIP_REQUIRED"
          : resourceMissing
            ? "RESOURCE_NOT_FOUND"
            : "PERMISSION_DENIED";
      const reasonCode = outcome === "ALLOWED"
        ? "PERMISSION_GRANTED"
        : outcome === "BRANCH_MEMBERSHIP_REQUIRED"
          ? "BRANCH_MEMBERSHIP_REQUIRED"
          : outcome === "RESOURCE_NOT_FOUND"
            ? "RESOURCE_NOT_FOUND"
            : permissionSources.some((source) => source.type === "USER_OVERRIDE" && source.effect === "DENY")
              ? "EXPLICIT_DENY_OVERRIDE"
              : "PERMISSION_NOT_GRANTED";

      res.json({
        success: true,
        data: {
          userId: targetUser.id,
          branchId,
          permissionKey,
          outcome,
          allowed: decision.allowed,
          reasonCode,
          reason: decision.reason,
          permissionSource: permissionSources.length ? permissionSources : null,
        },
      });
      return;
    }

    const permissions = await AuthorizationService.getUserEffectivePermissions(
      tenantId,
      targetUser.id,
    );

    res.json({
      success: true,
      data: {
        userId: targetUser.id,
        effectivePermissions: Array.from(permissions),
      },
    });
  } catch (error) {
    console.error("[RBAC] Failed to resolve effective permissions:", error);
    res.status(503).json({ success: false, error: "PERMISSIONS_UNAVAILABLE", reasonCode: "RBAC_PERMISSION_DATA_UNAVAILABLE" });
  }
});
export default router;
