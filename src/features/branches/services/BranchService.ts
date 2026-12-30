// src/modules/branches/services/BranchService.ts

import { db } from "@/core/db";
import { 
  Branch, BranchSettings, BranchInventory, TransferStatus, BranchMetrics 
} from "@/types";
import { UnifiedBusinessWorkflowOrchestrator } from "@/services/orchestration/UnifiedBusinessWorkflowOrchestrator";
import { AuditService } from "@/services/system/AuditService";
import { ProjectionEventBus } from "@/services/system/ProjectionEventBus";
import { unifiedTransport } from "@/shared/network/transport/unifiedTransport";
import { TokenProvider } from "@/services/auth/tokenProvider";
import { computeWarehouseStockByProduct } from "@/features/inventory/utils/warehouseStockByProduct";
import { resolveTrustedSessionScope, isForbiddenBranchId } from "@/core/security/trustedScope";
import { useAuthStore } from "@/store/authStore";


const readStrictScopeId = (row: object, camelKey: "tenantId" | "branchId", snakeKey: "tenant_id" | "branch_id"): string => {
  const record = row as Record<string, unknown>;
  const values = [record[camelKey], record[snakeKey]].filter((value): value is string => typeof value === "string" && value.trim().length > 0).map(value => value.trim());
  if (values.length === 0 || new Set(values).size > 1) return "";
  return values[0] || "";
};
const readStrictRowTenantId = (row: object): string => readStrictScopeId(row, "tenantId", "tenant_id");
const readStrictRowBranchId = (row: object): string => readStrictScopeId(row, "branchId", "branch_id");

const readStrictWarehouseId = (row: object): string => {
  const record = row as Record<string, unknown>;
  const values = [record.warehouseId, record.warehouse_id]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map(value => value.trim());
  return values.length === 0 || new Set(values).size > 1 ? "" : values[0] || "";
};
const isValidBatchExpiryDate = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};


export class BranchService {
  private static getTrustedBranchScope(): { tenantId: string; branchIds: string[] } {
    const trusted = resolveTrustedSessionScope({ requireAuth: true, requireBranch: true });
    const candidates = trusted.branchContextLoaded ? trusted.activeBranchIds : [trusted.branchId];
    const branchIds = [...new Set(candidates.map(id => String(id || "").trim()).filter(id => id && !isForbiddenBranchId(id)))];
    if (!branchIds.length || !branchIds.includes(trusted.branchId)) throw new Error("FAIL_CLOSED: AUTHORIZED_BRANCH_SCOPE_REQUIRED");
    return { tenantId: trusted.tenantId, branchIds };
  }
  private static async requireAuthorizedBranch(branchId: string, scope = this.getTrustedBranchScope()): Promise<any> {
    const requested = typeof branchId === "string" ? branchId.trim() : "";
    if (!requested || !scope.branchIds.includes(requested) || isForbiddenBranchId(requested)) throw new Error("FAIL_CLOSED: BRANCH_NOT_AUTHORIZED");
    const branch = await db.branches.get(requested);
    if (!branch || readStrictRowTenantId(branch) !== scope.tenantId || String(branch.id) !== requested ||
        branch.isActive === false || (branch as any).is_active === false) throw new Error("FAIL_CLOSED: BRANCH_TENANT_OWNERSHIP_UNVERIFIED");
    return branch;
  }
  /**
   * Explicit branch managers may administer settings for any active branch in their
   * trusted tenant. This is separate from operational activeBranchIds.
   */
  private static async requireBranchSettingsAccess(branchId: string): Promise<any> {
    const requested = typeof branchId === "string" ? branchId.trim() : "";
    const authState = useAuthStore.getState();
    const canManageSettings = authState.permissionsLoaded === true &&
      authState.hasPermission("branches.update");
    if (!canManageSettings) {
      const scope = this.getTrustedBranchScope();
      return this.requireAuthorizedBranch(requested, scope);
    }
    const trusted = resolveTrustedSessionScope({ requireAuth: true, requireBranch: false });
    if (!requested || isForbiddenBranchId(requested)) {
      throw new Error("FAIL_CLOSED: BRANCH_NOT_AUTHORIZED");
    }
    const branch = await db.branches.get(requested);
    if (!branch || String(branch.id) !== requested ||
        readStrictRowTenantId(branch) !== trusted.tenantId ||
        branch.isActive === false || (branch as any).is_active === false) {
      throw new Error("FAIL_CLOSED: BRANCH_TENANT_OWNERSHIP_UNVERIFIED");
    }
    return branch;
  }

  static async isBranchAuthorizedForCurrentSession(branchId: string): Promise<boolean> {
    try { await this.requireAuthorizedBranch(branchId); return true; } catch { return false; }
  }

  private static replicationListeners = new Set<(type: string, payload: any) => void>();

  static registerReplicationListener(listener: (type: string, payload: any) => void) {
    this.replicationListeners.add(listener);
    return () => {
      this.replicationListeners.delete(listener);
    };
  }

  private static triggerReplication(type: string, payload: any) {
    this.replicationListeners.forEach(listener => {
      try {
        listener(type, payload);
      } catch (err) {
        console.error("[BRANCH_SERVICE_REPLICATION] Listener failed:", err);
      }
    });
  }

