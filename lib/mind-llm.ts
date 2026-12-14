/**
 * 思维树 LLM 工程（docs/mind-tree-design.md §2.4）：
 * - runPulse：输入期极速脉冲（256 tokens / 8s 快速通道；失败/超时/mock 一律静默降级 null）
 * - runReflect：发送期即时回响（白描镜像 + 念行果 + 追问芯片 + 全书库推卡 + 铸卡草稿）
 * - runForgeScan：铸卡归位扫描（并入旧节点提案 + 0-3 条推荐边）
 *
 * 护栏（与 lib/game-llm.ts / lib/judge.ts 统一）：
 * - 所有 LLM 返回的 cardId / targetId 必须在真实候选白名单内（杜绝幻觉书卡/节点）
 * - 反说教红线词校验与清洗（PRD 质量红线 #1：说教句式必须为 0%）
 * - mock provider 走本地确定性降级（保证本地开发全流程可跑通）
 */
import { prisma } from './db'
import { chatJson, extractJson, llmProvider, type ChatMessage } from './llm'
import {
  bookCardIndex,
  mindUserContext,
  roughRankBookCards,
  type MindBookCardIndex,
  type MindUserContext,
} from './mind-index'

// ---------------------------------------------------------------------------
// 共用：关系枚举与反说教护栏
// ---------------------------------------------------------------------------

export type MindRelation = 'SIMILAR' | 'CAUSE' | 'CONTRAST' | 'ECHO'

export const RELATION_LABEL: Record<MindRelation, string> = {
  SIMILAR: '同源',
  CAUSE: '深因',
  CONTRAST: '对照',
  ECHO: '印证',
}

const RELATION_VALUES = Object.keys(RELATION_LABEL) as MindRelation[]

function asRelation(v: unknown): MindRelation {
  return RELATION_VALUES.includes(v as MindRelation) ? (v as MindRelation) : 'SIMILAR'
}

function clean(v: unknown, cap = 120): string {
  return String(v ?? '').trim().slice(0, cap)
}

/** 反说教红线词：出现即视为说教句式（PRD 红线 #1） */
const PREACHY_PATTERNS: RegExp[] = [
  /你之所以.{0,16}(是)?因为/,
  /你应该/,
  /建议你/,
  /试着学会/,
  /要学会/,
  /你需要(学会|明白|懂得)/,
  /心理学上/,
  /这(是典型)?的?.{0,4}(讨好型|回避型|依恋型|原生家庭)/,
  /一切都会好/,
  /你已经很棒/,
  /相信你自己/,
  /加油[!！。]?$/,
  /记住[:：]/,
  /不要.{0,6}(再)?纠结/,
  /学会放下/,
]

/** 判断一句话是否含说教句式 */
export function isPreachy(text: string): boolean {
  return PREACHY_PATTERNS.some((re) => re.test(text))
}

/**
 * 反说教清洗：按句切分，剔除含红线词的句子；全部被剔光时退化为
 * 「引用用户原话」的纯白描镜像（引用本人原话天然不可能说教）。
 */
export function sanitizePreachy(text: string, fallbackQuote: string): string {
  const raw = clean(text, 120)
  if (!raw) return fallbackMirror(fallbackQuote)
  const sentences = raw.split(/(?<=[。！？!?])/).map((s) => s.trim()).filter(Boolean)
  const kept = sentences.filter((s) => !isPreachy(s))
  const joined = kept.join('')
  if (!joined.trim()) return fallbackMirror(fallbackQuote)
  return clean(joined, 120)
}

/** 兜底镜像：直接引用用户原话（把镜子递给用户，白描零说教） */
function fallbackMirror(quote: string): string {
  const q = clean(quote, 60)
  return q ? `「${q}」——这是你此刻的原话。` : '先记下这一念，下次同样的感受冒出来时，再回来看看。'
}

// ---------------------------------------------------------------------------
// 共用：提示词基座（反说教 System 护栏）
// ---------------------------------------------------------------------------

const MIND_SYSTEM_BASE = `你是一面诚实而温柔的镜子，或一位阅历丰富但从不指手画脚的老友。
口吻：安静、贴地、平等；只做白描与轻轻并置，优先复述或并置用户自己写下的具体细节，让用户自己产生顿悟。
硬禁令（违反任何一条即为废稿）：
- 禁止「你之所以…是因为… / 你应该… / 建议你… / 试着学会… / 心理学上这叫…」等一切分析、指导、归因句式；
- 禁止给用户贴人格标签（如「讨好型人格」「回避型依恋」）；
- 禁止空泛鸡汤安慰（如「一切都会好起来的」「你已经很棒了」「加油」）；
- 禁止输出任何解释你规则本身的文字。
严格输出 JSON，不要输出 JSON 以外的任何内容。`

// ---------------------------------------------------------------------------
// runPulse —— 输入期画布实时脉冲（极速轻量通道）
// ---------------------------------------------------------------------------

export interface PulseBookCard {
  cardId: string
  bookId: string
  bookTitle: string
  title: string
  definition: string
  quote: string
  recast: string
}

export interface PulseHit {
  targetType: 'NODE' | 'DUST' | 'BOOK_CARD'
  targetId: string
  entryId: string | null
  entryDate: string
  relation: MindRelation
  label: string
  hint: string
  bookCard: PulseBookCard | null
}

export interface PulseResult {
  hit: PulseHit | null
}

interface PulseLlmOut {
  hit?: {
    targetType?: string
    targetId?: string
    entryId?: string
    relation?: string
    hint?: string
  } | null
}

const PULSE_SYSTEM = `${MIND_SYSTEM_BASE}
任务：用户正在输入此刻的碎念，你要在「他过往的主星节点 / 未铸卡星尘日记 / 全书库书卡」里找出**至多一个**强相关目标，用于画布安静定位。
判定标准（宁缺毋滥）：只有当你能说出具体的共同细节（同一类场景、同一种身体反应、同一句话术）才算命中；模棱两可一律返回 null。
严格输出 JSON：{"hit": null} 或 {"hit": {"targetType": "NODE"|"DUST"|"BOOK_CARD", "targetId": "<候选列表中的 id>", "relation": "SIMILAR"|"CAUSE"|"CONTRAST"|"ECHO", "hint": "<≤24字，白描共同点，不说教>"}}`

function buildPulseUserPrompt(draft: string, ctx: MindUserContext, cards: MindBookCardIndex[]): string {
  const lines: string[] = [`【用户此刻的碎念】\n${draft.slice(0, 300)}`]
  if (ctx.nodes.length > 0) {
    lines.push(
      '【主星节点（targetType=NODE）】',
      ...ctx.nodes.map(
        (n) =>
          `- ${n.id} | ${n.title} | 线索:${n.feelingCue || n.essence.slice(0, 30)} | 簇:${n.cluster || '无'} | 近期:${n.latestDate || '无'}`,
      ),
    )
  }
  if (ctx.dustEntries.length > 0) {
    lines.push(
      '【未铸卡星尘（targetType=DUST）】',
      ...ctx.dustEntries.map((e) => `- ${e.id} | ${e.entryDate} | ${e.summary.slice(0, 30)}`),
    )
  }
  if (cards.length > 0) {
    lines.push(
      '【全书库书卡（targetType=BOOK_CARD）】',
      ...cards.map((c) => `- ${c.id} | 《${c.bookTitle}》${c.title} | ${c.definition.slice(0, 40)}`),
    )
  }
  lines.push('从上面的候选中至多挑一个强相关目标；没有就输出 {"hit": null}。')
  return lines.join('\n')
}

