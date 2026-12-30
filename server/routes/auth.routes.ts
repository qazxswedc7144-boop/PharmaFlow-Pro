// server/routes/auth.routes.ts
import { Router, Request, Response, NextFunction } from "express";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import Redis from "ioredis";
import crypto from "crypto";
import { prisma, OfflineDatabaseError } from "../database/prisma.js";
import { Role } from "@prisma/client";
import { LoginSchema } from "../../src/shared/validation/auth.schema.js";
import { RefreshTokenSchema } from "../../apps/api/src/modules/auth/auth.schema.js";
import { validateRequestBody } from "../middleware/validate.js";
import { authenticateToken, requireRoles, AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { requirePermission } from "../middleware/permission.middleware.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { PermissionService } from "../services/rbac/permission.service.js";
import { resolveAuthenticatedRole } from "../services/auth/tenant-session-role.js";
import { SaasService } from "../modules/saas/saas.service.js";
import { GrantCeilingService, GrantCeilingError } from "../services/rbac/grant-ceiling.service.js";

import { verifyPasswordHash } from '../security/passwordHash.js';
import { getJwtSecret, getJwtRefreshSecret } from "../security/jwtSecrets.js";
import { fetchActiveSubscriptionPlan } from "../security/subscriptionPlan.js";
import { loginAttemptGuard, releaseLoginAttempt, recordFailedLoginAttempt, LoginAttemptAuditError, LoginAttemptStoreError } from "../security/loginAttemptGuard.js";

export const authRouter = Router();

const publicSignupMemoryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "SIGNUP_RATE_LIMITED",
    message: "تم تجاوز عدد محاولات إنشاء الحساب. يرجى المحاولة بعد 15 دقيقة.",
  },
  validate: { default: false },
});
let publicSignupRedis: Redis | null = null;
let publicSignupRedisConnectPromise: Promise<void> | null = null;

// Production runs on serverless instances: use a shared Redis counter rather
// than a per-instance memory store. Fail closed when the shared store is absent.
async function publicSignupLimiter(req: Request, res: Response, next: NextFunction): Promise<void> {
  const isProduction = process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production";
  if (!isProduction) {
    publicSignupMemoryLimiter(req, res, next);
    return;
  }

  const redisUrl = process.env.REDIS_URL?.trim();
  if (!redisUrl) {
    res.status(503).json({ error: "SIGNUP_RATE_LIMIT_UNAVAILABLE", message: "خدمة حماية التسجيل غير متاحة حالياً." });
    return;
  }

  try {
    if (!publicSignupRedis || publicSignupRedis.status === "end") {
      publicSignupRedis = new Redis(redisUrl, {
        lazyConnect: true,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        connectTimeout: 2500,
        retryStrategy: () => null,
      });
      publicSignupRedis.on("error", () => {
        // Fail closed without logging connection details or request data.
      });
    }
    if (publicSignupRedis.status === "wait" && !publicSignupRedisConnectPromise) {
      publicSignupRedisConnectPromise = publicSignupRedis.connect().then(() => undefined).finally(() => {
        publicSignupRedisConnectPromise = null;
      });
    }
    if (publicSignupRedisConnectPromise) await publicSignupRedisConnectPromise;
    if (publicSignupRedis.status !== "ready") throw new Error("SIGNUP_RATE_LIMIT_STORE_NOT_READY");

    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const key = "pharmaflow:{public-signup}:ip:" + crypto.createHash("sha256").update(ip.toLowerCase()).digest("hex");
    const count = Number(await publicSignupRedis.eval(
      'local count = redis.call("INCR", KEYS[1]); if count == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]); end; return count;',
      1,
      key,
      String(15 * 60 * 1000),
    ));
    if (!Number.isFinite(count) || count > 5) {
      res.setHeader("Retry-After", "900");
      res.status(429).json({
        error: "SIGNUP_RATE_LIMITED",
        message: "تم تجاوز عدد محاولات إنشاء الحساب. يرجى المحاولة بعد 15 دقيقة.",
      });
      return;
    }
    next();
  } catch {
    res.status(503).json({ error: "SIGNUP_RATE_LIMIT_UNAVAILABLE", message: "خدمة حماية التسجيل غير متاحة حالياً." });
  }
}

const refreshTokenLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: {
    error: "RATE_LIMIT_EXCEEDED",
    message: "تم تقييد محاولات تحديث الجلسة. يرجى تسجيل الدخول مجدداً."
  },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { default: false }
});

function getAccessTokenExpiresAt(accessToken: string): Date {
  const decoded = jwt.decode(accessToken);
  if (!decoded || typeof decoded === "string" || typeof decoded.exp !== "number" || !Number.isFinite(decoded.exp)) {
    throw new Error("ACCESS_TOKEN_EXPIRY_UNAVAILABLE");
  }
  return new Date(decoded.exp * 1000);
}

authRouter.get("/me", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tenantId = req.user?.tenantId?.trim();
    const userId = req.user?.userId;
    if (!tenantId || !userId) return res.status(403).json({ success: false, error: "TRUSTED_AUTH_CONTEXT_REQUIRED" });
    const effectivePermissions = Array.from(await AuthorizationService.getUserEffectivePermissions(
      tenantId, userId, req.user?.role, req.user?.branchId || null
    )).filter((key) => typeof key === "string" && key !== "*");
    res.setHeader("Cache-Control", "private, no-store");
    return res.json({
      success: true,
      user: { id: userId, username: req.user?.username, role: req.user?.role, tenantId, branchId: req.user?.branchId || null, permissions: effectivePermissions },
      effectivePermissions,
      permissions: effectivePermissions
    });
  } catch {
    return res.status(403).json({ success: false, error: "AUTHORIZATION_CONTEXT_UNAVAILABLE" });
  }
});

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

    const activeUser = await prisma.user.findFirst({
      where: { id: req.user!.userId, isActive: true },
      select: { id: true }
    });
    if (!activeUser) {
      return res.status(403).json({ success: false, error: "ACCOUNT_DISABLED" });
    }

    const tenantMembership = await prisma.tenantUser.findFirst({
      where: { tenantId, userId: req.user!.userId, isActive: true },
      select: { id: true }
    });
    if (!tenantMembership) {
      return res.status(403).json({ success: false, error: "TENANT_MEMBERSHIP_REQUIRED" });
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
 * GET /api/auth/branches
 * Lists only active branch memberships belonging to the authenticated user and tenant.
 */
authRouter.get("/branches", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tenantId = req.user?.tenantId;
    const userId = req.user?.userId;
    if (!tenantId || !userId) {
      return res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
    }

    const tenant = await prisma.tenant.findFirst({
      where: { id: tenantId, isActive: true },
      select: { id: true }
    });
    if (!tenant) {
      return res.status(403).json({ success: false, error: "TENANT_INACTIVE_OR_UNAVAILABLE" });
    }

    const activeUser = await prisma.user.findFirst({
      where: { id: userId, isActive: true },
      select: { id: true }
    });
    if (!activeUser) {
      return res.status(403).json({ success: false, error: "ACCOUNT_DISABLED" });
    }

    const tenantMembership = await prisma.tenantUser.findFirst({
      where: { tenantId, userId, isActive: true },
      select: { id: true }
    });
    if (!tenantMembership) {
      return res.status(403).json({ success: false, error: "TENANT_MEMBERSHIP_REQUIRED" });
    }

    const memberships = await prisma.branchUser.findMany({
      where: { userId, tenantId },
      include: {
        branch: {
          select: { id: true, code: true, name: true, isActive: true, tenantId: true }
        }
      }
    });
    const branches = memberships
      .filter((membership: any) =>
        membership.branch?.isActive === true &&
        membership.branch?.tenantId === tenantId
      )
      .map((membership: any) => membership.branch);

    return res.json({ success: true, data: branches });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: "BRANCH_LIST_UNAVAILABLE",
      message: err.message || "Failed to list assigned branches."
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
 * Only log-certified ADMIN can construct and register new users
 */
authRouter.post("/register", authenticateToken, requirePermission("users.create"), async (req: AuthenticatedRequest, res: Response) => {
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

    const hasAssignedRole = typeof role === "string" && role.trim().length > 0 && role.trim().toUpperCase() !== "NO_ACCESS";
    const requestedRole = hasAssignedRole ? String(role).trim().toUpperCase() : null;
    if (hasAssignedRole) {
      try {
        await prisma.$transaction(async (tx) => {
          const actorId = req.user?.userId;
          const [persistedActor, membership] = await Promise.all([
            tx.user.findUnique({ where: { id: actorId }, select: { id: true, role: true, isActive: true } }),
            tx.tenantUser.findFirst({ where: { tenantId: targetTenantId, userId: actorId, isActive: true }, select: { role: true, isActive: true } })
          ]);
          if (!actorId || !persistedActor || persistedActor.isActive !== true || !membership || membership.isActive !== true)
            throw new GrantCeilingError(403, "AUTHORIZATION_CONTEXT_REQUIRED", "An active user and tenant membership are required.");
          const activeMembershipCount = await tx.tenantUser.count({ where: { userId: actorId, isActive: true } });
          const actorRole = resolveAuthenticatedRole(persistedActor.role, membership.role, activeMembershipCount);
          const globalRole = String(persistedActor.role || "").trim().toUpperCase();
          if (!actorRole) throw new GrantCeilingError(403, "ROLE_HIERARCHY_FORBIDDEN", "The actor has no assignable role in this tenant.");
          if (["PLATFORM_OWNER", "SUPER_ADMIN"].includes(requestedRole!) && globalRole !== "PLATFORM_OWNER")
            throw new GrantCeilingError(403, "ROLE_HIERARCHY_FORBIDDEN", "Only PLATFORM_OWNER may create platform administrator accounts.");
          if (["OWNER", "TENANT_ADMIN"].includes(requestedRole!) && globalRole !== "PLATFORM_OWNER" && actorRole !== "OWNER")
            throw new GrantCeilingError(403, "ROLE_HIERARCHY_FORBIDDEN", "Only an OWNER or PLATFORM_OWNER may create OWNER or TENANT_ADMIN accounts.");
          await GrantCeilingService.assertActorCanManageTarget(
            { userId: actorId, role: globalRole === "PLATFORM_OWNER" ? "PLATFORM_OWNER" : actorRole, tenantId: targetTenantId },
            `register-role-ceiling:${requestedRole}`, requestedRole, targetTenantId, tx);
        }, { isolationLevel: "Serializable" });
      } catch (error) {
        if (error instanceof GrantCeilingError) return res.status(error.statusCode).json({
          error: "PRIVILEGE_ESCALATION_FORBIDDEN", code: error.code, message: error.message });
        throw error;
      }
    }

    const validRoles = Object.values(Role);
    if (hasAssignedRole && !validRoles.includes(role as Role)) {
      return res.status(400).json({ error: "INVALID_INPUT", message: `Role is required and must be one of: ${validRoles.join(", ")}.` });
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

    const branchExists = await prisma.branch.findFirst({
      where: { id: branchId, tenantId: targetTenantId }
    });
    if (!branchExists) {
      return res.status(400).json({
        error: "BRANCH_NOT_FOUND",
        message: "The specified Branch ID does not exist in the authenticated tenant."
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
          ...(hasAssignedRole ? { role: role as Role } : {})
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
          role: hasAssignedRole ? "STAFF" : "NO_ACCESS"
        }
      });

      await tx.branchUser.create({
        data: {
          tenantId: targetTenantId,
          branchId,
          userId: newUser.id,
          isDefault: true
        }
      });

      return newUser;
    });

    // 5. Audit log all user creations using the trusted tenant context.
    await prisma.auditLog.create({
      data: {
        userId: req.user?.userId || user.id,
        action: "USER_REGISTER",
        entity: "User",
        entityId: user.id,
        before: null,
        after: JSON.stringify({
          id: user.id,
          username: user.username,
          role: hasAssignedRole ? user.role : "NO_ACCESS",
          tenantRole: hasAssignedRole ? "STAFF" : "NO_ACCESS",
          tenantId: targetTenantId,
          branchId,
          createdBy: req.user?.username || "SYSTEM"
        }),
        ipAddress: req.ip
      }
    });

    return res.status(201).json({
      success: true,
      user: { ...user, role: hasAssignedRole ? user.role : "NO_ACCESS" }
    });
  } catch (err: any) {
    return res.status(500).json({ error: "INTERNAL_ERROR", message: err.message });
  }
});

