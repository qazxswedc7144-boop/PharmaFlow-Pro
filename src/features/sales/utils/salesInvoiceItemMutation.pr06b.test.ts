import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const loadMutation = async (): Promise<any | null> => {
  try {
    return await import(/* @vite-ignore */ './salesInvoiceItemMutation');
  } catch {
    return null;
  }
};
const salesModuleSource = readFileSync(new URL('../pages/SalesModule.tsx', import.meta.url), 'utf8');
const itemEntryModalSource = readFileSync(new URL('../components/ItemEntryModal.tsx', import.meta.url), 'utf8');

describe('PR-06B sales invoice item mutation behavior', () => {
  it('normalizes edit data while preserving aliases and batch metadata', async () => {
    const mutation = await loadMutation();
    expect(mutation, 'salesInvoiceItemMutation helper must exist').not.toBeNull();
    if (!mutation) return;
    const normalized = mutation.normalizeSalesInvoiceItemForEdit({
      id: 'line-1', productId: 'product-1', productName: 'Amoxicillin',
      quantity: '3', unitPrice: '12.5', expiryDate: '31/12/2027',
      notes: 'keep cold', category: 'medicine', batchId: 'batch-1',
      batchNumber: 'LOT-001', row_order: 7,
    });
    expect(normalized).toMatchObject({
      id: 'line-1', product_id: 'product-1', productId: 'product-1',
      name: 'Amoxicillin', productName: 'Amoxicillin', qty: 3, quantity: 3,
      price: 12.5, unitPrice: 12.5, expiryDate: '2027-12-31',
      note: 'keep cold', notes: 'keep cold', category: 'medicine',
      batchId: 'batch-1', batchNumber: 'LOT-001', row_order: 7,
    });
  });

  it('updates an existing row in place and synchronizes aliases including an explicitly cleared note', async () => {
    const mutation = await loadMutation();
    expect(mutation, 'salesInvoiceItemMutation helper must exist').not.toBeNull();
    if (!mutation) return;
    const previous = [
      { id: 'before', name: 'First', qty: 1, quantity: 1, price: 2, unitPrice: 2, row_order: 1 },
      {
        id: 'line-1', product_id: 'product-1', productId: 'product-1',
        name: 'Old name', productName: 'Old name', qty: 2, quantity: 2,
        price: 10, unitPrice: 10, sum: 20, subtotal: 20,
        note: 'old note', notes: 'old note', expiryDate: '2027-12-31',
        batchId: 'batch-1', batchNumber: 'LOT-001', row_order: 9,
      },
      { id: 'after', name: 'Last', qty: 1, quantity: 1, price: 3, unitPrice: 3, row_order: 3 },
    ];
    const updated = mutation.applySalesItemMutation(previous, {
      id: 'line-1', productId: 'product-1', name: 'New name',
      qty: 4, price: 15, expiryDate: '', note: '',
    }, 'INV-001');
    expect(updated.map((item: any) => item.id)).toEqual(['before', 'line-1', 'after']);
    expect(updated[1]).toMatchObject({
      row_order: 9, batchId: 'batch-1', batchNumber: 'LOT-001',
      qty: 4, quantity: 4, price: 15, unitPrice: 15,
      sum: 60, subtotal: 60, note: '', notes: '',
      product_id: 'product-1', productId: 'product-1',
      name: 'New name', productName: 'New name', expiryDate: '2027-12-31',
    });
  });

  it('merges the same registered product only when the sale price is identical', async () => {
    const mutation = await loadMutation();
    expect(mutation, 'salesInvoiceItemMutation helper must exist').not.toBeNull();
    if (!mutation) return;
    const previous = [{
      id: 'line-1', product_id: 'product-1', productId: 'product-1',
      name: 'Amoxicillin', qty: 2, quantity: 2, price: 10, unitPrice: 10,
      sum: 20, subtotal: 20, row_order: 1,
    }];
    const merged = mutation.applySalesItemMutation(previous, {
      id: 'new-line', productId: 'product-1', name: 'Amoxicillin', qty: 3, price: 10,
    }, 'INV-001');
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      qty: 5, quantity: 5, sum: 50, subtotal: 50, price: 10, unitPrice: 10,
    });
  });

  it('merges manually entered rows by name only when the price is identical', async () => {
    const mutation = await loadMutation();
    expect(mutation, 'salesInvoiceItemMutation helper must exist').not.toBeNull();
    if (!mutation) return;
    const previous = [{
      id: 'manual-old', product_id: 'manual-old', productId: 'manual-old',
      name: 'Custom item', qty: 1, quantity: 1, price: 4, unitPrice: 4,
      sum: 4, subtotal: 4, row_order: 1,
    }];
    const merged = mutation.applySalesItemMutation(previous, {
      id: 'manual-new', productId: 'manual-new', name: 'Custom item', qty: 2, price: 4,
    }, 'INV-001');
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ qty: 3, quantity: 3, sum: 12, subtotal: 12 });
  });

  it('keeps a same-product row separate when its incoming price differs', async () => {
    const mutation = await loadMutation();
    expect(mutation, 'salesInvoiceItemMutation helper must exist').not.toBeNull();
    if (!mutation) return;
    const previous = [{
      id: 'line-1', product_id: 'product-1', productId: 'product-1',
      name: 'Amoxicillin', qty: 2, quantity: 2, price: 10, unitPrice: 10,
      sum: 20, subtotal: 20, row_order: 1,
    }];
    const result = mutation.applySalesItemMutation(previous, {
      id: 'new-line', productId: 'product-1', name: 'Amoxicillin', qty: 3, price: 12,
    }, 'INV-001');
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ qty: 2, price: 10, sum: 20 });
    expect(result[1]).toMatchObject({
      qty: 3, quantity: 3, price: 12, unitPrice: 12, sum: 36, subtotal: 36,
    });
  });

  it('preserves the existing expiry date when an update has no expiry date', async () => {
    const mutation = await loadMutation();
    expect(mutation, 'salesInvoiceItemMutation helper must exist').not.toBeNull();
    if (!mutation) return;
    const result = mutation.applySalesItemMutation([{
      id: 'line-1', product_id: 'product-1', qty: 1, quantity: 1,
      price: 5, unitPrice: 5, sum: 5, subtotal: 5, expiryDate: '2028-06-30',
    }], {
      id: 'line-1', productId: 'product-1', name: 'Medicine',
      qty: 2, price: 5, expiryDate: '',
    }, 'INV-001');
    expect(result[0]?.expiryDate).toBe('2028-06-30');
  });
});

