/**
 * Native DSH-Go mobile console (View v2) for DSH WorkBuddy Pro.
 *
 * Delivers a rich native pool console directly inside DSH-Go:
 * - Combined pool capacity rings (usable credits + ready accounts + pack expiry)
 * - One-tap Routing Strategy segmented switcher (Expire-First / Seq / Most / RR)
 * - One-tap Active Account switcher (Auto Pool or pin any enabled account)
 * - Visual per-account credit fuel bars with health pills & scoped cooldown timers
 * - Live background refresh, one-tap Unpark All, and click-to-add OAuth links
 *   with silent background auto-polling
 *
 * Registered strictly through `ctx.inject(['dshGo'], ...)` (never in top-level
 * `inject`) so headless, CLI, and web-only profiles load cleanly without `dshGo`.
 *
 * @module dsh-workbuddy-pro/dshgo-panel
 */

import type { Context } from '@deepseek-ai/cordis'
import { DSHGO_COMPOSER_ACTION_ID, DSHGO_PANEL_ID } from './brand.ts'
import { isRoutingStrategy, type RoutingStrategy } from './pool-scheduler.ts'
import type { AccountHealth, PoolAccountSnapshot, PoolStateDocument } from './pool-state.ts'
import type { WorkBuddyRegion } from './region.ts'
import { msg, resolveHostLocale, type HostLocale } from './i18n.ts'

const MAX_ACCOUNT_CARDS = 8
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

/** Minimal host surface provided by DSH-Go's runtime plugin bridge. */
interface DshGoPanelEvent {
  action?: string
  value?: Record<string, unknown>
  locale?: string
}

interface DshGoPanelScope {
  locale?: string
}

interface DshGoPanelCaps {
  locale?: string
}

interface DshGoHostService {
  panel: (
    id: string,
    definition: {
      view: (scope?: DshGoPanelScope, caps?: DshGoPanelCaps) => Record<string, unknown>
      data: (
        scope: DshGoPanelScope | undefined,
        emit: (snapshot: Record<string, unknown>) => void,
        caps?: DshGoPanelCaps,
      ) => (() => void) | void
      actions: Record<string, (scope: DshGoPanelScope | undefined, event?: DshGoPanelEvent) => unknown>
    },
  ) => (() => void) | void
  on?: (
    id: string,
    handler: (scope?: DshGoPanelScope, event?: DshGoPanelEvent) => unknown,
  ) => (() => void) | void
  refresh?: (id: string, scope?: unknown) => void
}

/** Collaborators injected from the WorkBuddy Pro host runtime. */
export interface DshGoPanelDeps {
  getPoolState: () => PoolStateDocument | undefined
  getLocale?: () => HostLocale
  getShowComposerButton?: () => boolean
  setShowComposerButton?: (enabled: boolean) => Promise<void>
  subscribe: (listener: () => void) => () => void
  setStrategy: (strategy: RoutingStrategy) => Promise<void>
  setPinnedAccount: (uid: string | null) => Promise<void>
  clearCooldowns: () => Promise<void>
  refreshAllCredits: () => Promise<PoolStateDocument | undefined>
  beginLoginWithAutoPoll: (region: WorkBuddyRegion) => Promise<{ url: string; state: string }>
}

function panelLocale(
  caps?: DshGoPanelCaps,
  scope?: DshGoPanelScope,
  event?: DshGoPanelEvent,
  fallback?: () => HostLocale,
): HostLocale {
  for (const candidate of [caps?.locale, event?.locale, scope?.locale]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return resolveHostLocale(candidate)
    }
  }
  return fallback?.() ?? 'en'
}

