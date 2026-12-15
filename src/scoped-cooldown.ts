/**
 * Typed, scoped cooldown tracking for multi-account pools.
 *
 * Upstream `dsh-workbuddy-oauth` stores a single flat `uid → untilMs` map.
 * That collapses three distinct failure domains into one:
 *
 * - `hard_credit` (429 / 14018) means the account has no paid credits, yet
 *   free models (`x0.00`, e.g. `hy4flash-free`) still answer 200 OK.
 * - `soft_rate` (429 / 6004 with `resetAt`) is a per-model window; other
 *   models on the same account remain usable.
 * - `account_restricted` (403 / 11140) and dead sessions (401) affect the
 *   whole account across every model.
 *
 * Scoped cooldowns keep free models alive on zero-credit accounts, prevent
 * a free-model daily window from blocking paid models, and carry the failure
 * kind & detail so the UI and `/wb-status` can explain *why* an account is
 * parked.
 *
 * @module dsh-workbuddy-pro/scoped-cooldown
 */

import { mkdir, readFile } from 'node:fs/promises'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { stateFilePath } from './credentials.ts'

/** Cooldown blast radius. */
export type CooldownScope = 'account' | 'paid' | 'model'

/** Failure classes that may park an account or model. */
export type CooldownReasonKind =
  | 'hard_credit'
  | 'soft_rate'
  | 'server'
  | 'account_restricted'
  | 'session_dead'

/** One active scoped cooldown record. */
export interface ScopedCooldownEntry {
  uid: string
  scope: CooldownScope
  /** Set when `scope === 'model'`. */
  modelId?: string
  kind: CooldownReasonKind
  untilMs: number
  updatedAtMs: number
  /** Short human-readable note (never raw prompt/user data). */
  detail?: string
}

/** Request shape consulted when checking whether a cooldown blocks an account. */
export interface CooldownCheckRequest {
  modelId?: string
  /** True when the requested model costs `x0.00` credits (e.g. `hy4flash-free`). */
  isFreeModel?: boolean
}

const FORMAT_VERSION = 1

/** Persisted file name under `$DSH_HOME/workbuddy-oauth/`. */
export const SCOPED_COOLDOWN_FILENAME = 'scoped-cooldowns.json'

interface ScopedCooldownDocument {
  version: typeof FORMAT_VERSION
  entries: ScopedCooldownEntry[]
}

/** Map a failure kind and optional model id to its proper cooldown scope. */
export function scopeForKind(
  kind: CooldownReasonKind,
  modelId?: string,
): { scope: CooldownScope; modelId?: string } {
  if (kind === 'hard_credit') return { scope: 'paid' }
  if (kind === 'soft_rate' && modelId !== undefined && modelId.trim() !== '') {
    return { scope: 'model', modelId: modelId.trim() }
  }
  return { scope: 'account' }
}

/** Stable deduplication key for one scoped entry. */
export function scopedCooldownKey(entry: Pick<ScopedCooldownEntry, 'uid' | 'scope' | 'modelId'>): string {
  return `${entry.uid}|${entry.scope}|${entry.scope === 'model' ? (entry.modelId ?? '') : ''}`
}

/** Whether a single cooldown entry blocks `request` at `now`. */
export function entryBlocksRequest(
  entry: ScopedCooldownEntry,
  request: CooldownCheckRequest,
  now: number = Date.now(),
): boolean {
  if (entry.untilMs <= now) return false
  if (entry.scope === 'account') return true
  if (entry.scope === 'paid') return request.isFreeModel !== true
  if (entry.scope === 'model') {
    if (request.modelId === undefined || request.modelId === '') return false
    return entry.modelId === request.modelId
  }
  return false
}

/**
 * Longest active cooldown blocking `uid` for `request`, or `undefined` when
 * the account is ready to serve it.
 */
export function blockingCooldownFor(
  entries: Iterable<ScopedCooldownEntry>,
  uid: string,
  request: CooldownCheckRequest = {},
  now: number = Date.now(),
): ScopedCooldownEntry | undefined {
  let longest: ScopedCooldownEntry | undefined
  for (const entry of entries) {
    if (entry.uid !== uid) continue
    if (!entryBlocksRequest(entry, request, now)) continue
    if (longest === undefined || entry.untilMs > longest.untilMs) longest = entry
  }
  return longest
}

/** Whether `uid` is blocked from serving `request` at `now`. */
export function isBlockedForRequest(
  entries: Iterable<ScopedCooldownEntry>,
  uid: string,
  request: CooldownCheckRequest = {},
  now: number = Date.now(),
): boolean {
  return blockingCooldownFor(entries, uid, request, now) !== undefined
}

/** All unexpired cooldown entries belonging to `uid`, sorted soonest-first. */
export function activeCooldownsForUid(
  entries: Iterable<ScopedCooldownEntry>,
  uid: string,
  now: number = Date.now(),
): ScopedCooldownEntry[] {
  const result: ScopedCooldownEntry[] = []
  for (const entry of entries) {
    if (entry.uid === uid && entry.untilMs > now) result.push(entry)
  }
  return result.sort((a, b) => a.untilMs - b.untilMs)
}

