import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { invalidateUserCaches } from '@/lib/cache'

export const runtime = 'nodejs'

/** DELETE /api/mind/edges/[id] —— 手动解除连边（严格按 userId 归属校验） */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId()
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { id } = await params
  const existing = await prisma.mindEdge.findFirst({ where: { id, userId }, select: { id: true } })
  if (!existing) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  await prisma.mindEdge.delete({ where: { id: existing.id } })
  invalidateUserCaches(userId)
  return NextResponse.json({ ok: true })
}
