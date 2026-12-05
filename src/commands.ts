/**
 * Slash-command surface for sign-in and account status.
 *
 * ## Why commands rather than only a settings card
 *
 * `dsh-workbuddy-connect` can show status in a settings card because it reads a
 * sign-in the desktop app already performed — there is nothing to trigger. This
 * plugin owns the sign-in, so it must expose an *action*, and the two surfaces
 * DSH offers for that are commands and a settings card.
 *
 * Commands come first because they work in every profile that has a command
 * adapter (CLI and web) and need no client bundle, so the plugin becomes usable
 * before any browser-side code exists.
 *
 * ## The interaction shape
 *
 * Borrowed from `tearslee/dsh-workbuddy2api`, which solved the awkward part:
 * the authorization link must reach the user, and the user must then tell us
 * they are done. Its answer is a single question whose `detail` carries the
 * link and whose only option is "done" — the user never copies a URL or
 * re-runs a command. That shape is reproduced here.
 *
 * ## Degrading, not failing
 *
 * `userQuestions` is absent in headless and ACP profiles, and `ask` also
 * refuses a non-root agent. Both cases fall back to printing the link and the
 * instructions to re-run the command, which keeps the feature usable rather
 * than turning a missing UI service into an error.
 *
 * @module dsh-workbuddy-oauth/commands
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import {
  credentialFromLogin,
  displayNameOf,
  listCredentials,
  type WorkBuddyCredential,
} from './credentials.ts'
import { disabledUids, setAccountDisabled } from './account-state.ts'
import { LoginClient, LoginExpiredError, LoginPendingError, parseRegionInput } from './oauth.ts'
import { regionEndpoints, type WorkBuddyRegion } from './region.ts'
import { PLUGIN_VERSION } from './version.ts'
import { PLUGIN_PACKAGE_NAME } from './brand.ts'
import { ALL_ROUTING_STRATEGIES, isRoutingStrategy, type RoutingStrategy } from './pool-scheduler.ts'
import type { PoolStateDocument } from './pool-state.ts'
import { msg, type HostLocale } from './i18n.ts'

export type { CommandResult }

/**
 * The slice of the `userQuestions` service this module uses.
 *
 * Declared locally rather than imported, deliberately: the package is always
 * present in a profile but is not a dependency of this plugin, so importing
 * its types would either fail `tsc` (TS2307) or force a hard dependency that
 * makes the plugin refuse to load in a combination that lacks the service.
 * `ctx.get('userQuestions')` returns `undefined` there and the caller degrades.
 *
 * `ask` requires the exact live root agent. A sub-agent has no human answerer
 * and `ask` fails with `DELEGATED_CALLER`; the command layer treats that the
 * same as an absent service.
 */
export interface UserQuestionsService {
  ask: (request: {
    questions: Array<{
      id: string
      question: string
      detail?: string
      header?: string
      options?: Array<{ label: string; description?: string }>
    }>
    agent?: unknown
    signal?: AbortSignal
  }) => Promise<{ answers: Array<{ id: string; selected: string[]; custom?: string }> }>
}

/** How many times to poll the token endpoint while the user authorizes. */
export const POLL_ATTEMPTS = 20

/** Gap between polls. Matches the flow's observed pace and stays above the client's own floor. */
export const POLL_INTERVAL_MS = 3_000

/** Sleep, abortable so a cancelled command stops waiting promptly. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('cancelled'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Format a token expiry for display, plus a coarse "time left" hint. */
function describeExpiry(credential: WorkBuddyCredential, now = Date.now(), locale: HostLocale = 'en'): string {
  const remainingMs = credential.expiresAtMs - now
  if (remainingMs <= 0) return msg(locale, 'expiryExpired')
  const minutes = Math.floor(remainingMs / 60_000)
  if (minutes < 60) return msg(locale, 'expiryMinutes', { minutes })
  const hours = Math.floor(minutes / 60)
  return msg(locale, 'expiryHours', { hours })
}

