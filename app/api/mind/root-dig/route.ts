import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { rateLimit } from '@/lib/mind-index'
import { runRootDig } from '@/lib/mind-llm'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/mind/root-dig { nodeId } —— 根系触达期节点深挖（⑦信念·固有观念 ⑧想法与愿望）
 * - 门槛：主星 evidenceCount ≥ 3 且为自生节点（前端在节点详情展示「挖根系」入口前同样预判）
 * - LLM 产出 2 条贴身短问（引导用户去书写页接着写）+ 一份 BELIEF/WISH 铸卡草稿提案（可为 null）
 * - 入树走既有 forge/commit：nodeKind + edge（BELIEF→CAUSE→模式主星 / WISH→SIMILAR→模式主星），用户确认后落库
 * - 本次免费（不计回响额度），限流 6 次/分钟
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  if (!rateLimit(`mind:root-dig:${userId}`, 6)) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 })
  }

  const body = (await req.json().catch(() => ({}))) as { nodeId?: string }
  const nodeId = (body.nodeId ?? '').trim()
  if (!nodeId) return NextResponse.json({ error: 'node_required' }, { status: 400 })

  const node = await prisma.mindNode.findFirst({
    where: { id: nodeId, userId },
    select: { id: true, title: true, essence: true, feelingCue: true, evidenceCount: true, sourceType: true },
  })
  if (!node) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  if (node.evidenceCount < 3 || node.sourceType !== 'SELF') {
    return NextResponse.json({ error: 'not_eligible' }, { status: 409 })
  }

  // 支撑日记切片（念行果摘要有张力，优先）
  const links = await prisma.mindNodeEntry.findMany({
    where: { nodeId: node.id, userId },
    orderBy: { createdAt: 'desc' },
    take: 6,
    select: { excerpt: true, intention: true, entry: { select: { summary: true } } },
  })
  const excerpts = links.map((l) => l.excerpt || l.intention || l.entry.summary).filter(Boolean)

  const out = await runRootDig({
    node: { title: node.title, essence: node.essence, feelingCue: node.feelingCue, evidenceCount: node.evidenceCount },
    entryExcerpts: excerpts,
  })
  if (!out) return NextResponse.json({ error: 'root_dig_failed' }, { status: 502 })

  return NextResponse.json({ questions: out.questions, proposal: out.proposal })
}
