import { randomUUID } from 'node:crypto'
import type { ChainInput, DeckCardDef, HabitTag, OptionMood } from './game-llm'

const keys = ['wealth', 'health', 'wisdom', 'happiness'] as const
const labels = { wealth: '财富', health: '健康', wisdom: '认知', happiness: '幸福' }
type Stats = Record<(typeof keys)[number], number>
type StatKey = (typeof keys)[number]
type Card = DeckCardDef & { conflictWith?: string[] }
type Option = {
  id: string; text: string; mood: OptionMood; habitTag?: HabitTag; deltas: Stats; tag: string
  warning?: string; whisper?: string
}
type Seed = {
  id: string; plantedAge: number; kind: 'gift' | 'debt'; intention: 'abundance' | 'scarcity'
  note: string; maturityAge: number; status: 'pending' | 'bloomed'
  originTurnId?: string; originOptionId?: string; resolvedTurnId?: string; warning?: string
  /** 回响命中维：播种时按伏笔内容定向（钱债打财富、情债打幸福），保证因果可学习 */
  primary?: 'wealth' | 'happiness'
}
export type Pending = {
  turningPointId: string; title: string; description: string; summary?: string; because?: string
  options: Option[]; pickedOptionId?: string; pitfall?: boolean; karmaSettle?: boolean; seedIds?: string[]
  /** 惯性大考回合：本回合考题由端上 HabitTracker 惯性信号驱动（结算时登记 inertiaTrials 供节流） */
  inertiaTrial?: boolean
  /** 惯性大考正在考验的目标惯性标签（用于判定是否打破惯性） */
  inertiaTag?: HabitTag
  /** 绝境跌底回合：某维首次触底时触发的高代价自救节点 */
  crisisStat?: StatKey
}
type Result = {
  eventTitle: string; eventDescription: string; chosenOptionId: string; optionTexts: Array<{ id: string; text: string }>
  activatedCardIds: string[]; chainOfThought: string; because?: string; finalDecision: string
  statDeltas: Stats; newCausalTag: string; isDeadOrEnded: boolean; innerConflict: boolean
  evolution?: string; karmaPlanted: boolean
  /** 本次选择的影响（选项基准 × 立场修正 − 内耗），与 statDeltas 的差值即业力回响 */
  choiceDeltas: Stats
  /** 业力回响（到期种子爆发）；旧档无此字段 */
  karmaDeltas?: Stats
  /** 逐颗回响明细（供结算页拆分展示「你的选择 vs 旧账」） */
  karmaBlooms?: Array<{ years: number; plantedAge: number; kind: 'gift' | 'debt'; note: string; primary: 'wealth' | 'happiness'; amount: number }>
  /** 本回合首次触发某维触底缓冲（下回合将进入绝境反击） */
  crisisTriggered?: StatKey
}
type History = {
  turningPointId: string; age?: number; eventTitle?: string; decision?: string
  thoughtProcess: string; settlement?: Result; requestId?: string
  narration?: ChainInput; narrated?: boolean; crisisStat?: StatKey
}
export type GameRun = {
  managed?: true; runId?: string; age: number; stage: string; ended: boolean; endReason?: string
  profile: { question?: string; customCards?: Card[]; spread?: Array<{ reversed?: boolean }>; dimensions?: ChainInput['dimensions'] }
  stats: Stats; deck: string[]; hand: string[]; seeds: Seed[]; evolved?: Record<string, string>
  /** 未升华弱点卡的累计反抗次数（确定性进化，替代 35% 随机掷骰） */
  weakResistCounts?: Record<string, number>
  visitedEvents?: string[]; causalTags?: string[]; habitHistory?: Array<{ age?: number; turningPointId?: string; tag?: string; weight?: number; source?: string }>; historyLog: History[]
  /** 已触发过的惯性大考（结算时登记；端上 detectInertiaTrial 据此节流，旧档无此字段） */
  inertiaTrials?: Array<{ age: number; turn: number; stage: string; tag: HabitTag }>
  /** 绝境跌底保护：是否已用过一次触底缓冲 / 下一回合待处理的触底维度 */
  crisisUsed?: boolean
  crisisStat?: StatKey
  /** 新版 6 回合命运弧光总回合数（旧档缺省，回退 75 岁终局口径） */
  maxTurns?: number
  pending?: Pending; stepYears?: number; diagnosis?: unknown; cardsForged?: boolean
}

