/**
 * POST /api/admin/books/import —— 拆书结果入库（供外部技能/脚本直调，无需本地脚本连库）
 *
 * 鉴权（二选一）：
 * - 管理台 session（NextAuth，同其它 /api/admin/*）
 * - 请求头 x-import-token === 环境变量 BOOK_IMPORT_TOKEN（服务端未配置则该通道不可用）
 *
 * 请求体：书数据源 JSON（同 scripts/import-book.ts 的数据格式）+ 顶层选项：
 * {
 *   "slug": "liaofan-sixun",          // 非 dry-run 必填；书按 slug 幂等 upsert
 *   "dryRun": false,                  // true 或 ?dryRun=1 → 只返回导入计划不写库
 *   "tagline": "一句话推荐语",         // 可选；传空串清除
 *   "chapters": ["立命之学", ...],    // 有序章节名表（纯篇名书）；也接受逗号分隔字符串
 *   "noChapters": false,              // 强制全部直属卡（非公版书）
 *   "active": false,                  // 设为 ACTIVE（全局唯一在学书，归档其它书）
 *   "draft": false,                   // 设为 DRAFT；均不传则新书 ARCHIVED、旧书保留原状态
 *   "status": "PRIVATE",              // 直接指定状态（非公版书用 PRIVATE；优先级低于 active/draft）
 *   "reset": false,                   // 危险：先清空该书全部卡（含 CardState）再导入
 *   "book": { "title", "subtitle", "author" },
 *   "totalCards": 20,
 *   "modules": [...], "moduleMap": {...},   // 展示元数据，入库时忽略
 *   "cards": [{ module, name, definition, quote, source, reconstruct, trigger, boundaries[], level? }]
 * }
 *
 * 返回：
 * - 成功 { ok, book: {id, slug, title, author, status}, chapterCount, cardCount, plan }
 * - dry-run { ok, dryRun: true, plan }
 * - 数据校验失败 400 { error: 'validation_failed', message, issues[] }
 *
 * GET /api/admin/books/import —— 书查询与导入结果核对（外部技能用 token 即可查）：
 * - ?slug=xxx            单书概况 + 章节卡数 + module 分布
 * - ?slug=xxx&withCards=1  另附全量卡片（字段名与导入契约一致，可直接改后回导）
 * - ?title=xxx           按书名/副题/slug 模糊搜索（空格分词 AND，最多 10 条）；
 *   唯一命中且 withCards=1 时直接附全量卡片——拆书前查重「库里已有就直接读取」用这条
 */
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { isAdmin } from '@/lib/admin'
import { invalidateBookCaches } from '@/lib/cache'
import { executeImport, ImportError, planImport, planSummary, type ImportRawFile } from '@/lib/book-import'

export const runtime = 'nodejs'

type ApiBody = ImportRawFile & {
  slug?: string
  dryRun?: boolean
  tagline?: string
  chapters?: string[] | string
  noChapters?: boolean
  active?: boolean
  draft?: boolean
  /** 直接指定书状态：非公版书用 PRIVATE（不进发现页/选书推荐，可导入个人卡包） */
  status?: 'ARCHIVED' | 'DRAFT' | 'ACTIVE' | 'PRIVATE'
  reset?: boolean
}

/** 管理台 session 或 BOOK_IMPORT_TOKEN 二选一 */
async function guard(req: Request) {
  if (await isAdmin()) return null
  const expected = process.env.BOOK_IMPORT_TOKEN
  if (expected && req.headers.get('x-import-token') === expected) return null
  return NextResponse.json(
    { error: 'unauthorized', hint: '需管理员登录，或请求头 x-import-token 匹配服务端 BOOK_IMPORT_TOKEN' },
    { status: 401 },
  )
}

function normalizeChapterNames(chapters: string[] | string | undefined): string[] | null {
  const list = Array.isArray(chapters)
    ? chapters
    : typeof chapters === 'string' && chapters
      ? chapters.split(',')
      : []
  const cleaned = list.map((s) => s.trim()).filter(Boolean)
  return cleaned.length > 0 ? cleaned : null
}

export async function POST(req: Request) {
  const denied = await guard(req)
  if (denied) return denied

  const body = (await req.json().catch(() => null)) as ApiBody | null
  if (!body || !Array.isArray(body.cards)) {
    return NextResponse.json(
      { error: 'bad_request', message: 'body 需为 JSON：书数据（cards 必填）+ 顶层选项（slug/dryRun/chapters 等）' },
      { status: 400 },
    )
  }

  const dryRun = body.dryRun === true || new URL(req.url).searchParams.get('dryRun') === '1'
  if (!dryRun && !body.slug) {
    return NextResponse.json({ error: 'bad_request', message: '非 dry-run 需要 body.slug（书的唯一标识）' }, { status: 400 })
  }

  try {
    const plan = planImport(body, { chapterNames: normalizeChapterNames(body.chapters), noChapters: body.noChapters === true })

    if (dryRun) {
      return NextResponse.json({ ok: true, dryRun: true, plan: planSummary(plan) })
    }

    const result = await executeImport(plan, {
      slug: body.slug,
      tagline: typeof body.tagline === 'string' ? body.tagline : undefined,
      active: body.active === true,
      draft: body.draft === true,
      status: body.status,
      reset: body.reset === true,
    })
    // 与其它 admin 写点一致：整体失效书/卡相关缓存（本进程立即生效）
    invalidateBookCaches()

    return NextResponse.json({ ok: true, ...result, plan: planSummary(plan) })
  } catch (e) {
    if (e instanceof ImportError) {
      return NextResponse.json({ error: 'validation_failed', message: e.message, issues: e.issues }, { status: 400 })
    }
    console.error('book import failed:', e)
    return NextResponse.json({ error: 'import_failed' }, { status: 500 })
  }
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

/** 书查询与导入结果核对：?slug= 详情 / ?slug=&withCards=1 全量卡 / ?title= 模糊搜索查重 */
export async function GET(req: Request) {
  const denied = await guard(req)
  if (denied) return denied

  const params = new URL(req.url).searchParams
  const slug = params.get('slug')
  const title = params.get('title')
  const withCards = params.get('withCards') === '1'
  if (!slug && !title) {
    return NextResponse.json({ error: 'bad_request', message: '需要 ?slug= 或 ?title=' }, { status: 400 })
  }

  // title 模糊搜索（查重）：空格分词，每个词命中 title/subtitle/slug 任一字段即算命中该书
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

  // slug 模式：单书详情核对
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
