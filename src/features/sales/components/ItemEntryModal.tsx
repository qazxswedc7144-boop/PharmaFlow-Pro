import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Modal, Button } from '@/components/shared/SharedUI';
import { db, getCurrentUserSession } from '@/core/db';
import { WorkflowOrchestrator } from '@/core/workflow';
import { productApplicationWorkflow } from '@features/catalog/workflows/ProductApplicationWorkflow';
import { Package, Lock, TrendingUp, Box } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useAppStore } from '@/hooks/useAppStore';
import { normalizeToISODate, getExpiryStatus, formatDateDisplay } from '@/utils/expiryUtils';
import { useToast } from '@/hooks/useToast';
import { getItemEntryModalSessionKey, shouldInitializeItemEntryModal } from './itemEntryModalLifecycle';
import { getProjectedAutocompleteStock } from '@features/inventory/utils/projectedAutocompleteStock';
import { resolveLiveStockForProducts } from '@features/inventory/utils/resolveLiveStockForProducts';
import { resolveLastPurchasePriceForBranch } from '@features/purchases/utils/lastPurchasePrice';
import { normalizeSpecificCustomerId, resolveLastSalePriceForBranch } from '../utils/lastSalePrice';
import { createNewPurchaseProductRecord } from '@features/inventory/utils/newPurchaseProduct';
import { generateEntityUuid } from '@/utils/uuid';
import { formatProductRegistrationError } from './productRegistrationError';
import { findTenantProductByNormalizedName, deduplicateTenantAutocompleteProducts } from '@features/inventory/utils/productNameDedup';
import { shouldRunAutocompleteSearch } from '@/utils/autocomplete';
import { assessBelowCostSale, getFifoUnitCostForQuantity, selectValuationLayersForBranch } from '../utils/belowCostSalePolicy';
import { DEFAULT_PHARMACY_CATEGORIES } from '@/shared/utils/productCategories';

interface ProductItem {
  id: string;
  Name: string;
  categoryName?: string;
  Category?: string;
  category?: string;
  ExpiryDate?: string;
  Expiry_Date?: string;
  expiryDate?: string;
  UnitPrice?: number;
  StockQuantity?: number;
  stock?: number;
}

export type SaleStockGuardResult =
  | { allowed: true; maxAvailable: number; projectedAfterAdd: number }
  | { allowed: false; reason: 'stock-not-loaded' | 'invalid-quantity' | 'insufficient-stock'; maxAvailable: number | null; projectedAfterAdd: number | null };

export function evaluateSaleStockAvailability(input: {
  productId: string | null | undefined;
  loadedStockProductId: string | null | undefined;
  liveStock: number | null | undefined;
  requestedQty: unknown;
  invoiceItems?: Array<{ id?: string; productId?: string; product_id?: string; qty?: number | string; quantity?: number | string }>;
  excludeItemId?: string | null;
}): SaleStockGuardResult {
  const { productId, loadedStockProductId, liveStock, requestedQty, invoiceItems = [], excludeItemId } = input;
  if (!productId || loadedStockProductId !== productId || typeof liveStock !== 'number' || !Number.isFinite(liveStock)) {
    return { allowed: false, reason: 'stock-not-loaded', maxAvailable: null, projectedAfterAdd: null };
  }

  const quantity = Number(requestedQty);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { allowed: false, reason: 'invalid-quantity', maxAvailable: null, projectedAfterAdd: null };
  }

  const product = { id: productId };
  const maxAvailable = getProjectedAutocompleteStock(product, 'sale', invoiceItems, liveStock, {
    excludeItemId
  });
  const projectedAfterAdd = getProjectedAutocompleteStock(product, 'sale', invoiceItems, liveStock, {
    draftQty: quantity,
    excludeItemId
  });

  if (!Number.isFinite(maxAvailable) || !Number.isFinite(projectedAfterAdd) || maxAvailable <= 0 || projectedAfterAdd < 0) {
    return { allowed: false, reason: 'insufficient-stock', maxAvailable, projectedAfterAdd };
  }

  return { allowed: true, maxAvailable, projectedAfterAdd };
}

interface FinalItemPayload {
  id: string;
  productId: string | null;
  name: string;
  qty: number;
  price: number;
  expiryDate: string;
  note: string;
  category: string;
  sum: number;
}

interface ItemEntryModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAdd: (item: FinalItemPayload) => void;
  mode: 'purchase' | 'sale';
  canOverrideSalePrice?: boolean;
  canCreatePurchase?: boolean;
  onNavigateToPurchases?: () => void;
  isReturnMode?: boolean;
  customerId?: string;
  invoiceItems?: Array<{ id?: string; productId?: string; product_id?: string; qty?: number | string; quantity?: number | string }>;
  initialData?: {
    id?: string;
    name?: string;
    qty?: string | number;
    price?: string | number;
    expiryDate?: string;
    note?: string;
    category?: string;
    productId?: string | null;
    product?: ProductItem | null;
  } | null;
}

