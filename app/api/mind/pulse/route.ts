import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { runPulse } from '@/lib/mind-llm'
import { rateLimit } from '@/lib/mind-index'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/mind/pulse —— 输入期画布实时脉冲（极速轻量通道）
 * - 请求 { draft, excludeEntryId? }；响应 { hit }，无命中/超时/失败一律 { hit: null }（前端静默）
 * - 防刷：单用户单分钟 20 次滑动窗口（前端另有 1.8s 防抖 + 单篇 ≤3 次硬约束）
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  if (!rateLimit(`mind:pulse:${userId}`, 20)) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 })
  }

  const body = (await req.json().catch(() => ({}))) as { draft?: string; excludeEntryId?: string }
  const draft = (body.draft ?? '').slice(0, 400)
  if (draft.trim().length < 6) return NextResponse.json({ hit: null })

  const result = await runPulse(userId, draft, body.excludeEntryId || undefined)
  return NextResponse.json(result)
}
