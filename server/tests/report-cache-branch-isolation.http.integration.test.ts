import { afterEach, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { definePostgresHttpSuite } from "./helpers/postgres-http.integration.helpers.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { ReportBuilderService } from "../services/reporting/report-builder.service.js";
import { FinancialReportEngine } from "../services/reporting/financial-report.engine.js";
import { reportCacheService } from "../services/reporting/report-cache.service.js";
import { ReportAuditService } from "../services/reporting/report-audit.service.js";
import { reportingRouter } from "../routes/reporting.routes.js";

afterEach(() => vi.restoreAllMocks());

definePostgresHttpSuite("Wave A supplemental — reporting HTTP branch cache isolation", (getContext) => {
  it("uses the middleware-resolved branch consistently through HTTP, builder, engine, and real cache", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    let branchBId: string | undefined;
    let assetId: string | undefined;
    let liabilityId: string | undefined;
    const entryIds: string[] = [];
    let server: Server | undefined;

    const builderScopes: Array<string | null> = [];
    const engineScopes: Array<string | null | undefined> = [];
    const cacheScopes: Array<string | null> = [];

    try {
      const branchB = await prisma.branch.create({
        data: {
          tenantId: ctx.tenantAId,
          code: `WA-HTTP-B-${ctx.suffix}`,
          name: "Wave A HTTP Branch B",
          isActive: true,
        },
      });
      branchBId = branchB.id;
      await prisma.branchUser.create({
        data: {
          tenantId: ctx.tenantAId,
          branchId: branchB.id,
          userId: ctx.userAId,
          isDefault: false,
        },
      });

      const asset = await prisma.account.create({
        data: { tenantId: ctx.tenantAId, code: `WA-HTTP-A-${ctx.suffix}`, name: "Wave A HTTP Asset", type: "ASSET" },
      });
      assetId = asset.id;
      const liability = await prisma.account.create({
        data: { tenantId: ctx.tenantAId, code: `WA-HTTP-L-${ctx.suffix}`, name: "Wave A HTTP Liability", type: "LIABILITY" },
      });
      liabilityId = liability.id;

      for (const fixture of [
        { branchId: ctx.branchAId, amount: 10, suffix: "A" },
        { branchId: branchB.id, amount: 20, suffix: "B" },
      ]) {
        const entry = await prisma.journalEntry.create({
          data: {
            tenantId: ctx.tenantAId,
            branchId: fixture.branchId,
            date: new Date("2026-11-10T12:00:00.000Z"),
            status: "POSTED",
            sourceType: "MANUAL",
            referenceId: `WA-HTTP-${fixture.suffix}-${ctx.suffix}`,
            description: "Wave A supplemental HTTP cache isolation fixture",
            debitTotal: fixture.amount,
            creditTotal: fixture.amount,
            lines: {
              create: [
                { accountId: asset.id, debit: fixture.amount, credit: 0 },
                { accountId: liability.id, debit: 0, credit: fixture.amount },
              ],
            },
          },
        });
        entryIds.push(entry.id);
      }

      // Isolate only RBAC's report permission decision. Authentication,
      // tenantContextMiddleware, reportingRouter, PostgreSQL, Engine and Cache remain real.
      vi.spyOn(AuthorizationService, "canAny").mockResolvedValue(true);

      const originalBuild = ReportBuilderService.buildReport.bind(ReportBuilderService);
      vi.spyOn(ReportBuilderService, "buildReport").mockImplementation(async (request) => {
        builderScopes.push(request.branchId);
        return originalBuild(request);
      });

      const originalEngine = FinancialReportEngine.generateTrialBalance.bind(FinancialReportEngine);
      vi.spyOn(FinancialReportEngine, "generateTrialBalance").mockImplementation(async (filters, userId) => {
        engineScopes.push(filters.branchId);
        return originalEngine(filters, userId);
      });

      const originalGenerateKey = reportCacheService.generateKey.bind(reportCacheService);
      vi.spyOn(reportCacheService, "generateKey").mockImplementation(((...args: any[]) => {
        cacheScopes.push(args.length === 5 ? args[3] as string | null : null);
        return (originalGenerateKey as any)(...args);
      }) as typeof reportCacheService.generateKey);

      reportCacheService.clearAll();
      ReportAuditService.clearLogsForTenant(ctx.tenantAId);

      // Mount the actual router. It installs authenticateToken,
      // tenantContextMiddleware and subscriptionGuard itself.
      const app = express();
      app.use(express.json({ limit: "1mb" }));
      app.use("/api/reports", reportingRouter);
      server = app.listen(0);
      await new Promise<void>((resolve, reject) => {
        server?.once("listening", resolve);
        server?.once("error", reject);
      });
      const address = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const reportUrl = (branchId: string) =>
        `${baseUrl}/api/reports/trial-balance?startDate=2026-11-10&endDate=2026-11-11`;

      const getReport = async (branchId: string) => {
        const response = await fetch(reportUrl(branchId), {
          headers: {
            authorization: `Bearer ${ctx.tokenA}`,
            "x-branch-id": branchId,
          },
        });
        return { status: response.status, body: await response.json() as any };
      };

      // HTTP A -> B -> A: real PostgreSQL rows and the real in-memory cache.
      const responseA = await getReport(ctx.branchAId);
      expect(responseA.status).toBe(200);
      expect(responseA.body.success).toBe(true);
      expect(responseA.body.data.accounts.find((row: any) => row.id === asset.id)?.periodDebit).toBe(10);
      expect(responseA.body.data.header.branchId).toBe(ctx.branchAId);

      const responseB = await getReport(branchB.id);
      expect(responseB.status).toBe(200);
      expect(responseB.body.success).toBe(true);
      expect(responseB.body.data.accounts.find((row: any) => row.id === asset.id)?.periodDebit).toBe(20);
      expect(responseB.body.data.header.branchId).toBe(branchB.id);

      const responseAAgain = await getReport(ctx.branchAId);
      expect(responseAAgain.status).toBe(200);
      expect(responseAAgain.body.data.accounts.find((row: any) => row.id === asset.id)?.periodDebit).toBe(10);
      expect(responseAAgain.body.data.header.branchId).toBe(ctx.branchAId);
      expect(responseAAgain.body.data.header.fromCache).toBe(true);

      // Middleware rejects conflicting query/header/body scopes before the handler.
      const conflictRequest = async (path: string, headers: Record<string, string>, body?: unknown) => {
        const response = await fetch(`${baseUrl}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${ctx.tokenA}`,
            "content-type": "application/json",
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: await response.json() as any };
      };

      const queryConflict = await conflictRequest(
        `/api/reports/trial-balance?branchId=${encodeURIComponent(branchB.id)}`,
        { "x-branch-id": ctx.branchAId },
      );
      expect(queryConflict.status).toBe(403);
      expect(queryConflict.body.error).toBe("BRANCH_CONTEXT_CONFLICT");

      const headerConflict = await conflictRequest(
        "/api/reports/trial-balance",
        { "x-branch-id": ctx.branchAId, "branch-id": branchB.id },
      );
      expect(headerConflict.status).toBe(403);
      expect(headerConflict.body.error).toBe("BRANCH_CONTEXT_CONFLICT");

      const bodyConflict = await conflictRequest(
        "/api/reports/export",
        { "x-branch-id": ctx.branchAId },
        { reportType: "trial-balance", format: "CSV", branchId: branchB.id },
      );
      expect(bodyConflict.status).toBe(403);
      expect(bodyConflict.body.error).toBe("BRANCH_CONTEXT_CONFLICT");

      // Nested filters are checked by reportingRouter after middleware resolves A.
      const filtersConflict = await conflictRequest(
        "/api/reports/export",
        { "x-branch-id": ctx.branchAId },
        { reportType: "trial-balance", format: "CSV", filters: { branchId: branchB.id } },
      );
      expect(filtersConflict.status).toBe(400);
      expect(filtersConflict.body.error).toBe("BRANCH_CONTEXT_CONFLICT");

      // Same scope is observed at all real call boundaries; Engine is skipped
      // for the third request because A is served from the actual cache.
      expect(builderScopes).toEqual([ctx.branchAId, branchB.id, ctx.branchAId]);
      expect(engineScopes).toEqual([ctx.branchAId, branchB.id]);
      expect(cacheScopes).toEqual([ctx.branchAId, branchB.id, ctx.branchAId]);

      // Audit assertion intentionally remains an in-memory assertion only.
      // ReportAuditService also attempts PostgreSQL persistence, but swallows
      // persistence errors; this test does not claim durable AuditLog evidence.
      const audit = ReportAuditService.getAuditLogs(ctx.tenantAId, {
        userId: ctx.userAId,
        reportType: "trial-balance",
      }).find((entry) => entry.action === "REPORT_GENERATED" && entry.branchId === ctx.branchAId);
      expect(audit?.branchId).toBe(ctx.branchAId);
      expect(audit?.filters.branchId).toBe(ctx.branchAId);
    } finally {
      reportCacheService.clearAll();
      ReportAuditService.clearLogsForTenant(ctx.tenantAId);
      if (server) {
        await new Promise<void>((resolve, reject) => {
          server?.close((error) => error ? reject(error) : resolve());
          server?.closeIdleConnections?.();
          server?.closeAllConnections?.();
        });
      }
      if (entryIds.length) {
        await prisma.journalEntry.deleteMany({
          where: { id: { in: entryIds }, tenantId: ctx.tenantAId },
        });
      }
      if (assetId || liabilityId) {
        await prisma.account.deleteMany({
          where: { id: { in: [assetId, liabilityId].filter(Boolean) as string[] }, tenantId: ctx.tenantAId },
        });
      }
      if (branchBId) {
        await prisma.branchUser.deleteMany({
          where: { tenantId: ctx.tenantAId, branchId: branchBId, userId: ctx.userAId },
        });
        await prisma.branch.deleteMany({ where: { id: branchBId, tenantId: ctx.tenantAId } });
      }
    }
  });
});
