import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { invalidateUserCaches } from '@/lib/cache'
import { beijingDateKey } from '@/lib/mind-index'

export const runtime = 'nodejs'

/**
 * GET /api/mind/entries/[id] —— 单篇日记全文（星尘轻卡 / 续写页拉取）
 * 附最近一次回响与关联节点标签。
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { id } = await params
  const entry = await prisma.journalEntry.findFirst({
    where: { id, userId },
    select: {
      id: true,
      entryDate: true,
      summary: true,
      content: true,
      status: true,
      angleSeed: true,
      createdAt: true,
      updatedAt: true,
      reflections: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { id: true, mirror: true, followUpChips: true, createdAt: true },
      },
      nodeLinks: {
        select: { node: { select: { id: true, title: true } } },
      },
    },
  })
  if (!entry) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  return NextResponse.json({
    entry: {
      id: entry.id,
      entryDate: entry.entryDate,
      summary: entry.summary,
      content: entry.content,
      status: entry.status,
      angleSeed: entry.angleSeed,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      latestReflection: entry.reflections[0] ?? null,
      linkedNodes: entry.nodeLinks.map((l) => l.node),
    },
  })
}

/**
 * PATCH /api/mind/entries/[id] —— 续写 / 编辑
 * - { appendText }：自由书写续写；跨日追加自动插入「--- MM/DD 续写 ---」分隔符（北京时间）
 * - { content }：整段编辑正文
 * 写后重算 summary 并失效画布缓存。
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { id } = await params
  const body = (await req.json().catch(() => ({}))) as { appendText?: string; content?: string }

  const entry = await prisma.journalEntry.findFirst({
    where: { id, userId },
    select: { id: true, content: true, entryDate: true },
  })
  if (!entry) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  let content: string | null = null
  const appendText = (body.appendText ?? '').trim()
  const edited = typeof body.content === 'string' ? body.content.trim() : ''

  if (appendText) {
    if (appendText.length > 10000) return NextResponse.json({ error: 'content_too_long' }, { status: 413 })
    const today = beijingDateKey()
    // 跨天追加：插入分隔符标注续写日期（同天追加只换行衔接）
    const sep = entry.entryDate !== today ? `\n\n--- ${today.slice(5).replace('-', '/')} 续写 ---\n` : '\n'
    content = `${entry.content}${sep}${appendText}`
  } else if (edited) {
    if (edited.length < 5) return NextResponse.json({ error: 'content_too_short' }, { status: 400 })
    if (edited.length > 10000) return NextResponse.json({ error: 'content_too_long' }, { status: 413 })
    content = edited
  }
  if (!content) return NextResponse.json({ error: 'nothing_to_update' }, { status: 400 })

  const updated = await prisma.journalEntry.update({
    where: { id: entry.id },
    data: { content, summary: content.slice(0, 40) },
    select: {
      id: true,
      entryDate: true,
      summary: true,
      content: true,
      status: true,
      updatedAt: true,
    },
  })
  invalidateUserCaches(userId)
  return NextResponse.json({ entry: updated })
}

/**
 * DELETE /api/mind/entries/[id] —— 删除日记
 * 事务内同步递减受影响 MindNode.evidenceCount（下限 1），级联清理关联与回响，失效缓存。
 */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { id } = await params
  const entry = await prisma.journalEntry.findFirst({
    where: { id, userId },
    select: { id: true },
  })
  if (!entry) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  await prisma.$transaction(async (tx) => {
    const links = await tx.mindNodeEntry.findMany({
      where: { entryId: entry.id, userId },
      select: { nodeId: true },
    })
    for (const l of links) {
      await tx.mindNode.updateMany({
        where: { id: l.nodeId, userId, evidenceCount: { gt: 1 } },
        data: { evidenceCount: { decrement: 1 } },
      })
    }
    await tx.journalEntry.delete({ where: { id: entry.id } }) // 级联删 nodeLinks + reflections
  })
  invalidateUserCaches(userId)
  return NextResponse.json({ ok: true })
}
