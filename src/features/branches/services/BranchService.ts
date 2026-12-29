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

export class BranchService {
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
   * Retrieves all branches
   */
  static async getBranches(): Promise<Branch[]> {
    const isOnline = typeof navigator !== "undefined" && navigator.onLine;
    if (isOnline) {
      const response = await unifiedTransport.get<any>("/api/organization/branches");
      if (!response?.success || !Array.isArray(response.data)) {
        throw new Error("تعذر تحميل الفروع المعتمدة من الخادم");
      }

      const cached = await db.branches.toArray();
      const branches = response.data.map((remote: any) => {
        const local = cached.find(item => item.id === remote.id);
        // Membership proofs are local trust metadata owned exclusively by activeBranchRegistry.
        const {
          verifiedUserIds: _remoteVerifiedUserIds,
          verifiedForUserId: _remoteVerifiedForUserId,
          ...trustedRemote
        } = remote;
        return {
          ...local,
          ...trustedRemote,
          ...(Array.isArray((local as any)?.verifiedUserIds)
            ? { verifiedUserIds: (local as any).verifiedUserIds }
            : {}),
          ...((local as any)?.verifiedForUserId
            ? { verifiedForUserId: (local as any).verifiedForUserId }
            : {}),
          address: remote.location || local?.address || "",
          managerName: local?.managerName || "",
          workingHours: local?.workingHours || "08:00 ص - 12:00 م",
          allowedDiscount: local?.allowedDiscount ?? 5,
          isMain: local?.isMain ?? false,
          status: local?.status || "ONLINE",
          createdAt: local?.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString()
        } as Branch;
      });
      if (branches.length > 0) await db.branches.bulkPut(branches);
      return branches;
    }

    // Offline reads use only the last server-synchronized Dexie cache.
    // Never seed demo branches into a real tenant's branch list.
    return db.branches.toArray();
  }

  /**
   * Retrieves real calculated metrics for all branches in single pass
   */
  static async getAllBranchMetrics(): Promise<Record<string, BranchMetrics>> {
    const branches = await this.getBranches();
    const branchInvs = await db.branchInventory.toArray();
    const products = await db.products.toArray();
    const invoices = await db.invoices.toArray();

    // Map products cost
    const productCostMap = new Map<string, number>();
    products.forEach(p => {
      productCostMap.set(p.id, parseFloat((p.cost as any) || 0));
    });

    // Start of today in local date
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayTimestamp = today.getTime();

    const metricsMap: Record<string, BranchMetrics> = {};

    for (const b of branches) {
      const invsForBranch = branchInvs.filter(i => i.branchId === b.id);
      
      let invValue = 0;
      let lowStock = 0;

      for (const item of invsForBranch) {
        const unitCost = productCostMap.get(item.productId) || 0;
        invValue += (item.stockQuantity || 0) * unitCost;
        if ((item.stockQuantity || 0) <= (item.reorderPoint || 0)) {
          lowStock++;
        }
      }

      // Today's invoices for this branch
      const todayInvoices = invoices.filter(inv => {
        if (inv.type !== "SALE" || inv.status === "CANCELLED") return false;
        const invTime = new Date(inv.date || inv.createdAt || inv.created_at || '').getTime();
        const isToday = !isNaN(invTime) && invTime >= todayTimestamp;
        if (!isToday) return false;
        // If invoice has branchId, match exactly; otherwise if it is main branch, include
        return inv.branchId === b.id || (!inv.branchId && (b.isMain || b.code === "BRH-MAIN"));
      });

      const todaySalesTotal = todayInvoices.reduce((acc, inv) => {
        return acc + parseFloat((inv.totalAmount as any) || (inv.total as any) || 0);
      }, 0);

      const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
      const status: 'ONLINE' | 'OFFLINE' | 'SYNCING' | 'DEGRADED' = !isOnline 
        ? 'OFFLINE' 
        : (b.status || 'ONLINE');

      metricsMap[b.id] = {
        branchId: b.id,
        salesToday: parseFloat(todaySalesTotal.toFixed(2)),
        salesTodayCount: todayInvoices.length,
        inventoryValue: parseFloat(invValue.toFixed(2)),
        lowStockCount: lowStock,
        totalProductsCount: invsForBranch.length,
        syncStatus: status,
      };
    }

    return metricsMap;
  }

