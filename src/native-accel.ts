/**
 * Optional native Rust N-API accelerator (`rust/wbpro-fast`) for host-side
 * multi-account candidate scoring, SSE stream telemetry parsing, and batch
 * pool quota aggregation, with transparent pure-TypeScript fallback.
 *
 * Set `WBPRO_FORCE_JS=1` to force the pure-TypeScript fallback (used by parity tests).
 *
 * @module dsh-workbuddy-pro/native-accel
 */

import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PoolSelectionResult, RoutingStrategy } from './pool-scheduler.ts'
import type { AccountHealth, PoolSummarySnapshot } from './pool-state.ts'

export const CREDIT_FLAG_MEASURED = 1 << 0
export const CREDIT_FLAG_UNLIMITED = 1 << 1

export interface NativeScoreInput {
  strategy: RoutingStrategy
  nowMs: number
  cursor: number
  isFreeModel: boolean
  pinnedIdx: number
  sessionIdx: number
  expiresAtMs: Float64Array
  creditsTotal: Float64Array
  creditsFlags: Uint8Array
  soonestExpiryMs: Float64Array
  blockedUntilMs: Float64Array
}

export interface NativeScoreOutput {
  winnerIdx: number
  nextCursor: number
  reason: PoolSelectionResult['reason'] | 'none'
  readyCount: number
  viableCount: number
}

export interface SseTelemetrySummary {
  eventCount: number
  dataLines: number
  sawDone: boolean
  hasError: boolean
  promptTokens: number
  completionTokens: number
  totalTokens: number
  reasoningTokens: number
  cachedTokens: number
  contentBytes: number
  reasoningBytes: number
  finishReason?: string
  modelId?: string
}

export interface NativeQuotaInput {
  enabled: Uint8Array
  healthCode: Uint8Array
  creditsTotal: Float64Array
  creditsFlags: Uint8Array
  soonestExpiryMs: Float64Array
  soonestCooldownMs: Float64Array
  nowMs: number
}

interface RawAddon {
  scoreCandidatesFast(
    strategy: number,
    nowMs: number,
    cursor: number,
    isFreeModel: boolean,
    pinnedIdx: number,
    sessionIdx: number,
    expiresAtMs: Float64Array,
    creditsTotal: Float64Array,
    creditsFlags: Uint8Array,
    soonestExpiryMs: Float64Array,
    blockedUntilMs: Float64Array,
  ): {
    winnerIdx: number
    nextCursor: number
    reasonCode: number
    readyCount: number
    viableCount: number
  }
  parseSseTelemetryBuffer(buf: Buffer): {
    eventCount: number
    dataLines: number
    sawDone: boolean
    hasError: boolean
    promptTokens: number
    completionTokens: number
    totalTokens: number
    reasoningTokens: number
    cachedTokens: number
    contentBytes: number
    reasoningBytes: number
    finishReason?: string | null
    modelId?: string | null
  }
  aggregatePoolQuotaFast(
    enabled: Uint8Array,
    healthCode: Uint8Array,
    creditsTotal: Float64Array,
    creditsFlags: Uint8Array,
    soonestExpiryMs: Float64Array,
    soonestCooldownMs: Float64Array,
    nowMs: number,
  ): {
    totalAccounts: number
    enabledAccounts: number
    readyAccounts: number
    fundedAccounts: number
    usableCredits: number
    lockedCredits: number
    unlimitedAccounts: number
    soonestExpiryMs: number
    hasSoonestExpiry: boolean
    soonestRecoveryMs: number
    hasSoonestRecovery: boolean
  }
}

const STRATEGY_CODE: Record<RoutingStrategy, number> = {
  'expire-first': 0,
  'sequential': 1,
  'most-credits': 2,
  'round-robin': 3,
}

const REASON_BY_CODE: readonly (PoolSelectionResult['reason'] | 'none')[] = [
  'none',
  'manual_pin',
  'session_affinity',
  'free_zero_credit',
  'strategy',
  'all_cooled_fallback',
]

export const HEALTH_CODE: Record<AccountHealth, number> = {
  ready: 0,
  low: 1,
  empty: 2,
  cooling: 3,
  restricted: 4,
  session_dead: 5,
  disabled: 6,
}

const EXPIRY_BUCKET_MS = 24 * 3_600_000

let cachedAddon: RawAddon | null | undefined

