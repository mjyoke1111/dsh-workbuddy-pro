/**
 * Credential resolution for the provider and shim.
 *
 * The ported shim and adapter were written against connect's
 * `WorkBuddyCredentialStore`, which resolves a desktop-app credential and
 * refreshes it. This module presents the same narrow surface — `resolve()` —
 * on top of this plugin's own OAuth credentials ({@link ./credentials.ts}),
 * so the ported code needed no changes to its credential handling.
 *
 * ## Why a thin adapter instead of changing the ported code
 *
 * Keeping the seam identical means the parts that were verified against the
 * live upstream (header construction, chat body preparation, error
 * classification) stay untouched, and only the *source of the credential*
 * differs. That is the whole point of this plugin.
 *
 * ## Single account in Phase 1
 *
 * `resolve()` returns the account that should serve the next request. Phase 1
 * has exactly one decision — when several credentials exist, prefer one whose
 * token is still valid, and fall back to the lexicographically first so the
 * choice is stable rather than arbitrary. Token selection *per conversation*
 * (affinity) and health-based rotation are Phase 2 concerns; leaving them out
 * here keeps this module honest about what it does.
 *
 * @module dsh-workbuddy-oauth/store
 */

import {
  credentialPath,
  displayNameOf,
  isExpired,
  listCredentials,
  readCredential,
  writeCredential,
  type WorkBuddyCredential,
} from './credentials.ts'
import { disabledUids } from './account-state.ts'
import { readCooldowns, writeCooldown, clearCooldown, clearCooldowns } from './cooldown-state.ts'
import type { WorkBuddyRegion } from './region.ts'
import { refreshCredential, needsRefresh } from './refresh.ts'
import {
  activeCooldownsForUid,
  clearScopedCooldowns,
  earliestReadyAtForRequest,
  readScopedCooldowns,
  scopedCooldownKey,
  writeScopedCooldown,
  type CooldownCheckRequest,
  type ScopedCooldownEntry,
} from './scoped-cooldown.ts'
import {
  selectFromPool,
  type AccountCreditSnapshot,
  type RequestRoutingContext,
  type RoutingStrategy,
} from './pool-scheduler.ts'

/** Thrown when no usable credential exists; the shim maps this to HTTP 401. */
export class NotSignedInError extends Error {
  constructor(message = 'Not signed in to WorkBuddy. Run /wb-login to sign in.') {
    super(message)
    this.name = 'NotSignedInError'
  }
}

/** Options for {@link CredentialStore.resolve}. */
export interface ResolveOptions {
  /**
   * Accounts that must not be chosen, typically the ones this same request has
   * already failed on.
   *
   * Written as an exclusion rather than "give me account N" on purpose: the
   * shim knows which uids it already tried, not which one is next. The store
   * keeps ownership of *selection* (region, disabled, cooldown, ring order) and
   * only narrows the candidate set.
   */
  exclude?: readonly string[]
  /** Model & billing hints for scoped cooldowns and free-vs-paid routing. */
  request?: RequestRoutingContext
}

/** What the ported code needs from a credential store. */
export interface CredentialStore {
  /**
   * Resolve the credential to serve the next request; refreshes if needed.
   *
   * @param sessionKey - optional conversation identity. When given, and an
   *   account is already pinned to it and still selectable, that account wins —
   *   so one conversation keeps one account instead of hopping mid-turn.
   * @param options - see {@link ResolveOptions}; used to fail a request over to
   *   a different account without the caller having to name one.
   */
  resolve(sessionKey?: string, options?: ResolveOptions): Promise<WorkBuddyCredential>
  /**
   * When the pool next opens up for `request`, or `undefined` when at least
   * one enabled account can serve right now.
   */
  earliestReadyAt?(request?: CooldownCheckRequest): Promise<number | undefined>
  /**
   * Record a measured credit snapshot (or numeric balance) for one account, or
   * clear it with `undefined`.
   */
  noteCredits?(uid: string, snapshot: AccountCreditSnapshot | number | undefined): void
  /** Read the cached credit snapshot for one account, if measured. */
  getCreditSnapshot?(uid: string): AccountCreditSnapshot | undefined
  /** Record a typed, scoped failure cooldown (persisted to `scoped-cooldowns.json`). */
  noteScopedFailure?(entry: Omit<ScopedCooldownEntry, 'updatedAtMs'>): void
  /** Active cooldown entries for one uid (both scoped and legacy flat entries). */
  getActiveCooldowns?(uid: string, nowMs?: number): ScopedCooldownEntry[]
  /** Active cooldown entries across all uids in this store. */
  getAllActiveCooldowns?(nowMs?: number): ScopedCooldownEntry[]
  /** Clear every persisted cooldown in this store. */
  clearAllFailures?(): Promise<void>
  /** Active routing strategy for this store. */
  getStrategy?(): RoutingStrategy
  /** Update the active routing strategy in memory. */
  setStrategy?(strategy: RoutingStrategy): void
  /** Explicit manual account pin, or `undefined` for automatic routing. */
  getPinnedUid?(): string | undefined
  /** Pin or clear a manual active account override. */
  setPinnedUid?(uid: string | undefined): void
  /** The current credential without refreshing, or `undefined` when none. */
  current(): Promise<WorkBuddyCredential | undefined>
  /**
   * Mark one account as failed, cooling it out of selection until `untilMs`.
   *
   * The store does not decide *how long* a failure cools an account — it only
   * records the deadline, so it needs no knowledge of the upstream's error
   * vocabulary. The shim (which already classifies upstream failures) computes
   * the deadline and hands it over.
   */
  noteFailure(uid: string, untilMs: number): void
  /**
   * Drop `uid`'s cooldown, in memory and on disk.
   *
   * Called after a successful sign-in: a fresh credential is a different
   * session, so a park recorded for the old one (for example a revoked session
   * that needed re-login) no longer describes it. Without this the account
   * stays out of selection for the rest of the park even though the user just
   * fixed it by signing in.
   */
  clearFailure(uid: string): Promise<void>
}

