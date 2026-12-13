import { db, getCurrentUserSession } from '@/core/db';

export type ReconciliationSourceType = 'INVENTORY' | 'BRANCH_TRANSFER';
export type ReconciliationStatus = 'MATCHED' | 'DISCREPANCY' | 'PENDING';

export interface ReconciliationItem {
  id: string;
  date: string;
  type: ReconciliationSourceType;
  title: string;
  status: ReconciliationStatus;
  sourceStatus: string;
  reason: string;
  sourceId: string;
  systemValue: number | null;
  actualValue: number | null;
  difference: number | null;
  route: 'inventory-audit' | 'branch-transfers';
}

type SessionScope = { tenantId: string; branchId: string | null };
type SourceRows = {
  cases: any[];
  transfers: any[];
  branches: any[];
};

const ACTIVE_CASE_STATUSES = new Set(['OPEN', 'UNDER_REVIEW', 'PROPOSED', 'APPROVED']);

export function buildReconciliationItems(scope: SessionScope, rows: SourceRows): ReconciliationItem[] {
  if (!scope?.tenantId) return [];
  const tenantBranches = new Map<string, any>();
  for (const branch of rows.branches || []) {
    if (branch?.id && branch.tenantId === scope.tenantId) tenantBranches.set(branch.id, branch);
  }

  const items: ReconciliationItem[] = [];
  for (const record of rows.cases || []) {
    if (!record?.id || record.tenantId !== scope.tenantId || !record.branchId) continue;
    if (scope.branchId && record.branchId !== scope.branchId) continue;
    const expected = Number(record.details?.expectedQty);
    const actual = Number(record.details?.actualQty);
    const variance = Number(record.details?.variance);
    if (![expected, actual, variance].every(Number.isFinite)) continue;
    if (Math.abs((actual - expected) - variance) > 0.000001) continue;

    const status = String(record.status || '').toUpperCase();
    const matched = status === 'RECONCILED' && variance === 0;
    if (!matched && (!ACTIVE_CASE_STATUSES.has(status) || variance === 0)) continue;
    items.push({
      id: record.id,
      date: String(record.createdAt || ''),
      type: 'INVENTORY',
      title: record.productName || record.caseNumber || record.id,
      status: matched ? 'MATCHED' : 'DISCREPANCY',
      sourceStatus: status,
      reason: record.details?.diagnosticMessage || record.reviewNotes || record.proposedAction?.reason || 'فرق موثق في سجل تصحيح المخزون.',
      sourceId: record.id,
      systemValue: expected,
      actualValue: actual,
      difference: variance,
      route: 'inventory-audit',
    });
  }

  for (const transfer of rows.transfers || []) {
    if (!transfer?.id || transfer.tenantId !== scope.tenantId) continue;
    const source = tenantBranches.get(transfer.sourceBranchId);
    const target = tenantBranches.get(transfer.targetBranchId);
    if (!source || !target) continue;
    if (scope.branchId && transfer.sourceBranchId !== scope.branchId && transfer.targetBranchId !== scope.branchId) continue;
    const status = String(transfer.status || '').toUpperCase();
    if (!['DRAFT', 'APPROVED', 'IN_TRANSIT'].includes(status)) continue;
    items.push({
      id: transfer.id,
      date: String(transfer.createdAt || ''),
      type: 'BRANCH_TRANSFER',
      title: `تحويل ${transfer.transferNumber || transfer.id}: ${source.name || source.id} ← ${target.name || target.id}`,
      status: 'PENDING',
      sourceStatus: status,
      reason: transfer.reason || 'التحويل لم يكتمل استلامه بعد؛ يلزم متابعة حالته من وحدة التحويلات.',
      sourceId: transfer.id,
      systemValue: null,
      actualValue: null,
      difference: null,
      route: 'branch-transfers',
    });
  }

  return items.sort((a, b) => b.date.localeCompare(a.date));
}

export async function loadReconciliationItems(): Promise<ReconciliationItem[]> {
  const session = getCurrentUserSession();
  const tenantId = typeof session?.tenantId === 'string' ? session.tenantId.trim() : '';
  const branchId = typeof session?.branchId === 'string' && session.branchId.trim() ? session.branchId.trim() : null;
  if (!tenantId || !session?.userId) throw new Error('FAIL_CLOSED: جلسة مستخدم ومؤسسة موثوقة مطلوبة للمطابقة.');

  const [cases, transfers, branches] = await Promise.all([
    db.inventoryCorrectionCases.toArray(),
    db.branchTransfers.toArray(),
    db.branches.toArray(),
  ]);

  const current = getCurrentUserSession();
  if (current?.tenantId !== tenantId || current?.userId !== session.userId ||
      (current?.branchId || null) !== branchId) {
    throw new Error('FAIL_CLOSED: تغير نطاق الجلسة أثناء تحميل بيانات المطابقة.');
  }

  return buildReconciliationItems({ tenantId, branchId }, { cases, transfers, branches });
}
