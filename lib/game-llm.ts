/**
 * 命运卡牌 · LLM 内容引擎（v4 四段式）—— 全部内容现场生成，无静态资产、无合成兜底
 *
 * ① divineRitual    占卜投射：端上真随机抽三张牌（78 张全塔罗、正逆位 50/50），LLM 依韦特体系解读（过去·底色/现在·盲区/未来·惯性）+ 合成投射锚点（ProjectionAnchor）
 * ② generateScript  剧本诠释：依 占问 + 投射锚点 + 人生阶段 直接生成首回合具象考题（骨架库已退役，与 turn 同一校验/修复管线）
 * ③ generateTurn    转折点：按年龄/投射底色/卡组/业力种子/惯性大考信号现场生成（标题/描述/选项+数值/伏笔/habitTag）
 * ④ generateChain   思维链：按卡组立场生成逐卡独白/动机审计/内耗/进化/业力结算叙事
 * ⑤ diagnoseFate    命运诊断书：依完整轨迹 + 惯性观测生成命形容词/课题/墓志铭/判词/惯性轨迹解读/认知边界
 * ⑥ forgeFromDiagnosis 铸卡：依诊断书的认知边界指引，铸 1~3 张专属心智卡（全量定义 + affinities）
 *
 * 无 mock 兜底：LLM 失败或输出不合法直接抛错（路由层转 502/503，端上走重试分支）。
 */
import { chatJson, extractJson, llmProvider, type ChatMessage } from './llm'

export type OptionMood = 'bold' | 'safe' | 'invest' | 'consume' | 'dodge' | 'care'

/** 应对惯性标签（口径对齐端上 src/game/cot/types.ts 的 8 标签） */
export type HabitTag =
  | 'risk_averse'
  | 'risk_seeking'
  | 'sunk_cost'
  | 'short_term'
  | 'people_pleasing'
  | 'avoidance'
  | 'control'
  | 'self_sacrifice'

const HABIT_TAGS: HabitTag[] = [
  'risk_averse',
  'risk_seeking',
  'sunk_cost',
  'short_term',
  'people_pleasing',
  'avoidance',
  'control',
  'self_sacrifice',
]

const HABIT_LABEL: Record<HabitTag, string> = {
  risk_averse: '习惯性回避风险，即使代价是错失机会',
  risk_seeking: '习惯性冒进，低估下行后果',
  sunk_cost: '反复被沉没成本绑架',
  short_term: '只看当下收益，忽视二阶/长期后果',
  people_pleasing: '习惯性以他人期待为先，压抑自身发心',
  avoidance: '遇冲突/难题习惯性回避或拖延',
  control: '习惯性以掌控/算计应对不确定性',
  self_sacrifice: '习惯性自我消耗以维系关系或局面',
}

export interface SpreadCardDef {
  name: string
  reversed: boolean
}

/** 投射锚点（占卜解读后生成；推演提示词与骨架路由的统一输入；同 miniapp types.ts ProjectionSeed） */
export type ProjectionAnchor = {
  tones?: string[]
  domains?: string[]
  digest?: string
}

export interface DivineInput {
  /** 用户开局输入的占卜问题（≤40 字；解读与锚点围绕它展开） */
  question?: string
  /** 端上真随机抽好的三张牌（78 张全牌堆、正逆位 50/50）——抽读分离，LLM 只解读不抽牌 */
  spread: SpreadCardDef[]
}

export interface DivineResult {
  /** 逐牌解读（依次对应 过去·底色 / 现在·盲区 / 未来·惯性 三个牌位，展示给用户） */
  reading: string[]
  /** 占卜师建议：来访者现在应该做的一件事（≤60 字） */
  advice: string
  /** 结构化锚点（整局命运推演的路由器与基调；引擎用，不透出） */
  seed: ProjectionAnchor
}

/** 心智模型卡（LLM 铸造的全量定义；affinities = 对六种选项气质的立场 -2~2） */
export interface DeckCardDef {
  id: string
  name: string
  category: string
  description: string
  cotInstruction: string
  isWeakness?: boolean
  evolvedName?: string
  conflictWith?: string[]
  keywords?: string[]
  affinities?: Partial<Record<OptionMood, number>>
}

export interface TurnOptionDef {
  id: string
  text: string
  mood: OptionMood
  /** 该选项体现的思维惯性（LLM 现场生成时八选一） */
  habitTag?: HabitTag
  deltas: { wealth: number; health: number; wisdom: number; happiness: number }
  tag: string
  warning?: string
  /** 选前潜意识低语（≤18字，呈现在选项下方，让玩家选前听见内心拉扯） */
  whisper?: string
}

export interface TurnInput {
  age: number
  stage: string
  /** 用户开局输入的占卜问题（整条 6 回合命运弧光围绕它展开） */
  question?: string
  dimensions?: ProjectionAnchor
  /** 卡组全量定义（LLM 铸卡） */
  deck: DeckCardDef[]
  /** 本阶段手牌卡 id */
  hand: string[]
  causalTags: string[]
  /** 临近成熟的业力种子 */
  seeds: Array<{ plantedAge: number; kind: 'gift' | 'debt'; intention: string; note: string; maturityAge: number }>
  /** 已用过的转折点标题（避免重复） */
  visitedTitles: string[]
  /** 是否生成踩坑型转折（端上按弱点卡权重掷定） */
  requirePitfall: boolean
  /** 惯性观测累积记录（端上 HabitTracker 逐回合追加） */
  habitHistory?: Array<{ age: number; turningPointId: string; tag: string; weight: number; source: string }>
  /** 惯性大考信号：端上检测命中连续/累计阈值时传入的惯性标签 */
  requireInertiaTrial?: string
  /** 绝境跌底维度：某维首次触底时触发绝境自救回合 */
  crisisStat?: 'wealth' | 'health' | 'wisdom' | 'happiness'
  /** 当前回合号与总回合数（驱动 6 回合剧作节奏） */
  turnNo?: number
  totalTurns?: number
  /** 最近轨迹（含标题与选择，用于保证剧情事实连续性，防止穿帮） */
  historyTail: Array<{ age: number; title?: string; decision: string }>
  /** 玩家当前四维（生路铁律用：某维 ≤10 时至少一个选项不得再扣减该维，避免隐藏死局） */
  stats?: { wealth: number; health: number; wisdom: number; happiness: number }
  /** 是否最后一个决策回合（收束终章） */
  finalTurn?: boolean
}

export interface TurnResultDef {
  turningPointId: string
  title: string
  /** 一句话概括（≤24 字，悬念式，不剧透选项）——时间轴卡片展示用 */
  summary: string
  /** 因果来源句：这个转折点因何而来（引用建档/卡牌/近期选择/业力种子） */
  because: string
  description: string
  pitfall: boolean
  /** 业力清算回合：到期种子的兑现本身就是本回合转折点 */
  karmaSettle: boolean
  /** 绝境跌底维度标记 */
  crisisStat?: 'wealth' | 'health' | 'wisdom' | 'happiness'
  options: TurnOptionDef[]
}

export interface ChainCard {
  id: string
  name: string
  cotInstruction: string
  isWeakness?: boolean
  evolvedName?: string
  /** 端上算好的立场分：>0 支持，<0 抗拒，0 中立 */
  score: number
}

