// server/routes/auth.routes.ts
import { Router, Request, Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { prisma, OfflineDatabaseError } from "../database/prisma.js";
import { Role } from "@prisma/client";
import { LoginSchema } from "../../src/shared/validation/auth.schema.js";
import { validateRequestBody } from "../middleware/validate.js";
import { authenticateToken, requireRoles, AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { requirePermission } from "../middleware/permission.middleware.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { PermissionService } from "../services/rbac/permission.service.js";
import { resolveAuthenticatedRole } from "../services/auth/tenant-session-role.js";

import { verifyPasswordHash } from '../security/passwordHash.js';
import { getJwtSecret, getJwtRefreshSecret } from "../security/jwtSecrets.js";
import { loginAttemptGuard, releaseLoginAttempt, recordFailedLoginAttempt, LoginAttemptAuditError, LoginAttemptStoreError } from "../security/loginAttemptGuard.js";

export const authRouter = Router();

/**
 * GET /api/auth/branch-context
 * Returns only the active branch embedded in the authenticated JWT,
 * and verifies that it is still active and belongs to the JWT tenant.
 */
authRouter.get("/branch-context", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tenantId = req.user?.tenantId;
    // The selected branch is untrusted until its membership is verified.
    const requestedBranchId = String(req.headers["x-branch-id"] || req.user?.branchId || "").trim();

    if (!tenantId) {
      return res.status(403).json({
        success: false,
        error: "TRUSTED_TENANT_CONTEXT_REQUIRED",
        message: "The authenticated session has no trusted tenant context."
      });
    }

    let membership = requestedBranchId
      ? await prisma.branchUser.findFirst({
          where: { userId: req.user!.userId, tenantId, branchId: requestedBranchId },
          select: { branchId: true }
        })
      : null;
    let contextCorrected = false;

    if (!membership) {
      // Never silently switch from an existing branch (especially a foreign
      // tenant branch). Reconciliation is allowed only when the client carries
      // a missing/stale branch ID and the user has exactly one active branch.
      if (requestedBranchId) {
        const requestedBranch = await prisma.branch.findUnique({
          where: { id: requestedBranchId },
          select: { id: true, tenantId: true }
        });

        if (requestedBranch && requestedBranch.tenantId !== tenantId) {
          return res.status(403).json({
            success: false,
            error: "BRANCH_MEMBERSHIP_REQUIRED",
            message: "The selected branch belongs to another tenant."
          });
        }
        // A branch that exists in this tenant but is not assigned to this user
        // may be a stale client selection. Continue only to the unique-membership
        // recovery below; users with multiple memberships must select explicitly.
      }

      const memberships = await prisma.branchUser.findMany({
        where: { userId: req.user!.userId, tenantId },
        include: {
          branch: {
            select: { id: true, code: true, name: true, isActive: true, tenantId: true }
          }
        }
      });
      const activeMemberships = memberships.filter(
        (candidate: any) => candidate.branch?.isActive === true && candidate.branch?.tenantId === tenantId
      );

      if (activeMemberships.length !== 1) {
        return res.status(403).json({
          success: false,
          error: "BRANCH_MEMBERSHIP_REQUIRED",
          message: "The selected branch is not assigned to this user. A unique active branch membership is required for safe context recovery."
        });
      }

      membership = { branchId: activeMemberships[0].branchId };
      contextCorrected = true;
    }

    const branch = await prisma.branch.findFirst({
      where: { id: membership.branchId, tenantId, isActive: true },
      select: { id: true, code: true, name: true, isActive: true, tenantId: true }
    });

    if (!branch) {
      return res.status(404).json({
        success: false,
        error: "BRANCH_NOT_FOUND_FOR_TENANT",
        message: "The selected branch is not active or is not registered to this tenant."
      });
    }

    return res.json({ success: true, data: branch, contextCorrected });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: "BRANCH_CONTEXT_LOOKUP_FAILED",
      message: err.message || "Failed to resolve authenticated branch context."
    });
  }
});



/**
 * GET /api/auth/bootstrap-status
 * Checks if the system has no users and requires bootstrapping
 */
authRouter.get("/bootstrap-status", async (_req: Request, res: Response) => {
  try {
    const userCount = await prisma.user.count();
    return res.status(200).json({
      requiresBootstrap: userCount === 0
    });
  } catch (err: any) {
    if (err instanceof OfflineDatabaseError) return res.status(503).json({ success: false, offline: true, message: "Database unavailable." });
    return res.status(505).json({
      error: "INTERNAL_ERROR",
      message: err.message
    });
  }
});