/** How long a conversation keeps its pinned account without a request. */
const SESSION_AFFINITY_TTL_MS = 30 * 60_000

/** Hard upper bound on session-affinity entries so long-running daemons never leak memory. */
export const MAX_SESSION_AFFINITY_ENTRIES = 1024

/**
 * Rotating selection: pick the next ready account in ring order.
 *
 * The single-account rule is stable here because a one-account pool always
 * answers that account; rotation only becomes visible with two or more. Order
 * of preference within one call:
 *
 * 1. unexpired token: choosing an expired one would spend a refresh cycle (and
 *    a rotation) on a request that another account could serve as-is;
 * 2. not currently cooled out (a recently failed account stays parked);
 * 3. ring order from `cursor`, so load spreads instead of always hitting the
 *    lexicographically-first account.
 *
 * When *every* account is cooled out, the soonest-to-recover account is served
 * anyway — refusing would leave the whole pool unusable until a timer fires,
 * and for a personal install a short wait on the least-bad account is better
 * than a hard failure.
 *
 * Pure, and exported so the rule is testable without touching the filesystem.
 * `credentials` are already filtered to one region by the caller: a credential
 * is only ever valid for its own upstream host, so presenting a domestic token
 * to the international service (or vice versa) is an authentication failure,
 * and the caller knows which endpoint it is about to call.
 *
 * @returns the chosen credential and the next cursor, or `undefined` when none.
 */
export function chooseRotating(
  credentials: readonly WorkBuddyCredential[],
  cursor: number,
  cooldownUntilMs: ReadonlyMap<string, number>,
  now: number = Date.now(),
): { credential: WorkBuddyCredential; nextCursor: number } | undefined {
  if (credentials.length === 0) return undefined
  const live = credentials.filter((credential) => !isExpired(credential, 0, now))
  const base = live.length > 0 ? live : credentials
  const ready = base.filter((credential) => (cooldownUntilMs.get(credential.uid) ?? 0) <= now)
  if (ready.length > 0) {
    const index = ((cursor % ready.length) + ready.length) % ready.length
    const credential = ready[index]
    return { credential: credential as WorkBuddyCredential, nextCursor: (index + 1) % ready.length }
  }
  // Everything is cooled out: serve the soonest-to-recover account rather than
  // none. Recovery order, not ring order — the ring is irrelevant when no one is
  // ready.
  const soonest = [...base].sort(
    (a, b) => (cooldownUntilMs.get(a.uid) ?? 0) - (cooldownUntilMs.get(b.uid) ?? 0),
  )[0]
  return soonest === undefined ? undefined : { credential: soonest, nextCursor: 0 }
}

/** Options for {@link createCredentialStore}. */
export interface CredentialStoreOptions {
  /**
   * Region this store serves.
   *
   * Each region gets its own store because a credential is only valid against
   * its own upstream host. Without this filter a domestic and an international
   * account would be interchangeable to a store, and the shim would present the
   * wrong region's token.
   */
  region?: WorkBuddyRegion
  /** Initial routing strategy; defaults to `'expire-first'`. */
  strategy?: RoutingStrategy
  /** Initial explicit account pin, if any. */
  pinnedUid?: string
  /** Clock, injectable for tests. */
  now?: () => number
  /** Refresh hook, injectable for tests. Defaults to {@link refreshCredential}. */
  refresh?: typeof refreshCredential
}

