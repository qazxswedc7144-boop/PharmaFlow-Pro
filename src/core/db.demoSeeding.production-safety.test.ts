import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: {
    getCurrentSession: () => ({
      isAuthenticated: true,
      tenantId: 'tenant-demo-seed-test',
      branchId: 'branch-demo-seed-test',
      user: {
        id: 'user-demo-seed-test',
        tenantId: 'tenant-demo-seed-test',
        branchId: 'branch-demo-seed-test',
        role: 'admin',
      },
    }),
  },
}));

import { PharmaFlowDB } from './db';

describe('PharmaFlowDB.init demo seed safety', () => {
  let testDb: PharmaFlowDB | undefined;

  beforeEach(() => {
    vi.stubEnv('MODE', 'production');
    vi.stubEnv('VITE_ENABLE_DEMO_SEEDING', 'false');
  });

  afterEach(async () => {
    if (testDb) {
      testDb.close();
      await testDb.delete();
      testDb = undefined;
    }
    vi.unstubAllEnvs();
  });

  const initializeEmptyDatabase = async () => {
    testDb = new PharmaFlowDB(`pharmaflow-demo-seed-${Math.random().toString(36).slice(2)}`);
    await testDb.open();
    await testDb.init();
    return testDb;
  };

  it('does not seed demo products or invoices in production, even if the demo flag is accidentally set', async () => {
    vi.stubEnv('MODE', 'production');
    vi.stubEnv('VITE_ENABLE_DEMO_SEEDING', 'true');

    const database = await initializeEmptyDatabase();

    expect(await database.products.count()).toBe(0);
    expect(await database.invoices.count()).toBe(0);
    expect(await database.products.get('PRD-101')).toBeUndefined();
    expect(await database.invoices.get('INV-1001')).toBeUndefined();
    expect(await database.invoices.get('INV-1002')).toBeUndefined();

    // Required operational defaults remain available; no fictional stock or invoices are created.
    expect(await database.accounts.count()).toBe(9);
    expect(await database.accounts.where('code').equals('101').first()).toBeDefined();
    expect(await database.accounts.where('code').equals('102').first()).toBeDefined();
    expect(await database.cashboxes.count()).toBe(1);
  });

  it('seeds demo products and invoices only when explicitly enabled in development mode', async () => {
    vi.stubEnv('MODE', 'development');
    vi.stubEnv('VITE_ENABLE_DEMO_SEEDING', 'true');

    const database = await initializeEmptyDatabase();

    expect(await database.products.count()).toBe(6);
    expect(await database.products.get('PRD-101')).toBeDefined();
    expect(await database.products.get('PRD-106')).toBeDefined();
    expect(await database.invoices.count()).toBe(3);
    expect(await database.invoices.get('INV-1001')).toBeDefined();
    expect(await database.invoices.get('INV-1002')).toBeDefined();
  });

  it('does not seed demo data in development unless the explicit flag is enabled', async () => {
    vi.stubEnv('MODE', 'development');
    vi.stubEnv('VITE_ENABLE_DEMO_SEEDING', 'false');

    const database = await initializeEmptyDatabase();

    expect(await database.products.count()).toBe(0);
    expect(await database.invoices.count()).toBe(0);
  });
});
