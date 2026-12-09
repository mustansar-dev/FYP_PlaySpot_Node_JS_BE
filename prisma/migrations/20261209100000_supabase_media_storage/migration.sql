-- Keep legacy bytes readable while new uploads move to private Supabase buckets.
ALTER TABLE "user_avatars"
  ADD COLUMN "storage_path" VARCHAR(500),
  ALTER COLUMN "data" DROP NOT NULL;

CREATE UNIQUE INDEX "user_avatars_storage_path_key" ON "user_avatars"("storage_path");

ALTER TABLE "message_attachments"
  ADD COLUMN "storage_path" VARCHAR(500),
  ALTER COLUMN "data" DROP NOT NULL;

CREATE UNIQUE INDEX "message_attachments_storage_path_key" ON "message_attachments"("storage_path");

ALTER TABLE "message_attachments"
  DROP CONSTRAINT IF EXISTS "message_attachments_size_check";

ALTER TABLE "message_attachments"
  ADD CONSTRAINT "message_attachments_storage_check"
  CHECK (
    ("storage_path" IS NOT NULL AND "data" IS NULL)
    OR
    ("storage_path" IS NULL AND "data" IS NOT NULL AND octet_length("data") BETWEEN 1 AND 5242880 AND "size_bytes" = octet_length("data"))
  );