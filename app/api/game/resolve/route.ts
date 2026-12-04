import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { llmProvider } from '@/lib/llm'
import { generateChain } from '@/lib/game-llm'
import { prisma } from '@/lib/db'
import type { Prisma } from '@prisma/client'
import type { GameRun } from '@/lib/game-run'

export const runtime = 'nodejs'
/** LLM 生成思维链：Vercel Hobby 上限 60s，需显式声明 */
export const maxDuration = 60

/**
 * POST /api/game/resolve —— 现场生成思维链（逐卡独白/动机审计/内耗/进化/业力结算叙事）
 * 数值与机制事实（选项 deltas 修正、业力爆发、升华掷定、种子播种）由端上引擎结算；
 * 本接口只负责叙事：端上把卡组立场分/互斥对/发心/进化指令/到期种子传给 LLM。
 * 无 mock 兜底：mock provider → 503；LLM 失败 → 502 resolve_failed（端上重试）。
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'invalid_resolve_input' }, { status: 400 })
  if (typeof body.runId === 'string' && typeof body.turnId === 'string') {
    const locate = async () => {
      const row = await prisma.gameLife.findUnique({ where: { userId } })
      const state = row?.state as GameRun | undefined
      const entry = state?.runId === body.runId ? state?.historyLog.find((h) => h.turningPointId === body.turnId) : undefined
      return row && state && entry?.settlement ? { row, state, entry } : null
    }
    try {
      let saved = await locate()
      if (!saved?.entry.narration) return NextResponse.json({ error: 'turn_not_settled' }, { status: 404 })
      if (saved.entry.narrated) return NextResponse.json({ chainOfThought: saved.entry.thoughtProcess })
      if (llmProvider() === 'mock') return NextResponse.json({ error: 'llm_not_configured' }, { status: 503 })
      const { chainOfThought } = await generateChain(saved.entry.narration)
      // Merge only the narration into the latest state; never overwrite a newer choice or report.
      for (let i = 0; i < 3 && saved; i += 1) {
        const { state, row, entry } = saved
        if (entry.narrated) return NextResponse.json({ chainOfThought: entry.thoughtProcess })
        const historyLog = state.historyLog.map((h) => h === entry
          ? { ...h, narrated: true, thoughtProcess: chainOfThought, settlement: { ...h.settlement!, chainOfThought } }
          : h)
        // 补叙事只是展示层追加，不递增 version：客户端快照（含版本号）保持有效，
        // 否则每次落子后的 enrich 都会让下一次写入吃一次 version_conflict（端上虽有刷新自愈，
        // 但每回合都会产生一次必现的 409）。where version 乐观锁保留——与并发 choose 的互斥不受影响，
        // 冲突时下方 locate() 重试会基于最新档重新合并。
        const updated = await prisma.gameLife.updateMany({ where: { userId, version: row.version },
          data: { state: JSON.parse(JSON.stringify({ ...state, historyLog })) as Prisma.InputJsonValue } })
        if (updated.count) return NextResponse.json({ chainOfThought })
        saved = await locate()
      }
      return NextResponse.json({ error: 'version_conflict' }, { status: 409 })
    } catch (e) {
      console.error('[game:resolve]', e)
      return NextResponse.json({ error: 'resolve_failed' }, { status: 502 })
    }
  }
  if (llmProvider() === 'mock') {
    return NextResponse.json({ error: 'llm_not_configured' }, { status: 503 })
  }
  const age = Math.round(Number(body.age ?? 0))
  const title = String(body.title ?? '').slice(0, 20)
  const description = String(body.description ?? '').slice(0, 300)
  const chosen = body.chosen as { text?: unknown; mood?: unknown } | undefined
  // 新局不带心智卡，空手牌也是合法的结算输入。
  const cards = body.cards
  if (!age || !title || !chosen || typeof chosen.text !== 'string' || !Array.isArray(cards)) {
    return NextResponse.json({ error: 'invalid_resolve_input' }, { status: 400 })
  }

  try {
    const result = await generateChain({
      age,
      title,
      description,
      chosen: { text: String(chosen.text).slice(0, 60), mood: String(chosen.mood ?? 'safe') as never },
      cards: cards as never,
      conflictPair: (body.conflictPair ?? undefined) as never,
      intention: body.intention === 'abundance' ? 'abundance' : 'scarcity',
      evolution: (body.evolution ?? undefined) as never,
      dimensions: (body.dimensions ?? undefined) as never,
      habitTag: typeof body.habitTag === 'string' ? body.habitTag.slice(0, 32) : undefined,
      question: typeof body.question === 'string' ? body.question.slice(0, 100) : undefined,
      priorSameHabit:
        body.priorSameHabit && typeof body.priorSameHabit === 'object'
          ? {
              age: Math.round(Number((body.priorSameHabit as Record<string, unknown>).age ?? 0)),
              title: String((body.priorSameHabit as Record<string, unknown>).title ?? '').slice(0, 40),
              decision: String((body.priorSameHabit as Record<string, unknown>).decision ?? '').slice(0, 60),
            }
          : undefined,
      brokeInertia: body.brokeInertia === true,
      overusingHabit: body.overusingHabit === true,
      karmaBlooms: Array.isArray(body.karmaBlooms) ? (body.karmaBlooms as never) : [],
    })
    return NextResponse.json({ source: 'llm', ...result })
  } catch (e) {
    console.error('[game:resolve]', e)
    return NextResponse.json({ error: 'resolve_failed' }, { status: 502 })
  }
}
