// server/routes/reporting.routes.ts
// Enterprise Financial Reporting API Routes

import { Router, Request, Response } from "express";
import { ReportBuilderService } from "../services/reporting/report-builder.service.js";
import { ReportType, ExportFormat } from "../services/reporting/reporting.types.js";
import { reportCacheService } from "../services/reporting/report-cache.service.js";
import { ReportAuditService } from "../services/reporting/report-audit.service.js";
import { authenticateToken } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { subscriptionGuard } from "../middleware/subscription.middleware.js";
import { requirePermission } from "../middleware/permission.middleware.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { recordRbacAuditLog } from "../services/rbac/rbac-audit.helper.js";
import { prisma } from "../database/prisma.js";

export const reportingRouter = Router();

const CROSS_BRANCH_REPORT_PERMISSIONS = ["reports.branch.view", "branches.report"];

// Apply auth, tenant context, and subscription middleware to all report endpoints
reportingRouter.use(authenticateToken);
reportingRouter.use(tenantContextMiddleware);
reportingRouter.use(subscriptionGuard);
reportingRouter.use(requirePermission("reports.view"));

reportingRouter.get("/branches", async (req, res) => {
  try {
    const user=(req as any).user;
    const tenantId=String((req as any).tenantId||user?.tenantId||"").trim();
    if(!tenantId)return res.status(400).json({success:false,error:"TENANT_CONTEXT_REQUIRED"});
    const role=String(user?.role||"").toUpperCase();
    const userContext={userId:String(user?.userId||user?.id||""),username:user?.username,role,tenantId,branchId:typeof user?.branchId==="string"?user.branchId:undefined};
    const admin=["OWNER","TENANT_ADMIN","PLATFORM_OWNER"].includes(role);
    const cross=admin||await AuthorizationService.canAny(userContext,["reports.cross_branch.view","branches.view_all"],{tenantId,branchId:userContext.branchId});
    const where:any={tenantId,isActive:true,deletedAt:null};
    if(!cross){if(!userContext.branchId)return res.status(403).json({success:false,error:"AUTHENTICATED_BRANCH_REQUIRED"});where.id=userContext.branchId;}
    const data=await prisma.branch.findMany({where,select:{id:true,name:true,code:true},orderBy:{createdAt:"asc"}});
    return res.json({success:true,data});
  }catch(error:any){console.error("[ReportingAPI] Branch list error:",error);return res.status(500).json({success:false,error:"BRANCH_LIST_UNAVAILABLE"});}
});

export interface ReportScopeResolution {
  allowed: boolean;
  status?: 403;
  error?: string;
  message?: string;
  requiredPermissions?: string[];
  effectiveBranchId?: string | null;
}

/**
 * Enforces both granular per-report permissions and strict cross-branch isolation
 * (prevents Cross-Branch IDOR via ?branchId=... or omitted branchId).
 */
