import { describe, expect, it } from 'vitest'
import { msg, resolveHostLocale } from '../src/i18n.ts'
import { regionEndpoints } from '../src/region.ts'
import { extractDisplayErrorMessage } from '../src/upstream.ts'
import { renderAccounts } from '../src/commands.ts'
import { buildDshGoSnapshot, buildDshGoView } from '../src/dshgo-panel.ts'
import type { WorkBuddyCredential } from '../src/credentials.ts'

describe('multilingual host i18n (EN + ZH)', () => {
  it('resolves explicit and ambient locales with English as international default', () => {
    expect(resolveHostLocale('en', 'zh_CN.UTF-8')).toBe('en')
    expect(resolveHostLocale('zh', 'en_US.UTF-8')).toBe('zh')
    expect(resolveHostLocale('zh-CN', 'en_US.UTF-8')).toBe('zh')
    expect(resolveHostLocale('auto', 'zh_CN.UTF-8')).toBe('zh')
    expect(resolveHostLocale('auto', 'en_AU.UTF-8')).toBe('en')
    expect(resolveHostLocale('auto', '')).toBe('en')
    expect(resolveHostLocale(undefined, 'C.UTF-8')).toBe('en')
  })

  it('localizes region labels for English and Chinese', () => {
    expect(regionEndpoints('global', 'en').label).toBe('WorkBuddy Pro (Global)')
    expect(regionEndpoints('cn', 'en').label).toBe('WorkBuddy Pro (China)')
    expect(regionEndpoints('global', 'zh').label).toContain('国际版')
    expect(regionEndpoints('cn', 'zh').label).toContain('国内版')
  })

  it('prefers English displayMsg by default and Chinese when requested', () => {
    const body = JSON.stringify({
      displayMsg: {
        en: 'Your account has been restricted.',
        zh: '您的账号已被限制。',
      },
    })
    expect(extractDisplayErrorMessage(body)).toBe('Your account has been restricted.')
    expect(extractDisplayErrorMessage(body, 'en')).toBe('Your account has been restricted.')
    expect(extractDisplayErrorMessage(body, 'zh')).toBe('您的账号已被限制。')
  })

  it('renders CLI account lists and DSH-Go console in both English and Chinese', () => {
    const cred: WorkBuddyCredential = {
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAtMs: Date.now() + 3_600_000,
      domain: 'www.workbuddy.ai',
      uid: 'uid-1',
      nickname: 'alice@example.com',
      region: 'global',
    }
    expect(renderAccounts([cred], new Set(), Date.now(), undefined, 'en')).toContain('1 account(s) signed in')
    expect(renderAccounts([cred], new Set(), Date.now(), undefined, 'zh')).toContain('已登录 1 个账号')

    const enEmpty = buildDshGoView(undefined, Date.now(), 'en')
    const zhEmpty = buildDshGoView(undefined, Date.now(), 'zh')
    expect(JSON.stringify(enEmpty)).toContain(msg('en', 'goEmptyTitle'))
    expect(JSON.stringify(zhEmpty)).toContain(msg('zh', 'goEmptyTitle'))

    const zhSnap = buildDshGoSnapshot(undefined, Date.now(), 'zh')
    expect(JSON.stringify(zhSnap['utilityRows'])).toContain('刷新全部积分')
  })
})
