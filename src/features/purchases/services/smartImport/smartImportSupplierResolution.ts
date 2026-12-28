import type { Supplier } from '@/types';
import type { CanonicalResolutionResult } from './batchProcessing/types';

export interface SmartImportSupplierSelection {
  supplierId: string;
  supplierName: string;
}

/** Prefer the canonical supplier identity; use OCR text matching only for legacy callers. */
export function resolveSmartImportSupplierSelection(
  canonicalResult: CanonicalResolutionResult | undefined,
  detectedSupplier: string | undefined,
  suppliers: Supplier[],
  currentSupplierId: string
): SmartImportSupplierSelection {
  if (canonicalResult) {
    const canonicalId = String(canonicalResult.appliedSupplierId || '').trim();
    if (!canonicalId) return { supplierId: currentSupplierId, supplierName: '' };
    const supplier = suppliers.find(item => String(item.id || item.Supplier_ID || '') === canonicalId);
    return { supplierId: canonicalId, supplierName: canonicalResult.appliedSupplierName || supplier?.Supplier_Name || '' };
  }
  const normalizedDetected = detectedSupplier?.trim().toLowerCase();
  if (!normalizedDetected) return { supplierId: currentSupplierId, supplierName: '' };
  const match = suppliers.find(item => {
    const name = (item.Supplier_Name || '').toLowerCase();
    return name.includes(normalizedDetected) || normalizedDetected.includes(name);
  });
  return match
    ? { supplierId: match.id || match.Supplier_ID || currentSupplierId, supplierName: match.Supplier_Name || '' }
    : { supplierId: currentSupplierId, supplierName: '' };
}
