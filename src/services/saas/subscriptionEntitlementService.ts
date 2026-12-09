/**
 * PharmaFlow PRO ERP — Subscription Entitlement Service (Phase 3.2A)
 * 
 * Authoritative source of truth for all license entitlements, trial boundaries, and feature gating.
 * 
 * Strict Security Rules:
 * 1. Client-side localStorage / React State is never authoritative.
 * 2. Unauthorized client calls to setPlan('BUSINESS') are blocked.
 * 3. Exact evaluation thresholds:
 *    - Usage 0–179: Normal Trial (Allowed)
 *    - Usage 180–199: Warning State (Allowed with warning banner/interceptor)
 *    - Usage >= 200: Blockade State (Read-only allowed; Mutations blocked with 402 error)
 * 4. Read-only actions (Views, Reports, Exports, Settings, Account Management) remain accessible.
 */

import { UsageMeterService } from './usageMeterService';
import { getCurrentUserSession } from '@/core/db';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { SAAS_PLAN_CATALOG, SAAS_WARNING_THRESHOLD, getSubscriptionPlanDefinition } from '@/shared/saas/planCatalog';
import { useUIStore } from '@/store/useUIStore';

export type SubscriptionPlanCode = 'TRIAL' | 'BASIC' | 'BUSINESS' | 'ENTERPRISE';
export type SubscriptionStatusCode = 'ACTIVE' | 'TRIAL' | 'WARNING' | 'BLOCKED' | 'EXPIRED' | 'CANCELLED';
export type SubscriptionBlockReason =
  | 'TRIAL_LIMIT_REACHED'
  | 'SUBSCRIPTION_EXPIRED'
  | 'NO_ACTIVE_SUBSCRIPTION'
  | 'UNKNOWN_SUBSCRIPTION_PLAN'
  | 'SUBSCRIPTION_UNAVAILABLE'
  | null;

export interface SubscriptionEntitlement {
  tenantId: string;
  subscriptionStatus: SubscriptionStatusCode;
  plan: SubscriptionPlanCode;
  planName: string;
  trialLimit: number;
  currentUsage: number;
  remaining: number;
  startsAt: string;
  expiresAt: string;
  isTrial: boolean;
  isWarning: boolean;
  isBlocked: boolean;
  isPlatformOwnerExempt?: boolean;
  blockReason?: SubscriptionBlockReason;
  allowedBranches: number;
  allowedUsers: number;
  enforcementReason?: string;
  sourceOfTruth: 'AUTHORITATIVE_TRANSACTION_LEDGER';
  serverVerified?: boolean;
  warningThreshold?: number;
  transactionLimit?: number;
  tenantName?: string;
  branchName?: string | null;
}

export class SubscriptionBlockadeError extends Error {
  public readonly code = 'PAYMENT_REQUIRED';
  public readonly status = 402;
  public readonly entitlement: SubscriptionEntitlement;

  constructor(message: string, entitlement: SubscriptionEntitlement) {
    super(message);
    this.name = 'SubscriptionBlockadeError';
    this.entitlement = entitlement;
    Object.setPrototypeOf(this, SubscriptionBlockadeError.prototype);
  }
}

export class SubscriptionEntitlementService {
  public static readonly DEFAULT_TRIAL_LIMIT = 200;
  public static readonly WARNING_THRESHOLD = 180;

