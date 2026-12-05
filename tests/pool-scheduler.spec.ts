import { describe, expect, it } from 'vitest'
import {
  buildCreditSnapshot,
  effectiveCreditValue,
  selectFromPool,
  type AccountCreditSnapshot,
} from '../src/pool-scheduler.ts'
import { deriveConversationId, parsePackExpiryMs } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/credentials.ts'

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0)
const DAY = 24 * 3_600_000

function cred(uid: string, overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  return {
    accessToken: `at-${uid}`,
    refreshToken: `rt-${uid}`,
    expiresAtMs: NOW + 7 * DAY,
    domain: 'www.workbuddy.ai',
    uid,
    region: 'global',
    ...overrides,
  }
}

function snap(total: number, expiresInDays?: number, unlimited?: true): AccountCreditSnapshot {
  const expiresAtMs = expiresInDays === undefined ? undefined : NOW + expiresInDays * DAY
  return buildCreditSnapshot(
    {
      total,
      ...(unlimited === true ? { unlimited: true as const } : {}),
      accounts: [
        {
          packageName: 'Pack',
          remain: total,
          size: Math.max(total, 100),
          ...(unlimited === true ? { unlimited: true as const } : {}),
          ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        },
      ],
    },
    NOW,
  )
}

describe('pool-scheduler', () => {
  it('treats unlimited enterprise accounts (total=0, unlimited=true) as Infinity, never zero', () => {
    const unlimitedSnap = snap(0, undefined, true)
    expect(effectiveCreditValue(unlimitedSnap)).toBe(Number.POSITIVE_INFINITY)

    const pool = [cred('a-empty'), cred('b-unlimited')]
    const credits = new Map([
      ['a-empty', snap(0)],
      ['b-unlimited', unlimitedSnap],
    ])
    const picked = selectFromPool({
      credentials: pool,
      strategy: 'most-credits',
      cursor: 0,
      cooldowns: [],
      credits,
      now: NOW,
    })
    expect(picked?.credential.uid).toBe('b-unlimited')
  })

  it('expire-first drains soonest-expiring promo packs before long-lived packs', () => {
    const pool = [cred('a-zero'), cred('b-6month'), cred('c-14day')]
    const credits = new Map([
      ['a-zero', snap(0, 10)],
      ['b-6month', snap(100, 180)],
      ['c-14day', snap(250, 14)],
    ])
    const picked = selectFromPool({
      credentials: pool,
      strategy: 'expire-first',
      cursor: 0,
      cooldowns: [],
      credits,
      now: NOW,
    })
    expect(picked?.credential.uid).toBe('c-14day')
  })

  it('expire-first rotates evenly across accounts expiring on the same day', () => {
    const pool = [cred('a-empty'), cred('b-promo1'), cred('c-promo2')]
    const credits = new Map([
      ['a-empty', snap(0)],
      ['b-promo1', snap(250, 14)],
      ['c-promo2', snap(250, 14)],
    ])
    const first = selectFromPool({
      credentials: pool,
      strategy: 'expire-first',
      cursor: 0,
      cooldowns: [],
      credits,
      now: NOW,
    })
    const second = selectFromPool({
      credentials: pool,
      strategy: 'expire-first',
      cursor: first?.nextCursor ?? 0,
      cooldowns: [],
      credits,
      now: NOW,
    })
    expect(first?.credential.uid).toBe('b-promo1')
    expect(second?.credential.uid).toBe('c-promo2')
  })

  it('most-credits picks the fattest balance first', () => {
    const pool = [cred('a-30'), cred('b-250'), cred('c-130')]
    const credits = new Map([
      ['a-30', snap(30, 5)],
      ['b-250', snap(250, 14)],
      ['c-130', snap(130, 90)],
    ])
    const picked = selectFromPool({
      credentials: pool,
      strategy: 'most-credits',
      cursor: 0,
      cooldowns: [],
      credits,
      now: NOW,
    })
    expect(picked?.credential.uid).toBe('b-250')
  })

  it('sequential drains the first funded account deterministically for cache locality', () => {
    const pool = [cred('a-empty'), cred('b-funded'), cred('c-funded')]
    const credits = new Map([
      ['a-empty', snap(0)],
      ['b-funded', snap(250, 14)],
      ['c-funded', snap(250, 14)],
    ])
    const r1 = selectFromPool({ credentials: pool, strategy: 'sequential', cursor: 0, cooldowns: [], credits, now: NOW })
    const r2 = selectFromPool({ credentials: pool, strategy: 'sequential', cursor: r1?.nextCursor ?? 0, cooldowns: [], credits, now: NOW })
    expect(r1?.credential.uid).toBe('b-funded')
    expect(r2?.credential.uid).toBe('b-funded')
  })

  it('routes free (x0.00) models to healthy zero-credit accounts first to protect funded accounts', () => {
    const pool = [cred('a-funded'), cred('b-zero'), cred('c-zero2')]
    const credits = new Map([
      ['a-funded', snap(250, 14)],
      ['b-zero', snap(0)],
      ['c-zero2', snap(0)],
    ])
    const r1 = selectFromPool({
      credentials: pool,
      strategy: 'expire-first',
      cursor: 0,
      cooldowns: [],
      credits,
      request: { modelId: 'hy4flash-free', isFreeModel: true },
      now: NOW,
    })
    expect(r1?.credential.uid).toBe('b-zero')
    expect(r1?.reason).toBe('free_zero_credit')
  })

  it('drops session affinity when the pinned session account becomes zero-credit on paid models', () => {
    const pool = [cred('a-drained'), cred('b-funded')]
    const credits = new Map([
      ['a-drained', snap(0)],
      ['b-funded', snap(250, 14)],
    ])
    const picked = selectFromPool({
      credentials: pool,
      strategy: 'expire-first',
      sessionPinnedUid: 'a-drained',
      cursor: 0,
      cooldowns: [],
      credits,
      request: { modelId: 'deepseek-v4.1-flash', isFreeModel: false },
      now: NOW,
    })
    expect(picked?.credential.uid).toBe('b-funded')
  })

  it('honours explicit manual pin when ready and fails over when cooled out', () => {
    const pool = [cred('a-low'), cred('b-high')]
    const credits = new Map([
      ['a-low', snap(30, 90)],
      ['b-high', snap(250, 14)],
    ])
    const pinned = selectFromPool({
      credentials: pool,
      strategy: 'most-credits',
      pinnedUid: 'a-low',
      cursor: 0,
      cooldowns: [],
      credits,
      now: NOW,
    })
    expect(pinned?.credential.uid).toBe('a-low')
    expect(pinned?.reason).toBe('manual_pin')

    const failedOver = selectFromPool({
      credentials: pool,
      strategy: 'most-credits',
      pinnedUid: 'a-low',
      cursor: 0,
      cooldowns: [{ uid: 'a-low', scope: 'paid', kind: 'hard_credit', untilMs: NOW + 60_000, updatedAtMs: NOW }],
      credits,
      request: { modelId: 'deepseek-v4.1-flash', isFreeModel: false },
      now: NOW,
    })
    expect(failedOver?.credential.uid).toBe('b-high')
  })

  it('parses DeductionEndTime and CycleEndTime while ignoring sentinel 9999 dates', () => {
    expect(parsePackExpiryMs({ DeductionEndTime: 1797637177000 })).toBe(1797637177000)
    expect(parsePackExpiryMs({ CycleEndTime: '2026-12-19 07:39:37' })).toBe(Date.parse('2026-12-19T07:39:37+08:00'))
    expect(parsePackExpiryMs({ CycleEndTime: '9999-99-99 99:99:99' })).toBeUndefined()
    expect(parsePackExpiryMs({ DeductionEndTime: 0 })).toBeUndefined()
  })

  it('derives deterministic UUIDv4 conversation IDs per (uid, sessionKey)', () => {
    const a1 = deriveConversationId('uid-1', 'session-abc')
    const a2 = deriveConversationId('uid-1', 'session-abc')
    const b1 = deriveConversationId('uid-2', 'session-abc')
    const c1 = deriveConversationId('uid-1', 'session-xyz')
    expect(a1).toBe(a2)
    expect(a1).not.toBe(b1)
    expect(a1).not.toBe(c1)
    expect(a1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})
