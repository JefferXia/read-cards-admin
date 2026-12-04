import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { currentUserId } from '@/lib/auth'
import { isMember, resolveBook, todayPlan } from '@/lib/study'

export const runtime = 'nodejs'

/**
 * GET /api/me —— 首页/我的页数据聚合：今日书 + 今日目标 + 到期数 + 会员状态
 * 消费方：我的页（membership.active / membership.expiresAt 判断是否再购）等。
 * 昵称、进入/成功记忆走 /api/mine/profile；到期通知（首页）走 /api/review/due-count；
 * 今日学/学/余量走 /api/study/next —— 本接口不再返回冗余字段。
 * 注意：claimedToday（dailyClaim.count）已移除——领取页（pages/claim）当前不在任何
 * 跳转路径上，无消费方；若日后恢复领取流程入口，需把该字段（及 /api/study/claim 的
 * 领取态回显）一并接回。
 */
export async function GET() {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const now = new Date()
  const [book, dueCount, user] = await Promise.all([
    resolveBook(userId),
    // 到期数含首次到期（NEW）与复习过再次到期（DONE）；MASTERED 不计
    prisma.cardState.count({
      where: { userId, phase: { in: ['NEW', 'DONE'] }, dueAt: { lte: now } },
    }),
    // 会员状态（「会员月卡」到期时间；空 = 从未开通）
    prisma.user.findUnique({ where: { id: userId }, select: { membershipExpiresAt: true } }),
  ])

  // study.cap = 今日目标（固定额度 ×2 if 会员，书尾取余量）；progress.totalCards = 本书 APPROVED 卡总数
  let cap = 0
  let totalCards = 0
  if (book) {
    const [plan, tc] = await Promise.all([
      todayPlan(userId, book.id, isMember(user?.membershipExpiresAt, now)),
      // 本书总卡数（无章节卡的非公版书没有章可汇总，直接按书数）
      prisma.card.count({ where: { bookId: book.id, status: 'APPROVED' } }),
    ])
    cap = plan.target
    totalCards = tc
  }

  return NextResponse.json({
    dueCount,
    study: { cap },
    progress: { totalCards },
    membership: {
      active: isMember(user?.membershipExpiresAt, now),
      expiresAt: user?.membershipExpiresAt ?? null,
    },
    book: book
      ? {
          id: book.id,
          title: book.title,
          subtitle: book.subtitle,
          author: book.author,
          tagline: book.tagline,
        }
      : null,
  })
}
