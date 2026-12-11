/**
 * 书数据导入核心逻辑（数据源 JSON → Book/Chapter/Card 落库）。
 * 双消费方：
 * - scripts/import-book.ts：本地 CLI（读文件 + CLI 参数）
 * - POST /api/admin/books/import：外部技能/脚本直调的 HTTP 接口
 *
 * 行为（与原 import-book.ts 内联实现一致）：
 * - 按 cards 出现顺序插入（章内 idx 按出现顺序；全局展示顺序由 sortOrder 自增保证）
 * - 章节绑定：chapterNames 有序表按「source 包含篇名」匹配（多命中取最长，同长取书序靠前）；
 *   否则尝试解析「第N篇/章/品/部/回」序号；noChapters 强制直属卡；否则归为直属卡（chapterId=null、idx=0）
 * - 幂等：书按 slug upsert、章按 bookId+idx upsert、章节卡按 chapterId+idx upsert、
 *   直属卡按 bookId+chapterId:null+title 定位后 update/create
 * - 校验失败抛 ImportError（聚合全部问题，便于 API 一次性返回）
 */
import { prisma } from './db'

/** 单卡数据上限：防 API 被异常超大 payload 打爆（正常整本 30–60 张） */
const MAX_CARDS = 300

export class ImportError extends Error {
  issues: string[]
  constructor(message: string, issues: string[] = []) {
    super(message)
    this.name = 'ImportError'
    this.issues = issues
  }
}

export interface ImportCard {
  id?: string
  module: string
  name: string
  definition: string
  quote: string
  source: string
  reconstruct: string
  trigger: string
  boundaries: string[]
  level?: string
}

/** 数据源文件顶层结构（modules/moduleMap 为展示元数据，入库时忽略） */
export interface ImportRawFile {
  bookTitle?: string
  bookSubtitle?: string
  author?: string
  book?: { title?: string; subtitle?: string; author?: string }
  totalCards?: number
  modules?: string[]
  moduleMap?: Record<string, string>
  cards: ImportCard[]
}

export interface ImportOptions {
  slug?: string
  tagline?: string
  /** 有序章节名表（纯篇名书用；也用于预建含空章的完整章节结构） */
  chapterNames?: string[] | null
  /** 强制全部直属卡（非公版书不透出章节） */
  noChapters?: boolean
  active?: boolean
  draft?: boolean
  /** 直接指定书状态（非公版书用 PRIVATE；优先级低于 active/draft 开关） */
  status?: 'ARCHIVED' | 'DRAFT' | 'ACTIVE' | 'PRIVATE'
  reset?: boolean
}

export interface CardFields {
  module: string
  definition: string
  quote: string
  recast: string
  trigger: string
  boundaries: string[]
  source: string
}

export interface ImportPlan {
  book: { title: string; subtitle: string | null; author: string; tagline: string | null }
  /** idx → { title, cards: 按出现顺序的卡名 } */
  chapters: Map<number, { title: string; cards: string[] }>
  /** 直属卡（chapterId=null）按出现顺序 */
  directCards: string[]
  cards: { name: string; chIdx: number | null; fields: CardFields }[]
}

export interface ImportResult {
  book: { id: string; slug: string; title: string; author: string; status: string }
  chapterCount: number
  cardCount: number
}

// ---------- 中文数字 ----------

const CN_DIGIT: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}

/** 中文数字 → 阿拉伯数字（覆盖 一~九十九） */
function cnNum(cn: string): number {
  if (cn === '十') return 10
  const m = cn.match(/^(([一二三四五六七八九])?十)?([一二三四五六七八九])?$/)
  if (!m) return NaN
  const tens = m[2] ? CN_DIGIT[m[2]] * 10 : m[1] ? 10 : 0
  const ones = m[3] ? CN_DIGIT[m[3]] : 0
  return tens + ones
}

// ---------- 章节归组 ----------

/** 章节标题清理：去掉书名号《…》与括注（…） */
function cleanTitle(source: string): string {
  return source.replace(/《.+?》/g, '').replace(/（.+?）/g, '').trim()
}

/**
 * 解析 source 中的章节序号，支持三种形态（按序尝试，取首个成功解析）：
 * 1. 「第N篇/章/品/部/回/节/卷」（如 第二十五章、第二部）
 * 2. 「第N、M章」顿号跨章引用（如 第三十六、七十六章）→ 取首个序号
 * 3. 「品/篇/… + 第N」结尾（如 行由品第一——单位在「第」前）
 * 无匹配返回 null（该卡归为直属卡）。
 */
