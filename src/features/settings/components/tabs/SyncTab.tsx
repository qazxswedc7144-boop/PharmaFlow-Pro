import { useEffect, useState } from 'react';
import { SettingsCard } from '../shared/SettingsUI';
import { RefreshCw, CheckCircle2, AlertCircle, Clock, Trash2 } from 'lucide-react';
import { db, getTrustedSyncOwner } from '@/core/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { DistributedSyncEngine } from '@/features/sync/sync.engine';
import { Modal, Button } from '@/components/shared/SharedUI';
import { useToast } from '@/hooks/useToast';

const ACTIVE_OUTBOX = ['PENDING', 'pending', 'RETRYING', 'retrying'];
const ACTIVE_QUEUE = ['PENDING', 'PROCESSING', 'RETRY_PENDING', 'RETRYING'];

export default function SyncTab() {
  const toast = useToast();
  const [isOnline, setIsOnline] = useState(() => typeof navigator === 'undefined' ? false : navigator.onLine);
  const [isRetrying, setIsRetrying] = useState(false);
  const [isPurging, setIsPurging] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);

  useEffect(() => {
    const update = () => setIsOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  const counts = useLiveQuery(async () => {
    try {
      const owner = getTrustedSyncOwner();
      if (!owner) return { pending: 0, failed: 0 };
      const [outboxRows, queueRows] = await Promise.all([db.outbox.toArray(), db.syncQueue.toArray()]);
      const ownedOutbox = outboxRows.filter(row => row.tenantId === owner.tenantId &&
        row.userId === owner.userId && (row.branchId || null) === (owner.branchId || null) && row.mutationId);
      const ownedQueue = queueRows.filter(row => row.tenantId === owner.tenantId &&
        row.userId === owner.userId && (row.branchId || null) === (owner.branchId || null) && row.mutationId);
      const pendingIds = new Set<string>();
      for (const row of ownedOutbox) if (ACTIVE_OUTBOX.includes(String(row.status))) pendingIds.add(row.mutationId);
      for (const row of ownedQueue) if (ACTIVE_QUEUE.includes(String(row.syncStatus).toUpperCase())) pendingIds.add(row.mutationId);
      const failedIds = new Set(ownedOutbox.filter(row => ['FAILED', 'failed'].includes(String(row.status))).map(row => row.mutationId));
      return { pending: pendingIds.size, failed: failedIds.size };
    } catch {
      return { pending: 0, failed: 0 };
    }
  }, [], { pending: 0, failed: 0 }) || { pending: 0, failed: 0 };

  const handleForceSync = async () => {
    setIsRetrying(true);
    try {
      await DistributedSyncEngine.getInstance().requestSync();
      toast.success('تم إرسال طلب إعادة المزامنة.');
    } catch (error) {
      console.error('[SyncTab] Manual sync request failed:', error);
      toast.error('تعذرت إعادة محاولة المزامنة. حاول مجدداً.');
    } finally {
      setIsRetrying(false);
    }
  };

  const handleClearFailed = async () => {
    setIsPurging(true);
    try {
      const result = await DistributedSyncEngine.getInstance().purgePermanentlyFailedMutations();
      setConfirmPurge(false);
      toast.success(`تم حذف ${result.deletedOutboxCount} عملية فاشلة نهائياً.`);
    } catch (error) {
      console.error('[SyncTab] Permanent failure purge failed:', error);
      toast.error('تعذر حذف العمليات الفاشلة؛ لم يتم اعتماد الحذف إذا فشل التحقق.');
    } finally {
      setIsPurging(false);
    }
  };

  return (
    <div className="space-y-6">
      <SettingsCard title="لوحة المزامنة (Synchronization)" description="مراقبة اتصال الجهاز وحالة طابور المزامنة" icon={RefreshCw}>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
          <div className={`p-4 border rounded-xl flex items-center justify-between ${isOnline ? 'bg-emerald-50 border-emerald-100' : 'bg-amber-50 border-amber-100'}`}>
            <div>
              <p className="font-bold font-cairo text-slate-700">حالة الاتصال</p>
              <p className="text-sm font-cairo">{isOnline ? 'متصل بالإنترنت' : 'غير متصل بالإنترنت'}</p>
            </div>
            <CheckCircle2 size={24} className={isOnline ? 'text-emerald-500' : 'text-amber-500'} />
          </div>
          <div className="p-4 bg-blue-50 border border-blue-100 rounded-xl flex items-center justify-between">
            <div>
              <p className="text-blue-700 font-bold font-cairo">قيد الانتظار / إعادة المحاولة</p>
              <p className="text-sm text-blue-600 font-cairo">{counts.pending} عملية نشطة</p>
            </div>
            <Clock size={24} className="text-blue-500" />
          </div>
          <div className="p-4 bg-red-50 border border-red-100 rounded-xl flex items-center justify-between">
            <div>
              <p className="text-red-700 font-bold font-cairo">فشل نهائي</p>
              <p className="text-sm text-red-600 font-cairo">{counts.failed} عملية</p>
            </div>
            <AlertCircle size={24} className="text-red-500" />
          </div>
        </div>
        <div className="flex flex-wrap gap-3">
          <Button onClick={handleForceSync} isLoading={isRetrying} disabled={isRetrying}>
            <RefreshCw size={18} /> إعادة محاولة المزامنة
          </Button>
          {counts.failed > 0 && (
            <Button variant="danger" onClick={() => setConfirmPurge(true)} disabled={isPurging}>
              <Trash2 size={18} /> حذف العمليات الفاشلة نهائياً
            </Button>
          )}
        </div>
      </SettingsCard>

      <Modal isOpen={confirmPurge} onClose={() => !isPurging && setConfirmPurge(false)} title="تأكيد حذف العمليات الفاشلة نهائياً" maxWidth="sm:max-w-md">
        <div dir="rtl" className="space-y-4 font-cairo">
          <p className="text-sm text-slate-700">سيقتصر الحذف على العمليات المصنفة فشلاً نهائياً والمرتبطة بمالك الجلسة الحالي. بعد الحذف لن تُرسل هذه العمليات إلى الخادم ولن يمكن إعادة محاولتها من هذا الجهاز.</p>
          <p className="text-sm text-red-700 font-bold">لن يتم حذف العمليات قيد الانتظار أو إعادة المحاولة أو المعالجة.</p>
          <div className="flex justify-end gap-2">
            <Button variant="neutral" onClick={() => setConfirmPurge(false)} disabled={isPurging}>إلغاء</Button>
            <Button variant="danger" onClick={handleClearFailed} isLoading={isPurging} disabled={isPurging}>تأكيد الحذف</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
