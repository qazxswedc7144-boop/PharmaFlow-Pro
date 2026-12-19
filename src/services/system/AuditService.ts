import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
export type AuditActionType = 'CREATE' | 'EDIT' | 'DELETE' | 'REVERSE' | 'PRINT' | 'EXPORT' | 'LOGIN' | 'LOGOUT' | 'OTHER';
export type NormalizedAuditChangeType = 'ADD' | 'UPDATE' | 'DELETE' | 'OTHER';
export interface AdvancedAuditLogEntry {
  id: string; timestamp: string; action: AuditActionType; Change_Type: NormalizedAuditChangeType;
  module: string; transactionUuid: string; userId: string; userEmail: string; tenantId: string; branchId: string;
  branchName: string; device: string; beforeValues: string; afterValues: string;
  Table_Name?: string; Record_ID?: string; Column_Name?: string; Old_Value?: string; New_Value?: string;
  Modified_By?: string; Modified_At?: string;
}
export function normalizeAuditChangeType(value: unknown): NormalizedAuditChangeType {
  const action = String(value ?? '').trim().toUpperCase();
  if (action === 'CREATE' || action === 'ADD') return 'ADD';
  if (action === 'EDIT' || action === 'UPDATE') return 'UPDATE';
  if (action === 'DELETE') return 'DELETE';
  return 'OTHER';
}
function getAuditSession() {
  try {
    const session = TokenProvider.getCurrentSession(), user = session?.user as any;
    const tenantId = typeof session?.tenantId === 'string' ? session.tenantId.trim() : '';
    const userTenantId = typeof user?.tenantId === 'string' ? user.tenantId.trim() : typeof user?.tenant_id === 'string' ? user.tenant_id.trim() : '';
    const sessionBranchId = typeof session?.branchId === 'string' ? session.branchId.trim() : '';
    const userBranchId = typeof user?.branchId === 'string' ? user.branchId.trim() : typeof user?.branch_id === 'string' ? user.branch_id.trim() : '';
    if (!session?.isAuthenticated || typeof session.token !== 'string' || !session.token.trim() || !user ||
      !tenantId || !userTenantId || tenantId !== userTenantId || (sessionBranchId && userBranchId && sessionBranchId !== userBranchId)) return null;
    return { user, tenantId, branchId: sessionBranchId || userBranchId || '', userId: String(user.id || user.user_id || '').trim() };
  } catch { return null; }
}
export const AuditService = {
  log: async (params: { action: AuditActionType; module: string; transactionUuid: string; before?: any; after?: any; recordId?: string }, tx?: any): Promise<void> => {
    try {
      const session = getAuditSession();
      if (!session) throw new Error('FAIL_CLOSED: Active authenticated tenant session required for audit write.');
      const now = new Date().toISOString();
      const userEmail = String(session.user.email || session.user.User_Email || 'غير متوفر');
      const beforeValues = params.before == null ? '' : typeof params.before === 'string' ? params.before : JSON.stringify(params.before);
      const afterValues = params.after == null ? '' : typeof params.after === 'string' ? params.after : JSON.stringify(params.after);
      const changeType = normalizeAuditChangeType(params.action);
      const entry: AdvancedAuditLogEntry = {
        id: db.generateId('AUD'), timestamp: now, action: params.action, Change_Type: changeType,
        module: params.module, transactionUuid: params.transactionUuid, userId: session.userId || 'unknown',
        userEmail, tenantId: session.tenantId, branchId: session.branchId, branchName: session.user.branchName || session.user.Branch_Name || '',
        device: typeof navigator !== 'undefined' ? navigator.userAgent : 'Server', beforeValues, afterValues,
        Table_Name: params.module, Record_ID: params.recordId || params.transactionUuid, Column_Name: params.action,
        Old_Value: beforeValues, New_Value: afterValues, Modified_By: userEmail, Modified_At: now
      };
      await (tx ? tx.table('auditLogs') : db.auditLogs).add(entry);
    } catch (error) {
      console.error('Failed to write audit log:', error);
      if (tx) throw error; // Preserve existing non-transactional behavior; transaction writes still roll back.
    }
  },
  getAll: async (): Promise<AdvancedAuditLogEntry[]> => {
    const session = getAuditSession();
    if (!session) return [];
    try {
      const [modern, legacy] = await Promise.all([db.auditLogs.toArray(), db.Audit_Log.toArray()]);
      const seen = new Set<string>();
      return [...modern, ...legacy].map((item: any) => {
        const id = String(item?.id || item?.Log_ID || '').trim();
        if (!id) return null;
        const timestamp = item.Modified_At || item.timestamp || '';
        const changeType = normalizeAuditChangeType(item.Change_Type || item.action || item.status);
        return {
          ...item, id, timestamp, action: item.action || (changeType === 'ADD' ? 'CREATE' : changeType === 'UPDATE' ? 'EDIT' : changeType === 'DELETE' ? 'DELETE' : 'OTHER'),
          Change_Type: changeType, module: item.module || item.Table_Name || 'GENERAL',
          transactionUuid: item.transactionUuid || item.Record_ID || '', userId: item.userId || item.user_id || 'unknown',
          userEmail: item.userEmail || item.Modified_By || 'غير متوفر', branchName: item.branchName || '',
          device: item.device || item.Device_Info || 'Web browser', beforeValues: item.beforeValues || item.Old_Value || '',
          afterValues: item.afterValues || item.New_Value || '', Table_Name: item.Table_Name || item.module || 'GENERAL',
          Record_ID: item.Record_ID || item.transactionUuid || '', Column_Name: item.Column_Name || item.action || '',
          Old_Value: item.Old_Value || item.beforeValues || '', New_Value: item.New_Value || item.afterValues || '',
          Modified_By: item.Modified_By || item.userEmail || 'غير متوفر', Modified_At: timestamp,
          tenantId: item.tenantId || item.tenant_id || item.Tenant_ID, branchId: item.branchId || item.branch_id || item.Branch_ID || ''
        } as AdvancedAuditLogEntry;
      }).filter((item: any): item is AdvancedAuditLogEntry => {
        if (!item || item.tenantId !== session.tenantId || (session.branchId && item.branchId !== session.branchId)) return false;
        if (seen.has(item.id)) return false; seen.add(item.id); return true;
      }).sort((a, b) => {
        const aTime = Date.parse(a.Modified_At || a.timestamp), bTime = Date.parse(b.Modified_At || b.timestamp);
        return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
      });
    } catch (error) { console.error('Failed to read audit logs:', error); return []; }
  }
};
