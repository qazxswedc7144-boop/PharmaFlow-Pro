import { db } from '@/core/db';
import { BaseAppError } from './BaseAppError';
import { ErrorCode, DEFAULT_ARABIC_MESSAGES, BUSINESS_ERROR_ARABIC_MESSAGES, resolveBusinessErrorCode } from './errorCodes';
import { AppLogger } from '../logger/AppLogger';
import { useUIStore } from '@/store/useUIStore';
import { authService } from '@features/auth/services/authService';
import { extractReadableErrorMessage } from '@/shared/network/transport/errorMessage';
import { writeDiagnosticLog } from '@/services/system/diagnosticLogger';

export interface HandleErrorOptions {
  module?: string;
  userId?: string;
  action?: string;
  showToast?: boolean;
  metadata?: Record<string, unknown>;
}

export class ErrorManager {
  /**
   * Normalize any caught value (Error, string, object) into a standardized BaseAppError
   */
  public static normalizeError(
    error: unknown,
    fallbackModule = 'SYSTEM',
    defaultArabicMsg?: string
  ): BaseAppError {
    if (error instanceof BaseAppError) {
      if (error.code !== ErrorCode.ERR_UNKNOWN) return error;
      if (this.isTechnicalDetail(error.message) || this.isTechnicalDetail(error.arabicMessage)) {
        return new BaseAppError({
          code: ErrorCode.ERR_UNKNOWN,
          message: error.message,
          arabicMessage: DEFAULT_ARABIC_MESSAGES[ErrorCode.ERR_UNKNOWN],
          severity: error.severity,
          module: error.module,
          metadata: error.metadata,
          originalError: error.originalError || error,
        });
      }
      return error;
    }

    const rawMessage = error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : error && typeof error === 'object' && 'message' in error
          ? String((error as { message?: unknown }).message ?? error)
          : String(error ?? 'An unexpected error occurred');
    const readableMessage = error instanceof Error
      ? extractReadableErrorMessage(error.message || '')
      : rawMessage;

    const businessCode = resolveBusinessErrorCode(rawMessage) || resolveBusinessErrorCode(readableMessage);
    const businessArabic = businessCode ? BUSINESS_ERROR_ARABIC_MESSAGES[businessCode] : null;

    if (businessCode && businessArabic) {
      let code = ErrorCode.ERR_VALIDATION_FAILED;
      if (businessCode === 'ACCOUNTING_PERIOD_LOCKED') code = ErrorCode.ERR_PERIOD_LOCKED;
      else if (businessCode === 'ACCOUNTING_PERIOD_NOT_CONFIGURED') code = ErrorCode.ACCOUNTING_PERIOD_NOT_CONFIGURED;
      else if (businessCode === 'ACCOUNTING_PERIOD_AMBIGUOUS') code = ErrorCode.ACCOUNTING_PERIOD_AMBIGUOUS;
      else if (businessCode === 'ACCOUNTING_PERIOD_DATE_INVALID') code = ErrorCode.ACCOUNTING_PERIOD_DATE_INVALID;
      else if (/PERMISSION|AUTHORIZATION|UNAUTHENTICATED|BRANCH_|PRICE_OVERRIDE|PAYMENT_REQUIRED/.test(businessCode)) {
        code = ErrorCode.ERR_PERMISSION_DENIED;
      } else if (/STOCK|BATCH/.test(businessCode)) {
        code = ErrorCode.ERR_INSUFFICIENT_STOCK;
      } else if (/DUPLICATE|INVOICE_EXISTS/.test(businessCode)) {
        code = ErrorCode.ERR_DUPLICATE_DOCUMENT;
      }

      return new BaseAppError({
        code,
        message: rawMessage,
        arabicMessage: businessArabic,
        severity: code === ErrorCode.ERR_PERMISSION_DENIED || code === ErrorCode.ERR_INSUFFICIENT_STOCK ||
          code === ErrorCode.ERR_PERIOD_LOCKED || code === ErrorCode.ACCOUNTING_PERIOD_NOT_CONFIGURED ||
          code === ErrorCode.ACCOUNTING_PERIOD_AMBIGUOUS || code === ErrorCode.ACCOUNTING_PERIOD_DATE_INVALID
          ? 'HIGH'
          : 'MEDIUM',
        module: code === ErrorCode.ERR_PERMISSION_DENIED ? 'AUTH' :
          code === ErrorCode.ERR_INSUFFICIENT_STOCK ? 'INVENTORY' :
          code === ErrorCode.ERR_PERIOD_LOCKED || code === ErrorCode.ACCOUNTING_PERIOD_NOT_CONFIGURED ||
          code === ErrorCode.ACCOUNTING_PERIOD_AMBIGUOUS || code === ErrorCode.ACCOUNTING_PERIOD_DATE_INVALID
            ? 'ACCOUNTING' : fallbackModule,
        originalError: error,
      });
    }

    const safeDefault = defaultArabicMsg && /[\u0600-\u06FF]/.test(defaultArabicMsg) &&
      !this.isTechnicalDetail(defaultArabicMsg)
      ? defaultArabicMsg
      : DEFAULT_ARABIC_MESSAGES[ErrorCode.ERR_UNKNOWN];

    if (this.isTechnicalDetail(rawMessage) || this.isTechnicalDetail(readableMessage)) {
      return new BaseAppError({
        code: ErrorCode.ERR_UNKNOWN,
        message: rawMessage,
        arabicMessage: DEFAULT_ARABIC_MESSAGES[ErrorCode.ERR_UNKNOWN],
        severity: 'HIGH',
        module: fallbackModule,
        originalError: error,
      });
    }

    if (readableMessage.includes('مخزون') || readableMessage.includes('الكمية غير كافية') || /stock/i.test(readableMessage)) {
      return new BaseAppError({
        code: ErrorCode.ERR_INSUFFICIENT_STOCK,
        message: rawMessage,
        arabicMessage: defaultArabicMsg || DEFAULT_ARABIC_MESSAGES[ErrorCode.ERR_INSUFFICIENT_STOCK],
        severity: 'HIGH',
        module: 'INVENTORY',
        originalError: error,
      });
    }

    if (readableMessage.includes('مغلقة') || readableMessage.includes('الفترة المحاسبية')) {
      return new BaseAppError({
        code: ErrorCode.ERR_PERIOD_LOCKED,
        message: rawMessage,
        arabicMessage: defaultArabicMsg || DEFAULT_ARABIC_MESSAGES[ErrorCode.ERR_PERIOD_LOCKED],
        severity: 'HIGH',
        module: 'ACCOUNTING',
        originalError: error,
      });
    }

    if (readableMessage.includes('متوازن') || readableMessage.includes('غير متساو') || /unbalanced/i.test(readableMessage)) {
      return new BaseAppError({
        code: ErrorCode.ERR_ACCOUNTING_UNBALANCED,
        message: rawMessage,
        arabicMessage: defaultArabicMsg || DEFAULT_ARABIC_MESSAGES[ErrorCode.ERR_ACCOUNTING_UNBALANCED],
        severity: 'HIGH',
        module: 'ACCOUNTING',
        originalError: error,
      });
    }

    if (readableMessage.includes('مكرر') || /duplicate|uniqueconstraint/i.test(readableMessage)) {
      return new BaseAppError({
        code: ErrorCode.ERR_DUPLICATE_DOCUMENT,
        message: rawMessage,
        arabicMessage: defaultArabicMsg || DEFAULT_ARABIC_MESSAGES[ErrorCode.ERR_DUPLICATE_DOCUMENT],
        severity: 'MEDIUM',
        module: fallbackModule,
        originalError: error,
      });
    }

    if (readableMessage.includes('صلاحية') || readableMessage.includes('غير مصرح لك بـ') || /permission|denied/i.test(readableMessage)) {
      return new BaseAppError({
        code: ErrorCode.ERR_PERMISSION_DENIED,
        message: rawMessage,
        arabicMessage: defaultArabicMsg || DEFAULT_ARABIC_MESSAGES[ErrorCode.ERR_PERMISSION_DENIED],
        severity: 'HIGH',
        module: 'AUTH',
        originalError: error,
      });
    }

    if (readableMessage.includes('شبكة') || /network|fetch/i.test(readableMessage)) {
      return new BaseAppError({
        code: ErrorCode.ERR_NETWORK,
        message: rawMessage,
        arabicMessage: defaultArabicMsg || DEFAULT_ARABIC_MESSAGES[ErrorCode.ERR_NETWORK],
        severity: 'MEDIUM',
        module: 'NETWORK',
        originalError: error,
      });
    }

    return new BaseAppError({
      code: ErrorCode.ERR_UNKNOWN,
      message: rawMessage,
      arabicMessage: safeDefault,
      severity: 'MEDIUM',
      module: fallbackModule,
      originalError: error,
    });
  }

