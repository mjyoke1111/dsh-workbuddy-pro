/**
 * Host-side multilingual copy (English + Simplified Chinese) for CLI slash
 * commands, runtime prompts, and the native DSH-Go console.
 *
 * English is the default so international users work seamlessly out of the
 * box; Chinese is selected automatically when the host/client locale starts
 * with `zh` (e.g. `zh-CN`, `zh-Hans`, `zh_CN.UTF-8`) or when `config.locale`
 * is set to `'zh'`.
 *
 * @module dsh-workbuddy-pro/i18n
 */

/** Supported host UI / CLI locales. */
export type HostLocale = 'en' | 'zh'

/**
 * Resolve a configured or ambient locale string to `'en'` or `'zh'`.
 *
 * Defaults to `'en'` when unspecified or unrecognized.
 */
export function resolveHostLocale(configured?: string, envLocale?: string): HostLocale {
  const norm = (val: string | undefined): string => (val ?? '').trim().toLowerCase()
  const cfg = norm(configured)
  if (cfg === 'zh' || cfg.startsWith('zh-') || cfg.startsWith('zh_')) return 'zh'
  if (cfg === 'en' || cfg.startsWith('en-') || cfg.startsWith('en_')) return 'en'
  const ambient = norm(
    envLocale
      ?? process.env['DSH_LOCALE']
      ?? process.env['LC_ALL']
      ?? process.env['LANG'],
  )
  if (ambient.startsWith('zh')) return 'zh'
  return 'en'
}

export type HostMessageKey =
  // Slash command descriptions
  | 'cmdLoginDesc'
  | 'cmdStatusDesc'
  | 'cmdLogoutDesc'
  | 'cmdAccountDesc'
  | 'cmdModeDesc'
  | 'cmdUseDesc'
  | 'cmdUnparkDesc'
  | 'cmdCreditsDesc'
  // Interactive authorization
  | 'confirmLabel'
  | 'confirmDesc'
  | 'confirmQuestion'
  | 'confirmHeader'
  | 'confirmDetailSuffix'
  | 'cancelled'
  | 'fallbackOpenLink'
  | 'fallbackRerun'
  | 'fallbackNoUi'
  | 'fallbackOpenShort'
  | 'fallbackRerunShort'
  // Accounts & status
  | 'noAccounts'
  | 'accountsHeader'
  | 'disabledSuffix'
  | 'expiryExpired'
  | 'expiryMinutes'
  | 'expiryHours'
  | 'loginSucceeded'
  | 'loginModelsReady'
  | 'loginBatchHeader'
  | 'loginBatchFooter'
  | 'loginBatchRangeErr'
  | 'loginInvalidArg'
  | 'loginBeginErr'
  | 'loginBeginHost'
  | 'loginTimeout'
  | 'loginTimeoutHint'
  | 'loginExpiredHint'
  | 'loginFailed'
  | 'logoutNeedSelector'
  | 'noMatchingAccount'
  | 'logoutUsage'
  | 'logoutDone'
  | 'logoutNoRemaining'
  | 'accountInvalidVerb'
  | 'accountNeedSelector'
  | 'accountUsage'
  | 'accountEnabled'
  | 'accountDisabled'
  | 'modeCurrent'
  | 'modeOptions'
  | 'modeUsage'
  | 'modeUnknown'
  | 'modeUnsupported'
  | 'modeUpdated'
  | 'useAutoStatus'
  | 'usePinnedStatus'
  | 'useUnsupported'
  | 'useAutoDone'
  | 'usePinnedDone'
  | 'unparkUnsupported'
  | 'unparkAllDone'
  | 'unparkOneDone'
  | 'creditsUnsupported'
  // DSH-Go panel
  | 'goEmptyTitle'
  | 'goEmptyMessage'
  | 'goAddGlobal'
  | 'goAddChina'
  | 'goPoolTitle'
  | 'goUsableCredits'
  | 'goReadyPool'
  | 'goNoExpiringPack'
  | 'goLocked'
  | 'goCooldownPrefix'
  | 'goNextRecovery'
  | 'goRoutingStrategy'
  | 'goActiveAccount'
  | 'goAutoPool'
  | 'goCreditsLabel'
  | 'goNotPolled'
  | 'goUnlimited'
  | 'goRefreshTitle'
  | 'goRefreshSub'
  | 'goClearTitle'
  | 'goClearSub'
  | 'goLoginGlobalTitle'
  | 'goLoginGlobalSub'
  | 'goLoginCnTitle'
  | 'goLoginCnSub'
  | 'goToastStrategy'
  | 'goToastAuto'
  | 'goToastPinned'
  | 'goToastUnparked'
  | 'goToastRefreshed'
  | 'goToastLoginOpen'
  | 'goToastLoginErr'
  | 'goPendingRefresh'
  | 'goShowComposerButton'
  | 'goToastComposerOn'
  | 'goToastComposerOff'
  | 'goTabRouting'
  | 'goTabAccounts'
  | 'goTabCustomize'
  | 'goMetricExpiry'
  | 'goChartCaption'
  | 'goDisplayTitle'
  | 'goLayoutLabel'
  | 'goLayoutTabs'
  | 'goLayoutCompact'
  | 'goAccentLabel'
  | 'goShowCreditChart'
  | 'goActionRefresh'
  | 'goActionUnpark'
  | 'goOpenWebTitle'
  | 'goOpenWebSub'
  | 'goToastOpenWeb'