export interface ChainInput {
  age: number
  title: string
  description: string
  chosen: { text: string; mood: OptionMood }
  /** 全部手牌卡 + 端上立场分 */
  cards: ChainCard[]
  /** 互斥卡对（同时被激活时写左右互搏段） */
  conflictPair?: [string, string]
  intention: 'abundance' | 'scarcity'
  /** 端上掷定的升华（有值时 LLM 写进化段） */
  evolution?: { from: string; to: string }
  dimensions?: ProjectionAnchor
  /** 本回合所选选项的思维惯性 */
  habitTag?: string
  /** 用户开局占问（叙事锚点） */
  question?: string
  /** 上一次落入同一惯性的历史路口（供白描镜像并排对照，不靠说教） */
  priorSameHabit?: { age: number; title: string; decision: string }
  /** 本回合是否打破惯性 / 反抗弱点卡 */
  brokeInertia?: boolean
  /** 本回合是否落入过犹不及的惯性重复 */
  overusingHabit?: boolean
  /** 到期的业力结算（端上算数值，LLM 写叙事段） */
  karmaBlooms: Array<{ years: number; plantedAge: number; kind: 'gift' | 'debt'; note: string }>
}

export interface ChainResult {
  chainOfThought: string
  /** 本回合种下的业力种子描述（端上建种子用） */
  seedNote: string
}

const MOODS: OptionMood[] = ['bold', 'safe', 'invest', 'consume', 'dodge', 'care']

function clean(v: unknown, cap = 120): string {
  return String(v ?? '').trim().slice(0, cap)
}

function clampDelta(v: unknown): number {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return 0
  return Math.max(-18, Math.min(18, n))
}

// ============ ① 占卜投射：三牌解读 + 合成投射锚点（ProjectionAnchor） ============

const MOOD_LABEL: Record<string, string> = {
  bold: '激进押注',
  safe: '稳守规避',
  invest: '投资成长',
  consume: '消费享乐',
  dodge: '逃避拖延',
  care: '照护关系',
}

function divinePrompt(input: DivineInput): ChatMessage[] {
  const question = input.question?.trim()
  const cardsDesc = input.spread
    .map((s, i) => `第${i + 1}张【${['过去 · 底色', '现在 · 盲区', '未来 · 惯性'][i]}】：《${s.name}》${s.reversed ? '（逆位）' : '（正位）'}`)
    .join('\n')
  return [
    {
      role: 'system',
      content: `我请求你担任塔罗占卜师的角色。你将接受来访者的问题，使用经典的韦特—史密斯 78 张全塔罗（22 张大阿尔卡纳 + 56 张小阿尔卡纳，正逆位同权）完成一次三牌塔罗解读。
牌已由系统完成洗牌并随机抽出三张——你的职责是依韦特体系解读这三张牌，不得自行换牌或重抽。
三张牌的牌位依次为：
- 第1张：过去（底色——过往经历与早已埋下的因）
- 第2张：现在（盲区——当下正在运转的处境与应对方式）
- 第3张：未来（惯性——若沿当下轨迹延续，最可能走向的趋势与果）

【面向来访者的解读要求（全程用第二人称「你」，沉浸、温和而切中要害；借牌面照见处境、行为与趋势，不做宿命式铁口直断）】
- reading[0..2]（各 80~120 字）：依次对应第 1~3 张牌。每条需包含：①点明该牌属于过去/现在/未来及正逆位核心牌义；②紧扣来访者的问题（若有），具体说明它在现实处境与行为模式中的映射。
- advice（≤60 字）：综合三张牌与问题，给出一句具体有用的建议，点明你现在最应该做的一件事。

【内部结构化锚点（seed，供后续命运推演引擎使用，不透出给来访者）】
- tones：3~6 个路由标签词（2~6 字，如「野心」「怕被落下」「被沉没成本绑架」「讨好」「回避冲突」「过度掌控」「自我消耗」——从牌面阴影面提炼）
- domains：1~2 个倾向领域（career 事业 / relationship 关系 / wealth 金钱 / identity 自我认同）
- digest：60~100 字基调摘要（将三张牌互相咬合成连贯底稿：TA 带着怎样的底色上路、当下在防御什么、惯性正把 TA 推向怎样的拉扯；投射性语言，禁止评判原生家庭）

严格输出 JSON：{"reading":["过去牌解读","现在牌解读","未来牌解读"],"advice":"...","seed":{"tones":["..."],"domains":["career"],"digest":"..."}}`,
    },
    {
      role: 'user',
      content: `${question ? `我的问题：${question}` : '我没有指定具体问题，请结合我当下的整体处境解读。'}\n\n已洗牌并抽出的三张牌：\n${cardsDesc}`,
    },
  ]
}

/** 塔罗全牌堆 78 张（22 大阿尔卡纳 + 56 小阿尔卡纳）——牌域 = 程序控集合（与端上 tarot.ts 同源同序） */
const TAROT_DECK: string[] = [
  '愚者', '魔术师', '女祭司', '皇后', '皇帝', '教皇', '恋人', '战车', '力量', '隐士', '命运之轮',
  '正义', '倒吊人', '死神', '节制', '恶魔', '高塔', '星星', '月亮', '太阳', '审判', '世界',
  ...(['权杖', '圣杯', '宝剑', '星币'] as const).flatMap((s) =>
    (['王牌', '二', '三', '四', '五', '六', '七', '八', '九', '十', '侍从', '骑士', '王后', '国王'] as const).map((r) => `${s}${r}`),
  ),
]

/** 牌名归一化：防「逆位/正位」写进 name、带引号或书名号；从名字反推逆位标记 */
function normalizeCardName(raw: unknown): { name: string; reversedFromName: boolean } {
  let n = String(raw ?? '').trim()
  const reversedFromName = n.includes('逆位')
  n = n
    .replace(/逆位|正位/g, '')
    .replace(/[「」《》\s··]/g, '')
    .slice(0, 6)
  return { name: n, reversedFromName }
}

export async function divineRitual(input: DivineInput): Promise<DivineResult> {
  // 牌面来自端上真随机（抽读分离）：服务端校验合法性后交给 LLM 解读，LLM 无权换牌
  if (!Array.isArray(input.spread) || input.spread.length !== 3) throw new Error('divine_invalid')
  const cards = input.spread.map((s) => {
    const { name, reversedFromName } = normalizeCardName(s?.name)
    return { name, reversed: s?.reversed === true || reversedFromName }
  })
  // 硬校验：牌名必须在 78 张全牌堆白名单内（不合法 → 502 重试），且三张互不相同
  if (cards.some((c) => !TAROT_DECK.includes(c.name))) throw new Error('divine_invalid')
  if (new Set(cards.map((c) => c.name)).size !== 3) throw new Error('divine_invalid')
  const raw = await chatJson(divinePrompt({ ...input, spread: cards }))
  const p = extractJson<{
    reading?: unknown
    advice?: unknown
    seed?: { keyword?: unknown; tones?: unknown; domains?: unknown; digest?: unknown }
  }>(raw.text)
  const reading = Array.isArray(p?.reading) ? p.reading.slice(0, 3).map((r) => clean(r, 200)) : []
  if (reading.length !== 3 || reading.some((r) => !r)) throw new Error('divine_invalid')
  const seedRaw = p?.seed || {}
  const seed: ProjectionAnchor = {
    tones: Array.isArray(seedRaw.tones) ? seedRaw.tones.map((t) => clean(t, 12)).filter(Boolean).slice(0, 6) : [],
    domains: Array.isArray(seedRaw.domains)
      ? seedRaw.domains
          .map((d) => clean(d, 16))
          .filter((d) => ['career', 'relationship', 'wealth', 'identity'].includes(d))
          .slice(0, 2)
      : [],
    digest: clean(seedRaw.digest, 220),
  }
  if (!seed.digest) throw new Error('divine_incomplete')
  const advice = clean(p?.advice, 100)
  return { reading, advice: advice || '先让牌面说话三秒，再做决定。', seed }
}

// ============ ② 剧本诠释：开局第一考由 LLM 直接生成（骨架库已退役） ============