function loadAddon(): RawAddon | null {
  if (process.env['WBPRO_FORCE_JS'] === '1') return null
  if (cachedAddon !== undefined) return cachedAddon
  try {
    const dir = dirname(fileURLToPath(import.meta.url))
    const req = createRequire(import.meta.url)
    const candidates = [
      process.env['WBPRO_NATIVE_PATH'],
      join(dir, '..', 'rust', 'wbpro-fast', 'wbpro-fast.node'),
      join(dir, '..', 'rust', 'wbpro-fast', `wbpro-fast.${process.platform}-${process.arch}.node`),
      join(dir, '..', 'rust', 'wbpro-fast', 'target', 'release', 'wbpro_fast.node'),
    ].filter((p): p is string => typeof p === 'string' && p !== '')
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue
      try {
        const mod = req(candidate) as Partial<RawAddon>
        if (
          typeof mod.scoreCandidatesFast === 'function'
          && typeof mod.parseSseTelemetryBuffer === 'function'
          && typeof mod.aggregatePoolQuotaFast === 'function'
        ) {
          cachedAddon = mod as RawAddon
          return cachedAddon
        }
      } catch {
        // Incompatible ABI/arch — fall back cleanly.
      }
    }
  } catch {
    // Non-file URL or bundled context without fs access.
  }
  cachedAddon = null
  return null
}

/** Reset cached addon state (used by parity tests). */
export function resetNativeAccelCache(): void {
  cachedAddon = undefined
}

/** Whether the compiled Rust `wbpro-fast` N-API addon is currently active. */
export function isNativeAccelActive(): boolean {
  return loadAddon() !== null
}

function effectiveCreditJs(total: number, flags: number): number | undefined {
  if ((flags & CREDIT_FLAG_MEASURED) === 0) return undefined
  if ((flags & CREDIT_FLAG_UNLIMITED) !== 0) return Number.POSITIVE_INFINITY
  return Number.isFinite(total) ? Math.max(0, total) : 0
}

function isKnownEmptyJs(total: number, flags: number): boolean {
  const v = effectiveCreditJs(total, flags)
  return v !== undefined && v <= 0
}

function isKnownFundedJs(total: number, flags: number): boolean {
  const v = effectiveCreditJs(total, flags)
  return v !== undefined && v > 0
}

function expiryBucketJs(soonestMs: number): number {
  return Number.isFinite(soonestMs) && soonestMs > 0
    ? Math.floor(soonestMs / EXPIRY_BUCKET_MS)
    : Number.POSITIVE_INFINITY
}

