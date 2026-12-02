-- CreateEnum
CREATE TYPE "attachment_kind" AS ENUM ('IMAGE', 'FILE');

-- CreateEnum
CREATE TYPE "prize_status" AS ENUM ('NOT_APPLICABLE', 'PENDING', 'PAID');

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "refund_method" VARCHAR(40),
ADD COLUMN     "refund_reference" VARCHAR(120),
ADD COLUMN     "refunded_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "refresh_tokens" ADD COLUMN     "persistent" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "reviews" ADD COLUMN     "vendor_replied_at" TIMESTAMPTZ(3),
ADD COLUMN     "vendor_reply" VARCHAR(1000);

-- AlterTable
ALTER TABLE "tournaments" ADD COLUMN     "prize_paid_at" TIMESTAMPTZ(3),
ADD COLUMN     "prize_payout_method" VARCHAR(40),
ADD COLUMN     "prize_payout_reference" VARCHAR(120),
ADD COLUMN     "prize_recipient_user_id" UUID,
ADD COLUMN     "prize_status" "prize_status" NOT NULL DEFAULT 'NOT_APPLICABLE';

-- CreateTable
CREATE TABLE "password_reset_codes" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "code_hash" VARCHAR(128) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_reset_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "message_attachments" (
    "id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "kind" "attachment_kind" NOT NULL,
    "mime_type" VARCHAR(120) NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "password_reset_codes_user_id_created_at_idx" ON "password_reset_codes"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "message_attachments_message_id_idx" ON "message_attachments"("message_id");

-- AddForeignKey
ALTER TABLE "password_reset_codes" ADD CONSTRAINT "password_reset_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_attachments" ADD CONSTRAINT "message_attachments_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tournaments" ADD CONSTRAINT "tournaments_prize_recipient_user_id_fkey" FOREIGN KEY ("prize_recipient_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Keep stored chat attachments small; clients resize photos before upload.
ALTER TABLE "message_attachments"
  ADD CONSTRAINT "message_attachments_size_check" CHECK (octet_length("data") BETWEEN 1 AND 5242880 AND "size_bytes" = octet_length("data"));

-- Reset codes are short-lived; attempts are capped by the API.
ALTER TABLE "password_reset_codes"
  ADD CONSTRAINT "password_reset_codes_attempts_check" CHECK ("attempts" >= 0);

-- Give the runtime role the same access to the new tables as it has to public.users
-- (see 20261202121500_user_avatars_runtime_grant). Elsewhere this is a no-op.
DO $$
DECLARE runtime_role name;
BEGIN
  FOR runtime_role IN
    SELECT pg_get_userbyid(class.relowner)
    FROM pg_class AS class
    WHERE class.oid = 'public.users'::regclass
    UNION
    SELECT role.rolname
    FROM pg_class AS class
    CROSS JOIN LATERAL aclexplode(class.relacl) AS acl
    JOIN pg_roles AS role ON role.oid = acl.grantee
    WHERE class.oid = 'public.users'::regclass
      AND acl.privilege_type = 'INSERT'
  LOOP
    IF runtime_role <> current_user THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE, REFERENCES ON TABLE public.password_reset_codes TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE, REFERENCES ON TABLE public.message_attachments TO %I', runtime_role);
    END IF;
  END LOOP;
END $$;