/** mock / LLM 失败时的本地确定性降级：关键词重叠命中才提示，绝不空抓 */
function heuristicPulse(draft: string, ctx: MindUserContext, cards: MindBookCardIndex[]): PulseResult {
  const text = draft.slice(0, 200)
  for (const n of ctx.nodes) {
    const hay = `${n.title}${n.feelingCue}${n.essence}${n.cluster}`
    const hitLen = commonPrefixLen(text, hay)
    if (hitLen >= 2) {
      return {
        hit: {
          targetType: 'NODE',
          targetId: n.id,
          entryId: n.latestEntryId || null,
          entryDate: n.latestDate,
          relation: 'SIMILAR',
          label: `${RELATION_LABEL.SIMILAR}${n.latestDate ? ` · ${n.latestDate.slice(5).replace('-', '/')}` : ''} ${n.title}`.trim(),
          hint: `与「${n.title}」说的是同一类感受`,
          bookCard: null,
        },
      }
    }
  }
  for (const e of ctx.dustEntries) {
    if (e.summary && commonPrefixLen(text, e.summary) >= 2) {
      return {
        hit: {
          targetType: 'DUST',
          targetId: e.id,
          entryId: e.id,
          entryDate: e.entryDate,
          relation: 'SIMILAR',
          label: `${RELATION_LABEL.SIMILAR} · ${e.entryDate.slice(5).replace('-', '/')} ${e.summary.slice(0, 12)}`,
          hint: '那天你也写下过类似的一句',
          bookCard: null,
        },
      }
    }
  }
  const top = roughRankBookCards(text, cards, 1)[0]
  if (top && bigramOverlap(text, `${top.title}${top.definition}`) >= 3) {
    return {
      hit: {
        targetType: 'BOOK_CARD',
        targetId: top.id,
        entryId: null,
        entryDate: '',
        relation: 'ECHO',
        label: `书卡共振 · ${top.title}`,
        hint: '书库里有一张卡正对着你此刻的感受',
        bookCard: null, // 由路由层按需补全 quote/recast
      },
    }
  }
  return { hit: null }
}

function commonPrefixLen(a: string, b: string): number {
  let hit = 0
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      let l = 0
      while (i + l < a.length && j + l < b.length && a[i + l] === b[j + l]) l++
      if (l > hit) hit = l
    }
  }
  return hit
}

function bigramOverlap(a: string, b: string): number {
  const set = new Set<string>()
  for (let i = 0; i < b.length - 1; i++) set.add(b.slice(i, i + 2))
  let hit = 0
  for (let i = 0; i < a.length - 1; i++) if (set.has(a.slice(i, i + 2))) hit++
  return hit
}

/** pulse 命中书卡时补全 quote/recast（索引缓存里不含全文） */
async function loadPulseBookCard(cardId: string): Promise<PulseBookCard | null> {
  const c = await prisma.card.findUnique({
    where: { id: cardId },
    select: {
      id: true,
      bookId: true,
      title: true,
      definition: true,
      quote: true,
      recast: true,
      book: { select: { title: true } },
    },
  })
  if (!c) return null
  return {
    cardId: c.id,
    bookId: c.bookId,
    bookTitle: c.book.title,
    title: c.title,
    definition: c.definition,
    quote: c.quote,
    recast: c.recast,
  }
}

/**
 * 输入期实时脉冲。任何失败（超时 / JSON 不合法 / mock 无命中）统一返回 { hit: null }，
 * 前端保持画布静默，绝不打扰输入。
 */
export async function runPulse(userId: string, draft: string, excludeEntryId?: string): Promise<PulseResult> {
  const text = draft.trim()
  if (text.length < 6) return { hit: null }
  try {
    const [ctx, allCards] = await Promise.all([mindUserContext(userId), bookCardIndex()])
    const cards = roughRankBookCards(text, allCards, 30)
    if (llmProvider() === 'mock') return heuristicPulse(text, ctx, cards)

    const messages: ChatMessage[] = [
      { role: 'system', content: PULSE_SYSTEM },
      { role: 'user', content: buildPulseUserPrompt(text, ctx, cards) },
    ]
    // 256 token / 8s 快速通道；超时即静默
    const res = await chatJson(messages, { maxTokens: 256, temperature: 0.3, timeoutMs: 8_000 })
    const parsed = extractJson<PulseLlmOut>(res.text)
    const hit = parsed?.hit
    if (!hit || typeof hit.targetId !== 'string') return { hit: null }

    const relation = asRelation(hit.relation)
    const hint = sanitizePreachy(clean(hit.hint, 48), text)

    if (hit.targetType === 'NODE') {
      const node = ctx.nodes.find((n) => n.id === hit.targetId)
      if (!node) return { hit: null }
      const datePart = node.latestDate ? ` · ${node.latestDate.slice(5).replace('-', '/')}` : ''
      return {
        hit: {
          targetType: 'NODE',
          targetId: node.id,
          entryId: node.latestEntryId || null,
          entryDate: node.latestDate,
          relation,
          label: `${RELATION_LABEL[relation]}${datePart} ${node.title}`,
          hint,
          bookCard: null,
        },
      }
    }
    if (hit.targetType === 'DUST') {
      const dust = ctx.dustEntries.find((e) => e.id === hit.targetId && e.id !== excludeEntryId)
      if (!dust) return { hit: null }
      return {
        hit: {
          targetType: 'DUST',
          targetId: dust.id,
          entryId: dust.id,
          entryDate: dust.entryDate,
          relation,
          label: `${RELATION_LABEL[relation]} · ${dust.entryDate.slice(5).replace('-', '/')} ${dust.summary.slice(0, 12)}`,
          hint,
          bookCard: null,
        },
      }
    }
    if (hit.targetType === 'BOOK_CARD') {
      const card = cards.find((c) => c.id === hit.targetId)
      if (!card) return { hit: null }
      const full = await loadPulseBookCard(card.id)
      if (!full) return { hit: null }
      return {
        hit: {
          targetType: 'BOOK_CARD',
          targetId: card.id,
          entryId: null,
          entryDate: '',
          relation: 'ECHO',
          label: `书卡共振 · ${card.title}`,
          hint,
          bookCard: full,
        },
      }
    }
    return { hit: null }
  } catch (e) {
    // 静默降级：脉冲失败绝不打扰输入
    console.error('[mind:pulse]', e)
    return { hit: null }
  }
}

// ---------------------------------------------------------------------------
// runReflect —— 发送后即时回响 / 追问芯片深挖
// ---------------------------------------------------------------------------

export interface ReflectChain {
  intention: string
  action: string
  impact: string
  shift?: string
}

export interface ReflectBookEcho {
  cardId: string
  bookId: string
  bookTitle: string
  cardTitle: string
  module: string
  reason: string
  /// 快照字段：回响抽屉内直接预览全文/铸卡，免二次请求
  definition: string
  quote: string
  recast: string
}

export interface ReflectCandidateDraft {
  title: string
  essence: string
  feelingCue: string
  cluster: string
  boundaries: string[]
}

export interface ReflectResult {
  mirror: string
  chain: ReflectChain
  followUpChips: string[]
  bookCardEchoes: ReflectBookEcho[]
  candidateDraft: ReflectCandidateDraft | null
}

interface ReflectLlmOut {
  mirror?: string
  chain?: { intention?: string; action?: string; impact?: string; shift?: string }
  followUpChips?: string[]
  bookCards?: { cardId?: string; reason?: string }[]
  candidateDraft?: {
    title?: string
    essence?: string
    feelingCue?: string
    cluster?: string
    boundaries?: string[]
  } | null
}