const EN: Record<HostMessageKey, string> = {
  cmdLoginDesc: 'Sign in WorkBuddy account(s) via OAuth (supports region & batch links)',
  cmdStatusDesc: 'Show WorkBuddy Pro pool status, credits, cooldowns, and routing strategy',
  cmdLogoutDesc: 'Sign out an account (deletes local credential only)',
  cmdAccountDesc: 'Manage WorkBuddy accounts (list / enable / disable)',
  cmdModeDesc: 'View or switch routing strategy (expire-first / sequential / most-credits / round-robin)',
  cmdUseDesc: 'Pin a specific active account or return to Auto Pool (/wb-use <uid|auto>)',
  cmdUnparkDesc: 'Clear active cooldowns immediately (/wb-unpark [uid|all])',
  cmdCreditsDesc: 'Refresh credit balances and pack expiry dates for all accounts',

  confirmLabel: 'Authorized, continue',
  confirmDesc: 'Saves the credential and refreshes the model catalog automatically',
  confirmQuestion: 'Open the link in your browser to authorize, then select the option below:',
  confirmHeader: 'Account Authorization',
  confirmDetailSuffix: '{region} · Official authorization link issued for this sign-in',
  cancelled: 'Authorization cancelled. No credential was written.',
  fallbackOpenLink: 'Open this link in your browser to authorize ({region}):',
  fallbackRerun: 'Sign-in is auto-polling in the background (~10m); or re-run /wb-login after authorizing.',
  fallbackNoUi: 'Interactive prompt is unavailable in this context.',
  fallbackOpenShort: 'Open in browser: {url}',
  fallbackRerunShort: 'Sign-in is auto-polling in the background; run /wb-status once done.',

  noAccounts: 'No accounts signed in yet. Run /wb-login to sign in.',
  accountsHeader: '{count} account(s) signed in:',
  disabledSuffix: ' (disabled)',
  expiryExpired: 'expired (auto-refreshes on next use)',
  expiryMinutes: 'refreshes in ~{minutes}m',
  expiryHours: 'valid for ~{hours}h',
  loginSucceeded: 'Signed in: {label}',
  loginModelsReady: 'Model catalog refreshed. WorkBuddy Pro models are ready in the model picker.',
  loginBatchHeader: 'Issued {count} {region} sign-in link(s) (auto-polling in background for ~10 min):',
  loginBatchFooter: 'Open each link in your browser to sign in — accounts join the pool automatically. Run /wb-status to verify.',
  loginBatchRangeErr: 'Batch count must be between 1 and 5 (got "{raw}"). Usage: /wb-login [global | cn] [1-5]',
  loginInvalidArg: 'Unrecognized argument "{raw}". Usage: /wb-login [global | cn] [1-5]',
  loginBeginErr: 'Failed to request authorization link: {reason}',
  loginBeginHost: '(Requires network access to {base})',
  loginTimeout: 'Timed out waiting for authorization (~{seconds}s without upstream confirmation).',
  loginTimeoutHint: 'Make sure browser authorization completed, then re-run /wb-login.',
  loginExpiredHint: '{message} Please re-run /wb-login.',
  loginFailed: 'Sign-in failed: {reason}',
  logoutNeedSelector: 'Multiple accounts exist — specify a uid prefix to sign out:',
  noMatchingAccount: 'No account matching "{selector}".',
  logoutUsage: 'Usage: /wb-logout <uid prefix>',
  logoutDone: 'Signed out: {label}',
  logoutNoRemaining: 'No signed-in accounts remain; model groups will hide on next refresh.',
  accountInvalidVerb: 'Unknown action "{verb}". Usage: /wb-account [enable | disable] <uid prefix>',
  accountNeedSelector: 'Multiple accounts exist — specify a uid prefix:',
  accountUsage: 'Usage: /wb-account <enable | disable> <uid prefix>',
  accountEnabled: 'Enabled: {label}',
  accountDisabled: 'Disabled: {label}',
  modeCurrent: 'Current routing strategy: {strategy}',
  modeOptions: 'Available strategies: {list}',
  modeUsage: 'Usage: /wb-mode <strategy>',
  modeUnknown: 'Unknown strategy "{raw}". Available: {list}',
  modeUnsupported: 'Switching strategy is not supported in this runtime.',
  modeUpdated: 'WorkBuddy Pro routing strategy set to: {strategy}',
  useAutoStatus: 'Routing mode: Auto Pool. Usage: /wb-use <uid prefix | auto>',
  usePinnedStatus: 'Pinned active account: {uid}. Run /wb-use auto to return to Auto Pool.',
  useUnsupported: 'Account pinning is not supported in this runtime.',
  useAutoDone: 'Returned to Auto Pool routing.',
  usePinnedDone: 'Pinned active account: {label} ({uid})',
  unparkUnsupported: 'Clearing cooldowns is not supported in this runtime.',
  unparkAllDone: 'Cleared cooldowns for all accounts.',
  unparkOneDone: 'Cleared cooldowns for {label} ({uid}).',
  creditsUnsupported: 'Batch credit refresh is not supported in this runtime.',

  goEmptyTitle: 'No WorkBuddy accounts',
  goEmptyMessage: 'Sign in with Global or China OAuth to start your smart credit pool.',
  goAddGlobal: 'Add Global',
  goAddChina: 'Add China',
  goPoolTitle: 'WorkBuddy Pro Pool',
  goUsableCredits: 'Usable Credits',
  goReadyPool: 'Ready Pool',
  goNoExpiringPack: 'No expiring pack',
  goLocked: '{count} locked',
  goCooldownPrefix: 'Cooldown · ',
  goNextRecovery: 'Next recovery in {wait}',
  goRoutingStrategy: 'Routing Strategy',
  goActiveAccount: 'Active Account',
  goAutoPool: 'Auto Pool',
  goCreditsLabel: 'Credits',
  goNotPolled: 'Not polled',
  goUnlimited: 'Unlimited',
  goRefreshTitle: 'Refresh all credits',
  goRefreshSub: 'Sync balances & pack expiry dates',
  goClearTitle: 'Clear all cooldowns',
  goClearSub: 'Unpark cooled accounts immediately',
  goLoginGlobalTitle: 'Add account (Global)',
  goLoginGlobalSub: 'Opens WorkBuddy AI login · auto-adds',
  goLoginCnTitle: 'Add account (China)',
  goLoginCnSub: 'Opens WorkBuddy CN login · auto-adds',
  goToastStrategy: 'Strategy: {strategy}',
  goToastAuto: 'Auto Pool enabled',
  goToastPinned: 'Active account pinned',
  goToastUnparked: 'Cooldowns cleared',
  goToastRefreshed: 'Credits refreshed',
  goToastLoginOpen: 'Sign in in browser (auto-adds)',
  goToastLoginErr: 'Failed to create login link',
  goPendingRefresh: 'Refreshing...',
  goShowComposerButton: 'Show "WB Pro" composer button',
  goToastComposerOn: 'WB Pro button shown',
  goToastComposerOff: 'WB Pro button hidden',
  goTabRouting: 'Routing',
  goTabAccounts: 'Accounts',
  goTabCustomize: 'Customize',
  goMetricExpiry: 'Next Expiry',
  goChartCaption: 'Credit balance by account',
  goDisplayTitle: 'Display & style',
  goLayoutLabel: 'Panel layout',
  goLayoutTabs: 'Tabs',
  goLayoutCompact: 'Compact',
  goAccentLabel: 'Accent color',
  goShowCreditChart: 'Show credit bar chart',
  goActionRefresh: 'Refresh',
  goActionUnpark: 'Unpark All',
  goOpenWebTitle: 'Open full Web console',
  goOpenWebSub: 'Detailed accounts, model matrix & logs',
  goToastOpenWeb: 'Opening DSH Web',
}

