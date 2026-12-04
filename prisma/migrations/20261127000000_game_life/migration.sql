-- 命运卡牌游戏：人生存档（每用户一条；非会员仅可推演一次，会员重启 = 覆盖写）
CREATE TABLE "GameLife" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "state" JSONB,
    "ritualDraft" JSONB,
    "stage" TEXT NOT NULL DEFAULT '',
    "age" INTEGER NOT NULL DEFAULT 0,
    "ended" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GameLife_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "GameLife_userId_key" ON "GameLife"("userId");

ALTER TABLE "GameLife" ADD CONSTRAINT "GameLife_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
