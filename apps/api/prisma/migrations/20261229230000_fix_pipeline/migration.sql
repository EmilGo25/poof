-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "qaSecretsIsolated" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "fixRunId" TEXT;

-- CreateIndex
CREATE INDEX "runs_fixRunId_idx" ON "runs"("fixRunId");

-- AddForeignKey
ALTER TABLE "runs" ADD CONSTRAINT "runs_fixRunId_fkey" FOREIGN KEY ("fixRunId") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
