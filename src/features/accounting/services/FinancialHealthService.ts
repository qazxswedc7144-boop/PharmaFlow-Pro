
import { db, getCurrentUserSession } from '@/core/db';
import { FinancialHealthSnapshot, SystemAlert, Sale, Purchase, Product, CashFlow, UnifiedInvoice } from '@/types';
import { IS_PREVIEW } from '@/constants';
import { AnomalyScoringEngine } from '@/services/audit/AnomalyScoringEngine';
import { isInvoiceCancelled } from '@/features/reports/utils/invoiceStatus';

// Adapter to safely maps UnifiedInvoice to Sale
function mapInvoiceToSale(inv: UnifiedInvoice): Sale {
  return {
    ...inv,
    SaleID: inv.id,
    customerId: inv.partnerId,
    branchId: 'main',
    totalCost: inv.subtotal * 0.7, // COGS estimate
    InvoiceStatus: isInvoiceCancelled(inv) ? 'CANCELLED' : inv.documentStatus,
    paidAmount: inv.paidAmount,
    items: inv.items,
    finalTotal: inv.finalTotal,
    paymentStatus: inv.paymentStatus
  } as unknown as Sale;
}

// Adapter to safely maps UnifiedInvoice to Purchase
function mapInvoiceToPurchase(inv: UnifiedInvoice): Purchase {
  return {
    ...inv,
    purchase_id: inv.id,
    supplierId: inv.partnerId,
    supplierName: inv.partnerName,
    invoiceStatus: isInvoiceCancelled(inv) ? 'CANCELLED' : inv.documentStatus,
    paidAmount: inv.paidAmount,
    totalAmount: inv.finalTotal,
    status: inv.financialStatus === 'Paid' ? 'PAID' : 'UNPAID',
    items: inv.items,
    finalTotal: inv.finalTotal
  } as unknown as Purchase;
}

export interface HealthKPIs {
  cashBalance: number;
  accountsReceivable: number;
  accountsPayable: number;
  inventoryValue: number;
  grossProfit: number;
  netProfit: number;
  collectionRate: number;
  supplierPaymentRatio: number;
  stockTurnoverRatio: number;
}

export interface HealthBreakdown {
  liquidity: number;
  profitability: number;
  stockEfficiency: number;
  debtManagement: number;
}

export class FinancialHealthService {
  
  /**
   * Main entry point to refresh financial health data
   */
  static async refreshHealthMonitor(): Promise<FinancialHealthSnapshot> {
    const session = getCurrentUserSession();
    const tenantId = session.tenantId;
    if (!tenantId) {
      throw new Error('FAIL_CLOSED: لا يمكن تحديث المؤشر المالي دون جلسة مؤسسة نشطة.');
    }
    const assertTenantSession = () => {
      if (getCurrentUserSession().tenantId !== tenantId) {
        throw new Error('FAIL_CLOSED: تغيرت المؤسسة النشطة أثناء تحديث المؤشر المالي.');
      }
    };
    const now = new Date().toISOString();
    const today = now.split('T')[0] || '';

    // Read all source records using the captured tenant context.
    const [rawSales, rawPurchases, products, cashFlow] = await Promise.all([
      db.invoices.where('tenantId').equals(tenantId).filter(invoice => invoice.type === 'SALE').toArray(),
      db.invoices.where('tenantId').equals(tenantId).filter(invoice => invoice.type === 'PURCHASE').toArray(),
      db.products.where('tenantId').equals(tenantId).toArray(),
      db.cashFlow.where('tenantId').equals(tenantId).toArray()
    ]);
    assertTenantSession();

    const sales = rawSales.map(mapInvoiceToSale);
    const purchases = rawPurchases.map(mapInvoiceToPurchase);

    // 2. Calculate KPIs
    const kpis = await this.calculateKPIs(sales, purchases, products, cashFlow);
    assertTenantSession();

    // 3. Detect Risks & Generate Alerts
    await this.detectRisks(kpis, sales, purchases, products, tenantId, assertTenantSession);

    // 4. Calculate Health Score
    const breakdown = this.calculateBreakdown(kpis);
    const score = Math.round(
      (breakdown.liquidity * 0.3) + 
      (breakdown.profitability * 0.3) + 
      (breakdown.stockEfficiency * 0.2) + 
      (breakdown.debtManagement * 0.2)
    );

    // 5. Generate Insights
    const insights = this.generateInsights(kpis, breakdown);

    // 6. Create Snapshot
    const snapshot: FinancialHealthSnapshot = {
      id: db.generateId('HEALTH'),
      date: today,
      score,
      metrics: kpis,
      breakdown,
      insights,
      tenantId
    };

    // Save the snapshot inside a transaction and pin the write to the captured tenant.
    await db.safeTransaction('rw', ['financialHealthSnapshots'], async (tx) => {
      assertTenantSession();
      await tx.table('financialHealthSnapshots').put(snapshot);
    });

    return snapshot;
  }