  /**
   * Retrieves the authoritative, evaluated subscription entitlement for the given tenant.
   * This is calculated directly from ledger transactions and verified license storage.
   */
  static async getAuthoritativeEntitlement(tenantId?: string): Promise<SubscriptionEntitlement> {
    const activeTenant = tenantId || getCurrentUserSession()?.tenantId;
    if (!activeTenant) {
      throw new Error('TRUSTED_TENANT_CONTEXT_REQUIRED: Cannot retrieve entitlement without a valid tenant context.');
    }

    try {
      const response = await unifiedTransport.get<{
        success: boolean;
        data?: {
          tenantId: string;
          tenantName: string;
          branchName: string | null;
          plan: SubscriptionPlanCode;
          planName: string;
          subscriptionStatus: SubscriptionStatusCode;
          currentUsage: number;
          transactionLimit: number;
          warningThreshold: number;
          maxBranches: number;
          maxUsers: number;
          startsAt: string | null;
          expiresAt: string | null;
          isTrial: boolean;
          isBlocked: boolean;
          isWarning: boolean;
          isPlatformOwnerExempt?: boolean;
          blockReason?: Exclude<SubscriptionBlockReason, 'SUBSCRIPTION_UNAVAILABLE'>;
        };
      }>('/api/saas/subscription-status');

      if (!response?.success || !response.data) throw new Error('SUBSCRIPTION_STATUS_UNAVAILABLE');
      const remote = response.data;
      const definition = getSubscriptionPlanDefinition(remote.plan);
      const limit = remote.transactionLimit;
      const isTrial = remote.plan === 'TRIAL';
      const isBlocked = remote.isBlocked || remote.subscriptionStatus === 'EXPIRED' || remote.subscriptionStatus === 'BLOCKED';

      return {
        tenantId: remote.tenantId,
        tenantName: remote.tenantName,
        branchName: remote.branchName,
        subscriptionStatus: remote.subscriptionStatus,
        plan: remote.plan,
        planName: remote.planName || definition.name,
        trialLimit: limit === -1 ? 0 : limit,
        currentUsage: remote.currentUsage,
        remaining: limit === -1 ? 999999 : Math.max(0, limit - remote.currentUsage),
        startsAt: remote.startsAt || '',
        expiresAt: remote.expiresAt || '',
        isTrial,
        isWarning: remote.isWarning,
        isBlocked: remote.isPlatformOwnerExempt ? false : isBlocked,
        isPlatformOwnerExempt: remote.isPlatformOwnerExempt === true,
        blockReason: remote.isPlatformOwnerExempt ? null : remote.blockReason ?? (isBlocked ? 'SUBSCRIPTION_UNAVAILABLE' : null),
        allowedBranches: remote.maxBranches,
        allowedUsers: remote.maxUsers,
        warningThreshold: remote.warningThreshold,
        transactionLimit: limit,
        sourceOfTruth: 'AUTHORITATIVE_TRANSACTION_LEDGER',
        serverVerified: true,
      };
    } catch (error: any) {
      const networkOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
      const networkFailure = !error?.status && ['NETWORK_OFFLINE', 'NETWORK_TIMEOUT', 'UNKNOWN_NETWORK_ERROR'].includes(error?.code);
      const serviceUnavailable = error?.status === 503 ||
        ['SUBSCRIPTION_UNAVAILABLE', 'SUBSCRIPTION_STATUS_UNAVAILABLE'].includes(error?.code) ||
        error?.message === 'SUBSCRIPTION_STATUS_UNAVAILABLE';
      if (!networkOffline && !networkFailure && !serviceUnavailable) throw error;

      // Offline mode is display-only: never read a local paid license or grant
      // a paid entitlement. The server remains mandatory for every mutation.
      const currentUsage = await UsageMeterService.getAuthoritativeUsageCount(activeTenant);
      return {
        tenantId: activeTenant,
        subscriptionStatus: 'EXPIRED',
        plan: 'TRIAL',
        planName: 'تعذر التحقق من الاشتراك دون اتصال',
        trialLimit: SAAS_PLAN_CATALOG.TRIAL.transactionLimit,
        currentUsage,
        remaining: Math.max(0, SAAS_PLAN_CATALOG.TRIAL.transactionLimit - currentUsage),
        startsAt: '',
        expiresAt: '',
        isTrial: true,
        isWarning: currentUsage >= SAAS_WARNING_THRESHOLD && currentUsage < SAAS_PLAN_CATALOG.TRIAL.transactionLimit,
        isBlocked: true,
        isPlatformOwnerExempt: false,
        blockReason: 'SUBSCRIPTION_UNAVAILABLE',
        allowedBranches: SAAS_PLAN_CATALOG.TRIAL.maxBranches,
        allowedUsers: SAAS_PLAN_CATALOG.TRIAL.maxUsers,
        warningThreshold: SAAS_WARNING_THRESHOLD,
        transactionLimit: SAAS_PLAN_CATALOG.TRIAL.transactionLimit,
        enforcementReason: 'تعذر التحقق من الاشتراك حالياً. تم إيقاف العمليات الجديدة احترازياً حتى استعادة الاتصال بالخادم.',
        sourceOfTruth: 'AUTHORITATIVE_TRANSACTION_LEDGER',
        serverVerified: false,
      };
    }
  }

