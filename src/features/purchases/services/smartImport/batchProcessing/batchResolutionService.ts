// src/features/purchases/services/smartImport/batchProcessing/batchResolutionService.ts
import { db } from '@/core/db';
import { 
  BatchProcessingSession, 
  BatchApplyContext, 
  CanonicalResolutionResult, 
  BatchProcessingStatus, 
  SupplierResolutionAction, 
  ProductResolutionAction 
} from './types';
import { BatchDecisionValidator } from './batchDecisionValidator';
import { BatchIdempotencyService } from './batchIdempotencyService';
import { BatchSessionService } from './batchSessionService';
import { InvoiceItem, Product, Supplier } from '@/types';
import { normalizeToISODate } from '@/utils/expiryUtils';
import { AliasLearningService, AliasLearningSummary } from '../aliasLearning';
import { auditLogService } from '@/services/audit/auditLog';
import { normalizeScopeId, resolveTrustedSessionScope } from '@/core/security/trustedScope';
import { useAuthStore } from '@/store/authStore';

function assertSmartImportPermission(permission: string): void {
  const auth = useAuthStore.getState();
  if (!auth.isAuthenticated || !auth.permissionsLoaded || !auth.hasPermission(permission)) {
    throw new Error(`SMART_IMPORT_PERMISSION_DENIED: ${permission}`);
  }
}

function assertTrustedBatchContext(session: BatchProcessingSession, context: BatchApplyContext) {
  const scope = resolveTrustedSessionScope({ requireAuth: true, requireBranch: true });
  if (normalizeScopeId(session.tenantId) !== scope.tenantId || normalizeScopeId(context.tenantId) !== scope.tenantId) {
    throw new Error('CROSS_TENANT_VIOLATION: Smart import batch tenant does not match the authenticated session.');
  }
  if (normalizeScopeId(session.branchId) !== scope.branchId || normalizeScopeId(context.branchId) !== scope.branchId) {
    throw new Error('BRANCH_CONTEXT_MISMATCH: Smart import batch branch does not match the authenticated session.');
  }
  if (normalizeScopeId(session.userId) !== scope.userId || normalizeScopeId(context.userId) !== scope.userId) {
    throw new Error('FAIL_CLOSED: TRUSTED_USER_CONTEXT_REQUIRED: Smart import batch owner does not match the authenticated user.');
  }
  return { tenantId: scope.tenantId, branchId: scope.branchId, userId: scope.userId };
}