/** Pure-TS multi-account candidate scorer (fallback & parity oracle). */
export function scoreCandidatesJs(input: NativeScoreInput): NativeScoreOutput {
  const n = Math.min(
    input.expiresAtMs.length,
    input.creditsTotal.length,
    input.creditsFlags.length,
    input.soonestExpiryMs.length,
    input.blockedUntilMs.length,
  )
  if (n === 0) {
    return { winnerIdx: -1, nextCursor: input.cursor, reason: 'none', readyCount: 0, viableCount: 0 }
  }

  const live: number[] = []
  for (let i = 0; i < n; i++) {
    if ((input.expiresAtMs[i] ?? 0) > input.nowMs) live.push(i)
  }
  const base = live.length > 0 ? live : Array.from({ length: n }, (_, i) => i)
  const ready: number[] = []
  for (let k = 0; k < base.length; k++) {
    const i = base[k]!
    if ((input.blockedUntilMs[i] ?? 0) <= input.nowMs) ready.push(i)
  }
  if (ready.length === 0) {
    let best = base[0]!
    let bestUntil = input.blockedUntilMs[best] ?? 0
    for (let k = 1; k < base.length; k++) {
      const i = base[k]!
      const u = input.blockedUntilMs[i] ?? 0
      if (u < bestUntil) {
        bestUntil = u
        best = i
      }
    }
    return { winnerIdx: best, nextCursor: 0, reason: 'all_cooled_fallback', readyCount: 0, viableCount: 0 }
  }

  const pickRing = (arr: readonly number[]): { idx: number; next: number } => {
    const pos = ((input.cursor % arr.length) + arr.length) % arr.length
    return { idx: arr[pos]!, next: (pos + 1) % arr.length }
  }

  if (input.pinnedIdx >= 0 && ready.includes(input.pinnedIdx)) {
    return {
      winnerIdx: input.pinnedIdx,
      nextCursor: input.cursor,
      reason: 'manual_pin',
      readyCount: ready.length,
      viableCount: ready.length,
    }
  }

  if (input.isFreeModel) {
    const zero = ready.filter((i) => isKnownEmptyJs(input.creditsTotal[i] ?? 0, input.creditsFlags[i] ?? 0))
    const preferred = zero.length > 0 ? zero : ready
    if (input.sessionIdx >= 0 && preferred.includes(input.sessionIdx)) {
      return {
        winnerIdx: input.sessionIdx,
        nextCursor: input.cursor,
        reason: 'session_affinity',
        readyCount: ready.length,
        viableCount: preferred.length,
      }
    }
    const r = pickRing(preferred)
    return {
      winnerIdx: r.idx,
      nextCursor: r.next,
      reason: zero.length > 0 ? 'free_zero_credit' : 'strategy',
      readyCount: ready.length,
      viableCount: preferred.length,
    }
  }

  const viable = ready.filter((i) => !isKnownEmptyJs(input.creditsTotal[i] ?? 0, input.creditsFlags[i] ?? 0))
  const pool = viable.length > 0 ? viable : ready

  if (input.sessionIdx >= 0 && pool.includes(input.sessionIdx)) {
    return {
      winnerIdx: input.sessionIdx,
      nextCursor: input.cursor,
      reason: 'session_affinity',
      readyCount: ready.length,
      viableCount: pool.length,
    }
  }

  if (input.strategy === 'expire-first' || input.strategy === 'most-credits') {
    const scoreOf = (i: number): [number, number, number] => {
      const t = input.creditsTotal[i] ?? 0
      const f = input.creditsFlags[i] ?? 0
      const fundedRank = isKnownFundedJs(t, f) ? 0 : 1
      const balRank = -(effectiveCreditJs(t, f) ?? -1)
      const expRank = expiryBucketJs(input.soonestExpiryMs[i] ?? 0)
      return input.strategy === 'most-credits' ? [fundedRank, balRank, expRank] : [fundedRank, expRank, balRank]
    }
    const cmp = (a: [number, number, number], b: [number, number, number]): number =>
      a[0] !== b[0] ? a[0] - b[0] : a[1] !== b[1] ? a[1] - b[1] : a[2] !== b[2] ? a[2] - b[2] : 0

    let best = scoreOf(pool[0]!)
    let tied: number[] = [pool[0]!]
    for (let k = 1; k < pool.length; k++) {
      const i = pool[k]!
      const sc = scoreOf(i)
      const d = cmp(sc, best)
      if (d < 0) {
        best = sc
        tied = [i]
      } else if (d === 0) {
        tied.push(i)
      }
    }
    if (tied.length === 1) {
      return {
        winnerIdx: tied[0]!,
        nextCursor: input.cursor,
        reason: 'strategy',
        readyCount: ready.length,
        viableCount: pool.length,
      }
    }
    const r = pickRing(tied)
    return {
      winnerIdx: r.idx,
      nextCursor: r.next,
      reason: 'strategy',
      readyCount: ready.length,
      viableCount: pool.length,
    }
  }

  if (input.strategy === 'sequential') {
    let winner = pool[0]!
    if (!isKnownFundedJs(input.creditsTotal[winner] ?? 0, input.creditsFlags[winner] ?? 0)) {
      for (let k = 1; k < pool.length; k++) {
        const i = pool[k]!
        if (isKnownFundedJs(input.creditsTotal[i] ?? 0, input.creditsFlags[i] ?? 0)) {
          winner = i
          break
        }
      }
    }
    return {
      winnerIdx: winner,
      nextCursor: input.cursor,
      reason: 'strategy',
      readyCount: ready.length,
      viableCount: pool.length,
    }
  }

  const r = pickRing(pool)
  return {
    winnerIdx: r.idx,
    nextCursor: r.next,
    reason: 'strategy',
    readyCount: ready.length,
    viableCount: pool.length,
  }
}

/** Score multi-account candidates via Rust `wbpro-fast` when built, else pure-TS fallback. */
export function scoreCandidatesFast(input: NativeScoreInput): NativeScoreOutput {
  const addon = loadAddon()
  if (addon !== null) {
    const raw = addon.scoreCandidatesFast(
      STRATEGY_CODE[input.strategy],
      input.nowMs,
      Math.max(0, Math.trunc(input.cursor)),
      input.isFreeModel,
      input.pinnedIdx,
      input.sessionIdx,
      input.expiresAtMs,
      input.creditsTotal,
      input.creditsFlags,
      input.soonestExpiryMs,
      input.blockedUntilMs,
    )
    return {
      winnerIdx: raw.winnerIdx,
      nextCursor: raw.nextCursor,
      reason: REASON_BY_CODE[raw.reasonCode] ?? 'none',
      readyCount: raw.readyCount,
      viableCount: raw.viableCount,
    }
  }
  return scoreCandidatesJs(input)
}

