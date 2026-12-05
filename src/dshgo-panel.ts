/**
 * Native DSH-Go mobile console (View v2) for DSH WorkBuddy Pro.
 *
 * Distinct Credit-Routing Hub design:
 * - Tinted KPI hero card with status & strategy pills and 3-column metrics
 *   (Usable Credits, Ready Pool, Next Expiry)
 * - Organized 3-tab mobile layout (Routing / Accounts / Customize) or Compact view
 * - Live horizontal bar chart comparing account credit balances
 * - One-tap Routing Strategy & Active Account switchers
 * - Built-in display customization (layout, accent color, credit chart, composer capsule)
 *   and one-tap jump to DSH Web
 *
 * Registered strictly through `ctx.inject(['dshGo'], ...)` (never in top-level
 * `inject`) so headless, CLI, and web-only profiles load cleanly without `dshGo`.
 *
 * @module dsh-workbuddy-pro/dshgo-panel
 */

import type { Context } from '@deepseek-ai/cordis'
import { DSHGO_COMPOSER_ACTION_ID, DSHGO_PANEL_ID } from './brand.ts'
import { isRoutingStrategy, type RoutingStrategy } from './pool-scheduler.ts'
import {
  isWbPanelAccent,
  isWbPanelLayout,
  type AccountHealth,
  type PoolAccountSnapshot,
  type PoolStateDocument,
  type WbPanelAccent,
  type WbPanelLayout,
} from './pool-state.ts'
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

export interface WbPanelPrefs {
  panelLayout: WbPanelLayout
  panelAccent: WbPanelAccent
  showCreditChart: boolean
}

const DEFAULT_PANEL_PREFS: WbPanelPrefs = {
  panelLayout: 'tabs',
  panelAccent: 'indigo',
  showCreditChart: true,
}

/** Collaborators injected from the WorkBuddy Pro host runtime. */
export interface DshGoPanelDeps {
  getPoolState: () => PoolStateDocument | undefined
  getLocale?: () => HostLocale
  getShowComposerButton?: () => boolean
  setShowComposerButton?: (enabled: boolean) => Promise<void>
  getPanelPrefs?: () => Partial<WbPanelPrefs>
  setPanelPrefs?: (patch: Partial<WbPanelPrefs>) => Promise<void>
  subscribe: (listener: () => void) => () => void
  setStrategy: (strategy: RoutingStrategy) => Promise<void>
  setPinnedAccount: (uid: string | null) => Promise<void>
  clearCooldowns: () => Promise<void>
  refreshAllCredits: () => Promise<PoolStateDocument | undefined>
  beginLoginWithAutoPoll: (region: WorkBuddyRegion) => Promise<{ url: string; state: string }>
}

function resolvePrefs(pool?: PoolStateDocument, explicit?: Partial<WbPanelPrefs>): WbPanelPrefs {
  return {
    panelLayout: explicit?.panelLayout ?? pool?.panelLayout ?? DEFAULT_PANEL_PREFS.panelLayout,
    panelAccent: explicit?.panelAccent ?? pool?.panelAccent ?? DEFAULT_PANEL_PREFS.panelAccent,
    showCreditChart: explicit?.showCreditChart ?? pool?.showCreditChart ?? DEFAULT_PANEL_PREFS.showCreditChart,
  }
}

