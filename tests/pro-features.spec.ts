import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  awaitPoolStateWrites,
  computeAccountHealth,
  readPoolConfig,
  summarizePool,
  updatePoolConfig,
  type PoolAccountSnapshot,
  type PoolStateDocument,
} from '../src/pool-state.ts'
import { createControlKey, workBuddyControlHandler } from '../src/control-route.ts'
import { WORKBUDDY_CONTROL_KEY_HEADER } from '../src/status-paths.ts'
import { registerCommands } from '../src/commands.ts'
import { buildDshGoSnapshot, buildDshGoView, registerDshGoPanel } from '../src/dshgo-panel.ts'
import { writeCredential, type WorkBuddyCredential } from '../src/credentials.ts'

let home: string
const savedHome = process.env['DSH_HOME']

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'wb-pro-'))
  process.env['DSH_HOME'] = home
})

afterEach(async () => {
  await awaitPoolStateWrites()
  if (savedHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = savedHome
  await rm(home, { recursive: true, force: true })
})

describe('pool-state health & summary', () => {
  const now = 1_796_400_000_000

  it('classifies all 7 health states accurately', () => {
    expect(computeAccountHealth({ enabled: false, cooldowns: [], now })).toBe('disabled')
    expect(computeAccountHealth({
      enabled: true,
      cooldowns: [{ uid: 'u', scope: 'account', kind: 'account_restricted', untilMs: now + 60_000, updatedAtMs: now }],
      now,
    })).toBe('restricted')
    expect(computeAccountHealth({
      enabled: true,
      cooldowns: [{ uid: 'u', scope: 'account', kind: 'session_dead', untilMs: now + 60_000, updatedAtMs: now }],
      now,
    })).toBe('session_dead')
    expect(computeAccountHealth({
      enabled: true,
      cooldowns: [],
      credits: { total: 0, packs: [], fetchedAtMs: now },
      now,
    })).toBe('empty')
    expect(computeAccountHealth({
      enabled: true,
      cooldowns: [],
      credits: { total: 5, packs: [], fetchedAtMs: now },
      now,
    })).toBe('low')
    expect(computeAccountHealth({
      enabled: true,
      cooldowns: [{ uid: 'u', scope: 'model', modelId: 'm', kind: 'soft_rate', untilMs: now + 60_000, updatedAtMs: now }],
      credits: { total: 250, packs: [], fetchedAtMs: now },
      now,
    })).toBe('cooling')
    expect(computeAccountHealth({
      enabled: true,
      cooldowns: [],
      credits: { total: 250, packs: [], fetchedAtMs: now },
      now,
    })).toBe('ready')
  })

  it('separates usable vs locked credits in summarizePool', () => {
    const accounts: PoolAccountSnapshot[] = [
      {
        uid: 'u1', label: 'active@example.com', region: 'global', enabled: true, expiresAtMs: now + 999_999,
        health: 'ready',
        credits: { total: 250, soonestExpiryMs: now + 14 * 86_400_000, packs: [{ packageName: 'Bonus', remain: 250, size: 250 }], fetchedAtMs: now },
        cooldowns: [], requestsOk: 3, requestsFailed: 0, isPinned: false, isLastServed: true,
      },
      {
        uid: 'u2', label: 'restricted@example.com', region: 'global', enabled: true, expiresAtMs: now + 999_999,
        health: 'restricted',
        credits: { total: 130, packs: [{ packageName: 'Bonus', remain: 130, size: 130 }], fetchedAtMs: now },
        cooldowns: [{ uid: 'u2', scope: 'account', kind: 'account_restricted', untilMs: now + 1_800_000, updatedAtMs: now }],
        requestsOk: 0, requestsFailed: 1, isPinned: false, isLastServed: false,
      },
    ]
    const summary = summarizePool(accounts, now)
    expect(summary.usableCredits).toBe(250)
    expect(summary.lockedCredits).toBe(130)
    expect(summary.readyAccounts).toBe(1)
    expect(summary.soonestExpiryMs).toBe(now + 14 * 86_400_000)
    expect(summary.soonestRecoveryMs).toBe(now + 1_800_000)
  })

  it('persists pool-config.json updates atomically', async () => {
    const initial = await readPoolConfig()
    expect(initial.strategy).toBe('expire-first')
    expect(initial.showComposerButton).toBe(true)

    const updated = await updatePoolConfig({
      strategy: 'most-credits',
      pinnedUid: 'uid-42',
      defaultRegion: 'global',
      showComposerButton: false,
      lastConfigShowComposerButton: true,
    })
    expect(updated.strategy).toBe('most-credits')
    expect(updated.pinnedUid).toBe('uid-42')
    expect(updated.defaultRegion).toBe('global')
    expect(updated.showComposerButton).toBe(false)
    expect(updated.lastConfigShowComposerButton).toBe(true)

    const reloaded = await readPoolConfig()
    expect(reloaded.strategy).toBe('most-credits')
    expect(reloaded.pinnedUid).toBe('uid-42')
    expect(reloaded.defaultRegion).toBe('global')
    expect(reloaded.showComposerButton).toBe(false)
    expect(reloaded.lastConfigShowComposerButton).toBe(true)
  })
})

describe('Pro control-route actions', () => {
  async function post(deps: Parameters<typeof workBuddyControlHandler>[0], payload: unknown) {
    const key = createControlKey()
    const handler = workBuddyControlHandler(deps, key)
    let status = 0
    let body = ''
    const res = { writeHead: (c: number) => { status = c; return res }, end: (s: string) => { body = s; return res } }
    const req = {
      method: 'POST',
      headers: { host: '127.0.0.1:43120', [WORKBUDDY_CONTROL_KEY_HEADER]: key },
      async *[Symbol.asyncIterator]() { yield JSON.stringify(payload) },
    }
    await handler(req as never, res as never)
    return { status, body: JSON.parse(body) }
  }

  it('handles set-strategy, set-pinned-account, clear-cooldown, refresh-all-credits, and set-show-composer-button', async () => {
    const setStrategy = vi.fn(async (s) => ({ state: 'ok', strategy: s }))
    const setPinnedAccount = vi.fn(async (uid) => ({ state: 'ok', pinnedUid: uid }))
    const clearCooldown = vi.fn(async () => ({ state: 'ok' }))
    const refreshAllCredits = vi.fn(async () => ({ state: 'ok' }))
    const setShowComposerButton = vi.fn(async (enabled: boolean) => ({ state: 'ok', reason: enabled ? 'shown' : 'hidden' }))
    const deps = {
      probe: vi.fn(),
      clear: vi.fn(),
      setStrategy,
      setPinnedAccount,
      clearCooldown,
      refreshAllCredits,
      setShowComposerButton,
    }

    expect((await post(deps, { action: 'set-strategy', strategy: 'sequential' })).status).toBe(200)
    expect(setStrategy).toHaveBeenCalledWith('sequential')
    expect((await post(deps, { action: 'set-strategy', strategy: 'bogus' })).status).toBe(400)

    expect((await post(deps, { action: 'set-pinned-account', uid: 'uid-1' })).status).toBe(200)
    expect((await post(deps, { action: 'set-pinned-account', uid: null })).status).toBe(200)
    expect(setPinnedAccount).toHaveBeenNthCalledWith(1, 'uid-1')
    expect(setPinnedAccount).toHaveBeenNthCalledWith(2, null)

    expect((await post(deps, { action: 'clear-cooldown' })).status).toBe(200)
    expect(clearCooldown).toHaveBeenCalledWith(undefined)

    expect((await post(deps, { action: 'refresh-all-credits' })).status).toBe(200)
    expect(refreshAllCredits).toHaveBeenCalledOnce()

    expect((await post(deps, { action: 'set-show-composer-button', enabled: false })).status).toBe(200)
    expect(setShowComposerButton).toHaveBeenCalledWith(false)
    expect((await post(deps, { action: 'set-show-composer-button', enabled: 'yes' })).status).toBe(400)
  })
})

describe('Pro commands (batch login, strategy, pin, coexistence fallback)', () => {
  it('supports batch /wb-login global 2 with background auto-poll and respects defaultRegion', async () => {
    const defs = new Map<string, { handler: (arg: { rawInput: string; signal: AbortSignal }) => Promise<{ kind: string; text: string }> }>()
    const ctx = {
      commands: { register: (d: { name: string; handler: never }) => { defs.set(d.name, d); return () => {} } },
    } as unknown as Context

    let seq = 0
    const logins = {
      begin: vi.fn(async (region: string) => ({ region, state: `st-${++seq}`, url: `https://www.workbuddy.ai/login?state=st-${seq}` })),
      complete: vi.fn(),
    }
    const startBackgroundPoll = vi.fn()
    registerCommands(ctx, logins as never, {
      complete: vi.fn(),
      remove: vi.fn(),
      userQuestions: undefined,
      warn: vi.fn(),
      defaultRegion: () => 'global',
      startBackgroundPoll,
    })

    const batch = await defs.get('wb-login')!.handler({ rawInput: 'global 2', signal: new AbortController().signal })
    expect(batch.kind).toBe('success')
    expect(batch.text).toContain('state=st-1')
    expect(batch.text).toContain('state=st-2')
    expect(startBackgroundPoll).toHaveBeenCalledTimes(2)

    // No arg uses defaultRegion ('global').
    await defs.get('wb-login')!.handler({ rawInput: '', signal: new AbortController().signal })
    expect(logins.begin).toHaveBeenLastCalledWith('global')
  })

  it('falls back to wbp-* if wb-* commands are already claimed by another plugin', () => {
    const registered: string[] = []
    const ctx = {
      commands: {
        register: (d: { name: string }) => {
          if (d.name === 'wb-login') throw new Error('already registered')
          registered.push(d.name)
          return () => {}
        },
      },
    } as unknown as Context
    registerCommands(ctx, { begin: vi.fn(), complete: vi.fn() } as never, {
      complete: vi.fn(),
      remove: vi.fn(),
      userQuestions: undefined,
      warn: vi.fn(),
    })
    expect(registered).toContain('wbp-login')
    expect(registered).toContain('wb-mode')
  })

  it('switches strategy via /wb-mode and pins/unpins via /wb-use', async () => {
    const cred: WorkBuddyCredential = {
      accessToken: 'at', refreshToken: 'rt', expiresAtMs: Date.now() + 3_600_000,
      domain: 'www.workbuddy.ai', uid: 'demo-uid-1111', nickname: 'alice@example.com', region: 'global',
    }
    await writeCredential(cred)

    const defs = new Map<string, { handler: (arg: { rawInput: string; signal: AbortSignal }) => Promise<{ kind: string; text: string }> }>()
    const ctx = {
      commands: { register: (d: { name: string; handler: never }) => { defs.set(d.name, d); return () => {} } },
    } as unknown as Context

    const setStrategy = vi.fn(async () => {})
    const setPinnedAccount = vi.fn(async () => {})
    registerCommands(ctx, { begin: vi.fn(), complete: vi.fn() } as never, {
      complete: vi.fn(),
      remove: vi.fn(),
      userQuestions: undefined,
      warn: vi.fn(),
      setStrategy,
      setPinnedAccount,
    })

    const m = await defs.get('wb-mode')!.handler({ rawInput: 'sequential', signal: new AbortController().signal })
    expect(m.kind).toBe('success')
    expect(setStrategy).toHaveBeenCalledWith('sequential')

    const u = await defs.get('wb-use')!.handler({ rawInput: 'demo', signal: new AbortController().signal })
    expect(u.kind).toBe('success')
    expect(setPinnedAccount).toHaveBeenCalledWith('demo-uid-1111')

    const a = await defs.get('wb-use')!.handler({ rawInput: 'auto', signal: new AbortController().signal })
    expect(a.kind).toBe('success')
    expect(setPinnedAccount).toHaveBeenCalledWith(null)
  })
})

describe('DSH-Go native console panel', () => {
  it('renders valid View v2 for both empty and populated pools within DSH-Go size budgets', () => {
    const emptyView = buildDshGoView(undefined)
    expect(emptyView['v']).toBe(2)
    expect(JSON.stringify(emptyView).length).toBeLessThan(32_768)

    const now = Date.now()
    const pool: PoolStateDocument = {
      version: 1,
      updatedAtMs: now,
      strategy: 'expire-first',
      stableConversationId: true,
      lastServed: { uid: 'u1', label: 'alice@example.com', region: 'global', modelId: 'deepseek-v4.1-flash', atMs: now, ok: true },
      summary: {
        totalAccounts: 2, enabledAccounts: 2, readyAccounts: 1, fundedAccounts: 1,
        usableCredits: 250, lockedCredits: 0, unlimitedAccounts: 0, soonestExpiryMs: now + 14 * 86_400_000,
      },
      accounts: [
        {
          uid: 'u1', label: 'alice@example.com', region: 'global', enabled: true, expiresAtMs: now + 3_600_000,
          health: 'ready',
          credits: { total: 250, soonestExpiryMs: now + 14 * 86_400_000, packs: [{ packageName: 'Bonus', remain: 250, size: 250 }], fetchedAtMs: now },
          cooldowns: [], requestsOk: 4, requestsFailed: 0, isPinned: false, isLastServed: true,
        },
        {
          uid: 'u2', label: 'bob@example.com', region: 'global', enabled: true, expiresAtMs: now + 3_600_000,
          health: 'empty',
          credits: { total: 0, packs: [{ packageName: 'Bonus', remain: 0, size: 30 }], fetchedAtMs: now },
          cooldowns: [], requestsOk: 0, requestsFailed: 1, isPinned: false, isLastServed: false,
        },
      ],
    }

    const view = buildDshGoView(pool, now)
    const snap = buildDshGoSnapshot(pool, now)
    expect(view['v']).toBe(2)
    expect(view['accent']).toBe('indigo')
    expect(JSON.stringify(view).length).toBeLessThan(32_768)
    expect(JSON.stringify(snap).length).toBeLessThan(32_768)
    expect(snap['poolBadge']).toBe('1 READY')

    const compactView = buildDshGoView(pool, now, 'en', { panelLayout: 'compact', panelAccent: 'violet', showCreditChart: false })
    expect(compactView['v']).toBe(2)
    expect(compactView['accent']).toBe('violet')
    expect(JSON.stringify(compactView).length).toBeLessThan(32_768)
  })

  it('registers via ctx.inject(["dshGo"]) and wires panel actions cleanly', async () => {
    const panels = new Map<string, {
      view: (s?: unknown, caps?: { locale?: string }) => Record<string, unknown>
      actions: Record<string, (s: unknown, e?: { value?: Record<string, unknown>; locale?: string }) => Promise<unknown>>
    }>()
    const handlers = new Map<string, () => unknown>()
    const listeners = new Set<() => void>()
    let showButton = true

    const ctx = {
      inject: (_names: string[], cb: (c: unknown) => void) => {
        cb({
          effect: () => () => {},
          dshGo: {
            panel: (id: string, def: never) => { panels.set(id, def) },
            on: (id: string, fn: () => unknown) => {
              handlers.set(id, fn)
              return () => { handlers.delete(id) }
            },
          },
        })
      },
    } as unknown as Context

    const setStrategy = vi.fn(async () => {})
    const setShowComposerButton = vi.fn(async (enabled: boolean) => {
      showButton = enabled
      for (const l of listeners) l()
    })
    const beginLoginWithAutoPoll = vi.fn(async (region: string) => ({ url: `https://www.workbuddy.ai/login?r=${region}`, state: 's1' }))
    registerDshGoPanel(ctx, {
      getPoolState: () => undefined,
      getShowComposerButton: () => showButton,
      setShowComposerButton,
      subscribe: (l) => {
        listeners.add(l)
        return () => { listeners.delete(l) }
      },
      setStrategy,
      setPinnedAccount: vi.fn(async () => {}),
      clearCooldowns: vi.fn(async () => {}),
      refreshAllCredits: vi.fn(async () => undefined),
      beginLoginWithAutoPoll,
    })

    const panel = panels.get('wb-pro-console')
    expect(panel).toBeDefined()
    // Composer button handler is active by default and opens the console panel.
    expect(handlers.has('open-wb-pro')).toBe(true)
    expect(handlers.get('open-wb-pro')!()).toEqual({ open: 'panel:wb-pro-console' })

    // Toggling the composer button OFF disposes the handler immediately; ON re-registers it.
    const offRes = await panel!.actions['setShowComposerButton']!(undefined, { value: { value: false }, locale: 'en' }) as { toast?: string }
    expect(setShowComposerButton).toHaveBeenCalledWith(false)
    expect(handlers.has('open-wb-pro')).toBe(false)
    expect(offRes.toast).toContain('hidden')

    const onRes = await panel!.actions['setShowComposerButton']!(undefined, { value: { value: true }, locale: 'zh-CN' }) as { toast?: string }
    expect(setShowComposerButton).toHaveBeenCalledWith(true)
    expect(handlers.has('open-wb-pro')).toBe(true)
    expect(onRes.toast).toContain('已显示')

    // caps.locale drives localized View v2 rendering.
    const zhView = panel!.view(undefined, { locale: 'zh-CN' })
    expect(JSON.stringify(zhView)).toContain('暂无 WorkBuddy 账号')
    const enView = panel!.view(undefined, { locale: 'en' })
    expect(JSON.stringify(enView)).toContain('No WorkBuddy accounts')

    await panel!.actions['setStrategy']!(undefined, { value: { value: 'most-credits' } })
    expect(setStrategy).toHaveBeenCalledWith('most-credits')

    const loginRes = await panel!.actions['loginGlobal']!(undefined) as { link?: string }
    expect(loginRes.link).toContain('https://www.workbuddy.ai/login')
    expect(beginLoginWithAutoPoll).toHaveBeenCalledWith('global')
  })
})