const ZH: Record<HostMessageKey, string> = {
  cmdLoginDesc: '登录 WorkBuddy 账号（支持指定区域和批量链接，自动轮询完成）',
  cmdStatusDesc: '查看 WorkBuddy Pro 账号池、积分、冷却与路由策略状态',
  cmdLogoutDesc: '退出登录（仅删除本插件保存的凭据，不影响上游账号）',
  cmdAccountDesc: '管理 WorkBuddy 账号（列出 / 启用 / 停用）',
  cmdModeDesc: '查看或切换账号池调度策略（expire-first / sequential / most-credits / round-robin）',
  cmdUseDesc: '锁定指定账号或恢复自动调度（/wb-use <uid 前缀 | auto>）',
  cmdUnparkDesc: '立即清除账号冷却状态（/wb-unpark [uid 前缀 | all]）',
  cmdCreditsDesc: '实时刷新所有账号的积分余额与过期时间',

  confirmLabel: '已完成授权，继续',
  confirmDesc: '上游确认后凭证会自动保存并刷新模型列表',
  confirmQuestion: '请在浏览器中打开链接完成授权，完成后选择下方选项：',
  confirmHeader: '账号授权',
  confirmDetailSuffix: '{region} · 链接由上游签发，仅用于本次登录',
  cancelled: '已取消授权，未写入任何凭据。',
  fallbackOpenLink: '请在浏览器中打开以下链接完成 {region} 授权：',
  fallbackRerun: '后台正在自动轮询（约 10 分钟内有效），也可授权后重新执行 /wb-login。',
  fallbackNoUi: '无法弹出确认框（当前上下文没有可用的交互界面）。',
  fallbackOpenShort: '请在浏览器中打开：{url}',
  fallbackRerunShort: '后台正在自动轮询，授权完成后可用 /wb-status 查看。',

  noAccounts: '当前没有已登录的账号。执行 /wb-login 开始登录。',
  accountsHeader: '已登录 {count} 个账号：',
  disabledSuffix: '（已停用）',
  expiryExpired: '已过期（下次使用时会自动刷新）',
  expiryMinutes: '约 {minutes} 分钟后可刷新',
  expiryHours: '约 {hours} 小时内有效',
  loginSucceeded: '登录成功：{label}',
  loginModelsReady: '模型列表已刷新，可在模型选择器中选择 WorkBuddy Pro 模型。',
  loginBatchHeader: '已生成 {count} 个 {region} 登录链接（后台自动轮询中，约 10 分钟内有效）：',
  loginBatchFooter: '逐个在浏览器中完成登录即可自动加入账号池，无需再次确认。完成后可用 /wb-status 查看。',
  loginBatchRangeErr: '批量数量超出范围（1-5）：「{raw}」。用法：/wb-login [global | cn] [1-5]',
  loginInvalidArg: '无法识别参数「{raw}」。用法：/wb-login [global | cn] [1-5]',
  loginBeginErr: '无法向上游申请授权链接：{reason}',
  loginBeginHost: '（该步骤需要访问 {base}）',
  loginTimeout: '等待授权超时（约 {seconds} 秒内上游始终未确认）。',
  loginTimeoutHint: '请确认浏览器中已完成授权并看到成功提示，然后重新执行 /wb-login。',
  loginExpiredHint: '{message} 请重新执行 /wb-login。',
  loginFailed: '登录失败：{reason}',
  logoutNeedSelector: '存在多个账号，请指定要退出的 uid 前缀：',
  noMatchingAccount: '没有匹配「{selector}」的账号。',
  logoutUsage: '用法：/wb-logout <uid 前缀>',
  logoutDone: '已退出：{label}',
  logoutNoRemaining: '已无登录账号，模型分组将在下次刷新后消失。',
  accountInvalidVerb: '无法识别动作「{verb}」。用法：/wb-account [enable | disable] <uid 前缀>',
  accountNeedSelector: '存在多个账号，请指定要操作的 uid 前缀：',
  accountUsage: '用法：/wb-account <enable | disable> <uid 前缀>',
  accountEnabled: '已启用：{label}',
  accountDisabled: '已停用：{label}',
  modeCurrent: '当前调度策略：{strategy}',
  modeOptions: '可选策略：{list}',
  modeUsage: '用法：/wb-mode <策略名>',
  modeUnknown: '未知策略「{raw}」。可选：{list}',
  modeUnsupported: '当前运行环境不支持切换策略。',
  modeUpdated: '已将 WorkBuddy Pro 调度策略切换为：{strategy}',
  useAutoStatus: '当前为自动调度模式（Auto Pool）。用法：/wb-use <uid 前缀 | auto>',
  usePinnedStatus: '当前已锁定账号：{uid}。执行 /wb-use auto 可恢复自动调度。',
  useUnsupported: '当前运行环境不支持账号锁定。',
  useAutoDone: '已恢复自动调度（Auto Pool）。',
  usePinnedDone: '已锁定活跃账号：{label} ({uid})',
  unparkUnsupported: '当前运行环境不支持清除冷却。',
  unparkAllDone: '已清除所有账号的冷却状态。',
  unparkOneDone: '已清除账号 {label} ({uid}) 的冷却状态。',
  creditsUnsupported: '当前运行环境不支持批量刷新积分。',

  goEmptyTitle: '暂无 WorkBuddy 账号',
  goEmptyMessage: '使用国际版或国内版 OAuth 登录，开启智能多账号积分池。',
  goAddGlobal: '添加国际版',
  goAddChina: '添加国内版',
  goPoolTitle: 'WorkBuddy Pro 账号池',
  goUsableCredits: '可用积分',
  goReadyPool: '就绪账号',
  goNoExpiringPack: '暂无临期积分包',
  goLocked: '{count} 已锁定',
  goCooldownPrefix: '冷却中 · ',
  goNextRecovery: '最快 {wait} 后恢复',
  goRoutingStrategy: '调度策略',
  goActiveAccount: '当前账号',
  goAutoPool: '自动调度',
  goCreditsLabel: '积分',
  goNotPolled: '待同步',
  goUnlimited: '不限量',
  goRefreshTitle: '刷新全部积分',
  goRefreshSub: '同步余额与积分包过期时间',
  goClearTitle: '清除全部冷却',
  goClearSub: '立即解除账号冷却状态',
  goLoginGlobalTitle: '添加账号（国际版）',
  goLoginGlobalSub: '打开 WorkBuddy AI 登录 · 自动入池',
  goLoginCnTitle: '添加账号（国内版）',
  goLoginCnSub: '打开 WorkBuddy 国内版登录 · 自动入池',
  goToastStrategy: '策略：{strategy}',
  goToastAuto: '已恢复自动调度',
  goToastPinned: '已锁定活跃账号',
  goToastUnparked: '已清除冷却',
  goToastRefreshed: '积分已刷新',
  goToastLoginOpen: '请在浏览器完成授权（自动入池）',
  goToastLoginErr: '获取登录链接失败',
  goPendingRefresh: '正在刷新…',
  goShowComposerButton: '在输入框上方显示「WB Pro」按钮',
  goToastComposerOn: '已显示 WB Pro 按钮',
  goToastComposerOff: '已隐藏 WB Pro 按钮',
  goTabRouting: '调度',
  goTabAccounts: '账号池',
  goTabCustomize: '自定义',
  goMetricExpiry: '最近到期',
  goChartCaption: '各账号可用积分分布',
  goDisplayTitle: '显示与外观',
  goLayoutLabel: '面板布局',
  goLayoutTabs: '分标签',
  goLayoutCompact: '精简单页',
  goAccentLabel: '主题强调色',
  goShowCreditChart: '显示积分分布柱状图',
  goActionRefresh: '刷新积分',
  goActionUnpark: '解除冷却',
  goOpenWebTitle: '打开完整网页控制台',
  goOpenWebSub: '查看完整账号池、模型探测与日志',
  goToastOpenWeb: '正在打开 DSH 网页版',
}

/** Format a localized host string with `{param}` substitution. */
export function msg(
  locale: HostLocale,
  key: HostMessageKey,
  params?: Record<string, string | number>,
): string {
  const table = locale === 'zh' ? ZH : EN
  let text = table[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}
