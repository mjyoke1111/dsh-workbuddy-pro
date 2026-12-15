/**
 * Persistent pool configuration (`pool-config.json`) and live read-model
 * snapshot (`pool-state.json`) shared across the web UI, CLI commands, and the
 * native DSH-Go mobile console.
 *
 * Security invariant: NO access tokens, refresh tokens, or raw prompts are
 * ever written here — only masked labels, uids, credit numbers, cooldowns, and
 * routing metadata (mode `0o600`).
 *
 * @module dsh-workbuddy-pro/pool-state
 */

import { mkdir, readFile } from 'node:fs/promises'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { stateFilePath } from './credentials.ts'
import type { WorkBuddyRegion } from './region.ts'
import {
  isKnownEmpty,
  isRoutingStrategy,
  type AccountCreditSnapshot,
  type RoutingStrategy,
} from './pool-scheduler.ts'
import type { ScopedCooldownEntry } from './scoped-cooldown.ts'

const CONFIG_VERSION = 1
const STATE_VERSION = 1

export const POOL_CONFIG_FILENAME = 'pool-config.json'
export const POOL_STATE_FILENAME = 'pool-state.json'

/** Accounts at or below this positive balance show as `low`. */
export const LOW_CREDIT_THRESHOLD = 10

/** High-level health badge for one account. */
export type AccountHealth =
  | 'ready'
  | 'low'
  | 'empty'
  | 'cooling'
  | 'restricted'
  | 'session_dead'
  | 'disabled'

/** Layout style for the native DSH-Go mobile console. */
export type WbPanelLayout = 'tabs' | 'compact'

/** Brand accent color options for the native DSH-Go mobile console. */
export type WbPanelAccent = 'indigo' | 'app' | 'violet' | 'blue' | 'teal' | 'amber' | 'pink'

export const ALL_WB_PANEL_ACCENTS: readonly WbPanelAccent[] = [
  'indigo',
  'app',
  'violet',
  'blue',
  'teal',
  'amber',
  'pink',
]

export function isWbPanelLayout(value: unknown): value is WbPanelLayout {
  return value === 'tabs' || value === 'compact'
}

export function isWbPanelAccent(value: unknown): value is WbPanelAccent {
  return typeof value === 'string' && (ALL_WB_PANEL_ACCENTS as readonly string[]).includes(value)
}

/** Persisted user preferences for the WorkBuddy Pro pool. */
export interface PoolConfig {
  version: typeof CONFIG_VERSION
  strategy: RoutingStrategy
  /** Explicit pinned account uid, or `undefined` for automatic routing. */
  pinnedUid?: string
  /** Preferred default region for `/wb-login` when no argument is given. */
  defaultRegion?: WorkBuddyRegion
  /** Derive stable per-(uid, sessionKey) `X-Conversation-ID` across turns. */
  stableConversationId: boolean
  /** Whether to show the `WB Pro` quick-launch button above the DSH-Go composer. */
  showComposerButton: boolean
  /** Last `config.showComposerButton` value observed from Cordis config (for change detection). */
  lastConfigShowComposerButton?: boolean
  /** Native DSH-Go console layout preference (`tabs` or `compact`). */
  panelLayout?: WbPanelLayout
  /** Native DSH-Go console accent color (`indigo` default, or `app`/named colors). */
  panelAccent?: WbPanelAccent
  /** Whether to display the horizontal credit-distribution bar chart in DSH-Go. */
  showCreditChart?: boolean
}

/** Default pool configuration. */
export const DEFAULT_POOL_CONFIG: PoolConfig = {
  version: CONFIG_VERSION,
  strategy: 'expire-first',
  stableConversationId: true,
  showComposerButton: true,
}

/** Last request telemetry recorded by the shim. */
export interface LastServedInfo {
  uid: string
  label: string
  region: WorkBuddyRegion
  modelId: string
  atMs: number
  ok: boolean
  kind?: string
}

/** Live per-account runtime telemetry + credit + cooldown snapshot. */
export interface PoolAccountSnapshot {
  uid: string
  label: string
  region: WorkBuddyRegion
  enabled: boolean
  expiresAtMs: number
  health: AccountHealth
  credits?: AccountCreditSnapshot
  cooldowns: readonly ScopedCooldownEntry[]
  lastUsedAtMs?: number
  lastModelId?: string
  requestsOk: number
  requestsFailed: number
  isPinned: boolean
  isLastServed: boolean
}

