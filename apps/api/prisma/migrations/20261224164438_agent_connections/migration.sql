-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "agentConnectionId" TEXT,
ADD COLUMN     "disallowedTools" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "maxBudgetUsd" DOUBLE PRECISION,
ADD COLUMN     "maxTurns" INTEGER;

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "agentConnectionId" TEXT,
ADD COLUMN     "authSubscription" BOOLEAN;

-- CreateTable
CREATE TABLE "agent_connections" (
    "id" TEXT NOT NULL,
    "agent" TEXT NOT NULL,
    "authKind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "secretId" TEXT NOT NULL,
    "ownsSecret" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'unverified',
    "statusDetail" TEXT,
    "plan" TEXT,
    "credentialSetAt" TIMESTAMP(3) NOT NULL,
    "lastCheckedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_connections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_connections_secretId_key" ON "agent_connections"("secretId");

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_agentConnectionId_fkey" FOREIGN KEY ("agentConnectionId") REFERENCES "agent_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runs" ADD CONSTRAINT "runs_agentConnectionId_fkey" FOREIGN KEY ("agentConnectionId") REFERENCES "agent_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;
