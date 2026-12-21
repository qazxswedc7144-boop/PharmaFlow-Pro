import { GeminiAnalyticsService } from './GeminiAnalyticsService';
import { DashboardAggregationService } from '@/services/dashboard/DashboardAggregationService';
import { configurationService } from '@/services/config/configurationService';
import { useAuthStore } from '@/store/authStore';

export interface DashboardMetrics {
  totalSales: number;
  totalPurchases: number;
  cogs: number;
  grossProfit: number;
  netProfit: number;
  expenses: number;
  topSellingItems: any[];
  mostProfitableItems: any[];
  slowMovingItems: any[];
  lowStockAlerts: any[];
  expiryAlerts: any[];
  anomalies: any[];
  riskScore: 'LOW' | 'MEDIUM' | 'HIGH';
  todaySummary: {
    sales: number;
    profit: number;
    expenses: number;
  };
  recommendations?: string;
  lastUpdated: string;
}

export class AIDashboardEngine {
  private static AI_CACHE_KEY = 'pharmaflow_dashboard_ai_cache';
  private static AI_CACHE_DURATION = 60 * 60 * 1000; // 1 hour for dashboard AI

  static async getMetrics(forceRefresh = false): Promise<DashboardMetrics> {
    // Effective permissions fail closed until the server permission set is loaded.
    const allowAIRecommendations = useAuthStore.getState().hasPermission('api.access');
    const metrics = await this.calculateMetrics(forceRefresh, allowAIRecommendations);
    return metrics;
  }

  private static async calculateMetrics(
    forceRefreshAI = false,
    allowAIRecommendations = false
  ): Promise<DashboardMetrics> {
    const metrics = await DashboardAggregationService.getFullDashboardMetrics(forceRefreshAI);

    // Keep local dashboard KPIs available without issuing an unauthorized AI proxy request.
    if (!allowAIRecommendations) {
      return { ...metrics, recommendations: '' };
    }

    // 9) Optional Gemini Summary
    let recommendations = '';
    const now = Date.now();
    const cachedAI: any = configurationService.getSync(this.AI_CACHE_KEY);
    
    if (!forceRefreshAI && cachedAI && (now - cachedAI.timestamp < this.AI_CACHE_DURATION)) {
      recommendations = cachedAI.recommendations;
    } else {
      try {
        const summaryData = {
          totalSales: metrics.totalSales,
          totalPurchases: metrics.totalPurchases,
          netProfit: metrics.netProfit,
          expenses: metrics.expenses,
          alertsCount: metrics.lowStockAlerts.length + metrics.expiryAlerts.length + metrics.anomalies.length,
          riskScore: metrics.riskScore,
          todaySummary: metrics.todaySummary
        };
        recommendations = await GeminiAnalyticsService.analyzeData("قدم ملخصاً ذكياً وتوصيات بناءً على هذه المؤشرات المالية والتشغيلية للمؤسسة اليوم.", summaryData);
        configurationService.set(this.AI_CACHE_KEY, { recommendations, timestamp: now }).catch(() => {});
      } catch (e) {
        console.error("Gemini summary failed:", e);
        recommendations = cachedAI?.recommendations || "تعذر الحصول على ملخص ذكي حالياً.";
      }
    }

    return {
      ...metrics,
      recommendations
    };
  }
}
