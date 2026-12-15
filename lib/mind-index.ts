/**
 * 思维树索引层 —— 全书库书卡索引缓存 + 单用户认知摘要构建器。
 *
 * 设计要点（docs/mind-tree-design.md §2.4）：
 * - 全书库 APPROVED 书卡精简视图走 getOrSet 全局缓存（CACHE_TTL 12 小时），随 onInvalidateBooks 自动失效；
 * - 单用户认知摘要：近 80 个主星 + 近 25 条 DUST 星尘，总上下文压在 ~2000 tokens 内；
 * - 北京时间自然日工具：独立显式 UTC+8 计算，不依赖服务器时区（Vercel 为 UTC）；
 * - V3 演进预留：>200 节点/用户时，仅需替换 listUserMindContext 为 pgvector 粗排，
 *   上层 API 契约（runPulse / runReflect / runForgeScan 输入）零改动。
 */
import { prisma } from './db'
import { CACHE_TTL, getOrSet } from './cache'
import { ensureCredits } from './credits'
import { isMember } from './study'

/** 全书库书卡精简视图（pulse / reflect 共用候选池） */
export interface MindBookCardIndex {
  id: string
  bookId: string
  bookTitle: string
  module: string
  title: string
  definition: string
}

/** 单用户思维树上下文（送入 LLM 的结构化摘要） */
export interface MindUserContext {
  nodes: {
    id: string
    sourceType: 'SELF' | 'BOOK_CARD'
    title: string
    essence: string
    feelingCue: string
    cluster: string
    evidenceCount: number
    latestEntryId: string
    latestDate: string
  }[]
  dustEntries: { id: string; entryDate: string; summary: string }[]
}

/** 北京时间（UTC+8）自然日零点，不依赖服务器时区 */
export function beijingDayStart(now = new Date()): Date {
  const bj = new Date(now.getTime() + 8 * 60 * 60 * 1000)
  bj.setUTCHours(0, 0, 0, 0)
  return new Date(bj.getTime() - 8 * 60 * 60 * 1000)
}

/** 北京时间自然日键：YYYY-MM-DD */
export function beijingDateKey(d = new Date()): string {
  const bj = new Date(d.getTime() + 8 * 60 * 60 * 1000)
  const y = bj.getUTCFullYear()
  const m = String(bj.getUTCMonth() + 1).padStart(2, '0')
  const day = String(bj.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 全书库 APPROVED 书卡索引（全局缓存 5 分钟；管理台写卡经 invalidateBookCaches 自动失效）。
 * 排除 PRIVATE 私人书的卡：共鸣书卡是全用户共享的推荐面，私人书卡不得泄入。 */
export function bookCardIndex(): Promise<MindBookCardIndex[]> {
  return getOrSet('mind:book-cards-index', CACHE_TTL, async () => {
    const cards = await prisma.card.findMany({
      where: { status: 'APPROVED', book: { status: { not: 'PRIVATE' } } },
      orderBy: [{ bookId: 'asc' }, { sortOrder: 'asc' }],
      select: {
        id: true,
        bookId: true,
        module: true,
        title: true,
        definition: true,
        book: { select: { title: true } },
      },
    })
    return cards.map((c) => ({
      id: c.id,
      bookId: c.bookId,
      bookTitle: c.book.title,
      module: c.module,
      title: c.title,
      definition: c.definition,
    }))
  })
}

// 注：`mind:book-cards-index` 属全局键，管理台写卡调用 invalidateBookCaches()
// 时执行 cache.clear() 即整体清空，无需单独注册钩子；此处保留语义说明。

/** 近期星尘条数上限（画布外围 + LLM 摘要对齐） */
export const DUST_LIMIT = 25

/** 单用户认知摘要：近 80 主星 + 近 25 星尘（控制 ~2000 tokens） */
export async function mindUserContext(userId: string): Promise<MindUserContext> {
  const [nodes, dust] = await Promise.all([
    prisma.mindNode.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: 80,
      select: {
        id: true,
        sourceType: true,
        title: true,
        essence: true,
        feelingCue: true,
        cluster: true,
        evidenceCount: true,
        updatedAt: true,
        entryLinks: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { entry: { select: { id: true, entryDate: true } } },
        },
      },
    }),
    prisma.journalEntry.findMany({
      where: { userId, status: 'DUST' },
      orderBy: { createdAt: 'desc' },
      take: DUST_LIMIT,
      select: { id: true, entryDate: true, summary: true },
    }),
  ])
  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      sourceType: n.sourceType as 'SELF' | 'BOOK_CARD',
      title: n.title,
      essence: n.essence,
      feelingCue: n.feelingCue,
      cluster: n.cluster,
      evidenceCount: n.evidenceCount,
      latestEntryId: n.entryLinks[0]?.entry.id ?? '',
      latestDate: n.entryLinks[0]?.entry.entryDate ?? '',
    })),
    dustEntries: dust.map((e) => ({ id: e.id, entryDate: e.entryDate, summary: e.summary })),
  }
}

