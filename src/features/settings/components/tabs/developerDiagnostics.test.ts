import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ session: {} as any, authState: {} as any, read: vi.fn() }));
vi.mock('@/services/auth/tokenProvider', () => ({ TokenProvider: { getCurrentSession: () => mocks.session } }));
vi.mock('@/store/authStore', () => ({ useAuthStore: { getState: () => mocks.authState } }));
vi.mock('@/services/system/diagnosticLogger', () => ({ readDiagnosticLogs: mocks.read }));
vi.mock('@/core/db', () => ({ db: { diagnosticLogs: {} } }));
import { formatSafeDiagnosticLogForCopy, getDiagnosticViewerAccess, loadSafeDiagnosticLogs } from './developerDiagnostics';
import { db } from '@/core/db';
const row = (id: string, tenantId: string, message: string, context: Record<string, unknown> = {}) => ({
  id, tenantId, timestamp: '2026-12-14T10:00:00.000Z', operation: 'SALES:SAVE_SALE',
  errorName: 'Error', errorMessage: message, errorStack: 'SECRET_STACK_TRACE', context
});
function setSession(tenantId = 'tenant-a', userId = 'user-a', role = 'OWNER') {
  mocks.session = { isAuthenticated: true, tenantId, user: { id: userId, role, tenantId }, roles: [role], permissions: [] };
  mocks.authState = { isAuthenticated: true, tenantId, user: { id: userId, role, tenantId }, roles: [role],
    permissions: [], permissionsLoaded: false, hasPermission: () => false, hasAnyPermission: () => false };
}
describe('developerDiagnostics tenant-scoped safe viewer', () => {
  beforeEach(() => {
    setSession(); mocks.read.mockReset();
    mocks.read.mockImplementation(async (_db: unknown, tenantId: string) =>
      [row('a-1','tenant-a','tenant A diagnostic'),row('b-1','tenant-b','tenant B secret')].filter(x => x.tenantId === tenantId));
  });
  it('reads only active tenant and requests five records', async () => {
    const logs = await loadSafeDiagnosticLogs();
    expect(mocks.read).toHaveBeenCalledWith(db,'tenant-a',5);
    expect(logs.map(x=>x.id)).toEqual(['a-1']);
    expect(JSON.stringify(logs)).not.toContain('tenant B secret');
  });
  it('re-evaluates tenant and user after switching active session', async () => {
    await loadSafeDiagnosticLogs(); setSession('tenant-b','user-b');
    const logs = await loadSafeDiagnosticLogs();
    expect(mocks.read).toHaveBeenLastCalledWith(db,'tenant-b',5);
    expect(logs.map(x=>x.id)).toEqual(['b-1']);
  });
  it('fails closed without tenant and does not query Dexie', async () => {
    setSession('','user-a');
    expect(getDiagnosticViewerAccess().authorized).toBe(false);
    await expect(loadSafeDiagnosticLogs()).rejects.toMatchObject({code:'DIAGNOSTIC_UNAUTHORIZED'});
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it('fails closed for cashier without settings permission', async () => {
    setSession('tenant-a','cashier','CASHIER');
    mocks.authState.permissionsLoaded = true;
    await expect(loadSafeDiagnosticLogs()).rejects.toMatchObject({code:'DIAGNOSTIC_UNAUTHORIZED'});
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it('allows admin only with loaded effective settings-management permission', async () => {
    setSession('tenant-a','admin','ADMIN');
    mocks.session.permissions=['settings.system.manage'];
    mocks.authState.permissions=['settings.system.manage']; mocks.authState.permissionsLoaded=true;
    mocks.authState.hasPermission=(p:string)=>p==='settings.system.manage';
    await expect(loadSafeDiagnosticLogs()).resolves.toHaveLength(1);
  });
  it('redacts credentials, email and phone and excludes stack/context from display and copy', async () => {
    mocks.read.mockResolvedValue([row('safe-1','tenant-a',
      'Bearer abc.def.ghi eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature password=secret123 api_key=abc123 admin@example.com +967 777 123 456',
      {errorCode:'INVOICE_VALIDATION_FAILED',privateData:'DO_NOT_EXPOSE'})]);
    const [entry]=await loadSafeDiagnosticLogs(), serialized=JSON.stringify(entry), copied=formatSafeDiagnosticLogForCopy(entry);
    expect(serialized).toContain('[REDACTED]');
    expect(serialized).toContain('INVOICE_VALIDATION_FAILED');
    for(const value of ['admin@example.com','+967 777 123 456','SECRET_STACK_TRACE','DO_NOT_EXPOSE']) expect(serialized).not.toContain(value);
    for(const value of ['admin@example.com','SECRET_STACK_TRACE','DO_NOT_EXPOSE','secret123']) expect(copied).not.toContain(value);
  });
  it('propagates Dexie read failures for explicit UI error state', async () => {
    mocks.read.mockRejectedValue(new Error('IndexedDB unavailable'));
    await expect(loadSafeDiagnosticLogs()).rejects.toThrow('IndexedDB unavailable');
  });
  it('caps results at five records', async () => {
    mocks.read.mockResolvedValue(Array.from({length:8},(_,i)=>row('log-'+i,'tenant-a','failure-'+i)));
    await expect(loadSafeDiagnosticLogs()).resolves.toHaveLength(5);
    expect(mocks.read).toHaveBeenCalledWith(db,'tenant-a',5);
  });
});
