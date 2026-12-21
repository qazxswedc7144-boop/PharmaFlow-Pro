const VOUCHER_NUMBER_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/**
 * Generates a collision-resistant, offline-safe display number for a receipt.
 * It deliberately does not depend on locally cached voucher counts or server state.
 */
export const generateReceiptVoucherNumber = (date?: string): string => {
  const dateCandidate = (date || new Date().toISOString()).slice(0, 10).replace(/\D/g, '');
  const datePart = /^\d{8}$/.test(dateCandidate)
    ? dateCandidate
    : new Date().toISOString().slice(0, 10).replace(/-/g, '');

  const secureCrypto = globalThis.crypto;
  if (!secureCrypto) {
    throw new Error('SECURE_RANDOM_UNAVAILABLE: Cannot generate a safe receipt number on this device.');
  }

  let suffix = '';
  if (typeof secureCrypto.randomUUID === 'function') {
    suffix = secureCrypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
  } else if (typeof secureCrypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(6);
    secureCrypto.getRandomValues(bytes);
    suffix = Array.from(bytes, byte => VOUCHER_NUMBER_ALPHABET[byte % VOUCHER_NUMBER_ALPHABET.length]).join('');
  }

  if (suffix.length !== 6) {
    throw new Error('SECURE_RANDOM_UNAVAILABLE: Cannot generate a safe receipt number on this device.');
  }

  return `RV-${datePart}-${suffix}`;
};