/** 画布外围星尘：近 30 条 DUST 摘要（tree 视图用） */
export async function dustEntriesForTree(userId: string, limit = 30) {
  return prisma.journalEntry.findMany({
    where: { userId, status: 'DUST' },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: { id: true, entryDate: true, summary: true, angleSeed: true, category: true },
  })
}

/**
 * pulse 预检粗排：用户树为空时从全书库索引里按关键词重叠快速粗排前 30 张书卡，
 * 大幅压缩 LLM 输入 token（二元组重叠 + module 命中加权，纯本地零成本）。
 */export function roughRankBookCards(draft: string, cards: MindBookCardIndex[], limit = 30): MindBookCardIndex[] {
  const text = draft.slice(0, 400)
  const bigrams = new Set<string>()
  for (let i = 0; i < text.length - 1; i++) {
    const a = text[i]
    const b = text[i + 1]
    if (/[\u4e00-\u9fa5]/.test(a) && /[\u4e00-\u9fa5]/.test(b)) bigrams.add(a + b)
  }
  const scored = cards.map((c) => {
    const hay = `${c.title} ${c.definition} ${c.module}`
    let score = 0
    for (const bg of bigrams) if (hay.includes(bg)) score += 1
    for (let i = 0; i < text.length - 1; i++) {
      if (c.title.includes(text[i])) score += 0.1
    }
    return { c, score }
  })
  scored.sort((x, y) => y.score - x.score)
  return scored.slice(0, limit).map((s) => s.c)
}

// ---------------------------------------------------------------------------
// 额度统计与轻量限频
// ---------------------------------------------------------------------------

/** 非会员每日免费回响次数 */
export const FREE_REFLECT_PER_DAY = 2
/** 会员每日免费回响次数（防刷上限） */
export const MEMBER_REFLECT_PER_DAY = 30
/** 超出免费额度后每次回响扣减积分 */
export const REFLECT_COST = 5

/** 回响额度视图（tree / reflect 共用）：北京时间自然日统计 FREE 次数 */
export async function mindQuota(userId: string) {
  const [user, freeCount, credits] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { membershipExpiresAt: true } }),
    prisma.journalReflection.count({
      where: { userId, costKind: 'FREE', createdAt: { gte: beijingDayStart() } },
    }),
    ensureCredits(userId),
  ])
  const member = isMember(user?.membershipExpiresAt, new Date())
  const cap = member ? MEMBER_REFLECT_PER_DAY : FREE_REFLECT_PER_DAY
  return {
    isMember: member,
    freeReflectRemaining: Math.max(0, cap - freeCount),
    credits,
  }
}

// 轻量滑动窗口限频（进程内即可：多实例下各实例独立，TTL/防抖层兜底）
const rateBuckets = new Map<string, number[]>()

/** 返回 true = 放行；false = 已超限。windowMs 默认 60s。 */
export function rateLimit(key: string, limit: number, windowMs = 60_000): boolean {
  const now = Date.now()
  const arr = (rateBuckets.get(key) ?? []).filter((t) => now - t < windowMs)
  if (arr.length >= limit) {
    rateBuckets.set(key, arr)
    return false
  }
  arr.push(now)
  rateBuckets.set(key, arr)
  // 防泄漏：桶数量失控时整体清理（进程内存级防御，正常流量不会触发）
  if (rateBuckets.size > 5000) rateBuckets.clear()
  return true
}

/** 正文 → 稳定伪随机角度（0~360）：星尘落点固定，刷新不乱跳 */
export function angleSeedFrom(text: string): number {
  let h = 0
  for (let i = 0; i < text.length; i++) {
    h = (h * 31 + text.charCodeAt(i)) | 0
  }
  return Math.abs(h % 36000) / 100
}
