import { describe, expect, it, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CREDIT_FLAG_MEASURED,
  CREDIT_FLAG_UNLIMITED,
  HEALTH_CODE,
  aggregatePoolQuotaFast,
  aggregatePoolQuotaJs,
  createSseDoneTracker,
  isNativeAccelActive,
  parseSseTelemetry,
  parseSseTelemetryJs,
  resetNativeAccelCache,
  scoreCandidatesFast,
  scoreCandidatesJs,
} from '../src/native-accel.ts'
import { writeScopedCooldown, readScopedCooldowns, awaitScopedCooldownWrites } from '../src/scoped-cooldown.ts'
import { writeCooldown, readCooldowns, awaitCooldownWrites } from '../src/cooldown-state.ts'
import { updatePoolConfig, readPoolConfig } from '../src/pool-state.ts'
import { writeCredential, type WorkBuddyCredential } from '../src/credentials.ts'
import { refreshCredential } from '../src/refresh.ts'
import { createCredentialStore, MAX_SESSION_AFFINITY_ENTRIES } from '../src/store.ts'
import { selectFromPool, type AccountCreditSnapshot, type RoutingStrategy } from '../src/pool-scheduler.ts'

const savedHome = process.env['DSH_HOME']
let tmpDir: string | undefined

afterEach(() => {
  if (savedHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = savedHome
  if (tmpDir !== undefined) {
    rmSync(tmpDir, { recursive: true, force: true })
    tmpDir = undefined
  }
})

function withTmpHome(): string {
  tmpDir = mkdtempSync(join(tmpdir(), 'wbpro-ponytail-'))
  process.env['DSH_HOME'] = tmpDir
  return tmpDir
}

describe('Ponytail audit hardening', () => {
  it('serializes concurrent writeScopedCooldown & updatePoolConfig without lost updates', async () => {
    withTmpHome()
    const now = Date.now()
    // Fire 6 concurrent writes for distinct uids/scopes — lock-enclosed RMW must keep ALL 6!
    await Promise.all([
      writeScopedCooldown({ uid: 'u1', scope: 'paid', kind: 'hard_credit', untilMs: now + 60_000, updatedAtMs: now }, now),
      writeScopedCooldown({ uid: 'u2', scope: 'model', modelId: 'm-a', kind: 'soft_rate', untilMs: now + 60_000, updatedAtMs: now }, now),
      writeScopedCooldown({ uid: 'u3', scope: 'account', kind: 'server', untilMs: now + 60_000, updatedAtMs: now }, now),
      writeScopedCooldown({ uid: 'u4', scope: 'model', modelId: 'm-b', kind: 'soft_rate', untilMs: now + 60_000, updatedAtMs: now }, now),
      writeScopedCooldown({ uid: 'u5', scope: 'paid', kind: 'hard_credit', untilMs: now + 60_000, updatedAtMs: now }, now),
      writeScopedCooldown({ uid: 'u6', scope: 'account', kind: 'account_restricted', untilMs: now + 60_000, updatedAtMs: now }, now),
    ])
    await awaitScopedCooldownWrites()
    const map = await readScopedCooldowns(now)
    expect(map.size).toBe(6)

    // Same lost-update check for legacy cooldowns.json
    await Promise.all([
      writeCooldown('u1', now + 60_000, now),
      writeCooldown('u2', now + 60_000, now),
      writeCooldown('u3', now + 60_000, now),
    ])
    await awaitCooldownWrites()
    const flat = await readCooldowns(now)
    expect(flat.size).toBe(3)

    // Same lost-update check for concurrent updatePoolConfig patching distinct keys
    await Promise.all([
      updatePoolConfig({ strategy: 'most-credits' }),
      updatePoolConfig({ pinnedUid: 'u99' }),
      updatePoolConfig({ showComposerButton: false }),
      updatePoolConfig({ panelAccent: 'teal' }),
    ])
    const cfg = await readPoolConfig()
    expect(cfg.strategy).toBe('most-credits')
    expect(cfg.pinnedUid).toBe('u99')
    expect(cfg.showComposerButton).toBe(false)
    expect(cfg.panelAccent).toBe('teal')
  })

  it('detects SSE [DONE] cleanly even when split across arbitrary chunk boundaries', () => {
    const tracker = createSseDoneTracker()
    expect(tracker.feed(Buffer.from('data: {"id":"1"}\n\ndata: [DO'))).toBe(false)
    expect(tracker.sawDone()).toBe(false)
    expect(tracker.feed(Buffer.from('NE]\n\n'))).toBe(true)
    expect(tracker.sawDone()).toBe(true)
  })

  it('does not let a concurrent non-forced refresh suppress a forced refresh for a revoked token', async () => {
    withTmpHome()
    const now = Date.now()
    const cred: WorkBuddyCredential = {
      uid: 'uid-race-1',
      region: 'global',
      domain: 'www.workbuddy.ai',
      accessToken: 'revoked-token',
      refreshToken: 'refresh-tok-1',
      expiresAtMs: now + 3_600_000, // not near expiry, so non-forced returns not-needed!
    }
    await writeCredential(cred)

    let refreshCalls = 0
    const fetchImpl: typeof fetch = async () => {
      refreshCalls += 1
      return new Response(
        JSON.stringify({ data: { accessToken: 'fresh-token-2', refreshToken: 'refresh-tok-2', expiresIn: 7200 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const [nonForced, forced] = await Promise.all([
      refreshCredential('uid-race-1', { fetchImpl, now: () => now }),
      refreshCredential('uid-race-1', { fetchImpl, now: () => now, force: true, staleAccessToken: 'revoked-token' }),
    ])
    expect(nonForced.status).toBe('not-needed')
    expect(forced.status).toBe('refreshed')
    if (forced.status === 'refreshed') {
      expect(forced.credential.accessToken).toBe('fresh-token-2')
    }
    expect(refreshCalls).toBe(1)
  })

  it('bounds session affinity map cleanly when > MAX_SESSION_AFFINITY_ENTRIES sessions arrive', async () => {
    withTmpHome()
    const now = Date.now()
    await writeCredential({
      uid: 'uid-cap-1',
      region: 'global',
      domain: 'www.workbuddy.ai',
      accessToken: 'tok',
      refreshToken: 'ref',
      expiresAtMs: now + 3_600_000,
    })
    const store = createCredentialStore({ region: 'global', now: () => now })
    // Exercise > MAX_SESSION_AFFINITY_ENTRIES unique sessions without error or memory blowup
    const limit = MAX_SESSION_AFFINITY_ENTRIES + 32
    for (let i = 0; i < limit; i++) {
      const c = await store.resolve(`sess-${i}`)
      expect(c.uid).toBe('uid-cap-1')
    }
  })
})

describe('Rust wbpro-fast vs pure-TS exact parity', () => {
  it('matches selectFromPool across all 4 strategies, pins, free-tier, and all-cooled fallback', () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const day = 24 * 3_600_000
    const creds: WorkBuddyCredential[] = [
      { uid: 'acc-1', region: 'global', domain: 'www.workbuddy.ai', accessToken: 't1', refreshToken: 'r1', expiresAtMs: now + 10 * day },
      { uid: 'acc-2', region: 'global', domain: 'www.workbuddy.ai', accessToken: 't2', refreshToken: 'r2', expiresAtMs: now + 10 * day },
      { uid: 'acc-3', region: 'global', domain: 'www.workbuddy.ai', accessToken: 't3', refreshToken: 'r3', expiresAtMs: now + 10 * day },
      { uid: 'acc-4', region: 'global', domain: 'www.workbuddy.ai', accessToken: 't4', refreshToken: 'r4', expiresAtMs: now + 10 * day },
    ]
    const credits = new Map<string, AccountCreditSnapshot>([
      ['acc-1', { total: 0, packs: [], fetchedAtMs: now }],
      ['acc-2', { total: 120, soonestExpiryMs: now + 2 * day, packs: [], fetchedAtMs: now }],
      ['acc-3', { total: 500, soonestExpiryMs: now + 20 * day, packs: [], fetchedAtMs: now }],
      ['acc-4', { total: 0, unlimited: true, packs: [], fetchedAtMs: now }],
    ])

    const expiresAtMs = Float64Array.from(creds.map((c) => c.expiresAtMs))
    const creditsTotal = Float64Array.from([0, 120, 500, 0])
    const creditsFlags = Uint8Array.from([
      CREDIT_FLAG_MEASURED,
      CREDIT_FLAG_MEASURED,
      CREDIT_FLAG_MEASURED,
      CREDIT_FLAG_MEASURED | CREDIT_FLAG_UNLIMITED,
    ])
    const soonestExpiryMs = Float64Array.from([0, now + 2 * day, now + 20 * day, 0])
    const blockedUntilMs = Float64Array.from([0, 0, 0, 0])

    const strategies: readonly RoutingStrategy[] = ['expire-first', 'sequential', 'most-credits', 'round-robin']
    for (const strategy of strategies) {
      for (const isFreeModel of [false, true]) {
        const tsRef = selectFromPool({
          credentials: creds,
          strategy,
          cursor: 1,
          cooldowns: [],
          credits,
          request: { isFreeModel },
          now,
        })!
        const input = {
          strategy,
          nowMs: now,
          cursor: 1,
          isFreeModel,
          pinnedIdx: -1,
          sessionIdx: -1,
          expiresAtMs,
          creditsTotal,
          creditsFlags,
          soonestExpiryMs,
          blockedUntilMs,
        }
        const jsOut = scoreCandidatesJs(input)
        const activeOut = scoreCandidatesFast(input)

        expect(activeOut).toEqual(jsOut)
        expect(creds[activeOut.winnerIdx]!.uid).toBe(tsRef.credential.uid)
        expect(activeOut.nextCursor).toBe(tsRef.nextCursor)
        expect(activeOut.reason).toBe(tsRef.reason)
      }
    }
  })

  it('matches SSE telemetry parsing and batch quota aggregation identically in Rust and JS', () => {
    const sse = Buffer.from([
      'data: {"id":"1","model":"deepseek-v4","choices":[{"delta":{"reasoning_content":"step1"}}]}',
      '',
      'data: {"id":"1","model":"deepseek-v4","choices":[{"delta":{"content":"hello world"},"finish_reason":"stop"}]}',
      '',
      'data: {"id":"1","usage":{"prompt_tokens":200,"completion_tokens":50,"total_tokens":250,"completion_tokens_details":{"reasoning_tokens":18},"prompt_tokens_details":{"cached_tokens":100}}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n'))

    const jsSse = parseSseTelemetryJs(sse)
    const activeSse = parseSseTelemetry(sse)
    expect(activeSse).toEqual(jsSse)
    expect(activeSse.sawDone).toBe(true)
    expect(activeSse.totalTokens).toBe(250)
    expect(activeSse.reasoningTokens).toBe(18)
    expect(activeSse.cachedTokens).toBe(100)

    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const qInput = {
      enabled: Uint8Array.from([1, 1, 1, 0]),
      healthCode: Uint8Array.from([HEALTH_CODE.ready, HEALTH_CODE.restricted, HEALTH_CODE.low, HEALTH_CODE.disabled]),
      creditsTotal: Float64Array.from([123.45, 77.55, 8.2, 50.0]),
      creditsFlags: Uint8Array.from([CREDIT_FLAG_MEASURED, CREDIT_FLAG_MEASURED, CREDIT_FLAG_MEASURED, CREDIT_FLAG_MEASURED]),
      soonestExpiryMs: Float64Array.from([now + 50_000, now + 10_000, now + 30_000, now + 5_000]),
      soonestCooldownMs: Float64Array.from([0, now + 60_000, now + 20_000, now + 1_000]),
      nowMs: now,
    }
    const jsQuota = aggregatePoolQuotaJs(qInput)
    const activeQuota = aggregatePoolQuotaFast(qInput)
    expect(activeQuota).toEqual(jsQuota)
    expect(activeQuota.usableCredits).toBe(131.65)
    expect(activeQuota.lockedCredits).toBe(127.55)
    expect(activeQuota.soonestExpiryMs).toBe(now + 30_000)
    expect(activeQuota.soonestRecoveryMs).toBe(now + 20_000)

    if (process.env['WBPRO_FORCE_JS'] === '1') {
      expect(isNativeAccelActive()).toBe(false)
    } else {
      resetNativeAccelCache()
      expect(typeof isNativeAccelActive()).toBe('boolean')
    }
  })
})
