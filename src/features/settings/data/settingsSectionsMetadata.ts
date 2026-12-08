import { lazy } from 'react';
import {
  Settings, Building2, Users, ShoppingCart, Truck,
  Package, RefreshCw, ShieldCheck, Code,
  CreditCard, Globe, Cpu, Shield
} from 'lucide-react';
import { SettingsGroup, SettingsSectionItem } from '../types/settingsNavigation.types';

export const GeneralTab = lazy(() => import('../components/tabs/GeneralTab'));
export const RegionalSettingsTab = lazy(() => import('../components/tabs/RegionalSettingsTab'));
export const PerformanceTab = lazy(() => import('../components/tabs/PerformanceTab'));
export const PharmacyTab = lazy(() => import('../components/tabs/PharmacyTab'));
export const UsersTab = lazy(() => import('../components/tabs/UsersTab'));
export const SalesTab = lazy(() => import('../components/tabs/SalesTab'));
export const PurchasesTab = lazy(() => import('../components/tabs/PurchasesTab'));
export const InventoryTab = lazy(() => import('../components/tabs/InventoryTab'));
export const SecurityTab = lazy(() => import('../components/tabs/SecurityTab'));
export const SubscriptionTab = lazy(() => import('../components/tabs/SubscriptionTab'));
export const DeveloperTab = lazy(() => import('../components/tabs/DeveloperTab'));
export const BackupTab = lazy(() => import('../components/tabs/BackupTab'));

export const SETTINGS_GROUPS: SettingsGroup[] = [
  {
    id: 'system',
    title: 'النظام والأمان',
    description: 'الهوية العامة، المستخدمون، الفروع، وسجلات الأمان',
    icon: Shield,
    colorClass: 'text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/40 border-indigo-200 dark:border-indigo-800/60'
  },
  {
    id: 'i18n',
    title: 'التدويل والوقت',
    description: 'العملة والمنطقة الزمنية وصيغ التاريخ والوقت',
    icon: Globe,
    colorClass: 'text-sky-600 dark:text-sky-400 bg-sky-50 dark:bg-sky-950/40 border-sky-200 dark:border-sky-800/60'
  },
  {
    id: 'business',
    title: 'العمليات التجارية',
    description: 'إعدادات دورة المبيعات، المشتريات، والمخزون',
    icon: ShoppingCart,
    colorClass: 'text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60'
  },
  {
    id: 'maintenance',
    title: 'الصيانة والحساب',
    description: 'النسخ الاحتياطي، المزامنة، الأداء، والتراخيص',
    icon: Cpu,
    colorClass: 'text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/60'
  }
];

