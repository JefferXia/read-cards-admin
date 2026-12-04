import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import { prisma } from '@/lib/db'
import { currentUserId } from '@/lib/auth'
import { isMember } from '@/lib/study'
import { attachSeeds, settleRun, validPending, type GameRun } from '@/lib/game-run'

export const runtime = 'nodejs'

const fail = (error: string, status = 409) => NextResponse.json({ error }, { status })

function asRun(state: unknown): GameRun | undefined {
  if (!state || typeof state !== 'object') return undefined
  const s = state as GameRun
  return Number.isSafeInteger(s.age) && s.age >= 1 && s.age <= 120 && typeof s.stage === 'string' &&
    typeof s.ended === 'boolean' && !!s.stats && ['wealth', 'health', 'wisdom', 'happiness'].every((k) =>
      Number.isFinite(s.stats[k as keyof GameRun['stats']])) &&
    !!s.profile && typeof s.profile === 'object' && !Array.isArray(s.profile) &&
    Array.isArray(s.deck) && Array.isArray(s.hand) && Array.isArray(s.historyLog) && Array.isArray(s.seeds) ? s : undefined
}

/** All mutations of a life use the same version predicate, including legacy writers. */
export async function POST(req: Request) {
  const userId = await currentUserId()
  if (!userId) return fail('unauthorized', 401)
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') return fail('invalid_state', 400)
  const row = await prisma.gameLife.findUnique({ where: { userId } })
  const current = asRun(row?.state)
  const version = row?.version ?? 0
  const reply = (state: GameRun, v: number, extra = {}) => NextResponse.json({ ok: true, state, version: v, ...extra })
  const matchesRun = current && (current.runId || undefined) === body.runId
  const receipt = (state: GameRun | undefined, v: number) => {
    const existing = state?.historyLog.find((h) => h.turningPointId === body.turnId && h.settlement)
    if (!state || !existing || ((state.runId || undefined) !== body.runId &&
      !(body.runId === undefined && existing.requestId === body.requestId))) return undefined
    return reply(state, v, { result: existing.settlement, turnId: existing.turningPointId })
  }
  let next: GameRun
  let extra = {}

  if (body.action === 'start' || body.action === undefined) {
    const incoming = asRun(body.state)
    if (!incoming) return fail('invalid_state', 400)
    if (body.action === 'start') {
      if (typeof incoming.runId !== 'string' || !incoming.runId || incoming.ended || incoming.historyLog.length ||
        incoming.seeds.length || !validPending(incoming.pending)) return fail('invalid_start', 400)
      if (current?.managed && current.runId === incoming.runId) return reply(current, version)
      if (body.expectedVersion !== version) return fail('version_conflict')
    } else if (current?.managed) return fail('upgrade_required')
    // A legacy save without a runId can be adopted; a new start always counts as a restart.
    const legacyContinuation = body.action === undefined && (!current?.runId || current.runId === incoming.runId)
    if (row?.state && !legacyContinuation) {
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { membershipExpiresAt: true } })
      if (!isMember(user?.membershipExpiresAt, new Date())) return fail('member_required', 403)
    }
    next = { ...incoming }
    if (body.action === 'start') {
      next.managed = true
      next.pending = attachSeeds(next, incoming.pending!)
    } else delete next.managed
  } else if (body.action === 'choose') {
    if (typeof body.turnId !== 'string' || typeof body.optionId !== 'string' ||
      typeof body.requestId !== 'string' || !body.requestId || body.requestId.length > 128 ||
      !Number.isSafeInteger(body.expectedVersion)) return fail('invalid_choice', 400)
    if (matchesRun && current.historyLog.some((h) => h.requestId === body.requestId && h.turningPointId !== body.turnId)) {
      return fail('request_id_reused')
    }
    const already = receipt(current, version)
    if (already) return already
    if (!matchesRun || body.expectedVersion !== version) return fail('version_conflict')
    if (current.ended || !validPending(current.pending) || current.pending.turningPointId !== body.turnId) return fail('turn_not_pending')
    const option = current.pending.options.find((o) => o.id === body.optionId)
    if (!option) return fail('invalid_option', 400)
    const settled = settleRun({ ...current, managed: true, runId: current.runId || randomUUID() }, option, body.requestId)
    next = settled.state
    extra = { result: settled.result, turnId: body.turnId }
  } else {
    if (!matchesRun) return fail('version_conflict')
    next = { ...current, managed: true }
    if (body.action === 'pending') {
      if (current.pending?.turningPointId === body.pending?.turningPointId && current.pending) return reply(current, version)
      if (body.expectedVersion !== version || current.pending || current.ended) return fail('version_conflict')
      if (!validPending(body.pending) || current.historyLog.some((h) => h.turningPointId === body.pending.turningPointId)) {
        return fail('invalid_turn', 400)
      }
      next.pending = attachSeeds(next, body.pending)
    } else if (body.action === 'diagnosis') {
      if (!current.ended) return fail('life_not_ended')
      if (current.diagnosis) return reply(current, version)
      if (typeof body.diagnosis?.verdict !== 'string' || !Array.isArray(body.diagnosis?.cognitiveBoundaries)) {
        return fail('invalid_diagnosis', 400)
      }
      next.diagnosis = body.diagnosis
    } else if (body.action === 'forge') {
      if (!current.ended || !current.diagnosis) return fail('diagnosis_required')
      if (current.cardsForged && current.profile.customCards?.length) return reply(current, version)
      if (!Array.isArray(body.cards) || !body.cards.length || body.cards.length > 3 ||
        !body.cards.every((c: { id?: unknown; name?: unknown } | null) => typeof c?.id === 'string' && typeof c?.name === 'string')) {
        return fail('invalid_cards', 400)
      }
      next.profile = { ...current.profile, customCards: body.cards }
      next.cardsForged = true
    } else return fail('invalid_action', 400)
  }

  const data = { state: JSON.parse(JSON.stringify(next)) as Prisma.InputJsonValue,
    age: next.age, stage: next.stage.slice(0, 16), ended: next.ended, version: version + 1 }
  if (!row) {
    try {
      await prisma.gameLife.create({ data: { userId, ...data } })
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return fail('version_conflict')
      throw e
    }
  } else {
    const updated = await prisma.gameLife.updateMany({ where: { userId, version }, data })
    if (!updated.count) {
      if (body.action === 'choose') {
        const latest = await prisma.gameLife.findUnique({ where: { userId } })
        const already = receipt(asRun(latest?.state), latest?.version ?? 0)
        if (already) return already
      }
      return fail('version_conflict')
    }
  }
  return reply(next, version + 1, extra)
}
