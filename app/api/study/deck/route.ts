import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { resolveBook, bookDeck, getBookWithChapters } from '@/lib/study'

export const runtime = 'nodejs'

/**
 * GET /api/study/deck?bookId=xx 或 ?cardId=xx —— 本书全部卡组（按技能分类编号），含已学标记
 * 带 bookId：看指定书（发现卡组页跳转）；带 cardId：知识卡分享海报的小程序码扫码进入
 * （scene 装不下 bookId+cardId 两个 cuid，码里只有 cardId，此处反查出所属书）；都不带：当前默认书单。
 */
export async function GET(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const sp = new URL(req.url).searchParams
  const wantedBookId = sp.get('bookId') ?? undefined
  const wantedCardId = sp.get('cardId') ?? undefined
  // cardId 反查所属书（书卡才有归属；找不到按无书处理）
  const resolvedBookId =
    wantedBookId ??
    (wantedCardId
      ? (
          await prisma.card.findUnique({ where: { id: wantedCardId }, select: { bookId: true } })
        )?.bookId ?? undefined
      : undefined)
  const book = resolvedBookId ? await getBookWithChapters(resolvedBookId) : await resolveBook(userId)
  if (!book) {
    return NextResponse.json({ book: null, modules: [], total: 0, learnedCount: 0, cards: [] })
  }

  const deck = await bookDeck(userId, book.id)
  return NextResponse.json({
    book: { id: book.id, title: book.title, author: book.author },
    modules: deck.modules,
    total: deck.cards.length,
    learnedCount: deck.learnedCount,
    cards: deck.cards,
  })
}
