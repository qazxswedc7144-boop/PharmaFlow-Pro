// server/routes/rbac.routes.ts
import { Router, Response } from "express";
import { authenticateToken, AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { requirePermission } from "../middleware/permission.middleware.js";
import { PermissionService } from "../services/rbac/permission.service.js";
import { RoleService } from "../services/rbac/role.service.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { prisma } from "../database/prisma.js";

const router = Router();

function isTenantPermissionList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.some((key) => typeof key !== "string")) return false;
  if (new Set(value).size !== value.length || value.includes("*")) return false;
  const allowed = new Set(PermissionService.getTenantPermissions().map(({ key }) => key));
  return value.every((key) => allowed.has(key));
}

function hasReadyDatabase(): boolean {
  return Boolean(prisma.isConnected && prisma.isConnected());
}

function tenantRoleCatalog(roles: any[]) {
  const allowed = new Set(PermissionService.getTenantPermissions().map(({ key }) => key));
  return roles
    .filter(role => String(role.name || "").toUpperCase() !== "PLATFORM_OWNER")
    .map(role => ({
      ...role,
      permissions: (role.permissions || []).filter((key: string) => allowed.has(key))
    }));
}

router.use(authenticateToken);
router.use(tenantContextMiddleware);

/**
 * GET /api/rbac/permissions
 * List all available enterprise permissions
 */