describe('PR-06B SalesModule integration contract', () => {
  it('removes the legacy edit modal and its state/handler', () => {
    expect(salesModuleSource).not.toContain('InvoiceItemEditModal');
    expect(salesModuleSource).not.toContain('isEditModalOpen');
    expect(salesModuleSource).not.toContain('handleSaveModalData');
  });
  it('uses fail-closed sales price override permission and passes it to ItemEntryModal', () => {
    expect(salesModuleSource).toContain("useAuthStore((s) => s.hasPermission('sales.price.override'))");
    expect(salesModuleSource).toContain('canOverrideSalePrice={canOverrideSalePrice}');
  });
  it('prefers explicit selected-product price, including zero, before UnitPrice fallback', () => {
    expect(salesModuleSource).toContain('selectedProduct.price ?? selectedProduct.UnitPrice');
    expect(salesModuleSource).toContain("tempPrice !== '' && tempPrice !== null && tempPrice !== undefined");
  });
  it('normalizes pricing errors into the Arabic user-facing message', () => {
    expect(salesModuleSource).toContain("ErrorManager.normalizeError(pricingError, 'SALES').arabicMessage");
  });
  it('uses the single ItemEntryModal for row editing and blocks locked or recovery invoices', () => {
    expect(salesModuleSource).toContain('if (isLocked || isRecovery) return;');
    expect(salesModuleSource).toContain('setSelectedProduct(null)');
    expect(salesModuleSource).toContain('setIsDetailModalOpen(true)');
  });
  it('clears selected/editing state before opening a fresh item entry session', () => {
    expect(salesModuleSource).toContain('setEditingItem(null);');
    expect(salesModuleSource).toContain('setSelectedProduct(null);');
  });
});

describe('PR-06B legacy price warning', () => {
  it('compares the current editable price with catalog price so reset clears the warning', () => {
    expect(itemEntryModalSource).toContain('Number(tempPrice)');
    expect(itemEntryModalSource).not.toContain('const previousPrice = Number(initialData?.price)');
  });
});
