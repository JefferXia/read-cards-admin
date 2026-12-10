import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { invalidateUserCaches } from '@/lib/cache'

export const runtime = 'nodejs'

const RELATIONS = ['SIMILAR', 'CAUSE', 'CONTRAST', 'ECHO'] as const

/**
 * POST /api/mind/edges { fromNodeId, toNodeId, relation, reason? } —— 手动连边
 * 校验两端节点归属当前 userId，禁止自环；重复边幂等返回既有边。
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const body = (await req.json().catch(() => ({}))) as {
    fromNodeId?: string
    toNodeId?: string
    relation?: string
    reason?: string
  }
  const fromNodeId = (body.fromNodeId ?? '').trim()
  const toNodeId = (body.toNodeId ?? '').trim()
  const relation = RELATIONS.includes(body.relation as (typeof RELATIONS)[number])
    ? (body.relation as (typeof RELATIONS)[number])
    : null
  if (!fromNodeId || !toNodeId || !relation) {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 })
  }
  if (fromNodeId === toNodeId) return NextResponse.json({ error: 'self_loop' }, { status: 400 })

  const owned = await prisma.mindNode.findMany({
    where: { id: { in: [fromNodeId, toNodeId] }, userId },
    select: { id: true },
  })
  if (owned.length !== 2) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  try {
    const edge = await prisma.mindEdge.create({
      data: {
        userId,
        fromNodeId,
        toNodeId,
        relation,
        reason: (body.reason ?? '').trim().slice(0, 40),
        source: 'MANUAL',
      },
      select: { id: true, fromNodeId: true, toNodeId: true, relation: true, reason: true },
    })
    invalidateUserCaches(userId)
    return NextResponse.json({ edge })
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const existing = await prisma.mindEdge.findFirst({
        where: { userId, fromNodeId, toNodeId, relation },
        select: { id: true, fromNodeId: true, toNodeId: true, relation: true, reason: true },
      })
      return NextResponse.json({ edge: existing, already: true })
    }
    console.error('[mind:edge-create]', e)
    return NextResponse.json({ error: 'edge_failed' }, { status: 502 })
  }
}