function parseChapterNum(source: string): number | null {
  const s = cleanTitle(source)
  const patterns = [
    /第([一二三四五六七八九十百]+)[篇章节回品部卷]/,
    /第([一二三四五六七八九十百]+)[、，,]/,
    /[篇章节回品部卷]第([一二三四五六七八九十百]+)$/,
  ]
  for (const re of patterns) {
    const m = s.match(re)
    if (m) {
      const n = cnNum(m[1])
      if (!Number.isNaN(n)) return n
    }
  }
  return null
}

// ---------- 计划 ----------

/** 解析数据源 → 导入计划（只读不写库）；校验失败抛 ImportError（issues 聚合全部问题） */
export function planImport(data: ImportRawFile, opts: Pick<ImportOptions, 'chapterNames' | 'noChapters'>): ImportPlan {
  const issues: string[] = []
  if (data.totalCards !== undefined && data.cards.length !== data.totalCards) {
    issues.push(`totalCards=${data.totalCards} 与实际卡数 ${data.cards.length} 不符`)
  }
  if (!Array.isArray(data.cards) || data.cards.length === 0) issues.push('cards 为空')
  if (Array.isArray(data.cards) && data.cards.length > MAX_CARDS) {
    issues.push(`卡片数 ${data.cards.length} 超过上限 ${MAX_CARDS}`)
  }

  const title = data.bookTitle ?? data.book?.title
  const subtitle = data.bookSubtitle ?? data.book?.subtitle ?? null
  const author = data.author ?? data.book?.author
  if (!title || !author) issues.push('JSON 缺少书名或作者（需 bookTitle/author 或 book.title/book.author）')

  if (Array.isArray(data.cards)) {
    for (const c of data.cards) {
      const missing = (['module', 'name', 'definition', 'quote', 'source', 'reconstruct', 'trigger'] as const)
        .filter((k) => !c[k])
      if (missing.length > 0 || !Array.isArray(c.boundaries)) {
        issues.push(`卡 ${c.id ?? '?'}「${c.name}」字段缺失：${missing.join(',') || 'boundaries'}`)
      }
    }
  }
  if (issues.length > 0) throw new ImportError('导入数据校验失败', issues)

  // 校验已保证 title/author 非空（聚合 throw 后 TS 无法自动收窄）
  const bookTitle = title as string
  const bookAuthor = author as string

  const chapterNames = opts.chapterNames ?? null
  const noChapters = opts.noChapters === true

  const plan: ImportPlan = {
    book: { title: bookTitle, subtitle, author: bookAuthor, tagline: null },
    chapters: new Map(),
    directCards: [],
    cards: [],
  }

  for (const c of data.cards) {
    const fields: CardFields = {
      module: c.module,
      definition: c.definition,
      quote: c.quote,
      recast: c.reconstruct,
      trigger: c.trigger,
      boundaries: c.boundaries,
      source: c.source,
    }
    let chIdx: number | null = null
    let chTitle = ''

    if (noChapters) {
      // --no-chapters：强制全直属卡（非公版书不透出章节），即使 source 含「第N章」也不建章
    } else if (chapterNames) {
      // 有序章节名表：source 包含某章节名 → 归入该章。
      // 多个章节名都被 source 包含时取「最长匹配」（如 source「冬天的湖」
      // 应归《冬天的湖》而非子串命中的《湖》）；同长取书序靠前者
      // （跨章引用如「结束语、经济篇」归首章，与「第N、M章取首个序号」同口径）。
      // 以「章」结尾的章名另试去尾「章」的别名，兼容「第X、Y章」「第X至Y章」
      // 这类顿号/跨章缩写（如 source「第二卷·第一、二章」命中别名「第二卷·第一」）。
      let best = -1
      let bestLen = 0
      for (let i = 0; i < chapterNames.length; i++) {
        const n = chapterNames[i]
        const candidates = n.endsWith('章') ? [n, n.slice(0, -1)] : [n]
        for (const cand of candidates) {
          if (c.source.includes(cand) && cand.length > bestLen) {
            best = i
            bestLen = cand.length
          }
        }
      }
      if (best >= 0) {
        chIdx = best + 1
        chTitle = chapterNames[best]
      }
    } else {
      const n = parseChapterNum(c.source)
      if (n !== null) {
        chIdx = n
        // 章节标题取清理后的 source（如「行由品第一」「第二部」）
        chTitle = cleanTitle(c.source)
      }
    }

    plan.cards.push({ name: c.name, chIdx, fields })
    if (chIdx === null) {
      plan.directCards.push(c.name)
    } else {
      const ch = plan.chapters.get(chIdx)
      if (ch) {
        ch.cards.push(c.name)
      } else {
        plan.chapters.set(chIdx, { title: chTitle, cards: [c.name] })
      }
    }
  }

  // chapterNames 提供的章节预建（可含空章），补全计划中缺失的章
  if (chapterNames) {
    for (let i = 0; i < chapterNames.length; i++) {
      if (!plan.chapters.has(i + 1)) {
        plan.chapters.set(i + 1, { title: chapterNames[i], cards: [] })
      }
    }
  }

  return plan
}

