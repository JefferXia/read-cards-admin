import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { llmProvider } from '@/lib/llm'
import { forgeFromDiagnosis } from '@/lib/game-llm'

export const runtime = 'nodejs'
/** LLM 铸卡：Vercel Hobby 上限 60s，需显式声明 */
export const maxDuration = 60

/**
 * POST /api/game/forge —— ④ 铸卡（原 /api/game/deck 移至诊断书之后）：
 * 依命运诊断书的认知边界指引，铸 1~3 张专属心智卡（复盘结晶，标自身盲区与破局点）。
 * 非会员的一次完整推演包含铸卡，本接口不做会员门控（重开/What-If 门控在 state 接口与端上）。
 * 无 mock 兜底：mock provider → 503 llm_not_configured；LLM 失败/不合法 → 502 forge_failed（端上重试）。
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (llmProvider() === 'mock') {
    return NextResponse.json({ error: 'llm_not_configured' }, { status: 503 })
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const d = (body.diagnosis ?? {}) as Record<string, unknown>
  const boundaries = Array.isArray(d.cognitiveBoundaries)
    ? d.cognitiveBoundaries.slice(0, 3).map((b) => {
        const e = (b ?? {}) as Record<string, unknown>
        return {
          habitTag: typeof e.habitTag === 'string' ? e.habitTag.slice(0, 32) : undefined,
          description: typeof e.description === 'string' ? e.description.slice(0, 160) : undefined,
        }
      })
    : []
  const historyLog = Array.isArray(body.historyLog)
    ? body.historyLog.slice(-12).map((h) => {
        const e = (h ?? {}) as Record<string, unknown>
        return {
          age: Math.round(Number(e.age ?? 0)),
          title: String(e.title ?? '').slice(0, 40),
          decision: String(e.decision ?? '').slice(0, 60),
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
        }
      })
    : []
  if (typeof d.lesson !== 'string' && typeof d.verdict !== 'string' && !boundaries.length) {
    return NextResponse.json({ error: 'invalid_forge_input' }, { status: 400 })
  }

  try {
    const cards = await forgeFromDiagnosis({
      diagnosis: {
        epithet: typeof d.epithet === 'string' ? d.epithet.slice(0, 8) : undefined,
        lesson: typeof d.lesson === 'string' ? d.lesson.slice(0, 160) : undefined,
        verdict: typeof d.verdict === 'string' ? d.verdict.slice(0, 260) : undefined,
        inertiaNote: typeof d.inertiaNote === 'string' ? d.inertiaNote.slice(0, 200) : undefined,
        cognitiveBoundaries: boundaries,
      },
      historyLog,
      habitSummary,
      customMind: typeof body.customMind === 'string' ? body.customMind.trim().slice(0, 120) : undefined,
    })
    return NextResponse.json({ source: 'llm', cards })
  } catch (e) {
    console.error('[game:forge]', e)
    return NextResponse.json({ error: 'forge_failed' }, { status: 502 })
  }
}
