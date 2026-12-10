import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'

export const runtime = 'nodejs'

/**
 * GET /api/mind/forged-cards?cardIds=a,b,c&userCardIds=x,y
 * 返回哪些书卡/自建卡已被当前用户铸入思维树（cardId -> nodeId 映射），
 * 用于精读页 / 自建卡页渲染「铸卡 / 已在思维树」按钮态。
 */
export async function GET(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const url = new URL(req.url)
  const cardIds = (url.searchParams.get('cardIds') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 100)
  const userCardIds = (url.searchParams.get('userCardIds') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 100)

  const [nodes, userNodes] = await Promise.all([
    cardIds.length
      ? prisma.mindNode.findMany({
          where: { userId, cardId: { in: cardIds } },
          select: { id: true, cardId: true, title: true },
        })
      : Promise.resolve([]),
    userCardIds.length
      ? prisma.mindNode.findMany({
          where: { userId, userCardId: { in: userCardIds } },
          select: { id: true, userCardId: true, title: true },
        })
      : Promise.resolve([]),
  ])

  const forged: Record<string, { nodeId: string; title: string }> = {}
  for (const n of nodes) if (n.cardId) forged[n.cardId] = { nodeId: n.id, title: n.title }
  const userForged: Record<string, { nodeId: string; title: string }> = {}
  for (const n of userNodes) if (n.userCardId) userForged[n.userCardId] = { nodeId: n.id, title: n.title }

  return NextResponse.json({ forged, userForged })
}
