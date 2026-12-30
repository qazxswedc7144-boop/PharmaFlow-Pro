export type SubscriptionPlanCode = 'TRIAL' | 'BASIC' | 'BUSINESS' | 'ENTERPRISE';

export interface SubscriptionPlanDefinition {
  code: SubscriptionPlanCode;
  name: string;
  price: number;
  durationDays: number;
  transactionLimit: number;
  warningThreshold: number;
  maxBranches: number;
  maxUsers: number;
}

export const SAAS_WARNING_THRESHOLD = 180;
export const SAAS_PLAN_CATALOG: Record<SubscriptionPlanCode, SubscriptionPlanDefinition> = {
  TRIAL: {
    code: 'TRIAL',
    name: 'الخطة التجريبية',
    price: 0,
    // Legacy schema metadata only; TRIAL entitlement is usage-based, not time-based.
    durationDays: 30,
    transactionLimit: 200,
    warningThreshold: SAAS_WARNING_THRESHOLD,
    maxBranches: 1,
    maxUsers: 1,
  },
  BASIC: {
    code: 'BASIC',
    name: 'الخطة الأساسية',
    price: 99,
    durationDays: 30,
    transactionLimit: -1,
    warningThreshold: SAAS_WARNING_THRESHOLD,
    maxBranches: 1,
    maxUsers: 3,
  },
  BUSINESS: {
    code: 'BUSINESS',
    name: 'خطة الأعمال',
    price: 199,
    durationDays: 365,
    transactionLimit: -1,
    warningThreshold: SAAS_WARNING_THRESHOLD,
    maxBranches: 5,
    maxUsers: 15,
  },
  ENTERPRISE: {
    code: 'ENTERPRISE',
    name: 'خطة المؤسسات',
    price: 499,
    durationDays: 365,
    transactionLimit: -1,
    warningThreshold: SAAS_WARNING_THRESHOLD,
    maxBranches: -1,
    maxUsers: -1,
  },
};

export function getSubscriptionPlanDefinition(code: string): SubscriptionPlanDefinition {
  const definition = SAAS_PLAN_CATALOG[code as SubscriptionPlanCode];
  if (!definition) throw new Error(`UNKNOWN_SUBSCRIPTION_PLAN:${code}`);
  return definition;
}

export function formatPlanLimit(value: number): string {
  return value === -1 ? 'غير محدود' : String(value);
}