const moods: OptionMood[] = ['bold', 'safe', 'invest', 'consume', 'dodge', 'care']
const inferred: Record<OptionMood, HabitTag> = {
  bold: 'risk_seeking', safe: 'risk_averse', invest: 'sunk_cost', consume: 'short_term',
  dodge: 'avoidance', care: 'people_pleasing',
}

/** 钱债关键词：伏笔里出现财务/交易类字眼 → 回响命中财富，其余（关系/信任/权力/心境）命中幸福 */
const WEALTH_HINT =
  /(钱|现金|资金|存款|积蓄|收入|薪资|工资|薪酬|债|股份|股权|回购|稀释|抵押|贷款|借贷|融资|投资|破产|清偿|担保|赔偿|亏损|浮亏|浮盈|成本|价格|拍卖|税|预算|评估|保证金|平仓|强平|追保|杠杆|仓位|行情|指数|基金|股票|炒股|账户|资产|套牢|抄底|止损|本金|收益|买房|首付|房贷|裁员|降薪)/

/** 伏笔内容 → 回响命中维（播种时定向并存入 seed.primary，结算不再掷骰，因果可学习） */
function bloomPrimaryOf(text: string): 'wealth' | 'happiness' {
  return WEALTH_HINT.test(text) ? 'wealth' : 'happiness'
}

export function validPending(turn: Pending | undefined): turn is Pending {
  return !!turn && typeof turn.turningPointId === 'string' && !!turn.turningPointId &&
    typeof turn.title === 'string' && typeof turn.description === 'string' &&
    Array.isArray(turn.options) && turn.options.length >= 2 && turn.options.length <= 3 &&
    new Set(turn.options.map((o) => o?.id)).size === turn.options.length &&
    turn.options.every((o) => o && typeof o.id === 'string' && !!o.id && typeof o.text === 'string' &&
      typeof o.tag === 'string' && moods.includes(o.mood) &&
      keys.every((k) => Number.isFinite(o.deltas?.[k]) && Math.abs(o.deltas[k]) <= 20))
}

export function isFinalTurn(run: GameRun): boolean {
  if (typeof run.maxTurns === 'number' && run.maxTurns > 0) {
    return run.historyLog.length + 1 >= run.maxTurns
  }
  return run.age + (run.stepYears || 7) >= 75
}

export function dueSeeds(run: GameRun): Seed[] {
  // 终局清算：最后一回合将剩余未兑现种子一并成熟（至多 3 颗，保持叙事聚焦）
  const finalTurn = isFinalTurn(run)
  const due = run.seeds.filter((s) => s.status === 'pending' &&
    (s.maturityAge <= run.age || (finalTurn && (run.maxTurns ? true : s.maturityAge <= 74))))
  return due.sort((a, b) => a.plantedAge - b.plantedAge).slice(0, finalTurn ? 3 : 2)
}

export function attachSeeds(run: GameRun, turn: Pending): Pending {
  const finalTurn = isFinalTurn(run)
  const crisisStat = run.crisisStat ?? turn.crisisStat
  // 优先级：终局收束 > 绝境跌底 > 惯性大考 > 业力清算；惯性大考/绝境回合暂延到期种子，留给下一幕兑现
  const deferSeeds = !finalTurn && (!!crisisStat || turn.inertiaTrial === true)
  const seedIds = deferSeeds ? [] : dueSeeds(run).map((s) => s.id)
  return {
    ...turn,
    seedIds,
    karmaSettle: seedIds.length > 0,
    pitfall: seedIds.length || crisisStat || turn.inertiaTrial ? false : turn.pitfall,
    crisisStat,
  }
}

