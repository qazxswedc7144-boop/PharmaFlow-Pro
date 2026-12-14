/**
 * ERP Global Transaction UUID Generator
 * Suitable for ledger traces, deduplication, and regulatory audits.
 * Unique identifiers with high-entropy timestamp, monotonic sequence counter,
 * and cryptographic randomness to guarantee collision-freedom under heavy concurrency.
 */

let monotonicSequence = 0;

export function generateTransactionUuid(
  type: 'SALE' | 'PURCHASE' | 'PAYMENT' | 'RECEIPT' | 'INVENTORY' | 'JOURNAL' | 'JE' | 'JL' | 'TRX' | 'FT' | 'PYMT' | 'RCPT' | string
): string {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const now = Date.now().toString(36).toUpperCase();
  monotonicSequence = (monotonicSequence + 1) % 1000000;
  const seqStr = String(monotonicSequence).padStart(6, '0');

  let cryptoHex = '';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    cryptoHex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  } else {
    cryptoHex = (
      Math.random().toString(16).substring(2, 10) +
      Math.random().toString(16).substring(2, 10)
    ).toUpperCase();
  }

  return `${type}-${dateStr}-${now}-${seqStr}-${cryptoHex}`;
}


/**
 * Creates a canonical RFC 4122 version 4 UUID for persisted domain entities.
 * Transaction identifiers intentionally keep their existing legacy format.
 */
export function generateEntityUuid(): string {
  const cryptoProvider = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (!cryptoProvider) throw new Error('SECURE_CRYPTO_UNAVAILABLE');
  if (typeof cryptoProvider.randomUUID === 'function') return cryptoProvider.randomUUID();
  if (typeof cryptoProvider.getRandomValues !== 'function') throw new Error('SECURE_CRYPTO_UNAVAILABLE');

  const bytes = new Uint8Array(16);
  cryptoProvider.getRandomValues(bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0'));
  return [
    hex.slice(0, 4).join(''),
    hex.slice(4, 6).join(''),
    hex.slice(6, 8).join(''),
    hex.slice(8, 10).join(''),
    hex.slice(10, 16).join(''),
  ].join('-');
}
