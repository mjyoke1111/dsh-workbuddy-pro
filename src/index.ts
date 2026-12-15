/**
 * WorkBuddy models for DeepSeek Harness, signed in through this plugin's own
 * OAuth flow.
 *
 * ## What this is, relative to `dsh-workbuddy-connect`
 *
 * The provider, adapter, shim and upstream client are ported from connect (MIT)
 * and keep its wire behavior, which has been exercised against the live
 * endpoint. What differs is confined to the credential and identity seams:
 *
 * | Concern | connect | here |
 * |---|---|---|
 * | Credential | read + decrypt the desktop app's file | this plugin's OAuth flow |
 * | Outbound identity | read the installed app's version | configuration value |
 * | Accounts | one (whichever the app is signed into) | one per stored file |
 *
 * Consequently there is no desktop-credential decryption, no Electron
 * discovery, no process heartbeat, and no app-bundle parsing in this plugin.
 *
 * ## Structure
 *
 * One provider id (`workbuddy`), parameterized by region at request time rather
 * than duplicated per region. Connect registers two providers because each
 * variant is tied to a different installed app; this plugin has no such tie, so
 * a single provider keeps the settings surface and the model picker smaller.
 * The region still travels with each credential, so a domestic and an
 * international account can coexist.
 *
 * @module dsh-workbuddy-oauth
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createWorkBuddyAdapter } from './adapter.ts'
import { FALLBACK_WORKBUDDY_AI_MODELS, FALLBACK_WORKBUDDY_MODELS, WorkBuddyCatalog } from './catalog.ts'
import { createWorkBuddyShim } from './shim.ts'
import { createCredentialStore } from './store.ts'
import { WorkBuddyUpstreamClient } from './upstream.ts'
import { credentialFromLogin, displayNameOf, listCredentials, probePathFor, type WorkBuddyCredential } from './credentials.ts'
import { disabledUids, setAccountDisabled, forgetAccount } from './account-state.ts'
import { purgeAccount } from './account-purge.ts'
import { readHiddenModels, setRegionHiddenModels } from './hidden-models.ts'
import { readUseMaximumContextWindow, writeUseMaximumContextWindow } from './preferences.ts'
import { LoginClient, LoginExpiredError, LoginPendingError, LOGIN_TTL_MS, parseRegionInput } from './oauth.ts'
import { regionEndpoints, type WorkBuddyRegion } from './region.ts'
import { saveAccount } from './store.ts'
import { registerCommands, type UserQuestionsService } from './commands.ts'
import { PLUGIN_VERSION } from './version.ts'
import type { WorkBuddyModelInfo } from './catalog.ts'
import { WorkBuddyProbeStore } from './probe-store.ts'
import { WorkBuddyProbeService } from './probe-service.ts'
import { createControlKey, registerWorkBuddyControlRoute } from './control-route.ts'
import { registerWorkBuddyStatusRoute } from './web-status.ts'
import { controlPathFor } from './status-paths.ts'
import { piAiVersionWarning } from './pi-ai-guard.ts'
import {
  CORDIS_PLUGIN_NAME,
  LOG_PREFIX,
  PROVIDER_CN,
  PROVIDER_GLOBAL,
} from './brand.ts'
import { buildCreditSnapshot, type RoutingStrategy } from './pool-scheduler.ts'
import {
  computeAccountHealth,
  DEFAULT_POOL_CONFIG,
  readPoolConfig,
  summarizePool,
  updatePoolConfig,
  writePoolState,
  type LastServedInfo,
  type PoolAccountSnapshot,
  type PoolConfig,
  type PoolStateDocument,
} from './pool-state.ts'
import { registerDshGoPanel } from './dshgo-panel.ts'
import { resolveHostLocale, type HostLocale } from './i18n.ts'

export { PLUGIN_VERSION } from './version.ts'
export {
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
  type NativeQuotaInput,
  type NativeScoreInput,
  type NativeScoreOutput,
  type SseTelemetrySummary,
} from './native-accel.ts'
export { deriveId, deviceHeaders, requestId } from './fingerprint.ts'
export {
  credentialFromLogin,
  displayNameOf,
  listCredentials,
  maskPhoneNumbers,
  type WorkBuddyCredential,
} from './credentials.ts'
export { LoginClient, LoginPendingError, LoginExpiredError, parseRegionInput } from './oauth.ts'
export { ALL_REGIONS, regionEndpoints, regionOfDomain, type WorkBuddyRegion } from './region.ts'
export { createCredentialStore, chooseRotating, NotSignedInError } from './store.ts'
export { COOLDOWN_STATE_FILENAME, readCooldowns, writeCooldown } from './cooldown-state.ts'
export { createWorkBuddyAdapter } from './adapter.ts'
export { createWorkBuddyShim } from './shim.ts'
export { FALLBACK_WORKBUDDY_MODELS, FALLBACK_WORKBUDDY_AI_MODELS, WorkBuddyCatalog } from './catalog.ts'
export type { WorkBuddyModelInfo } from './catalog.ts'
export { WorkBuddyProbeStore, workbuddyProbePath, fingerprintModel } from './probe-store.ts'
export { WorkBuddyProbeService, type WorkBuddyProbeStatus } from './probe-service.ts'
export { probeModel, PROBE_EFFORT_CANDIDATES } from './probe.ts'
export { createControlKey, workBuddyControlHandler } from './control-route.ts'
export { workBuddyWebStatus, workBuddyStatusHandler } from './web-status.ts'
export {
  selectFromPool,
  buildCreditSnapshot,
  effectiveCreditValue,
  isRoutingStrategy,
  ALL_ROUTING_STRATEGIES,
  type RoutingStrategy,
  type AccountCreditSnapshot,
  type CreditPackInfo,
} from './pool-scheduler.ts'
export {
  scopeForKind,
  isBlockedForRequest,
  earliestReadyAtForRequest,
  readScopedCooldowns,
  writeScopedCooldown,
  clearScopedCooldowns,
  awaitScopedCooldownWrites,
  type ScopedCooldownEntry,
  type CooldownScope,
} from './scoped-cooldown.ts'
export {
  computeAccountHealth,
  summarizePool,
  readPoolConfig,
  updatePoolConfig,
  readPoolState,
  writePoolState,
  awaitPoolStateWrites,
  type PoolConfig,
  type PoolStateDocument,
  type PoolAccountSnapshot,
  type AccountHealth,
} from './pool-state.ts'
export { buildDshGoSnapshot, buildDshGoView, registerDshGoPanel } from './dshgo-panel.ts'
export { resolveHostLocale, msg, type HostLocale } from './i18n.ts'
export {
  WORKBUDDY_STATUS_PATH,
  WORKBUDDY_CONTROL_PATH,
  WORKBUDDY_AI_CONTROL_PATH,
  WORKBUDDY_CONTROL_KEY_HEADER,
  controlPathFor,
  type WorkBuddyWebStatus,
  type WorkBuddyWebRegion,
  type WorkBuddyWebProbeModel,
  type WorkBuddyWebAccount,
  type WorkBuddyWebModel,
  type WorkBuddyControlResult,
} from './status-paths.ts'

/** Stable Cordis plugin name. */
export const name = CORDIS_PLUGIN_NAME