const REFLECT_SYSTEM = `${MIND_SYSTEM_BASE}
任务：用户刚写下一则日记（或就一个追问继续写），生成一次「此刻回响」。全部输出遵守白描原则：把用户自己的细节轻轻并置给他看。
严格输出 JSON：
{
  "mirror": "30~60字白描镜像，只用用户自己的语境照出张力",
  "chain": {"intention": "当时的起心动念≤40字", "action": "实际做了/回避了什么≤40字", "impact": "带来了什么结果≤40字", "shift": "相比过往的松动（无则留空）≤40字"},
  "followUpChips": ["≤24字的贴身短问1", "≤24字的贴身短问2"],
  "bookCards": [{"cardId": "<候选白名单里的id>", "reason": "≤36字，这张卡与此刻何处相照"}],
  "candidateDraft": {"title": "≤12字模式名", "essence": "≤80字一句话底层规律", "feelingCue": "≤30字感受触发线索", "cluster": "2~4字主题簇", "boundaries": ["≤24字适用边界"]}
}
要求：followUpChips 恰好 2 条，按当下内容从题库里化用（压缩到≤24字，可改写措辞但保留问法锋利度，不要生搬硬套，更不要每篇都用同一问）：
- 写到反复出现的负面模式 / 明知故犯时 → 挖固有观念：「是什么观念让你觉得自己『必须』这样想或这样做？」「身边是不是也有人一直用类似的方式应对世界？」
- 写到开心 / 顺手 / 忘了时间 / 被人夸奖时 → 挖兴趣与优势：「这件事里，哪个瞬间让你觉得特别顺手、甚至忘了时间？」；或从短板反推：「你觉得自己不擅长A，那当时是靠什么别的办法绕过去的？」
- 写到迷茫 / 不知道自己想要什么时 → 反向定位愿望：「如果先不想『要什么』，你现在最抗拒、最不想过成什么样？」
- 都不沾边时，才用通用贴身短问。
bookCards 0~3 张且只能从候选白名单里选，没有共鸣就给空数组；shift 仅当历史日记里有可对照的旧模式时才写；candidateDraft 必须给。`

function buildReflectUserPrompt(
  content: string,
  entryDate: string,
  promptChip: string | undefined,
  ctx: MindUserContext,
  cards: MindBookCardIndex[],
): string {
  const lines: string[] = [`【日记 ${entryDate}】\n${content.slice(0, 1200)}`]
  if (promptChip) lines.push(`【用户点了这个追问芯片继续写】${clean(promptChip, 40)}`)
  if (ctx.nodes.length > 0) {
    lines.push(
      '【用户树上的主星（供 shift 对照与 cluster 归类参考）】',
      ...ctx.nodes
        .slice(0, 40)
        .map((n) => `- ${n.title} | ${n.essence.slice(0, 40)} | 近期:${n.latestDate || '无'}`),
    )
  }
  if (cards.length > 0) {
    lines.push(
      '【全书库书卡候选白名单（bookCards.cardId 只能从这里选）】',
      ...cards.map((c) => `- ${c.id} | 《${c.bookTitle}》${c.title} | ${c.definition.slice(0, 36)}`),
    )
  }
  return lines.join('\n')
}

/** mock / LLM 失败时的本地确定性回响：白描原话 + 追问芯片模板 */
function mockReflect(content: string, cards: MindBookCardIndex[]): ReflectResult {
  const firstLine = content.split(/\n/).find((l) => l.trim().length >= 6) ?? content
  const quote = clean(firstLine, 50)
  const top = roughRankBookCards(content, cards, 3).filter((c) => bigramOverlap(content, `${c.title}${c.definition}`) >= 3)
  return {
    mirror: fallbackMirror(quote),
    chain: {
      intention: '',
      action: '',
      impact: '',
    },
    followUpChips: ['当时你最怕发生的是什么？', '如果重来一次，你会多说哪半句真话？'],
    bookCardEchoes: top.map((c) => ({
      cardId: c.id,
      bookId: c.bookId,
      bookTitle: c.bookTitle,
      cardTitle: c.title,
      module: c.module,
      reason: `这张卡与你写下的「${quote.slice(0, 12)}」正相照`,
      // mock 降级：索引缓存不含全文，用 definition 兜底（仅本地开发）
      definition: c.definition,
      quote: c.definition,
      recast: c.definition,
    })),
    candidateDraft: quote
      ? {
          title: quote.slice(0, 12),
          essence: quote,
          feelingCue: '',
          cluster: '',
          boundaries: [],
        }
      : null,
  }
}

/**
 * 发送后即时回响。所有 cardId 经白名单校验；mirror 经反说教清洗。
 * 抛错 = LLM 失败（路由层负责退款与 502）。
 */
export async function runReflect(input: {
  content: string
  entryDate: string
  promptChip?: string
  userId: string
}): Promise<ReflectResult> {
  const content = input.content.trim()
  if (!content) throw new Error('reflect_empty_content')
  const [ctx, allCards] = await Promise.all([mindUserContext(input.userId), bookCardIndex()])
  const cards = roughRankBookCards(content, allCards, 40)
  if (llmProvider() === 'mock') return mockReflect(content, cards)

  const messages: ChatMessage[] = [
    { role: 'system', content: REFLECT_SYSTEM },
    { role: 'user', content: buildReflectUserPrompt(content, input.entryDate, input.promptChip, ctx, cards) },
  ]
  // 2 次尝试：第一次解析失败 / 结构缺失 → 带问题重打一次
  let lastErr: unknown = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const msgs = attempt === 0 ? messages : [...messages, { role: 'user' as const, content: '【打回重写】上一稿 JSON 不完整或字段缺失，请严格按 schema 重新输出完整 JSON。' }]
      const res = await chatJson(msgs, { temperature: 0.5 })
      const parsed = extractJson<ReflectLlmOut>(res.text)
      if (!parsed || !parsed.mirror || !parsed.chain) throw new Error('reflect_invalid_json')

      const chain: ReflectChain = {
        intention: clean(parsed.chain.intention, 60),
        action: clean(parsed.chain.action, 60),
        impact: clean(parsed.chain.impact, 60),
      }
      const shift = clean(parsed.chain.shift, 60)
      if (shift) chain.shift = shift

      const chips = (parsed.followUpChips ?? [])
        .map((c) => clean(c, 30))
        .filter(Boolean)
        .slice(0, 2)
      while (chips.length < 2) {
        chips.push(chips.length === 0 ? '当时你最怕发生的是什么？' : '如果重来一次，你会多说哪半句真话？')
      }

      // 白名单校验：杜绝幻觉书卡；命中后回库补全 quote/recast 快照
      const cardMap = new Map(allCards.map((c) => [c.id, c]))
      const seen = new Set<string>()
      const pickedIds: string[] = []
      const pickedReasons = new Map<string, string>()
      for (const bc of parsed.bookCards ?? []) {
        const id = clean(bc?.cardId, 64)
        if (!id || seen.has(id) || !cardMap.has(id)) continue
        seen.add(id)
        pickedIds.push(id)
        pickedReasons.set(id, sanitizePreachy(clean(bc?.reason, 40), content))
        if (pickedIds.length >= 3) break
      }
      const fullCards = pickedIds.length
        ? await prisma.card.findMany({
            where: { id: { in: pickedIds } },
            select: { id: true, bookId: true, title: true, definition: true, quote: true, recast: true, module: true, book: { select: { title: true } } },
          })
        : []
      const echoes: ReflectBookEcho[] = fullCards.map((c) => ({
        cardId: c.id,
        bookId: c.bookId,
        bookTitle: c.book.title,
        cardTitle: c.title,
        module: c.module,
        reason: pickedReasons.get(c.id) ?? '',
        definition: c.definition,
        quote: c.quote,
        recast: c.recast,
      }))

      const draft = parsed.candidateDraft
      const candidateDraft: ReflectCandidateDraft | null = draft
        ? {
            title: clean(draft.title, 16) || '未命名一念',
            essence: clean(draft.essence, 120),
            feelingCue: clean(draft.feelingCue, 40),
            cluster: clean(draft.cluster, 8),
            boundaries: (draft.boundaries ?? [])
              .map((b) => clean(b, 30))
              .filter(Boolean)
              .slice(0, 3),
          }
        : null

      return {
        mirror: sanitizePreachy(parsed.mirror, content),
        chain,
        followUpChips: chips,
        bookCardEchoes: echoes,
        candidateDraft,
      }
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('reflect_failed')
}

