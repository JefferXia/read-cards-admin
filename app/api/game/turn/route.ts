import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { llmProvider } from '@/lib/llm'
import { generateTurn } from '@/lib/game-llm'

export const runtime = 'nodejs'
/** LLM 生成转折点：Vercel Hobby 上限 60s，需显式声明 */
export const maxDuration = 60

/**
 * POST /api/game/turn —— 现场生成命运转折点（无静态转折点库）
 * 入参带完整上下文：年龄/阶段/投射底色/卡组全量定义/手牌/因果伏笔/业力种子/近期轨迹。
 * requirePitfall 由端上按弱点卡权重掷定（暗面转折）；
 * requireInertiaTrial = 端上 HabitTracker 命中的惯性标签（惯性大考：优先生成重复考题，优先级在业力清算之后）；
 * archetypeHint = 端上第②段选出的剧本骨架摘要（题材贴合冲突主题）；
 * habitHistory = 惯性观测累积记录（供 LLM 判断惯性走向）。
 * 无 mock 兜底：mock provider → 503 llm_not_configured；LLM 失败/不合法 → 502 turn_failed（端上重试）。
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
  if (!age || age < 1 || age > 120 || !stage) {
    return NextResponse.json({ error: 'invalid_turn_input' }, { status: 400 })
  }
  const deck = Array.isArray(body.deck) ? body.deck : []
  const hand = Array.isArray(body.hand) ? body.hand.map(String).slice(0, 10) : []
  const causalTags = Array.isArray(body.causalTags) ? body.causalTags.map(String).slice(-10) : []
  const seeds = Array.isArray(body.seeds) ? body.seeds : []
  const visitedTitles = Array.isArray(body.visitedTitles) ? body.visitedTitles.map(String).slice(-20) : []
  const historyTail = Array.isArray(body.historyTail) ? body.historyTail.slice(-4) : []
  const habitHistory = Array.isArray(body.habitHistory)
    ? body.habitHistory.slice(-40).map((h) => {
        const e = (h ?? {}) as Record<string, unknown>
        return {
          age: Math.round(Number(e.age ?? 0)),
          turningPointId: String(e.turningPointId ?? '').slice(0, 80),
          tag: String(e.tag ?? '').slice(0, 32),
          weight: Math.max(0, Math.min(1, Number(e.weight ?? 0))),
          source: String(e.source ?? '').slice(0, 16),
        }
      })
    : []
  const requireInertiaTrial = typeof body.requireInertiaTrial === 'string' ? body.requireInertiaTrial.slice(0, 32) : undefined
  const crisisStatRaw = typeof body.crisisStat === 'string' ? body.crisisStat : undefined
  const crisisStat = crisisStatRaw && ['wealth', 'health', 'wisdom', 'happiness'].includes(crisisStatRaw)
    ? (crisisStatRaw as 'wealth' | 'health' | 'wisdom' | 'happiness')
    : undefined
  const turnNo = Number.isFinite(Number(body.turnNo)) && Number(body.turnNo) > 0 ? Math.min(20, Math.round(Number(body.turnNo))) : undefined
  const totalTurns = Number.isFinite(Number(body.totalTurns)) && Number(body.totalTurns) > 0 ? Math.min(20, Math.round(Number(body.totalTurns))) : undefined
  const statsRaw = (body.stats ?? undefined) as Record<string, unknown> | undefined
  const stats = statsRaw && ['wealth', 'health', 'wisdom', 'happiness'].every((k) => Number.isFinite(statsRaw[k]))
    ? {
        wealth: Math.round(Number(statsRaw.wealth)),
        health: Math.round(Number(statsRaw.health)),
        wisdom: Math.round(Number(statsRaw.wisdom)),
        happiness: Math.round(Number(statsRaw.happiness)),
      }
    : undefined
  const finalTurn = body.finalTurn === true

  try {
    const turn = await generateTurn({
      age,
      stage,
      dimensions: (body.dimensions ?? undefined) as never,
      question: typeof body.question === 'string' ? body.question.slice(0, 100) : undefined,
      deck: deck as never,
      hand,
      causalTags,
      seeds: seeds as never,
      visitedTitles,
      requirePitfall: body.requirePitfall === true,
      habitHistory,
      requireInertiaTrial,
      crisisStat,
      turnNo,
      totalTurns,
      historyTail: historyTail as never,
      stats,
      finalTurn,
    })
    return NextResponse.json({ source: 'llm', turn })
  } catch (e) {
    console.error('[game:turn]', e)
    return NextResponse.json({ error: 'turn_failed' }, { status: 502 })
  }
}
