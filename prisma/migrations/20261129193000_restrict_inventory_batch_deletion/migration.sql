-- Preserve inventory movement and reservation history when deleting batches.
-- Forward-only: replace only the two composite foreign-key constraints.
ALTER TABLE "inventory_movements"
  DROP CONSTRAINT "inventory_movements_batchId_tenantId_fkey";

ALTER TABLE "inventory_movements"
  ADD CONSTRAINT "inventory_movements_batchId_tenantId_fkey"
  FOREIGN KEY ("batchId", "tenantId")
  REFERENCES "inventory_batches"("id", "tenantId")
  ON DELETE RESTRICT
  ON UPDATE CASCADE;

ALTER TABLE "reservations"
  DROP CONSTRAINT "reservations_batchId_tenantId_fkey";

ALTER TABLE "reservations"
  ADD CONSTRAINT "reservations_batchId_tenantId_fkey"
  FOREIGN KEY ("batchId", "tenantId")
  REFERENCES "inventory_batches"("id", "tenantId")
  ON DELETE RESTRICT
  ON UPDATE CASCADE;
