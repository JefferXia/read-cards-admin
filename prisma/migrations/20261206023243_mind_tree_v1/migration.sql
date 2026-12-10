-- CreateEnum
CREATE TYPE "EntryStatus" AS ENUM ('DUST', 'FORGED');

-- CreateEnum
CREATE TYPE "MindNodeType" AS ENUM ('SELF', 'BOOK_CARD');

-- CreateEnum
CREATE TYPE "MindRelation" AS ENUM ('SIMILAR', 'CAUSE', 'CONTRAST', 'ECHO');

-- CreateEnum
CREATE TYPE "MindEdgeSource" AS ENUM ('AI_CONFIRMED', 'MANUAL');

-- CreateTable
CREATE TABLE "JournalEntry" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "entryDate" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "summary" TEXT NOT NULL DEFAULT '',
    "status" "EntryStatus" NOT NULL DEFAULT 'DUST',
    "angleSeed" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "JournalEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JournalReflection" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "promptChip" TEXT,
    "mirror" TEXT NOT NULL,
    "chain" JSONB NOT NULL,
    "followUpChips" TEXT[],
    "bookCardEchoes" JSONB NOT NULL,
    "candidateDraft" JSONB,
    "costKind" TEXT NOT NULL DEFAULT 'FREE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JournalReflection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MindNode" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sourceType" "MindNodeType" NOT NULL DEFAULT 'SELF',
    "cardId" TEXT,
    "userCardId" TEXT,
    "title" TEXT NOT NULL,
    "essence" TEXT NOT NULL,
    "feelingCue" TEXT NOT NULL DEFAULT '',
    "cluster" TEXT NOT NULL DEFAULT '',
    "boundaries" TEXT[],
    "evidenceCount" INTEGER NOT NULL DEFAULT 1,
    "posX" DOUBLE PRECISION,
    "posY" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MindNode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MindNodeEntry" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "intention" TEXT NOT NULL DEFAULT '',
    "action" TEXT NOT NULL DEFAULT '',
    "shift" TEXT NOT NULL DEFAULT '',
    "excerpt" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MindNodeEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MindEdge" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "fromNodeId" TEXT NOT NULL,
    "toNodeId" TEXT NOT NULL,
    "relation" "MindRelation" NOT NULL,
    "reason" TEXT NOT NULL DEFAULT '',
    "source" "MindEdgeSource" NOT NULL DEFAULT 'AI_CONFIRMED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MindEdge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "JournalEntry_userId_createdAt_idx" ON "JournalEntry"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "JournalEntry_userId_entryDate_idx" ON "JournalEntry"("userId", "entryDate");

-- CreateIndex
CREATE INDEX "JournalEntry_userId_status_createdAt_idx" ON "JournalEntry"("userId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "JournalReflection_entryId_createdAt_idx" ON "JournalReflection"("entryId", "createdAt");

-- CreateIndex
CREATE INDEX "JournalReflection_userId_createdAt_idx" ON "JournalReflection"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "MindNode_userId_updatedAt_idx" ON "MindNode"("userId", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "MindNode_userId_cardId_key" ON "MindNode"("userId", "cardId");

-- CreateIndex
CREATE UNIQUE INDEX "MindNode_userId_userCardId_key" ON "MindNode"("userId", "userCardId");

-- CreateIndex
CREATE INDEX "MindNodeEntry_nodeId_createdAt_idx" ON "MindNodeEntry"("nodeId", "createdAt");

-- CreateIndex
CREATE INDEX "MindNodeEntry_entryId_idx" ON "MindNodeEntry"("entryId");

-- CreateIndex
CREATE UNIQUE INDEX "MindNodeEntry_nodeId_entryId_key" ON "MindNodeEntry"("nodeId", "entryId");

-- CreateIndex
CREATE INDEX "MindEdge_userId_idx" ON "MindEdge"("userId");

-- CreateIndex
CREATE INDEX "MindEdge_fromNodeId_idx" ON "MindEdge"("fromNodeId");

-- CreateIndex
CREATE INDEX "MindEdge_toNodeId_idx" ON "MindEdge"("toNodeId");

-- CreateIndex
CREATE UNIQUE INDEX "MindEdge_userId_fromNodeId_toNodeId_relation_key" ON "MindEdge"("userId", "fromNodeId", "toNodeId", "relation");

-- AddForeignKey
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalReflection" ADD CONSTRAINT "JournalReflection_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalReflection" ADD CONSTRAINT "JournalReflection_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "JournalEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MindNode" ADD CONSTRAINT "MindNode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MindNode" ADD CONSTRAINT "MindNode_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "Card"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MindNode" ADD CONSTRAINT "MindNode_userCardId_fkey" FOREIGN KEY ("userCardId") REFERENCES "UserCard"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MindNodeEntry" ADD CONSTRAINT "MindNodeEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MindNodeEntry" ADD CONSTRAINT "MindNodeEntry_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "MindNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MindNodeEntry" ADD CONSTRAINT "MindNodeEntry_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "JournalEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MindEdge" ADD CONSTRAINT "MindEdge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MindEdge" ADD CONSTRAINT "MindEdge_fromNodeId_fkey" FOREIGN KEY ("fromNodeId") REFERENCES "MindNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MindEdge" ADD CONSTRAINT "MindEdge_toNodeId_fkey" FOREIGN KEY ("toNodeId") REFERENCES "MindNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