/** 计划摘要（dry-run 预览 / 导入结果附带） */
export function planSummary(plan: ImportPlan) {
  return {
    book: plan.book,
    chapters: [...plan.chapters.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([idx, ch]) => ({ idx, title: ch.title, cards: ch.cards.length })),
    directCards: plan.directCards,
    cardCount: plan.cards.length,
  }
}

// ---------- 入库 ----------

/** 执行导入计划（写库）；slug 必填。返回书与最终计数。 */
export async function executeImport(
  plan: ImportPlan,
  opts: Pick<ImportOptions, 'slug' | 'tagline' | 'active' | 'draft' | 'status' | 'reset'>,
): Promise<ImportResult> {
  const slug = opts.slug
  if (!slug) throw new ImportError('缺少 slug（外部调用在 body.slug，CLI 用 --slug 指定）')
  if (opts.status && !['ARCHIVED', 'DRAFT', 'ACTIVE', 'PRIVATE'].includes(opts.status)) {
    throw new ImportError(`非法 status：${opts.status}（可选 ARCHIVED/DRAFT/ACTIVE/PRIVATE）`)
  }

  const existing = await prisma.book.findUnique({ where: { slug }, select: { id: true, status: true } })

  // 状态：active > draft > status > 已存在保留原状态 > 创建为 ARCHIVED
  let status: 'ACTIVE' | 'DRAFT' | 'ARCHIVED' | 'PRIVATE' | undefined
  if (opts.active) status = 'ACTIVE'
  else if (opts.draft) status = 'DRAFT'
  else if (opts.status) status = opts.status
  else if (!existing) status = 'ARCHIVED'

  if (opts.active) {
    await prisma.book.updateMany({ where: { status: 'ACTIVE', NOT: { slug } }, data: { status: 'ARCHIVED' } })
  }

  const book = await prisma.book.upsert({
    where: { slug },
    update: {
      title: plan.book.title,
      subtitle: plan.book.subtitle,
      author: plan.book.author,
      ...(opts.tagline !== undefined ? { tagline: opts.tagline || null } : {}),
      ...(status ? { status } : {}),
    },
    create: {
      slug,
      title: plan.book.title,
      subtitle: plan.book.subtitle,
      author: plan.book.author,
      tagline: opts.tagline || null,
      status: status ?? 'ARCHIVED',
    },
  })

  if (opts.reset) {
    const del = await prisma.card.deleteMany({ where: { bookId: book.id } })
    console.log(`--reset：已删除该书 ${del.count} 张卡（CardState 级联）`)
  }

  // 章节 upsert（bookId+idx）
  const chapters = new Map<number, string>()
  for (const [idx, ch] of [...plan.chapters.entries()].sort((a, b) => a[0] - b[0])) {
    const row = await prisma.chapter.upsert({
      where: { bookId_idx: { bookId: book.id, idx } },
      update: { title: ch.title },
      create: { bookId: book.id, idx, title: ch.title },
    })
    chapters.set(idx, row.id)
  }

  // 卡片：章内 idx 按 JSON 出现顺序；直属卡 chapterId=null、idx=0
  const perChapter = new Map<number, number>()
  for (const c of plan.cards) {
    if (c.chIdx !== null) {
      const chapterId = chapters.get(c.chIdx)!
      const idx = (perChapter.get(c.chIdx) ?? 0) + 1
      perChapter.set(c.chIdx, idx)
      await prisma.card.upsert({
        where: { chapterId_idx: { chapterId, idx } },
        update: { title: c.name, ...c.fields },
        create: { bookId: book.id, chapterId, idx, title: c.name, status: 'APPROVED', ...c.fields },
      })
    } else {
      const existing = await prisma.card.findFirst({
        where: { bookId: book.id, chapterId: null, title: c.name },
        select: { id: true },
      })
      if (existing) {
        await prisma.card.update({ where: { id: existing.id }, data: { title: c.name, ...c.fields } })
      } else {
        await prisma.card.create({
          data: { bookId: book.id, chapterId: null, idx: 0, title: c.name, status: 'APPROVED', ...c.fields },
        })
      }
    }
  }

  const cardCount = await prisma.card.count({ where: { bookId: book.id } })

  return {
    book: { id: book.id, slug, title: plan.book.title, author: plan.book.author, status: book.status },
    chapterCount: chapters.size,
    cardCount,
  }
}