  /**
   * Save or Update a Branch
   */
  static async saveBranch(branch: Partial<Branch>): Promise<string> {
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
    if (!serverResponse?.success || (isNew && !serverResponse.data?.id)) {
      throw new Error(serverResponse?.error || "فشل حفظ بيانات الفرع على الخادم");
    }
    if (isNew) {
      payload.id = serverResponse.data.id;
      id = serverResponse.data.id;
    }

    // If marked as isMain, clear isMain on other branches
    if (payload.isMain) {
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
      (payload as any).verifiedUserIds = (existingBranch as any).verifiedUserIds;
    }
    if ((existingBranch as any)?.verifiedForUserId) {
      (payload as any).verifiedForUserId = (existingBranch as any).verifiedForUserId;
    }
    await db.branches.put(payload);

    await AuditService.log({
      action: isNew ? 'CREATE' : 'EDIT',
      module: 'SETTINGS',
      transactionUuid: id,
      recordId: id,
      after: payload
    });

    await ProjectionEventBus.publish(isNew ? 'BRANCH_CREATED' : 'BRANCH_UPDATED', id, { branch: payload });
    this.triggerReplication(isNew ? "BranchCreated" : "BranchUpdated", payload);
    return id;
  }

  /**
   * Retrieves specific branch settings or creates standard ones
   */
  static async getBranchSettings(branchId: string): Promise<BranchSettings> {
    let settings = await db.branchSettings.where("branchId").equals(branchId).first();
    if (!settings) {
      settings = {
        id: `SET-${Date.now()}`,
        branchId,
        minStockLevelAlert: true,
        autoReorderTargetDays: 30,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await db.branchSettings.add(settings);
    }
    return settings;
  }

  /**
   * Updates specific branch settings
   */
  static async saveBranchSettings(settings: BranchSettings): Promise<void> {
    settings.updatedAt = new Date().toISOString();
    await db.branchSettings.put(settings);

    await AuditService.log({
      action: 'EDIT',
      module: 'SETTINGS',
      transactionUuid: settings.id,
      recordId: settings.id,
      after: settings
    });

    await ProjectionEventBus.publish('BRANCH_SETTINGS_UPDATED', settings.branchId, { settings });
    this.triggerReplication("BranchSettingsUpdated", settings);
  }

  /**
   * Get specific branch inventory stock lists
   */
  static async getBranchInventory(branchId: string): Promise<any[]> {
    const inventoryList = await db.branchInventory.where("branchId").equals(branchId).toArray();
    const products = await db.products.toArray();
    
    // Map with product details
    return inventoryList.map(inv => {
      const prod = products.find(p => p.id === inv.productId);
      return {
        ...inv,
        productName: prod ? prod.name : "منتج غير معروف",
        barcode: prod ? prod.barcode : "-",
        cost: prod ? parseFloat((prod.cost as any) || 0) : 0,
        price: prod ? parseFloat((prod.price as any) || 0) : 0,
      };
    });
  }

  /**
   * Saves or updates an item stock in specific branch inventory
   */
  static async updateBranchStock(branchId: string, productId: string, changeQty: number): Promise<void> {
    let invRecord = await db.branchInventory
      .where("[branchId+productId]")
      .equals([branchId, productId])
      .first();

    const now = new Date().toISOString();
    if (!invRecord) {
      invRecord = {
        id: `INV-${Date.now()}-${productId}`,
        branchId,
        productId,
        stockQuantity: Math.max(0, changeQty),
        reorderPoint: 10,
        reorderQuantity: 50,
        createdAt: now,
        updatedAt: now,
      };
      await db.branchInventory.add(invRecord);
    } else {
      invRecord.stockQuantity = Math.max(0, invRecord.stockQuantity + changeQty);
      invRecord.updatedAt = now;
      await db.branchInventory.put(invRecord);
    }

    this.triggerReplication("InventoryUpdated", {
      productId,
      qty: changeQty,
      branchId,
    });
  }

  /**
   * Initiate dynamic Stock Transference between Branches safely
   */
  static async createTransfer(
    sourceBranchId: string,
    targetBranchId: string,
    items: { productId: string; qty: number; batchNumber?: string; expiryDate?: string }[],
    reason: string,
    username: string
  ): Promise<string> {
    const res = await UnifiedBusinessWorkflowOrchestrator.processStockTransferCreate({
      sourceBranchId,
      targetBranchId,
      notes: username ? `${reason} (${username})` : reason,
      items
    });
    return res.transferId;
  }

  /**
   * Retrieve all inter-branch stock transfers
   */
  static async getTransfers(): Promise<any[]> {
    const list = await db.branchTransfers.toArray();
    const branches = await db.branches.toArray();
    
    return list.map(item => {
      const src = branches.find(b => b.id === item.sourceBranchId);
      const dst = branches.find(b => b.id === item.targetBranchId);
      return {
        ...item,
        sourceName: src ? src.name : "فرع المصدر",
        targetName: dst ? dst.name : "فرع الوجهة",
      };
    });
  }

  /**
   * Fetch specific Transfer and its structured items
   */
  static async getTransferDetails(transferId: string): Promise<{ transfer: any; items: any[] }> {
    const rawTransfer = await db.branchTransfers.get(transferId);
    if (!rawTransfer) throw new Error("لم يتم العثور على طلب النقل");

    const branches = await db.branches.toArray();
    const src = branches.find(b => b.id === rawTransfer.sourceBranchId);
    const dst = branches.find(b => b.id === rawTransfer.targetBranchId);

    const transfer = {
      ...rawTransfer,
      sourceName: src ? src.name : "فرع المصدر",
      targetName: dst ? dst.name : "فرع الوجهة",
    };

    const rawItems = await db.branchTransferItems.where("transferId").equals(transferId).toArray();
    const products = await db.products.toArray();

    const items = rawItems.map(item => {
      const prod = products.find(p => p.id === item.productId);
      return {
        ...item,
        productName: prod ? prod.name : "منتج غير معروف",
        barcode: prod ? prod.barcode : "-",
      };
    });

    return { transfer, items };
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
  static async generateAIInventoryPredictions(branchId: string): Promise<{
    lowStockPredictions: any[];
    demandForecasts: any[];
    autoReorders: any[];
  }> {
    const branchInvs = await this.getBranchInventory(branchId);
    
    // 1. Prediction on low stock
    const lowStockPredictions = branchInvs
      .filter(item => item.stockQuantity <= item.reorderPoint + 5)
      .map(item => {
        const safetyDays = Math.max(1, Math.floor(item.stockQuantity / 1.5));
        return {
          productId: item.productId,
          productName: item.productName,
          stockQuantity: item.stockQuantity,
          reorderPoint: item.reorderPoint,
          daysToStockout: safetyDays,
          probability: item.stockQuantity <= item.reorderPoint ? 0.95 : 0.70,
          recommendation: item.stockQuantity <= item.reorderPoint ? "إعادة طلب فوري" : "مراقبة مستوى التخزين"
        };
      });

    // Demand forecasting is unavailable until it is backed by verified sales history.
    const demandForecasts: any[] = [];

    // 3. Automated reorder systems
    const autoReorders = branchInvs
      .filter(item => item.stockQuantity <= item.reorderPoint)
      .map(item => {
        const reorderQty = item.reorderQuantity || 50;
        return {
          productId: item.productId,
          productName: item.productName,
          minStockRequired: item.reorderPoint,
          currentStock: item.stockQuantity,
          suggestedReorderQuantity: reorderQty,
          estimatedCost: parseFloat((item.cost * reorderQty).toFixed(2)),
          priority: item.stockQuantity <= item.reorderPoint / 2 ? "HIGH" : "MEDIUM"
        };
      });

    return {
      lowStockPredictions,
      demandForecasts,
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
    const session = TokenProvider.getCurrentSession();
    const activeTenantId = typeof session?.tenantId === "string" ? session.tenantId.trim() : "";

    // Fail closed when tenant scope is missing instead of scanning across tenants.
    if (!activeTenantId) {
      return {
        inventoryValue: 0,
        totalSales: 0,
        totalProfit: 0,
        lowStockCount: 0,
        itemsProcessed: 0
      };
    }

    const readRowTenantId = (row: any): string => {
      const raw = row?.tenantId ?? row?.tenant_id ?? "";
      return typeof raw === "string" ? raw.trim() : "";
    };
    const readRowBranchId = (row: any): string => {
      const raw = row?.branchId ?? row?.branch_id ?? "";
      return typeof raw === "string" ? raw.trim() : "";
    };

    const [allProducts, allInvoices, allWarehouseStock, allBranchInventory] = await Promise.all([
      db.products.toArray(),
      db.invoices.toArray(),
      db.warehouseStock.toArray(),
      db.branchInventory.toArray()
    ]);

    const products = allProducts.filter(p => readRowTenantId(p) === activeTenantId);
    const productById = new Map<string, any>();
    for (const prod of products) {
      productById.set(prod.id, prod);
    }

    // Read reorderPoint metadata scoped by tenant and branch from branchInventory.
    const reorderPointMap = new Map<string, number>();
    for (const entry of allBranchInventory) {
      if (readRowTenantId(entry) !== activeTenantId) continue;
      const entryBranchId = readRowBranchId(entry);
      if (!entryBranchId) continue;
      const rp = Number((entry as any).reorderPoint);
      if (Number.isFinite(rp)) {
        reorderPointMap.set(`${entryBranchId}::${entry.productId}`, rp);
      }
    }

    // warehouseStock is the authoritative source of truth for displayed stock quantities.
    const tenantWarehouseRows = allWarehouseStock.filter(row => readRowTenantId(row) === activeTenantId);
    const targetBranchIds: string[] = branchId === "ALL"
      ? Array.from(
          new Set(
            tenantWarehouseRows
              .map(row => readRowBranchId(row))
              .filter((id): id is string => Boolean(id))
          )
        )
      : [branchId.trim()].filter(Boolean);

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
        const prod = productById.get(productId);
        if (!prod) continue;
        const cost = parseFloat((prod.cost as any) || 0);
        if (Number.isFinite(cost)) {
          inventoryValue += quantity * cost;
        }
        const reorderPoint =
          reorderPointMap.get(`${targetBranchId}::${productId}`) ??
          Number(prod.reorderPoint ?? prod.minStock ?? 0);
        if (Number.isFinite(reorderPoint) && quantity <= reorderPoint) {
          lowStockCount++;
        }
      }
    }

    // Only POSTED SALE and SALE_RETURN invoices scoped to the active tenant and branch are included.
    let totalSales = 0;
    const totalProfit = 0;

    const targetInvoices = allInvoices.filter(inv => {
      if (readRowTenantId(inv) !== activeTenantId) return false;
      if (inv.status !== "POSTED") return false;
      if (inv.type !== "SALE" && inv.type !== "SALE_RETURN") return false;
      if (branchId === "ALL") return true;
      return readRowBranchId(inv) === branchId;
    });

    for (const invoice of targetInvoices) {
      const amt = parseFloat((invoice.totalAmount as any) || 0);
      if (!Number.isFinite(amt)) continue;
      if (invoice.type === "SALE_RETURN") {
        totalSales -= Math.abs(amt);
      } else {
        totalSales += amt;
      }
      // Profit remains unavailable until actual FIFO COGS is calculated.
    }

    return {
      inventoryValue: parseFloat(inventoryValue.toFixed(2)),
      totalSales: parseFloat(totalSales.toFixed(2)),
      totalProfit: parseFloat(totalProfit.toFixed(2)),
      lowStockCount,
      itemsProcessed
    };
  }
}
