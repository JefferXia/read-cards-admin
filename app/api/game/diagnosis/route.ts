import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { llmProvider } from '@/lib/llm'
import { diagnoseFate } from '@/lib/game-llm'

export const runtime = 'nodejs'
/** LLM 命运诊断书：Vercel Hobby 上限 60s，需显式声明 */
export const maxDuration = 60

/**
 * POST /api/game/diagnosis —— ④ 命运诊断书：依完整轨迹 + 惯性观测 + 业力种子生成
 * { epithet, lesson, epitaph, verdict, inertiaNote, cognitiveBoundaries }。
 * 核心不是算命打分，而是标出认知边界（惯性观测 = 端上 HabitTracker 的客观数据）。
 * 非会员的「一次完整推演」包含诊断书，本接口不做会员门控（重开/What-If 门控在 state 接口与端上）。
 * 无 mock 兜底：mock provider → 503 llm_not_configured；LLM 失败/不合法 → 502 diagnosis_failed（端上重试）。
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (llmProvider() === 'mock') {
    return NextResponse.json({ error: 'llm_not_configured' }, { status: 503 })
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const stage = String(body.stage ?? '').slice(0, 16)
  const historyLog = Array.isArray(body.historyLog)
    ? body.historyLog.slice(-80).map((h) => {
        const e = (h ?? {}) as Record<string, unknown>
        return {
          age: Math.round(Number(e.age ?? 0)),
          title: String(e.title ?? '').slice(0, 40),
          because: typeof e.because === 'string' ? e.because.slice(0, 80) : undefined,
          decision: String(e.decision ?? '').slice(0, 60),
          thought: typeof e.thought === 'string' ? e.thought.slice(0, 160) : undefined,
        }
      })
    : []
  const habitSummary = Array.isArray(body.habitSummary)
    ? body.habitSummary.slice(0, 8).map((s) => {
        const e = (s ?? {}) as Record<string, unknown>
        return {
          tag: String(e.tag ?? '').slice(0, 32),
          count: Math.max(0, Math.round(Number(e.count ?? 0))),
          avgWeight: Math.max(0, Math.min(1, Number(e.avgWeight ?? 0))),
          ages: Array.isArray(e.ages) ? e.ages.map((a) => Math.round(Number(a))).slice(0, 12) : [],
          titles: Array.isArray(e.titles) ? e.titles.map((t) => String(t).slice(0, 40)).slice(0, 6) : [],
        }
      })
    : []
  if (!stage || !historyLog.length) {
    return NextResponse.json({ error: 'invalid_diagnosis_input' }, { status: 400 })
  }

  try {
    const diagnosis = await diagnoseFate({
      stage,
      question: typeof body.question === 'string' ? body.question.slice(0, 100) : undefined,
      endReason: typeof body.endReason === 'string' ? body.endReason.slice(0, 60) : undefined,
      epithetHint: typeof body.epithetHint === 'string' ? body.epithetHint.slice(0, 8) : undefined,
      habitSummary,
      historyLog,
      pendingSeeds: Array.isArray(body.pendingSeeds) ? (body.pendingSeeds as never) : [],
    })
    return NextResponse.json({ source: 'llm', diagnosis })
  } catch (e) {
    console.error('[game:diagnosis]', e)
    return NextResponse.json({ error: 'diagnosis_failed' }, { status: 502 })
  }
}