// ---------------------------------------------------------------------------
// runForgeScan —— 统一【铸卡】归位扫描
// ---------------------------------------------------------------------------

export interface ForgeMergeSuggestion {
  targetNodeId: string
  targetTitle: string
  reason: string
  shiftSummary: string
}

export interface ForgeEdgeSuggestion {
  targetNodeId: string
  targetTitle: string
  direction: 'FROM_NEW' | 'TO_NEW'
  relation: MindRelation
  reason: string
}

export interface ForgeScanResult {
  merge: ForgeMergeSuggestion | null
  edges: ForgeEdgeSuggestion[]
}

interface ForgeLlmOut {
  merge?: { targetNodeId?: string; reason?: string; shiftSummary?: string } | null
  edges?: { targetNodeId?: string; direction?: string; relation?: string; reason?: string }[]
}

const FORGE_SYSTEM = `${MIND_SYSTEM_BASE}
任务：用户要把自己的一段认知（或一张触动他的书卡）铸进思维树，你扫描他已有的主星节点，给出归位提案。
优先推荐「并入旧节点」：若新认知与某个旧节点高度同源（同一套情绪/模式），并入让旧节点长厚，避免树上重复碎卡。
否则给 0~3 条高置信度关系边（同源/深因/对照/印证），每条附一句话连接理由。
严格输出 JSON：
{
  "merge": null 或 {"targetNodeId": "<节点id>", "reason": "≤30字为何并入", "shiftSummary": "≤30字这次相比过往的印证/松动"},
  "edges": [{"targetNodeId": "<节点id>", "direction": "FROM_NEW"|"TO_NEW", "relation": "SIMILAR"|"CAUSE"|"CONTRAST"|"ECHO", "reason": "≤30字连接理由"}]
}
说明：CAUSE 的语义是 fromNodeId 驱动 toNodeId；direction=FROM_NEW 表示新节点是 from。宁缺毋滥，没有把握的边一律不写。`

function buildForgeUserPrompt(
  draft: { title: string; essence: string; feelingCue: string; cluster: string },
  isBookCard: boolean,
  ctx: MindUserContext,
): string {
  const lines: string[] = [
    isBookCard ? '【待铸入的书卡】' : '【待铸入的新认知】',
    `- 标题：${draft.title}`,
    `- 核心：${draft.essence}`,
    `- 触发线索：${draft.feelingCue || '（无）'}`,
    `- 主题簇：${draft.cluster || '（无）'}`,
  ]
  if (ctx.nodes.length > 0) {
    lines.push(
      '【已有主星节点】',
      ...ctx.nodes.map(
        (n) => `- ${n.id} | ${n.title} | ${n.essence.slice(0, 36)} | 簇:${n.cluster || '无'} | 线索:${n.feelingCue.slice(0, 20)}`,
      ),
    )
  }
  return lines.join('\n')
}

/** mock / 失败降级：bigram 同源粗配，命中才提并入；否则给至多 2 条同源边 */
function mockForgeScan(
  draft: { title: string; essence: string },
  ctx: MindUserContext,
): ForgeScanResult {
  const text = `${draft.title}${draft.essence}`
  let best: { node: MindUserContext['nodes'][number]; score: number } | null = null
  for (const n of ctx.nodes) {
    const score = bigramOverlap(text, `${n.title}${n.essence}`)
    if (score >= 3 && (!best || score > best.score)) best = { node: n, score }
  }
  if (best) {
    return {
      merge: {
        targetNodeId: best.node.id,
        targetTitle: best.node.title,
        reason: `与「${best.node.title}」说的是同一套模式`,
        shiftSummary: '',
      },
      edges: [],
    }
  }
  const edges = ctx.nodes.slice(0, 2).map((n) => ({
    targetNodeId: n.id,
    targetTitle: n.title,
    direction: 'TO_NEW' as const,
    relation: 'SIMILAR' as MindRelation,
    reason: `与「${n.title}」同属一片感受区域`,
  }))
  return { merge: null, edges }
}

/**
 * 铸卡归位扫描。树为空时调用方应直接跳过（0ms 冷启动）。
 * 所有 targetNodeId / relation 经白名单与枚举校验。
 */
export async function runForgeScan(input: {
  userId: string
  draft: { title: string; essence: string; feelingCue: string; cluster: string }
  isBookCard: boolean
}): Promise<ForgeScanResult> {
  const ctx = await mindUserContext(input.userId)
  if (ctx.nodes.length === 0) return { merge: null, edges: [] }
  if (llmProvider() === 'mock') return mockForgeScan(input.draft, ctx)

  try {
    const messages: ChatMessage[] = [
      { role: 'system', content: FORGE_SYSTEM },
      { role: 'user', content: buildForgeUserPrompt(input.draft, input.isBookCard, ctx) },
    ]
    const res = await chatJson(messages, { maxTokens: 512, temperature: 0.3 })
    const parsed = extractJson<ForgeLlmOut>(res.text)
    if (!parsed) return { merge: null, edges: [] }

    const nodeMap = new Map(ctx.nodes.map((n) => [n.id, n]))
    let merge: ForgeMergeSuggestion | null = null
    const m = parsed.merge
    if (m && typeof m.targetNodeId === 'string') {
      const node = nodeMap.get(m.targetNodeId)
      if (node) {
        merge = {
          targetNodeId: node.id,
          targetTitle: node.title,
          reason: sanitizePreachy(clean(m.reason, 40), input.draft.essence),
          shiftSummary: clean(m.shiftSummary, 40),
        }
      }
    }

    const seen = new Set<string>()
    const edges: ForgeEdgeSuggestion[] = []
    for (const e of parsed.edges ?? []) {
      const id = clean(e?.targetNodeId, 64)
      if (!id || seen.has(id) || id === merge?.targetNodeId) continue
      const node = nodeMap.get(id)
      if (!node) continue
      seen.add(id)
      const direction = e?.direction === 'FROM_NEW' ? 'FROM_NEW' : 'TO_NEW'
      edges.push({
        targetNodeId: node.id,
        targetTitle: node.title,
        direction,
        relation: asRelation(e?.relation),
        reason: sanitizePreachy(clean(e?.reason, 40), input.draft.essence),
      })
      if (edges.length >= 3) break
    }
    return { merge, edges }
  } catch (e) {
    console.error('[mind:forge-scan]', e)
    return mockForgeScan(input.draft, ctx)
  }
}

// ---------------------------------------------------------------------------
// runWeeklyReview —— 周联结复盘：串联本周日记，提炼三类联结与成功法则
// （发日记后自动触发；AI 自主判定哪些星尘值得入树，联结链由调用方落成边）
// ---------------------------------------------------------------------------

export interface WeeklyReviewEntryInput {
  id: string
  entryDate: string
  summary: string
  content: string
}

export interface WeeklyChainEdgeOut {
  fromEntryId: string
  toEntryId: string
  relation: MindRelation
  reason: string
}

