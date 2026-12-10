import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { invalidateUserCaches } from '@/lib/cache'
import { rateLimit } from '@/lib/mind-index'
import { runWeeklyReview, runWeeklyStateSolo, runTrunkScan } from '@/lib/mind-llm'

export const runtime = 'nodejs'
export const maxDuration = 120

/** 本周一（北京时间，UTC+8）的 YYYY-MM-DD */
function beijingMonday(): string {
  const bj = new Date(Date.now() + 8 * 3600 * 1000)
  const d = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()))
  const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay()
  d.setUTCDate(d.getUTCDate() - (dow - 1))
  return d.toISOString().slice(0, 10)
}

/** 近三周起点（跨周扫描用），YYYY-MM-DD */
function recentSince(): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000 - 21 * 24 * 3600 * 1000)
  return d.toISOString().slice(0, 10)
}

const WEEK_START_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * POST /api/mind/review —— 周复盘会话（「3–5 分钟轻仪式」数据源，每次发日记后端上静默预热）
 * - 每周一条会话（userId+weekStart 唯一）：已存在则直接返回，不重跑 LLM（幂等，随时可回看/补做）
 * - 本周 DUST ≥2 篇 → 全量：①状态三行 + ②③高频雷达 + 联结链（快照回看用）+ Step2 星尘聚团（clusters，用户三选一，不再自动入树）
 * - 本周仅 1 篇 → 防挫败极简态：只生成状态白描，不硬凑雷达/聚团
 * - 0 篇 → 空会话
 * - 入树走既有 forge/commit（entryIds[] / MERGE），由端上用户确认后调用
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  if (!rateLimit(`mind:review:${userId}`, 12)) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 })
  }

  const weekStart = beijingMonday()

  // 会话幂等：本周已跑过 → 直接返回
  const existing = await prisma.mindWeeklyReview.findUnique({
    where: { userId_weekStart: { userId, weekStart } },
  })
  if (existing) {
    return NextResponse.json({ session: serializeSession(existing), reused: true })
  }

  const entries = await prisma.journalEntry.findMany({
    where: { userId, status: 'DUST', entryDate: { gte: weekStart } },
    select: { id: true, entryDate: true, summary: true, content: true },
    orderBy: { entryDate: 'asc' },
    take: 30,
  })

  const byId = new Map(entries.map((e) => [e.id, e]))
  const labelOf = (id: string) => byId.get(id)?.summary.slice(0, 16) ?? ''

  let state: unknown = null
  let radar: unknown = null
  let chains: unknown = []
  let clusters: unknown = []

  if (entries.length >= 2) {
    const nodes = await prisma.mindNode.findMany({
      where: { userId },
      select: { id: true, title: true, essence: true },
      orderBy: { updatedAt: 'desc' },
      take: 40,
    })
    const out = await runWeeklyReview({
      entries,
      nodes: nodes.map((n) => ({ id: n.id, title: n.title, essence: n.essence })),
    })
    if (!out) return NextResponse.json({ error: 'review_failed' }, { status: 502 })

    // 雷达补切片：点击人物/关键词即可读到本周原话
    const sampleOf = (ids: string[]) => ids.map((id) => (byId.get(id)?.content ?? '').replace(/\s+/g, ' ').slice(0, 48))
    radar = out.radar
      ? {
          people: out.radar.people.map((p) => ({ ...p, samples: sampleOf(p.entryIds) })),
          topics: out.radar.topics.map((t) => ({ ...t, samples: sampleOf(t.entryIds) })),
        }
      : null
    state = out.state
    chains = out.chains.map((c) => ({
      type: c.type,
      story: c.story,
      cause: c.cause,
      law: c.law,
      entries: c.entryIds.map((id) => ({ entryId: id, label: labelOf(id), date: byId.get(id)?.entryDate ?? '' })),
    }))
    clusters = out.clusters.map((c) => ({
      theme: c.theme,
      entryIds: c.entryIds,
      recommend: c.recommend,
      mergeTargetNodeId: c.mergeTargetNodeId ?? null,
      draft: c.draft,
      done: null as null | 'FORGED' | 'MERGED' | 'KEEP',
      entries: c.entryIds.map((id) => ({ entryId: id, label: labelOf(id), date: byId.get(id)?.entryDate ?? '' })),
    }))
  } else if (entries.length === 1) {
    // 防挫败：本周只写了 1 篇 → 极简状态白描
    const solo = await runWeeklyStateSolo({ entry: entries[0] })
    state = solo
  }

  // 阶段门控快照（数据密度）：TRUNK=累计日记≥15；ROOT=存在印证≥3 主星
  const [totalEntries, deepNodeCount] = await Promise.all([
    prisma.journalEntry.count({ where: { userId } }),
    prisma.mindNode.count({ where: { userId, evidenceCount: { gte: 3 } } }),
  ])
  const stage = deepNodeCount > 0 ? 'ROOT' : totalEntries >= 15 ? 'TRUNK' : 'LEAF'

  // 树干浮现期跨周扫描（④⑤⑥ 提案，随会话一次性给出，不落库）
  let trunk: { insights: Awaited<ReturnType<typeof runTrunkScan>> } | undefined
  if (totalEntries >= 15) {
    const [recentEntries, nodes] = await Promise.all([
      prisma.journalEntry.findMany({
        where: { userId, entryDate: { gte: recentSince() } },
        select: { id: true, entryDate: true, summary: true, content: true },
        orderBy: { entryDate: 'asc' },
        take: 40,
      }),
      prisma.mindNode.findMany({
        where: { userId },
        select: { id: true, title: true, essence: true },
        orderBy: { updatedAt: 'desc' },
        take: 40,
      }),
    ])
    const insights = await runTrunkScan({
      entries: recentEntries,
      nodes: nodes.map((n) => ({ id: n.id, title: n.title, essence: n.essence })),
    })
    if (insights.length > 0) trunk = { insights }
  }

  const session = await prisma.mindWeeklyReview.create({
    data: {
      userId,
      weekStart,
      stage,
      doneSteps: [],
      stateJson: (state ?? undefined) as object | undefined,
      radarJson: (radar ?? undefined) as object | undefined,
      chainsJson: (chains ?? undefined) as object | undefined,
      clustersJson: (clusters ?? undefined) as object | undefined,
      microActions: [],
    },
  })

  const total = await prisma.journalEntry.count({ where: { userId } })
  return NextResponse.json({
    session: {
      ...serializeSession(session),
      totalEntries: total,
      ...(trunk ? { trunk } : {}),
    },
    reused: false,
  })
}

