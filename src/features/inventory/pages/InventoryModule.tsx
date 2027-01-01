import { formatDateEN } from '@/utils/dateFormat';
import { ProductLedgerPage } from '../components/ProductLedgerPage';
import { computeProductFlowTotals, computeDigitalWarehouseColumnTotals } from '../utils/inventoryLedger';
import { computeWarehouseStockByProduct } from '@features/inventory/utils/warehouseStockByProduct';
import type { ProductFlowTotal } from '../utils/inventoryLedger';
import { filterProductsForActiveBranch } from '../utils/inventoryProductScope';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { formatInventoryMovementTypeLabel } from '@features/inventory/utils/formatInventoryMovementTypeLabel';
import { ModuleBackButton } from '@/components/shared/ModuleBackButton';

import React, { useState, useMemo, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { useInventory, useUI, useAccounting } from '@/contexts/AppContext';
import { useUiPermissionCheck } from '@/utils/uiPermissions';
import { Product, PriceHistory, Purchase, InventoryTransaction, WarehouseStock } from '@/types';
import { ProductRepository } from '@features/inventory/services/ProductRepository';
import { db } from '@/core/db';
import { InventoryService } from '@features/inventory/services/InventoryService';
import { authService } from '@features/auth/services/authService';
import { Modal, Badge } from '@/components/shared/SharedUI';
import { FixedSizeList as List } from 'react-window';
import { 
  Layers, Plus, 
  AlertCircle, History, 
  Warehouse as WarehouseIcon, Settings2, ArrowRightLeft, MinusCircle, PlusCircle,
  ChevronLeft, ClipboardCheck, Save, Users, ShoppingCart, Search, ScanBarcode, PackageSearch, ChevronDown,
  XCircle
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { PullToRefresh } from '@/components/shared/PullToRefresh';

import { AutoReorderModal } from '../components/AutoReorderModal';
import {
  buildInventoryCategoryOptions,
  resolveProductCategorySelection,
  resolveProductSelectedCategoryValue
} from '@/shared/utils/productCategories';

export const INVENTORY_LIST_ROW_HEIGHT = 80;
export const INVENTORY_LIST_MIN_HEIGHT = 320;
export const INVENTORY_LIST_DEFAULT_HEIGHT = 560;

export interface InventoryListHeightInput {
  listTop: number;
  viewportBottom: number;
  containerHeight: number;
  fallbackHeight: number;
}

export const computeInventoryListHeight = ({
  listTop,
  viewportBottom,
  containerHeight,
  fallbackHeight
}: InventoryListHeightInput): number => {
  const hasViewportMeasurement = Number.isFinite(listTop) && Number.isFinite(viewportBottom);
  const remainingHeight = hasViewportMeasurement
    ? Math.max(0, Math.floor(viewportBottom - listTop))
    : 0;
  const measuredContainerHeight = Number.isFinite(containerHeight)
    ? Math.max(0, Math.floor(containerHeight))
    : 0;
  const safeFallbackHeight = Number.isFinite(fallbackHeight)
    ? Math.max(0, Math.floor(fallbackHeight))
    : INVENTORY_LIST_DEFAULT_HEIGHT;
  const availableHeight = hasViewportMeasurement
    ? Math.max(remainingHeight, measuredContainerHeight)
    : Math.max(measuredContainerHeight, safeFallbackHeight);

  return Math.max(INVENTORY_LIST_MIN_HEIGHT, availableHeight);
};

const InventoryModule: React.FC<{ onNavigate?: (view: string, params?: Record<string, unknown>) => void }> = ({ onNavigate }) => {
  const { products, categories } = useInventory();
  const activeSession = TokenProvider.getCurrentSession();
  const activeTenantId = activeSession.tenantId || activeSession.user?.tenantId || activeSession.user?.tenant_id || '';
  const activeBranchId = activeSession.branchId || activeSession.user?.branchId || activeSession.user?.branch_id || '';
  const activeScopeKey = activeTenantId && activeBranchId ? `${activeTenantId}::${activeBranchId}` : '';
  const can = useUiPermissionCheck();
  const { suppliers } = useAccounting();
  const { refreshGlobal, addToast, currency } = useUI();
  const containerRef = useRef<HTMLDivElement>(null);
  const listHostRef = useRef<HTMLDivElement>(null);
  const [listHeight, setListHeight] = useState(INVENTORY_LIST_DEFAULT_HEIGHT);
  
  const [isLoading, setIsLoading] = useState(true);
  const [selectedLedgerProduct, setSelectedLedgerProduct] = useState<Product | null>(null);
  const [flowTotals, setFlowTotals] = useState<Map<string, ProductFlowTotal>>(new Map());
  const [digitalWarehouseTotals, setDigitalWarehouseTotals] = useState<Map<string, ProductFlowTotal>>(new Map());
  const [stockByProduct, setStockByProduct] = useState<Map<string, number>>(new Map());
  const [flowTotalsError, setFlowTotalsError] = useState('');
  const [flowTotalsLoading, setFlowTotalsLoading] = useState(true);
  const [flowScopeKey, setFlowScopeKey] = useState('');

  // Optimize loading state - use products.length as dependency to avoid flickering on reference changes
  useEffect(() => {
    if (products.length > 0) {
      setIsLoading(false);
    } else {
      // Small timeout to allow async products to load before showing empty state
      const timer = setTimeout(() => setIsLoading(false), 800);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [products.length]);

  const handleProductClick = useCallback((product: Product) => {
    setSelectedLedgerProduct(product);
  }, []);
  
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [isBarcodeScannerOpen, setIsBarcodeScannerOpen] = useState(false);
  const [barcodeScannerError, setBarcodeScannerError] = useState('');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scannerStreamRef = useRef<MediaStream | null>(null);

  useEffect(() => {
    if (!isBarcodeScannerOpen) return;

    let cancelled = false;
    let animationFrameId: number | null = null;
    let isDetecting = false;

    const stopCamera = () => {
      if (animationFrameId !== null) {
        cancelAnimationFrame(animationFrameId);
        animationFrameId = null;
      }
      scannerStreamRef.current?.getTracks().forEach(track => track.stop());
      scannerStreamRef.current = null;
      if (videoRef.current) {
        videoRef.current.pause();
        videoRef.current.srcObject = null;
      }
    };

    const startScanner = async () => {
      const BarcodeDetectorConstructor = (window as Window & {
        BarcodeDetector?: new (options?: { formats?: string[] }) => {
          detect: (source: HTMLVideoElement) => Promise<Array<{ rawValue?: string }>>;
        };
      }).BarcodeDetector;

      if (!navigator.mediaDevices?.getUserMedia) {
        setBarcodeScannerError('يتطلب تشغيل الكاميرا اتصالاً آمناً (HTTPS) ومتصفحاً يدعم الوصول إلى الكاميرا.');
        return;
      }

      if (!BarcodeDetectorConstructor) {
        setBarcodeScannerError('ميزة قراءة الباركود غير مدعومة في هذا المتصفح. جرّب أحدث إصدار من Chrome على الهاتف.');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' } }
        });

        if (cancelled) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }

        scannerStreamRef.current = stream;
        const video = videoRef.current;
        if (!video) return;

        video.srcObject = stream;
        await video.play();

        const detector = new BarcodeDetectorConstructor({
          formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'qr_code']
        });

        const scanFrame = async () => {
          if (cancelled || isDetecting || !videoRef.current) return;
          isDetecting = true;
          try {
            const codes = await detector.detect(videoRef.current);
            const value = codes.find(code => code.rawValue)?.rawValue?.trim();
            if (value) {
              setSearch(value);
              setDebouncedSearch(value);
              setIsBarcodeScannerOpen(false);
              return;
            }
          } catch (error) {
            console.warn('Barcode detection frame failed:', error);
          } finally {
            isDetecting = false;
          }
          if (!cancelled) animationFrameId = requestAnimationFrame(scanFrame);
        };

        animationFrameId = requestAnimationFrame(scanFrame);
      } catch (error) {
        if (cancelled) return;
        const name = error instanceof DOMException ? error.name : '';
        setBarcodeScannerError(
          name === 'NotAllowedError' || name === 'PermissionDeniedError'
            ? 'لم يتم السماح بالوصول إلى الكاميرا. امنح المتصفح إذن الكاميرا ثم حاول مجدداً.'
            : name === 'NotFoundError'
              ? 'لم يتم العثور على كاميرا متاحة في هذا الجهاز.'
              : 'تعذر تشغيل الكاميرا. تحقق من الأذونات ثم حاول مرة أخرى.'
        );
        stopCamera();
      }
    };

    setBarcodeScannerError('');
    void startScanner();

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [isBarcodeScannerOpen]);
  const [sortAsc] = useState(true);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [filterBy] = useState<'all' | 'low' | 'out' | 'expired'>('all');
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('ALL');

  useEffect(() => {
    let active = true;
    const loadFlowTotals = async () => {
      setFlowTotalsLoading(true);
      setFlowTotalsError('');
      try {
        if (!activeSession.isAuthenticated || !activeTenantId || !activeBranchId) throw new Error('تعذر التحقق من نطاق المؤسسة والفرع');
        const [invoices, transactions, warehouseStocks] = await Promise.all([
          db.invoices.toArray(),
          db.inventoryTransactions.toArray(),
          db.warehouseStock.toArray()
        ]);
        const totals = computeProductFlowTotals(invoices as any[], transactions as any[], activeTenantId, activeBranchId);
        const columnTotals = computeDigitalWarehouseColumnTotals(invoices as any[], activeTenantId, activeBranchId);
        const branchStock = computeWarehouseStockByProduct(
          warehouseStocks as any[],
          activeTenantId,
          activeBranchId
        );
        if (active) {
          setFlowTotals(totals);
          setDigitalWarehouseTotals(columnTotals);
          setStockByProduct(branchStock);
          setFlowScopeKey(`${activeTenantId}::${activeBranchId}`);
        }
      } catch (error) {
        if (active) {
          setFlowTotals(new Map());
          setDigitalWarehouseTotals(new Map());
          setStockByProduct(new Map());
          setFlowScopeKey(activeTenantId && activeBranchId ? `${activeTenantId}::${activeBranchId}` : '');
          setFlowTotalsError(error instanceof Error ? error.message : 'تعذر تحميل إجماليات الحركات');
        }
      } finally {
        if (active) setFlowTotalsLoading(false);
      }
    };
    void loadFlowTotals();
    return () => { active = false; };
  }, [products, activeSession.isAuthenticated, activeTenantId, activeBranchId]);

  const branchScopedProducts = useMemo(() => {
    const scopeIsLoaded = Boolean(activeScopeKey) && flowScopeKey === activeScopeKey;
    return filterProductsForActiveBranch(
      products,
      activeTenantId,
      activeBranchId,
      scopeIsLoaded ? new Set(stockByProduct.keys()) : new Set<string>(),
      scopeIsLoaded ? flowTotals : new Map<string, ProductFlowTotal>()
    );
  }, [products, activeTenantId, activeBranchId, activeScopeKey, flowScopeKey, stockByProduct, flowTotals]);

  const categoryOptions = useMemo(() => buildInventoryCategoryOptions(categories, branchScopedProducts), [categories, branchScopedProducts]);

  const getProductStock = useCallback((product: Product): number => {
    if (!activeScopeKey || flowScopeKey !== activeScopeKey) return 0;
    return Number(stockByProduct.get(product.id) ?? 0);
  }, [stockByProduct, flowScopeKey, activeScopeKey]);

  const [statusFilter, setStatusFilter] = useState<'all' | 'low' | 'out' | 'expiring'>('all');
  const [isAutoReorderOpen, setIsAutoReorderOpen] = useState(false);

  const lowStockProducts = useMemo(() => {
    return branchScopedProducts.filter(p => {
      const currentStock = getProductStock(p);
      const minLevel = p.MinLevel ?? p.minStockLevel ?? p.minStock ?? 5;
      return currentStock <= minLevel;
    });
  }, [branchScopedProducts, getProductStock]);

  const handleAutoReorderClick = useCallback(() => {
    if (lowStockProducts.length === 0) {
      addToast("جميع الأصناف رصيدها أعلى من الحد الأدنى، لا يوجد أصناف بحاجة لإعادة الطلب 👍", "info");
      return;
    }
    setIsAutoReorderOpen(true);
  }, [lowStockProducts.length, addToast]);

  const [activeTab, setActiveTab] = useState<'details' | 'history' | 'warehouses' | 'adjust' | 'suppliers'>('details');
  const [priceHistory, setPriceHistory] = useState<PriceHistory[]>([]);
  const [purchaseHistory, setPurchaseHistory] = useState<Purchase[]>([]);
  const [movements, setMovements] = useState<InventoryTransaction[]>([]);
  const [warehouseStocks, setWarehouseStocks] = useState<WarehouseStock[]>([]);
  
  const [adjustment, setAdjustment] = useState<{ qty: number; reason: string; type: 'SALE' | 'PURCHASE' | 'ADJUSTMENT' | 'TRANSFER' | 'RETURN' }>({ qty: 0, reason: '', type: 'ADJUSTMENT' });

  useEffect(() => {
    const loadProductData = async () => {
      if (editingProduct?.id) {
        try {
          const details = await InventoryService.getProductDetails(editingProduct.id);
          setPriceHistory(details.priceHist);
          setPurchaseHistory(details.purchHist);
          setMovements(details.moves);
          setWarehouseStocks(details.stocks);
        } catch (e) {
          console.error("loadProductData in Inventory failed:", e);
        }
      }
    };
    loadProductData();
  }, [editingProduct]);

  useEffect(() => {
    const handler = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(handler);
  }, [search]);

  const categoryFilteredProducts = useMemo(() => {
    const categorizedProducts = InventoryService.filterProducts(branchScopedProducts, {
      search: '',
      categoryId: selectedCategoryId,
      filterBy,
      sortAsc,
      categories
    });

    const normalizedSearch = debouncedSearch.trim().toLowerCase();
    if (!normalizedSearch) return categorizedProducts;

    return categorizedProducts.filter(product =>
      [
        product.Name,
        product.name,
        (product as any).barcode,
        (product as any).sku,
        product.id
      ].some(value =>
        String(value ?? '').toLowerCase().includes(normalizedSearch)
      )
    );
  }, [branchScopedProducts, categories, debouncedSearch, sortAsc, filterBy, selectedCategoryId]);

  const isExpiringSoon = useCallback((product: Product) => {
    const rawExpiry = (product as any).expiryDate || (product as any).ExpiryDate || (product as any).expiry_date || (product as any).expirationDate || '';
    if (!rawExpiry) return false;
    const expiryTime = new Date(rawExpiry).getTime();
    if (!Number.isFinite(expiryTime)) return false;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const thirtyDaysFromNow = today + (30 * 24 * 60 * 60 * 1000);
    return expiryTime >= today && expiryTime <= thirtyDaysFromNow;
  }, []);

  const inventoryKpis = useMemo(() => {
    let low = 0;
    let out = 0;
    let expiring = 0;

    categoryFilteredProducts.forEach(product => {
      const currentStock = getProductStock(product);
      const minLevel = Number(product.MinLevel ?? product.minStockLevel ?? product.minStock ?? 10);
      if (currentStock <= 0) {
        out += 1;
      } else if (currentStock <= minLevel) {
        low += 1;
      }
      if (isExpiringSoon(product)) {
        expiring += 1;
      }
    });

    return {
      total: categoryFilteredProducts.length,
      low,
      out,
      expiring
    };
  }, [categoryFilteredProducts, isExpiringSoon, getProductStock]);

  const filteredProducts = useMemo(() => {
    if (statusFilter === 'all') return categoryFilteredProducts;

    return categoryFilteredProducts.filter(product => {
      const currentStock = getProductStock(product);
      const minLevel = Number(product.MinLevel ?? product.minStockLevel ?? product.minStock ?? 10);

      if (statusFilter === 'out') return currentStock <= 0;
      if (statusFilter === 'low') return currentStock > 0 && currentStock <= minLevel;
      if (statusFilter === 'expiring') return isExpiringSoon(product);
      return true;
    });
  }, [categoryFilteredProducts, statusFilter, isExpiringSoon, getProductStock]);

  const handleAdjustment = async () => {
    if (!editingProduct || adjustment.qty === 0) return;
    
    try {
      const user = authService.getCurrentUser();
      await InventoryService.recordMovement({
        type: 'ADJUSTMENT',
        productId: editingProduct.id,
        warehouseId: 'WH-MAIN',
        quantity: adjustment.qty,
        sourceDocId: `ADJ-${Date.now()}`,
        sourceDocType: 'ADJUSTMENT',
        userId: user?.User_Email || 'SYSTEM',
        notes: adjustment.reason || 'Manual Adjustment'
      });
      
      addToast("تم تنفيذ التسوية المخزنية بنجاح ✅", "success");
      
      refreshGlobal();
      setEditingProduct(null);
      setAdjustment({ qty: 0, reason: '', type: 'ADJUSTMENT' });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      addToast(errMsg || "فشل تنفيذ التسوية", "error");
    }
  };

const ProductItem = React.memo(({ product, onClick, totals, totalsUnavailable, stockQuantity }: {
  product: Product; onClick: () => void; totals?: ProductFlowTotal; totalsUnavailable: boolean; stockQuantity: number
}) => {
  const categoryName = product.categoryName || (product as any).category || 'بدون تصنيف';
  return (
    <motion.div role="button" tabIndex={0} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onClick(); } }}
      initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }}
      className="h-full w-full grid grid-cols-[minmax(0,1.7fr)_repeat(3,minmax(2.6rem,0.7fr))] items-center gap-1.5 px-2 sm:px-4 bg-white border-b border-slate-100 hover:bg-emerald-50/50 transition-colors cursor-pointer"
      onClick={onClick}>
      <div className="min-w-0 py-1">
        <h3 className="line-clamp-2 break-words text-[11px] sm:text-sm font-black text-[#1E4D4D]">{product.name || product.Name}</h3>
        <span className="mt-1 inline-block max-w-full truncate rounded-full bg-emerald-50 px-2 py-0.5 text-[9px] font-bold text-emerald-800">{categoryName}</span>
        <span className="hidden" aria-hidden="true"><ChevronLeft size={16} /></span>
      </div>
      <div className="text-center text-xs font-black tabular-nums text-emerald-600">{totalsUnavailable ? '—' : (totals?.totalIn ?? 0)}</div>
      <div className="text-center text-xs font-black tabular-nums text-red-600">{totalsUnavailable ? '—' : (totals?.totalOut ?? 0)}</div>
      <div className={`text-center text-xs sm:text-sm font-black tabular-nums ${stockQuantity <= 0 ? 'text-red-700' : 'text-[#1E4D4D]'}`}>{totalsUnavailable ? '—' : stockQuantity}</div>
    </motion.div>
  );
});

  useLayoutEffect(() => {
    if (selectedLedgerProduct || isLoading || filteredProducts.length === 0) return;

    let animationFrameId: number | null = null;
    const mainElement = listHostRef.current?.closest('main');

    const updateListHeight = () => {
      const listHost = listHostRef.current;
      if (!listHost) return;

      const listTop = listHost.getBoundingClientRect().top;
      const viewportBottom = mainElement?.getBoundingClientRect().bottom
        ?? window.visualViewport?.height
        ?? window.innerHeight;
      const containerRect = containerRef.current?.getBoundingClientRect();
      const containerHeight = containerRect
        ? Math.max(0, Math.floor(containerRect.bottom - listTop))
        : 0;
      const nextHeight = computeInventoryListHeight({
        listTop,
        viewportBottom,
        containerHeight,
        fallbackHeight: INVENTORY_LIST_DEFAULT_HEIGHT
      });

      setListHeight(currentHeight => currentHeight === nextHeight ? currentHeight : nextHeight);
    };

    const scheduleUpdate = () => {
      if (animationFrameId !== null) cancelAnimationFrame(animationFrameId);
      animationFrameId = requestAnimationFrame(() => {
        animationFrameId = null;
        updateListHeight();
      });
    };

    updateListHeight();
    scheduleUpdate();

    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(scheduleUpdate)
      : null;
    const observedElements: Array<Element | null | undefined> = [
      listHostRef.current,
      containerRef.current,
      mainElement
    ];
    observedElements.forEach(element => {
      if (element) resizeObserver?.observe(element);
    });

    window.addEventListener('resize', scheduleUpdate);
    window.visualViewport?.addEventListener('resize', scheduleUpdate);

    return () => {
      if (animationFrameId !== null) cancelAnimationFrame(animationFrameId);
      resizeObserver?.disconnect();
      window.removeEventListener('resize', scheduleUpdate);
      window.visualViewport?.removeEventListener('resize', scheduleUpdate);
    };
  }, [!selectedLedgerProduct && !isLoading && filteredProducts.length > 0, flowTotalsError]);

  if (selectedLedgerProduct) {
    return (
      <div className="h-full min-h-0 w-full overflow-y-auto custom-scrollbar overscroll-contain">
        <ProductLedgerPage product={selectedLedgerProduct} onBack={() => setSelectedLedgerProduct(null)} can={can} addToast={(message, type) => addToast(message, type as any)} onDataChanged={() => { void refreshGlobal(); }} />
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0 overflow-hidden bg-[#F8FAFA] font-cairo w-full relative" dir="rtl">
      <header className="p-3 sm:p-8 pb-3 sm:pb-5 shrink-0 bg-white border-b border-slate-100 z-20">
        <div className="flex items-center w-full mb-3 sm:mb-5 relative">
          <ModuleBackButton onClick={() => onNavigate?.('dashboard')} />
          <div className="w-[8%] sm:w-[15%] shrink-0" />
          <div className="flex-1 flex items-center justify-center gap-2 sm:gap-4 min-w-0">
            <div className="w-11 h-11 sm:w-14 sm:h-14 shrink-0 bg-[#1E4D4D] text-white rounded-2xl sm:rounded-[24px] flex items-center justify-center shadow-2xl shadow-emerald-900/30">
              <Layers size={24} />
            </div>
            <div className="flex min-w-0 flex-col items-start pb-2">
              <h2 className="text-base sm:text-2xl font-black text-[#1E4D4D] tracking-tight leading-tight whitespace-nowrap">المستودع الرقمي</h2>
              <p className="text-[9px] sm:text-[11px] text-slate-300 font-bold uppercase tracking-widest mt-1.5 sm:mt-2 truncate">Digital Inventory System</p>
            </div>
          </div>
          <div className="w-[8%] sm:w-[15%] shrink-0" />
          <div className="w-11 sm:w-14 shrink-0" />
        </div>

        <div className="flex items-center gap-2 sm:gap-3 flex-wrap lg:flex-nowrap">
          <div className="basis-full lg:basis-[45%] flex items-center gap-2 min-w-0">
          <div className="relative group flex-1 min-w-0">
            <Search className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" size={18} />
            <input 
              className="compact-filter-control w-full h-11 sm:h-12 bg-slate-50 border-2 border-slate-50 rounded-2xl sm:rounded-[32px] pr-11 pl-12 text-[11px] sm:text-xs font-bold placeholder:text-[10.5px] placeholder:font-bold focus:bg-white focus:border-[#1E4D4D] outline-none shadow-sm transition-all" 
              placeholder="بحث عن صنف..." 
              value={search} 
              onChange={e => setSearch(e.target.value)} 
            />
            <button
              type="button"
              onClick={() => setIsBarcodeScannerOpen(true)}
              title="مسح الباركود بالكاميرا"
              aria-label="مسح الباركود بالكاميرا"
              className="absolute left-3 top-1/2 -translate-y-1/2 w-8 h-8 rounded-lg bg-white border border-slate-100 text-[#1E4D4D] flex items-center justify-center hover:bg-emerald-50 active:scale-95 transition-all"
            >
              <ScanBarcode size={18} />
            </button>
          </div>
          <div className="relative w-[44%] min-w-[136px] max-w-[13.5rem] shrink-0">
            <select
              aria-label="تصفية حسب التصنيف"
              value={selectedCategoryId}
              onChange={e => setSelectedCategoryId(e.target.value)}
              className="compact-filter-control h-11 sm:h-12 w-full appearance-none rounded-xl border border-emerald-200 bg-emerald-50 pr-2 pl-5 text-[9.5px] sm:text-xs leading-tight font-bold text-[#1E4D4D] outline-none focus:border-[#1E4D4D]"
            >
              <option value="ALL">جميع التصنيفات</option>
              {categoryOptions.map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
            <ChevronDown size={13} className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-[#1E4D4D]" />
          </div>
          </div>
          <div className="grid grid-cols-3 gap-2 sm:gap-3 flex-1 w-full lg:w-auto min-w-0">
            {can('inventory.product.create') && (
            <button onClick={() => { 
              const session = TokenProvider.getCurrentSession();
              const tenantId = session.tenantId || session.user?.tenantId || session.user?.tenant_id;
              const branchId = session.branchId || session.user?.branchId || session.user?.branch_id;
              if (!session.isAuthenticated || !tenantId || !branchId) {
                addToast('تعذر التحقق من المؤسسة والفرع النشط؛ لم يتم إنشاء الصنف.', 'error');
                return;
              }
              const newId = db.generateId('PROD');
              setEditingProduct({ id: newId, tenantId, branchId, name: '', Name: '', DefaultUnit: 'حبة', LastPurchasePrice: 0, TaxDefault: 15, price: 0, CostPrice: 0, stock: 0, StockQuantity: 0, ExpiryDate: '', MinLevel: 5, categoryName: 'أدوية' } as any); 
              setActiveTab('details'); 
            }} className="min-w-0 h-11 sm:h-12 bg-[#1E4D4D] text-white rounded-2xl sm:rounded-[32px] flex items-center justify-center gap-1 sm:gap-2 text-[10px] sm:text-[11px] font-black shadow-xl shadow-emerald-900/20 hover:scale-[1.02] active:scale-95 transition-all px-2 sm:px-4">
              <Plus size={19} /><span className="truncate">إضافة</span>
            </button>
            )}
            <button onClick={() => onNavigate?.('inventory-audit')} className="min-w-0 h-11 sm:h-12 bg-white border-2 border-slate-50 text-[#1E4D4D] rounded-2xl sm:rounded-[32px] flex items-center justify-center gap-1 sm:gap-2 text-[10px] sm:text-[11px] font-black shadow-sm hover:bg-slate-50 active:scale-95 transition-all px-2 sm:px-4">
              <ClipboardCheck size={19} /><span className="truncate">جرد</span>
            </button>
            <button onClick={handleAutoReorderClick} className={`min-w-0 h-11 sm:h-12 border-2 rounded-2xl sm:rounded-[32px] flex items-center justify-center gap-1 sm:gap-2 text-[10px] sm:text-[11px] font-black shadow-sm active:scale-95 transition-all px-2 sm:px-4 relative group ${lowStockProducts.length > 0 ? 'bg-emerald-50 text-[#1E4D4D] border-emerald-200 hover:bg-[#1E4D4D] hover:text-white' : 'bg-white border-slate-50 text-slate-500 hover:bg-slate-50'}`} title="إنشاء مسودة طلب شراء تلقائي بناءً على الحد الأدنى للرصيد">
              <ShoppingCart size={18} className={lowStockProducts.length > 0 ? 'text-emerald-700 group-hover:text-white transition-colors shrink-0' : 'text-slate-400 shrink-0'} />
              <span className="truncate">طلب</span>
              {lowStockProducts.length > 0 && <span className="bg-red-500 text-white text-[9px] sm:text-[10px] font-black px-1.5 sm:px-2 py-0.5 rounded-full shadow-md animate-pulse shrink-0">{lowStockProducts.length}</span>}
            </button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-4 gap-1.5 sm:gap-2.5">
          {([
            { id: 'all', label: 'الكل', count: inventoryKpis.total, active: 'bg-slate-100 border-slate-300 text-slate-800', inactive: 'bg-white border-slate-100 text-slate-500' },
            { id: 'low', label: 'منخفض', count: inventoryKpis.low, active: 'bg-orange-100 border-orange-300 text-orange-800', inactive: 'bg-orange-50/50 border-orange-100 text-orange-700' },
            { id: 'out', label: 'نافد', count: inventoryKpis.out, active: 'bg-red-100 border-red-300 text-red-800', inactive: 'bg-red-50/50 border-red-100 text-red-700' },
            { id: 'expiring', label: 'قريب الانتهاء', count: inventoryKpis.expiring, active: 'bg-amber-100 border-amber-300 text-amber-800', inactive: 'bg-amber-50/50 border-amber-100 text-amber-700' }
          ] as const).map(filter => (
            <button
              key={filter.id}
              type="button"
              onClick={() => setStatusFilter(filter.id)}
              aria-pressed={statusFilter === filter.id}
              className={`min-w-0 rounded-xl border px-1 py-2 sm:px-2.5 sm:py-2.5 flex flex-col items-center justify-center gap-0.5 transition-all ${statusFilter === filter.id ? filter.active + ' shadow-sm ring-1 ring-current/10' : filter.inactive}`}
            >
              <span className="w-full truncate text-[9px] sm:text-[11px] font-black text-center leading-tight">{filter.label}</span>
              <span className="text-sm sm:text-base font-black tabular-nums leading-tight">{filter.count}</span>
            </button>
          ))}
        </div>
      </header>

      {isBarcodeScannerOpen && (
        <div className="fixed inset-0 z-[100] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="ماسح الباركود">
          <div className="w-full max-w-lg bg-white rounded-3xl overflow-hidden shadow-2xl" dir="rtl">
            <div className="flex items-center justify-between gap-3 p-4 border-b border-slate-100">
              <div>
                <h3 className="text-base font-black text-[#1E4D4D]">مسح الباركود</h3>
                <p className="text-xs text-slate-400 mt-1">وجّه الكاميرا نحو باركود الصنف</p>
              </div>
              <button type="button" onClick={() => setIsBarcodeScannerOpen(false)} className="w-10 h-10 rounded-xl bg-slate-100 text-slate-600 flex items-center justify-center" aria-label="إغلاق ماسح الباركود">
                <XCircle size={20} />
              </button>
            </div>
            <div className="p-4">
              {barcodeScannerError ? (
                <div className="min-h-48 flex flex-col items-center justify-center text-center gap-3">
                  <AlertCircle size={30} className="text-amber-500" />
                  <p className="text-sm font-bold text-slate-600">{barcodeScannerError}</p>
                  <button type="button" onClick={() => { setBarcodeScannerError(''); setIsBarcodeScannerOpen(false); window.setTimeout(() => setIsBarcodeScannerOpen(true), 0); }} className="px-5 py-2.5 rounded-xl bg-[#1E4D4D] text-white text-xs font-black">إعادة المحاولة</button>
                </div>
              ) : (
                <div className="relative overflow-hidden rounded-2xl bg-black aspect-[4/3]">
                  <video ref={videoRef} className="w-full h-full object-cover" autoPlay muted playsInline />
                  <div className="absolute inset-x-8 top-1/2 -translate-y-1/2 h-24 border-2 border-emerald-400 rounded-lg shadow-[0_0_0_999px_rgba(0,0,0,0.25)] pointer-events-none" />
                  <p className="absolute bottom-3 inset-x-3 text-center text-xs font-bold text-white drop-shadow">ثبّت الباركود داخل الإطار</p>
                </div>
              )}
              <p className="text-[11px] text-slate-400 text-center mt-3">سيتم إدخال الرقم المقروء في البحث وعرض الصنف المطابق.</p>
            </div>
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 flex flex-col bg-[#F8FAFA] pt-4 sm:pt-6" ref={containerRef}>
        {flowTotalsError && <p role="alert" className="mx-3 mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[10px] font-bold text-amber-800">تعذر تحميل إجماليات الوارد والمنصرف؛ أُخفيت القيم بدلاً من عرض أصفار غير مؤكدة.</p>}
        <PullToRefresh onRefresh={async () => { await refreshGlobal(); }} className="h-full w-full">
          {isLoading ? (
            <div className="flex flex-col items-center justify-center h-full text-slate-400 font-black gap-4">
              <div className="w-10 h-10 border-4 border-slate-200 border-t-[#1E4D4D] rounded-full animate-spin"></div>
              <span>جاري التحميل...</span>
            </div>
          ) : filteredProducts.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full min-h-[240px] px-6 text-center gap-4">
              <div className="w-16 h-16 rounded-2xl bg-slate-100 text-slate-400 flex items-center justify-center">
                <PackageSearch size={30} />
              </div>
              <p className="text-sm sm:text-base font-bold text-slate-500">
                لا توجد أصناف مطابقة لبحثك أو الفلتر المحدد.
              </p>
            </div>
          ) : (
            <div className="h-full min-h-0 flex flex-col">
              {filteredProducts.length > 0 && (
                <div className="mx-3 sm:mx-8 h-9 shrink-0 grid grid-cols-[minmax(0,1.7fr)_repeat(3,minmax(2.6rem,0.7fr))] items-center gap-1.5 px-2 sm:px-4 bg-[#1E4D4D] text-[9px] sm:text-[10px] font-black text-white">
                  <span>اسم الصنف</span><span className="text-center">وارد</span><span className="text-center">منصرف</span><span className="text-center">الرصيد</span>
                </div>
              )}
              <div ref={listHostRef} className="flex-1 min-h-0 w-full">
              <List direction="rtl" height={listHeight} itemCount={filteredProducts.length} itemSize={INVENTORY_LIST_ROW_HEIGHT} overscanCount={6} width="100%" className="custom-scrollbar" itemKey={(index) => { const p = filteredProducts[index]; return p ? p.id : index.toString(); }}>
                {({ index, style }) => {
                  const prod = filteredProducts[index];
                  if (!prod) return null;
                  return <div style={style} className="h-full px-3 sm:px-8" key={prod.id}><ProductItem product={prod} onClick={() => handleProductClick(prod)} totals={digitalWarehouseTotals.get(prod.id)} totalsUnavailable={flowTotalsLoading || Boolean(flowTotalsError)} stockQuantity={getProductStock(prod)} /></div>;
                }}
              </List>
              </div>
            </div>
          )}
        </PullToRefresh>
      </div>

      <AnimatePresence>
        {editingProduct && (
          <Modal
            isOpen={!!editingProduct}
            onClose={() => setEditingProduct(null)}
            title={(editingProduct.name?.trim() || editingProduct.Name?.trim()) ? "بطاقة الصنف" : "إضافة صنف جديد"}
            noPadding
          >
            <div className="flex h-[calc(82vh-4rem)] max-h-[calc(82vh-4rem)] min-h-0 flex-col font-sans" dir="rtl">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-100 bg-white px-3 py-2">
                <p className="min-w-0 flex-1 truncate text-xs font-black text-[#1E4D4D]">
                  {editingProduct.name?.trim() || editingProduct.Name?.trim() || 'صنف جديد'}
                </p>
                <span className="shrink-0 rounded-full bg-emerald-50 px-2.5 py-1 text-[10px] font-black text-emerald-700">
                  الرصيد: {editingProduct.stock ?? editingProduct.StockQuantity ?? 0}
                </span>
              </div>
              <div className="grid shrink-0 grid-cols-5 gap-1 bg-slate-50 p-1.5">
                <button onClick={() => setActiveTab('details')} className={`min-w-0 py-1.5 px-1 rounded-xl text-[9px] sm:text-[11px] font-black flex flex-col items-center justify-center gap-1 transition-all leading-tight ${activeTab === 'details' ? 'bg-white text-[#1E4D4D] shadow-sm' : 'text-slate-400'}`}><Settings2 size={15} /><span>التفاصيل</span></button>
                <button onClick={() => setActiveTab('history')} className={`min-w-0 py-1.5 px-1 rounded-xl text-[9px] sm:text-[11px] font-black flex flex-col items-center justify-center gap-1 transition-all leading-tight ${activeTab === 'history' ? 'bg-white text-[#1E4D4D] shadow-sm' : 'text-slate-400'}`}><History size={15} /><span>السجل</span></button>
                <button onClick={() => setActiveTab('warehouses')} className={`min-w-0 py-1.5 px-1 rounded-xl text-[9px] sm:text-[11px] font-black flex flex-col items-center justify-center gap-1 transition-all leading-tight ${activeTab === 'warehouses' ? 'bg-white text-[#1E4D4D] shadow-sm' : 'text-slate-400'}`}><WarehouseIcon size={15} /><span>المستودعات</span></button>
                <button onClick={() => setActiveTab('suppliers')} className={`min-w-0 py-1.5 px-1 rounded-xl text-[9px] sm:text-[11px] font-black flex flex-col items-center justify-center gap-1 transition-all leading-tight ${activeTab === 'suppliers' ? 'bg-white text-[#1E4D4D] shadow-sm' : 'text-slate-400'}`}><Users size={15} /><span>الموردين</span></button>
                <button onClick={() => setActiveTab('adjust')} className={`min-w-0 py-1.5 px-1 rounded-xl text-[9px] sm:text-[11px] font-black flex flex-col items-center justify-center gap-1 transition-all leading-tight ${activeTab === 'adjust' ? 'bg-white text-[#1E4D4D] shadow-sm' : 'text-slate-400'}`}><ArrowRightLeft size={15} /><span>تسوية</span></button>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto p-2.5 sm:p-3 space-y-2 custom-scrollbar overscroll-contain">
                {activeTab === 'details' && (
                  <div className="space-y-3">
                    <div className="space-y-1">
                      
                      <input className="w-full h-10 sm:h-11 bg-slate-50 border border-slate-100 rounded-xl px-3 text-xs font-bold text-[#1E4D4D] outline-none focus:bg-white focus:border-emerald-500 transition-all text-right" placeholder="اسم الصنف" value={editingProduct.name || editingProduct.Name} onChange={e => setEditingProduct({...editingProduct, name: e.target.value, Name: e.target.value})} />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                       <div className="space-y-1">
                        <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest mr-2">سعر البيع للجمهور</label>
                        <input type="number" className="w-full h-10 sm:h-11 bg-slate-50 border border-slate-100 rounded-xl px-3 text-xs font-bold text-[#1E4D4D] outline-none focus:bg-white focus:border-emerald-500 transition-all text-center" value={editingProduct.price || editingProduct.UnitPrice} onChange={e => setEditingProduct({...editingProduct, price: parseFloat(e.target.value) || 0, UnitPrice: parseFloat(e.target.value) || 0})} />
                       </div>
                       <div className="space-y-1">
                        <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest mr-2">الرصيد المتاح</label>
                        <div className="w-full h-10 sm:h-11 bg-slate-100 border border-slate-200 rounded-xl flex items-center px-3 text-[11px] font-black text-slate-500">{editingProduct.stock ?? editingProduct.StockQuantity ?? 0}</div>
                       </div>
                    </div>
                    <div className="grid grid-cols-3 items-end gap-2">
                       <div className="col-span-1 min-w-0 space-y-1">
                        <label className="block truncate whitespace-nowrap text-[10px] font-black text-slate-400 uppercase tracking-widest mr-2">الحد الأدنى</label>
                        <input type="number" className="w-full h-10 sm:h-11 bg-slate-50 border border-slate-100 rounded-xl px-3 text-xs font-bold text-[#1E4D4D] outline-none focus:bg-white focus:border-emerald-500 transition-all text-center" value={editingProduct.MinLevel} onChange={e => setEditingProduct({...editingProduct, MinLevel: parseFloat(e.target.value) || 0})} />
                       </div>
                       <div className="col-span-2 space-y-1">
                        <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest mr-2">المورد الرئيسي</label>
                        <select className="w-full h-10 sm:h-11 bg-slate-50 border border-slate-100 rounded-xl px-3 text-xs font-bold text-[#1E4D4D] outline-none focus:bg-white focus:border-emerald-500 transition-all appearance-none" value={editingProduct.supplierId || ''} onChange={e => { const s = suppliers.find(sup => sup.Supplier_ID === e.target.value); setEditingProduct({...editingProduct, supplierId: e.target.value, supplierName: s?.Supplier_Name || ''}); }}>
                          <option value="">اختر مورداً...</option>
                          {suppliers.map(s => (<option key={s.Supplier_ID} value={s.Supplier_ID}>{s.Supplier_Name}</option>))}
                        </select>
                       </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2.5">
                       <div className="space-y-1">
                        <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest mr-2">تاريخ الصلاحية</label>
                        <input type="date" dir="rtl" className="w-full h-10 sm:h-11 bg-slate-50 border border-slate-100 rounded-xl px-3 text-xs font-bold text-[#1E4D4D] outline-none focus:bg-white focus:border-emerald-500 transition-all text-center" value={editingProduct.ExpiryDate} onChange={e => setEditingProduct({...editingProduct, ExpiryDate: e.target.value})} />
                       </div>
                       <div className="space-y-1">
                        <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest mr-2">التصنيف</label>
                        <select
                          aria-label="تصنيف الصنف"
                          className="w-full h-10 sm:h-11 bg-slate-50 border border-slate-100 rounded-xl px-3 text-xs font-bold text-[#1E4D4D] outline-none focus:bg-white focus:border-emerald-500 transition-all appearance-none"
                          value={resolveProductSelectedCategoryValue(editingProduct, categoryOptions)}
                          onChange={e => {
                            const selection = resolveProductCategorySelection(e.target.value, categoryOptions);
                            setEditingProduct({ ...editingProduct, categoryId: selection.categoryId, categoryName: selection.categoryName });
                          }}
                        >
                          <option value="">اختر تصنيفاً...</option>
                          {categoryOptions.map(option => (<option key={option.value} value={option.value}>{option.label}</option>))}
                        </select>
                       </div>
                    </div>
                    <div className="space-y-2 border-t border-slate-100 pt-2.5">
                       <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest">إحصائيات الأسعار</h4>
                       <div className="grid grid-cols-2 gap-2">
                         <div className="min-w-0 rounded-xl border border-slate-100 bg-slate-50 p-2">
                           <p className="mb-1 truncate text-[10px] font-black text-slate-400">تغيرات الأسعار الأخيرة</p>
                           {priceHistory.length === 0 ? <p className="text-[10px] font-bold text-slate-400">لا يوجد سجل</p> : <div className="space-y-2">{priceHistory.map(ph => (<div key={ph.id} className="flex min-w-0 items-center justify-between gap-1"><span className="truncate text-[10px] font-bold text-slate-400">{formatDateEN(ph.Invoice_Date)}</span><span className="shrink-0 text-xs font-black text-[#1E4D4D]">{ph.Price} {currency}</span></div>))}</div>}
                         </div>
                         <div className="min-w-0 rounded-xl border border-slate-100 bg-slate-50 p-2">
                           <p className="mb-1 truncate text-[10px] font-black text-slate-400">آخر عمليات الشراء</p>
                           {purchaseHistory.length === 0 ? <p className="text-[10px] font-bold text-slate-400">لا يوجد سجل</p> : <div className="space-y-2">{purchaseHistory.map(ph => (<div key={ph.id} className="flex min-w-0 items-center justify-between gap-1"><span className="truncate text-[10px] font-bold text-slate-400">{formatDateEN((ph.date || '').split('T')[0] || ph.date)}</span><span className="shrink-0 text-xs font-black text-blue-600">{ph.items?.find((it: any) => it.product_id === editingProduct.id)?.price || 0} {currency}</span></div>))}</div>}
                         </div>
                       </div>
                    </div>
                  </div>
                )}

                {activeTab === 'history' && (
                  <div className="space-y-4">
                    <h4 className="text-[11px] font-black text-slate-400 uppercase tracking-[3px]">سجل حركات المخزون</h4>
                    {movements.length === 0 ? (
                      <div className="flex min-h-[110px] items-center justify-center rounded-xl border border-dashed border-slate-200 px-4 py-6 text-center text-xs font-bold text-slate-400">لا توجد حركات مسجلة لهذا الصنف</div>
                    ) : (
                      <>
                    <div className="md:hidden space-y-3">
                      {movements.map(mv => (
                        <div key={mv.TransactionID} className="bg-white border border-slate-100 rounded-2xl p-4 shadow-sm space-y-3">
                          <div className="flex items-center justify-between gap-3">
                            <Badge variant={mv.TransactionType === 'SALE' ? 'warning' : mv.TransactionType === 'PURCHASE' ? 'success' : 'info'} className="!rounded-full px-3 py-1 text-[10px] font-black">{formatInventoryMovementTypeLabel(mv.TransactionType)}</Badge>
                            <span className="text-xs font-bold text-slate-500">{formatDateEN(mv.TransactionDate)}</span>
                          </div>
                          <div className="flex items-center justify-between border-t border-slate-50 pt-3">
                            <span className="text-xs font-bold text-slate-400">الكمية</span>
                            <span className={`text-lg font-black ${mv.QuantityChange > 0 ? 'text-emerald-600' : 'text-red-500'}`}>{mv.QuantityChange > 0 ? '+' : ''}{mv.QuantityChange}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="hidden md:block bg-white border border-slate-100 rounded-[32px] overflow-x-auto custom-scrollbar shadow-sm">
                      <table className="w-full text-right min-w-[450px]"><thead className="bg-slate-50 text-[11px] font-black text-slate-400 uppercase tracking-widest"><tr><th className="px-8 py-5">التاريخ</th><th className="px-8 py-5">النوع</th><th className="px-8 py-5 text-center">الكمية</th><th className="px-8 py-5">المستند</th></tr></thead>
                        <tbody className="divide-y divide-slate-50">
                          {movements.map(mv => (<tr key={mv.TransactionID} className="hover:bg-slate-50 transition-colors"><td className="px-8 py-5 text-xs font-bold text-slate-500">{formatDateEN(mv.TransactionDate)}</td><td className="px-8 py-5"><Badge variant={mv.TransactionType === 'SALE' ? 'warning' : mv.TransactionType === 'PURCHASE' ? 'success' : 'info'} className="!rounded-full px-3 py-0.5 text-[9px] font-black">{formatInventoryMovementTypeLabel(mv.TransactionType)}</Badge></td><td className={`px-8 py-5 text-center text-sm font-black ${mv.QuantityChange > 0 ? 'text-emerald-600' : 'text-red-500'}`}>{mv.QuantityChange > 0 ? '+' : ''}{mv.QuantityChange}</td><td className="px-8 py-5 text-[11px] font-bold text-slate-400">{mv.SourceDocumentID}</td></tr>))}
                        </tbody></table>
                    </div>
                      </>
                    )}
                  </div>
                )}

                {activeTab === 'warehouses' && (
                  <div className="space-y-6">
                    <h4 className="text-[11px] font-black text-slate-400 uppercase tracking-[3px]">توزيع المخزون</h4>
                    <div className="grid grid-cols-1 gap-4">
                      {warehouseStocks.map(ws => (<div key={ws.id} className="bg-white p-8 rounded-[32px] border border-slate-100 flex justify-between items-center shadow-sm"><div className="flex items-center gap-6"><div className="w-14 h-14 bg-emerald-50 text-emerald-600 rounded-2xl flex items-center justify-center shadow-inner"><WarehouseIcon size={24} /></div><div><p className="text-sm font-black text-[#1E4D4D]">{ws.warehouseId === 'WH-MAIN' ? 'المستودع الرئيسي' : ws.warehouseId}</p><p className="text-[11px] font-bold text-slate-400 uppercase tracking-widest mt-1">آخر تحديث: {formatDateEN(ws.lastUpdated)}</p></div></div><div className="text-left"><p className="text-3xl font-black text-[#1E4D4D]">{ws.quantity}</p><p className="text-[11px] text-slate-300 uppercase font-bold tracking-widest mt-1">Available Units</p></div></div>))}
                      {warehouseStocks.length === 0 && <div className="flex min-h-[110px] items-center justify-center rounded-xl border border-dashed border-slate-200 px-4 py-6 text-center text-xs font-bold text-slate-400">لا توجد بيانات مستودعات متاحة</div>}
                    </div>
                  </div>
                )}

                {activeTab === 'suppliers' && (
                  <div className="space-y-4">
                    <h4 className="text-sm font-black text-[#1E4D4D]">الموردون المرتبطون بهذا الصنف</h4>
                    {editingProduct.supplierId && suppliers.some(s => (s.Supplier_ID || s.id) === editingProduct.supplierId) ? (
                      suppliers.filter(s => (s.Supplier_ID || s.id) === editingProduct.supplierId).map(s => (
                        <div key={s.Supplier_ID || s.id} className="flex items-center gap-3 bg-white border border-slate-100 rounded-2xl p-4 shadow-sm">
                          <div className="w-10 h-10 rounded-xl bg-emerald-50 text-[#1E4D4D] flex items-center justify-center shrink-0"><Users size={18} /></div>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-black text-[#1E4D4D] truncate">{s.Supplier_Name || s.name || 'مورد'}</p>
                            {(s.Phone || s.phone) && <p className="text-xs text-slate-400 mt-1" dir="ltr">{s.Phone || s.phone}</p>}
                          </div>
                        </div>
                      ))
                    ) : (
                      <div className="flex min-h-[110px] items-center justify-center rounded-xl border border-dashed border-slate-200 px-4 py-6 text-center text-xs font-bold text-slate-400">لا يوجد مورد مرتبط بهذا الصنف</div>
                    )}
                  </div>
                )}

                {activeTab === 'adjust' && (
                  <div className="space-y-3">
                    <div className="bg-amber-50 border border-amber-100 p-2.5 rounded-2xl flex items-start gap-3"><AlertCircle className="text-amber-500 shrink-0" size={20} /><div className="space-y-1"><p className="text-xs font-black text-amber-900">تحذير أمني</p><p className="text-[11px] font-bold text-amber-700 leading-relaxed">عمليات التسوية المخزنية تؤثر مباشرة على الأرصدة والقيود المحاسبية. يرجى التأكد من الكميات والأسباب قبل التأكيد.</p></div></div>
                    <div className="grid grid-cols-1 gap-4">
                      <div className="space-y-3"><label className="text-[11px] font-black text-slate-400 uppercase tracking-widest block mr-2">نوع التسوية</label><div className="flex bg-slate-100 p-1.5 rounded-2xl gap-2"><button onClick={() => setAdjustment({...adjustment, qty: Math.abs(adjustment.qty)})} className={`flex-1 py-3 rounded-xl text-xs font-black transition-all flex items-center justify-center gap-2 ${adjustment.qty >= 0 ? 'bg-white text-emerald-600 shadow-sm' : 'text-slate-400'}`}><PlusCircle size={16} /> إضافة</button><button onClick={() => setAdjustment({...adjustment, qty: -Math.abs(adjustment.qty)})} className={`flex-1 py-3 rounded-xl text-xs font-black transition-all flex items-center justify-center gap-2 ${adjustment.qty < 0 ? 'bg-white text-red-500 shadow-sm' : 'text-slate-400'}`}><MinusCircle size={16} /> خصم</button></div></div>
                      <div className="space-y-2"><label className="text-[11px] font-black text-slate-400 uppercase tracking-widest block mr-2">الكمية</label><input type="number" className="w-full h-11 min-h-[44px] bg-slate-50 border border-slate-100 rounded-2xl px-4 text-base font-black text-[#1E4D4D] outline-none focus:bg-white focus:border-emerald-500 transition-all" placeholder="0" value={Math.abs(adjustment.qty)} onChange={e => setAdjustment({...adjustment, qty: (parseFloat(e.target.value) || 0) * (adjustment.qty < 0 ? -1 : 1)})} /></div>
                    </div>
                    <div className="space-y-2"><label className="text-[11px] font-black text-slate-400 uppercase tracking-widest block mr-2">سبب التسوية</label><input className="w-full h-11 min-h-[44px] bg-slate-50 border border-slate-100 rounded-2xl px-4 text-sm font-black text-[#1E4D4D] outline-none focus:bg-white focus:border-emerald-500 transition-all" placeholder="مثال: تلف، خطأ جرد، هدايا..." value={adjustment.reason} onChange={e => setAdjustment({...adjustment, reason: e.target.value})} /></div>
                    {can('inventory.adjust') && (
                    <button onClick={handleAdjustment} className="w-full h-11 min-h-[44px] rounded-2xl bg-[#1E4D4D] text-white font-black text-sm shadow-lg shadow-emerald-900/20 active:scale-95 transition-all">تأكيد التسوية المخزنية</button>
                    )}
                  </div>
                )}
              </div>

              {activeTab === 'details' && (can('inventory.product.update') || can('inventory.product.create')) && <div className="sticky bottom-0 p-2.5 sm:p-3 border-t border-slate-100 shrink-0 flex bg-white"><button onClick={async () => { await ProductRepository.save(editingProduct); refreshGlobal(); setEditingProduct(null); addToast("تم تحديث البيانات بنجاح ✅", "success"); }} className="w-full sm:w-auto mr-auto p-2.5 sm:p-3 px-5 h-11 bg-[#1E4D4D] text-white rounded-xl font-black text-xs sm:text-sm shadow-lg shadow-emerald-900/20 active:scale-95 transition-all flex items-center justify-center gap-2"><Save size={16} /><span>تأكيد وحفظ بيانات الصنف</span></button></div>}
            </div>
          </Modal>
        )}
      </AnimatePresence>

      <AutoReorderModal isOpen={isAutoReorderOpen} onClose={() => setIsAutoReorderOpen(false)} lowStockProducts={lowStockProducts} suppliers={suppliers} onSuccess={() => { refreshGlobal(); }} onNavigateToPurchases={() => onNavigate?.('purchases')} />


    </div>
  );
};

export default InventoryModule;
