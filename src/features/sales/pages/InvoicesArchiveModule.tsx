import { ModuleBackButton } from '@/components/shared/ModuleBackButton';

import React, { useState, useMemo, useEffect, useRef } from 'react';
import { InvoiceRepository } from '@/database/repositories/invoice.repository';
import { db } from '@/core/db';
import { resolveArchivePartnerName } from '@/features/sales/utils/archivePartnerDisplay';
import { resolveArchiveInvoiceDisplayNumber } from '@/features/sales/utils/salesInvoiceNumber';
import { AdjustmentRepository } from '@/database/repositories/AdjustmentRepository';
import { SupplierRepository } from '@/database/repositories/SupplierRepository';
import { useUI } from '@/contexts/AppContext';
import { useAppStore } from '@/hooks/useAppStore';
import { Card, Badge, Modal } from '@/components/shared/SharedUI';
import AdjustmentForm from '@features/inventory/pages/AdjustmentForm';
import { authService } from '@features/auth/services/authService';
import { useAuthStore } from '@/store/authStore';
import { isArchiveAdmin } from '@/features/sales/utils/archiveAdminAccess';
import { PeriodLockEngine } from '@/services/transactions/PeriodLockEngine';
import { transactionOrchestrator } from '@/services/transactions/transactionOrchestrator';
import { 
  Search, Edit3, Tag, History, Filter, Fingerprint,
  Plus, Banknote, Clock, Lock, Ban, Cloud, RefreshCw, CalendarDays, RotateCcw,
  MoreVertical, Printer, Share2, FileSpreadsheet
} from 'lucide-react';
import { ExportService } from '@/services/data/exportService';
import { FixedSizeList as List } from 'react-window';
import type { ArchiveDateFilter } from '@/features/sales/utils/archiveDateFilters';
import { formatDateEN } from '@/utils/dateFormat';
import {
  getArchiveDateValue,
  getArchiveExportDateRange,
  getCurrentYearArchiveRange,
  isArchiveDateWithinRange,
  resolveArchiveDateRange,
  resolveArchiveCurrencyCode,
  toArchiveDateKey
} from '@/features/sales/utils/archiveDateFilters';

export interface ArchiveInvoice {
  id: string;
  entityType: 'SALE' | 'PURCHASE';
  SaleID?: string;
  invoiceNumber?: string;
  invoice_number?: string;
  supplierInvoiceNumber?: string;
  supplier_invoice_number?: string;
  invoiceId?: string;
  purchase_id?: string;
  date?: string;
  Date?: string;
  createdAt?: string | Date;
  created_at?: string;
  Created_At?: string;
  finalTotal?: number;
  FinalTotal?: number;
  totalAmount?: number;
  finalAmount?: number;
  tax?: number;
  is_synced?: number;
  isSynced?: boolean;
  syncStatus?: string;
  payment_status?: string;
  paymentStatus?: string;
  status?: string;
  InvoiceStatus?: string;
  invoiceStatus?: string;
  paidAmount?: number;
  isReturn?: boolean;
  invoiceType?: string;
  [key: string]: unknown;
}

export interface ScopedArchiveLoaderCallbacks {
  onStart: () => void;
  onSuccess: (payload: { invoices: ArchiveInvoice[]; suppliers: any[]; customers: any[] }) => void;
  onError: (message: string) => void;
}

export interface ScopedArchiveLoaderDeps {
  getInvoicesArchive: () => Promise<any[]>;
  getSuppliers: () => Promise<any[]>;
  getCustomers: () => Promise<any[]>;
}

/**
 * Race-safe archive loader that clears previous branch data immediately on scope
 * change, drops stale out-of-order responses via a monotonically increasing
 * request generation counter, and fails closed with an explicit error message.
 */
export function createScopedArchiveLoader(
  deps: ScopedArchiveLoaderDeps,
  callbacks: ScopedArchiveLoaderCallbacks
) {
  let latestRequestId = 0;

  return {
    load: async (scope: { tenantId?: string | null; branchId?: string | null }) => {
      const requestId = ++latestRequestId;
      callbacks.onStart();

      const tenantId = typeof scope.tenantId === 'string' ? scope.tenantId.trim() : '';
      const branchId = typeof scope.branchId === 'string' ? scope.branchId.trim() : '';
      if (!tenantId || !branchId) {
        if (requestId === latestRequestId) {
          callbacks.onError('FAIL_CLOSED: تعذر تحميل الأرشيف لعدم توفر سياق مؤسسة وفرع موثوق.');
        }
        return;
      }

      try {
        const [data, suppliers, customers] = await Promise.all([
          deps.getInvoicesArchive(),
          deps.getSuppliers().catch(() => []),
          deps.getCustomers().catch(() => [])
        ]);

        if (requestId !== latestRequestId) return;
        callbacks.onSuccess({
          invoices: data as unknown as ArchiveInvoice[],
          suppliers,
          customers
        });
      } catch (err: unknown) {
        if (requestId !== latestRequestId) return;
        const message = err instanceof Error && err.message
          ? err.message
          : 'FAIL_CLOSED: تعذر تحميل أرشيف الفواتير لعدم توفر سياق فرع موثوق.';
        callbacks.onError(message);
      }
    },
    cancelPending: () => {
      latestRequestId += 1;
    }
  };
}

export const isArchiveReturnInvoice = (inv: ArchiveInvoice): boolean => {
  const type = String(inv.type || '').toUpperCase();
  return inv.isReturn === true
    || ['RETURN_PURCHASE', 'PURCHASE_RETURN', 'RETURN_SALE', 'SALE_RETURN'].includes(type)
    || String(inv.invoiceType || '').toLowerCase().includes('return')
    || String(inv.invoiceType || '').includes('مرتجع');
};

export const computeArchiveStats = (
  filteredInvoices: ArchiveInvoice[],
  getInvoiceTotal: (invoice: ArchiveInvoice) => number,
  quickFilter: 'ALL' | 'INVOICES' | 'RETURNS' | 'UNPAID'
) => {
  const returns = filteredInvoices.filter(isArchiveReturnInvoice);
  const invoicesOnly = filteredInvoices.filter(inv => !isArchiveReturnInvoice(inv));
  const unpaidInvoices = invoicesOnly.filter(inv => {
    const paid = Number(inv.paidAmount || 0);
    const total = getInvoiceTotal(inv);
    const status = String(inv.payment_status || inv.paymentStatus || '').toLowerCase();
    return status.includes('unpaid') || status.includes('غير مسدد') || (total > 0 && paid < total);
  });
  const returnsAmount = returns.reduce((sum, inv) => sum + getInvoiceTotal(inv), 0);
  const invoicesAmount = invoicesOnly.reduce((sum, inv) => sum + getInvoiceTotal(inv), 0);
  const unpaidReturnsAmount = returns.reduce((sum, inv) => {
    const status = String(inv.payment_status || inv.paymentStatus || '').trim().toLowerCase();
    const isCashOrPaid = status.includes('cash') || status.includes('نقد') ||
      ['paid', 'مدفوع', 'مدفوعة', 'مدفوع بالكامل', 'مدفوعة بالكامل'].includes(status);
    if (isCashOrPaid) return sum;
    const total = getInvoiceTotal(inv);
    const paid = Number(inv.paidAmount || 0);
    const isCreditOrUnpaid = status.includes('credit') || status.includes('unpaid') ||
      status.includes('غير مسدد') || status.includes('آجل') || status.includes('اجل');
    const isOutstanding = total > 0 && paid < total;
    return isCreditOrUnpaid || isOutstanding
      ? sum + Math.max(0, total - paid)
      : sum;
  }, 0);
  const unpaidInvoicesAmount = unpaidInvoices.reduce(
    (sum, inv) => sum + Math.max(0, getInvoiceTotal(inv) - Number(inv.paidAmount || 0)), 0
  );
  return {
    total: filteredInvoices.length,
    sales: filteredInvoices.filter(inv => inv.entityType === 'SALE').length,
    purchases: filteredInvoices.filter(inv => inv.entityType === 'PURCHASE').length,
    unpaid: unpaidInvoices.length,
    amount: quickFilter === 'RETURNS' ? returnsAmount : invoicesAmount - returnsAmount,
    invoices: invoicesOnly.length,
    returns: returns.length,
    unpaidAmount: Math.max(0, unpaidInvoicesAmount - unpaidReturnsAmount)
  };
};

export const computeArchiveCurrencyTotals = (
  filteredInvoices: ArchiveInvoice[],
  currency: string,
  quickFilter: 'ALL' | 'INVOICES' | 'RETURNS' | 'UNPAID',
  getInvoiceTotal: (invoice: ArchiveInvoice) => number
): Map<string, number> => {
  const totals = new Map<string, number>();
  filteredInvoices.forEach(inv => {
    const isReturn = isArchiveReturnInvoice(inv);
    const sign = quickFilter === 'RETURNS' ? (isReturn ? 1 : 0) : (isReturn ? -1 : 1);
    if (sign === 0) return;
    const code = resolveArchiveCurrencyCode(inv, currency);
    totals.set(code, (totals.get(code) || 0) + sign * getInvoiceTotal(inv));
  });
  return totals;
};

interface InvoicesArchiveModuleProps {
  onNavigate?: (view: string, params?: Record<string, unknown>) => void;
  initialFilter?: 'ALL' | 'SALE' | 'PURCHASE';
  initialSearch?: string;
  initialId?: string;
  lockedScope?: 'SALE' | 'PURCHASE';
}