/** Format a short future expiry date like `Dec 19` or `42m`. */
function formatShortFuture(ms: number, now: number): string {
  const diff = ms - now
  if (diff <= 0) return 'now'
  const mins = Math.ceil(diff / 60_000)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return `${hours}h ${String(mins % 60).padStart(2, '0')}m`
  const d = new Date(ms)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${months[d.getMonth()]} ${d.getDate()}`
}

/**
 * Render the account list, shared by `/wb-status` and the post-login summary.
 *
 * When a live {@link PoolStateDocument} is supplied, enriches each line with
 * health, credit balance, pack expiry, active pin, and cooldown countdown.
 */
export function renderAccounts(
  credentials: readonly WorkBuddyCredential[],
  disabled: ReadonlySet<string> = new Set(),
  now: number = Date.now(),
  pool?: PoolStateDocument,
  locale: HostLocale = 'en',
): string {
  if (credentials.length === 0) {
    return msg(locale, 'noAccounts')
  }
  const byUid = new Map(pool?.accounts.map((acc) => [acc.uid, acc]) ?? [])
  const lines = credentials.map((credential, index) => {
    const label = displayNameOf(credential)
    const region = regionEndpoints(credential.region, locale).label
    const state = disabled.has(credential.uid) ? msg(locale, 'disabledSuffix') : ''
    const live = byUid.get(credential.uid)
    if (live === undefined) {
      return `  ${index + 1}. ${label} · ${region} · ${describeExpiry(credential, now, locale)}${state}`
    }
    const tags: string[] = []
    if (live.isPinned) tags.push('PINNED')
    if (live.isLastServed) tags.push('ACTIVE')
    if (live.credits !== undefined) {
      if (live.credits.unlimited === true) {
        tags.push('unlimited')
      } else {
        const exp = live.credits.soonestExpiryMs !== undefined
          ? ` (ends ${formatShortFuture(live.credits.soonestExpiryMs, now)})`
          : ''
        tags.push(`${live.credits.total} credits${exp}`)
      }
    }
    const activeCd = live.cooldowns.find((cd) => cd.untilMs > now)
    if (activeCd !== undefined) {
      tags.push(`${activeCd.kind}/${activeCd.scope} ${formatShortFuture(activeCd.untilMs, now)}`)
    } else if (live.health !== 'ready') {
      tags.push(live.health)
    }
    const extra = tags.length > 0 ? ` · [${tags.join(' | ')}]` : ''
    return `  ${index + 1}. ${label} (${credential.uid.slice(0, 8)}) · ${region} · ${describeExpiry(credential, now, locale)}${state}${extra}`
  })
  const header: string[] = [msg(locale, 'accountsHeader', { count: credentials.length })]
  if (pool !== undefined) {
    const { summary } = pool
    const creditSummary = summary.unlimitedAccounts > 0
      ? `${summary.usableCredits} + ${summary.unlimitedAccounts} unlimited`
      : `${summary.usableCredits} usable` + (summary.lockedCredits > 0 ? ` (${summary.lockedCredits} locked)` : '')
    const modeLine = pool.pinnedUid !== undefined
      ? `mode=pinned (${pool.pinnedUid.slice(0, 8)})`
      : `mode=${pool.strategy}`
    const activeLine = pool.lastServed !== undefined
      ? ` · last=${pool.lastServed.label} (${pool.lastServed.modelId})`
      : ''
    header.push(`Pool: ${summary.readyAccounts}/${summary.totalAccounts} ready · ${creditSummary} · ${modeLine}${activeLine}`)
  }
  return [...header, ...lines].join('\n')
}

/** Dependencies the commands need from the plugin instance. */
export interface CommandDeps {
  complete: (state: string) => Promise<{ uid: string; label: string }>
  remove: (uid: string) => Promise<void>
  userQuestions: UserQuestionsService | undefined
  warn: (message: string, error?: unknown) => void
  /** Host locale (`'en'` default, `'zh'` for Chinese). */
  locale?: () => HostLocale
  /** Default login region when `/wb-login` is invoked with no region arg. */
  defaultRegion?: () => WorkBuddyRegion
  /** Start background auto-polling for a pending login state (non-blocking). */
  startBackgroundPoll?: (state: string) => void
  /** Read live pool telemetry snapshot. */
  getPoolState?: () => PoolStateDocument | undefined
  /** Change routing strategy. */
  setStrategy?: (strategy: RoutingStrategy) => Promise<void>
  /** Pin an account or clear pin (`null`). */
  setPinnedAccount?: (uid: string | null) => Promise<void>
  /** Clear cooldowns for one uid or all (`undefined`). */
  clearCooldown?: (uid?: string) => Promise<void>
  /** Force a live credit refresh across all accounts. */
  refreshAllCredits?: () => Promise<PoolStateDocument | undefined>
}

async function confirmAuthorization(
  url: string,
  region: WorkBuddyRegion,
  agent: unknown,
  deps: CommandDeps,
  locale: HostLocale,
): Promise<{ confirmed: boolean; fallbackText?: string }> {
  const regionLabel = regionEndpoints(region, locale).label
  const service = deps.userQuestions
  if (service === undefined) {
    return {
      confirmed: false,
      fallbackText: [
        msg(locale, 'fallbackOpenLink', { region: regionLabel }),
        '',
        `  ${url}`,
        '',
        msg(locale, 'fallbackRerun'),
      ].join('\n'),
    }
  }

  const confirmLabel = msg(locale, 'confirmLabel')
  try {
    const answer = await service.ask({
      questions: [
        {
          id: 'workbuddy-authorize',
          question: msg(locale, 'confirmQuestion'),
          header: msg(locale, 'confirmHeader'),
          detail: `${url}\n\n(${msg(locale, 'confirmDetailSuffix', { region: regionLabel })})`,
          options: [{ label: confirmLabel, description: msg(locale, 'confirmDesc') }],
        },
      ],
      agent,
    })
    const selected = answer.answers[0]?.selected[0]
    return { confirmed: selected === confirmLabel || selected === '已完成授权，继续' || selected === 'Authorized, continue' }
  } catch (error: unknown) {
    deps.warn('Could not open interactive authorization dialog; falling back to text prompt', error)
    return {
      confirmed: false,
      fallbackText: [
        msg(locale, 'fallbackNoUi'),
        '',
        msg(locale, 'fallbackOpenShort', { url }),
        '',
        msg(locale, 'fallbackRerunShort'),
      ].join('\n'),
    }
  }
}

/**
 * Register the plugin's commands.
 *
 * @param ctx - Plugin context; `commands` must be available.
 * @param logins - The plugin's login client.
 * @param deps - Injected collaborators.
 * @returns The disposers for every registration.
 */
export function registerCommands(
  ctx: Context,
  logins: LoginClient,
  deps: CommandDeps,
): Array<() => void> {
  const disposers: Array<() => void> = []
  const commands = ctx.commands
  const getLocale = (): HostLocale => deps.locale?.() ?? 'en'
  const initLocale = getLocale()

  const registerSafe = (
    spec: Parameters<typeof commands.register>[0],
  ): void => {
    try {
      disposers.push(commands.register(spec))
    } catch (error: unknown) {
      if (spec.name.startsWith('wb-')) {
        const fallbackName = `wbp-${spec.name.slice(3)}`
        try {
          disposers.push(commands.register({ ...spec, name: fallbackName }))
          deps.warn(`Command /${spec.name} is already registered by another plugin; registered /${fallbackName} instead`)
          return
        } catch {
          // Fall through and warn below.
        }
      }
      deps.warn(`Failed to register command /${spec.name}`, error)
    }
  }

  /** `/wb-login [global|cn] [count]` — begin and complete one or batch sign-ins. */
  registerSafe({
    name: 'wb-login',
    description: msg(initLocale, 'cmdLoginDesc'),
    input: { hint: '[global | cn] [1-5]' },
    handler: async ({ rawInput, agent, signal }): Promise<CommandResult> => {
      const locale = getLocale()
      const tokens = rawInput.trim().split(/\s+/).filter(Boolean)
      let regionArg: WorkBuddyRegion | undefined
      let count = 1

      for (const token of tokens) {
        if (/^\d+$/.test(token)) {
          const parsedCount = Number(token)
          if (parsedCount < 1 || parsedCount > 5) {
            return {
              kind: 'error',
              text: msg(locale, 'loginBatchRangeErr', { raw: token }),
            }
          }
          count = parsedCount
          continue
        }
        const parsedRegion = parseRegionInput(token)
        if (parsedRegion === undefined) {
          return {
            kind: 'error',
            text: msg(locale, 'loginInvalidArg', { raw: rawInput.trim() }),
          }
        }
        regionArg = parsedRegion
      }

      const target: WorkBuddyRegion = regionArg ?? deps.defaultRegion?.() ?? 'global'
      const targetInfo = regionEndpoints(target, locale)

      if (count > 1) {
        const issued: Array<{ url: string; state: string }> = []
        try {
          for (let i = 0; i < count; i += 1) {
            const req = await logins.begin(target)
            issued.push({ url: req.url, state: req.state })
            deps.startBackgroundPoll?.(req.state)
          }
        } catch (error: unknown) {
          return {
            kind: 'error',
            text: [
              msg(locale, 'loginBeginErr', { reason: error instanceof Error ? error.message : String(error) }),
              msg(locale, 'loginBeginHost', { base: targetInfo.base }),
            ].join('\n'),
          }
        }
        const linkLines = issued.map((item, i) => `  ${i + 1}. ${item.url}`)
        return {
          kind: 'success',
          text: [
            msg(locale, 'loginBatchHeader', { count: issued.length, region: targetInfo.label }),
            '',
            ...linkLines,
            '',
            msg(locale, 'loginBatchFooter'),
          ].join('\n'),
        }
      }

      let url: string
      let state: string
      try {
        const request = await logins.begin(target)
        url = request.url
        state = request.state
      } catch (error: unknown) {
        return {
          kind: 'error',
          text: [
            msg(locale, 'loginBeginErr', { reason: error instanceof Error ? error.message : String(error) }),
            msg(locale, 'loginBeginHost', { base: targetInfo.base }),
          ].join('\n'),
        }
      }

      const confirm = await confirmAuthorization(url, target, agent, deps, locale)
      if (confirm.fallbackText !== undefined) {
        deps.startBackgroundPoll?.(state)
        return { kind: 'error', text: confirm.fallbackText }
      }
      if (!confirm.confirmed) {
        return { kind: 'success', text: msg(locale, 'cancelled') }
      }

      let lastError: unknown
      for (let attempt = 1; attempt <= POLL_ATTEMPTS; attempt += 1) {
        try {
          const result = await deps.complete(state)
          const accounts = await listCredentials()
          const disabled = await disabledUids()
          return {
            kind: 'success',
            text: [
              msg(locale, 'loginSucceeded', { label: result.label }),
              '',
              renderAccounts(accounts, disabled, Date.now(), deps.getPoolState?.(), locale),
              '',
              msg(locale, 'loginModelsReady'),
            ].join('\n'),
          }
        } catch (error: unknown) {
          lastError = error
          if (!(error instanceof LoginPendingError)) break
          if (attempt < POLL_ATTEMPTS) {
            try {
              await sleep(POLL_INTERVAL_MS, signal)
            } catch {
              return { kind: 'error', text: msg(locale, 'cancelled') }
            }
          }
        }
      }

      if (lastError instanceof LoginPendingError) {
        return {
          kind: 'error',
          text: [
            msg(locale, 'loginTimeout', { seconds: Math.round((POLL_INTERVAL_MS * POLL_ATTEMPTS) / 1000) }),
            msg(locale, 'loginTimeoutHint'),
          ].join('\n'),
        }
      }
      if (lastError instanceof LoginExpiredError) {
        return { kind: 'error', text: msg(locale, 'loginExpiredHint', { message: lastError.message }) }
      }
      return {
        kind: 'error',
        text: msg(locale, 'loginFailed', { reason: lastError instanceof Error ? lastError.message : String(lastError) }),
      }
    },
  })

  /** `/wb-status` — accounts, credits, strategy, and live pool state. */
  registerSafe({
    name: 'wb-status',
    description: msg(initLocale, 'cmdStatusDesc'),
    handler: async (): Promise<CommandResult> => {
      const locale = getLocale()
      const credentials = await listCredentials()
      const disabled = await disabledUids()
      return {
        kind: 'success',
        text: [
          `${PLUGIN_PACKAGE_NAME} v${PLUGIN_VERSION}`,
          '',
          renderAccounts(credentials, disabled, Date.now(), deps.getPoolState?.(), locale),
        ].join('\n'),
      }
    },
  })

  /** `/wb-logout [uid]` — remove a stored credential. */
  registerSafe({
    name: 'wb-logout',
    description: msg(initLocale, 'cmdLogoutDesc'),
    input: { hint: '[uid prefix]' },
    handler: async ({ rawInput }): Promise<CommandResult> => {
      const locale = getLocale()
      const credentials = await listCredentials()
      if (credentials.length === 0) {
        return { kind: 'success', text: msg(locale, 'noAccounts') }
      }

      const selector = rawInput.trim()
      const target = selector === ''
        ? (credentials.length === 1 ? credentials[0] : undefined)
        : credentials.find((credential) => credential.uid.startsWith(selector))

      if (target === undefined) {
        return {
          kind: 'error',
          text: [
            selector === ''
              ? msg(locale, 'logoutNeedSelector')
              : msg(locale, 'noMatchingAccount', { selector }),
            '',
            renderAccounts(credentials, await disabledUids(), Date.now(), deps.getPoolState?.(), locale),
            '',
            msg(locale, 'logoutUsage'),
          ].join('\n'),
        }
      }

      const label = displayNameOf(target)
      await deps.remove(target.uid)
      const remaining = await listCredentials()
      return {
        kind: 'success',
        text: [
          msg(locale, 'logoutDone', { label }),
          '',
          remaining.length === 0
            ? msg(locale, 'logoutNoRemaining')
            : renderAccounts(remaining, await disabledUids(), Date.now(), deps.getPoolState?.(), locale),
        ].join('\n'),
      }
    },
  })

  /** `/wb-account [enable|disable] [uid prefix]` — list and toggle accounts. */
  registerSafe({
    name: 'wb-account',
    description: msg(initLocale, 'cmdAccountDesc'),
    input: { hint: '[enable | disable] [uid prefix]' },
    handler: async ({ rawInput }): Promise<CommandResult> => {
      const locale = getLocale()
      const [verb, selectorRaw] = rawInput.trim().split(/\s+/) as [string, string | undefined]
      const selector = selectorRaw?.trim() ?? ''

      if (verb === undefined || verb === '') {
        const credentials = await listCredentials()
        const disabled = await disabledUids()
        return { kind: 'success', text: renderAccounts(credentials, disabled, Date.now(), deps.getPoolState?.(), locale) }
      }

      if (verb !== 'enable' && verb !== 'disable') {
        return {
          kind: 'error',
          text: msg(locale, 'accountInvalidVerb', { verb }),
        }
      }

      const credentials = await listCredentials()
      if (credentials.length === 0) {
        return { kind: 'success', text: msg(locale, 'noAccounts') }
      }

      const target = selector === ''
        ? (credentials.length === 1 ? credentials[0] : undefined)
        : credentials.find((credential) => credential.uid.startsWith(selector))

      if (target === undefined) {
        return {
          kind: 'error',
          text: [
            selector === ''
              ? msg(locale, 'accountNeedSelector')
              : msg(locale, 'noMatchingAccount', { selector }),
            '',
            renderAccounts(credentials, await disabledUids(), Date.now(), deps.getPoolState?.(), locale),
            '',
            msg(locale, 'accountUsage'),
          ].join('\n'),
        }
      }

      const disabled = await setAccountDisabled(target.uid, verb === 'disable')
      const label = displayNameOf(target)
      return {
        kind: 'success',
        text: [
          msg(locale, verb === 'disable' ? 'accountDisabled' : 'accountEnabled', { label }),
          '',
          renderAccounts(credentials, disabled, Date.now(), deps.getPoolState?.(), locale),
        ].join('\n'),
      }
    },
  })

  /** `/wb-mode [strategy]` — view or change pool scheduling strategy. */
  registerSafe({
    name: 'wb-mode',
    description: msg(initLocale, 'cmdModeDesc'),
    input: { hint: '[expire-first | sequential | most-credits | round-robin]' },
    handler: async ({ rawInput }): Promise<CommandResult> => {
      const locale = getLocale()
      const arg = rawInput.trim().toLowerCase()
      const list = ALL_ROUTING_STRATEGIES.join(' | ')
      if (arg === '') {
        const state = deps.getPoolState?.()
        const current = state?.strategy ?? 'expire-first'
        return {
          kind: 'success',
          text: [
            msg(locale, 'modeCurrent', { strategy: current }),
            msg(locale, 'modeOptions', { list }),
            msg(locale, 'modeUsage'),
          ].join('\n'),
        }
      }
      if (!isRoutingStrategy(arg)) {
        return { kind: 'error', text: msg(locale, 'modeUnknown', { raw: arg, list }) }
      }
      if (deps.setStrategy === undefined) {
        return { kind: 'error', text: msg(locale, 'modeUnsupported') }
      }
      await deps.setStrategy(arg)
      return { kind: 'success', text: msg(locale, 'modeUpdated', { strategy: arg }) }
    },
  })

  /** `/wb-use [uid prefix | auto]` — pin an active account or return to Auto Pool. */
  registerSafe({
    name: 'wb-use',
    description: msg(initLocale, 'cmdUseDesc'),
    input: { hint: '[uid prefix | auto]' },
    handler: async ({ rawInput }): Promise<CommandResult> => {
      const locale = getLocale()
      const selector = rawInput.trim()
      if (selector === '') {
        const pinned = deps.getPoolState?.()?.pinnedUid
        return {
          kind: 'success',
          text: pinned === undefined
            ? msg(locale, 'useAutoStatus')
            : msg(locale, 'usePinnedStatus', { uid: pinned.slice(0, 8) }),
        }
      }
      if (deps.setPinnedAccount === undefined) {
        return { kind: 'error', text: msg(locale, 'useUnsupported') }
      }
      if (selector.toLowerCase() === 'auto' || selector.toLowerCase() === 'clear') {
        await deps.setPinnedAccount(null)
        return { kind: 'success', text: msg(locale, 'useAutoDone') }
      }
      const credentials = await listCredentials()
      const target = credentials.find(
        (c) => c.uid.startsWith(selector) || displayNameOf(c).toLowerCase().includes(selector.toLowerCase()),
      )
      if (target === undefined) {
        return {
          kind: 'error',
          text: `${msg(locale, 'noMatchingAccount', { selector })}\n\n${renderAccounts(credentials, await disabledUids(), Date.now(), deps.getPoolState?.(), locale)}`,
        }
      }
      await deps.setPinnedAccount(target.uid)
      return {
        kind: 'success',
        text: msg(locale, 'usePinnedDone', { label: displayNameOf(target), uid: target.uid.slice(0, 8) }),
      }
    },
  })

  /** `/wb-unpark [uid prefix | all]` — clear scoped cooldowns immediately. */
  registerSafe({
    name: 'wb-unpark',
    description: msg(initLocale, 'cmdUnparkDesc'),
    input: { hint: '[uid prefix | all]' },
    handler: async ({ rawInput }): Promise<CommandResult> => {
      const locale = getLocale()
      if (deps.clearCooldown === undefined) {
        return { kind: 'error', text: msg(locale, 'unparkUnsupported') }
      }
      const selector = rawInput.trim()
      if (selector === '' || selector.toLowerCase() === 'all') {
        await deps.clearCooldown(undefined)
        return { kind: 'success', text: msg(locale, 'unparkAllDone') }
      }
      const credentials = await listCredentials()
      const target = credentials.find((c) => c.uid.startsWith(selector))
      if (target === undefined) {
        return { kind: 'error', text: msg(locale, 'noMatchingAccount', { selector }) }
      }
      await deps.clearCooldown(target.uid)
      return {
        kind: 'success',
        text: msg(locale, 'unparkOneDone', { label: displayNameOf(target), uid: target.uid.slice(0, 8) }),
      }
    },
  })

  /** `/wb-credits` — live refresh all credit balances and pack expiries. */
  registerSafe({
    name: 'wb-credits',
    description: msg(initLocale, 'cmdCreditsDesc'),
    handler: async (): Promise<CommandResult> => {
      const locale = getLocale()
      if (deps.refreshAllCredits === undefined) {
        return { kind: 'error', text: msg(locale, 'creditsUnsupported') }
      }
      const pool = await deps.refreshAllCredits()
      const credentials = await listCredentials()
      const disabled = await disabledUids()
      return {
        kind: 'success',
        text: renderAccounts(credentials, disabled, Date.now(), pool, locale),
      }
    },
  })

  return disposers
}

/** Create the login client used by the commands. Exported for tests. */
export { LoginClient }

/** Re-exported so callers do not need to reach into `./oauth.ts` for the type. */
export type { WorkBuddyCredential }

/** Build a credential from a completed login. Kept here as the command-facing name. */
export { credentialFromLogin }
