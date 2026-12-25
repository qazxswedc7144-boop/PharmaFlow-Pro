import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'src/features/sales/components/ItemEntryModal.tsx'), 'utf8');

describe('ItemEntryModal price and stock placeholder contracts', () => {
  it('uses only branch-scoped last-sale data for normal sale hints', () => {
    expect(source).toContain("import { resolveLastSalePriceForBranch } from '../utils/lastSalePrice'");
    expect(source).toContain('setLastSalePrice(latestSale?.price ?? null)');
    expect(source).not.toContain('priceIntelligenceService.getSuggestedPrice');
    expect(source).toContain('lastSalePrice !== null');
  });
  it('leaves authorized ordinary sale price blank while preserving locked cashier auto-fill', () => {
    expect(source).toContain("mode === 'sale' && !isReturnMode && canOverrideSalePrice && !isEditSession");
    expect(source).toContain('allowAutomaticSystemPrice &&');
    expect(source).toContain("disabled={mode === 'sale' && !canOverrideSalePrice}");
    expect(source).toContain("readOnly={mode === 'sale' && !canOverrideSalePrice}");
    expect(source).toContain('<Lock size={10} />');
    expect(source).toContain('السعر نظامي');
  });
  it('preserves edit-session initial quantity and price and rejects stale item responses', () => {
    expect(source).toContain("setTempQty(sessionData.qty || '')");
    expect(source).toContain("setTempPrice(sessionData.price ?? '')");
    expect(source).toContain('lastSalePriceProductIdRef.current !== prodId');
    expect(source).toContain('lastSalePriceRequestIdRef.current');
  });
  it('invalidates sale-price reads on item changes and modal close and validates active tenant/branch', () => {
    expect(source).toContain('lastSalePriceRequestIdRef.current += 1');
    expect(source).toContain('tenantNow === tenantAtStart');
    expect(source).toContain('branchNow === branchAtStart');
  });
  it('uses projected branch stock only after matching live stock has loaded', () => {
    expect(source).toContain('const projectedStockPlaceholder');
    expect(source).toContain('loadedStockProductId === selectedProductId');
    expect(source).toContain('placeholder={projectedStockPlaceholder !== null');
    expect(source).toContain('excludeItemId: initialData?.id');
  });
  it('renders a mobile quick-fill dash only for editable fields with a positive hint', () => {
    expect(source).toContain('const showPriceQuickFill = faintPriceHint !== null && faintPriceHint > 0');
    expect(source).toContain('aria-label="تعبئة السعر المقترح"');
    expect(source).toContain('setTempPrice(String(faintPriceHint))');
    expect(source).toContain('w-8 h-8 flex items-center justify-center');
    expect(source).toContain('pr-10 pl-2 md:pr-11 md:pl-3');
    const buttonStart = source.indexOf('aria-label="تعبئة السعر المقترح"');
    const buttonEnd = source.indexOf('</button>', buttonStart);
    const quickFillHandler = source.slice(buttonStart, buttonEnd);
    expect(quickFillHandler).toContain('setTempPrice(String(faintPriceHint))');
    expect(quickFillHandler).not.toContain('onAdd(');
    expect(quickFillHandler).not.toContain('onClose(');
    expect(source).toContain('sum: parseFloat(tempQty as string) * parseFloat(tempPrice as string)');
  });
  it('keeps the existing return-mode details path and excludes returns from normal-sale hints', () => {
    expect(source).toContain("if (isReturnMode && mode === 'sale')");
    expect(source).toContain('loadLastSaleDetails(p.id)');
    expect(source).toContain("mode === 'sale' && !isReturnMode");
  });
});
