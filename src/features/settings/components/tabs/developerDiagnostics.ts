import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { normalizeRole } from '@/utils/permissions';
import { redactString } from '@/core/observability/diagnosticsRedactor';
import { readDiagnosticLogs, type DiagnosticLogRecord } from '@/services/system/diagnosticLogger';

export interface SafeDiagnosticLog {
  id: string;
  timestamp: string;
  operation: string;
  errorCode?: string;
  errorName: string;
  errorMessage: string;
}

export interface DiagnosticViewerAccess {
  authorized: boolean;
  tenantId: string | null;
  userId: string | null;
}

export class DiagnosticViewerAccessError extends Error {
  readonly code = 'DIAGNOSTIC_UNAUTHORIZED';
  constructor() {
    super('Diagnostic logs are not available for the active session.');
    this.name = 'DiagnosticViewerAccessError';
  }
}

function getUserId(user: unknown): string {
  if (!user || typeof user !== 'object') return '';
  const value = user as { id?: string; user_id?: string };
  return String(value.id || value.user_id || '').trim();
}

function getUserRole(user: unknown): string {
  if (!user || typeof user !== 'object') return '';
  const value = user as { role?: string; Role?: string; Role_Type?: string };
  return String(value.role || value.Role || value.Role_Type || '').trim();
}

export function getDiagnosticViewerAccess(): DiagnosticViewerAccess {
  try {
    const session = TokenProvider.getCurrentSession();
    const auth = useAuthStore.getState();
    const tenantId = String(session?.tenantId || '').trim();
    const userId = getUserId(session?.user);
    if (
      !session?.isAuthenticated || !session?.user || !tenantId ||
      tenantId !== String(auth?.tenantId || '').trim() ||
      !userId || userId !== getUserId(auth?.user)
    ) return { authorized: false, tenantId: null, userId: null };

    const roleValues = [
      ...(Array.isArray(session.roles) ? session.roles : []),
      ...(Array.isArray(auth.roles) ? auth.roles : []),
      getUserRole(session.user), getUserRole(auth.user)
    ].filter((role): role is string => typeof role === 'string' && !!role.trim());
    const normalizedRoles = new Set(roleValues.map(normalizeRole));
    const isTenantOwnerOrAdmin = normalizedRoles.has('owner') || normalizedRoles.has('tenant_admin');
    const hasSettingsPermission = auth.permissionsLoaded === true &&
      typeof auth.hasPermission === 'function' &&
      (auth.hasPermission('settings.system.manage') || auth.hasPermission('settings.update'));
    return { authorized: isTenantOwnerOrAdmin || hasSettingsPermission, tenantId, userId };
  } catch {
    return { authorized: false, tenantId: null, userId: null };
  }
}

function redactDiagnosticText(value: unknown): string {
  let safe = redactString(String(value ?? ''));
  safe = safe.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL_REDACTED]');
  safe = safe.replace(/(^|[^\w])(\+?\d[\d\s().-]{5,}\d)(?=$|[^\w])/g,
    (_match, prefix: string) => prefix + '[PHONE_REDACTED]');
  return safe.slice(0, 2000);
}

function safeErrorCode(context: unknown): string | undefined {
  if (!context || typeof context !== 'object') return undefined;
  const value = (context as Record<string, unknown>).errorCode;
  if (typeof value !== 'string') return undefined;
  const candidate = value.trim();
  return /^[A-Z][A-Z0-9_]{1,79}$/.test(candidate) ? candidate : undefined;
}

function toSafeDiagnosticLog(record: DiagnosticLogRecord): SafeDiagnosticLog {
  const errorCode = safeErrorCode(record.context);
  return {
    id: redactDiagnosticText(record.id),
    timestamp: String(record.timestamp || ''),
    operation: redactDiagnosticText(record.operation),
    ...(errorCode ? { errorCode } : {}),
    errorName: redactDiagnosticText(record.errorName),
    errorMessage: redactDiagnosticText(record.errorMessage)
  };
}

export async function loadSafeDiagnosticLogs(): Promise<SafeDiagnosticLog[]> {
  const access = getDiagnosticViewerAccess();
  if (!access.authorized || !access.tenantId) throw new DiagnosticViewerAccessError();
  const rows = await readDiagnosticLogs(db, access.tenantId, 5);
  return rows.filter(record => record?.tenantId === access.tenantId)
    .slice(0, 5).map(toSafeDiagnosticLog);
}

export function formatSafeDiagnosticLogForCopy(entry: SafeDiagnosticLog | undefined): string {
  if (!entry) return '';
  const lines = [
    'ID: ' + redactDiagnosticText(entry.id),
    'Timestamp: ' + String(entry.timestamp || ''),
    'Operation: ' + redactDiagnosticText(entry.operation),
    ...(entry.errorCode ? ['Error Code: ' + entry.errorCode] : []),
    'Error Name: ' + redactDiagnosticText(entry.errorName),
    'Error Message: ' + redactDiagnosticText(entry.errorMessage)
  ];
  return lines.join('\n');
}
