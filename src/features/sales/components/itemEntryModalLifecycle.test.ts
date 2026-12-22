import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { selectValuationLayersForBranch } from '../utils/belowCostSalePolicy';
import {
  getItemEntryModalSessionKey,
  shouldInitializeItemEntryModal
} from './itemEntryModalLifecycle';

const itemEntryModalSource = readFileSync(
  resolve(process.cwd(), 'src/features/sales/components/ItemEntryModal.tsx'),
  'utf8'
);

describe('ItemEntryModal edit-session lifecycle', () => {
  const editData = {
    id: 'purchase-line-1',
    productId: 'product-1',
    name: 'Amoxicillin',
    qty: 4,
    price: 125,
    expiryDate: '2027-12-31',
    note: 'Keep refrigerated',
    category: 'أدوية'
  };

  it('creates the same session key for equivalent initialData objects', () => {
    expect(getItemEntryModalSessionKey(editData)).toBe(
      getItemEntryModalSessionKey({ ...editData })
    );
  });

  it('does not reinitialize or reschedule initial focus on parent re-renders during editing', () => {
    let wasOpen = false;
    let previousSessionKey: string | null = null;
    let focusSchedules = 0;

    const render = (isOpen: boolean, data: typeof editData) => {
      const nextSessionKey = getItemEntryModalSessionKey(data);
      const initialize = shouldInitializeItemEntryModal(
        isOpen,
        wasOpen,
        previousSessionKey,
        nextSessionKey
      );

      if (!isOpen) {
        wasOpen = false;
        return;
      }

      wasOpen = true;
      if (initialize) {
        previousSessionKey = nextSessionKey;
        focusSchedules += 1;
      }
    };

    render(true, editData);
    expect(focusSchedules).toBe(1);

    // Simulate PurchasesInvoice creating a new object on each parent render.
    render(true, { ...editData });
    render(true, { ...editData });
    expect(focusSchedules).toBe(1);

    // A different item/session must initialize and receive its initial focus.
    render(true, { ...editData, id: 'purchase-line-2' });
    expect(focusSchedules).toBe(2);

    // Closing and reopening the same item is a new modal session.
    render(false, editData);
    render(true, editData);
    expect(focusSchedules).toBe(3);
  });

  it('does not initialize while closed', () => {
    expect(shouldInitializeItemEntryModal(false, false, null, null)).toBe(false);
  });
});

describe('ItemEntryModal Phase 2 database lookup regressions', () => {
  it('loads only unique ownership-proof purchase references from active layers', () => {
    const start = itemEntryModalSource.indexOf('const loadProductIntelligence = useCallback');
    const end = itemEntryModalSource.indexOf('// مراقبة الـ Visual Viewport', start);
    const loader = itemEntryModalSource.slice(start, end);
    expect(loader.indexOf('const activeLayers')).toBeLessThan(loader.indexOf('activeLayers.flatMap'));
    expect(loader).toContain('layer.purchase_id');
    expect(loader).toContain('layer.reference_id');
    expect(loader).toContain('db.purchases.bulkGet(uniquePurchaseIds)');
    expect(loader).not.toContain('db.purchases.toArray()');
  });

  it('retains fail-closed ownership proof for tagged, legacy, missing and conflicting layers', () => {
    const layers = [
      { id: 'tagged', tenantId: 'tenant-a', branchId: 'branch-a' },
      { id: 'legacy-both', tenantId: 'tenant-a', purchase_id: 'purchase-a', reference_id: 'purchase-b' },
      { id: 'missing-proof', tenantId: 'tenant-a', reference_id: 'missing' },
      { id: 'foreign-branch', tenantId: 'tenant-a', branchId: 'branch-b' },
      { id: 'conflicting-tenant', tenantId: 'tenant-a', tenant_id: 'tenant-b', branchId: 'branch-a' }
    ];
    const purchases = [
      { id: 'purchase-a', tenantId: 'tenant-a', branchId: 'branch-a' },
      { id: 'purchase-b', tenant_id: 'tenant-a', branch_id: 'branch-a' }
    ];
    expect(selectValuationLayersForBranch(layers, purchases, 'tenant-a', 'branch-a').map(layer => layer.id))
      .toEqual(['tagged', 'legacy-both']);
  });

  it('uses one invoice bulkGet and an id map instead of per-item invoice reads', () => {
    const start = itemEntryModalSource.indexOf('const loadLastSaleDetails = useCallback');
    const end = itemEntryModalSource.indexOf('const selectProduct =', start);
    const loader = itemEntryModalSource.slice(start, end);
    expect(loader).toContain('db.invoices.bulkGet(invoiceIds)');
    expect(loader).toContain('new Map(invoiceIds.map');
    expect(loader).not.toContain('db.invoices.get(');
    expect(loader).toContain("type !== 'SALE' || invoice.isReturn === true");
    expect(loader).toContain('manualPriceEditedRef.current');
  });
});
