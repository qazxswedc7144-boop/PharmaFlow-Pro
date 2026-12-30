import React from 'react';
import { formatSaaSDate, getTenantHistoryModalTitle } from '../pages/saasLifecycle';

export interface SubscriptionHistoryEntry {
  id: string;
  planCode?: string | null;
  planName: string;
  price: number;
  startDate?: string | Date | null;
  endDate?: string | Date | null;
  createdAt?: string | Date | null;
  isActive: boolean;
}

interface SubscriptionHistoryModalProps {
  open: boolean;
  tenantName: string;
  loading: boolean;
  error: string;
  entries: SubscriptionHistoryEntry[];
  onClose: () => void;
}

export function SubscriptionHistoryModal({
  open,
  tenantName,
  loading,
  error,
  entries,
  onClose,
}: SubscriptionHistoryModalProps) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center overflow-y-auto bg-black/60 p-4" role="presentation">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="saas-subscription-history-title"
        className="w-full max-w-2xl max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-xl border border-indigo-200 bg-white p-4 shadow-2xl dark:border-indigo-900 dark:bg-gray-900"
      >
        <div className="mb-3 flex items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-700">
          <h4 id="saas-subscription-history-title" className="text-sm font-black text-indigo-800 dark:text-indigo-200">
            {getTenantHistoryModalTitle(tenantName)}
          </h4>
          <button
            type="button"
            aria-label="إغلاق السجل التاريخي"
            onClick={onClose}
            className="shrink-0 rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            إغلاق ✕
          </button>
        </div>

        {loading ? (
          <p className="text-xs text-slate-500">جارٍ تحميل السجل من الخادم...</p>
        ) : error ? (
          <p role="alert" className="text-xs font-bold text-rose-700 dark:text-rose-300">{error}</p>
        ) : entries.length === 0 ? (
          <p className="text-xs text-slate-500">لا توجد سجلات اشتراك تاريخية لهذه المؤسسة.</p>
        ) : (
          <div className="space-y-2">
            {entries.map((entry) => (
              <div key={entry.id} className="rounded-lg border border-indigo-100 bg-white p-3 text-[10px] dark:border-indigo-900 dark:bg-slate-900">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-xs text-slate-800 dark:text-slate-100">{entry.planName}</strong>
                  <span className={entry.isActive ? 'font-black text-emerald-700 dark:text-emerald-300' : 'font-bold text-slate-500'}>
                    {entry.isActive ? 'نشط' : 'غير نشط'}
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-2 text-slate-500 dark:text-slate-400">
                  <span>السعر: {entry.price}</span>
                  <span>البداية: {entry.startDate ? formatSaaSDate(entry.startDate) : '—'}</span>
                  <span>النهاية: {entry.planCode === 'TRIAL' ? 'بدون انتهاء زمني' : entry.endDate ? formatSaaSDate(entry.endDate) : '—'}</span>
                  <span>تاريخ الإنشاء: {entry.createdAt ? formatSaaSDate(entry.createdAt) : '—'}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
