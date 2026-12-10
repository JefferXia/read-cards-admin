import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { rateLimit } from '@/lib/mind-index'
import { runForgeScan } from '@/lib/mind-llm'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/mind/forge/preview —— 统一【铸卡】归位扫描
 * 来源 A（日记铸卡）：{ sourceType: "SELF", draft: { title, essence, feelingCue, cluster } }
 * 来源 B（书卡铸卡）：{ sourceType: "BOOK_CARD", cardId? / userCardId?, touchNote? }
 * - 书卡已铸入 → 直接返回 { alreadyForgedNodeId }（幂等短路）
 * - 用户树为空 → 跳过 LLM 归位扫描，直接返回空建议（极速冷启动）
 * - 限频：单用户单分钟 10 次
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  if (!rateLimit(`mind:forge-preview:${userId}`, 10)) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 })
  }

  const body = (await req.json().catch(() => ({}))) as {
    sourceType?: string
    entryId?: string
    reflectionId?: string
    draft?: { title?: string; essence?: string; feelingCue?: string; cluster?: string }
    cardId?: string
    userCardId?: string
    touchNote?: string
  }

  const isBookCard = body.sourceType === 'BOOK_CARD'
  const cardId = (body.cardId ?? '').trim() || null
  const userCardId = (body.userCardId ?? '').trim() || null

  // 书卡铸卡：先查是否已铸入（再次点击直接定位已有节点）
  let alreadyForgedNodeId: string | null = null
  if (isBookCard && (cardId || userCardId)) {
    const existing = await prisma.mindNode.findFirst({
      where: { userId, ...(cardId ? { cardId } : { userCardId: userCardId! }) },
      select: { id: true },
    })
    if (existing) alreadyForgedNodeId = existing.id
  }

  // 组装扫描草稿
  let draft: { title: string; essence: string; feelingCue: string; cluster: string }
  if (isBookCard) {
    if (!cardId && !userCardId) return NextResponse.json({ error: 'card_required' }, { status: 400 })
    const touchNote = (body.touchNote ?? '').trim().slice(0, 120)
    if (cardId) {
      const card = await prisma.card.findUnique({
        where: { id: cardId },
        select: { title: true, definition: true, module: true },
      })
      if (!card) return NextResponse.json({ error: 'not_found' }, { status: 404 })
      draft = {
        title: card.title.slice(0, 16),
        essence: touchNote || card.definition,
        feelingCue: '',
        cluster: card.module.slice(0, 8),
      }
    } else {
      const uc = await prisma.userCard.findUnique({
        where: { id: userCardId! },
        select: { userId: true, title: true, recast: true, module: true },
      })
      if (!uc || uc.userId !== userId) return NextResponse.json({ error: 'not_found' }, { status: 404 })
      draft = {
        title: uc.title.slice(0, 16),
        essence: touchNote || uc.recast,
        feelingCue: '',
        cluster: uc.module.slice(0, 8),
      }
    }
  } else {
    const title = (body.draft?.title ?? '').trim().slice(0, 16)
    const essence = (body.draft?.essence ?? '').trim().slice(0, 120)
    if (!title || !essence) {
      // 手写铸卡（无预填草稿）：跳过归位扫描，弹窗内由用户自由填写
      return NextResponse.json({ alreadyForgedNodeId: null, merge: null, edges: [] })
    }
    draft = {
      title,
      essence,
      feelingCue: (body.draft?.feelingCue ?? '').trim().slice(0, 40),
      cluster: (body.draft?.cluster ?? '').trim().slice(0, 8),
    }
  }

  // 冷启动：树上没有主星时跳过 LLM（0ms 返回空建议）
  const nodeCount = await prisma.mindNode.count({ where: { userId } })
  if (nodeCount === 0) {
    return NextResponse.json({ alreadyForgedNodeId, merge: null, edges: [], draft })
  }

  const scan = await runForgeScan({ userId, draft, isBookCard })
  return NextResponse.json({ alreadyForgedNodeId, ...scan, draft })
}