/** The model registry required before the provider can register. */
export const inject = ['llm', 'commands']

/** Provider id for the China (domestic) region. */
export const WORKBUDDY_PROVIDER = PROVIDER_CN

/** Provider id for the international region. */
export const WORKBUDDY_AI_PROVIDER = PROVIDER_GLOBAL

/**
 * Provider id for one region.
 *
 * Two ids, not one: the upstreams advertise overlapping model ids, and a single
 * provider id would make the descriptor for a model depend on which region
 * happened to register last.
 */
export function providerIdFor(region: WorkBuddyRegion): string {
  return region === 'global' ? WORKBUDDY_AI_PROVIDER : WORKBUDDY_PROVIDER
}

/** Stream idle timeout, matching the ported client's expectations. */
export const WORKBUDDY_STREAM_IDLE_TIMEOUT_MS = 300_000

/**
 * Whether *automatic* reasoning-effort probing is authorized.
 *
 * **Permanently `false`, and that is a deliberate policy rather than an
 * unfinished setting.** A probe spends the user's credit, so the upstream
 * project's own design rule is that a sweep runs only when the user asks for it.
 * The control route therefore calls `probe(modelId, true)` — per-click manual
 * consent — and this gate exists so that any *future* automatic trigger has to
 * come through a deliberate decision instead of inheriting permission by
 * default.
 *
 * Do not wire a settings toggle to this without revisiting that rule.
 */
export const AUTOMATIC_PROBING_AUTHORIZED = false

/** How often to re-read credentials to notice a sign-in that happened while running, in ms. */
const CREDENTIAL_POLL_MS = 15_000

/** How often each account's credit balance is refreshed in the background. */
const CREDIT_POLL_MS = 10 * 60_000

/** Minimum interval between debounced post-turn credit refreshes for one uid. */
const POST_TURN_CREDIT_MIN_GAP_MS = 60_000

/** Refresh one account's credits after this many successful paid turns. */
const POST_TURN_CREDIT_EVERY_N = 5

/** Background auto-poll cadence for pending OAuth logins (above 3s upstream floor). */
const BG_LOGIN_POLL_MS = 3_500

/** Configuration schema. */
export interface Config {
  /** Desktop-app version to claim in the User-Agent; empty uses the built-in default. */
  appVersion?: string
  /** CLI version to claim; empty omits the `CLI/…` User-Agent token. */
  cliVersion?: string
  /** Default region when `/wb-login` is invoked without arguments (`global` or `cn`). */
  region?: string
  /** Host CLI & DSH-Go console language (`auto`, `en`, or `zh`). */
  locale?: string
  /** Show the `WB Pro` quick-launch button above the chat composer in DSH-Go. */
  showComposerButton?: boolean
}

export const Config: z<Config> = z.object({
  appVersion: z.string().default('').description('Optional desktop app version for outbound User-Agent (leave empty for built-in default).'),
  cliVersion: z.string().default('').description('Optional CLI version token for outbound User-Agent (leave empty to omit).'),
  region: z.string().default('global').description('Default region for /wb-login when omitted: global or cn.'),
  locale: z.string().default('auto').description('Host CLI & DSH-Go console language: auto, en, or zh.'),
  showComposerButton: z.boolean().default(true).description('Show the "WB Pro" quick-launch button above the chat composer in DSH-Go.'),
})

/** One region's live runtime. */
interface RegionRuntime {
  region: WorkBuddyRegion
  client: WorkBuddyUpstreamClient
  catalog: WorkBuddyCatalog
  store: ReturnType<typeof createCredentialStore>
  probeStore: WorkBuddyProbeStore
  probeService: WorkBuddyProbeService
  /**
   * The account in effect for this region, as `uid:enterpriseId`, or `undefined`
   * while signed out.
   *
   * **Why a cached synchronous value rather than a store read.** The probe
   * service judges records synchronously on every adapter read
   * (`observe: modelId => service.recordFor(modelId)`), but the credential store
   * is asynchronous — it lists and parses files. Awaiting inside that path would
   * turn a synchronous model-descriptor read into a promise the adapter cannot
   * wait on. So the identity is refreshed whenever the credential is actually
   * read (the startup fetch, the poll, a sign-in, a manual refresh), and the
   * probe service re-checks it before writing a result back.
   */
  account: () => string | undefined
  /**
   * Refresh the cached identity from a credential just read, or clear it when
   * signed out.
   *
   * Called by every path that reads the credential (the startup fetch, the poll,
   * a sign-in, a manual refresh), which is what keeps {@link RegionRuntime.account}
   * truthful without an async read on the adapter's synchronous path.
   */
  setAccount: (credential: WorkBuddyCredential | undefined) => void
  /**
   * Rebuild the provider snapshot and tell the model picker to re-read.
   *
   * A no-op until {@link startRegion} has built the adapter, so a route that
   * fires before registration cannot throw on an undefined callback.
   */
  invalidate: () => void
}

