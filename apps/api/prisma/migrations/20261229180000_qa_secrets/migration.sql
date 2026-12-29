-- AlterTable
ALTER TABLE "project_secrets" ADD COLUMN     "qaAvailable" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "qaSetAt" TIMESTAMP(3);