/** Commits a single choice to a private copy, with all mechanics independent of narration. */
export function settleRun(run: GameRun, option: Option, requestId: string, random = Math.random) {
  const next = structuredClone(run)
  const pending = next.pending!
  const { historyLog: _history, ...before } = next
  const checkpoint = structuredClone(before)
  const cards = new Map((next.profile.customCards || []).map((card) => [card.id, card]))
  const evolved = next.evolved ??= {}
  const resistCounts = next.weakResistCounts ??= {}
  const stance = next.hand.flatMap((id) => {
    const card = cards.get(id)
    if (!card) return []
    const value = card.affinities?.[option.mood] ?? 0
    return [{ card, score: Number.isFinite(value) ? Math.max(-2, Math.min(2, value)) : 0 }]
  })
  const activated = stance.filter((s) => Math.abs(s.score) >= 1).sort((a, b) => Math.abs(b.score) - Math.abs(a.score)).slice(0, 3)
  if (!activated.length && stance.length) activated.push({ ...stance[0], score: 0 })
  const supporters = activated.filter((s) => s.score > 0)
  const resistors = activated.filter((s) => s.score < 0)
  const weak = (s: (typeof stance)[number]) => s.card.isWeakness && !evolved[s.card.id]
  const weakResist = resistors.filter(weak)
  const weakSupport = supporters.filter(weak)
  const habitTag = option.habitTag || inferred[option.mood]

  // ---- 统一发心与惯性模型（废除 invest/care=善种 的静态道德题；核心看是否打破惯性 vs 过犹不及） ----
  const priorHabits = Array.isArray(next.habitHistory) ? next.habitHistory : []
  const priorSame = priorHabits.filter((h) => h?.tag === habitTag)
  const lastHabit = priorHabits[priorHabits.length - 1]?.tag
  const isStreak = lastHabit === habitTag
  const overusingHabit = priorSame.length >= 2 || isStreak
  const brokeInertia = (pending.inertiaTrial === true && !!pending.inertiaTag && habitTag !== pending.inertiaTag) || weakResist.length > 0
  const netDelta = option.deltas.wealth + option.deltas.health + option.deltas.wisdom + option.deltas.happiness
  const consciousTradeoff = option.deltas.wisdom >= 4 && (option.deltas.wealth < 0 || option.deltas.health < 0 || option.deltas.happiness < 0)
  // 赌博/透支认知/高损盲冲/逃避享乐，即使首次出现也算匮乏发心 → 埋下旧账，避免“全仓加杠杆/咬牙追保”变善种爆+20幸福
  const recklessOrEscape =
    option.deltas.wisdom < 0 ||
    netDelta <= -8 ||
    (option.deltas.wisdom <= 0 && (option.mood === 'consume' || option.mood === 'dodge' || option.mood === 'bold'))
  const intention: 'abundance' | 'scarcity' =
    weakSupport.length > 0 ? 'scarcity'
      : brokeInertia && option.deltas.wisdom >= 0 ? 'abundance'
      : overusingHabit ? 'scarcity'
      : recklessOrEscape ? 'scarcity'
      : supporters.length > 0 ? 'abundance'
      : consciousTradeoff ? 'abundance'
      : 'abundance'

  // 回溯最近一次落入同一惯性的历史节点（供思维链做「白描镜像」并排对照）
  const priorSameObs = priorSame[priorSame.length - 1]
  const priorSameEntry = priorSameObs?.turningPointId
    ? next.historyLog.find((h) => h.turningPointId === priorSameObs.turningPointId)
    : undefined
  const priorSameHabit = priorSameEntry && priorSameEntry.eventTitle && priorSameEntry.decision
    ? { age: priorSameEntry.age ?? priorSameObs?.age ?? next.age, title: priorSameEntry.eventTitle, decision: priorSameEntry.decision }
    : undefined

  let conflictPair: [string, string] | undefined
  outer: for (const [i, { card: a }] of activated.entries()) {
    for (const { card: b } of activated.slice(i + 1)) {
      if (a.conflictWith?.includes(b.id) || b.conflictWith?.includes(a.id)) {
        conflictPair = [a.name, b.name]
        break outer
      }
    }
  }

  // ---- 确定性进化（取消 35% 盲抽）：惯性大考中反抗弱点卡 100% 升华，或累计强反抗 2 次 100% 升华 ----
  let evolving: Card | undefined
  for (const r of weakResist) {
    resistCounts[r.card.id] = (resistCounts[r.card.id] || 0) + 1
    if (!evolving && ((pending.inertiaTrial && r.score <= -1) || (r.score <= -2 && resistCounts[r.card.id] >= 2))) {
      evolving = r.card
    }
  }
  const evolution = evolving ? { from: evolving.name, to: evolving.evolvedName || evolving.name } : undefined
  if (evolving && evolution) evolved[evolving.id] = evolution.to

  const net = supporters.length - resistors.length
  const scale = (v: number) => Math.round(v * (v > 0
    ? net > 0 ? 1 + 0.12 * Math.min(net, 3) : 1 - 0.1 * Math.min(-net, 2)
    : net > 0 ? 1 - 0.08 * Math.min(net, 2) : 1 + 0.15 * Math.min(-net, 3)))
  const choiceDeltas = Object.fromEntries(keys.map((k) => [k, scale(option.deltas[k])])) as Stats
  choiceDeltas.happiness -= 3 * weakResist.length + (conflictPair ? 6 : 0)
  // 中间状态：选项结算后、业力回响前——怜悯规则的判定基准（选项本身已把某维压到见底时，回响不再补刀）
  const afterChoice = Object.fromEntries(keys.map((k) => [k, next.stats[k] + choiceDeltas[k]])) as Stats
  const selected = dueSeeds(next).filter((seed) => !Array.isArray(pending.seedIds) || pending.seedIds.includes(seed.id))
  const karmaDeltas: Stats = { wealth: 0, health: 0, wisdom: 0, happiness: 0 }
  const blooms: NonNullable<Result['karmaBlooms']> = []
  // 单回合回响预算：负向总伤 ≤ 20、正向总益 ≤ 20；第二颗起衰减 50%
  let negBudget = 20
  let posBudget = 20
  for (const [i, seed] of selected.entries()) {
    const decay = i === 0 ? 1 : 0.5
    const years = Math.max(2, next.age - seed.plantedAge)
    const multiplier = (1 + years / 10) * (seed.intention === 'abundance' ? 1.35 : 1.2) * (0.92 + random() * 0.35)
    // 命中维由伏笔内容定向（钱债打财富、情债打幸福）；怜悯规则：该维已 ≤5 时改打另一维
    const wanted = seed.primary ?? bloomPrimaryOf(seed.warning || seed.note)
    const other = wanted === 'wealth' ? 'happiness' : 'wealth'
    const primary = afterChoice[wanted] <= 5 && afterChoice[other] > 5 ? other : wanted
    if (seed.kind === 'gift') {
      const gain = Math.min(posBudget, Math.max(0, Math.min(20, Math.round(11 * multiplier * decay))))
      posBudget -= gain
      karmaDeltas[primary] += gain
      karmaDeltas.wisdom += Math.round((3 + random() * 3) * decay)
      blooms.push({ years, plantedAge: seed.plantedAge, kind: seed.kind, note: seed.note, primary, amount: gain })
    } else {
      const hit = Math.min(negBudget, Math.max(0, Math.min(20, Math.round(10 * multiplier * decay))))
      negBudget -= hit
      karmaDeltas[primary] -= hit
      const extra = Math.min(3, negBudget)
      negBudget -= extra
      karmaDeltas.happiness -= extra
      blooms.push({ years, plantedAge: seed.plantedAge, kind: seed.kind, note: seed.note, primary, amount: hit })
    }
    seed.status = 'bloomed'
    seed.resolvedTurnId = pending.turningPointId
  }
  const deltas = Object.fromEntries(keys.map((k) => [k, choiceDeltas[k] + karmaDeltas[k]])) as Stats
  for (const k of keys) next.stats[k] = Math.max(0, Math.min(100, Math.round(next.stats[k] + deltas[k])))
  const step = next.stepYears || (next.maxTurns ? 2 : 7)
  const warning = typeof option.warning === 'string' && option.warning.trim()
    ? option.warning.trim().slice(0, 40) : `此刻，「${option.tag}」还没有后续。`
  // 业力善恶统一由「是否打破惯性 / 是否落入惯性重复或透支赌博 / 发心」决定，而非 mood 道德标签
  const kind: 'gift' | 'debt' =
    brokeInertia && option.deltas.wisdom >= 0 ? 'gift'
      : (weakSupport.length > 0 || overusingHabit || recklessOrEscape) ? 'debt'
      : intention === 'abundance' ? 'gift' : 'debt'
  // 6 回合弧光中，前两幕种子延迟 3 幕成熟（留出第 3/4 幕给惯性大考与剧情推进，避免每回合都是业力清算）
  const maturityAge = next.maxTurns
    ? next.age + step * (next.historyLog.length <= 1 ? 3 : 2)
    : Math.min(74, next.age + step + 4 + Math.floor(random() * 9))
  next.seeds.push({ id: randomUUID(), originTurnId: pending.turningPointId, originOptionId: option.id,
    plantedAge: next.age, kind, intention, note: `在「${pending.title}」选择了「${option.text}」。伏笔：${warning}`, warning,
    primary: bloomPrimaryOf(warning), maturityAge, status: 'pending' })
  ;(next.habitHistory ??= []).push({ age: next.age, turningPointId: pending.turningPointId,
    tag: habitTag, weight: intention === 'scarcity' ? 1 : 0.6, source: 'mood' })
  if (pending.inertiaTrial) {
    ;(next.inertiaTrials ??= []).push({ age: next.age, turn: next.historyLog.length, stage: next.stage, tag: pending.inertiaTag || habitTag })
  }
  ;(next.causalTags ??= []).push(option.tag)
  ;(next.visitedEvents ??= []).push(pending.turningPointId)
  const age = next.age
  const handCardIds = [...next.hand]
  next.age += step
  next.stage = next.age < 30 ? '青年探索' : next.age < 40 ? '壮年攻坚' : next.age < 50 ? '中年转折' : '晚年沉淀'

  const completedTurns = next.historyLog.length + 1
  const reachedEnd = typeof next.maxTurns === 'number' && next.maxTurns > 0
    ? completedTurns >= next.maxTurns
    : next.age >= 75
  const depleted = keys.find((k) => next.stats[k] <= 0)
  let crisisTriggered: StatKey | undefined
  if (depleted && !reachedEnd && !next.crisisUsed) {
    // 绝境跌底保护：首次某维归零不直接烂尾谢幕，压到 1 点并把下回合变成绝境自救节点
    next.stats[depleted] = 1
    next.crisisUsed = true
    next.crisisStat = depleted
    crisisTriggered = depleted
  } else {
    delete next.crisisStat
  }
  next.ended = reachedEnd || (!!depleted && !crisisTriggered)
  if (next.ended) {
    next.endReason = reachedEnd
      ? (next.maxTurns ? '这一程命运已走到终章' : '人生终点')
      : `${labels[depleted!]}耗尽，这一程提前收束`
  }

  const pool = [...next.deck]
  for (const id of next.deck) if (cards.get(id)?.isWeakness && !evolved[id]) {
    pool.push(id)
    if (next.profile.spread?.[1]?.reversed) pool.push(id)
  }
  next.hand = []
  while (next.hand.length < 3 && pool.length) next.hand.push(pool.splice(Math.floor(random() * pool.length), 1)[0])
  delete next.pending
  const result: Result = { eventTitle: pending.title, eventDescription: pending.description,
    chosenOptionId: option.id, optionTexts: pending.options.map((o) => ({ id: o.id, text: o.text })),
    activatedCardIds: activated.map((s) => s.card.id),
    chainOfThought: `你选择了「${option.text}」。${blooms.length ? `这次抉择也承接了 ${blooms.length} 段过往的回响。` : ''}`,
    because: pending.because, finalDecision: option.text, statDeltas: deltas, choiceDeltas,
    karmaDeltas: blooms.length ? karmaDeltas : undefined, karmaBlooms: blooms.length ? blooms : undefined,
    newCausalTag: option.tag,
    isDeadOrEnded: next.ended, innerConflict: !!conflictPair,
    evolution: evolution ? `《${evolution.from}》进化为《${evolution.to}》` : undefined,
    karmaPlanted: true,
    crisisTriggered }
  const narration: ChainInput = { age, title: pending.title, description: pending.description, chosen: option,
    cards: stance.map(({ card, score }) => ({ id: card.id, name: card.name, cotInstruction: card.cotInstruction,
      isWeakness: !!card.isWeakness, evolvedName: checkpoint.evolved?.[card.id], score })),
    conflictPair, intention, evolution, dimensions: next.profile.dimensions, habitTag,
    question: next.profile.question, priorSameHabit, brokeInertia, overusingHabit,
    karmaBlooms: blooms }
  const entry = { turningPointId: pending.turningPointId, age, eventTitle: result.eventTitle, because: pending.because,
    pitfall: pending.pitfall, crisisStat: pending.crisisStat,
    options: pending.options.map((o) => ({ id: o.id, text: o.text })),
    chosenOptionId: option.id, handCardIds,
    activatedCardIds: result.activatedCardIds, thoughtProcess: result.chainOfThought, decision: option.text,
    statDeltas: deltas, newCausalTag: option.tag, innerConflict: result.innerConflict, evolution: result.evolution,
    karmaBloom: blooms.length ? `因果回响 ×${blooms.length}` : undefined, checkpoint, settlement: result, narration, requestId }
  next.historyLog.push(entry)
  return { state: next, result }
}
