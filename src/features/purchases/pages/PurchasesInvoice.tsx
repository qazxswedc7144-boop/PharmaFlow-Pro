
import React from 'react';
import { Button, Modal } from '@/components/shared/SharedUI';
import { ItemEntryModal } from '@features/sales/components/ItemEntryModal';
import { 
  Search, Trash2, Plus, Camera, RotateCcw, CheckCircle2,
  ShoppingBag, Package, Percent, Clock,
  User, FileText, ArrowRight, Sparkles
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { usePurchases } from '@features/purchases/hooks/usePurchases';
import { useUI } from '@/contexts/AppContext';
import { useUiPermissionCheck } from '@/utils/uiPermissions';
import { useAuthStore } from '@/store/authStore';
import { CameraModule } from '@features/shared/pages/CameraModule';
import { DocumentViewer } from '@/components/shared/DocumentViewer';
import { AnimatedNumber } from '@/components/shared/AnimatedNumber';
import { PullToRefresh } from '@/components/shared/PullToRefresh';
import { UnifiedModal } from '@/components/shared/UnifiedModal';
import { SaveSuccessModal } from '@/components/shared/SaveSuccessModal';
import { DraftRecoveryDialog } from '@/components/shared/DraftRecoveryDialog';
import { SmartImportProcessingCenter } from '../components/smartImport/SmartImportProcessingCenter';
import { normalizeToISODate, formatExpiryDateDisplay, getExpiryStatus } from '@/utils/expiryUtils';

// Memoized Item Row Component for Performance
import { Product, InvoiceItem } from '@/types';

const InvoiceItemRow = React.memo(({ 
  item, 
  onDelete, 
  onClick,
  isExpirySoon: _isExpirySoon, 
  isPriceHigher,
  idx
}: { 
  item: InvoiceItem; 
  onDelete: (idx: number) => void; 
  onClick?: () => void;
  isExpirySoon: (date: string) => boolean;
  isPriceHigher: (item: InvoiceItem) => boolean;
  idx: number;
}) => {
  const rawExpiry = item.expiryDate || (item as any).ExpiryDate || (item as any).expiry_date || (item as any).expirationDate || '';
  const expiryDate = normalizeToISODate(rawExpiry);
  const formattedExpiry = formatExpiryDateDisplay(expiryDate);
  const expiryStatus = getExpiryStatus(expiryDate);
  const isExp = expiryStatus.isExpired;
  const isSoon = expiryStatus.isNearExpiry;

  const displayName = item.name || item.productName || (item as any).Name || '---';

  return (
    <motion.div 
      initial={{ opacity: 0, x: 20 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -20 }}
      className="flex items-center px-4 py-2.5 hover:bg-slate-50/50 transition-colors cursor-pointer w-full group relative min-h-[52px]"
      onClick={() => {
        onClick?.();
      }}
    >
      {/* Logical Column 1: Product Name + Integrated Expiry Date (Vertical Adaptive Expansion) */}
      <div className="flex-[2] flex flex-col min-w-0 pr-1 text-right justify-center">
        <span className="text-[10px] sm:text-[11px] font-black text-[#1E4D4D] leading-snug break-words whitespace-normal select-text">
          {displayName}
        </span>
        {expiryDate && (
          <div 
            className={`text-[9px] font-bold flex items-center gap-1 mt-1 leading-none ${
              isExp 
                ? 'text-red-600 font-black' 
                : isSoon 
                  ? 'text-amber-600 font-black' 
                  : 'text-slate-400 font-medium'
            }`}
            title={expiryStatus.label || `انتهاء الصلاحية: ${formattedExpiry}`}
          >
            <Clock size={10} className="shrink-0" />
            <span className="truncate">انتهاء: {formattedExpiry}</span>
          </div>
        )}
      </div>

      {/* Logical Column 2: Quantity */}
      <div className="flex-1 text-center font-black">
        <span className={`text-[9px] sm:text-[10px] font-black rounded-md px-1 sm:px-2 py-0.5 inline-block ${
          item.qty < 5 ? 'bg-orange-100 text-orange-600' : 'bg-slate-100 text-[#1E4D4D]'
        }`}>
          {item.qty}
        </span>
      </div>

      {/* Logical Column 3: Price */}
      <div className={`flex-1 text-center text-[9px] sm:text-[10px] font-black ${isPriceHigher(item) ? 'text-red-500 font-black' : 'text-slate-600'}`}>
        {item.price.toLocaleString()}
      </div>

      {/* Logical Column 4: Total */}
      <div className="flex-1 text-center text-[9px] sm:text-[10px] font-black text-[#1E4D4D]">
        {(item.sum ?? (item.qty * item.price) ?? 0).toLocaleString()}
      </div>
      
      {/* Row Action: Delete Button */}
      <div className="w-10 flex items-center justify-center shrink-0">
        <button 
          onClick={(e) => {
            e.stopPropagation();
            onDelete(idx);
          }}
          className="p-1.5 text-red-500 hover:text-red-600 hover:bg-red-50 rounded-lg transition-all"
          title="حذف الصنف"
        >
          <Trash2 size={15} />
        </button>
      </div>
    </motion.div>
  );
});

const PurchasesInvoice: React.FC<{ onNavigate?: (view: string, params?: Record<string, unknown>) => void }> = ({ onNavigate }) => {
  const { addToast, refreshGlobal } = useUI();
  const can = useUiPermissionCheck();
  const canCreatePurchase = useAuthStore((state) => state.isAuthenticated && state.permissionsLoaded && state.hasPermission('purchases.invoice.create'));
  const [isAddItemModalOpen, setIsAddItemModalOpen] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const attachmentInputRef = React.useRef<HTMLInputElement>(null);
  const [editingItem, setEditingItem] = React.useState<Partial<InvoiceItem> | null>(null);
  
  const {
    items, setItems,
    searchTerm, setSearchTerm,
    isSaving,
    isAdjustmentsOpen, setIsAdjustmentsOpen,
    isCameraOpen, setIsCameraOpen,
    isViewerOpen, setIsViewerOpen,
    adjData, setAdjData,
    selectedProduct, setSelectedProduct,
    manualItemName, setManualItemName,
    showSearchDropdown, setShowSearchDropdown,
    invNumInputRef,
    itemNameInputRef,
    header, setHeader,
    isLocked,
    vTotalSum,
    filteredProducts,
    filteredSuppliers,
    selectedIndex,
    setSelectedIndex,
    selectedSupplierIndex,
    isSearchingSuppliers,
    handleSupplierKeyDown,
    supplierSearchTerm,
    showSupplierDropdown,
    setShowSupplierDropdown,
    isAddSupplierModalOpen,
    newSupplierName,
    handleSupplierSearch,
    selectSupplier,
    handleSupplierBlur,
    confirmAddSupplier,
    cancelAddSupplier,
    selectProduct,
    handleSearchKeyDown,
    handlePost,
    safeNavigate,
    currency,
    smartAnalysisResult,
    importProgressStage,
    importProgressPercent,
    importProgressMessage,
    applySmartImportData,
    applyAndSaveSmartImport,
    isProcessingAI, setIsProcessingAI,
    hasUnsavedAI,
    showAIConfirmModal,
    setShowAIConfirmModal,
    handleAIImport,
    cancelSmartImport,
    resetInvoiceState,
    suppliers,
    saveSuccessData,
    setSaveSuccessData,
    isConfirmSaveOpen,
    setIsConfirmSaveOpen,
    isRecoveryModalOpen,
    recoveryDraftData,
    restoreDraft,
    discardDraft
  } = usePurchases(onNavigate);

  const selectedSupplierObj = suppliers?.find(s => s.id === header.supplier_id || s.Supplier_ID === header.supplier_id);

  // Navigation Guard: Browser Refresh/Close
  React.useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isProcessingAI || hasUnsavedAI || items.length > 0) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isProcessingAI, hasUnsavedAI, items.length]);

  // Helper to open modal with product data
  const handleSelectProduct = (p: Product) => {
    if (isLocked) return;
    setEditingItem(null);
    selectProduct(p);
    setIsAddItemModalOpen(true);
  };

