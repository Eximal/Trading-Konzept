import { and, eq, sql } from 'drizzle-orm'
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { participationCycles, participationEvents, participationProfiles } from '@/lib/db/schema'
import { ApiError, BASE_CHAIN_ID, normalizeWallet, verifyWalletAction } from '@/lib/wallet-auth'

const CYCLE_DURATION_MS = 24 * 60 * 60 * 1000
const POINTS_PER_CYCLE = 100
const ACTIONS = ['sync', 'activate', 'claim'] as const

type ParticipationAction = (typeof ACTIONS)[number]
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Payload = { walletAddress?: unknown; chainId?: unknown; action?: unknown; timestamp?: unknown; signature?: unknown }

function parseAction(value: unknown): ParticipationAction {
  if (ACTIONS.includes(value as ParticipationAction)) return value as ParticipationAction
  throw new ApiError('Invalid participation action', 400)
}

async function findActiveCycle(tx: Transaction, walletAddress: string) {
  const [cycle] = await tx
    .select()
    .from(participationCycles)
    .where(and(eq(participationCycles.walletAddress, walletAddress), eq(participationCycles.status, 'active')))
    .limit(1)
  return cycle ?? null
}

export async function POST(request: Request) {
  try {
    const payload = (await request.json()) as Payload
    const action = parseAction(payload.action)
    const walletAddress = normalizeWallet(payload.walletAddress)
    if (Number(payload.chainId) !== BASE_CHAIN_ID) throw new ApiError('Only Base Mainnet is supported', 400)
    if (action !== 'sync') {
      await verifyWalletAction({ walletAddress, action, timestamp: payload.timestamp, signature: payload.signature })
    }

    const state = await db.transaction(async (tx) => {
      const now = new Date()
      await tx
        .insert(participationProfiles)
        .values({ walletAddress, chainId: BASE_CHAIN_ID, lastSeenAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: participationProfiles.walletAddress, set: { lastSeenAt: now, updatedAt: now } })
      // Lock the wallet's profile row so concurrent requests cannot start or claim the same cycle twice.
      await tx
        .select({ walletAddress: participationProfiles.walletAddress })
        .from(participationProfiles)
        .where(eq(participationProfiles.walletAddress, walletAddress))
        .for('update')

      let awardedPoints = 0

      if (action === 'activate' && !(await findActiveCycle(tx, walletAddress))) {
        await tx.insert(participationCycles).values({ walletAddress, chainId: BASE_CHAIN_ID, startedAt: now, status: 'active' })
        await tx.insert(participationEvents).values({ walletAddress, chainId: BASE_CHAIN_ID, eventType: 'cycle_started', metadata: { source: 'web' } })
      }

      if (action === 'claim') {
        const cycle = await findActiveCycle(tx, walletAddress)
        if (cycle && now.getTime() - cycle.startedAt.getTime() >= CYCLE_DURATION_MS) {
          await tx
            .update(participationCycles)
            .set({ status: 'claimed', completedAt: now, pointsAwarded: String(POINTS_PER_CYCLE) })
            .where(eq(participationCycles.id, cycle.id))
          await tx
            .update(participationProfiles)
            .set({
              points: sql`${participationProfiles.points} + ${POINTS_PER_CYCLE}`,
              cyclesCompleted: sql`${participationProfiles.cyclesCompleted} + 1`,
              updatedAt: now,
              lastSeenAt: now,
            })
            .where(eq(participationProfiles.walletAddress, walletAddress))
          await tx.insert(participationEvents).values({ walletAddress, chainId: BASE_CHAIN_ID, eventType: 'cycle_claimed', points: String(POINTS_PER_CYCLE), metadata: { source: 'web' } })
          awardedPoints = POINTS_PER_CYCLE
        }
      }

      const [profile] = await tx.select().from(participationProfiles).where(eq(participationProfiles.walletAddress, walletAddress)).limit(1)
      return { profile: profile ?? null, activeCycle: await findActiveCycle(tx, walletAddress), awardedPoints }
    })

    return NextResponse.json({ ...state, claimed: state.awardedPoints > 0 }, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    if (error instanceof ApiError) return NextResponse.json({ error: error.message }, { status: error.status })
    console.error('[participation] request failed', error)
    return NextResponse.json({ error: 'Participation request failed' }, { status: 500 })
  }
}