export type WeeklyChainType = 'DIRECT' | 'INDIRECT' | 'SERENDIPITY'

export interface WeeklyChainOut {
  type: WeeklyChainType
  /** ≤80 字：把这几条日记串成一段本周故事（白描） */
  story: string
  /** ≤80 字：积极联结的促成归因（有效行动/心态/关键人物/环境），可为空 */
  cause: string
  /** ≤40 字：可复制迁移的成功法则，可为空 */
  law: string
  entryIds: string[]
  edges: WeeklyChainEdgeOut[]
}

/** ① 自己的状态：脑 / 心 / 身 三行白描 */
export interface WeeklyStateOut {
  mind: string
  heart: string
  body: string
}

/** ③ 重要人物雷达：谁在消耗我（紧绷）/ 谁在滋养我（放松） */
export interface WeeklyRadarPerson {
  name: string
  count: number
  mood: 'TIGHT' | 'EASE' | 'NEUTRAL'
  /** ≤30 字白描：TA 在本周日记里以什么面目出现 */
  note: string
  /** 支撑日记白名单 */
  entryIds: string[]
}

/** ② 内心最在意的事雷达：本周反复冒出来的关键词 */
export interface WeeklyRadarTopic {
  keyword: string
  count: number
  /** ≤30 字白描：它为什么反复出现 */
  note: string
  entryIds: string[]
}

export interface WeeklyRadarOut {
  people: WeeklyRadarPerson[]
  topics: WeeklyRadarTopic[]
}

/** Step2 星尘收拢：AI 按主题聚团，推荐处理方式（用户三选一确认，不再自动入树） */
export interface WeeklyClusterOut {
  /** ≤16 字：这几条碎念共同在聊什么 */
  theme: string
  entryIds: string[]
  /** FORGE=合并铸成主星 / MERGE=并入已有枝干 / KEEP=先留作星尘 */
  recommend: 'FORGE' | 'MERGE' | 'KEEP'
  /** recommend=MERGE 时的推荐目标主星（白名单） */
  mergeTargetNodeId?: string
  /** FORGE 时的铸卡草稿 */
  draft: { title: string; essence: string; cluster: string; feelingCue: string }
}

export interface WeeklyReviewOut {
  chains: WeeklyChainOut[]
  clusters: WeeklyClusterOut[]
  state: WeeklyStateOut | null
  radar: WeeklyRadarOut | null
}

const CHAIN_TYPES: WeeklyChainType[] = ['DIRECT', 'INDIRECT', 'SERENDIPITY']

const REVIEW_SYSTEM = `你是一位安静的复盘记录者，帮用户把一周的日记串起来看。
口吻：白描、贴地、只并置事实，让用户自己看见联结；允许写「促成的行动/心态/人物/环境」这类事实性归因，但不下指令。
硬禁令：禁止「你应该/建议你/试着学会」等指令句式；禁止人格标签（讨好型/回避型等）；禁止鸡汤（一切都会好/你已经很棒/加油）。
严格输出 JSON，不要输出任何其他内容。
{
  "state": {"mind": "脑：本周思考/专注状态一句话白描≤20字", "heart": "心：本周主导情绪一句话≤20字", "body": "身：体力/睡眠/身体感受一句话≤20字"},
  "radar": {
    "people": [{"name": "人物称呼（用日记原文里的叫法）", "count": 出现次数, "mood": "TIGHT|EASE|NEUTRAL", "note": "≤30字白描TA在日记里的面目", "entryIds": ["支撑日记id"]}],
    "topics": [{"keyword": "反复出现的主题词≤6字", "count": 出现次数, "note": "≤30字白描它为何反复冒出来", "entryIds": ["支撑日记id"]}]
  },
  "chains": [{"type": "DIRECT|INDIRECT|SERENDIPITY", "entryIds": ["<日记id>"], "story": "≤60字串联白描", "cause": "≤60字促成归因，没有就空串", "law": "≤30字成功法则，没有就空串", "edges": [{"from": "<日记id>", "to": "<日记id>", "relation": "SIMILAR|CAUSE|CONTRAST|ECHO", "reason": "≤30字"}]}],
  "clusters": [{"theme": "≤16字这几条碎念共同在聊什么", "entryIds": ["<日记id>≥1"], "recommend": "FORGE|MERGE|KEEP", "mergeTargetNodeId": "<已有主星id，recommend=MERGE 时必填>", "draft": {"title": "≤12字节点标题", "essence": "≤60字核心认知", "cluster": "2~4字主题", "feelingCue": "≤20字，可空"}}]
}
补充规则：
- state 三行各≤20字，写不出来就如实写「这周没顾上觉察」这类实话，不编造；
- 雷达只收真正高频的：同一人物/主题在 ≥2 篇日记里出现才算；people ≤3 个、topics ≤3 个；人名必须用日记原文里的称呼，不推断全名；情绪倾向 TIGHT（紧绷/消耗）/ EASE（放松/滋养）/ NEUTRAL 只依据原文语气；
- 联结至少由两条日记支撑，宁可少而真，不要硬凑；对积极的联结做归因（行动/心态/人物/环境），并提炼「成功法则」：一句可复制迁移的短句，从用户自己的事实里长出来，负面开局后来转正的联结尤其值得写；
- clusters 把本周未铸卡的星尘按主题聚成 1~2 团（每团 ≥2 篇为佳，零散不沾边的可整团 KEEP）：高度同源的碎念 → FORGE（合并铸成一颗主星，draft 给合并后的认知）；与某颗已有主星说的是同一件事 → MERGE（mergeTargetNodeId 从已有主星里选）；其余 → KEEP；
- 聚团只基于日记事实，不硬凑主题。`

function buildReviewUserPrompt(
  entries: WeeklyReviewEntryInput[],
  nodes: { id: string; title: string; essence: string }[],
): string {
  const lines = ['【本周日记（按日期升序）】']
  for (const e of entries) {
    const body = e.content.replace(/\s+/g, ' ').slice(0, 200)
    lines.push(`- ${e.id} | ${e.entryDate} | 摘要:${e.summary.slice(0, 40)} | 原文:${body}`)
  }
  if (nodes.length > 0) {
    lines.push(
      '【树上已有主星（clusters.recommend=MERGE 时 mergeTargetNodeId 只能从这里选）】',
      ...nodes.slice(0, 40).map((n) => `- ${n.id} | ${n.title} | ${n.essence.slice(0, 36)}`),
    )
  }
  lines.push('（id 仅供输出引用，不要写进正文文案里）')
  return lines.join('\n')
}

/** mock / LLM 失败降级：bigram 同源粗配出一对日记，只给链不给铸卡（宁缺毋滥） */
function mockWeeklyReview(entries: WeeklyReviewEntryInput[]): WeeklyReviewOut {
  let best: { a: WeeklyReviewEntryInput; b: WeeklyReviewEntryInput } | null = null
  let bestScore = 0
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const score = bigramOverlap(
        `${entries[i].summary}${entries[i].content.slice(0, 120)}`,
        `${entries[j].summary}${entries[j].content.slice(0, 120)}`,
      )
      if (score > bestScore) {
        bestScore = score
        best = { a: entries[i], b: entries[j] }
      }
    }
  }
  if (!best || bestScore < 3) return { chains: [], clusters: [], state: null, radar: null }
  return {
    chains: [
      {
        type: 'DIRECT',
        story: `「${best.a.summary.slice(0, 20)}」与「${best.b.summary.slice(0, 20)}」在同一片感受里来回出现。`,
        cause: '',
        law: '',
        entryIds: [best.a.id, best.b.id],
        edges: [{ fromEntryId: best.a.id, toEntryId: best.b.id, relation: 'SIMILAR', reason: '同一片感受区域' }],
      },
    ],
    clusters: [],
    state: null,
    radar: null,
  }
}

