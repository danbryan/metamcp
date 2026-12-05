-- Agent identity: bind an API key to named endpoints and give it a role.
-- Both columns are nullable and additive. A NULL allowed_endpoints keeps the
-- key valid on every endpoint its owner can reach, so existing keys behave
-- exactly as before with no data step. A NULL role falls back to the key name.
-- Idempotent (IF NOT EXISTS) per fork convention.
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "allowed_endpoints" text[];
--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "role" text;
