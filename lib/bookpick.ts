/**
 * 搜索书单 —— 带着困惑选书
 *
 * 输入用户当下的困惑，从书库公开书（DRAFT/ACTIVE/ARCHIVED；PRIVATE 私人书不参与推荐）中
 * 选出最契合的一本，并给一句推荐理由。素材为各书已上架（APPROVED）卡片的「卡名+定义」。
 * LLM 不可用（mock / 超时 / 解析失败 / 选到不存在的书）时，
 * 退化为困惑与书文本的二元组重合度启发式（同 judge 的 mock 思路），保证接口必返。
 */

import { prisma } from './db'
import { CACHE_TTL, getOrSet } from './cache'
import { chatJson, extractJson, llmProvider, type ChatMessage } from './llm'

export interface CandidateBook {
  id: string
  title: string
  subtitle: string | null
  author: string
  tagline: string | null
}

export interface BookPick {
  book: CandidateBook | null
  reason: string
}

type CandidateWithCards = CandidateBook & {
  chapters: { cards: { title: string; definition: string }[] }[]
  cards: { title: string; definition: string }[] // 直属卡（无章节卡的非公版书）
}

async function loadCandidates(): Promise<CandidateWithCards[]> {
  // 至少有一张上架（APPROVED）卡的书才可推荐：没卡的推荐了也领不到卡
  // 全局候选书单（全部书+卡内容），重查询：缓存 5 分钟，admin 写卡后随统一失效
  return getOrSet('bookpick:candidates', CACHE_TTL, () =>
    prisma.book.findMany({
      where: { status: { not: 'PRIVATE' }, cards: { some: { status: 'APPROVED' } } },
      include: {
        chapters: {
          orderBy: { idx: 'asc' },
          select: {
            cards: {
              where: { status: 'APPROVED' },
              orderBy: { idx: 'asc' },
              select: { title: true, definition: true },
            },
          },
        },
        cards: {
          where: { chapterId: null, status: 'APPROVED' }, // 仅直属卡，避免与章节卡重复
          orderBy: { sortOrder: 'asc' },
          select: { title: true, definition: true },
        },
      },
    }),
  )
}

function pickMessages(confusion: string, books: CandidateWithCards[]): ChatMessage[] {
  const list = books
    .map((b) => {
      const lines = [...b.chapters.flatMap((ch) => ch.cards), ...b.cards]
        .map((c) => `- ${c.title}：${c.definition}`)
        .join('\n')
      return [
        `【${b.title}】${b.author}`,
        `id=${b.id}`,
        b.tagline ? `推荐语：${b.tagline}` : '',
        `收录观念卡：\n${lines || '（暂无上架卡片）'}`,
      ]
        .filter(Boolean)
        .join('\n')
    })
    .join('\n\n')

  return [
    {
      role: 'system',
      content: `你是一念·精读的选书助手。用户带来一个当下的困惑，你要从候选书单中挑出最契合他的一本书。

挑选标准：哪本书收录的观念卡最能回应他的困惑就选哪本，不要因为是经典就硬推。

严格输出 JSON：{"bookId":"所选项的 id","reason":"推荐理由"}
reason 要求：不超过 40 字，口语中文，直接点出这本书和他的困惑的关系，像朋友说话，不要客套。`,
    },
    { role: 'user', content: `【用户的困惑】\n${confusion}\n\n【候选书单】\n${list}` },
  ]
}

/* ------------------------------------------------------------------ */
/* 本地兜底：二元组重合度（与 judge 的 mock 同思路）                     */
/* ------------------------------------------------------------------ */

function tokenize(s: string): Set<string> {
  const clean = s.replace(/[，。！？、：；""''（）《》\s,.!?]/g, '')
  const set = new Set<string>()
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2))
  return set
}

function overlapScore(confusion: string, texts: string[]): number {
  const q = tokenize(confusion)
  if (q.size === 0) return 0
  const ref = tokenize(texts.join(' '))
  let hit = 0
  for (const t of q) if (ref.has(t)) hit++
  return hit / q.size
}

function fallbackReason(book: CandidateBook): string {
  return `先从《${book.title}》读起，它和你的困惑离得最近。`
}

function toCandidateBook(b: CandidateWithCards): CandidateBook {
  return {
    id: b.id,
    title: b.title,
    subtitle: b.subtitle,
    author: b.author,
    tagline: b.tagline,
  }
}

/**
 * 按困惑选书。无在架书时 book=null；LLM 路径任何失败都落到本地启发式。
 */
export async function pickBook(confusion: string): Promise<BookPick> {
  const candidates = await loadCandidates()
  if (candidates.length === 0) return { book: null, reason: '' }

  if (llmProvider() !== 'mock') {
    try {
      const raw = await chatJson(pickMessages(confusion, candidates))
      const parsed = extractJson<{ bookId?: string; reason?: string }>(raw.text)
      const hit = parsed?.bookId ? candidates.find((b) => b.id === parsed.bookId) : undefined
      if (hit) {
        const reason = String(parsed?.reason ?? '')
          .trim()
          .slice(0, 60)
        return { book: toCandidateBook(hit), reason: reason || fallbackReason(hit) }
      }
    } catch {
      // 网络 / 解析失败：落到本地启发式
    }
  }

  const best = candidates
    .map((b) => ({
      book: b,
      score: overlapScore(confusion, [
        b.title,
        b.subtitle ?? '',
        b.tagline ?? '',
        ...[...b.chapters.flatMap((ch) => ch.cards), ...b.cards].map(
          (c) => `${c.title}${c.definition}`,
        ),
      ]),
    }))
    .sort((x, y) => y.score - x.score)[0].book
  return { book: toCandidateBook(best), reason: fallbackReason(best) }
}

/**
 * 困惑为空 → 随机换一本上架书（尽量避开 excludeId 对应的当前书），
 * 推荐理由走通用话术，不经过 LLM。
 */
export async function pickRandomBook(excludeId?: string): Promise<BookPick> {
  const candidates = await loadCandidates()
  const pool = candidates.filter((b) => b.id !== excludeId)
  const list = pool.length > 0 ? pool : candidates
  if (list.length === 0) return { book: null, reason: '' }

  const hit = list[Math.floor(Math.random() * list.length)]
  const reasons = [
    `随手换一本，这次是《${hit.title}》。`,
    `换换口味，就它了——《${hit.title}》。`,
    `盲盒开到《${hit.title}》，看看能不能接住今天的你。`,
  ]
  return {
    book: toCandidateBook(hit),
    reason: reasons[Math.floor(Math.random() * reasons.length)],
  }
}
