-- AlterTable
ALTER TABLE "hosted_runtime_owner" ADD COLUMN     "apple_clinical_enrollment_id" UUID;

-- CreateTable
CREATE TABLE "apple_clinical_enrollment" (
    "member_id" TEXT NOT NULL,
    "enrollment_id" UUID NOT NULL,
    "digest_key_id" TEXT NOT NULL,
    "connected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_checked_at" TIMESTAMP(3),
    "last_activity_at" TIMESTAMP(3),
    "last_state" TEXT NOT NULL DEFAULT 'ready',
    "last_added_count" INTEGER,

    CONSTRAINT "apple_clinical_enrollment_pkey" PRIMARY KEY ("member_id")
);

-- CreateTable
CREATE TABLE "apple_clinical_chart" (
    "enrollment_id" UUID NOT NULL,
    "chart_key" TEXT NOT NULL,

    CONSTRAINT "apple_clinical_chart_pkey" PRIMARY KEY ("enrollment_id","chart_key")
);

-- CreateTable
CREATE TABLE "apple_clinical_batch" (
    "member_id" TEXT NOT NULL,
    "batch_id" UUID NOT NULL,
    "enrollment_id" UUID NOT NULL,
    "digest" TEXT NOT NULL,
    "byte_length" INTEGER NOT NULL,
    "chart_key" TEXT,
    "stage_id" TEXT,
    "mailbox_item_id" TEXT NOT NULL,
    "read_workspace_version" BIGINT,
    "accepted_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "outcome" JSONB,

    CONSTRAINT "apple_clinical_batch_pkey" PRIMARY KEY ("member_id","batch_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "apple_clinical_enrollment_enrollment_id_key" ON "apple_clinical_enrollment"("enrollment_id");

-- CreateIndex
CREATE INDEX "apple_clinical_batch_member_id_status_idx" ON "apple_clinical_batch"("member_id", "status");

-- CreateIndex
CREATE INDEX "apple_clinical_batch_expires_at_idx" ON "apple_clinical_batch"("expires_at");

-- AddForeignKey
ALTER TABLE "apple_clinical_enrollment" ADD CONSTRAINT "apple_clinical_enrollment_member_id_fkey" FOREIGN KEY ("member_id") REFERENCES "hosted_member"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "apple_clinical_chart" ADD CONSTRAINT "apple_clinical_chart_enrollment_id_fkey" FOREIGN KEY ("enrollment_id") REFERENCES "apple_clinical_enrollment"("enrollment_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "apple_clinical_batch" ADD CONSTRAINT "apple_clinical_batch_member_id_fkey" FOREIGN KEY ("member_id") REFERENCES "hosted_member"("id") ON DELETE CASCADE ON UPDATE CASCADE;