  /**
   * Primary initialization to seed default branches if they don't already exist
   */
  static async seedDefaultBranches(): Promise<void> {
    try {
      const count = await db.branches.count();
      if (count > 0) return;

      const defaultBranch: Branch = {
        id: "BRH-MAIN-001",
        code: "BRH-MAIN",
        name: "فرع صيدلية بلسم الرئيسي - الرياض",
        location: "طريق الملك عبدالعزيز، الرياض",
        address: "طريق الملك عبدالعزيز، مبنى 45، الرياض",
        phone: "+966 11 405 1234",
        managerName: "د. أحمد المنصوري",
        workingHours: "24 ساعة",
        allowedDiscount: 10,
        isMain: true,
        isActive: true,
        status: "ONLINE",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const northBranch: Branch = {
        id: "BRH-NRTH-002",
        code: "BRH-NORTH",
        name: "فرع شمال الرياض - الياسمين",
        location: "شارع أنس بن مالك، الياسمين، الرياض",
        address: "شارع أنس بن مالك، تقاطع طريق الملك فهد، الرياض",
        phone: "+966 11 204 5678",
        managerName: "د. سارة العتيبي",
        workingHours: "08:00 ص - 12:00 م",
        allowedDiscount: 5,
        isMain: false,
        isActive: true,
        status: "ONLINE",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const westBranch: Branch = {
        id: "BRH-WEST-003",
        code: "BRH-WEST",
        name: "فرع غرب الرياض - البديعة",
        location: "طريق المدينة المنورة، البديعة، الرياض",
        address: "طريق المدينة المنورة، بجوار مجمع العيادات، الرياض",
        phone: "+966 11 433 9876",
        managerName: "د. خالد القحطاني",
        workingHours: "08:00 ص - 11:00 م",
        allowedDiscount: 5,
        isMain: false,
        isActive: true,
        status: "ONLINE",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await db.branches.bulkAdd([defaultBranch, northBranch, westBranch]);

      // Seed Branch Settings
      const settingsList: BranchSettings[] = [
        {
          id: "SET-MAIN",
          branchId: "BRH-MAIN-001",
          minStockLevelAlert: true,
          autoReorderTargetDays: 30,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          id: "SET-NORTH",
          branchId: "BRH-NRTH-002",
          minStockLevelAlert: true,
          autoReorderTargetDays: 20,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          id: "SET-WEST",
          branchId: "BRH-WEST-003",
          minStockLevelAlert: false,
          autoReorderTargetDays: 15,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
      ];
      await db.branchSettings.bulkAdd(settingsList);

      // Seed core products into each branch's stock
      const products = await db.products.toArray();
      if (products && products.length > 0) {
        const branchInvs: BranchInventory[] = [];
        for (const p of products) {
          // Branch Main gets substantial stock
          branchInvs.push({
            id: `INV-MAIN-${p.id}`,
            branchId: "BRH-MAIN-001",
            productId: p.id,
            stockQuantity: p.StockQuantity || p.stock || 120,
            reorderPoint: 15,
            reorderQuantity: 60,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
          // Branch North gets medium stock
          branchInvs.push({
            id: `INV-NORTH-${p.id}`,
            branchId: "BRH-NRTH-002",
            productId: p.id,
            stockQuantity: Math.max(5, Math.floor((p.StockQuantity || p.stock || 120) * 0.4)),
            reorderPoint: 10,
            reorderQuantity: 30,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
          // West Branch gets lower stock
          branchInvs.push({
            id: `INV-WEST-${p.id}`,
            branchId: "BRH-WEST-003",
            productId: p.id,
            stockQuantity: Math.max(2, Math.floor((p.StockQuantity || p.stock || 120) * 0.2)),
            reorderPoint: 5,
            reorderQuantity: 20,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
        await db.branchInventory.bulkAdd(branchInvs);
      }
    } catch (e) {
      console.error("Error seeding default branches structure:", e);
    }
  }

  /**
   * Validates whether the current user has a trusted branch-list read scope.
   * Kept separate so the UI can show an error while getBranches preserves its [] contract.
   */
  static hasTrustedBranchReadScope(): boolean {
    try {
      const trusted = resolveTrustedSessionScope({ requireAuth: true, requireBranch: false });
      const authState = useAuthStore.getState();
      const canManageOrganizationBranches = authState.permissionsLoaded === true &&
        authState.hasPermission("branches.view") &&
        (authState.hasPermission("branches.create") || authState.hasPermission("branches.update"));
      if (canManageOrganizationBranches) return true;
      const scopedBranchIds = trusted.branchContextLoaded ? trusted.activeBranchIds : [trusted.branchId];
      return scopedBranchIds.some(id => {
        const normalized = typeof id === "string" ? id.trim() : "";
        return Boolean(normalized) && !isForbiddenBranchId(normalized);
      });
    } catch {
      return false;
    }
  }

  /**
   * Retrieves branches using organization-management scope only for users with explicit
   * branch administration permissions. Operational branch IDs remain unchanged.
   */
  static async getBranches(): Promise<Branch[]> {
    let trusted: ReturnType<typeof resolveTrustedSessionScope>;
    try { trusted = resolveTrustedSessionScope({ requireAuth: true, requireBranch: false }); } catch { return []; }
    const authState = useAuthStore.getState();
    const canManageOrganizationBranches = authState.permissionsLoaded === true &&
      authState.hasPermission("branches.view") &&
      (authState.hasPermission("branches.create") || authState.hasPermission("branches.update"));
    const scopedBranchIds = trusted.branchContextLoaded ? trusted.activeBranchIds : [trusted.branchId];
    const allowedBranchIds = canManageOrganizationBranches ? null :
      new Set(scopedBranchIds.map(id => String(id || "").trim()).filter(id => id && !isForbiddenBranchId(id)));
    if (allowedBranchIds && allowedBranchIds.size === 0) return [];
    const scope = { tenantId: trusted.tenantId };
    const isVisible = (id: unknown) => canManageOrganizationBranches ||
      (typeof id === "string" && allowedBranchIds?.has(id.trim()) === true);
    const cached = await db.branches.filter(branch => readStrictRowTenantId(branch) === scope.tenantId && isVisible(branch.id)).toArray();
    if (typeof navigator !== "undefined" && navigator.onLine) {
      const response = await unifiedTransport.get<any>("/api/organization/branches");
      if (!response?.success || !Array.isArray(response.data)) throw new Error("تعذر تحميل الفروع المعتمدة من الخادم");
      const branches = response.data.filter((remote: any) => readStrictRowTenantId(remote) === scope.tenantId && isVisible(String(remote.id || "").trim())).map((remote: any) => {
        const local = cached.find(item => item.id === remote.id);
        const { verifiedUserIds: _remoteUsers, verifiedForUserId: _remoteUser, ...trustedRemote } = remote;
        return { ...local, ...trustedRemote,
          ...(Array.isArray((local as any)?.verifiedUserIds) ? { verifiedUserIds: (local as any).verifiedUserIds } : {}),
          ...((local as any)?.verifiedForUserId ? { verifiedForUserId: (local as any).verifiedForUserId } : {}),
          tenantId: scope.tenantId, address: remote.location || local?.address || "",
          managerName: local?.managerName || "", workingHours: local?.workingHours || "08:00 ص - 12:00 م",
          allowedDiscount: local?.allowedDiscount ?? 5, isMain: local?.isMain ?? false,
          status: local?.status || "ONLINE", createdAt: local?.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString()
        } as Branch;
      });
      if (branches.length) await db.branches.bulkPut(branches);
      return branches;
    }
    return cached;
  }

  /**
   * Retrieves real calculated metrics for all branches in single pass
   */
  static async getAllBranchMetrics(): Promise<Record<string, BranchMetrics>> {
    let scope: { tenantId: string; branchIds: string[] };
    try { scope = this.getTrustedBranchScope(); } catch { return {}; }
    const branches = await this.getBranches();
    const allowed = new Set(scope.branchIds);
    const [products, invoicesRaw, warehouseRows, reorderRaw] = await Promise.all([
      db.products.filter(product => readStrictRowTenantId(product) === scope.tenantId).toArray(),
      db.invoices.filter(invoice => readStrictRowTenantId(invoice) === scope.tenantId && allowed.has(readStrictRowBranchId(invoice))).toArray(),
      db.warehouseStock.filter(row => readStrictRowTenantId(row) === scope.tenantId && allowed.has(readStrictRowBranchId(row))).toArray(),
      db.branchInventory.filter(row => readStrictRowTenantId(row) === scope.tenantId && allowed.has(readStrictRowBranchId(row))).toArray()
    ]);
    const productCost = new Map<string, number>(products.map(product => [product.id, Number(product.cost ?? 0)] as const));
    const reorderPoints = new Map<string, number>();
    for (const row of reorderRaw) {
      const branchId = readStrictRowBranchId(row);
      const value = Number(row.reorderPoint ?? 0);
      if (Number.isFinite(value) && value >= 0) reorderPoints.set(branchId + "::" + row.productId, value);
    }
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const metricsMap: Record<string, BranchMetrics> = {};
    for (const branch of branches) {
      if (!allowed.has(branch.id) || readStrictRowTenantId(branch) !== scope.tenantId) continue;
      const stockByProduct = computeWarehouseStockByProduct(warehouseRows as unknown as Record<string, unknown>[], scope.tenantId, branch.id);
      let inventoryValue = 0, lowStockCount = 0;
      for (const [productId, quantity] of stockByProduct) {
        const cost = productCost.get(productId);
        if (cost !== undefined && Number.isFinite(cost)) inventoryValue += quantity * cost;
        if (quantity <= (reorderPoints.get(branch.id + "::" + productId) ?? 0)) lowStockCount++;
      }
      const todayInvoices = invoicesRaw.filter(invoice => {
        if (readStrictRowTenantId(invoice) !== scope.tenantId || readStrictRowBranchId(invoice) !== branch.id) return false;
        if (invoice.type !== "SALE" || invoice.status === "CANCELLED") return false;
        const timestamp = new Date(invoice.date || invoice.createdAt || invoice.created_at || "").getTime();
        return Number.isFinite(timestamp) && timestamp >= today.getTime();
      });
      const salesToday = todayInvoices.reduce((sum, invoice) => sum + Number(invoice.totalAmount ?? invoice.total ?? 0), 0);
      metricsMap[branch.id] = {
        branchId: branch.id, salesToday: Number(salesToday.toFixed(2)), salesTodayCount: todayInvoices.length,
        inventoryValue: Number(inventoryValue.toFixed(2)), lowStockCount, totalProductsCount: stockByProduct.size,
        syncStatus: typeof navigator !== "undefined" && !navigator.onLine ? "OFFLINE" : (branch.status || "ONLINE")
      };
    }
    return metricsMap;
  }

  /**
   * Save or Update a Branch
   */
  static async saveBranch(branch: Partial<Branch>): Promise<string> {
    const scope = resolveTrustedSessionScope({ requireAuth: true, requireBranch: false });
    const isNew = !branch.id;
    const now = new Date().toISOString();
    let id = branch.id || `BRH-${Date.now()}`;

    // Validate uniqueness of code on creation
    if (isNew && branch.code) {
      const existing = await db.branches.where("code").equals(branch.code.trim().toUpperCase()).first();
      if (existing) {
        throw new Error(`رمز الفرع [${branch.code}] مستخدم بالفعل لفرع آخر`);
      }
    }

    const payload: Branch = {
      id,
      code: branch.code?.trim().toUpperCase() || "BRH-CODE",
      name: branch.name?.trim() || "",
      location: branch.location?.trim() || branch.address?.trim() || "",
      address: branch.address?.trim() || branch.location?.trim() || "",
      phone: branch.phone?.trim() || "",
      managerName: branch.managerName?.trim() || "",
      workingHours: branch.workingHours?.trim() || "08:00 ص - 12:00 م",
      allowedDiscount: typeof branch.allowedDiscount === 'number' ? branch.allowedDiscount : 5,
      isMain: !!branch.isMain,
      isActive: branch.isActive !== false,
      status: branch.status || "ONLINE",
      createdAt: branch.createdAt || now,
      updatedAt: now,
    };

    // Branch administration is server-owned. Dexie remains a synchronized offline cache.
    if (typeof navigator === "undefined" || !navigator.onLine) {
      throw new Error("إدارة الفروع تتطلب الاتصال بالخادم؛ يمكن عرض الفروع المخزنة مؤقتاً دون اتصال.");
    }
    const serverResponse = isNew
      ? await unifiedTransport.post<any>("/api/organization/branches", {
          code: payload.code,
          name: payload.name,
          location: payload.location,
          phone: payload.phone
        })
      : await unifiedTransport.put<any>(`/api/organization/branches/${id}`, {
          code: payload.code,
          name: payload.name,
          location: payload.location,
          phone: payload.phone,
          isActive: payload.isActive
        });
    const serverBranch = serverResponse?.data;
    if (!serverResponse?.success || !serverBranch || typeof serverBranch.id !== "string" || !serverBranch.id.trim()) {
      throw new Error(serverResponse?.error || "فشل حفظ بيانات الفرع على الخادم: لم يُرجع الخادم معرّفاً صالحاً.");
    }
    if (readStrictRowTenantId(serverBranch) !== scope.tenantId) {
      throw new Error("رفض حفظ الفرع محلياً: هوية المؤسسة في استجابة الخادم مفقودة أو غير مطابقة.");
    }
    if (!isNew && serverBranch.id !== id) {
      throw new Error("رفض حفظ الفرع محلياً: معرّف الفرع العائد من الخادم غير مطابق.");
    }
    id = serverBranch.id;
    const verifiedPayload = {
      ...payload, ...serverBranch, id, tenantId: readStrictRowTenantId(serverBranch),
      address: serverBranch.location || payload.address || "",
      managerName: payload.managerName, workingHours: payload.workingHours,
      allowedDiscount: payload.allowedDiscount, isMain: payload.isMain,
      status: payload.status, createdAt: serverBranch.createdAt || payload.createdAt,
      updatedAt: serverBranch.updatedAt || now
    } as Branch;

    // If marked as isMain, clear isMain on other branches
    if (verifiedPayload.isMain) {
      const otherBranches = await db.branches.toArray();
      for (const other of otherBranches) {
        if (other.id !== id && other.isMain) {
          other.isMain = false;
          await db.branches.put(other);
        }
      }
    }

    // Remove caller-supplied membership claims before consulting the local registry.
    delete (payload as any).verifiedUserIds;
    delete (payload as any).verifiedForUserId;

    // Preserve only locally verified membership metadata; never accept it from the caller payload.
    const existingBranch = await db.branches.get(id);
    if (Array.isArray((existingBranch as any)?.verifiedUserIds)) {
      (verifiedPayload as any).verifiedUserIds = (existingBranch as any).verifiedUserIds;
    }
    if ((existingBranch as any)?.verifiedForUserId) {
      (verifiedPayload as any).verifiedForUserId = (existingBranch as any).verifiedForUserId;
    }
    await db.branches.put(verifiedPayload);

    await AuditService.log({
      action: isNew ? 'CREATE' : 'EDIT',
      module: 'SETTINGS',
      transactionUuid: id,
      recordId: id,
      after: verifiedPayload
    });

    await ProjectionEventBus.publish(isNew ? 'BRANCH_CREATED' : 'BRANCH_UPDATED', id, { branch: verifiedPayload });
    this.triggerReplication(isNew ? "BranchCreated" : "BranchUpdated", verifiedPayload);
    return id;
  }

  /**
   * Retrieves specific branch settings or creates standard ones
   */
  static async getBranchSettings(branchId: string): Promise<BranchSettings> {
    const branch = await this.requireBranchSettingsAccess(branchId);
    const requestedBranchId = String(branch.id);
    const settings = await db.branchSettings.where("branchId").equals(requestedBranchId).first();
    if (settings) return settings;
    const created: BranchSettings = {
      id: "SET-" + Date.now(), branchId: requestedBranchId, minStockLevelAlert: true, autoReorderTargetDays: 30,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    await db.branchSettings.add(created);
    return created;
  }
  static async saveBranchSettings(settings: BranchSettings): Promise<void> {
    if (!settings || typeof settings.id !== "string" || !settings.id.trim()) {
      throw new Error("FAIL_CLOSED: BRANCH_SETTINGS_ID_REQUIRED");
    }
    const branch = await this.requireBranchSettingsAccess(settings.branchId);
    const branchId = String(branch.id);
    const existing = await db.branchSettings.get(settings.id);
    if (existing && existing.branchId !== branchId) throw new Error("FAIL_CLOSED: BRANCH_SETTINGS_ID_COLLISION");
    const safeSettings = { ...settings, branchId, updatedAt: new Date().toISOString() };
    await db.branchSettings.put(safeSettings);
    await AuditService.log({ action: "EDIT", module: "SETTINGS", transactionUuid: safeSettings.id, recordId: safeSettings.id, after: safeSettings });
    await ProjectionEventBus.publish("BRANCH_SETTINGS_UPDATED", safeSettings.branchId, { settings: safeSettings });
    this.triggerReplication("BranchSettingsUpdated", safeSettings);
  }

  /**
   * Get specific branch inventory stock lists
   */

  static async getBranchInventory(branchId: string): Promise<any[]> {
    const scope = this.getTrustedBranchScope();
    const branch = await this.requireAuthorizedBranch(branchId, scope);
    const warehouseIds = new Set([readStrictWarehouseId(branch), "WH-" + branchId].filter(Boolean));
    const [stockRows, batchRows, productRows, inventoryRows] = await Promise.all([
      db.warehouseStock.filter(row => {
        if (readStrictRowTenantId(row) !== scope.tenantId) return false;
        const rowBranch = readStrictRowBranchId(row);
        const rowWarehouse = readStrictWarehouseId(row);
        if (rowBranch && rowBranch !== branchId) return false;
        if (rowWarehouse && !warehouseIds.has(rowWarehouse)) return false;
        return rowBranch === branchId || warehouseIds.has(rowWarehouse);
      }).toArray(),
      db.medicineBatches.filter(batch => {
        if (readStrictRowTenantId(batch) !== scope.tenantId) return false;
        const batchBranch = readStrictRowBranchId(batch);
        const batchWarehouse = readStrictWarehouseId(batch);
        if (batchBranch && batchBranch !== branchId) return false;
        if (batchWarehouse && !warehouseIds.has(batchWarehouse)) return false;
        return batchBranch === branchId || warehouseIds.has(batchWarehouse);
      }).toArray(),
      db.products.filter(product => readStrictRowTenantId(product) === scope.tenantId).toArray(),
      db.branchInventory.filter(row =>
        readStrictRowTenantId(row) === scope.tenantId && readStrictRowBranchId(row) === branchId
      ).toArray()
    ]);
    const products = new Map<string, any>(productRows.map(product => [product.id, product] as const));
    const inventoryByProduct = new Map(inventoryRows.map(row => [row.productId, row]));
    const stockByProduct = new Map<string, number>();
    for (const row of stockRows) {
      const qty = Number(row.quantity ?? 0);
      if (Number.isFinite(qty) && qty >= 0) stockByProduct.set(row.productId, (stockByProduct.get(row.productId) || 0) + qty);
    }
    const batchesByProduct = new Map<string, Array<{ batch: any; availableQty: number }>>();
    for (const batch of batchRows) {
      const batchRecord = batch as any;
      const batchId = String(batchRecord.id || "").trim();
      const batchNumber = String(batchRecord.batchNumber || "").trim();
      const expiryDate = batchRecord.expiryDate ?? batchRecord.expiry_date;
      const availableQty = Number(batchRecord.remainingQty ?? batchRecord.quantity ?? batchRecord.stockQuantity ?? 0);
      if (!batchId || !batchNumber || batchNumber === "BATCH-AUTO" ||
          !isValidBatchExpiryDate(expiryDate) || !Number.isFinite(availableQty) || availableQty <= 0 ||
          !products.has(batch.productId)) continue;
      const rows = batchesByProduct.get(batch.productId) || [];
      rows.push({ batch, availableQty });
      batchesByProduct.set(batch.productId, rows);
    }
    const result: any[] = [];
    for (const [productId, productBatches] of batchesByProduct) {
      const warehouseQty = stockByProduct.get(productId);
      const batchQty = productBatches.reduce((sum, item) => sum + item.availableQty, 0);
      if (warehouseQty === undefined || Math.abs(batchQty - warehouseQty) > 0.000001) continue;
      const product = products.get(productId)!;
      productBatches.sort((a, b) =>
        String(a.batch.expiryDate ?? a.batch.expiry_date).localeCompare(String(b.batch.expiryDate ?? b.batch.expiry_date))
      );
      for (const entry of productBatches) {
        const batch = entry.batch;
        result.push({
          ...(inventoryByProduct.get(productId) || {}),
          productId, productName: product.name || "منتج غير معروف", barcode: product.barcode || "-",
          cost: Number(product.cost ?? 0), price: Number(product.price ?? 0),
          stockQuantity: entry.availableQty, branchStockQuantity: warehouseQty,
          batchId: String((batch as any).id), batchNumber: String((batch as any).batchNumber),
          expiryDate: String((batch as any).expiryDate ?? (batch as any).expiry_date), availableQty: entry.availableQty
        });
      }
    }
    return result;
  }
  /**
   * Saves or updates an item stock in specific branch inventory
   */
  static async updateBranchStock(branchId: string, productId: string, changeQty: number): Promise<void> {
    const scope = this.getTrustedBranchScope();
    await this.requireAuthorizedBranch(branchId, scope);
    if (!productId || !Number.isFinite(Number(changeQty)) || Number(changeQty) === 0) throw new Error("INVALID_INVENTORY_UPDATE: productId and a finite non-zero quantity are required.");
    const delta = Number(changeQty);
    const invRecord = await db.branchInventory.where("[branchId+productId]").equals([branchId, productId]).first();
    if (invRecord && (readStrictRowTenantId(invRecord) !== scope.tenantId || readStrictRowBranchId(invRecord) !== branchId)) throw new Error("FAIL_CLOSED: BRANCH_INVENTORY_SCOPE_MISMATCH");
    const currentQuantity = invRecord ? Number(invRecord.stockQuantity || 0) : 0;
    const nextQuantity = currentQuantity + delta;
    if (!Number.isFinite(nextQuantity) || nextQuantity < 0) {
      console.error("[BRANCH_SERVICE] NEGATIVE_STOCK_CONFLICT", { tenantId: scope.tenantId, branchId, productId, currentQuantity, changeQty: delta });
      throw new Error("NEGATIVE_STOCK_CONFLICT: Inventory update would produce a negative branch balance.");
    }
    const now = new Date().toISOString();
    if (!invRecord) {
      await db.branchInventory.add({
        id: "INV-" + Date.now() + "-" + productId, tenantId: scope.tenantId, branchId, productId,
        stockQuantity: nextQuantity, reorderPoint: 10, reorderQuantity: 50, createdAt: now, updatedAt: now
      } as any);
    } else {
      await db.branchInventory.put({ ...invRecord, tenantId: scope.tenantId, stockQuantity: nextQuantity, updatedAt: now } as any);
    }
    this.triggerReplication("InventoryUpdated", { productId, qty: delta, branchId });
  }

  /**
   * Initiate dynamic Stock Transference between Branches safely
   */

  static async createTransfer(
    sourceBranchId: string,
    targetBranchId: string,
    items: { productId: string; qty: number; batchId?: string; batchNumber?: string; expiryDate?: string }[],
    reason: string,
    username: string
  ): Promise<string> {
    const scope = this.getTrustedBranchScope();
    const sourceBranch = await this.requireAuthorizedBranch(sourceBranchId, scope);
    const targetBranch = await this.requireAuthorizedBranch(targetBranchId, scope);
    const sourceWarehouseId = readStrictWarehouseId(sourceBranch) || "WH-" + sourceBranchId;
    const targetWarehouseId = readStrictWarehouseId(targetBranch) || "WH-" + targetBranchId;
    if (!Array.isArray(items) || items.length === 0) throw new Error("TRANSFER_ITEMS_REQUIRED");
    const sourceWarehouseIds = new Set([readStrictWarehouseId(sourceBranch), "WH-" + sourceBranchId].filter(Boolean));
    const validatedItems: Array<{ productId: string; qty: number; batchId: string; batchNumber: string; expiryDate: string }> = [];
    for (const item of items) {
      const batchId = String(item?.batchId || "").trim();
      const batchNumber = String(item?.batchNumber || "").trim();
      if (!batchId || !item.productId || batchNumber === "BATCH-AUTO" || !isValidBatchExpiryDate(item.expiryDate)) {
        throw new Error("FAIL_CLOSED: REAL_SOURCE_BATCH_REQUIRED");
      }
      const batch = await db.medicineBatches.get(batchId);
      const batchRecord = batch as any;
      if (!batchRecord || String(batchRecord.id) !== batchId || readStrictRowTenantId(batchRecord) !== scope.tenantId ||
          batchRecord.productId !== item.productId || String(batchRecord.batchNumber || "").trim() !== batchNumber ||
          String(batchRecord.expiryDate ?? batchRecord.expiry_date ?? "") !== item.expiryDate) {
        throw new Error("FAIL_CLOSED: SOURCE_BATCH_IDENTITY_MISMATCH");
      }
      const batchBranch = readStrictRowBranchId(batch);
      const batchWarehouse = readStrictWarehouseId(batch);
      if ((batchBranch && batchBranch !== sourceBranchId) ||
          (batchWarehouse && !sourceWarehouseIds.has(batchWarehouse)) ||
          (!batchBranch && !sourceWarehouseIds.has(batchWarehouse))) {
        throw new Error("FAIL_CLOSED: SOURCE_BATCH_BRANCH_MISMATCH");
      }
      const availableQty = Number(batchRecord.remainingQty ?? batchRecord.quantity ?? batchRecord.stockQuantity ?? 0);
      const requestedQty = Number(item.qty);
      if (!Number.isFinite(requestedQty) || requestedQty <= 0 || !Number.isFinite(availableQty) || requestedQty > availableQty) {
        throw new Error("INSUFFICIENT_SOURCE_BATCH_QUANTITY");
      }
      const [product, sourceStock] = await Promise.all([
        db.products.get(item.productId),
        db.warehouseStock.filter(row => readStrictRowTenantId(row) === scope.tenantId &&
          row.productId === item.productId &&
          (!readStrictRowBranchId(row) || readStrictRowBranchId(row) === sourceBranchId) &&
          (!readStrictWarehouseId(row) || sourceWarehouseIds.has(readStrictWarehouseId(row))) &&
          (readStrictRowBranchId(row) === sourceBranchId || sourceWarehouseIds.has(readStrictWarehouseId(row)))).toArray()
      ]);
      const stockQty = sourceStock.reduce((sum, row) => sum + Number(row.quantity ?? 0), 0);
      if (!product || readStrictRowTenantId(product) !== scope.tenantId ||
          !Number.isFinite(stockQty) || requestedQty > stockQty) {
        throw new Error("FAIL_CLOSED: SOURCE_WAREHOUSE_STOCK_UNVERIFIED");
      }
      validatedItems.push({ ...item, batchId, batchNumber, expiryDate: item.expiryDate });
    }
    const res = await UnifiedBusinessWorkflowOrchestrator.processStockTransferCreate({
      sourceBranchId, targetBranchId, sourceWarehouseId, targetWarehouseId,
      notes: username ? reason + " (" + username + ")" : reason,
      items: validatedItems
    });
    return res.transferId;
  }
  /**
   * Retrieve all inter-branch stock transfers
   */
  static async getTransfers(): Promise<any[]> {
    let scope: { tenantId: string; branchIds: string[] };
    try { scope = this.getTrustedBranchScope(); } catch { return []; }
    const authorized = new Set(scope.branchIds);
    const [records, branchRows] = await Promise.all([
      db.branchTransfers.filter(item => readStrictRowTenantId(item) === scope.tenantId &&
        authorized.has(String(item.sourceBranchId || "")) && authorized.has(String(item.targetBranchId || ""))).toArray(),
      db.branches.filter(branch => readStrictRowTenantId(branch) === scope.tenantId && authorized.has(branch.id)).toArray()
    ]);
    return records
      .map(item => {
        const src = branchRows.find(branch => branch.id === item.sourceBranchId);
        const dst = branchRows.find(branch => branch.id === item.targetBranchId);
        if (!src || !dst) return null;
        return { ...item, sourceName: src.name, targetName: dst.name };
      }).filter(Boolean);
  }
  static async getTransferDetails(transferId: string): Promise<{ transfer: any; items: any[] }> {
    const scope = this.getTrustedBranchScope();
    const rawTransfer = await db.branchTransfers.get(transferId);
    if (!rawTransfer || readStrictRowTenantId(rawTransfer) !== scope.tenantId ||
        !scope.branchIds.includes(String(rawTransfer.sourceBranchId || "")) ||
        !scope.branchIds.includes(String(rawTransfer.targetBranchId || ""))) throw new Error("FAIL_CLOSED: TRANSFER_NOT_FOUND_OR_NOT_AUTHORIZED");
    const [src, dst] = await Promise.all([
      this.requireAuthorizedBranch(rawTransfer.sourceBranchId, scope), this.requireAuthorizedBranch(rawTransfer.targetBranchId, scope)
    ]);
    const [rawItems, productRows] = await Promise.all([
      db.branchTransferItems.where("transferId").equals(transferId).toArray(), db.products.toArray()
    ]);
    const products = productRows.filter(product => readStrictRowTenantId(product) === scope.tenantId);
    const items = rawItems.map(item => {
      const product = products.find(candidate => candidate.id === item.productId);
      return { ...item, productName: product ? product.name : "منتج غير معروف", barcode: product ? product.barcode : "-" };
    });
    return { transfer: { ...rawTransfer, sourceName: src.name, targetName: dst.name }, items };
  }

  /**
   * Updates state transition workflows for transfers
   */
  static async updateTransferStatus(
    transferId: string,
    newStatus: TransferStatus,
    updatedBy: string,
    receivedQuantities?: Record<string, number>
  ): Promise<void> {
    await UnifiedBusinessWorkflowOrchestrator.processStockTransferStatusUpdate({
      transferId,
      newStatus,
      updatedBy,
      receivedQuantities
    });
  }

  /**
   * AI INVENTORY FOUNDATION GENERATORS
   * Forecasts demand, pre-allocates, and highlights low stock alerts mathematically
   */
  private static getAuthorizedBranchIds(_sessionBranchId?: string | null): string[] {
    try { return this.getTrustedBranchScope().branchIds; } catch { return []; }
  }
  static getAuthorizedBranchIdsForCurrentSession(): string[] { return this.getAuthorizedBranchIds(); }

  /**
   * AI INVENTORY FOUNDATION GENERATORS
   * Stock quantities are sourced exclusively from tenant-scoped warehouseStock.
   */
  static async generateAIInventoryPredictions(branchId: string): Promise<{
    lowStockPredictions: any[];
    demandForecasts: any[];
    autoReorders: any[];
  }> {
    const emptyResult = { lowStockPredictions: [], demandForecasts: [], autoReorders: [] };
    const session = TokenProvider.getCurrentSession();
    const activeTenantId = typeof session?.tenantId === "string" ? session.tenantId.trim() : "";
    const requestedBranchId = typeof branchId === "string" ? branchId.trim() : "";
    const authorizedBranchIds = this.getAuthorizedBranchIds(session?.branchId);

    if (
      !activeTenantId ||
      !requestedBranchId ||
      !authorizedBranchIds.includes(requestedBranchId)
    ) {
      return emptyResult;
    }

    const [allProducts, allWarehouseStock, allBranchInventory] = await Promise.all([
      db.products.toArray(),
      db.warehouseStock.toArray(),
      db.branchInventory.toArray()
    ]);

    const productById = new Map<string, any>();
    for (const product of allProducts) {
      const tenantId = readStrictRowTenantId(product);
      if (typeof tenantId === "string" && tenantId.trim() === activeTenantId) {
        productById.set(product.id, product);
      }
    }

    const tenantWarehouseRows = allWarehouseStock.filter(row => {
      return readStrictRowTenantId(row) === activeTenantId;
    });
    const stockByProduct = computeWarehouseStockByProduct(
      tenantWarehouseRows as unknown as Record<string, unknown>[],
      activeTenantId,
      requestedBranchId
    );

    // branchInventory contributes reorder metadata only; its stockQuantity is never read.
    const reorderMetadataByProduct = new Map<string, { reorderPoint: number; reorderQuantity: number }>();
    for (const entry of allBranchInventory) {
      const tenantId = readStrictRowTenantId(entry);
      const entryBranchId = readStrictRowBranchId(entry);
      if (
        typeof tenantId !== "string" ||
        tenantId.trim() !== activeTenantId ||
        typeof entryBranchId !== "string" ||
        entryBranchId.trim() !== requestedBranchId
      ) continue;

      const reorderPoint = Number(entry.reorderPoint);
      const reorderQuantity = Number(entry.reorderQuantity);
      reorderMetadataByProduct.set(entry.productId, {
        reorderPoint: Number.isFinite(reorderPoint) && reorderPoint >= 0 ? reorderPoint : 0,
        reorderQuantity: Number.isFinite(reorderQuantity) && reorderQuantity > 0 ? reorderQuantity : 50
      });
    }

    const lowStockPredictions: any[] = [];
    const autoReorders: any[] = [];
    for (const [productId, currentStock] of stockByProduct.entries()) {
      const product = productById.get(productId);
      if (!product) continue;
      const metadata = reorderMetadataByProduct.get(productId) || {
        reorderPoint: 0,
        reorderQuantity: 50
      };
      const cost = Number(product.cost ?? 0);
      const safeCost = Number.isFinite(cost) ? cost : 0;

      if (currentStock <= metadata.reorderPoint + 5) {
        lowStockPredictions.push({
          productId,
          productName: product.name || "منتج غير معروف",
          stockQuantity: currentStock,
          reorderPoint: metadata.reorderPoint,
          daysToStockout: Math.max(1, Math.floor(currentStock / 1.5)),
          probability: currentStock <= metadata.reorderPoint ? 0.95 : 0.70,
          recommendation: currentStock <= metadata.reorderPoint ? "إعادة طلب فوري" : "مراقبة مستوى التخزين"
        });
      }

      if (currentStock <= metadata.reorderPoint) {
        autoReorders.push({
          productId,
          productName: product.name || "منتج غير معروف",
          minStockRequired: metadata.reorderPoint,
          currentStock,
          suggestedReorderQuantity: metadata.reorderQuantity,
          estimatedCost: Number((safeCost * metadata.reorderQuantity).toFixed(2)),
          priority: currentStock <= metadata.reorderPoint / 2 ? "HIGH" : "MEDIUM"
        });
      }
    }

    return {
      lowStockPredictions,
      demandForecasts: [],
      autoReorders
    };
  }

  /**
   * Reports calculation based on branch levels
   */
  static async getBranchScopedReports(branchId: string | "ALL"): Promise<{
    inventoryValue: number;
    totalSales: number;
    totalProfit: number;
    lowStockCount: number;
    itemsProcessed: number;
  }> {
    const emptyMetrics = {
      inventoryValue: 0,
      totalSales: 0,
      totalProfit: 0,
      lowStockCount: 0,
      itemsProcessed: 0
    };
    const session = TokenProvider.getCurrentSession();
    const activeTenantId = typeof session?.tenantId === "string" ? session.tenantId.trim() : "";
    const authorizedBranchIds = this.getAuthorizedBranchIds(session?.branchId);
    const requestedBranchId = branchId === "ALL"
      ? "ALL"
      : (typeof branchId === "string" ? branchId.trim() : "");

    // Fail closed before touching tenant data when identity or branch scope is unavailable.
    if (!activeTenantId || authorizedBranchIds.length === 0) return emptyMetrics;
    if (requestedBranchId !== "ALL" && !authorizedBranchIds.includes(requestedBranchId)) {
      return emptyMetrics;
    }

    const targetBranchIds = requestedBranchId === "ALL"
      ? authorizedBranchIds
      : [requestedBranchId];
    const allowedBranchSet = new Set(targetBranchIds);

    const [allProducts, allInvoices, allWarehouseStock, allBranchInventory] = await Promise.all([
      db.products.toArray(),
      db.invoices.toArray(),
      db.warehouseStock.toArray(),
      db.branchInventory.toArray()
    ]);

    const products = allProducts.filter(product => readStrictRowTenantId(product) === activeTenantId);
    const productById = new Map<string, any>();
    for (const product of products) productById.set(product.id, product);

    // Read reorderPoint metadata only from the authorized tenant/branch records.
    const reorderPointMap = new Map<string, number>();
    for (const entry of allBranchInventory) {
      if (readStrictRowTenantId(entry) !== activeTenantId) continue;
      const entryBranchId = readStrictRowBranchId(entry);
      if (!allowedBranchSet.has(entryBranchId)) continue;
      const reorderPoint = Number((entry as any).reorderPoint);
      if (Number.isFinite(reorderPoint)) {
        reorderPointMap.set(`${entryBranchId}::${entry.productId}`, reorderPoint);
      }
    }

    const tenantWarehouseRows = allWarehouseStock.filter(row =>
      readStrictRowTenantId(row) === activeTenantId && allowedBranchSet.has(readStrictRowBranchId(row))
    );

    let inventoryValue = 0;
    let lowStockCount = 0;
    let itemsProcessed = 0;

    for (const targetBranchId of targetBranchIds) {
      const stockByProduct = computeWarehouseStockByProduct(
        tenantWarehouseRows as unknown as Record<string, unknown>[],
        activeTenantId,
        targetBranchId
      );
      for (const [productId, quantity] of stockByProduct.entries()) {
        itemsProcessed++;
        const product = productById.get(productId);
        if (!product) continue;
        const cost = Number(product.cost ?? 0);
        if (Number.isFinite(cost)) inventoryValue += quantity * cost;
        const reorderPoint =
          reorderPointMap.get(`${targetBranchId}::${productId}`) ??
          Number(product.reorderPoint ?? product.minStock ?? 0);
        if (Number.isFinite(reorderPoint) && quantity <= reorderPoint) lowStockCount++;
      }
    }

    let totalSales = 0;
    const totalProfit = 0;
    const targetInvoices = allInvoices.filter(invoice => {
      if (readStrictRowTenantId(invoice) !== activeTenantId) return false;
      if (invoice.status !== "POSTED") return false;
      if (invoice.type !== "SALE" && invoice.type !== "SALE_RETURN") return false;
      return allowedBranchSet.has(readStrictRowBranchId(invoice));
    });

    for (const invoice of targetInvoices) {
      const amount = Number(invoice.totalAmount ?? 0);
      if (!Number.isFinite(amount)) continue;
      totalSales += invoice.type === "SALE_RETURN" ? -Math.abs(amount) : amount;
    }

    return {
      inventoryValue: Number(inventoryValue.toFixed(2)),
      totalSales: Number(totalSales.toFixed(2)),
      totalProfit: Number(totalProfit.toFixed(2)),
      lowStockCount,
      itemsProcessed
    };
  }
}
