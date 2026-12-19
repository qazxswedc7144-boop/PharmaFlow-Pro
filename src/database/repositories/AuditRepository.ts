import { db } from '@/core/db';
import { FinancialAuditEntry } from '@/types';
import { TokenProvider } from '@/services/auth/tokenProvider';
type AuditSession = { tenantId: string; branchId: string };
function getAuditSession(): AuditSession | null {
  try {
    const session = TokenProvider.getCurrentSession(), user = session?.user as any;
    const tenantId = typeof session?.tenantId === 'string' ? session.tenantId.trim() : '';
    const userTenantId = typeof user?.tenantId === 'string' ? user.tenantId.trim() : typeof user?.tenant_id === 'string' ? user.tenant_id.trim() : '';
    const sessionBranchId = typeof session?.branchId === 'string' ? session.branchId.trim() : '';
    const userBranchId = typeof user?.branchId === 'string' ? user.branchId.trim() : typeof user?.branch_id === 'string' ? user.branch_id.trim() : '';
    if (!session?.isAuthenticated || typeof session.token !== 'string' || !session.token.trim() || !user ||
      !tenantId || !userTenantId || tenantId !== userTenantId || (sessionBranchId && userBranchId && sessionBranchId !== userBranchId)) return null;
    return { tenantId, branchId: sessionBranchId || userBranchId || '' };
  } catch { return null; }
}
export function normalizeAuditChangeType(value: unknown): 'ADD' | 'UPDATE' | 'DELETE' | 'OTHER' {
  const action = String(value ?? '').trim().toUpperCase();
  if (action === 'CREATE' || action === 'ADD') return 'ADD';
  if (action === 'EDIT' || action === 'UPDATE') return 'UPDATE';
  if (action === 'DELETE') return 'DELETE';
  return 'OTHER';
}
function normalizeEntry(item: any): (FinancialAuditEntry & { id: string; tenantId: string; branchId: string }) | null {
  const id = String(item?.id || item?.Log_ID || '').trim();
  if (!id) return null;
  const modifiedAt = item?.Modified_At || item?.timestamp || '';
  return {
    ...item, id, Log_ID: String(item?.Log_ID || id), Table_Name: String(item?.Table_Name || item?.module || 'GENERAL'),
    Record_ID: String(item?.Record_ID || item?.transactionUuid || ''), Column_Name: String(item?.Column_Name || item?.action || ''),
    Change_Type: normalizeAuditChangeType(item?.Change_Type || item?.action || item?.status),
    Old_Value: String(item?.Old_Value ?? item?.beforeValues ?? ''), New_Value: String(item?.New_Value ?? item?.afterValues ?? ''),
    Modified_By: String(item?.Modified_By || item?.userEmail || item?.user_id || 'غير متوفر'),
    Modified_At: modifiedAt, Created_At: item?.Created_At || modifiedAt, Last_Updated: item?.Last_Updated || modifiedAt,
    tenantId: item?.tenantId, branchId: item?.branchId || ''
  } as FinancialAuditEntry & { id: string; tenantId: string; branchId: string };
}
async function readScopedAuditLogs(session: AuditSession) {
  const [modern, legacy] = await Promise.all([db.auditLogs.toArray(), db.Audit_Log.toArray()]);
  const seen = new Set<string>();
  return [...modern, ...legacy].map(normalizeEntry).filter((entry): entry is NonNullable<typeof entry> => {
    if (!entry || entry.tenantId !== session.tenantId || (session.branchId && entry.branchId !== session.branchId)) return false;
    if (seen.has(entry.id)) return false; seen.add(entry.id); return true;
  }).sort((a, b) => {
    const aTime = Date.parse(a.Modified_At || ''), bTime = Date.parse(b.Modified_At || '');
    return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
  });
}
export const AuditRepository = {
  getAll: async (limit: number = 500): Promise<FinancialAuditEntry[]> => {
    const session = getAuditSession(); if (!session) return [];
    try { return (await readScopedAuditLogs(session)).slice(0, Math.max(0, limit)); }
    catch (error) { console.error('[AuditRepository] Failed to read audit logs:', error); return []; }
  },
  getByRecord: async (recordId: string): Promise<FinancialAuditEntry[]> => {
    if (!recordId) return [];
    const session = getAuditSession(); if (!session) return [];
    try { return (await readScopedAuditLogs(session)).filter(entry => entry.Record_ID === recordId); }
    catch (error) { console.error('[AuditRepository] Failed to read audit record:', error); return []; }
  },
  logAction: async (module: string, recordId: string, action: string, before: any, after: any): Promise<void> => {
    const session = getAuditSession();
    if (!session) throw new Error('FAIL_CLOSED: Active authenticated tenant session required for audit write.');
    const user = TokenProvider.getCurrentSession()?.user as any, now = new Date().toISOString();
    const entry: FinancialAuditEntry & { id: string; tenantId: string; branchId: string } = {
      id: db.generateId('AUD'), Log_ID: db.generateId('AUD-MAN'), Table_Name: module, Record_ID: recordId,
      Column_Name: action, Old_Value: before == null ? '' : typeof before === 'string' ? before : JSON.stringify(before),
      New_Value: after == null ? '' : typeof after === 'string' ? after : JSON.stringify(after),
      Change_Type: normalizeAuditChangeType(action) as FinancialAuditEntry['Change_Type'], Modified_By: user?.User_Email || user?.email || 'غير متوفر',
      Modified_At: now, Created_At: now, Last_Updated: now,
      Device_Info: typeof navigator !== 'undefined' ? navigator.userAgent : 'Server',
      System_Flags: 'MANUAL_MODULE_LOG', tenantId: session.tenantId, branchId: session.branchId
    };
    await db.Audit_Log.add(entry);
  }
};
