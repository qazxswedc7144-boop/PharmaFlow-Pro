import { BusinessWorkflow, WorkflowContext } from './workflow.types';
import { WorkflowExecutionError } from './workflowError';
import { GlobalGuard } from '@/services/security/GlobalGuard';
import { useAuthStore } from '@/store/authStore';
import {
  isForbiddenBranchId,
  isForbiddenTenantId,
  normalizeScopeId,
  resolveTrustedSessionScope
} from '@/core/security/trustedScope';

export class WorkflowAuthorization {
  /**
   * Enforces RBAC permissions and system security state before workflow execution
   */
  public static async authorize<TInput, TResult>(
    workflow: BusinessWorkflow<TInput, TResult>,
    ctx: WorkflowContext
  ): Promise<void> {
    // 1. Check system global state & freeze locks
    try {
      await GlobalGuard.checkSystemState(workflow.name || workflow.operationType, ctx.startedAt);
    } catch (err: any) {
      throw new WorkflowExecutionError(
        `تم رفض التنفيذ بواسطة حارس النظام: ${err.message || String(err)}`,
        'AUTHORIZATION_DENIED'
      );
    }

    const authState = useAuthStore.getState();
    const user = authState.user;

    // 0. Check Authentication
    if (!user || !authState.isAuthenticated) {
      throw new WorkflowExecutionError(
        'UNAUTHENTICATED: لم يتم العثور على جلسة مستخدم صحيحة (المستخدم غير مسجل الدخول)',
        'UNAUTHENTICATED'
      );
    }

    // 2. Tenant & Branch Isolation Check (Fail-Closed against authenticated session)
    const ctxTenantId = normalizeScopeId(ctx.tenantId);
    const ctxBranchId = normalizeScopeId(ctx.branchId);

    let sessionScope;
    try {
      sessionScope = resolveTrustedSessionScope({
        requireAuth: true,
        requireBranch: Boolean(ctxBranchId)
      });
    } catch (err: any) {
      const msg = err?.message || String(err);
      throw new WorkflowExecutionError(
        msg,
        msg.includes('UNAUTHENTICATED') ? 'UNAUTHENTICATED' : 'AUTHORIZATION_DENIED'
      );
    }

    if (ctx.tenantId !== undefined && ctx.tenantId !== null) {
      if (isForbiddenTenantId(ctxTenantId)) {
        throw new WorkflowExecutionError(
          'FAIL_CLOSED: TRUSTED_TENANT_CONTEXT_REQUIRED: معرف المؤسسة غير صالح أو محظور.',
          'AUTHORIZATION_DENIED'
        );
      }
      if (ctxTenantId !== sessionScope.tenantId) {
        throw new WorkflowExecutionError(
          `تم رفض التنفيذ بسبب محاولة الوصول لمستأجر آخر [${ctxTenantId}]`,
          'AUTHORIZATION_DENIED'
        );
      }
    }

    if (ctx.branchId !== undefined && ctx.branchId !== null && String(ctx.branchId).length > 0) {
      if (isForbiddenBranchId(ctxBranchId)) {
        throw new WorkflowExecutionError(
          'FAIL_CLOSED: TRUSTED_BRANCH_CONTEXT_REQUIRED: معرف الفرع غير صالح أو محظور.',
          'AUTHORIZATION_DENIED'
        );
      }
      if (ctxBranchId !== sessionScope.branchId) {
        throw new WorkflowExecutionError(
          `BRANCH_CONTEXT_MISMATCH: تم رفض التنفيذ بسبب محاولة الوصول لفرع آخر [${ctxBranchId}] خارج فرع الجلسة الموثقة.`,
          'AUTHORIZATION_DENIED'
        );
      }
    }

    // 3. Check required RBAC permissions
    if (workflow.requiredPermissions && workflow.requiredPermissions.length > 0) {
      for (const perm of workflow.requiredPermissions) {
        const hasPerm =
          perm !== 'ALL' &&
          perm !== '*' &&
          authState.hasPermission(perm);
        if (!hasPerm) {
          throw new WorkflowExecutionError(
            `غير مصرح لك بـ [${perm}] لتنفيذ العملية [${workflow.name}]`,
            'AUTHORIZATION_DENIED',
            { requiredPermission: perm, userId: ctx.userId }
          );
        }
      }
    }
  }
}