/**
 * POST /api/auth/bootstrap
 * Bootstrap the first admin user, tenant, and mark system initialized if no users exist.
 */
authRouter.post("/bootstrap", async (req: Request, res: Response) => {
  try {
    const userCount = await prisma.user.count();

    if (userCount > 0) {
      return res.status(403).json({
        error: "SYSTEM_ALREADY_INITIALIZED"
      });
    }

    const { username, password, tenantName } = req.body;

    if (!username || !password) {
      return res.status(400).json({
        error: "INVALID_INPUT",
        message: "Username and password are required to bootstrap the system."
      });
    }

    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(String(password || ''), saltRounds);

    await prisma.$transaction(async (tx) => {
      // Create first ADMIN user
      const adminUser = await tx.user.create({
        data: {
          username,
          passwordHash,
          role: Role.ADMIN
        }
      });

      // Create tenant owner
      const tenant = await tx.tenant.create({
        data: {
          name: tenantName || "Default Tenant",
          domain: `${username}-tenant.pharmaflow.local`
        }
      });

      await tx.tenantUser.create({
        data: {
          tenantId: tenant.id,
          userId: adminUser.id,
          role: "TENANT_ADMIN"
        }
      });

      // Bootstrap the tenant's first active branch and bind the initial admin
      // in the same transaction. A bootstrapped admin must never start branchless.
      const branch = await tx.branch.create({
        data: {
          code: `BRH-${tenant.id.slice(0, 4).toUpperCase()}-101`,
          name: "الفرع الرئيسي",
          isActive: true,
          tenantId: tenant.id
        }
      });
      await tx.branchSettings.create({
        data: {
          branchId: branch.id,
          enableAutoMatching: true,
          strictFifo: true,
          ledgerSyncEnabled: true,
          dualAuthLimit: 10000.00,
          allowedIpRanges: "*"
        }
      });
      await tx.branchUser.create({
        data: {
          tenantId: tenant.id,
          branchId: branch.id,
          userId: adminUser.id,
          isDefault: true
        }
      });

      // Log action in auditLog
      await tx.auditLog.create({
        data: {
          userId: adminUser.id,
          action: "SYSTEM_BOOTSTRAP",
          entity: "System",
          entityId: "SYSTEM_BOOTSTRAP",
          before: null,
          after: JSON.stringify({
            userId: adminUser.id,
            username: adminUser.username,
            tenantId: tenant.id,
            tenantName: tenant.name,
            systemInitialized: true
          }),
          ipAddress: req.ip
        }
      });
    });

    return res.status(200).json({
      success: true,
      requiresBootstrap: false
    });
  } catch (err: any) {
    if (err instanceof OfflineDatabaseError) return res.status(503).json({ success: false, offline: true, message: "Database unavailable." });
    return res.status(500).json({
      error: "INTERNAL_ERROR",
      message: err.message
    });
  }
});

/**
 * POST /api/auth/register
 * Tenant user creation requires an active TenantUser and database-backed users.create permission
 */
