import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AIDashboardEngine } from './AIDashboardEngine';
import { GeminiAnalyticsService } from './GeminiAnalyticsService';
import { DashboardAggregationService } from '@/services/dashboard/DashboardAggregationService';
import { configurationService } from '@/services/config/configurationService';
import { useAuthStore } from '@/store/authStore';

const localMetrics = {
  totalSales: 1200,
  totalPurchases: 700,
  cogs: 400,
  grossProfit: 800,
  netProfit: 650,
  expenses: 150,
  topSellingItems: [],
  mostProfitableItems: [],
  slowMovingItems: [],
  lowStockAlerts: [],
  expiryAlerts: [],
  anomalies: [],
  riskScore: 'LOW' as const,
  todaySummary: { sales: 300, profit: 180, expenses: 20 },
  lastUpdated: '2026-12-21T00:00:00.000Z'
};

function setPermissions(permissions: string[]) {
  useAuthStore.getState().logout();
  useAuthStore.getState().login(
    { id: 'limited-user', tenantId: 'tenant-a', role: 'CASHIER' } as any,
    'test-access-token',
    { tenantId: 'tenant-a', roles: ['CASHIER'] }
  );
  useAuthStore.getState().setServerPermissions(permissions, true);
}

describe('AIDashboardEngine permission-gated AI recommendations', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setPermissions(['sales.invoice.view', 'purchases.invoice.view']);
    vi.spyOn(DashboardAggregationService, 'getFullDashboardMetrics').mockResolvedValue(localMetrics as any);
    vi.spyOn(GeminiAnalyticsService, 'analyzeData').mockResolvedValue('تحليل ذكي مسموح');
    vi.spyOn(configurationService, 'getSync').mockReturnValue(null as any);
    vi.spyOn(configurationService, 'set').mockResolvedValue(undefined as any);
  });

  it('keeps local dashboard metrics but does not call the AI API for sales-and-purchases-only users', async () => {
    const result = await AIDashboardEngine.getMetrics(false);

    expect(DashboardAggregationService.getFullDashboardMetrics).toHaveBeenCalledOnce();
    expect(GeminiAnalyticsService.analyzeData).not.toHaveBeenCalled();
    expect(result.totalSales).toBe(1200);
    expect(result.todaySummary.sales).toBe(300);
    expect(result.recommendations).toBe('');
  });

  it('allows AI recommendations when the effective api.access permission is present', async () => {
    setPermissions(['sales.invoice.view', 'purchases.invoice.view', 'api.access']);

    const result = await AIDashboardEngine.getMetrics(false);

    expect(GeminiAnalyticsService.analyzeData).toHaveBeenCalledOnce();
    expect(result.recommendations).toBe('تحليل ذكي مسموح');
  });
});
