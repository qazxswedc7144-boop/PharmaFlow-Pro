import { describe, expect, it } from 'vitest';
import { resolveSmartImportSupplierSelection } from './smartImportSupplierResolution';

const suppliers = [
  { id: 'supplier-a', Supplier_ID: 'supplier-a', Supplier_Name: 'Alpha Medical' },
  { id: 'supplier-b', Supplier_ID: 'supplier-b', Supplier_Name: 'Beta Pharma' }
] as any;

describe('resolveSmartImportSupplierSelection', () => {
  it('prefers canonical supplier id over an ambiguous OCR supplier name', () => {
    expect(resolveSmartImportSupplierSelection({
      appliedSupplierId: 'supplier-b', appliedSupplierName: 'Beta Pharma'
    } as any, 'Alpha Medical', suppliers, '')).toEqual({ supplierId: 'supplier-b', supplierName: 'Beta Pharma' });
  });
  it('does not use fuzzy OCR matching when canonical result has no supplier id', () => {
    expect(resolveSmartImportSupplierSelection({
      appliedSupplierId: '', appliedSupplierName: ''
    } as any, 'Alpha Medical', suppliers, 'current')).toEqual({ supplierId: 'current', supplierName: '' });
  });
  it('keeps legacy text matching only when canonical result is absent', () => {
    expect(resolveSmartImportSupplierSelection(undefined, 'Alpha Medical', suppliers, '')).toEqual({
      supplierId: 'supplier-a', supplierName: 'Alpha Medical'
    });
  });
});