/**
 * PATCH /api/mind/review —— 「先收好」：按步保存已操作内容（可随时退出，零心理负担）
 * body: { weekStart?, doneSteps?, stateEdited?, microAction?, clusterDone? }
 */
export async function PATCH(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  if (!rateLimit(`mind:review-save:${userId}`, 30)) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 })
  }

  const body = (await req.json().catch(() => ({}))) as {
    weekStart?: string
    doneSteps?: string[]
    stateEdited?: { mind?: string; heart?: string; body?: string }
    microAction?: { key: string; action: string }
    clusterDone?: { theme: string; action: 'FORGED' | 'MERGED' | 'KEEP' }
  }

  const weekStart =
    body.weekStart && WEEK_START_RE.test(body.weekStart) ? body.weekStart : beijingMonday()

  const session = await prisma.mindWeeklyReview.findUnique({
    where: { userId_weekStart: { userId, weekStart } },
  })
  if (!session) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const data: Parameters<typeof prisma.mindWeeklyReview.update>[0]['data'] = {}

  if (body.doneSteps) {
    const steps = new Set([...session.doneSteps, ...body.doneSteps.filter((s) => ['outline', 'dust'].includes(s))])
    data.doneSteps = [...steps]
  }
  if (body.stateEdited) {
    const base = (session.stateJson ?? {}) as Record<string, unknown>
    data.stateJson = {
      ...base,
      mind: typeof body.stateEdited.mind === 'string' ? body.stateEdited.mind.slice(0, 40) : base.mind,
      heart: typeof body.stateEdited.heart === 'string' ? body.stateEdited.heart.slice(0, 40) : base.heart,
      body: typeof body.stateEdited.body === 'string' ? body.stateEdited.body.slice(0, 40) : base.body,
      edited: true,
    } as Prisma.InputJsonValue
  }
  if (body.microAction && body.microAction.key && body.microAction.action) {
    const list = Array.isArray(session.microActions) ? (session.microActions as unknown[]) : []
    data.microActions = [
      ...list,
      { key: String(body.microAction.key).slice(0, 40), action: String(body.microAction.action).slice(0, 60), createdAt: new Date().toISOString() },
    ] as Prisma.InputJsonValue
  }
  if (body.clusterDone && body.clusterDone.theme) {
    const list = Array.isArray(session.clustersJson) ? (session.clustersJson as Record<string, unknown>[]) : []
    data.clustersJson = list.map((c) =>
      c.theme === body.clusterDone!.theme
        ? { ...c, done: body.clusterDone!.action }
        : c,
    ) as Prisma.InputJsonValue
  }

  const updated = await prisma.mindWeeklyReview.update({ where: { id: session.id }, data })
  return NextResponse.json({ session: serializeSession(updated) })
}

function serializeSession(s: {
  id: string
  weekStart: string
  stage: string
  doneSteps: string[]
  stateJson: unknown
  radarJson: unknown
  chainsJson: unknown
  clustersJson: unknown
  microActions: unknown
  updatedAt: Date
}) {
  return {
    id: s.id,
    weekStart: s.weekStart,
    stage: s.stage,
    doneSteps: s.doneSteps,
    state: s.stateJson ?? null,
    radar: s.radarJson ?? null,
    chains: s.chainsJson ?? [],
    clusters: s.clustersJson ?? [],
    microActions: s.microActions ?? [],
    updatedAt: s.updatedAt,
  }
}