/** Aggregate pool summary numbers for dashboard headers. */
export interface PoolSummarySnapshot {
  totalAccounts: number
  enabledAccounts: number
  readyAccounts: number
  fundedAccounts: number
  usableCredits: number
  lockedCredits: number
  unlimitedAccounts: number
  soonestExpiryMs?: number
  soonestRecoveryMs?: number
}

/** Full live pool snapshot written to `pool-state.json` and exposed over web status. */
export interface PoolStateDocument {
  version: typeof STATE_VERSION
  updatedAtMs: number
  strategy: RoutingStrategy
  pinnedUid?: string
  defaultRegion?: WorkBuddyRegion
  stableConversationId: boolean
  /** Whether the `WB Pro` DSH-Go composer capsule is currently enabled. */
  showComposerButton?: boolean
  /** Native DSH-Go console display preferences. */
  panelLayout?: WbPanelLayout
  panelAccent?: WbPanelAccent
  showCreditChart?: boolean
  lastServed?: LastServedInfo
  summary: PoolSummarySnapshot
  accounts: readonly PoolAccountSnapshot[]
}

/** Compute the human-readable health state of one account. */
export function computeAccountHealth(input: {
  enabled: boolean
  cooldowns: readonly ScopedCooldownEntry[]
  credits?: AccountCreditSnapshot
  now?: number
}): AccountHealth {
  if (!input.enabled) return 'disabled'
  const now = input.now ?? Date.now()
  const active = input.cooldowns.filter((c) => c.untilMs > now)

  if (active.some((c) => c.kind === 'account_restricted')) return 'restricted'
  if (active.some((c) => c.kind === 'session_dead')) return 'session_dead'
  if (active.some((c) => c.scope === 'account')) return 'cooling'
  if (isKnownEmpty(input.credits)) return 'empty'
  if (active.length > 0) return 'cooling'
  if (
    input.credits !== undefined
    && input.credits.unlimited !== true
    && input.credits.total > 0
    && input.credits.total <= LOW_CREDIT_THRESHOLD
  ) {
    return 'low'
  }
  return 'ready'
}

/** Aggregate summary statistics across all account snapshots. */
export function summarizePool(accounts: readonly PoolAccountSnapshot[], now: number = Date.now()): PoolSummarySnapshot {
  let enabledAccounts = 0
  let readyAccounts = 0
  let fundedAccounts = 0
  let usableCredits = 0
  let lockedCredits = 0
  let unlimitedAccounts = 0
  let soonestExpiryMs: number | undefined
  let soonestRecoveryMs: number | undefined

  for (const acc of accounts) {
    if (acc.enabled) enabledAccounts += 1
    const isUsable = acc.enabled && acc.health !== 'restricted' && acc.health !== 'session_dead'
    if (acc.health === 'ready' || acc.health === 'low') readyAccounts += 1

    if (acc.credits !== undefined) {
      if (acc.credits.unlimited === true) {
        if (isUsable) {
          unlimitedAccounts += 1
          fundedAccounts += 1
        }
      } else if (acc.credits.total > 0) {
        if (isUsable) {
          usableCredits += acc.credits.total
          fundedAccounts += 1
          if (
            acc.credits.soonestExpiryMs !== undefined
            && (soonestExpiryMs === undefined || acc.credits.soonestExpiryMs < soonestExpiryMs)
          ) {
            soonestExpiryMs = acc.credits.soonestExpiryMs
          }
        } else {
          lockedCredits += acc.credits.total
        }
      }
    }

    if (acc.enabled) {
      for (const cd of acc.cooldowns) {
        if (cd.untilMs > now && (soonestRecoveryMs === undefined || cd.untilMs < soonestRecoveryMs)) {
          soonestRecoveryMs = cd.untilMs
        }
      }
    }
  }

  return {
    totalAccounts: accounts.length,
    enabledAccounts,
    readyAccounts,
    fundedAccounts,
    usableCredits: Math.round(usableCredits * 100) / 100,
    lockedCredits: Math.round(lockedCredits * 100) / 100,
    unlimitedAccounts,
    ...(soonestExpiryMs === undefined ? {} : { soonestExpiryMs }),
    ...(soonestRecoveryMs === undefined ? {} : { soonestRecoveryMs }),
  }
}