export interface ScriptInput {
  age: number
  stage: string
  question?: string
  /** 主人公性别（开局第一幕自报采集——微信登录已拿不到性别；缺省 = 中性视角叙事） */
  gender?: 'male' | 'female'
  projectionSeed?: ProjectionAnchor
  /** 临近成熟的业力种子（重开局清算场景；常规开局为空） */
  pendingSeeds?: Array<{ plantedAge: number; kind: 'gift' | 'debt'; note: string; maturityAge: number }>
}

export interface ScriptResult {
  turningPointId: string
  title: string
  summary: string
  because: string
  description: string
  pitfall: boolean
  karmaSettle: boolean
  options: TurnOptionDef[]
}

function scriptPrompt(input: ScriptInput, issues: string[] = []): ChatMessage[] {
  const d = input.projectionSeed
  const seed = d
    ? `【路由标签】${(d.tones || []).join('、') || '未提取'}\n【倾向领域】${(d.domains || []).join('、') || '未提取'}\n【基调摘要】${d.digest || '未提供'}`
    : '（未提供投射锚点）'
  const question = input.question?.trim()
  const questionLine = question
    ? `\n你起局时想问命运的问题——第一道考题必须正面回应它（情境可具象化，冲突内核不许偏题，引用原问时必须保留原词，禁止擅自改写）：「${question}」`
    : ''
  // 性别视角：只影响情节取材的真实处境，全文输出统一第二人称「你」
  const genderLine =
    input.gender === 'male'
      ? '\n来访者是男性——第一幕的情节取材贴合男性在此阶段的真实处境与压力（禁止性别刻板印象，写活人而非标签）；全文所有展示文案一律用第二人称「你」，严禁切回第三人称「他」。'
      : input.gender === 'female'
        ? '\n来访者是女性——第一幕的情节取材贴合女性在此阶段的真实处境与压力（禁止性别刻板印象，写活人而非标签）；全文所有展示文案一律用第二人称「你」，严禁切回第三人称「她」。'
        : '\n未提供性别信息——情节保持中性视角，不得臆测或暗示性别；全文所有展示文案一律用第二人称「你」。'
  const dueSeeds = (input.pendingSeeds || []).filter((s) => s.maturityAge <= input.age)
  const seedLine = dueSeeds.length
    ? `\n注意：以下业力种子此刻成熟，这场开卷考需要围绕它们的兑现展开：\n${dueSeeds.map((s) => `- ${s.note}`).join('\n')}`
    : ''
  const retryNote = issues.length
    ? `\n【打回重写】上一稿存在以下问题，必须全部修正后重新输出：\n- ${issues.join('\n- ')}`
    : ''
  return [
    {
      role: 'system',
      content: `你是「命运剧场」的编剧，正在为来访者落下未来十年命运弧光的第一幕——它将正面切入此刻的困惑，定下整局基调。
【风格与取材铁律】
- 沉静、克制、贴近普通人的真实生活质感与现实刺痛感；禁止说教，禁止心理咨询/管理学教科书腔。
- 禁止日常琐事（加班/开会/刷手机），也严禁悬浮的霸总/资本商战桥段（尽调报告、巨额打款、拍卖落槌、深夜摩天楼灯火如筹码等——除非用户占问明确涉及资本投资）；优先写普通人真正会撞上的定方向级节点（正在推进的工作/项目、合作方或团队关系、去留与赛道取舍、已投入时间积蓄的抉择、亲密与家庭边界），收益与代价必须真实对等。
- 禁止硬塞伪文艺象征道具（旧硬币、怀表、褪色老照片等），可回响的细节必须自然长在事件本身里（如一句冷场、一份拖了两周没落地的方案、搭档突然提出的分歧）。
- 第一幕必须直接具象化【基调摘要】里的核心矛盾（把「当下盲区」与「惯性拉扯」放进同一个现实局面里），不要只抓一个孤立词另起炉灶。
来访者的投射底色（你刚刚抽牌照见的前提，第一幕必须长在这份底色上）：\n${seed}
所处阶段：${input.stage}（${input.age} 岁）——本阶段功课：${STAGE_THEMES[input.stage] || '重大抉择'}${genderLine}${questionLine}${seedLine}
要求：
- title：≤10 字的转折点标题（克制、贴近现实，不堆砌华丽修辞）
- summary：≤24 字的一句话概括（悬念式，不剧透选项）
- because：≤40 字，必须用第二人称「你」写清这一幕**因何而来**（前端会自动拼「因你而来 · 」前缀，请直接从「你问…」或具体处境起句，不要重复写「因你而来」，也禁止第三人称「他/她」；若引用占问必须保留原问核心词，点名投射底色里的具体矛盾，禁止「命运使然」式空话）
- description：80~130 字，第二人称「你」，具体、贴地、有画面感；在事件本身中埋 1~2 个可供数年后回响的真实细节
- 恰好 2~3 个选项，每个选项（没有绝对的“标准正确答案”，每条路都有真实得到与真实代价）：
  - text：≤26 字的第一人称可行动作
  - whisper：≤18 字的「潜意识低语」——选前在你耳边响起的内心声音（可能是怂恿、自我安慰或不安提醒，如「先忍一忍，别把关系弄僵」「现在不赌，后面就没机会了」），不带引号
  - mood 六选一：bold 押注激进 / safe 稳守规避 / invest 投资成长 / consume 消费享乐 / dodge 逃避拖延 / care 照护关系（各选项 mood 互不相同）
  - habitTag 八选一（该选项体现的应对惯性）：risk_averse / risk_seeking / sunk_cost / short_term / people_pleasing / avoidance / control / self_sacrifice
  - deltas：财富/健康/认知/幸福四维各 -16~16，总净值 -10~+10（禁止出现全面占便宜的完美选项，任何看似稳妥或善意的选择也必须付出对应维度的代价）
  - tag：≤8 字因果伏笔短语
  - warning：≤36 字，只写选择后仍悬而未决的具体隐患或代价细节，不预告好坏、不贴道德标签${retryNote}
严格输出 JSON：{"title","summary","because","description","options":[{"text","whisper","mood","habitTag","deltas":{"wealth","health","wisdom","happiness"},"tag","warning"}]}`,
    },
    {
      role: 'user',
      content: `请为 ${input.age} 岁（${input.stage}${input.gender === 'male' ? '，男' : input.gender === 'female' ? '，女' : ''}）的来访者落下第一幕。${question ? `\n起局占问：「${question}」` : ''}`,
    },
  ]
}

export async function generateScript(input: ScriptInput): Promise<ScriptResult> {
  let issues: string[] = []
  let accepted: { title: string; summary: string; because: string; description: string; options: TurnOptionDef[] } | undefined
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = await chatJson(scriptPrompt(input, issues))
    const p = extractJson<{
      title?: unknown
      summary?: unknown
      because?: unknown
      description?: unknown
      options?: Array<{ text?: unknown; mood?: unknown; habitTag?: unknown; deltas?: Record<string, unknown>; tag?: unknown; warning?: unknown }>
    }>(raw.text)
    if (!p || !Array.isArray(p.options) || p.options.length < 2 || p.options.length > 3) {
      throw new Error('script_invalid')
    }
    const options = normalizeTurnOptions(p.options as Array<Record<string, unknown>>)
    if (options.some((o) => !o.text || !o.tag)) throw new Error('script_invalid')
    const title = clean(p.title, 12) || '人生开卷第一考'
    // 开局无 visitedTitles / 无 stats：只校验 mood 互异（标题查重与生路铁律不适用）
    issues = validateTurn(title, options, {})
    accepted = {
      title,
      summary: clean(p.summary, 30) || title,
      because: clean(p.because, 60),
      description: clean(p.description, 220),
      options,
    }
    if (!issues.length) break
  }
  if (!accepted) throw new Error('script_invalid')
  repairTurn(accepted.options)
  return {
    turningPointId: `script_open_${Math.random().toString(36).slice(2, 9)}`,
    ...accepted,
    pitfall: false,
    karmaSettle: (input.pendingSeeds || []).some((s) => s.maturityAge <= input.age),
  }
}

