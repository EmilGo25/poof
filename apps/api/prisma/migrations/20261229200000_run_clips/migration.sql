-- CreateTable
CREATE TABLE "run_clips" (
    "runId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "data" BYTEA NOT NULL,

    CONSTRAINT "run_clips_pkey" PRIMARY KEY ("runId","version")
);

-- AddForeignKey
ALTER TABLE "run_clips" ADD CONSTRAINT "run_clips_runId_fkey" FOREIGN KEY ("runId") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