export const SETTINGS_SECTIONS: SettingsSectionItem[] = [
  {
    id: 'general',
    groupId: 'system',
    title: 'إعدادات النظام العامة',
    description: 'تخصيص اسم النظام واللغة الافتراضية ومظهر الواجهة',
    keywords: ['نظام', 'عام', 'مظهر', 'لغة', 'هوية', 'ليلي', 'نهاري', 'اسم', 'ثيم', 'system', 'general', 'theme', 'language'],
    icon: Settings,
    component: GeneralTab
  },
  {
    id: 'users',
    groupId: 'system',
    title: 'المستخدمون والصلاحيات',
    description: 'إدارة حسابات الموظفين، الأدوار، ومستويات الوصول والأذونات',
    keywords: ['مستخدم', 'مستخدمين', 'صلاحيات', 'أدوار', 'وصول', 'موظفين', 'أمان', 'users', 'roles', 'permissions'],
    icon: Users,
    component: UsersTab
  },
  {
    id: 'pharmacy',
    groupId: 'system',
    title: 'الفروع وبيانات الصيدلية',
    description: 'بيانات الصيدلية، الفروع، الشعار، وإعدادات الطباعة والترويسة',
    keywords: ['صيدلية', 'فرع', 'فروع', 'شعار', 'طباعة', 'عنوان', 'هاتف', 'سجل', 'ضريبة', 'لوجو', 'pharmacy', 'branch', 'logo'],
    icon: Building2,
    component: PharmacyTab
  },
  {
    id: 'security',
    groupId: 'system',
    title: 'سجل الأمان والتدقيق',
    description: 'مراقبة الأنشطة وسجلات الدخول والعمليات الحساسة وتدقيق الأذونات',
    keywords: ['أمان', 'تدقيق', 'سجلات', 'دخول', 'حماية', 'مراقبة', 'audit', 'security', 'log', 'activity'],
    icon: ShieldCheck,
    component: SecurityTab
  },
  {
    id: 'developer',
    groupId: 'system',
    title: 'أدوات المطور والتشخيص',
    description: 'أدوات تشخيص الأداء، سجلات النظام، ومفاتيح الربط البرمجي',
    keywords: ['مطور', 'تشخيص', 'أخطاء', 'فحص', 'واجهات', 'برمجة', 'api', 'developer', 'debug', 'flags'],
    icon: Code,
    component: DeveloperTab
  },
  {
    id: 'regional',
    groupId: 'i18n',
    title: 'المنطقة والعملة والتاريخ والوقت',
    description: 'تحديد العملة الأساسية والمنطقة الزمنية وصيغ التاريخ والوقت',
    keywords: ['عملة', 'منطقة زمنية', 'دولار', 'ريال', 'جنيه', 'توقيت', 'فروق توقيت', 'تاريخ', 'وقت', 'ساعة', 'تقويم', 'تنسيق', 'صيغة', 'currency', 'timezone', 'money', 'date', 'time', 'calendar'],
    icon: Globe,
    component: RegionalSettingsTab
  },
  {
    id: 'sales',
    groupId: 'business',
    title: 'إعدادات المبيعات ونقاط البيع',
    description: 'تكوين فواتير البيع، الضرائب، الخصومات، والطباعة الفورية',
    keywords: ['مبيعات', 'فواتير', 'ضرائب', 'خصم', 'دفع', 'كاش', 'نقاط بيع', 'sales', 'invoice', 'tax', 'discount'],
    icon: ShoppingCart,
    component: SalesTab
  },
  {
    id: 'purchases',
    groupId: 'business',
    title: 'إعدادات المشتريات والموردين',
    description: 'إدارة الموردين، طلبات الشراء، وسياسات التوريد والاعتمادات',
    keywords: ['مشتريات', 'موردين', 'طلبات شراء', 'فواتير شراء', 'توريد', 'purchases', 'suppliers', 'vendor'],
    icon: Truck,
    component: PurchasesTab
  },
  {
    id: 'inventory',
    groupId: 'business',
    title: 'إعدادات المخزون والتنبيهات',
    description: 'مستويات التنبيه، سياسات الصرف (FEFO)، ووحدات القياس الدوائية',
    keywords: ['مخزون', 'أصناف', 'تنبيه', 'نواقص', 'وحدات قياس', 'صلاحية', 'inventory', 'stock', 'alert'],
    icon: Package,
    component: InventoryTab
  },
  {
    id: 'performance',
    groupId: 'maintenance',
    title: 'الأداء وتوفير الموارد (Eco Mode)',
    description: 'وضع التوفير الاقتصادي للطاقة والذاكرة وسرعة استجابة الأجهزة',
    keywords: ['أداء', 'أجهزة', 'سرعة', 'توفير', 'بطارية', 'ذاكرة', 'eco', 'performance', 'hardware'],
    icon: Cpu,
    component: PerformanceTab
  },
  {
    id: 'backup',
    groupId: 'maintenance',
    title: 'النسخ الاحتياطي والتعافي',
    description: 'النسخ المحلي المشفر والسحابي، الاستعادة، وجاهزية التعافي من الكوارث',
    keywords: ['نسخ', 'احتياطي', 'سحابي', 'محلي', 'استعادة', 'مزامنة', 'طوارئ', 'backup', 'cloud', 'sync', 'restore'],
    icon: RefreshCw,
    component: BackupTab
  },
  {
    id: 'subscription',
    groupId: 'maintenance',
    title: 'الاشتراك والخطة (إدارة الترخيص)',
    description: 'إدارة باقة الاشتراك السحابي، متابعة استهلاك العمليات، التراخيص، والترقية والتجديد',
    keywords: ['اشتراك', 'الاشتراك والخطة', 'إدارة الاشتراك', 'ترخيص', 'باقة', 'دعم', 'ترقية', 'فواتير', 'تجديد', 'خطة', 'subscription', 'license', 'billing', 'support', 'plan'],
    icon: CreditCard,
    component: SubscriptionTab
  }
];


// Backward-compatible route aliases for links and persisted navigation state.
const SETTINGS_SECTION_ALIASES: Record<string, string> = {
  currency: 'regional',
  datetime: 'regional'
};

// Canonicalize legacy deep-link identifiers before selecting or persisting a section.
export const normalizeSettingsSectionId = (sectionId?: string | null): string => {
  const normalized = String(sectionId || '').trim().toLowerCase();
  if (!normalized) return 'general';
  const canonical = SETTINGS_SECTION_ALIASES[normalized] || normalized;
  return SETTINGS_SECTIONS.some(section => section.id === canonical) ? canonical : 'general';
};
