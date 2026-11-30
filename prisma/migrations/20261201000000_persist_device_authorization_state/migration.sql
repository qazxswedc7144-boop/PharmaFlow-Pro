-- Persist device authorization state so revocation survives process restarts
-- and is consistent across serverless instances.
ALTER TABLE "device_registrations"
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "revokedAt" TIMESTAMP(3),
  ADD COLUMN "revocationReason" TEXT;