  private static async calculateKPIs(sales: Sale[], purchases: Purchase[], products: Product[], cashFlow: CashFlow[]): Promise<HealthKPIs> {
    // Cash Balance
    const cashBalance = cashFlow.reduce((acc, curr) => {
      return curr.type === 'دخل' ? acc + curr.amount : acc - curr.amount;
    }, 0);

    // Accounts Receivable (Unpaid Sales)
    const accountsReceivable = sales
      .filter(s => s.paymentStatus === 'Credit' && !isInvoiceCancelled(s))
      .reduce((acc, s) => acc + (s.finalTotal - (s.paidAmount || 0)), 0);

    // Accounts Payable (Unpaid Purchases)
    const accountsPayable = purchases
      .filter(p => p.status === 'UNPAID' && !isInvoiceCancelled(p))
      .reduce((acc, p) => acc + ((p.totalAmount || p.finalTotal || 0) - (p.paidAmount || 0)), 0);

    // Inventory Value (Cost Price * Stock)
    const inventoryValue = products.reduce((acc, p) => acc + ((p.CostPrice || 0) * (p.StockQuantity || 0)), 0);

    // Gross Profit & Net Profit (Last 30 days)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const recentSales = sales.filter(s => new Date(s.date) >= thirtyDaysAgo && !isInvoiceCancelled(s));
    
    const totalRevenue = recentSales.reduce((acc, s) => acc + s.finalTotal, 0);
    const totalCOGS = recentSales.reduce((acc, s) => acc + (s.totalCost || 0), 0);
    const grossProfit = totalRevenue - totalCOGS;
    
    const recentExpenses = cashFlow.filter(c => c.type === 'خرج' && new Date(c.date) >= thirtyDaysAgo && !c.notes?.includes('مشتريات'));
    const totalExpenses = recentExpenses.reduce((acc, c) => acc + c.amount, 0);
    const netProfit = grossProfit - totalExpenses;

    // Collection Rate % (Paid / Total Credit Sales)
    const creditSales = sales.filter(s => s.paymentStatus === 'Credit' && !isInvoiceCancelled(s));
    const totalCreditAmount = creditSales.reduce((acc, s) => acc + s.finalTotal, 0);
    const totalCollectedAmount = creditSales.reduce((acc, s) => acc + (s.paidAmount || 0), 0);
    const collectionRate = totalCreditAmount > 0 ? (totalCollectedAmount / totalCreditAmount) * 100 : 100;

    // Supplier Payment Ratio (Paid / Total Purchases)
    const activePurchases = purchases.filter(p => !isInvoiceCancelled(p));
    const totalPurchases = activePurchases.reduce((acc, p) => acc + (p.totalAmount || p.finalTotal || 0), 0);
    const totalPaidPurchases = activePurchases.reduce((acc, p) => acc + (p.paidAmount || 0), 0);
    const supplierPaymentRatio = totalPurchases > 0 ? (totalPaidPurchases / totalPurchases) * 100 : 100;

    // Stock Turnover Ratio (COGS / Average Inventory)
    // Simplified: COGS (30d) / Current Inventory Value
    const stockTurnoverRatio = inventoryValue > 0 ? (totalCOGS / inventoryValue) : 0;

    return {
      cashBalance,
      accountsReceivable,
      accountsPayable,
      inventoryValue,
      grossProfit,
      netProfit,
      collectionRate,
      supplierPaymentRatio,
      stockTurnoverRatio
    };
  }

