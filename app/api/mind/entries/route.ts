import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { invalidateUserCaches } from '@/lib/cache'
import { msgSecCheck } from '@/lib/wx'
import { beijingDateKey, angleSeedFrom } from '@/lib/mind-index'

export const runtime = 'nodejs'

/**
 * GET /api/mind/entries?cursor=&limit=20&status=&q= —— 日记流游标分页
 * 附带每条日记最近一次回响摘要与已关联节点标签（列表页免二次请求）。
 */
export async function GET(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const url = new URL(req.url)
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') ?? 20) || 20))
  const cursor = (url.searchParams.get('cursor') ?? '').trim()
  const status = url.searchParams.get('status') === 'FORGED' || url.searchParams.get('status') === 'DUST'
    ? (url.searchParams.get('status') as 'DUST' | 'FORGED')
    : undefined
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 60)

  const entries = await prisma.journalEntry.findMany({
    where: {
      userId,
      ...(status ? { status } : {}),
      ...(q ? { content: { contains: q, mode: 'insensitive' } } : {}),
    },
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    orderBy: { createdAt: 'desc' },
    take: limit + 1,
    select: {
      id: true,
      entryDate: true,
      summary: true,
      content: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      reflections: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { id: true, mirror: true, createdAt: true },
      },
      nodeLinks: {
        take: 3,
        select: { node: { select: { id: true, title: true } } },
      },
    },
  })

  const hasMore = entries.length > limit
  const page = hasMore ? entries.slice(0, limit) : entries
  return NextResponse.json({
    entries: page.map((e) => ({
      id: e.id,
      entryDate: e.entryDate,
      summary: e.summary,
      content: e.content,
      status: e.status,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
      latestReflection: e.reflections[0] ?? null,
      linkedNodes: e.nodeLinks.map((l) => l.node),
    })),
    hasMore,
    nextCursor: hasMore ? page[page.length - 1].id : null,
  })
}

/**
 * POST /api/mind/entries { content, entryDate? } —— 记一念落库
 * 零 LLM 依赖，100% 不丢字：校验长度 → msgSecCheck（降级放行）→ 立即落库为 DUST。
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const body = (await req.json().catch(() => ({}))) as { content?: string; entryDate?: string }
  const content = (body.content ?? '').trim()
  if (content.length < 5) return NextResponse.json({ error: 'content_too_short' }, { status: 400 })
  if (content.length > 10000) return NextResponse.json({ error: 'content_too_long' }, { status: 413 })

  // 内容安全：向微信侧展示的文本做基础合规校验；接口异常降级放行不阻塞主流程
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { openId: true } })
  if (user?.openId) {
    const sec = await msgSecCheck(user.openId, content).catch(() => ({ pass: true }) as const)
    if (!sec.pass) return NextResponse.json({ error: 'content_rejected' }, { status: 400 })
  }

  const entryDate =
    body.entryDate && /^\d{4}-\d{2}-\d{2}$/.test(body.entryDate) ? body.entryDate : beijingDateKey()

  const entry = await prisma.journalEntry.create({
    data: {
      userId,
      entryDate,
      content,
      summary: content.slice(0, 40),
      status: 'DUST',
      angleSeed: angleSeedFrom(content + entryDate),
    },
    select: {
      id: true,
      entryDate: true,
      summary: true,
      content: true,
      status: true,
      angleSeed: true,
      createdAt: true,
    },
  })
  invalidateUserCaches(userId) // 新星尘要尽快出现在画布外围
  return NextResponse.json({ entry })
}
