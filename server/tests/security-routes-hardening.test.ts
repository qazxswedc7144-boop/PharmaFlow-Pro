import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  actor: {
    userId: "auditor-1", username: "auditor", role: "AUDITOR",
    tenantId: "tenant-1", branchId: "branch-a",
    permissions: ["settings.security.view"], allowedBranches: ["branch-a"]
  }
}));

const mocks = vi.hoisted(() => ({
  can: vi.fn(), branchFindFirst: vi.fn(), deviceFindUnique: vi.fn(),
  deviceCount: vi.fn(), deviceUpsert: vi.fn(), subscriptionFindFirst: vi.fn(),
  encrypt: vi.fn(), decrypt: vi.fn(), encryptBackup: vi.fn(), decryptBackup: vi.fn()
}));

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = { ...state.actor };
    next();
  }
}));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { can: mocks.can }
}));
vi.mock("../database/prisma.js", () => ({
  prisma: {
    branch: { findFirst: mocks.branchFindFirst },
    deviceRegistration: {
      findUnique: mocks.deviceFindUnique, count: mocks.deviceCount, upsert: mocks.deviceUpsert
    },
    tenantSubscription: { findFirst: mocks.subscriptionFindFirst },
    $transaction: async (callback: (tx: any) => Promise<any>) => callback({
      deviceRegistration: { count: mocks.deviceCount, upsert: mocks.deviceUpsert },
      tenantSubscription: { findFirst: mocks.subscriptionFindFirst }
    }),
    crashLog: { create: vi.fn() }, auditLog: { create: vi.fn() }
  }
}));
vi.mock("../security/encryption.service.js", () => ({
  EncryptionService: {
    encrypt: mocks.encrypt, decrypt: mocks.decrypt,
    encryptBackup: mocks.encryptBackup, decryptBackup: mocks.decryptBackup
  }
}));

import securityRouter from "../routes/security.routes.js";

const app = express();
app.use(express.json());
app.use(securityRouter);
let server: ReturnType<typeof app.listen>;
let baseUrl = "";

async function post(path: string, body: Record<string, unknown>) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
}

function setActor(overrides: Partial<typeof state.actor> = {}) {
  Object.assign(state.actor, {
    userId: "auditor-1", username: "auditor", role: "AUDITOR",
    tenantId: "tenant-1", branchId: "branch-a",
    permissions: ["settings.security.view"], allowedBranches: ["branch-a"]
  }, overrides);
}

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});
beforeEach(() => {
  setActor();
  vi.clearAllMocks();
  process.env.ENCRYPTION_KEY = "route-hardening-test-secret";
  mocks.can.mockImplementation(async (actor: any, permission: string, scope?: { branchId?: string | null }) => {
    if (permission.startsWith("platform.")) {
      return ["PLATFORM_OWNER", "SUPER_ADMIN"].includes(String(actor.role).toUpperCase()) &&
        state.actor.permissions.includes(permission);
    }
    if (!state.actor.permissions.includes(permission)) return false;
    if (scope?.branchId && !state.actor.allowedBranches.includes(scope.branchId)) return false;
    return true;
  });
  mocks.encrypt.mockReturnValue({ iv: "iv", encryptedData: "cipher", authTag: "tag" });
  mocks.decrypt.mockReturnValue("plain-text");
  mocks.encryptBackup.mockReturnValue({ salt: "salt", iv: "iv", encrypted_data: "cipher" });
  mocks.decryptBackup.mockReturnValue("backup-content");
  mocks.branchFindFirst.mockResolvedValue({ id: "branch-a", tenantId: "tenant-1" });
  mocks.deviceFindUnique.mockResolvedValue(null);
  mocks.deviceCount.mockResolvedValue(0);
  mocks.deviceUpsert.mockResolvedValue({ deviceId: "device-1" });
  mocks.subscriptionFindFirst.mockResolvedValue(null);
});

describe("security routes permission hardening", () => {
  it("denies a security.view-only auditor on all encryption, backup, device-write and license-write routes", async () => {
    const requests: Array<[string, Record<string, unknown>]> = [
      ["/encrypt", { text: "payload" }],
      ["/decrypt", { iv: "iv", encryptedData: "cipher", authTag: "tag" }],
      ["/encrypt-backup", { text: "payload", password: "secret" }],
      ["/decrypt-backup", { salt: "salt", iv: "iv", encrypted_data: "cipher", password: "secret" }],
      ["/device/register", { deviceId: "device-1", branchId: "branch-a", deviceName: "Phone" }],
      ["/license/generate", { deviceFingerprint: "fingerprint", expiryDate: "2030-01-01" }]
    ];
    for (const [path, body] of requests) {
      const response = await post(path, body);
      expect(response.status, path).toBe(403);
    }
  });

  it("denies registration into branch B when the actor is authorized only for branch A", async () => {
    setActor({
      userId: "branch-a-user", role: "BRANCH_MANAGER",
      permissions: ["settings.system.manage"], allowedBranches: ["branch-a"]
    });
    const response = await post("/device/register", {
      deviceId: "device-1", branchId: "branch-b", deviceName: "Branch B device"
    });
    expect(response.status).toBe(403);
    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "branch-a-user", tenantId: "tenant-1", branchId: "branch-b" }),
      "settings.system.manage", { tenantId: "tenant-1", branchId: "branch-b" }
    );
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it("returns 400 when device registration fields are missing or blank", async () => {
    const response = await post("/device/register", {
      deviceId: "device-1", branchId: " ", deviceName: ""
    });
    expect(response.status).toBe(400);
    expect(mocks.can).not.toHaveBeenCalled();
  });

  it.each(["OWNER", "TENANT_ADMIN"])("denies tenant role %s from generating platform licenses", async (role) => {
    setActor({ role, permissions: ["settings.security.view", "platform.licenses.create"] });
    const response = await post("/license/generate", {
      deviceFingerprint: "fingerprint", expiryDate: "2030-01-01"
    });
    expect(response.status).toBe(403);
  });

  it.each(["PLATFORM_OWNER", "SUPER_ADMIN"])("allows authorized platform role %s to generate a license", async (role) => {
    setActor({ role, permissions: ["platform.licenses.create"] });
    const response = await post("/license/generate", {
      deviceFingerprint: "fingerprint", expiryDate: "2030-01-01"
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "success" });
  });

  it("allows tenant backup managers to encrypt and decrypt backups within their own tenant", async () => {
    setActor({
      userId: "backup-manager", role: "TENANT_ADMIN",
      permissions: ["settings.backup.manage"]
    });
    const encryptResponse = await post("/encrypt-backup", {
      text: "backup-content", password: "backup-secret"
    });
    const decryptResponse = await post("/decrypt-backup", {
      salt: "salt", iv: "iv", encrypted_data: "cipher", password: "backup-secret"
    });
    expect(encryptResponse.status).toBe(200);
    expect(decryptResponse.status).toBe(200);
    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "backup-manager", tenantId: "tenant-1" }),
      "settings.backup.manage", { tenantId: "tenant-1" }
    );
  });
});
