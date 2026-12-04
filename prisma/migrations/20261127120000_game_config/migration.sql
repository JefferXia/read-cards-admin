-- 命运卡牌：游戏内容配置（key='content' 一行承载全量，部署时版本自愈升级）
CREATE TABLE "GameConfig" (
    "key" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "data" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GameConfig_pkey" PRIMARY KEY ("key")
);
