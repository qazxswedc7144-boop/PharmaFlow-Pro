import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { getJwtSecret } from "../security/jwtSecrets.js";

const mocks = vi.hoisted(() => ({
  tenantFindUnique: vi.fn(),
  sessionFindUnique: vi.fn(),
  userFindUnique: vi.fn(),
  tenantUserFindUnique: vi.fn(),
  isPlatformOwner: vi.fn(),
  registerTenantWorkflow: vi.fn(),
  bcryptHash: vi.fn(),
  checkSubscriptionLimit: vi.fn(),
  platformOwnerVerified: false,
}));

vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: vi.fn(() => true),
    tenant: { findUnique: mocks.tenantFindUnique },
    session: { findUnique: mocks.sessionFindUnique },
    user: { findUnique: mocks.userFindUnique },
    tenantUser: { findUnique: mocks.tenantUserFindUnique },
  },
}));

vi.mock("../modules/saas/saas.service.js", () => ({
  SaasService: {
    isPlatformOwner: mocks.isPlatformOwner,
    registerTenantWorkflow: mocks.registerTenantWorkflow,
    checkSubscriptionLimit: mocks.checkSubscriptionLimit,
  },
}));

vi.mock("bcryptjs", () => ({
  default: { hash: mocks.bcryptHash },
}));

// Keep unrelated route modules inert: the test exercises the real app-level
// authentication, tenant-context, subscription-guard, and SaaS route pipeline.
vi.mock("../routes/security.routes.js", () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../routes/auth.routes.js", () => ({
  authRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../routes/invoice.routes.js", () => ({
  invoiceRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../routes/accounting.routes.js", () => ({
  accountingRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../routes/inventory.routes.js", () => ({
  inventoryRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../modules/locking/locking.router.js", () => ({
  lockingRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../modules/consolidation/consolidation.router.js", () => ({
  consolidationRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../modules/replication/replication.router.js", () => ({
  replicationRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../routes/ai.routes.js", () => ({
  aiRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../modules/platform/platform.router.js", () => ({
  platformRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../routes/organization.routes.js", () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../routes/rbac.routes.js", () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../routes/reporting.routes.js", () => ({
  reportingRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../routes/admin.routes.js", () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../modules/idempotency/idempotency.middleware.js", () => ({
  idempotencyMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
  shouldApplyIdempotency: () => false,
}));
vi.mock("../../apps/api/src/plugins/request-context.js", () => ({
  requestContextPlugin: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../apps/api/src/modules/auth/auth.routes.js", () => ({
  authV1Router: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../apps/api/src/modules/sync/sync.routes.js", () => ({
  syncV1Router: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

describe("SaaS tenant registration authorization through buildApp()", () => {
  let server: ReturnType<ReturnType<typeof buildApp>["listen"]> | undefined;
  let baseUrl = "";

  const registrationBody = {
    username: "new-owner",
    password: "secret-password",
    tenantName: "مؤسسة اختبار",
    planCode: "ENTERPRISE",
  };

  function createToken(role: string): string {
    const userId = role === "PLATFORM_OWNER" ? "platform-owner-user" : `user-${role.toLowerCase()}`;
    const token = jwt.sign(
      {
        userId,
        username: "pipeline-test-user",
        role,
        tenantId: "tenant-pipeline-test",
        branchId: "branch-pipeline-test",
      },
      getJwtSecret(),
      { algorithm: "HS256", expiresIn: "5m" },
    );
    mocks.sessionFindUnique.mockResolvedValue({ userId, expiresAt: new Date(Date.now() + 5 * 60 * 1000) });
    mocks.userFindUnique.mockResolvedValue({ id: userId, isActive: true });
    mocks.tenantUserFindUnique.mockResolvedValue({
      userId,
      tenantId: "tenant-pipeline-test",
      isActive: true,
      tenant: { isActive: true },
    });
    return token;
  }

  async function postRegistration(token?: string): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    return fetch(`${baseUrl}/api/saas/register-tenant`, {
      method: "POST",
      headers,
      body: JSON.stringify(registrationBody),
    });
  }

  beforeEach(async () => {
    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = "pharmaflow-test-access-secret-32-bytes-minimum";
    vi.clearAllMocks();
    mocks.platformOwnerVerified = false;
    mocks.tenantFindUnique.mockResolvedValue({
      id: "tenant-pipeline-test",
      name: "Tenant Pipeline Test",
      isActive: true,
      subscriptions: [],
    });
    mocks.isPlatformOwner.mockImplementation(async () => mocks.platformOwnerVerified);
    mocks.registerTenantWorkflow.mockResolvedValue({
      tenant: { id: "tenant-new", name: "مؤسسة اختبار" },
      user: { id: "user-new", username: "new-owner", role: "TENANT_ADMIN" },
      branch: { id: "branch-new", code: "BRH-NEW" },
      plan: { name: "الخطة التجريبية" },
      licenseKey: "LICENSE-NEW",
    });
    mocks.bcryptHash.mockResolvedValue("password-hash");
    mocks.checkSubscriptionLimit.mockResolvedValue({ allowed: true, current: 0, limit: -1 });
    const app = buildApp();
    server = app.listen(0);
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const address = server!.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server!.close((error) => (error ? reject(error) : resolve())),
      );
      server = undefined;
    }
  });

  it("rejects requests without a JWT with 401 and never starts tenant creation", async () => {
    const response = await postRegistration();
    expect(response.status).toBe(401);
    expect(mocks.registerTenantWorkflow).not.toHaveBeenCalled();
  });

  it.each(["CASHIER", "ADMIN", "OWNER"])(
    "rejects authenticated %s users with 403 and never starts tenant creation",
    async (role) => {
      const response = await postRegistration(createToken(role));
      expect(response.status).toBe(403);
      expect(mocks.registerTenantWorkflow).not.toHaveBeenCalled();
    },
  );

  it("rejects an unverified PLATFORM_OWNER with 403 and never starts tenant creation", async () => {
    mocks.platformOwnerVerified = false;
    const response = await postRegistration(createToken("PLATFORM_OWNER"));
    expect(response.status).toBe(403);
    expect(mocks.isPlatformOwner).toHaveBeenCalledWith("platform-owner-user");
    expect(mocks.registerTenantWorkflow).not.toHaveBeenCalled();
  });

  it("allows a database-verified PLATFORM_OWNER and forces TRIAL despite a paid plan in the body", async () => {
    mocks.platformOwnerVerified = true;
    const response = await postRegistration(createToken("PLATFORM_OWNER"));
    expect(response.status).toBe(201);
    expect(mocks.registerTenantWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ planCode: "TRIAL" }),
    );
  });
});
