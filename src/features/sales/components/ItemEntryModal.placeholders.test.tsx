import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'src/features/sales/components/ItemEntryModal.tsx'), 'utf8');

describe('ItemEntryModal price and stock placeholder contracts', () => {
  it('uses customer-aware branch-scoped last-sale data for every sale mode', () => {
    expect(source).toContain("import { normalizeSpecificCustomerId, resolveLastSalePriceForBranch } from '../utils/lastSalePrice'");
    expect(source).toContain('resolveLastSalePriceForBranch(prodId, requestedCustomerId)');
    expect(source).toContain('await refreshLastSalePrice(prodId, customerId)');
    expect(source).toContain("const faintPriceHint = mode === 'purchase'");
    expect(source).toContain(": mode === 'sale'");
    expect(source).toContain("(mode === 'purchase' || (mode === 'sale' && canOverrideSalePrice))");
    expect(source).not.toContain('priceIntelligenceService.getSuggestedPrice');
    expect(source).toContain('lastSalePrice !== null');
  });
  it('leaves authorized ordinary sale price blank while preserving locked cashier auto-fill', () => {
    expect(source).toContain("if (mode === 'sale' && canOverrideSalePrice && !isEditSession) setTempPrice('')");
    expect(source).toContain('const allowAutomaticSystemPrice = !canOverrideSalePrice && !isEditSession;');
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
    expect(source).toContain('customerNow === customerAtStart');
    expect(source).toContain('salePriceRequestId === lastSalePriceRequestIdRef.current');
    expect(source).toContain('customerIdRef.current = customerId');
  });
  it('refreshes advisory price on customer changes without resetting inputs', () => {
    expect(source).toContain('void refreshLastSalePrice(selectedProductId, customerId)');
    expect(source).toContain('[customerId, selectedProductId, isOpen, mode, refreshLastSalePrice]');
    expect(source).toContain("setTempPrice(sessionData.price ?? '')");
    expect(source).toContain("setTempQty(sessionData.qty || '')");
  });
  it('keeps purchase-price lookup restricted to purchase mode', () => {
    expect(source).toContain('resolveLastPurchasePriceForBranch(prodId)');
    expect(source).not.toContain('resolveLastPurchasePriceForBranch(prodId, customerId)');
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
    expect(source).toContain('const requestedCustomerId = normalizeSpecificCustomerId(customerId)');
    expect(source).toContain('tenantValues.every((value: string) => value.trim() === tenantId)');
    expect(source).toContain('branchValues.every((value: string) => value.trim() === branchId)');
    expect(source).toContain('Metadata only: isolated lastSalePrice resolver is the sole price-hint source.');
    expect(source).toContain("mode === 'sale' && lastSalePrice !== null");
    expect(source).not.toContain('setLastSellingPriceSuggestion');
    expect(source).not.toContain('setTempPrice(lastPrice)');
  });
});
