import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { invalidateUserCaches } from '@/lib/cache'
import { rateLimit } from '@/lib/mind-index'
import { runForgeScan } from '@/lib/mind-llm'

export const runtime = 'nodejs'
export const maxDuration = 60

interface CommitBody {
  mode?: string
  sourceType?: string
  entryId?: string
  cardId?: string | null
  userCardId?: string | null
  title?: string
  essence?: string
  feelingCue?: string
  cluster?: string
  boundaries?: string[]
  entrySlice?: { intention?: string; action?: string; shift?: string; excerpt?: string }
  /// 多日记合一（周复盘 Step2 星尘收拢）：与 entryId 合并去重后一起挂到节点上
  entryIds?: string[]
  /// 认知类型（抽象化层级）：树干提案 PATTERN/STRENGTH_INTEREST，根系深挖 BELIEF/WISH；缺省 COGNITION
  nodeKind?: string
  targetNodeId?: string | null
  /// 书卡 MERGE 降级为 CREATE 时，用于合成连向目标节点的边理由
  mergeReason?: string
  /// 一键直铸：服务端组装默认草稿（按卡片内容）并就地跑归位扫描，客户端零预请求
  autoScan?: boolean
  edges?: { targetNodeId?: string; direction?: string; relation?: string; reason?: string }[]
}

const RELATIONS = ['SIMILAR', 'CAUSE', 'CONTRAST', 'ECHO'] as const
const NODE_KINDS = ['COGNITION', 'PATTERN', 'STRENGTH_INTEREST', 'BELIEF', 'WISH'] as const

