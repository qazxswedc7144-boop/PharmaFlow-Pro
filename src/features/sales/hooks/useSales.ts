
import { useState, useMemo, useEffect, useRef, useCallback, KeyboardEvent } from 'react';
import { db } from '@/core/db';
import { PeriodLockEngine } from '@/services/transactions/PeriodLockEngine';
import { Product, InvoiceStatus, InvoiceItem, PaymentStatus, Supplier } from '@/types';
import { useUI, useInventory, useAccounting } from '@/contexts/AppContext';
import { useUIStore } from '@/store/useUIStore';
import { ErrorManager } from '@/core/errors';
import { useSalesStore } from '@/store/useSalesStore';
import { authService } from '@features/auth/services/authService';
import { InvoiceRepository } from '@/database/repositories/invoice.repository';
import { SupplierRepository } from '@/database/repositories/SupplierRepository';
import { findPartnerByNormalizedName } from '@/features/accounting/utils/partnerSearch';
import { priceIntelligenceService } from '@features/inventory/services/priceIntelligenceService';
import { InvoiceWorkflowEngine } from '@features/sales/services/InvoiceWorkflowEngine';
import { ExportService } from '@/services/data/exportService';
import { predictionService } from '@features/ai/services/predictionService';
import { auditLogService } from '@/services/audit/auditLog';
import { useAppNotification } from '@/context/NotificationContext';
import { DraftService } from '@/services/system/DraftService';
import { reportCache } from '@features/reports/services/reportCacheService';
import { ReportEngine } from '@/services/reports/reportEngine';
import { configurationService } from '@/services/config/configurationService';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { TenantSalesPolicyService, type CachedTenantSalesPolicy } from '@features/sales/services/tenantSalesPolicy.service';
import { LocalSalesPricingService, type LocalSalesPricingResult } from '@features/sales/services/localSalesPricing.service';
import { getSalesDraftOperationKey, restoreSalesDraftItems } from '@features/sales/services/salesDraftRecovery.service';
import { generateTransactionUuid } from '@/utils/uuid';
import { normalizeRole } from '@/utils/permissions';
import { shouldRunAutocompleteSearch } from '@/utils/autocomplete';

const DRAFT_KEY = 'pharmaflow_sales_draft';

