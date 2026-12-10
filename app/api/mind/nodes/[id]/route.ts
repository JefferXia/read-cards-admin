import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { invalidateUserCaches } from '@/lib/cache'

export const runtime = 'nodejs'

/**
 * GET /api/mind/nodes/[id] —— 节点完整详情
 * 节点字段 + 书卡出处（原文/书名）+ 生长轨迹（倒序 MindNodeEntry）+ 全部关联边与邻居摘要。
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { id } = await params
  const node = await prisma.mindNode.findFirst({
    where: { id, userId },
    select: {
      id: true,
      sourceType: true,
      nodeKind: true,
      title: true,
      essence: true,
      feelingCue: true,
      cluster: true,
      boundaries: true,
      evidenceCount: true,
      posX: true,
      posY: true,
      cardId: true,
      userCardId: true,
      createdAt: true,
      card: {
        select: {
          id: true,
          bookId: true,
          title: true,
          definition: true,
          quote: true,
          recast: true,
          book: { select: { id: true, title: true } },
        },
      },
      userCard: { select: { id: true, title: true, quote: true, recast: true, sourceTitle: true } },
      entryLinks: {
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          id: true,
          intention: true,
          action: true,
          shift: true,
          excerpt: true,
          createdAt: true,
          entry: {
            select: { id: true, entryDate: true, summary: true, content: true },
          },
        },
      },
      edgesFrom: {
        select: { id: true, relation: true, reason: true, toNodeId: true, toNode: { select: { id: true, title: true, sourceType: true } } },
      },
      edgesTo: {
        select: { id: true, relation: true, reason: true, fromNodeId: true, fromNode: { select: { id: true, title: true, sourceType: true } } },
      },
    },
  })
  if (!node) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const neighbors = [
    ...node.edgesFrom.map((e) => ({ edgeId: e.id, relation: e.relation, reason: e.reason, nodeId: e.toNodeId, title: e.toNode.title, sourceType: e.toNode.sourceType, direction: 'OUT' as const })),
    ...node.edgesTo.map((e) => ({ edgeId: e.id, relation: e.relation, reason: e.reason, nodeId: e.fromNodeId, title: e.fromNode.title, sourceType: e.fromNode.sourceType, direction: 'IN' as const })),
  ]

  return NextResponse.json({
    node: {
      id: node.id,
      sourceType: node.sourceType,
      nodeKind: node.nodeKind,
      title: node.title,
      essence: node.essence,
      feelingCue: node.feelingCue,
      cluster: node.cluster,
      boundaries: node.boundaries,
      evidenceCount: node.evidenceCount,
      posX: node.posX,
      posY: node.posY,
      createdAt: node.createdAt,
    },
    bookCard: node.card
      ? {
          cardId: node.card.id,
          bookId: node.card.bookId,
          bookTitle: node.card.book.title,
          title: node.card.title,
          definition: node.card.definition,
          quote: node.card.quote,
          recast: node.card.recast,
        }
      : node.userCard
        ? {
            userCardId: node.userCard.id,
            sourceTitle: node.userCard.sourceTitle,
            title: node.userCard.title,
            quote: node.userCard.quote,
            recast: node.userCard.recast,
          }
        : null,
    timeline: node.entryLinks.map((l) => ({
      id: l.id,
      entryId: l.entry.id,
      entryDate: l.entry.entryDate,
      summary: l.entry.summary,
      excerpt: l.excerpt,
      intention: l.intention,
      action: l.action,
      shift: l.shift,
      createdAt: l.createdAt,
    })),
    connections: neighbors,
    // 根系触达期：被反复印证的主星解锁「挖根系」（⑦信念·固有观念 ⑧想法与愿望）
    rootEligible: node.evidenceCount >= 3 && node.sourceType === 'SELF',
  })
}

/**
 * PATCH /api/mind/nodes/[id] —— 编辑节点字段或回写拖拽坐标
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { id } = await params
  const existing = await prisma.mindNode.findFirst({ where: { id, userId }, select: { id: true } })
  if (!existing) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const body = (await req.json().catch(() => ({}))) as {
    title?: string
    essence?: string
    feelingCue?: string
    cluster?: string
    boundaries?: string[]
    posX?: number
    posY?: number
  }

  const data: Record<string, unknown> = {}
  if (typeof body.title === 'string' && body.title.trim()) data.title = body.title.trim().slice(0, 16)
  if (typeof body.essence === 'string') data.essence = body.essence.trim().slice(0, 120)
  if (typeof body.feelingCue === 'string') data.feelingCue = body.feelingCue.trim().slice(0, 40)
  if (typeof body.cluster === 'string') data.cluster = body.cluster.trim().slice(0, 8)
  if (Array.isArray(body.boundaries)) {
    data.boundaries = body.boundaries.map((b) => String(b).trim().slice(0, 30)).filter(Boolean).slice(0, 3)
  }
  if (body.posX !== undefined && Number.isFinite(Number(body.posX))) data.posX = Number(body.posX)
  if (body.posY !== undefined && Number.isFinite(Number(body.posY))) data.posY = Number(body.posY)
  if (Object.keys(data).length === 0) return NextResponse.json({ error: 'nothing_to_update' }, { status: 400 })

  const node = await prisma.mindNode.update({
    where: { id: existing.id },
    data,
    select: {
      id: true,
      title: true,
      essence: true,
      feelingCue: true,
      cluster: true,
      boundaries: true,
      posX: true,
      posY: true,
      evidenceCount: true,
    },
  })
  invalidateUserCaches(userId)
  return NextResponse.json({ node })
}

/**
 * DELETE /api/mind/nodes/[id] —— 删除节点（级联删边与印证关联）
 * 关联日记若不再属于任何节点，自动回退为 DUST 星尘。
 */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { id } = await params
  const existing = await prisma.mindNode.findFirst({ where: { id, userId }, select: { id: true } })
  if (!existing) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  await prisma.mindNode.delete({ where: { id: existing.id } }) // 级联删 edges + entryLinks
  // 已无任何节点关联的日记回退为星尘
  await prisma.journalEntry.updateMany({
    where: { userId, status: 'FORGED', nodeLinks: { none: {} } },
    data: { status: 'DUST' },
  })
  invalidateUserCaches(userId)
  return NextResponse.json({ ok: true })
}