/** 白名单 + 枚举 + 反说教校验（chains/state/radar 部分；clusters 见 normalizeClusters） */
function normalizeWeekly(
  parsed: WeeklyReviewOut,
  entries: WeeklyReviewEntryInput[],
): Pick<WeeklyReviewOut, 'chains' | 'state' | 'radar'> {
  const ids = new Set(entries.map((e) => e.id))
  const summaryOf = (id: string) => entries.find((e) => e.id === id)?.summary ?? ''

  // ① 状态三行（脑/心/身）
  const rawState = parsed?.state
  const state: WeeklyStateOut | null = rawState
    ? {
        mind: sanitizePreachy(clean(rawState.mind, 20), summaryOf('')),
        heart: sanitizePreachy(clean(rawState.heart, 20), summaryOf('')),
        body: sanitizePreachy(clean(rawState.body, 20), summaryOf('')),
      }
    : null

  // ②③ 高频雷达：人物/主题必须 ≥2 篇支撑且 entryIds 在白名单内
  const radar: WeeklyRadarOut | null = (() => {
    const people: WeeklyRadarPerson[] = []
    for (const p of parsed?.radar?.people ?? []) {
      const name = clean(p?.name, 12)
      const pEntryIds = [...new Set((p?.entryIds ?? []).map((s) => clean(s, 64)).filter((s) => ids.has(s)))]
      if (!name || pEntryIds.length < 2) continue
      const mood = p?.mood === 'TIGHT' || p?.mood === 'EASE' ? p.mood : 'NEUTRAL'
      people.push({
        name,
        count: Math.max(pEntryIds.length, Number(p?.count) || 0),
        mood,
        note: sanitizePreachy(clean(p?.note, 30), summaryOf(pEntryIds[0])),
        entryIds: pEntryIds,
      })
      if (people.length >= 3) break
    }
    const topics: WeeklyRadarTopic[] = []
    for (const t of parsed?.radar?.topics ?? []) {
      const keyword = clean(t?.keyword, 6)
      const tEntryIds = [...new Set((t?.entryIds ?? []).map((s) => clean(s, 64)).filter((s) => ids.has(s)))]
      if (!keyword || tEntryIds.length < 2) continue
      topics.push({
        keyword,
        count: Math.max(tEntryIds.length, Number(t?.count) || 0),
        note: sanitizePreachy(clean(t?.note, 30), summaryOf(tEntryIds[0])),
        entryIds: tEntryIds,
      })
      if (topics.length >= 3) break
    }
    if (people.length === 0 && topics.length === 0) return null
    return { people, topics }
  })()

  const chains: WeeklyChainOut[] = []
  for (const c of parsed?.chains ?? []) {
    const entryIds = [...new Set((c?.entryIds ?? []).map((s) => clean(s, 64)).filter((s) => ids.has(s)))]
    if (entryIds.length < 2) continue // 联结至少两条日记支撑
    const type = CHAIN_TYPES.includes(c?.type as WeeklyChainType) ? (c!.type as WeeklyChainType) : 'DIRECT'
    const edges: WeeklyChainEdgeOut[] = []
    const seenEdge = new Set<string>()
    for (const e of c?.edges ?? []) {
      const raw = e as { fromEntryId?: string; toEntryId?: string; from?: string; to?: string }
      const from = clean(raw?.fromEntryId ?? raw?.from, 64)
      const to = clean(raw?.toEntryId ?? raw?.to, 64)
      if (!ids.has(from) || !ids.has(to) || from === to) continue
      const relation = asRelation(e?.relation)
      const key = `${from}|${to}|${relation}`
      if (seenEdge.has(key)) continue
      seenEdge.add(key)
      edges.push({
        fromEntryId: from,
        toEntryId: to,
        relation,
        reason: sanitizePreachy(clean(e?.reason, 40), summaryOf(from)),
      })
      if (edges.length >= 4) break
    }
    chains.push({
      type,
      story: sanitizePreachy(clean(c?.story, 80), summaryOf(entryIds[0])),
      cause: sanitizePreachy(clean(c?.cause, 80), summaryOf(entryIds[0])),
      law: sanitizePreachy(clean(c?.law, 40), summaryOf(entryIds[0])),
      entryIds,
      edges,
    })
    if (chains.length >= 4) break
  }

  return { chains, state, radar }
}

/** clusters 归一化：主题非空、entryIds 白名单、MERGE 目标白名单、draft 反说教 */
function normalizeClusters(
  parsed: WeeklyReviewOut,
  entries: WeeklyReviewEntryInput[],
  nodeIds: Set<string>,
): WeeklyClusterOut[] {
  const ids = new Set(entries.map((e) => e.id))
  const summaryOf = (id: string) => entries.find((e) => e.id === id)?.summary ?? ''
  const clusters: WeeklyClusterOut[] = []
  const usedEntry = new Set<string>()
  for (const c of parsed?.clusters ?? []) {
    const entryIds = [...new Set((c?.entryIds ?? []).map((s) => clean(s, 64)).filter((s) => ids.has(s)))]
    if (entryIds.length < 1) continue
    const theme = clean(c?.theme, 16) || summaryOf(entryIds[0]).slice(0, 12)
    if (usedEntry.has(theme)) continue
    let recommend: WeeklyClusterOut['recommend'] =
      c?.recommend === 'FORGE' || c?.recommend === 'MERGE' || c?.recommend === 'KEEP' ? c.recommend : 'KEEP'
    let mergeTargetNodeId: string | undefined
    if (recommend === 'MERGE') {
      const target = clean(c?.mergeTargetNodeId, 64)
      if (target && nodeIds.has(target)) {
        mergeTargetNodeId = target
      } else {
        recommend = 'FORGE' // 目标不在白名单 → 降级为合并铸造
      }
    }
    if (recommend === 'FORGE' && !clean(c?.draft?.title, 12)) recommend = 'KEEP' // 没草稿铸不了
    usedEntry.add(theme)
    clusters.push({
      theme,
      entryIds,
      recommend,
      mergeTargetNodeId,
      draft: {
        title: clean(c?.draft?.title, 12),
        essence: sanitizePreachy(clean(c?.draft?.essence, 60), summaryOf(entryIds[0])),
        cluster: clean(c?.draft?.cluster, 4),
        feelingCue: clean(c?.draft?.feelingCue, 20),
      },
    })
    if (clusters.length >= 2) break
  }
  return clusters
}

/**
 * 周联结复盘（两步轻仪式数据源）。entries：本周 DUST 星尘；nodes：已有主星（MERGE 白名单）。
 * 返回 null 表示 LLM 失败（调用方按 review_failed 处理，静默不打扰）。
 * 入树一律经 clusters + 用户确认，本函数不做任何落库。
 */
export async function runWeeklyReview(input: {
  entries: WeeklyReviewEntryInput[]
  nodes: { id: string; title: string; essence: string }[]
}): Promise<WeeklyReviewOut | null> {
  if (input.entries.length < 2) {
    return { chains: [], clusters: [], state: null, radar: null }
  }
  if (llmProvider() === 'mock') return mockWeeklyReview(input.entries)

  try {
    const messages: ChatMessage[] = [
      { role: 'system', content: REVIEW_SYSTEM },
      { role: 'user', content: buildReviewUserPrompt(input.entries, input.nodes) },
    ]
    const res = await chatJson(messages, { maxTokens: 1200, temperature: 0.4 })
    const parsed = extractJson<WeeklyReviewOut>(res.text)
    if (!parsed) return null
    const nodeIds = new Set(input.nodes.map((n) => n.id))
    return {
      ...normalizeWeekly(parsed, input.entries),
      clusters: normalizeClusters(parsed, input.entries, nodeIds),
    }
  } catch (e) {
    console.error('[mind:weekly-review]', e)
    return null
  }
}

