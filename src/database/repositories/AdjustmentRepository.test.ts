import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Dexie from 'dexie';
import { db, PharmaFlowDB } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { AdjustmentRepository } from './AdjustmentRepository';

const tenantA = 'pr03-tenant-a';
const branchA = 'pr03-branch-a';
let invoiceId = '';

function setSession(tenantId = tenantA, branchId = branchA, permissions: string[] = [
  'sales.invoice.update', 'sales.invoice.delete',
  'purchases.invoice.update', 'purchases.invoice.delete'
]) {
  TokenProvider.setSession(
    { id: `user-${tenantId}`, tenantId, branchId, role: 'admin' } as any,
    `access-${tenantId}-${branchId}`,
    { tenantId, branchId, roles: ['admin'] }
  );
  useAuthStore.setState({
    tenantId, branchId, isAuthenticated: true,
    permissions, permissionsLoaded: true
  });
}

function adjustment(id: string, tenantId = tenantA, branchId = branchA, targetInvoice = invoiceId) {
  return {
    id, AdjustmentID: id, InvoiceID: targetInvoice, tenantId, branchId,
    Type: 'Discount' as const, Value: 10, IsPercentage: false, Note: id
  };
}

async function seedDraft(targetInvoice = invoiceId, store: 'invoices' | 'sales' | 'purchases' = 'sales') {
  await (db as any)[store].add({
    id: targetInvoice, SaleID: targetInvoice, invoiceId: targetInvoice,
    type: store === 'purchases' ? 'PURCHASE' : 'SALE',
    status: 'DRAFT', document_status: 'DRAFT',
    tenantId: tenantA, branchId: branchA
  });
}