const InvoicesArchiveModule: React.FC<InvoicesArchiveModuleProps> = ({ 
  onNavigate, 
  initialFilter = 'ALL',
  initialSearch = '',
  initialId = '',
  lockedScope
}) => {
  const { currency, version, refreshGlobal, addToast } = useUI();
  const { setEditingInvoiceId } = useAppStore();
  const user = authService.getCurrentUser();
  const authStoreUser = useAuthStore(state => state.user);
  const authStoreRoles = useAuthStore(state => state.roles);
  const activeTenantId = useAuthStore(state => state.tenantId);
  const activeBranchId = useAuthStore(state => state.branchId);
  const hasPermission = useAuthStore(state => state.hasPermission);
  const isAdmin = isArchiveAdmin([user, authStoreUser], authStoreRoles, hasPermission);
  
  const [searchTerm, setSearchTerm] = useState(initialSearch || initialId || '');
  const [invoices, setInvoices] = useState<ArchiveInvoice[]>([]);
  const [archiveLoadError, setArchiveLoadError] = useState<string | null>(null);
  const archiveLoaderRef = useRef<ReturnType<typeof createScopedArchiveLoader> | null>(null);
  const [archiveSuppliers, setArchiveSuppliers] = useState<any[]>([]);
  const [archiveCustomers, setArchiveCustomers] = useState<any[]>([]);
  const [finalTotals, setFinalTotals] = useState<Record<string, number>>({});
  const [lockedInvoices, setLockedInvoices] = useState<Record<string, boolean>>({});
  const [showFilters, setShowFilters] = useState(false);
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const filterPopoverRef = useRef<HTMLDivElement>(null);
  const [filterPopoverPosition, setFilterPopoverPosition] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const [isDateModalOpen, setIsDateModalOpen] = useState(false);
  const [filterType, setFilterType] = useState<'ALL' | 'SALE' | 'PURCHASE'>(lockedScope || initialFilter);
  const [quickFilter, setQuickFilter] = useState<'ALL' | 'INVOICES' | 'UNPAID' | 'RETURNS'>('ALL');
  const [draftFilterType, setDraftFilterType] = useState<'ALL' | 'SALE' | 'PURCHASE'>(lockedScope || initialFilter);
  const [draftQuickFilter, setDraftQuickFilter] = useState<'ALL' | 'INVOICES' | 'UNPAID' | 'RETURNS'>('ALL');
  const [appliedDateFilter, setAppliedDateFilter] = useState<ArchiveDateFilter | null>(null);
  const [draftDateFilter, setDraftDateFilter] = useState<ArchiveDateFilter | null>(null);
  const [calendarDateFilter, setCalendarDateFilter] = useState<ArchiveDateFilter>({
    basis: 'DOCUMENT', granularity: 'DAY', start: '', end: ''
  });
  const paymentFilter: 'ALL' | 'Cash' | 'Credit' = 'ALL';
  const [sortBy, setSortBy] = useState<'date' | 'total' | 'id'>('date');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [draftSortBy, setDraftSortBy] = useState<'date' | 'total' | 'id'>('date');
  const [draftSortOrder, setDraftSortOrder] = useState<'asc' | 'desc'>('desc');
  
  const [isAdjModalOpen, setIsAdjModalOpen] = useState(false);
  const [isSettlementModalOpen, setIsSettlementModalOpen] = useState(false);
  const [settlementHistory, setSettlementHistory] = useState<any[]>([]);
  const [targetInvoice, setTargetInvoice] = useState<ArchiveInvoice | null>(null);

  const [page, setPage] = useState(1);
  const pageSize = 10;

  const formatArchiveDate = (value: unknown): string => {
    const dateKey = toArchiveDateKey(value);
    return dateKey ? formatDateEN(dateKey) : '—';
  };

  const openDatePicker = () => {
    setCalendarDateFilter(draftDateFilter || {
      basis: 'DOCUMENT',
      granularity: 'DAY',
      start: '',
      end: ''
    });
    setIsDateModalOpen(true);
  };

  useEffect(() => {
    if (!showFilters) {
      setFilterPopoverPosition(null);
      return;
    }

    const updateFilterPopoverPosition = () => {
      const trigger = filterButtonRef.current;
      const popover = filterPopoverRef.current;
      if (!trigger || !popover) return;

      const visualViewport = window.visualViewport;
      const viewportTop = visualViewport?.offsetTop ?? 0;
      const viewportHeight = visualViewport?.height ?? window.innerHeight;
      const viewportWidth = visualViewport?.width ?? window.innerWidth;
      const viewportBottom = viewportTop + viewportHeight;
      const edge = 12;
      const gap = 8;
      const maxHeight = Math.max(160, viewportHeight - edge * 2);
      const triggerRect = trigger.getBoundingClientRect();

      popover.style.maxHeight = `${maxHeight}px`;
      const popoverRect = popover.getBoundingClientRect();
      const fitsAbove = triggerRect.top - popoverRect.height - gap >= viewportTop + edge;
      const preferredTop = fitsAbove
        ? triggerRect.top - popoverRect.height - gap
        : triggerRect.bottom + gap;
      const top = Math.min(
        Math.max(preferredTop, viewportTop + edge),
        viewportBottom - Math.min(popoverRect.height, maxHeight) - edge
      );
      const left = Math.min(
        Math.max(triggerRect.left, edge),
        viewportWidth - popoverRect.width - edge
      );

      setFilterPopoverPosition({ top, left, maxHeight });
    };

    const frame = window.requestAnimationFrame(updateFilterPopoverPosition);
    window.addEventListener('resize', updateFilterPopoverPosition);
    window.addEventListener('scroll', updateFilterPopoverPosition, true);
    window.visualViewport?.addEventListener('resize', updateFilterPopoverPosition);
    window.visualViewport?.addEventListener('scroll', updateFilterPopoverPosition);

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', updateFilterPopoverPosition);
      window.removeEventListener('scroll', updateFilterPopoverPosition, true);
      window.visualViewport?.removeEventListener('resize', updateFilterPopoverPosition);
      window.visualViewport?.removeEventListener('scroll', updateFilterPopoverPosition);
    };
  }, [showFilters]);

  const toggleArchiveFilters = () => {
    if (!showFilters) {
      setDraftFilterType(lockedScope || filterType);
      setDraftQuickFilter(quickFilter);
      setDraftDateFilter(appliedDateFilter);
    }
    setShowFilters(current => !current);
  };

  const applyArchiveFilters = () => {
    setFilterType(lockedScope || draftFilterType);
    setQuickFilter(draftQuickFilter);
    setAppliedDateFilter(draftDateFilter);
    setShowFilters(false);
  };

  const resetDraftArchiveFilters = () => {
    setDraftFilterType(lockedScope || 'ALL');
    setDraftQuickFilter('ALL');
    setDraftDateFilter(null);
  };

  const confirmCalendarRange = () => {
    const range = resolveArchiveDateRange(calendarDateFilter);
    if (!range) {
      addToast('يرجى تحديد تاريخ بداية ونهاية صحيحين، والتأكد أن البداية لا تتجاوز النهاية', 'warning');
      return;
    }
    setDraftDateFilter(calendarDateFilter);
    setIsDateModalOpen(false);
  };

  const openAdvancedSearch = () => {
    setCalendarDateFilter(appliedDateFilter || { basis: 'DOCUMENT', granularity: 'DAY', start: '', end: '' });
    setDraftSortBy(sortBy);
    setDraftSortOrder(sortOrder);
    setIsDateModalOpen(true);
  };

  const applyAdvancedSearch = () => {
    const hasDateInput = Boolean(calendarDateFilter.start || calendarDateFilter.end);
    if (hasDateInput && !resolveArchiveDateRange(calendarDateFilter)) {
      addToast('يرجى تحديد تاريخ بداية ونهاية صحيحين، والتأكد أن البداية لا تتجاوز النهاية', 'warning');
      return;
    }
    const nextDateFilter = hasDateInput ? calendarDateFilter : null;
    setAppliedDateFilter(nextDateFilter);
    setDraftDateFilter(nextDateFilter);
    setSortBy(draftSortBy);
    setSortOrder(draftSortOrder);
    setIsDateModalOpen(false);
  };

  const resetAdvancedSearch = () => {
    const emptyDateFilter: ArchiveDateFilter = { basis: 'DOCUMENT', granularity: 'DAY', start: '', end: '' };
    setCalendarDateFilter(emptyDateFilter);
    setDraftDateFilter(null);
    setAppliedDateFilter(null);
    setDraftSortBy('date');
    setDraftSortOrder('desc');
    setSortBy('date');
    setSortOrder('desc');
    setDraftFilterType(lockedScope || 'ALL');
    setDraftQuickFilter('ALL');
    setQuickFilter('ALL');
  };

  const getSyncBadge = (inv: ArchiveInvoice) => {
    const isSynced = inv.is_synced === 1 || inv.isSynced === true || inv.syncStatus === 'SYNCED';
    if (isSynced) {
      return (
        <span className="flex items-center gap-1 text-[9px] font-[#2E7D32] bg-emerald-50 px-2 py-1 rounded-full border border-emerald-100">
          <Cloud size={10} className="text-[#388E3C]" />
          <span className="font-bold">مُتزامن</span>
        </span>
      );
    }
    return (
      <span className="flex items-center gap-1 text-[9px] font-[#D84315] bg-amber-50 px-2 py-1 rounded-full border border-amber-100 animate-pulse">
        <RefreshCw size={10} className="animate-spin text-[#E64A19]" />
        <span className="font-bold">معلق المزامنة</span>
      </span>
    );
  };

  useEffect(() => {
    if (lockedScope) {
      setFilterType(lockedScope);
      setDraftFilterType(lockedScope);
    } else if (initialFilter) {
      setFilterType(initialFilter);
      setDraftFilterType(initialFilter);
    }
  }, [initialFilter, lockedScope]);

  useEffect(() => {
    setPage(1);
  }, [searchTerm, filterType, quickFilter, paymentFilter, sortBy, appliedDateFilter]);

  useEffect(() => {
    if (!archiveLoaderRef.current) {
      archiveLoaderRef.current = createScopedArchiveLoader(
        {
          getInvoicesArchive: () => InvoiceRepository.getInvoicesArchive(),
          getSuppliers: () => db.suppliers.toArray(),
          getCustomers: () => db.customers.toArray()
        },
        {
          onStart: () => {
            setInvoices([]);
            setArchiveLoadError(null);
          },
          onSuccess: ({ invoices: nextInvoices, suppliers, customers }) => {
            setArchiveLoadError(null);
            setInvoices(nextInvoices);
            setArchiveSuppliers(suppliers);
            setArchiveCustomers(customers);
          },
          onError: (message) => {
            setInvoices([]);
            setArchiveLoadError(message);
          }
        }
      );
    }

    void archiveLoaderRef.current.load({
      tenantId: activeTenantId,
      branchId: activeBranchId
    });

    return () => {
      archiveLoaderRef.current?.cancelPending();
    };
  }, [version, activeTenantId, activeBranchId]);

  const isReturnInvoice = isArchiveReturnInvoice;
  const getInvoiceTotal = (inv: ArchiveInvoice) => {
    const id = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
    const calculated = finalTotals[id];
    if (Number.isFinite(calculated)) return Number(calculated);
    const subtotal = Number(inv.finalTotal || inv.FinalTotal || inv.totalAmount || inv.finalAmount || 0);
    return subtotal + Number(inv.tax || 0);
  };

  const filteredInvoices = useMemo(() => {
    let list = [...invoices];
    const activeScope = lockedScope || filterType;
    if (activeScope !== 'ALL') list = list.filter(inv => inv.entityType === activeScope);

    // The archive defaults to the current calendar year using the invoice's visible document date.
    // A user-selected creation-date range uses the immutable record timestamp instead.
    const dateRange = appliedDateFilter
      ? resolveArchiveDateRange(appliedDateFilter)
      : getCurrentYearArchiveRange();
    const dateBasis = appliedDateFilter?.basis || 'DOCUMENT';
    if (dateRange) {
      list = list.filter(inv => isArchiveDateWithinRange(getArchiveDateValue(inv, dateBasis), dateRange));
    }
    if (quickFilter === 'UNPAID') {
      list = list.filter(inv => {
        const paid = Number(inv.paidAmount || 0);
        const total = getInvoiceTotal(inv);
        const status = String(inv.payment_status || inv.paymentStatus || '').toLowerCase();
        return status.includes('unpaid') || status.includes('غير مسدد') || (total > 0 && paid < total);
      });
    } else if (quickFilter === 'RETURNS') {
      list = list.filter(isReturnInvoice);
    } else if (quickFilter === 'INVOICES') {
      list = list.filter(inv => !isReturnInvoice(inv));
    }
    if (paymentFilter !== 'ALL') {
      list = list.filter(inv => {
        const method = inv.paymentStatus || (inv.status === 'PAID' ? 'Cash' : 'Credit');
        return method === paymentFilter;
      });
    }
    if (searchTerm.trim()) {
      const term = searchTerm.toLowerCase();
      list = list.filter(inv => {
        const invId = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
        const displayNumber = resolveArchiveInvoiceDisplayNumber(inv, inv.entityType);
        const partner = resolveArchivePartnerName(inv, archiveSuppliers, archiveCustomers);
        const amount = String(getInvoiceTotal(inv));
        const formattedAmount = getInvoiceTotal(inv).toLocaleString();
        const itemRows = [inv.items, inv.Items, inv.invoiceItems, inv.InvoiceItems].find(Array.isArray) as unknown[] | undefined;
        const itemNames = itemRows?.map(item => {
          if (!item || typeof item !== 'object') return '';
          const row = item as Record<string, unknown>;
          return String(row.name || row.productName || row.Name || row.ProductName || '');
        }).join(' ') || '';
        const isUnpaid = String(inv.payment_status || inv.paymentStatus || '').toLowerCase().includes('unpaid')
          || String(inv.payment_status || inv.paymentStatus || '').includes('غير مسدد')
          || (getInvoiceTotal(inv) > 0 && Number(inv.paidAmount || 0) < getInvoiceTotal(inv));
        const documentTerms = inv.entityType === 'SALE' ? 'بيع مبيعات فاتورة sales sale' : 'شراء مشتريات فاتورة purchases purchase';
        const returnTerms = isReturnInvoice(inv) ? 'مرتجع مرتجعات return returns' : 'فاتورة فواتير invoice invoices';
        const rawPaymentMethod = String(inv.paymentMethod || inv.payment_method || inv.paymentType || inv.payment_type || inv.paymentStatus || inv.payment_status || '');
        const paymentMethodTerms = /cash|نقد/i.test(rawPaymentMethod) ? 'نقدي نقداً نقدا cash' : /credit|آجل|اجل/i.test(rawPaymentMethod) ? 'آجل credit' : rawPaymentMethod;
        const paymentStatusTerms = isUnpaid ? 'غير مسدد غير مسددة unpaid' : 'مسدد مسددة paid';
        const searchableText = [displayNumber, invId, partner, amount, formattedAmount, itemNames, documentTerms, returnTerms, paymentMethodTerms, paymentStatusTerms].join(' ').toLocaleLowerCase();
        if (lockedScope) return searchableText.includes(term);
        return String(displayNumber).toLowerCase().includes(term) || String(invId).toLowerCase().includes(term) || partner.toLowerCase().includes(term) || amount.includes(term) || formattedAmount.includes(term) || itemNames.toLowerCase().includes(term);
      });
    }

    // Sorting
    list.sort((a, b) => {
      let valA: number | string = 0;
      let valB: number | string = 0;
      if (sortBy === 'date') {
        valA = new Date(`${toArchiveDateKey(getArchiveDateValue(a, dateBasis)) || '1970-01-01'}T00:00:00`).getTime();
        valB = new Date(`${toArchiveDateKey(getArchiveDateValue(b, dateBasis)) || '1970-01-01'}T00:00:00`).getTime();
      } else if (sortBy === 'total') {
        const idA = a.entityType === 'SALE' ? (a.SaleID || a.id) : (a.invoiceId || a.purchase_id || a.id);
        const idB = b.entityType === 'SALE' ? (b.SaleID || b.id) : (b.invoiceId || b.purchase_id || b.id);
        valA = finalTotals[idA] || 0;
        valB = finalTotals[idB] || 0;
      } else {
        valA = a.entityType === 'SALE' ? (a.SaleID || a.id) : (a.invoiceId || a.purchase_id || a.id);
        valB = b.entityType === 'SALE' ? (b.SaleID || b.id) : (b.invoiceId || b.purchase_id || b.id);
      }

      if (valA < valB) return sortOrder === 'asc' ? -1 : 1;
      if (valA > valB) return sortOrder === 'asc' ? 1 : -1;
      return 0;
    });

    return list;
  }, [invoices, searchTerm, filterType, lockedScope, quickFilter, paymentFilter, sortBy, sortOrder, finalTotals, appliedDateFilter, getInvoiceTotal, isReturnInvoice]);

  const archiveStats = useMemo(
    () => computeArchiveStats(filteredInvoices, getInvoiceTotal, quickFilter),
    [filteredInvoices, getInvoiceTotal, quickFilter]
  );

  const activeDateFilterCount = appliedDateFilter !== null ? 1 : 0;
  const hasActiveFilters = Boolean(searchTerm.trim()) || (!lockedScope && filterType !== 'ALL') || quickFilter !== 'ALL' || appliedDateFilter !== null;
  const resetFilters = () => {
    setSearchTerm('');
    setFilterType(lockedScope || 'ALL');
    setQuickFilter('ALL');
    setAppliedDateFilter(null);
    setDraftFilterType(lockedScope || 'ALL');
    setDraftQuickFilter('ALL');
    setDraftDateFilter(null);
    setSortBy('date');
    setSortOrder('desc');
  };


  const getArchiveExportPayload = () => {
    const partnerHeader = lockedScope === 'SALE' ? 'العميل' : 'المورد';
    const columns = [partnerHeader, 'رقم الفاتورة', 'نوع المستند', 'المبلغ', 'التاريخ', 'حالة الدفع', 'طريقة الدفع'];
    const records = filteredInvoices.map(inv => {
      const id = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
      const displayNumber = resolveArchiveInvoiceDisplayNumber(inv, inv.entityType);
      const partner = resolveArchivePartnerName(inv, archiveSuppliers, archiveCustomers);
      const total = getInvoiceTotal(inv);
      const paid = Number(inv.paidAmount || 0);
      const rawStatus = String(inv.payment_status || inv.paymentStatus || '').toLowerCase();
      const paymentStatus = rawStatus.includes('unpaid') || rawStatus.includes('غير مسدد') || (total > 0 && paid < total)
        ? 'غير مسدد'
        : rawStatus.includes('partial') || rawStatus.includes('جزئي') ? 'مسدد جزئياً' : 'مسدد';
      const rawMethod = String(inv.paymentMethod || inv.payment_method || inv.paymentType || inv.payment_type || inv.paymentStatus || inv.payment_status || '');
      const paymentMethod = /cash|نقد/i.test(rawMethod) ? 'نقدي' : /credit|آجل|اجل/i.test(rawMethod) ? 'آجل' : (rawMethod || '—');
      return {
        [partnerHeader]: String(partner || ''),
        'رقم الفاتورة': displayNumber,
        'نوع المستند': (inv.entityType === 'SALE' ? 'مبيعات' : 'مشتريات') + (isReturnInvoice(inv) ? ' - مرتجع' : ''),
        'المبلغ': total,
        'التاريخ': formatArchiveDate(inv.date || inv.Date),
        'حالة الدفع': paymentStatus,
        'طريقة الدفع': paymentMethod
      };
    });
    const currencyTotals = new Map<string, number>();
    computeArchiveCurrencyTotals(filteredInvoices, currency, quickFilter, getInvoiceTotal)
      .forEach((total, code) => currencyTotals.set(code, total));
    const formatAmount = (amount: number, code: string) => `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(amount)} ${code}`;
    const pdfRows = records.map((record, index) => {
      const inv = filteredInvoices[index];
      const code = resolveArchiveCurrencyCode(inv || {}, currency);
      return columns.map(column => column === 'المبلغ'
        ? formatAmount(Number((record as Record<string, unknown>)['المبلغ'] || 0), code)
        : (record as Record<string, unknown>)[column]);
    });
    const amountColumn = columns.indexOf('المبلغ');
    const footerRow = columns.map((_, index) => index === 0 ? 'الإجمالي حسب العملة' : index === amountColumn
      ? Array.from(currencyTotals.entries()).map(([code, total]) => formatAmount(total, code)).join(' | ')
      : '');
    const exportDateRange = getArchiveExportDateRange(appliedDateFilter);
    const meta = {
      footerRow,
      recordCount: filteredInvoices.length,
      ...(exportDateRange ? {
        startDate: formatDateEN(exportDateRange.start),
        endDate: formatDateEN(exportDateRange.end)
      } : {})
    };
    return { columns, records, rows: pdfRows, footerRow, meta };
  };

  const handleOpenArchivePdf = async () => {
    const pdfWindow = window.open('', '_blank');
    try {
      const { columns, rows, meta } = getArchiveExportPayload();
      const title = lockedScope === 'SALE' ? 'أرشيف فواتير المبيعات' : 'أرشيف فواتير المشتريات';
      const filename = lockedScope === 'SALE' ? 'sales-archive.pdf' : 'purchases-archive.pdf';
      const file = await ExportService.createPDFFile(title, columns, rows, filename, meta);
      const url = URL.createObjectURL(file);
      if (pdfWindow) {
        pdfWindow.opener = null;
        pdfWindow.location.href = url;
      } else {
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        link.remove();
      }
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (error) {
      if (pdfWindow && !pdfWindow.closed) pdfWindow.close();
      addToast(error instanceof Error ? 'تعذر إنشاء ملف PDF: ' + error.message : 'تعذر إنشاء ملف PDF', 'error');
    }
  };

  const handleShareArchivePdf = async () => {
    try {
      const { columns, rows, meta } = getArchiveExportPayload();
      const title = lockedScope === 'SALE' ? 'أرشيف فواتير المبيعات' : 'أرشيف فواتير المشتريات';
      const filename = lockedScope === 'SALE' ? 'sales-archive.pdf' : 'purchases-archive.pdf';
      const file = await ExportService.createPDFFile(title, columns, rows, filename, meta);
      const result = await ExportService.sharePDFFile(file, title);
      if (result.status === 'shared') addToast('تمت مشاركة ملف PDF بنجاح', 'success');
      else if (result.status === 'downloaded') addToast('تعذر فتح المشاركة؛ تم تنزيل ملف PDF', 'info');
    } catch (error) {
      addToast(error instanceof Error ? 'تعذر إنشاء ملف PDF: ' + error.message : 'تعذر إنشاء ملف PDF', 'error');
    }
  };

  const handlePrintArchive = async () => {
    const { columns, rows, meta } = getArchiveExportPayload();
    const title = lockedScope === 'SALE' ? 'أرشيف فواتير المبيعات' : 'أرشيف فواتير المشتريات';
    const filename = lockedScope === 'SALE' ? 'sales-archive-print' : 'purchases-archive-print';
    await ExportService.exportToPDFFile(title, columns, rows, filename, meta);
  };

  const handleExportArchiveCsv = async () => {
    try {
      const { columns, records } = getArchiveExportPayload();
      const filename = lockedScope === 'SALE' ? 'sales-archive' : 'purchases-archive';
      await ExportService.exportToCSV(records, filename, columns);
      addToast('تم تصدير جميع النتائج المفلترة إلى CSV', 'success');
    } catch (error) {
      addToast(error instanceof Error ? 'تعذر تصدير CSV: ' + error.message : 'تعذر تصدير CSV', 'error');
    }
  };

  const paginatedInvoices = useMemo(() => {
    return filteredInvoices.slice((page - 1) * pageSize, page * pageSize);
  }, [filteredInvoices, page]);

  useEffect(() => {
    const resolvePaginatedBalances = async () => {
      if (paginatedInvoices.length === 0) return;

      const missingIds = paginatedInvoices
        .map(inv => inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id))
        .filter(id => finalTotals[id] === undefined || lockedInvoices[id] === undefined);

      if (missingIds.length === 0) return;

      const nextTotals = { ...finalTotals };
      const nextLocks = { ...lockedInvoices };
      let updated = false;

      await Promise.all(paginatedInvoices.map(async (inv) => {
        const id = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
        
        if (nextTotals[id] === undefined) {
          const subtotal = inv.entityType === 'SALE' ? (inv.finalTotal || inv.FinalTotal || 0) : (inv.totalAmount || inv.finalAmount || 0);
          const tax = inv.tax || 0;
          nextTotals[id] = await AdjustmentRepository.calculateFinalTotal(id, subtotal, tax);
          updated = true;
        }

        if (nextLocks[id] === undefined) {
          const invDate = inv.date || inv.Date;
          try {
            nextLocks[id] = await PeriodLockEngine.isPeriodLocked(invDate || '');
          } catch {
            // Unknown lock state is treated as locked in the archive UI.
            nextLocks[id] = true;
          }
          updated = true;
        }
      }));

      if (updated) {
        setFinalTotals(nextTotals);
        setLockedInvoices(nextLocks);
      }
    };
    resolvePaginatedBalances();
  }, [paginatedInvoices]);

  const handleOpenSettlements = async (e: React.MouseEvent, inv: ArchiveInvoice) => {
    e.stopPropagation();
    const id = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
    const history = await SupplierRepository.getInvoicePaymentHistory(id);
    setSettlementHistory(history);
    setTargetInvoice(inv);
    setIsSettlementModalOpen(true);
  };

  const handleViewAudit = (e: React.MouseEvent, inv: ArchiveInvoice) => {
    e.stopPropagation();
    const id = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
    // التنقل لواجهة التدقيق مع تمرير المعرف (Contextual Filter)
    onNavigate?.('audit-history', { id });
  };

  const handleOpenInvoice = (inv: ArchiveInvoice) => {
    const id = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
    const view = inv.entityType === 'SALE' ? 'sales' : 'purchases';
    onNavigate?.(view, { id });
  };

  const handleCancelInvoice = async (e: React.MouseEvent, inv: ArchiveInvoice) => {
    e.stopPropagation();
    const invDate = inv.date || inv.Date;
    const recordId = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
    
    if (invDate && !isAdmin) {
      try {
        if (await PeriodLockEngine.isPeriodLocked(invDate)) {
          addToast("خطأ حماية: لا يمكن إلغاء مستند يقع ضمن فترة محاسبية مغلقة 🔒", "error");
          return;
        }
      } catch {
        addToast("تعذر التحقق من حالة الفترة المحاسبية. أوقف النظام الإلغاء لحماية البيانات.", "error");
        return;
      }
    }

    const status = inv.InvoiceStatus || inv.invoiceStatus;
    if (status === 'CANCELLED' || status === 'VOID') {
      addToast("المستند ملغى بالفعل", "info");
      return;
    }

    // Phase 5: Double Confirm Delete
    const confirmText = `هل أنت متأكد من إلغاء هذا المستند؟ سيتم قفله ومنع التعديل عليه.\nيرجى كتابة رقم الفاتورة [${recordId}] للتأكيد:`;
    const userInput = prompt(confirmText);
    
    if (userInput !== recordId) {
      if (userInput !== null) addToast("رقم الفاتورة غير متطابق، تم إلغاء العملية", "warning");
      return;
    }
    
    try {
      // Phase 4: Delete Protection (Soft Delete)
      await transactionOrchestrator.deleteInvoice(inv.id, inv.entityType);
      addToast("تم إلغاء المستند بنجاح بنظام الأرشفة الآمنة ✅", "success");
      refreshGlobal();
    } catch (err: unknown) { 
      const errMsg = err instanceof Error ? err.message : "Error cancelling";
      addToast(errMsg, "error"); 
    }
  };

  const handleUnpostAndEdit = async (e: React.MouseEvent, inv: ArchiveInvoice) => {
    e.stopPropagation();
    const recordId = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
    
    if (!isAdmin) {
      addToast("عذراً، هذه الصلاحية متوفرة للمدراء فقط 🔒", "error");
      return;
    }

    // Confirmation Dialog (User Request)
    const confirmText = `⚠️ تحذير: أنت على وشك إلغاء ترحيل الفاتورة رقم [${recordId}].
سيتم عكس كافة القيود المحاسبية وحركات المخزون المرتبطة بها.
هل تريد الاستمرار؟`;
    
    if (!window.confirm(confirmText)) return;

    try {
      const res = await transactionOrchestrator.unpostInvoice(inv.id, inv.entityType);
      if (res.success) {
        addToast("تم إلغاء الترحيل بنجاح. يمكنك الآن تعديل الفاتورة ✅", "success");
        
        // Phase 3: Smart Navigation
        const paymentType = inv.paymentStatus || (inv.status === 'PAID' ? 'Cash' : 'Credit');
        const isReturn = isReturnInvoice(inv);
        
        let targetView = '';
        if (inv.entityType === 'PURCHASE') {
          if (isReturn) {
            targetView = paymentType === 'Cash' ? 'PurchaseReturnCashScreen' : 'PurchaseReturnCreditScreen';
          } else {
            targetView = paymentType === 'Cash' ? 'PurchaseCashScreen' : 'PurchaseCreditScreen';
          }
        } else {
          if (isReturn) {
            targetView = paymentType === 'Cash' ? 'SalesReturnCashScreen' : 'SalesReturnCreditScreen';
          } else {
            targetView = paymentType === 'Cash' ? 'SalesCashScreen' : 'SalesCreditScreen';
          }
        }
        
        const viewMapping: Record<string, string> = {
          'PurchaseCashScreen': 'purchases',
          'PurchaseCreditScreen': 'purchases',
          'PurchaseReturnCashScreen': 'purchases',
          'PurchaseReturnCreditScreen': 'purchases',
          'SalesCashScreen': 'sales',
          'SalesCreditScreen': 'sales',
          'SalesReturnCashScreen': 'sales',
          'SalesReturnCreditScreen': 'sales'
        };

        setEditingInvoiceId(inv.id);
        onNavigate?.(viewMapping[targetView] || (inv.entityType === 'SALE' ? 'sales' : 'purchases'), { id: inv.id });
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : "فشل إلغاء الترحيل";
      addToast(errMsg, "error");
    }
  };

  const getPaymentStatusBadge = (inv: ArchiveInvoice, total: number) => {
    const paid = inv.paidAmount || 0;
    const status = inv.payment_status || (paid === 0 ? 'Unpaid' : paid < total ? 'Partially Paid' : 'Paid');
    
    switch(status) {
      case 'Unpaid': return <Badge variant="danger">غير مسددة</Badge>;
      case 'Partially Paid': return <Badge variant="warning">مسددة جزئياً</Badge>;
      case 'Paid': return <Badge variant="success">مسددة بالكامل</Badge>;
      default: return <Badge variant="neutral">{status}</Badge>;
    }
  };

  return (
    <div className={lockedScope ? 'w-full min-h-dvh bg-white px-[2px] pb-24 animate-in fade-in' : 'p-4 md:p-8 space-y-6 bg-[#F8FAFA] min-h-full pb-32 animate-in fade-in'} dir="rtl">
      {!lockedScope && (
      <>
      <div className="space-y-4">
        <div className="flex items-center gap-2.5 min-w-0 w-full">
          <ModuleBackButton onClick={() => onNavigate?.('dashboard')} />
          <div className="w-12 h-12 sm:w-14 sm:h-14 bg-[#1E4D4D] text-white rounded-[20px] flex items-center justify-center text-2xl shadow-lg shrink-0" aria-hidden="true">📦</div>
          <div className="flex items-baseline gap-2 min-w-0 flex-1 overflow-hidden whitespace-nowrap">
            <h2 className="text-base sm:text-xl md:text-2xl font-black text-[#1E4D4D] shrink-0">أرشيف المستندات</h2>
            <p className="hidden sm:block text-slate-400 text-[10px] font-bold truncate min-w-0">إدارة سجلات العمليات والربط المالي</p>
          </div>
        </div>
        <div className="flex items-center gap-2 w-full">
          <button onClick={() => onNavigate?.('sales')} className="flex-1 min-w-0 bg-[#10B981] text-white px-3 sm:px-5 py-2.5 rounded-xl font-black text-[10px] shadow-lg active:scale-95 transition-all flex items-center justify-center gap-2"><Plus size={14} /> مبيعات جديدة</button>
          <button onClick={() => onNavigate?.('purchases')} className="flex-1 min-w-0 bg-[#1E4D4D] text-white px-3 sm:px-5 py-2.5 rounded-xl font-black text-[10px] shadow-lg active:scale-95 transition-all flex items-center justify-center gap-2"><Plus size={14} /> مشتريات جديدة</button>
        </div>
      </div>

      <div className="flex items-center gap-2 bg-white p-2 rounded-[20px] border border-slate-100 shadow-sm relative">
        <div className="relative flex-1 min-w-0 group">
          <input type="text" placeholder="رقم الفاتورة أو العميل أو المورد..." aria-label="البحث في أرشيف المستندات" className="w-full min-w-0 bg-slate-50 border-2 border-transparent rounded-[16px] px-10 py-3 text-[10px] sm:text-[11px] font-black focus:bg-white focus:border-[#1E4D4D] outline-none shadow-inner" value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)} />
          <Search size={18} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-300" />
        </div>
        <button ref={filterButtonRef} onClick={toggleArchiveFilters} aria-expanded={showFilters} aria-haspopup="dialog" className={`shrink-0 flex items-center gap-2 px-3 sm:px-5 py-3 rounded-[16px] text-[10px] font-black transition-all border ${showFilters ? 'bg-[#1E4D4D] text-white' : 'bg-slate-50 text-slate-500'}`}>
          <Filter size={14} /> فلترة
        </button>
        {showFilters && (
          <>
            <div className="fixed inset-0 z-40" role="presentation" onClick={() => setShowFilters(false)} />
            <div ref={filterPopoverRef} className="fixed z-50 w-[min(320px,calc(100vw-24px))] overflow-y-auto overscroll-contain rounded-2xl border border-slate-100 bg-white p-3 shadow-2xl" style={{ top: filterPopoverPosition?.top ?? 12, left: filterPopoverPosition?.left ?? 12, maxHeight: filterPopoverPosition?.maxHeight ?? 'calc(100dvh - 24px)', visibility: filterPopoverPosition ? 'visible' : 'hidden' }} dir="rtl" role="dialog" aria-label="تصفية أرشيف المستندات">
              <button type="button" onClick={openDatePicker} className="w-full rounded-xl bg-slate-50 px-3 py-3 text-sm font-black text-[#1E4D4D] hover:bg-emerald-50 transition-colors">
                <span className="flex items-center justify-center gap-2">
                  <span>التاريخ</span>
                  <CalendarDays size={18} />
                </span>
              </button>
              {!lockedScope && (
              <div className="mt-3 grid grid-cols-2 gap-2">
                <button type="button" onClick={() => { setDraftFilterType('ALL'); setDraftQuickFilter('ALL'); }} aria-pressed={draftFilterType === 'ALL' && draftQuickFilter === 'ALL'} className={`col-span-2 rounded-xl px-3 py-2.5 text-xs font-black transition-colors ${draftFilterType === 'ALL' && draftQuickFilter === 'ALL' ? 'bg-[#1E4D4D] text-white shadow-sm' : 'bg-slate-100 text-slate-600'}`}>الكل</button>
                <button type="button" onClick={() => { setDraftFilterType('SALE'); setDraftQuickFilter('ALL'); }} aria-pressed={draftFilterType === 'SALE' && draftQuickFilter === 'ALL'} className={`rounded-xl px-3 py-2.5 text-xs font-black transition-colors ${draftFilterType === 'SALE' && draftQuickFilter === 'ALL' ? 'bg-[#1E4D4D] text-white shadow-sm' : 'bg-slate-100 text-slate-600'}`}>مبيعات</button>
                <button type="button" onClick={() => { setDraftFilterType('PURCHASE'); setDraftQuickFilter('ALL'); }} aria-pressed={draftFilterType === 'PURCHASE' && draftQuickFilter === 'ALL'} className={`rounded-xl px-3 py-2.5 text-xs font-black transition-colors ${draftFilterType === 'PURCHASE' && draftQuickFilter === 'ALL' ? 'bg-[#1E4D4D] text-white shadow-sm' : 'bg-slate-100 text-slate-600'}`}>مشتريات</button>
                <button type="button" onClick={() => { setDraftFilterType('ALL'); setDraftQuickFilter('INVOICES'); }} aria-pressed={draftQuickFilter === 'INVOICES'} className={`rounded-xl px-3 py-2.5 text-xs font-black transition-colors ${draftQuickFilter === 'INVOICES' ? 'bg-[#1E4D4D] text-white shadow-sm' : 'bg-slate-100 text-slate-600'}`}>فواتير</button>
                <button type="button" onClick={() => { setDraftFilterType('ALL'); setDraftQuickFilter('RETURNS'); }} aria-pressed={draftQuickFilter === 'RETURNS'} className={`rounded-xl px-3 py-2.5 text-xs font-black transition-colors ${draftQuickFilter === 'RETURNS' ? 'bg-[#1E4D4D] text-white shadow-sm' : 'bg-slate-100 text-slate-600'}`}>مرتجعات</button>
                <button type="button" onClick={() => { setDraftFilterType('ALL'); setDraftQuickFilter('UNPAID'); }} aria-pressed={draftQuickFilter === 'UNPAID'} className={`rounded-xl px-3 py-2.5 text-xs font-black transition-colors ${draftQuickFilter === 'UNPAID' ? 'bg-[#1E4D4D] text-white shadow-sm' : 'bg-slate-100 text-slate-600'}`}>غير مسددة</button>
              </div>
              )}
              <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-center text-[10px] font-bold text-slate-500">
                {draftDateFilter
                  ? `من ${draftDateFilter.start} إلى ${draftDateFilter.end} · ${draftDateFilter.basis === 'DOCUMENT' ? 'تاريخ الفاتورة' : 'تاريخ الإنشاء'}`
                  : 'بدون نطاق محدد: من بداية السنة إلى اليوم'}
              </div>
              <div className="mt-3 space-y-2">
                <p className="text-[10px] font-black text-slate-500">ترتيب حسب</p>
                <div className="flex rounded-xl bg-slate-50 p-1">
                  {(['date', 'total', 'id'] as const).map(option => (
                    <button
                      key={option}
                      type="button"
                      onClick={() => {
                        if (sortBy === option) setSortOrder(current => current === 'asc' ? 'desc' : 'asc');
                        else { setSortBy(option); setSortOrder('desc'); }
                      }}
                      className={`flex-1 rounded-lg py-2 text-[9px] font-black transition-colors ${sortBy === option ? 'bg-white text-[#1E4D4D] shadow-sm' : 'text-slate-500'}`}
                    >
                      {option === 'date' ? 'التاريخ' : option === 'total' ? 'الإجمالي' : 'المرجع'}
                      {sortBy === option ? (sortOrder === 'asc' ? ' ↑' : ' ↓') : ''}
                    </button>
                  ))}
                </div>
              </div>
              <div className="mt-3 flex gap-2 border-t border-slate-100 pt-3">
                <button type="button" onClick={resetDraftArchiveFilters} className="flex-1 rounded-xl bg-slate-100 px-3 py-3 text-[10px] font-black text-slate-600 hover:bg-slate-200">
                  <span className="flex items-center justify-center gap-1"><RotateCcw size={13} /> إعادة تعيين</span>
                </button>
                <button type="button" onClick={applyArchiveFilters} className="flex-[1.4] rounded-xl bg-[#1E4D4D] px-3 py-3 text-[10px] font-black text-white shadow-md hover:bg-[#163c3c]">
                  تطبيق الفلترة
                </button>
              </div>
            </div>
          </>
        )}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {[
          { label: 'المستندات', value: archiveStats.total },
          { label: 'المبيعات', value: archiveStats.sales },
          { label: 'المشتريات', value: archiveStats.purchases },
          { label: 'غير مسددة', value: archiveStats.unpaid }
        ].map(stat => (
          <div key={stat.label} className="bg-white border border-slate-100 rounded-xl px-3 py-2 shadow-sm min-w-0">
            <p className="text-[9px] font-bold text-slate-400 truncate">{stat.label}</p>
            <p className="text-base font-black text-[#1E4D4D] tabular-nums">{stat.value.toLocaleString('ar')}</p>
          </div>
        ))}
      </div>

      {/* Virtualized Mobile Cards View */}
      <div className="lg:hidden w-full" style={{ height: filteredInvoices.length === 0 ? 'auto' : Math.min(600, Math.max(300, filteredInvoices.length * 170)) }}>
        {filteredInvoices.length === 0 ? (
          <div className="py-10 px-4 text-center bg-white rounded-3xl border border-slate-100 shadow-sm space-y-3">
            <div className="mx-auto w-12 h-12 rounded-2xl bg-slate-50 flex items-center justify-center text-[#1E4D4D] text-xl">{invoices.length === 0 ? '📦' : '🔎'}</div>
            <p className="text-sm font-black text-slate-600">{invoices.length === 0 ? 'الأرشيف فارغ حالياً' : 'لا توجد مستندات مطابقة للفلاتر'}</p>
            <p className="text-[10px] text-slate-400">{invoices.length === 0 ? 'أنشئ أول مستند ليظهر هنا' : 'جرّب تعديل البحث أو إعادة تعيين الفلاتر'}</p>
            {hasActiveFilters ? (
              <button onClick={resetFilters} className="px-4 py-2 rounded-xl bg-slate-100 text-[#1E4D4D] text-[10px] font-black">إعادة تعيين الفلاتر</button>
            ) : invoices.length === 0 ? (
              <div className="flex justify-center gap-2">
                <button onClick={() => onNavigate?.('sales')} className="px-3 py-2 rounded-xl bg-[#10B981] text-white text-[10px] font-black">فاتورة مبيعات جديدة</button>
                <button onClick={() => onNavigate?.('purchases')} className="px-3 py-2 rounded-xl bg-[#1E4D4D] text-white text-[10px] font-black">فاتورة مشتريات جديدة</button>
              </div>
            ) : null}
          </div>
        ) : (
          <List direction="rtl"
            height={Math.min(600, Math.max(300, filteredInvoices.length * 170))}
            itemCount={filteredInvoices.length}
            itemSize={170}
            width="100%"
            className="custom-scrollbar"
          >
            {({ index, style }) => {
              const inv = filteredInvoices[index];
              if (!inv) return null;
              const id = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
              const displayNumber = resolveArchiveInvoiceDisplayNumber(inv, inv.entityType);
              const total = finalTotals[id] || 0;
              const paid = inv.paidAmount || 0;
              const isFinancialLocked = inv.payment_status && inv.payment_status !== 'Unpaid';
              const invDate = inv.date || inv.Date;
              const isPeriodLocked = lockedInvoices[id] || false;
              const partner = resolveArchivePartnerName(inv, archiveSuppliers, archiveCustomers);

              return (
                <div style={style} className="pb-3 px-1" key={id}>
                  <Card onClick={() => handleOpenInvoice(inv)} className="hover:shadow-md transition-all cursor-pointer border-slate-100 !p-4 relative group h-full flex flex-col justify-between">
                    <div className="flex justify-between items-start mb-2">
                      <div className="flex items-center gap-2">
                        <span className="w-8 h-8 bg-slate-50 rounded-lg flex items-center justify-center text-xs">
                          {inv.entityType === 'SALE' ? '🛒' : '📦'}
                        </span>
                        <div>
                          <div className="flex items-center gap-1">
                            <span className="font-black text-[#1E4D4D] text-sm max-w-[150px] truncate whitespace-nowrap" title={displayNumber}>{displayNumber}</span>
                            {(isFinancialLocked || isPeriodLocked) && (
                              <Lock size={10} className={isPeriodLocked ? "text-amber-500" : "text-red-400"} />
                            )}
                          </div>
                          <p className="text-[9px] font-bold text-slate-400">{formatArchiveDate(invDate)}</p>
                        </div>
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        <span className="text-[9px] font-black text-[#1E4D4D] bg-emerald-50 px-2 py-1 rounded-full">{inv.entityType === 'SALE' ? 'مبيعات' : 'مشتريات'}{inv.isReturn || String(inv.invoiceType || '').includes('مرتجع') ? ' · مرتجع' : ''}</span>
                        {getPaymentStatusBadge(inv, total)}
                        {getSyncBadge(inv)}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="flex justify-between items-end">
                        <div>
                          <p className="text-[8px] font-black text-slate-300 uppercase tracking-widest mb-0.5">الطرف الثاني</p>
                          <p className="text-xs font-black text-slate-700 truncate max-w-[150px]">{String(partner || '')}</p>
                        </div>
                        <div className="text-left">
                          <p className="text-[8px] font-black text-slate-300 uppercase tracking-widest mb-0.5 text-left">الإجمالي</p>
                          <p className="text-sm font-black text-[#1E4D4D]">{total.toLocaleString()} <span className="text-[10px] opacity-40">{currency}</span></p>
                        </div>
                      </div>

                      <div className="pt-2 border-t border-slate-50 flex items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span className="text-[9px] font-black text-slate-400">المسدد: <span className="text-emerald-600">{paid.toLocaleString()}</span></span>
                          <span className="text-[9px] font-black text-slate-400">المتبقي: <span className="text-amber-600">{Math.max(0, total - paid).toLocaleString()}</span></span>
                        </div>
                        <div className="flex gap-1 shrink-0">
                          <button onClick={(e) => { e.stopPropagation(); handleViewAudit(e, inv); }} className="p-2 bg-slate-50 text-slate-400 rounded-lg hover:bg-[#1E4D4D] hover:text-white transition-colors"><Fingerprint size={14}/></button>
                          <button onClick={(e) => { e.stopPropagation(); handleOpenSettlements(e, inv); }} className="p-2 bg-slate-50 text-blue-500 rounded-lg hover:bg-blue-505 hover:text-white transition-colors"><History size={14}/></button>
                        </div>
                      </div>
                    </div>
                  </Card>
                </div>
              );
            }}
          </List>
        )}
      </div>

      {/* Virtualized Desktop Table View */}
      <Card noPadding className="hidden lg:block shadow-xl overflow-hidden !rounded-[40px] bg-white border-slate-100">
        <div className="bg-[#F8FAFA] text-slate-400 font-black border-b border-slate-50 flex text-right text-[11px] px-8 py-5">
          <div className="w-2/12">المرجع</div>
          <div className="w-2/12">التاريخ</div>
          <div className="w-3/12">الطرف</div>
          <div className="w-2/12 text-center">الحالة</div>
          <div className="w-1/12 text-center">المسدد</div>
          <div className="w-2/12 text-left">إجراءات</div>
        </div>

        {archiveLoadError ? (
          <div role="alert" className="py-16 px-6 text-center bg-red-50/70 text-red-700 font-black">
            <p>تعذر تحميل أرشيف الفواتير لعدم توفر سياق فرع موثوق</p>
            <p className="mt-2 text-[11px] font-bold text-red-600/90">{archiveLoadError}</p>
          </div>
        ) : filteredInvoices.length === 0 ? (
          <div className="py-16 px-4 text-center text-slate-500 font-black bg-white">
            <p>{invoices.length === 0 ? 'الأرشيف فارغ حالياً' : 'لا توجد مستندات مطابقة للفلاتر'}</p>
            {hasActiveFilters && <button onClick={resetFilters} className="mt-3 px-4 py-2 rounded-xl bg-slate-100 text-[#1E4D4D] text-[10px]">إعادة تعيين الفلاتر</button>}
          </div>
        ) : (
          <List direction="rtl"
            height={Math.min(550, Math.max(250, filteredInvoices.length * 68))}
            itemCount={filteredInvoices.length}
            itemSize={68}
            width="100%"
            className="custom-scrollbar divide-y divide-slate-50"
          >
            {({ index, style }) => {
              const inv = filteredInvoices[index];
              if (!inv) return null;
              const id = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
              const displayNumber = resolveArchiveInvoiceDisplayNumber(inv, inv.entityType);
              const total = finalTotals[id] || 0;
              const paid = inv.paidAmount || 0;
              const isFinancialLocked = inv.payment_status && inv.payment_status !== 'Unpaid';
              const invDate = inv.date || inv.Date;
              const isPeriodLocked = lockedInvoices[id] || false;
              const partner = resolveArchivePartnerName(inv, archiveSuppliers, archiveCustomers);

              return (
                <div 
                  style={style} 
                  key={id} 
                  onClick={() => handleOpenInvoice(inv)} 
                  className="flex items-center text-right text-[11px] px-8 py-3 hover:bg-slate-50 cursor-pointer group transition-colors border-b border-slate-50"
                >
                  <div className="w-2/12">
                    <div className="flex items-center gap-2">
                      <span className="font-black text-[#1E4D4D] max-w-full truncate whitespace-nowrap" title={displayNumber}>{displayNumber}</span>
                      {(isFinancialLocked || isPeriodLocked) && (
                        <Lock size={12} className={isPeriodLocked ? "text-amber-500" : "text-red-400"} />
                      )}
                    </div>
                  </div>
                  <div className="w-2/12 font-bold text-slate-400">
                    {formatArchiveDate(invDate)}
                  </div>
                  <div className="w-3/12 font-black text-slate-600 truncate">
                    {String(partner || '')}
                  </div>
                  <div className="w-2/12 text-center">
                    <div className="flex flex-col items-center gap-1">
                      {getPaymentStatusBadge(inv, total)}
                      {getSyncBadge(inv)}
                    </div>
                  </div>
                  <div className="w-1/12 text-center">
                    <div className="flex flex-col items-center">
                      <span className={`font-black ${paid >= total ? 'text-emerald-500' : 'text-blue-500'}`}>{paid.toLocaleString()}</span>
                      <span className="text-[7px] font-bold opacity-30 uppercase">من {total.toLocaleString()}</span>
                    </div>
                  </div>
                  <div className="w-2/12">
                    <div className="flex justify-end gap-2 opacity-0 group-hover:opacity-100 transition-all">
                      {inv.InvoiceStatus === 'POSTED' || inv.invoiceStatus === 'POSTED' ? (
                        <button onClick={(e) => handleUnpostAndEdit(e, inv)} className="w-9 h-9 bg-white border border-slate-100 rounded-xl flex items-center justify-center text-indigo-500 hover:text-indigo-600 shadow-sm" title="إلغاء الترحيل والتعديل"><Edit3 size={16} /></button>
                      ) : (
                        <button onClick={() => handleOpenInvoice(inv)} className="w-9 h-9 bg-white border border-slate-100 rounded-xl flex items-center justify-center text-emerald-500 hover:text-emerald-600 shadow-sm" title="تعديل"><Edit3 size={16} /></button>
                      )}
                      <button onClick={(e) => { e.stopPropagation(); setTargetInvoice(inv); setIsAdjModalOpen(true); }} className={`w-9 h-9 bg-white border border-slate-100 rounded-xl flex items-center justify-center transition-all ${isPeriodLocked && !isAdmin ? 'text-slate-200 cursor-not-allowed' : 'text-amber-500 hover:text-amber-600 shadow-sm'}`} title="تعديل مالي"><Tag size={16} /></button>
                      <button onClick={(e) => handleCancelInvoice(e, inv)} className={`w-9 h-9 bg-white border border-slate-100 rounded-xl flex items-center justify-center transition-all ${isPeriodLocked && !isAdmin ? 'text-slate-200 cursor-not-allowed' : 'text-red-300 hover:text-red-500 shadow-sm'}`} title="إلغاء المستند"><Ban size={16} /></button>
                      <button onClick={(e) => { e.stopPropagation(); handleViewAudit(e, inv); }} className="w-9 h-9 bg-white border border-slate-100 rounded-xl text-slate-900 flex items-center justify-center hover:bg-slate-900 hover:text-white" title="تاريخ التدقيق"><Fingerprint size={16}/></button>
                      <button onClick={(e) => handleOpenSettlements(e, inv)} className="w-9 h-9 bg-white border border-slate-100 rounded-xl text-blue-500 flex items-center justify-center hover:shadow-md" title="سجل الدفعات"><History size={16}/></button>
                    </div>
                  </div>
                </div>
              );
            }}
          </List>
        )}
      </Card>

      {/* Pagination Controls */}
      {filteredInvoices.length > pageSize && (
        <div className="flex items-center justify-between bg-white p-4 rounded-[20px] border border-slate-100 shadow-sm mt-4" dir="rtl">
          <p className="text-[10px] font-black text-slate-400">
            عرض الفواتير {Math.min(filteredInvoices.length, (page - 1) * pageSize + 1)} - {Math.min(filteredInvoices.length, page * pageSize)} من أصل {filteredInvoices.length}
          </p>
          <div className="flex gap-2">
            <button
              disabled={page === 1}
              onClick={() => setPage(p => Math.max(1, p - 1))}
              className="px-4 py-2 bg-slate-50 border border-slate-100 text-[10px] font-black hover:bg-slate-100 rounded-xl transition-all active:scale-95 disabled:opacity-40 disabled:pointer-events-none text-[#1E4D4D]"
            >
              السابق
            </button>
            <span className="px-4 py-2 bg-[#1E4D4D] text-white rounded-xl text-[10px] font-black">
              {page} / {Math.ceil(filteredInvoices.length / pageSize)}
            </span>
            <button
              disabled={page >= Math.ceil(filteredInvoices.length / pageSize)}
              onClick={() => setPage(p => Math.min(Math.ceil(filteredInvoices.length / pageSize), p + 1))}
              className="px-4 py-2 bg-slate-50 border border-slate-100 text-[10px] font-black hover:bg-slate-100 rounded-xl transition-all active:scale-95 disabled:opacity-40 disabled:pointer-events-none text-[#1E4D4D]"
            >
              التالي
            </button>
          </div>
        </div>
      )}


      </>
      )}
      {lockedScope && (
        <section className="space-y-0 pb-24">
          <div className="flex min-w-0 items-center gap-1 border-b border-slate-100 py-1">
            <ModuleBackButton onClick={() => onNavigate?.('dashboard')} />
            <div className="relative min-w-0 flex-1">
              <input type="text" placeholder={lockedScope === 'SALE' ? 'رقم الفاتورة، العميل، الصنف...' : 'رقم الفاتورة، المورد، الصنف...'} aria-label={lockedScope === 'SALE' ? 'البحث في أرشيف المبيعات' : 'البحث في أرشيف المشتريات'} className="h-12 w-full min-w-0 border-0 border-b border-slate-200 bg-white pr-1.5 pl-7 text-[10px] placeholder:text-[10px] font-bold outline-none focus:border-[#1E4D4D]" value={searchTerm} onChange={event => setSearchTerm(event.target.value)} />
              <Search size={14} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-slate-400" />
            </div>
            <button type="button" aria-label="فتح ملف PDF" title="فتح ملف PDF" onClick={handleOpenArchivePdf} className="flex h-12 w-10 shrink-0 items-center justify-center text-[#1E4D4D] hover:bg-slate-50"><svg viewBox="0 0 40 40" className="h-9 w-9" direction="ltr" aria-hidden="true" focusable="false">
                  <circle cx="20" cy="20" r="18.2" fill="#FFFFFF" stroke="#DC2626" strokeWidth="1.6" />
                  <path d="M13.5 9.5h8.5l4.5 4.5v16.5a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-19a2 2 0 0 1 2-2z" fill="#DC2626" />
                  <path d="M22 9.5v4.5h4.5z" fill="#FCA5A5" />
                  <rect x="11.5" y="19.5" width="17" height="7.5" rx="1.5" fill="#FFFFFF" />
                  <text x="20" y="25.2" textAnchor="middle" fill="#DC2626" fontSize="6.2" fontWeight="900" fontFamily="sans-serif">PDF</text>
                </svg></button>
            <div className="relative shrink-0">
              <button type="button" aria-label="المزيد من الخيارات" aria-expanded={isMoreMenuOpen} aria-haspopup="menu" onClick={() => setIsMoreMenuOpen(current => !current)} className="relative flex h-12 w-10 items-center justify-center text-slate-600 hover:bg-slate-50"><MoreVertical size={19} />
                {activeDateFilterCount > 0 && <span className="absolute -left-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-emerald-600 px-1 text-[9px] text-white">{activeDateFilterCount}</span>}
              </button>
              {isMoreMenuOpen && (
                <>
                  <button type="button" aria-label="إغلاق القائمة" className="fixed inset-0 z-40 cursor-default" onClick={() => setIsMoreMenuOpen(false)} />
                  <div role="menu" aria-label="خيارات الأرشيف" className="absolute left-0 top-full z-50 mt-2 w-52 overflow-hidden border border-slate-100 bg-white py-1 shadow-xl">
                    <button type="button" role="menuitem" onClick={() => { setIsMoreMenuOpen(false); openAdvancedSearch(); }} className="flex w-full items-center gap-3 px-3 py-3 text-right text-xs font-bold text-slate-700 hover:bg-slate-50"><Search size={15} /> بحث متقدم</button>
                    <button type="button" role="menuitem" onClick={() => { setIsMoreMenuOpen(false); void handlePrintArchive(); }} className="flex w-full items-center gap-3 px-3 py-3 text-right text-xs font-bold text-slate-700 hover:bg-slate-50"><Printer size={15} /> طباعة</button>
                    <button type="button" role="menuitem" onClick={() => { setIsMoreMenuOpen(false); void handleShareArchivePdf(); }} className="flex w-full items-center gap-3 px-3 py-3 text-right text-xs font-bold text-slate-700 hover:bg-slate-50"><Share2 size={15} /> مشاركة PDF</button>
                    <button type="button" role="menuitem" onClick={() => { setIsMoreMenuOpen(false); void handleExportArchiveCsv(); }} className="flex w-full items-center gap-3 px-3 py-3 text-right text-xs font-bold text-slate-700 hover:bg-slate-50"><FileSpreadsheet size={15} /> تصدير Excel (CSV)</button>
                  </div>
                </>
              )}
            </div>
          </div>
          <div className="flex w-full items-center gap-2 overflow-x-auto whitespace-nowrap px-1 py-1.5">
            {([{ value: 'ALL', label: 'الكل' }, { value: 'INVOICES', label: 'فواتير' }, { value: 'RETURNS', label: 'مرتجعات' }, { value: 'UNPAID', label: 'غير مسدد' }] as const).map(option => (
              <button key={option.value} type="button" aria-pressed={quickFilter === option.value} onClick={() => setQuickFilter(option.value)} className={`shrink-0 rounded-full border px-4 py-2 text-[10px] font-black ${quickFilter === option.value ? 'border-[#1E4D4D] bg-[#1E4D4D] text-white' : 'border-slate-200 bg-white text-slate-500'}`}>{option.label}</button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-0 border-y border-slate-100">
            {[
              { label: lockedScope === 'SALE' ? 'إجمالي المبيعات' : 'إجمالي المشتريات', value: archiveStats.amount.toLocaleString('ar') + ' ' + currency },
              { label: 'عدد الفواتير', value: archiveStats.invoices.toLocaleString('ar') },
              { label: 'عدد المرتجعات', value: archiveStats.returns.toLocaleString('ar') },
              { label: 'إجمالي غير المسدد', value: archiveStats.unpaidAmount.toLocaleString('ar') + ' ' + currency }
            ].map((stat, index) => <div key={stat.label} className={`min-w-0 border-b border-slate-100 px-3 py-2 ${index % 2 === 0 ? 'border-l border-slate-100' : ''}`}><p className="truncate text-[9px] font-bold text-slate-400">{stat.label}</p><p className="mt-1 truncate text-sm font-black tabular-nums text-[#1E4D4D]">{stat.value}</p></div>)}
          </div>
          <div className="overflow-hidden bg-white">
            <div className="flex items-center gap-2 border-b border-slate-100 px-3 py-2 text-[9px] font-black text-slate-500">
              <div className="min-w-0 flex-[1.35]">{lockedScope === 'SALE' ? 'العميل' : 'المورد'}</div><div className="min-w-0 flex-1">رقم الفاتورة</div><div className="min-w-0 flex-1 text-center">المبلغ</div><div className="min-w-0 flex-1 text-left">التاريخ</div>
            </div>

            {archiveLoadError ? <div role="alert" className="px-4 py-10 text-center text-xs font-black text-red-700 bg-red-50/70"><p>تعذر تحميل أرشيف الفواتير لعدم توفر سياق فرع موثوق</p><p className="mt-1 text-[10px] font-bold text-red-600/90">{archiveLoadError}</p></div> : filteredInvoices.length === 0 ? <div className="px-4 py-12 text-center text-xs font-bold text-slate-400">لا توجد فواتير مطابقة لهذا الأرشيف</div> : (
              <List direction="rtl" height={Math.min(600, Math.max(300, filteredInvoices.length * 92))} itemCount={filteredInvoices.length} itemSize={92} width="100%" className="custom-scrollbar">
                {({ index, style }) => {
                  const inv = filteredInvoices[index];
                  if (!inv) return null;
                  const id = inv.entityType === 'SALE' ? (inv.SaleID || inv.id) : (inv.invoiceId || inv.purchase_id || inv.id);
                  const displayNumber = resolveArchiveInvoiceDisplayNumber(inv, inv.entityType);
                  const partner = resolveArchivePartnerName(inv, archiveSuppliers, archiveCustomers);
                  const total = getInvoiceTotal(inv);
                  const isReturn = isReturnInvoice(inv);
                  const isPeriodLocked = lockedInvoices[id] || false;
                  return (
                    <div key={id} style={style} onClick={() => handleOpenInvoice(inv)} dir="rtl" className="flex h-full flex-col border-b border-slate-50 px-3 text-[9px] hover:bg-slate-50 cursor-pointer">
                      <div className="flex min-h-0 flex-1 items-center gap-2">
                        <div className="min-w-0 flex-[1.35] truncate font-black text-slate-700">{String(partner || '')}</div>
                        <div className="min-w-0 flex-1 truncate font-black text-[#1E4D4D]"><span title={displayNumber}>{displayNumber}</span>{isReturn && <span className="mr-1 rounded-full bg-amber-50 px-1.5 py-0.5 text-[8px] font-black text-amber-700">مرتجع</span>}{isPeriodLocked && <Lock size={10} className="mr-1 inline text-amber-500" />}</div>
                        <div className="min-w-0 flex-1 text-center font-black tabular-nums text-[#1E4D4D]">{total.toLocaleString('ar')}</div>
                        <div className="min-w-0 flex-1 text-left text-slate-500">{formatArchiveDate(inv.date || inv.Date)}</div>
                      </div>
                      <div className="flex h-8 shrink-0 items-center justify-end gap-1">
                        {inv.InvoiceStatus === 'POSTED' || inv.invoiceStatus === 'POSTED' ? <button type="button" title="إلغاء الترحيل والتعديل" onClick={event => handleUnpostAndEdit(event, inv)} className="rounded-md bg-indigo-50 p-1 text-indigo-600"><Edit3 size={11} /></button> : <button type="button" title="تعديل" onClick={event => { event.stopPropagation(); handleOpenInvoice(inv); }} className="rounded-md bg-emerald-50 p-1 text-emerald-600"><Edit3 size={11} /></button>}
                        <button type="button" title="تعديل مالي" onClick={event => { event.stopPropagation(); setTargetInvoice(inv); setIsAdjModalOpen(true); }} className="rounded-md bg-amber-50 p-1 text-amber-600"><Tag size={11} /></button>
                        <button type="button" title="إلغاء الفاتورة" onClick={event => handleCancelInvoice(event, inv)} className="rounded-md bg-red-50 p-1 text-red-500"><Ban size={11} /></button>
                        <button type="button" title="سجل الدفعات" onClick={event => handleOpenSettlements(event, inv)} className="rounded-md bg-blue-50 p-1 text-blue-500"><History size={11} /></button>
                        <button type="button" title="تاريخ التدقيق" onClick={event => handleViewAudit(event, inv)} className="rounded-md bg-slate-100 p-1 text-slate-600"><Fingerprint size={11} /></button>
                      </div>
                    </div>
                  );
                }}
              </List>
            )}
          </div>
          {hasActiveFilters && filteredInvoices.length === 0 && <button type="button" onClick={resetFilters} className="w-full rounded-xl bg-slate-100 px-3 py-3 text-[10px] font-black text-[#1E4D4D]">إعادة تعيين الفلاتر</button>}
        </section>
      )}
      {lockedScope && <button type="button" aria-label={lockedScope === 'SALE' ? 'إنشاء فاتورة مبيعات' : 'إنشاء فاتورة مشتريات'} onClick={() => onNavigate?.(lockedScope === 'SALE' ? 'sales' : 'purchases')} className="fixed bottom-6 right-5 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-[#10B981] text-white shadow-xl shadow-emerald-900/20 active:scale-95"><Plus size={25} /></button>}
      <Modal
        isOpen={isDateModalOpen}
        onClose={() => setIsDateModalOpen(false)}
        title={lockedScope ? 'بحث متقدم في الأرشيف' : 'تحديد فترة الأرشيف'}
        maxWidth={lockedScope ? 'sm:max-w-sm' : 'sm:max-w-md'}
        positionClass="items-center"
      >
        <div className={lockedScope ? "max-h-[80dvh] overflow-y-auto space-y-2 py-0" : "space-y-4 py-2"} dir="rtl">
          <div className={lockedScope ? 'space-y-1' : 'space-y-2'}>
            <p className="text-xs font-black text-slate-600">أساس البحث بالتاريخ</p>
            <div className={`grid grid-cols-2 ${lockedScope ? 'gap-1.5' : 'gap-2'}`}>
              <button type="button" onClick={() => setCalendarDateFilter(current => ({ ...current, basis: 'DOCUMENT' }))} aria-pressed={calendarDateFilter.basis === 'DOCUMENT'} className={`rounded-xl border px-3 ${lockedScope ? 'py-2' : 'py-3'} text-xs font-black ${calendarDateFilter.basis === 'DOCUMENT' ? 'border-[#1E4D4D] bg-[#1E4D4D] text-white' : 'border-slate-200 bg-slate-50 text-slate-600'}`}>
                تاريخ الفاتورة
              </button>
              <button type="button" onClick={() => setCalendarDateFilter(current => ({ ...current, basis: 'CREATED' }))} aria-pressed={calendarDateFilter.basis === 'CREATED'} className={`rounded-xl border px-3 ${lockedScope ? 'py-2' : 'py-3'} text-xs font-black ${calendarDateFilter.basis === 'CREATED' ? 'border-[#1E4D4D] bg-[#1E4D4D] text-white' : 'border-slate-200 bg-slate-50 text-slate-600'}`}>
                تاريخ الإنشاء
              </button>
            </div>
            {!lockedScope && <p className="text-[10px] leading-5 text-slate-400">
              تاريخ الفاتورة هو التاريخ الظاهر في الأرشيف. تاريخ الإنشاء هو وقت إدخال السجل ولا يتغير عند تعديل تاريخ الفاتورة.
            </p>}
          </div>
          <div className={lockedScope ? 'space-y-1' : 'space-y-2'}>
            <p className="text-xs font-black text-slate-600">نوع الفترة</p>
            <div className={`grid grid-cols-3 ${lockedScope ? 'gap-1.5' : 'gap-2'}`}>
              {([
                { value: 'DAY', label: 'يومي' },
                { value: 'MONTH', label: 'شهري' },
                { value: 'YEAR', label: 'سنوي' }
              ] as const).map(option => (
                <button key={option.value} type="button" onClick={() => setCalendarDateFilter(current => ({ ...current, granularity: option.value, start: '', end: '' }))} aria-pressed={calendarDateFilter.granularity === option.value} className={`rounded-xl border px-2 ${lockedScope ? 'py-2' : 'py-2.5'} text-xs font-black ${calendarDateFilter.granularity === option.value ? 'border-[#1E4D4D] bg-emerald-50 text-[#1E4D4D]' : 'border-slate-200 bg-white text-slate-500'}`}>
                  {option.label}
                </button>
              ))}
            </div>
          </div>
          <div className={`grid grid-cols-2 ${lockedScope ? 'gap-1.5' : 'gap-3'}`}>
            <label className={lockedScope ? 'space-y-1' : 'space-y-2'}>
              <span className="block text-xs font-black text-slate-600">{calendarDateFilter.granularity === 'DAY' ? 'من تاريخ' : calendarDateFilter.granularity === 'MONTH' ? 'من شهر' : 'من سنة'}</span>
              <input
                type={calendarDateFilter.granularity === 'DAY' ? 'date' : calendarDateFilter.granularity === 'MONTH' ? 'month' : 'number'}
                min={calendarDateFilter.granularity === 'YEAR' ? '1900' : undefined}
                max={calendarDateFilter.granularity === 'YEAR' ? '9999' : undefined}
                step={calendarDateFilter.granularity === 'YEAR' ? '1' : undefined}
                inputMode={calendarDateFilter.granularity === 'YEAR' ? 'numeric' : undefined}
                value={calendarDateFilter.start}
                dir="ltr"
                lang="en"
                onChange={event => setCalendarDateFilter(current => ({ ...current, start: event.target.value }))}
                className={`w-full min-w-0 rounded-xl border-2 border-slate-200 bg-white px-2 ${lockedScope ? 'py-2' : 'py-3'} text-center text-xs font-bold text-slate-700 outline-none focus:border-[#1E4D4D]`}
              />
            </label>
            <label className={lockedScope ? 'space-y-1' : 'space-y-2'}>
              <span className="block text-xs font-black text-slate-600">{calendarDateFilter.granularity === 'DAY' ? 'إلى تاريخ' : calendarDateFilter.granularity === 'MONTH' ? 'إلى شهر' : 'إلى سنة'}</span>
              <input
                type={calendarDateFilter.granularity === 'DAY' ? 'date' : calendarDateFilter.granularity === 'MONTH' ? 'month' : 'number'}
                min={calendarDateFilter.granularity === 'YEAR' ? '1900' : undefined}
                max={calendarDateFilter.granularity === 'YEAR' ? '9999' : undefined}
                step={calendarDateFilter.granularity === 'YEAR' ? '1' : undefined}
                inputMode={calendarDateFilter.granularity === 'YEAR' ? 'numeric' : undefined}
                value={calendarDateFilter.end}
                dir="ltr"
                lang="en"
                onChange={event => setCalendarDateFilter(current => ({ ...current, end: event.target.value }))}
                className={`w-full min-w-0 rounded-xl border-2 border-slate-200 bg-white px-2 ${lockedScope ? 'py-2' : 'py-3'} text-center text-xs font-bold text-slate-700 outline-none focus:border-[#1E4D4D]`}
              />
            </label>
          </div>
          {lockedScope && (
            <div className={lockedScope ? 'space-y-1 border-t border-slate-100 pt-2' : 'space-y-2 border-t border-slate-100 pt-3'}>
              <p className="text-xs font-black text-slate-600">ترتيب النتائج</p>
              <div className={`grid grid-cols-3 ${lockedScope ? 'gap-1.5' : 'gap-2'}`}>
                {(['date', 'total', 'id'] as const).map(option => (
                  <button key={option} type="button" aria-pressed={draftSortBy === option} onClick={() => { if (draftSortBy === option) setDraftSortOrder(current => current === 'asc' ? 'desc' : 'asc'); else { setDraftSortBy(option); setDraftSortOrder('desc'); } }} className={`rounded-lg px-2 ${lockedScope ? 'py-2' : 'py-2.5'} text-[10px] font-black ${draftSortBy === option ? 'bg-[#1E4D4D] text-white' : 'bg-slate-100 text-slate-600'}`}>
                    {option === 'date' ? 'التاريخ' : option === 'total' ? 'الإجمالي' : 'المرجع'}{draftSortBy === option ? (draftSortOrder === 'asc' ? ' ↑' : ' ↓') : ''}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className={lockedScope ? 'flex gap-1.5 border-t border-slate-100 pt-2' : 'flex gap-2 border-t border-slate-100 pt-3'}>
            {lockedScope ? (
              <>
                <button type="button" onClick={resetAdvancedSearch} className={`flex-1 rounded-xl bg-slate-100 px-4 ${lockedScope ? 'py-2' : 'py-3'} text-xs font-black text-slate-600`}>إعادة تعيين</button>
                <button type="button" onClick={applyAdvancedSearch} className={`flex-1 rounded-xl bg-[#1E4D4D] px-4 ${lockedScope ? 'py-2' : 'py-3'} text-xs font-black text-white shadow-md`}>تطبيق الفلترة</button>
              </>
            ) : (
              <>
                <button type="button" onClick={() => setIsDateModalOpen(false)} className="flex-1 rounded-xl bg-slate-100 px-4 py-3 text-xs font-black text-slate-600">إلغاء</button>
                <button type="button" onClick={confirmCalendarRange} className="flex-1 rounded-xl bg-[#1E4D4D] px-4 py-3 text-xs font-black text-white shadow-md">اعتماد الفترة</button>
              </>
            )}
          </div>
        </div>
      </Modal>

      <Modal isOpen={isSettlementModalOpen} onClose={() => setIsSettlementModalOpen(false)} title="سجل سدادات الفاتورة">
         {targetInvoice && (
           <div className="space-y-6 py-2" dir="rtl">
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 flex justify-between items-center">
                 <div>
                    <p className="text-[10px] font-black text-slate-400 uppercase">إجمالي المستند</p>
                    <h3 className="text-lg font-black text-[#1E4D4D]">{finalTotals[targetInvoice.entityType === 'SALE' ? (targetInvoice.SaleID || targetInvoice.id) : (targetInvoice.invoiceId || targetInvoice.purchase_id || targetInvoice.id)]?.toLocaleString()} {currency}</h3>
                 </div>
                 {getPaymentStatusBadge(targetInvoice, finalTotals[targetInvoice.entityType === 'SALE' ? (targetInvoice.SaleID || targetInvoice.id) : (targetInvoice.invoiceId || targetInvoice.purchase_id || targetInvoice.id)] || 0)}
              </div>

              <div className="space-y-3">
                 <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest mr-2">سجل الدفعات (Vouchers)</h4>
                 {settlementHistory.length === 0 ? (
                    <div className="py-10 text-center opacity-30 italic font-bold text-xs">لا توجد دفعات مرتبطة بهذا المستند حالياً</div>
                 ) : (
                    <div className="space-y-2">
                       {settlementHistory.map(s => (
                         <div key={s.id} className="p-4 bg-white border border-slate-100 rounded-2xl flex justify-between items-center shadow-sm">
                            <div className="flex items-center gap-3">
                               <div className="w-8 h-8 bg-emerald-50 text-emerald-600 rounded-lg flex items-center justify-center"><Banknote size={14}/></div>
                               <div>
                                  <p className="font-black text-[#1E4D4D] text-xs">سند مالي رقم #{s.voucherId}</p>
                                  <p className="text-[9px] font-bold text-slate-400 flex items-center gap-1"><Clock size={8}/> {formatDateEN(s.date)}</p>
                               </div>
                            </div>
                            <span className="font-black text-emerald-600 text-sm">{s.amount.toLocaleString()}</span>
                         </div>
                       ))}
                    </div>
                 )}
              </div>
           </div>
         )}
      </Modal>

      {targetInvoice && (
        <AdjustmentForm 
          isOpen={isAdjModalOpen}
          onClose={() => setIsAdjModalOpen(false)}
          invoiceId={targetInvoice.entityType === 'SALE' ? (targetInvoice.SaleID || targetInvoice.id) : (targetInvoice.invoiceId || targetInvoice.purchase_id || targetInvoice.id)}
          currency={currency}
          onSave={async (adj) => {
            const id = targetInvoice.entityType === 'SALE' ? (targetInvoice.SaleID || targetInvoice.id) : (targetInvoice.invoiceId || targetInvoice.purchase_id || targetInvoice.id);
            try {
              if (!adj.id || adj.AdjustmentID !== adj.id) {
                throw new Error('معرّف التعديل المالي غير موحّد.');
              }
              await AdjustmentRepository.save({
                ...adj,
                id: adj.id,
                AdjustmentID: adj.id,
                InvoiceID: id
              });
              addToast("تمت إضافة التعديل المالي بنجاح ✅", "success");
              refreshGlobal();
            } catch (error: unknown) {
              const message = error instanceof Error ? error.message : "سبب غير معروف";
              addToast(`تعذر حفظ التعديل المالي: ${message}`, "error");
              throw error;
            }
          }}
        />
      )}
    </div>
  );
};

export default InvoicesArchiveModule;
