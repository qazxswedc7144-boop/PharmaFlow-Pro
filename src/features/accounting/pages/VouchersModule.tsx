import { ModuleBackButton } from '@/components/shared/ModuleBackButton';
import React, { useState, useMemo, useEffect } from 'react';
import { db, getCurrentUserSession } from '@/core/db';
import { SupplierRepository } from '@/database/repositories/SupplierRepository';
import { generateEntityUuid } from '@/utils/uuid';
import { voucherService } from '@features/accounting/services/voucherService';
import { useUI } from '@/contexts/AppContext';
import { useUiPermissionCheck } from '@/utils/uiPermissions';
import { Supplier, Voucher } from '@/types';
import { ArrowDownCircle, ArrowUpRight, CreditCard, Wallet, X } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { matchesPartnerExactSearch, matchesPartnerId, matchesPartnerSearch, normalizePartnerSearchValue, resolvePartnerDisplayName, resolvePartnerId } from '../utils/partnerSearch';
import { generateReceiptVoucherNumber } from '../utils/voucherNumber';

interface VouchersModuleProps {
  onNavigate?: (view: string) => void;
  initialType?: 'RECEIPT' | 'PAYMENT';
}

const getToday = () => new Date().toISOString().split('T')[0];

const formatVoucherDate = (value?: string) => {
  if (!value) return '';
  const raw = value.slice(0, 10);
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[1]}/${match[2]}/${match[3]}` : raw.replace(/-/g, '/');
};

const findVoucherPartner = (voucher: Voucher, customers: Supplier[], suppliers: Supplier[]) => {
  const partners = voucher.type === 'RECEIPT' ? customers : suppliers;
  return partners.find(partner => matchesPartnerId(partner as any, voucher.partnerId));
};

const getTimestamp = (value?: string) => {
  const timestamp = value ? new Date(value).getTime() : 0;
  return Number.isFinite(timestamp) ? timestamp : 0;
};

const VouchersModule: React.FC<VouchersModuleProps> = ({ onNavigate, initialType = 'RECEIPT' }) => {
  const { version, refreshGlobal, addToast, currency } = useUI();
  const can = useUiPermissionCheck();
  const [vType, setVType] = useState<'RECEIPT' | 'PAYMENT'>(initialType);
  const [searchTerm, setSearchTerm] = useState('');
  const [archiveFilter, setArchiveFilter] = useState<'ALL' | 'RECEIPT' | 'PAYMENT' | 'TODAY'>('ALL');
  const [history, setHistory] = useState<Voucher[]>([]);
  const [customers, setCustomers] = useState<Supplier[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [loading, setLoading] = useState(false);
  const [partnerSearch, setPartnerSearch] = useState('');
  const [showPartnerDropdown, setShowPartnerDropdown] = useState(false);
  const [form, setForm] = useState({ partnerId: '', amount: '', notes: '', voucherNumber: initialType === 'RECEIPT' ? generateReceiptVoucherNumber(getToday()) : '', paymentMethod: 'CASH' as 'CASH' | 'TRANSFER', date: getToday() });
  const [dateInput, setDateInput] = useState(formatVoucherDate(getToday()));

  useEffect(() => {
    const handleClickOutside = () => setShowPartnerDropdown(false);
    window.addEventListener('click', handleClickOutside);
    return () => window.removeEventListener('click', handleClickOutside);
  }, []);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;

    const baselineHeight = Math.max(window.innerHeight, viewport.height);
    let keyboardWasOpen = false;
    let blurTimeout: number | null = null;
    let resetFrame: number | null = null;

    const resetOuterScroll = () => {
      if (window.scrollY <= 0 || resetFrame !== null) return;
      resetFrame = window.requestAnimationFrame(() => {
        resetFrame = null;
        if (window.scrollY > 0) {
          window.scrollTo(0, 0);
          document.documentElement.scrollTop = 0;
        }
      });
    };

    const handleViewportResize = () => {
      const keyboardIsOpen = viewport.height < baselineHeight - 120;
      if (keyboardIsOpen) {
        keyboardWasOpen = true;
        return;
      }

      if (keyboardWasOpen && viewport.height >= baselineHeight - 80) {
        keyboardWasOpen = false;
        resetOuterScroll();
      }
    };

    const handleFocusOut = () => {
      if (blurTimeout !== null) window.clearTimeout(blurTimeout);
      blurTimeout = window.setTimeout(() => {
        blurTimeout = null;
        const activeElement = document.activeElement;
        const activeTag = activeElement?.tagName;
        const isFormControl = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
        if (!isFormControl && window.scrollY > 0) resetOuterScroll();
      }, 120);
    };

    viewport.addEventListener('resize', handleViewportResize);
    document.addEventListener('focusout', handleFocusOut);

    return () => {
      viewport.removeEventListener('resize', handleViewportResize);
      document.removeEventListener('focusout', handleFocusOut);
      if (blurTimeout !== null) window.clearTimeout(blurTimeout);
      if (resetFrame !== null) window.cancelAnimationFrame(resetFrame);
    };
  }, []);

  const filteredPartners = useMemo(() => {
    const list = vType === 'RECEIPT' ? customers : suppliers;
    if (!partnerSearch.trim()) return [];
    return list.filter(p => matchesPartnerSearch(p as any, partnerSearch));
  }, [vType, customers, suppliers, partnerSearch]);

  const selectedPartner = useMemo(() => {
    const list = vType === 'RECEIPT' ? customers : suppliers;
    return list.find(p => matchesPartnerId(p as any, form.partnerId));
  }, [vType, customers, suppliers, form.partnerId]);

  useEffect(() => {
    const fetchData = async () => {
      try {
        const session = getCurrentUserSession();
        if (!session.tenantId) {
          throw new Error('FAIL_CLOSED: Voucher archive requires an active tenant session.');
        }

        const [custs, supps, vouchers] = await Promise.all([
          db.getCustomers(),
          db.getSuppliers(),
          db.vouchers.toArray()
        ]);

        setCustomers(custs);
        setSuppliers(supps);
        setHistory(vouchers
          .filter((voucher: Voucher) =>
            voucher.tenantId === session.tenantId &&
            (!session.branchId || voucher.branchId === session.branchId) &&
            (voucher.type === 'RECEIPT' || voucher.type === 'PAYMENT')
          )
          .sort((a: Voucher, b: Voucher) => {
            const dateDifference = getTimestamp(b.date) - getTimestamp(a.date);
            if (dateDifference !== 0) return dateDifference;
            return getTimestamp((b as any).Created_At || (b as any).created_at) -
              getTimestamp((a as any).Created_At || (a as any).created_at);
          }));
      } catch (error) {
        console.error('[VouchersModule] Failed to load voucher archive:', error);
        addToast('تعذر تحميل أرشيف السندات بأمان', 'error');
      }
    };
    void fetchData();
  }, [version, addToast]);

  const resetForm = () => {
    const today = getToday();
    setForm({ partnerId: '', amount: '', notes: '', voucherNumber: vType === 'RECEIPT' ? generateReceiptVoucherNumber(today) : '', paymentMethod: 'CASH', date: today });
    setDateInput(formatVoucherDate(today));
    setPartnerSearch('');
    setShowPartnerDropdown(false);
  };

  const handleSave = async () => {
    let finalPartnerId = form.partnerId;
    if (!form.amount || parseFloat(form.amount) <= 0) {
      addToast('يرجى إدخال مبلغ أكبر من صفر', 'error');
      return;
    }
    if (!form.date) {
      addToast('يرجى إدخال التاريخ بصيغة YYYY/MM/DD', 'error');
      return;
    }
    if (!finalPartnerId) {
      if (!partnerSearch.trim()) {
        addToast('يرجى اختيار أو كتابة اسم المستلم/المسلم', 'error');
        return;
      }
      const exactMatch = (vType === 'RECEIPT' ? customers : suppliers).find(p => matchesPartnerExactSearch(p as any, partnerSearch));
      if (exactMatch) {
        finalPartnerId = resolvePartnerId(exactMatch as any);
      } else {
        if (window.confirm(`الاسم \"${partnerSearch}\" غير موجود. هل تريد إضافته كـ ${vType === 'RECEIPT' ? 'عميل جديد' : 'مورد جديد'}؟`)) {
          try {
            const partnerId = generateEntityUuid();
            const newPartner: Supplier = {
              id: partnerId,
              Supplier_ID: partnerId,
              Customer_ID: partnerId,
              Supplier_Name: partnerSearch.trim(), balance: 0, openingBalance: 0,
              Is_Active: true, updated_at: new Date().toISOString(), version: 1
            };
            finalPartnerId = await SupplierRepository.save(newPartner, vType === 'RECEIPT' ? 'C' : 'S');
            addToast('تم إضافة الاسم الجديد بنجاح', 'success');
          } catch {
            addToast('فشل إضافة الاسم الجديد', 'error');
            return;
          }
        } else return;
      }
    }
    setLoading(true);
    try {
      if (vType === 'RECEIPT') {
        await voucherService.createReceipt({ customer_id: finalPartnerId, amount: parseFloat(form.amount), notes: form.notes, date: new Date(form.date).toISOString(), paymentMethod: form.paymentMethod, voucherNumber: form.voucherNumber });
      } else {
        await voucherService.createPayment({ supplier_id: finalPartnerId, amount: parseFloat(form.amount), notes: form.notes, date: new Date(form.date).toISOString(), paymentMethod: form.paymentMethod, voucherNumber: form.voucherNumber });
      }
      addToast('تم حفظ السند وتحديث الأرصدة بنجاح', 'success');
      resetForm();
      refreshGlobal();
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      addToast(errMsg || 'فشل الحفظ', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async (voucher: Voucher) => {
    if (voucher.type !== 'RECEIPT' && voucher.type !== 'PAYMENT') {
      addToast('نوع السند غير صالح للإلغاء', 'error');
      return;
    }
    const partner = findVoucherPartner(voucher, customers, suppliers);
    const partnerId = [partner?.id, partner?.Customer_ID, partner?.Supplier_ID].find(
      candidate => typeof candidate === 'string' && candidate === voucher.partnerId &&
        matchesPartnerId(partner as any, candidate)
    ) || voucher.partnerId || '';
    if (!partnerId || typeof voucher.amount !== 'number' || !Number.isFinite(voucher.amount) || voucher.amount <= 0) {
      addToast('بيانات الشريك أو مبلغ السند غير صالحة للإلغاء', 'error');
      return;
    }
    if (!window.confirm('هل أنت متأكد من حذف (إلغاء) هذا السند؟ سيتم عكس جميع القيود المحاسبية وتحديث الأرصدة.')) return;
    
    setLoading(true);
    try {
      await voucherService.cancelVoucher({
        id: voucher.id,
        type: voucher.type,
        partnerId,
        amount: voucher.amount,
        reason: 'إلغاء مستخدم'
      });
      addToast('تم إلغاء السند وعكس القيود بنجاح', 'success');
      refreshGlobal();
    } catch (err: any) {
      addToast(err.message || 'فشل إلغاء السند', 'error');
    } finally {
      setLoading(false);
    }
  };

  const filteredHistory = useMemo(() => {
    const today = getToday();
    const normalizedSearch = normalizePartnerSearchValue(searchTerm);
    return history.filter(voucher => {
      if (archiveFilter === 'RECEIPT' && voucher.type !== 'RECEIPT') return false;
      if (archiveFilter === 'PAYMENT' && voucher.type !== 'PAYMENT') return false;
      if (archiveFilter === 'TODAY' && voucher.date?.slice(0, 10) !== today) return false;
      if (!searchTerm.trim()) return true;
      const partner = findVoucherPartner(voucher, customers, suppliers);
      return matchesPartnerSearch(partner as any, searchTerm) ||
        normalizePartnerSearchValue(voucher.partnerId).includes(normalizedSearch) ||
        normalizePartnerSearchValue(voucher.notes).includes(normalizedSearch) ||
        normalizePartnerSearchValue(voucher.voucherNumber).includes(normalizedSearch) ||
        String(voucher.amount ?? '').includes(searchTerm.trim());
    });
  }, [history, searchTerm, archiveFilter, customers, suppliers]);

  return (
    <div className="px-[1px] py-2 sm:p-4 space-y-1 pb-4 font-cairo bg-[#F8FAFA] min-h-full w-full" dir="rtl">
      <header className="bg-[#1E4D4D] text-white px-3 py-2.5 sm:px-4 rounded-xl border border-[#1E4D4D] relative z-20 w-auto mx-1.5 sm:mx-0 sm:w-full">
        <div className="flex items-center justify-between gap-2 sm:gap-3 w-full">
          {onNavigate && <ModuleBackButton onClick={() => onNavigate('dashboard')} variant="dark" />}
          <div className="flex-1 min-w-0 flex flex-col items-center justify-center gap-1 text-center px-1">
            <div className="w-10 h-10 sm:w-11 sm:h-11 bg-white/10 text-white border border-white/10 rounded-xl flex items-center justify-center shadow-md shadow-black/10 font-black shrink-0"><CreditCard size={20} /></div>
            <div className="w-full min-w-0 flex flex-col items-center text-center">
              <h2 className="w-full text-lg sm:text-xl font-black text-white tracking-tight leading-snug text-center whitespace-normal break-words">سندات القبض والصرف</h2>
              <p className="w-full text-[9px] sm:text-[10px] font-bold text-white/65 uppercase tracking-wider text-center leading-tight">Voucher Management System</p>
            </div>
          </div>
          <div className="w-9 h-9 sm:w-10 sm:h-10 shrink-0 invisible" aria-hidden="true" />
        </div>
      </header>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-1">
        <div className="lg:col-span-1 mx-1.5 sm:mx-0 bg-white border-0 rounded-none lg:border lg:border-slate-200 lg:rounded-2xl px-3.5 sm:px-4 py-3 space-y-3 h-fit lg:sticky lg:top-8">
          <div className="flex p-1.5 bg-[#F8FAFA] rounded-3xl border border-slate-100">
            <button onClick={() => { setVType('RECEIPT'); setForm(f => ({...f, partnerId: '', voucherNumber: generateReceiptVoucherNumber(f.date)})); setPartnerSearch(''); }} className={`flex-1 py-2.5 rounded-2xl font-black text-sm transition-all flex items-center justify-center gap-2 ${vType === 'RECEIPT' ? 'bg-emerald-600 text-white shadow-xl' : 'text-slate-400 hover:text-emerald-600'}`}><ArrowDownCircle size={18} />سند قبض</button>
            <button onClick={() => { setVType('PAYMENT'); setForm(f => ({...f, partnerId: '', voucherNumber: ''})); setPartnerSearch(''); }} className={`flex-1 py-2.5 rounded-2xl font-black text-sm transition-all flex items-center justify-center gap-2 ${vType === 'PAYMENT' ? 'bg-red-500 text-white shadow-xl' : 'text-slate-400 hover:text-red-500'}`}><ArrowUpRight size={18} />سند صرف</button>
          </div>

          <div className="space-y-2.5">
            <div className="space-y-1.5">
              <label className="text-[11px] font-black text-slate-400 uppercase tracking-widest block mr-1">{vType === 'RECEIPT' ? 'يستلم من (العميل)' : 'يصرف لـ (المورد)'}</label>
              <div className="relative" onClick={e => e.stopPropagation()}>
                <input type="text" className="w-full min-w-0 h-10 bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm font-bold text-[#1E4D4D] focus:outline-none focus:border-[#1E4D4D] transition-all" placeholder="ابحث أو أضف اسماً جديداً..." value={partnerSearch} onChange={e => { setPartnerSearch(e.target.value); setForm({...form, partnerId: ''}); setShowPartnerDropdown(true); }} onFocus={e => { e.stopPropagation(); setShowPartnerDropdown(true); }} />
                <AnimatePresence>
                  {showPartnerDropdown && filteredPartners.length > 0 && <motion.div initial={{ opacity: 0, y: -10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -10 }} className="absolute top-full left-0 right-0 mt-2 bg-white border border-slate-100 rounded-2xl shadow-2xl z-[110] max-h-60 overflow-y-auto custom-scrollbar" onClick={e => e.stopPropagation()}>
                    {filteredPartners.map(p => <button key={resolvePartnerId(p as any)} onClick={e => { e.stopPropagation(); setForm({...form, partnerId: resolvePartnerId(p as any)}); setPartnerSearch(resolvePartnerDisplayName(p as any)); setShowPartnerDropdown(false); }} className="w-full text-right px-3.5 py-3 hover:bg-slate-50 transition-colors border-b border-slate-100 last:border-0 flex items-center justify-between gap-3 group"><span className="min-w-0 font-bold text-sm text-[#1E4D4D] truncate">{resolvePartnerDisplayName(p as any)}</span><span className="shrink-0 text-xs font-bold text-slate-500">{Number(p.balance || 0).toLocaleString()} {currency}</span></button>)}
                  </motion.div>}
                </AnimatePresence>
              </div>
              <div className="flex items-end gap-2.5 flex-wrap mt-2">
                <div className="w-[185px] sm:w-[200px] max-w-full shrink-0 min-w-0 space-y-1.5">
                  <label className="text-[11px] font-black text-slate-500 block mr-1">رقم السند</label>
                  <input
                    type="text"
                    dir="ltr"
                    readOnly={vType === 'RECEIPT'}
                    className={`w-full h-10 bg-white border border-slate-200 rounded-xl px-2.5 py-2 text-xs text-center placeholder:text-xs placeholder:font-medium font-bold text-[#1E4D4D] focus:outline-none focus:border-[#1E4D4D] ${vType === 'RECEIPT' ? 'bg-slate-50' : ''}`}
                    placeholder={vType === 'PAYMENT' ? 'اختياري' : ''}
                    value={form.voucherNumber}
                    onChange={e => setForm({...form, voucherNumber: e.target.value})}
                  />
                </div>
                {selectedPartner && (
                  <div className="w-fit shrink-0 px-3 h-10 rounded-xl border border-slate-200 bg-slate-50 flex flex-col justify-center">
                    <span className="text-[10px] font-black text-slate-400 leading-tight whitespace-nowrap">الرصيد الحالي</span>
                    <span className={`text-xs font-black leading-tight whitespace-nowrap ${Number(selectedPartner.balance || 0) < 0 ? 'text-red-600' : 'text-[#1E4D4D]'}`}>{Number(selectedPartner.balance || 0).toLocaleString()} <span className="text-[9px] opacity-60">{currency}</span></span>
                  </div>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5"><label className="text-[11px] font-black text-slate-400 uppercase tracking-widest block mr-1">المبلغ</label><div className="relative"><input type="number" className="w-full h-10 bg-white border border-slate-200 rounded-xl px-3 py-2 font-black text-[#1E4D4D] text-center text-sm" placeholder="0.00" value={form.amount} onChange={e => setForm({...form, amount: e.target.value})} /><div className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none opacity-20 font-black text-[10px]">{currency}</div></div></div>
              <div className="space-y-1.5"><label className="text-[11px] font-black text-slate-400 uppercase tracking-widest block mr-1">التاريخ</label><input type="text" inputMode="numeric" maxLength={10} dir="ltr" placeholder="YYYY/MM/DD" aria-label="التاريخ YYYY/MM/DD" className="w-full h-10 bg-white border border-slate-200 rounded-xl px-2 py-2 font-black text-slate-600 text-[11px] text-center" value={dateInput} onChange={e => { const value = e.target.value.replace(/[^\d/]/g, '').slice(0, 10); setDateInput(value); const digits = value.replace(/\D/g, '').slice(0, 8); if (digits.length === 8) { const year = digits.slice(0, 4); const month = digits.slice(4, 6); const day = digits.slice(6, 8); setForm({...form, date: `${year}-${month}-${day}`}); } else { setForm({...form, date: ''}); } }} /></div>
            </div>

            <div className="space-y-1.5"><label className="text-[11px] font-black text-slate-400 uppercase tracking-widest block mr-1">طريقة الدفع</label><div className="grid grid-cols-2 gap-3"><button onClick={() => setForm({...form, paymentMethod: 'CASH'})} className={`py-2 rounded-xl font-bold text-[11px] border-2 transition-all flex items-center justify-center gap-2 ${form.paymentMethod === 'CASH' ? 'border-[#1E4D4D] bg-[#1E4D4D]/5 text-[#1E4D4D]' : 'border-slate-50 text-slate-400'}`}><Wallet size={14} />نقداً</button><button onClick={() => setForm({...form, paymentMethod: 'TRANSFER'})} className={`py-2 rounded-xl font-bold text-[11px] border-2 transition-all flex items-center justify-center gap-2 ${form.paymentMethod === 'TRANSFER' ? 'border-[#1E4D4D] bg-[#1E4D4D]/5 text-[#1E4D4D]' : 'border-slate-50 text-slate-400'}`}><ArrowUpRight size={14} />تحويل بنكي</button></div></div>

            <div className="space-y-1.5"><label className="text-[11px] font-black text-slate-500 block mr-1">البيان / السبب</label><textarea className="w-full h-14 resize-none bg-white border border-slate-200 rounded-xl px-3 py-2 text-right text-sm font-medium text-slate-700 focus:outline-none focus:border-[#1E4D4D] transition-all" placeholder="اكتب تفاصيل العملية هنا..." value={form.notes} onChange={e => setForm({...form, notes: e.target.value})} /></div>
          </div>

          <div className="flex flex-row gap-3 items-stretch">
            <button type="button" disabled={loading} onClick={resetForm} className="flex-1 h-11 rounded-xl font-black text-sm text-slate-500 bg-slate-100 hover:bg-slate-200 transition-all active:scale-95 shadow-md flex items-center justify-center gap-2 disabled:opacity-50"><X size={18} />مسح</button>
            {can('accounting.voucher.create') && (
            <button disabled={loading} onClick={handleSave} className={`flex-[2] h-11 rounded-xl font-black text-sm text-white shadow-md transition-all active:scale-95 flex items-center justify-center gap-3 ${vType === 'RECEIPT' ? 'bg-emerald-600 hover:bg-emerald-700 shadow-emerald-100' : 'bg-red-500 hover:bg-red-600 shadow-red-100'} ${loading ? 'opacity-50 cursor-not-allowed' : ''}`}>{loading ? 'جاري الحفظ...' : 'حفظ السند وإصدار القيد ✨'}</button>
            )}
          </div>
        </div>

        <div className="lg:col-span-2 bg-white py-3 px-0 sm:p-4 flex flex-col h-full">
          <div className="flex flex-col gap-3 mb-4 px-3 sm:px-0">
            <div className="flex flex-col md:flex-row items-center justify-between gap-3">
              <div><h3 className="text-xl font-black text-[#1E4D4D]">أرشيف السندات</h3><p className="text-[9px] font-bold text-slate-400 uppercase tracking-tighter">مراجعة العمليات المالية السابقة</p></div>
            </div>
            <div className="flex items-center gap-2 overflow-x-auto pb-1">
              {([['ALL', 'الكل'], ['RECEIPT', 'قبض'], ['PAYMENT', 'صرف'], ['TODAY', 'اليوم']] as const).map(([filter, label]) => <button key={filter} type="button" onClick={() => setArchiveFilter(filter)} className={`shrink-0 px-4 py-2 rounded-xl border text-[11px] font-black transition-all active:scale-95 ${archiveFilter === filter ? 'bg-[#1E4D4D] text-white border-[#1E4D4D]' : 'bg-white text-slate-600 border-slate-200'}`}>{label}</button>)}
            </div>
            <div className="relative w-full group">
              <input type="text" placeholder="ابحث بالاسم، المبلغ، أو البيان..." className="w-full h-10 bg-slate-50 border border-slate-100 rounded-xl px-3 py-2 text-sm font-black focus:outline-none focus:border-[#1E4D4D] focus:bg-white shadow-inner transition-all group-hover:border-slate-200" value={searchTerm} onChange={e => setSearchTerm(e.target.value)} />
            </div>
          </div>
          <div className="w-full overflow-x-auto">
            <table className="w-full table-fixed" dir="rtl">
              <colgroup>
                <col className="w-[35%]" />
                <col className="w-[23%]" />
                <col className="w-[26%]" />
                <col className="w-[16%]" />
              </colgroup>
              <thead>
                <tr className="bg-[#1E4D4D] text-white text-[11px] font-black">
                  <th scope="col" className="!bg-[#1E4D4D] !text-white !py-1.5 leading-tight whitespace-nowrap text-[11px] font-black px-2 text-right">الجهة</th>
                  <th scope="col" className="!bg-[#1E4D4D] !text-white !py-1.5 leading-tight whitespace-nowrap text-[11px] font-black px-1 text-center">التاريخ</th>
                  <th scope="col" className="!bg-[#1E4D4D] !text-white !py-1.5 leading-tight whitespace-nowrap text-[11px] font-black px-1 text-center">المبلغ</th>
                  <th scope="col" className="!bg-[#1E4D4D] !text-white !py-1.5 leading-tight whitespace-nowrap text-[11px] font-black px-1 text-center">إجراء</th>
                </tr>
              </thead>
              <tbody>
                {filteredHistory.map(h => {
                  const isReceipt = h.type === 'RECEIPT';
                  const partner = findVoucherPartner(h, customers, suppliers);
                  return (
                    <tr key={h.id} className="border-b border-slate-100 last:border-0">
                      <td className="px-2 py-2.5 align-middle">
                        <div className="min-w-0">
                          <p className="text-[11px] sm:text-xs font-black text-[#1E4D4D] break-words leading-snug">{resolvePartnerDisplayName(partner as any) || 'جهة غير معروفة'}</p>
                          {h.voucherNumber && <p dir="ltr" className="mt-0.5 text-[9px] sm:text-[10px] font-semibold text-slate-500 text-right break-all">{h.voucherNumber}</p>}
                        </div>
                      </td>
                      <td className="px-1 py-2.5 text-center align-middle">
                        <span dir="ltr" className="block text-[9px] sm:text-[10px] font-bold text-slate-500 whitespace-nowrap">{formatVoucherDate(h.date)}</span>
                        <span className={`inline-flex mt-1 px-1.5 py-0.5 rounded-md text-[9px] font-black ${isReceipt ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-600'}`}>{isReceipt ? 'قبض' : 'صرف'}</span>
                      </td>
                      <td className="px-1 py-2.5 text-center align-middle">
                        <span dir="ltr" className={`inline-block max-w-full text-[10px] sm:text-xs font-black whitespace-nowrap ${isReceipt ? 'text-emerald-600' : 'text-red-500'}`}>{isReceipt ? '+' : '-'}{Number(h.amount || 0).toLocaleString()} <span className="text-[8px] font-bold opacity-60">{currency}</span></span>
                      </td>
                      <td className="px-1 py-2.5 text-center align-middle">
                        {can('accounting.voucher.delete') && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDelete(h);
                            }}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-rose-500 hover:text-rose-600 hover:bg-rose-50 transition-all"
                            title="حذف / إلغاء"
                            aria-label="إلغاء السند"
                          >
                            <X size={16} />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {filteredHistory.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-2 py-5 text-center text-slate-400 text-xs font-black">الأرشيف فارغ حالياً</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};

export default VouchersModule;
