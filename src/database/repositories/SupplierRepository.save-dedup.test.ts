import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/core/db';
import { useAuthStore } from '@/store/authStore';
import { SupplierRepository } from './SupplierRepository';

describe('SupplierRepository.save duplicate protection', () => {
  const tenantId = 'TENANT-PARTNER-DEDUP';
  const branchId = 'BRANCH-PARTNER-DEDUP';

  beforeEach(async () => {
    useAuthStore.setState({
      user: { id: 'USER-PARTNER-DEDUP', tenantId, branchId, role: 'admin' } as any,
      tenantId, branchId, token: 'test-access-token', isAuthenticated: true, roles: ['admin'], permissions: []
    } as any);
    await db.suppliers.bulkDelete((await db.suppliers.toArray()).filter((row: any) => row.tenantId === tenantId).map((row: any) => row.id));
    await db.customers.bulkDelete((await db.customers.toArray()).filter((row: any) => row.tenantId === tenantId).map((row: any) => row.id));
  });

  afterEach(async () => {
    await db.suppliers.bulkDelete((await db.suppliers.toArray()).filter((row: any) => row.tenantId === tenantId).map((row: any) => row.id));
    await db.customers.bulkDelete((await db.customers.toArray()).filter((row: any) => row.tenantId === tenantId).map((row: any) => row.id));
  });

  it('reuses one supplier id without changing its balance', async () => {
    await db.suppliers.put({
      id: 'SUP-EXISTING', Supplier_ID: 'SUP-EXISTING', Supplier_Name: 'مورد النور',
      Phone: '777', balance: 1250, tenantId
    } as any);
    const id = await SupplierRepository.save({
      id: '', Supplier_ID: '', Supplier_Name: 'مَورِد   النور',
      Phone: '', balance: 0, Is_Active: true
    } as any, 'S');
    expect(id).toBe('SUP-EXISTING');
    expect((await db.suppliers.toArray()).filter((row: any) => row.tenantId === tenantId)).toHaveLength(1);
    expect((await db.suppliers.get('SUP-EXISTING') as any).balance).toBe(1250);
  });

  it('serializes simultaneous creates and returns one shared id', async () => {
    const payload = { id: '', Supplier_ID: '', Supplier_Name: 'صيدلية السلام', balance: 0, Is_Active: true } as any;
    const [first, second] = await Promise.all([
      SupplierRepository.save(payload, 'S'),
      SupplierRepository.save(payload, 'S')
    ]);
    expect(first).toBe(second);
    expect((await db.suppliers.toArray()).filter((row: any) => row.tenantId === tenantId)).toHaveLength(1);
  });

  it('rejects conflicting phone or tax identities instead of silently merging', async () => {
    await db.suppliers.bulkPut([
      { id: 'SUP-A', Supplier_ID: 'SUP-A', Supplier_Name: 'مؤسسة الهدى', Phone: '700', Tax_Number: 'T1', tenantId },
      { id: 'SUP-B', Supplier_ID: 'SUP-B', Supplier_Name: 'مؤسسه الهدى', Phone: '701', Tax_Number: 'T2', tenantId }
    ] as any);
    await expect(SupplierRepository.save({
      id: '', Supplier_ID: '', Supplier_Name: 'مؤسسة الهدى', balance: 0
    } as any, 'S')).rejects.toThrow('PARTNER_NAME_AMBIGUOUS');
    expect((await db.suppliers.toArray()).filter((row: any) => row.tenantId === tenantId)).toHaveLength(2);
  });
});