function clamp(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function shortLabel(label: string, max = 18): string {
  const clean = label.includes('@') ? (label.split('@')[0] ?? label) : label
  return clamp(clean, max)
}

function formatShortDate(ms: number): string {
  const d = new Date(ms)
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`
}

function formatWait(untilMs: number, now: number): string {
  const mins = Math.max(1, Math.ceil((untilMs - now) / 60_000))
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m === 0 ? `${h}h` : `${h}h ${String(m).padStart(2, '0')}m`
}

function strategyDisplay(strategy: RoutingStrategy): string {
  switch (strategy) {
    case 'expire-first': return 'Expire-First'
    case 'sequential': return 'Sequential'
    case 'most-credits': return 'Most Credits'
    case 'round-robin': return 'Round-Robin'
  }
}

function healthVisual(
  acc: PoolAccountSnapshot,
  now: number,
): { text: string; color: string; bg: string; tone: 'good' | 'warn' | 'bad' | 'info' | 'muted' } {
  const cd = acc.cooldowns.find((c) => c.untilMs > now)
  const h: AccountHealth = acc.health
  if (h === 'disabled') return { text: 'OFF', color: 'gray', bg: 'gray', tone: 'muted' }
  if (h === 'restricted') return { text: '11140', color: 'red', bg: 'red', tone: 'bad' }
  if (h === 'session_dead') return { text: 'EXPIRED', color: 'red', bg: 'red', tone: 'bad' }
  if (h === 'cooling') {
    const wait = cd !== undefined ? ` ${formatWait(cd.untilMs, now)}` : ''
    return { text: `COOL${wait}`, color: 'amber', bg: 'amber', tone: 'warn' }
  }
  if (h === 'empty') return { text: 'EMPTY', color: 'gray', bg: 'gray', tone: 'muted' }
  if (h === 'low') return { text: 'LOW', color: 'amber', bg: 'amber', tone: 'warn' }
  if (acc.isPinned) return { text: 'PINNED', color: 'teal', bg: 'teal', tone: 'good' }
  if (acc.isLastServed) return { text: 'ACTIVE', color: 'green', bg: 'green', tone: 'good' }
  return { text: 'READY', color: 'green', bg: 'green', tone: 'good' }
}

/** Sort accounts so active / funded / healthy cards always appear at the top. */
function orderedAccounts(accounts: readonly PoolAccountSnapshot[]): PoolAccountSnapshot[] {
  const rank = (acc: PoolAccountSnapshot): number => {
    if (acc.isPinned) return 0
    if (acc.health === 'ready') return 1
    if (acc.health === 'low') return 2
    if (acc.health === 'cooling') return 3
    if (acc.health === 'empty') return 4
    if (acc.health === 'restricted' || acc.health === 'session_dead') return 5
    return 6
  }
  return [...accounts].sort((a, b) => {
    const r = rank(a) - rank(b)
    if (r !== 0) return r
    const ca = a.credits?.unlimited === true ? Number.POSITIVE_INFINITY : (a.credits?.total ?? -1)
    const cb = b.credits?.unlimited === true ? Number.POSITIVE_INFINITY : (b.credits?.total ?? -1)
    if (ca !== cb) return cb - ca
    return a.uid.localeCompare(b.uid)
  })
}

function buildSnapshot(
  pool: PoolStateDocument | undefined,
  now: number = Date.now(),
  locale: HostLocale = 'en',
  showComposerButton?: boolean,
): Record<string, unknown> {
  const accounts = orderedAccounts(pool?.accounts ?? [])
  const enabled = accounts.filter((a) => a.enabled)
  const summary = pool?.summary

  const anyCooling = enabled.some(
    (a) => a.health === 'cooling' || a.health === 'restricted' || a.cooldowns.some((c) => c.untilMs > now),
  )

  let usableTotalCapacity = 0
  for (const acc of enabled) {
    if (acc.health === 'restricted' || acc.health === 'session_dead') continue
    if (acc.credits === undefined || acc.credits.unlimited === true) continue
    for (const pack of acc.credits.packs) {
      if (pack.size > 0 && (pack.remain > 0 || acc.credits.total > 0)) usableTotalCapacity += pack.size
    }
  }
  const usableCredits = summary?.usableCredits ?? 0
  const unlimitedCount = summary?.unlimitedAccounts ?? 0
  const creditRingVal = unlimitedCount > 0
    ? 100
    : usableTotalCapacity > 0
      ? Math.round(Math.min(100, Math.max(0, (usableCredits / usableTotalCapacity) * 100)))
      : (usableCredits > 0 ? 100 : 0)
  const creditRingText = unlimitedCount > 0
    ? (usableCredits > 0 ? `${usableCredits}+∞` : '∞')
    : `${usableCredits}`
  const creditRingTone = unlimitedCount > 0 || usableCredits >= 50
    ? 'good'
    : usableCredits > 0
      ? 'warn'
      : 'bad'

  const readyCount = summary?.readyAccounts ?? 0
  const readyRingVal = enabled.length > 0 ? Math.round((readyCount / enabled.length) * 100) : 0
  const readyRingText = `${readyCount}/${enabled.length}`
  const readyRingTone = readyCount > 0 ? 'good' : (enabled.length > 0 ? 'warn' : 'muted')

  const expiryLine = summary?.soonestExpiryMs !== undefined
    ? (locale === 'zh' ? `${formatShortDate(summary.soonestExpiryMs)} 到期` : `Ends ${formatShortDate(summary.soonestExpiryMs)}`)
    : (summary !== undefined && summary.lockedCredits > 0
      ? msg(locale, 'goLocked', { count: summary.lockedCredits })
      : msg(locale, 'goNoExpiringPack'))

  const strategy = pool?.strategy ?? 'expire-first'
  const lastServedLine = pool?.lastServed !== undefined
    ? `${shortLabel(pool.lastServed.label, 14)} · ${clamp(pool.lastServed.modelId, 16)}`
    : strategyDisplay(strategy)

  const cooldownBanner = summary?.soonestRecoveryMs !== undefined
    ? msg(locale, 'goNextRecovery', { wait: formatWait(summary.soonestRecoveryMs, now) })
    : ''

  const cardData = accounts.slice(0, MAX_ACCOUNT_CARDS).map((acc) => {
    const vis = healthVisual(acc, now)
    const credits = acc.credits
    let barVal = 0
    let barCap = msg(locale, 'goNotPolled')
    let barTone: 'good' | 'warn' | 'bad' | 'info' | 'muted' = 'muted'

    if (credits !== undefined) {
      if (credits.unlimited === true) {
        barVal = 100
        barCap = msg(locale, 'goUnlimited')
        barTone = 'good'
      } else {
        const totalSize = credits.packs.reduce((sum, p) => sum + Math.max(0, p.size), 0)
        barVal = totalSize > 0
          ? Math.round(Math.min(100, Math.max(0, (credits.total / totalSize) * 100)))
          : (credits.total > 0 ? 100 : 0)
        const expText = credits.soonestExpiryMs !== undefined
          ? ` · ${locale === 'zh' ? '至 ' : 'ends '}${formatShortDate(credits.soonestExpiryMs)}`
          : ''
        barCap = totalSize > 0
          ? `${credits.total}/${totalSize}${expText}`
          : `${credits.total} cr${expText}`
        barTone = credits.total <= 0 ? 'muted' : credits.total <= 10 ? 'warn' : 'good'
      }
    }

    const activeCd = acc.cooldowns.find((c) => c.untilMs > now)
    const detailLine = activeCd !== undefined
      ? `${activeCd.kind} (${activeCd.scope}) · ${formatWait(activeCd.untilMs, now)}`
      : acc.lastModelId !== undefined
        ? `${locale === 'zh' ? '最近' : 'Last'}: ${acc.lastModelId} (${acc.requestsOk} ok)`
        : `${acc.region.toUpperCase()} · ${acc.uid.slice(0, 8)}`

    return {
      name: shortLabel(acc.label, 20),
      headerFallback: `${shortLabel(acc.label, 18)} · ${vis.text}`,
      statusText: vis.text,
      statusColor: vis.color,
      statusBg: vis.bg,
      barVal,
      barCap,
      barTone,
      detailLine,
    }
  })

  const utilityRows: Array<Record<string, unknown>> = [
    {
      icon: 'refresh',
      title: msg(locale, 'goRefreshTitle'),
      subtitle: msg(locale, 'goRefreshSub'),
      action: 'refreshCredits',
    },
  ]
  if (anyCooling) {
    utilityRows.push({
      icon: 'clear',
      title: msg(locale, 'goClearTitle'),
      subtitle: msg(locale, 'goClearSub'),
      action: 'clearCooldowns',
    })
  }
  utilityRows.push(
    {
      icon: 'globe',
      title: msg(locale, 'goLoginGlobalTitle'),
      subtitle: msg(locale, 'goLoginGlobalSub'),
      action: 'loginGlobal',
    },
    {
      icon: 'add',
      title: msg(locale, 'goLoginCnTitle'),
      subtitle: msg(locale, 'goLoginCnSub'),
      action: 'loginCn',
    },
  )

  return {
    poolTitleFallback: `${msg(locale, 'goPoolTitle')} · ${readyCount}/${accounts.length}`,
    poolBadge: `${readyCount} READY`,
    poolBadgeColor: readyCount > 0 ? 'green' : 'amber',
    poolBadgeBg: readyCount > 0 ? 'green' : 'amber',
    creditRingVal,
    creditRingText,
    creditRingTone,
    expiryLine,
    readyRingVal,
    readyRingText,
    readyRingTone,
    lastServedLine,
    cooldownBanner,
    strategy,
    activePin: pool?.pinnedUid ?? '__auto__',
    showComposerButton: showComposerButton ?? pool?.showComposerButton ?? true,
    acc: cardData,
    utilityRows,
  }
}

function buildView(
  pool: PoolStateDocument | undefined,
  now: number = Date.now(),
  locale: HostLocale = 'en',
): Record<string, unknown> {
  const accounts = orderedAccounts(pool?.accounts ?? [])

  if (accounts.length === 0) {
    return {
      v: 2,
      accent: 'app',
      type: 'stack',
      title: 'WorkBuddy Pro',
      style: { gap: 'M' },
      children: [
        {
          type: 'emptyState',
          icon: 'bolt',
          title: msg(locale, 'goEmptyTitle'),
          message: msg(locale, 'goEmptyMessage'),
        },
        {
          type: 'actions',
          items: [
            { label: msg(locale, 'goAddGlobal'), action: 'loginGlobal', icon: 'globe' },
            { label: msg(locale, 'goAddChina'), action: 'loginCn', icon: 'add' },
          ],
        },
        {
          type: 'toggle',
          label: msg(locale, 'goShowComposerButton'),
          bind: 'data.showComposerButton',
          onChange: 'setShowComposerButton',
        },
      ],
    }
  }

  const enabled = accounts.filter((a) => a.enabled)
  const anyCooling = enabled.some(
    (a) => a.health === 'cooling' || a.health === 'restricted' || a.cooldowns.some((c) => c.untilMs > now),
  )

  const poolCardChildren: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: { $: 'data.poolTitleFallback' },
      style: { size: 'body', weight: 'bold', maxLines: 1 },
      spans: [
        { text: msg(locale, 'goPoolTitle'), weight: 'bold' },
        { text: '  ' },
        {
          text: { $: 'data.poolBadge' },
          weight: 'semibold',
          mono: true,
          color: { $: 'data.poolBadgeColor' },
          background: { $: 'data.poolBadgeBg' },
        },
      ],
    },
    {
      type: 'row',
      style: { columns: [1, 1], gap: 'S' },
      children: [
        {
          type: 'stack',
          style: { align: 'center', gap: 'S' },
          children: [
            {
              type: 'progress',
              shape: 'ring',
              value: { $: 'data.creditRingVal' },
              max: 100,
              caption: { $: 'data.creditRingText' },
              label: msg(locale, 'goUsableCredits'),
              tone: { $: 'data.creditRingTone' },
            },
            {
              type: 'text',
              text: { $: 'data.expiryLine' },
              style: { size: 'caption', align: 'center', maxLines: 2 },
            },
          ],
        },
        {
          type: 'stack',
          style: { align: 'center', gap: 'S' },
          children: [
            {
              type: 'progress',
              shape: 'ring',
              value: { $: 'data.readyRingVal' },
              max: 100,
              caption: { $: 'data.readyRingText' },
              label: msg(locale, 'goReadyPool'),
              tone: { $: 'data.readyRingTone' },
            },
            {
              type: 'text',
              text: { $: 'data.lastServedLine' },
              style: { size: 'caption', align: 'center', maxLines: 2 },
            },
          ],
        },
      ],
    },
  ]

  if (anyCooling && pool?.summary.soonestRecoveryMs !== undefined) {
    poolCardChildren.push({
      type: 'text',
      text: { $: 'data.cooldownBanner' },
      style: { size: 'caption', align: 'center', maxLines: 2 },
      spans: [
        { text: msg(locale, 'goCooldownPrefix'), weight: 'bold', color: 'amber' },
        { text: { $: 'data.cooldownBanner' } },
      ],
    })
  }

  const children: Array<Record<string, unknown>> = [
    {
      type: 'stack',
      style: { card: 'tinted', background: anyCooling ? 'amber' : 'teal', padding: 'M', gap: 'M' },
      children: poolCardChildren,
    },
    {
      type: 'segmented',
      label: msg(locale, 'goRoutingStrategy'),
      bind: 'data.strategy',
      options: locale === 'zh'
        ? [
            { label: '过期优先', value: 'expire-first' },
            { label: '顺序', value: 'sequential' },
            { label: '余额优先', value: 'most-credits' },
            { label: '轮询', value: 'round-robin' },
          ]
        : [
            { label: 'Expire', value: 'expire-first' },
            { label: 'Seq', value: 'sequential' },
            { label: 'Most', value: 'most-credits' },
            { label: 'RR', value: 'round-robin' },
          ],
      onChange: 'setStrategy',
    },
  ]

  if (enabled.length >= 2) {
    const pinOptions = [
      { label: msg(locale, 'goAutoPool'), value: '__auto__' },
      ...enabled.slice(0, 20).map((acc) => ({
        label: acc.credits !== undefined
          ? `${shortLabel(acc.label, 14)} (${acc.credits.unlimited === true ? '∞' : acc.credits.total})`
          : shortLabel(acc.label, 18),
        value: acc.uid,
      })),
    ]
    children.push({
      type: pinOptions.length <= 4 ? 'segmented' : 'select',
      label: msg(locale, 'goActiveAccount'),
      bind: 'data.activePin',
      options: pinOptions,
      onChange: 'setPinnedAccount',
    })
  }

  for (let idx = 0; idx < Math.min(accounts.length, MAX_ACCOUNT_CARDS); idx += 1) {
    const acc = accounts[idx] as PoolAccountSnapshot
    const p = `data.acc[${idx}]`
    const isCooling = acc.health === 'cooling' || acc.health === 'restricted'
    const cardStyle = isCooling
      ? { card: 'tinted', background: 'amber', padding: 'M', gap: 'S' }
      : acc.isPinned || acc.isLastServed
        ? { card: 'outlined', padding: 'M', gap: 'S' }
        : { card: 'surface', padding: 'M', gap: 'S' }

    const cardChildren: Array<Record<string, unknown>> = [
      {
        type: 'text',
        text: { $: `${p}.headerFallback` },
        style: { size: 'body', weight: 'bold', maxLines: 1 },
        spans: [
          { text: { $: `${p}.name` }, weight: 'bold' },
          { text: '  ' },
          {
            text: { $: `${p}.statusText` },
            weight: 'semibold',
            color: { $: `${p}.statusColor` },
            background: { $: `${p}.statusBg` },
          },
        ],
      },
      {
        type: 'progress',
        shape: 'bar',
        value: { $: `${p}.barVal` },
        max: 100,
        label: msg(locale, 'goCreditsLabel'),
        caption: { $: `${p}.barCap` },
        tone: { $: `${p}.barTone` },
      },
      {
        type: 'text',
        text: { $: `${p}.detailLine` },
        tone: 'muted',
        style: { size: 'caption', maxLines: 1 },
      },
    ]

    children.push({
      type: 'stack',
      style: cardStyle,
      children: cardChildren,
    })
  }

  children.push(
    {
      type: 'toggle',
      label: msg(locale, 'goShowComposerButton'),
      bind: 'data.showComposerButton',
      onChange: 'setShowComposerButton',
    },
    {
      type: 'list',
      items: { $: 'data.utilityRows' },
    },
  )

  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    title: 'WorkBuddy Pro',
    style: { gap: 'M' },
    children,
  }
}

function viewFingerprint(pool: PoolStateDocument | undefined, now: number): string {
  const accounts = orderedAccounts(pool?.accounts ?? [])
  return JSON.stringify({
    count: accounts.length,
    pinnedUid: pool?.pinnedUid ?? '',
    anyCooling: accounts.some((a) => a.enabled && (a.health === 'cooling' || a.health === 'restricted' || a.cooldowns.some((c) => c.untilMs > now))),
    cards: accounts.slice(0, MAX_ACCOUNT_CARDS).map((a) => `${a.uid}:${a.health}:${a.isPinned}:${a.isLastServed}`),
  })
}

/** Exported for unit tests and DSH-Go static view checks. */
export { buildSnapshot as buildDshGoSnapshot, buildView as buildDshGoView }

/** Register the native DSH-Go console panel when the host exposes `dshGo`. */
export function registerDshGoPanel(ctx: Context, deps: DshGoPanelDeps): void {
  ctx.inject(['dshGo'], (goCtx) => {
    const dshGo = (goCtx as unknown as { dshGo?: DshGoHostService }).dshGo
    if (typeof dshGo?.panel !== 'function') return

    const wantComposerButton = (): boolean =>
      deps.getShowComposerButton?.() ?? deps.getPoolState()?.showComposerButton ?? true

    // Dynamically register or dispose the composer capsule handler so toggling
    // `showComposerButton` immediately shows or hides the `WB Pro` button in
    // DSH-Go without needing a plugin restart.
    let disposeComposerButton: (() => void) | undefined
    const syncComposerButton = (): void => {
      if (typeof dshGo.on !== 'function') return
      const show = wantComposerButton()
      if (show && disposeComposerButton === undefined) {
        const disposer = dshGo.on(DSHGO_COMPOSER_ACTION_ID, () => ({ open: `panel:${DSHGO_PANEL_ID}` }))
        disposeComposerButton = typeof disposer === 'function' ? disposer : () => {}
      } else if (!show && disposeComposerButton !== undefined) {
        const release = disposeComposerButton
        disposeComposerButton = undefined
        release()
      }
    }

    syncComposerButton()
    const unsubComposer = deps.subscribe(syncComposerButton)
    const registerEffect = (goCtx as unknown as { effect?: (fn: () => () => void) => void }).effect
    // Note: `dshGo.on(...)` registers its own disposal on `goCtx` in the bridge,
    // so teardown only needs to unsubscribe the pool listener.
    registerEffect?.(() => () => {
      unsubComposer()
    })

    dshGo.panel(DSHGO_PANEL_ID, {
      view: (scope, caps) => buildView(deps.getPoolState(), Date.now(), panelLocale(caps, scope, undefined, deps.getLocale)),
      data: (scope, emit, caps) => {
        let alive = true
        const locale = panelLocale(caps, scope, undefined, deps.getLocale)
        let lastFp = viewFingerprint(deps.getPoolState(), Date.now())

        const push = (): void => {
          if (!alive) return
          const now = Date.now()
          const pool = deps.getPoolState()
          emit(buildSnapshot(pool, now, locale, wantComposerButton()))
          const nextFp = viewFingerprint(pool, now)
          if (nextFp !== lastFp) {
            lastFp = nextFp
            try {
              dshGo.refresh?.(DSHGO_PANEL_ID, scope)
            } catch {
              // Ignore refresh race if panel closed.
            }
          }
        }

        emit(buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton()))
        const unsub = deps.subscribe(push)
        const timer = setInterval(push, 15_000)
        timer.unref?.()

        return () => {
          alive = false
          clearInterval(timer)
          unsub()
        }
      },
      actions: {
        setStrategy: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          const val = event?.value?.['value']
          if (!isRoutingStrategy(val)) {
            return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton()) }
          }
          await deps.setStrategy(val)
          return {
            refresh: true,
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton()),
            toast: clamp(msg(locale, 'goToastStrategy', { strategy: strategyDisplay(val) }), 40),
          }
        },
        setPinnedAccount: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          const val = event?.value?.['value']
          if (typeof val !== 'string' || val === '') {
            return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton()) }
          }
          const nextPin = val === '__auto__' ? null : val
          await deps.setPinnedAccount(nextPin)
          return {
            refresh: true,
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton()),
            toast: msg(locale, nextPin === null ? 'goToastAuto' : 'goToastPinned'),
          }
        },
        setShowComposerButton: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          const val = event?.value?.['value']
          if (typeof val !== 'boolean' || deps.setShowComposerButton === undefined) {
            return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton()) }
          }
          await deps.setShowComposerButton(val)
          syncComposerButton()
          return {
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton()),
            toast: msg(locale, val ? 'goToastComposerOn' : 'goToastComposerOff'),
          }
        },
        clearCooldowns: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          await deps.clearCooldowns()
          return {
            refresh: true,
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton()),
            toast: msg(locale, 'goToastUnparked'),
          }
        },
        refreshCredits: (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          return {
            pending: { label: msg(locale, 'goPendingRefresh'), timeoutMs: 30_000 },
            result: async () => {
              const fresh = await deps.refreshAllCredits()
              return {
                patch: buildSnapshot(fresh ?? deps.getPoolState(), Date.now(), locale, wantComposerButton()),
                toast: msg(locale, 'goToastRefreshed'),
              }
            },
          }
        },
        loginGlobal: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          try {
            const req = await deps.beginLoginWithAutoPoll('global')
            return { link: req.url, toast: msg(locale, 'goToastLoginOpen') }
          } catch {
            return { toast: msg(locale, 'goToastLoginErr') }
          }
        },
        loginCn: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          try {
            const req = await deps.beginLoginWithAutoPoll('cn')
            return { link: req.url, toast: msg(locale, 'goToastLoginOpen') }
          } catch {
            return { toast: msg(locale, 'goToastLoginErr') }
          }
        },
      },
    })
  })
}
