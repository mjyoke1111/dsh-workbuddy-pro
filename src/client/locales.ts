/**
 * Copy for the WorkBuddy settings card and the reasoning-level control.
 *
 * @module dsh-workbuddy-oauth/client/locales
 */

/** Dictionary keys this namespace owns. */
export type WorkBuddyLocaleKey =
  // Card chrome
  | 'title'
  | 'intro'
  // Sign-in
  | 'login'
  | 'loginStarting'
  | 'loginOpenLink'
  | 'loginRefreshHint'
  | 'loginSucceeded'
  | 'loginFailed'
  | 'loginConfirmAction'
  | 'loginCancelled'
  // Loading and failure of the status document itself
  | 'statusLoading'
  | 'statusUnavailable'
  | 'statusUnavailableHint'
  | 'retry'
  // Regions
  | 'regionCn'
  | 'regionGlobal'
  | 'signedOut'
  | 'signedInWithModels'
  | 'noAccountsInRegion'
  // Tabs
  | 'tabAccounts'
  | 'tabModels'
  | 'tabCredits'
  // Accounts
  | 'accountCount'
  | 'enabledTag'
  | 'disabledTag'
  | 'tokenRefreshesIn'
  | 'tokenRefreshesInMinutes'
  | 'tokenRefreshesInDays'
  | 'tokenExpired'
  | 'enable'
  | 'disable'
  | 'logout'
  | 'logoutConfirmTitle'
  | 'logoutConfirmBody'
  | 'logoutConfirmAction'
  | 'logoutSucceeded'
  | 'enableSucceeded'
  | 'disableSucceeded'
  // Models
  | 'useMaximumContextWindow'
  | 'maxWindowHintOn'
  | 'maxWindowHintOff'
  // Credits
  | 'creditsHeading'
  | 'creditsIntro'
  | 'creditsNone'
  | 'queryCredits'
  | 'requeryCredits'
  | 'creditsLoading'
  | 'creditsError'
  | 'creditsUnlimited'
  | 'creditsUnit'
  | 'creditsRefreshAll'
  // Shared
  | 'refresh'
  | 'collapse'
  | 'expand'
  | 'cancel'
  | 'dismiss'
  | 'working'
  | 'actionFailed'
  | 'hideModelFailed'
  | 'maxWindowFailed'
  | 'logoutFailed'
  | 'toggleAccountFailed'
  // Reasoning-level control (composer)
  | 'probeLabel'
  | 'probeConfirmBody'
  | 'probeConfirmAction'
  | 'probeNoteVerified'
  | 'probeNoteFailed'
  | 'probeTooltipIdle'
  | 'probeTooltipVerified'
  | 'probeTooltipRunning'
  | 'probeTooltipRetry'
  | 'probeDismiss'
  // Pro pool dashboard & routing
  | 'poolUsableCredits'
  | 'poolLockedCredits'
  | 'poolReady'
  | 'poolLastActive'
  | 'poolNextExpiry'
  | 'poolStrategyLabel'
  | 'poolActiveAccountLabel'
  | 'poolAutoOption'
  | 'strategyExpireFirst'
  | 'strategySequential'
  | 'strategyMostCredits'
  | 'strategyRoundRobin'
  | 'healthReady'
  | 'healthLow'
  | 'healthEmpty'
  | 'healthCooling'
  | 'healthRestricted'
  | 'healthSessionDead'
  | 'healthDisabled'
  | 'pin'
  | 'unpin'
  | 'pinnedTag'
  | 'activeTag'
  | 'unpark'
  | 'unparkAll'
  | 'unparkSucceeded'
  | 'strategyUpdated'
  | 'pinUpdated'
  | 'pinCleared'
  | 'loginAutoPolling'
  | 'packExpires'
  | 'creditsAutoIntro'
  | 'showComposerButton'
  | 'showComposerButtonHintOn'
  | 'showComposerButtonHintOff'
  | 'showComposerButtonFailed'
  | 'composerButtonOn'
  | 'composerButtonOff'