  /**
   * Asserts that a business mutation is permitted under the current entitlement.
   * Throws a SubscriptionBlockadeError if blocked.
   */
  static async assertOperationAllowed(operationName: string, options?: { isEdit?: boolean; tenantId?: string }): Promise<void> {
    // Existing record edits are allowed unless subscription has expired
    if (options?.isEdit) {
      const ent = await this.getAuthoritativeEntitlement(options?.tenantId);
      if (ent.subscriptionStatus === 'EXPIRED') {
        useUIStore.getState().setTrialBlockedModalOpen(true);
        throw new SubscriptionBlockadeError(getSubscriptionBlockMessage(ent), ent);
      }
      return;
    }

    const entitlement = await this.getAuthoritativeEntitlement(options?.tenantId);
    if (entitlement.isBlocked) {
      useUIStore.getState().setTrialBlockedModalOpen(true);
      throw new SubscriptionBlockadeError(
        entitlement.enforcementReason || getSubscriptionBlockMessage(entitlement, operationName),
        entitlement
      );
    }
  }

  /**
   * Checks whether a feature type is permitted in current state (e.g. Read-Only features always true).
   */
  static async isFeatureAllowed(
    feature: 'VIEW_DATA' | 'VIEW_REPORTS' | 'EXPORT_DATA' | 'MANAGE_ACCOUNT' | 'VIEW_INVOICES' | 'CREATE_TRANSACTION' | 'SETTINGS_VIEW',
    tenantId?: string
  ): Promise<boolean> {
    const readOnlyFeatures = ['VIEW_DATA', 'VIEW_REPORTS', 'EXPORT_DATA', 'MANAGE_ACCOUNT', 'VIEW_INVOICES', 'SETTINGS_VIEW'];
    if (readOnlyFeatures.includes(feature)) {
      return true; // Always allowed
    }

    const ent = await this.getAuthoritativeEntitlement(tenantId);
    return !ent.isBlocked;
  }

  /**
   * Single Authoritative Decision Rule:
   * Determines whether the Subscription Onboarding / Welcome modal should be shown upon app launch.
   *
   * Logic:
   * ACTIVE SUBSCRIPTION AND plan != TRIAL AND expiresAt > now -> return false (HIDE)
   * In all other cases (TRIAL, EXPIRED, CANCELLED, BLOCKED, NO ACTIVE SUBSCRIPTION) -> return true (SHOW)
   */
  static shouldShowSubscriptionOnboarding(entitlement: SubscriptionEntitlement | null | undefined): boolean {
    return shouldShowSubscriptionOnboarding(entitlement);
  }

  /**
   * In-memory session tracking for dismissed state during active app execution.
   * Resets automatically when app/tab is reloaded or reopened.
   */
  private static _sessionDismissedMap: Record<string, boolean> = {};

  static hasDismissedInCurrentSession(tenantId?: string): boolean {
    const activeTenant = tenantId || getCurrentUserSession()?.tenantId;
    return activeTenant ? !!this._sessionDismissedMap[activeTenant] : false;
  }

  static markDismissedForCurrentSession(tenantId?: string): void {
    const activeTenant = tenantId || getCurrentUserSession()?.tenantId;
    if (activeTenant) {
      this._sessionDismissedMap[activeTenant] = true;
    }
  }

  /**
   * Legacy method maintained for backward compatibility; delegates to session memory.
   */
  static hasSeenOnboardingModal(tenantId?: string): boolean {
    return this.hasDismissedInCurrentSession(tenantId);
  }

