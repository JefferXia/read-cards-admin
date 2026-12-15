import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { currentUserId } from '@/lib/auth'
import { invalidateUserCaches } from '@/lib/cache'

export const runtime = 'nodejs'

/**
 * POST /api/review/unenroll { cardId } —— 打回重读：从温习列表删除轨迹
 * 删除 CardState（全局卡/自建卡二选一匹配），卡退出复习排程；
 * 卡本身与数据不变，重读原文后可随时再次「加入温习」重新入册。
 * 幂等：轨迹不存在（已删除/从未入册）同样返回 ok。
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const body = (await req.json().catch(() => ({}))) as { cardId?: string }
  const cardId = (body.cardId ?? '').trim()
  if (!cardId) return NextResponse.json({ error: 'bad_request' }, { status: 400 })

  const state = await prisma.cardState.findFirst({
    where: { userId, OR: [{ cardId }, { userCardId: cardId }] },
    select: { id: true },
  })
  if (state) {
    await prisma.cardState.delete({ where: { id: state.id } })
    invalidateUserCaches(userId) // 温习队列/今日统计即时回落
  }

  return NextResponse.json({ ok: true })
}