export const zh: Record<WorkBuddyLocaleKey, string> = {
  title: 'WorkBuddy Pro',
  intro: '智能多账号池、积分过期优先调度、分作用域冷却与实时状态面板。',

  login: '登录',
  loginStarting: '正在获取授权链接…',
  loginOpenLink: '在浏览器中打开以下链接完成授权：',
  loginRefreshHint: '完成后点「我已完成授权」，或直接点上方的「刷新」。',
  loginSucceeded: '登录成功：{label}',
  loginFailed: '登录失败：{reason}',
  loginConfirmAction: '我已完成授权',
  loginCancelled: '已取消授权，未写入任何凭据。',

  statusLoading: '正在读取插件状态…',
  statusUnavailable: '无法读取插件状态（状态接口不可达）。',
  statusUnavailableHint: '插件可能尚未激活，或 DSH 未提供该路由。可运行 /wb-status 确认。',
  retry: '重试',

  regionCn: '国内版',
  regionGlobal: '国际版',
  signedOut: '尚未登录',
  signedInWithModels: '已登录 · {count} 个模型',
  noAccountsInRegion: '该区域尚未登录，模型列表不可用。',

  tabAccounts: '账号',
  tabModels: '模型',
  tabCredits: '积分',
  accountCount: '已登录 {count} 个账号',
  enabledTag: '使用中',
  disabledTag: '已停用',
  tokenRefreshesIn: '{hours} 小时后刷新',
  tokenRefreshesInMinutes: '{minutes} 分钟后刷新',
  tokenRefreshesInDays: '{days} 天后刷新',
  tokenExpired: '已过期',
  enable: '启用',
  disable: '停用',
  logout: '登出',
  logoutConfirmTitle: '确定登出 {label}？',
  logoutConfirmBody: '只删除本插件保存的凭据，不影响上游账号。',
  logoutConfirmAction: '确定登出',
  logoutSucceeded: '已登出：{label}',
  enableSucceeded: '已启用：{label}',
  disableSucceeded: '已停用：{label}',
  useMaximumContextWindow: '使用上游声明的最大上下文窗口',
  maxWindowHintOn: '已开启：{count} 个模型改用最大窗口',
  maxWindowHintOff: '关闭时：{count} 个模型使用较小窗口',

  creditsHeading: '积分余额',
  creditsIntro: '积分只在你点「查询余额」时向上游获取，避免每次打开设置页都发请求。',
  creditsNone: '还没有账号，登录后即可查看积分。',
  queryCredits: '查询余额',
  requeryCredits: '重新查询',
  creditsLoading: '查询中…',
  creditsError: '查询失败：{reason}',
  creditsUnlimited: '不限量',
  creditsUnit: '积分',
  creditsRefreshAll: '全部刷新',

  refresh: '刷新',
  collapse: '折叠',
  expand: '展开',
  cancel: '取消',
  dismiss: '关闭',
  working: '处理中…',
  actionFailed: '{action}失败：{reason}',
  hideModelFailed: '隐藏模型',
  maxWindowFailed: '切换最大窗口',
  logoutFailed: '登出',
  toggleAccountFailed: '切换账号状态',
  probeLabel: '推理档位',
  probeConfirmBody: '检测会向上游发出少量真实请求，可能消耗积分。是否继续？',
  probeConfirmAction: '开始检测',
  probeNoteVerified: '已确认档位：{levels}',
  probeNoteFailed: '检测失败，可稍后重试。',
  probeTooltipIdle: '检测 {model} 支持的推理档位（会消耗少量积分）',
  probeTooltipVerified: '已确认档位：{levels}',
  probeTooltipRunning: '正在检测 {model}…',
  probeTooltipRetry: '上次检测未完成，点击重试',
  probeDismiss: '关闭',

  poolUsableCredits: '可用积分',
  poolLockedCredits: '{count} 锁定',
  poolReady: '就绪账号',
  poolLastActive: '最近使用',
  poolNextExpiry: '最快过期',
  poolStrategyLabel: '调度策略',
  poolActiveAccountLabel: '当前账号',
  poolAutoOption: '自动调度（Auto Pool）',
  strategyExpireFirst: '过期优先（先用快过期积分）',
  strategySequential: '顺序耗尽（缓存命中最佳）',
  strategyMostCredits: '余额优先（优先高余额账号）',
  strategyRoundRobin: '轮询均衡（适合高并发）',
  healthReady: '就绪',
  healthLow: '低余额',
  healthEmpty: '无积分',
  healthCooling: '冷却中',
  healthRestricted: '受限 11140',
  healthSessionDead: '会话失效',
  healthDisabled: '已停用',
  pin: '锁定',
  unpin: '取消锁定',
  pinnedTag: '已锁定',
  activeTag: '当前活跃',
  unpark: '解除冷却',
  unparkAll: '清除全部冷却',
  unparkSucceeded: '已清除冷却状态',
  strategyUpdated: '已切换调度策略：{strategy}',
  pinUpdated: '已锁定活跃账号：{label}',
  pinCleared: '已恢复自动调度（Auto Pool）',
  loginAutoPolling: '正在自动检测浏览器授权，完成后会自动加入账号池…',
  packExpires: '有效期至 {date}',
  creditsAutoIntro: '积分余额由后台自动同步并用于路由调度，也可随时手动刷新。',
  showComposerButton: '在 DSH-Go 输入框上方显示「WB Pro」快捷按钮',
  showComposerButtonHintOn: '已开启：在 DSH-Go 聊天栏显示快捷胶囊按钮',
  showComposerButtonHintOff: '已隐藏：仍可在 DSH-Go「全部功能」或对话详情中打开控制台',
  showComposerButtonFailed: '切换 DSH-Go 按钮显示',
  composerButtonOn: '已开启 DSH-Go「WB Pro」快捷按钮',
  composerButtonOff: '已隐藏 DSH-Go「WB Pro」快捷按钮',
}