/** Pure-TS SSE stream telemetry parser (fallback & parity oracle). */
export function parseSseTelemetryJs(buf: Buffer | string): SseTelemetrySummary {
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : buf
  let eventCount = 0
  let dataLines = 0
  let sawDone = false
  let hasError = false
  let promptTokens = 0
  let completionTokens = 0
  let totalTokens = 0
  let reasoningTokens = 0
  let cachedTokens = 0
  let contentBytes = 0
  let reasoningBytes = 0
  let finishReason: string | undefined
  let modelId: string | undefined
  let inEvent = false

  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      if (inEvent) {
        eventCount++
        inEvent = false
      }
      continue
    }
    if (line.startsWith(':')) continue
    if (line.startsWith('data:')) {
      inEvent = true
      dataLines++
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') {
        sawDone = true
        continue
      }
      if (!payload.startsWith('{')) continue
      try {
        const obj = JSON.parse(payload) as Record<string, unknown>
        if (modelId === undefined && typeof obj['model'] === 'string' && obj['model'] !== '') {
          modelId = obj['model']
        }
        if (obj['error'] !== undefined && obj['error'] !== null) {
          hasError = true
        }
        const choices = obj['choices']
        if (Array.isArray(choices)) {
          for (const ch of choices) {
            if (typeof ch !== 'object' || ch === null) continue
            const rec = ch as Record<string, unknown>
            if (typeof rec['finish_reason'] === 'string' && rec['finish_reason'] !== '') {
              finishReason = rec['finish_reason']
            }
            const delta = rec['delta']
            if (typeof delta === 'object' && delta !== null) {
              const d = delta as Record<string, unknown>
              if (typeof d['content'] === 'string') contentBytes += Buffer.byteLength(d['content'], 'utf8')
              if (typeof d['reasoning_content'] === 'string') {
                reasoningBytes += Buffer.byteLength(d['reasoning_content'], 'utf8')
              }
            }
          }
        }
        const usage = obj['usage']
        if (typeof usage === 'object' && usage !== null) {
          const u = usage as Record<string, unknown>
          if (typeof u['prompt_tokens'] === 'number') promptTokens = Math.trunc(u['prompt_tokens'])
          if (typeof u['completion_tokens'] === 'number') completionTokens = Math.trunc(u['completion_tokens'])
          if (typeof u['total_tokens'] === 'number') totalTokens = Math.trunc(u['total_tokens'])
          const cDetails = u['completion_tokens_details']
          if (typeof cDetails === 'object' && cDetails !== null) {
            const rt = (cDetails as Record<string, unknown>)['reasoning_tokens']
            if (typeof rt === 'number') reasoningTokens = Math.trunc(rt)
          }
          const pDetails = u['prompt_tokens_details']
          if (typeof pDetails === 'object' && pDetails !== null) {
            const ct = (pDetails as Record<string, unknown>)['cached_tokens']
            if (typeof ct === 'number') cachedTokens = Math.trunc(ct)
          }
        }
      } catch {
        // Ignore partial/non-JSON frame
      }
    } else if (line.startsWith('event:')) {
      inEvent = true
    }
  }

  if (inEvent) eventCount++
  if (totalTokens === 0 && (promptTokens > 0 || completionTokens > 0)) {
    totalTokens = promptTokens + completionTokens
  }

  return {
    eventCount,
    dataLines,
    sawDone,
    hasError,
    promptTokens,
    completionTokens,
    totalTokens,
    reasoningTokens,
    cachedTokens,
    contentBytes,
    reasoningBytes,
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(modelId === undefined ? {} : { modelId }),
  }
}

/** Parse SSE chunk & usage telemetry via Rust `wbpro-fast` when built, else pure-TS fallback. */
export function parseSseTelemetry(buf: Buffer | string): SseTelemetrySummary {
  const addon = loadAddon()
  if (addon !== null) {
    const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8')
    const r = addon.parseSseTelemetryBuffer(rawBuf)
    return {
      eventCount: r.eventCount,
      dataLines: r.dataLines,
      sawDone: r.sawDone,
      hasError: r.hasError,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      totalTokens: r.totalTokens,
      reasoningTokens: r.reasoningTokens,
      cachedTokens: r.cachedTokens,
      contentBytes: r.contentBytes,
      reasoningBytes: r.reasoningBytes,
      ...(r.finishReason != null ? { finishReason: r.finishReason } : {}),
      ...(r.modelId != null ? { modelId: r.modelId } : {}),
    }
  }
  return parseSseTelemetryJs(buf)
}

