-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "deploySpec" JSONB,
ADD COLUMN     "prodUrl" TEXT,
ADD COLUMN     "publishState" TEXT NOT NULL DEFAULT 'unpublished',
ADD COLUMN     "qaUrl" TEXT,
ADD COLUMN     "releasedSha" TEXT;

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "data" JSONB,
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'change';

-- CreateTable
CREATE TABLE "run_stages" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "detail" TEXT,
    "output" TEXT,
    "external" JSONB,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "run_stages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "releases" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "env" TEXT NOT NULL,
    "imageTag" TEXT NOT NULL,
    "sha" TEXT NOT NULL,
    "runId" TEXT,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "releases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_secrets" (
    "projectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "setAt" TIMESTAMP(3),

    CONSTRAINT "project_secrets_pkey" PRIMARY KEY ("projectId","name")
);

-- CreateIndex
CREATE INDEX "run_stages_runId_position_idx" ON "run_stages"("runId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "run_stages_runId_key_key" ON "run_stages"("runId", "key");

-- CreateIndex
CREATE INDEX "releases_projectId_env_createdAt_idx" ON "releases"("projectId", "env", "createdAt");

-- AddForeignKey
ALTER TABLE "run_stages" ADD CONSTRAINT "run_stages_runId_fkey" FOREIGN KEY ("runId") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "releases" ADD CONSTRAINT "releases_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_secrets" ADD CONSTRAINT "project_secrets_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