function poolConfigPath(): string {
  return stateFilePath(POOL_CONFIG_FILENAME)
}

function poolStatePath(): string {
  return stateFilePath(POOL_STATE_FILENAME)
}

const pendingStateWrites = new Set<Promise<unknown>>()

/** Resolves when every fire-and-forget pool state write has settled. */
export function awaitPoolStateWrites(): Promise<unknown> {
  return Promise.allSettled([...pendingStateWrites])
}

/** Read persisted pool preferences, falling back to safe defaults. */
export async function readPoolConfig(): Promise<PoolConfig> {
  const path = poolConfigPath()
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return { ...DEFAULT_POOL_CONFIG }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ...DEFAULT_POOL_CONFIG }
    }
    const obj = parsed as Record<string, unknown>
    const strategy = isRoutingStrategy(obj['strategy']) ? obj['strategy'] : DEFAULT_POOL_CONFIG.strategy
    const pinnedUid = typeof obj['pinnedUid'] === 'string' && obj['pinnedUid'].trim() !== ''
      ? obj['pinnedUid'].trim()
      : undefined
    const defaultRegion = obj['defaultRegion'] === 'cn' || obj['defaultRegion'] === 'global'
      ? obj['defaultRegion']
      : undefined
    const stableConversationId = typeof obj['stableConversationId'] === 'boolean'
      ? obj['stableConversationId']
      : DEFAULT_POOL_CONFIG.stableConversationId
    const showComposerButton = typeof obj['showComposerButton'] === 'boolean'
      ? obj['showComposerButton']
      : DEFAULT_POOL_CONFIG.showComposerButton
    const lastConfigShowComposerButton = typeof obj['lastConfigShowComposerButton'] === 'boolean'
      ? obj['lastConfigShowComposerButton']
      : undefined
    const panelLayout = isWbPanelLayout(obj['panelLayout']) ? obj['panelLayout'] : undefined
    const panelAccent = isWbPanelAccent(obj['panelAccent']) ? obj['panelAccent'] : undefined
    const showCreditChart = typeof obj['showCreditChart'] === 'boolean' ? obj['showCreditChart'] : undefined
    return {
      version: CONFIG_VERSION,
      strategy,
      ...(pinnedUid === undefined ? {} : { pinnedUid }),
      ...(defaultRegion === undefined ? {} : { defaultRegion }),
      stableConversationId,
      showComposerButton,
      ...(lastConfigShowComposerButton === undefined ? {} : { lastConfigShowComposerButton }),
      ...(panelLayout === undefined ? {} : { panelLayout }),
      ...(panelAccent === undefined ? {} : { panelAccent }),
      ...(showCreditChart === undefined ? {} : { showCreditChart }),
    }
  } catch {
    return { ...DEFAULT_POOL_CONFIG }
  }
}