/**
 * POST /api/mind/forge/commit —— 确认铸卡入树（原子事务）
 * - MERGE：并入旧节点 —— 幂等 upsert MindNodeEntry、evidenceCount 自增、日记置 FORGED
 * - CREATE：新建 MindNode + MindNodeEntry + 批量 MindEdge（过滤不存在/自环，skipDuplicates 防重）
 * - 提交后 invalidateUserCaches，返回最新 node / createdEdges 供画布原地播放生长动效
 */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  if (!rateLimit(`mind:forge-commit:${userId}`, 10)) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 })
  }

  const body = (await req.json().catch(() => ({}))) as CommitBody
  let mode = body.mode === 'MERGE' ? 'MERGE' : 'CREATE'
  const sourceType = body.sourceType === 'BOOK_CARD' ? 'BOOK_CARD' : 'SELF'
  // 树干/根系层级标签仅对自生节点有意义；书卡铸入一律 COGNITION
  const nodeKind =
    sourceType === 'SELF' && NODE_KINDS.includes(body.nodeKind as (typeof NODE_KINDS)[number])
      ? (body.nodeKind as (typeof NODE_KINDS)[number])
      : 'COGNITION'
  const cardId = (body.cardId ?? '').trim() || null
  const userCardId = (body.userCardId ?? '').trim() || null
  const entryId = (body.entryId ?? '').trim() || null

  let title = (body.title ?? '').trim().slice(0, 16)
  let essence = (body.essence ?? '').trim().slice(0, 120)
  const feelingCue = (body.feelingCue ?? '').trim().slice(0, 40)
  let cluster = (body.cluster ?? '').trim().slice(0, 8)
  let boundaries = (body.boundaries ?? []).map((b) => String(b).trim().slice(0, 30)).filter(Boolean).slice(0, 3)

  // 书卡并入降级：出处（cardId/userCardId）必须挂在 MindNode 上，而 MERGE 不建节点无处挂载。
  // 自动转为 CREATE 并补一条 SIMILAR 边连向建议目标 —— 保留「找到旧识」的语义，卡片来源不丢。
  let mergeFallback: { targetNodeId: string; reason: string } | null = null
  if (mode === 'MERGE' && sourceType === 'BOOK_CARD') {
    const t = (body.targetNodeId ?? '').trim()
    mode = 'CREATE'
    if (t) mergeFallback = { targetNodeId: t, reason: (body.mergeReason ?? '').trim().slice(0, 40) }
  }

  if (mode === 'MERGE') {
    const targetNodeId = (body.targetNodeId ?? '').trim()
    if (!targetNodeId) return NextResponse.json({ error: 'target_required' }, { status: 400 })
    const target = await prisma.mindNode.findFirst({
      where: { id: targetNodeId, userId },
      select: { id: true, title: true },
    })
    if (!target) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  }

  // 校验日记归属（支持多日记合一：周复盘 Step2 星尘收拢 / 手动单条）
  const requestedEntryIds = [
    ...new Set(
      [entryId, ...(body.entryIds ?? [])]
        .map((s) => String(s ?? '').trim())
        .filter(Boolean),
    ),
  ]
  let entries: { id: string; status: string }[] = []
  if (requestedEntryIds.length) {
    entries = await prisma.journalEntry.findMany({
      where: { id: { in: requestedEntryIds }, userId },
      select: { id: true, status: true },
    })
    if (entries.length !== requestedEntryIds.length) {
      return NextResponse.json({ error: 'entry_not_found' }, { status: 404 })
    }
  }
  const entry = entries[0] ?? null // 单条语义向后兼容（updatedEntryId / 旧客户端）

  // 校验书卡归属与重复铸卡；顺路捕获默认草稿（autoScan 时客户端可不带内容）
  if (sourceType === 'BOOK_CARD' && cardId) {
    const card = await prisma.card.findUnique({
      where: { id: cardId },
      select: { id: true, title: true, definition: true, module: true, boundaries: true },
    })
    if (!card) return NextResponse.json({ error: 'card_not_found' }, { status: 404 })
    if (!title) title = card.title.slice(0, 16)
    if (!essence) essence = card.definition
    if (!cluster) cluster = card.module.slice(0, 8)
    if (boundaries.length === 0) boundaries = card.boundaries.slice(0, 3)
    const dup = await prisma.mindNode.findFirst({ where: { userId, cardId }, select: { id: true } })
    if (dup) return NextResponse.json({ error: 'already_forged', nodeId: dup.id }, { status: 409 })
  }
  if (sourceType === 'BOOK_CARD' && userCardId) {
    const uc = await prisma.userCard.findUnique({
      where: { id: userCardId },
      select: { id: true, userId: true, title: true, recast: true, module: true },
    })
    if (!uc || uc.userId !== userId) return NextResponse.json({ error: 'card_not_found' }, { status: 404 })
    if (!title) title = uc.title.slice(0, 16)
    if (!essence) essence = uc.recast
    if (!cluster) cluster = uc.module.slice(0, 8)
    const dup = await prisma.mindNode.findFirst({ where: { userId, userCardId }, select: { id: true } })
    if (dup) return NextResponse.json({ error: 'already_forged', nodeId: dup.id }, { status: 409 })
  }
  if (!title || !essence) return NextResponse.json({ error: 'draft_required' }, { status: 400 })

  // 一键直铸：就地归位扫描（树为空时 0ms 返回空建议；命中同源 → 降级连边，否则带推荐边）
  let scanEdges: NonNullable<CommitBody['edges']> = []
  if (body.autoScan && mode === 'CREATE') {
    const scan = await runForgeScan({
      userId,
      draft: { title, essence, feelingCue, cluster },
      isBookCard: sourceType === 'BOOK_CARD',
    })
    if (scan.merge) {
      mergeFallback = { targetNodeId: scan.merge.targetNodeId, reason: scan.merge.reason }
    } else if (scan.edges.length > 0) {
      scanEdges = scan.edges.map((e) => ({
        targetNodeId: e.targetNodeId,
        direction: e.direction,
        relation: e.relation,
        reason: e.reason,
      }))
    }
  }

  // 预校验候选边目标（归属 + 非自环）
  const anchorId = mode === 'MERGE' ? (body.targetNodeId ?? '').trim() : null
  const rawEdges = [
    ...(mergeFallback
      ? [{ targetNodeId: mergeFallback.targetNodeId, direction: 'TO_NEW', relation: 'SIMILAR', reason: mergeFallback.reason }]
      : []),
    ...(body.edges ?? scanEdges),
  ]
    .map((e) => ({
      targetNodeId: (e?.targetNodeId ?? '').trim(),
      direction: e?.direction === 'FROM_NEW' ? 'FROM_NEW' : 'TO_NEW',
      relation: RELATIONS.includes(e?.relation as (typeof RELATIONS)[number]) ? e!.relation! : 'SIMILAR',
      reason: (e?.reason ?? '').trim().slice(0, 40),
    }))
    .filter((e) => e.targetNodeId)
  const edgeTargetIds = [...new Set(rawEdges.map((e) => e.targetNodeId))]
  const validTargets = edgeTargetIds.length
    ? await prisma.mindNode.findMany({ where: { id: { in: edgeTargetIds }, userId }, select: { id: true } })
    : []
  const validSet = new Set(validTargets.map((n) => n.id))

  try {
    const result = await prisma.$transaction(async (tx) => {
      let node: { id: string; title: string; essence: string; cluster: string; evidenceCount: number; sourceType: string }
      let createdEdges: { id: string; fromNodeId: string; toNodeId: string; relation: string; reason: string }[] = []

      if (mode === 'MERGE') {
        const target = await tx.mindNode.update({
          where: { id: anchorId! },
          data: { evidenceCount: { increment: 1 }, updatedAt: new Date() },
          select: { id: true, title: true, essence: true, cluster: true, evidenceCount: true, sourceType: true },
        })
        node = target
        // 并入也允许补连边（锚点是旧节点本身）
        const edgesToCreate = rawEdges
          .filter((e) => validSet.has(e.targetNodeId) && e.targetNodeId !== target.id)
          .map((e) => ({
            userId,
            fromNodeId: e.direction === 'FROM_NEW' ? target.id : e.targetNodeId,
            toNodeId: e.direction === 'FROM_NEW' ? e.targetNodeId : target.id,
            relation: e.relation as 'SIMILAR' | 'CAUSE' | 'CONTRAST' | 'ECHO',
            reason: e.reason,
            source: 'MANUAL' as const,
          }))
        if (edgesToCreate.length) {
          await tx.mindEdge.createMany({ data: edgesToCreate, skipDuplicates: true })
          createdEdges = await tx.mindEdge.findMany({
            where: { userId, OR: [{ fromNodeId: target.id }, { toNodeId: target.id }] },
            select: { id: true, fromNodeId: true, toNodeId: true, relation: true, reason: true },
            orderBy: { createdAt: 'desc' },
            take: edgesToCreate.length,
          })
        }
      } else {
        const created = await tx.mindNode.create({
          data: {
            userId,
            sourceType,
            nodeKind,
            cardId: sourceType === 'BOOK_CARD' ? cardId : null,
            userCardId: sourceType === 'BOOK_CARD' ? userCardId : null,
            title,
            essence,
            feelingCue,
            cluster,
            boundaries,
            // 印证次数 = 关联日记数 + 初始 1（多日记合一时按条数累积）
            evidenceCount: entries.length ? entries.length + 1 : 1,
          },
          select: { id: true, title: true, essence: true, cluster: true, evidenceCount: true, sourceType: true },
        })
        node = created

        const fromNew = rawEdges
          .filter((e) => validSet.has(e.targetNodeId) && e.targetNodeId !== created.id)
          .map((e) => ({
            userId,
            fromNodeId: e.direction === 'FROM_NEW' ? created.id : e.targetNodeId,
            toNodeId: e.direction === 'FROM_NEW' ? e.targetNodeId : created.id,
            relation: e.relation as 'SIMILAR' | 'CAUSE' | 'CONTRAST' | 'ECHO',
            reason: e.reason,
            source: 'AI_CONFIRMED' as const,
          }))
        if (fromNew.length) {
          await tx.mindEdge.createMany({ data: fromNew, skipDuplicates: true })
          createdEdges = await tx.mindEdge.findMany({
            where: { userId, OR: [{ fromNodeId: created.id }, { toNodeId: created.id }] },
            select: { id: true, fromNodeId: true, toNodeId: true, relation: true, reason: true },
            orderBy: { createdAt: 'desc' },
            take: fromNew.length,
          })
        }
      }

      // 日记印证关联（幂等 upsert，支持多日记合一）+ 日记转 FORGED
      for (const e of entries) {
        await tx.mindNodeEntry.upsert({
          where: { nodeId_entryId: { nodeId: node.id, entryId: e.id } },
          update: {
            intention: (body.entrySlice?.intention ?? '').trim().slice(0, 60),
            action: (body.entrySlice?.action ?? '').trim().slice(0, 60),
            shift: (body.entrySlice?.shift ?? '').trim().slice(0, 60),
            excerpt: (body.entrySlice?.excerpt ?? '').trim().slice(0, 60),
          },
          create: {
            userId,
            nodeId: node.id,
            entryId: e.id,
            intention: (body.entrySlice?.intention ?? '').trim().slice(0, 60),
            action: (body.entrySlice?.action ?? '').trim().slice(0, 60),
            shift: (body.entrySlice?.shift ?? '').trim().slice(0, 60),
            excerpt: (body.entrySlice?.excerpt ?? '').trim().slice(0, 60),
          },
        })
        if (e.status !== 'FORGED') {
          await tx.journalEntry.update({ where: { id: e.id }, data: { status: 'FORGED' } })
        }
      }

      return { node, createdEdges, updatedEntryId: entry?.id ?? null }
    })

    invalidateUserCaches(userId)
    return NextResponse.json(result)
  } catch (e) {
    // 同一张卡并发铸卡的唯一键冲突 → 幂等返回已有节点
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const existing = await prisma.mindNode.findFirst({
        where: { userId, ...(cardId ? { cardId } : { userCardId: userCardId! }) },
        select: { id: true, title: true, essence: true, cluster: true, evidenceCount: true, sourceType: true },
      })
      if (existing) {
        return NextResponse.json({ node: existing, createdEdges: [], updatedEntryId: entry?.id ?? null })
      }
      return NextResponse.json({ error: 'already_forged' }, { status: 409 })
    }
    console.error('[mind:forge-commit]', e)
    return NextResponse.json({ error: 'forge_failed' }, { status: 502 })
  }
}
