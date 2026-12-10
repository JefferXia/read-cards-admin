import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { deductCredits, refundCredits } from '@/lib/credits'
import { rateLimit, mindQuota, REFLECT_COST } from '@/lib/mind-index'
import { runReflect } from '@/lib/mind-llm'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/mind/reflect { entryId, promptChip? } —— 发送后即时回响 / 追问芯片深挖
 * 额度：按北京时间自然日统计 FREE 次数 —— 非会员每日 2 次免费、会员 30 次防刷；
 * 超额走 deductCredits 原子扣减 5 积分，LLM 失败 refundCredits 全额退款。
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  if (!rateLimit(`mind:reflect:${userId}`, 12)) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 })
  }

  const body = (await req.json().catch(() => ({}))) as { entryId?: string; promptChip?: string }
  const entryId = (body.entryId ?? '').trim()
  if (!entryId) return NextResponse.json({ error: 'entry_required' }, { status: 400 })
  const promptChip = (body.promptChip ?? '').trim().slice(0, 40) || undefined

  const entry = await prisma.journalEntry.findFirst({
    where: { id: entryId, userId },
    select: { id: true, content: true, entryDate: true },
  })
  if (!entry) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  // 额度判定：今日 FREE 次数 vs 会员/非会员上限；超额转积分扣减
  const quotaBefore = await mindQuota(userId)
  let costKind: 'FREE' | 'CREDIT' = 'FREE'
  if (quotaBefore.freeReflectRemaining <= 0) {
    const ok = await deductCredits(userId, REFLECT_COST)
    if (!ok) return NextResponse.json({ error: 'insufficient_credits' }, { status: 402 })
    costKind = 'CREDIT'
  }

  try {
    const out = await runReflect({
      userId,
      content: entry.content,
      entryDate: entry.entryDate,
      promptChip,
    })

    const reflection = await prisma.journalReflection.create({
      data: {
        userId,
        entryId: entry.id,
        promptChip: promptChip ?? null,
        mirror: out.mirror,
        chain: JSON.parse(JSON.stringify(out.chain)) as object,
        followUpChips: out.followUpChips,
        bookCardEchoes: JSON.parse(JSON.stringify(out.bookCardEchoes)),
        candidateDraft: out.candidateDraft
          ? (JSON.parse(JSON.stringify(out.candidateDraft)) as object)
          : Prisma.JsonNull,
        costKind,
      },
    })

    const quota = await mindQuota(userId)
    return NextResponse.json({
      reflection: {
        id: reflection.id,
        mirror: reflection.mirror,
        chain: reflection.chain,
        followUpChips: reflection.followUpChips,
        bookCardEchoes: reflection.bookCardEchoes,
        candidateDraft: reflection.candidateDraft,
        costKind: reflection.costKind,
        createdAt: reflection.createdAt,
      },
      quota,
    })
  } catch (e) {
    if (costKind === 'CREDIT') await refundCredits(userId, REFLECT_COST)
    console.error('[mind:reflect]', e)
    return NextResponse.json({ error: 'reflect_failed' }, { status: 502 })
  }
}