export async function resolveAuthorizedReportScope(
  req: Request,
  reportType: ReportType,
  rawRequestedBranchId: unknown
): Promise<ReportScopeResolution> {
  const user = (req as any).user;
  const tenantId = ((req as any).tenantId || user?.tenantId || "").trim();
  const userId = String(user?.userId || user?.id || "").trim();
  const userRole = user?.role ? String(user.role) : undefined;
  const authenticatedBranchId = typeof user?.branchId === "string" && user.branchId.trim()
    ? user.branchId.trim()
    : null;
  const requestedBranchId = typeof rawRequestedBranchId === "string" && rawRequestedBranchId.trim()
    ? rawRequestedBranchId.trim()
    : null;

  const requiredPermissions = ReportBuilderService.getRequiredPermissions(reportType);
  const userContext = {
    userId,
    username: user?.username,
    role: userRole,
    tenantId,
    branchId: authenticatedBranchId || undefined
  };

  const hasGranularReportPerm = userRole === "PLATFORM_OWNER"
    ? true
    : await AuthorizationService.canAny(userContext, requiredPermissions, {
        tenantId,
        branchId: authenticatedBranchId || undefined
      });

  if (!hasGranularReportPerm) {
    void recordRbacAuditLog({
      tenantId: tenantId || null,
      branchId: authenticatedBranchId,
      userId: userId || null,
      action: "UPDATE",
      entity: "AccessDenied",
      entityId: requiredPermissions[0] || `reports.${reportType}`,
      after: {
        result: "DENIED",
        reportType,
        requiredPermissions,
        method: req.method,
        path: req.originalUrl || req.path
      },
      ipAddress: req.ip || null
    });
    return {
      allowed: false,
      status: 403,
      error: "PERMISSION_DENIED",
      message: "ليس لديك الصلاحية الكافية لعرض هذا التقرير المالي.",
      requiredPermissions
    };
  }

  // Case 1: Explicitly requested a specific branch
  if (requestedBranchId) {
    if (requestedBranchId === authenticatedBranchId || userRole === "PLATFORM_OWNER") {
      return { allowed: true, effectiveBranchId: requestedBranchId };
    }

    const [hasCrossBranchPerm, hasDirectTargetBranchPerm] = await Promise.all([
      AuthorizationService.canAny(userContext, CROSS_BRANCH_REPORT_PERMISSIONS, {
        tenantId,
        branchId: authenticatedBranchId || undefined
      }),
      AuthorizationService.canAny(
        { ...userContext, branchId: requestedBranchId },
        requiredPermissions,
        { tenantId, branchId: requestedBranchId }
      )
    ]);

    if (!hasCrossBranchPerm && !hasDirectTargetBranchPerm) {
      void recordRbacAuditLog({
        tenantId: tenantId || null,
        branchId: authenticatedBranchId,
        userId: userId || null,
        action: "UPDATE",
        entity: "AccessDenied",
        entityId: "reports.branch.view",
        after: {
          result: "DENIED",
          reason: "CROSS_BRANCH_REPORT_FORBIDDEN",
          reportType,
          authenticatedBranchId,
          requestedBranchId,
          method: req.method,
          path: req.originalUrl || req.path
        },
        ipAddress: req.ip || null
      });
      return {
        allowed: false,
        status: 403,
        error: "BRANCH_ACCESS_DENIED",
        message: "لا تملك صلاحية عرض تقارير فرع آخر.",
        requiredPermissions: CROSS_BRANCH_REPORT_PERMISSIONS
      };
    }

    return { allowed: true, effectiveBranchId: requestedBranchId };
  }

  // Case 2: No branchId specified (tenant-wide request)
  if (userRole === "PLATFORM_OWNER") {
    return { allowed: true, effectiveBranchId: null };
  }

  const hasCrossBranchPerm = await AuthorizationService.canAny(
    userContext,
    CROSS_BRANCH_REPORT_PERMISSIONS,
    { tenantId, branchId: authenticatedBranchId || undefined }
  );

  if (hasCrossBranchPerm) {
    return { allowed: true, effectiveBranchId: null };
  }

  if (!authenticatedBranchId) {
    return {
      allowed: false,
      status: 403,
      error: "BRANCH_ACCESS_DENIED",
      message: "يتطلب عرض التقرير تحديد فرع مصرح به في الجلسة.",
      requiredPermissions: CROSS_BRANCH_REPORT_PERMISSIONS
    };
  }

  // Pin single-branch users to their authenticated session branch automatically
  return { allowed: true, effectiveBranchId: authenticatedBranchId };
}

/**
 * Generic Report Generation Handler
 */
async function handleReportGeneration(
  reportType: ReportType,
  req: Request,
  res: Response
) {
  try {
    const user = (req as any).user;
    const tenantId = (req as any).tenantId || user?.tenantId;

    if (!tenantId) {
      return res.status(400).json({ error: "Tenant context is required" });
    }

    const {
      startDate,
      endDate,
      asOfDate,
      branchId,
      accountId,
      customerId,
      supplierId,
      productId,
      category,
      bypassCache,
      search
    } = req.query;

    const scope = await resolveAuthorizedReportScope(req, reportType, branchId);
    if (!scope.allowed) {
      return res.status(scope.status || 403).json({
        success: false,
        error: scope.error,
        message: scope.message,
        requiredPermissions: scope.requiredPermissions
      });
    }

    const effectiveBranchId = scope.effectiveBranchId ?? null;

    const report = await ReportBuilderService.buildReport({
      reportType,
      tenantId,
      userId: user.id || user.userId || "system",
      userRole: user.role,
      branchId: effectiveBranchId ?? user.branchId ?? null,
      filters: {
        tenantId,
        branchId: effectiveBranchId,
        startDate: startDate as string,
        endDate: endDate as string,
        asOfDate: asOfDate as string,
        accountId: accountId as string,
        customerId: customerId as string,
        supplierId: supplierId as string,
        productId: productId as string,
        category: category as string,
        search: search as string
      },
      bypassCache: bypassCache === "true" || bypassCache === "1",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"]
    });

    return res.json({
      success: true,
      data: report
    });
  } catch (error: any) {
    console.error(`[ReportingAPI] Error generating ${reportType}:`, error);
    const status = error.message?.includes("Unauthorized") ? 403 : 500;
    return res.status(status).json({
      success: false,
      error: error.message || "Failed to generate financial report"
    });
  }
}

