/**
 * Credit-aware, expiry-aware, model-aware multi-account scheduler.
 *
 * Pure and Node-free so both host unit tests and browser/DSH-Go surfaces can
 * share its types and invariants without pulling Node built-ins.
 *
 * ## Routing strategies (for paid models)
 *
 * - `expire-first` (default): drains accounts whose funded packs expire
 *   soonest (e.g. 14-day promo packs before 6-month packs), tie-breaking by
 *   highest remaining balance.
 * - `sequential`: Antigravity-style deterministic drain — keeps traffic on one
 *   healthy funded account until it depletes or cools down, maximizing
 *   server-side prompt-cache locality.
 * - `most-credits`: picks the account with the highest remaining balance
 *   (unlimited first), ideal for high-multiplier models.
 * - `round-robin`: spreads requests across all funded accounts in ring order,
 *   ideal for high concurrency / parallel agent swarms.
 *
 * ## Free-model routing (`isFreeModel: true`, e.g. `hy4flash-free`)
 *
 * Free models prefer healthy **zero-credit** accounts first so free traffic
 * does not spend rate-limit headroom or risk-control budget on funded
 * accounts.
 *
 * @module dsh-workbuddy-pro/pool-scheduler
 */

import type { WorkBuddyCredential } from './credentials.ts'
import { isExpired } from './credentials.ts'
import {
  blockingCooldownFor,
  isBlockedForRequest,
  type CooldownCheckRequest,
  type ScopedCooldownEntry,
} from './scoped-cooldown.ts'

/** Supported automatic pool routing strategies. */
export type RoutingStrategy = 'expire-first' | 'sequential' | 'most-credits' | 'round-robin'

/** Ordered list of all valid strategies (for CLI/UI validation and display). */
export const ALL_ROUTING_STRATEGIES: readonly RoutingStrategy[] = [
  'expire-first',
  'sequential',
  'most-credits',
  'round-robin',
] as const

/** Type guard for user-supplied routing strategy values. */
export function isRoutingStrategy(value: unknown): value is RoutingStrategy {
  return typeof value === 'string' && (ALL_ROUTING_STRATEGIES as readonly string[]).includes(value)
}

/** One credit package and its optional expiry timestamp. */
export interface CreditPackInfo {
  packageName: string
  remain: number
  size: number
  unlimited?: true
  /** Epoch ms when this pack / cycle expires, when upstream provides it. */
  expiresAtMs?: number
}

/** Cached credit snapshot for one account. */
export interface AccountCreditSnapshot {
  total: number
  unlimited?: true
  /** Earliest expiry timestamp among packs that still have `remain > 0`. */
  soonestExpiryMs?: number
  packs: readonly CreditPackInfo[]
  fetchedAtMs: number
}

/** Per-request routing hints derived from the outbound chat body + catalog. */
export interface RequestRoutingContext extends CooldownCheckRequest {
  /** Credit multiplier if known (e.g. `0` for free, `0.14`, `6.67`). */
  creditMultiplier?: number
}

/** Full input to {@link selectFromPool}. */
export interface PoolSelectionInput {
  credentials: readonly WorkBuddyCredential[]
  strategy: RoutingStrategy
  /** Explicit user pin (`/wb-use <uid>` or UI switcher). */
  pinnedUid?: string | undefined
  /** Conversation-level affinity pin (`x-session-id`). */
  sessionPinnedUid?: string | undefined
  /** Current ring cursor for round-robin / free-model spreading. */
  cursor: number
  /** Active scoped cooldown entries (plus any legacy flat cooldowns). */
  cooldowns: readonly ScopedCooldownEntry[]
  /** Latest measured credit balances per uid. */
  credits: ReadonlyMap<string, AccountCreditSnapshot>
  /** Model & billing context for this request. */
  request?: RequestRoutingContext | undefined
  /** Current epoch milliseconds. */
  now?: number | undefined
}

/** Selection output plus why the winner was chosen (for telemetry/logging). */
export interface PoolSelectionResult {
  credential: WorkBuddyCredential
  nextCursor: number
  reason: 'manual_pin' | 'session_affinity' | 'free_zero_credit' | 'strategy' | 'all_cooled_fallback'
}

/**
 * Effective numeric credit balance for sorting:
 * - `unlimited: true` → `Infinity` (never misclassified as zero!)
 * - unmeasured (`undefined`) → `undefined` (optimistically usable)
 * - measured finite → `Math.max(0, total)`
 */
