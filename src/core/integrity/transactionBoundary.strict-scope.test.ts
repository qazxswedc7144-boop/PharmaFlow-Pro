import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/core/db';
import { TransactionBoundary } from './transactionBoundary';

describe('Strict Transaction Scope (TransactionBoundary.executeAtomic)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await db.open();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects TransactionBoundary.executeAtomic (Fail-Closed) when any required table is missing from schema', async () => {
    const operation = vi.fn(async () => 'should-not-run');

    await expect(
      TransactionBoundary.executeAtomic(['products', 'non_existent_table_xyz'], operation)
    ).rejects.toThrow(/TRANSACTION_SCOPE_MISSING_TABLES.*non_existent_table_xyz/);

    expect(operation).not.toHaveBeenCalled();
  });

  it('rejects TransactionBoundary.executeAtomic when table scope is empty or contains blank names', async () => {
    const operation = vi.fn(async () => 'should-not-run');

    await expect(TransactionBoundary.executeAtomic([], operation))
      .rejects.toThrow(/TRANSACTION_SCOPE_EMPTY/);

    await expect(TransactionBoundary.executeAtomic(['products', '   '], operation))
      .rejects.toThrow(/TRANSACTION_SCOPE_INVALID/);

    expect(operation).not.toHaveBeenCalled();
  });

  it('rejects nested TransactionBoundary.executeAtomic when the active parent transaction does not cover all required tables', async () => {
    const childOperation = vi.fn(async () => 'should-not-run');

    await expect(
      db.transaction('rw', [db.products], async () => {
        return await TransactionBoundary.executeAtomic(['products', 'outbox'], childOperation);
      })
    ).rejects.toThrow(/TRANSACTION_SCOPE_PARENT_MISMATCH.*outbox/);

    expect(childOperation).not.toHaveBeenCalled();
  });

  it('rejects nested TransactionBoundary.executeAtomic when an active read-only parent transaction cannot satisfy rw mode', async () => {
    const childOperation = vi.fn(async () => 'should-not-run');

    await expect(
      db.transaction('r', [db.products, db.outbox], async () => {
        return await TransactionBoundary.executeAtomic(['products'], childOperation);
      })
    ).rejects.toThrow(/TRANSACTION_SCOPE_MODE_MISMATCH/);

    expect(childOperation).not.toHaveBeenCalled();
  });

  it('rejects nested TransactionBoundary.executeAtomic (Fail-Closed) when parent transaction scope cannot be verified', async () => {
    const childOperation = vi.fn(async () => 'should-not-run');
    const originalDescriptor = Object.getOwnPropertyDescriptor(Dexie, 'currentTransaction');

    Object.defineProperty(Dexie, 'currentTransaction', {
      configurable: true,
      get: () => ({ mode: 'readwrite' }),
    });

    try {
      await expect(
        TransactionBoundary.executeAtomic(['products'], childOperation)
      ).rejects.toThrow(/TRANSACTION_SCOPE_PARENT_UNVERIFIABLE/);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(Dexie, 'currentTransaction', originalDescriptor);
      } else {
        delete (Dexie as any).currentTransaction;
      }
    }

    expect(childOperation).not.toHaveBeenCalled();
  });

  it('allows nested TransactionBoundary.executeAtomic reuse when the active parent transaction covers all required tables and rw mode', async () => {
    const result = await db.transaction('rw', [db.products, db.outbox, db.syncQueue], async (parentTx) => {
      return await TransactionBoundary.executeAtomic(['products', 'outbox'], async (childTx) => {
        expect(childTx).toBe(parentTx);
        return 'nested-ok';
      });
    });

    expect(result).toBe('nested-ok');
  });
});

describe('Strict Transaction Scope (db.safeTransaction direct)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await db.open();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects a requested table that is missing from the database schema', async () => {
    const operation = vi.fn(async () => 'should-not-run');

    await expect(
      db.safeTransaction('rw', ['products', 'non_existent_table_xyz'], operation)
    ).rejects.toThrow(/TRANSACTION_SCOPE_MISSING_TABLES.*non_existent_table_xyz/);

    expect(operation).not.toHaveBeenCalled();
  });

  it('rejects an empty table array and blank table names', async () => {
    const operation = vi.fn(async () => 'should-not-run');

    await expect(db.safeTransaction('rw', [], operation))
      .rejects.toThrow(/TRANSACTION_SCOPE_EMPTY/);
    await expect(db.safeTransaction('rw', ['products', '   '], operation))
      .rejects.toThrow(/TRANSACTION_SCOPE_INVALID/);

    expect(operation).not.toHaveBeenCalled();
  });

  it('rejects a parent transaction that does not cover the requested table scope', async () => {
    const operation = vi.fn(async () => 'should-not-run');

    await expect(
      db.transaction('rw', [db.products], async () =>
        db.safeTransaction('rw', ['products', 'outbox'], operation)
      )
    ).rejects.toThrow(/TRANSACTION_SCOPE_PARENT_MISMATCH.*outbox/);

    expect(operation).not.toHaveBeenCalled();
  });

  it('rejects a read-only parent transaction when rw mode is requested', async () => {
    const operation = vi.fn(async () => 'should-not-run');

    await expect(
      db.transaction('r', [db.products], async () =>
        db.safeTransaction('rw', ['products'], operation)
      )
    ).rejects.toThrow(/TRANSACTION_SCOPE_MODE_MISMATCH/);

    expect(operation).not.toHaveBeenCalled();
  });

  it('rejects a parent transaction whose scope cannot be verified', async () => {
    const operation = vi.fn(async () => 'should-not-run');
    const originalDescriptor = Object.getOwnPropertyDescriptor(Dexie, 'currentTransaction');

    Object.defineProperty(Dexie, 'currentTransaction', {
      configurable: true,
      get: () => ({ mode: 'readwrite' }),
    });

    try {
      await expect(
        db.safeTransaction('rw', ['products'], operation)
      ).rejects.toThrow(/TRANSACTION_SCOPE_PARENT_UNVERIFIABLE/);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(Dexie, 'currentTransaction', originalDescriptor);
      } else {
        delete (Dexie as any).currentTransaction;
      }
    }

    expect(operation).not.toHaveBeenCalled();
  });

  it('reuses a parent rw transaction only when it fully covers the requested table scope', async () => {
    const result = await db.transaction('rw', [db.products, db.outbox], async (parentTx) =>
      db.safeTransaction('rw', ['products', 'outbox'], async (childTx) => {
        expect(childTx).toBe(parentTx);
        return 'nested-safe-transaction-ok';
      })
    );

    expect(result).toBe('nested-safe-transaction-ok');
  });
});
