const VOUCHER_NUMBER_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/**
 * Generates an offline-safe receipt display number using secure random entropy.
 * The number is not derived from locally cached voucher counts or server state.
 */
export const generateReceiptVoucherNumber = (date?: string): string => {
  const dateCandidate = (date || new Date().toISOString()).slice(0, 10).replace(/\D/g, '');
  const fullDate = /^\d{8}$/.test(dateCandidate)
    ? dateCandidate
    : new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const datePart = fullDate.slice(2);

  const secureCrypto = globalThis.crypto;
  if (!secureCrypto) {
    throw new Error('SECURE_RANDOM_UNAVAILABLE: Cannot generate a safe receipt number on this device.');
  }

  let entropy: Uint8Array;
  if (typeof secureCrypto.randomUUID === 'function') {
    const uuidHex = secureCrypto.randomUUID().replace(/-/g, '');
    entropy = Uint8Array.from({ length: 16 }, (_, index) =>
      Number.parseInt(uuidHex.slice(index * 2, index * 2 + 2), 16)
    );
  } else if (typeof secureCrypto.getRandomValues === 'function') {
    entropy = secureCrypto.getRandomValues(new Uint8Array(16));
  } else {
    throw new Error('SECURE_RANDOM_UNAVAILABLE: Cannot generate a safe receipt number on this device.');
  }

  const suffix: string[] = [];
  for (const byte of entropy) {
    // 252 is the largest multiple of 36 below 256, avoiding modulo bias.
    if (byte < 252) suffix.push(VOUCHER_NUMBER_ALPHABET.charAt(byte % VOUCHER_NUMBER_ALPHABET.length));
    if (suffix.length === 6) break;
  }

  if (suffix.length !== 6) {
    throw new Error('SECURE_RANDOM_UNAVAILABLE: Cannot generate a safe receipt number on this device.');
  }

  return `RV-${datePart}-${suffix.join('')}`;
};
