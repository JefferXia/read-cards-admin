import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { currentUserId } from '@/lib/auth'
import { isMember } from '@/lib/study'
import { divineRitual } from '@/lib/game-llm'
import { llmProvider } from '@/lib/llm'

export const runtime = 'nodejs'
/** LLM 解读三张已抽好的牌：Vercel Hobby 上限 60s，需显式声明 */
export const maxDuration = 60

/**
 * POST /api/game/divine { stage, question?, spread } —— ① 占卜投射（抽读分离）
 * 牌由端上真随机抽出（78 张全塔罗牌堆、正逆位 50/50，随请求传入）；
 * 本接口只负责 LLM 解读：逐牌解读（展示给用户）+ 结构化锚点（整局推演的路由器与基调）。
 * 牌名白名单（TAROT_DECK 78 张）与三张互不相同由生成器校验。
 * 无 mock 兜底：mock provider → 503 llm_not_configured；LLM 失败/输出不合法 → 502 divine_failed（端上重试）。
 * 成本门控：非会员已有存档（state 非空）不允许再占（防刷 LLM）。
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const body = (await req.json().catch(() => ({}))) as { question?: unknown; spread?: unknown }
  // 问题 ≤40 字（与端上输入框 maxlength 一致；占卜围绕问题展开，过长会稀释投射）
  const question = typeof body.question === 'string' ? body.question.trim().slice(0, 40) || undefined : undefined
  const spread = Array.isArray(body.spread)
    ? body.spread.slice(0, 3).map((c) => {
        const e = (c ?? {}) as Record<string, unknown>
        return { name: String(e?.name ?? ''), reversed: e?.reversed === true }
      })
    : []
  if (spread.length !== 3) {
    return NextResponse.json({ error: 'invalid_divine_input' }, { status: 400 })
  }

  const existing = await prisma.gameLife.findUnique({ where: { userId } })
  if (existing?.state) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { membershipExpiresAt: true } })
    if (!isMember(u?.membershipExpiresAt, new Date())) {
      return NextResponse.json({ error: 'member_required' }, { status: 403 })
    }
  }

  if (llmProvider() === 'mock') {
    return NextResponse.json({ error: 'llm_not_configured' }, { status: 503 })
  }
  try {
    const result = await divineRitual({ question, spread })
    return NextResponse.json({ source: 'llm', ...result, projectionSeed: result.seed })
  } catch (e) {
    console.error('[game:divine]', e)
    return NextResponse.json({ error: 'divine_failed' }, { status: 502 })
  }
}