export const useSales = (onNavigate?: (view: string, params?: Record<string, unknown>) => void) => {
  const { addToast, currency, refreshGlobal } = useUI();
  const { showNotification } = useAppNotification();
  const { addInvoice, customers } = useAccounting();
  const { products } = useInventory();
  const { setEditingInvoiceId, editingInvoiceId } = useSalesStore();
  const { systemStatus } = useUIStore();
  const isRecovery = systemStatus === 'RECOVERY_MODE';
  
  const user = authService.getCurrentUser();
  const normalizedRole = normalizeRole(user?.Role || (user as { role?: string } | null)?.role);
  const isAdmin = ['admin', 'tenant_admin', 'owner', 'platform_owner'].includes(normalizedRole);
  
  const [items, setItems] = useState<InvoiceItem[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [isAutoSaving, setIsAutoSaving] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [savePhase, setSavePhase] = useState<'idle' | 'saving' | 'failed'>('idle');
  const [isAdding, setIsAdding] = useState(false);
  const [isDuplicate, setIsDuplicate] = useState(false);
  const [hasDependencies, setHasDependencies] = useState(false);
  
  const [salesPolicy, setSalesPolicy] = useState<CachedTenantSalesPolicy | null>(null);
  const [salesPolicyError, setSalesPolicyError] = useState<string | null>(null);
  const [isSalesPolicyLoading, setIsSalesPolicyLoading] = useState(true);
  const [salesPolicyReloadToken, setSalesPolicyReloadToken] = useState(0);
  const retrySalesPolicy = useCallback(() => setSalesPolicyReloadToken(value => value + 1), []);
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);
  const [manualItemName, setManualItemName] = useState<string>('');
  const [tempQty, setTempQty] = useState<number | string>('');
  const [tempPrice, setTempPrice] = useState<number | string>('');
  const [selectedIndex, setSelectedIndex] = useState(-1);
  
  const [tempExpiry, setTempExpiry] = useState<string>('');
  const [tempNote, setTempNote] = useState<string>('');
  const [categoryName, setCategoryName] = useState<string>('');
  const [showSearchDropdown, setShowSearchDropdown] = useState(false);
  const [isDetailModalOpen, setIsDetailModalOpen] = useState(false);
  const [isConfirmSaveOpen, setIsConfirmSaveOpen] = useState(false);
  const [isAdjustmentsOpen, setIsAdjustmentsOpen] = useState(false);
  const [isViewerOpen, setIsViewerOpen] = useState(false);
  const [saveSuccessData, setSaveSuccessData] = useState<{
    invoiceNumber: string;
    totalAmount: number;
    type: 'SALE' | 'PURCHASE';
    date?: string;
    partnerName?: string;
    accountingStatus?: string;
    inventoryStatus?: string;
    balanceStatus?: string;
  } | null>(null);

  const [isRecoveryModalOpen, setIsRecoveryModalOpen] = useState(false);
  const [recoveryDraftData, setRecoveryDraftData] = useState<any>(null);

  const [customerSearchTerm, setCustomerSearchTerm] = useState('');
  const [showCustomerDropdown, setShowCustomerDropdown] = useState(false);
  const [isAddCustomerModalOpen, setIsAddCustomerModalOpen] = useState(false);
  const [newCustomerName, setNewCustomerName] = useState('');

  const [filteredProducts, setFilteredProducts] = useState<Product[]>([]);
  const [filteredCustomers, setFilteredCustomers] = useState<Supplier[]>([]);
  const [selectedCustomerIndex, setSelectedCustomerIndex] = useState(-1);
  const [isSearchingCustomers, setIsSearchingCustomers] = useState(false);

  const itemNameInputRef = useRef<HTMLInputElement>(null);
  const qtyInputRef = useRef<HTMLInputElement>(null);
  const priceInputRef = useRef<HTMLInputElement>(null);
  const expiryInputRef = useRef<HTMLInputElement>(null);
  const noteInputRef = useRef<HTMLInputElement>(null);
  const categoryInputRef = useRef<HTMLSelectElement>(null);
  const currentOperationRef = useRef<string | null>(null);
  const isSavingRef = useRef(false);

  const [header, setHeader] = useState({ 
    invoice_number: '', customer_id: '', payment_method: 'Cash',
    status: 'DRAFT' as InvoiceStatus, payment_status: 'Unpaid' as PaymentStatus,
    date: new Date().toISOString().split('T')[0], isReturn: false,
    notes: '', warehouse: '', attachment: ''
  });

  const resetInvoiceState = useCallback(async () => {
    try {
      const nextNum = await InvoiceRepository.generateInvoiceNumber();
      setHeader({
        invoice_number: nextNum,
        customer_id: '',
        payment_method: 'Cash',
        status: 'DRAFT',
        payment_status: 'Unpaid',
        date: new Date().toISOString().split('T')[0],
        isReturn: false,
        notes: '',
        warehouse: '',
        attachment: ''
      });
      setItems([]);
      currentOperationRef.current = null;
      setSalesPolicyError(null);
      setCustomerSearchTerm('');
      setEditingInvoiceId(null);
    } catch (e) {
      console.error("resetInvoiceState failed:", e);
    }
  }, [setEditingInvoiceId]);

  // Smart Prediction for Products
  useEffect(() => {
    const timer = setTimeout(() => {
      (async () => {
        try {
          if (manualItemName.trim()) {
            const results = await predictionService.searchProducts(manualItemName);
            // Filter products that exist in inventory with stock > 0
            setFilteredProducts(results.filter(p => (p.StockQuantity || 0) > 0));
          } else {
            setFilteredProducts([]);
          }
        } catch (e) {
          console.error("Product prediction failed:", e);
        }
      })().catch(err => console.error("[predictionService] Fatal:", err));
    }, 300);
    return () => clearTimeout(timer);
  }, [manualItemName]);

  // Smart Prediction for Customers from Dexie directly
  useEffect(() => {
    const timer = setTimeout(() => {
      (async () => {
        const term = customerSearchTerm.trim();
        if (!shouldRunAutocompleteSearch(term)) {
          setFilteredCustomers([]);
          return;
        }

        setIsSearchingCustomers(true);
        try {
          const results = await SupplierRepository.searchCustomers(term);

          setFilteredCustomers(results);
        } catch (err) {
          console.error('Error searching customers:', err);
          try {
            // Fallback to local search
            const localResults = await predictionService.searchCustomers(term);
            setFilteredCustomers(localResults);
          } catch (e2) {
            console.error("Fallback search also failed:", e2);
          }
        } finally {
          setIsSearchingCustomers(false);
        }
      })().catch(err => console.error("[CustomerSearch] Fatal:", err));
    }, 400);

    return () => clearTimeout(timer);
  }, [customerSearchTerm]);

  // 1. Mount Effect: Check for unsaved local and database drafts for sales
  const draftPromptCheckedRef = useRef(false);
  useEffect(() => {
    if (editingInvoiceId) return;

    const checkDraft = async () => {
      if (draftPromptCheckedRef.current) return;
      draftPromptCheckedRef.current = true;
      try {
        const unfinished = await DraftService.getUnfinishedInvoiceDraft('SALE');
        if (unfinished) {
          setRecoveryDraftData(unfinished);
          setIsRecoveryModalOpen(true);
        } else {
          const hasSavedDraft = await DraftService.hasDraft('sales');
          if (hasSavedDraft) {
            const draft = await DraftService.getDraft('sales');
            if (draft && draft.items && draft.items.length > 0) {
              setRecoveryDraftData(draft);
              setIsRecoveryModalOpen(true);
            }
          }
        }
      } catch (err) {
        console.error('Failed to load sales draft recovery status:', err);
      }
    };
    checkDraft().catch(e => console.error("checkDraft error:", e));
  }, [editingInvoiceId]);

  const restoreDraft = useCallback(async () => {
    if (!recoveryDraftData) return;
    try {
      const data = recoveryDraftData.totals?.header ? recoveryDraftData.totals : (recoveryDraftData.payload || recoveryDraftData);
      if (data) {
        // Legacy adjData/totals are intentionally excluded. Restore catalog
        // references only; pricing is recalculated by LocalSalesPricingService.
        const restoredItems = await restoreSalesDraftItems(recoveryDraftData, (productId) => db.products.get(productId));
        if (data.header) setHeader(data.header);
        currentOperationRef.current = getSalesDraftOperationKey(recoveryDraftData);
        setItems(restoredItems);
        const partnerName = recoveryDraftData.partner?.partnerName || data.partner?.partnerName;
        if (partnerName) setCustomerSearchTerm(partnerName);
      }
      addToast("تمت استعادة المسودة وإعادة تسعيرها وفق سياسة المؤسسة 💾", "success");
      setIsRecoveryModalOpen(false);
      setRecoveryDraftData(null);
    } catch (error: any) {
      console.error('[SalesDraft] Safe restore rejected:', error);
      addToast('تعذر استعادة المسودة: يوجد صنف دون مرجع أو سعر صالح في المخزون.', 'error');
    }
  }, [recoveryDraftData, addToast]);

  const discardDraft = useCallback(async () => {
    try {
      if (recoveryDraftData?.draftId) {
        await DraftService.clearInvoiceDraft(recoveryDraftData.draftId);
      }
      await DraftService.clearDraft('sales');
      const unfinished = await DraftService.getUnfinishedInvoiceDraft('SALE');
      if (unfinished?.draftId) {
        await DraftService.clearInvoiceDraft(unfinished.draftId);
      }
      addToast("تم حذف المسودة القديمة وبدء قيد جديد", "info");
      await resetInvoiceState();
    } catch (e) {
      console.error("discardDraft failed:", e);
    } finally {
      setIsRecoveryModalOpen(false);
      setRecoveryDraftData(null);
    }
  }, [addToast, resetInvoiceState, recoveryDraftData]);

  const handleCustomerSearch = useCallback((val: string) => {
    setCustomerSearchTerm(val);
    setShowCustomerDropdown(true);
    setSelectedCustomerIndex(-1);
  }, []);

  const handleCustomerKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedCustomerIndex(prev => Math.min(prev + 1, filteredCustomers.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedCustomerIndex(prev => Math.max(prev - 1, -1));
    } else if (e.key === 'Enter') {
      if (selectedCustomerIndex >= 0) {
        e.preventDefault();
        const found = filteredCustomers[selectedCustomerIndex];
        if (found) selectCustomer(found);
      }
    } else if (e.key === 'Escape') {
      setShowCustomerDropdown(false);
      setSelectedCustomerIndex(-1);
    }
  }, [filteredCustomers, selectedCustomerIndex]);

  const selectCustomer = useCallback((c: Supplier) => {
    setHeader(prev => ({ ...prev, customer_id: c.id }));
    setCustomerSearchTerm(c.Supplier_Name || c.name || '');
    setShowCustomerDropdown(false);
  }, []);

  const handleCustomerBlur = useCallback(() => {
    setTimeout(() => {
      setShowCustomerDropdown(false);
      if (!customerSearchTerm) return;
      const trustedSession = TokenProvider.getCurrentSession();
      const tenantId = String(trustedSession.tenantId || '').trim();
      if (!trustedSession.isAuthenticated || !tenantId) {
        addToast('تعذر التحقق من المؤسسة والفرع الحاليين؛ لم يتم اختيار أو إنشاء عميل.', 'error');
        return;
      }
      const branchId = typeof trustedSession.branchId === 'string' ? trustedSession.branchId.trim() : '';
      const scopedCustomers = customers.filter(c =>
        (c as any).tenantId === tenantId &&
        (!(c as any).branchId || (Boolean(branchId) && (c as any).branchId === branchId))
      );
      const exactMatch = findPartnerByNormalizedName(scopedCustomers as any[], customerSearchTerm);
      if (exactMatch.status === 'ambiguous') {
        addToast('يوجد أكثر من عميل بالاسم نفسه مع بيانات تعريفية مختلفة. راجع السجلات قبل الاختيار.', 'error');
        return;
      }
      if (exactMatch.status === 'matched') {
        selectCustomer(exactMatch.partner as Supplier);
        return;
      }
      setNewCustomerName(customerSearchTerm);
      setIsAddCustomerModalOpen(true);
    }, 200);
  }, [customerSearchTerm, customers, selectCustomer, addToast]);

  const confirmAddCustomer = useCallback(async () => {
    try {
      const newCus = {
        id: '',
        Supplier_ID: '',
        Customer_ID: '',
        Supplier_Name: newCustomerName,
        Customer_Name: newCustomerName,
        Phone: '',
        Address: '',
        balance: 0,
        openingBalance: 0,
        Is_Active: true,
        Created_At: new Date().toISOString()
      } as Supplier;
      const savedId = await SupplierRepository.save(newCus, 'C');
      await refreshGlobal();
      setHeader(prev => ({ ...prev, customer_id: savedId }));
      setCustomerSearchTerm(newCustomerName);
      setIsAddCustomerModalOpen(false);
      addToast(`تم ربط العميل ${newCustomerName} بنجاح`, "success");
    } catch (error) {
      console.error("Failed to add customer", error);
      addToast(error instanceof Error && error.message.includes('PARTNER_NAME_AMBIGUOUS')
        ? 'اسم العميل ملتبس؛ لم يتم إنشاء سجل جديد أو تغيير بيانات الفاتورة.'
        : "فشل في إضافة العميل؛ بقيت بيانات الفاتورة كما هي.", "error");
    }
  }, [newCustomerName, refreshGlobal, addToast]);
  const cancelAddCustomer = useCallback(() => {
    setIsAddCustomerModalOpen(false);
    setCustomerSearchTerm('');
    setHeader(prev => ({ ...prev, customer_id: '' }));
  }, []);

  const [isPeriodLockedStatus, setIsPeriodLockedStatus] = useState(false);
  
  useEffect(() => {
    const checkLock = async () => {
      try {
        const locked = await PeriodLockEngine.isPeriodLocked(header.date || "");
        setIsPeriodLockedStatus(locked);
      } catch (e) {
        // Draft editing remains available offline; authoritative posting still fails closed on the server.
        setIsPeriodLockedStatus(typeof navigator === 'undefined' || navigator.onLine !== false);
        console.error("checkLock failed:", e);
      }
    };
    checkLock().catch(e => console.error("[useSales] checkLock fatal error:", e));
  }, [header.date]);

  const isLocked = useMemo(() => {
    const isWorkflowLocked = InvoiceWorkflowEngine.isLocked(header.status);
    const isPeriodLocked = isPeriodLockedStatus && !isAdmin;
    return isWorkflowLocked || isPeriodLocked || hasDependencies;
  }, [header.status, isPeriodLockedStatus, isAdmin, hasDependencies]);

  useEffect(() => {
    const init = async () => {
      try {
        if (editingInvoiceId) {
          const inv = await InvoiceRepository.getUnifiedInvoice(editingInvoiceId);
          const deps = await InvoiceRepository.checkHasDependencies(editingInvoiceId, 'SALE');
          setHasDependencies(deps);

          if (inv) {
            const i = inv as any;
            const h = {
              invoice_number: String(i.invoiceNumber || i.id || ''),
              customer_id: String(i.partnerId || i.customerId || ''),
              payment_method: String(i.paymentStatus || 'Cash'),
              status: (i.documentStatus || 'DRAFT') as InvoiceStatus,
              payment_status: (i.financialStatus || 'Unpaid') as PaymentStatus,
              date: String(i.date || '').split('T')[0],
              isReturn: Boolean(i.isReturn),
              notes: String(i.notes || ''),
              attachment: String(i.attachment || ''),
              warehouse: String(i.warehouse || '')
            };
            setHeader(h);
            setItems(i.items || []);
            return;
          }
        } else {
          // RULE: everything empty, ONLY invoice_number is auto-filled
          await resetInvoiceState();
        }
      } catch (e) {
        console.error("Init useSales failed:", e);
      }
    };
    init().catch(e => console.error("[useSales] Init failed:", e));
  }, [editingInvoiceId, resetInvoiceState]);

  useEffect(() => {
    if (header.invoice_number) {
      InvoiceRepository.isNumberDuplicate(header.invoice_number, 'SALE', editingInvoiceId)
        .then(setIsDuplicate)
        .catch(e => console.error("isDuplicate check failed:", e));
    }
  }, [header.invoice_number, editingInvoiceId]);

  useEffect(() => {
    let active = true;
    const loadPolicy = async () => {
      setIsSalesPolicyLoading(true);
      setSalesPolicyError(null);
      try {
        const session = TokenProvider.getCurrentSession();
        if (!session.isAuthenticated || !session.tenantId) {
          throw new Error('TRUSTED_TENANT_CONTEXT_REQUIRED');
        }
        const policy = await TenantSalesPolicyService.getForTenant(session.tenantId);
        if (!active || policy.tenantId !== session.tenantId) return;
        setSalesPolicy(policy);
      } catch (error: any) {
        if (active) {
          setSalesPolicy(null);
          setSalesPolicyError(error?.message || 'SALES_POLICY_UNAVAILABLE');
        }
      } finally {
        if (active) setIsSalesPolicyLoading(false);
      }
    };
    void loadPolicy();
    return () => { active = false; };
  }, [salesPolicyReloadToken]);

  const pricingState = useMemo(() => {
    if (items.length === 0) return { result: null as LocalSalesPricingResult | null, error: null as string | null };
    if (!salesPolicy) return { result: null as LocalSalesPricingResult | null, error: salesPolicyError || 'SALES_POLICY_UNAVAILABLE' };
    try {
      const pricedItems = items.map((item: any) => {
        const productId = item.product_id || item.productId;
        const product = productId ? products.find((p: any) => p.id === productId) : undefined;
        const linePrice = Number(item.price ?? item.unitPrice);
        if (!productId || !product) {
          throw new Error('LOCAL_PRODUCT_REFERENCE_UNAVAILABLE');
        }
        if (!Number.isFinite(linePrice) || linePrice < 0) {
          throw new Error('INVALID_SALE_LINE_PRICE');
        }
        // The invoice line price is the posted price. It may be manually
        // overridden in ItemEntryModal and must not be replaced by catalog price.
        return { price: String(linePrice), qty: Number(item.qty ?? item.quantity) };
      });
      return {
        result: LocalSalesPricingService.calculate(pricedItems, salesPolicy, 0),
        error: null
      };
    } catch (error: any) {
      return { result: null, error: error?.message || 'SALES_PRICING_FAILED' };
    }
  }, [items, products, salesPolicy, salesPolicyError]);

  const vTotalSum = useMemo(
    () => pricingState.result ? Number(pricingState.result.totalAmount) : 0,
    [pricingState.result]
  );

  // 2. Smart Auto Save Draft Engine (Task 5 / Phase 5.2.5-C)
  // Backup Interval: Auto-save draft every 5 seconds
  useEffect(() => {
    if (editingInvoiceId) return;

    const interval = setInterval(async () => {
      if (items.length === 0 && !header.customer_id && !header.notes) {
        return;
      }
      try {
        const partner = customers.find(c => c.id === header.customer_id);
        const partnerName = partner ? partner.Supplier_Name : '';
        await DraftService.saveInvoiceDraft('sales_draft_current', 'SALE', items, {
          subtotal: vTotalSum,
          header,
          partner: { partnerName },
          transactionUuid: currentOperationRef.current || undefined
        });
      } catch (e) {
        console.error("Interval auto-save failed:", e);
      }
    }, 5000);

    return () => clearInterval(interval);
  }, [items, header, vTotalSum, editingInvoiceId, customers]);

  // Immediate save on specific changes: Add Item, Remove Item, Change Qty/Price, Change Customer, Change Notes
  const prevItemsRef = useRef<InvoiceItem[]>(items);
  const prevCustomerIdRef = useRef<string>(header.customer_id);
  const prevNotesRef = useRef<string>(header.notes);


  useEffect(() => {
    if (editingInvoiceId) return;
    if (items.length === 0 && !header.customer_id && !header.notes) {
      return;
    }

    const itemsChanged = JSON.stringify(items) !== JSON.stringify(prevItemsRef.current);
    const customerChanged = header.customer_id !== prevCustomerIdRef.current;
    const notesChanged = header.notes !== prevNotesRef.current;
    if (itemsChanged || customerChanged || notesChanged) {
      prevItemsRef.current = items;
      prevCustomerIdRef.current = header.customer_id;
      prevNotesRef.current = header.notes;

      const triggerImmediateSave = async () => {
        try {
          const partner = customers.find(c => c.id === header.customer_id);
          const partnerName = partner ? partner.Supplier_Name : '';
          await DraftService.saveInvoiceDraft('sales_draft_current', 'SALE', items, {
            subtotal: vTotalSum,
            header,
            partner: { partnerName },
            transactionUuid: currentOperationRef.current || undefined
          });
        } catch (e) {
          console.error("Immediate change-triggered auto-save failed:", e);
        }
      };
      triggerImmediateSave().catch(e => console.error("Immediate save error:", e));
    }
  }, [items, header, vTotalSum, editingInvoiceId, customers]);

  const persistToDB = useCallback(async () => {
    try {
      const isPeriodLocked = isPeriodLockedStatus && !isAdmin;
      if (isPeriodLocked || isDuplicate || !salesPolicy || !pricingState.result || pricingState.error) return;
      
      setIsAutoSaving(true);
      
      if (isLocked) {
        if (editingInvoiceId) {
          await db.updateSaleNotes(editingInvoiceId, header.notes);
          await db.updateSaleAttachment(editingInvoiceId, header.attachment || '');
        }
      } else if (header.status === 'DRAFT' || header.status === 'DRAFT_EDIT') {
        if (items.length > 0) {
          await addInvoice({
            type: 'SALE',
            payload: { 
              customerId: header.customer_id, 
              items, 
              total: vTotalSum, 
              invoiceNumber: header.invoice_number,
              invoiceId: header.invoice_number,
              id: editingInvoiceId || undefined,
              notes: header.notes,
              attachment: header.attachment
            },
            options: { 
              isCash: header.payment_method === 'Cash', 
              paymentStatus: header.payment_method === 'Cash' ? 'Cash' : 'Credit',
              isReturn: header.isReturn, 
              currency,
              invoiceStatus: header.status,
              date: header.date
            }
          });
        }
      }
    } catch (e) {
      console.error("Auto-persist failed:", e);
    } finally {
      setIsAutoSaving(false);
    }
  }, [header, items, vTotalSum, isDuplicate, isAdmin, isLocked, isPeriodLockedStatus, editingInvoiceId, currency, salesPolicy, pricingState]);

  const selectProduct = useCallback(async (p: Product) => {
    try {
      setSelectedProduct(p);
      setManualItemName(p.Name || p.name);
      setCategoryName(p.categoryName || (p as any).category || '');
      setTempExpiry(p.ExpiryDate || p.expiryDate || '');
      // Match SalesWorkflow: product.price is the authoritative sale price.
      // Price intelligence remains advisory and must not alter the posted preview.
      await priceIntelligenceService.getSuggestedPrice(p.id, 'SALE', header.customer_id).catch(() => null);
      if (p.price === undefined || p.price === null) throw new Error('LOCAL_PRODUCT_PRICE_UNAVAILABLE');
      setTempPrice(Number(p.price));
      setTempQty(1);
      
      if ((p.StockQuantity || p.stock) !== undefined) {
        const stock = p.StockQuantity || p.stock || 0;
        addToast(`المخزون المتاح: ${stock}`, stock > 0 ? "info" : "error");
      }
      
      setShowSearchDropdown(false);
      setIsDetailModalOpen(true);
    } catch (e) {
      console.error("selectProduct failed:", e);
    }
  }, [header.customer_id, addToast, setCategoryName, setTempExpiry, setTempPrice, setTempQty, setSelectedProduct, setIsDetailModalOpen]);

  const finalizeItemAdd = useCallback(async (closeModal = true) => {
    try {
      if (isLocked) return;
      const name = manualItemName.trim();
      if (!name) return;
      
      setIsAdding(true);
      // Snappy feedback: use small timeout and then optimistic update
      await new Promise(resolve => setTimeout(resolve, 300));

      let prod = selectedProduct;
      if (!prod || (prod.Name || prod.name || '').toLowerCase() !== name.toLowerCase()) {
        prod = products.find(p => (p.Name || p.name || '').toLowerCase() === name.toLowerCase()) || null;
      }
      
      const qtyVal = typeof tempQty === 'number' ? tempQty : Number(tempQty) || 1;
      const authoritativePrice = prod?.price;
      if (!prod?.id || authoritativePrice === undefined || authoritativePrice === null) {
        throw new Error('LOCAL_PRODUCT_PRICE_UNAVAILABLE');
      }
      const priceVal = Number(authoritativePrice);

      const expiryCandidate = tempExpiry.trim() ? tempExpiry : (prod?.ExpiryDate || prod?.expiryDate);
      const expiryValue = typeof expiryCandidate === 'string' && !expiryCandidate.trim()
        ? undefined
        : expiryCandidate;
      const newItem: any = {
        id: db.generateId('SALE_DET'), parent_id: header.invoice_number,
        product_id: prod?.id || db.generateId('NEW'),
        name: prod?.Name || name, 
        price: priceVal, 
        qty: qtyVal,
        sum: qtyVal * priceVal, 
        row_order: items.length + 1,
        expiryDate: expiryValue,
        category: categoryName || prod?.categoryName || (prod as any)?.category || '',
        notes: tempNote
      };
      setItems(prev => [...prev, newItem]);
      
      if (closeModal) {
        setIsDetailModalOpen(false);
        setManualItemName(''); setTempQty(''); setTempPrice(''); setTempExpiry(''); setTempNote(''); setSelectedProduct(null);
        setSelectedIndex(-1);
        setShowSearchDropdown(false);
        itemNameInputRef.current?.focus();
      } else {
        setManualItemName(''); setTempQty(''); setTempPrice(''); setTempExpiry(''); setTempNote(''); setSelectedProduct(null);
        itemNameInputRef.current?.focus();
      }
      
      setIsAdding(false);
      addToast("تمت إضافة الصنف ✅", "success");
    } catch (e) {
      console.error("finalizeItemAdd failed:", e);
      setIsAdding(false);
    }
  }, [isLocked, manualItemName, selectedProduct, products, items.length, header.invoice_number, tempPrice, tempQty, tempExpiry, tempNote, addToast]);

  const handleSearchKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex(prev => Math.min(prev + 1, filteredProducts.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex(prev => Math.max(prev - 1, -1));
    } else if (e.key === 'Enter') {
      if (selectedIndex >= 0) {
        e.preventDefault();
        const pToSelect = filteredProducts[selectedIndex];
        if (pToSelect) {
          selectProduct(pToSelect);
        }
      } else if (manualItemName) {
        e.preventDefault();
        qtyInputRef.current?.focus();
      }
    } else if (e.key === 'Escape') {
      setShowSearchDropdown(false);
      setSelectedIndex(-1);
    }
  }, [filteredProducts, selectedIndex, selectProduct, manualItemName]);

  const updateItem = useCallback((id: string, field: keyof InvoiceItem, val: unknown) => {
    if (isLocked) return;
    setItems(prev => prev.map(item => {
      if (item.id === id) {
        const next = { ...item, [field]: val };
        const q = typeof next.qty === 'number' ? next.qty : parseFloat(String(next.qty)) || 0;
        const p = typeof next.price === 'number' ? next.price : parseFloat(String(next.price)) || 0;
        next.sum = q * p;
        return next;
      }
      return item;
    }));
  }, [isLocked]);

  const removeItem = useCallback((id: string) => {
    if (isLocked) return;
    setItems(prev => prev.filter(item => item.id !== id));
  }, [isLocked]);

  const handlePost = useCallback(async () => {
    // A ref lock closes the same-tick/double-click window before React can rerender.
    if (isSavingRef.current || savePhase === 'saving') return;
    if (items.length === 0 || isLocked || isDuplicate || !salesPolicy || !pricingState.result || pricingState.error) {
      addToast('تعذر الحفظ: سياسة التسعير أو سعر أحد الأصناف غير متاح.', 'error');
      return;
    }

    isSavingRef.current = true;
    setIsSaving(true);
    setSavePhase('saving');
    showNotification('⌛ جاري حفظ وترحيل الفاتورة...', 'info');
    addToast("جاري الحفظ والمزامنة... ⏳", "info");

    try {
      // Retain one operation key across retries until this invoice is committed
      // and reset. This lets the workflow replay an already-committed request safely.
      if (!currentOperationRef.current) {
        currentOperationRef.current = generateTransactionUuid('SALE');
      }
      const requestUuid = currentOperationRef.current;
      // Persist the operation key and the exact current invoice snapshot before
      // dispatch. If the app closes after a commit but before the response, the
      // next launch can retry with the same key and payload.
      const draftPartner = customers.find(c => c.id === header.customer_id);
      await DraftService.saveInvoiceDraft('sales_draft_current', 'SALE', items, {
        subtotal: vTotalSum,
        header,
        partner: { partnerName: draftPartner ? draftPartner.Supplier_Name : '' },
        transactionUuid: requestUuid
      });
      // Credit sales and credit sales returns are both posted immediately.
      // Credit/UNPAID remains the payment state; only cash flows through determineNextStatus.
      const isCredit = header.payment_method === 'Credit';
      const nextStatus = isCredit
        ? 'POSTED'
        : InvoiceWorkflowEngine.determineNextStatus(
            vTotalSum,
            header.payment_method === 'Cash' ? vTotalSum : 0,
            'PENDING'
          );

      const res = await addInvoice({
        type: 'SALE',
        payload: {
          customerId: header.customer_id,
          items,
          total: vTotalSum,
          invoiceNumber: header.invoice_number,
          invoiceId: header.invoice_number,
          id: editingInvoiceId || undefined,
          transactionUuid: requestUuid,
          notes: header.notes,
          attachment: header.attachment,
          date: header.date
        },
        options: {
          isCash: header.payment_method === 'Cash',
          paymentStatus: header.payment_method === 'Cash' ? 'Cash' : 'Credit',
          invoiceStatus: nextStatus,
          isReturn: header.isReturn,
          currency,
          date: header.date
        }
      });

      if (!res?.success) {
        // A resolved workflow failure is not a committed sale. Keep the draft
        // and operation key intact so the user can safely retry the same request.
        setSavePhase('failed');
        const failureMessage =
          typeof (res as { error?: unknown } | null)?.error === 'string'
            ? (res as { error: string }).error
            : 'تعذر حفظ فاتورة المبيعات. يمكنك إعادة المحاولة.';
        showNotification('❌ تعذر حفظ فاتورة المبيعات', 'error');
        addToast(failureMessage, 'error');
        return;
      }

      if (res?.success) {
        setSavePhase('idle');
        // The local transaction (including inventory, ledger, queue and outbox)
        // has committed. Never hold the success path on projections/provider reloads.
        showNotification("Invoice Saved Successfully\nReturning to Dashboard...", 'success', 1000);
        addToast("Invoice Saved Successfully\nReturning to Dashboard...", "success");

        const postCommitWarnings: string[] = [];
        const runPostCommitTask = async (name: string, task: () => Promise<unknown> | unknown) => {
          try {
            await task();
          } catch (postCommitError) {
            console.warn(`[useSales] Post-commit task failed (${name}):`, postCommitError);
            postCommitWarnings.push(name);
          }
        };

        // These are secondary projections. Their failures must never turn a
        // committed sale into an apparent save failure.
        await runPostCommitTask('report-cache-purge', () => reportCache.purge());
        await runPostCommitTask('data-version-increment', () => db.incrementDataVersion());
        await runPostCommitTask('report-refresh-schedule', () => ReportEngine.scheduleRefreshInBackground());
        void Promise.resolve()
          .then(() => refreshGlobal())
          .catch((refreshError: unknown) => {
            console.warn('[useSales] Background provider refresh failed:', refreshError);
            showNotification('تم حفظ الفاتورة، لكن تعذر تحديث بعض بيانات الشاشة. أعد تحديث الصفحة عند الحاجة.', 'warning');
          });

        await runPostCommitTask('audit-log', () =>
          auditLogService.logSale(res.refId || editingInvoiceId || header.invoice_number, `Sale created: ${header.invoice_number}`, { items, total: vTotalSum })
        );
        configurationService.delete(DRAFT_KEY).catch(() => {});

        const partner = customers.find(c => c.id === header.customer_id);
        const partnerName = partner ? partner.Supplier_Name : 'عميل مبيعات كاشير عام';
        await runPostCommitTask('draft-cleanup', async () => {
          await DraftService.clearInvoiceDraft('sales_draft_current');
          await DraftService.clearDraft('sales');
        });

        if (res.syncStatus === 'FAILED') {
          showNotification('تم حفظ الفاتورة محلياً، لكن فشلت المزامنة. ستتم المحاولة لاحقاً.', 'warning');
        } else if (postCommitWarnings.length > 0) {
          showNotification('تم حفظ الفاتورة، لكن بعض تحديثات ما بعد الحفظ لم تكتمل.', 'warning');
        }

        setSaveSuccessData({
          invoiceNumber: header.invoice_number,
          totalAmount: vTotalSum,
          type: 'SALE',
          date: header.date,
          partnerName,
          accountingStatus: header.payment_method === 'Cash'
            ? header.isReturn ? 'ترحيل المرتجع النقدي بالقيد المزدوج' : 'ترحيل فوري بالقيد المزدوج'
            : header.isReturn ? 'عكس الذمم المدينة بالقيد المزدوج' : 'ذمم مدينة مرحلة',
          inventoryStatus: header.isReturn ? 'تمت إعادة الوحدات إلى المخزون' : 'تم فك تجميد الوحدات وصرفها',
          balanceStatus: isCredit
            ? header.isReturn
              ? 'تم عكس رصيد العميل في الذمم المدينة دون حركة نقدية في الصندوق'
              : 'رُحّلت إلى الذمم المدينة دون حركة نقدية في صندوق الكاشير'
            : header.isReturn
              ? 'تم رد المبلغ عبر حركة خرج في صندوق الكاشير'
              : 'محدث بالكامل (صندوق كاشير)'
        });

        setEditingInvoiceId(null);
        await resetInvoiceState();

        setTimeout(() => {
          try {
            onNavigate?.('dashboard');
          } catch {
            window.location.hash = '#/dashboard';
          }
        }, 1000);
      }
    } catch (err: unknown) {
      setSavePhase('failed');
      const normalized = ErrorManager.handleError(err, { module: 'SALES', action: 'SAVE_SALE', showToast: false });
      showNotification('❌ تعذر حفظ فاتورة المبيعات', 'error');
      addToast(normalized.arabicMessage, 'error');
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [items, isLocked, isDuplicate, savePhase, vTotalSum, header, editingInvoiceId, currency, addInvoice, addToast, onNavigate, setEditingInvoiceId, showNotification, salesPolicy, pricingState, refreshGlobal, customers, resetInvoiceState]);

  const getStatusLabel = (status: string) => {
    switch(status) {
      case 'Draft': return 'مسودة 📝';
      case 'Saved': return 'مرحلة (مفتوحة) ✅';
      case 'PartiallyPaid': return 'سداد جزئي 💸';
      case 'Paid': return 'تم السداد 💰';
      case 'Cancelled': return 'ملغاة 🚫';
      case 'Returned': return 'مرتجع 🔄';
      default: return status;
    }
  };

  const handleExport = () => {
    ExportService.exportToExcel(items, `SALE_${Date.now()}`, ['name', 'qty', 'price', 'sum']);
  };

  const printData = useMemo(() => ({
    invoiceId: header.invoice_number,
    items,
    finalTotal: vTotalSum
  }), [header.invoice_number, items, vTotalSum]);

  return {
    items, setItems,
    searchTerm, setSearchTerm,
    isAutoSaving,
    isSaving,
    isAdding,
    isDuplicate,
    hasDependencies,
    salesPolicy,
    salesPolicyError,
    isSalesPolicyLoading,
    retrySalesPolicy,
    pricingResult: pricingState.result,
    pricingError: pricingState.error,
    selectedProduct, setSelectedProduct,
    manualItemName, setManualItemName,
    tempQty, setTempQty,
    tempPrice, setTempPrice,
    selectedIndex, setSelectedIndex,
    tempExpiry, setTempExpiry,
    tempNote, setTempNote,
    showSearchDropdown, setShowSearchDropdown,
    isDetailModalOpen, setIsDetailModalOpen,
    isConfirmSaveOpen, setIsConfirmSaveOpen,
    isAdjustmentsOpen, setIsAdjustmentsOpen,
    isViewerOpen, setIsViewerOpen,
    itemNameInputRef,
    qtyInputRef,
    priceInputRef,
    expiryInputRef,
    noteInputRef,
    categoryInputRef,
    header, setHeader,
    isPeriodLockedStatus,
    isLocked,
    vTotalSum,
    persistToDB,
    filteredProducts,
    selectProduct,
    finalizeItemAdd,
    handleSearchKeyDown,
    updateItem,
    removeItem,
    handlePost,
    currency,
    isAdmin,
    categoryName,
    setCategoryName,
    isRecovery,
    getStatusLabel,
    handleExport,
    printData,
    customerSearchTerm, setCustomerSearchTerm,
    showCustomerDropdown, setShowCustomerDropdown,
    isAddCustomerModalOpen, setIsAddCustomerModalOpen,
    newCustomerName, setNewCustomerName,
    filteredCustomers,
    handleCustomerSearch,
    handleCustomerKeyDown,
    selectedCustomerIndex,
    isSearchingCustomers,
    selectCustomer,
    handleCustomerBlur,
    confirmAddCustomer,
    cancelAddCustomer,
    resetInvoiceState,
    customers,
    savePhase,
    setSavePhase,
    saveSuccessData,
    setSaveSuccessData,
    isRecoveryModalOpen,
    setIsRecoveryModalOpen,
    recoveryDraftData,
    restoreDraft,
    discardDraft
  };
};