authRouter.post("/register", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { username, password, role, branchId } = req.body;
    // The authenticated token is the sole source of tenant authority.
    const targetTenantId = req.user?.tenantId;

    if (!targetTenantId) {
      return res.status(403).json({
        error: "TRUSTED_TENANT_CONTEXT_REQUIRED",
        message: "A trusted tenant context is required to register users."
      });
    }

    const actorIdentity = await prisma.user.findFirst({
      where: { id: req.user?.userId, isActive: true },
      select: { id: true },
    });
    if (!actorIdentity) return res.status(401).json({ error: "ACCOUNT_INACTIVE_OR_NOT_FOUND" });
    const actorMembership = await prisma.tenantUser.findFirst({
      where: { tenantId: targetTenantId, userId: req.user!.userId, user: { isActive: true } },
      select: { role: true },
    });
    if (!actorMembership) return res.status(403).json({ error: "TENANT_MEMBERSHIP_REQUIRED" });

    const actorContext = { userId: req.user!.userId, tenantId: targetTenantId, role: actorMembership.role };
    const requestedBranchId = typeof branchId === "string" ? branchId.trim() : "";
    let canCreateInTargetBranch = false;
    if (requestedBranchId) {
      const targetBranch = await prisma.branch.findFirst({
        where: { id: requestedBranchId, tenantId: targetTenantId, isActive: true },
        select: { id: true },
      });
      if (!targetBranch) return res.status(403).json({ error: "BRANCH_SCOPE_FORBIDDEN" });
      canCreateInTargetBranch = await AuthorizationService.can(
        actorContext,
        "users.create",
        { tenantId: targetTenantId, branchId: requestedBranchId, bypassCache: true },
      );
    }
    const canCreateTenantWide = await AuthorizationService.can(
      actorContext,
      "users.create",
      { tenantId: targetTenantId, bypassCache: true },
    );
    if (!canCreateTenantWide && !canCreateInTargetBranch) {
      return res.status(403).json({ error: "PERMISSION_DENIED", requiredPermission: "users.create" });
    }

    // 1. Validate inputs
    if (!username || typeof username !== "string" || username.trim().length < 3) {
      return res.status(400).json({
        error: "INVALID_INPUT",
        message: "Username is required and must be at least 3 characters."
      });
    }

    if (!password || typeof password !== "string" || password.length < 6) {
      return res.status(400).json({
        error: "INVALID_INPUT",
        message: "Password is required and must be at least 6 characters."
      });
    }

    if (String(role).toUpperCase() === "PLATFORM_OWNER" || String(role).toUpperCase() === "SUPER_ADMIN") {
      return res.status(403).json({
        error: "PRIVILEGE_ESCALATION_FORBIDDEN",
        message: "Platform-level accounts must be created through the dedicated platform administration workflow."
      });
    }

    const validRoles = Object.values(Role);
    if (!role || !validRoles.includes(role as Role)) {
      return res.status(400).json({
        error: "INVALID_INPUT",
        message: `Role is required and must be one of: ${validRoles.join(", ")}.`
      });
    }

    // Tenant users may create operational staff roles only. Elevated tenant
    // and platform roles must be granted through the separately audited role
    // administration workflow, never by a client-supplied register field.
    const tenantAssignableRoles: Role[] = [
      Role.ACCOUNTANT,
      Role.PHARMACIST,
      Role.CASHIER,
      Role.AUDITOR,
      Role.INVENTORY_MANAGER,
    ];
    if (!tenantAssignableRoles.includes(role as Role)) {
      return res.status(403).json({ error: "ROLE_ASSIGNMENT_FORBIDDEN" });
    }

    if (!branchId || typeof branchId !== "string" || branchId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_INPUT",
        message: "Branch ID is required and must be a non-empty string."
      });
    }

    // 2. Verify uniqueness and ensure the branch belongs to the authenticated tenant.
    const existingUser = await prisma.user.findUnique({
      where: { username: username.trim() }
    });
    if (existingUser) {
      return res.status(400).json({
        error: "USER_ALREADY_EXISTS",
        message: `Username "${username}" already exists.`
      });
    }

    if (!requestedBranchId) {
      return res.status(400).json({
        error: "INVALID_INPUT",
        message: "Branch ID is required and must be a non-empty string."
      });
    }

    // 3. Hash the password
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(String(password || ''), saltRounds);

    // 4. Create everything atomically
    const user = await prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: {
          username: username.trim(),
          passwordHash,
          role: role as Role
        },
        select: {
          id: true,
          username: true,
          role: true,
          createdAt: true
        }
      });

      await tx.tenantUser.create({
        data: {
          tenantId: targetTenantId,
          userId: newUser.id,
          role: "STAFF"
        }
      });

      await tx.branchUser.create({
        data: {
          tenantId: targetTenantId,
          branchId: requestedBranchId,
          userId: newUser.id,
          isDefault: true
        }
      });

      await tx.auditLog.create({
        data: {
          tenantId: targetTenantId,
          userId: req.user?.userId || newUser.id,
          action: "USER_REGISTER",
          entity: "User",
          entityId: newUser.id,
          before: null,
          after: JSON.stringify({
            id: newUser.id,
            username: newUser.username,
            role: newUser.role,
            tenantId: targetTenantId,
            branchId: requestedBranchId,
            createdBy: req.user?.username || "SYSTEM"
          }),
          ipAddress: req.ip
        }
      });
      return newUser;
    });

    return res.status(201).json({
      success: true,
      user
    });
  } catch (err: any) {
    if (err?.code === "P2002") return res.status(409).json({ error: "USER_ALREADY_EXISTS" });
    return res.status(500).json({ error: "INTERNAL_ERROR", message: err.message });
  }
});