/**
 * The stable identity key for a credential, or `undefined` when it has no uid.
 *
 * `enterpriseId` joins the uid because the same user id can exist in two
 * enterprises, and a probe observation (an entitlement fact) must not cross
 * between them. A uid-less credential yields `undefined` rather than a
 * `":enterpriseId"` key that every uid-less account would silently share.
 */
export function accountIdentityOf(
  credential: Pick<WorkBuddyCredential, 'uid' | 'enterpriseId'> | undefined,
): string | undefined {
  if (credential === undefined || credential.uid === '') return undefined
  return `${credential.uid}:${credential.enterpriseId ?? ''}`
}

/**
 * Pick the fallback roster for a region.
 *
 * Used only until the first successful fetch; the live catalog replaces it.
 */
function fallbackFor(region: WorkBuddyRegion): readonly WorkBuddyModelInfo[] {
  return region === 'global' ? FALLBACK_WORKBUDDY_AI_MODELS : FALLBACK_WORKBUDDY_MODELS
}

/** Build one region's runtime. */
function createRegionRuntime(
  region: WorkBuddyRegion,
  identity: { appVersion?: string; cliVersion?: string },
  consent: () => boolean,
): RegionRuntime {
  const client = new WorkBuddyUpstreamClient({ identity })
  const catalog = new WorkBuddyCatalog(fallbackFor(region))
  // Region-scoped: a credential is only valid against its own upstream host, so
  // a store must never hand the international service a domestic token.
  const store = createCredentialStore({ region })
  const probeStore = new WorkBuddyProbeStore({
    pluginVersion: PLUGIN_VERSION,
    // This plugin's own file, not the ported default: see `probePathFor`.
    path: probePathFor(region),
  })
  let account: string | undefined
  const probeService = new WorkBuddyProbeService({
    store: probeStore,
    catalog,
    credentials: store,
    client,
    // The two endpoints answer a rejected effort with different codes, so each
    // runtime reads only the vocabulary measured on its own endpoint.
    region,
    consent,
    account: () => account,
  })
  return {
    region,
    client,
    catalog,
    store,
    probeStore,
    probeService,
    account: () => account,
    // Records are read and written against the identity refreshed by
    // `refreshCatalog`; see {@link RegionRuntime.account}.
    setAccount: (credential) => {
      account = accountIdentityOf(credential)
    },
    invalidate: () => {},
  }
}

/**
 * Refresh one region's catalog from the upstream, if an account exists.
 *
 * Failures are swallowed into a log line: a network problem must not stop the
 * provider from registering, and the fallback roster keeps working meanwhile.
 *
 * @param reason - Why the refresh is happening. A periodic poll passes
 *   `'poll'` and stays quiet when nothing changed, so the log does not fill
 *   with one identical line every interval; a user-triggered refresh (after a
 *   sign-in) passes `'login'` and always reports, because the user is waiting
 *   for exactly that confirmation.
 * @returns whether the catalog changed (callers emit an adapter update then).
 */
async function refreshCatalog(
  ctx: Context,
  runtime: RegionRuntime,
  log: (message: string) => void,
  reason: 'startup' | 'login' | 'poll' = 'poll',
): Promise<boolean> {
  const label = regionEndpoints(runtime.region).label
  // Ask the store rather than picking a credential here: the store owns the
  // region filter and the selection rule, and duplicating either would let the
  // catalog be fetched with one account while requests are served by another.
  const credential = await runtime.store.current()
  // Keep the cached identity in step with the credential this read settled on.
  // Every path that reads a credential goes through here (or the poll below), so
  // this one assignment is what makes the probe service's synchronous
  // `account()` truthful.
  runtime.setAccount(credential)
  if (credential === undefined) {
    const changed = runtime.catalog.setVisible(false)
    if (changed && reason !== 'poll') log(`${label}: no signed-in account; model group hidden.`)
    return changed
  }
  const becameVisible = runtime.catalog.setVisible(true)

  try {
    const models = await runtime.client.fetchModels(credential)
    if (models.length === 0) {
      if (reason !== 'poll') log(`${label}: upstream returned empty model list; keeping fallback catalog.`)
      return becameVisible
    }
    const before = runtime.catalog.current().map((model) => model.id).join(',')
    runtime.catalog.set(models)
    const after = runtime.catalog.current().map((model) => model.id).join(',')
    const changed = before !== after
    if (changed || reason !== 'poll') log(`${label}: synced ${models.length} models.`)
    return changed || becameVisible
  } catch (error: unknown) {
    log(
      `${label}: model catalog fetch failed; keeping fallback catalog (${error instanceof Error ? error.message : String(error)}).`,
    )
    return becameVisible
  }
}

/**
 * Plugin entry point.
 *
 * Wires one provider, its loopback shim, and the credential-driven catalog
 * lifecycle. Nothing here reads the WorkBuddy desktop app.
 */
