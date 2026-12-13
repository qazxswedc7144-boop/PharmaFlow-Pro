import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, FileCheck, HelpCircle, Search, ShieldCheck } from 'lucide-react';
import { Modal, Button } from '@/components/shared/SharedUI';
import { loadReconciliationItems, type ReconciliationItem } from '../utils/reconciliationData';

interface ReconciliationModuleProps {
  onNavigate?: (view: string, params?: any) => void;
}

export const ReconciliationModule: React.FC<ReconciliationModuleProps> = ({ onNavigate }) => {
  const [search, setSearch] = useState('');
  const [filterStatus, setFilterStatus] = useState<'ALL' | 'MATCHED' | 'DISCREPANCY' | 'PENDING'>('ALL');
  const [auditItems, setAuditItems] = useState<ReconciliationItem[]>([]);
  const [selectedItem, setSelectedItem] = useState<ReconciliationItem | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setIsLoading(true);
    setLoadError(null);
    loadReconciliationItems()
      .then(items => { if (active) setAuditItems(items); })
      .catch(error => {
        if (active) {
          setAuditItems([]);
          setLoadError(error instanceof Error ? error.message : 'حدث خطأ أثناء تحميل بيانات المطابقة.');
        }
      })
      .finally(() => { if (active) setIsLoading(false); });
    return () => { active = false; };
  }, []);

  const filteredItems = useMemo(() => auditItems.filter(item => {
    const matchesSearch = !search || item.title.toLowerCase().includes(search.toLowerCase()) ||
      item.id.toLowerCase().includes(search.toLowerCase());
    return matchesSearch && (filterStatus === 'ALL' || item.status === filterStatus);
  }), [auditItems, search, filterStatus]);

  const stats = useMemo(() => ({
    total: auditItems.length,
    matched: auditItems.filter(item => item.status === 'MATCHED').length,
    discrepancy: auditItems.filter(item => item.status === 'DISCREPANCY').length,
    pending: auditItems.filter(item => item.status === 'PENDING').length,
  }), [auditItems]);

  const handleOpenDetails = (item: ReconciliationItem) => {
    if (item.status !== 'MATCHED') setSelectedItem(item);
  };

  const navigateToSource = () => {
    if (!selectedItem || !['inventory-audit', 'branch-transfers'].includes(selectedItem.route)) return;
    setSelectedItem(null);
    onNavigate?.(selectedItem.route, selectedItem.type === 'INVENTORY'
      ? { id: selectedItem.sourceId, from: 'reconciliation' }
      : { id: selectedItem.sourceId, from: 'reconciliation' });
  };

  const statusLabel = (status: ReconciliationItem['status']) =>
    status === 'MATCHED' ? 'مطابق' : status === 'DISCREPANCY' ? 'فروقات موثقة' : 'قيد المتابعة';

  return (
    <div dir="rtl" className="min-h-screen w-full bg-[#f7f9f9] text-slate-800 px-1 pb-8 font-sans">
      <div className="w-full max-w-6xl mx-auto space-y-3">
        <section className="bg-white rounded-2xl border border-slate-100 shadow-sm p-3 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <button type="button" onClick={() => onNavigate?.('dashboard')} aria-label="رجوع"
                className="w-10 h-10 rounded-xl bg-[#064e46] text-white flex items-center justify-center">
                <ArrowRight className="w-5 h-5" />
              </button>
              <div>
                <h1 className="text-lg sm:text-2xl font-black text-[#064e46]">مركز المطابقة والتدقيق</h1>
                <p className="text-[9px] sm:text-[11px] font-bold text-slate-400">AUDIT & RECONCILIATION CENTER</p>
              </div>
            </div>
            <ShieldCheck className="hidden sm:block w-7 h-7 text-[#064e46]" />
          </div>
          <div className="mt-4 space-y-2.5">
            <div className="relative">
              <Search className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#064e46]" />
              <input type="search" value={search} onChange={event => setSearch(event.target.value)}
                placeholder="ابحث باسم العملية أو رقم السجل..."
                className="w-full h-11 bg-slate-50 border border-slate-200 rounded-xl pr-10 pl-3 text-xs font-bold" />
            </div>
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1 text-xs">
              {[
                { id: 'ALL', label: 'الكل' },
                { id: 'DISCREPANCY', label: 'فروقات موثقة' },
                { id: 'PENDING', label: 'قيد المتابعة' },
                { id: 'MATCHED', label: 'مطابق' },
              ].map(status => (
                <button key={status.id} type="button" onClick={() => setFilterStatus(status.id as any)}
                  className={`px-3 py-1.5 rounded-lg font-bold shrink-0 ${filterStatus === status.id ? 'bg-[#064e46] text-white' : 'bg-slate-100 text-slate-600'}`}>
                  {status.label}
                </button>
              ))}
            </div>
          </div>
        </section>

        <section className="grid grid-cols-2 lg:grid-cols-4 gap-1.5 sm:gap-2">
          {[
            { label: 'إجمالي السجلات', value: stats.total, color: 'text-[#064e46]' },
            { label: 'مطابق', value: stats.matched, color: 'text-emerald-600' },
            { label: 'فروقات موثقة', value: stats.discrepancy, color: 'text-red-600' },
            { label: 'قيد المتابعة', value: stats.pending, color: 'text-amber-600' },
          ].map(card => (
            <div key={card.label} className="bg-white rounded-xl border border-slate-100 p-2.5">
              <p className="text-[10px] font-bold text-slate-400">{card.label}</p>
              <p className={`mt-0.5 text-base sm:text-xl font-black ${card.color}`}>{card.value}</p>
            </div>
          ))}
        </section>

        <section className="bg-white rounded-2xl border border-slate-100 overflow-hidden">
          <div className="p-3 border-b border-slate-100 flex items-center justify-between">
            <div className="flex items-center gap-2"><FileCheck className="w-4 h-4 text-[#064e46]" />
              <h2 className="text-xs sm:text-sm font-black">سجل المطابقات والتدقيق</h2></div>
            <span className="text-[10px] font-black">{filteredItems.length} بند</span>
          </div>

          {isLoading ? (
            <div className="py-12 text-center text-slate-500 text-xs" aria-live="polite">جاري تحميل بيانات المطابقة...</div>
          ) : loadError ? (
            <div className="py-12 px-4 text-center text-red-700 text-xs" role="alert">{loadError || 'حدث خطأ أثناء تحميل بيانات المطابقة.'}</div>
          ) : filteredItems.length === 0 ? (
            <div className="py-12 text-center text-slate-400 font-bold text-xs">لا توجد سجلات مطابقة للنطاق الحالي.</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {filteredItems.map(item => (
                <div key={item.id} className="p-3 space-y-2">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-mono font-bold text-slate-400">{item.id}</span>
                    <span className="text-slate-500">{item.date ? new Date(item.date).toLocaleDateString('ar') : '—'}</span>
                  </div>
                  <h3 className="text-xs font-bold text-slate-800">{item.title}</h3>
                  <p className="text-[11px] text-slate-500">المصدر: {item.type === 'INVENTORY' ? 'حالة تصحيح المخزون' : 'تحويل بين الفروع'} · الحالة الأصلية: {item.sourceStatus}</p>
                  <div className="grid grid-cols-3 gap-1 bg-slate-50 p-2 rounded-xl text-center text-[10px]">
                    <div><span className="block text-slate-400">النظام</span><b>{item.systemValue ?? '—'}</b></div>
                    <div><span className="block text-slate-400">الفعلي</span><b>{item.actualValue ?? '—'}</b></div>
                    <div><span className="block text-slate-400">الفرق</span><b>{item.difference ?? '—'}</b></div>
                  </div>
                  <div className="flex items-center justify-between pt-1">
                    <span className="text-[10px] px-2 py-1 rounded-md font-bold flex items-center gap-1">
                      {item.status === 'MATCHED' ? <CheckCircle2 className="w-3 h-3" /> :
                        item.status === 'DISCREPANCY' ? <AlertTriangle className="w-3 h-3" /> : <HelpCircle className="w-3 h-3" />}
                      {statusLabel(item.status)}
                    </span>
                    {item.status !== 'MATCHED' && (
                      <button type="button" onClick={() => handleOpenDetails(item)}
                        className="px-3 py-1 bg-[#064e46] text-white rounded-lg text-xs font-bold">
                        معالجة / تفاصيل
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <Modal isOpen={!!selectedItem} onClose={() => setSelectedItem(null)} title="تفاصيل سجل المطابقة">
        {selectedItem && (
          <div dir="rtl" className="space-y-4 text-sm">
            <p><b>المعرف:</b> {selectedItem.id}</p>
            <p><b>المصدر:</b> {selectedItem.type === 'INVENTORY' ? 'حالة تصحيح المخزون' : 'تحويل بين الفروع'}</p>
            <p><b>الحالة الأصلية:</b> {selectedItem.sourceStatus}</p>
            <p><b>السبب:</b> {selectedItem.reason}</p>
            <p className="text-xs text-slate-500">هذه الوحدة للعرض والتوجيه فقط؛ لا تنفذ أي تعديل مالي أو مخزني.</p>
            {onNavigate && (
              <Button onClick={navigateToSource} variant="primary" size="md">فتح الوحدة المصدر</Button>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
};

export default ReconciliationModule;
