import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '@/services/system/AuditService';
import { AuditRepository } from '@/database/repositories/AuditRepository';
import { EncryptedAuditExportService, filterAuditLogsByDateRange, normalizeAuditChangeType } from '@/services/data/EncryptedAuditExportService';
import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';

vi.mock('@/core/db', () => ({
  db: {
    generateId: vi.fn((prefix: string) => prefix + '-TEST'),
    auditLogs: { add: vi.fn(async (entry: any) => entry), toArray: vi.fn(async () => []) },
    Audit_Log: { add: vi.fn(async (entry: any) => entry), toArray: vi.fn(async () => []) }
  }
}));
vi.mock('@/services/auth/tokenProvider', () => ({ TokenProvider: { getCurrentSession: vi.fn() } }));
vi.mock('@features/auth/services/authService', () => ({ authService: { getCurrentUser: vi.fn(() => null) } }));

const validSession = (tenantId = 'tenant-A', branchId = 'branch-A') => ({
  isAuthenticated: true, token: 'signed-session-token', tenantId, branchId,
  user: { id: 'user-1', tenantId, branchId, User_Email: 'operator@example.test' }
});

describe('Stage 2 audit security and export regression', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(TokenProvider.getCurrentSession).mockReturnValue(validSession() as any);
    vi.mocked(db.auditLogs.toArray).mockResolvedValue([]);
    vi.mocked(db.Audit_Log.toArray).mockResolvedValue([]);
  });

  it('makes AuditService writes visible through repository with normalized CREATE action', async () => {
    await AuditService.log({ action: 'CREATE', module: 'Products', transactionUuid: 'record-1' });
    const written = vi.mocked(db.auditLogs.add).mock.calls[0][0] as any;
    vi.mocked(db.auditLogs.toArray).mockResolvedValue([written]);
    const rows = await AuditRepository.getAll();
    expect(written.Change_Type).toBe('ADD');
    expect(written.tenantId).toBe('tenant-A');
    expect(written.branchId).toBe('branch-A');
    expect(rows).toHaveLength(1);
    expect(rows[0].Change_Type).toBe('ADD');
  });

  it('isolates tenant and branch data and fails closed without an authenticated tenant', async () => {
    vi.mocked(db.Audit_Log.toArray).mockResolvedValue([
      { id: 'a', Log_ID: 'a', tenantId: 'tenant-A', branchId: 'branch-A', Change_Type: 'ADD' },
      { id: 'b', Log_ID: 'b', tenantId: 'tenant-B', branchId: 'branch-A', Change_Type: 'ADD' },
      { id: 'missing', Log_ID: 'missing', branchId: 'branch-A', Change_Type: 'ADD' },
      { id: 'other-branch', Log_ID: 'other-branch', tenantId: 'tenant-A', branchId: 'branch-B', Change_Type: 'ADD' }
    ] as any);
    expect((await AuditRepository.getAll()).map(row => row.Log_ID)).toEqual(['a']);
    vi.mocked(TokenProvider.getCurrentSession).mockReturnValue({ isAuthenticated: false, token: null, tenantId: null, user: null } as any);
    expect(await AuditRepository.getAll()).toEqual([]);
    expect(await AuditService.getAll()).toEqual([]);
    vi.mocked(TokenProvider.getCurrentSession).mockReturnValue(validSession('tenant-B', 'branch-A') as any);
    expect((await AuditRepository.getAll()).map(row => row.Log_ID)).toEqual(['b']);
    expect((await AuditService.getAll()).map(row => row.Log_ID)).toEqual(['b']);
  });

  it.each([['CREATE','ADD'],['ADD','ADD'],['EDIT','UPDATE'],['UPDATE','UPDATE'],['DELETE','DELETE']] as const)(
    'normalizes %s to %s',
    (action, expected) => expect(normalizeAuditChangeType(action)).toBe(expected)
  );

  it.each([['CREATE','ADD'],['EDIT','UPDATE'],['DELETE','DELETE']] as const)(
    'writes the requested logAction type for %s',
    async (action, expected) => {
      await AuditRepository.logAction('Products', 'record-2', action, null, { ok: true });
      expect((vi.mocked(db.Audit_Log.add).mock.calls[vi.mocked(db.Audit_Log.add).mock.calls.length - 1]?.[0] as any).Change_Type).toBe(expected);
    }
  );

  it('uses local calendar midnight for TODAY and rejects invalid or future timestamps', () => {
    const now = new Date(2026, 11, 19, 15, 30, 0);
    const logs = [
      { id: 'start', Modified_At: new Date(2026, 11, 19, 0, 0, 0).toISOString() },
      { id: 'yesterday', Modified_At: new Date(2026, 11, 18, 23, 59, 59).toISOString() },
      { id: 'future', Modified_At: new Date(2026, 11, 19, 15, 31, 0).toISOString() },
      { id: 'invalid', Modified_At: 'not-a-date' },
      { id: 'missing' }
    ];
    expect(filterAuditLogsByDateRange(logs, 'TODAY', now).map(row => row.id)).toEqual(['start']);
  });

  it('produces deterministic full 64-character uppercase SHA-256 and fails if subtle digest fails', async () => {
    const records = [{ id: 'log-1', Log_ID: 'log-1', Table_Name: 'Products', Record_ID: 'p-1', Change_Type: 'ADD', Old_Value: '', New_Value: 'x', tenantId: 'tenant-A', branchId: 'branch-A' }];
    const first = await EncryptedAuditExportService.calculateLogHash(records, 'Report', '2026-12-19T10:00:00.000Z');
    const second = await EncryptedAuditExportService.calculateLogHash(records, 'Report', '2026-12-19T10:00:00.000Z');
    expect(first).toBe(second);
    expect(first).toMatch(/^[A-F0-9]{64}$/);
    const changedPayload = await EncryptedAuditExportService.calculateLogHash([{ ...records[0], New_Value: 'changed' }], 'Report', '2026-12-19T10:00:00.000Z');
    expect(changedPayload).not.toBe(first);
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', { subtle: { digest: vi.fn().mockRejectedValue(new Error('digest unavailable')) } });
    await expect(EncryptedAuditExportService.calculateLogHash(records, 'Report', '2026-12-19T10:00:00.000Z')).rejects.toThrow(/SHA-256/);
    vi.stubGlobal('crypto', originalCrypto);
  });

  it('rejects an empty export password before generating a PDF', async () => {
    await expect(EncryptedAuditExportService.exportEncryptedAuditPDF({ logs: [], password: '   ' })).rejects.toThrow(/كلمة مرور/);
  });
});