interface ItemEntryPayload {
  id?: string;
  productId?: string;
  product_id?: string;
  name?: string;
  productName?: string;
  Name?: string;
  qty?: number | string;
  quantity?: number | string;
  price?: number | string;
  unitPrice?: number | string;
  sum?: number;
  subtotal?: number;
  expiryDate?: string;
  ExpiryDate?: string;
  expiry_date?: string;
  expirationDate?: string;
  category?: string;
  categoryName?: string;
}

  const handleAddItem = (item: ItemEntryPayload) => {
    if (isLocked) return;
    const rawExp = item.expiryDate || item.ExpiryDate || item.expiry_date || item.expirationDate || '';
    const normExp = normalizeToISODate(rawExp);

    // نولد بادئة عشوائية فريدة لمنع تعارض المعرفات
const uniqueSuffix = Date.now() + '-' + Math.random().toString(36).substring(2, 7);

const newItem: InvoiceItem = {
  ...item,
  id: item.id || `PUR-DET-${uniqueSuffix}`,
  product_id: item.productId || item.product_id || `manual-${uniqueSuffix}`,
  productId: item.productId || item.product_id || `manual-${uniqueSuffix}`,
  name: item.name || item.productName || item.Name || '',
  productName: item.productName || item.name || item.Name || '',
  qty: Number(item.qty ?? item.quantity ?? 1),
  quantity: Number(item.quantity ?? item.qty ?? 1),
  price: Number(item.price ?? item.unitPrice ?? 0),
  unitPrice: Number(item.unitPrice ?? item.price ?? 0),
  sum: Number(item.sum ?? (Number(item.qty ?? item.quantity ?? 1) * Number(item.price ?? item.unitPrice ?? 0))),
  subtotal: Number(item.subtotal ?? item.sum ?? (Number(item.qty ?? item.quantity ?? 1) * Number(item.price ?? item.unitPrice ?? 0))),
  parent_id: header.invoice_number,
  row_order: items.length + 1,
  expiryDate: normExp,
  category: item.category || item.categoryName || ''
};

    // Check if updating an existing row in the table
    const existingRowIdx = items.findIndex(i => i.id === newItem.id);
    if (existingRowIdx > -1) {
      const updated = [...items];
      const existing = updated[existingRowIdx];
      if (existing) {
        updated[existingRowIdx] = {
          ...existing,
          ...newItem,
          expiryDate: normExp || existing.expiryDate,
          row_order: existing.row_order
        };
      }
      setItems(updated);
      return;
    }

    // Auto-Fix: Merge ONLY if it's the exact same product AND exact same price
const existingItemIndex = items.findIndex(i => 
  // 👈 أضفنا هذا الشرط: لا تدمج إذا كان السعر مختلفاً
  i.price === newItem.price && 
  (
    (i.product_id === newItem.product_id && i.product_id && !i.product_id.startsWith('manual-')) || 
    (i.name === newItem.name && (!i.product_id || i.product_id.startsWith('manual-')))
  )
);

    if (existingItemIndex > -1) {
      const updatedItems = [...items];
      const existingItem = updatedItems[existingItemIndex];
      if (existingItem) {
        const totalQty = existingItem.qty + newItem.qty;
        updatedItems[existingItemIndex] = {
          ...existingItem,
          qty: totalQty,
          quantity: totalQty,
          sum: totalQty * existingItem.price,
          subtotal: totalQty * existingItem.price,
          expiryDate: normExp || existingItem.expiryDate
        };
      }
      setItems(updatedItems);
      addToast("تم دمج الكمية للصنف المكرر", "info");
    } else {
      setItems([...items, newItem]);
    }
  };

  const handleRowClick = React.useCallback((item: InvoiceItem) => {
    if (isLocked) return;

    const rawExp = item.expiryDate || (item as any).ExpiryDate || (item as any).expiry_date || '';
    setEditingItem({
      id: item.id,
      product_id: item.product_id || (item as any).productId,
      name: item.name || item.productName || '',
      qty: item.qty,
      price: item.price,
      expiryDate: normalizeToISODate(rawExp),
      notes: item.notes || (item as any).note || '',
      category: (item as any).category
    });
    setIsAddItemModalOpen(true);
  }, [isLocked]);

  const isPriceHigher = React.useCallback((item: InvoiceItem) => {
    const product = filteredProducts.find(p => p.id === item.product_id);
    if (product && product.LastPurchasePrice && item.price > product.LastPurchasePrice) {
      return true;
    }
    return false;
  }, [filteredProducts]);

  const isExpirySoon = React.useCallback((expiryDate: string) => {
    if (!expiryDate) return false;
    const expiry = new Date(expiryDate);
    const sixMonthsFromNow = new Date();
    sixMonthsFromNow.setMonth(sixMonthsFromNow.getMonth() + 6);
    return expiry < sixMonthsFromNow;
  }, []);

  const handleDeleteItem = React.useCallback((idx: number) => {
    if (isLocked) return;
    setItems(prev => prev.filter((_, i) => i !== idx));
  }, [isLocked, setItems]);

  return (
    <div className="flex flex-col h-[100dvh] h-dvh min-h-dvh max-h-dvh bg-white font-cairo w-full relative overflow-hidden select-none" dir="rtl">
      {/* HEADER SECTION - FLAT & FULL WIDTH */}
      <div className="shrink-0 z-30 border-b border-slate-100 bg-white">
        <div className="py-2 px-3 flex items-center justify-between gap-2.5 w-full overflow-hidden bg-white">
          {/* Main Toolbar Row: Back -> Smart Import -> Return */}
          <div className="flex items-center gap-2 flex-1 min-w-0">
            {/* Back Button */}
            <button 
              onClick={() => safeNavigate('purchases-archive')} 
              className="w-7 h-7 bg-slate-50 border border-slate-100 rounded-lg flex items-center justify-center text-[#1E4D4D] hover:bg-slate-100 transition-all shrink-0"
              title="الرجوع للرئيسية"
            >
              <ArrowRight size={16} />
            </button>

            {/* Smart Import Button */}
            <div className="relative shrink-0">
              <input 
                type="file" 
                ref={fileInputRef} 
                className="hidden" 
                accept=".jpg,.jpeg,.png,.pdf,.doc,.docx,.xls,.xlsx,.csv"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    void handleAIImport(file);
                    e.currentTarget.value = '';
                  }
                }}
              />
              {canCreatePurchase && <button 
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isProcessingAI || isLocked}
                className="flex items-center gap-1 px-2 py-1 bg-emerald-50 text-emerald-700 border border-emerald-100 rounded-lg text-[10px] font-black hover:bg-emerald-100 transition-all active:scale-95 disabled:opacity-50 shrink-0"
              >
                {isProcessingAI ? (
                  <div className="w-3 h-3 border-2 border-emerald-700/30 border-t-emerald-700 rounded-full animate-spin" />
                ) : (
                  <Sparkles size={12} />
                )}
                <span>الاستيراد الذكي</span>
              </button>}
            </div>

            {/* Return Button */}
            <button 
              type="button"
              disabled={isLocked}
              onClick={() => !isLocked && setHeader({...header, isReturn: !header.isReturn})}
              className={`flex items-center gap-1 px-2 py-1 rounded-lg border transition-all text-[10px] font-black select-none shrink-0 active:scale-95 ${
                header.isReturn 
                  ? 'bg-red-50 border-red-200 text-red-700 shadow-sm' 
                  : 'bg-white border-slate-200 text-slate-400 hover:border-slate-300'
              }`}
            >
              <RotateCcw size={12} className={header.isReturn ? 'animate-spin-slow' : ''} />
              <span>المرتجع</span>
            </button>
          </div>

          {/* Right side: Payment Toggle (Cash/Credit) */}
          <div className="flex bg-slate-100 p-0.5 rounded-lg border border-slate-200 w-[110px] shrink-0">
            <button 
              type="button"
              disabled={isLocked}
              onClick={() => !isLocked && setHeader({...header, payment_method: 'Cash'})}
              className={`flex-1 py-1 rounded-md text-[9px] font-black transition-all relative z-10 ${header.payment_method === 'Cash' ? 'text-white' : 'text-slate-400'}`}
            >
              {header.payment_method === 'Cash' && (
                <motion.div layoutId="payment-bg-pur" className="absolute inset-0 bg-[#1E4D4D] rounded-md -z-10 shadow-sm" />
              )}
              نقداً
            </button>
            <button 
              type="button"
              disabled={isLocked}
              onClick={() => !isLocked && setHeader({...header, payment_method: 'Credit'})}
              className={`flex-1 py-1 rounded-md text-[9px] font-black transition-all relative z-10 ${header.payment_method === 'Credit' ? 'text-white' : 'text-slate-400'}`}
            >
              {header.payment_method === 'Credit' && (
                <motion.div layoutId="payment-bg-pur" className="absolute inset-0 bg-[#7f1d1d] rounded-md -z-10 shadow-sm" />
              )}
              آجل
            </button>
          </div>
        </div>

        {/* DATA DIVIDERS SECTION */}
        <form onSubmit={(e) => e.preventDefault()} className="border-t border-slate-50 overflow-x-visible bg-white">
          <div className="flex flex-row gap-2 items-center w-full px-3 py-2">
            {/* Supplier Name Field - Flex expansion */}
            <div className="flex-1 min-w-0 relative bg-white">
              <input 
                disabled={isLocked}
                value={supplierSearchTerm}
                onChange={(e) => handleSupplierSearch(e.target.value)}
                onKeyDown={handleSupplierKeyDown}
                onFocus={() => setShowSupplierDropdown(true)}
                onBlur={handleSupplierBlur}
                placeholder="اسم المورد..."
                className="w-full h-10 border-b border-gray-400 focus:outline-none focus:border-green-500 rounded-none text-black text-right placeholder-gray-400 bg-transparent pr-1"
              />
              {selectedSupplierObj && (
                <div className="absolute left-1 bottom-1 flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-50 text-amber-700 dark:bg-amber-950/45 dark:text-amber-300 font-sans text-[10px] font-bold border border-amber-100/50 dark:border-amber-900/40 shadow-sm pointer-events-none select-none z-10 transition-all">
                  <span>الرصيد:</span>
                  <span className="font-mono">{(selectedSupplierObj.balance || 0).toLocaleString()}</span>
                  <span className="text-[8px] opacity-80">{currency}</span>
                </div>
              )}
              <AnimatePresence>
                {showSupplierDropdown && filteredSuppliers.length > 0 && (
                  <motion.div 
                    initial={{ opacity: 0, y: 5 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 5 }}
                    className="absolute top-full mt-1 inset-x-0 bg-white border border-slate-100 shadow-2xl z-[9999] overflow-hidden rounded-xl w-full"
                  >
                    {isSearchingSuppliers ? (
                       <div className="p-4 text-center text-sm font-medium text-slate-400">
                        <div className="w-4 h-4 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin mx-auto mb-1"></div>
                        جاري البحث...
                      </div>
                    ) : filteredSuppliers.map((s, idx) => (
                      <button 
                        key={s.id}
                        type="button"
                        onMouseDown={() => selectSupplier(s)}
                        className={`w-full p-2.5 flex items-center gap-3 transition-colors border-b border-slate-50 last:border-0 text-right ${selectedSupplierIndex === idx ? 'bg-emerald-50' : 'hover:bg-slate-50'}`}
                      >
                        <span className="text-base font-semibold text-[#1E4D4D]">{s.Supplier_Name}</span>
                      </button>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* Date Field - Fixed Format & Proper Width */}
<div className="w-[125px] shrink-0 relative h-10 bg-white">
  <input 
    type="date"
    disabled={isLocked}
    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10 disabled:cursor-not-allowed"
    value={header.date}
    onChange={(e) => setHeader({...header, date: e.target.value})}
  />
  <div className="absolute inset-0 border-b border-gray-400 text-black text-center bg-transparent px-[2px] flex items-center justify-center text-[13px] font-semibold pointer-events-none font-sans whitespace-nowrap">
    {header.date ? header.date.replace(/-/g, '/') : "التاريخ..."}
  </div>
</div>
          </div>
          
          <div className="grid grid-cols-[0.85fr_2.65fr] gap-2 border-b border-slate-100 px-3 py-2 bg-white">
            <div className="relative min-w-0">
              <input
                type="text"
                inputMode="numeric"
                disabled={isLocked}
                ref={invNumInputRef}
                name="supplierInvoiceNumber"
                value={header.supplierInvoiceNumber}
                onChange={(e) => setHeader({ ...header, supplierInvoiceNumber: e.target.value })}
                placeholder="رقم الفاتورة"
                className="w-full h-10 border-b border-gray-400 focus:outline-none focus:border-green-500 rounded-none text-black text-right placeholder-gray-400 bg-transparent"
              />
            </div>
            <div className="relative min-w-0 flex items-center">
              <textarea 
                disabled={isLocked}
                placeholder="ملاحظة"
                value={header.notes || ''}
                onChange={(e) => setHeader({...header, notes: e.target.value})}
                className="w-full h-10 border-b border-gray-400 focus:outline-none focus:border-green-500 rounded-none text-black text-right placeholder-gray-400 resize-none pt-2 bg-transparent pr-2 pl-10"
              />
                      <div className="absolute left-3 flex items-center gap-2">
          {/* حقل مخفي لرفع الملفات */}
          <input
            type="file"
            disabled={isLocked}
            ref={attachmentInputRef}
            className="hidden"
            accept="image/*,.pdf,.doc,.docx,.xls,.xlsx"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                const reader = new FileReader();
                reader.onloadend = () => {
                  setHeader({ ...header, attachment: reader.result as string });
                };
                reader.readAsDataURL(file);
              }
            }}
          />

          {/* الزر الديناميكي الموحد */}
          {header.attachment ? (
            <button
              type="button"
              onClick={() => setIsViewerOpen(true)}
              className="w-7 h-7 rounded-md overflow-hidden border border-[#1E4D4D]/30 shadow-sm active:scale-95 transition-transform bg-emerald-50 flex items-center justify-center"
              title="عرض المستند المرفق"
            >
              <FileText size={14} className="text-[#1E4D4D]" />
            </button>
          ) : (
            <button
              type="button"
              disabled={isLocked}
              onClick={() => !isLocked && attachmentInputRef.current?.click()}
              className="text-slate-400 hover:text-[#1E4D4D] transition-colors"
              title="تصوير أو استيراد مستند"
            >
              <Camera size={18} />
            </button>
          )}
        </div>
      </div>
    </div>
  </form>
</div>

      <CameraModule 
  isOpen={isCameraOpen} 
  onClose={() => setIsCameraOpen(false)} 
  onCapture={(base64) => {
    setHeader({ ...header, attachment: base64 });
    setIsCameraOpen(false);
  }} 
/>

{header.attachment && (
        <DocumentViewer 
          isOpen={isViewerOpen} 
          onClose={() => setIsViewerOpen(false)} 
          image={header.attachment} 
          onDelete={() => !isLocked && setHeader({ ...header, attachment: '' })}
        />
      )}

      {/* SEARCH BAR SECTION - CENTRAL */}
      <div className="shrink-0 p-3 bg-white border-b border-slate-100 z-20">
        <div className="relative flex items-center gap-2">
          <div className="flex-1 relative">
            <Search className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-300" size={18} />
            <input 
              disabled={isLocked}
              ref={itemNameInputRef}
              value={searchTerm || manualItemName}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setManualItemName(e.target.value);
                setShowSearchDropdown(true);
                setSelectedIndex(-1);
              }}
              onFocus={() => setShowSearchDropdown(true)}
              onKeyDown={handleSearchKeyDown}
              placeholder="إكتب اسم الصنف..."
              className="w-full h-12 bg-slate-50 border border-slate-100 rounded-xl pr-10 pl-4 text-[11px] font-bold focus:bg-white focus:ring-2 focus:ring-[#1E4D4D]/10 transition-all outline-none"
            />
            
            {/* Search Results Dropdown */}
            <AnimatePresence>
              {showSearchDropdown && filteredProducts.length > 0 && (
                <motion.div 
                  initial={{ opacity: 0, y: 5 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 5 }}
                  className="absolute top-full mt-1 right-0 left-0 bg-white border border-slate-100 rounded-xl shadow-2xl z-[100] overflow-hidden"
                >
                  {filteredProducts.map((p, idx) => (
                    <button 
                      key={p.id} 
                      type="button"
                      disabled={isLocked}
                      onClick={() => handleSelectProduct(p)}
                      className={`w-full p-4 flex items-center justify-between transition-colors border-b border-slate-50 last:border-0 ${selectedIndex === idx ? 'bg-emerald-50' : 'hover:bg-slate-50'}`}
                    >
                      <div className="flex items-center gap-3 text-right">
                        <Package className="text-slate-400" size={18} />
                        <div>
                          <p className="text-[9px] font-black text-[#1E4D4D]">{p.Name}</p>
                          <p className="text-[9px] font-black text-slate-400">الباركود: {p.barcode || '---'}</p>
                        </div>
                      </div>
                      <div className="text-left">
                        <p className="text-[9px] font-black text-emerald-600">{p.CostPrice?.toLocaleString()} {currency}</p>
                      </div>
                    </button>
                  ))}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
          <button 
            type="button"
            disabled={isLocked}
            onClick={() => !isLocked && setIsAddItemModalOpen(true)}
            className="w-12 h-12 bg-[#1E4D4D] text-white rounded-xl flex items-center justify-center shadow-lg shadow-emerald-900/20 active:scale-95 transition-all"
          >
            <Plus size={24} />
          </button>
        </div>
      </div>

      {/* ITEMS LIST SECTION - ONLY SCROLLABLE AREA */}
      <div className="flex-1 min-h-0 overflow-hidden flex flex-col bg-white">
        <PullToRefresh onRefresh={async () => { await refreshGlobal(); }} className="flex-1 min-h-0 overflow-y-auto bg-white custom-scrollbar flex flex-col">
          {hasUnsavedAI && (
            <div className="bg-amber-50/80 border-r-4 border-amber-500 p-3 mx-4 my-2 rounded-xl flex items-start gap-2.5 shadow-sm select-none" id="ai-review-banner">
              <span className="text-amber-600 mt-0.5"><Sparkles size={16} className="animate-pulse" /></span>
              <div className="flex-1">
                <h4 className="text-[10px] font-black text-amber-900">شاشة المراجعة الوسيطة (تدقيق يدوي مطلوب)</h4>
                <p className="text-[9px] font-bold text-amber-700 leading-relaxed mt-0.5">
                  تظهر هنا الأصناف والبيانات المستخرجة وتعديلاتها. يمنع النظام الترحيل التلقائي لضمان المراجعة؛ يرجى مراجعة وتعديل أي حقول (رقم الفاتورة، المورد، الأصناف)، ثم الضغط على "حفظ الفاتورة" للموافقة اليدوية وحفظها كفاتورة مشتريات محاسبية مسودة.
                </p>
              </div>
            </div>
          )}

          <div className="sticky top-0 bg-white/95 backdrop-blur-sm z-10 border-b border-slate-50 flex items-center px-4 py-2 shrink-0">
            <span className="flex-[2] text-[11px] font-black text-slate-400 uppercase tracking-widest">الصنف</span>
            <span className="flex-1 text-[9px] font-black text-slate-400 uppercase tracking-widest text-center">الكمية</span>
            <span className="flex-1 text-[9px] font-black text-slate-400 uppercase tracking-widest text-center">السعر</span>
            <span className="flex-1 text-[9px] font-black text-slate-400 uppercase tracking-widest text-center">الإجمالي</span>
            <span className="w-10"></span>
          </div>
          
          <div className="flex-1 min-h-0 divide-y divide-slate-50 relative">
            <AnimatePresence initial={false}>
              {items.map((item, idx) => (
                <InvoiceItemRow 
                  key={item.id || idx}
                  item={item}
                  idx={idx}
                  onDelete={handleDeleteItem}
                  onClick={() => handleRowClick(item)}
                  isExpirySoon={isExpirySoon}
                  isPriceHigher={isPriceHigher}
                />
              ))}
            </AnimatePresence>

            {items.length === 0 && (
              <div className="py-16 text-center opacity-25 grayscale select-none flex flex-col items-center justify-center">
                <ShoppingBag className="mx-auto mb-2 text-slate-400" size={40} />
                <p className="text-[10px] font-black text-slate-500">لا توجد أصناف مضافة</p>
              </div>
            )}
          </div>
        </PullToRefresh>
      </div>

      {/* PERFECTLY ALIGNED STICKY FOOTER SECTION - FIXED AT BOTTOM */}
      <div className="shrink-0 sticky bottom-0 w-full z-40 bg-white border-t border-gray-200 p-3 shadow-lg space-y-2 pb-[calc(12px+env(safe-area-inset-bottom,0px))] px-4">
        <div className="flex items-center justify-between px-2">
          <div className="flex flex-col items-center">
            <span className="text-[9px] font-black text-slate-400 uppercase">الخصم</span>
            <AnimatedNumber value={adjData.discountPercent * vTotalSum / 100} className="text-[9px] font-black text-red-500" />
          </div>
          <div className="flex flex-col items-center">
            <span className="text-[9px] font-black text-slate-400 uppercase">رسوم أخرى</span>
            <AnimatedNumber value={adjData.otherFees} className="text-[9px] font-black text-slate-600" />
          </div>
          <div className="flex flex-col items-center">
            <span className="text-[9px] font-black text-slate-400 uppercase">الصافي</span>
            <div className="flex items-baseline gap-1">
              <AnimatedNumber value={vTotalSum} className="text-[9px] font-black text-[#1E4D4D]" />
              <span className="text-[9px] font-black text-slate-400">{currency}</span>
            </div>
          </div>
        </div>

        <div className="flex gap-2">
          <button 
            type="button"
            disabled={isLocked}
            onClick={() => !isLocked && setIsAdjustmentsOpen(true)}
            className="flex-1 h-11 bg-slate-100 text-[#1E4D4D] rounded-xl font-black text-[9px] flex items-center justify-center gap-2 hover:bg-slate-200 active:scale-95 transition-all"
          >
            <div className="flex items-center -space-x-1 rtl:space-x-reverse text-emerald-600">
              <Percent size={15} />
              <Plus size={11} className="mb-0.5" />
            </div>
            <span>التسويات</span>
          </button>
          {(can('purchases.invoice.create') || can('purchases.invoice.update')) && (
          <button 
            type="button"
            disabled={isSaving || items.length === 0 || isProcessingAI || isLocked}
            onClick={() => handlePost()}
            className="flex-[2] h-11 bg-[#1E4D4D] text-white rounded-xl font-black text-[11px] flex items-center justify-center gap-2 shadow-lg shadow-emerald-900/20 disabled:opacity-50 active:scale-95 transition-all"
          >
            {isSaving ? (
              <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <>
                <CheckCircle2 size={18} />
                <span>حفظ الفاتورة</span>
              </>
            )}
          </button>
          )}
        </div>
      </div>

      {/* ENTERPRISE SMART PURCHASE IMPORT MODAL */}
      <SmartImportProcessingCenter
        isOpen={showAIConfirmModal}
        onClose={() => {
          setShowAIConfirmModal(false);
          setIsProcessingAI(false);
        }}
        onCancel={cancelSmartImport}
        analysisResult={smartAnalysisResult}
        isLoading={isProcessingAI}
        progressStage={importProgressStage}
        progressPercent={importProgressPercent}
        progressMessage={importProgressMessage}
        onApply={(approvedRows, supplier, invNum, date, canonicalResult) => {
          applySmartImportData(approvedRows, supplier, invNum, date, canonicalResult);
        }}
        onApplyAndSaveImmediately={(approvedRows, supplier, invNum, date, canonicalResult) => {
          return applyAndSaveSmartImport(approvedRows, supplier, invNum, date, canonicalResult);
        }}
        availableProducts={filteredProducts}
        availableSuppliers={filteredSuppliers || suppliers}
        currency={currency}
      />

      {/* ADD ITEM POP-UP MODAL */}
      <ItemEntryModal 
        isOpen={isAddItemModalOpen}
        onClose={() => {
          setIsAddItemModalOpen(false);
          setEditingItem(null);
          setSelectedProduct(null);
        }}
        onAdd={(item: any) => handleAddItem(item)}
        mode="purchase"
        isReturnMode={Boolean(header.isReturn)}
        invoiceItems={items}
        initialData={editingItem ? {
          id: editingItem.id,
          productId: editingItem.product_id,
          name: editingItem.name,
          qty: editingItem.qty,
          price: editingItem.price,
          expiryDate: editingItem.expiryDate,
          note: (editingItem as any).note || editingItem.notes,
          category: editingItem.category
        } : (selectedProduct ? {
          productId: selectedProduct.id,
          name: selectedProduct.Name || selectedProduct.name,
          price: selectedProduct.CostPrice || selectedProduct.UnitPrice,
          category: selectedProduct.categoryName,
          expiryDate: (selectedProduct as any).ExpiryDate || (selectedProduct as any).expiryDate || (selectedProduct as any).Expiry_Date || '',
          product: { ...selectedProduct, Name: selectedProduct.Name || selectedProduct.name }
        } : null)}
      />

      {/* ADJUSTMENTS MODAL */}
      <Modal 
        isOpen={isAdjustmentsOpen} 
        onClose={() => setIsAdjustmentsOpen(false)}
        title="التسويات والرسوم الإضافية"
        maxWidth="max-w-[340px] w-[92vw]"
        positionClass="items-center"
        noPadding={true}
      >
        <div dir="rtl" className="space-y-4 p-4 bg-white rounded-b-3xl">
          <div className="space-y-1.5">
            <label className="text-[11px] font-black text-slate-500 uppercase tracking-widest block text-right">نسبة الخصم (%)</label>
            <div className="relative">
              <Percent className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-300" size={14} />
              <input 
                type="number"
                disabled={isLocked}
                value={adjData.discountPercent}
                onChange={(e) => setAdjData({...adjData, discountPercent: Number(e.target.value)})}
                className="w-full h-10 bg-slate-50 border border-slate-200 rounded-xl pr-9 pl-3 text-[12px] font-bold text-[#1E4D4D] focus:bg-white text-right outline-none transition-all"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-[11px] font-black text-slate-500 uppercase tracking-widest block text-right">رسوم أخرى</label>
              <input 
                type="number"
                disabled={isLocked}
                value={adjData.otherFees}
                onChange={(e) => setAdjData({...adjData, otherFees: Number(e.target.value)})}
                className="w-full h-10 bg-slate-50 border border-slate-200 rounded-xl px-4 text-[12px] font-bold text-[#1E4D4D] focus:bg-white text-center outline-none transition-all"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-[11px] font-black text-slate-500 uppercase tracking-widest block text-right">الضريبة</label>
              <input 
                type="number"
                disabled={isLocked}
                value={adjData.tax}
                onChange={(e) => setAdjData({...adjData, tax: Number(e.target.value)})}
                className="w-full h-10 bg-slate-50 border border-slate-200 rounded-xl px-4 text-[12px] font-bold text-[#1E4D4D] focus:bg-white text-center outline-none transition-all"
              />
            </div>
          </div>

          <Button 
            onClick={() => setIsAdjustmentsOpen(false)}
            className="w-full !h-11 bg-[#1E4D4D] text-white !rounded-xl font-black text-[13px] shadow-lg shadow-emerald-900/10 mt-2 flex items-center justify-center"
          >
            تطبيق التعديلات
          </Button>
        </div>
      </Modal>

      {/* ADD NEW SUPPLIER MODAL - Top Third Positioning */}
      <AnimatePresence>
        {isAddSupplierModalOpen && (
          <div className="fixed inset-0 z-[9999] flex items-start justify-center pt-[15vh] p-4 bg-slate-900/50 backdrop-blur-sm" dir="rtl">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: -20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: -20 }}
              transition={{ duration: 0.2 }}
              className="bg-white rounded-2xl w-full max-w-[340px] shadow-2xl overflow-hidden p-5 relative"
            >
              <div className="text-center space-y-3">
                <div className="w-12 h-12 bg-emerald-50 rounded-full flex items-center justify-center mx-auto text-emerald-500">
                  <User size={24} />
                </div>
                <div className="space-y-1">
                  <h3 className="text-base font-bold text-slate-800">مورد غير مسجل</h3>
                  <p className="text-xs text-slate-500 leading-relaxed">
                    هذا المورد غير مسجل، هل تريد إضافة <span className="text-[#1E4D4D] font-bold underline">[{newSupplierName}]</span> كاسم جديد؟
                  </p>
                </div>
                <div className="flex gap-3 w-full mt-5">
                  <button 
                    onClick={confirmAddSupplier}
                    className="flex-[2] h-10 bg-teal-600 text-white rounded-xl font-bold text-sm shadow-md active:scale-95 transition-all"
                  >
                    نعم
                  </button>
                  <button 
                    onClick={cancelAddSupplier}
                    className="flex-1 h-10 bg-slate-100 text-slate-700 rounded-xl font-bold text-sm active:scale-95 transition-all"
                  >
                    لا
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Confirmation Save Modal - Unified Pattern */}
      <AnimatePresence>
        {isConfirmSaveOpen && (
          <UnifiedModal
            saveFunction={handlePost}
            requiredFields={['supplier_id']}
            formData={header}
            setFormData={setHeader}
            onClose={() => setIsConfirmSaveOpen(false)}
            title="تأكيد حفظ فاتورة المشتريات"
            isInvoiceSaveConfirm={true}
            invoiceType="PURCHASE"
            invoiceTotal={vTotalSum}
          >
            <div className="space-y-4">
              <p className="text-[11px] font-bold text-slate-400 text-center">سيتم حفظ الفاتورة وتحديث المخزون وقيد الذمم الدائنة.</p>
            </div>
          </UnifiedModal>
        )}

        {/* Save Success Flow overlay */}
        {saveSuccessData && (
          <SaveSuccessModal
            isOpen={!!saveSuccessData}
            invoiceNumber={saveSuccessData.invoiceNumber}
            totalAmount={saveSuccessData.totalAmount}
            currency={currency || "YER"}
            type="PURCHASE"
            date={saveSuccessData.date}
            partnerName={saveSuccessData.partnerName}
            accountingStatus={saveSuccessData.accountingStatus}
            inventoryStatus={saveSuccessData.inventoryStatus}
            balanceStatus={saveSuccessData.balanceStatus}
            onClose={() => {
              setSaveSuccessData(null);
            }}
            onNewInvoice={() => {
              setSaveSuccessData(null);
              resetInvoiceState();
            }}
          />
        )}

        {/* Live Draft Recovery Dialogue (Task 5) */}
        {isRecoveryModalOpen && recoveryDraftData && (
          <DraftRecoveryDialog
            isOpen={isRecoveryModalOpen}
            moduleName="فاتورة المشتريات والتوريد"
            updatedAt={(recoveryDraftData as any).updatedAt}
            itemCount={((recoveryDraftData as any).payload?.items || (recoveryDraftData as any).items)?.length || 0}
            totalAmount={(recoveryDraftData as any).payload?.totals?.subtotal || (recoveryDraftData as any).totals?.subtotal}
            onRestore={restoreDraft}
            onDiscard={discardDraft}
          />
        )}
      </AnimatePresence>
      
    </div>
  );
};

export default PurchasesInvoice;