export function apply(ctx: Context, config: Config): void {
  const log = (message: string): void => {
    ctx.logger.info(`${LOG_PREFIX}: ${message}`)
  }

  const piAiWarning = piAiVersionWarning()
  if (piAiWarning !== undefined) ctx.logger.warn(`${LOG_PREFIX}: ${piAiWarning}`)

  const identity = {
    ...(config.appVersion !== undefined && config.appVersion !== '' ? { appVersion: config.appVersion } : {}),
    ...(config.cliVersion !== undefined && config.cliVersion !== '' ? { cliVersion: config.cliVersion } : {}),
  }

  const runtimes = [
    createRegionRuntime('cn', identity, () => AUTOMATIC_PROBING_AUTHORIZED),
    createRegionRuntime('global', identity, () => AUTOMATIC_PROBING_AUTHORIZED),
  ]

  const runtimeForRegion = (region: WorkBuddyRegion): RegionRuntime =>
    runtimes.find((r) => r.region === region) ?? (runtimes[0] as RegionRuntime)

  // Live pool config, telemetry, and subscriber bus shared by web UI, CLI, and DSH-Go.
  const configuredShowComposerButton = config.showComposerButton ?? true
  let poolConfig: PoolConfig = {
    ...DEFAULT_POOL_CONFIG,
    showComposerButton: configuredShowComposerButton,
  }
  const configuredRegion = parseRegionInput(config.region ?? '')
  const resolvedLocale = (): HostLocale => resolveHostLocale(config.locale)
  const resolvedDefaultRegion = (): WorkBuddyRegion =>
    poolConfig.defaultRegion ?? configuredRegion ?? 'global'

  interface AccountStats {
    requestsOk: number
    requestsFailed: number
    paidSinceCreditSync: number
    lastCreditSyncAtMs: number
    lastUsedAtMs?: number
    lastModelId?: string
  }
  const accountStats = new Map<string, AccountStats>()
  let lastServed: LastServedInfo | undefined
  let cachedPoolState: PoolStateDocument | undefined
  const poolListeners = new Set<() => void>()
  const activeBgPolls = new Set<string>()

  const notifyPoolListeners = (): void => {
    for (const listener of poolListeners) {
      try {
        listener()
      } catch {
        // One misbehaving listener must not block others.
      }
    }
  }

  const rebuildPoolState = async (persist = true): Promise<PoolStateDocument> => {
    const nowMs = Date.now()
    const [credentials, disabled] = await Promise.all([
      listCredentials().catch(() => [] as readonly WorkBuddyCredential[]),
      disabledUids().catch(() => new Set<string>()),
    ])
    // Prune telemetry map against live credentials so logged-out/purged accounts never leak memory.
    const liveUids = new Set(credentials.map((c) => c.uid))
    for (const uid of accountStats.keys()) {
      if (!liveUids.has(uid)) accountStats.delete(uid)
    }
    const accounts: PoolAccountSnapshot[] = credentials.map((cred) => {
      const rt = runtimeForRegion(cred.region)
      const credits = rt.store.getCreditSnapshot?.(cred.uid)
      const cooldowns = rt.store.getActiveCooldowns?.(cred.uid, nowMs) ?? []
      const enabled = !disabled.has(cred.uid)
      const stats = accountStats.get(cred.uid)
      return {
        uid: cred.uid,
        label: displayNameOf(cred),
        region: cred.region,
        enabled,
        expiresAtMs: cred.expiresAtMs,
        health: computeAccountHealth({ enabled, cooldowns, ...(credits === undefined ? {} : { credits }), now: nowMs }),
        ...(credits === undefined ? {} : { credits }),
        cooldowns,
        ...(stats?.lastUsedAtMs === undefined ? {} : { lastUsedAtMs: stats.lastUsedAtMs }),
        ...(stats?.lastModelId === undefined ? {} : { lastModelId: stats.lastModelId }),
        requestsOk: stats?.requestsOk ?? 0,
        requestsFailed: stats?.requestsFailed ?? 0,
        isPinned: poolConfig.pinnedUid === cred.uid,
        isLastServed: lastServed?.uid === cred.uid,
      }
    })
    const doc: PoolStateDocument = {
      version: 1,
      updatedAtMs: nowMs,
      strategy: poolConfig.strategy,
      ...(poolConfig.pinnedUid === undefined ? {} : { pinnedUid: poolConfig.pinnedUid }),
      ...(poolConfig.defaultRegion === undefined ? {} : { defaultRegion: poolConfig.defaultRegion }),
      stableConversationId: poolConfig.stableConversationId,
      showComposerButton: poolConfig.showComposerButton,
      ...(poolConfig.panelLayout === undefined ? {} : { panelLayout: poolConfig.panelLayout }),
      ...(poolConfig.panelAccent === undefined ? {} : { panelAccent: poolConfig.panelAccent }),
      ...(poolConfig.showCreditChart === undefined ? {} : { showCreditChart: poolConfig.showCreditChart }),
      ...(lastServed === undefined ? {} : { lastServed }),
      summary: summarizePool(accounts, nowMs),
      accounts,
    }
    cachedPoolState = doc
    if (persist && !stopped && accounts.length > 0) {
      void writePoolState(doc).catch(() => {})
    }
    notifyPoolListeners()
    return doc
  }

  const syncAccountCredits = async (credential: WorkBuddyCredential): Promise<void> => {
    if (stopped) return
    const rt = runtimeForRegion(credential.region)
    try {
      const rawCredits = await rt.client.fetchCredits(credential)
      const snapshot = buildCreditSnapshot(rawCredits, Date.now())
      rt.store.noteCredits?.(credential.uid, snapshot)
      const stats = accountStats.get(credential.uid) ?? {
        requestsOk: 0,
        requestsFailed: 0,
        paidSinceCreditSync: 0,
        lastCreditSyncAtMs: 0,
      }
      stats.paidSinceCreditSync = 0
      stats.lastCreditSyncAtMs = Date.now()
      accountStats.set(credential.uid, stats)
    } catch {
      // Leave the last known snapshot untouched on transient billing blips.
    }
  }

  const syncAllCredits = async (): Promise<PoolStateDocument | undefined> => {
    if (stopped) return cachedPoolState
    let credentials: readonly WorkBuddyCredential[]
    try {
      credentials = await listCredentials()
    } catch {
      return cachedPoolState
    }
    if (credentials.length === 0) {
      return await rebuildPoolState(false)
    }
    await Promise.allSettled(credentials.map((cred) => syncAccountCredits(cred)))
    return await rebuildPoolState(true)
  }

  // Load persisted pool preferences on startup and apply them to both stores.
  void readPoolConfig()
    .then(async (loaded) => {
      if (stopped) return
      // Reconcile Cordis `config.showComposerButton` with UI-toggled `pool-config.json`:
      // if the user changed the Cordis config toggle since our last UI write (or never
      // wrote a UI override), Cordis config wins; otherwise keep the live UI preference.
      const effectiveShowButton = loaded.lastConfigShowComposerButton === undefined
        ? configuredShowComposerButton
        : configuredShowComposerButton !== loaded.lastConfigShowComposerButton
          ? configuredShowComposerButton
          : loaded.showComposerButton

      poolConfig = {
        ...loaded,
        showComposerButton: effectiveShowButton,
      }
      if (
        loaded.lastConfigShowComposerButton !== undefined
        && configuredShowComposerButton !== loaded.lastConfigShowComposerButton
      ) {
        poolConfig = await updatePoolConfig({
          showComposerButton: effectiveShowButton,
          lastConfigShowComposerButton: configuredShowComposerButton,
        })
      }
      for (const rt of runtimes) {
        rt.store.setStrategy?.(poolConfig.strategy)
        rt.store.setPinnedUid?.(poolConfig.pinnedUid)
      }
      void rebuildPoolState(false)
    })
    .catch(() => {})

  /**
   * Apply the persisted hidden-model rule to each catalog.
   *
   * Loaded once at startup; the catalog's `setHiddenModels` is separate from the
   * roster (`set`), so a later catalog refresh cannot resurrect a hidden model.
   * The read is fire-and-forget — until it lands, the catalog simply shows the
   * full roster, which is the harmless default.
   */
  void readHiddenModels().then((hidden) => {
    for (const runtime of runtimes) {
      runtime.catalog.setHiddenModels(new Set(hidden[runtime.region]))
    }
  })

  /**
   * Apply the persisted maximum-context-window preference to every catalog.
   *
   * One flag shared across both regions (only the international roster declares
   * a larger window, so in practice only it changes); loaded once at startup,
   * fire-and-forget like the hidden set.
   */
  void readUseMaximumContextWindow().then((useMaximum) => {
    if (!useMaximum) return
    let changed = false
    for (const runtime of runtimes) {
      if (runtime.catalog.setUseMaximumContextWindow(true)) changed = true
    }
    if (changed) ctx.emit('llm/adapters-updated')
  })

  /**
   * Live login attempts, keyed by state.
   *
   * Held here rather than in a module global so a profile reload cannot leave a
   * stale pending login behind.
   */
  const logins = new LoginClient()

  /** Schedules outstanding, cleared on disposal. */
  const timers: NodeJS.Timeout[] = []
  let stopped = false

  const shims: Array<() => Promise<void>> = []

  /**
   * Start one region's loopback endpoint, then register its provider.
   *
   * **Order matters**: the adapter reads the shim's origin while it is being
   * constructed, so the listener must already hold a port. Constructing first
   * throws `workbuddy shim has no listening address` and the whole entry fails
   * to activate. (Connect documents this at its own call site, which is why it
   * awaits `shim.ready` before building the adapter.)
   */
  const startRegion = async (runtime: RegionRuntime): Promise<void> => {
    const { region } = runtime
    const label = regionEndpoints(region).label
    const shim = createWorkBuddyShim({
      store: runtime.store,
      client: runtime.client,
      catalog: runtime.catalog,
      logger: ctx.logger,
      useStableConversationId: () => poolConfig.stableConversationId,
      onRequestComplete: (event) => {
        const stats = accountStats.get(event.uid) ?? {
          requestsOk: 0,
          requestsFailed: 0,
          paidSinceCreditSync: 0,
          lastCreditSyncAtMs: 0,
        }
        if (event.ok) {
          stats.requestsOk += 1
          if (!event.isFreeModel) stats.paidSinceCreditSync += 1
        } else {
          stats.requestsFailed += 1
        }
        stats.lastUsedAtMs = event.atMs
        stats.lastModelId = event.modelId
        accountStats.set(event.uid, stats)
        lastServed = {
          uid: event.uid,
          label: event.label,
          region: event.region,
          modelId: event.modelId,
          atMs: event.atMs,
          ok: event.ok,
          ...(event.kind === undefined ? {} : { kind: event.kind }),
        }
        void rebuildPoolState(true).catch(() => {})

        // Debounced post-turn credit refresh so balances stay accurate without
        // turning the billing API into a per-message heartbeat.
        const shouldRefreshCredits = !event.isFreeModel
          && stats.paidSinceCreditSync >= POST_TURN_CREDIT_EVERY_N
          && event.atMs - stats.lastCreditSyncAtMs >= POST_TURN_CREDIT_MIN_GAP_MS
        if (shouldRefreshCredits && !stopped) {
          void listCredentials()
            .then((all) => all.find((c) => c.uid === event.uid))
            .then((cred) => (cred === undefined ? undefined : syncAccountCredits(cred)))
            .then(() => rebuildPoolState(true))
            .catch(() => {})
        }
      },
    })
    shims.push(() => shim.close())

    try {
      await shim.ready
    } catch (error: unknown) {
      ctx.logger.error(`${LOG_PREFIX}: ${label} loopback shim failed to start`, error)
      return
    }

    try {
      const result = createWorkBuddyAdapter({
        // One provider id per region. The two upstreams offer overlapping model
        // ids (both list `deepseek-v4.1-flash`), so a shared id would make
        // `resolveModel` ambiguous and let a request resolve to a descriptor
        // built for the other region's endpoint.
        providerId: providerIdFor(region),
        // The picker groups models under this name. It must stay visibly
        // distinct from `dsh-workbuddy-connect`'s "WorkBuddy" / "WorkBuddy AI"
        // groups — a user with both installed compares them side by side, and a
        // collision-free name is the only thing that tells the groups apart.
        displayName: regionEndpoints(region).label,
        // Which endpoint this adapter serves. Only the CN `onlyReasoning`
        // veto reads it (#87); the request-level `off` strip covers both.
        region,
        shim,
        store: runtime.store,
        catalog: runtime.catalog,
        resolveAttachments: () => ctx.get('attachments'),
        resolveImageAccess: (attachments, ref) =>
          resolveImageAttachmentAccess(
            attachments,
            (hostPath) => ctx.get('fs')?.processPathFromHostPath(hostPath),
            ref,
          ),
        // The reasoning-level gap this plugin used to have: the upstream no
        // longer declares `supportedEfforts` for most rows, so without a local
        // observation those models get no level picker at all. This is the seam
        // that supplies one from a user-authorized probe.
        observe: (modelId) => runtime.probeService.recordFor(modelId),
      })

      const release = ctx.llm.registerAdapter([providerIdFor(region)], result.adapter)
      // Routes and the settings card invalidate through this, so the adapter is
      // rebuilt after a probe observation or a manual catalog refresh.
      runtime.invalidate = () => {
        result.invalidate()
        ctx.emit('llm/adapters-updated')
      }
      try {
        ctx.effect(() => () => {
          release()
          void shim.close()
        })
      } catch {
        // `ctx.effect` throws once the context is disposed, so the disposer it
        // would have registered never runs; release here instead.
        release()
        void shim.close()
      }

      const synced = await refreshCatalog(ctx, runtime, log, 'startup')
      if (synced) result.invalidate()
      ctx.emit('llm/adapters-updated')
    } catch (error: unknown) {
      ctx.logger.error(`${LOG_PREFIX}: ${label} provider registration failed`, error)
      void shim.close()
    }
  }

  for (const runtime of runtimes) void startRegion(runtime)

  // Immediate cold-start credit sync (fixes the 10-minute blind window after
  // startup) followed by a periodic 10-minute refresh timer.
  const startupCreditTimer = setTimeout(() => {
    if (!stopped) void syncAllCredits().catch(() => {})
  }, 400)
  startupCreditTimer.unref?.()

  const creditPoll = setInterval(() => {
    if (!stopped) void syncAllCredits().catch(() => {})
  }, CREDIT_POLL_MS)
  creditPoll.unref?.()
  timers.push(creditPoll)

  /**
   * Notice sign-ins that happen while DSH keeps running.
   *
   * Without this the model group would only appear after a restart, because the
   * initial fetch happens once at startup.
   *
   * The catalog is re-fetched only when there is something new to fetch: while a
   * region has no account, polling the upstream would be a wasted request every
   * interval (and the upstream is the last place to spend gratuitous traffic).
   * A region that already has a catalog is left alone — model rosters change on
   * the order of days, and `refreshCatalog` re-fetches on the next sign-in
   * anyway. This keeps the interval cheap and the log quiet.
   */
  const poll = setInterval(() => {
    if (stopped) return
    for (const runtime of runtimes) {
      void runtime.store
        .current()
        .then(async (credential) => {
          if (credential === undefined) {
            // Signed out: hide the group if it is showing, and do not call out.
            if (runtime.catalog.setVisible(false)) ctx.emit('llm/adapters-updated')
            return
          }
          // A credential appeared for a region that was hidden: this is the
          // sign-in case the interval exists for.
          if (!runtime.catalog.isVisible()) {
            const changed = await refreshCatalog(ctx, runtime, log, 'login')
            if (changed) ctx.emit('llm/adapters-updated')
          }
        })
        .catch((error: unknown) => {
          ctx.logger.warn(`${LOG_PREFIX}: account poll failed`, error)
        })
    }
  }, CREDENTIAL_POLL_MS)
  poll.unref?.()
  timers.push(poll)

  const applyStrategy = async (strategy: RoutingStrategy): Promise<void> => {
    poolConfig = await updatePoolConfig({ strategy })
    for (const rt of runtimes) rt.store.setStrategy?.(strategy)
    await rebuildPoolState(true)
  }

  const applyPinnedAccount = async (uid: string | null): Promise<void> => {
    poolConfig = await updatePoolConfig({ pinnedUid: uid })
    for (const rt of runtimes) rt.store.setPinnedUid?.(poolConfig.pinnedUid)
    await rebuildPoolState(true)
  }

  const clearPoolCooldowns = async (uid?: string): Promise<void> => {
    if (uid === undefined) {
      await Promise.all(runtimes.map((rt) => rt.store.clearAllFailures?.()))
    } else {
      await Promise.all(runtimes.map((rt) => rt.store.clearFailure(uid)))
    }
    await rebuildPoolState(true)
  }

  const applyShowComposerButton = async (enabled: boolean): Promise<void> => {
    poolConfig = await updatePoolConfig({
      showComposerButton: enabled,
      lastConfigShowComposerButton: configuredShowComposerButton,
    })
    await rebuildPoolState(true)
  }

  const applyPanelPrefs = async (patch: {
    panelLayout?: 'tabs' | 'compact'
    panelAccent?: 'indigo' | 'app' | 'violet' | 'blue' | 'teal' | 'amber' | 'pink'
    showCreditChart?: boolean
  }): Promise<void> => {
    poolConfig = await updatePoolConfig(patch)
    await rebuildPoolState(true)
  }

  /**
   * Complete a sign-in: redeem the authorization, persist the credential,
   * refresh catalogs, and immediately sync the new account's credit balance.
   */
  const completeLogin = async (state: string): Promise<{ uid: string; label: string }> => {
    const result = await logins.complete(state)
    const credential = credentialFromLogin(result)
    await saveAccount(credential)
    await forgetAccount(credential.uid)
    await Promise.all(runtimes.map((runtime) => runtime.store.clearFailure(credential.uid)))
    await Promise.all(runtimes.map((runtime) => refreshCatalog(ctx, runtime, log, 'login')))
    ctx.emit('llm/adapters-updated')
    void syncAccountCredits(credential).then(() => (stopped ? undefined : rebuildPoolState(true))).catch(() => {})
    return { uid: credential.uid, label: displayNameOf(credential) }
  }

  /**
   * Silently auto-poll a pending OAuth state in the background until approved,
   * expired, or plugin disposal (respecting the 3s upstream floor).
   */
  const startBackgroundPoll = (state: string): void => {
    if (stopped || activeBgPolls.has(state)) return
    activeBgPolls.add(state)
    const deadline = Date.now() + LOGIN_TTL_MS
    const handle = setInterval(() => {
      if (stopped || Date.now() > deadline) {
        clearInterval(handle)
        activeBgPolls.delete(state)
        return
      }
      void completeLogin(state)
        .then((done) => {
          clearInterval(handle)
          activeBgPolls.delete(state)
          log(`Background authorization completed: ${done.label} (${done.uid.slice(0, 8)})`)
        })
        .catch((error: unknown) => {
          if (error instanceof LoginPendingError) return
          clearInterval(handle)
          activeBgPolls.delete(state)
          if (!(error instanceof LoginExpiredError)) {
            ctx.logger.warn(`${LOG_PREFIX}: background login poll stopped`, error)
          }
        })
    }, BG_LOGIN_POLL_MS)
    handle.unref?.()
    timers.push(handle)
  }

  const removeAccountCompletely = async (uid: string): Promise<void> => {
    const target = (await listCredentials()).find(credential => credential.uid === uid)
    const accountKey = accountIdentityOf(target)
    await purgeAccount(uid, {
      ...accountKey === undefined ? {} : { accountKey },
      forgetProbeRecords: (key) =>
        runtimes.reduce((count, runtime) => count + (runtime.probeStore.forget(key) ? 1 : 0), 0),
    })
    for (const rt of runtimes) {
      rt.store.noteCredits?.(uid, undefined)
      if (rt.store.getPinnedUid?.() === uid) {
        await applyPinnedAccount(null)
      }
    }
    await Promise.all(runtimes.map((runtime) => refreshCatalog(ctx, runtime, log, 'login')))
    ctx.emit('llm/adapters-updated')
    await rebuildPoolState(true)
  }

  const commandDisposers = registerCommands(ctx, logins, {
    complete: completeLogin,
    remove: removeAccountCompletely,
    userQuestions: ctx.get('userQuestions') as UserQuestionsService | undefined,
    warn: (message, error) => {
      ctx.logger.warn(`${LOG_PREFIX}: ${message}`, error)
    },
    locale: resolvedLocale,
    defaultRegion: resolvedDefaultRegion,
    startBackgroundPoll,
    getPoolState: () => cachedPoolState,
    setStrategy: applyStrategy,
    setPinnedAccount: applyPinnedAccount,
    clearCooldown: clearPoolCooldowns,
    refreshAllCredits: syncAllCredits,
  })

  // Native DSH-Go mobile console (only mounts when host exposes `dshGo`).
  registerDshGoPanel(ctx, {
    getPoolState: () => cachedPoolState,
    getLocale: resolvedLocale,
    getShowComposerButton: () => poolConfig.showComposerButton,
    setShowComposerButton: applyShowComposerButton,
    getPanelPrefs: () => ({
      panelLayout: poolConfig.panelLayout ?? 'tabs',
      panelAccent: poolConfig.panelAccent ?? 'indigo',
      showCreditChart: poolConfig.showCreditChart ?? true,
    }),
    setPanelPrefs: applyPanelPrefs,
    subscribe: (listener) => {
      poolListeners.add(listener)
      return () => { poolListeners.delete(listener) }
    },
    setStrategy: applyStrategy,
    setPinnedAccount: applyPinnedAccount,
    clearCooldowns: () => clearPoolCooldowns(undefined),
    refreshAllCredits: syncAllCredits,
    beginLoginWithAutoPoll: async (region) => {
      const req = await logins.begin(region)
      startBackgroundPoll(req.state)
      return { url: req.url, state: req.state }
    },
  })

  const controlKey = createControlKey()
  ctx.inject(['webServer'], (webCtx) => {
    registerWorkBuddyStatusRoute(webCtx, {
      regions: runtimes.map(runtime => ({
        region: runtime.region,
        providerId: providerIdFor(runtime.region),
        models: () => runtime.catalog.roster(),
        probeRunning: () => runtime.probeService.isRunning(),
        probeCandidates: () =>
          runtime.catalog.current().filter(info => runtime.probeService.isCandidate(info.id)).map(info => info.id),
        probeResults: () =>
          runtime.catalog.current().flatMap(info => {
            const record = runtime.probeService.recordFor(info.id)
            return record === undefined ? [] : [{ id: info.id, record }]
          }),
        hiddenModels: () => runtime.catalog.hiddenModelIds(),
        useMaximumContextWindow: () => runtime.catalog.isUsingMaximumContextWindow(),
      })),
      controlKey,
      pool: () => cachedPoolState,
    })

    for (const runtime of runtimes) {
      registerWorkBuddyControlRoute(webCtx, {
        // One path per region: `webServer.register` throws on a duplicate, so a
        // shared path would abort the second region's control surface.
        path: controlPathFor(runtime.region),
        probe: async (modelId) => {
          // The authenticated manual endpoint is reached only after per-model
          // confirmation, so it carries one-request consent. This never changes
          // the automatic-probing policy.
          const result = await runtime.probeService.probe(modelId, true)
          if (result.state === 'ok') runtime.invalidate()
          return result
        },
        clear: () => {
          runtime.probeStore.clear()
          runtime.invalidate()
        },
        refresh: async () => {
          if (stopped) return { state: 'failed', reason: 'plugin is stopping' }
          const changed = await refreshCatalog(ctx, runtime, log, 'login')
          if (changed) runtime.invalidate()
          return runtime.catalog.isVisible()
            ? { state: 'refreshed', reason: `${runtime.catalog.current().length} models` }
            : { state: 'signed-out' }
        },
        /**
         * The card's sign-in flow.
         *
         * `begin` is region-specific because the authorization URL is issued by
         * one upstream, but `complete` is not: the state carries its own region
         * (see `LoginClient`), so the card cannot redeem a state against the
         * wrong host. Both regions therefore share one `complete`.
         */
        loginBegin: async (region) => {
          const target = region === 'global' ? 'global' : 'cn'
          const request = await logins.begin(target)
          return { state: 'pending', url: request.url, loginState: request.state }
        },
        loginComplete: async (state) => {
          try {
            const result = await completeLogin(state)
            return { state: 'ok', reason: result.label }
          } catch (error: unknown) {
            // A not-yet-approved authorization is the normal case while the user
            // is still in the browser, so it is reported as `pending` rather
            // than as a failure; anything else is a real error.
            if (error instanceof LoginPendingError) return { state: 'pending' }
            return {
              state: 'failed',
              reason: error instanceof Error ? error.message : String(error),
            }
          }
        },
        /**
         * The card's counterpart to `/wb-logout`.
         *
         * Erases every trace of the account — the credential file, its persisted
         * cooldown, its enable/disable state, and its probe records — via the
         * same path the command uses, so the two surfaces cannot drift. The
         * upstream account is untouched. The catalog is refreshed so a group that
         * is now empty disappears instead of offering models that can only fail.
         */
        logout: async (uid) => {
          const credentials = await listCredentials()
          const target = credentials.find(credential => credential.uid === uid)
          if (target === undefined) return { state: 'failed', reason: 'no such account' }
          const label = displayNameOf(target)
          await removeAccountCompletely(uid)
          return { state: 'ok', reason: label }
        },
        /**
         * The card's counterpart to `/wb-account enable|disable`.
         *
         * Reversible, unlike {@link logout}: the credential file stays, so the
         * account keeps its tokens and only leaves selection. The catalog is
         * refreshed because disabling the account in use must drop the group
         * rather than leave it serving requests that will now fail.
         */
        setAccountEnabled: async (uid, enabled) => {
          const credentials = await listCredentials()
          if (!credentials.some(credential => credential.uid === uid)) {
            return { state: 'failed', reason: 'no such account' }
          }
          await setAccountDisabled(uid, !enabled)
          await Promise.all(runtimes.map((runtime) => refreshCatalog(ctx, runtime, log, 'login')))
          ctx.emit('llm/adapters-updated')
          await rebuildPoolState(true)
          return { state: 'ok', reason: enabled ? 'enabled' : 'disabled' }
        },
        /**
         * The card's counterpart to hiding a model.
         *
         * The host owns both the catalog filter and the persisted rule, so the
         * picker and the checkbox cannot disagree. The loop's `runtime` is the
         * region this route serves; the body's region is checked rather than
         * trusted, since a route posting to the wrong region would hide the wrong
         * roster.
         */
        setModelVisible: async (region, modelId, visible) => {
          if (region !== runtime.region) {
            return { state: 'failed', reason: `region mismatch: ${region}` }
          }
          const next = new Set(runtime.catalog.hiddenModelIds())
          if (visible) next.delete(modelId)
          else next.add(modelId)
          const changed = runtime.catalog.setHiddenModels(next)
          await setRegionHiddenModels(runtime.region, [...next])
          if (changed) runtime.invalidate()
          return { state: 'ok', reason: visible ? 'visible' : 'hidden' }
        },
        /**
         * The card's counterpart to the maximum-context-window preference.
         *
         * One flag shared across regions; the host owns the catalog flag and the
         * persistence, so the picker and the checkbox cannot disagree. Invalidates
         * the adapter only when the flag actually changed.
         */
        setMaximumContextWindow: async (enabled) => {
          await writeUseMaximumContextWindow(enabled)
          let changed = false
          for (const region of runtimes) {
            if (region.catalog.setUseMaximumContextWindow(enabled)) changed = true
          }
          if (changed) ctx.emit('llm/adapters-updated')
          return { state: 'ok', reason: enabled ? 'maximum' : 'default' }
        },
        /**
         * The card's counterpart to P5.1: fetch one account's balance.
         *
         * Reads the stored credential by uid and asks the upstream for its
         * balance, returning it in `credits` for immediate display.
         */
        refreshCredits: async (uid) => {
          const credential = (await listCredentials()).find(item => item.uid === uid)
          if (credential === undefined) return { state: 'failed', reason: 'no such account' }
          try {
            const rt = runtimeForRegion(credential.region)
            const credits = await rt.client.fetchCredits(credential)
            rt.store.noteCredits?.(credential.uid, buildCreditSnapshot(credits, Date.now()))
            await rebuildPoolState(true)
            return { state: 'ok', reason: 'credits', credits }
          } catch (error: unknown) {
            return { state: 'failed', reason: error instanceof Error ? error.message : String(error) }
          }
        },
        refreshAllCredits: async () => {
          await syncAllCredits()
          return { state: 'ok', reason: 'refreshed' }
        },
        setStrategy: async (strategy) => {
          await applyStrategy(strategy)
          return { state: 'ok', reason: strategy, strategy }
        },
        setPinnedAccount: async (uid) => {
          if (uid !== null) {
            const credentials = await listCredentials()
            if (!credentials.some((c) => c.uid === uid)) {
              return { state: 'failed', reason: 'no such account' }
            }
          }
          await applyPinnedAccount(uid)
          return { state: 'ok', reason: uid ?? 'auto', pinnedUid: uid }
        },
        clearCooldown: async (uid) => {
          await clearPoolCooldowns(uid)
          return { state: 'ok', reason: uid === undefined ? 'cleared-all' : `cleared-${uid.slice(0, 8)}` }
        },
        setShowComposerButton: async (enabled) => {
          await applyShowComposerButton(enabled)
          return { state: 'ok', reason: enabled ? 'shown' : 'hidden' }
        },
      }, controlKey)
    }
  })

  ctx.effect(() => () => {
    stopped = true
    clearTimeout(startupCreditTimer)
    for (const timer of timers) clearInterval(timer)
    for (const dispose of commandDisposers) dispose()
    for (const close of shims) void close()
  })

  log(`loaded v${PLUGIN_VERSION} (DSH WorkBuddy Pro smart multi-account pool)`)
}
