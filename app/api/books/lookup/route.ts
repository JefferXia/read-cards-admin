/**
 * GET /api/books/lookup —— 通用书卡查询（无鉴权）
 *
 * 拆书流程的「查重」与「拉取已有卡组」通用入口，也供任何客户端检索书库：
 * - ?title=xxx        按书名/副题/slug 模糊搜索（空格分词 AND，最多 10 条，按 sortOrder+书名排序）
 * - ?slug=xxx         单书概况（章节数/卡数/APPROVED 数/module 分布/章节列表）
 * - &withCards=1      另附全量卡片（title 模式要求唯一命中才附；字段名与导入契约一致，可直接改后回导）
 *
 * 鉴权：无。PRIVATE 书同样可见可拉——拆书查重必须能命中此前匿名导入的私人书，
 * 否则去重闭环断裂；PRIVATE 的语义是「不上架推荐面」（发现页/选书推荐/共鸣书卡均排除），
 * 而非「不可检索」。滥用防护：IP 滑动窗口限频（LOOKUP_ANON_LIMIT，默认 120 次/小时）。
 */
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { rateLimit } from '@/lib/mind-index'

export const runtime = 'nodejs'

const LIMIT = Number(process.env.LOOKUP_ANON_LIMIT ?? 120)
const HOUR_MS = 60 * 60 * 1000

function clientIp(req: Request): string {
  return (req.headers.get('x-forwarded-for') ?? '').split(',')[0]?.trim() || 'anon'
}

/** 全量卡片（字段名与导入契约对齐：title→name、recast→reconstruct），读出即可改后再回导 */
async function loadCards(bookId: string) {
  const cards = await prisma.card.findMany({
    where: { bookId },
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      chapterId: true,
      idx: true,
      module: true,
      title: true,
      definition: true,
      quote: true,
      source: true,
      recast: true,
      trigger: true,
      boundaries: true,
      status: true,
    },
  })
  return cards.map((c) => ({
    id: c.id,
    chapterId: c.chapterId,
    idx: c.idx,
    module: c.module,
    name: c.title,
    definition: c.definition,
    quote: c.quote,
    source: c.source,
    reconstruct: c.recast,
    trigger: c.trigger,
    boundaries: c.boundaries,
    status: c.status,
  }))
}

export async function GET(req: Request) {
  if (!rateLimit(`book-lookup:${clientIp(req)}`, LIMIT, HOUR_MS)) {
    return NextResponse.json({ error: 'rate_limited', hint: `查询限 ${LIMIT} 次/小时/IP` }, { status: 429 })
  }

  const params = new URL(req.url).searchParams
  const slug = params.get('slug')
  const title = params.get('title')
  const withCards = params.get('withCards') === '1'
  if (!slug && !title) {
    return NextResponse.json({ error: 'bad_request', message: '需要 ?slug= 或 ?title=' }, { status: 400 })
  }

  // title 模糊搜索：空格分词，每个词命中 title/subtitle/slug 任一字段即算命中该书
  if (!slug && title) {
    const q = title.trim()
    if (!q) return NextResponse.json({ error: 'bad_request', message: 'title 不能为空' }, { status: 400 })
    const terms = q.split(/\s+/).filter(Boolean)
    const books = await prisma.book.findMany({
      where: {
        AND: terms.map((t) => ({
          OR: [
            { title: { contains: t, mode: 'insensitive' } },
            { subtitle: { contains: t, mode: 'insensitive' } },
            { slug: { contains: t, mode: 'insensitive' } },
          ],
        })),
      },
      orderBy: [{ sortOrder: 'asc' }, { title: 'asc' }],
      take: 10,
      select: {
        id: true,
        slug: true,
        title: true,
        subtitle: true,
        author: true,
        status: true,
        _count: { select: { chapters: true, cards: true } },
      },
    })
    const approved = await prisma.card.groupBy({
      by: ['bookId'],
      where: { status: 'APPROVED', bookId: { in: books.map((b) => b.id) } },
      _count: { _all: true },
    })
    const approvedMap = new Map(approved.map((g) => [g.bookId, g._count._all]))
    const matches = books.map((b) => ({
      id: b.id,
      slug: b.slug,
      title: b.title,
      subtitle: b.subtitle,
      author: b.author,
      status: b.status,
      chapterCount: b._count.chapters,
      cardCount: b._count.cards,
      approvedCount: approvedMap.get(b.id) ?? 0,
    }))
    // 唯一命中才附全量卡（多条命中让调用方先选定 slug）
    const cards = withCards && matches.length === 1 ? await loadCards(books[0].id) : undefined
    return NextResponse.json({ query: { title: q }, matches, ...(cards ? { cards } : {}) })
  }

  // slug 模式：单书详情
  const book = await prisma.book.findUnique({
    where: { slug: slug! },
    select: {
      id: true,
      slug: true,
      title: true,
      subtitle: true,
      author: true,
      tagline: true,
      status: true,
      sortOrder: true,
      _count: { select: { chapters: true, cards: true } },
    },
  })
  if (!book) return NextResponse.json({ error: 'book_not_found' }, { status: 404 })

  const [approvedCount, byModule, chapters] = await Promise.all([
    prisma.card.count({ where: { bookId: book.id, status: 'APPROVED' } }),
    prisma.card.groupBy({ by: ['module'], _count: { _all: true }, where: { bookId: book.id } }),
    prisma.chapter.findMany({
      where: { bookId: book.id },
      orderBy: { idx: 'asc' },
      select: { idx: true, title: true, _count: { select: { cards: true } } },
    }),
  ])

  return NextResponse.json({
    book: {
      id: book.id,
      slug: book.slug,
      title: book.title,
      subtitle: book.subtitle,
      author: book.author,
      tagline: book.tagline,
      status: book.status,
      sortOrder: book.sortOrder,
    },
    chapterCount: book._count.chapters,
    cardCount: book._count.cards,
    approvedCount,
    byModule: byModule
      .map((g) => ({ module: g.module, count: g._count._all }))
      .sort((a, b) => b.count - a.count),
    chapters: chapters.map((c) => ({ idx: c.idx, title: c.title, cards: c._count.cards })),
    ...(withCards ? { cards: await loadCards(book.id) } : {}),
  })
}
