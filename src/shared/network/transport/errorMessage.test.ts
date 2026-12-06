import { describe, expect, it } from 'vitest';
import { extractApiErrorMessage, extractReadableErrorMessage } from './errorMessage';

describe('API error message extraction', () => {
  it('shows the Arabic server message for payment-required responses', () => {
    expect(extractApiErrorMessage(JSON.stringify({
      error: 'PAYMENT_REQUIRED',
      message: 'انتهت فترة التجربة المجانية. يرجى ترقية الاشتراك.'
    }))).toBe('انتهت فترة التجربة المجانية. يرجى ترقية الاشتراك.');
  });

  it('does not expose raw JSON when the response has no message', () => {
    expect(extractApiErrorMessage('{"error":"PAYMENT_REQUIRED"}')).toBe('تعذر إتمام العملية. يرجى المحاولة مرة أخرى.');
  });

  it('cleans legacy HTTP-prefixed JSON error messages', () => {
    expect(extractReadableErrorMessage('HTTP 403: {"error":"FORBIDDEN","message":"لا توجد صلاحية"}')).toBe('لا توجد صلاحية');
  });
});