export function effectiveCreditValue(snapshot: AccountCreditSnapshot | undefined): number | undefined {
  if (snapshot === undefined) return undefined
  if (snapshot.unlimited === true) return Number.POSITIVE_INFINITY
  return Math.max(0, snapshot.total)
}

/** True only when we have measured this account to be at 0 credits (and not unlimited). */
export function isKnownEmpty(snapshot: AccountCreditSnapshot | undefined): boolean {
  const val = effectiveCreditValue(snapshot)
  return val !== undefined && val <= 0
}

/** True when we have measured positive or unlimited credits. */
export function isKnownFunded(snapshot: AccountCreditSnapshot | undefined): boolean {
  const val = effectiveCreditValue(snapshot)
  return val !== undefined && val > 0
}

/** Build an {@link AccountCreditSnapshot} from raw packs + flags. */
export function buildCreditSnapshot(
  input: { total: number; unlimited?: true; accounts: readonly CreditPackInfo[] },
  fetchedAtMs: number = Date.now(),
): AccountCreditSnapshot {
  let soonestExpiryMs: number | undefined
  for (const pack of input.accounts) {
    if (pack.remain <= 0 && pack.unlimited !== true) continue
    if (pack.expiresAtMs !== undefined && Number.isFinite(pack.expiresAtMs) && pack.expiresAtMs > 0) {
      if (soonestExpiryMs === undefined || pack.expiresAtMs < soonestExpiryMs) {
        soonestExpiryMs = pack.expiresAtMs
      }
    }
  }
  return {
    total: input.total,
    ...(input.unlimited === true ? { unlimited: true as const } : {}),
    ...(soonestExpiryMs === undefined ? {} : { soonestExpiryMs }),
    packs: input.accounts,
    fetchedAtMs,
  }
}

/**
 * Expiry comparison bucket (1 calendar day) so two promo packs issued on the
 * same day (e.g. minutes apart) tie and share load via ring rotation while
 * packs expiring on earlier days always drain first.
 */
const EXPIRY_BUCKET_MS = 24 * 3_600_000

function expiryBucket(snap: AccountCreditSnapshot | undefined): number {
  const exp = snap?.soonestExpiryMs
  if (exp === undefined || !Number.isFinite(exp)) return Number.POSITIVE_INFINITY
  return Math.floor(exp / EXPIRY_BUCKET_MS)
}

function scoreExpireFirst(
  cred: WorkBuddyCredential,
  credits: ReadonlyMap<string, AccountCreditSnapshot>,
): [number, number, number] {
  const s = credits.get(cred.uid)
  const fundedRank = isKnownFunded(s) ? 0 : 1
  const expRank = expiryBucket(s)
  const balRank = -(effectiveCreditValue(s) ?? -1)
  return [fundedRank, expRank, balRank]
}

function scoreMostCredits(
  cred: WorkBuddyCredential,
  credits: ReadonlyMap<string, AccountCreditSnapshot>,
): [number, number, number] {
  const s = credits.get(cred.uid)
  const fundedRank = isKnownFunded(s) ? 0 : 1
  const balRank = -(effectiveCreditValue(s) ?? -1)
  const expRank = expiryBucket(s)
  return [fundedRank, balRank, expRank]
}

function compareTuples(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  if (a[2] !== b[2]) return a[2] - b[2]
  return 0
}

function pickBestWithTieRotation(
  pool: readonly WorkBuddyCredential[],
  cursor: number,
  scorer: (cred: WorkBuddyCredential) => [number, number, number],
): { credential: WorkBuddyCredential; nextCursor: number } {
  const scored = pool.map((cred) => ({ cred, score: scorer(cred) }))
  scored.sort((a, b) => compareTuples(a.score, b.score) || a.cred.uid.localeCompare(b.cred.uid))
  const bestScore = scored[0]!.score
  const tied = scored.filter((item) => compareTuples(item.score, bestScore) === 0).map((item) => item.cred)
  if (tied.length === 1) return { credential: tied[0] as WorkBuddyCredential, nextCursor: cursor }
  return pickRing(tied, cursor)
}

function pickRing(
  pool: readonly WorkBuddyCredential[],
  cursor: number,
): { credential: WorkBuddyCredential; nextCursor: number } {
  const index = ((cursor % pool.length) + pool.length) % pool.length
  return {
    credential: pool[index] as WorkBuddyCredential,
    nextCursor: (index + 1) % pool.length,
  }
}

