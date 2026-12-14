-- 思维树星尘归类：AI 自动打类目标签（空 = 未归类，画布加载时懒回填）
ALTER TABLE "JournalEntry" ADD COLUMN "category" TEXT NOT NULL DEFAULT '';