// ============ 卡牌校验（终局铸卡共用） ============

function validateCards(raw: unknown, min = 3, max = 5): DeckCardDef[] {
  if (!Array.isArray(raw) || raw.length < min || raw.length > max)
    throw new Error('cards_invalid: ' + JSON.stringify(raw).slice(0, 200))
  const out: DeckCardDef[] = []
  const ids = new Set<string>()
  let weak = 0
  for (const item of raw) {
    const c = item as Partial<DeckCardDef>
    if (typeof c.name !== 'string' || !c.name.trim()) throw new Error('deck_invalid')
    if (typeof c.description !== 'string' || !c.description.trim()) throw new Error('deck_invalid')
    if (typeof c.cotInstruction !== 'string' || !c.cotInstruction.trim()) throw new Error('deck_invalid')
    const id = typeof c.id === 'string' && /^[a-z][a-z0-9_]*$/.test(c.id) && !ids.has(c.id)
      ? c.id
      : `llm_card_${out.length + 1}_${Math.random().toString(36).slice(2, 6)}`
    ids.add(id)
    const isWeakness = c.isWeakness === true && weak < 2
    if (isWeakness) weak += 1
    const affinities: Partial<Record<OptionMood, number>> = {}
    for (const mood of MOODS) {
      const v = Math.round(Number((c.affinities as Record<string, unknown>)?.[mood]))
      if (Number.isFinite(v)) affinities[mood] = Math.max(-2, Math.min(2, v))
    }
    out.push({
      id,
      name: c.name.trim().slice(0, 12),
      category: ['理性决策', '风险偏好', '系统思维', '认知偏差'].includes(c.category as string)
        ? (c.category as string)
        : '理性决策',
      description: c.description.trim().slice(0, 120),
      cotInstruction: c.cotInstruction.trim().slice(0, 200),
      isWeakness,
      evolvedName: isWeakness && typeof c.evolvedName === 'string' && c.evolvedName.trim()
        ? c.evolvedName.trim().slice(0, 12)
        : undefined,
      conflictWith: Array.isArray(c.conflictWith)
        ? c.conflictWith.filter((x): x is string => typeof x === 'string' && ids.has(x) && x !== id).slice(0, 2)
        : undefined,
      keywords: Array.isArray(c.keywords)
        ? c.keywords.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 6)
        : undefined,
      affinities,
    })
  }
  if (weak === 0) out[0].isWeakness = true
  return out
}

// ============ ⑤ 命运诊断书 ============

export interface HabitSummaryItem {
  tag: string
  count: number
  avgWeight: number
  /** 涉及回合的年龄与事件标题（供 LLM 引用具体路口） */
  ages?: number[]
  titles?: string[]
}

export interface DiagnosisInput {
  stage: string
  /** 用户开局占问（诊断书必须正面回应起局问题，形成首尾闭环） */
  question?: string
  endReason?: string
  /** 端上按四维均值算出的命形容词（epithet 白名单兜底锚点） */
  epithetHint?: string
  /** 惯性轨迹汇总（端上 HabitTracker 聚合） */
  habitSummary: HabitSummaryItem[]
  /** 逐回合人生轨迹（标题/因果来源/最终选择/思维链） */
  historyLog: Array<{ age: number; title: string; because?: string; decision: string; thought?: string }>
  /** 终局时仍未结算的业力种子（判词可提身后清算） */
  pendingSeeds?: Array<{ kind: 'gift' | 'debt'; note: string; plantedAge: number }>
}

export interface BoundaryDef {
  habitTag: HabitTag
  description: string
  severity: number
  /** 三段式失灵流程图短词（各 ≤6 字）：触发情境 → 惯性护盾 → 失灵代价 */
  trigger?: string
  shield?: string
  cost?: string
}

export interface DiagnosisResult {
  epithet: string
  lesson: string
  epitaph: string
  verdict: string
  /** 惯性轨迹解读（"为什么你总走到类似的局面"） */
  inertiaNote: string
  cognitiveBoundaries: BoundaryDef[]
}

const EPITHETS = ['潦倒', '孤独', '奔波', '圆满', '通透', '尚可', '平淡',
  '潦倒·通透', '孤独·通透', '奔波·通透']

function diagnosisPrompt(input: DiagnosisInput): ChatMessage[] {
  const history = input.historyLog
    .slice(-12)
    .map(
      (h) =>
        `- ${h.age}岁《${h.title}》：因「${h.because || '未记录'}」而面对，选了「${h.decision}」${
          h.thought ? `（${h.thought.slice(0, 60)}…）` : ''
        }`,
    )
    .join('\n')
  const habits = input.habitSummary.length
    ? input.habitSummary
        .slice(0, 4)
        .map(
          (s) =>
            `- ${s.tag}（${HABIT_LABEL[s.tag as HabitTag] || s.tag}）：命中 ${s.count} 次，平均强度 ${Number(
              s.avgWeight || 0,
            ).toFixed(2)}${s.titles?.length ? `，涉及路口：${s.titles.slice(0, 3).join('、')}` : ''}`,
        )
        .join('\n')
    : '（本局没有留下显著的惯性观测）'
  const seeds = input.pendingSeeds?.length
    ? input.pendingSeeds.map((s) => `- ${s.plantedAge}岁埋下（${s.kind === 'gift' ? '善种' : '旧账'}）：${s.note}`).join('\n')
    : '无'
  const questionLine = input.question?.trim()
    ? `\n【起局时 TA 问命运的问题（诊断书必须正面回应它，完成首尾闭环）】「${input.question.trim()}」`
    : ''
  return [
    {
      role: 'system',
      content: `你是「命运剧场」的执镜人。来访者刚走完一段命运推演（${input.stage}，终局：${input.endReason || '这一程走到终章'}）。你的职责不是算命打分，也不是心理说教——而是把一面安静而锋利的镜子递到 TA 面前，让 TA 自己看见：同样的考卷换了壳之后，自己是怎么一次次交出相似答卷的。${questionLine}
【反爹味铁律】
- 严禁心理咨询/鸡汤说教（「你之所以这样是因为你内心匮乏/缺乏安全感」「你要学会爱自己/拥抱变化」「建议你以后…」出现即降质）。
- 用**白描对照**替代总结陈词：把轨迹中两次真实的路口选择并排摆出来，让事实自己扎心。
【完整命运轨迹（旧→新）】
${history}
【惯性观测（客观选择统计）】
${habits}
【未兑现的伏笔（只可提未兑现，不得编造后续结局）】
${seeds}
要求：
- epithet：命形容词，从以下词中选一：潦倒 / 孤独 / 奔波 / 圆满 / 通透 / 尚可 / 平淡；若认知极高却潦倒/孤独/奔波收场，可用复合形容「潦倒·通透」「孤独·通透」「奔波·通透」（端上初判「${input.epithetHint || '平淡'}」，以你对轨迹的判断为准）
- lesson：命运课题 ≤75 字——正面回应起局占问，不居高临下教育人，写清下一次遇到类似路口前可以停下三秒看清什么
- epitaph：一句判语/墓志铭 ≤36 字（克制、锐利、有余味，适合印在分享底牌上让人心头一震）
- verdict：判词 ≤110 字——用白描串联 2 个真实路口的选择与代价，呈现命运如何被 TA 亲手写就；不补写未发生的事，不讲宿命空话
- inertiaNote：惯性轨迹解读 ≤90 字——并排指出 TA 在哪两个具体路口重复了同一种应对，回答「为什么换了场景却还是走到这里」
- cognitiveBoundaries：1~3 条认知边界，每条 { habitTag（八选一：${HABIT_TAGS.join('/')}）, trigger（≤6 字，触发情境，如「浮盈追保」）, shield（≤6 字，惯性护盾，如「这次不一样」）, cost（≤6 字，失灵代价，如「缓冲垫耗尽」）, description ≤75 字（白描句式：在 X 情境下你靠 A 护住了自己，但在 Y 路口这招反而让你付出了 Z 代价——Y 必须来自真实轨迹）, severity 0~1 }
红线：不透出终局岁数与任何分数；所有判断必须指回轨迹中的真实路口。
严格输出 JSON：{"epithet","lesson","epitaph","verdict","inertiaNote","cognitiveBoundaries":[{"habitTag","trigger","shield","cost","description","severity"}]}`,
    },
    { role: 'user', content: '请为这段刚落幕的命运写下诊断书。' },
  ]
}