router.get("/permissions", async (_req, res: Response) => {
  try {
    const permissions = PermissionService.getTenantPermissions();
    const byModule = permissions.reduce((groups: Record<string, typeof permissions>, permission) => {
      (groups[permission.module] ||= []).push(permission);
      return groups;
    }, {});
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
router.get("/roles", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const roles = tenantRoleCatalog(await RoleService.getRoles(tenantId));
    res.json({ success: true, data: roles });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/rbac/roles
 * Create custom role
 */
router.post("/roles", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const { name, description, permissions = [] } = req.body;

    if (!hasReadyDatabase()) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة لحفظ الأدوار" });
      return;
    }
    if (!isTenantPermissionList(permissions)) {
      res.status(400).json({ success: false, error: "تتضمن قائمة الدور صلاحيات غير معتمدة أو خاصة بالمنصة" });
      return;
    }
    if (!name || typeof name !== "string" || !name.trim()) {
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
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/rbac/roles/:id
 * Update custom role
 */
router.put("/roles/:id", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const { id } = req.params;
    const { name, description, permissions } = req.body;

    if (!hasReadyDatabase()) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة لحفظ الأدوار" });
      return;
    }
    if (permissions !== undefined && !isTenantPermissionList(permissions)) {
      res.status(400).json({ success: false, error: "تتضمن قائمة الدور صلاحيات غير معتمدة أو خاصة بالمنصة" });
      return;
    }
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
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/rbac/roles/:id/duplicate
 * Clone an existing role
 */
router.post("/roles/:id/duplicate", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const { id } = req.params;
    const { name } = req.body;

    if (!id) {
      res.status(400).json({ success: false, error: "معرف الدور مطلوب" });
      return;
    }

    if (!hasReadyDatabase()) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة لاستنساخ الأدوار" });
      return;
    }
    if (!name || typeof name !== "string" || !name.trim()) {
      res.status(400).json({ success: false, error: "اسم الدور الجديد مطلوب" });
      return;
    }
    const sourceRole = await RoleService.getRoleById(id, tenantId);
    const tenantKeys = new Set(PermissionService.getTenantPermissions().map(({ key }) => key));
    if (!sourceRole || sourceRole.name.toUpperCase() === "PLATFORM_OWNER" ||
      sourceRole.permissions.some((key: string) => !tenantKeys.has(key))) {
      res.status(404).json({ success: false, error: "الدور المصدر غير متاح ضمن أدوار المؤسسة" });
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
router.delete("/roles/:id", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ success: false, error: "معرف الدور مطلوب" });
      return;
    }
    if (!hasReadyDatabase()) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة لحذف الأدوار" });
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
router.get("/matrix", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }

    const permissions = PermissionService.getTenantPermissions();
    const roles = tenantRoleCatalog(await RoleService.getRoles(tenantId));

    const matrix: Record<string, Record<string, boolean>> = {};
    for (const role of roles) {
      const roleMap: Record<string, boolean> = {};
      for (const p of permissions) {
        // Display only explicit role grants; wildcard is never treated as a grant.
        roleMap[p.key] = role.permissions.includes(p.key);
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
 * PUT /api/rbac/matrix/:roleId
 * Persist the complete permission set for a tenant-owned custom role.
 */
router.put("/matrix/:roleId", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const { roleId } = req.params;
    const { permissions } = req.body;

    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    if (!roleId || !isTenantPermissionList(permissions)) {
      res.status(400).json({ success: false, error: "تتضمن الصلاحيات مفاتيح غير معتمدة أو صلاحيات خاصة بالمنصة" });
      return;
    }
    if (!hasReadyDatabase()) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة لحفظ مصفوفة الصلاحيات" });
      return;
    }

    const existing = await RoleService.getRoleById(roleId, tenantId);
    if (!existing) {
      res.status(404).json({ success: false, error: "الدور غير موجود" });
      return;
    }
    if (existing.isSystemRole) {
      res.status(403).json({ success: false, error: "لا يمكن تعديل صلاحيات أدوار النظام المحمية" });
      return;
    }
    if (existing.tenantId !== tenantId) {
      res.status(404).json({ success: false, error: "الدور غير موجود" });
      return;
    }

    const updated = await RoleService.updateRole(tenantId, roleId, { permissions });
    res.json({ success: true, data: updated });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/rbac/users/:id/overrides
 * Set custom permission override
 */
router.post("/users/:id/overrides", requirePermission("users.permissions.override"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const { id } = req.params;
    const { permissionKey, effect } = req.body;

    if (!id || !permissionKey || !["ALLOW", "DENY"].includes(effect)) {
      res.status(400).json({ success: false, error: "بيانات الاستثناء غير صالحة" });
      return;
    }
    const tenantPermissionKeys = new Set(PermissionService.getTenantPermissions().map(({ key }) => key));
    if (!tenantPermissionKeys.has(permissionKey)) {
      res.status(400).json({ success: false, error: "لا يمكن منح استثناء لصلاحية غير معتمدة أو خاصة بالمنصة" });
      return;
    }
    if (!hasReadyDatabase()) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة لحفظ استثناء الصلاحية" });
      return;
    }
    const targetUser = await (prisma as any).user.findFirst({
      where: { id, tenantUsers: { some: { tenantId } } },
      select: { id: true }
    });
    if (!targetUser) {
      res.status(404).json({ success: false, error: "المستخدم غير موجود ضمن المؤسسة" });
      return;
    }

    await RoleService.setUserPermissionOverride(tenantId, id, permissionKey, effect);

    res.json({
      success: true,
      message: `تم ضبط استثناء الصلاحية (${permissionKey}) إلى ${effect} بنجاح`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/rbac/users/:id/overrides/:permissionKey
 * Remove permission override
 */
router.delete("/users/:id/overrides/:permissionKey", requirePermission("users.permissions.override"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const { id, permissionKey } = req.params;

    if (!id || !permissionKey) {
      res.status(400).json({ success: false, error: "المعطيات غير مكتملة" });
      return;
    }
    const tenantPermissionKeys = new Set(PermissionService.getTenantPermissions().map(({ key }) => key));
    if (!tenantPermissionKeys.has(permissionKey)) {
      res.status(400).json({ success: false, error: "لا يمكن حذف استثناء لصلاحية غير معتمدة أو خاصة بالمنصة" });
      return;
    }
    if (!hasReadyDatabase()) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة لحذف استثناء الصلاحية" });
      return;
    }
    const targetUser = await (prisma as any).user.findFirst({
      where: { id, tenantUsers: { some: { tenantId } } },
      select: { id: true }
    });
    if (!targetUser) {
      res.status(404).json({ success: false, error: "المستخدم غير موجود ضمن المؤسسة" });
      return;
    }

    await RoleService.removeUserPermissionOverride(tenantId, id, permissionKey);

    res.json({
      success: true,
      message: "تم إلغاء الاستثناء واستعادة الصلاحية الافتراضية للدور"
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/rbac/users/:id/permission-breakdown
 * Explain every tenant permission: role grants, individual override and final result.
 */
router.get("/users/:id/permission-breakdown", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const userId = req.params.id;
    if (!tenantId) return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    if (!userId) return res.status(400).json({ success: false, error: "معرف المستخدم مطلوب" });
    const requesterRole = authReq.user?.role;
    if (!requesterRole) return res.status(403).json({ success: false, error: "دور المستخدم الطالب غير متوفر" });
    const branchId = typeof req.query.branchId === "string" && req.query.branchId.trim() ? req.query.branchId.trim() : null;
    const [bindings, overrides, effective] = await Promise.all([
      RoleService.getUserRoles(tenantId, userId),
      RoleService.getUserPermissionOverrides(tenantId, userId),
      AuthorizationService.getUserEffectivePermissions(tenantId, userId, requesterRole, branchId)
    ]);
    const tenantPermissions = PermissionService.getTenantPermissions();
    const validKeys = new Set(tenantPermissions.map(({ key }) => key));
    const scopedBindings = bindings.filter(binding => !branchId || !binding.branchId || binding.branchId === branchId);
    const roleGrants = new Map<string, string[]>();
    for (const binding of scopedBindings) {
      const role = await RoleService.getRoleById(binding.roleId, tenantId);
      const roleKeys = role?.permissions || PermissionService.getSystemRolePermissions(binding.roleName || "");
      const bindingRoleName = binding.roleName || role?.name || binding.roleId;
      for (const key of roleKeys) {
        if (!validKeys.has(key)) continue;
        const names = roleGrants.get(key) || [];
        if (!names.includes(bindingRoleName)) names.push(bindingRoleName);
        roleGrants.set(key, names);
      }
    }
    const overrideMap = new Map(
      overrides.filter(item => validKeys.has(item.permissionKey) && ["ALLOW", "DENY"].includes(item.effect))
        .map(item => [item.permissionKey, item.effect])
    );
    const permissionBreakdown = tenantPermissions.map(permission => {
      const grantedByRoles = roleGrants.get(permission.key) || [];
      const override = overrideMap.get(permission.key) || null;
      return {
        ...permission,
        grantedByRoles,
        override,
        effective: effective.has(permission.key),
        source: override === "DENY" ? "DENY" : override === "ALLOW" ? "ALLOW" : grantedByRoles.length ? "ROLE" : "NONE"
      };
    });
    // Return the complete approved tenant catalog. Platform and emergency keys
    // are excluded by getTenantPermissions() before this response is built.
    return res.json({
      success: true,
      data: { userId, branchId, permissionCount: permissionBreakdown.length, permissionBreakdown }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/rbac/users/:id/effective-permissions
 * Get user computed effective permissions
 */
router.get("/users/:id/effective-permissions", async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const currentUserId = authReq.user?.userId;
    const { id } = req.params;
    if (!tenantId || !currentUserId) {
      return res.status(403).json({ success: false, error: "TRUSTED_AUTH_CONTEXT_REQUIRED" });
    }

    const isSelf = id === currentUserId;
    if (!isSelf) {
      const canViewUsers = await AuthorizationService.can({
        userId: currentUserId,
        username: authReq.user?.username,
        role: authReq.user?.role,
        tenantId
      }, "users.view", { tenantId, branchId: null });
      if (!canViewUsers) {
        return res.status(403).json({ success: false, error: "PERMISSION_DENIED" });
      }
    }

    const requestedBranchId = isSelf
      ? (authReq.user?.branchId || null)
      : (typeof req.query.branchId === 'string' && req.query.branchId.trim()
        ? req.query.branchId.trim()
        : null);
    if (isSelf && typeof req.query.branchId === "string" &&
        req.query.branchId.trim() !== String(authReq.user?.branchId || "")) {
      return res.status(403).json({ success: false, error: "BRANCH_SCOPE_MISMATCH" });
    }

    const permissions = await AuthorizationService.getUserEffectivePermissions(
      tenantId, id, authReq.user?.role, requestedBranchId
    );
    res.setHeader("Cache-Control", "private, no-store");
    return res.json({
      success: true,
      data: { userId: id, effectivePermissions: Array.from(permissions) }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