function accentOptions(locale: HostLocale): Array<{ value: WbPanelAccent; label: string }> {
  if (locale === 'zh') {
    return [
      { value: 'indigo', label: '靛青蓝（默认）' },
      { value: 'app', label: '跟随 App 主题色' },
      { value: 'violet', label: '暮光紫' },
      { value: 'blue', label: '雾海蓝' },
      { value: 'teal', label: '松石青' },
      { value: 'amber', label: '琥珀金' },
      { value: 'pink', label: '玫红粉' },
    ]
  }
  return [
    { value: 'indigo', label: 'Indigo (Default)' },
    { value: 'app', label: 'Match App Theme' },
    { value: 'violet', label: 'Violet' },
    { value: 'blue', label: 'Blue' },
    { value: 'teal', label: 'Teal' },
    { value: 'amber', label: 'Amber' },
    { value: 'pink', label: 'Pink' },
  ]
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

function strategyShortBadge(strategy: RoutingStrategy): string {
  switch (strategy) {
    case 'expire-first': return 'EXPIRE'
    case 'sequential': return 'SEQ'
    case 'most-credits': return 'MOST'
    case 'round-robin': return 'RR'
  }
}

function healthVisual(
  acc: PoolAccountSnapshot,
  now: number,
): { text: string; color: string; bg: string; tone: 'good' | 'warn' | 'bad' | 'info' | 'muted'; icon: string } {
  const cd = acc.cooldowns.find((c) => c.untilMs > now)
  const h: AccountHealth = acc.health
  if (h === 'disabled') return { text: 'OFF', color: 'gray', bg: 'gray', tone: 'muted', icon: 'pause' }
  if (h === 'restricted') return { text: '11140', color: 'red', bg: 'red', tone: 'bad', icon: 'error' }
  if (h === 'session_dead') return { text: 'EXPIRED', color: 'red', bg: 'red', tone: 'bad', icon: 'error' }
  if (h === 'cooling') {
    const wait = cd !== undefined ? ` ${formatWait(cd.untilMs, now)}` : ''
    return { text: `COOL${wait}`, color: 'amber', bg: 'amber', tone: 'warn', icon: 'clock' }
  }
  if (h === 'empty') return { text: 'EMPTY', color: 'gray', bg: 'gray', tone: 'muted', icon: 'warning' }
  if (h === 'low') return { text: 'LOW', color: 'amber', bg: 'amber', tone: 'warn', icon: 'warning' }
  if (acc.isPinned) return { text: 'PINNED', color: 'teal', bg: 'teal', tone: 'good', icon: 'pin' }
  if (acc.isLastServed) return { text: 'ACTIVE', color: 'green', bg: 'green', tone: 'good', icon: 'bolt' }
  return { text: 'READY', color: 'green', bg: 'green', tone: 'good', icon: 'check' }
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

function hasChartableCredits(accounts: readonly PoolAccountSnapshot[]): boolean {
  const finite = accounts.filter(
    (a) => a.enabled && a.credits !== undefined && a.credits.unlimited !== true && Number.isFinite(a.credits.total),
  )
  return finite.length >= 2 && finite.some((a) => (a.credits?.total ?? 0) > 0)
}

function buildSnapshot(
  pool: PoolStateDocument | undefined,
  now: number = Date.now(),
  locale: HostLocale = 'en',
  showComposerButton?: boolean,
  explicitPrefs?: Partial<WbPanelPrefs>,
): Record<string, unknown> {
  const prefs = resolvePrefs(pool, explicitPrefs)
  const accounts = orderedAccounts(pool?.accounts ?? [])
  const enabled = accounts.filter((a) => a.enabled)
  const summary = pool?.summary

  const anyCooling = enabled.some(
    (a) => a.health === 'cooling' || a.health === 'restricted' || a.cooldowns.some((c) => c.untilMs > now),
  )

  const usableCredits = summary?.usableCredits ?? 0
  const unlimitedCount = summary?.unlimitedAccounts ?? 0
  const creditsMetricValue = unlimitedCount > 0
    ? (usableCredits > 0 ? `${usableCredits}+∞` : '∞')
    : `${usableCredits}`
  const creditsMetricTone = unlimitedCount > 0 || usableCredits >= 50
    ? 'good'
    : usableCredits > 0
      ? 'warn'
      : 'bad'

  const readyCount = summary?.readyAccounts ?? 0
  const enabledCount = Math.max(enabled.length, summary?.enabledAccounts ?? 0)
  const readyMetricValue = `${readyCount}/${accounts.length}`
  const readyMetricTone = readyCount > 0 ? 'good' : enabledCount > 0 ? 'warn' : 'bad'

  const expiryMetricValue = summary?.soonestExpiryMs !== undefined
    ? formatShortDate(summary.soonestExpiryMs)
    : summary !== undefined && summary.lockedCredits > 0
      ? `${summary.lockedCredits}`
      : '—'
  const expiryMetricTone = summary !== undefined && summary.lockedCredits > 0 && summary.soonestExpiryMs === undefined
    ? 'warn'
    : 'info'

  const lastServedLine = pool?.lastServed !== undefined
    ? `${shortLabel(pool.lastServed.label, 14)} · ${pool.lastServed.modelId}`
    : summary !== undefined && summary.lockedCredits > 0
      ? msg(locale, 'goLocked', { count: summary.lockedCredits })
      : msg(locale, 'goNoExpiringPack')

  const cooldownBanner = summary?.soonestRecoveryMs !== undefined && summary.soonestRecoveryMs > now
    ? msg(locale, 'goNextRecovery', { wait: formatWait(summary.soonestRecoveryMs, now) })
    : ''

  const strategy: RoutingStrategy = pool?.strategy ?? 'expire-first'
  const strategyBadge = strategyShortBadge(strategy)

  const chartSources = accounts
    .filter((a) => a.enabled && a.credits !== undefined && a.credits.unlimited !== true && Number.isFinite(a.credits.total))
    .slice(0, 6)
  const chartLabels = chartSources.map((a) => shortLabel(a.label, 12))
  const chartValues = chartSources.map((a) => Math.max(0, Math.round(a.credits?.total ?? 0)))

  const cardData = accounts.slice(0, MAX_ACCOUNT_CARDS).map((acc) => {
    const vis = healthVisual(acc, now)
    let barVal: number | null = null
    let barCap = msg(locale, 'goNotPolled')
    let barTone: 'good' | 'warn' | 'bad' | 'info' = vis.tone === 'muted' ? 'info' : vis.tone
    let compactTrailing = vis.text

    if (acc.credits !== undefined) {
      if (acc.credits.unlimited === true) {
        barVal = 100
        barCap = msg(locale, 'goUnlimited')
        barTone = 'good'
        compactTrailing = '∞'
      } else {
        let cap = 0
        for (const p of acc.credits.packs) {
          if (p.size > 0) cap += p.size
        }
        const total = acc.credits.total
        barVal = cap > 0
          ? Math.round(Math.min(100, Math.max(0, (total / cap) * 100)))
          : (total > 0 ? 100 : 0)
        const exp = acc.credits.soonestExpiryMs !== undefined
          ? ` · exp ${formatShortDate(acc.credits.soonestExpiryMs)}`
          : ''
        barCap = cap > 0 ? `${total} / ${cap}${exp}` : `${total}${exp}`
        barTone = vis.tone === 'bad' || total <= 0 ? 'bad' : total <= 10 ? 'warn' : 'good'
        compactTrailing = `${total}`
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
      compactTrailing,
    }
  })

  const compactAccountRows = accounts.slice(0, MAX_ACCOUNT_CARDS).map((acc, idx) => {
    const vis = healthVisual(acc, now)
    const c = cardData[idx]
    return {
      icon: vis.icon,
      tone: vis.tone,
      title: c?.name ?? shortLabel(acc.label, 20),
      subtitle: `${vis.text} · ${c?.detailLine ?? ''}`,
      trailing: c?.compactTrailing ?? vis.text,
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
    {
      icon: 'web',
      title: msg(locale, 'goOpenWebTitle'),
      subtitle: msg(locale, 'goOpenWebSub'),
      action: 'openWeb',
    },
  )

  return {
    poolTitleFallback: `${msg(locale, 'goPoolTitle')} · ${readyCount}/${accounts.length}`,
    poolBadge: `${readyCount} READY`,
    poolBadgeColor: readyCount > 0 ? 'green' : 'amber',
    poolBadgeBg: readyCount > 0 ? 'green' : 'amber',
    strategyBadge,
    creditsMetricValue,
    creditsMetricTone,
    readyMetricValue,
    readyMetricTone,
    expiryMetricValue,
    expiryMetricTone,
    lastServedLine,
    cooldownBanner,
    strategy,
    activePin: pool?.pinnedUid ?? '__auto__',
    showComposerButton: showComposerButton ?? pool?.showComposerButton ?? true,
    panelLayout: prefs.panelLayout,
    panelAccent: prefs.panelAccent,
    showCreditChart: prefs.showCreditChart,
    chartLabels,
    chartValues,
    acc: cardData,
    compactAccountRows,
    utilityRows,
  }
}

function buildView(
  pool: PoolStateDocument | undefined,
  now: number = Date.now(),
  locale: HostLocale = 'en',
  explicitPrefs?: Partial<WbPanelPrefs>,
): Record<string, unknown> {
  const prefs = resolvePrefs(pool, explicitPrefs)
  const accounts = orderedAccounts(pool?.accounts ?? [])

  if (accounts.length === 0) {
    return {
      v: 2,
      accent: prefs.panelAccent,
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

  const heroChildren: Array<Record<string, unknown>> = [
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
        { text: ' ' },
        {
          text: { $: 'data.strategyBadge' },
          weight: 'semibold',
          mono: true,
          color: 'accent',
          background: 'accent',
        },
      ],
    },
    {
      type: 'row',
      style: { columns: [1, 1, 1], gap: 'S' },
      children: [
        {
          type: 'metric',
          label: msg(locale, 'goUsableCredits'),
          value: { $: 'data.creditsMetricValue' },
          tone: { $: 'data.creditsMetricTone' },
        },
        {
          type: 'metric',
          label: msg(locale, 'goReadyPool'),
          value: { $: 'data.readyMetricValue' },
          tone: { $: 'data.readyMetricTone' },
        },
        {
          type: 'metric',
          label: msg(locale, 'goMetricExpiry'),
          value: { $: 'data.expiryMetricValue' },
          tone: { $: 'data.expiryMetricTone' },
        },
      ],
    },
    {
      type: 'text',
      text: { $: 'data.lastServedLine' },
      tone: 'muted',
      style: { size: 'caption', maxLines: 1 },
    },
  ]

  if (anyCooling && pool?.summary.soonestRecoveryMs !== undefined) {
    heroChildren.push({
      type: 'text',
      text: { $: 'data.cooldownBanner' },
      style: { size: 'caption', maxLines: 2 },
      spans: [
        { text: msg(locale, 'goCooldownPrefix'), weight: 'bold', color: 'amber' },
        { text: { $: 'data.cooldownBanner' } },
      ],
    })
  }

  const heroCard: Record<string, unknown> = {
    type: 'stack',
    style: { card: 'tinted', background: anyCooling ? 'amber' : 'accent', padding: 'M', gap: 'S' },
    children: heroChildren,
  }

  const routingControlChildren: Array<Record<string, unknown>> = [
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
    routingControlChildren.push({
      type: pinOptions.length <= 4 ? 'segmented' : 'select',
      label: msg(locale, 'goActiveAccount'),
      bind: 'data.activePin',
      options: pinOptions,
      onChange: 'setPinnedAccount',
    })
  }

  const routingCard: Record<string, unknown> = {
    type: 'stack',
    style: { card: 'surface', padding: 'M', gap: 'S' },
    children: routingControlChildren,
  }

  const quickActions = {
    type: 'actions',
    items: anyCooling
      ? [
          { label: msg(locale, 'goActionRefresh'), action: 'refreshCredits', icon: 'refresh' },
          { label: msg(locale, 'goActionUnpark'), action: 'clearCooldowns', icon: 'clear' },
        ]
      : [
          { label: msg(locale, 'goActionRefresh'), action: 'refreshCredits', icon: 'refresh' },
          { label: msg(locale, 'goAddGlobal'), action: 'loginGlobal', icon: 'globe' },
        ],
  }

  const customizationInputs: Array<Record<string, unknown>> = [
    {
      type: 'segmented',
      label: msg(locale, 'goLayoutLabel'),
      bind: 'data.panelLayout',
      options: [
        { value: 'tabs', label: msg(locale, 'goLayoutTabs') },
        { value: 'compact', label: msg(locale, 'goLayoutCompact') },
      ],
      onChange: 'setPanelLayout',
    },
    {
      type: 'select',
      label: msg(locale, 'goAccentLabel'),
      bind: 'data.panelAccent',
      options: accentOptions(locale),
      onChange: 'setPanelAccent',
    },
    {
      type: 'toggle',
      label: msg(locale, 'goShowCreditChart'),
      bind: 'data.showCreditChart',
      onChange: 'setShowCreditChart',
    },
    {
      type: 'toggle',
      label: msg(locale, 'goShowComposerButton'),
      bind: 'data.showComposerButton',
      onChange: 'setShowComposerButton',
    },
  ]

  if (prefs.panelLayout === 'compact') {
    return {
      v: 2,
      accent: prefs.panelAccent,
      type: 'stack',
      title: 'WorkBuddy Pro',
      style: { gap: 'M' },
      children: [
        heroCard,
        routingCard,
        {
          type: 'list',
          items: { $: 'data.compactAccountRows' },
        },
        quickActions,
        {
          type: 'collapsible',
          label: msg(locale, 'goDisplayTitle'),
          expanded: false,
          children: [
            ...customizationInputs,
            {
              type: 'list',
              items: { $: 'data.utilityRows' },
            },
          ],
        },
      ],
    }
  }

  const routingTabChildren: Array<Record<string, unknown>> = [routingCard]
  if (prefs.showCreditChart && hasChartableCredits(accounts)) {
    routingTabChildren.push({
      type: 'stack',
      style: { card: 'surface', padding: 'M', gap: 'S' },
      children: [
        {
          type: 'chart',
          kind: 'hbar',
          categories: { $: 'data.chartLabels' },
          series: [{ name: msg(locale, 'goCreditsLabel'), values: { $: 'data.chartValues' } }],
          caption: msg(locale, 'goChartCaption'),
        },
      ],
    })
  } else {
    routingTabChildren.push({
      type: 'list',
      items: { $: 'data.compactAccountRows' },
    })
  }
  routingTabChildren.push(quickActions)

  const accountCards: Array<Record<string, unknown>> = []
  for (let idx = 0; idx < Math.min(accounts.length, MAX_ACCOUNT_CARDS); idx += 1) {
    const acc = accounts[idx] as PoolAccountSnapshot
    const p = `data.acc[${idx}]`
    const isCooling = acc.health === 'cooling' || acc.health === 'restricted'
    const cardStyle = isCooling
      ? { card: 'tinted', background: 'amber', padding: 'M', gap: 'S' }
      : acc.isPinned || acc.isLastServed
        ? { card: 'outlined', padding: 'M', gap: 'S' }
        : { card: 'surface', padding: 'M', gap: 'S' }

    accountCards.push({
      type: 'stack',
      style: cardStyle,
      children: [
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
      ],
    })
  }
  accountCards.push({
    type: 'actions',
    items: [
      { label: msg(locale, 'goAddGlobal'), action: 'loginGlobal', icon: 'globe' },
      { label: msg(locale, 'goAddChina'), action: 'loginCn', icon: 'add' },
    ],
  })

  const customizeTabChildren: Array<Record<string, unknown>> = [
    {
      type: 'stack',
      style: { card: 'surface', padding: 'M', gap: 'S' },
      children: [
        {
          type: 'text',
          text: msg(locale, 'goDisplayTitle'),
          style: { size: 'body', weight: 'semibold' },
        },
        ...customizationInputs,
      ],
    },
    {
      type: 'list',
      items: { $: 'data.utilityRows' },
    },
  ]

  return {
    v: 2,
    accent: prefs.panelAccent,
    type: 'stack',
    title: 'WorkBuddy Pro',
    style: { gap: 'M' },
    children: [
      heroCard,
      {
        type: 'tabs',
        items: [
          { label: msg(locale, 'goTabRouting'), children: routingTabChildren },
          { label: msg(locale, 'goTabAccounts'), children: accountCards },
          { label: msg(locale, 'goTabCustomize'), children: customizeTabChildren },
        ],
      },
    ],
  }
}

function viewFingerprint(pool: PoolStateDocument | undefined, now: number, prefs: WbPanelPrefs): string {
  const accounts = orderedAccounts(pool?.accounts ?? [])
  return JSON.stringify({
    count: accounts.length,
    pinnedUid: pool?.pinnedUid ?? '',
    anyCooling: accounts.some((a) => a.enabled && (a.health === 'cooling' || a.health === 'restricted' || a.cooldowns.some((c) => c.untilMs > now))),
    chartable: hasChartableCredits(accounts),
    layout: prefs.panelLayout,
    accent: prefs.panelAccent,
    chart: prefs.showCreditChart,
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

    const currentPrefs = (): WbPanelPrefs =>
      resolvePrefs(deps.getPoolState(), deps.getPanelPrefs?.())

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
    registerEffect?.(() => () => {
      unsubComposer()
    })

    dshGo.panel(DSHGO_PANEL_ID, {
      view: (scope, caps) => buildView(
        deps.getPoolState(),
        Date.now(),
        panelLocale(caps, scope, undefined, deps.getLocale),
        currentPrefs(),
      ),
      data: (scope, emit, caps) => {
        let alive = true
        const locale = panelLocale(caps, scope, undefined, deps.getLocale)
        let lastFp = viewFingerprint(deps.getPoolState(), Date.now(), currentPrefs())

        const push = (): void => {
          if (!alive) return
          const now = Date.now()
          const pool = deps.getPoolState()
          const prefs = currentPrefs()
          emit(buildSnapshot(pool, now, locale, wantComposerButton(), prefs))
          const nextFp = viewFingerprint(pool, now, prefs)
          if (nextFp !== lastFp) {
            lastFp = nextFp
            try {
              dshGo.refresh?.(DSHGO_PANEL_ID, scope)
            } catch {
              // Ignore refresh race if panel closed.
            }
          }
        }

        emit(buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()))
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
            return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) }
          }
          await deps.setStrategy(val)
          return {
            refresh: true,
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
            toast: clamp(msg(locale, 'goToastStrategy', { strategy: strategyDisplay(val) }), 40),
          }
        },
        setPinnedAccount: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          const val = event?.value?.['value']
          if (typeof val !== 'string' || val === '') {
            return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) }
          }
          const nextPin = val === '__auto__' ? null : val
          await deps.setPinnedAccount(nextPin)
          return {
            refresh: true,
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
            toast: msg(locale, nextPin === null ? 'goToastAuto' : 'goToastPinned'),
          }
        },
        setShowComposerButton: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          const val = event?.value?.['value']
          if (typeof val !== 'boolean' || deps.setShowComposerButton === undefined) {
            return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) }
          }
          await deps.setShowComposerButton(val)
          syncComposerButton()
          return {
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
            toast: msg(locale, val ? 'goToastComposerOn' : 'goToastComposerOff'),
          }
        },
        setPanelLayout: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          const val = event?.value?.['value']
          if (!isWbPanelLayout(val) || deps.setPanelPrefs === undefined) {
            return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) }
          }
          await deps.setPanelPrefs({ panelLayout: val })
          return {
            refresh: true,
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
          }
        },
        setPanelAccent: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          const val = event?.value?.['value']
          if (!isWbPanelAccent(val) || deps.setPanelPrefs === undefined) {
            return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) }
          }
          await deps.setPanelPrefs({ panelAccent: val })
          return {
            refresh: true,
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
          }
        },
        setShowCreditChart: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          const val = event?.value?.['value']
          if (typeof val !== 'boolean' || deps.setPanelPrefs === undefined) {
            return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) }
          }
          await deps.setPanelPrefs({ showCreditChart: val })
          return {
            refresh: true,
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
          }
        },
        clearCooldowns: async (scope, event) => {
          const locale = panelLocale(undefined, scope, event, deps.getLocale)
          await deps.clearCooldowns()
          return {
            refresh: true,
            patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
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
                patch: buildSnapshot(fresh ?? deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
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
        openWeb: (scope, event) => ({
          open: 'web',
          toast: msg(panelLocale(undefined, scope, event, deps.getLocale), 'goToastOpenWeb'),
        }),
      },
    })
  })
}