export async function diagnoseFate(input: DiagnosisInput): Promise<DiagnosisResult> {
  const raw = await chatJson(diagnosisPrompt(input))
  const p = extractJson<{
    epithet?: unknown
    lesson?: unknown
    epitaph?: unknown
    verdict?: unknown
    inertiaNote?: unknown
    cognitiveBoundaries?: Array<{
      habitTag?: unknown
      trigger?: unknown
      shield?: unknown
      cost?: unknown
      description?: unknown
      severity?: unknown
    }>
  }>(raw.text)
  const lesson = clean(p?.lesson, 120)
  const verdict = clean(p?.verdict, 200)
  if (!lesson || !verdict) throw new Error('diagnosis_invalid')
  const epithetRaw = clean(p?.epithet, 8)
  const isDepletedEnding = /耗尽|归零/.test(input.endReason || '')
  const isCompound = epithetRaw.includes('·通透')
  const isHarsh = ['潦倒', '孤独', '奔波'].some((w) => epithetRaw.startsWith(w))
  const epithetAllowed =
    EPITHETS.includes(epithetRaw) &&
    (!isCompound || !!input.epithetHint?.includes('·通透')) &&
    (!isHarsh || isDepletedEnding || !!input.epithetHint && ['潦倒', '孤独', '奔波'].some((w) => input.epithetHint!.startsWith(w)))
  const epithet = epithetAllowed ? epithetRaw : input.epithetHint || '平淡'
  const boundaries: BoundaryDef[] = (Array.isArray(p?.cognitiveBoundaries) ? p.cognitiveBoundaries : [])
    .flatMap((b): BoundaryDef[] => {
      const habitTag = HABIT_TAGS.includes(b?.habitTag as HabitTag) ? (b.habitTag as HabitTag) : undefined
      const description = clean(b?.description, 120)
      if (!habitTag || !description) return []
      return [{
        habitTag,
        trigger: clean(b?.trigger, 10) || undefined,
        shield: clean(b?.shield, 10) || undefined,
        cost: clean(b?.cost, 10) || undefined,
        description,
        severity: Math.max(0, Math.min(1, Number(b?.severity) || 0)),
      }]
    })
    .sort((a, b) => b.severity - a.severity)
    .slice(0, 3)
  // 兜底：LLM 没给出合法边界时，从端上惯性观测的最高频标签推导一条（客观数据推导，非静态内容）
  if (!boundaries.length && input.habitSummary.length) {
    const top = input.habitSummary[0]
    const tag = (HABIT_TAGS.includes(top.tag as HabitTag) ? top.tag : 'control') as HabitTag
    boundaries.push({
      habitTag: tag,
      description: `这一世你在 ${top.count} 个路口重复落入同一种应对：${HABIT_LABEL[tag]}。它就是你此刻的认知边界。`,
      severity: Math.min(1, top.avgWeight || 0.6),
    })
  }
  if (!boundaries.length) throw new Error('diagnosis_invalid')
  return {
    epithet,
    lesson,
    epitaph: clean(p?.epitaph, 90),
    verdict,
    inertiaNote: clean(p?.inertiaNote, 160),
    cognitiveBoundaries: boundaries,
  }
}

// ============ ⑥ 铸卡：依诊断书指引铸造专属心智卡 ============

export interface ForgeInput {
  /** 命运诊断书（认知边界标注是铸卡的核心指引） */
  diagnosis: {
    epithet?: string
    lesson?: string
    verdict?: string
    inertiaNote?: string
    cognitiveBoundaries?: Array<{ habitTag?: string; description?: string }>
  }
  /** 人生轨迹摘要（卡面叙事可引用真实路口） */
  historyLog?: Array<{ age: number; title: string; decision: string }>
  /** 惯性观测汇总（TA 自己的选择暴露的思维惯性——铸卡以TA的真实选择为准，不是通用画像） */
  habitSummary?: HabitSummaryItem[]
  customMind?: string
}

function forgePrompt(input: ForgeInput): ChatMessage[] {
  const d = input.diagnosis || {}
  const bounds =
    Array.isArray(d.cognitiveBoundaries) && d.cognitiveBoundaries.length
      ? d.cognitiveBoundaries.map((b, i) => `${i + 1}. [${b.habitTag || '未知惯性'}] ${b.description || ''}`).join('\n')
      : '（诊断书未给出认知边界——请从课题与判词中提炼）'
  const history = (input.historyLog || [])
    .slice(-8)
    .map((h) => `${h.age}岁《${h.title}》：${h.decision}`)
    .join('；')
  const habits = input.habitSummary?.length
    ? `\n【TA 自己的选择暴露的惯性（铸卡的事实依据——心智模型由TA一路的选择确定，不是通用画像）】\n${input.habitSummary
        .slice(0, 4)
        .map(
          (s) =>
            `- ${s.tag}（${HABIT_LABEL[s.tag as HabitTag] || s.tag}）：在 ${s.count} 个路口被TA亲手选中，平均强度 ${Number(
              s.avgWeight || 0,
            ).toFixed(2)}`,
        )
        .join('\n')}`
    : ''
  const mind = input.customMind?.trim() ? `\n用户自述（尽量贴着TA的原话）：「${input.customMind.trim().slice(0, 120)}」` : ''
  return [
    {
      role: 'system',
      content: `你是「心智模型铸卡师」。玩家刚走完一段人生推演，命运诊断书已经照出TA的认知边界。请依诊断书指引，为TA铸 1~3 张专属心智卡——这不是通用知识卡，而是「复盘结晶」：每张卡都写着TA自身的盲区与破局点，由TA一路的真实选择确定，不是通用画像。
【命运诊断书】
- 命形容词：${d.epithet || '未记录'}
- 命运课题：${d.lesson || '未记录'}
- 惯性轨迹：${d.inertiaNote || '未记录'}
- 判词：${d.verdict || '未记录'}
- 认知边界（每张卡必须至少呼应其中一条）：\n${bounds}${history ? `\n【TA 走过的真实路口（卡面叙事可引用）】${history}` : ''}${habits}${mind}
要求：
- 1~3 张卡；每张卡 = 一个被照见的认知盲区（isWeakness=true，description 写清这个惯性怎么坑TA，要引用TA的真实路口）+ 对应的破局点（evolvedName = 升华后的高阶形态名，cotInstruction 写成第一人称的破局指令）
- id：英文蛇形且全局唯一；category 四选一：理性决策 / 风险偏好 / 系统思维 / 认知偏差
- name ≤12 字；description ≤120 字
- affinities：对六种选项气质的立场分 -2~2 整数（bold 押注激进 / safe 稳守规避 / invest 投资成长 / consume 消费享乐 / dodge 逃避拖延 / care 照护关系）；盲区与破局要在立场分里体现
- conflictWith：同时装备会打架的卡 id（可选，1~2 个）；keywords：中文关键词 3~6 个
严格输出 JSON 对象（不要数组、不要解释）：{"cards":[{"id","name","category","description","cotInstruction","isWeakness","evolvedName","conflictWith"?,"keywords"?,"affinities"?}]}`,
    },
    { role: 'user', content: '请依诊断书为TA铸成专属心智卡。' },
  ]
}

