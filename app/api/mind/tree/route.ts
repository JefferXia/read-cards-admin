import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { CACHE_TTL, getOrSet } from '@/lib/cache'
import { dustEntriesForTree, mindQuota } from '@/lib/mind-index'
import { reviewTargetMonday, reviewEntryRange } from '@/lib/review-week'
import { backfillDustCategories } from '@/lib/mind-llm'

export const runtime = 'nodejs'

/**
 * GET /api/mind/tree —— 思维树画布全量轻量视图
 * - nodes/edges/dustEntries 走单用户 LRU 缓存（CACHE_TTL 12 小时；写操作经 invalidateUserCaches 立即失效）
 * - quota（会员态 / 剩余免费回响 / 积分余额）每次实时查，不进缓存
 */
export async function GET() {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const view = await getOrSet(`user:${userId}:mind:tree`, CACHE_TTL, () => loadTreeView(userId))
  const quota = await mindQuota(userId)
  return NextResponse.json({ ...view, quota })
}

async function loadTreeView(userId: string) {
  // 星尘归类懒回填：未归类的先批量归类落库（LLM，失败静默；并发去重）
  await backfillDustCategories(userId, 30)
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

  // 呼吸胶囊触达数据（与 /api/mind/review 同口径）：刚结束的一周是否已复盘 + 该周星尘数
  const weekStart = reviewTargetMonday()
  const [weeklyReviewDone, recentEntryCount] = await Promise.all([
    prisma.mindWeeklyReview.findFirst({ where: { userId, weekStart }, select: { id: true } }),
    prisma.journalEntry.count({ where: { userId, status: 'DUST', entryDate: reviewEntryRange(weekStart) } }),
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