export const ItemEntryModal: React.FC<ItemEntryModalProps> = ({
  isOpen, onClose, onAdd, mode, initialData, canOverrideSalePrice = false, canCreatePurchase = false, onNavigateToPurchases, isReturnMode = false, customerId, invoiceItems = []
}) => {
  const isEditSession = Boolean(initialData?.id);
  const [manualItemName, setManualItemName] = useState<string>('');
  const [tempQty, setTempQty] = useState<string | number>('');
  const [tempPrice, setTempPrice] = useState<string | number>('');
  const [tempExpiry, setTempExpiry] = useState<string>(new Date().toISOString().split('T')[0] || '');
  const [tempNote, setTempNote] = useState<string>('');
  const [categoryName, setCategoryName] = useState<string>('');
  const [showSearchDropdown, setShowSearchDropdown] = useState<boolean>(false);
  const [filteredProducts, setFilteredProducts] = useState<ProductItem[]>([]);
  const [liveStockByProduct, setLiveStockByProduct] = useState<Record<string, number>>({});
  const [isConfirmNewProductOpen, setIsConfirmNewProductOpen] = useState<boolean>(false);
  const [isUnregisteredSaleProductOpen, setIsUnregisteredSaleProductOpen] = useState<boolean>(false);
  const [isConfirmedNewProduct, setIsConfirmedNewProduct] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  
  // Phase 3.1A - Sales Intelligence State
  const [availableStock, setAvailableStock] = useState<number | null>(null);
  const [lastPurchasePrice, setLastPurchasePrice] = useState<number | null>(null);
  const [lastSalePrice, setLastSalePrice] = useState<number | null>(null);
  const [loadedStockProductId, setLoadedStockProductId] = useState<string | null>(null);
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null);
  const [catalogSalePrice, setCatalogSalePrice] = useState<number | null>(null);
  const [fifoCostLayers, setFifoCostLayers] = useState<any[]>([]);
  const [isLoadingFifoCost, setIsLoadingFifoCost] = useState(false);

  // تتبع الارتفاع المتبقي ديناميكياً للتعامل مع كيبورد الموبايل
  const [isKeyboardUp, setIsKeyboardUp] = useState<boolean>(false);

  const { currency } = useAppStore();
  const { success, error } = useToast();
  
  const itemNameInputRef = useRef<HTMLInputElement>(null);
  const qtyInputRef = useRef<HTMLInputElement>(null);
  const priceInputRef = useRef<HTMLInputElement>(null);
  const expiryInputRef = useRef<HTMLInputElement>(null);
  const noteInputRef = useRef<HTMLInputElement>(null);
  const categoryInputRef = useRef<HTMLSelectElement>(null);
  const requestIdRef = useRef<number>(0); // منع تسابق طلبات بيانات الصنف
  const lastSalePriceRequestIdRef = useRef<number>(0);
  const lastSalePriceProductIdRef = useRef<string | null>(null);
  const customerIdRef = useRef(customerId);
  customerIdRef.current = customerId;
  const searchRequestIdRef = useRef<number>(0);
  const selectedProductIdRef = useRef<string | null>(selectedProductId);
  selectedProductIdRef.current = selectedProductId;
  const manualPriceEditedRef = useRef<boolean>(false); // حماية السعر الذي أدخله المستخدم من التحميلات المتأخرة
  const allowExpiryRefreshRef = useRef<boolean>(true);
  const modalWasOpenRef = useRef(false);
  const initializedSessionKeyRef = useRef<string | null>(null);
  const hasUserEditedNameRef = useRef(false);
  const initialDataRef = useRef(initialData);
  const resetFormRef = useRef<() => void>(() => {});
  initialDataRef.current = initialData;

  // Mobile IMEs do not always expose Enter consistently through event.key alone.
  // Defer focus until React has committed dropdown/state updates.
  const focusNextField = (
    event: React.KeyboardEvent<HTMLInputElement>,
    getNextField: () => HTMLElement | null,
    onEnter?: () => void
  ) => {
    const nativeEvent = event.nativeEvent;
    const isEnter = event.key === 'Enter' || nativeEvent.keyCode === 13 || nativeEvent.which === 13;

    if (!isEnter || nativeEvent.isComposing || nativeEvent.keyCode === 229) return;

    event.preventDefault();
    event.stopPropagation();
    onEnter?.();

    requestAnimationFrame(() => {
      const nextField = getNextField();
      if (!nextField || !nextField.isConnected) return;
      nextField.focus({ preventScroll: true });
      nextField.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  };

  const createAndSaveNewProduct = useCallback(async (
    name: string,
    price: string | number,
    cat: string
  ): Promise<string> => {
    const trustedTenantId = getCurrentUserSession()?.tenantId;
    if (!trustedTenantId) throw new Error('لا يمكن التحقق من المؤسسة الحالية؛ تعذر حفظ الصنف.');
    const existingProduct = findTenantProductByNormalizedName(await db.products.toArray(), name, trustedTenantId);
    const existingProductId = String(existingProduct?.id || existingProduct?.ProductID || '').trim();
    if (existingProductId) return existingProductId;
    const newProdId = generateEntityUuid();
    const newProd = createNewPurchaseProductRecord({
      id: newProdId,
      name,
      price: Number(price) || 0,
      category: cat
    });

    let resolveLocalCommit!: (productId: string) => void;
    let rejectLocalCommit!: (reason: Error) => void;
    let localCommitSettled = false;
    const localCommitPromise = new Promise<string>((resolve, reject) => {
      resolveLocalCommit = (productId: string) => {
        if (localCommitSettled) return;
        if (!productId) {
          localCommitSettled = true;
          reject(new Error('PRODUCT_REGISTRATION_ID_MISSING: لم يُرجع الحفظ المحلي معرف الصنف.'));
          return;
        }
        localCommitSettled = true;
        resolve(productId);
      };
      rejectLocalCommit = (reason: Error) => {
        if (localCommitSettled) {
          console.warn('[ItemEntryModal] Product workflow reported an error after local commit:', reason);
          return;
        }
        localCommitSettled = true;
        reject(reason);
      };
    });

    // The workflow signals immediately after its Dexie transaction commits.
    // Durable sync queue/outbox writes are already part of that transaction;
    // remote synchronization continues in the background.
    const workflowPromise = WorkflowOrchestrator.execute(
      productApplicationWorkflow,
      { product: newProd as any, isNew: true },
      {
        onLocalCommit: (committedResult: any) => {
          resolveLocalCommit(String(committedResult?.productId || ''));
        }
      }
    );

    void workflowPromise.then(result => {
      if (!result.success) {
        const workflowCode = result.error?.code || 'PRODUCT_REGISTRATION_FAILED';
        const workflowMessage = result.error?.message || 'لم يُرجع سير العمل سبباً محدداً.';
        rejectLocalCommit(new Error(`${workflowCode}: ${workflowMessage}`));
        return;
      }
      resolveLocalCommit(String(result.data?.productId || newProdId));
    }).catch(workflowError => {
      const workflowCode = (workflowError as any)?.code;
      const workflowMessage = workflowError instanceof Error ? workflowError.message : String(workflowError);
      const detail = workflowCode && !workflowMessage.includes(workflowCode)
        ? `${workflowCode}: ${workflowMessage}`
        : workflowMessage;
      rejectLocalCommit(new Error(detail));
    });

    const savedProductId = await localCommitPromise;
    const persistedProduct = await db.products.get(savedProductId);
    if (!persistedProduct) {
      throw new Error('PRODUCT_REGISTRATION_NOT_CONFIRMED: لم يتم العثور على سجل الصنف بعد اكتمال الحفظ المحلي.');
    }

    return savedProductId;
  }, []);

  const refreshLastSalePrice = useCallback(async (prodId: string, requestedCustomerId: string | undefined) => {
    const customerAtStart = normalizeSpecificCustomerId(requestedCustomerId);
    if (!isOpen || lastSalePriceProductIdRef.current !== prodId ||
        customerAtStart !== normalizeSpecificCustomerId(customerIdRef.current)) return;
    const salePriceRequestId = ++lastSalePriceRequestIdRef.current;
    const sessionAtStart = getCurrentUserSession();
    const tenantAtStart = typeof sessionAtStart?.tenantId === 'string' ? sessionAtStart.tenantId.trim() : '';
    const branchAtStart = typeof sessionAtStart?.branchId === 'string' ? sessionAtStart.branchId.trim() : '';
    setLastSalePrice(null);
    if (!tenantAtStart || !branchAtStart) return;
    try {
      const latestSale = await resolveLastSalePriceForBranch(prodId, requestedCustomerId);
      const currentSession = getCurrentUserSession();
      const tenantNow = typeof currentSession?.tenantId === 'string' ? currentSession.tenantId.trim() : '';
      const branchNow = typeof currentSession?.branchId === 'string' ? currentSession.branchId.trim() : '';
      const customerNow = normalizeSpecificCustomerId(customerIdRef.current);
      const isCurrentSalePriceRequest = salePriceRequestId === lastSalePriceRequestIdRef.current &&
        isOpen && lastSalePriceProductIdRef.current === prodId &&
        tenantNow === tenantAtStart && branchNow === branchAtStart && customerNow === customerAtStart;
      if (isCurrentSalePriceRequest) setLastSalePrice(latestSale?.price ?? null);
    } catch {
      // Advisory lookup failure must never clear or replace user-entered values.
    }
  }, [isOpen]);

  // Load one branch-scoped live stock snapshot, plus expiry and price intelligence.
  const loadProductIntelligence = useCallback(async (prodId: string, currentProd?: ProductItem) => {
    if (!prodId) return;
    const currentRequestId = ++requestIdRef.current;
    setAvailableStock(null);
    setLoadedStockProductId(null);
    setCatalogSalePrice(null);
    if (mode === 'purchase') setLastPurchasePrice(null);
    if (mode === 'sale') setLastSalePrice(null);
    setFifoCostLayers([]);
    if (mode === 'sale' && !isReturnMode) setIsLoadingFifoCost(true);
    else setIsLoadingFifoCost(false);
    try {
      const prod = currentProd || (await db.products.get(prodId)) as ProductItem;
      const originalProductId = initialDataRef.current?.productId || (initialDataRef.current?.product as any)?.id || null;
      const preserveInitialExpiry = mode === 'sale' && Boolean(initialDataRef.current?.expiryDate) &&
        !allowExpiryRefreshRef.current && (!originalProductId || prodId === originalProductId);
      const liveStock = await resolveLiveStockForProducts(
        [{ ...(prod || { id: prodId }), id: prodId }],
        mode
      );
      if (currentRequestId !== requestIdRef.current) return;
      if (mode === 'purchase') {
        const latestPurchase = await resolveLastPurchasePriceForBranch(prodId);
        if (currentRequestId !== requestIdRef.current) return;
        setLastPurchasePrice(latestPurchase?.price ?? null);
      }
      if (mode === 'sale') await refreshLastSalePrice(prodId, customerId);
      const resolvedCatalogPrice = Number((prod as any)?.price ?? (prod as any)?.UnitPrice ?? (prod as any)?.unitPrice);
      if (Number.isFinite(resolvedCatalogPrice) && resolvedCatalogPrice >= 0) {
        setCatalogSalePrice(resolvedCatalogPrice);
      }
      const resolvedLiveStock = liveStock[prodId];
      if (typeof resolvedLiveStock === 'number' && Number.isFinite(resolvedLiveStock)) {
        setAvailableStock(resolvedLiveStock);
        setLoadedStockProductId(prodId);
      } else {
        setAvailableStock(null);
        setLoadedStockProductId(null);
      }

      // Keep the existing earliest-expiry behavior without deriving stock a second time.
      const [itemIdLayers, productIdLayers] = await Promise.all([
        db.inventory_layers.where('item_id').equals(prodId).toArray(),
        db.inventory_layers.where('productId').equals(prodId).toArray()
      ]);
      const { tenantId, branchId } = getCurrentUserSession();
      const seenLayers = new Map<string, any>();
      [...itemIdLayers, ...productIdLayers].forEach((layer: any) => {
        const layerBranchId = layer.branchId || layer.branch_id;
        if (!tenantId || (layer.tenantId || layer.tenant_id) !== tenantId) return;
        if (branchId && layerBranchId && layerBranchId !== branchId) return;
        const key = String(layer.id || JSON.stringify(layer));
        seenLayers.set(key, layer);
      });
      if (currentRequestId !== requestIdRef.current) return;
      const activeLayers = Array.from(seenLayers.values()).filter((layer: any) => {
        const quantity = Number(layer.quantity_remaining ?? layer.quantityRemaining ?? layer.remaining_qty ?? layer.remainingQty ?? 0);
        if (!Number.isFinite(quantity) || quantity <= 0) return false;
        const expiry = layer.expiry_date || layer.expiryDate;
        return mode !== 'sale' || !getExpiryStatus(expiry).isExpired;
      });

      const uniquePurchaseIds = mode === 'sale' && tenantId && branchId
        ? Array.from(new Set(activeLayers.flatMap((layer: any) => {
            const hasBranchOwnership = [layer.branchId, layer.branch_id].some(
              value => typeof value === 'string' && value.trim().length > 0
            );
            if (hasBranchOwnership) return [];
            return [layer.purchase_id, layer.reference_id]
              .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
              .map(value => value.trim());
          })))
        : [];
      const purchases = uniquePurchaseIds.length > 0
        ? await db.purchases.bulkGet(uniquePurchaseIds)
        : [];
      if (currentRequestId !== requestIdRef.current) return;

      const valuationLayers = mode === 'sale' && tenantId && branchId
        ? selectValuationLayersForBranch(activeLayers, purchases, tenantId, branchId)
        : [];
      setFifoCostLayers(valuationLayers);
      setIsLoadingFifoCost(false);

      if (!preserveInitialExpiry) {
        if (activeLayers.length > 0) {
          const earliest = [...activeLayers].sort((a: any, b: any) => {
            const left = new Date(a.expiry_date || a.expiryDate || '9999-12-31').getTime();
            const right = new Date(b.expiry_date || b.expiryDate || '9999-12-31').getTime();
            return left - right;
          })[0];
          if (earliest?.expiry_date || earliest?.expiryDate) {
            setTempExpiry(normalizeToISODate(earliest.expiry_date || earliest.expiryDate));
          }
        } else if (prod?.ExpiryDate || prod?.Expiry_Date || prod?.expiryDate) {
          const expiry = prod.ExpiryDate || prod.Expiry_Date || prod.expiryDate;
          setTempExpiry(normalizeToISODate(expiry));
        }
      }

      if (mode === 'sale') {
        const authoritativePrice = (prod as any)?.price ?? (prod as any)?.UnitPrice ?? (prod as any)?.unitPrice;
        const allowAutomaticSystemPrice = !canOverrideSalePrice && !isEditSession;
        if (allowAutomaticSystemPrice && authoritativePrice !== undefined && authoritativePrice !== null && !manualPriceEditedRef.current) {
          setTempPrice(authoritativePrice);
        }
      }
    } catch (err) {
      if (currentRequestId === requestIdRef.current) {
        setIsLoadingFifoCost(false);
        setAvailableStock(null);
        setLoadedStockProductId(null);
        if (mode === 'purchase') setLastPurchasePrice(null);
      }
      console.warn('[ItemEntryModal] Failed to fetch product intelligence:', err);
    }
  }, [mode, isReturnMode, canOverrideSalePrice, isEditSession, isOpen, customerId, refreshLastSalePrice]);

  // مراقبة الـ Visual Viewport للتعامل مع كيبورد أندرويد كروم
  useEffect(() => {
    if (!window.visualViewport) return;

    const handleViewportChange = () => {
      const vv = window.visualViewport;
      if (!vv) return;

      const totalHeight = window.innerHeight;
      const currentVisualHeight = vv.height;
      const keyboardHeight = totalHeight - currentVisualHeight;

      if (keyboardHeight > 120) {
        setIsKeyboardUp(true);
      } else {
        setIsKeyboardUp(false);
      }
    };

    window.visualViewport.addEventListener('resize', handleViewportChange);
    window.visualViewport.addEventListener('scroll', handleViewportChange);
    
    return () => {
      window.visualViewport?.removeEventListener('resize', handleViewportChange);
      window.visualViewport?.removeEventListener('scroll', handleViewportChange);
    };
  }, []);

  const initialDataSessionKey = getItemEntryModalSessionKey(initialData);
  const loadProductIntelligenceRef = useRef(loadProductIntelligence);
  loadProductIntelligenceRef.current = loadProductIntelligence;

  useEffect(() => {
    if (!isOpen) {
      requestIdRef.current += 1;
      lastSalePriceRequestIdRef.current += 1;
      lastSalePriceProductIdRef.current = null;
      setLastSalePrice(null);
      setIsUnregisteredSaleProductOpen(false);
      modalWasOpenRef.current = false;
      hasUserEditedNameRef.current = false;
      setShowSearchDropdown(false);
      return;
    }

    const shouldInitialize = shouldInitializeItemEntryModal(
      isOpen,
      modalWasOpenRef.current,
      initializedSessionKeyRef.current,
      initialDataSessionKey
    );
    modalWasOpenRef.current = true;

    // Parent renders may create a fresh initialData object with identical values.
    // Do not reset fields or steal focus unless the modal session/item actually changed.
    if (!shouldInitialize) return;

    initializedSessionKeyRef.current = initialDataSessionKey;
    setIsUnregisteredSaleProductOpen(false);
    hasUserEditedNameRef.current = false;
    setShowSearchDropdown(false);

    const sessionData = initialDataRef.current;
    if (sessionData) {
      allowExpiryRefreshRef.current = false;
      setManualItemName(sessionData.name || '');
      setTempQty(sessionData.qty || '');
      setTempPrice(sessionData.price ?? '');
      manualPriceEditedRef.current = sessionData.price !== undefined && sessionData.price !== null && sessionData.price !== '';
      setTempExpiry(normalizeToISODate(sessionData.expiryDate));
      setTempNote(sessionData.note || '');
      setCategoryName(sessionData.category || '');
      const pId = sessionData.productId || (sessionData.product as any)?.id || null;
      setSelectedProductId(pId);
      selectedProductIdRef.current = pId;
      lastSalePriceProductIdRef.current = pId;
      if (pId) {
        loadProductIntelligenceRef.current(pId, sessionData.product || undefined);
      }
    } else {
      allowExpiryRefreshRef.current = true;
      resetFormRef.current();
    }

    // Keep the initial focus resilient to React StrictMode's setup/cleanup replay.
    window.setTimeout(() => {
      if (
        modalWasOpenRef.current &&
        initializedSessionKeyRef.current === initialDataSessionKey
      ) {
        itemNameInputRef.current?.focus();
      }
    }, 120);
  }, [isOpen, initialDataSessionKey]);

  useEffect(() => {
    if (mode !== 'sale' || !isOpen || !selectedProductId) return;
    void refreshLastSalePrice(selectedProductId, customerId);
  }, [customerId, selectedProductId, isOpen, mode, refreshLastSalePrice]);

  const resetForm = () => {
    requestIdRef.current += 1;
    lastSalePriceRequestIdRef.current += 1;
    lastSalePriceProductIdRef.current = null;
    manualPriceEditedRef.current = false;
    allowExpiryRefreshRef.current = true;
    setCatalogSalePrice(null);
    setFifoCostLayers([]);
    setIsLoadingFifoCost(false);
    setManualItemName('');
    setTempQty('');
    setTempPrice('');
    setTempExpiry(new Date().toISOString().split('T')[0] || '');
    setTempNote('');
    setCategoryName('');
    setIsConfirmedNewProduct(false);
    setAvailableStock(null);
    if (mode === 'purchase') setLastPurchasePrice(null);
    setLastSalePrice(null);
      setSelectedProductId(null);
  selectedProductIdRef.current = null;
  setFilteredProducts([]);
  setLiveStockByProduct({});
  setShowSearchDropdown(false);
};
  resetFormRef.current = resetForm;

  useEffect(() => {
    const currentSearchRequestId = ++searchRequestIdRef.current;
    const timer = setTimeout(async () => {
      if (!shouldRunAutocompleteSearch(manualItemName)) {
        setFilteredProducts([]);
        setLiveStockByProduct({});
        return;
      }

      try {
        const [nameResults, barcodeResults, nameLowerResults] = await Promise.all([
          db.products.where('Name').startsWithIgnoreCase(manualItemName).toArray(),
          db.products.where('barcode').equals(manualItemName).toArray(),
          db.products.where('name').startsWithIgnoreCase(manualItemName).toArray()
        ]);
        if (currentSearchRequestId !== searchRequestIdRef.current) return;

        const session = getCurrentUserSession();
        const activeTenantId = session?.tenantId;
        const combinedMap = new Map<string, any>();
        [...nameResults, ...barcodeResults, ...nameLowerResults].forEach(product => {
          if (
            product && (product.id || product.ProductID) &&
            activeTenantId && product.tenantId === activeTenantId &&
            (!product.tenant_id || product.tenant_id === activeTenantId) &&
            !product.deletedAt
          ) {
            combinedMap.set(String(product.id || product.ProductID), {
              ...product,
              id: String(product.id || product.ProductID),
              Name: product.Name || product.name || ''
            });
          }
        });

        const candidates = Array.from(combinedMap.values()) as ProductItem[];
        const stockMap = activeTenantId
          ? await resolveLiveStockForProducts(candidates, mode)
          : {};
        if (currentSearchRequestId !== searchRequestIdRef.current) return;

        if ((mode === 'purchase' || (mode === 'sale' && !isReturnMode)) && !selectedProductIdRef.current && activeTenantId) {
          const exactProduct = findTenantProductByNormalizedName(candidates, manualItemName, activeTenantId);
          const exactProductId = String(exactProduct?.id || '').trim();
          if (exactProduct && exactProductId) {
            setSelectedProductId(exactProductId);
            selectedProductIdRef.current = exactProductId;
            lastSalePriceProductIdRef.current = exactProductId;
            void loadProductIntelligenceRef.current(
              exactProductId,
              { ...exactProduct, id: exactProductId, Name: exactProduct.Name }
            );
          }
        }

        const uniqueResults = deduplicateTenantAutocompleteProducts(
          candidates,
          stockMap,
          activeTenantId || ''
        ) as ProductItem[];
        setLiveStockByProduct(stockMap);
        // Catalog search shows every tenant-owned match, including zero-stock products.
        // Sale eligibility remains enforced by the inventory mutation engine at posting time.
        setFilteredProducts(uniqueResults.slice(0, 20));
      } catch (searchError) {
        if (currentSearchRequestId !== searchRequestIdRef.current) return;
        console.warn('[ItemEntryModal] Failed to resolve autocomplete stock:', searchError);
        setLiveStockByProduct({});
        setFilteredProducts([]);
      }
    }, 300);

    return () => {
      clearTimeout(timer);
    };
  }, [manualItemName, mode, isReturnMode]);

  const loadLastSaleDetails = useCallback(async (productId: string) => {
    const session = getCurrentUserSession();
    const tenantId = typeof session?.tenantId === 'string' ? session.tenantId.trim() : '';
    const branchId = typeof session?.branchId === 'string' ? session.branchId.trim() : '';
    if (!tenantId || !branchId) return;
    try {
      let saleItems = await db.invoiceItems.where('product_id').equals(productId).toArray().catch(() => []);
      if (saleItems.length === 0) saleItems = await db.invoiceItems.filter((item: any) => item.productId === productId).toArray();
      const invoiceIds = Array.from(new Set(saleItems.map((item: any) => item.parent_id || item.invoiceId || item.invoice_id)
        .filter((invoiceId: any) => invoiceId !== undefined && invoiceId !== null && invoiceId !== '')));
      const invoices = invoiceIds.length > 0 ? await db.invoices.bulkGet(invoiceIds).catch(() => []) : [];
      const invoicesById = new Map(invoiceIds.map((invoiceId, index) => [invoiceId, invoices[index]]));
      const requestedCustomerId = normalizeSpecificCustomerId(customerId);
      const matchingSales = saleItems.map((item: any) => {
        const invoiceId = item.parent_id || item.invoiceId || item.invoice_id;
        return { item, invoice: invoiceId ? invoicesById.get(invoiceId) || null : null };
      }).filter(({ invoice }: any) => {
        if (!invoice) return false;
        const tenantValues = [invoice.tenantId, invoice.tenant_id]
          .filter((value: unknown): value is string => typeof value === 'string' && value.trim().length > 0);
        const branchValues = [invoice.branchId, invoice.branch_id]
          .filter((value: unknown): value is string => typeof value === 'string' && value.trim().length > 0);
        if (!tenantValues.length || !branchValues.length ||
            !tenantValues.every((value: string) => value.trim() === tenantId) ||
            !branchValues.every((value: string) => value.trim() === branchId)) return false;
        const type = String(invoice.type || invoice.Type || '').toUpperCase();
        if (type !== 'SALE' || invoice.isReturn === true) return false;
        if (!requestedCustomerId) return true;
        return normalizeSpecificCustomerId(invoice.partnerId ?? invoice.partner_id ?? invoice.customerId ?? invoice.customer_id) === requestedCustomerId;
      }).sort((a: any, b: any) => {
        const dateA = new Date(a.invoice.createdAt || a.invoice.created_at || a.invoice.date || a.invoice.Date || 0).getTime();
        const dateB = new Date(b.invoice.createdAt || b.invoice.created_at || b.invoice.date || b.invoice.Date || 0).getTime();
        return dateB - dateA;
      });
      const latest = matchingSales[0]?.item;
      if (!latest) return;
      // manualPriceEditedRef.current is intentionally not used to write tempPrice in this metadata-only path.
      // Metadata only: isolated lastSalePrice resolver is the sole price-hint source.
      const expiry = latest.expiryDate || latest.expiry_date;
      if (expiry) setTempExpiry(normalizeToISODate(expiry));
      const category = latest.category || latest.categoryName;
      if (category) setCategoryName(category);
    } catch (err) {
      console.warn('[ItemEntryModal] Failed to load isolated last sale details:', err);
    }
  }, [customerId]);

  const selectProduct = (p: ProductItem) => {
    manualPriceEditedRef.current = false;
    selectedProductIdRef.current = p.id;
    lastSalePriceProductIdRef.current = p.id;
    lastSalePriceRequestIdRef.current += 1;
    setLastSalePrice(null);
    if (mode === 'sale' && canOverrideSalePrice && !isEditSession) setTempPrice('');
    const originalProductId = initialDataRef.current?.productId || (initialDataRef.current?.product as any)?.id || null;
    allowExpiryRefreshRef.current = !initialDataRef.current?.expiryDate || p.id !== originalProductId;
    setManualItemName(p.Name || '');
    setCategoryName(p.categoryName || p.category || p.Category || '');
    setSelectedProductId(p.id);
    setAvailableStock(null);
    setLoadedStockProductId(null);
    setShowSearchDropdown(false);

    if (isReturnMode && mode === 'sale') {
      setTempQty(1);
      void loadProductIntelligence(p.id, p).then(() => loadLastSaleDetails(p.id));
    } else {
      setTempExpiry(normalizeToISODate(p.ExpiryDate || p.expiryDate || ''));
      loadProductIntelligence(p.id, p);
    }
    qtyInputRef.current?.focus();
  };

  const faintPriceHint = mode === 'purchase'
    ? (lastPurchasePrice !== null && lastPurchasePrice > 0 ? lastPurchasePrice : null)
    : mode === 'sale'
      ? (lastSalePrice !== null && lastSalePrice > 0
          ? lastSalePrice
          : catalogSalePrice !== null && catalogSalePrice > 0 ? catalogSalePrice : null)
      : null;
  const projectedStockPlaceholder = selectedProductId && loadedStockProductId === selectedProductId && availableStock !== null
    ? getProjectedAutocompleteStock({ id: selectedProductId }, mode, invoiceItems, availableStock, { isReturnMode, excludeItemId: initialData?.id })
    : null;

  const fifoUnitCost = mode === 'sale' && !isReturnMode && selectedProductId
    ? getFifoUnitCostForQuantity(fifoCostLayers, Number(tempQty) > 0 ? Number(tempQty) : 1)
    : null;
  const belowCostAssessment = assessBelowCostSale(Number(tempPrice), fifoUnitCost, canOverrideSalePrice);

  const handleFinalize = async () => {
    if (!manualItemName) return;

    // Resolve an exact-name sale product and its branch FIFO layers before finalizing.
    const trustedTenantId = getCurrentUserSession()?.tenantId;
    const existing = trustedTenantId
      ? findTenantProductByNormalizedName(await db.products.toArray(), manualItemName, trustedTenantId)
      : null;
    if (existing && mode === 'sale' && !selectedProductId) {
      const productId = String(existing.id || existing.ProductID || '').trim();
      if (!productId) {
        error('تعذر تحديد معرف الصنف؛ لم تتم إضافة البند.');
        return;
      }
      setSelectedProductId(productId);
      setCategoryName(existing.categoryName || existing.category || existing.Category || '');
      void loadProductIntelligence(productId, { ...existing, id: productId } as ProductItem);
      return;
    }

    if (!tempPrice || ((mode !== 'sale' || isReturnMode) && !tempQty)) return;
    if (mode === 'sale' && !isReturnMode && isLoadingFifoCost) {
      error('انتظر اكتمال قراءة تكلفة FIFO للفرع قبل إضافة بند البيع.');
      return;
    }
    if (mode === 'sale' && !isReturnMode && belowCostAssessment.requiresOverride) {
      error(`سعر البيع أقل من تكلفة FIFO (${fifoUnitCost?.toLocaleString() ?? '—'}). يلزم امتلاك صلاحية sales.price.override لإتمام البيع.`);
      return;
    }

    let finalProductId = selectedProductId || existing?.id || null;

    if (!existing && mode === 'sale') {
      setIsUnregisteredSaleProductOpen(true);
      return;
    }

    if (!existing && mode === 'purchase' && !isConfirmedNewProduct) { 
      setIsConfirmNewProductOpen(true); 
      return; 
    }

    if (mode === 'sale' && !isReturnMode) {
      const requestedQty = Number(tempQty);
      const stockCheck = evaluateSaleStockAvailability({
        productId: selectedProductId || (finalProductId ? String(finalProductId) : null),
        loadedStockProductId,
        liveStock: availableStock,
        requestedQty,
        invoiceItems,
        excludeItemId: initialData?.id
      });

      if (!stockCheck.allowed) {
        if (stockCheck.reason === 'stock-not-loaded') {
          error('لم يكتمل تحميل رصيد الصنف الحالي. انتظر اكتمال قراءة المخزون ثم حاول مجدداً.');
        } else if (stockCheck.reason === 'invalid-quantity') {
          error('الكمية المطلوبة يجب أن تكون رقماً صحيحاً أكبر من صفر.');
        } else {
          const maxAvailable = stockCheck.maxAvailable;
          error(`الكمية المطلوبة (${requestedQty}) غير متوفرة في المخزون. المتاح حالياً: ${maxAvailable ?? 0}.`);
        }
        return;
      }
    }

    setIsSubmitting(true);
    try {
      if (!existing && mode === 'purchase' && isConfirmedNewProduct) {
        finalProductId = await createAndSaveNewProduct(manualItemName, tempPrice, categoryName);
      }

      // ✅ إرسال الصنف للجدول فوراً (سيظهر مباشرة)
      onAdd({ 
        id: initialData?.id || Date.now().toString(), 
        productId: finalProductId, 
        name: manualItemName, 
        qty: parseFloat(tempQty as string), 
        price: parseFloat(tempPrice as string), 
        expiryDate: normalizeToISODate(tempExpiry), 
        note: tempNote, 
        category: categoryName || 'عام', 
        sum: parseFloat(tempQty as string) * parseFloat(tempPrice as string) 
      });
      success(isEditSession ? 'تم تعديل الصنف بنجاح' : 'تم إضافة الصنف بنجاح');
      
      if (initialData) {
        onClose();
      } else {
        resetForm();
        setTimeout(() => itemNameInputRef.current?.focus(), 100);
      }
    } catch (registrationError) {
      console.error('[ItemEntryModal] Product registration failed:', registrationError);
      // Keep the explicit confirmation; retrying must not ask the same question again.
      setIsConfirmedNewProduct(true);
      setIsConfirmNewProductOpen(false);
      error(formatProductRegistrationError(registrationError));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmRegister = async () => {
    setIsConfirmNewProductOpen(false);
    setIsConfirmedNewProduct(true);
    setIsSubmitting(true);
    try {
      const newProdId = await createAndSaveNewProduct(manualItemName, tempPrice, categoryName);
      onAdd({ 
        id: initialData?.id || Date.now().toString(), 
        productId: newProdId, 
        name: manualItemName, 
        qty: parseFloat(tempQty as string), 
        price: parseFloat(tempPrice as string), 
        expiryDate: normalizeToISODate(tempExpiry), 
        note: tempNote, 
        category: categoryName || 'عام', 
        sum: parseFloat(tempQty as string) * parseFloat(tempPrice as string) 
      });
      success(isEditSession ? 'تم تعديل الصنف بنجاح' : 'تم إضافة الصنف بنجاح');
      if (initialData) {
        onClose();
      } else {
        resetForm();
        setTimeout(() => itemNameInputRef.current?.focus(), 100);
      }
    } catch (registrationError) {
      console.error('[ItemEntryModal] Product registration failed:', registrationError);
      // Keep the explicit confirmation; retrying must not ask the same question again.
      setIsConfirmedNewProduct(true);
      setIsConfirmNewProductOpen(false);
      error(formatProductRegistrationError(registrationError));
    } finally {
      setIsSubmitting(false);
    }
  };

  const showPriceQuickFill = faintPriceHint !== null && faintPriceHint > 0 &&
    (mode === 'purchase' || (mode === 'sale' && canOverrideSalePrice));

  return (
    <>
      <Modal 
        isOpen={isOpen} 
        onClose={onClose} 
        title="" 
        showCloseButton={false} 
        isCompact={false} 
        noPadding={true} 
        noOuterPadding={true}
        maxWidth="w-[calc(100%-10px)] mx-auto sm:max-w-md md:max-w-xl lg:max-w-2xl"
        transparentContainer={true}
        positionClass="items-center"
      >
        <div 
          dir="rtl" 
          className="w-[calc(100%-10px)] mx-auto sm:max-w-md md:max-w-xl lg:max-w-2xl bg-white rounded-[28px] overflow-hidden flex flex-col box-border p-0 border-0 shadow-2xl transition-all duration-150 ease-out font-cairo"
          style={{ 
            maxHeight: isKeyboardUp ? '56vh' : '90vh',
            transform: isKeyboardUp ? 'translateY(-4vh)' : 'none'
          }}
        >
          {/* حقل البحث والمطابقة */}
          <div className="px-3.5 pt-3.5 pb-2 md:px-6 md:py-5 border-b border-slate-100 flex-shrink-0 w-full box-border">
            <label className="text-[11px] md:text-xs font-bold text-slate-400 mb-1 md:mb-1.5 block text-right">اسم الصنف</label>
            <div className="relative w-full box-border">
              <input 
                ref={itemNameInputRef} 
                value={manualItemName} 
                onChange={e => { 
  hasUserEditedNameRef.current = true;
  setManualItemName(e.target.value); 
  setSelectedProductId(null);
  selectedProductIdRef.current = null;
  lastSalePriceProductIdRef.current = null;
  requestIdRef.current += 1;
  lastSalePriceRequestIdRef.current += 1;
  setLastSalePrice(null);
  if (mode === 'sale' && canOverrideSalePrice && !isEditSession) {
    setTempPrice('');
    manualPriceEditedRef.current = false;
  }
  setAvailableStock(null);
  setLoadedStockProductId(null);
  setCatalogSalePrice(null);
  if (mode === 'purchase') setLastPurchasePrice(null);
  setFifoCostLayers([]);
  setIsLoadingFifoCost(false);
  setFilteredProducts([]);
  setLiveStockByProduct({});
  setShowSearchDropdown(true); 
}}
                onFocus={() => {
                  if (hasUserEditedNameRef.current) setShowSearchDropdown(true);
                }}
                className="w-full box-border h-10 md:h-12 bg-slate-50 border border-slate-200 rounded-xl px-3 md:px-4 text-[14px] md:text-base font-semibold text-[#1E4D4D] outline-none focus:bg-white text-right"
                placeholder="ابحث عن صنف أو اكتب اسماً..." 
                enterKeyHint="next"
                onKeyDown={e => focusNextField(
                  e,
                  () => qtyInputRef.current,
                  () => setShowSearchDropdown(false)
                )}
              />
              <AnimatePresence>
                {showSearchDropdown && filteredProducts.length > 0 && (
                  <motion.div 
                    initial={{ opacity: 0, y: 3 }} 
                    animate={{ opacity: 1, y: 0 }} 
                    exit={{ opacity: 0, y: 3 }} 
                    className="relative w-full bg-white border border-slate-200 rounded-xl shadow-xl mt-1 max-h-36 overflow-y-auto box-border"
                  >
                    {filteredProducts.map(p => (
                      <button 
                        key={p.id} 
                        type="button" 
                        onClick={() => selectProduct(p)} 
                        className="w-full px-3 py-2 text-right hover:bg-slate-50 border-b border-slate-50 last:border-0 text-[13px] font-semibold text-[#1E4D4D] flex items-center justify-between"
                      >
                        <span>{p.Name}</span>
                        <span className="text-[11px] font-bold text-slate-400">
                          رصيد: {getProjectedAutocompleteStock(
                            p,
                            mode,
                            invoiceItems,
                            liveStockByProduct[p.id] ?? 0,
                            { isReturnMode, excludeItemId: initialData?.id }
                          )}
                        </span>
                      </button>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* شريط المخزون والتنبؤ موحد للمشتريات والمبيعات والمرتجعات */}
            {selectedProductId && availableStock !== null && (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 bg-teal-50/80 border border-teal-100 px-2.5 py-1.5 rounded-lg text-[11px]">
                <div className="flex items-center gap-1.5 font-bold text-teal-800">
                  <Box size={13} className="text-teal-600" />
                  <span>المتوفر بالمخزن:</span>
                  <span className={`font-black ${getProjectedAutocompleteStock({ id: selectedProductId }, mode, invoiceItems, availableStock, { isReturnMode, excludeItemId: initialData?.id }) <= 0 ? 'text-red-500' : 'text-teal-900'}`}>
                    {getProjectedAutocompleteStock({ id: selectedProductId }, mode, invoiceItems, availableStock, { isReturnMode, excludeItemId: initialData?.id })}
                  </span>
                </div>
                <div className="flex items-center gap-1 font-bold text-slate-600">
                  <span>المتوقع بعد الإضافة:</span>
                  <span className="font-black text-emerald-800">
                    {getProjectedAutocompleteStock({ id: selectedProductId }, mode, invoiceItems, availableStock, { isReturnMode, draftQty: tempQty, excludeItemId: initialData?.id })}
                  </span>
                </div>
                {mode === 'sale' && lastSalePrice !== null && (
                  <div className="flex items-center gap-1 text-slate-600 font-bold">
                    <TrendingUp size={12} className="text-emerald-600" />
                    <span>آخر بيع:</span>
                    <span className="font-mono text-emerald-800 font-bold">{lastSalePrice} {currency}</span>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* الحقول المدمجة */}
          <div className="px-3.5 py-2 md:px-6 md:py-5 space-y-2.5 md:space-y-4 overflow-y-auto flex-1 box-border w-full min-w-0 scrollbar-none">
            {/* صف 1: الكمية | الصلاحية (Read-only expiry in sales) */}
            <div className="grid grid-cols-2 gap-2.5 md:gap-4 w-full min-w-0 box-border">
              <div className="space-y-0.5 md:space-y-1.5 min-w-0">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] md:text-xs font-bold text-slate-400 text-right block">الكمية المطلوبة</label>
                  {availableStock !== null && selectedProductId && (
                    <span className="text-[10px] md:text-xs font-bold text-slate-400">متاح ({getProjectedAutocompleteStock({ id: selectedProductId }, mode, invoiceItems, availableStock, { isReturnMode, excludeItemId: initialData?.id })})</span>
                  )}
                </div>
                <input 
                  ref={qtyInputRef} 
                  type="number" 
                  value={tempQty} 
                  onChange={e => setTempQty(e.target.value)} 
                  onFocus={() => setShowSearchDropdown(false)}
                  onKeyDown={e => focusNextField(e, () => (mode === 'purchase' || canOverrideSalePrice ? priceInputRef.current : noteInputRef.current))}
                  inputMode="decimal"
                  enterKeyHint="next"
                  className={`w-full box-border h-10 md:h-12 bg-slate-50 border rounded-xl px-2 md:px-3 text-center text-[14px] md:text-base font-semibold text-[#1E4D4D] outline-none ${
                    mode === 'sale' && !isReturnMode && availableStock !== null && selectedProductId && Number(tempQty) > getProjectedAutocompleteStock({ id: selectedProductId }, mode, invoiceItems, availableStock, { isReturnMode, excludeItemId: initialData?.id })
                      ? 'border-red-400 bg-red-50 text-red-600'
                      : 'border-slate-200'
                  } ${(mode === 'purchase' || (mode === 'sale' && !isReturnMode)) ? 'placeholder:text-slate-400/75' : ''}`}
                  placeholder={projectedStockPlaceholder !== null && (mode === 'purchase' || (mode === 'sale' && !isReturnMode)) ? String(projectedStockPlaceholder) : '0'} 
                />
              </div>

              <div className="space-y-0.5 md:space-y-1.5 min-w-0">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] md:text-xs font-bold text-slate-400 text-right block">تاريخ الصلاحية</label>
                  {mode === 'sale' && (
                    <span className="text-[10px] md:text-xs text-teal-700 font-bold flex items-center gap-0.5">
                      <Lock size={10} /> نظامي
                    </span>
                  )}
                </div>
                <div className="relative w-full h-10 md:h-12">
  <input 
    ref={expiryInputRef} 
    type="date" 
    disabled={mode === 'sale'} 
    readOnly={mode === 'sale'} 
    value={tempExpiry} 
    onChange={e => setTempExpiry(e.target.value)} 
    onFocus={() => setShowSearchDropdown(false)}
    onKeyDown={e => e.key === 'Enter' && priceInputRef.current?.focus()} 
    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10 disabled:cursor-not-allowed" 
  />
  <div className={`absolute inset-0 border border-slate-200 rounded-xl px-2 md:px-3 text-[13px] md:text-base font-semibold text-[#1E4D4D] flex items-center justify-center pointer-events-none ${
    mode === 'sale' ? 'bg-slate-100/80 opacity-85' : 'bg-slate-50'
  }`}>
    {formatDateDisplay(tempExpiry) || 'يوم / شهر / سنة'}
  </div>
</div>
              </div>
            </div>

            {/* صف 2: السعر | التصنيف */}
            <div className="grid grid-cols-2 gap-2.5 md:gap-4 w-full min-w-0 box-border">
              <div className="space-y-0.5 md:space-y-1.5 min-w-0">
                <div className="flex items-center justify-between gap-1">
                  <label className="text-[11px] md:text-xs font-bold text-slate-400 text-right block">
                    {mode === 'purchase' ? 'سعر الشراء' : 'سعر البيع'}
                  </label>
                  {mode === 'sale' && !canOverrideSalePrice && (
                    <span className="text-[10px] md:text-xs text-teal-700 font-bold flex items-center gap-0.5 whitespace-nowrap">
                      <Lock size={10} /> السعر نظامي
                    </span>
                  )}
                </div>
                <div className="relative w-full">
                  <input
                    ref={priceInputRef}
                    type="number"
                    step="any"
                    value={tempPrice}
                    disabled={mode === 'sale' && !canOverrideSalePrice}
                    readOnly={mode === 'sale' && !canOverrideSalePrice}
                    onChange={e => {
                      manualPriceEditedRef.current = true;
                      setTempPrice(e.target.value);
                    }}
                    onFocus={() => setShowSearchDropdown(false)}
                    onKeyDown={e => focusNextField(e, () => noteInputRef.current)}
                    inputMode="decimal"
                    enterKeyHint="next"
                    data-testid="item-entry-price"
                    className={'w-full box-border h-10 md:h-12 border border-slate-200 rounded-xl text-center text-[14px] md:text-base font-semibold text-[#1E4D4D] outline-none focus:bg-white ' + (mode === 'sale' && !canOverrideSalePrice ? 'bg-slate-100/80 cursor-not-allowed opacity-85 px-2 md:px-3' : 'bg-slate-50') + (showPriceQuickFill ? ' pr-10 pl-2 md:pr-11 md:pl-3' : ' px-2 md:px-3') + ((mode === 'purchase' || mode === 'sale') ? ' placeholder:text-slate-400/75' : '')}
                    placeholder={faintPriceHint !== null ? String(faintPriceHint) : '0.00'}
                  />
                  {showPriceQuickFill && (
                    <button
                      type="button"
                      aria-label="تعبئة السعر المقترح"
                      onClick={() => {
                        manualPriceEditedRef.current = true;
                        setTempPrice(String(faintPriceHint));
                        priceInputRef.current?.focus();
                      }}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center rounded-lg hover:bg-slate-200/70 active:scale-95 transition"
                    >
                      <span className="block w-4 h-[2.5px] rounded-full bg-teal-700/75" aria-hidden="true" />
                    </button>
                  )}
                </div>
                {mode === 'sale' && !isReturnMode && isLoadingFifoCost && (
                  <p className="mt-1 text-[10px] font-bold text-slate-500" role="status">جارٍ التحقق من تكلفة FIFO للفرع الحالي...</p>
                )}
                {mode === 'sale' && !isReturnMode && belowCostAssessment.isBelowCost && (
                  <div role="alert" data-testid="below-cost-warning" className="mt-1.5 rounded-lg border border-amber-300 bg-amber-50 p-2 space-y-1">
                    <p className="text-[11px] leading-relaxed text-amber-900 font-black">تحذير: سعر البيع أقل من تكلفة المخزون وفق تقييم FIFO.</p>
                    <p className="text-[10px] leading-relaxed text-amber-800 font-semibold">
                      سعر البيع: {Number(tempPrice).toLocaleString()} {currency} — تكلفة FIFO: {fifoUnitCost?.toLocaleString()} {currency}
                    </p>
                    <p className="text-[10px] leading-relaxed text-amber-800 font-bold">
                      {canOverrideSalePrice ? 'لديك صلاحية sales.price.override؛ يمكنك المتابعة مع بقاء التحذير ظاهراً.' : 'لا يمكن إتمام البيع بهذا السعر دون صلاحية sales.price.override.'}
                    </p>
                  </div>
                )}
                {mode === 'sale' && !canOverrideSalePrice && isEditSession && (() => {
                  const catalogPrice = catalogSalePrice ?? Number((initialData?.product as any)?.price ?? initialData?.product?.UnitPrice);
                  const currentPrice = Number(tempPrice);
                  const hasLegacyManualPrice = Number.isFinite(catalogPrice) && Number.isFinite(currentPrice) &&
                    Math.abs(currentPrice - catalogPrice) > 0.000001;
                  return hasLegacyManualPrice ? (
                    <div className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50 p-2 space-y-1.5">
                      <p className="text-[10px] leading-relaxed text-amber-800 font-bold">
                        هذا الصنف يحمل سعراً يدوياً مختلفاً عن سعر الكتالوج. لا يمكن تعديله دون صلاحية.
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setTempPrice(catalogPrice);
                          manualPriceEditedRef.current = true;
                        }}
                        className="text-[10px] font-black text-teal-800 underline underline-offset-2"
                      >
                        إعادة السعر إلى سعر الكتالوج
                      </button>
                    </div>
                  ) : null;
                })()}
              </div>

              <div className="space-y-0.5 md:space-y-1.5 min-w-0">
                <label className="text-[11px] md:text-xs font-bold text-slate-400 text-right block">التصنيف</label>
                <select 
                  ref={categoryInputRef} 
                  disabled={mode === 'sale'} 
                  value={categoryName} 
                  onChange={e => setCategoryName(e.target.value)} 
                  onFocus={() => setShowSearchDropdown(false)}
                  onKeyDown={e => e.key === 'Enter' && noteInputRef.current?.focus()} 
                  className={`w-full box-border h-10 md:h-12 border border-slate-200 rounded-xl px-2 md:px-3 text-[13px] md:text-base font-semibold text-[#1E4D4D] outline-none text-right appearance-none ${
                    mode === 'sale' ? 'bg-slate-100/80 cursor-not-allowed opacity-85' : 'bg-slate-50'
                  }`}
                >
                  <option value="">{mode === 'sale' ? categoryName || 'عام' : 'اختر تصنيفاً...'}</option>
                  {categoryName &&  !DEFAULT_PHARMACY_CATEGORIES.some(category => category === categoryName) && (
                    <option value={categoryName}>{categoryName}</option>
                  )}
                  {DEFAULT_PHARMACY_CATEGORIES.map(cat => (
                    <option key={cat} value={cat}>{cat}</option>
                  ))}
                </select>
              </div>
            </div>

            {/* شريط الإجمالي المحسوب كبسولة مدمجة */}
            <div className="w-full box-border h-9 md:h-auto md:py-3 bg-emerald-50 border border-emerald-100 rounded-xl flex items-center justify-between px-3.5 md:px-4 flex-shrink-0">
              <span className="text-[11px] md:text-base font-bold text-emerald-700">إجمالي البند:</span>
              <span className="text-[13px] md:text-base font-black text-emerald-900">
                {((parseFloat(tempQty as string) || 0) * (parseFloat(tempPrice as string) || 0)).toLocaleString()} {currency}
              </span>
            </div>

            {/* حقل الملاحظة الموفر للمساحة */}
            <div className="w-full box-border">
              <input 
                ref={noteInputRef} 
                value={tempNote} 
                onChange={e => setTempNote(e.target.value)} 
                onFocus={() => setShowSearchDropdown(false)}
                onKeyDown={e => focusNextField(
                  e,
                  () => document.getElementById('item-entry-modal-save') as HTMLButtonElement | null
                )}
                enterKeyHint="done"
                className="w-full box-border h-10 md:h-12 bg-slate-50 border border-slate-200 rounded-xl px-3 md:px-4 text-[13px] md:text-base font-semibold text-[#1E4D4D] outline-none focus:bg-white text-right" 
                placeholder="أضف ملاحظة هنا (اختياري)..." 
              />
            </div>
          </div>

          {/* الأزرار الأساسية */}
          <div className="flex gap-2 md:gap-4 px-3.5 pt-2 pb-3 md:px-6 md:py-5 border-t border-slate-100 flex-nowrap w-full box-border bg-white flex-shrink-0 m-0">
            <Button id="item-entry-modal-save" type="button" className="flex-[2] !h-10 md:!h-12 !rounded-xl !text-[14px] md:!text-base font-bold" variant="primary" disabled={isSubmitting} onClick={handleFinalize}>
              {isSubmitting ? (
                <div className="flex items-center justify-center gap-2">
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>جاري الحفظ...</span>
                </div>
              ) : (
                isEditSession ? 'تعديل الصنف' : 'إضافة الصنف'
              )}
            </Button>
            <Button className="flex-1 !h-10 md:!h-12 !rounded-xl !text-[14px] md:!text-base font-bold" variant="neutral" disabled={isSubmitting} onClick={onClose}>
              إلغاء
            </Button>
          </div>
        </div>
      </Modal>

      {/* نافذة التأكيد للمشتريات */}
      <Modal isOpen={isConfirmNewProductOpen} onClose={() => setIsConfirmNewProductOpen(false)} title="" maxWidth="max-w-[320px] w-[90vw]" noPadding={true} showCloseButton={false} positionClass="items-start pt-[15vh]">
        <div dir="rtl" className="p-4 text-center space-y-3 bg-white rounded-2xl box-border w-full font-cairo">
          <div className="w-12 h-12 bg-emerald-50 rounded-full flex items-center justify-center mx-auto text-emerald-600">
            <Package size={24} />
          </div>
          <div className="space-y-1">
            <h3 className="text-[15px] font-black text-[#1E4D4D]">صنف غير مسجل!</h3>
            <p className="text-[12px] font-medium text-slate-500 leading-relaxed">
              هل ترغب في تسجيل <span className="text-[#1E4D4D] font-bold underline">{manualItemName}</span> كمنتج جديد في المخزون؟
            </p>
          </div>
          <div className="flex gap-2 pt-1 box-border">
            <button type="button" disabled={isSubmitting} onClick={handleConfirmRegister} className="flex-[2] h-10 bg-[#1E4D4D] text-white rounded-xl text-[13px] font-bold active:scale-95 transition-all disabled:opacity-50 flex items-center justify-center gap-1.5">
              {isSubmitting ? (
                <>
                  <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>جاري الحفظ...</span>
                </>
              ) : (
                'نعم، سجل الآن'
              )}
            </button>
            <button type="button" disabled={isSubmitting} onClick={() => setIsConfirmNewProductOpen(false)} className="flex-1 h-10 bg-slate-100 text-slate-600 rounded-xl text-[13px] font-bold active:scale-95 transition-all disabled:opacity-50">
              إلغاء
            </button>
          </div>
        </div>
      </Modal>

      {/* تنبيه الصنف غير المسجل في المبيعات */}
      <Modal
        isOpen={isUnregisteredSaleProductOpen}
        onClose={() => setIsUnregisteredSaleProductOpen(false)}
        title=""
        maxWidth="max-w-[320px] w-[90vw]"
        noPadding={true}
        showCloseButton={false}
        positionClass="items-start pt-[15vh]"
      >
        <div dir="rtl" className="p-4 text-center space-y-3 bg-white rounded-2xl box-border w-full font-cairo">
          <div className="w-12 h-12 bg-amber-50 rounded-full flex items-center justify-center mx-auto text-amber-600">
            <Package size={24} />
          </div>
          <div className="space-y-1">
            <h3 className="text-[15px] font-black text-[#1E4D4D]">صنف غير مسجّل في المخزون</h3>
            <p className="text-[12px] font-medium text-slate-500 leading-relaxed">
              هذا الصنف غير مسجّل في المخزون. يجب توريده عبر فاتورة المشتريات أولاً قبل بيعه.
            </p>
            <p className="text-[13px] font-black text-[#1E4D4D] break-words">{manualItemName}</p>
          </div>
          <div className="flex flex-col gap-2 pt-1 box-border">
            {canCreatePurchase && onNavigateToPurchases && (
              <button
                type="button"
                onClick={() => {
                  setIsUnregisteredSaleProductOpen(false);
                  onClose();
                  onNavigateToPurchases();
                }}
                className="w-full h-10 bg-[#1E4D4D] text-white rounded-xl text-[12px] font-bold active:scale-95 transition-all"
              >
                توريد صنف جديد (المشتريات)
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsUnregisteredSaleProductOpen(false)}
              className="w-full h-10 bg-slate-100 text-slate-700 rounded-xl text-[12px] font-bold active:scale-95 transition-all"
            >
              تعديل الاسم / إغلاق
            </button>
          </div>
        </div>
      </Modal>
    </>
  );
};

export default ItemEntryModal;