/**
 * POST /api/auth/login
 * Standard user authenticate credentials with audit tracking
 */
authRouter.post("/login", validateRequestBody(LoginSchema), loginAttemptGuard, async (req: Request, res: Response) => {
  try {
    const { username, password, tenantId: requestedTenantId, branchId: requestedBranchId } = req.body;

    // 1. Find user by username
    const user = await prisma.user.findUnique({
      where: { username }
    });

    if (!user) {
      await recordFailedLoginAttempt(String(username), req.ip || req.socket.remoteAddress || "unknown");
      return res.status(401).json({
        error: "INVALID_CREDENTIALS",
        message: "اسم المستخدم أو كلمة المرور غير صحيحة."
      });
    }

    // 2. Verify bcrypt legacy or PBKDF2 temporary password hash
    if (!user.passwordHash) {
      await recordFailedLoginAttempt(String(username), req.ip || req.socket.remoteAddress || "unknown", user.id);
      return res.status(401).json({
        error: "INVALID_CREDENTIALS",
        message: "اسم المستخدم أو كلمة المرور غير صحيحة."
      });
    }
    const isPasswordValid = await verifyPasswordHash(String(password || ''), String(user.passwordHash));
    if (!isPasswordValid) {
      await recordFailedLoginAttempt(String(username), req.ip || req.socket.remoteAddress || "unknown", user.id);
      return res.status(401).json({
        error: "INVALID_CREDENTIALS",
        message: "اسم المستخدم أو كلمة المرور غير صحيحة."
      });
    }

    // A valid password must not consume a failed-login reservation.
    await releaseLoginAttempt(req);

    // Resolve tenant membership explicitly; never bind multi-tenant accounts
    // to whichever membership happens to be returned first by PostgreSQL.
    const activeTenantMemberships = await prisma.tenantUser.findMany({
      where: { userId: user.id, tenant: { isActive: true } },
      select: { tenantId: true, role: true },
    });
    let tenantId: string | null = null;
    if (typeof requestedTenantId === "string" && requestedTenantId.trim()) {
      const requestedMembership = activeTenantMemberships.find((membership) => membership.tenantId === requestedTenantId.trim());
      if (!requestedMembership) {
        return res.status(403).json({ error: "TENANT_ACCESS_DENIED" });
      }
      tenantId = requestedMembership.tenantId;
    } else if (activeTenantMemberships.length === 1) {
      tenantId = activeTenantMemberships[0]!.tenantId;
    } else if (activeTenantMemberships.length > 1) {
      return res.status(409).json({ error: "TENANT_SELECTION_REQUIRED" });
    }

    if (!tenantId) {
      await prisma.auditLog.create({
        data: {
          userId: user.id,
          action: "CREATE",
          entity: "LOGIN_REJECTED_NO_TENANT",
          entityId: user.id,
          after: JSON.stringify({
            eventType: "LOGIN_REJECTED_NO_TENANT",
            userId: user.id,
            ip: req.ip
          }),
          ipAddress: req.ip
        }
      });
      return res.status(403).json({
        error: "TENANT_UNASSIGNED",
        message: "This user is not assigned to an active tenant. Contact a platform owner."
      });
    }

    // 3. Reject inactive users after credentials and tenant membership are verified.
    if (!user.isActive) {
      return res.status(403).json({
        error: "ACCOUNT_DISABLED",
        message: "Account is disabled."
      });
    }

    const selectedTenantMembership = activeTenantMemberships.find((membership) => membership.tenantId === tenantId);
    const tenantMembershipRole = selectedTenantMembership?.role?.trim() || null;
    // Match AuthorizationService's legacy STAFF compatibility count exactly.
    const activeMembershipCount = await prisma.tenantUser.count({
      where: { userId: user.id, user: { isActive: true } },
    });
    const authenticatedRole = resolveAuthenticatedRole(user.role, tenantMembershipRole, activeMembershipCount);
    if (!authenticatedRole) {
      return res.status(403).json({
        error: "TENANT_ROLE_REQUIRED",
        message: "The selected tenant membership does not have a valid operational role."
      });
    }

    // A tenant membership does not imply branch membership. An explicit
    // selector is checked against BranchUser and the active branch record.
    const requestedBranch = typeof requestedBranchId === "string" ? requestedBranchId.trim() : "";
    let branchId: string | null = null;
    if (requestedBranch) {
      const requestedMembership = await prisma.branchUser.findFirst({
        where: { userId: user.id, tenantId, branchId: requestedBranch },
        select: { branchId: true },
      });
      if (!requestedMembership) {
        return res.status(403).json({ error: "BRANCH_MEMBERSHIP_REQUIRED" });
      }
      const activeBranch = await prisma.branch.findFirst({
        where: { id: requestedMembership.branchId, tenantId, isActive: true },
        select: { id: true },
      });
      if (!activeBranch) return res.status(403).json({ error: "BRANCH_INACTIVE" });
      branchId = activeBranch.id;
    } else {
      const branchMemberships = await prisma.branchUser.findMany({
        where: { userId: user.id, tenantId },
        select: { branchId: true, isDefault: true },
      });
      const membershipBranchIds = [...new Set(branchMemberships.map((membership) => membership.branchId))];
      const activeBranches = membershipBranchIds.length
        ? await prisma.branch.findMany({
            where: { id: { in: membershipBranchIds }, tenantId, isActive: true },
            select: { id: true },
          })
        : [];
      const activeBranchIds = new Set(activeBranches.map((branch) => branch.id));
      const activeMemberships = branchMemberships.filter((membership) => activeBranchIds.has(membership.branchId));
      const defaultMemberships = activeMemberships.filter((membership) => membership.isDefault);

      if (defaultMemberships.length === 1) {
        branchId = defaultMemberships[0]!.branchId;
      } else if (defaultMemberships.length === 0 && activeMemberships.length === 1) {
        branchId = activeMemberships[0]!.branchId;
      } else if (activeMemberships.length > 1 || defaultMemberships.length > 1) {
        return res.status(409).json({
          error: "BRANCH_SELECTION_REQUIRED",
          message: "The account has multiple active branch memberships and no unique default branch."
        });
      }
    }

    if (!branchId) {
      return res.status(403).json({
        error: "BRANCH_MEMBERSHIP_REQUIRED",
        message: "The account must be assigned to an active branch by an administrator before login."
      });
    }
    let subscriptionPlan = "ENTERPRISE";
    try {
      const sub = await prisma.tenantSubscription.findFirst({
        where: { tenantId, isActive: true },
        include: { plan: true },
        orderBy: { endDate: "desc" }
      }).catch(() => null);
      if (sub?.plan?.code) {
        subscriptionPlan = sub.plan.code;
      }
    } catch {}

    // 4. Generate: accessToken and refreshToken with full tenant & RBAC context
    const accessToken = jwt.sign(
      { userId: user.id, username: user.username, role: authenticatedRole, tenantId, branchId, subscriptionPlan, jti: crypto.randomUUID() },
      getJwtSecret(),
      { expiresIn: "4h" }
    );

    const refreshToken = jwt.sign(
      { userId: user.id, tenantId, branchId, jti: crypto.randomUUID() },
      getJwtRefreshSecret(),
      { expiresIn: "7d" }
    );

    // 5. Store refresh token hash
    const refreshTokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7); // 7 days expiration

    await prisma.refreshToken.create({
      data: {
        userId: user.id,
        token: refreshTokenHash,
        expiresAt
      }
    });

    // 6. Update lastLoginAt
    const now = new Date();
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: now }
    });

    // 7. Create audit log
    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action: "USER_LOGIN",
        entity: "User",
        entityId: user.id,
        before: null,
        after: JSON.stringify({
          username: user.username,
          tenantId,
          branchId,
          subscriptionPlan,
          lastLoginAt: now
        }),
        ipAddress: req.ip
      }
    });

    // Fetch user permissions using AuthorizationService and PermissionService
    // Return only permissions resolved from this user's verified tenant and branch context.
    // An empty set is valid; never replace it with the global User.role permissions.
    const permissionCodesSet = await AuthorizationService.getUserEffectivePermissions(tenantId, user.id, tenantMembershipRole, branchId);
    const permissionCodes = Array.from(permissionCodesSet);
    const allPerms = PermissionService.getAllPermissions();
    const permissions = allPerms.filter(p => permissionCodes.includes(p.key) || permissionCodes.includes('*'));

    // Response structure
    return res.json({
      accessToken,
      refreshToken,
      tenantId,
      branchId,
      subscriptionPlan,
      user: {
        id: user.id,
        username: user.username,
        role: authenticatedRole,
        tenantId,
        branchId,
        subscriptionPlan,
        permissions: permissionCodes,
        isActive: user.isActive,
        lastLoginAt: now
      },
      permissions
    });
  } catch (err: any) {
    if (err instanceof LoginAttemptAuditError || err instanceof LoginAttemptStoreError) {
      return res.status(503).json({
        error: "AUTH_TEMPORARILY_UNAVAILABLE",
        message: "تعذر تسجيل محاولة الدخول بأمان. يرجى المحاولة لاحقاً."
      });
    }
    return res.status(500).json({ error: "INTERNAL_ERROR", message: process.env.NODE_ENV === "production" ? "Internal server error." : err.message });
  }
});

