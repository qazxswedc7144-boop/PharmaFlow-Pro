# PharmaFlow Pro — Production Pre-Release Migration Runbook

> **Status:** Reviewable preparation only. This document is not an execution authorization.
> **Production safety:** No production migration, backup, restore, SQL diagnostic, or database write is authorized by this PR. All commands below are templates for an isolated rehearsal. Never paste production credentials into chat, GitHub, shell history, CI logs, or this repository.

## 1. Purpose and non-goals

Provide a controlled, auditable record of the read-only production migration review and the completed logical-backup/isolated-restore rehearsal, then list remaining pre-release verification gates. This document records evidence; it is not execution authorization.

This runbook does **not** authorize:
- Running diagnostics against production.
- Running `prisma migrate deploy`, `db:release`, `migrate resolve`, or any DDL/DML against production.
- Editing `public."_prisma_migrations"` or manually marking migrations applied/rolled back.
- Reordering, rewriting, or skipping existing migration files.
- Merging this PR or PR #124.

## 2. Verified repository and migration evidence

Repository: [qazxswedc7144-boop/PharmaFlow-Pro](https://github.com/qazxswedc7144-boop/PharmaFlow-Pro)  
Reviewed source ref: `main` at `4731d57fbefa90599c7f24b4ffdc67b9eeb507f6` (2026-11-29).

Relevant source evidence:
- `prisma/schema.prisma` blob SHA: `db8adf49eba2af78bbfc57377061c2021dd9d644`.
- `20261108184500_add_lock_and_replication_audit_actions/migration.sql` blob SHA: `f1a4521c98ef3c66256a3a320b581d83d5ac9e20`.
- `20261122150000_accounting_periods_authoritative/migration.sql` blob SHA: `ddf482d9f1072d272bdd3b20ccc49482f56fe20d`.
- `20261123100000_fifo_layer_cost_provenance/migration.sql` blob SHA: `db3b0113ad648a750d2f6b64e5dd07f0142bb32d`.
- `20261123120000_invoice_payment_allocations/migration.sql` blob SHA: `0927c4480846dfc0f6e04344172d13963f0ccb40`.

Read-only production-ledger verification on **2026-11-29** recorded **7 of 7 expected migrations completed**, with no missing, incomplete, mismatched, or extra migration entries. This is a dated observation, not an instruction to run migrations. The logical backup was restored successfully in the isolated `restore_test` database; its migration check also reported 7 completed. Recheck the migration ledger only as a read-only pre-release verification if the source state changes. Do not run migrations merely to reconfirm this evidence.

### 2.1 SQL review and dependencies

| Migration | Direct changes | Required pre-existing objects / dependencies | Review notes |
|---|---|---|---|
| `20261108184500_add_lock_and_replication_audit_actions` | Adds five values to `AuditActionType` | Existing enum `AuditActionType` | No table creation. App writes must be tested for LOCK_ACQUIRED, LOCK_RELEASED, LOCK_EXTENDED, LOCK_RECOVERY, REPLICATION_PUBLISHED. |
| `20261122150000_accounting_periods_authoritative` | Creates `accounting_periods`, PK, date-range CHECK, unique/indexes, tenant FK | `tenants(id)` | No historical financial rows are backfilled. SQL does not enforce non-overlap between periods for a tenant. Confirm application/service enforcement and add a test/evidence before production. |
| `20261123100000_fifo_layer_cost_provenance` | Creates `inventory_layers`, seeds positive current `inventory_batches.stockQuantity` as legacy baseline, creates `fifo_consumption_log`, indexes/FKs/CHECKs | `inventory_batches`, `products`, `tenants`, and composite unique keys `(id, tenantId)` on batch/product | Baseline represents remaining stock only. It does not reconstruct historic FIFO consumption or historical COGS. Compare every positive source batch with exactly one baseline layer and reconcile quantities/costs. |
| `20261123120000_invoice_payment_allocations` | Adds `invoices.paidAmount`; adds payment status/cancellation fields; adds `journal_entries.reversalOfId`; creates allocation table/indexes/FKs/CHECKs | `invoices`, `payments`, `journal_entries`, `tenants`; composite unique keys on payment/invoice | Review amount reconciliation, duplicate allocations, reversal/cancellation flows, and tenant boundaries. |

### 2.2 Ordering and CASH findings

Historical note: earlier reviews identified non-chronological migration timestamps. The 2026-11-29 read-only production ledger check reported all seven migrations complete. No migration rehearsal or deployment is currently called for. Never change timestamps or migration history to make the sequence appear consistent.

The invoice-allocation migration contains:
```sql
WHEN "paymentStatus"::text IN ('PAID', 'CASH') THEN "totalAmount"
```
The reviewed Prisma schema declares `PaymentStatus` as `PAID`, `UNPAID`, `PARTIALLY_PAID`; therefore `CASH` is not a valid value of that enum. The `CASH` branch is unreachable for a valid enum column (the cast to text avoids an enum-literal cast error). Separately, `payments.paymentMethod` is a text field whose default is `CASH`, and the migration adds `payments.status` as text with default `LEGACY_UNVERIFIED`. Do not conflate payment method, invoice payment status, and payment status. The diagnostic SQL reports actual counts where the columns exist. Decide whether the migration condition is a harmless stale branch or requires a new forward-only corrective migration; do not rewrite a migration already applied in any environment without checksum/history analysis.

## 3. Diagnostics (read-only SQL)

File: `scripts/diagnostics/check_migration_readiness.sql`.

- Run only against a disposable local database or isolated restored clone, after verifying the target host/database.
- The SQL file contains a heuristic Fail-Closed guard that refuses database names containing `prod`, `production`, `pharmaflow`, `live`, `master`, or `primary`, unless the name also contains `restore`, `test`, or `ci`. This naming guard is not proof of environment identity; independently verify the host and target before use.
- The script starts a read-only transaction and contains SELECT/catalog inspection plus PL/pgSQL diagnostic blocks that only emit NOTICE messages. It does not create tables, update rows, or modify migration history.
- The `payments.status` diagnostic applies to the column present in the current schema.
- Review every non-zero conflict count. A missing object before its migration is expected; rerun the same diagnostics after the isolated rehearsal to verify the final state.
- The diagnostics cover 9 migration-defined indexes, 5 added columns, the 5 release-scope `AuditActionType` values, foreign keys (including tenant-scoped references), accounting-period overlap by calendar date, and FIFO layer `unitCost` versus source batch `cost`.
- `AuditActionType` in this release must contain exactly these five expected values: `LOCK_ACQUIRED`, `LOCK_RELEASED`, `LOCK_EXTENDED`, `LOCK_RECOVERY`, `REPLICATION_PUBLISHED`. `BACKUP_UPLOAD` and `SESSION_CLEANED` are not required in this release and are deferred for a future decision.
- Do not use this script as a substitute for application-level integration tests.

### 3.1 Diagnostic coverage summary

| Diagnostic | Expected objects / values | Purpose |
|---|---:|---|
| Migration indexes | 9 indexes (5 FIFO + 4 payment/allocation indexes) | Confirm all indexes created by the FIFO and allocation migrations exist. |
| Added columns | 5 columns (`invoices.paidAmount`; `payments.status`, `cancelledAt`, `cancellationReason`; `journal_entries.reversalOfId`) | Confirm the Phase 4B column additions. |
| `AuditActionType` | 5 release-scope values | Confirm `LOCK_ACQUIRED`, `LOCK_RELEASED`, `LOCK_EXTENDED`, `LOCK_RECOVERY`, and `REPLICATION_PUBLISHED`. |
| Foreign keys | All FKs on the four new tenant-scoped tables | Inspect tenant references and composite tenant-scoped relations. |
| Accounting periods | Date-based overlap check | Detect inclusive calendar-date overlaps within a tenant. |
| FIFO cost provenance | `inventory_layers.unitCost` versus `inventory_batches.cost` | Identify layer/batch cost differences above the diagnostic tolerance. |

## 4. Completed logical backup evidence

The owner reported completing the logical backup on **2026-11-29** from production PostgreSQL 17.11 through the Supabase Session Pooler (port 5432), using `pg_dump` 18.7 in Termux.

Backup directory: `20261129-183819`.

Reported artifacts and verification:
- `schema.sql` (92 KB), `data.sql` (127 KB), and `full.sql` (179 KB): each passed `sha256sum -c`.
- `full.sql` was produced after `pg_dump` warned about a circular foreign-key relationship involving `accounts`, to support a clean restore.
- `backup.tar.gz.enc` (57 KB) was encrypted using AES-256-CBC with PBKDF2, stored outside GitHub and Supabase, then decrypted for the isolated restore test. Unencrypted files were deleted after verification.
- The decrypted archive's `SHA256SUMS` check passed for all listed files.

This is owner-reported evidence recorded in this runbook; the backup bytes and secret material are not stored in the repository. Do not upload the archive, SQL dumps, credentials, or encryption passphrase to GitHub or chat.

**Logical-backup scope limitations:** this backup does not include Supabase Storage object bytes or Supabase project configuration for Auth, Realtime, or Edge Functions. Those require separate recovery procedures and evidence. Do not describe this as a full Supabase project backup.

## 5. Restore and migration verification — isolated PostgreSQL only

### 5.1 Completed isolated restore evidence

The owner reported decrypting the archive, verifying `SHA256SUMS`, and restoring `full.sql` into the isolated PostgreSQL database `restore_test` with `ON_ERROR_STOP=1`. The restore completed with `RESTORE_OK` and zero reported errors.

Reported post-restore checks:
- `migrations_ok=7`
- `tables_count=46` (45 application tables plus `_prisma_migrations`)
- `fifo_bad_qty=0`
- `bad_alloc=0`
- `tenants_count=1`
- `invoices_count=0`, confirmed by the owner as expected because production is pre-operational and no real sales invoices have been issued.

These results establish the reported backup/restore rehearsal for the stated scope. They do not prove all accounting balances, tenant-isolation behavior, or Supabase-managed/project-level recovery.

### 5.2 Remaining isolated verification

- [ ] Compare critical table counts and financial totals between source evidence and restored database; document expected zero invoices.
- [ ] Re-run the FIFO and payment/allocation diagnostics on the restored database and retain outputs.
- [ ] Verify application-role RLS behavior on an isolated target using the actual application database role. The production read-only inspection as `postgres` does not establish runtime tenant isolation.
- [ ] Verify the seven migration records/checksums read-only; investigate any discrepancy without editing migration history.
- [ ] Inventory and separately test recovery for Storage object bytes and required Auth/Realtime/Edge Functions configuration.

Do not connect the restored database to production services or allow restored jobs/webhooks to create production side effects.

### 5.3 Prisma migration status — read-only only

The production read-only ledger check dated 2026-11-29 and the isolated restore both reported seven completed migrations. If a fresh status check is needed, point Prisma exclusively at the isolated restored database and verify the target identity first:

```bash
set +x
export DATABASE_URL="$RESTORE_DATABASE_URL"
export DIRECT_URL="$RESTORE_DATABASE_URL"
npx prisma migrate status
```

Do **not** run `prisma migrate deploy`, `db:release`, `migrate resolve`, or any migration command that changes state as part of this runbook. Do not edit `_prisma_migrations` or manually mark migrations applied/rolled back. Any newly reported pending, failed, or checksum-mismatched migration is a stop-and-investigate condition; obtain owner review before proposing a separate migration plan.

## 6. Post-migration verification checklist

Run the diagnostic SQL on the clone both before and after deployment. In addition, collect:

`AuditActionType` must contain these five values: `LOCK_ACQUIRED`, `LOCK_RELEASED`, `LOCK_EXTENDED`, `LOCK_RECOVERY`, `REPLICATION_PUBLISHED`. `BACKUP_UPLOAD` and `SESSION_CLEANED` are not required in this release; they are deferred for a future decision.

- [ ] `accounting_periods`, `inventory_layers`, `fifo_consumption_log`, `invoice_payment_allocations` exist.
- [ ] `AuditActionType` contains all five lock/replication values; `PaymentStatus` remains limited to the schema-defined values unless a separately reviewed migration changes it.
- [ ] Required indexes, primary keys, foreign keys, and CHECK constraints exist and are validated.
- [ ] No negative FIFO quantities, negative costs, invalid allocation amounts/statuses, duplicate tenant/payment/invoice allocations, or orphan tenant references.
- [ ] For every positive `inventory_batches.stockQuantity`, the legacy baseline layer exists and quantity matches; total baseline remaining quantity reconciles by batch and tenant. Do not infer historical COGS from baseline rows.
- [ ] Accounting periods have `endDate >= startDate`; overlapping periods per tenant are zero or explicitly handled by documented application policy. SQL migration alone does not enforce overlap exclusion.
- [ ] Invoice `paidAmount` backfill distribution is understood, including NULLs for legacy partial payments; `CASH` counts are reported separately for invoice status and payment status.
- [ ] Active allocation totals do not exceed payment amounts or invoice totals under the agreed business rules.
- [ ] `journal_entries.reversalOfId` and payment cancellation/reversal flows pass integration tests.
- [ ] Lock acquisition/release/recovery and replication publication audit writes pass service-level tests.
- [ ] Run Prisma schema validation/generation, TypeScript typecheck, production build, and targeted PostgreSQL integration tests against the clone.
- [ ] Exercise representative sales, purchase, returns, FIFO consumption, payment allocation, reversal, accounting-period lock, and tenant isolation workflows.

Acceptance requires zero unexplained conflicts, all expected objects/constraints, reconciled counts/totals, and passing targeted tests. Record evidence paths, commit SHA, tool versions, and test summaries. A green migration command alone is insufficient.

## 7. Rollback — rehearsal database only

There is no reverse SQL migration procedure authorized by this runbook. For an unsuccessful rehearsal:

1. Stop the test application and all clients connected to the clone.
2. Preserve logs, diagnostics, migration output, and the failed clone's metadata for analysis.
3. Drop/discard the disposable clone using its infrastructure controls, after verifying its identity one more time.
4. Provision a new isolated target and restore again from the immutable verified backup.
5. Re-run the rehearsal only after the cause is understood and documented.

Never use this rollback procedure against production. Never delete, rewrite, or manually edit `_prisma_migrations`. Do not use `migrate resolve` to bypass an error.

## 8. Risk register and decisions required before production

| Risk | Evidence / impact | Required resolution |
|---|---|---|
| Migration history ordering | Earlier reviews noted non-chronological migration timestamps; the 2026-11-29 read-only ledger check reported 7/7 complete. | Recheck read-only if repository or production state changes; investigate discrepancies without modifying migration history. |
| `CASH` not in `PaymentStatus` enum | Schema enum has PAID, UNPAID, PARTIALLY_PAID; migration's CASH branch is unreachable for a valid enum value. | Capture actual counts; clarify business meaning; decide whether a forward-only correction is needed and test it on clone. |
| Backup scope gaps | Managed `auth`/`storage` schemas and Storage objects/project configuration may not be included in DB dumps. | Produce a separate coverage inventory and recovery procedure for auth, Storage bytes, project settings, Edge Functions, secrets, Realtime and integrations. |
| Overlapping accounting periods | Migration checks date range but has no exclusion constraint preventing tenant period overlap. | Prove application enforcement with tests or approve a separate database-level control before release. |
| FIFO baseline limitations | Only positive current batch stock is represented; historic consumption/COGS is not reconstructed. | Reconcile baseline quantities and costs; document historical provenance boundary and accounting acceptance. |
| Allocation/reversal integrity | New table enforces positive amount, status, uniqueness and tenant FKs but business totals/reversal sequencing need application tests. | Prove active allocations reconcile to payment/invoice balances and cancellation/reversal paths. |

### Production go/no-go checklist

Production release remains **NO-GO** until all are true:

1. Owner approves the final migration set and any corrective migration separately.
2. PR review and CI checks are complete; this documentation PR is not itself authorization to deploy.
3. Independent, encrypted backup is produced, checksummed, retained outside the project, and successfully restored in isolation.
4. Storage/auth/project recovery scope is explicitly documented and accepted.
5. Exact production migration ledger is reconciled with repository migration checksums on the isolated clone.
6. The seven-migration ledger and checksum state are reconciled read-only; no migration deployment is pending or authorized by this runbook.
7. Risks above are resolved or explicitly accepted in writing by the owner.
8. A separate change window, operator, monitoring plan, and recovery decision are approved.
9. Owner provides explicit execution authorization for production. Only then may a separately reviewed procedure consider `prisma migrate deploy`; never `db:release`.

**Recorded state (2026-11-29):** seven migrations reported complete; encrypted logical backup and isolated restore reported successful. Production migration execution remains **not authorized**. Production invoice count was zero and was confirmed by the owner as expected because the system is pre-operational. Application-role RLS behavior remains a pre-launch verification gate.