/** 单篇极简态（防挫败：本周只写了 1 篇时仅生成状态白描，不硬凑雷达/联结/聚团） */
export async function runWeeklyStateSolo(input: { entry: WeeklyReviewEntryInput }): Promise<WeeklyStateOut | null> {
  if (llmProvider() === 'mock') {
    return { mind: '先记下这一念，就是好的开始。', heart: '情绪没有展开，先收着。', body: '暂无足够线索。' }
  }
  try {
    const messages: ChatMessage[] = [
      { role: 'system', content: REVIEW_SYSTEM },
      {
        role: 'user',
        content: `【本周唯一日记】${input.entry.entryDate}\n${input.entry.content.replace(/\s+/g, ' ').slice(0, 300)}\n（只输出 state，其余字段给空值）`,
      },
    ]
    const res = await chatJson(messages, { maxTokens: 200, temperature: 0.4 })
    const parsed = extractJson<{ state?: Partial<WeeklyStateOut> }>(res.text)
    if (!parsed?.state) return null
    return {
      mind: sanitizePreachy(clean(parsed.state.mind, 20), input.entry.summary),
      heart: sanitizePreachy(clean(parsed.state.heart, 20), input.entry.summary),
      body: sanitizePreachy(clean(parsed.state.body, 20), input.entry.summary),
    }
  } catch (e) {
    console.error('[mind:weekly-state-solo]', e)
    return null
  }
}

// ---------------------------------------------------------------------------
// runTrunkScan —— 树干浮现期跨周扫描（④兴趣 ⑤优势种子 ⑥思维·行为模式）
// 触发：累计日记 ≥15 篇后（首扫）+ 此后每 +5 篇重扫；提案经用户一键【铸卡】成树干主星
// ---------------------------------------------------------------------------

export type TrunkInsightKind = 'INTEREST' | 'STRENGTH' | 'PATTERN'

export interface TrunkInsightOut {
  kind: TrunkInsightKind
  /** ≤12 字树干主星标题 */
  title: string
  /** ≤60 字：这条线索说的是什么 */
  essence: string
  cluster: string
  feelingCue: string
  /** 支撑日记白名单（≥2 篇才有效） */
  entryIds: string[]
  /** ≤40 字：为什么此刻值得浮出水面 */
  reason: string
}

const TRUNK_SYSTEM = `你是一位安静的复盘记录者，正在帮用户做跨周扫描：从最近几周的日记里，找那些「用户自己习以为常、所以没感觉」的东西。
口吻：白描、贴地、只并置事实；硬禁令：禁止「你应该/建议你/试着学会」等指令句式；禁止人格标签；禁止鸡汤。
三个观察面：
- INTEREST（④兴趣所在）：用户反复投入时间/反复被吸引、自己却没当回事的领域（如「几乎每天都在记餐饮服务的事」）；
- STRENGTH（⑤优势种子）：别人夸过的、做得顺手忘了时间的、以及从短板反推出来的相对优势（是种子即可，不必比别人强）；
- PATTERN（⑥思维·行为模式）：跨周反复出现的思维或行为规律——能激发自信的、或总是导向低落的（后者只描述循环本身，不诊断）。
严格输出 JSON，不要输出任何其他内容。
{"insights": [{"kind": "INTEREST|STRENGTH|PATTERN", "title": "≤12字", "essence": "≤60字并置事实：在哪几篇里反复出现、共同点是什么", "cluster": "2~4字主题", "feelingCue": "≤20字可空", "entryIds": ["支撑日记id≥2"], "reason": "≤40字为何此刻值得浮出水面"}]}
每条 insight 至少由 2 篇日记支撑；宁缺毋滥，最多 3 条；与已有主星同源的不要再提。`

function buildTrunkUserPrompt(
  entries: WeeklyReviewEntryInput[],
  nodes: { id: string; title: string; essence: string }[],
): string {
  const lines = ['【近几周日记（按日期升序）】']
  for (const e of entries) {
    lines.push(`- ${e.id} | ${e.entryDate} | 摘要:${e.summary.slice(0, 40)} | 原文:${e.content.replace(/\s+/g, ' ').slice(0, 160)}`)
  }
  if (nodes.length > 0) {
    lines.push(
      '【已有主星（同源的不必再提）】',
      ...nodes.slice(0, 40).map((n) => `- ${n.title} | ${n.essence.slice(0, 36)}`),
    )
  }
  return lines.join('\n')
}

function normalizeTrunk(parsed: { insights?: Partial<TrunkInsightOut>[] }, entries: WeeklyReviewEntryInput[]): TrunkInsightOut[] {
  const ids = new Set(entries.map((e) => e.id))
  const summaryOf = (id: string) => entries.find((e) => e.id === id)?.summary ?? ''
  const kinds: TrunkInsightKind[] = ['INTEREST', 'STRENGTH', 'PATTERN']
  const out: TrunkInsightOut[] = []
  const seen = new Set<string>()
  for (const it of parsed?.insights ?? []) {
    const entryIds = [...new Set((it?.entryIds ?? []).map((s) => clean(s, 64)).filter((s) => ids.has(s)))]
    if (entryIds.length < 2) continue
    const kind = kinds.includes(it?.kind as TrunkInsightKind) ? (it!.kind as TrunkInsightKind) : 'PATTERN'
    const title = clean(it?.title, 12)
    if (!title || seen.has(title)) continue
    seen.add(title)
    out.push({
      kind,
      title,
      essence: sanitizePreachy(clean(it?.essence, 60), summaryOf(entryIds[0])),
      cluster: clean(it?.cluster, 4),
      feelingCue: clean(it?.feelingCue, 20),
      entryIds,
      reason: sanitizePreachy(clean(it?.reason, 40), summaryOf(entryIds[0])),
    })
    if (out.length >= 3) break
  }
  return out
}

function mockTrunkScan(entries: WeeklyReviewEntryInput[]): TrunkInsightOut[] {
  // mock 无跨周记忆，宁缺毋滥
  return []
}

/** 树干浮现期跨周扫描。entries 由调用方保证（近几周、含已铸日记、≥5 条）。失败返回空。 */
export async function runTrunkScan(input: {
  entries: WeeklyReviewEntryInput[]
  nodes: { id: string; title: string; essence: string }[]
}): Promise<TrunkInsightOut[]> {
  if (input.entries.length < 5) return []
  if (llmProvider() === 'mock') return mockTrunkScan(input.entries)

  try {
    const messages: ChatMessage[] = [
      { role: 'system', content: TRUNK_SYSTEM },
      { role: 'user', content: buildTrunkUserPrompt(input.entries, input.nodes) },
    ]
    const res = await chatJson(messages, { maxTokens: 800, temperature: 0.4 })
    const parsed = extractJson<{ insights?: Partial<TrunkInsightOut>[] }>(res.text)
    if (!parsed) return []
    return normalizeTrunk(parsed, input.entries)
  } catch (e) {
    console.error('[mind:trunk-scan]', e)
    return []
  }
}

// ---------------------------------------------------------------------------
// runRootDig —— 根系触达期节点深挖（⑦信念·固有观念 ⑧想法与愿望）
// 触发：某 PATTERN 主星 evidenceCount ≥ 3；产出贴身短问 + 一份 BELIEF/WISH 铸卡草稿提案
// ---------------------------------------------------------------------------