/**
 * POST /api/auth/refresh
 * Refreshes an access token using a valid, stored refresh token with rotation.
 */
authRouter.post("/refresh", async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) {
      return res.status(400).json({ error: "REFRESH_TOKEN_REQUIRED", message: "Refresh token is required." });
    }

    let decoded: any;
    try {
      decoded = jwt.verify(refreshToken, getJwtRefreshSecret());
    } catch (err) {
      return res.status(401).json({ error: "INVALID_REFRESH_TOKEN", message: "Invalid or expired refresh token." });
    }

    const refreshTokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");
    const record = await prisma.refreshToken.findUnique({
      where: { token: refreshTokenHash }
    });

    if (!record || record.revoked || record.expiresAt < new Date()) {
      return res.status(401).json({ error: "INVALID_REFRESH_TOKEN", message: "Refresh token is invalid, revoked, or expired." });
    }

    if (typeof decoded?.userId !== "string" || !decoded.userId) {
      return res.status(401).json({ error: "INVALID_REFRESH_TOKEN", message: "Refresh token identity is invalid." });
    }
    if (record.userId !== decoded.userId) {
      return res.status(401).json({ error: "INVALID_REFRESH_TOKEN", message: "Refresh token owner does not match its stored record." });
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId }
    });

    if (!user) {
      return res.status(401).json({ error: "USER_NOT_FOUND", message: "User not found." });
    }

    if (!user.isActive) {
      return res.status(403).json({ error: "ACCOUNT_SUSPENDED", message: "Account is suspended." });
    }

    // Refresh must preserve the tenant embedded in the signed refresh token.
    // For legacy tokens without tenantId, permit compatibility only when the
    // user has exactly one active tenant membership; never choose findFirst().
    const tokenTenantId = typeof decoded.tenantId === "string" ? decoded.tenantId.trim() : "";
    let tUser = tokenTenantId
      ? await prisma.tenantUser.findFirst({ where: { userId: user.id, tenantId: tokenTenantId, tenant: { isActive: true } } })
      : null;
    if (!tokenTenantId) {
      const memberships = await prisma.tenantUser.findMany({
        where: { userId: user.id, tenant: { isActive: true } },
        select: { tenantId: true },
        take: 2,
      });
      if (memberships.length === 1) {
        tUser = await prisma.tenantUser.findFirst({
          where: { userId: user.id, tenantId: memberships[0]!.tenantId, tenant: { isActive: true } },
        });
      }
    }
    const tenantId = tUser?.tenantId || null;
    if (!tenantId) {
      return res.status(403).json({
        error: "TENANT_MEMBERSHIP_REQUIRED",
        message: "The refresh token tenant is no longer assigned to this user."
      });
    }
    const tenantMembershipRole = tUser?.role?.trim() || null;
    // Re-evaluate membership count on every refresh so role changes and
    // additional tenant memberships take effect without trusting stale JWT data.
    const activeMembershipCount = await prisma.tenantUser.count({
      where: { userId: user.id, user: { isActive: true } },
    });
    const authenticatedRole = resolveAuthenticatedRole(user.role, tenantMembershipRole, activeMembershipCount);
    if (!authenticatedRole) {
      return res.status(403).json({
        error: "TENANT_ROLE_REQUIRED",
        message: "The authenticated tenant membership does not have a valid operational role."
      });
    }

    // A branch embedded in the signed refresh token is authoritative for
    // this session and must remain valid. A caller may explicitly select a
    // different branch through x-branch-id, but only with an active membership.
    const tokenBranchId = typeof decoded.branchId === "string" ? decoded.branchId.trim() : "";
    const requestedBranchHeader = String(req.headers["x-branch-id"] || "").trim();
    const requestedBranchId = requestedBranchHeader || tokenBranchId;

    let branchId: string | null = null;
    if (requestedBranchId) {
      const requestedMembership = await prisma.branchUser.findFirst({
        where: { userId: user.id, tenantId, branchId: requestedBranchId },
        select: { branchId: true },
      });
      if (!requestedMembership) {
        return res.status(403).json({
          error: "BRANCH_MEMBERSHIP_REQUIRED",
          message: "The selected branch is not assigned to this user in the authenticated tenant."
        });
      }

      const activeBranch = await prisma.branch.findFirst({
        where: { id: requestedMembership.branchId, tenantId, isActive: true },
        select: { id: true },
      });
      if (!activeBranch) {
        return res.status(403).json({
          error: "BRANCH_INACTIVE",
          message: "The selected branch is not active in the authenticated tenant."
        });
      }
      branchId = activeBranch.id;
    } else {
      // Legacy refresh tokens may omit branchId. Resolve only an unambiguous
      // database assignment: one unique default, or the sole active membership.
      // Never fall back to an arbitrary findFirst() branch.
      const memberships = await prisma.branchUser.findMany({
        where: { userId: user.id, tenantId },
        select: { branchId: true, isDefault: true },
      });
      const membershipBranchIds = [...new Set(memberships.map((membership) => membership.branchId))];
      const activeBranches = membershipBranchIds.length
        ? await prisma.branch.findMany({
            where: { id: { in: membershipBranchIds }, tenantId, isActive: true },
            select: { id: true },
          })
        : [];
      const activeBranchIds = new Set(activeBranches.map((branch) => branch.id));
      const activeMemberships = memberships.filter((membership) => activeBranchIds.has(membership.branchId));
      const defaultMemberships = activeMemberships.filter((membership) => membership.isDefault);

      if (defaultMemberships.length === 1) {
        branchId = defaultMemberships[0]!.branchId;
      } else if (defaultMemberships.length === 0 && activeMemberships.length === 1) {
        branchId = activeMemberships[0]!.branchId;
      } else if (activeMemberships.length > 1 || defaultMemberships.length > 1) {
        return res.status(409).json({
          error: "BRANCH_SELECTION_REQUIRED",
          message: "The account has multiple active branch memberships and no unique default branch."
        });
      }
    }

    if (!tenantId || !branchId) {
      return res.status(403).json({
        error: "TRUSTED_BRANCH_CONTEXT_REQUIRED",
        message: "No unambiguous active branch membership is available for this authenticated tenant."
      });
    }

    // Generate fresh access token with the same verified tenant + branch context.
    const accessToken = jwt.sign(
      { userId: user.id, username: user.username, role: authenticatedRole, tenantId, branchId, jti: crypto.randomUUID() },
      getJwtSecret(),
      { expiresIn: "4h" }
    );

    // Rotate refresh token while preserving the verified branch context.
    const newRefreshToken = jwt.sign(
      { userId: user.id, tenantId, branchId, jti: crypto.randomUUID() },
      getJwtRefreshSecret(),
      { expiresIn: "7d" }
    );
    const newRefreshTokenHash = crypto.createHash("sha256").update(newRefreshToken).digest("hex");
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    // Consume the old token exactly once and persist its replacement atomically.
    const rotationSucceeded = await prisma.$transaction(async (tx) => {
      const consumed = await tx.refreshToken.deleteMany({
        where: {
          id: record.id,
          token: refreshTokenHash,
          revoked: false,
          expiresAt: { gt: new Date() }
        }
      });

      if (consumed.count !== 1) return false;

      await tx.refreshToken.create({
        data: {
          userId: user.id,
          token: newRefreshTokenHash,
          expiresAt
        }
      });
      return true;
    });

    if (!rotationSucceeded) {
      return res.status(401).json({
        error: "INVALID_REFRESH_TOKEN",
        message: "Refresh token has already been used or is no longer valid."
      });
    }

    return res.json({
      accessToken,
      refreshToken: newRefreshToken,
      user: {
        id: user.id,
        username: user.username,
        role: authenticatedRole,
        tenantId,
        branchId,
        isActive: user.isActive,
        lastLoginAt: user.lastLoginAt
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: "INTERNAL_ERROR", message: err.message });
  }
});