export async function forgeFromDiagnosis(input: ForgeInput): Promise<DeckCardDef[]> {
  const raw = await chatJson(forgePrompt(input))
  const parsed = extractJson<unknown>(raw.text)
  // 兼容两种形态：{"cards":[...]}（json_object 模式的标准输出）或裸数组
  const arr = Array.isArray(parsed) ? parsed : (parsed as { cards?: unknown } | null)?.cards
  return validateCards(arr, 1, 3)
}

// ============ ③ 转折点生成 ============

/** 各阶段的人生功课（PRD 初心：身份重构 × 厌恶驱动 × 系统搭建） */
const STAGE_THEMES: Record<string, string> = {
  青年探索: '身份与方向——我是谁、走哪条路、跟谁走',
  壮年攻坚: '承重与取舍——扛起责任、定下长期投入、在进退间拿捏分寸',
  中年转折: '转折与清算——旧路见顶，存量责任与新选择的拉扯',
  晚年沉淀: '传承与告别——留下什么，放下什么',
}

const STAT_LABEL: Record<string, string> = { wealth: '财富', health: '健康', wisdom: '认知', happiness: '幸福' }

/** 6 回合命运弧光的剧作节拍（让整局有起承转合，而不是 9 回合全程狗血高潮） */
function dramaticBeatFor(turnNo: number, totalTurns: number, finalTurn?: boolean): string {
  if (finalTurn || turnNo >= totalTurns) {
    return `【终章 · 第 ${turnNo}/${totalTurns} 幕：回答初心】这是整条命运弧光的最后一幕——摊开这一程的总账，必须正面回应来访者起局时问的那个问题，写出收束与余味。`
  }
  if (turnNo <= 2) {
    return `【第 ${turnNo}/${totalTurns} 幕：顺流与试探】承接前一步选择带来的真实余波；给一次顺着惯性能尝到甜头或暂时脱身的诱惑，让潜意识习惯自然浮出水面。`
  }
  if (turnNo === 3) {
    return `【第 ${turnNo}/${totalTurns} 幕：暗流收紧】早先埋下的细节开始发酵，原本以为“能兼顾”的局面开始索要真实代价——筹码、关系、精力或原则必须二选一。`
  }
  if (turnNo === 4) {
    return `【第 ${turnNo}/${totalTurns} 幕：镜面大考】命运把同一个核心议题换一副面孔推到面前，检验 TA 是继续沿着惯性滑行，还是亲手改写剧本。`
  }
  return `【第 ${turnNo}/${totalTurns} 幕：余波清算】前几年的抉择与回避集中回响，到了不得不正面承接后果或抓住最后窗口的时刻。`
}

