import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  awaitScopedCooldownWrites,
  clearScopedCooldowns,
  earliestReadyAtForRequest,
  isBlockedForRequest,
  readScopedCooldowns,
  scopeForKind,
  writeScopedCooldown,
  type ScopedCooldownEntry,
} from '../src/scoped-cooldown.ts'
import {
  cooldownForKind,
  createWorkBuddyShim,
  FAILURE_COOLDOWN_MS,
  QUOTA_COOLDOWN_MAX_MS,
  type WorkBuddyShim,
} from '../src/shim.ts'
import { dailyWindowResetAtMs } from '../src/upstream.ts'
import { createCredentialStore } from '../src/store.ts'
import { writeCredential, type WorkBuddyCredential } from '../src/credentials.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { awaitCooldownWrites } from '../src/cooldown-state.ts'

let home: string
const savedHome = process.env['DSH_HOME']
let shim: WorkBuddyShim | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'wb-scoped-'))
  process.env['DSH_HOME'] = home
})

afterEach(async () => {
  await shim?.close()
  shim = undefined
  await Promise.all([awaitScopedCooldownWrites(), awaitCooldownWrites()])
  if (savedHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = savedHome
  await rm(home, { recursive: true, force: true })
})

describe('scoped cooldown rules', () => {
  const now = 1_796_400_000_000

  it('maps failure kinds to proper blast-radius scopes', () => {
    expect(scopeForKind('hard_credit', 'deepseek-v4.1-flash')).toEqual({ scope: 'paid' })
    expect(scopeForKind('soft_rate', 'hy4flash-free')).toEqual({ scope: 'model', modelId: 'hy4flash-free' })
    expect(scopeForKind('account_restricted', 'deepseek-v4.1-flash')).toEqual({ scope: 'account' })
    expect(scopeForKind('session_dead')).toEqual({ scope: 'account' })
  })

  it('hard_credit (paid scope) blocks paid models but keeps free models open', () => {
    const entries: ScopedCooldownEntry[] = [
      { uid: 'u1', scope: 'paid', kind: 'hard_credit', untilMs: now + 3_600_000, updatedAtMs: now },
    ]
    expect(isBlockedForRequest(entries, 'u1', { modelId: 'deepseek-v4.1-flash', isFreeModel: false }, now)).toBe(true)
    expect(isBlockedForRequest(entries, 'u1', { modelId: 'hy4flash-free', isFreeModel: true }, now)).toBe(false)
    expect(earliestReadyAtForRequest(['u1'], entries, { modelId: 'hy4flash-free', isFreeModel: true }, now)).toBeUndefined()
    expect(earliestReadyAtForRequest(['u1'], entries, { modelId: 'deepseek-v4.1-flash', isFreeModel: false }, now)).toBe(now + 3_600_000)
  })

  it('soft_rate (model scope) blocks only the limited model, leaving other models usable', () => {
    const entries: ScopedCooldownEntry[] = [
      { uid: 'u1', scope: 'model', modelId: 'hy4flash-free', kind: 'soft_rate', untilMs: now + 6 * 3_600_000, updatedAtMs: now },
    ]
    expect(isBlockedForRequest(entries, 'u1', { modelId: 'hy4flash-free', isFreeModel: true }, now)).toBe(true)
    expect(isBlockedForRequest(entries, 'u1', { modelId: 'deepseek-v4.1-flash', isFreeModel: false }, now)).toBe(false)
  })

  it('account_restricted (account scope) blocks both paid and free models', () => {
    const entries: ScopedCooldownEntry[] = [
      { uid: 'u1', scope: 'account', kind: 'account_restricted', untilMs: now + 1_800_000, updatedAtMs: now },
    ]
    expect(isBlockedForRequest(entries, 'u1', { modelId: 'deepseek-v4.1-flash', isFreeModel: false }, now)).toBe(true)
    expect(isBlockedForRequest(entries, 'u1', { modelId: 'hy4flash-free', isFreeModel: true }, now)).toBe(true)
  })

  it('parses resetAt in seconds or milliseconds and clamps cooldownForKind cleanly', () => {
    expect(dailyWindowResetAtMs('{"data":{"resetAt":1796420000}}')).toBe(1_796_420_000_000)
    expect(dailyWindowResetAtMs('{"data":{"resetAt":1796420000000}}')).toBe(1_796_420_000_000)
    expect(cooldownForKind('soft_rate', now, now + 4 * 3_600_000)).toBe(now + 4 * 3_600_000)
    expect(cooldownForKind('soft_rate', now, now + 5_000)).toBe(now + FAILURE_COOLDOWN_MS.soft_rate)
    expect(cooldownForKind('soft_rate', now, now + 100 * 3_600_000)).toBe(now + QUOTA_COOLDOWN_MAX_MS)
  })

  it('persists and clears scoped cooldowns atomically', async () => {
    const future = Date.now() + 600_000
    await writeScopedCooldown({ uid: 'u1', scope: 'paid', kind: 'hard_credit', untilMs: future, updatedAtMs: Date.now() })
    await writeScopedCooldown({ uid: 'u2', scope: 'account', kind: 'account_restricted', untilMs: future, updatedAtMs: Date.now() })
    const loaded = await readScopedCooldowns()
    expect(loaded.size).toBe(2)

    await clearScopedCooldowns('u1')
    expect((await readScopedCooldowns()).size).toBe(1)

    await clearScopedCooldowns()
    expect((await readScopedCooldowns()).size).toBe(0)
  })

  it('end-to-end shim: 14018 on paid model still lets free model (x0.00) succeed on that account', async () => {
    const cred: WorkBuddyCredential = {
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAtMs: Date.now() + 3_600_000,
      domain: 'www.workbuddy.ai',
      uid: 'uid-solo',
      region: 'global',
    }
    await writeCredential(cred)
    const store = createCredentialStore({ region: 'global' })
    const catalog = new WorkBuddyCatalog([
      {
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek',
        contextWindow: 300_000,
        maxTokens: 64_000,
        supportsImages: false,
        billing: { credits: 'x0.03', free: false },
      },
      {
        id: 'hy4flash-free',
        name: 'Hy4 Flash Free',
        contextWindow: 192_000,
        maxTokens: 64_000,
        supportsImages: false,
        billing: { credits: 'x0.00', free: true },
      },
    ])

    const client = {
      chatStream: vi.fn(async (_c: WorkBuddyCredential, bodyJson: string) => {
        const parsed = JSON.parse(bodyJson) as { model: string }
        if (parsed.model === 'deepseek-v4.1-flash') {
          return { ok: false as const, status: 429, kind: 'hard_credit' as const, message: '{"code":14018,"msg":"Credits exhausted"}' }
        }
        return {
          ok: true as const,
          response: new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }),
        }
      }),
    }

    shim = createWorkBuddyShim({ store, client: client as never, catalog })
    await shim.ready

    // Paid model hits 14018 → parks `paid` scope + sets balance 0.
    const rPaid = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(rPaid.status).toBe(402)
    expect(store.getCreditSnapshot?.('uid-solo')?.total).toBe(0)

    // Paid model now fails fast (pool parked > 5m for paid tier).
    const rPaid2 = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi again' }] }),
    })
    expect(rPaid2.status).toBe(429)

    // Free model STILL succeeds on that exact zero-credit account!
    const rFree = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi free' }] }),
    })
    expect(rFree.status).toBe(200)
  })
})