export interface RootDigOut {
  /** 2 条贴身短问（用户在书写页接着写，答案会沉淀为日记） */
  questions: string[]
  proposal: {
    kind: 'BELIEF' | 'WISH'
    title: string
    essence: string
    cluster: string
  } | null
}

const ROOT_DIG_SYSTEM = `你是一位安静的复盘记录者。用户树上有一颗被反复印证的模式主星，现在邀请用户往深处看一层。
口吻：白描、贴地；允许并置「这背后可能在起作用的观念/渴望」这类事实性假设，但必须挂在用户自己的日记事实上，不下指令、不做心理诊断。
硬禁令：禁止「你应该/建议你/试着学会」等指令句式；禁止人格标签（讨好型/回避型/原生家庭归因等）；禁止鸡汤。
严格输出 JSON，不要输出任何其他内容。
{"questions": ["≤24字贴身短问1", "≤24字贴身短问2"], "proposal": {"kind": "BELIEF|WISH", "title": "≤12字", "essence": "≤60字，用「可能是因为……/也许你一直想要……」这类留有余地的白描", "cluster": "2~4字主题"} 或 null}
问句从题库化用：
- 偏负面的循环 → 挖固有观念：「是什么观念让你觉得自己『必须』这样想或这样做？」「身边是不是也有人一直用类似的方式应对世界？」
- 偏正面的循环 → 挖信念与渴望：「这个模式背后，你想守住的是什么？」
- 拿不准方向 → 反向定位：「如果先不想『要什么』，你最抗拒、最不想过成什么样？」
proposal 只在日记事实足够支撑时给出；BELIEF=驱动这个模式的信念或固有观念，WISH=模式背后真正想要的东西。`

/** 节点深挖。node 由调用方保证归属；失败返回 null（端上静默）。 */
export async function runRootDig(input: {
  node: { title: string; essence: string; feelingCue: string; evidenceCount: number }
  entryExcerpts: string[]
}): Promise<RootDigOut | null> {
  if (llmProvider() === 'mock') {
    return {
      questions: ['是什么观念让你觉得自己「必须」这样想或这样做？', '如果先不想「要什么」，你最抗拒、最不想过成什么样？'],
      proposal: null,
    }
  }

  try {
    const lines = [
      `【模式主星】${input.node.title} | ${input.node.essence.slice(0, 60)} | 线索:${input.node.feelingCue.slice(0, 20)} | 已印证 ${input.node.evidenceCount} 次`,
      '【支撑日记切片】',
      ...input.entryExcerpts.slice(0, 6).map((s) => `- ${s}`),
    ]
    const messages: ChatMessage[] = [
      { role: 'system', content: ROOT_DIG_SYSTEM },
      { role: 'user', content: lines.join('\n') },
    ]
    const res = await chatJson(messages, { maxTokens: 400, temperature: 0.4 })
    const parsed = extractJson<RootDigOut>(res.text)
    if (!parsed) return null
    const questions = (parsed.questions ?? []).map((q) => clean(q, 24)).filter(Boolean).slice(0, 2)
    while (questions.length < 2) {
      questions.push(questions.length === 0 ? '是什么观念让你觉得自己「必须」这样想或这样做？' : '如果先不想「要什么」，你最抗拒、最不想过成什么样？')
    }
    const p = parsed.proposal
    const proposal =
      p && (p.kind === 'BELIEF' || p.kind === 'WISH') && clean(p.title, 12)
        ? { kind: p.kind as 'BELIEF' | 'WISH', title: clean(p.title, 12), essence: sanitizePreachy(clean(p.essence, 60), input.node.essence), cluster: clean(p.cluster, 4) }
        : null
    return { questions, proposal }
  } catch (e) {
    console.error('[mind:root-dig]', e)
    return null
  }
}

/* ---------------- 星尘归类（思维树「日记树」枝干命名） ---------------- */

/**
 * 把一批未分类日记摘要归到既有类目或新类目。
 * 规则：优先复用已有类目；都不合适才新建；类名 2-6 个汉字；全部类目收敛 ≤8 个。
 * 失败 / 遗漏 id / mock 无既有类目 → 返回 null，调用方保持空 category（画布「随感」兜底）。
 */
export async function classifyDustCategories(
  items: { id: string; summary: string }[],
  existing: string[],
): Promise<{ id: string; category: string }[] | null> {
  if (items.length === 0) return []
  if (llmProvider() === 'mock') {
    if (!existing.length) return null // mock 且无既有类目：不制造虚假归类
    return items.map((i) => ({ id: i.id, category: existing[0] }))
  }

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content:
        '你是日记归类助手。把每条日记摘要归入一个类目：优先复用已有类目；都不合适才新建，类名 2-6 个汉字（如「工作压力」「育儿」「健康」）。类目总数不超过 8 个，宁合并不新增。只输出 JSON：{"assignments":[{"id":"原样返回的id","category":"类名"}]}，不得遗漏任何 id。',
    },
    {
      role: 'user',
      content: JSON.stringify({
        existingCategories: existing.slice(0, 8),
        entries: items.map((i) => ({ id: i.id, summary: i.summary.slice(0, 40) })),
      }),
    },
  ]

  try {
    const res = await chatJson(messages, { maxTokens: 900, temperature: 0.2 })
    const parsed = extractJson<{ assignments?: { id?: string; category?: string }[] }>(res.text)
    const valid = new Set(items.map((i) => i.id))
    const assignments: { id: string; category: string }[] = []
    const seen = new Set<string>()
    for (const a of parsed?.assignments ?? []) {
      const id = String(a?.id ?? '')
      const category = String(a?.category ?? '').trim().slice(0, 6)
      if (!valid.has(id) || !category || seen.has(id)) continue
      seen.add(id)
      assignments.push({ id, category })
    }
    // 有遗漏视为失败：宁可不归类（画布「随感」兜底），不要半截结果
    return assignments.length === items.length ? assignments : null
  } catch (e) {
    console.error('[mind:dust-classify]', e)
    return null
  }
}

/** 星尘懒回填并发去重（userId → in-flight promise） */
const dustBackfillInflight = new Map<string, Promise<void>>()

/**
 * 懒回填：把该用户未归类的星尘批量归类落库（思维树加载前调用）。
 * 并发去重；LLM 失败静默（条目保持空 category，画布「随感」兜底）。
 */
export function backfillDustCategories(userId: string, limit = 30): Promise<void> {
  const inflight = dustBackfillInflight.get(userId)
  if (inflight) return inflight
  const p = (async () => {
    const rows = await prisma.journalEntry.findMany({
      where: { userId, status: 'DUST', category: '' },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, summary: true },
    })
    if (rows.length === 0) return
    const cats = await prisma.journalEntry.findMany({
      where: { userId, status: 'DUST', category: { not: '' } },
      distinct: ['category'],
      select: { category: true },
    })
    const assignments = await classifyDustCategories(rows, cats.map((c) => c.category))
    if (!assignments) return
    const byCat = new Map<string, string[]>()
    for (const a of assignments) {
      const ids = byCat.get(a.category) || []
      ids.push(a.id)
      byCat.set(a.category, ids)
    }
    await Promise.all(
      [...byCat.entries()].map(([category, ids]) =>
        prisma.journalEntry.updateMany({ where: { id: { in: ids } }, data: { category } }),
      ),
    )
  })()
    .catch((e) => {
      console.error('[mind:dust-backfill]', e)
    })
    .finally(() => dustBackfillInflight.delete(userId))
  dustBackfillInflight.set(userId, p)
  return p
}
