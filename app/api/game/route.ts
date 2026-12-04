import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { currentUserId } from '@/lib/auth'
import { isMember } from '@/lib/study'

export const runtime = 'nodejs'

/**
 * GET /api/game —— 命运卡牌：读取当前用户的完整游戏快照
 * 返回 { state, version, membership }：
 * - state        LifeState JSON（人生存档；null = 尚未开局）
 * - version      写版本号（服务端自增，预留多端乐观锁）
 * - membership   会员状态（客户端预判用；权威判定在 PUT state 的门控）
 * 消费方：小程序「命运卡牌」大厅 / 开局仪式 / 放映机 / 诊断书。
 */
export async function GET() {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const [life, user] = await Promise.all([
    prisma.gameLife.findUnique({ where: { userId } }),
    prisma.user.findUnique({ where: { id: userId }, select: { membershipExpiresAt: true } }),
  ])

  return NextResponse.json({
    state: life?.state ?? null,
    version: life?.version ?? 0,
    membership: {
      active: isMember(user?.membershipExpiresAt, new Date()),
      expiresAt: user?.membershipExpiresAt ?? null,
    },
  })
}