  private static async detectRisks(
    kpis: HealthKPIs,
    sales: Sale[],
    purchases: Purchase[],
    products: Product[],
    tenantId: string,
    assertTenantSession: () => void
  ) {
    const alerts: SystemAlert[] = [];
    const now = new Date().toISOString();

    // 1. AR > 40% of total sales (Last 30 days)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const totalSales30d = sales
      .filter(s => new Date(s.date) >= thirtyDaysAgo && s.InvoiceStatus !== 'CANCELLED')
      .reduce((acc, s) => acc + s.finalTotal, 0);
    
    if (totalSales30d > 0 && (kpis.accountsReceivable / totalSales30d) > 0.4) {
      alerts.push({
        id: db.generateId('ALRT-AR'),
        type: 'FINANCIAL',
        severity: 'HIGH',
        message: 'تحذير: ذمم العملاء تجاوزت 40% من إجمالي المبيعات. خطر في السيولة.',
        timestamp: now,
        isRead: false,
        tenantId
      });
    }

    // 2. AP overdue > 30 days
    const overdueAP = purchases.some(p => {
      if (p.status === 'UNPAID' && p.invoiceStatus !== 'CANCELLED') {
        const pDate = p.date ? new Date(p.date).getTime() : Date.now();
        const diff = (Date.now() - pDate) / (1000 * 3600 * 24);
        return diff > 30;
      }
      return false;
    });
    if (overdueAP) {
      alerts.push({
        id: db.generateId('ALRT-AP'),
        type: 'FINANCIAL',
        severity: 'MEDIUM',
        message: 'تنبيه: توجد فواتير مشتريات متأخرة السداد لأكثر من 30 يوماً.',
        timestamp: now,
        isRead: false,
        tenantId
      });
    }

    // 3. Negative cash
    if (kpis.cashBalance < 0) {
      alerts.push({
        id: db.generateId('ALRT-CASH'),
        type: 'FINANCIAL',
        severity: 'CRITICAL',
        message: 'حرج: رصيد الصندوق سالب! يرجى مراجعة العمليات المالية فوراً.',
        timestamp: now,
        isRead: false,
        tenantId
      });
    }

    // 4. Stock stagnant > 90 days
    // Simplified: Check products with stock but no sales in 90 days
    const ninetyDaysAgo = new Date();
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
    const stagnantProducts = products.filter(p => {
      if ((p.StockQuantity ?? 0) > 0) {
        const hasRecentSale = sales.some(s => 
          (s.items || []).some(i => i.product_id === p.id) && 
          new Date(s.date) >= ninetyDaysAgo
        );
        return !hasRecentSale;
      }
      return false;
    });
    if (stagnantProducts.length > 5) {
      alerts.push({
        id: db.generateId('ALRT-STOCK'),
        type: 'STOCK',
        severity: 'MEDIUM',
        message: `تنبيه: يوجد ${stagnantProducts.length} أصناف راكدة لم يتم بيعها منذ 90 يوماً.`,
        timestamp: now,
        isRead: false,
        tenantId
      });
    }

    // 5. Profit margin < 5%
    const totalRevenue = kpis.grossProfit + (kpis.grossProfit / 0.2); // Rough estimate if not calculated
    const margin = totalRevenue > 0 ? (kpis.netProfit / totalRevenue) * 100 : 0;
    if (margin < 5 && totalRevenue > 0) {
      alerts.push({
        id: db.generateId('ALRT-PROFIT'),
        type: 'FINANCIAL',
        severity: 'HIGH',
        message: 'تحذير: هامش الربح الصافي أقل من 5%. كفاءة التشغيل منخفضة.',
        timestamp: now,
        isRead: false,
        tenantId
      });
    }

    // Save alerts (only if not already present and unread to avoid flooding).
    // Older records may store the flag as numeric 0; current records use boolean false.
    let criticalThresholdReached = false;
    await db.safeTransaction('rw', ['systemAlerts'], async (tx) => {
      assertTenantSession();
      const alertTable = tx.table('systemAlerts');
      const existingAlerts = await alertTable
        .where('tenantId').equals(tenantId)
        .filter((a: any) => a.isRead === false || (a.isRead as any) === 0)
        .toArray();
      assertTenantSession();

      for (const alert of alerts) {
        const isDuplicate = existingAlerts.some((a: any) => a.message === alert.message && a.severity === alert.severity);
        if (!isDuplicate) {
          // Check the captured tenant immediately before every actual IndexedDB write.
          assertTenantSession();
          await alertTable.put(alert);

          if (alert.severity === 'CRITICAL') {
            const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
            const criticalCount = await alertTable
              .where('tenantId').equals(tenantId)
              .filter((a: any) => a.severity === 'CRITICAL' && a.timestamp > oneDayAgo)
              .count();
            if (criticalCount >= 10) criticalThresholdReached = true;
          }
        }
      }
    });

    if (criticalThresholdReached) {
      assertTenantSession();
      console.error("CRITICAL THRESHOLD REACHED via Financial Health Monitor 🛡️");
      if (!IS_PREVIEW) {
        await AnomalyScoringEngine.calculateCurrentRiskScore();
      } else {
        console.warn("PREVIEW GUARD: Critical threshold reached in Health Monitor, but bypassing RECOVERY_MODE.");
      }
    }
  }

