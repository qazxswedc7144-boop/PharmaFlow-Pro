const DEFAULT_ERROR_MESSAGE = 'تعذر إتمام العملية. يرجى المحاولة مرة أخرى.';

/** Extracts the server's user-facing message without exposing a raw JSON payload. */
export function extractApiErrorMessage(bodyText: string, fallback = DEFAULT_ERROR_MESSAGE): string {
  const body = bodyText.trim();
  if (!body) return fallback;

  try {
    const payload = JSON.parse(body) as any;
    const candidates = [
      payload?.message,
      payload?.data?.message,
      payload?.error?.message,
      payload?.details?.message
    ];
    const message = candidates.find((value) => typeof value === 'string' && value.trim().length > 0);
    if (typeof message === 'string') return message.trim();

    if (typeof payload?.error === 'string' && !/^[A-Z0-9_]+$/.test(payload.error)) {
      return payload.error.trim();
    }
    return fallback;
  } catch {
    return body.startsWith('{') || body.startsWith('[') ? fallback : body;
  }
}

/** Also handles legacy HTTP-prefixed JSON error messages. */
export function extractReadableErrorMessage(value: string, fallback = DEFAULT_ERROR_MESSAGE): string {
  const match = value.match(/^HTTP\s+\d{3}\s*:\s*([\s\S]*)$/i);
  return extractApiErrorMessage(match ? match[1] : value, fallback);
}