export class BatchResolutionService {
  /**
   * Applies the batch session atomically to master data and generates invoice items
   */
  static async applyBatch(
    session: BatchProcessingSession,
    context: BatchApplyContext
  ): Promise<CanonicalResolutionResult> {
    const startTime = Date.now();
    const { tenantId, branchId, userId } = assertTrustedBatchContext(session, context);
    assertSmartImportPermission('purchases.invoice.create');
    if (session.supplierDecision?.action === SupplierResolutionAction.CREATE_NEW) assertSmartImportPermission('partners.supplier.create');
    if (session.productDecisions.some(product => !product.isSkipped && product.action === ProductResolutionAction.CREATE_NEW)) {
      assertSmartImportPermission('inventory.product.create');
    }
    const idempotencyKey = context.idempotencyKey;

    // 1. Check Idempotency Cache
    const payloadHash = BatchIdempotencyService.hashPayload(session);
    const existingCheck = BatchIdempotencyService.getExecution(tenantId, idempotencyKey, payloadHash);

    if (existingCheck.exists) {
      if (existingCheck.mismatch) {
        throw new Error(`[IDEMPOTENCY_CONFLICT] مفتاح الإجراء (${idempotencyKey}) تم استخدامه مسبقاً مع جلسة استيراد مختلفة`);
      }
      if (existingCheck.result) {
        return existingCheck.result;
      }
    }

    // 2. Fetch scoped master data for validation
    let existingSuppliers: Supplier[] = (context.masterData?.suppliers || []).filter(s => s.Is_Active !== false && (s as any).tenantId === tenantId);
    let existingProducts: Product[] = (context.masterData?.products || []).filter(p => p.Is_Active !== false && (p as any).tenantId === tenantId);

    if (existingSuppliers.length === 0) {
      try {
        if (db.suppliers && typeof db.suppliers.toArray === 'function') {
          const allSuppliers = await db.suppliers.toArray();
          existingSuppliers = allSuppliers.filter(s => s.Is_Active !== false && (s as any).tenantId === tenantId);
        }
      } catch (error) {
        throw new Error('SMART_IMPORT_MASTER_DATA_READ_FAILED: unable to load tenant suppliers.', { cause: error });
      }
    }

    if (existingProducts.length === 0) {
      try {
        if (db.products && typeof db.products.toArray === 'function') {
          const allProducts = await db.products.toArray();
          existingProducts = allProducts.filter(p => p.Is_Active !== false && (p as any).tenantId === tenantId);
        }
      } catch (error) {
        throw new Error('SMART_IMPORT_MASTER_DATA_READ_FAILED: unable to load tenant products.', { cause: error });
      }
    }

    // 3. Strict Pre-Application Validation
    const validation = BatchDecisionValidator.validate(session, {
      tenantId,
      branchId,
      existingProducts,
      existingSuppliers
    });

    if (!validation.canApply) {
      const errorMsg = validation.errors.map(e => e.message).join(' | ');
      throw new Error(`[VALIDATION_FAILED] تعذر تطبيق الاستيراد بسبب وجود قرارات غير مكتملة أو غير صالحة: ${errorMsg}`);
    }

    // 4. Atomic Execution Unit
    let createdSupplier: Supplier | undefined = undefined;
    const createdProducts: Product[] = [];
    const createdAliases: Array<{ sourceName: string; targetId: string; targetName: string }> = [];
    const invoiceItems: InvoiceItem[] = [];

    let appliedSupplierId = '';
    let appliedSupplierName = '';

    const executeUnit = async (tx: any) => {
      if (!tx || typeof tx.table !== 'function') throw new Error('SMART_IMPORT_TRANSACTION_REQUIRED: a scoped Dexie transaction is required.');
      const supplierTable = tx.table('suppliers');
      const productTable = tx.table('products');
      const auditTable = tx.table('auditLogs');
      const writeAudit = async (action: string, target_type: string, target_id: string, details: string) => {
        await auditTable.add({ id: db.generateId('LOG'), timestamp: new Date().toISOString(), user_id: userId, action, target_type, target_id, details });
      };
      // Step A: Supplier Resolution
      const supDecision = session.supplierDecision;
      if (supDecision.action === SupplierResolutionAction.CREATE_NEW) {
        const newSupName = (supDecision.newSupplierData?.name || supDecision.importedSupplierName || 'مورد مستورد جديد').trim();
        const newSupId = `SUP-${Date.now()}-${Math.random().toString(36).substring(2, 5)}`;
        
        createdSupplier = {
          id: newSupId,
          Supplier_ID: newSupId,
          Supplier_Name: newSupName,
          Phone: supDecision.newSupplierData?.phone || '',
          Address: supDecision.newSupplierData?.address || '',
          taxNumber: supDecision.newSupplierData?.taxNumber || '',
          balance: 0,
          openingBalance: 0,
          Is_Active: true,
          Created_At: new Date().toISOString()
        };
        (createdSupplier as any).tenantId = tenantId;

        await supplierTable.put(createdSupplier);

        appliedSupplierId = newSupId;
        appliedSupplierName = newSupName;

        await writeAudit('SMART_IMPORT_SUPPLIER_CREATED', 'SUPPLIER', newSupId, `تم إنشاء مورد جديد من الاستيراد الذكي: ${newSupName}`);
      } else if (supDecision.action === SupplierResolutionAction.AUTO_MATCH || supDecision.action === SupplierResolutionAction.LINK_EXISTING) {
        appliedSupplierId = supDecision.matchedSupplierId || '';
        appliedSupplierName = supDecision.matchedSupplierName || supDecision.importedSupplierName;
      }

      // Step B: Products Resolution & Generation
      let itemIdx = 0;
      for (const prod of session.productDecisions) {
        if (prod.isSkipped || prod.action === ProductResolutionAction.SKIP) {
          await writeAudit('SMART_IMPORT_PRODUCT_SKIPPED', 'PRODUCT', prod.importedProductName, `تم تخطي الصنف في الاستيراد الذكي: ${prod.importedProductName}`);
          continue;
        }

        let targetProdId = '';
        let targetProdName = '';
        let barcodeToUse = prod.barcode;

        if (prod.action === ProductResolutionAction.CREATE_NEW) {
          const newName = (prod.newProductData?.name || prod.importedProductName).trim();
          const newId = `PROD-${Date.now()}-${itemIdx}-${Math.random().toString(36).substring(2, 5)}`;
          barcodeToUse = prod.newProductData?.barcode || prod.barcode || '';
          const unitPrice = prod.newProductData?.unitPrice !== undefined ? prod.newProductData.unitPrice : prod.unitPrice;
          const costPrice = prod.newProductData?.costPrice !== undefined ? prod.newProductData.costPrice : prod.unitPrice;

          const newProduct: Product = {
            id: newId,
            name: newName,
            Name: newName,
            barcode: barcodeToUse,
            UnitPrice: unitPrice,
            CostPrice: costPrice,
            price: unitPrice,
            stock: 0,
            StockQuantity: 0,
            categoryName: prod.newProductData?.categoryName || 'General',
            categoryId: prod.newProductData?.categoryId || 'CAT-GEN',
            supplierId: appliedSupplierId || undefined,
            supplierName: appliedSupplierName || undefined,
            Is_Active: true,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };
          (newProduct as any).tenantId = tenantId;

          await productTable.put(newProduct);

          createdProducts.push(newProduct);
          targetProdId = newId;
          targetProdName = newName;

          await writeAudit('SMART_IMPORT_PRODUCT_CREATED', 'PRODUCT', newId, `تم إنشاء صنف جديد عبر الاستيراد الذكي: ${newName}`);
        } else {
          // AUTO_MATCH or LINK_EXISTING
          targetProdId = prod.matchedProductId || '';
          targetProdName = prod.matchedProductName || prod.importedProductName;

          if (prod.importedProductName && prod.matchedProductName && prod.importedProductName !== prod.matchedProductName) {
            createdAliases.push({
              sourceName: prod.importedProductName,
              targetId: targetProdId,
              targetName: targetProdName
            });
          }

          await writeAudit(
            prod.action === ProductResolutionAction.AUTO_MATCH ? 'SMART_IMPORT_PRODUCT_AUTO_MATCHED' : 'SMART_IMPORT_PRODUCT_LINKED',
            'PRODUCT', targetProdId,
            `تم ربط الصنف المستورد (${prod.importedProductName}) بالصنف المسجل (${targetProdName})`
          );
        }

        const normExp = normalizeToISODate(prod.expiryDate || '');
        if (!Number.isFinite(prod.quantity) || prod.quantity <= 0) {
          throw new Error(`SMART_IMPORT_QUANTITY_REVIEW_REQUIRED: أدخل كمية صحيحة للصنف ${prod.importedProductName} في السطر ${prod.sourceRowId} قبل التطبيق.`);
        }
        const lineQty = prod.quantity;
        const linePrice = prod.unitPrice >= 0 ? prod.unitPrice : 0;
        const lineTotal = Math.round(lineQty * linePrice * 100) / 100;

        const invoiceItem: InvoiceItem = {
          id: `item-${Date.now()}-${itemIdx}`,
          productId: targetProdId,
          product_id: targetProdId,
          name: targetProdName,
          productName: targetProdName,
          qty: lineQty,
          quantity: lineQty,
          price: linePrice,
          unitPrice: linePrice,
          sum: lineTotal,
          subtotal: lineTotal,
          expiryDate: normExp,
          notes: prod.notes || (prod.batchNumber ? `تشغيلة: ${prod.batchNumber}` : undefined),
          row_order: itemIdx + 1,
          rowOrder: itemIdx + 1
        };
        if (barcodeToUse) {
          (invoiceItem as any).barcode = barcodeToUse;
        }
        if (prod.batchNumber) {
          (invoiceItem as any).batchNumber = prod.batchNumber;
        }
        if (prod.supplierProductCode) {
          (invoiceItem as any).productCode = prod.supplierProductCode;
        }
        if (prod.itemCode) (invoiceItem as any).itemCode = prod.itemCode;
        if (prod.strength) (invoiceItem as any).strength = prod.strength;
        if (prod.dosageForm) (invoiceItem as any).dosageForm = prod.dosageForm;
        if (prod.agent) (invoiceItem as any).agent = prod.agent;
        if (prod.bonusQty) {
          (invoiceItem as any).bonusQty = prod.bonusQty;
        }
        if (prod.discountPercent) {
          (invoiceItem as any).discountPercent = prod.discountPercent;
        }

        invoiceItems.push(invoiceItem);
        itemIdx++;
      }

    };

    // Master-data creation and audit records are one fail-closed atomic unit.
    // No sequential or in-memory fallback is permitted when persistent storage is unavailable.
    await db.safeTransaction('rw', ['suppliers', 'products', 'auditLogs'], async (tx) => {
      await executeUnit(tx);
    });

    // Alias learning is auxiliary and occurs only after the master-data transaction commits.
    if (createdAliases.length > 0) {
      try {
        const aliasSettingKey = `smart_import_aliases:${tenantId}`;
        const currentAliases = (await db.getSetting?.(aliasSettingKey, {})) || {};
        const updatedAliases = { ...currentAliases };
        createdAliases.forEach(alias => { updatedAliases[alias.sourceName] = alias.targetName; });
        if (typeof db.saveSetting === 'function') await db.saveSetting(aliasSettingKey, updatedAliases);
        else if (typeof (db as any).setSetting === 'function') await (db as any).setSetting(aliasSettingKey, updatedAliases);
      } catch (error) {
        console.warn('[BatchResolutionService] Could not save smart_import_aliases setting:', error);
      }
    }

    // Step D: Structured Multi-Tenant Alias & Catalog Learning Engine (Phase 2.3)
    let aliasSummary: AliasLearningSummary | undefined = undefined;
    try {
      aliasSummary = await AliasLearningService.learnFromBatchSession(session, {
        ...context,
        masterData: {
          products: [...existingProducts, ...createdProducts],
          suppliers: createdSupplier ? [...existingSuppliers, createdSupplier] : existingSuppliers
        }
      });
    } catch (aliasErr) {
      console.warn('[BatchResolutionService] Non-blocking alias learning exception:', aliasErr);
    }

    const executionTimeMs = Date.now() - startTime;
    const appliedInvoiceNumber: string = session.summary.detectedInvoiceNumber || '';
    const appliedDate: string = session.summary.detectedDate || new Date().toISOString().slice(0, 10);

    const resolutionResult: CanonicalResolutionResult = {
      success: true,
      sessionId: session.sessionId,
      tenantId,
      branchId,
      createdSupplier,
      createdSupplierId: createdSupplier ? (createdSupplier as any).id : undefined,
      createdProducts,
      createdProductIds: createdProducts.map(p => (p as any).id || ''),
      createdAliases,
      invoiceItems,
      appliedSupplierId: appliedSupplierId || '',
      appliedSupplierName: appliedSupplierName || session.summary.detectedSupplier || 'مورد غير محدد',
      appliedInvoiceNumber,
      appliedDate,
      executionTimeMs,
      idempotentReplay: false,
      aliasLearningSummary: aliasSummary
    };

    // Record in Idempotency Service
    BatchIdempotencyService.recordExecution(
      tenantId,
      idempotencyKey,
      session.sessionId,
      payloadHash,
      resolutionResult
    );

    // Update Session State to APPLIED
    session.status = BatchProcessingStatus.APPLIED;
    session.appliedAt = new Date().toISOString();
    session.idempotencyKey = idempotencyKey;
    BatchSessionService.refreshSessionState(session);

    await auditLogService.log({
      user_id: userId,
      action: 'SMART_IMPORT_BATCH_APPLIED',
      target_type: 'BATCH_SESSION',
      target_id: session.sessionId,
      details: `تم تطبيق دفعة الاستيراد الذكي (${session.sessionId}) بنجاح. الأصناف المولدة: ${invoiceItems.length}`
    });

    return resolutionResult;
  }
}
