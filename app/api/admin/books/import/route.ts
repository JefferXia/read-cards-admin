/**
 * POST /api/admin/books/import —— 拆书结果入库（零配置开放通道 + 运营升级通道）
 *
 * 鉴权分级：
 * - 匿名（无凭证）：零配置可用。只增不改——强制 status=PRIVATE（不进发现页/选书推荐/共鸣书卡，
 *   用户可在小程序加入个人卡包）；slug 已存在返回 409（不覆盖既有内容）；reset/active/draft/
 *   status 等升级参数返回 403。按 IP 滑动窗口限频（IMPORT_ANON_LIMIT，默认 10 次/小时）。
 * - 持 x-import-token === BOOK_IMPORT_TOKEN，或管理员 session：完全权限——可更新已有书
 *   （slug upsert）、reset 重导、active/draft/status 自选（运营通道）。
 *
 * 请求体：书数据源 JSON（同 scripts/import-book.ts 的数据格式）+ 顶层选项：
 * {
 *   "slug": "atomic-habits",          // 非 dry-run 必填；书按 slug 幂等 upsert
 *   "dryRun": false,                  // true 或 ?dryRun=1 → 只返回导入计划不写库
 *   "tagline": "一句话推荐语",         // 可选；传空串清除
 *   "chapters": ["立命之学", ...],    // 有序章节名表（纯篇名书）；也接受逗号分隔字符串
 *   "noChapters": false,              // 强制全部直属卡（非公版书）
 *   "status": "PRIVATE",              // 状态（升级项：匿名恒为 PRIVATE）
 *   "active": false, "draft": false,  // 升级项：ACTIVE 全局唯一在学书（归档其它书）
 *   "reset": false,                   // 危险：先清空该书全部卡（含 CardState）再导入
 *   "book": { "title", "subtitle", "author" },
 *   "totalCards": 40,
 *   "modules": [...], "moduleMap": {...},   // 展示元数据，入库时忽略
 *   "cards": [{ module, name, definition, quote, source, reconstruct, trigger, boundaries[], level? }]
 * }
 *
 * 返回：
 * - 成功 { ok, book: {id, slug, title, author, status}, chapterCount, cardCount, plan }
 * - dry-run { ok, dryRun: true, plan }
 * - 校验失败 400 { error: 'validation_failed', message, issues[] }
 * - 匿名重复 slug 409 { error: 'book_exists', bookId, title, status }
 * - 匿名升级项 403 { error: 'token_required' }；超限 429 { error: 'rate_limited' }
 *
 * 读侧（查重/拉取已有卡组/导入核对）走无鉴权通用接口 GET /api/books/lookup（见 books/lookup/route.ts）。
 */
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { isAdmin } from '@/lib/admin'
import { invalidateBookCaches } from '@/lib/cache'
import { rateLimit } from '@/lib/mind-index'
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
  status?: 'ARCHIVED' | 'DRAFT' | 'ACTIVE' | 'PRIVATE'
  reset?: boolean
}

/** 匿名通道限频：默认 10 次/小时/IP（IMPORT_ANON_LIMIT 可调） */
const ANON_POST_LIMIT = Number(process.env.IMPORT_ANON_LIMIT ?? 10)
const HOUR_MS = 60 * 60 * 1000

function clientIp(req: Request): string {
  return (req.headers.get('x-forwarded-for') ?? '').split(',')[0]?.trim() || 'anon'
}

/** 凭证分级：admin session > import token > 匿名 */
async function tier(req: Request): Promise<'admin' | 'token' | 'anon'> {
  if (await isAdmin()) return 'admin'
  const expected = process.env.BOOK_IMPORT_TOKEN
  if (expected && req.headers.get('x-import-token') === expected) return 'token'
  return 'anon'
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
  const t = await tier(req)
  const elevated = t !== 'anon'
  if (!elevated && !rateLimit(`book-import:${clientIp(req)}`, ANON_POST_LIMIT, HOUR_MS)) {
    return NextResponse.json(
      { error: 'rate_limited', hint: `匿名导入限 ${ANON_POST_LIMIT} 次/小时/IP；更多需求向服务方索取 token` },
      { status: 429 },
    )
  }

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

  // 升级项（更新既有书 / reset / 自选状态）仅持凭证者可用；匿名恒为 PRIVATE 只增不改
  const wantsElevated =
    body.active === true ||
    body.draft === true ||
    body.reset === true ||
    (body.status !== undefined && body.status !== 'PRIVATE')
  if (!elevated && wantsElevated) {
    return NextResponse.json(
      {
        error: 'token_required',
        hint: '匿名通道仅新增 PRIVATE 书；更新已有书 / reset / DRAFT·ACTIVE·ARCHIVED 状态需 x-import-token（或管理员会话）',
      },
      { status: 403 },
    )
  }

  // 匿名只增：slug 已存在直接拒绝，不触碰既有内容
  if (!elevated && !dryRun) {
    const existing = await prisma.book.findUnique({
      where: { slug: body.slug },
      select: { id: true, title: true, status: true },
    })
    if (existing) {
      return NextResponse.json(
        {
          error: 'book_exists',
          bookId: existing.id,
          title: existing.title,
          status: existing.status,
          hint: '同名 slug 已存在；匿名通道只增不改，更新需持 token',
        },
        { status: 409 },
      )
    }
  }

  try {
    const plan = planImport(body, { chapterNames: normalizeChapterNames(body.chapters), noChapters: body.noChapters === true })

    if (dryRun) {
      return NextResponse.json({ ok: true, dryRun: true, plan: planSummary(plan) })
    }

    const result = await executeImport(plan, {
      slug: body.slug,
      tagline: typeof body.tagline === 'string' ? body.tagline : undefined,
      ...(elevated
        ? { active: body.active === true, draft: body.draft === true, status: body.status, reset: body.reset === true }
        : { status: 'PRIVATE' as const }),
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

/** 书查询与导入核对已迁移至无鉴权通用接口：GET /api/books/lookup（books/lookup/route.ts） */