/**
 * POST /api/auth/logout
 * Destroys session / refresh token
 */
authRouter.post("/logout", async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body;
    if (refreshToken) {
      const refreshTokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");
      await prisma.refreshToken.delete({
        where: { token: refreshTokenHash }
      }).catch(() => {});
    }
    return res.json({ success: true, message: "Logged out successfully." });
  } catch (err: any) {
    return res.status(500).json({ error: "INTERNAL_ERROR", message: err.message });
  }
});

/**
 * Restricted emergency reset endpoint.
 * Requires a Platform Owner, the dedicated RBAC permission, and an explicitly
 * configured out-of-band reset key. It is disabled when the key is absent.
 */
authRouter.post(
  "/admin-reset",
  authenticateToken,
  requireRoles([Role.PLATFORM_OWNER]),
  requirePermission("system.admin_reset"),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const expectedKey = process.env.ADMIN_RESET_KEY;
      if (!expectedKey) {
        return res.status(503).json({
          success: false,
          error: "ADMIN_RESET_DISABLED",
          message: "The admin reset endpoint is disabled because ADMIN_RESET_KEY is not configured."
        });
      }

      const suppliedKey = typeof req.headers["x-reset-key"] === "string"
        ? req.headers["x-reset-key"]
        : "";
      const expectedDigest = crypto.createHash("sha256").update(expectedKey, "utf8").digest();
      const suppliedDigest = crypto.createHash("sha256").update(suppliedKey, "utf8").digest();
      if (!crypto.timingSafeEqual(suppliedDigest, expectedDigest)) {
        return res.status(401).json({
          success: false,
          error: "INVALID_RESET_KEY",
          message: "Invalid or missing reset key."
        });
      }

      const targetUserId = typeof req.body?.userId === "string" ? req.body.userId.trim() : "";
      const targetTenantId = typeof req.body?.targetTenantId === "string" ? req.body.targetTenantId.trim() : "";
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!uuidPattern.test(targetUserId) || !uuidPattern.test(targetTenantId)) {
        return res.status(400).json({
          success: false,
          error: "INVALID_TARGET",
          message: "A valid userId and explicit targetTenantId are required."
        });
      }

      if (targetUserId === req.user!.userId) {
        return res.status(403).json({
          success: false,
          error: "SELF_RESET_FORBIDDEN",
          message: "A Platform Owner cannot delete their own account through admin-reset."
        });
      }

      const result = await prisma.$transaction(async (tx) => {
        // Lock the user row before checking tenant memberships. A concurrent
        // TenantUser insert must not slip between the scope check and deletion.
        const lockedTarget = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "users" WHERE "id" = ${targetUserId} FOR UPDATE
        `;
        if (lockedTarget.length === 0) return { kind: "not_found" as const };

        const targetUser = await tx.user.findUnique({
          where: { id: targetUserId },
          select: { id: true, username: true, role: true }
        });
        if (!targetUser) return { kind: "not_found" as const };

        const memberships = await tx.tenantUser.findMany({
          where: { userId: targetUserId },
          select: { tenantId: true }
        });
        if (memberships.length !== 1 || memberships[0]?.tenantId !== targetTenantId) {
          return { kind: "scope_denied" as const };
        }

        await tx.refreshToken.deleteMany({ where: { userId: targetUserId } });
        await tx.user.delete({ where: { id: targetUserId } });

        const deletedAt = new Date();
        await tx.auditLog.create({
          data: {
            userId: req.user!.userId,
            action: "DELETE",
            entity: "User",
            entityId: targetUserId,
            before: JSON.stringify({
              userId: targetUser.id,
              username: targetUser.username,
              role: targetUser.role,
              tenantId: targetTenantId
            }),
            after: JSON.stringify({
              deleted: true,
              deletedAt: deletedAt.toISOString(),
              targetTenantId,
              actorUserId: req.user!.userId,
              userAgent: req.get("user-agent") || null
            }),
            timestamp: deletedAt,
            ipAddress: req.ip || req.socket.remoteAddress || null,
            tenantId: targetTenantId
          }
        });

        return { kind: "deleted" as const, userId: targetUser.id };
      });

      if (result.kind === "not_found") {
        return res.status(404).json({ success: false, error: "USER_NOT_FOUND" });
      }
      if (result.kind === "scope_denied") {
        return res.status(403).json({
          success: false,
          error: "TARGET_TENANT_SCOPE_DENIED",
          message: "The target user is not exclusively associated with the explicitly supplied tenant."
        });
      }

      return res.status(200).json({
        success: true,
        deletedCount: 1,
        userId: result.userId,
        targetTenantId
      });
    } catch (err: any) {
      console.error("[admin-reset] Transaction failed:", err?.message || err);
      return res.status(500).json({
        success: false,
        error: "ADMIN_RESET_FAILED",
        message: "The reset operation failed and no partial changes were committed."
      });
    }
  }
);


