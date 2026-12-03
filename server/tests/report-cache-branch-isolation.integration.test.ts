import { afterEach, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { definePostgresHttpSuite } from "./helpers/postgres-http.integration.helpers.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { ReportBuilderService, type BuildReportRequest } from "../services/reporting/report-builder.service.js";
import { reportCacheService } from "../services/reporting/report-cache.service.js";
import { ReportAuditService } from "../services/reporting/report-audit.service.js";
import { reportingRouter } from "../routes/reporting.routes.js";

afterEach(() => vi.restoreAllMocks());

definePostgresHttpSuite("Wave A — PostgreSQL report cache branch isolation", (getContext) => {
  it("A01-A08: isolates branch data, keeps same-branch cache hits, and aligns cache keys and audit scope", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const branchB = await prisma.branch.create({
      data: { tenantId: ctx.tenantAId, code: `WA-B-${ctx.suffix}`, name: "Wave A Branch B", isActive: true },
    });
    await prisma.branchUser.create({
      data: { tenantId: ctx.tenantAId, branchId: branchB.id, userId: ctx.userAId, isDefault: false },
    });
    const asset = await prisma.account.create({
      data: { tenantId: ctx.tenantAId, code: `WA-A-${ctx.suffix}`, name: "Wave A Asset", type: "ASSET" },
    });
    const contra = await prisma.account.create({
      data: { tenantId: ctx.tenantAId, code: `WA-L-${ctx.suffix}`, name: "Wave A Liability", type: "LIABILITY" },
    });
    const entryIds: string[] = [];
    const filters = { tenantId: ctx.tenantAId, startDate: "2026-11-10", endDate: "2026-11-11" };
    const requestFor = (branchId: string): BuildReportRequest => ({
      reportType: "trial-balance", tenantId: ctx.tenantAId, userId: ctx.userAId,
      userRole: "TENANT_ADMIN", branchId, filters,
    });

    try {
      for (const fixture of [
        { branchId: ctx.branchAId, amount: 10, suffix: "A" },
        { branchId: branchB.id, amount: 20, suffix: "B" },
      ]) {
        const entry = await prisma.journalEntry.create({
          data: {
            tenantId: ctx.tenantAId, branchId: fixture.branchId,
            date: new Date("2026-11-10T12:00:00.000Z"), status: "POSTED",
            sourceType: "MANUAL", referenceId: `WA-${fixture.suffix}-${ctx.suffix}`,
            description: "Wave A report cache isolation fixture",
            debitTotal: fixture.amount, creditTotal: fixture.amount,
            lines: { create: [
              { accountId: asset.id, debit: fixture.amount, credit: 0 },
              { accountId: contra.id, debit: 0, credit: fixture.amount },
            ] },
          },
        });
        entryIds.push(entry.id);
      }

      vi.spyOn(AuthorizationService, "canAny").mockResolvedValue(true);
      reportCacheService.clearAll();
      ReportAuditService.clearLogsForTenant(ctx.tenantAId);

      // A01: PostgreSQL Branch A activity is present in Branch A report.
      const reportA = await ReportBuilderService.buildReport(requestFor(ctx.branchAId));
      expect(reportA.accounts.find((row: any) => row.id === asset.id)?.periodDebit).toBe(10);
      expect(reportA.header.branchId).toBe(ctx.branchAId);

      // A02: Branch B report excludes Branch A activity.
      const reportB = await ReportBuilderService.buildReport(requestFor(branchB.id));
      expect(reportB.accounts.find((row: any) => row.id === asset.id)?.periodDebit).toBe(20);
      expect(reportB.header.branchId).toBe(branchB.id);

      // A03/A04: A -> B -> A returns A's own cached result and marks the hit.
      const reportAAgain = await ReportBuilderService.buildReport(requestFor(ctx.branchAId));
      expect(reportAAgain.accounts.find((row: any) => row.id === asset.id)?.periodDebit).toBe(10);
      expect(reportAAgain.header.branchId).toBe(ctx.branchAId);
      expect(reportAAgain.header.fromCache).toBe(true);

      // A05/A07: same filters but different explicit scopes never share a key.
      const keyA = reportCacheService.generateKey(ctx.tenantAId, ctx.userAId, "trial-balance", ctx.branchAId, filters);
      const keyB = reportCacheService.generateKey(ctx.tenantAId, ctx.userAId, "trial-balance", branchB.id, filters);
      const tenantKey = reportCacheService.generateKey(ctx.tenantAId, ctx.userAId, "trial-balance", null, filters);
      expect(keyA).not.toBe(keyB);
      expect(keyA).not.toBe(tenantKey);
      expect(keyB).not.toBe(tenantKey);

      // A06: a filter cannot override the middleware-resolved scope.
      await expect(ReportBuilderService.buildReport({
        ...requestFor(ctx.branchAId), filters: { ...filters, branchId: branchB.id },
      })).rejects.toThrow("BRANCH_CONTEXT_CONFLICT");

      // A08: audit branch and canonical filters match the generated report's scope.
      const audit = ReportAuditService.getAuditLogs(ctx.tenantAId, {
        userId: ctx.userAId, reportType: "trial-balance",
      }).find((entry) => entry.action === "REPORT_GENERATED" && entry.branchId === ctx.branchAId);
      expect(audit?.branchId).toBe(ctx.branchAId);
      expect(audit?.filters.branchId).toBe(ctx.branchAId);

      // A10: omitted branchId is invalid; it is not silently coerced to null.
      const missingScope = { ...requestFor(ctx.branchAId) } as any;
      delete missingScope.branchId;
      await expect(ReportBuilderService.buildReport(missingScope)).rejects.toThrow("BRANCH_CONTEXT_REQUIRED");
    } finally {
      reportCacheService.clearAll();
      ReportAuditService.clearLogsForTenant(ctx.tenantAId);
      if (entryIds.length) await prisma.journalEntry.deleteMany({ where: { id: { in: entryIds }, tenantId: ctx.tenantAId } });
      await prisma.account.deleteMany({ where: { id: { in: [asset.id, contra.id] }, tenantId: ctx.tenantAId } });
      await prisma.branchUser.deleteMany({ where: { tenantId: ctx.tenantAId, branchId: branchB.id, userId: ctx.userAId } });
      await prisma.branch.deleteMany({ where: { id: branchB.id, tenantId: ctx.tenantAId } });
    }
  });

  it("A09: export rejects filters.branchId when it conflicts with middleware-verified request context", async () => {
    const ctx = getContext();
    const { prisma } = await import("../database/prisma.js");
    const branchB = await prisma.branch.create({
      data: { tenantId: ctx.tenantAId, code: `WA-EXP-${ctx.suffix}`, name: "Wave A Export Branch", isActive: true },
    });
    let server: Server | undefined;
    try {
      const app = express();
      app.use(express.json({ limit: "1mb" }));
      app.use("/api/reports", reportingRouter);
      server = app.listen(0);
      await new Promise<void>((resolve, reject) => {
        server?.once("listening", resolve);
        server?.once("error", reject);
      });
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/api/reports/export`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ctx.tokenA}`,
          "x-branch-id": ctx.branchAId,
        },
        body: JSON.stringify({
          reportType: "trial-balance", format: "CSV",
          filters: { tenantId: ctx.tenantAId, branchId: branchB.id },
        }),
      });
      const body = await response.json() as any;
      expect(response.status).toBe(400);
      expect(body.error).toBe("BRANCH_CONTEXT_CONFLICT");
    } finally {
      if (server) await new Promise<void>((resolve, reject) => {
        server?.close((error) => error ? reject(error) : resolve());
        server?.closeIdleConnections?.();
        server?.closeAllConnections?.();
      });
      await prisma.branch.deleteMany({ where: { id: branchB.id, tenantId: ctx.tenantAId } });
    }
  });
});