  /**
   * Legacy method maintained for backward compatibility; delegates to session memory.
   */
  static markOnboardingModalSeen(tenantId?: string): void {
    this.markDismissedForCurrentSession(tenantId);
  }

  /**
   * Securely saves verified server-issued license record into DB
   */
  /** Client-side license writes are deliberately disabled. Paid plans are issued by the server. */
  static async applyVerifiedLicense(_license: {
    tenantId: string;
    plan: SubscriptionPlanCode;
    startsAt?: string;
    expiresAt?: string;
  }): Promise<void> {
    throw new Error('SERVER_LICENSE_ACTIVATION_REQUIRED');
  }
}

/**
 * Single Central Decision Rule:
 * Determines whether the Subscription Onboarding / Welcome Modal should be shown.
 *
 * Rules:
 * ACTIVE SUBSCRIPTION AND plan != TRIAL AND expiresAt > now
 *   -> return false (HIDE ONBOARDING)
 * In all other cases (NO ACTIVE SUBSCRIPTION, TRIAL, EXPIRED, CANCELLED, BLOCKED)
 *   -> return true (SHOW ONBOARDING)
 */
export function isSubscriptionUiVisible(
  entitlement: SubscriptionEntitlement | null | undefined
): entitlement is SubscriptionEntitlement {
  return Boolean(entitlement && !entitlement.isPlatformOwnerExempt);
}

export function getSubscriptionBlockMessage(entitlement: SubscriptionEntitlement, operationName?: string): string {
  const expiry = entitlement.expiresAt
    ? new Date(entitlement.expiresAt).toLocaleDateString('ar')
    : null;
  switch (entitlement.blockReason) {
    case 'TRIAL_LIMIT_REACHED':
      return `لقد استهلكت ${entitlement.currentUsage} من أصل ${entitlement.trialLimit} عملية مجانية متاحة. يرجى ترقية الاشتراك للمتابعة.`;
    case 'SUBSCRIPTION_EXPIRED':
      return expiry
        ? `انتهت مدة الاشتراك بتاريخ ${expiry}. يرجى تجديد الاشتراك لاستئناف العمليات.`
        : 'انتهت مدة الاشتراك. يرجى تجديد الاشتراك لاستئناف العمليات.';
    case 'NO_ACTIVE_SUBSCRIPTION':
      return 'لا يوجد اشتراك نشط لهذه المؤسسة. يرجى التواصل مع مسؤول المؤسسة أو تجديد الاشتراك.';
    case 'UNKNOWN_SUBSCRIPTION_PLAN':
      return 'تعذر اعتماد خطة الاشتراك المسجلة لأنها غير معروفة. تم إيقاف العمليات الجديدة احترازياً، يرجى التواصل مع الدعم.';
    case 'SUBSCRIPTION_UNAVAILABLE':
      return 'تعذر التحقق من الاشتراك حالياً. تم إيقاف العمليات الجديدة احترازياً حتى استعادة الاتصال بالخادم.';
    default:
      return operationName
        ? `تعذر اعتماد الاشتراك للسماح بإنشاء العملية (${operationName}). يرجى إعادة المحاولة أو التواصل مع الدعم.`
        : 'تعذر التحقق من حالة الاشتراك. تم إيقاف العمليات الجديدة احترازياً.';
  }
}

export function shouldShowSubscriptionOnboarding(
  entitlement: SubscriptionEntitlement | null | undefined
): boolean {
  if (!entitlement) {
    return true; // No status -> SHOW
  }
  if (entitlement.isPlatformOwnerExempt) return false;

  const isPaidPlan = entitlement.plan === 'BASIC' || entitlement.plan === 'BUSINESS' || entitlement.plan === 'ENTERPRISE';
  const isActive = entitlement.subscriptionStatus === 'ACTIVE';

  const nowTime = Date.now();
  const expiryTime = entitlement.expiresAt ? new Date(entitlement.expiresAt).getTime() : 0;
  const isNotExpired = !isNaN(expiryTime) && expiryTime > nowTime;

  if (isActive && isPaidPlan && isNotExpired) {
    return false; // HIDE ONBOARDING
  }

  return true; // SHOW ONBOARDING
}

