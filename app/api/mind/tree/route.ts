import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { getOrSet } from '@/lib/cache'
import { dustEntriesForTree, mindQuota } from '@/lib/mind-index'

export const runtime = 'nodejs'

/**
 * GET /api/mind/tree —— 思维树画布全量轻量视图
 * - nodes/edges/dustEntries 走单用户 60s LRU 缓存（写操作经 invalidateUserCaches 立即失效）
 * - quota（会员态 / 剩余免费回响 / 积分余额）每次实时查，不进缓存
 */
export async function GET() {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const view = await getOrSet(`user:${userId}:mind:tree`, 60_000, () => loadTreeView(userId))
  const quota = await mindQuota(userId)
  return NextResponse.json({ ...view, quota })
}

async function loadTreeView(userId: string) {
  const [nodes, edges, dustEntries] = await Promise.all([
    prisma.mindNode.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        sourceType: true,
        nodeKind: true,
        title: true,
        essence: true,
        cluster: true,
        evidenceCount: true,
        posX: true,
        posY: true,
        cardId: true,
        userCardId: true,
        updatedAt: true,
        card: { select: { book: { select: { title: true } } } },
        entryLinks: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { entry: { select: { entryDate: true } } },
        },
      },
    }),
    prisma.mindEdge.findMany({
      where: { userId },
      select: {
        id: true,
        fromNodeId: true,
        toNodeId: true,
        relation: true,
        reason: true,
      },
    }),
    dustEntriesForTree(userId, 30),
  ])

  // 呼吸胶囊触达数据：本周是否已复盘 + 近 7 天日记数
  const bj = new Date(Date.now() + 8 * 3600 * 1000)
  const d = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()))
  const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay()
  d.setUTCDate(d.getUTCDate() - (dow - 1))
  const weekStart = d.toISOString().slice(0, 10)
  const since7 = new Date(Date.now() + 8 * 3600 * 1000 - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10)
  const [weeklyReviewDone, recentEntryCount] = await Promise.all([
    prisma.mindWeeklyReview.findFirst({ where: { userId, weekStart }, select: { id: true } }),
    prisma.journalEntry.count({ where: { userId, entryDate: { gte: since7 } } }),
  ])

  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      sourceType: n.sourceType,
      nodeKind: n.nodeKind,
      title: n.title,
      essence: n.essence,
      cluster: n.cluster,
      evidenceCount: n.evidenceCount,
      posX: n.posX,
      posY: n.posY,
      cardId: n.cardId,
      userCardId: n.userCardId,
      bookTitle: n.card?.book.title ?? null,
      latestEntryDate: n.entryLinks[0]?.entry.entryDate ?? null,
    })),
    edges,
    dustEntries,
    weeklyReviewDone: !!weeklyReviewDone,
    recentEntryCount,
  }
}
