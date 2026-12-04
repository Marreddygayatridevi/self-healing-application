-- CreateTable
CREATE TABLE "AnalysisExecution" (
    "id" TEXT NOT NULL,
    "command" TEXT NOT NULL,
    "exitCode" INTEGER,
    "stdout" TEXT NOT NULL,
    "stderr" TEXT NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "analysisRunId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalysisExecution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AnalysisExecution_analysisRunId_createdAt_idx" ON "AnalysisExecution"("analysisRunId", "createdAt");

-- AddForeignKey
ALTER TABLE "AnalysisExecution" ADD CONSTRAINT "AnalysisExecution_analysisRunId_fkey" FOREIGN KEY ("analysisRunId") REFERENCES "AnalysisRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
