/**
 * Converts untrusted content to escaped text suitable for safe HTML text contexts.
 * Invoice notes are rendered as React text nodes rather than interpreted as HTML.
 */
export function sanitizeHTML(value: string): string {
  return escapeHTML(value);
}

/** Escape special characters so untrusted input cannot create HTML elements or attributes. */
export function escapeHTML(value: string): string {
  if (!value) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
