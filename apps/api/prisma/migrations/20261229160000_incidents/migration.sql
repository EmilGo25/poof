-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "incidentId" TEXT,
ADD COLUMN     "mergedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "incidents" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "env" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "errorType" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "excerpt" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "count" INTEGER NOT NULL DEFAULT 0,
    "firstSeen" TIMESTAMP(3) NOT NULL,
    "lastSeen" TIMESTAMP(3) NOT NULL,
    "liveSha" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "incidents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "log_cursors" (
    "name" TEXT NOT NULL,
    "readTo" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "log_cursors_pkey" PRIMARY KEY ("name")
);

-- CreateIndex
CREATE INDEX "incidents_lastSeen_idx" ON "incidents"("lastSeen");

-- CreateIndex
CREATE UNIQUE INDEX "incidents_projectId_env_errorType_fingerprint_key" ON "incidents"("projectId", "env", "errorType", "fingerprint");

-- CreateIndex
CREATE INDEX "runs_incidentId_idx" ON "runs"("incidentId");

-- AddForeignKey
ALTER TABLE "runs" ADD CONSTRAINT "runs_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "incidents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
