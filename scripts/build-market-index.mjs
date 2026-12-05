#!/usr/bin/env node
import { execSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'))

function readArg(flag) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

const commit = (
  readArg('--commit')
  ?? process.env['GITHUB_SHA']
  ?? execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim()
).toLowerCase()

if (!/^[0-9a-f]{40}$/.test(commit)) {
  throw new Error(`Expected 40-hex commit SHA, got: ${commit}`)
}

const outPath = resolve(ROOT, readArg('--out') ?? 'docs/market.json')
const index = {
  format: 1,
  title: { en: 'DSH WorkBuddy Pro Market', zh: 'DSH WorkBuddy Pro 插件源' },
  description: {
    en: 'Official Git-backed DSH plugin market index for DSH WorkBuddy Pro.',
    zh: 'DSH WorkBuddy Pro 官方插件市场源。',
  },
  metadata: {
    categories: {
      providers: { title: { en: 'Model Providers', zh: '模型供应商' } },
    },
    labels: {
      'multi-account': { title: { en: 'Multi-Account', zh: '多账号调度' } },
      'dsh-go-native': { title: { en: 'DSH-Go Native', zh: 'DSH-Go 原生' } },
    },
  },
  plugins: [
    {
      name: pkg.name,
      title: { en: 'DSH WorkBuddy Pro', zh: 'DSH WorkBuddy Pro' },
      description: {
        en: 'Smart multi-account WorkBuddy / CodeBuddy provider for DSH with credit and expiry-aware routing, scoped cooldowns, live telemetry, and native DSH-Go console.',
        zh: '智能多账号 WorkBuddy / CodeBuddy 模型池插件，支持到期优先路由、分级冷却、实时遥测与 DSH-Go 原生控制面板。',
      },
      category: 'providers',
      labels: ['multi-account', 'dsh-go-native'],
      icon: 'https://mjyoke1111.github.io/dsh-workbuddy-pro/assets/logo.png',
      homepage: 'https://mjyoke1111.github.io/dsh-workbuddy-pro/',
      repository: 'https://github.com/mjyoke1111/dsh-workbuddy-pro',
      version: pkg.version,
      publishedAt: Math.floor(Date.now() / 1000),
      source: {
        type: 'git',
        url: 'https://github.com/mjyoke1111/dsh-workbuddy-pro.git',
        ref: commit,
      },
    },
  ],
}

mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
copyFileSync(resolve(ROOT, 'icon.svg'), resolve(dirname(outPath), 'icon.svg'))
copyFileSync(resolve(ROOT, 'icon.png'), resolve(dirname(outPath), 'icon.png'))
console.log(`Wrote market index (${pkg.version} @ ${commit.slice(0, 7)}) -> ${outPath}`)