describe('PR-03 invoice adjustment tenant/branch isolation and atomicity', () => {
  beforeEach(async () => {
    invoiceId = `PR03-SALE-DRAFT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    await db.open();
    setSession();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    TokenProvider.clearSession();
    useAuthStore.setState({
      tenantId: null, branchId: null, permissions: [], permissionsLoaded: false,
      isAuthenticated: false
    });
  });

  it('scopes getAll, getByInvoice, getSummary and calculateFinalTotal to the active tenant and branch', async () => {
    await seedDraft();
    await db.invoiceAdjustments.add(adjustment('PR03-A-1') as any);
    setSession(tenantA, 'pr03-branch-b');
    await db.invoiceAdjustments.add(adjustment('PR03-BRANCH-1', tenantA, 'pr03-branch-b') as any);
    setSession('pr03-tenant-b', 'pr03-branch-b');
    await db.invoiceAdjustments.add(adjustment('PR03-TENANT-B-1', 'pr03-tenant-b', 'pr03-branch-b') as any);

    setSession();
    await expect(AdjustmentRepository.getAll()).resolves.toMatchObject([
      { id: 'PR03-A-1', tenantId: tenantA, branchId: branchA }
    ]);
    await expect(AdjustmentRepository.getByInvoice(invoiceId)).resolves.toHaveLength(1);
    await expect(AdjustmentRepository.getSummary()).resolves.toMatchObject({ count: 1 });
    await expect(AdjustmentRepository.calculateFinalTotal(invoiceId, 100)).resolves.toBe(90);
  });

  it('fails closed when tenantId or branchId is missing', async () => {
    setSession(tenantA, '');
    await expect(AdjustmentRepository.getAll()).rejects.toThrow(/FAIL_CLOSED/);
    setSession('', branchA);
    await expect(AdjustmentRepository.getByInvoice(invoiceId)).rejects.toThrow(/FAIL_CLOSED/);
    await expect(AdjustmentRepository.getSummary()).rejects.toThrow(/FAIL_CLOSED/);
    await expect(AdjustmentRepository.calculateFinalTotal(invoiceId, 100)).rejects.toThrow(/FAIL_CLOSED/);
  });

  it('rejects caller-supplied ownership that differs from the trusted session', async () => {
    await seedDraft();
    await expect(AdjustmentRepository.save(adjustment('PR03-SPOOF', 'pr03-tenant-b', branchA) as any))
      .rejects.toThrow(/FAIL_CLOSED/);
    await expect(AdjustmentRepository.save(adjustment('PR03-SPOOF-BRANCH', tenantA, 'pr03-branch-b') as any))
      .rejects.toThrow(/FAIL_CLOSED/);
  });

  it('does not expose or delete another tenant or branch adjustment', async () => {
    await seedDraft();
    await db.invoiceAdjustments.add(adjustment('PR03-OWNED') as any);
    setSession(tenantA, 'pr03-branch-b');
    await db.invoiceAdjustments.add(adjustment('PR03-OTHER-BRANCH', tenantA, 'pr03-branch-b') as any);
    setSession('pr03-tenant-b', 'pr03-branch-b');
    await db.invoiceAdjustments.add(adjustment('PR03-OTHER-TENANT', 'pr03-tenant-b', 'pr03-branch-b') as any);

    setSession();
    await expect(AdjustmentRepository.delete('PR03-OTHER-TENANT')).rejects.toThrow();
    await expect(AdjustmentRepository.delete('PR03-OTHER-BRANCH')).rejects.toThrow();

    // Repository reads are the security boundary; raw Dexie table access is not a repository API.
    const visible = await AdjustmentRepository.getAll();
    expect(visible.some(row => row.id === 'PR03-OTHER-TENANT')).toBe(false);
    expect(visible.some(row => row.id === 'PR03-OTHER-BRANCH')).toBe(false);
    await expect(AdjustmentRepository.getByInvoice(invoiceId)).resolves.toHaveLength(1);
  });

  it('requires effective RBAC permission for save and delete, with default-deny behavior', async () => {
    await seedDraft();
    setSession(tenantA, branchA, []);
    await expect(AdjustmentRepository.save(adjustment('PR03-NO-SAVE-PERM') as any))
      .rejects.toThrow(/PERMISSION_DENIED|FAIL_CLOSED/);
    setSession(tenantA, branchA, ['sales.invoice.update', 'sales.invoice.delete']);
    await AdjustmentRepository.save(adjustment('PR03-RBAC-DELETE') as any);
    setSession(tenantA, branchA, ['sales.invoice.update']);
    await expect(AdjustmentRepository.delete('PR03-RBAC-DELETE'))
      .rejects.toThrow(/PERMISSION_DENIED|FAIL_CLOSED/);
  });

  it.each(['POSTED', 'PAID', 'CANCELLED', 'VOID', undefined])(
    'rejects adjustment mutations when invoice status is %s',
    async (status) => {
      const finalizedInvoiceId = `PR03-FINAL-SALE-${String(status)}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
      await (db.sales as any).add({
        id: finalizedInvoiceId, SaleID: finalizedInvoiceId,
        status, InvoiceStatus: status, tenantId: tenantA, branchId: branchA
      });
      await expect(AdjustmentRepository.save(
        adjustment(`PR03-FINAL-ADJ-${String(status)}`, tenantA, branchA, finalizedInvoiceId) as any
      )).rejects.toThrow(/ADJUSTMENT_MUTATION_FORBIDDEN_ON_FINALIZED_INVOICE/);
    }
  );

  it('rejects missing or contradictory invoice copies instead of guessing DRAFT', async () => {
    await expect(AdjustmentRepository.save(
      adjustment('PR03-NO-INVOICE', tenantA, branchA, 'PR03-NOT-FOUND') as any
    )).rejects.toThrow(/ADJUSTMENT_MUTATION_FORBIDDEN_ON_FINALIZED_INVOICE/);

    await (db.invoices as any).add({
      id: 'PR03-CONFLICT', type: 'SALE', status: 'DRAFT',
      tenantId: tenantA, branchId: branchA
    });
    await (db.sales as any).add({
      id: 'PR03-CONFLICT', SaleID: 'PR03-CONFLICT', status: 'POSTED',
      tenantId: tenantA, branchId: branchA
    });
    await expect(AdjustmentRepository.save(
      adjustment('PR03-CONFLICT-ADJ', tenantA, branchA, 'PR03-CONFLICT') as any
    )).rejects.toThrow(/ADJUSTMENT_MUTATION_FORBIDDEN_ON_FINALIZED_INVOICE/);
  });

  it('rejects ambiguous id/AdjustmentID identity and never deletes an ambiguous match', async () => {
    await seedDraft();
    await expect(AdjustmentRepository.save({
      ...adjustment('PR03-ID-ONE'), AdjustmentID: 'PR03-ID-TWO'
    } as any)).rejects.toThrow(/ADJUSTMENT_IDENTITY_CONFLICT/);

    await db.invoiceAdjustments.add(adjustment('PR03-DELETE-ONE') as any);
    await db.invoiceAdjustments.add({
      ...adjustment('PR03-DELETE-TWO'), AdjustmentID: 'PR03-DELETE-ONE'
    } as any);
    await expect(AdjustmentRepository.delete('PR03-DELETE-ONE'))
      .rejects.toThrow(/ADJUSTMENT_IDENTITY_CONFLICT|ambiguous/i);
    await expect(db.invoiceAdjustments.get('PR03-DELETE-ONE')).resolves.toBeDefined();
    await expect(db.invoiceAdjustments.get('PR03-DELETE-TWO')).resolves.toBeDefined();
  });

  it('accepts the UI-compatible canonical id/AdjustmentID and preserves the row on rejected saves', async () => {
    await seedDraft();
    const payload = adjustment('PR03-UI-CANONICAL-ID');
    await AdjustmentRepository.save(payload as any);

    const saved = await db.invoiceAdjustments.get('PR03-UI-CANONICAL-ID');
    expect(saved).toMatchObject({
      id: 'PR03-UI-CANONICAL-ID',
      AdjustmentID: 'PR03-UI-CANONICAL-ID'
    });

    await expect(AdjustmentRepository.save({
      ...payload,
      AdjustmentID: 'PR03-UI-DIFFERENT-ID'
    } as any)).rejects.toThrow(/ADJUSTMENT_IDENTITY_CONFLICT/);

    const unchanged = await db.invoiceAdjustments.get('PR03-UI-CANONICAL-ID');
    expect(unchanged).toMatchObject({
      id: 'PR03-UI-CANONICAL-ID',
      AdjustmentID: 'PR03-UI-CANONICAL-ID',
      Value: 10
    });
  });

  it('rolls back an adjustment update when integrity audit persistence fails', async () => {
    await seedDraft();
    const original = adjustment('PR03-AUDIT-FAIL');
    await AdjustmentRepository.save(original as any);

    const tablePrototype = Object.getPrototypeOf(db.integrity_audit_logs);
    const originalAdd = tablePrototype.add;
    const auditAdd = vi.spyOn(tablePrototype, 'add').mockImplementation(function (this: any, ...args: any[]) {
      if (this.name === 'integrity_audit_logs') {
        return Promise.reject(new Error('audit-write-failed'));
      }
      return originalAdd.apply(this, args);
    });

    await expect(AdjustmentRepository.save({ ...original, Value: 99 } as any))
      .rejects.toThrow('audit-write-failed');
    expect(auditAdd).toHaveBeenCalled();

    // The update must be rolled back; the existing adjustment must remain unchanged.
    const persisted = await db.invoiceAdjustments.get('PR03-AUDIT-FAIL');
    expect(persisted).toMatchObject({
      id: 'PR03-AUDIT-FAIL',
      AdjustmentID: 'PR03-AUDIT-FAIL',
      Value: 10
    });
  });

  it('preserves ownerless rows during v41-to-v42 upgrade without making them tenant-visible', async () => {
    const name = `PR03-ownerless-${Date.now()}`;
    const legacy = new Dexie(name);
    legacy.version(41).stores({ invoiceAdjustments: '&id, InvoiceID' });
    await legacy.open();
    await legacy.table('invoiceAdjustments').add({
      id: 'PR03-OWNERLESS', InvoiceID: 'LEGACY-INVOICE', Type: 'Discount', Value: 5
    });
    legacy.close();

    const upgraded = new PharmaFlowDB(name);
    await upgraded.open();
    setSession();
    const visible = await upgraded.table('invoiceAdjustments').toArray();
    expect(visible).toEqual([]);
    upgraded.close();

    const raw = await new Promise<any>((resolve, reject) => {
      const request = indexedDB.open(name, 42);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const tx = request.result.transaction('invoiceAdjustments', 'readonly');
        const get = tx.objectStore('invoiceAdjustments').get('PR03-OWNERLESS');
        get.onsuccess = () => { resolve(get.result); request.result.close(); };
        get.onerror = () => reject(get.error);
      };
    });
    expect(raw).toMatchObject({ id: 'PR03-OWNERLESS', InvoiceID: 'LEGACY-INVOICE' });
    await Dexie.delete(name);
  });
});
