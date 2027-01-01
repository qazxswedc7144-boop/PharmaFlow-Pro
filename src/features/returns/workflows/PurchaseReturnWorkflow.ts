import { BusinessWorkflow, SyncContract, WorkflowContext } from '@/core/workflow';
import { InvoiceItem, InvoiceStatus } from '@/types';
import { purchaseWorkflow } from '@features/purchases/workflows/PurchaseWorkflow';

export interface PurchaseReturnInput {
  originalPurchaseId?: string;
  supplierId?: string;
  items: InvoiceItem[];
  total: number;
  id?: string;
  date?: string;
  notes?: string;
  isCash?: boolean;
}

export interface PurchaseReturnResult {
  refId: string;
  purchase: any;
}

export class PurchaseReturnWorkflow implements BusinessWorkflow<PurchaseReturnInput, PurchaseReturnResult> {
  public id = 'returns.purchase.process';
  public name = 'معالجة مرتجع مشتريات';
  public operationType = 'PURCHASE_RETURN';
  /** Documentation-only sync metadata; not consumed by the execution pipeline in V-30A. */
  public syncContract: SyncContract = {
    entityType: 'PURCHASE_RETURN',
    operation: 'CREATE',
    buildPayload: (result) => result as Record<string, unknown>
  };
  public requiredPermissions = ['purchases.return', 'purchases.edit'];
  // The delegated PurchaseWorkflow writes PURCHASE_RETURN/CREATE and both durable
  // sync records inside this workflow's Dexie transaction.
  public syncHandledInDomainTransaction = true;
  // Reuse the complete table boundary of the delegated purchase workflow.
  // This keeps stock, ledger, cash-flow, idempotency, syncQueue and outbox writes atomic.
  public tables = [...purchaseWorkflow.tables];

  private toPurchaseWorkflowInput(input: PurchaseReturnInput) {
    return {
      ...input,
      isReturn: true,
      invoiceStatus: 'POSTED' as InvoiceStatus
    };
  }

  public async validateInput(input: PurchaseReturnInput, _ctx?: WorkflowContext): Promise<void> {
    await purchaseWorkflow.validateInput(this.toPurchaseWorkflowInput(input));
  }

  public async validateBusinessRules(input: PurchaseReturnInput, ctx: WorkflowContext): Promise<void> {
    await purchaseWorkflow.validateBusinessRules(this.toPurchaseWorkflowInput(input), ctx);

    // A return must remain strictly positive even though a zero-value purchase
    // invoice is valid in the shared purchase workflow.
    if (!Number.isFinite(Number(input.total)) || Number(input.total) <= 0) {
      throw new Error('قيمة مرتجع المشتريات يجب أن تكون أكبر من الصفر');
    }
  }

  public getPeriodCheckDates(
    input: PurchaseReturnInput,
    ctx: WorkflowContext
  ): string[] {
    return [input.date || ctx.startedAt];
  }

  public async executeDomainSteps(
    input: PurchaseReturnInput,
    ctx: WorkflowContext,
    tx?: any
  ): Promise<PurchaseReturnResult> {
    const result = await purchaseWorkflow.executeDomainSteps(
      {
        ...input,
        isReturn: true,
        invoiceStatus: 'POSTED' as InvoiceStatus
      },
      ctx,
      tx
    );

    return {
      refId: result.refId,
      purchase: result.purchase
    };
  }
}

export const purchaseReturnWorkflow = new PurchaseReturnWorkflow();
