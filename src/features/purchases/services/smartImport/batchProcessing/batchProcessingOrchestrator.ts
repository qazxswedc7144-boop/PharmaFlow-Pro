// src/features/purchases/services/smartImport/batchProcessing/batchProcessingOrchestrator.ts
import { db } from '@/core/db';
import { 
  BatchProcessingSession, 
  BatchApplyContext, 
  CanonicalResolutionResult, 
  DecisionValidationResult,
  SupplierDecision,
  ProductDecision
} from './types';
import { BatchSessionService } from './batchSessionService';
import { BatchDecisionValidator } from './batchDecisionValidator';
import { BatchResolutionService } from './batchResolutionService';
import { ImportAnalysisResult, ImportSourceType } from '../types';
import { normalizeScopeId, resolveTrustedSessionScope } from '@/core/security/trustedScope';
import { Product, Supplier } from '@/types';
import { auditLogService } from '@/services/audit/auditLog';
import { AliasMatchingEngine, PreloadedAliasContext } from '../aliasLearning';

export interface InitializeBatchSessionParams {
  analysis: ImportAnalysisResult;
  sourceType?: ImportSourceType;
  fileName?: string;
  tenantId?: string;
  branchId?: string;
  userId?: string;
}

function resolveBatchSessionScope(params?: { tenantId?: string; branchId?: string; userId?: string }) {
  const scope = resolveTrustedSessionScope({ requireAuth: true, requireBranch: true });
  if (params?.tenantId && normalizeScopeId(params.tenantId) !== scope.tenantId) throw new Error('CROSS_TENANT_VIOLATION: Smart import tenant does not match the authenticated session.');
  if (params?.branchId && normalizeScopeId(params.branchId) !== scope.branchId) throw new Error('BRANCH_CONTEXT_MISMATCH: Smart import branch does not match the authenticated session.');
  if (params?.userId && normalizeScopeId(params.userId) !== scope.userId) throw new Error('FAIL_CLOSED: TRUSTED_USER_CONTEXT_REQUIRED: Smart import user does not match the authenticated session.');
  return scope;
}

function assertBatchSessionMatchesScope(session: BatchProcessingSession, scope: ReturnType<typeof resolveTrustedSessionScope>): void {
  if (normalizeScopeId(session.tenantId) !== scope.tenantId) throw new Error('CROSS_TENANT_VIOLATION: Smart import session tenant no longer matches the authenticated session.');
  if (normalizeScopeId(session.branchId) !== scope.branchId) throw new Error('BRANCH_CONTEXT_MISMATCH: Smart import session branch no longer matches the authenticated session.');
  if (normalizeScopeId(session.userId) !== scope.userId) throw new Error('FAIL_CLOSED: TRUSTED_USER_CONTEXT_REQUIRED: Smart import session owner no longer matches the authenticated user.');
}

export class BatchProcessingOrchestrator {
  /**
   * Initializes a batch processing session from raw smart import analysis
   */
  static async startSession(params: InitializeBatchSessionParams): Promise<BatchProcessingSession> {
    const scope = resolveBatchSessionScope(params);
    const { tenantId, branchId, userId } = scope;

    let existingSuppliers: Supplier[] = [];
    let existingProducts: Product[] = [];
    let learnedAliases: Record<string, string> = {};

    try {
      if (db.suppliers && typeof db.suppliers.toArray === 'function') {
        const all = await db.suppliers.toArray();
        existingSuppliers = all.filter(s => {
          if (s.Is_Active === false) return false;
          return (s as any).tenantId === tenantId;
        });
      }
    } catch (error) {
      throw new Error('SMART_IMPORT_MASTER_DATA_READ_FAILED: unable to load tenant suppliers.', { cause: error });
    }

    try {
      if (db.products && typeof db.products.toArray === 'function') {
        const all = await db.products.toArray();
        existingProducts = all.filter(p => {
          if (p.Is_Active === false) return false;
          return (p as any).tenantId === tenantId;
        });
      }
    } catch (error) {
      throw new Error('SMART_IMPORT_MASTER_DATA_READ_FAILED: unable to load tenant products.', { cause: error });
    }

    try {
      if (db.getSetting) {
        learnedAliases = (await db.getSetting(`smart_import_aliases:${tenantId}`, {})) || {};
      }
    } catch {
      learnedAliases = {};
    }

    let preloadedAliasContext: PreloadedAliasContext | undefined = undefined;
    try {
      preloadedAliasContext = await AliasMatchingEngine.preloadBatchContext(
        tenantId,
        undefined,
        params.analysis.rows || []
      );
    } catch (err) {
      console.warn('[BatchProcessingOrchestrator] Could not preload alias context:', err);
    }

    const session = BatchSessionService.createSession(params.analysis, {
      tenantId,
      branchId,
      userId,
      sourceType: params.sourceType,
      fileName: params.fileName,
      existingSuppliers,
      existingProducts,
      learnedAliases,
      preloadedAliasContext
    });

    await auditLogService.log({
      user_id: userId,
      action: 'SMART_IMPORT_BATCH_CREATED',
      target_type: 'BATCH_SESSION',
      target_id: session.sessionId,
      details: `تم إنشاء جلسة معالجة دفعية (${session.sessionId}) لعدد ${session.productDecisions.length} صنف`
    });

    return session;
  }

