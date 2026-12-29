import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const repoFile = (relativePath: string) =>
  readFileSync(new URL(`../../${relativePath}`, import.meta.url), 'utf8');

describe('GAP-04/05/06 regression contracts', () => {
  it('GAP-05 keeps all five invoice-row actions visible on touch/small screens', () => {
    const source = repoFile('src/features/sales/pages/InvoicesArchiveModule.tsx');
    const actionGroup = source.match(/<div className="flex justify-end gap-2 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-all">([\s\S]*?)<\/div>/);
    expect(actionGroup).not.toBeNull();
    expect((actionGroup?.[1].match(/<button\b/g) || []).length).toBe(5);
  });

  it('GAP-04 restricts branch reads to admins or the trusted tenant claim', () => {
    const rules = repoFile('firestore.rules');
    expect(rules).toContain('allow get, list: if isValidId(branchId) && (');
    expect(rules).toContain('isAdmin() || (');
    expect(rules).toContain('request.auth.token.tenantId is string');
    expect(rules).toContain('resource.data.tenantId == request.auth.token.tenantId');
    expect(rules).not.toContain('allow get, list: if isVerifiedUser() && isValidId(branchId);');
    // Preserve the legacy bootstrap email until /admins/{uid} coverage is verified.
    expect(rules).toContain("request.auth.token.email == 'qazxswedc7144@gmail.com'");
    expect(rules).toContain('exists(/databases/$(database)/documents/admins/$(request.auth.uid))');
  });

  it('GAP-06 generates the six-digit license suffix with a cryptographic RNG', () => {
    const service = repoFile('server/modules/platform/platform.service.ts');
    expect(service).toContain('licenseKey: `LIC-${tenantId.slice(0, 6).toUpperCase()}-${crypto.randomInt(100000, 1000000)}`');
    expect(service).not.toContain('Math.random()');
  });
});
