import { ModuleBackButton } from '@/components/shared/ModuleBackButton';
import React, { useState, useEffect } from 'react';
import {
  matchesTenantSubscriptionFilter,
  formatSaaSDate,
  getSaaSProductionVisibility,
  getPlatformOwnerTenantSubscriptionSummary,
  getTenantSubscriptionDisplay,
  getTenantHistoryModalTitle,
  normalizeSubscriptionDurationInput,
  parseSubscriptionDurationMonths,
  resolveSaaSActiveTab,
  type TenantSubscriptionFilter,
} from './saasLifecycle';
import { 
  Key, RefreshCw, Download, Copy, 
  Check, CheckCircle2, AlertCircle, 
  FileJson, Building, Activity, Network, Plus, Trash2, Sliders,
  Users, ListOrdered, Globe, Server, Award
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { db, getCurrentUserSession } from '@/core/db';
import { TenantSecurityService } from '../security/tenantSecurity';
import { FHIRService } from '../integrations/fhirService';
import { ApiGatewayService, ApiKeyConfig } from '../api/apiGateway';
import { ReviewerSaaSTester } from '@features/saas/components/SubscriptionWidgets';
import { NotificationService } from '@/context/NotificationContext';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { SAAS_PLAN_CATALOG, formatPlanLimit, type SubscriptionPlanCode } from '@/shared/saas/planCatalog';

export function isVerifiedSubscriptionPayload(response: any): boolean {
  const data = response?.data;
  return response?.success === true &&
    Boolean(data) &&
    typeof data.subscriptionStatus === 'string' &&
    typeof data.plan === 'string' &&
    typeof data.currentUsage === 'number' &&
    typeof data.transactionLimit === 'number' &&
    typeof data.allowed === 'boolean' &&
    typeof data.isBlocked === 'boolean';
}

export type SubscriptionDisplayState = 'loading' | 'error' | 'empty' | 'unverified' | 'success';

export function getSubscriptionDisplayState(input: {
  loading: boolean;
  error: string;
  empty: boolean;
  data: unknown;
}): SubscriptionDisplayState {
  if (input.loading) return 'loading';
  if (input.error) return 'error';
  if (input.empty) return 'empty';
  if (!input.data) return 'unverified';
  return 'success';
}

interface SaaSModuleProps {
  onNavigate?: (view: string) => void;
}

export default function SaaSModule({ onNavigate }: SaaSModuleProps) {
  // Tab Navigation: 'dev' (Developers & Integrations Hub) or 'saas' (Global SaaS Operations)
  const [activeTab, setActiveTab] = useState<'dev' | 'saas'>('saas');
  const productionVisibility = getSaaSProductionVisibility(import.meta.env.PROD);
  const visibleTab = resolveSaaSActiveTab(import.meta.env.PROD, activeTab);

  // Tenant Information
  const tenantId = getCurrentUserSession()?.tenantId || "";
  const [tenantKey, setTenantKey] = useState<string>('');
  
  // API Keys state
  const [apiKeys, setApiKeys] = useState<ApiKeyConfig[]>([]);
  const [isCreatingKey, setIsCreatingKey] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<string[]>(['fhir.read', 'inventory.read']);
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null);

  // Sync operations
  const [syncLogs, setSyncLogs] = useState<Array<{ id: string, msg: string, type: 'info' | 'success' | 'warn' | 'error', time: string }>>([]);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncPercentage, setSyncPercentage] = useState(0);

  // FHIR / Interop
  const [fhirInput, setFhirInput] = useState('');
  const [fhirResult, setFhirResult] = useState<any>(null);
  const [interopStatus, setInteropStatus] = useState<string>('');

  // Loaded metadata count
  const [stats, setStats] = useState({
    products: 0,
    sales: 0,
    purchases: 0
  });

  // PLATFORM OWNER STATS
  const [platformMetrics, setPlatformMetrics] = useState<any>(null);
  const [isLoadingMetrics, setIsLoadingMetrics] = useState(true);
  const [metricsError, setMetricsError] = useState<string>('');
  const [activationTenantId, setActivationTenantId] = useState('');
  const [activationPlanCode, setActivationPlanCode] = useState<SubscriptionPlanCode>('BASIC');
  const [activationDurationMonths, setActivationDurationMonths] = useState('1');
  const [isActivatingSubscription, setIsActivatingSubscription] = useState(false);
  const [subscriptionFilter, setSubscriptionFilter] = useState<TenantSubscriptionFilter>('all');
  const [selectedHistoryTenantId, setSelectedHistoryTenantId] = useState<string | null>(null);
  const [selectedHistoryTenantName, setSelectedHistoryTenantName] = useState<string>('');
  const [subscriptionHistory, setSubscriptionHistory] = useState<any[]>([]);
  const [isLoadingSubscriptionHistory, setIsLoadingSubscriptionHistory] = useState(false);
  const [subscriptionHistoryError, setSubscriptionHistoryError] = useState('');
  const [updatingSubscriptionTenantId, setUpdatingSubscriptionTenantId] = useState<string | null>(null);

  // TENANT REGISTRATION STATE (ONBOARDING)
  const [regUsername, setRegUsername] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regTenantName, setRegTenantName] = useState('');
  const [regBranchName, setRegBranchName] = useState('');
  const [isRegistering, setIsRegistering] = useState(false);
  const [registrationSuccessData, setRegistrationSuccessData] = useState<any>(null);
  const [registrationError, setRegistrationError] = useState('');

  // ACTIVE TENANT SUBSCRIPTION STATUS (FOR PHASE 5.1 TRIAL MONITOR)
  const [subLimitData, setSubLimitData] = useState<any>(null);
  const [isLoadingSubscription, setIsLoadingSubscription] = useState(true);
  const [subscriptionError, setSubscriptionError] = useState<string>('');
  const [subscriptionEmpty, setSubscriptionEmpty] = useState(false);

  const availableScopes = [
    { code: 'fhir.read', label: 'قراءة السجلات الطبية (FHIR R4)' },
    { code: 'fhir.write', label: 'كتابة/تحديث الوصفات (FHIR R4)' },
    { code: 'inventory.read', label: 'قراءة مستويات المخزون والأدوية' },
    { code: 'inventory.write', label: 'تحديث المخزن وتعديل النواقص' },
    { code: 'financials.read', label: 'قراءة القيود ومجامع الميزانية' }
  ];

  useEffect(() => {
    // Generate key or load from service
    const key = TenantSecurityService.generateTenantKey(tenantId);
    setTenantKey(key);

    // Load stats
    const fetchStats = async () => {
      try {
        const prodCount = await db.products.count();
        const saleCount = await db.sales.count();
        const purCount = await db.purchases.count();
        setStats({ products: prodCount, sales: saleCount, purchases: purCount });
      } catch (err) {
        console.error("Failed to load statistics:", err);
      }
    };
    fetchStats();

    // Load API Keys
    loadApiKeys();

    // Fetch SaaS indicators
    fetchPlatformMetrics();
    fetchSubscriptionLimitStatus();
  }, []);

  const loadApiKeys = async () => {
    const keys = await ApiGatewayService.getTenantApiKeys(tenantId);
    setApiKeys(keys);
  };

  /**
   * Fetch platform metrics
   */
  const fetchPlatformMetrics = async () => {
    setIsLoadingMetrics(true);
    setMetricsError('');
    try {
      const data: any = await unifiedTransport.get('/api/saas/metrics');
      if (
        data?.success === true &&
        data.metrics &&
        typeof data.metrics.totalTenants === 'number' &&
        typeof data.metrics.totalBranches === 'number' &&
        typeof data.metrics.activeSubscriptions === 'number' &&
        Array.isArray(data.metrics.tenants) &&
        data.metrics.globalStats &&
        typeof data.metrics.globalStats.totalInvoices === 'number'
      ) {
        setPlatformMetrics(data.metrics);
      } else {
        setMetricsError(data?.message || 'بيانات مؤشرات المنصة غير مكتملة أو غير قابلة للتحقق.');
        setPlatformMetrics(null);
      }
    } catch (err: any) {
      console.error(err);
      setPlatformMetrics(null);
      setMetricsError('تعذر تحميل مؤشرات المنصة؛ يلزم التحقق من صلاحية PLATFORM_OWNER والاتصال بالخادم.');
    } finally {
      setIsLoadingMetrics(false);
    }
  };

  /**
   * Read the authenticated tenant's subscription from the server source of truth.
   */
  const fetchSubscriptionLimitStatus = async () => {
    setIsLoadingSubscription(true);
    setSubscriptionError('');
    setSubscriptionEmpty(false);
    setSubLimitData(null);
    if (!tenantId) {
      setSubscriptionError('تعذر تحديد المؤسسة من جلسة المستخدم؛ حالة الاشتراك غير متحقق منها.');
      setIsLoadingSubscription(false);
      return;
    }
    try {
      const response: any = await unifiedTransport.get('/api/saas/subscription-status');
      const data = response?.data;
      if (response?.success === true && !data) {
        setSubscriptionEmpty(true);
        return;
      }
      if (!isVerifiedSubscriptionPayload(response)) {
        setSubscriptionError(response?.message || 'لم يقدم الخادم بيانات اشتراك مكتملة؛ الحالة غير متحقق منها.');
        return;
      }
      setSubLimitData(data);
    } catch (err) {
      console.warn("تعذر التحقق من الاشتراك من الخادم.", err);
      setSubscriptionError('تعذر التحقق من الاشتراك من الخادم؛ لا يمكن تأكيد حالة الباقة أو حدودها.');
    } finally {
      setIsLoadingSubscription(false);
    }
  };

  const handleActivateSubscription = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activationTenantId) {
      NotificationService.warning('اختر المؤسسة المطلوب تفعيل اشتراكها.');
      return;
    }
    const durationMonths = parseSubscriptionDurationMonths(activationDurationMonths);
    if (durationMonths === null) {
      NotificationService.warning('مدة الاشتراك يجب أن تكون عدداً صحيحاً بين 1 و60 شهراً.');
      return;
    }
    setIsActivatingSubscription(true);
    try {
      const response: any = await unifiedTransport.post('/api/saas/activate-subscription', {
        tenantId: activationTenantId,
        planCode: activationPlanCode,
        durationMonths,
      });
      if (response?.success === false) throw new Error(response.message || 'تعذر تفعيل الاشتراك.');
      NotificationService.success(response?.message || 'تم تفعيل الاشتراك وتحديث الترخيص السحابي.');
      await fetchPlatformMetrics();
    } catch (error: any) {
      const message = error?.response?.data?.message || error?.data?.message || error?.message || 'فشل تفعيل الاشتراك من الخادم.';
      NotificationService.error(message);
    } finally {
      setIsActivatingSubscription(false);
    }
  };

  const fetchTenantSubscriptionHistory = async (targetTenantId: string, targetTenantName: string) => {
    setSelectedHistoryTenantId(targetTenantId);
    setSelectedHistoryTenantName(targetTenantName);
    setIsLoadingSubscriptionHistory(true);
    setSubscriptionHistoryError('');
    setSubscriptionHistory([]);
    try {
      const response: any = await unifiedTransport.get(
        `/api/saas/tenants/${encodeURIComponent(targetTenantId)}/subscription-history`
      );
      if (response?.success !== true || !Array.isArray(response.data)) {
        throw new Error(response?.message || 'تعذر تحميل سجل الاشتراكات من الخادم.');
      }
      setSubscriptionHistory(response.data);
    } catch (error: any) {
      setSubscriptionHistoryError(error?.response?.data?.message || error?.data?.message || error?.message || 'تعذر تحميل السجل التاريخي.');
    } finally {
      setIsLoadingSubscriptionHistory(false);
    }
  };

  const handleToggleTenantSubscription = async (tenant: any) => {
    const nextIsActive = !tenant.isActive;
    const actionLabel = nextIsActive ? 'إعادة تفعيل' : 'إيقاف';
    const confirmation = nextIsActive
      ? `هل تؤكد إعادة تفعيل اشتراك مؤسسة "${tenant.name}"؟ سيتم تفعيل الترخيص المرتبط أيضاً.`
      : `هل تؤكد إيقاف اشتراك مؤسسة "${tenant.name}"؟ سيتم إيقاف الترخيص المرتبط أيضاً.`;
    if (!window.confirm(confirmation)) return;

    setUpdatingSubscriptionTenantId(tenant.id);
    try {
      const response: any = await unifiedTransport.post('/api/saas/subscription-status/toggle', {
        tenantId: tenant.id,
        isActive: nextIsActive,
      });
      if (response?.success !== true) {
        throw new Error(response?.message || `تعذر ${actionLabel} الاشتراك.`);
      }
      NotificationService.success(response.message || `تم ${actionLabel} الاشتراك من الخادم.`);
      await fetchPlatformMetrics();
      if (selectedHistoryTenantId === tenant.id) {
        await fetchTenantSubscriptionHistory(tenant.id, tenant.name);
      }
    } catch (error: any) {
      const message = error?.response?.data?.message || error?.data?.message || error?.message || 'فشل تحديث حالة الاشتراك.';
      NotificationService.error(message);
    } finally {
      setUpdatingSubscriptionTenantId(null);
    }
  };

  /**
   * Unified workflow: User Registration -> Tenant Creation -> Main Branch Creation -> Admin User Creation
   */
  const handleTenantRegistration = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!regUsername || !regPassword || !regTenantName) {
      setRegistrationError("الرجاء تعبئة كافة الحقول الرئيسية لإتمام التسجيل.");
      return;
    }

    setIsRegistering(true);
    setRegistrationError('');
    setRegistrationSuccessData(null);

    try {
      const resData: any = await unifiedTransport.post('/api/saas/register-tenant', {
        username: regUsername,
        password: regPassword,
        tenantName: regTenantName,
        branchName: regBranchName || "الفرع الرئيسي",
        planCode: 'TRIAL'
      });

      if (resData && resData.success) {
        setRegistrationSuccessData(resData.data);
        // Clear fields
        setRegUsername('');
        setRegPassword('');
        setRegTenantName('');
        setRegBranchName('');
        // Refresh metrics
        fetchPlatformMetrics();
      } else {
        setRegistrationError(resData?.message || "حدث خطأ أثناء معالجة تسجيل المؤسسة.");
      }
    } catch (err: any) {
      console.error(err);
      setRegistrationError("عذراً، فشلت عملية الاتصال بخادم عزل البيانات SaaS الموحد.");
    } finally {
      setIsRegistering(false);
    }
  };

  const handleGenerateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKeyName) return;

    const newKey: ApiKeyConfig = {
      id: `key-${Math.random().toString(36).substring(4, 10)}`,
      name: newKeyName,
      key: ApiGatewayService.generateApiKey(),
      scopes: selectedScopes as any[],
      status: 'ACTIVE',
      tenantId,
      rateLimitPerMinute: 600,
      totalCalls: 0,
      createdAt: new Date().toISOString()
    };

    await ApiGatewayService.saveApiKey(newKey, tenantId);
    setNewKeyName('');
    setIsCreatingKey(false);
    loadApiKeys();
    addSyncLog(`تم توليد مفتاح المطورين: "${newKey.name}" بنجاح وتعيين الصلاحيات المحددة.`, 'success');
  };

  const handleRevokeKey = async (keyId: string) => {
    if (!confirm("هل أنت متأكد من إلغاء وتجميد مفتاح الاتصال البرمجي هذا فوراً؟ سيتم قطع التكامل البرمجي المرتبط به.")) return;
    await ApiGatewayService.revokeApiKey(keyId, tenantId);
    loadApiKeys();
    addSyncLog(`تم تجميد وإبطال صلاحيات مفتاح الاتصال البرمجي: ${keyId}`, 'warn');
  };

  const handleCopyKey = (key: string, id: string) => {
    navigator.clipboard.writeText(key);
    setCopiedKeyId(id);
    setTimeout(() => setCopiedKeyId(null), 2000);
  };

  const addSyncLog = (msg: string, type: 'info' | 'success' | 'warn' | 'error' = 'info') => {
    setSyncLogs(prev => [
      {
        id: Math.random().toString(),
        msg,
        type,
        time: new Date().toLocaleTimeString('ar-SA')
      },
      ...prev
    ]);
  };

  // Explicitly local-only demo: this flow does not send data to the cloud or post business records.
  const runEncryptedCloudSync = async () => {
    if (isSyncing) return;
    setIsSyncing(true);
    setSyncPercentage(0);
    setSyncLogs([]);

    addSyncLog("بدء محاكاة محلية للمزامنة؛ لن يتم إرسال بيانات إلى الخادم.", "info");
    
    // Step 1: Local-only tenant context demonstration
    await delay(800);
    setSyncPercentage(15);
    addSyncLog(`محاكاة التحقق المحلي من سياق المؤسسة: [${tenantId}].`, "info");

    // Step 2: Display local record counts without uploading them
    await delay(800);
    setSyncPercentage(35);
    addSyncLog(`بيانات محلية للعرض التجريبي: ${stats.products} صنفاً و${stats.sales} فاتورة؛ لم يتم رفعها.`, "info");

    // Step 3: Local-only sample payload encryption
    await delay(1000);
    setSyncPercentage(55);
    
    const samplePayload = {
      recordsCount: stats.products + stats.sales,
      timestamp: new Date().toISOString(),
      integrityHash: "sha256-f51bced"
    };
    const encryptedData = TenantSecurityService.encryptPayload(samplePayload, tenantKey);
    addSyncLog("تم تنفيذ خطوة تشفير تجريبية محلياً فقط؛ لا توجد عملية رفع أو ترحيل.", "info");
    addSyncLog(`Ciphertext: ${encryptedData.substring(0, 48)}...`, "info");

    // Step 4: Local API-key verification simulation; no network transmission
    await delay(1200);
    setSyncPercentage(80);
    addSyncLog("محاكاة فحص إعدادات API Gateway محلياً؛ لا يتم الاتصال بخدمة خارجية.", "info");
    
    const verification = await ApiGatewayService.verifyRequest("pf_live_cloud_sync_ledger_secret_token", "inventory.write", tenantId);
    if (verification.allowed) {
      addSyncLog(`نتيجة فحص محلي تجريبي للمفتاح: "${verification.apiKeyName}".`, "info");
    } else {
      addSyncLog("فشل الفحص المحلي التجريبي لمفتاح API.", "error");
      setIsSyncing(false);
      return;
    }

    // Step 5: Finish the local simulation without posting ledger entries
    await delay(1000);
    setSyncPercentage(100);
    addSyncLog("اكتملت المحاكاة المحلية فقط؛ لم تُرسل بيانات ولم تُرحّل قيود أو أرصدة.", "info");
    setIsSyncing(false);

  };

  // Process FHIR parse testing
  const handleParseFHIR = () => {
    if (!fhirInput) {
      NotificationService.warning("الرجاء إدخال قالب JSON المتوافق أولاً.");
      return;
    }
    try {
      const parsedJSON = JSON.parse(fhirInput);
      const output = FHIRService.parseHospitalPrescription(parsedJSON);
      setFhirResult(output);
      setInteropStatus("SUCCESS");
      addSyncLog(`تم رصد وقراءة وصفة HL7 FHIR بنجاح للمريض: ${output.patientName}. الدواء الموصوف: ${output.medicineName}`, 'success');
    } catch (err: any) {
      setInteropStatus("ERROR");
      setFhirResult(err.message || err);
      addSyncLog(`فشل قراءة الملف الطبي FHIR: ${err.message}`, 'error');
    }
  };

  const loadDefaultFHIRSample = () => {
    const sampleResource = {
      resourceType: "MedicationRequest",
      id: "mr-hospital-dallah-2026-09",
      status: "active",
      intent: "order",
      medicationCodeableConcept: {
        coding: [
          {
            system: "http://www.nlm.nih.gov/research/umls/rxnorm",
            code: "62243009",
            display: "Lipitor 20mg (Atorvastatin Calcium)"
          }
        ],
        text: "Lipitor 20mg (Atorvastatin)"
      },
      subject: {
        reference: "Patient/pat-98231",
        display: "الأستاذ عبد الرحمن الشهري"
      },
      dosageInstruction: [
        {
          sequence: 1,
          text: "قرص واحد يومياً قبل النوم لمدة 30 يوماً"
        }
      ],
      dispenseRequest: {
        quantity: {
          value: 2,
          unit: "boxes"
        }
      }
    };
    setFhirInput(JSON.stringify(sampleResource, null, 2));
    setInteropStatus("DRAFT");
  };

  const delay = (ms: number) => new Promise(res => setTimeout(res, ms));
  const subscriptionDisplayState = getSubscriptionDisplayState({
    loading: isLoadingSubscription,
    error: subscriptionError,
    empty: subscriptionEmpty,
    data: subLimitData,
  });
  const tenantRows = Array.isArray(platformMetrics?.tenants) ? platformMetrics.tenants : [];
  const subscriptionFilterOptions: Array<{ value: TenantSubscriptionFilter; label: string }> = [
    { value: 'all', label: 'الكل' },
    { value: 'active', label: 'نشط' },
    { value: 'ending30', label: 'ينتهي خلال 30 يوماً' },
    { value: 'ending7', label: 'خلال 7 أيام' },
    { value: 'ending3', label: 'خلال 3 أيام' },
    { value: 'ended', label: 'منتهي أو موقوف' },
  ];
  const filteredTenantRows = tenantRows.filter((tenant: any) =>
    matchesTenantSubscriptionFilter({ isActive: tenant.isActive === true, planCode: tenant.planCode, endDate: tenant.endDate }, subscriptionFilter)
  );
  const platformOwnerTenantSummary = getPlatformOwnerTenantSubscriptionSummary(
    subLimitData?.isPlatformOwnerExempt === true,
    tenantId,
    tenantRows,
  );

  return (
    <div className="space-y-7 text-right" dir="rtl">
      {/* SaaS Hub Header */}
      <div className="flex flex-col gap-3 rounded-[24px] border border-indigo-500/20 bg-gradient-to-l from-slate-900 via-indigo-950 to-indigo-900 p-4 text-white shadow-lg sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div className="flex min-w-0 items-start gap-3">
          <ModuleBackButton onClick={() => onNavigate ? onNavigate('dashboard') : window.history.back()} variant="dark" />
          <span className="shrink-0 rounded-xl bg-indigo-500/20 p-2 text-indigo-400">
            <Building size={24} />
          </span>
          <div className="min-w-0">
            <h1 className="text-lg font-black tracking-tight font-sans sm:text-2xl">إدارة المنصة والاشتراكات</h1>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-300">حوكمة المؤسسات وتفعيل التراخيص السحابية</p>
          </div>
        </div>
      </div>

      {/* Developer tools are unavailable in production. */}
      {productionVisibility.showDevTab && (
      <div className="flex gap-4 border-b border-slate-100 dark:border-gray-800 pb-1">
        <button 
          onClick={() => setActiveTab('saas')}
          className={`pb-3 px-2 text-sm font-black flex items-center gap-2 transition-all relative ${
            activeTab === 'saas' 
              ? 'text-indigo-600 dark:text-indigo-400 border-b-2 border-indigo-600 dark:border-indigo-400' 
              : 'text-slate-400 hover:text-slate-600 dark:text-gray-400'
          }`}
        >
          <Server size={18} />
          <span>حوكمة المنصة وتأهيل المستأجرين (SaaS Control Panel)</span>
        </button>
        <button 
          onClick={() => setActiveTab('dev')}
          className={`pb-3 px-2 text-sm font-black flex items-center gap-2 transition-all ${
            activeTab === 'dev' 
              ? 'text-indigo-600 dark:text-indigo-400 border-b-2 border-indigo-600 dark:border-indigo-400' 
              : 'text-slate-400 hover:text-slate-600 dark:text-gray-400'
          }`}
        >
          <Key size={18} />
          <span>المطورين وتكامل المستشفى المتبادل (Clinical Interop & Dev Key)</span>
        </button>
      </div>
      )}

      {/* RENDER ACTIVE TAB */}
      <AnimatePresence mode="wait">
        {visibleTab === 'saas' ? (
          <motion.div 
            key="saas-tab"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="space-y-8"
          >
            {/* Subscription data is displayed only after a verified server response. */}
            {subscriptionDisplayState === 'loading' ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-5 text-sm font-bold text-slate-500 dark:border-gray-700 dark:bg-gray-800">
                جارٍ التحقق من اشتراك المؤسسة من الخادم...
              </div>
            ) : subscriptionDisplayState === 'error' ? (
              <div role="alert" className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm font-bold text-amber-800 dark:border-amber-900 dark:bg-amber-950/20 dark:text-amber-200">
                {subscriptionError}
              </div>
            ) : subscriptionDisplayState === 'empty' ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-5 text-sm font-bold text-slate-500 dark:border-gray-700 dark:bg-gray-800">
                لا يوجد سجل اشتراك للمؤسسة في استجابة الخادم.
              </div>
            ) : subscriptionDisplayState === 'unverified' ? (
              <div role="status" className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm font-bold text-amber-800 dark:border-amber-900 dark:bg-amber-950/20 dark:text-amber-200">
                حالة الاشتراك غير متحقق منها؛ لا يمكن عرض حالة نشطة أو حدود افتراضية.
              </div>
            ) : (
              <>
                <div className={`p-5 rounded-2xl border flex flex-col md:flex-row justify-between items-start md:items-center gap-4 ${
                  subLimitData.isBlocked ? 'bg-red-50 dark:bg-red-950/20 border-red-200 text-red-800 dark:text-red-200'
                    : subLimitData.isWarning ? 'bg-amber-50/70 dark:bg-amber-950/20 border-amber-200 text-amber-800 dark:text-amber-200'
                    : 'bg-emerald-50 dark:bg-emerald-950/20 border-emerald-200 text-emerald-800 dark:text-emerald-200'
                }`}>
                  <div className="space-y-2 flex-grow">
                    <div className="flex items-center gap-2.5">
                      {subLimitData.isBlocked ? <AlertCircle size={22} className="text-red-600" /> : <Activity size={22} className="text-emerald-600" />}
                      <h4 className="font-extrabold text-sm md:text-base">حدود الباقة وحالة الاستخدام للمؤسسة الحالية</h4>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-gray-300">
                      حد العمليات المعتمد من الخادم: <strong>{subLimitData.transactionLimit === -1 ? 'غير محدود' : subLimitData.transactionLimit}</strong>
                      {typeof subLimitData.warningThreshold === 'number' && subLimitData.warningThreshold > 0 ? <> · حد التحذير: <strong>{subLimitData.warningThreshold}</strong></> : null}
                    </p>
                    <div className="w-full bg-slate-200 dark:bg-gray-700 h-2 rounded-full overflow-hidden mt-3 max-w-xl">
                      <div className={`h-full transition-all duration-500 ${subLimitData.isBlocked ? 'bg-red-600' : subLimitData.isWarning ? 'bg-amber-500' : 'bg-emerald-500'}`}
                        style={{ width: `${subLimitData.transactionLimit === -1 ? 100 : Math.min(100, (subLimitData.currentUsage / Math.max(1, subLimitData.transactionLimit)) * 100)}%` }} />
                    </div>
                    <span className="text-[11px] font-mono block mt-1 font-bold">
                      الاستخدام الفعلي: <span className="text-indigo-600 dark:text-indigo-400">{subLimitData.currentUsage}</span>{subLimitData.transactionLimit === -1 ? ' عملية (غير محدود)' : ` / ${subLimitData.transactionLimit} حركة`}.
                    </span>
                  </div>
                  <div className="shrink-0 flex flex-col items-center justify-center p-3 bg-white dark:bg-gray-800 rounded-xl border border-slate-100 dark:border-gray-700 text-center shadow-xs">
                    <span className="text-[10px] text-slate-400 font-bold">حالة الاشتراك</span>
                    <span className="text-sm font-black text-slate-700 dark:text-white mt-1">{subLimitData.planName || subLimitData.plan} / {subLimitData.subscriptionStatus}</span>
                  </div>
                </div>
                <section id="enterprise-plan-panel" className="rounded-3xl border border-slate-100 bg-white p-6 shadow-sm dark:border-gray-700/60 dark:bg-gray-800">
                  <div className="mb-4 flex items-center gap-2.5 text-indigo-600 dark:text-indigo-400">
                    <Award size={22} />
                    <h3 className="text-base font-black">تفاصيل اشتراك المؤسسة والترخيص</h3>
                  </div>
                  {subLimitData.isPlatformOwnerExempt === true && (
                    <div className="mb-3 space-y-2 rounded-xl border border-indigo-200 bg-indigo-50 p-3 text-xs dark:border-indigo-900 dark:bg-indigo-950/30">
                      <span className="inline-flex rounded-full border border-indigo-300 bg-indigo-100 px-2.5 py-1 font-black text-indigo-800 dark:border-indigo-700 dark:bg-indigo-900/60 dark:text-indigo-200">
                        إعفاء مالك المنصة — PLATFORM_OWNER
                      </span>
                      {platformOwnerTenantSummary.tenantStatus === 'active' ? (
                        <p className="font-bold text-slate-700 dark:text-slate-200">
                          اشتراك المؤسسة الفعلي نشط{platformOwnerTenantSummary.planName ? ` — ${platformOwnerTenantSummary.planName}` : ''}؛ ويغطي موظفي المؤسسة وفق سجل الاشتراك المحفوظ.
                        </p>
                      ) : (
                        <p role="status" className="font-bold text-amber-800 dark:text-amber-200">
                          حسابك معفى كمالك للمنصة، لكن المؤسسة نفسها لا تملك اشتراكاً نشطاً للموظفين بعد
                          {platformOwnerTenantSummary.tenantStatus === 'missing' ? ' (لم يُعثر على سجل اشتراك للمؤسسة).' : '.'}
                        </p>
                      )}
                      {platformOwnerTenantSummary.tenantStatus !== 'missing' && (
                        <p className="text-slate-600 dark:text-slate-300">
                          حالة اشتراك المؤسسة الفعلية: {platformOwnerTenantSummary.tenantStatus === 'active' ? 'نشط' : platformOwnerTenantSummary.tenantStatus === 'expired' ? 'منتهي' : 'موقوف'}.
                        </p>
                      )}
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    <div className="rounded-xl bg-slate-50 p-3 dark:bg-gray-900"><span className="block text-xs text-slate-500">اسم المؤسسة</span><strong>{subLimitData.tenantName || 'غير متوفر'}</strong></div>
                    <div className="rounded-xl bg-slate-50 p-3 dark:bg-gray-900"><span className="block text-xs text-slate-500">الباقة</span><strong>{subLimitData.planName || subLimitData.plan || 'غير متوفر'}</strong></div>
                    <div className="rounded-xl bg-slate-50 p-3 dark:bg-gray-900"><span className="block text-xs text-slate-500">حالة الاشتراك</span><strong>{subLimitData.subscriptionStatus || 'غير متحقق منها'}</strong></div>
                    <div className="rounded-xl bg-slate-50 p-3 dark:bg-gray-900"><span className="block text-xs text-slate-500">تاريخ البداية</span><strong>{subLimitData.startsAt ? formatSaaSDate(subLimitData.startsAt) : 'غير محدد'}</strong></div>
                    <div className="rounded-xl bg-slate-50 p-3 dark:bg-gray-900"><span className="block text-xs text-slate-500">تاريخ الانتهاء</span><strong>{subLimitData.expiresAt ? formatSaaSDate(subLimitData.expiresAt) : 'غير محدد'}</strong></div>
                    <div className="rounded-xl bg-slate-50 p-3 dark:bg-gray-900"><span className="block text-xs text-slate-500">حد الفروع</span><strong>{typeof subLimitData.maxBranches === 'number' ? (subLimitData.maxBranches === -1 ? 'غير محدود' : subLimitData.maxBranches) : 'غير متوفر'}</strong></div>
                    <div className="rounded-xl bg-slate-50 p-3 dark:bg-gray-900"><span className="block text-xs text-slate-500">حد المستخدمين</span><strong>{typeof subLimitData.maxUsers === 'number' ? (subLimitData.maxUsers === -1 ? 'غير محدود' : subLimitData.maxUsers) : 'غير متوفر'}</strong></div>
                    <div className="rounded-xl bg-slate-50 p-3 dark:bg-gray-900"><span className="block text-xs text-slate-500">حد العمليات</span><strong>{subLimitData.transactionLimit === -1 ? 'غير محدود' : subLimitData.transactionLimit}</strong></div>
                  </div>
                </section>
              </>
            )}

            {/* Platform Metrics Dashboard */}
            <div className="space-y-4">
              <div className="flex justify-between items-center">
                <div>
                  <h3 className="text-lg font-black text-slate-800 dark:text-white flex items-center gap-2">
                    <Sliders size={20} className="text-indigo-600" />
                    مؤشرات المنصة
                  </h3>
                  <p className="text-xs text-slate-400 dark:text-gray-400">ملخص مؤشرات المؤسسات والفروع والاشتراكات المسجلة في الخادم.</p>
                </div>
                <button 
                  onClick={fetchPlatformMetrics}
                  className="bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold p-2 rounded-xl transition flex items-center gap-1.5 text-xs"
                  title="تحديث البيانات من سيكول"
                >
                  <RefreshCw size={14} className={isLoadingMetrics ? 'animate-spin' : ''} />
                  <span>تحديث المؤشرات</span>
                </button>
              </div>

              {isLoadingMetrics && (
                <div className="rounded-xl border border-slate-200 bg-white p-4 text-xs font-bold text-slate-500 dark:border-gray-700 dark:bg-gray-800">
                  جارٍ تحميل مؤشرات المنصة من الخادم...
                </div>
              )}
              {metricsError && (
                <div role="alert" className="p-3 bg-red-100/80 text-red-700 rounded-xl text-xs font-bold border border-red-200">
                  {metricsError}
                </div>
              )}
              {!isLoadingMetrics && !metricsError && !platformMetrics && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs font-bold text-amber-800 dark:border-amber-900 dark:bg-amber-950/20 dark:text-amber-200">
                  لا توجد بيانات مؤشرات موثوقة متاحة حالياً.
                </div>
              )}

              {platformMetrics && (
                <div className="grid grid-cols-2 md:grid-cols-5 gap-5">
                  <div className="bg-white dark:bg-gray-800 p-5 rounded-2xl border border-slate-100 dark:border-gray-700/60 shadow-xs flex flex-col justify-between">
                    <span className="text-[11px] text-slate-400 font-bold block">إجمالي المؤسسات</span>
                    <div className="flex justify-between items-end mt-2">
                      <span className="text-2xl font-black text-slate-800 dark:text-white font-mono">{platformMetrics.totalTenants}</span>
                      <span className="p-1.5 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-500 rounded-lg">
                        <Users size={16} />
                      </span>
                    </div>
                  </div>

                  <div className="bg-white dark:bg-gray-800 p-5 rounded-2xl border border-slate-100 dark:border-gray-700/60 shadow-xs flex flex-col justify-between">
                    <span className="text-[11px] text-slate-400 font-bold block">الفروع النشطة</span>
                    <div className="flex justify-between items-end mt-2">
                      <span className="text-2xl font-black text-slate-800 dark:text-white font-mono">{platformMetrics.totalBranches}</span>
                      <span className="p-1.5 bg-blue-50 dark:bg-blue-950/40 text-blue-500 rounded-lg">
                        <Building size={16} />
                      </span>
                    </div>
                  </div>

                  <div className="bg-white dark:bg-gray-800 p-5 rounded-2xl border border-slate-100 dark:border-gray-700/60 shadow-xs flex flex-col justify-between">
                    <span className="text-[11px] text-slate-400 font-bold block">الاشتراكات الفعالة</span>
                    <div className="flex justify-between items-end mt-2">
                      <span className="text-2xl font-black text-emerald-600 dark:text-emerald-400 font-mono">{platformMetrics.activeSubscriptions}</span>
                      <span className="p-1.5 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-500 rounded-lg">
                        <Award size={16} />
                      </span>
                    </div>
                  </div>

                  <div className="bg-white dark:bg-gray-800 p-5 rounded-2xl border border-slate-100 dark:border-gray-700/60 shadow-xs flex flex-col justify-between">
                    <span className="text-[11px] text-slate-400 font-bold block">سجلات المبيعات السحابة</span>
                    <div className="flex justify-between items-end mt-2">
                      <span className="text-2xl font-black text-slate-600 dark:text-gray-300 font-mono">{platformMetrics.globalStats?.totalInvoices}</span>
                      <span className="p-1.5 bg-slate-50 dark:bg-slate-700/60 text-slate-500 rounded-lg">
                        <ListOrdered size={16} />
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Verified PLATFORM_OWNER-only subscription activation; /metrics is server-authorized. */}
            {platformMetrics && Array.isArray(platformMetrics.tenants) && (
              <section className="rounded-2xl border border-indigo-200 bg-white p-5 shadow-sm dark:border-indigo-900/60 dark:bg-gray-800">
                <div className="mb-4">
                  <h3 className="flex items-center gap-2 text-base font-black text-indigo-700 dark:text-indigo-300">
                    <Award size={18} /> تفعيل وتجديد اشتراك المؤسسات
                  </h3>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">إجراء خادمي لمالك المنصة الموثّق فقط؛ يعيد الخادم التحقق من الصلاحية عند الإرسال.</p>
                </div>
                {platformMetrics.tenants.length === 0 ? (
                  <p className="rounded-xl bg-slate-50 p-4 text-xs text-slate-500 dark:bg-slate-900">لا توجد مؤسسات مسجلة حالياً.</p>
                ) : (
                  <form onSubmit={handleActivateSubscription} className="grid grid-cols-1 gap-3 md:grid-cols-4">
                    <label className="space-y-1 text-xs font-bold text-slate-600 dark:text-slate-300">
                      <span className="block">المؤسسة</span>
                      <select required value={activationTenantId} onChange={(event) => setActivationTenantId(event.target.value)} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm dark:border-slate-700 dark:bg-slate-900">
                        <option value="">اختر المؤسسة</option>
                        {platformMetrics.tenants.map((item: { id: string; name: string }) => <option key={item.id} value={item.id}>{item.name}</option>)}
                      </select>
                    </label>
                    <label className="space-y-1 text-xs font-bold text-slate-600 dark:text-slate-300">
                      <span className="block">الباقة</span>
                      <select value={activationPlanCode} onChange={(event) => setActivationPlanCode(event.target.value as SubscriptionPlanCode)} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm dark:border-slate-700 dark:bg-slate-900">
                        {(['TRIAL', 'BASIC', 'BUSINESS', 'ENTERPRISE'] as SubscriptionPlanCode[]).map((code) => <option key={code} value={code}>{SAAS_PLAN_CATALOG[code].name} ({code})</option>)}
                      </select>
                      <span className="block text-[10px] font-medium text-slate-400">{formatPlanLimit(SAAS_PLAN_CATALOG[activationPlanCode].maxBranches)} فروع · {formatPlanLimit(SAAS_PLAN_CATALOG[activationPlanCode].maxUsers)} مستخدمين</span>
                    </label>
                    <label className="space-y-1 text-xs font-bold text-slate-600 dark:text-slate-300">
                      <span className="block">المدة (1–60 شهراً)</span>
                      <input type="text" inputMode="numeric" pattern="[0-9]*" maxLength={3} required value={activationDurationMonths} onChange={(event) => setActivationDurationMonths(normalizeSubscriptionDurationInput(event.target.value))} className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm font-mono dark:border-slate-700 dark:bg-slate-900" />
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {([{ label: 'شهر (1)', months: 1 }, { label: '6 أشهر (6)', months: 6 }, { label: 'سنة (12)', months: 12 }, { label: '5 سنوات (60)', months: 60 }] as const).map((preset) => (
                          <button key={preset.months} type="button" onClick={() => setActivationDurationMonths(String(preset.months))} className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-[10px] font-black text-indigo-700 transition hover:border-indigo-400 hover:bg-indigo-100 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300 dark:hover:bg-indigo-900/60">
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    </label>
                    <div className="flex items-end">
                      <button type="submit" disabled={isActivatingSubscription || !activationTenantId || parseSubscriptionDurationMonths(activationDurationMonths) === null} className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-3 text-xs font-black text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50">
                        <RefreshCw size={15} className={isActivatingSubscription ? 'animate-spin' : ''} />
                        {isActivatingSubscription ? 'جارٍ التفعيل...' : 'تفعيل / تجديد الاشتراك'}
                      </button>
                    </div>
                  </form>
                )}
              </section>
            )}

            {/* TWO COLUMN GRID : REGISTRATION WORKFLOW & LIVE TENANTS STATISTICS */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-7">
              {/* Tenant Onboarding Registration Wizard Formulation */}
              <div className="lg:col-span-6 bg-white dark:bg-gray-800 p-6 rounded-2xl border border-slate-100 dark:border-gray-700/60 shadow-sm space-y-4">
                <div>
                  <h3 className="text-base font-black text-indigo-600 dark:text-indigo-400 flex items-center gap-1.5">
                    <Plus size={18} />
                    تسجيل مؤسسة جديدة
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">تأهيل فوري لمستأجر جديد - يشمل إنشاء الكيان المعزول وتأطير رخصة التجربة والفرع والمدراء في تدفق ذي خطوة واحدة.</p>
                </div>

                <form onSubmit={handleTenantRegistration} className="space-y-4">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="space-y-1">
                      <label className="text-[10px] font-bold text-slate-500 block">اسم المؤسسة السحابية الجديدة</label>
                      <input 
                        type="text"
                        required
                        className="w-full bg-slate-50 dark:bg-gray-700 border border-slate-100 dark:border-gray-600 px-3 py-2 rounded-xl text-xs font-bold"
                        placeholder="مثال: صيدليات الحياة والشفاء"
                        value={regTenantName}
                        onChange={(e) => setRegTenantName(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[10px] font-bold text-slate-500 block">اسم الفرع المبدئي</label>
                      <input 
                        type="text"
                        className="w-full bg-slate-50 dark:bg-gray-700 border border-slate-100 dark:border-gray-600 px-3 py-2 rounded-xl text-xs font-bold"
                        placeholder="مثال: الفرع الرئيسي - الرياض"
                        value={regBranchName}
                        onChange={(e) => setRegBranchName(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="space-y-1">
                      <label className="text-[10px] font-bold text-slate-500 block">اسم المدير الرئيسي للفرع</label>
                      <input 
                        type="text"
                        required
                        className="w-full bg-slate-50 dark:bg-gray-700 border border-slate-100 dark:border-gray-600 px-3 py-2 rounded-xl text-xs font-bold text-left"
                        placeholder="مثال: admin_riyadh"
                        value={regUsername}
                        onChange={(e) => setRegUsername(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[10px] font-bold text-slate-500 block">كلمة سر الدخول للمدير المالك</label>
                      <input 
                        type="password"
                        required
                        className="w-full bg-slate-50 dark:bg-gray-700 border border-slate-100 dark:border-gray-600 px-3 py-2 rounded-xl text-xs font-bold text-left"
                        placeholder="••••••••"
                        value={regPassword}
                        onChange={(e) => setRegPassword(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="rounded-xl border border-indigo-100 dark:border-indigo-900 bg-indigo-50/60 dark:bg-indigo-950/20 px-3 py-2.5 text-xs font-bold">
                    باقة التسجيل الافتراضية: TRIAL — 200 عملية، 30 يوماً، فرع واحد ومستخدم واحد. تُفعّل الباقات المدفوعة لاحقاً عبر مالك المنصة بعد التحقق.
                  </div>

                  {registrationError && (
                    <div className="p-3 bg-red-50 text-red-700 text-xs font-bold rounded-lg flex items-center gap-2">
                      <AlertCircle size={15} />
                      <span>{registrationError}</span>
                    </div>
                  )}

                  <button 
                    type="submit"
                    disabled={isRegistering}
                    className="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-black py-3 rounded-xl text-xs transition cursor-pointer flex items-center justify-center gap-2"
                  >
                    {isRegistering ? (
                      <>
                        <RefreshCw size={14} className="animate-spin" />
                        <span>يجري إنشاء النظام وبناء عزل سيكول...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 size={16} />
                        <span>تأهيل وتسجيل المؤسسة فوراً</span>
                      </>
                    )}
                  </button>
                </form>

                {/* Successful setup outcome box */}
                {registrationSuccessData && (
                  <motion.div 
                    initial={{ opacity: 0, scale: 0.95 }}
                    animate={{ opacity: 1, scale: 1 }}
                    className="p-4 bg-emerald-50 dark:bg-emerald-950/20 border border-emerald-200 text-emerald-800 dark:text-emerald-300 rounded-xl space-y-3"
                  >
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="text-emerald-500" size={18} />
                      <span className="font-sans font-black text-sm">تم بناء الهيكل وعزل المؤسسة بنجاح تام!</span>
                    </div>
                    
                    <div className="grid grid-cols-1 font-mono text-[10px] gap-2 pt-1.5 border-t border-emerald-200/50">
                      <div>معرف المؤسسة المعزول (ID): <span className="font-bold block text-slate-700 dark:text-white mt-0.5">{registrationSuccessData.tenantId}</span></div>
                      <div>رقم رخصة التفعيل الشاملة: <span className="font-bold text-indigo-600 dark:text-indigo-400 block mt-0.5 font-mono">{registrationSuccessData.licenseKey}</span></div>
                      <div>رمز الفرع المبدئي المنشأ: <span className="font-bold block text-slate-700 dark:text-white mt-0.5">{registrationSuccessData.branchCode}</span></div>
                      <div>الحساب الإداري: <span className="font-bold text-slate-700 dark:text-white font-mono block mt-0.5">{registrationSuccessData.user.username} (TENANT_ADMIN)</span></div>
                    </div>

                    <p className="text-[10px] text-slate-500 font-sans mt-1 leading-normal">
                      ✓ تم دفق شجرة الحسابات المالية الافتراضية للكيان الجديد بنجاح في جدول `accounts`.
                    </p>
                  </motion.div>
                )}
              </div>

              {/* Tenant lifecycle, expiry filters and real subscription history */}
              <div className="lg:col-span-6 bg-white dark:bg-gray-800 p-6 rounded-2xl border border-slate-100 dark:border-gray-700/60 shadow-sm space-y-4 flex flex-col">
                <div className="space-y-1">
                  <h3 className="text-base font-black text-slate-800 dark:text-white flex items-center gap-1.5">
                    <Globe size={18} className="text-indigo-500" />
                    المؤسسات ودورة حياة الاشتراكات
                  </h3>
                  <p className="text-xs text-slate-400">الحالة وتاريخ الانتهاء مأخوذان من أحدث سجل اشتراك في قاعدة البيانات.</p>
                </div>

                <div className="flex flex-wrap gap-2" role="group" aria-label="تصفية المؤسسات حسب حالة الاشتراك">
                  {subscriptionFilterOptions.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => setSubscriptionFilter(option.value)}
                      aria-pressed={subscriptionFilter === option.value}
                      className={`rounded-lg border px-3 py-2 text-[11px] font-black transition ${subscriptionFilter === option.value
                        ? 'border-indigo-600 bg-indigo-600 text-white'
                        : 'border-slate-200 bg-slate-50 text-slate-600 hover:border-indigo-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'}`}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>

                <div className="space-y-3 flex-grow overflow-y-auto max-h-[34rem] pr-1">
                  {tenantRows.length === 0 ? (
                    <div className="text-center py-10 text-slate-400 text-xs">لا توجد مؤسسات مسجلة في بيانات الخادم.</div>
                  ) : filteredTenantRows.length === 0 ? (
                    <div className="text-center py-10 text-slate-400 text-xs">لا توجد مؤسسات تطابق عامل التصفية المحدد.</div>
                  ) : (
                    filteredTenantRows.map((tenant: any) => {
                      const usage = platformMetrics?.usageStats?.find((item: any) => item.tenantId === tenant.id)?.transactions;
                      const subscriptionDisplay = getTenantSubscriptionDisplay({
                        isActive: tenant.isActive === true,
                        planCode: tenant.planCode,
                        planName: tenant.planName,
                        endDate: tenant.endDate,
                      }, usage);
                      const status = subscriptionDisplay.status;
                      const isExpired = !subscriptionDisplay.isTrial && (!tenant.endDate || new Date(tenant.endDate).getTime() <= Date.now());
                      const cannotReactivate = tenant.isActive !== true && isExpired;
                      return (
                        <article key={tenant.id} className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-gray-700/40 space-y-3">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 space-y-1">
                              <strong className="block break-words text-sm font-black text-slate-800 dark:text-slate-100">{tenant.name}</strong>
                              <span className="block text-xs font-extrabold text-indigo-700 dark:text-indigo-300">
                                الباقة: {subscriptionDisplay.planName}
                              </span>
                              {subscriptionDisplay.isTrial ? (
                                <div className="space-y-1 text-xs font-bold text-slate-600 dark:text-slate-300">
                                  <span className="block">بدون انتهاء زمني</span>
                                  <span className="block">{subscriptionDisplay.usageLabel}</span>
                                </div>
                              ) : (
                                <div className="space-y-1 text-xs font-bold text-slate-600 dark:text-slate-300">
                                  <span className="block">تاريخ الانتهاء: {subscriptionDisplay.endDateLabel}</span>
                                  <span className="block">{subscriptionDisplay.daysRemainingLabel}</span>
                                </div>
                              )}
                            </div>
                            <div className="flex flex-col items-end gap-1">
                              <span className={`rounded-full border px-2.5 py-1 text-[10px] font-black ${status === 'active'
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-300'
                                : status === 'expired'
                                  ? 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-300'
                                  : 'border-slate-300 bg-slate-100 text-slate-600 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}>
                                {status === 'active' ? 'نشط' : status === 'expired' ? 'منتهي' : 'موقوف'}
                              </span>
                            </div>
                          </div>
                          <div className="flex flex-wrap gap-2 border-t border-slate-200 pt-2 dark:border-slate-600">
                            <button
                              type="button"
                              onClick={() => void handleToggleTenantSubscription(tenant)}
                              disabled={updatingSubscriptionTenantId === tenant.id || cannotReactivate}
                              className="rounded-lg bg-indigo-600 px-3 py-2 text-[10px] font-black text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {updatingSubscriptionTenantId === tenant.id
                                ? 'جارٍ التحديث...'
                                : tenant.isActive === true ? 'إيقاف الاشتراك' : cannotReactivate ? 'يتطلب تجديداً' : 'إعادة التفعيل'}
                            </button>
                            <button
                              type="button"
                              onClick={() => void fetchTenantSubscriptionHistory(tenant.id, tenant.name)}
                              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-[10px] font-black text-slate-700 hover:border-indigo-400 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200"
                            >
                              عرض السجل التاريخي
                            </button>
                          </div>
                        </article>
                      );
                    })
                  )}
                </div>

                {selectedHistoryTenantId && (
                  <div className="fixed inset-0 z-[70] flex items-center justify-center overflow-y-auto bg-black/60 p-4" role="presentation">
                    <section
                      role="dialog"
                      aria-modal="true"
                      aria-labelledby="saas-subscription-history-title"
                      className="w-full max-w-2xl max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-xl border border-indigo-200 bg-white p-4 shadow-2xl dark:border-indigo-900 dark:bg-gray-900"
                    >
                    <div className="mb-3 flex items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-700">
                      <h4 id="saas-subscription-history-title" className="text-sm font-black text-indigo-800 dark:text-indigo-200">
                        {getTenantHistoryModalTitle(selectedHistoryTenantName)}
                      </h4>
                      <button
                        type="button"
                        aria-label="إغلاق السجل التاريخي"
                        onClick={() => { setSelectedHistoryTenantId(null); setSelectedHistoryTenantName(''); setSubscriptionHistory([]); setSubscriptionHistoryError(''); }}
                        className="shrink-0 rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        إغلاق ✕
                      </button>
                    </div>
                    {isLoadingSubscriptionHistory ? (
                      <p className="text-xs text-slate-500">جارٍ تحميل السجل من الخادم...</p>
                    ) : subscriptionHistoryError ? (
                      <p role="alert" className="text-xs font-bold text-rose-700 dark:text-rose-300">{subscriptionHistoryError}</p>
                    ) : subscriptionHistory.length === 0 ? (
                      <p className="text-xs text-slate-500">لا توجد سجلات اشتراك تاريخية لهذه المؤسسة.</p>
                    ) : (
                      <div className="space-y-2">
                        {subscriptionHistory.map((entry: any) => (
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
                )}

                <div className="pt-3 border-t border-slate-100 dark:border-gray-700/60 flex justify-between items-center text-[10px] text-slate-400 font-bold">
                  <div>مصدر الحالة: <span className="text-indigo-600">TenantSubscription / License</span></div>
                  <span>الإيقاف والتفعيل يتطلبان PLATFORM_OWNER موثقاً</span>
                </div>
              </div>
            </div>

            {/* QA Simulator & Bypasses Controller */}
            {productionVisibility.showQaTester && <ReviewerSaaSTester />}
          </motion.div>
        ) : (
          <motion.div 
            key="dev-tab"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="grid grid-cols-1 lg:grid-cols-12 gap-7"
          >
            {/* API Gates & Developer Tokens (SaaS Hub) */}
            <div className="lg:col-span-8 space-y-7">
              <div className="bg-white dark:bg-gray-800 rounded-2xl border border-slate-100 dark:border-gray-700/60 shadow-sm p-6 space-y-6">
                <div className="flex justify-between items-center">
                  <div>
                    <h3 className="text-lg font-black text-slate-800 dark:text-white">مفاتيح الربط وقنوات المطورين (REST API & Integrations)</h3>
                    <p className="text-xs text-slate-400 dark:text-gray-400 mt-1">توليد وإدارة مفاتيح الاتصال بالـ API مع تحديد صلاحيات المعايير السريرية.</p>
                  </div>
                  <button 
                    onClick={() => setIsCreatingKey(true)}
                    className="bg-indigo-600 text-white px-4 py-2 rounded-xl text-xs font-black flex items-center gap-1.5 hover:bg-indigo-700 transition-all font-sans cursor-pointer"
                  >
                    <Plus size={15} />
                    <span>إنشاء مفتاح جديد</span>
                  </button>
                </div>

                {/* Modal for creating key */}
                <AnimatePresence>
                  {isCreatingKey && (
                    <motion.div 
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 text-right"
                    >
                      <motion.form 
                        onSubmit={handleGenerateKey}
                        initial={{ scale: 0.95 }}
                        animate={{ scale: 1 }}
                        exit={{ scale: 0.95 }}
                        className="bg-white dark:bg-gray-800 rounded-[28px] max-w-lg w-full p-6 border dark:border-gray-700 space-y-4 shadow-2xl overflow-hidden"
                      >
                        <div className="flex justify-between items-center border-b border-slate-100 dark:border-gray-700 pb-3">
                          <h4 className="text-base font-black text-indigo-600 dark:text-indigo-400">توليد مفتاح ربط واجهة برمجة للتطبيقات (API Key)</h4>
                          <button type="button" onClick={() => setIsCreatingKey(false)} className="text-slate-400 hover:text-slate-600">✕</button>
                        </div>

                        <div className="space-y-1.5 text-right">
                          <label className="text-xs font-bold text-slate-600 dark:text-gray-300">اسم المفتاح / النظام الخارجي المحول</label>
                          <input 
                            type="text" 
                            required
                            className="w-full bg-slate-50 dark:bg-gray-700 border border-slate-100 dark:border-gray-600 px-4 py-3 rounded-xl font-bold text-xs"
                            placeholder="مثال: تطبيق فرع حي الملقا، أو EMR مستشفي دلة"
                            value={newKeyName}
                            onChange={(e) => setNewKeyName(e.target.value)}
                          />
                        </div>

                        <div className="space-y-2 text-right">
                          <label className="text-xs font-bold text-slate-600 dark:text-gray-300 block">الصلاحيات البرمجية المتاحة (Scopes)</label>
                          <div className="grid grid-cols-1 gap-2 bg-slate-50 dark:bg-gray-700 p-3.5 rounded-xl border border-slate-100 dark:border-gray-600">
                            {availableScopes.map(scope => (
                              <label key={scope.code} className="flex items-center gap-2.5 cursor-pointer text-xs font-bold select-none text-slate-700 dark:text-gray-200">
                                <input 
                                  type="checkbox"
                                  checked={selectedScopes.includes(scope.code)}
                                  onChange={(e) => {
                                    if (e.target.checked) {
                                      setSelectedScopes(prev => [...prev, scope.code]);
                                    } else {
                                      setSelectedScopes(prev => prev.filter(c => c !== scope.code));
                                    }
                                  }}
                                  className="accent-indigo-600"
                                />
                                <span>{scope.label}</span>
                                <span className="text-[10px] bg-slate-100 dark:bg-gray-600 text-slate-500 dark:text-gray-300 font-mono px-1 rounded">
                                  {scope.code}
                                </span>
                              </label>
                            ))}
                          </div>
                        </div>

                        <div className="flex gap-3 pt-2">
                          <button 
                            type="submit"
                            className="flex-1 bg-indigo-600 text-white font-bold py-3.5 rounded-xl hover:bg-indigo-700 transition"
                          >
                            توليد وحفظ المفتاح الآمن
                          </button>
                          <button 
                            type="button"
                            onClick={() => setIsCreatingKey(false)}
                            className="bg-slate-100 dark:bg-gray-700 text-slate-600 dark:text-gray-200 font-bold px-5 py-3.5 rounded-xl hover:bg-slate-200 transition"
                          >
                            إلغاء
                          </button>
                        </div>
                      </motion.form>
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* List of Keys */}
                <div className="space-y-4">
                  {apiKeys.length === 0 ? (
                    <div className="text-center py-8 text-slate-400">لا توجد مفاتيح نشطة حالياً.</div>
                  ) : (
                    apiKeys.map(key => (
                      <div key={key.id} className="relative group bg-slate-50 dark:bg-gray-700/40 p-4 rounded-xl border border-slate-100 dark:border-gray-700/80 hover:border-indigo-400/30 transition-all text-right space-y-3">
                        <div className="flex justify-between items-start">
                          <div>
                            <span className="font-sans font-black text-sm text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                              <Key size={15} className="text-indigo-500" />
                              {key.name}
                            </span>
                            <div className="flex flex-wrap gap-1.5 mt-2">
                              {key.scopes.map(s => (
                                <span key={s} className="text-[9px] bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-400 px-1.5 py-0.5 rounded border border-indigo-100/60 dark:border-indigo-500/20 font-bold font-mono">
                                  {s}
                                </span>
                              ))}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                              key.status === 'ACTIVE' 
                                ? 'bg-emerald-50 text-emerald-600 border border-emerald-100/50' 
                                : 'bg-red-50 text-red-600 border border-red-100/50'
                            }`}>
                              {key.status === 'ACTIVE' ? 'نشط بالتخزين' : 'ملغى'}
                            </span>
                            {key.status === 'ACTIVE' && (
                              <button 
                                onClick={() => handleRevokeKey(key.id)}
                                className="bg-red-50 hover:bg-red-100 text-red-500 p-1.5 rounded-lg transition"
                                title="إلغاء المفتاح"
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-3 bg-white dark:bg-gray-800 p-2.5 rounded-lg border dark:border-gray-700 text-xs">
                          <span className="font-mono text-slate-500 select-all font-bold tracking-wider">{key.key}</span>
                          <button 
                            onClick={() => handleCopyKey(key.key, key.id)}
                            className="text-indigo-600 hover:text-indigo-800 font-bold flex items-center gap-1 shrink-0 font-sans cursor-pointer animate-pulse"
                          >
                            {copiedKeyId === key.id ? <Check size={14} className="text-emerald-500" /> : <Copy size={14} />}
                            <span>{copiedKeyId === key.id ? 'تم النسخ' : 'نسخ المفتاح'}</span>
                          </button>
                        </div>

                        <div className="grid grid-cols-2 md:grid-cols-3 gap-2 pt-2 border-t border-slate-100 dark:border-gray-700/60 text-[10px] text-slate-400 font-bold">
                          <div>مجموع الاستدعاءات: <span className="font-mono text-slate-700 dark:text-white font-semibold">{key.totalCalls}</span></div>
                          <div>الحد الأقصى/د: <span className="font-mono text-slate-700 dark:text-white font-semibold">{key.rateLimitPerMinute} rmp</span></div>
                          <div className="col-span-2 md:col-span-1">آخر استخدام: <span className="font-mono text-slate-700 dark:text-white font-semibold">{key.lastUsedAt ? new Date(key.lastUsedAt).toLocaleTimeString('ar-SA') : 'أبداً'}</span></div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Clinical Interoperability Sandbox & HL7 FHIR Support */}
              <div className="bg-white dark:bg-gray-800 rounded-2xl border border-slate-100 dark:border-gray-700/60 shadow-sm p-6 space-y-4">
                <div>
                  <h3 className="text-lg font-black text-slate-800 dark:text-white flex items-center gap-1.5">
                    <FileJson size={20} className="text-emerald-500" />
                    معايير الربط السريرية وصندوق معالجة FHIR (FHIR clinical Sandbox)
                  </h3>
                  <p className="text-xs text-slate-400 dark:text-gray-400 mt-1">تداول الوصفات ومطابقة دقة الدواء مع EMR المستشفى بصورة حية عبر XML/JSON.</p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
                  <div className="md:col-span-7 space-y-3">
                    <div className="flex justify-between items-center text-xs">
                      <span className="font-bold text-slate-600 dark:text-gray-300">محتوى مستند HL7 FHIR (المريض أو الوصفات)</span>
                      <button 
                        onClick={loadDefaultFHIRSample}
                        className="text-indigo-600 font-black hover:underline"
                      >
                        حمل قالب وصفة Lipitor (FHIR Sample)
                      </button>
                    </div>
                    <textarea 
                      className="w-full h-40 bg-slate-900 text-emerald-400 font-mono text-xs p-3 rounded-xl border dark:border-gray-700 text-left cursor-text"
                      placeholder='ألصق كائن JSON الذي استقبله ملقم المستشفى هنا...'
                      dir="ltr"
                      value={fhirInput}
                      onChange={(e) => setFhirInput(e.target.value)}
                    />
                    <div className="flex gap-3">
                      <button 
                        onClick={handleParseFHIR}
                        className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1 transition cursor-pointer"
                      >
                        <Download size={15} />
                        قراءة وتحويل الوصفة الطبية الطارئة
                      </button>
                    </div>
                  </div>

                  <div className="md:col-span-5 bg-slate-50 dark:bg-gray-700/30 border border-slate-150 dark:border-gray-700 p-4 rounded-2xl text-xs space-y-3">
                    <div className="flex justify-between items-center">
                      <span className="font-black text-slate-800 dark:text-white block">مخرجات مفسر البيانات الطبية (FHIR Interop Resource Parser):</span>
                      {interopStatus && (
                        <span className="text-[9px] bg-slate-100 text-slate-500 px-1.5 py-0.5 rounded font-mono font-bold uppercase">{interopStatus}</span>
                      )}
                    </div>
                    {fhirResult ? (
                      <div className="space-y-2 text-right">
                        <div className="flex justify-between items-center bg-white dark:bg-gray-800 p-2.5 rounded-lg border">
                          <span className="text-slate-400 font-bold">اسم المريض المستعلم</span>
                          <span className="font-black text-slate-800 dark:text-white">{fhirResult.patientName}</span>
                        </div>
                        <div className="flex justify-between items-center bg-white dark:bg-gray-800 p-2.5 rounded-lg border">
                          <span className="text-slate-400 font-bold">الدواء الموصوف بدقة</span>
                          <span className="font-black text-indigo-600 dark:text-indigo-400 font-mono text-left">{fhirResult.medicineName}</span>
                        </div>
                        <div className="flex justify-between items-center bg-white dark:bg-gray-800 p-2.5 rounded-lg border">
                          <span className="text-slate-400 font-bold">حالة الوصفة الفعالة</span>
                          <span className="font-extrabold text-emerald-600 bg-emerald-50 px-2.5 py-0.5 rounded-full">{fhirResult.status || 'ACTIVE'}</span>
                        </div>
                        <div className="flex justify-between items-center bg-white dark:bg-gray-800 p-2.5 rounded-lg border">
                          <span className="text-slate-400 font-bold">التعليمات والجرعة</span>
                          <span className="font-bold text-slate-700 dark:text-gray-300">{fhirResult.dosage}</span>
                        </div>
                      </div>
                    ) : (
                      <div className="text-center py-10 text-slate-400">
                        الرجاء النقر على "قراءة وتحويل الوصفة الطبية" لترجمة الكائن الدولي HL7 FHIR إلى حركات مالية ومخزنية مرئية.
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Cryptographic Cloud Sync Ledger & Logs Panel */}
            <div className="lg:col-span-4 space-y-7">
              <div className="bg-white dark:bg-gray-800 rounded-2xl border border-slate-100 dark:border-gray-700/60 shadow-sm p-6 space-y-5">
                <div>
                  <h3 className="text-base font-black text-slate-800 dark:text-white flex items-center gap-1.5">
                    <Network size={18} className="text-indigo-600" />
                    محاكاة محلية لتدفق المزامنة (Local Sync Demo)
                  </h3>
                  <p className="text-xs text-slate-400 dark:text-gray-400 mt-1">تجربة توضيحية محلية فقط؛ لا تتصل بالخادم ولا ترفع بيانات أو ترحّل قيوداً.</p>
                </div>

                <div className="bg-slate-50 dark:bg-gray-950 p-4 rounded-2xl border border-slate-150 dark:border-gray-800 space-y-3">
                  <div className="flex justify-between text-xs text-slate-500 font-bold">
                    <span>حالة المزامنة بالشبكة</span>
                    <span className={isSyncing ? "text-indigo-600 animate-pulse" : "text-emerald-500"}>
                      {isSyncing ? "تجري المحاكاة المحلية..." : "المحاكاة غير منفذة"}
                    </span>
                  </div>

                  <div className="relative w-full bg-slate-200 dark:bg-gray-800 h-2.5 rounded-full overflow-hidden">
                    <div 
                      className="bg-indigo-600 h-full transition-all duration-300" 
                      style={{ width: `${syncPercentage}%` }}
                    />
                  </div>

                  <button 
                    onClick={runEncryptedCloudSync}
                    disabled={isSyncing}
                    className="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-black py-3 rounded-xl text-xs transition cursor-pointer flex items-center justify-center gap-1.5"
                  >
                    <RefreshCw size={14} className={isSyncing ? "animate-spin" : ""} />
                    <span>تشغيل محاكاة محلية (لا ترحيل للقيود)</span>
                  </button>
                </div>

                {/* Logs terminal */}
                <div className="space-y-2">
                  <span className="text-xs font-bold text-slate-500 block">سجل المحاكاة المحلية:</span>
                  <div className="bg-slate-900 border text-slate-300 p-4 rounded-xl min-h-48 text-left text-xs font-mono space-y-2 overflow-y-auto max-h-56 select-text" dir="ltr">
                    {syncLogs.length === 0 ? (
                      <div className="text-center text-slate-500 py-10">لا توجد محاكاة منفذة بعد.</div>
                    ) : (
                      syncLogs.map(log => (
                        <div key={log.id} className="flex gap-2">
                          <span className="text-[10px] text-indigo-400 shrink-0 select-none">[{log.time}]</span>
                          <span className={
                            log.type === 'error' ? 'text-red-400 font-bold' :
                            log.type === 'success' ? 'text-emerald-400 font-bold' :
                            log.type === 'warn' ? 'text-amber-400' : 'text-slate-300'
                          }>
                            {log.msg}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