// 1. Balance Sheet Endpoint
reportingRouter.get("/balance-sheet", (req, res) => handleReportGeneration("balance-sheet", req, res));

// 2. Profit & Loss Statement Endpoint
reportingRouter.get("/profit-loss", (req, res) => handleReportGeneration("profit-loss", req, res));

// 3. Trial Balance Endpoint
reportingRouter.get("/trial-balance", (req, res) => handleReportGeneration("trial-balance", req, res));

// 4. General Ledger Statement Endpoint
reportingRouter.get("/general-ledger", (req, res) => handleReportGeneration("general-ledger", req, res));

// 5. Inventory Valuation & Stock Expiry Endpoint
reportingRouter.get("/inventory-valuation", (req, res) => handleReportGeneration("inventory-valuation", req, res));

// 6. Customer Balances & Aging Endpoint
reportingRouter.get("/customers", (req, res) => handleReportGeneration("customer-balances", req, res));

// 7. Supplier Balances & Aging Endpoint
reportingRouter.get("/suppliers", (req, res) => handleReportGeneration("supplier-balances", req, res));

// 8. VAT & Tax Declaration Endpoint
reportingRouter.get("/tax", (req, res) => handleReportGeneration("tax-report", req, res));

// 9. Cash Flow Statement Endpoint
reportingRouter.get("/cash-flow", (req, res) => handleReportGeneration("cash-flow", req, res));

// 10. Dashboard Executive KPIs Endpoint
reportingRouter.get("/dashboard-kpis", (req, res) => handleReportGeneration("dashboard-kpis", req, res));

// 11. Report Audit Logs Endpoint
reportingRouter.get("/audit-logs", requirePermission("settings.audit.view"), (req, res) => {
  try {
    const user = (req as any).user;
    const tenantId = (req as any).tenantId || user?.tenantId;

    if (!tenantId) {
      return res.status(400).json({ error: "Tenant context is required" });
    }

    const { reportType, userId, branchId, limit } = req.query;
    const logs = ReportAuditService.getAuditLogs(tenantId, {
      reportType: reportType as ReportType,
      userId: userId as string,
      branchId: branchId as string,
      limit: limit ? parseInt(limit as string, 10) : 100
    });

    return res.json({ success: true, logs });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// 12. Multi-Format Export Endpoint (PDF, Excel, CSV)
reportingRouter.post("/export", requirePermission("reports.export"), async (req, res) => {
  try {
    const user = (req as any).user;
    const tenantId = (req as any).tenantId || user?.tenantId;

    if (!tenantId) {
      return res.status(400).json({ error: "Tenant context is required" });
    }

    const { reportType, format, filters, customTitle } = req.body;

    if (!reportType || !format) {
      return res.status(400).json({ error: "reportType and format are required" });
    }

    const scope = await resolveAuthorizedReportScope(req, reportType as ReportType, filters?.branchId);
    if (!scope.allowed) {
      return res.status(scope.status || 403).json({
        success: false,
        error: scope.error,
        message: scope.message,
        requiredPermissions: scope.requiredPermissions
      });
    }

    const effectiveBranchId = scope.effectiveBranchId ?? null;
    const scopedFilters = {
      ...(filters || {}),
      tenantId,
      branchId: effectiveBranchId
    };

    const result = await ReportBuilderService.exportReport({
      reportType: reportType as ReportType,
      exportFormat: format as ExportFormat,
      customTitle,
      tenantId,
      userId: user.id || user.userId || "system",
      userRole: user.role,
      branchId: effectiveBranchId ?? user.branchId ?? null,
      filters: scopedFilters,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"]
    });

    res.setHeader("Content-Type", result.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
    return res.send(result.content);
  } catch (error: any) {
    console.error("[ReportingAPI] Export error:", error);
    const status = error.message?.includes("Unauthorized") ? 403 : 500;
    return res.status(status).json({
      success: false,
      error: error.message || "Failed to export report"
    });
  }
});

// 13. Invalidate Report Cache Endpoint
reportingRouter.post("/cache/clear", requirePermission("reports.export"), (req, res) => {
  try {
    const user = (req as any).user;
    const tenantId = (req as any).tenantId || user?.tenantId;

    if (!tenantId) {
      return res.status(400).json({ error: "Tenant context is required" });
    }

    const { reportType } = req.body;
    let count = 0;
    if (reportType) {
      count = reportCacheService.invalidateReportType(tenantId, reportType);
    } else {
      count = reportCacheService.invalidateTenant(tenantId);
    }

    return res.json({
      success: true,
      clearedEntries: count,
      stats: reportCacheService.getStats()
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});