  /**
   * Updates the supplier decision in the session
   */
  static updateSupplier(session: BatchProcessingSession, update: Partial<SupplierDecision>): BatchProcessingSession {
    return BatchSessionService.updateSupplierDecision(session, update);
  }

  /**
   * Updates an individual product decision in the session
   */
  static updateProduct(
    session: BatchProcessingSession,
    sourceRowId: number,
    update: Partial<ProductDecision>
  ): BatchProcessingSession {
    return BatchSessionService.updateProductDecision(session, sourceRowId, update);
  }

  /**
   * Applies a bulk action across products in the session
   */
  static applyBulkAction(
    session: BatchProcessingSession,
    action: 'APPROVE_ALL_MATCHED' | 'CREATE_ALL_NEW' | 'SKIP_UNRESOLVED' | 'SKIP_SELECTED' | 'CREATE_SELECTED',
    selectedRowIds?: number[]
  ): BatchProcessingSession {
    return BatchSessionService.applyBulkAction(session, action, selectedRowIds);
  }

  /**
   * Validates the session state against database master data
   */
  static async validateSession(session: BatchProcessingSession): Promise<DecisionValidationResult> {
    const scope = resolveBatchSessionScope();
    assertBatchSessionMatchesScope(session, scope);
    const { tenantId, branchId } = scope;

    let existingSuppliers: Supplier[] = [];
    let existingProducts: Product[] = [];

    try {
      if (db.suppliers && typeof db.suppliers.toArray === 'function') {
        const all = await db.suppliers.toArray();
        existingSuppliers = all.filter(s => {
          if (s.Is_Active === false) return false;
          return (s as any).tenantId === tenantId;
        });
      }
    } catch (error) {
      throw new Error('SMART_IMPORT_MASTER_DATA_READ_FAILED: unable to load tenant suppliers.', { cause: error });
    }

    try {
      if (db.products && typeof db.products.toArray === 'function') {
        const all = await db.products.toArray();
        existingProducts = all.filter(p => {
          if (p.Is_Active === false) return false;
          return (p as any).tenantId === tenantId;
        });
      }
    } catch (error) {
      throw new Error('SMART_IMPORT_MASTER_DATA_READ_FAILED: unable to load tenant products.', { cause: error });
    }

    return BatchDecisionValidator.validate(session, {
      tenantId,
      branchId,
      existingProducts,
      existingSuppliers
    });
  }

  /**
   * Applies the batch atomically
   */
  static async applyBatchSession(
    session: BatchProcessingSession,
    customIdempotencyKey?: string
  ): Promise<CanonicalResolutionResult> {
    const scope = resolveBatchSessionScope();
    assertBatchSessionMatchesScope(session, scope);
    const { tenantId, branchId, userId } = scope;

    const idempotencyKey = customIdempotencyKey || `IDEM-${session.sessionId}-${Date.now()}`;

    const context: BatchApplyContext = {
      tenantId,
      branchId,
      userId,
      idempotencyKey
    };

    return await BatchResolutionService.applyBatch(session, context);
  }

  /**
   * Cancels a batch processing session
   */
  static async cancelSession(sessionId: string): Promise<BatchProcessingSession | undefined> {
    const scope = resolveBatchSessionScope();
    const activeSession = BatchSessionService.getSession(sessionId);
    if (!activeSession) return undefined;
    assertBatchSessionMatchesScope(activeSession, scope);

    const cancelled = BatchSessionService.cancelSession(sessionId);
    if (cancelled) {
      await auditLogService.log({
        user_id: scope.userId,
        action: 'SMART_IMPORT_BATCH_CANCELLED',
        target_type: 'BATCH_SESSION',
        target_id: sessionId,
        details: `تم إلغاء جلسة الاستيراد الذكي (${sessionId})`
      });
    }
    return cancelled;
  }
}
