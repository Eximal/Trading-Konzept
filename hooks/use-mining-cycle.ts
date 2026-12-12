'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAccount, useSignMessage } from 'wagmi'
import { CYCLE_DURATION_MS } from '@/lib/mining'
import { walletActionMessage } from '@/lib/wallet-auth'

export type RigStatus = 'idle' | 'mining' | 'claimable'

type CycleRecord = {
  startedAt: number | null
  cyclesCompleted: number
  totalClaimed: number
}

type ParticipationAction = 'sync' | 'activate' | 'claim'

type ParticipationResponse = {
  activeCycle?: { startedAt?: string | number | Date } | null
  profile?: { cyclesCompleted?: number; points?: string | number } | null
  claimed?: boolean
  awardedPoints?: number
}

const EMPTY: CycleRecord = { startedAt: null, cyclesCompleted: 0, totalClaimed: 0 }

function toRecord(remote: ParticipationResponse): CycleRecord {
  const startedAt = remote.activeCycle?.startedAt ? new Date(remote.activeCycle.startedAt).getTime() : Number.NaN
  return {
    startedAt: Number.isFinite(startedAt) ? startedAt : null,
    cyclesCompleted: remote.profile?.cyclesCompleted ?? 0,
    totalClaimed: Number(remote.profile?.points ?? 0),
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message.slice(0, 180) : 'Something went wrong. Please try again.'
}

async function requestParticipation(
  address: string | undefined,
  chainId: number | undefined,
  action: ParticipationAction,
  signMessage?: (message: string) => Promise<string>,
): Promise<ParticipationResponse> {
  if (!address || !chainId) throw new Error('Connect a wallet on Base to continue.')

  const body: Record<string, unknown> = { walletAddress: address, chainId, action }
  if (action !== 'sync') {
    if (!signMessage) throw new Error('A wallet signature is required.')
    const timestamp = Date.now()
    body.timestamp = timestamp
    body.signature = await signMessage(walletActionMessage(action, address, timestamp))
  }

  const response = await fetch('/api/participation', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = (await response.json().catch(() => ({}))) as ParticipationResponse & { error?: string }
  if (!response.ok) throw new Error(data.error ?? 'Participation request failed.')
  return data
}

/**
 * Drives the 24h mining cycle. The server participation API is the source of truth:
 * activate and claim are wallet-signed and only change local state after the server confirms them.
 */
export function useMiningCycle() {
  const { address, chainId } = useAccount()
  const { signMessageAsync } = useSignMessage()
  const [hydrated, setHydrated] = useState(false)
  const [record, setRecord] = useState<CycleRecord>(EMPTY)
  const [now, setNow] = useState(() => Date.now())
  const [pending, setPending] = useState<null | 'activate' | 'claim'>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const signMessage = useCallback((message: string) => signMessageAsync({ message }), [signMessageAsync])

  useEffect(() => {
    let cancelled = false
    setRecord(EMPTY)
    setNow(Date.now())
    setHydrated(true)
    setActionError(null)
    if (address && chainId) {
      requestParticipation(address, chainId, 'sync')
        .then((remote) => {
          if (cancelled) return
          setRecord(toRecord(remote))
          setNow(Date.now())
        })
        .catch(() => {
          // Keep the idle state when the participation service is unreachable; the next wallet change retries.
        })
    }
    return () => {
      cancelled = true
    }
  }, [address, chainId])

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])

  const endsAt = record.startedAt ? record.startedAt + CYCLE_DURATION_MS : null
  const remainingMs = endsAt ? Math.max(0, endsAt - now) : 0
  const elapsedMs = record.startedAt ? Math.min(CYCLE_DURATION_MS, now - record.startedAt) : 0

  const status: RigStatus = useMemo(() => {
    if (!record.startedAt) return 'idle'
    return remainingMs > 0 ? 'mining' : 'claimable'
  }, [record.startedAt, remainingMs])

  const progress = record.startedAt ? elapsedMs / CYCLE_DURATION_MS : 0

  const activate = useCallback(async () => {
    if (status !== 'idle' || pending) return
    setPending('activate')
    setActionError(null)
    try {
      const remote = await requestParticipation(address, chainId, 'activate', signMessage)
      setRecord(toRecord(remote))
      setNow(Date.now())
    } catch (error) {
      setActionError(errorMessage(error))
    } finally {
      setPending(null)
    }
  }, [address, chainId, pending, signMessage, status])

  const claim = useCallback(async () => {
    if (status !== 'claimable' || pending) return 0
    setPending('claim')
    setActionError(null)
    try {
      const remote = await requestParticipation(address, chainId, 'claim', signMessage)
      if (!remote.claimed) throw new Error('This cycle is not complete yet. Check back when the timer reaches zero.')
      setRecord(toRecord(remote))
      setNow(Date.now())
      return remote.awardedPoints ?? 0
    } catch (error) {
      setActionError(errorMessage(error))
      return 0
    } finally {
      setPending(null)
    }
  }, [address, chainId, pending, signMessage, status])

  return {
    hydrated,
    status,
    now,
    startedAt: record.startedAt,
    endsAt,
    remainingMs,
    elapsedMs,
    progress,
    cyclesCompleted: record.cyclesCompleted,
    totalClaimed: record.totalClaimed,
    pendingAction: pending,
    actionError,
    activate,
    claim,
  }
}
