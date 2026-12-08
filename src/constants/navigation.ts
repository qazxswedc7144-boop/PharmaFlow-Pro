
import { ROUTES } from '@/utils/navigation';

export const NAVIGATION_ITEMS = [
  { path: ROUTES.DASHBOARD, label: 'لوحة التحكم', icon: 'Home' },
  { path: ROUTES.SALES, label: 'المبيعات', icon: 'CreditCard' },
  { path: ROUTES.PURCHASES, label: 'المشتريات', icon: 'ShoppingBag' },
  { path: ROUTES.INVENTORY, label: 'المخزون', icon: 'Package' },
  { path: ROUTES.ACCOUNTING, label: 'المحاسبة', icon: 'FileText' },
  { path: ROUTES.REPORTS, label: 'التقارير', icon: 'BarChart' },
  { path: ROUTES.SETTINGS, label: 'الإعدادات', icon: 'Settings' },
];

export const MODULES = [
  { id: 'sales', label: 'المبيعات', permission: 'sales.pos.access', group: 'operational', icon: 'CreditCard' },
  { id: 'purchases', label: 'المشتريات', permission: 'purchases.invoice.view', group: 'operational', icon: 'ShoppingBag' },
  { id: 'inventory', label: 'المخزون', permission: 'inventory.product.view', group: 'operational', icon: 'Package' },
  { id: 'accounting', label: 'المحاسبة', permission: 'accounting.journal.view', group: 'operational', icon: 'FileText' },
  { id: 'reports', label: 'التقارير', permission: 'reports.view', group: 'operational', icon: 'BarChart' },
];