/**
 * Select the best account to serve one request given strategy, pins, scoped
 * cooldowns, and credit snapshots.
 */
export function selectFromPool(input: PoolSelectionInput): PoolSelectionResult | undefined {
  const {
    credentials,
    strategy,
    pinnedUid,
    sessionPinnedUid,
    cursor,
    cooldowns,
    credits,
    request = {},
    now = Date.now(),
  } = input

  if (credentials.length === 0) return undefined

  const live = credentials.filter((c) => !isExpired(c, 0, now))
  const base = live.length > 0 ? live : credentials
  const ready = base.filter((c) => !isBlockedForRequest(cooldowns, c.uid, request, now))

  if (ready.length === 0) {
    // Everything is cooled out for this request: pick the soonest to recover.
    const soonest = [...base].sort((a, b) => {
      const ua = blockingCooldownFor(cooldowns, a.uid, request, now)?.untilMs ?? 0
      const ub = blockingCooldownFor(cooldowns, b.uid, request, now)?.untilMs ?? 0
      return ua - ub
    })[0]
    return soonest === undefined
      ? undefined
      : { credential: soonest, nextCursor: 0, reason: 'all_cooled_fallback' }
  }

  // 1. Explicit manual pin wins whenever the pinned account is ready.
  if (pinnedUid !== undefined && pinnedUid !== '') {
    const pinned = ready.find((c) => c.uid === pinnedUid)
    if (pinned !== undefined) {
      return { credential: pinned, nextCursor: cursor, reason: 'manual_pin' }
    }
  }

  // 2. Free-model path (`x0.00` models): keep funded accounts clean by using
  //    healthy zero-credit accounts first.
  if (request.isFreeModel === true) {
    const zeroCredit = ready.filter((c) => isKnownEmpty(credits.get(c.uid)))
    const preferred = zeroCredit.length > 0 ? zeroCredit : ready
    if (sessionPinnedUid !== undefined) {
      const sticky = preferred.find((c) => c.uid === sessionPinnedUid)
      if (sticky !== undefined) {
        return { credential: sticky, nextCursor: cursor, reason: 'session_affinity' }
      }
    }
    const picked = pickRing(preferred, cursor)
    return {
      credential: picked.credential,
      nextCursor: picked.nextCursor,
      reason: zeroCredit.length > 0 ? 'free_zero_credit' : 'strategy',
    }
  }

  // 3. Paid-model path: filter out accounts known to be at zero credit while
  //    another ready account is funded or unmeasured.
  const viable = ready.filter((c) => !isKnownEmpty(credits.get(c.uid)))
  const pool = viable.length > 0 ? viable : ready

  // Session affinity holds ONLY while the pinned account remains in the viable
  // paid tier (fixes upstream bug where affinity stayed glued to 0-credit accounts).
  if (sessionPinnedUid !== undefined) {
    const sticky = pool.find((c) => c.uid === sessionPinnedUid)
    if (sticky !== undefined) {
      return { credential: sticky, nextCursor: cursor, reason: 'session_affinity' }
    }
  }

  if (strategy === 'expire-first') {
    const picked = pickBestWithTieRotation(pool, cursor, (c) => scoreExpireFirst(c, credits))
    return { credential: picked.credential, nextCursor: picked.nextCursor, reason: 'strategy' }
  }

  if (strategy === 'most-credits') {
    const picked = pickBestWithTieRotation(pool, cursor, (c) => scoreMostCredits(c, credits))
    return { credential: picked.credential, nextCursor: picked.nextCursor, reason: 'strategy' }
  }

  if (strategy === 'sequential') {
    const ordered = [...pool].sort((a, b) => {
      const fa = isKnownFunded(credits.get(a.uid))
      const fb = isKnownFunded(credits.get(b.uid))
      if (fa !== fb) return fa ? -1 : 1
      return a.uid.localeCompare(b.uid)
    })
    return { credential: ordered[0] as WorkBuddyCredential, nextCursor: cursor, reason: 'strategy' }
  }

  // Default / 'round-robin': spread evenly across the viable pool.
  const picked = pickRing(pool, cursor)
  return { credential: picked.credential, nextCursor: picked.nextCursor, reason: 'strategy' }
}
