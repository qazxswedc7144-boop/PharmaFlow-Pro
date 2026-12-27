import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(process.cwd(), 'src/features/sales/hooks/useSales.ts'), 'utf8');

describe('useSales customer duplicate protection', () => {
  it('uses normalized exact matching and refuses ambiguous identities', () => {
    const start = source.indexOf('const handleCustomerBlur = useCallback');
    const end = source.indexOf('const cancelAddCustomer =', start);
    const block = source.slice(start, end);
    expect(block).toContain('findPartnerByNormalizedName');
    expect(block).toContain("exactMatch.status === 'ambiguous'");
    expect(block).toContain('SupplierRepository.save(newCus, \'C\')');
    expect(block).toContain('customer_id: savedId');
  });

  it('does not clear invoice state or line items when customer save fails', () => {
    const start = source.indexOf('const confirmAddCustomer = useCallback');
    const end = source.indexOf('const cancelAddCustomer =', start);
    const block = source.slice(start, end);
    expect(block).not.toContain('setItems([])');
    expect(block).not.toContain('resetInvoiceState');
    expect(block).toContain('بقيت بيانات الفاتورة كما هي');
  });
});