function turnPrompt(input: TurnInput, issues: string[] = []): ChatMessage[] {
  const d = input.dimensions
  const dims = d
    ? `【路由标签】${(d.tones || []).join('、') || '未提取'}\n【倾向领域】${(d.domains || []).join('、') || '未提取'}\n【基调摘要】${d.digest || '未提供'}`
    : '（未提供投射锚点）'
  const handCards = input.deck.filter((c) => input.hand.includes(c.id))
  const deckDesc = handCards.length
    ? handCards.map((c) => `- 《${c.name}》${c.isWeakness ? '【执念/弱点】' : ''}：${c.cotInstruction}`).join('\n')
    : '（本局为初探局，尚未铸卡，以投射底色为准）'
  const tail = input.historyTail.length
    ? input.historyTail
        .slice(-4)
        .map((h) => `${h.age}岁${h.title ? `《${h.title}》` : ''}：${h.decision}`)
        .join(' → ')
    : '刚刚迈出第一步'
  const totalTurns = input.totalTurns || 6
  const turnNo = input.turnNo || Math.min(totalTurns, input.visitedTitles.length + 1)
  const beat = dramaticBeatFor(turnNo, totalTurns, input.finalTurn)
  const recentTitles = input.visitedTitles.slice(-8)

  // 单点聚焦机制：终局 > 绝境跌底 > 惯性大考 > 业力清算 > 暗面诱惑 > 常规推进
  const inertiaTag = HABIT_TAGS.includes(input.requireInertiaTrial as HabitTag)
    ? (input.requireInertiaTrial as HabitTag)
    : undefined
  const dueSeeds = input.seeds.filter(
    (s) => s.maturityAge <= input.age || (input.finalTurn === true && (input.totalTurns ? true : s.maturityAge <= 74)),
  )

  let focusDir: string
  if (input.finalTurn) {
    const seedPart = dueSeeds.length
      ? `\n同时将以下未竟伏笔一并收束兑现：\n${dueSeeds.map((s) => `- ${s.plantedAge}岁（${s.kind === 'gift' ? '善果' : '代价'}）：${s.note}`).join('\n')}`
      : ''
    focusDir = `【本回合唯一焦点：终局收束】这是最后一道路口——事件必须正面回应起局占问「${input.question?.trim() || '人生选择'}」，把一路走来的选择推向最终分晓。${seedPart}`
  } else if (input.crisisStat) {
    const statName = STAT_LABEL[input.crisisStat] || input.crisisStat
    focusDir = `【本回合唯一焦点：绝境跌底（${statName}见底）】来访者的【${statName}】刚刚跌到谷底（仅余 1 点）。请写一场贴合 TA 处境的真实谷底危机，必须给出至少一个「付出其他维度代价、但能把【${statName}】硬拉回来（该维 delta ≥ +8）」的绝境自救选项，绝不能写成必死局。`
  } else if (inertiaTag) {
    focusDir = `【本回合唯一焦点：惯性大考】来访者已反复落入同一种应对惯性：${inertiaTag}（${HABIT_LABEL[inertiaTag]}）。请出一场「换壳不换核」的考验：保留同样的心理拉扯与诱惑结构，但场景、人物与载体必须彻底换新（与起局问题精神共振，但绝不重复前面写过的同一件事/同一个账单）。选项中至少一条是该惯性的原样重演，至少一条是打破它的出口（出口必须付出真实的短期代价，不能免费变好）。`
  } else if (dueSeeds.length) {
    focusDir = `【本回合唯一焦点：业力清算】只聚焦以下到期伏笔的兑现（不叠加其他支线）：\n${dueSeeds
      .map((s) => `- ${s.plantedAge}岁埋下（${s.kind === 'gift' ? '当年成全/破局的善果' : '当年回避/冲动/过度消耗留下的旧账'}）：${s.note}`)
      .join('\n')}\n请用贴合当前年龄与最新处境的真实场景写清「当年埋下的因，多年后以意想不到的方式回来」，严禁套用「突然天降贵人」「莫名暴雷」等敷衍模板；且**必须核对上方已发生轨迹**：若玩家在后续回合已经平仓/降杠杆/离职/分手/止损，严禁假装旧仓位或旧关系依然存在，必须改写为符合最新事实的心理余波、踏空诱惑、机会成本或信用残响！`
  } else if (input.requirePitfall) {
    focusDir = `【本回合唯一焦点：暗面诱惑】命运借 TA 的盲区设下一场看似体面或诱人的局，选项中至少一条藏着隐秘代价。`
  } else {
    focusDir = `【本回合唯一焦点：命运推进】紧扣起局占问与近期选择的真实余波，推进下一幕冲突；不要硬塞无关的大灾大难，写“看似寻常却暗定此后数年的岔路口”。`
  }

  // 生路铁律：某维已见底（≤10）时，至少一个选项不得再扣减该维
  const lowStats = Object.entries(input.stats || {})
    .filter(([, v]) => Number.isFinite(v) && v <= 10)
    .map(([k]) => k)
  const survivalLine = lowStats.length
    ? `\n【生路铁律】当前${lowStats.map((k) => `【${STAT_LABEL[k] || k}】`).join('、')}已近见底：至少一个选项对这些维度 delta ≥ 0${input.crisisStat ? `（对【${STAT_LABEL[input.crisisStat]}】必须 ≥ +8）` : ''}，留一条真实的自救之路。`
    : ''
  const retryNote = issues.length
    ? `\n【打回重写】上一稿存在以下问题，必须全部修正：\n- ${issues.join('\n- ')}`
    : ''

  return [
    {
      role: 'system',
      content: `你是「命运剧场」的编剧，正在推进来访者未来十年的 6 幕命运弧光。
【核心原则】
1. 每一幕都必须紧扣 TA 起局问的问题（可跨切面展开，但内核始终围绕这个困惑推进，禁止偏题写泛化的职场/养老流水账）。
2. 【事实连续性铁律】必须严格尊重下方「已发生轨迹」中的最新事实：如果玩家先前已经平仓/降杠杆/止损/离职/分手，绝不能在后续回合假装旧仓位/旧岗位/旧关系依然存在，出现剧情穿帮即判定失败！
3. 沉静、克制、贴近普通人的真实生活质感与现实刺痛感；禁止日常琐事（加班/刷手机/买东西），也严禁悬浮的霸总/资本商战桥段（尽调报告、巨额打款、拍卖落槌、摩天楼灯火如筹码等，除非占问明确涉及资本投资）及伪文艺象征道具（旧硬币、怀表、褪色老照片等）；禁止无铺垫的狗血暴雷与说教腔。
4. 没有“标准答案”：每个选项都有真实得到与真实代价，绝不把 invest/care 写成无痛满分项。
${beat}
起局占问（整条命运弧光的灵魂锚点）：${input.question?.trim() || '未指定'}
投射底色：\n${dims}
此刻手牌：\n${deckDesc}
已发生轨迹（事实基线，后续剧情必须与最后一步状态完全自洽）：${tail}
近期伏笔（可自然呼应 1 条，勿生硬堆砌）：${input.causalTags.slice(-3).join('、') || '刚起步'}
已用标题（严禁重复或换皮复刻）：${recentTitles.join('、') || '无'}
${focusDir}${survivalLine}${retryNote}
要求：
- title：≤10 字的转折点标题（克制、贴近现实）
- summary：≤24 字的一句话概括（悬念式，不剧透选项）
- because：≤40 字，必须用第二人称「你」写清这一幕**因何而来**（前端会自动拼「因你而来 · 」前缀，勿重复写「因你而来」，禁止用第三人称「他/她」；点名具体前因：起局问题/近期选择/到期伏笔/惯性，禁止「命运使然」式空话）
- description：80~130 字，第二人称「你」，贴合 ${input.age} 岁的真实处境，在事件本身中埋 1~2 个可回响的细节
- 恰好 2~3 个选项，每个选项：
  - text：≤26 字的第一人称可行动作
  - whisper：≤18 字的「潜意识低语」——${handCards.length ? '用最活跃手牌的口吻在你选前低语怂恿或提醒' : '用内心隐秘念头的口吻在你选前低语怂恿或自我安慰'}（不带引号）
  - mood 六选一：bold / safe / invest / consume / dodge / care（各选项 mood 互不相同）
  - habitTag 八选一：risk_averse / risk_seeking / sunk_cost / short_term / people_pleasing / avoidance / control / self_sacrifice
  - deltas：财富/健康/认知/幸福四维即时变化，各 -16~16，总净值 -10~+10（禁止完美无代价选项）
  - tag：≤8 字因果伏笔短语
  - warning：≤36 字，只写选择后仍悬而未决的具体细节或隐蔽代价，不预告好坏、不贴善恶标签
严格输出 JSON：{"title","summary","because","description","pitfall":bool,"options":[{"text","whisper","mood","habitTag","deltas":{"wealth","health","wisdom","happiness"},"tag","warning"}]}`,
    },
    {
      role: 'user',
      content: `请为 ${input.age} 岁的来访者生成第 ${turnNo}/${totalTurns} 幕转折点。${input.question?.trim() ? `\n起局占问：「${input.question.trim()}」` : ''}`,
    },
  ]
}

function normalizeTurnOptions(raw: Array<Record<string, unknown>>): TurnOptionDef[] {
  return raw.map((o, i) => {
    const mood = MOODS.includes(o?.mood as OptionMood) ? (o.mood as OptionMood) : 'safe'
    const habitTag = HABIT_TAGS.includes(o?.habitTag as HabitTag) ? (o.habitTag as HabitTag) : undefined
    const dd = (o?.deltas || {}) as Record<string, unknown>
    return {
      id: `o${i + 1}`,
      text: clean(o?.text, 40),
      whisper: clean(o?.whisper, 30) || undefined,
      mood,
      habitTag,
      deltas: {
        wealth: clampDelta(dd.wealth),
        health: clampDelta(dd.health),
        wisdom: clampDelta(dd.wisdom),
        happiness: clampDelta(dd.happiness),
      },
      tag: clean(o?.tag, 10),
      warning: clean(o?.warning, 40) || undefined,
    }
  })
}

/** 生成后校验：标题查重 / mood 互异 / 生路铁律 / 绝境自救线——不满足则带着问题清单打回重写一次 */
function validateTurn(
  title: string,
  options: TurnOptionDef[],
  ctx: { visitedTitles?: string[]; stats?: TurnInput['stats']; crisisStat?: TurnInput['crisisStat'] },
): string[] {
  const issues: string[] = []
  if (ctx.visitedTitles?.includes(title)) issues.push(`标题《${title}》与已用过的转折点重复，必须换一个全新的标题`)
  const moodSet = new Set(options.map((o) => o.mood))
  if (moodSet.size !== options.length) issues.push('各选项的 mood 气质重复，必须互不相同')
  if (ctx.crisisStat && options.every((o) => o.deltas[ctx.crisisStat!] < 6)) {
    issues.push(`本回合为【${STAT_LABEL[ctx.crisisStat]}】绝境跌底自救节点，至少一个选项对该维度的 delta 必须 ≥ +8`)
  }
  for (const [k, v] of Object.entries(ctx.stats || {})) {
    if (Number.isFinite(v) && v <= 10 && options.every((o) => o.deltas[k as 'wealth'] < 0)) {
      issues.push(`【${STAT_LABEL[k] || k}】已近见底（${Math.round(Number(v))} 点），却没有一个选项保住它——至少一个选项对该属性的 delta 必须 ≥ 0`)
    }
  }
  return issues
}

