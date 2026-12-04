import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { currentUserId } from '@/lib/auth'
import { isMember } from '@/lib/study'
import { llmProvider } from '@/lib/llm'
import { generateScript } from '@/lib/game-llm'

export const runtime = 'nodejs'
/** LLM 剧本诠释：Vercel Hobby 上限 60s，需显式声明 */
export const maxDuration = 60

/**
 * POST /api/game/script —— ② 剧本诠释：依 占问 + 投射锚点 + 人生阶段 直接生成首回合具象考题
 * （骨架库已退役：题材由 LLM 从占问与底色现场推演，首回合与后续回合共用同一套
 * mood 互异/habitTag 合法/deltas 有界的校验与修复管线）。
 * 返回与 /api/game/turn 同构的 turn 结构，端上把首回合转折点直接写入 pending。
 * 无 mock 兜底：mock provider → 503 llm_not_configured；LLM 失败/不合法 → 502 script_failed（端上重试）。
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (llmProvider() === 'mock') {
    return NextResponse.json({ error: 'llm_not_configured' }, { status: 503 })
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const age = Math.round(Number(body.age ?? 0))
  const stage = String(body.stage ?? '').slice(0, 16)
  const gender = body.gender === 'male' || body.gender === 'female' ? body.gender : undefined
  if (!age || age < 1 || age > 120 || !stage) {
    return NextResponse.json({ error: 'invalid_script_input' }, { status: 400 })
  }

  // 成本门控：调 script = 开新局的前置动作；非会员已有存档（state 非空）不允许再诠释（防刷 LLM）
  const existing = await prisma.gameLife.findUnique({ where: { userId } })
  if (existing?.state) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { membershipExpiresAt: true } })
    if (!isMember(u?.membershipExpiresAt, new Date())) {
      return NextResponse.json({ error: 'member_required' }, { status: 403 })
    }
  }

  try {
    const turn = await generateScript({
      age,
      stage,
      gender,
      question: typeof body.question === 'string' ? body.question.slice(0, 100) : undefined,
      projectionSeed: (body.projectionSeed ?? undefined) as never,
      pendingSeeds: Array.isArray(body.pendingSeeds) ? (body.pendingSeeds as never) : [],
    })
    return NextResponse.json({ source: 'llm', turn })
  } catch (e) {
    console.error('[game:script]', e)
    return NextResponse.json({ error: 'script_failed' }, { status: 502 })
  }
}
