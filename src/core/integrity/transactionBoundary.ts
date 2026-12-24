import Dexie from 'dexie';
import { db } from '@/core/db';

function extractParentTransactionStoreNames(parentTx: any): Set<string> {
  const storeNames = new Set<string>();
  if (!parentTx) return storeNames;

  if (parentTx.storeNames) {
    for (const name of Array.from(parentTx.storeNames as Iterable<string>)) {
      if (typeof name === 'string' && name) storeNames.add(name);
    }
  }

  if (parentTx.tables) {
    if (parentTx.tables instanceof Map) {
      for (const key of parentTx.tables.keys()) {
        if (typeof key === 'string' && key) storeNames.add(key);
      }
    } else if (Array.isArray(parentTx.tables)) {
      for (const entry of parentTx.tables) {
        const name = typeof entry === 'string' ? entry : entry?.name;
        if (typeof name === 'string' && name) storeNames.add(name);
      }
    } else if (typeof parentTx.tables === 'object') {
      for (const key of Object.keys(parentTx.tables)) {
        if (key) storeNames.add(key);
      }
    }
  }

  return storeNames;
}

export class TransactionBoundary {
  /**
   * Runs an operation inside a strict, atomic database transaction boundary.
   * Every declared table must exist in the live database schema (Fail-Closed),
   * and any active parent transaction must satisfy both write mode ('rw')
   * and verifiable full table coverage before it may be reused.
   * If any step fails, Dexie rolls back all table writes in the transaction.
   * NO silent table filtering or direct execution fallback is permitted.
   */
  public static async executeAtomic<T>(
    tables: string[],
    operation: (tx: any) => Promise<T>
  ): Promise<T> {
    if (!Array.isArray(tables) || tables.length === 0) {
      throw new Error(
        'TRANSACTION_SCOPE_EMPTY: [TransactionBoundary] No transaction tables were declared in schema scope.'
      );
    }

    const requestedTables = Array.from(
      new Set(
        tables.map((t) => (typeof t === 'string' ? t.trim() : ''))
      )
    );

    if (requestedTables.length === 0 || requestedTables.some((t) => !t)) {
      throw new Error(
        'TRANSACTION_SCOPE_INVALID: [TransactionBoundary] Declared transaction table names must be non-empty strings.'
      );
    }

    const existingNames: string[] =
      typeof (db as any).getExistingTableNames === 'function'
        ? (db as any).getExistingTableNames()
        : (db.tables || []).map((t: any) => t.name);

    const existingSet = new Set(existingNames);
    const missingTables = requestedTables.filter((t) => !existingSet.has(t));

    if (missingTables.length > 0) {
      throw new Error(
        `TRANSACTION_SCOPE_MISSING_TABLES: [TransactionBoundary] Required transaction tables are missing from schema scope: ${missingTables.join(', ')}`
      );
    }

    const parentTx = (Dexie as any).currentTransaction;
    if (parentTx) {
      const parentMode = String(parentTx?.mode || '').toLowerCase();
      const parentAllowsWrite =
        parentMode === 'readwrite' || parentMode === 'rw' || parentMode.startsWith('rw');

      if (!parentAllowsWrite) {
        throw new Error(
          `TRANSACTION_SCOPE_MODE_MISMATCH: [TransactionBoundary] Active parent transaction mode (${parentMode || 'unknown'}) cannot satisfy required rw mode.`
        );
      }

      const parentStoreNames = extractParentTransactionStoreNames(parentTx);
      if (parentStoreNames.size === 0) {
        throw new Error(
          'TRANSACTION_SCOPE_PARENT_UNVERIFIABLE: [TransactionBoundary] Active parent transaction scope could not be verified (Fail-Closed).'
        );
      }

      const uncoveredTables = requestedTables.filter((t) => !parentStoreNames.has(t));
      if (uncoveredTables.length > 0) {
        throw new Error(
          `TRANSACTION_SCOPE_PARENT_MISMATCH: [TransactionBoundary] Active parent transaction does not cover required tables: ${uncoveredTables.join(', ')}`
        );
      }
    }

    // التنفيذ الحصري عبر Transaction صارمة بدون fallback أو إسقاط صامت للجداول
    return await (db as any).safeTransaction('rw', requestedTables, async (tx: any) => {
      return await operation(tx);
    });
  }
}