  private static calculateBreakdown(kpis: HealthKPIs): HealthBreakdown {
    // Liquidity (Cash vs AP)
    let liquidity = 100;
    if (kpis.cashBalance < 0) liquidity = 0;
    else if (kpis.accountsPayable > 0) {
      const ratio = kpis.cashBalance / kpis.accountsPayable;
      liquidity = Math.min(100, ratio * 50); // 2.0 ratio = 100 score
    }

    // Profitability
    let profitability = Math.min(100, (kpis.netProfit / 5000) * 100); // Target 5k profit
    if (kpis.netProfit < 0) profitability = 0;

    // Stock Efficiency
    let stockEfficiency = Math.min(100, kpis.stockTurnoverRatio * 20); // Target 5.0 turnover

    // Debt Management
    let debtManagement = kpis.collectionRate; // Direct mapping

    return {
      liquidity: Math.max(0, liquidity),
      profitability: Math.max(0, profitability),
      stockEfficiency: Math.max(0, stockEfficiency),
      debtManagement: Math.max(0, debtManagement)
    };
  }

  private static generateInsights(kpis: HealthKPIs, breakdown: HealthBreakdown): string[] {
    const insights: string[] = [];

    if (breakdown.debtManagement < 70) {
      insights.push("كفاءة التحصيل من العملاء في تراجع، يرجى متابعة المديونيات.");
    }
    if (breakdown.stockEfficiency < 50) {
      insights.push("مخاطر تراكم المخزون الراكد مرتفعة، يرجى مراجعة سياسة الشراء.");
    }
    if (kpis.accountsPayable > kpis.cashBalance * 1.5) {
      insights.push("نسبة التركيز لدى الموردين مرتفعة، خطر في سداد الالتزامات.");
    }
    if (breakdown.profitability > 80) {
      insights.push("أداء ربحي ممتاز خلال الفترة الحالية.");
    }

    return insights;
  }

  static async getLatestSnapshot(): Promise<FinancialHealthSnapshot | undefined> {
    const { tenantId } = getCurrentUserSession();
    if (!tenantId) return undefined;
    
    // Explicit ordering by date and filtering by tenant
    const snapshots = await db.financialHealthSnapshots
      .where('tenantId').equals(tenantId)
      .toArray();
    
    if (snapshots.length === 0) return undefined;
    
    // Manual sort and take last as a fallback if reverse().first() is flaky in fake-indexeddb
    return snapshots.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())[0];
  }

  static async getActiveAlerts(): Promise<SystemAlert[]> {
    const { tenantId } = getCurrentUserSession();
    if (!tenantId) return [];
    return await db.systemAlerts
      .where('tenantId').equals(tenantId)
      .filter(a => a.isRead === false || (a.isRead as any) === 0)
      .toArray();
  }
}