/** Pure-TS Neumaier-compensated batch quota aggregator (fallback & parity oracle). */
export function aggregatePoolQuotaJs(input: NativeQuotaInput): PoolSummarySnapshot {
  const n = Math.min(
    input.enabled.length,
    input.healthCode.length,
    input.creditsTotal.length,
    input.creditsFlags.length,
    input.soonestExpiryMs.length,
    input.soonestCooldownMs.length,
  )
  let enabledAccounts = 0
  let readyAccounts = 0
  let fundedAccounts = 0
  let unlimitedAccounts = 0
  let uSum = 0
  let uComp = 0
  let lSum = 0
  let lComp = 0
  let soonestExpiryMs: number | undefined
  let soonestRecoveryMs: number | undefined

  for (let i = 0; i < n; i++) {
    const isEn = (input.enabled[i] ?? 0) !== 0
    const hc = input.healthCode[i] ?? HEALTH_CODE.disabled
    if (isEn) enabledAccounts++
    const isUsable = isEn && hc !== HEALTH_CODE.restricted && hc !== HEALTH_CODE.session_dead
    if (hc === HEALTH_CODE.ready || hc === HEALTH_CODE.low) readyAccounts++

    const flags = input.creditsFlags[i] ?? 0
    if ((flags & CREDIT_FLAG_MEASURED) !== 0) {
      if ((flags & CREDIT_FLAG_UNLIMITED) !== 0) {
        if (isUsable) {
          unlimitedAccounts++
          fundedAccounts++
        }
      } else {
        const total = input.creditsTotal[i] ?? 0
        if (Number.isFinite(total) && total > 0) {
          if (isUsable) {
            const t = uSum + total
            uComp += Math.abs(uSum) >= Math.abs(total) ? (uSum - t) + total : (total - t) + uSum
            uSum = t
            fundedAccounts++
            const exp = input.soonestExpiryMs[i] ?? 0
            if (Number.isFinite(exp) && exp > 0 && (soonestExpiryMs === undefined || exp < soonestExpiryMs)) {
              soonestExpiryMs = exp
            }
          } else {
            const t = lSum + total
            lComp += Math.abs(lSum) >= Math.abs(total) ? (lSum - t) + total : (total - t) + lSum
            lSum = t
          }
        }
      }
    }
    if (isEn) {
      const cd = input.soonestCooldownMs[i] ?? 0
      if (Number.isFinite(cd) && cd > input.nowMs && (soonestRecoveryMs === undefined || cd < soonestRecoveryMs)) {
        soonestRecoveryMs = cd
      }
    }
  }

  return {
    totalAccounts: n,
    enabledAccounts,
    readyAccounts,
    fundedAccounts,
    usableCredits: Math.round((uSum + uComp) * 100) / 100,
    lockedCredits: Math.round((lSum + lComp) * 100) / 100,
    unlimitedAccounts,
    ...(soonestExpiryMs === undefined ? {} : { soonestExpiryMs }),
    ...(soonestRecoveryMs === undefined ? {} : { soonestRecoveryMs }),
  }
}

/** Aggregate batch pool quota stats via Rust `wbpro-fast` when built, else pure-TS fallback. */
export function aggregatePoolQuotaFast(input: NativeQuotaInput): PoolSummarySnapshot {
  const addon = loadAddon()
  if (addon !== null) {
    const r = addon.aggregatePoolQuotaFast(
      input.enabled,
      input.healthCode,
      input.creditsTotal,
      input.creditsFlags,
      input.soonestExpiryMs,
      input.soonestCooldownMs,
      input.nowMs,
    )
    return {
      totalAccounts: r.totalAccounts,
      enabledAccounts: r.enabledAccounts,
      readyAccounts: r.readyAccounts,
      fundedAccounts: r.fundedAccounts,
      usableCredits: r.usableCredits,
      lockedCredits: r.lockedCredits,
      unlimitedAccounts: r.unlimitedAccounts,
      ...(r.hasSoonestExpiry ? { soonestExpiryMs: r.soonestExpiryMs } : {}),
      ...(r.hasSoonestRecovery ? { soonestRecoveryMs: r.soonestRecoveryMs } : {}),
    }
  }
  return aggregatePoolQuotaJs(input)
}

/**
 * O(1)-memory incremental SSE `[DONE]` detector safe across arbitrary TCP chunk splits.
 */
export function createSseDoneTracker(): { feed(chunk: Buffer): boolean; sawDone(): boolean } {
  let done = false
  let tail = ''
  return {
    feed(chunk: Buffer): boolean {
      if (done) return true
      const text = chunk.toString('utf8')
      if (text.includes('[DONE]') || (tail + text).includes('[DONE]')) {
        done = true
        tail = ''
        return true
      }
      tail = (tail + text).slice(-16)
      return false
    },
    sawDone: () => done,
  }
}
