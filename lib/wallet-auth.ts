import { verifyMessage, type Address, type Hex } from 'viem'

export const BASE_CHAIN_ID = 8453
export const SIGNATURE_WINDOW_MS = 2 * 60 * 1000

const ADDRESS = /^0x[a-fA-F0-9]{40}$/
const SIGNATURE = /^0x[a-fA-F0-9]{130,}$/

export class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export function walletActionMessage(action: string, walletAddress: string, timestamp: number) {
  return [
    'CloudMiner wallet authorization',
    `Action: ${action}`,
    `Wallet: ${walletAddress.toLowerCase()}`,
    `Chain ID: ${BASE_CHAIN_ID}`,
    `Timestamp: ${timestamp}`,
  ].join('\n')
}

export function normalizeWallet(value: unknown) {
  const address = typeof value === 'string' ? value.toLowerCase() : ''
  if (!ADDRESS.test(address)) throw new ApiError('Invalid wallet address', 400)
  return address
}

export async function verifyWalletAction({
  walletAddress,
  action,
  timestamp,
  signature,
}: {
  walletAddress: string
  action: string
  timestamp: unknown
  signature: unknown
}) {
  const issuedAt = Number(timestamp)
  if (!Number.isSafeInteger(issuedAt) || Math.abs(Date.now() - issuedAt) > SIGNATURE_WINDOW_MS) {
    throw new ApiError('Signature request expired. Please try again.', 401)
  }
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) {
    throw new ApiError('Wallet signature required', 401)
  }
  const valid = await verifyMessage({
    address: walletAddress as Address,
    message: walletActionMessage(action, walletAddress, issuedAt),
    signature: signature as Hex,
  }).catch(() => false)
  if (!valid) throw new ApiError('Wallet signature is invalid', 401)
}
