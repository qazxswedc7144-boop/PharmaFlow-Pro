import { BusinessWorkflow, WorkflowContext, WorkflowResult } from './workflow.types';
import { WorkflowExecutionError } from './workflowError';
import { WorkflowAuthorization } from './workflowAuthorization';
import { WorkflowValidation } from './workflowValidation';
import { WorkflowHooksRunner } from './workflowHooks';
import { WorkflowResultBuilder } from './workflowResult';
import { WorkflowEventBus } from './workflowEvents';
import { WorkflowRecovery } from './workflowRecovery';
import { ExecutionGuard } from '@/core/integrity/executionGuard';
import { TransactionBoundary } from '@/core/integrity/transactionBoundary';
import { IdempotencyRegistry } from '@/core/integrity/idempotencyRegistry';
import { observabilityService } from '@/core/observability';
import { AuditService } from '@/services/system/AuditService';
import { UsageMeterService } from '@/services/saas/usageMeterService';
import { PeriodLockEngine, type VerifiedPeriodSnapshot } from '@/services/transactions/PeriodLockEngine';

export class WorkflowExecutionPipeline {
  /**
   * Executes a business workflow adhering to the 15-step unified execution boundary.
   */
  public static async run<TInput, TResult>(
    workflow: BusinessWorkflow<TInput, TResult>,
    input: TInput,
    ctx: WorkflowContext
  ): Promise<WorkflowResult<TResult>> {
    const startTime = Date.now();
    let transactionCommitted = false;
    let committedResult!: TResult;
    const postCommitWarnings: string[] = [];
    let syncStatus: 'ENQUEUED' | 'SYNCED' | 'FAILED' | 'LOCAL_ONLY' = 'ENQUEUED';
    const measureNow = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
    const recordStageDurationValue = (stage: string, durationMs: number) => {
      try {
        (observabilityService as any).recordPerformance?.(
          `workflow.stage.${stage}`,
          stage === 'sync_persistence' ? 'SYNC' : 'FINANCIAL_SAVE',
          Math.max(0, durationMs),
          { feature: workflow.id, tenantId: ctx.tenantId },
          { workflow: workflow.id, stage }
        );
      } catch {
        // Measurement must never change the business transaction outcome.
      }
    };
    const recordStageDuration = (stage: string, startedAt: number) =>
      recordStageDurationValue(stage, measureNow() - startedAt);
    const addPostCommitWarning = (step: string, error: unknown) => {
      console.warn(`[WorkflowExecutionPipeline] Post-commit step failed (${step}):`, error);
      postCommitWarnings.push(step);
    };
    const tables = workflow.tables || [
      'invoices', 'invoiceItems', 'products', 'inventoryTransactions',
      'warehouseStock', 'branchInventory', 'medicineBatches',
      'inventory_layers', 'journalEntries', 'journalLines', 'accounts',
      'financialTransactions', 'auditLogs', 'idempotencyKeys', 'projectionEvents'
    ];

    await WorkflowEventBus.emit('WORKFLOW_STARTED', ctx);

    try {
      // Step 2 & 3: Authorization & Hooks
      await WorkflowHooksRunner.runHook(workflow.hooks?.beforeAuthorization, input, ctx, 'beforeAuthorization');
      await WorkflowAuthorization.authorize(workflow, ctx);
      await WorkflowHooksRunner.runHook(workflow.hooks?.afterAuthorization, input, ctx, 'afterAuthorization');

      // Step 5 & 6: Validation & Hooks
      const validationStartedAt = measureNow();
      await WorkflowHooksRunner.runHook(workflow.hooks?.beforeValidation, input, ctx, 'beforeValidation');
      await WorkflowValidation.validate(workflow, input, ctx);
      await WorkflowHooksRunner.runHook(workflow.hooks?.afterValidation, input, ctx, 'afterValidation');
      recordStageDuration('validation', validationStartedAt);

      // Step 8: Before Execute Hook
      await WorkflowHooksRunner.runHook(workflow.hooks?.beforeExecute, input, ctx, 'beforeExecute');

      // Step 9: Idempotency Check & Acquisition
      const idempotencyStartedAt = measureNow();
      if (ctx.idempotencyKey) {
        const payloadFingerprint = JSON.stringify(input ?? {});
        const existing = await IdempotencyRegistry.get(ctx.idempotencyKey, ctx.tenantId);
        if (existing) {
          // Detect payload mismatch on duplicate key
          if (
            existing.fingerprint &&
            existing.fingerprint !== payloadFingerprint &&
            existing.fingerprint !== ctx.idempotencyKey &&
            existing.fingerprint !== 'auto' &&
            existing.fingerprint !== 'legacy'
          ) {
            throw new WorkflowExecutionError(
              'IDEMPOTENCY_PAYLOAD_MISMATCH: تم استخدام مفتاح التكرار هذا سابقاً مع حمولة طلب مختلفة.',
              'IDEMPOTENCY_CONFLICT'
            );
          }

          if (existing.status === 'COMMITTED') {
            const replayData = (existing.responseData || existing.result) as TResult;
            if (replayData) {
              if (workflow.id.toUpperCase() === 'SALE') {
                const isReplayReturn =
                  (replayData as any)?.sale?.isReturn === true ||
                  String((replayData as any)?.sale?.type || '').toUpperCase() === 'RETURN_SALE' ||
                  (input as any)?.isReturn === true;
                try {
                  const [{ DistributedSyncEngine }, { toSaleSyncDTO }] = await Promise.all([
                    import('@/features/sync/sync.engine'),
                    import('@/features/sync/saleSyncDto')
                  ]);
                  const replaySyncOperation = isReplayReturn ? 'CREATE' : workflow.operationType;
                  const replaySyncEntity = isReplayReturn ? 'SALES_RETURN' : 'SALE';
                  const replaySyncPayload = isReplayReturn
                    ? typeof (workflow as any).buildReturnSyncPayload === 'function'
                      ? (workflow as any).buildReturnSyncPayload(replayData, input, ctx)
                      : {
                          id: (replayData as any)?.refId || ctx.workflowId,
                          returnId: (replayData as any)?.refId || ctx.workflowId,
                          ...(typeof replayData === 'object' && replayData !== null ? replayData : {}),
                          isReturn: true
                        }
                    : toSaleSyncDTO(replayData);

                  await DistributedSyncEngine.getInstance().enqueue(
                    replaySyncOperation,
                    replaySyncPayload,
                    replaySyncEntity,
                    ctx.idempotencyKey,
                    { tenantId: ctx.tenantId, branchId: ctx.branchId, requireOutbox: true }
                  );
                  DistributedSyncEngine.getInstance().requestSync().catch(() => {});
                } catch (syncErr: any) {
                  return WorkflowResultBuilder.failure(
                    new WorkflowExecutionError(
                      `SYNC_ENQUEUE_FAILED: committed sale replay has no safely reusable durable queue/outbox pair: ${syncErr?.message || String(syncErr)}`,
                      'SYNC_ENQUEUE_FAILED'
                    ),
                    'SYNC_ENQUEUE_FAILED',
                    ctx
                  );
                }
                return WorkflowResultBuilder.success(replayData, ctx, {
                  warnings: ['تم استرجاع النتيجة بعد التحقق من وجود حدث مزامنة دائم أو إعادة إنشائه بأمان.'],
                  syncStatus: 'ENQUEUED'
                });
              }
              return WorkflowResultBuilder.success(replayData, ctx, {
                warnings: ['تم استرجاع النتيجة من السجل المصادق عليه سابقاً (Idempotent replay)']
              });
            }
          } else if (existing.status === 'PROCESSING') {
            throw new WorkflowExecutionError(
              'العملية قيد المعالجة حالياً من قِبل عملية أخرى. يرجى الانتظار...',
              'IDEMPOTENCY_CONFLICT'
            );
          }
        } else {
          // Durable PROCESSING persistence is a hard precondition for domain execution.
          // If IndexedDB cannot commit and verify this marker, abort before opening
          // the domain transaction; never continue with an in-memory-only key.
          try {
            await IdempotencyRegistry.save({
              key: ctx.idempotencyKey,
              status: 'PROCESSING',
              tenantId: ctx.tenantId,
              branchId: ctx.branchId,
              operationType: ctx.operationType,
              entityType: workflow.id.toUpperCase(),
              fingerprint: payloadFingerprint,
              createdAt: new Date().toISOString()
            });
          } catch (persistenceError: any) {
            throw new WorkflowExecutionError(
              `IDEMPOTENCY_PERSISTENCE_FAILED: workflow aborted before domain execution: ${persistenceError?.message || String(persistenceError)}`,
              'IDEMPOTENCY_PERSISTENCE_FAILED'
            );
          }
        }
      }

      recordStageDuration('idempotency', idempotencyStartedAt);

      // Resolve sync dependencies before opening the IndexedDB transaction.
      // Dynamic imports / non-IDB awaits inside an active Dexie transaction can
      // let IndexedDB auto-commit before the Queue/Outbox writes are reached.
      const saleSyncDependencies = workflow.id.toUpperCase() === 'SALE'
        ? await Promise.all([
            import('@/features/sync/sync.engine'),
            import('@/features/sync/saleSyncDto')
          ])
        : null;

      // Pre-Transaction Authoritative Accounting Period Verification:
      // Must run BEFORE opening the Dexie transaction so HTTP period lookups
      // never execute inside an active IndexedDB transaction (prevents
      // TransactionInactiveError) while preserving strict Fail-Closed enforcement.
      if (typeof workflow.getPeriodCheckDates === 'function') {
        const rawDates = workflow.getPeriodCheckDates(input, ctx) || [];
        const uniqueDates = Array.from(
          new Set(rawDates.filter((d): d is string => typeof d === 'string' && d.trim().length > 0))
        );
        if (uniqueDates.length > 0) {
          const verifiedPeriods: Record<string, VerifiedPeriodSnapshot> = {
            ...((ctx.metadata?.verifiedAccountingPeriods as Record<string, VerifiedPeriodSnapshot> | undefined) || {}),
          };
          for (const dateStr of uniqueDates) {
            verifiedPeriods[dateStr] = await PeriodLockEngine.verifyOpenPeriodForTransaction(
              dateStr,
              ctx.tenantId,
              workflow.name || workflow.operationType
            );
          }
          ctx.metadata = {
            ...(ctx.metadata || {}),
            verifiedAccountingPeriods: verifiedPeriods,
          };
        }
      }

      // Step 9 & 10: ExecutionGuard + TransactionBoundary Execution
      const useLocalExecutionGuard = typeof workflow.localExecutionGuard === 'function'
        ? workflow.localExecutionGuard(input)
        : workflow.localExecutionGuard === true;
      const guardOptions = {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        operation: workflow.operationType,
        entityId: useLocalExecutionGuard
          ? String((input as any)?.product?.id || ctx.idempotencyKey)
          : ctx.idempotencyKey
      };

      const executeDomainTransaction = async (): Promise<TResult> => {
        let syncPersistenceDurationMs: number | null = null;
        const committed = await TransactionBoundary.executeAtomic<TResult>(tables, async (tx?: any) => {
          // Step 11: Execute Domain Steps
          const res = await workflow.executeDomainSteps(input, ctx, tx);

          // SALE (both standard sales and sales returns) persistence and both durable
          // sync records (syncQueue + outbox) share the exact same Dexie transaction.
          if (workflow.id.toUpperCase() === 'SALE') {
            if (!saleSyncDependencies) {
              throw new WorkflowExecutionError(
                'SYNC_ENQUEUE_FAILED: Sale sync dependencies were not initialized before transaction start.',
                'SYNC_ENQUEUE_FAILED'
              );
            }
            const [{ DistributedSyncEngine }, { toSaleSyncDTO }] = saleSyncDependencies;
            const isSalesReturn =
              (res as any)?.sale?.isReturn === true ||
              String((res as any)?.sale?.type || '').toUpperCase() === 'RETURN_SALE' ||
              (input as any)?.isReturn === true;
            const syncOperation = isSalesReturn ? 'CREATE' : workflow.operationType;
            const syncEntity = isSalesReturn ? 'SALES_RETURN' : 'SALE';
            const syncPayload = isSalesReturn
              ? typeof (workflow as any).buildReturnSyncPayload === 'function'
                ? (workflow as any).buildReturnSyncPayload(res, input, ctx)
                : {
                    id: (res as any)?.refId || ctx.workflowId,
                    returnId: (res as any)?.refId || ctx.workflowId,
                    ...(typeof res === 'object' && res !== null ? res : {}),
                    isReturn: true
                  }
              : toSaleSyncDTO(res);

            const syncStartedAt = measureNow();
            const enqueueResult = await DistributedSyncEngine.getInstance().enqueueWithinTransaction(
              syncOperation,
              syncPayload,
              syncEntity,
              ctx.idempotencyKey,
              { tenantId: ctx.tenantId, branchId: ctx.branchId }
            );
            syncPersistenceDurationMs = Math.max(0, measureNow() - syncStartedAt);
            if (!enqueueResult?.mutationId || enqueueResult.idempotencyKey !== ctx.idempotencyKey) {
              throw new WorkflowExecutionError(
                isSalesReturn
                  ? 'SYNC_ENQUEUE_FAILED: Durable sales return queue/outbox acknowledgement is incomplete.'
                  : 'SYNC_ENQUEUE_FAILED: Durable sale queue/outbox acknowledgement is incomplete.',
                'SYNC_ENQUEUE_FAILED'
              );
            }
          }
          return res;
        });

        // Record nested Queue/Outbox persistence only after the IndexedDB transaction
        // commits, so telemetry cannot accidentally join or prolong the Dexie transaction.
        if (syncPersistenceDurationMs !== null) {
          recordStageDurationValue('sync_persistence', syncPersistenceDurationMs);
        }
        // TransactionBoundary resolves only after the IndexedDB transaction commits.
        transactionCommitted = true;
        committedResult = committed;
        // Release local-first UI consumers as soon as Dexie confirms commit.
        // Post-commit audit/projection/sync work must not hold the item-entry UI.
        try {
          ctx.onLocalCommit?.(committed);
        } catch (localCommitCallbackError) {
          addPostCommitWarning('local-commit-callback', localCommitCallbackError);
        }
        return committed;
      };

      // Catalog product creation uses only an in-tab guard; its idempotency and
      // queue/outbox writes remain durable inside the Dexie transaction.
      const localCommitStartedAt = measureNow();
      const domainResult = useLocalExecutionGuard
        ? await ExecutionGuard.executeWithLocalGuard<TResult>(guardOptions, executeDomainTransaction)
        : await ExecutionGuard.executeWithGuard<TResult>(guardOptions, executeDomainTransaction);
      recordStageDuration('local_commit', localCommitStartedAt);
      const postCommitStartedAt = measureNow();

      // Step 12: Mark Idempotency Completed & Invalidate Meter Cache
      if (ctx.idempotencyKey) {
        try {
          await IdempotencyRegistry.updateStatus(ctx.idempotencyKey, 'COMMITTED', domainResult, undefined, ctx.tenantId);
        } catch (idempotencyError) {
          // The domain transaction is already committed: never roll it back or
          // delete its key. The previously persisted PROCESSING marker remains
          // durable and blocks a duplicate until COMMITTED can be reconciled.
          addPostCommitWarning('idempotency-status-update', idempotencyError);
        }
        try {
          UsageMeterService.invalidate();
        } catch (usageMeterError) {
          addPostCommitWarning('usage-meter-invalidation', usageMeterError);
        }
      }

      // Step 13: Audit & Observability
      let auditRef = `AUDIT-${ctx.workflowId}`;
      try {
        await (AuditService.log as any)({
          action: 'CREATE',
          module: workflow.id,
          transactionUuid: ctx.workflowId,
          recordId: ctx.workflowId
        });
      } catch (aErr) {
        console.warn('[WorkflowExecutionPipeline] Audit log failed silently:', aErr);
      }

      try {
        (observabilityService as any).recordMetric?.('workflow.duration_ms', Date.now() - startTime, {
          workflow: workflow.id,
          status: 'success'
        });
      } catch (metricError) {
        addPostCommitWarning('success-metric', metricError);
      }

      // Step 14: Emit the completion event without changing the committed transaction result.
      try {
        await WorkflowEventBus.emit('WORKFLOW_COMPLETED', ctx, {
          result: domainResult
        });
      } catch (eventError) {
        addPostCommitWarning('workflow-completed-event', eventError);
      }

      if (workflow.id.toUpperCase() === 'SALE' || workflow.syncHandledInDomainTransaction === true) {
        // Both SALE (standard sales and sales returns) and domain-atomic workflows
        // already committed their local queue/outbox pair inside the transaction.
        // Dispatch is deliberately fire-and-forget: local business success must
        // never wait for remote synchronization.
        try {
          const { DistributedSyncEngine } = await import('@/features/sync/sync.engine');
          DistributedSyncEngine.getInstance().requestSync().catch((syncError: unknown) => {
            addPostCommitWarning('sync-dispatch-request', syncError);
          });
        } catch (syncDispatchError) {
          addPostCommitWarning('sync-dispatch-request', syncDispatchError);
        }
      } else {
        try {
          const { DistributedSyncEngine } = await import('@/features/sync/sync.engine');
          await DistributedSyncEngine.getInstance().enqueue(
            workflow.operationType,
            {
              id: (domainResult as any)?.refId || ctx.workflowId,
              ...(typeof domainResult === 'object' && domainResult !== null ? domainResult : {}),
              workflowId: ctx.workflowId,
              operationType: workflow.operationType
            },
            workflow.id.toUpperCase(),
            ctx.idempotencyKey,
            { tenantId: ctx.tenantId, branchId: ctx.branchId }
          );
        } catch (syncErr) {
          syncStatus = 'FAILED';
          addPostCommitWarning('sync-enqueue', syncErr);
        }
      }

      // Step 15: After Execute & After Commit Hooks
      try {
        await WorkflowHooksRunner.runHook(workflow.hooks?.afterExecute, domainResult, ctx, 'afterExecute');
        await WorkflowHooksRunner.runHook(workflow.hooks?.afterCommit, domainResult, ctx, 'afterCommit');
      } catch (hookError) {
        addPostCommitWarning('after-commit-hooks', hookError);
      }

      recordStageDuration('post_commit', postCommitStartedAt);
      return WorkflowResultBuilder.success(domainResult, ctx, {
        auditReference: auditRef,
        warnings: postCommitWarnings,
        syncStatus
      });

    } catch (err: any) {
      if (transactionCommitted) {
        // A post-commit exception cannot turn a durable invoice into a failed transaction.
        // Reassert COMMITTED if the exception happened between the transaction and normal status update.
        if (ctx.idempotencyKey) {
          try {
            await IdempotencyRegistry.updateStatus(
              ctx.idempotencyKey,
              'COMMITTED',
              committedResult,
              undefined,
              ctx.tenantId
            );
          } catch (idempotencyError) {
            addPostCommitWarning('idempotency-status-update', idempotencyError);
          }
        }
        addPostCommitWarning('unexpected-post-commit-error', err);
        return WorkflowResultBuilder.success(committedResult, ctx, {
          auditReference: `AUDIT-${ctx.workflowId}`,
          warnings: postCommitWarnings,
          syncStatus
        });
      }

      const errorObj = err instanceof WorkflowExecutionError ? err : new WorkflowExecutionError(err.message || String(err), 'TRANSACTION_FAILED', { originalError: err });

      // Remove only an uncommitted PROCESSING marker after a confirmed rollback.
      // A payload-mismatch or replay error must never erase a COMMITTED key: doing so
      // would allow the same key to execute a second business transaction.
      if (ctx.idempotencyKey) {
        try {
          const existingIdempotency = await IdempotencyRegistry.get(ctx.idempotencyKey, ctx.tenantId);
          if (existingIdempotency?.status === 'PROCESSING') {
            await IdempotencyRegistry.delete(ctx.idempotencyKey, ctx.tenantId);
          }
        } catch (idempotencyCleanupError) {
          // Fail closed: if the durable status cannot be read, preserve the key.
          console.warn('[WorkflowExecutionPipeline] Idempotency cleanup skipped because status could not be verified:', idempotencyCleanupError);
        }
      }

      // Register Incident Recovery
      const incidentId = await WorkflowRecovery.registerFailure(ctx, errorObj);

      // Record Observability Error
      (observabilityService as any).recordMetric?.('workflow.failure', 1, {
        workflow: workflow.id,
        code: errorObj.code
      });

      // Run Error / Rollback Hooks
      await WorkflowHooksRunner.runHook(workflow.hooks?.onError, errorObj, ctx, 'onError');
      await WorkflowHooksRunner.runHook(workflow.hooks?.onRollback, errorObj, ctx, 'onRollback');

      // Emit Failure Event
      await WorkflowEventBus.emit('WORKFLOW_FAILED', ctx, {
        errorCode: errorObj.code,
        errorMessage: errorObj.message,
        incidentId
      });

      return WorkflowResultBuilder.failure(
        errorObj.toWorkflowError(),
        errorObj.code,
        ctx,
        { auditReference: incidentId }
      );
    }
  }
}