/**
 * POST /api/auth/public-signup
 * Public, tenant-isolated self-service registration. Client authority fields are rejected.
 * CAPTCHA/Turnstile is intentionally deferred to a separate hardening PR.
 */
authRouter.post("/public-signup", publicSignupLimiter, async (req: Request, res: Response) => {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const forbiddenFields = ["tenantId", "branchId", "role", "planCode", "subscriptionStatus"];
  if (forbiddenFields.some((field) => Object.prototype.hasOwnProperty.call(body, field))) {
    return res.status(400).json({
      success: false,
      error: "UNTRUSTED_SIGNUP_FIELDS",
      message: "لا يمكن تحديد المؤسسة أو الفرع أو الدور أو الخطة من بيانات التسجيل.",
    });
  }

  const allowedFields = new Set(["pharmacyName", "username", "password", "website"]);
  if (Object.keys(body).some((field) => !allowedFields.has(field))) {
    return res.status(400).json({
      success: false,
      error: "INVALID_SIGNUP_FIELDS",
      message: "تحتوي بيانات التسجيل على حقول غير معتمدة.",
    });
  }

  // Hidden honeypot: respond generically without provisioning when automated clients fill it.
  if (typeof body.website === "string" && body.website.trim()) {
    return res.status(202).json({ success: true, message: "تم استلام طلب التسجيل." });
  }

  const pharmacyName = typeof body.pharmacyName === "string" ? body.pharmacyName.trim() : "";
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (pharmacyName.length < 2 || pharmacyName.length > 120) {
    return res.status(400).json({ success: false, error: "INVALID_PHARMACY_NAME", message: "اسم الصيدلية مطلوب ويجب أن يكون بين حرفين و120 حرفاً." });
  }
  if (username.length < 3 || username.length > 40 || !/^[\p{L}\p{N}._-]+$/u.test(username)) {
    return res.status(400).json({ success: false, error: "INVALID_USERNAME", message: "اسم المستخدم يجب أن يكون من 3 إلى 40 حرفاً أو رقماً، ويمكن استخدام النقطة والشرطة فقط." });
  }
  if (password.length < 10 || Buffer.byteLength(password, "utf8") > 72 || !/[\p{L}]/u.test(password) || !/\d/.test(password)) {
    return res.status(400).json({ success: false, error: "WEAK_PASSWORD", message: "كلمة المرور يجب ألا تقل عن 10 أحرف، وأن تحتوي على حرف ورقم، وألا تتجاوز 72 بايت." });
  }

  try {
    const existingUser = await prisma.user.findUnique({ where: { username } });
    if (existingUser) {
      return res.status(409).json({ success: false, error: "USERNAME_ALREADY_EXISTS", message: "اسم المستخدم مستخدم بالفعل. يرجى اختيار اسم مستخدم آخر." });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    await SaasService.registerTenantWorkflow(
      { username, passwordHash, tenantName: pharmacyName, branchName: pharmacyName, planCode: "TRIAL" },
      { tenantMembershipRole: "OWNER" },
    );

    return res.status(201).json({
      success: true,
      message: "تم إنشاء حساب الصيدلية بنجاح. جارٍ تسجيل الدخول...",
      data: { plan: "TRIAL", transactionLimit: 200 },
    });
  } catch (error: any) {
    const target = error?.meta?.target;
    const usernameConflict = error?.code === "P2002" &&
      (!target || (Array.isArray(target) ? target.includes("username") : String(target).includes("username")));
    if (usernameConflict) {
      return res.status(409).json({ success: false, error: "USERNAME_ALREADY_EXISTS", message: "اسم المستخدم مستخدم بالفعل. يرجى اختيار اسم مستخدم آخر." });
    }
    console.error("[AUTH] Public tenant signup failed:", error instanceof Error ? error.message : "UNKNOWN_ERROR");
    return res.status(503).json({ success: false, error: "SIGNUP_UNAVAILABLE", message: "تعذر إنشاء الحساب حالياً. يرجى المحاولة لاحقاً." });
  }
});

/**
 * POST /api/auth/login
 * Standard user authenticate credentials with audit tracking
 */
authRouter.post("/login", validateRequestBody(LoginSchema), loginAttemptGuard, async (req: Request, res: Response) => {
  try {
    const { username, password, tenantId: requestedTenantId, branchId: requestedBranchId } = req.body;
    const user = await prisma.user.findUnique({ where: { username } });
    if (!user) {
      await recordFailedLoginAttempt(String(username), req.ip || req.socket.remoteAddress || "unknown");
      return res.status(401).json({ error: "INVALID_CREDENTIALS", message: "اسم المستخدم أو كلمة المرور غير صحيحة." });
    }
    if (!user.passwordHash) {
      await recordFailedLoginAttempt(String(username), req.ip || req.socket.remoteAddress || "unknown", user.id);
      return res.status(401).json({ error: "INVALID_CREDENTIALS", message: "اسم المستخدم أو كلمة المرور غير صحيحة." });
    }
    const isPasswordValid = await verifyPasswordHash(String(password || ""), String(user.passwordHash));
    if (!isPasswordValid) {
      await recordFailedLoginAttempt(String(username), req.ip || req.socket.remoteAddress || "unknown", user.id);
      return res.status(401).json({ error: "INVALID_CREDENTIALS", message: "اسم المستخدم أو كلمة المرور غير صحيحة." });
    }
    await releaseLoginAttempt(req);
    if (!user.isActive) {
      return res.status(403).json({ error: "ACCOUNT_DISABLED", message: "Account is disabled." });
    }
    const activeTenantMemberships = await prisma.tenantUser.findMany({
      where: { userId: user.id, isActive: true, tenant: { isActive: true } },
      select: { tenantId: true, role: true }
    });
    if (activeTenantMemberships.length === 0) {
      await prisma.auditLog.create({
        data: {
          userId: user.id, action: "CREATE", entity: "LOGIN_REJECTED_NO_TENANT", entityId: user.id,
          after: JSON.stringify({ eventType: "LOGIN_REJECTED_NO_TENANT", userId: user.id, ip: req.ip }),
          ipAddress: req.ip
        }
      });
      return res.status(403).json({ error: "TENANT_UNASSIGNED", message: "This user is not assigned to an active tenant." });
    }
    const requestedTenant = typeof requestedTenantId === "string" ? requestedTenantId.trim() : "";
    let selectedTenantMembership;
    if (requestedTenant) {
      selectedTenantMembership = activeTenantMemberships.find((m) => m.tenantId === requestedTenant);
      if (!selectedTenantMembership) {
        return res.status(403).json({ error: "TENANT_ACCESS_DENIED", message: "The selected tenant is not assigned to this user." });
      }
    } else if (activeTenantMemberships.length === 1) {
      selectedTenantMembership = activeTenantMemberships[0];
    } else {
      return res.status(409).json({ error: "TENANT_SELECTION_REQUIRED", message: "Select an active tenant before signing in." });
    }
    const tenantId = selectedTenantMembership.tenantId;
    const tenantMembershipRole = selectedTenantMembership.role?.trim() || null;
    const authenticatedRole = resolveAuthenticatedRole(user.role, tenantMembershipRole, activeTenantMemberships.length);
    if (!authenticatedRole) {
      return res.status(403).json({ error: "TENANT_ROLE_REQUIRED", message: "The selected tenant membership does not have a valid operational role." });
    }
    const branchMemberships = await prisma.branchUser.findMany({
      where: { userId: user.id, tenantId },
      select: { branchId: true, isDefault: true }
    });
    const activeBranches = branchMemberships.length > 0
      ? await prisma.branch.findMany({
          where: { tenantId, isActive: true, id: { in: branchMemberships.map((m) => m.branchId) } },
          select: { id: true }
        })
      : [];
    const activeBranchIds = new Set(activeBranches.map((b) => b.id));
    const activeBranchMemberships = branchMemberships.filter((m) => activeBranchIds.has(m.branchId));
    const requestedBranch = typeof requestedBranchId === "string" ? requestedBranchId.trim() : "";
    let branchId: string | null = null;
    if (requestedBranch) {
      const requestedMembership = branchMemberships.find((m) => m.branchId === requestedBranch);
      if (!requestedMembership) {
        return res.status(403).json({ error: "BRANCH_MEMBERSHIP_REQUIRED", message: "The selected branch is not assigned to this user in the selected tenant." });
      }
      if (!activeBranchIds.has(requestedBranch)) {
        return res.status(403).json({ error: "BRANCH_INACTIVE", message: "The selected branch is not active in the selected tenant." });
      }
      branchId = requestedBranch;
    } else {
      const defaultMemberships = activeBranchMemberships.filter((m) => m.isDefault);
      if (defaultMemberships.length === 1) {
        branchId = defaultMemberships[0].branchId;
      } else if (defaultMemberships.length > 1) {
        return res.status(409).json({ error: "BRANCH_SELECTION_REQUIRED", message: "More than one default branch is assigned. Select a branch." });
      } else if (activeBranchMemberships.length === 1) {
        branchId = activeBranchMemberships[0].branchId;
      } else if (activeBranchMemberships.length > 1) {
        return res.status(409).json({ error: "BRANCH_SELECTION_REQUIRED", message: "Select a branch before signing in." });
      } else {
        return res.status(403).json({ error: "BRANCH_MEMBERSHIP_REQUIRED", message: "No active branch membership is assigned to this user." });
      }
    }
    let subscriptionPlan: string | null;
    try {
      subscriptionPlan = await fetchActiveSubscriptionPlan(() =>
        prisma.tenantSubscription.findFirst({
          where: { tenantId, isActive: true },
          include: { plan: true },
          orderBy: { endDate: "desc" }
        })
      );
    } catch (error) {
      console.error("[AUTH] Active subscription lookup failed; login token issuance aborted.",
        error instanceof Error ? error.name : "UnknownError");
      return res.status(503).json({
        error: "SUBSCRIPTION_CONTEXT_UNAVAILABLE",
        message: "تعذر التحقق من خطة الاشتراك. يرجى المحاولة لاحقاً."
      });
    }
    const accessToken = jwt.sign(
      { userId: user.id, username: user.username, role: authenticatedRole, tenantId, branchId, subscriptionPlan, jti: crypto.randomUUID() },
      getJwtSecret(), { expiresIn: "4h" }
    );
    const refreshToken = jwt.sign(
      { userId: user.id, tenantId, branchId, jti: crypto.randomUUID() },
      getJwtRefreshSecret(), { expiresIn: "7d" }
    );
    const refreshTokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");
    const refreshExpiresAt = new Date();
    refreshExpiresAt.setDate(refreshExpiresAt.getDate() + 7);
    const accessExpiresAt = getAccessTokenExpiresAt(accessToken);
    await prisma.$transaction(async (tx) => {
      await tx.session.create({
        data: {
          userId: user.id,
          token: accessToken,
          ipAddress: req.ip || null,
          userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
          expiresAt: accessExpiresAt
        }
      });
      await tx.refreshToken.create({
        data: { userId: user.id, token: refreshTokenHash, expiresAt: refreshExpiresAt }
      });
    });
    const now = new Date();
    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: now } });
    await prisma.auditLog.create({
      data: {
        userId: user.id, action: "USER_LOGIN", entity: "User", entityId: user.id, before: null,
        after: JSON.stringify({ username: user.username, tenantId, branchId, subscriptionPlan, lastLoginAt: now }),
        ipAddress: req.ip
      }
    });
    const permissionCodesSet = await AuthorizationService.getUserEffectivePermissions(tenantId, user.id, tenantMembershipRole, branchId);
    const allPerms = PermissionService.getAllPermissions();
    const permissionCodes = Array.from(permissionCodesSet).filter(
      (code) => typeof code === "string" && code !== "*" && allPerms.some((p) => p.key === code)
    );
    const permissions = allPerms.filter((p) => permissionCodes.includes(p.key));
    return res.json({
      accessToken, refreshToken, tenantId, branchId, subscriptionPlan,
      user: { id: user.id, username: user.username, role: authenticatedRole, tenantId, branchId, subscriptionPlan, permissions: permissionCodes, isActive: user.isActive, lastLoginAt: now },
      permissions
    });
  } catch (err: any) {
    if (err instanceof LoginAttemptAuditError || err instanceof LoginAttemptStoreError) {
      return res.status(503).json({ error: "AUTH_TEMPORARILY_UNAVAILABLE", message: "تعذر تسجيل محاولة الدخول بأمان. يرجى المحاولة لاحقاً." });
    }
    return res.status(500).json({ error: "INTERNAL_ERROR", message: process.env.NODE_ENV === "production" ? "Internal server error." : err.message });
  }
});