  private static isTechnicalDetail(message: string): boolean {
    return [
      /\bP\d{4}\b/i,
      /\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/i,
      /\b(?:TypeError|ReferenceError|SyntaxError)\b/i,
      /\b(?:Dexie(?:Error)?|IndexedDB)\b/i,
      /(?:^|\n)\s*at\s+.+:\d+:\d+/m,
      /^\s*\{[\s\S]*\}\s*$/,
      /\bTRUSTED_TENANT_CONTEXT_REQUIRED\b/i,
      /\bTRUSTED_BRANCH_CONTEXT_REQUIRED\b/i,
      /\bCROSS_TENANT_[A-Z0-9_]*\b/i,
      /\bPrisma(?:Client|KnownRequest|Validation|UnknownRequest)?Error\b/i,
      /\b(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|SQLSTATE)\b/i,
    ].some(pattern => pattern.test(message));
  }

  /**
   * Main entry point to process, log, record audit, and notify user about an error
   */
  public static handleError(error: unknown, options: HandleErrorOptions | string = {}): BaseAppError {
    const opts: HandleErrorOptions = typeof options === 'string' ? { module: options } : options;
    const fallbackModule = opts.module || 'SYSTEM';

    const normalized = this.normalizeError(error, fallbackModule);
    if (opts.metadata) {
      Object.assign(normalized.metadata, opts.metadata);
    }

    const action = opts.action || 'ERROR_OCCURRED';

    // Best-effort diagnostic persistence must never block or replace error handling.
    try {
      const diagnosticWrite = writeDiagnosticLog(db, error, {
        operation: fallbackModule + ':' + action,
        context: { errorCode: normalized.code, module: fallbackModule, action }
      });
      void Promise.resolve(diagnosticWrite).catch(() => undefined);
    } catch {
      // Preserve the original application error if diagnostic logging fails synchronously.
    }

    // 1. Log to developer console / logger
    if (normalized.severity === 'CRITICAL') {
      AppLogger.critical(normalized);
    } else {
      AppLogger.error(normalized);
    }

    // 2. Audit Log persistence
    const currentUser = opts.userId || authService.getCurrentUser()?.User_Email || (authService.getCurrentUser() as any)?.Username || 'SYSTEM';
    const auditDetails = `[Code: ${normalized.code}] [Module: ${normalized.module}] [Message: ${normalized.message}] [ArabicMsg: ${normalized.arabicMessage}]`;

    // Async background logging to avoid blocking execution. Unknown technical details
    // stay in AppLogger and System_Error_Log; they are not copied into the audit trail.
    setTimeout(async () => {
      if (normalized.code !== ErrorCode.ERR_UNKNOWN) {
        try {
          await db.addAuditLog(currentUser, action, normalized.module, auditDetails);
        } catch (e) {
          AppLogger.warn('Failed to save audit log for error', { logError: e });
        }
      }

      try {
        const errorEntry = {
          id: `ERR-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          Error_ID: normalized.code,
          Module_Name: normalized.module,
          Error_Message: `${normalized.message} | ${normalized.arabicMessage}`,
          Record_ID: (normalized.metadata?.recordId as string) || 'N/A',
          User_Email: currentUser,
          Timestamp: normalized.timestamp,
        };
        await db.System_Error_Log.add(errorEntry);
      } catch (e) {
        // Silent catch for secondary error log table
      }
    }, 0);

    // 3. User Toast Notification if required or default true for UI operations
    if (opts.showToast !== false) {
      try {
        const toastType = normalized.severity === 'CRITICAL' || normalized.severity === 'HIGH' ? 'error' : 'warning';
        useUIStore.getState().addToast(normalized.arabicMessage, toastType);
      } catch (e) {
        // UI store not initialized or running in non-React worker context
      }
    }

    return normalized;
  }

  /**
   * Helper retry function with exponential backoff
   */
  public static async retry<T>(fn: () => Promise<T>, retries = 3, delay = 1000): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (retries <= 0) {
        throw this.normalizeError(error);
      }
      await new Promise(r => setTimeout(r, delay));
      return this.retry(fn, retries - 1, delay * 2);
    }
  }

  /**
   * Logging automation-specific non-blocking errors
   */
  public static logAutomationError(module: string, message: string, recordId = 'N/A') {
    const normalized = new BaseAppError({
      code: ErrorCode.ERR_TRANSACTION_FAILED,
      message: `Automation Failure: ${message}`,
      arabicMessage: `تنبيه أتمتة النظام: ${message}`,
      severity: 'MEDIUM',
      module,
      metadata: { recordId },
    });

    this.handleError(normalized, {
      module,
      action: 'AUTOMATION_ERROR',
      showToast: true,
    });
  }
}