/** Patch and persist pool preferences atomically. */
async function readPoolConfigAtPath(path: string): Promise<PoolConfig> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return { ...DEFAULT_POOL_CONFIG }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ...DEFAULT_POOL_CONFIG }
    }
    const obj = parsed as Record<string, unknown>
    const strategy = isRoutingStrategy(obj['strategy']) ? obj['strategy'] : DEFAULT_POOL_CONFIG.strategy
    const pinnedUid = typeof obj['pinnedUid'] === 'string' && obj['pinnedUid'].trim() !== ''
      ? obj['pinnedUid'].trim()
      : undefined
    const defaultRegion = obj['defaultRegion'] === 'cn' || obj['defaultRegion'] === 'global'
      ? obj['defaultRegion']
      : undefined
    const stableConversationId = typeof obj['stableConversationId'] === 'boolean'
      ? obj['stableConversationId']
      : DEFAULT_POOL_CONFIG.stableConversationId
    const showComposerButton = typeof obj['showComposerButton'] === 'boolean'
      ? obj['showComposerButton']
      : DEFAULT_POOL_CONFIG.showComposerButton
    const lastConfigShowComposerButton = typeof obj['lastConfigShowComposerButton'] === 'boolean'
      ? obj['lastConfigShowComposerButton']
      : undefined
    const panelLayout = isWbPanelLayout(obj['panelLayout']) ? obj['panelLayout'] : undefined
    const panelAccent = isWbPanelAccent(obj['panelAccent']) ? obj['panelAccent'] : undefined
    const showCreditChart = typeof obj['showCreditChart'] === 'boolean' ? obj['showCreditChart'] : undefined
    return {
      version: CONFIG_VERSION,
      strategy,
      ...(pinnedUid === undefined ? {} : { pinnedUid }),
      ...(defaultRegion === undefined ? {} : { defaultRegion }),
      stableConversationId,
      showComposerButton,
      ...(lastConfigShowComposerButton === undefined ? {} : { lastConfigShowComposerButton }),
      ...(panelLayout === undefined ? {} : { panelLayout }),
      ...(panelAccent === undefined ? {} : { panelAccent }),
      ...(showCreditChart === undefined ? {} : { showCreditChart }),
    }
  } catch {
    return { ...DEFAULT_POOL_CONFIG }
  }
}

export async function updatePoolConfig(
  patch: Partial<{
    strategy: RoutingStrategy
    pinnedUid: string | null
    defaultRegion: WorkBuddyRegion | null
    stableConversationId: boolean
    showComposerButton: boolean
    lastConfigShowComposerButton: boolean
    panelLayout: WbPanelLayout
    panelAccent: WbPanelAccent
    showCreditChart: boolean
  }>,
): Promise<PoolConfig> {
  const path = poolConfigPath()
  const dir = stateFilePath('.')
  await mkdir(dir, { recursive: true })
  return withFileLock(path, async () => {
    const current = await readPoolConfigAtPath(path)
    const next: PoolConfig = {
      version: CONFIG_VERSION,
      strategy: patch.strategy ?? current.strategy,
      stableConversationId: patch.stableConversationId ?? current.stableConversationId,
      showComposerButton: patch.showComposerButton ?? current.showComposerButton,
    }
    const nextPin = patch.pinnedUid === undefined ? current.pinnedUid : (patch.pinnedUid ?? undefined)
    if (nextPin !== undefined && nextPin !== '') next.pinnedUid = nextPin
    const nextRegion = patch.defaultRegion === undefined ? current.defaultRegion : (patch.defaultRegion ?? undefined)
    if (nextRegion !== undefined) next.defaultRegion = nextRegion
    const nextLastCfg = patch.lastConfigShowComposerButton === undefined
      ? current.lastConfigShowComposerButton
      : patch.lastConfigShowComposerButton
    if (nextLastCfg !== undefined) next.lastConfigShowComposerButton = nextLastCfg
    const nextLayout = patch.panelLayout ?? current.panelLayout
    if (nextLayout !== undefined) next.panelLayout = nextLayout
    const nextAccent = patch.panelAccent ?? current.panelAccent
    if (nextAccent !== undefined) next.panelAccent = nextAccent
    const nextChart = patch.showCreditChart ?? current.showCreditChart
    if (nextChart !== undefined) next.showCreditChart = nextChart

    await writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
    return next
  })
}

/** Persist the live pool read-model snapshot atomically (for DSH-Go & external tools). */
export async function writePoolState(doc: PoolStateDocument): Promise<void> {
  const path = poolStatePath()
  const dir = stateFilePath('.')
  const task = (async (): Promise<void> => {
    await mkdir(dir, { recursive: true })
    await withFileLock(path, () =>
      writeFileAtomic(path, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 }),
    )
  })()
  pendingStateWrites.add(task)
  void task.catch(() => {}).finally(() => { pendingStateWrites.delete(task) })
  return task
}

/** Read the last persisted pool state snapshot, if available. */
export async function readPoolState(): Promise<PoolStateDocument | undefined> {
  const path = poolStatePath()
  try {
    const text = await readFile(path, 'utf8')
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const obj = parsed as Partial<PoolStateDocument>
    if (obj.version !== STATE_VERSION || !Array.isArray(obj.accounts)) return undefined
    return obj as PoolStateDocument
  } catch {
    return undefined
  }
}
