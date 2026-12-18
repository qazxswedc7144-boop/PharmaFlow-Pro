import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Search, FileDown, MoreVertical, Plus, X, Save } from 'lucide-react';
import type { Product } from '@/types';
import { ProductTraceabilityService } from '../services/ProductTraceabilityService';
import type { ProductTraceabilitySummary } from '../services/ProductTraceabilityService';
import { ProductRepository } from '../services/ProductRepository';
import { InventoryService } from '../services/InventoryService';
import { buildReportPrintHtml } from '@/services/data/exportService';
import { authService } from '@features/auth/services/authService';
import { useInventory, useAccounting } from '@/contexts/AppContext';
import { buildInventoryCategoryOptions, resolveProductCategorySelection, resolveProductSelectedCategoryValue } from '@/shared/utils/productCategories';
import { formatDateEN } from '@/utils/dateFormat';
import { buildLedgerRows, filterLedgerRows } from '../utils/inventoryLedger';

type Props = {
  product: Product;
  onBack: () => void;
  can: (permission: string) => boolean;
  addToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
  onDataChanged?: () => Promise<void> | void;
};

export const ProductLedgerPage: React.FC<Props> = ({ product, onBack, can, addToast, onDataChanged }) => {
  const { categories, products } = useInventory();
  const { suppliers } = useAccounting();
  const [trace, setTrace] = useState<ProductTraceabilitySummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [panel, setPanel] = useState<'edit' | 'adjust' | 'batches' | null>(null);
  const [saving, setSaving] = useState(false);
  const [submittingAdjustment, setSubmittingAdjustment] = useState(false);
  const [adjustment, setAdjustment] = useState({ direction: 'in' as 'in' | 'out', quantity: '', reason: '' });
  const [draft, setDraft] = useState<any>(product);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDraft(product);
  }, [product]);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const categoryOptions = useMemo(() => buildInventoryCategoryOptions(categories, products), [categories, products]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    ProductTraceabilityService.getProductTraceability(product.id)
      .then(result => { if (active) setTrace(result); })
      .catch(error => { if (active) setLoadError(error instanceof Error ? error.message : 'تعذر تحميل بطاقة الصنف'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [product.id]);

  // remainingStock is derived by ProductTraceabilityService from trusted tenant+branch warehouseStock rows only.
  const currentStock = trace ? trace.remainingStock : 0;
  const ledgerRows = useMemo(() => trace ? buildLedgerRows(trace.movements as any[], currentStock) : [], [trace, currentStock]);
  const visibleRows = useMemo(() => filterLedgerRows(ledgerRows, query), [ledgerRows, query]);
  const user = authService.getCurrentUser() as any;
  const branchLabel = String(user?.branchName || user?.Branch_Name || 'المخزن الرئيسي');

  const exportPdf = async () => {
    if (!trace) return;
    try {
      const html = await buildReportPrintHtml(
        'بطاقة حركة الصنف',
        ['البيان', 'التاريخ', 'الاسم', 'وارد', 'منصرف', 'رصيد'],
        ledgerRows.map(row => [row.typeLabel, row.dateFormatted, row.partyDisplay, row.inQty || '—', row.outQty || '—', row.balanceAfter]),
        `بطاقة-مخزون-${String(trace.productName || 'صنف').replace(/[^\u0600-\u06FF\w-]/g, '-')}`,
        { branchName: branchLabel, recordCount: ledgerRows.length, printedAt: formatDateEN(new Date()) }
      );
      const frame = document.createElement('iframe');
      frame.title = 'طباعة بطاقة حركة الصنف';
      frame.style.position = 'fixed'; frame.style.width = '1px'; frame.style.height = '1px';
      frame.style.opacity = '0'; frame.style.border = '0';
      document.body.appendChild(frame);
      const printDocument = frame.contentDocument;
      const printWindow = frame.contentWindow;
      if (!printDocument || !printWindow) throw new Error('تعذر تجهيز نافذة الطباعة');
      printDocument.open(); printDocument.write(html); printDocument.close();
      printWindow.addEventListener('afterprint', () => frame.remove(), { once: true });
      printWindow.addEventListener('load', () => { printWindow.focus(); printWindow.print(); }, { once: true });
    } catch (error) {
      addToast(error instanceof Error ? error.message : 'تعذر تصدير بطاقة الصنف إلى PDF', 'error');
    }
  };

  const refreshAfterPersist = async () => {
    try {
      await onDataChanged?.();
    } catch (error) {
      console.warn('ProductLedgerPage: global inventory refresh failed after a persisted operation.', error);
    }
    try {
      const updated = await ProductTraceabilityService.getProductTraceability(product.id);
      setTrace(updated);
      setLoadError('');
    } catch (error) {
      console.warn('ProductLedgerPage: ledger refresh failed after a persisted operation.', error);
      setLoadError('تم حفظ العملية، لكن تعذر تحديث عرض بطاقة الصنف. أعد تحميل البيانات للمراجعة.');
    }
  };

  const saveProduct = async () => {
    if (!can('inventory.product.update') || saving) return;
    setSaving(true);
    try {
      await ProductRepository.save(draft);
    } catch (error) {
      addToast(error instanceof Error ? error.message : 'تعذر حفظ بيانات الصنف', 'error');
      setSaving(false);
      return;
    }
    setSaving(false);
    addToast('تم تحديث بيانات الصنف بنجاح', 'success');
    setPanel(null);
    await refreshAfterPersist();
  };

  const submitAdjustment = async () => {
    const qty = Number(adjustment.quantity);
    if (submittingAdjustment || !can('inventory.adjust') || !Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0 || !adjustment.reason.trim()) return;
    setSubmittingAdjustment(true);
    try {
      await InventoryService.recordMovement({
        type: 'ADJUSTMENT', productId: product.id, warehouseId: 'WH-MAIN',
        quantity: adjustment.direction === 'in' ? qty : -qty,
        sourceDocId: `ADJ-${Date.now()}`, sourceDocType: 'ADJUSTMENT',
        userId: user?.User_Email || user?.id || 'SYSTEM', notes: adjustment.reason.trim()
      });
    } catch (error) {
      addToast(error instanceof Error ? error.message : 'فشل تسجيل التسوية المخزنية', 'error');
      setSubmittingAdjustment(false);
      return;
    }
    setSubmittingAdjustment(false);
    addToast('تم تسجيل التسوية المخزنية', 'success');
    setPanel(null);
    setAdjustment({ direction: 'in', quantity: '', reason: '' });
    await refreshAfterPersist();
  };

  const name = trace?.productName || product.name || product.Name || 'صنف';
  const selectedCategory = resolveProductSelectedCategoryValue(product as any, categoryOptions);
  const categoryName = categoryOptions.find(option => option.value === selectedCategory)?.categoryName || trace?.categoryName || product.categoryName || 'بدون تصنيف';

  return (
    <section className="fixed inset-0 z-[90] flex h-[100dvh] flex-col bg-[#F7FAF9] font-cairo" dir="rtl">
      <header className="flex min-h-[68px] shrink-0 items-center gap-2 bg-[#1E4D4D] px-3 py-3 text-white shadow-md">
        <button type="button" onClick={onBack} aria-label="العودة إلى قائمة المخزون" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl hover:bg-white/10"><ArrowLeft size={21} /></button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-black">{name}</h1>
          <span className="mt-1 inline-block max-w-full truncate rounded-full bg-white/15 px-2 py-0.5 text-[10px] font-bold">{categoryName}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" onClick={() => setSearchOpen(v => !v)} aria-label="بحث" className="flex h-11 w-10 items-center justify-center rounded-xl hover:bg-white/10"><Search size={19} /></button>
          <button type="button" onClick={exportPdf} aria-label="تصدير PDF" disabled={!trace} className="flex h-11 w-10 items-center justify-center rounded-xl hover:bg-white/10 disabled:opacity-40"><FileDown size={19} /></button>
          <div className="relative" ref={menuRef}>
            <button type="button" onClick={() => setMenuOpen(v => !v)} aria-label="المزيد" className="flex h-11 w-10 items-center justify-center rounded-xl hover:bg-white/10"><MoreVertical size={20} /></button>
            {menuOpen && <div className="absolute left-0 top-12 z-20 w-52 overflow-hidden rounded-xl border border-slate-200 bg-white py-1 text-right text-xs font-bold text-slate-700 shadow-xl">
              <button className="min-h-11 w-full px-3 text-right hover:bg-emerald-50" onClick={() => { setDraft(product); setPanel('edit'); setMenuOpen(false); }}>تعديل بيانات الصنف</button>
              <button className="min-h-11 w-full px-3 text-right hover:bg-emerald-50" onClick={() => { setPanel('adjust'); setMenuOpen(false); }}>تسوية مخزنية</button>
              <button className="min-h-11 w-full px-3 text-right hover:bg-emerald-50" onClick={() => { setPanel('batches'); setMenuOpen(false); }}>الدفعات والمطابقة</button>
            </div>}
          </div>
        </div>
      </header>

      {searchOpen && <div className="shrink-0 border-b border-slate-200 bg-white p-2"><input autoFocus value={query} onChange={e => setQuery(e.target.value)} placeholder="ابحث في الحركات..." className="h-11 w-full rounded-xl border border-emerald-200 bg-slate-50 px-3 text-sm font-bold outline-none focus:border-[#1E4D4D]" /></div>}

      <main className="min-h-0 flex-1 overflow-auto p-2 sm:p-4">
        {loading && <div className="rounded-xl bg-white p-6 text-center text-sm font-bold text-slate-500">جارٍ تحميل بطاقة الصنف...</div>}
        {!loading && loadError && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-bold text-red-700">تعذر تحميل بيانات الصنف: {loadError}</div>}
        {!loading && !loadError && trace && (
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            <div className="w-full">
              <table className="w-full table-fixed border-collapse text-right text-[10px] sm:text-xs">
                <thead className="sticky top-0 z-10 bg-[#1E4D4D] text-white"><tr>
                  {['البيان', 'التاريخ', 'الاسم', 'وارد', 'منصرف', 'رصيد'].map((heading, index) => <th key={heading} className={`sticky top-0 px-1 py-2 text-[9px] leading-tight font-black break-words ${index >= 3 ? 'text-center tabular-nums' : 'text-right'}`}>{heading}</th>)}
                </tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {visibleRows.map(row => <tr key={row.id} className="hover:bg-slate-50">
                    <td className="px-1 py-2 text-[10px] leading-tight font-bold break-words text-[#1E4D4D]">{row.typeLabel}</td>
                    <td className="px-1 py-2 text-[9px] leading-tight font-semibold tabular-nums text-slate-500 break-words">{row.dateFormatted}</td>
                    <td className="max-w-0 px-1 py-2 text-[10px] leading-tight font-semibold break-words">{row.partyDisplay || '—'}</td>
                    <td className="px-1 py-2 text-center text-[10px] sm:text-xs font-black tabular-nums text-emerald-600">{row.inQty || '—'}</td>
                    <td className="px-1 py-2 text-center text-[10px] sm:text-xs font-black tabular-nums text-red-600">{row.outQty || '—'}</td>
                    <td className={`px-1 py-2 text-center text-[10px] sm:text-xs font-black tabular-nums ${row.balanceAfter <= 0 ? 'text-red-700' : 'text-[#1E4D4D]'}`}>{row.balanceAfter}</td>
                  </tr>)}
                </tbody>
              </table>
            </div>
            {visibleRows.length === 0 && <div className="p-8 text-center text-sm font-bold text-slate-400">لا توجد حركات مسجلة لهذا الصنف</div>}
          </div>
        )}
      </main>

      <footer className="flex min-h-[58px] shrink-0 items-center justify-between gap-2 bg-[#1E4D4D] px-3 py-2 text-white">
        <div className="flex min-w-0 items-center gap-2"><span className="truncate text-xs font-bold">{branchLabel}</span><button disabled aria-disabled="true" className="h-9 w-8 rounded-lg bg-white/10 opacity-40">‹</button><button disabled aria-disabled="true" className="h-9 w-8 rounded-lg bg-white/10 opacity-40">›</button></div>
        <button type="button" onClick={() => setPanel('adjust')} aria-label="تسوية مخزنية" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-white text-[#1E4D4D]"><Plus size={22} /></button>
      </footer>

      {panel && <div className="fixed inset-0 z-[100] flex items-end justify-center bg-slate-950/50 p-2 sm:items-center">
        <div className="max-h-[88dvh] w-full max-w-xl overflow-y-auto rounded-2xl bg-white p-4 shadow-2xl" dir="rtl">
          <div className="mb-4 flex items-center justify-between"><h2 className="text-base font-black text-[#1E4D4D]">{panel === 'edit' ? 'تعديل بيانات الصنف' : panel === 'adjust' ? 'تسوية مخزنية' : 'الدفعات والمطابقة'}</h2><button onClick={() => setPanel(null)} className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100"><X size={18} /></button></div>
          {panel === 'edit' && <div className="space-y-3">
            <input aria-label="اسم الصنف" value={draft.name || draft.Name || ''} onChange={e => setDraft({ ...draft, name: e.target.value, Name: e.target.value })} className="h-11 w-full rounded-xl border px-3 text-sm font-bold" placeholder="اسم الصنف" />
            <div className="grid grid-cols-2 gap-2"><input aria-label="سعر البيع" type="number" value={draft.price ?? draft.UnitPrice ?? 0} onChange={e => setDraft({ ...draft, price: Number(e.target.value), UnitPrice: Number(e.target.value) })} className="h-11 rounded-xl border px-3 text-sm" /><input aria-label="الحد الأدنى" type="number" value={draft.MinLevel ?? 5} onChange={e => setDraft({ ...draft, MinLevel: Number(e.target.value) })} className="h-11 rounded-xl border px-3 text-sm" /></div>
            <select aria-label="المورد الرئيسي" value={draft.supplierId || ''} onChange={e => { const supplier = suppliers.find((item: any) => String(item.Supplier_ID || item.id) === e.target.value); setDraft({ ...draft, supplierId: e.target.value, supplierName: supplier?.Supplier_Name || supplier?.name || '' }); }} className="h-11 w-full rounded-xl border px-3 text-sm"><option value="">اختر المورد الرئيسي</option>{suppliers.map((supplier: any) => <option key={supplier.Supplier_ID || supplier.id} value={supplier.Supplier_ID || supplier.id}>{supplier.Supplier_Name || supplier.name}</option>)}</select>
            <input aria-label="تاريخ الصلاحية" type="date" dir="rtl" className="h-11 w-full rounded-xl border px-3 text-center text-sm" value={draft.ExpiryDate || ''} onChange={e => setDraft({ ...draft, ExpiryDate: e.target.value })} />
            <select aria-label="التصنيف" className="h-11 w-full rounded-xl border px-3 text-sm" value={resolveProductSelectedCategoryValue(draft, categoryOptions)} onChange={e => { const selected = resolveProductCategorySelection(e.target.value, categoryOptions); setDraft({ ...draft, categoryId: selected.categoryId, categoryName: selected.categoryName }); }}>
              <option value="">اختر تصنيفاً</option>{categoryOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            {can('inventory.product.update') && <button disabled={saving} onClick={saveProduct} className="min-h-11 w-full rounded-xl bg-[#1E4D4D] px-4 text-sm font-black text-white disabled:opacity-50"><Save size={16} className="ml-2 inline" />{saving ? 'جارٍ الحفظ...' : 'حفظ البيانات'}</button>}
          </div>}
          {panel === 'adjust' && <div className="space-y-3">
            <div className="flex gap-2"><button onClick={() => setAdjustment(v => ({ ...v, direction: 'in' }))} className={`min-h-11 flex-1 rounded-xl font-black ${adjustment.direction === 'in' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100'}`}>إضافة</button><button onClick={() => setAdjustment(v => ({ ...v, direction: 'out' }))} className={`min-h-11 flex-1 rounded-xl font-black ${adjustment.direction === 'out' ? 'bg-red-100 text-red-800' : 'bg-slate-100'}`}>خصم</button></div>
            <input type="number" min="1" value={adjustment.quantity} onChange={e => setAdjustment(v => ({ ...v, quantity: e.target.value }))} className="h-11 w-full rounded-xl border px-3 text-sm" placeholder="الكمية" />
            <textarea value={adjustment.reason} onChange={e => setAdjustment(v => ({ ...v, reason: e.target.value }))} className="min-h-24 w-full rounded-xl border p-3 text-sm" placeholder="سبب التسوية" />
            {can('inventory.adjust') && <button disabled={submittingAdjustment} onClick={submitAdjustment} className="min-h-11 w-full rounded-xl bg-[#1E4D4D] font-black text-white disabled:opacity-50">{submittingAdjustment ? 'جارٍ التسجيل...' : 'تأكيد التسوية المخزنية'}</button>}
          </div>}
          {panel === 'batches' && <div className="space-y-3">
            {(trace?.batches || []).map((batch, index) => <div key={`${batch.batchNumber}-${index}`} className="rounded-xl border border-slate-100 bg-slate-50 p-3"><div className="flex justify-between gap-2"><strong className="text-sm">{String(batch.batchNumber || '').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '').trim() || 'دفعة'}</strong><span className="text-xs tabular-nums">{batch.remainingQty}</span></div><p className="mt-1 text-xs text-slate-500">الصلاحية: {formatDateEN(batch.expiryDate)}</p></div>)}
            {(!trace?.batches || trace.batches.length === 0) && <p className="py-4 text-center text-sm text-slate-400">لا توجد دفعات مسجلة</p>}
            <div className="rounded-xl border border-slate-200 p-3 text-sm"><p className="font-black text-[#1E4D4D]">ملخص المطابقة</p><p className="mt-2">الرصيد الدفتري: {trace?.reconciliation.bookBalance ?? '—'}</p><p>الرصيد الحالي: {trace?.reconciliation.currentStockQuantity ?? '—'}</p><p>رصيد الدفعات: {trace?.reconciliation.layersSum ?? '—'}</p><p className="mt-2 font-bold">{trace?.reconciliation.status === 'MATCHED' ? 'الأرصدة متطابقة' : trace?.reconciliation.status === 'WARNING' ? 'توجد ملاحظات تحتاج مراجعة' : 'توجد فروقات تحتاج مراجعة'}</p></div>
          </div>}
        </div>
      </div>}
    </section>
  );
};

export default ProductLedgerPage;