export const en: Record<WorkBuddyLocaleKey, string> = {
  title: 'WorkBuddy Pro',
  intro: 'Smart multi-account pool, expiry-first credit routing, scoped cooldowns, and live telemetry.',

  login: 'Sign in',
  loginStarting: 'Requesting an authorization link…',
  loginOpenLink: 'Open this link in your browser to authorize:',
  loginRefreshHint: 'When done, press "I have authorized", or just press Refresh above.',
  loginSucceeded: 'Signed in: {label}',
  loginFailed: 'Sign-in failed: {reason}',
  loginConfirmAction: 'I have authorized',
  loginCancelled: 'Authorization cancelled; no credential was written.',

  statusLoading: 'Reading plugin status…',
  statusUnavailable: 'Cannot read plugin status (the status route is unreachable).',
  statusUnavailableHint: 'The plugin may not be active, or DSH does not serve that route. Try /wb-status.',
  retry: 'Retry',

  regionCn: 'China',
  regionGlobal: 'International',
  signedOut: 'Not signed in',
  signedInWithModels: 'Signed in · {count} models',
  noAccountsInRegion: 'This region is not signed in, so its model list is unavailable.',

  tabAccounts: 'Accounts',
  tabModels: 'Models',
  tabCredits: 'Credits',
  accountCount: '{count} account(s) signed in',
  enabledTag: 'in use',
  disabledTag: 'disabled',
  tokenRefreshesIn: 'refreshes in {hours}h',
  tokenRefreshesInMinutes: 'refreshes in {minutes}m',
  tokenRefreshesInDays: 'refreshes in {days}d',
  tokenExpired: 'expired',
  enable: 'Enable',
  disable: 'Disable',
  logout: 'Sign out',
  logoutConfirmTitle: 'Sign out of {label}?',
  logoutConfirmBody: 'Only the credential stored by this plugin is deleted; the upstream account is untouched.',
  logoutConfirmAction: 'Sign out',
  logoutSucceeded: 'Signed out: {label}',
  enableSucceeded: 'Enabled: {label}',
  disableSucceeded: 'Disabled: {label}',
  useMaximumContextWindow: 'Use the largest declared context window',
  maxWindowHintOn: 'On: {count} model(s) use the largest window',
  maxWindowHintOff: 'Off: {count} model(s) use a smaller window',

  creditsHeading: 'Credit balance',
  creditsIntro: 'Credits are fetched only when you ask, so opening settings sends no upstream request.',
  creditsNone: 'No account yet — sign in to see credits.',
  queryCredits: 'Check balance',
  requeryCredits: 'Check again',
  creditsLoading: 'Checking…',
  creditsError: 'Check failed: {reason}',
  creditsUnlimited: 'Unlimited',
  creditsRefreshAll: 'Refresh all',
  creditsUnit: 'credits',

  refresh: 'Refresh',
  collapse: 'Collapse',
  expand: 'Expand',
  cancel: 'Cancel',
  dismiss: 'Dismiss',
  working: 'Working…',
  actionFailed: '{action} failed: {reason}',
  hideModelFailed: 'Hiding the model',
  maxWindowFailed: 'Switching the maximum window',
  logoutFailed: 'Signing out',
  toggleAccountFailed: 'Toggling the account',
  probeLabel: 'Reasoning levels',
  probeConfirmBody: 'Detection sends a few real requests upstream and may spend credit. Continue?',
  probeConfirmAction: 'Detect',
  probeNoteVerified: 'Verified levels: {levels}',
  probeNoteFailed: 'Detection failed. Try again later.',
  probeTooltipIdle: 'Detect the reasoning levels {model} accepts (spends a little credit)',
  probeTooltipVerified: 'Verified levels: {levels}',
  probeTooltipRunning: 'Detecting {model}…',
  probeTooltipRetry: 'The last detection did not finish. Click to retry.',
  probeDismiss: 'Dismiss',

  poolUsableCredits: 'Usable credits',
  poolLockedCredits: '{count} locked',
  poolReady: 'Ready',
  poolLastActive: 'Last active',
  poolNextExpiry: 'Next expiry',
  poolStrategyLabel: 'Strategy',
  poolActiveAccountLabel: 'Active account',
  poolAutoOption: 'Auto Pool',
  strategyExpireFirst: 'Expire-first (burn expiring packs)',
  strategySequential: 'Sequential (best prompt cache)',
  strategyMostCredits: 'Most credits first',
  strategyRoundRobin: 'Round-robin (spread concurrency)',
  healthReady: 'Ready',
  healthLow: 'Low',
  healthEmpty: 'Empty',
  healthCooling: 'Cooling',
  healthRestricted: 'Restricted 11140',
  healthSessionDead: 'Session dead',
  healthDisabled: 'Disabled',
  pin: 'Pin',
  unpin: 'Unpin',
  pinnedTag: 'Pinned',
  activeTag: 'Active',
  unpark: 'Unpark',
  unparkAll: 'Unpark all',
  unparkSucceeded: 'Cooldowns cleared',
  strategyUpdated: 'Routing strategy set to {strategy}',
  pinUpdated: 'Pinned active account: {label}',
  pinCleared: 'Returned to Auto Pool routing',
  loginAutoPolling: 'Auto-checking browser approval — account will be added automatically…',
  packExpires: 'ends {date}',
  creditsAutoIntro: 'Balances sync automatically in the background to guide routing; click Refresh anytime.',
  showComposerButton: 'Show "WB Pro" quick button in DSH-Go',
  showComposerButtonHintOn: 'On: quick-launch pill shown above the DSH-Go composer',
  showComposerButtonHintOff: 'Hidden: console stays available under Features & Chat Details',
  showComposerButtonFailed: 'Toggling the DSH-Go button',
  composerButtonOn: 'DSH-Go "WB Pro" composer button enabled',
  composerButtonOff: 'DSH-Go "WB Pro" composer button hidden',
}