/**
 * Build the credential store the ported shim and adapter consume.
 *
 * `resolve()` refreshes when the chosen token is at or near expiry, and
 * reports {@link NotSignedInError} when nothing is stored — the shim turns that
 * into a 401 carrying the message, so an unconfigured install reports "sign in"
 * rather than an opaque failure.
 */
export function createCredentialStore(options: CredentialStoreOptions = {}): CredentialStore {
  const now = options.now ?? Date.now
  const refresh = options.refresh ?? refreshCredential
  const region = options.region

  let cursor = 0
  let strategy: RoutingStrategy = options.strategy ?? 'expire-first'
  let manualPinnedUid: string | undefined = options.pinnedUid
  const cooldownUntilMs = new Map<string, number>()
  const scopedCooldowns = new Map<string, ScopedCooldownEntry>()
  const creditSnapshots = new Map<string, AccountCreditSnapshot>()

  const cooldownLoaded: Promise<void> = Promise.all([
    readCooldowns(now())
      .then((loaded) => {
        for (const [uid, until] of loaded) cooldownUntilMs.set(uid, until)
      })
      .catch(() => {}),
    readScopedCooldowns(now())
      .then((loaded) => {
        for (const [key, entry] of loaded) scopedCooldowns.set(key, entry)
      })
      .catch(() => {}),
  ]).then(() => undefined)

  const affinity = new Map<string, { uid: string; expiresAt: number }>()

  /** Merge legacy flat cooldowns + scoped cooldowns into one active list. */
  const allCooldownEntries = (nowMs: number): ScopedCooldownEntry[] => {
    const merged: ScopedCooldownEntry[] = []
    for (const [key, entry] of scopedCooldowns) {
      if (entry.untilMs <= nowMs) {
        scopedCooldowns.delete(key)
      } else {
        merged.push(entry)
      }
    }
    for (const [uid, until] of cooldownUntilMs) {
      if (until <= nowMs) {
        cooldownUntilMs.delete(uid)
      } else {
        merged.push({
          uid,
          scope: 'account',
          kind: 'soft_rate',
          untilMs: until,
          updatedAtMs: nowMs,
        })
      }
    }
    return merged
  }

  /** Credentials this store may serve: its own region's, when one is set. */
  const candidates = async (): Promise<readonly WorkBuddyCredential[]> => {
    const all = await listCredentials()
    const byRegion = region === undefined ? all : all.filter((credential) => credential.region === region)
    const disabled = await disabledUids()
    return byRegion.filter((credential) => !disabled.has(credential.uid))
  }

  /** The account pinned to a conversation, when the pin is still alive. */
  const pinnedSessionUid = (sessionKey: string | undefined): string | undefined => {
    if (sessionKey === undefined) return undefined
    const entry = affinity.get(sessionKey)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= now()) {
      affinity.delete(sessionKey)
      return undefined
    }
    // LRU touch so active conversations stay warm.
    affinity.delete(sessionKey)
    affinity.set(sessionKey, entry)
    return entry.uid
  }

  const pinSession = (sessionKey: string | undefined, uid: string): void => {
    if (sessionKey === undefined) return
    const nowMs = now()
    if (affinity.has(sessionKey)) affinity.delete(sessionKey)
    affinity.set(sessionKey, { uid, expiresAt: nowMs + SESSION_AFFINITY_TTL_MS })
    if (affinity.size > MAX_SESSION_AFFINITY_ENTRIES) {
      for (const [k, v] of affinity) {
        if (v.expiresAt <= nowMs) affinity.delete(k)
      }
      while (affinity.size > MAX_SESSION_AFFINITY_ENTRIES) {
        const oldest = affinity.keys().next().value
        if (oldest === undefined) break
        affinity.delete(oldest)
      }
    }
  }

  return {
    async current(): Promise<WorkBuddyCredential | undefined> {
      await cooldownLoaded
      const creds = await candidates()
      const nowMs = now()
      const chosen = selectFromPool({
        credentials: creds,
        strategy,
        pinnedUid: manualPinnedUid,
        cursor,
        cooldowns: allCooldownEntries(nowMs),
        credits: creditSnapshots,
        now: nowMs,
      })
      if (chosen === undefined) return undefined
      cursor = chosen.nextCursor
      return chosen.credential
    },

    async resolve(sessionKey?: string, options?: ResolveOptions): Promise<WorkBuddyCredential> {
      await cooldownLoaded
      const excluded = new Set(options?.exclude ?? [])
      const creds = (await candidates()).filter((credential) => !excluded.has(credential.uid))
      const nowMs = now()
      const selected = selectFromPool({
        credentials: creds,
        strategy,
        pinnedUid: manualPinnedUid,
        sessionPinnedUid: pinnedSessionUid(sessionKey),
        cursor,
        cooldowns: allCooldownEntries(nowMs),
        credits: creditSnapshots,
        request: options?.request,
        now: nowMs,
      })
      if (selected === undefined) throw new NotSignedInError()
      cursor = selected.nextCursor
      const chosen = selected.credential
      pinSession(sessionKey, chosen.uid)

      if (!needsRefresh(chosen, nowMs)) return chosen

      const outcome = await refresh(chosen.uid)
      if (outcome.status === 'failed') {
        throw new NotSignedInError(
          `Session expired for ${displayNameOf(chosen)} — please run /wb-login again. Reason: ${outcome.reason}`,
        )
      }
      const refreshed = await readCredential(credentialPath(chosen.uid))
      return refreshed ?? outcome.credential
    },

    async earliestReadyAt(request?: CooldownCheckRequest): Promise<number | undefined> {
      await cooldownLoaded
      const creds = await candidates()
      if (creds.length === 0) return undefined
      const nowMs = now()
      return earliestReadyAtForRequest(
        creds.map((c) => c.uid),
        allCooldownEntries(nowMs),
        request,
        nowMs,
      )
    },

    noteCredits(uid: string, snapshot: AccountCreditSnapshot | number | undefined): void {
      if (snapshot === undefined) {
        creditSnapshots.delete(uid)
      } else if (typeof snapshot === 'number') {
        const existing = creditSnapshots.get(uid)
        creditSnapshots.set(uid, {
          total: snapshot,
          packs: existing?.packs ?? [],
          ...(existing?.soonestExpiryMs === undefined || snapshot <= 0
            ? {}
            : { soonestExpiryMs: existing.soonestExpiryMs }),
          fetchedAtMs: now(),
        })
      } else {
        creditSnapshots.set(uid, snapshot)
      }
    },

    getCreditSnapshot(uid: string): AccountCreditSnapshot | undefined {
      return creditSnapshots.get(uid)
    },

    noteScopedFailure(input: Omit<ScopedCooldownEntry, 'updatedAtMs'>): void {
      const nowMs = now()
      const entry: ScopedCooldownEntry = { ...input, updatedAtMs: nowMs }
      scopedCooldowns.set(scopedCooldownKey(entry), entry)
      void writeScopedCooldown(entry, nowMs).catch(() => {})
      if (entry.scope === 'account') {
        cooldownUntilMs.set(entry.uid, entry.untilMs)
        void writeCooldown(entry.uid, entry.untilMs, nowMs).catch(() => {})
      }
    },

    getActiveCooldowns(uid: string, nowMs: number = now()): ScopedCooldownEntry[] {
      const scoped = activeCooldownsForUid(scopedCooldowns.values(), uid, nowMs)
      const legacyUntil = cooldownUntilMs.get(uid)
      if (
        legacyUntil !== undefined
        && legacyUntil > nowMs
        && !scoped.some((e) => e.scope === 'account' && e.untilMs >= legacyUntil)
      ) {
        scoped.push({ uid, scope: 'account', kind: 'soft_rate', untilMs: legacyUntil, updatedAtMs: nowMs })
      }
      return scoped.sort((a, b) => a.untilMs - b.untilMs)
    },

    getAllActiveCooldowns(nowMs: number = now()): ScopedCooldownEntry[] {
      return allCooldownEntries(nowMs)
    },

    noteFailure(uid: string, untilMs: number): void {
      const nowMs = now()
      cooldownUntilMs.set(uid, untilMs)
      void writeCooldown(uid, untilMs, nowMs).catch(() => {})
    },

    async clearFailure(uid: string): Promise<void> {
      const nowMs = now()
      cooldownUntilMs.delete(uid)
      for (const [key, entry] of scopedCooldowns) {
        if (entry.uid === uid) scopedCooldowns.delete(key)
      }
      await Promise.all([
        clearCooldown(uid, nowMs).catch(() => false),
        clearScopedCooldowns(uid, nowMs).catch(() => 0),
      ])
    },

    async clearAllFailures(): Promise<void> {
      const nowMs = now()
      cooldownUntilMs.clear()
      scopedCooldowns.clear()
      await Promise.all([
        clearCooldowns().catch(() => {}),
        clearScopedCooldowns(undefined, nowMs).catch(() => 0),
      ])
    },

    getStrategy(): RoutingStrategy {
      return strategy
    },

    setStrategy(next: RoutingStrategy): void {
      strategy = next
    },

    getPinnedUid(): string | undefined {
      return manualPinnedUid
    },

    setPinnedUid(uid: string | undefined): void {
      manualPinnedUid = uid === undefined || uid.trim() === '' ? undefined : uid.trim()
    },
  }
}

/** Persist a freshly signed-in account. */
export async function saveAccount(credential: WorkBuddyCredential): Promise<string> {
  return writeCredential(credential)
}