/** 兜底修复（确定性，只放松不加害）：mood 去重；绝境维保底拉回；已见底属性至少一条保底 */
function repairTurn(options: TurnOptionDef[], stats?: TurnInput['stats'], crisisStat?: TurnInput['crisisStat']): void {
  const seen = new Set<OptionMood>()
  for (const o of options) {
    if (seen.has(o.mood)) {
      const spare = MOODS.find((m) => !seen.has(m))
      if (spare) o.mood = spare
    }
    seen.add(o.mood)
  }
  if (crisisStat && options.length && options.every((o) => o.deltas[crisisStat] < 6)) {
    const best = options.reduce((a, b) => (b.deltas[crisisStat] > a.deltas[crisisStat] ? b : a))
    best.deltas[crisisStat] = Math.max(8, best.deltas[crisisStat])
  }
  for (const [k, v] of Object.entries(stats || {})) {
    if (!Number.isFinite(v) || v > 10) continue
    const key = k as 'wealth'
    if (!options.every((o) => o.deltas[key] < 0)) continue
    const mildest = options.reduce((a, b) => (b.deltas[key] > a.deltas[key] ? b : a))
    mildest.deltas[key] = 0
  }
}

export async function generateTurn(input: TurnInput): Promise<TurnResultDef> {
  const dueSeeds = input.seeds.filter(
    (s) => s.maturityAge <= input.age || (input.finalTurn === true && (input.totalTurns ? true : s.maturityAge <= 74)),
  )
  let issues: string[] = []
  let accepted: { title: string; summary: string; because: string; description: string; pitfall: boolean; karmaSettle: boolean; crisisStat?: TurnInput['crisisStat']; options: TurnOptionDef[] } | undefined
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = await chatJson(turnPrompt(input, issues))
    const p = extractJson<{
      title?: unknown
      summary?: unknown
      because?: unknown
      description?: unknown
      pitfall?: unknown
      options?: Array<{ text?: unknown; whisper?: unknown; mood?: unknown; habitTag?: unknown; deltas?: Record<string, unknown>; tag?: unknown; warning?: unknown }>
    }>(raw.text)
    if (!p || !Array.isArray(p.options) || p.options.length < 2 || p.options.length > 3) {
      throw new Error('turn_invalid')
    }
    const options = normalizeTurnOptions(p.options as Array<Record<string, unknown>>)
    if (options.some((o) => !o.text || !o.tag)) throw new Error('turn_invalid')
    const title = clean(p.title, 12) || '命运的岔路口'
    issues = validateTurn(title, options, {
      visitedTitles: input.visitedTitles,
      stats: input.stats,
      crisisStat: input.crisisStat,
    })
    accepted = {
      title,
      summary: clean(p.summary, 30) || title,
      because: clean(p.because, 60),
      description: clean(p.description, 220),
      pitfall: !input.crisisStat && !input.requireInertiaTrial && dueSeeds.length === 0 && (p.pitfall === true || input.requirePitfall),
      karmaSettle: !input.crisisStat && (!input.requireInertiaTrial || input.finalTurn === true) && dueSeeds.length > 0,
      crisisStat: input.crisisStat,
      options,
    }
    if (!issues.length) break
  }
  if (!accepted) throw new Error('turn_invalid')
  // 两次仍未达标：确定性兜底修复（mood 互异 + 绝境/生路保底），不再重试以免拖垮 60s 上限
  repairTurn(accepted.options, input.stats, input.crisisStat)
  return {
    turningPointId: `llm_turn_${Math.random().toString(36).slice(2, 9)}`,
    ...accepted,
  }
}

// ============ ④ 思维链生成（凝练白描镜像，去爹味说教） ============

function chainPrompt(input: ChainInput): ChatMessage[] {
  const d = input.dimensions
  const dims = d?.digest ? `底色：${d.digest.slice(0, 50)}` : ''
  // 每回合只聚焦最活跃的 1 张主角卡（或互斥对），避免 3 张卡排排坐轮流说教
  const sortedCards = [...input.cards].sort((a, b) => Math.abs(b.score) - Math.abs(a.score))
  const spotlightCards = input.conflictPair
    ? sortedCards.filter((c) => input.conflictPair!.includes(c.name)).slice(0, 2)
    : sortedCards.slice(0, 1)
  const cardsDesc = spotlightCards
    .map((c) => {
      const stance = c.score > 0 ? `顺着这个选择(+${c.score})` : c.score < 0 ? `抗拒这个选择(${c.score})` : '旁观(0)'
      const evolved = c.evolvedName ? `（已破茧→${c.evolvedName}）` : c.isWeakness ? '（未破茧执念）' : ''
      return `- 《${c.name}》${evolved} ${stance}：${c.cotInstruction}`
    })
    .join('\n')
  const conflict = input.conflictPair
    ? `互斥卡《${input.conflictPair[0]}》与《${input.conflictPair[1]}》同时拉扯，写一句短促的内心撕裂感。`
    : ''
  const evolution = input.evolution
    ? `\n【破茧时刻】《${input.evolution.from}》因你亲手反抗惯性，升华成《${input.evolution.to}》——用 1 句极具仪式感的短句写下执念变武器的瞬间。`
    : ''
  const mirrorLine = input.priorSameHabit
    ? `\n必须自然融入一处对照：你在 ${input.priorSameHabit.age} 岁《${input.priorSameHabit.title}》时选过「${input.priorSameHabit.decision}」，今天换了一张考卷又伸出了同一只手。把这两幕并排白描出来即可，不要说教。`
    : input.brokeInertia
      ? `\n这次选择挣脱了旧惯性——用克制的笔触写出你迈出这一步时的不适与清醒。`
      : input.overusingHabit
        ? `\n你又一次顺手用了同一套应对——平静点出这份顺手背后暗中标好的价码。`
        : ''
  const blooms = input.karmaBlooms.length
    ? `\n以下旧日伏笔此刻回响（用 1 句话自然接进正文，不提数字）：\n${input.karmaBlooms
        .map((b) => `- ${b.plantedAge}岁埋下（${b.years}年前，${b.kind === 'gift' ? '善果' : '代价'}）：${b.note}`)
        .join('\n')}`
    : ''
  return [
    {
      role: 'system',
      content: `你是「命运剧场」的旁白。${dims}
你在【${input.age}岁 · ${input.title}】选择了：「${input.chosen.text}」（气质：${MOOD_LABEL[input.chosen.mood] || input.chosen.mood}）。
情境：${input.description}
${spotlightCards.length ? `此刻最响亮的内在声音：\n${cardsDesc}\n${conflict}` : '本局无手牌，不要虚构卡牌名称或投票。'}
${mirrorLine}${evolution}${blooms}
写作要求：
- 全文必须严格使用第二人称「你」，禁止切换成第三人称「他/她/TA」。
- 直接输出给玩家阅读的文学短章（110~170 字，2~3 个短自然段，用 \\n\\n 分隔）。
- **严禁泄露任何结构标签或写作规划词**：绝对禁止出现「第一段」「第二段」「落子瞬间：」「镜像：」「旧日回响：」「余味一句」「白描不评判」等提示词字样，必须全是流畅自然的正文！
- **严禁心理咨询/爹味说教**：禁止出现「你之所以这样是因为…」「你要学会…」「建议你…」；只写你接住了什么、交出了什么、以及旧日与当下的并排画面。
严格输出 JSON：{"chainOfThought":"纯正文，不含任何分段标题或标签","seedNote":"一句话记下此刻落进岁月里的伏笔（≤36字，不贴善恶标签）"}`,
    },
    { role: 'user', content: `请用第二人称「你」直接写下这一步落子后的短章正文。选择：「${input.chosen.text}」` },
  ]
}

export async function generateChain(input: ChainInput): Promise<ChainResult> {
  const raw = await chatJson(chainPrompt(input))
  const p = extractJson<{ chainOfThought?: unknown; seedNote?: unknown }>(raw.text)
  const chainOfThought = clean(p?.chainOfThought, 3000)
  if (!chainOfThought) throw new Error('chain_invalid')
  return { chainOfThought, seedNote: clean(p?.seedNote, 60) || '一颗种子落进了岁月里。' }
}