/**
 * Earliest recovery timestamp when EVERY candidate uid is blocked for
 * `request`, or `undefined` when at least one candidate is ready now.
 */
export function earliestReadyAtForRequest(
  uids: readonly string[],
  entries: Iterable<ScopedCooldownEntry>,
  request: CooldownCheckRequest = {},
  now: number = Date.now(),
): number | undefined {
  if (uids.length === 0) return undefined
  const list = Array.isArray(entries) ? entries : [...entries]
  let soonest: number | undefined
  for (const uid of uids) {
    const blocking = blockingCooldownFor(list, uid, request, now)
    if (blocking === undefined) return undefined
    if (soonest === undefined || blocking.untilMs < soonest) soonest = blocking.untilMs
  }
  return soonest
}

const VALID_SCOPES = new Set<string>(['account', 'paid', 'model'])
const VALID_KINDS = new Set<string>(['hard_credit', 'soft_rate', 'server', 'account_restricted', 'session_dead'])

function isEntry(value: unknown): value is ScopedCooldownEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const e = value as Record<string, unknown>
  if (typeof e['uid'] !== 'string' || e['uid'] === '') return false
  if (typeof e['scope'] !== 'string' || !VALID_SCOPES.has(e['scope'])) return false
  if (typeof e['kind'] !== 'string' || !VALID_KINDS.has(e['kind'])) return false
  if (typeof e['untilMs'] !== 'number' || !Number.isFinite(e['untilMs'])) return false
  if (typeof e['updatedAtMs'] !== 'number' || !Number.isFinite(e['updatedAtMs'])) return false
  if (e['modelId'] !== undefined && typeof e['modelId'] !== 'string') return false
  if (e['detail'] !== undefined && typeof e['detail'] !== 'string') return false
  return true
}

function isDocument(value: unknown): value is ScopedCooldownDocument {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const doc = value as Partial<ScopedCooldownDocument>
  if (doc.version !== FORMAT_VERSION) return false
  if (!Array.isArray(doc.entries)) return false
  return doc.entries.every(isEntry)
}

function scopedCooldownPath(): string {
  return stateFilePath(SCOPED_COOLDOWN_FILENAME)
}

const pendingScopedWrites = new Set<Promise<unknown>>()

/** Resolves when every fire-and-forget scoped cooldown write has settled. */
export function awaitScopedCooldownWrites(): Promise<unknown> {
  return Promise.allSettled([...pendingScopedWrites])
}

/** Read unexpired scoped cooldowns keyed by {@link scopedCooldownKey}. */
export async function readScopedCooldowns(now: number = Date.now()): Promise<Map<string, ScopedCooldownEntry>> {
  const path = scopedCooldownPath()
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return new Map()
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isDocument(parsed)) return new Map()
    const map = new Map<string, ScopedCooldownEntry>()
    for (const entry of parsed.entries) {
      if (entry.untilMs > now) map.set(scopedCooldownKey(entry), entry)
    }
    return map
  } catch {
    return new Map()
  }
}

async function readScopedCooldownsAtPath(path: string, now: number): Promise<Map<string, ScopedCooldownEntry>> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return new Map()
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isDocument(parsed)) return new Map()
    const map = new Map<string, ScopedCooldownEntry>()
    for (const entry of parsed.entries) {
      if (entry.untilMs > now) map.set(scopedCooldownKey(entry), entry)
    }
    return map
  } catch {
    return new Map()
  }
}

async function persistMapUnlocked(path: string, map: Map<string, ScopedCooldownEntry>): Promise<void> {
  const entries = [...map.values()].sort((a, b) => scopedCooldownKey(a).localeCompare(scopedCooldownKey(b)))
  const doc: ScopedCooldownDocument = { version: FORMAT_VERSION, entries }
  await writeFileAtomic(path, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** Merge one scoped cooldown entry into disk state atomically (full RMW under file lock). */
export async function writeScopedCooldown(
  entry: ScopedCooldownEntry,
  now: number = Date.now(),
): Promise<void> {
  const path = scopedCooldownPath()
  const dir = stateFilePath('.')
  const task = (async (): Promise<void> => {
    await mkdir(dir, { recursive: true })
    await withFileLock(path, async () => {
      const current = await readScopedCooldownsAtPath(path, now)
      current.set(scopedCooldownKey(entry), entry)
      await persistMapUnlocked(path, current)
    })
  })()
  pendingScopedWrites.add(task)
  void task.catch(() => {}).finally(() => { pendingScopedWrites.delete(task) })
  return task
}

/** Remove all scoped cooldowns for one uid (or all uids when omitted) under file lock. */
export async function clearScopedCooldowns(uid?: string, now: number = Date.now()): Promise<number> {
  const path = scopedCooldownPath()
  const dir = stateFilePath('.')
  await mkdir(dir, { recursive: true })
  return withFileLock(path, async () => {
    const current = await readScopedCooldownsAtPath(path, now)
    let removed = 0
    if (uid === undefined) {
      removed = current.size
      current.clear()
    } else {
      for (const [key, entry] of current) {
        if (entry.uid === uid) {
          current.delete(key)
          removed += 1
        }
      }
    }
    if (removed === 0) return 0
    await persistMapUnlocked(path, current)
    return removed
  })
}
