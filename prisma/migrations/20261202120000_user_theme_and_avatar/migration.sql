-- Saved appearance preference and profile photo for player/vendor accounts.
CREATE TYPE "theme_preference" AS ENUM ('LIGHT', 'DARK');

ALTER TABLE "users"
  ADD COLUMN "theme_preference" "theme_preference",
  ADD COLUMN "avatar_updated_at" TIMESTAMPTZ(3);

CREATE TABLE "user_avatars" (
    "user_id" UUID NOT NULL,
    "mime_type" VARCHAR(40) NOT NULL,
    "data" BYTEA NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "user_avatars_pkey" PRIMARY KEY ("user_id")
);

ALTER TABLE "user_avatars"
  ADD CONSTRAINT "user_avatars_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Avatars are resized by the clients; keep stored images small.
ALTER TABLE "user_avatars"
  ADD CONSTRAINT "user_avatars_size_check" CHECK (octet_length("data") BETWEEN 1 AND 524288);
