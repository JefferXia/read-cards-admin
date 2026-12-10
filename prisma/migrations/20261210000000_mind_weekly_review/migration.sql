-- CreateEnum (reuse existing string-kind storage via JSON columns; no enum needed here)
-- CreateTable
CREATE TABLE "MindWeeklyReview" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "weekStart" TEXT NOT NULL,
    "stage" TEXT NOT NULL DEFAULT 'LEAF',
    "doneSteps" TEXT[] NOT NULL DEFAULT '{}'::TEXT[],
    "stateJson" JSONB,
    "radarJson" JSONB,
    "chainsJson" JSONB,
    "clustersJson" JSONB,
    "microActions" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MindWeeklyReview_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MindWeeklyReview_userId_weekStart_key" ON "MindWeeklyReview"("userId", "weekStart");

-- CreateIndex
CREATE INDEX "MindWeeklyReview_userId_updatedAt_idx" ON "MindWeeklyReview"("userId", "updatedAt");

-- AddForeignKey
ALTER TABLE "MindWeeklyReview" ADD CONSTRAINT "MindWeeklyReview_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