authRouter.post("/refresh", refreshTokenLimiter, validateRequestBody(RefreshTokenSchema), async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken || typeof refreshToken !== "string") {
      return res.status(400).json({
        error: "REFRESH_TOKEN_REQUIRED",
        message: "Refresh token is required."
      });
    }

    let decoded: any;
    try {
      decoded = jwt.verify(refreshToken, getJwtRefreshSecret(), { algorithms: ["HS256"] });
    } catch {
      return res.status(401).json({
        error: "INVALID_REFRESH_TOKEN",
        message: "Invalid or expired refresh token."
      });
    }

    if (!decoded || typeof decoded.userId !== "string" || !decoded.userId) {
      return res.status(401).json({
        error: "INVALID_REFRESH_TOKEN",
        message: "Refresh token payload is invalid."
      });
    }

    const refreshTokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");

    const record = await prisma.refreshToken.findUnique({
      where: { token: refreshTokenHash }
    });

    if (
      !record ||
      record.userId !== decoded.userId ||
      record.revoked ||
      record.expiresAt <= new Date()
    ) {
      return res.status(401).json({
        error: "INVALID_REFRESH_TOKEN",
        message: "Refresh token is invalid, revoked, expired, or does not match its user."
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId }
    });

    if (!user) {
      return res.status(401).json({
        error: "USER_NOT_FOUND",
        message: "User not found."
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        error: "ACCOUNT_SUSPENDED",
        message: "Account is suspended."
      });
    }

    const activeTenantMemberships = await prisma.tenantUser.findMany({
      where: {
        userId: user.id,
        isActive: true,
        tenant: { isActive: true }
      },
      select: {
        tenantId: true,
        role: true
      }
    });

    if (activeTenantMemberships.length === 0) {
      return res.status(403).json({
        error: "TRUSTED_TENANT_CONTEXT_REQUIRED",
        message: "No active tenant membership is available for this authenticated user."
      });
    }

    const tokenTenantId = typeof decoded.tenantId === "string"
      ? decoded.tenantId.trim()
      : "";

    let selectedTenantMembership;

    if (tokenTenantId) {
      selectedTenantMembership = activeTenantMemberships.find(
        (membership) => membership.tenantId === tokenTenantId
      );

      if (!selectedTenantMembership) {
        return res.status(403).json({
          error: "TENANT_MEMBERSHIP_REQUIRED",
          message: "The refresh token tenant is no longer assigned to this user."
        });
      }
    } else if (activeTenantMemberships.length === 1) {
      // Legacy token without tenant context: allow only one active membership.
      selectedTenantMembership = activeTenantMemberships[0];
    } else {
      return res.status(409).json({
        error: "TENANT_SELECTION_REQUIRED",
        message: "The refresh token has no unambiguous tenant context."
      });
    }

    const tenantId = selectedTenantMembership.tenantId;
    const tenantMembershipRole = selectedTenantMembership.role?.trim() || null;

    const authenticatedRole = resolveAuthenticatedRole(
      user.role,
      tenantMembershipRole,
      activeTenantMemberships.length
    );

    if (!authenticatedRole) {
      return res.status(403).json({
        error: "TENANT_ROLE_REQUIRED",
        message: "The authenticated tenant membership does not have a valid operational role."
      });
    }

    const requestedBranchHeader = typeof req.headers["x-branch-id"] === "string"
      ? req.headers["x-branch-id"].trim()
      : "";

    const tokenBranchId = typeof decoded.branchId === "string"
      ? decoded.branchId.trim()
      : "";

    const requestedBranchId = requestedBranchHeader || tokenBranchId;

    const branchMemberships = await prisma.branchUser.findMany({
      where: { userId: user.id, tenantId },
      select: {
        branchId: true,
        isDefault: true
      }
    });

    const activeBranches = branchMemberships.length > 0
      ? await prisma.branch.findMany({
          where: {
            tenantId,
            isActive: true,
            id: { in: branchMemberships.map((membership) => membership.branchId) }
          },
          select: { id: true }
        })
      : [];

    const activeBranchIds = new Set(activeBranches.map((branch) => branch.id));

    const activeBranchMemberships = branchMemberships.filter(
      (membership) => activeBranchIds.has(membership.branchId)
    );

    let branchId: string | null = null;

    if (requestedBranchId) {
      const requestedMembership = branchMemberships.find(
        (membership) => membership.branchId === requestedBranchId
      );

      if (!requestedMembership) {
        return res.status(403).json({
          error: "BRANCH_MEMBERSHIP_REQUIRED",
          message: "The selected branch is not assigned to this user in the authenticated tenant."
        });
      }

      if (!activeBranchIds.has(requestedBranchId)) {
        return res.status(403).json({
          error: "BRANCH_INACTIVE",
          message: "The selected branch is not active in the authenticated tenant."
        });
      }

      branchId = requestedBranchId;
    } else {
      const defaultMemberships = activeBranchMemberships.filter(
        (membership) => membership.isDefault
      );

      if (defaultMemberships.length === 1) {
        branchId = defaultMemberships[0].branchId;
      } else if (defaultMemberships.length > 1) {
        return res.status(409).json({
          error: "BRANCH_SELECTION_REQUIRED",
          message: "More than one default branch is assigned. Select a branch."
        });
      } else if (activeBranchMemberships.length === 1) {
        branchId = activeBranchMemberships[0].branchId;
      } else if (activeBranchMemberships.length > 1) {
        return res.status(409).json({
          error: "BRANCH_SELECTION_REQUIRED",
          message: "Select a branch before refreshing the session."
        });
      } else {
        return res.status(403).json({
          error: "TRUSTED_BRANCH_CONTEXT_REQUIRED",
          message: "No active branch membership is available for this authenticated user."
        });
      }
    }

    const accessToken = jwt.sign(
      {
        userId: user.id,
        username: user.username,
        role: authenticatedRole,
        tenantId,
        branchId,
        jti: crypto.randomUUID()
      },
      getJwtSecret(),
      { expiresIn: "4h" }
    );

    const newRefreshToken = jwt.sign(
      {
        userId: user.id,
        tenantId,
        branchId,
        jti: crypto.randomUUID()
      },
      getJwtRefreshSecret(),
      { expiresIn: "7d" }
    );

    const newRefreshTokenHash = crypto.createHash("sha256").update(newRefreshToken).digest("hex");
    const refreshExpiresAt = new Date();
    refreshExpiresAt.setDate(refreshExpiresAt.getDate() + 7);
    const accessExpiresAt = getAccessTokenExpiresAt(accessToken);

    // Consume the old token and create its replacement atomically.
    const rotationSucceeded = await prisma.$transaction(async (tx) => {
      const consumed = await tx.refreshToken.deleteMany({
        where: {
          id: record.id,
          userId: user.id,
          token: refreshTokenHash,
          revoked: false,
          expiresAt: { gt: new Date() }
        }
      });

      if (consumed.count !== 1) {
        return false;
      }

      await tx.refreshToken.create({
        data: {
          userId: user.id,
          token: newRefreshTokenHash,
          expiresAt: refreshExpiresAt
        }
      });
      await tx.session.create({
        data: {
          userId: user.id,
          token: accessToken,
          ipAddress: req.ip || null,
          userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
          expiresAt: accessExpiresAt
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
    return res.status(500).json({
      error: "INTERNAL_ERROR",
      message: process.env.NODE_ENV === "production" ? "Internal server error." : err.message
    });
  }
});
authRouter.post("/logout", async (req: Request, res: Response) => {
  try {
    const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    const refreshToken = typeof req.body?.refreshToken === "string" ? req.body.refreshToken : "";
    if (accessToken || refreshToken) {
      await prisma.$transaction(async (tx) => {
        if (accessToken) {
          await tx.session.deleteMany({ where: { token: accessToken } });
        }
        if (refreshToken) {
          const refreshTokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");
          await tx.refreshToken.deleteMany({ where: { token: refreshTokenHash } });
        }
      });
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

        await tx.session.deleteMany({ where: { userId: targetUserId } });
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


