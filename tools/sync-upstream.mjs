#!/usr/bin/env node
/**
 * Automated upstream sync runner for DSH WorkBuddy Pro.
 *
 * Pulls new commits from `molly-ovo/dsh-workbuddy-oauth`, cleanly regenerates
 * build artifacts (`lib/`), runs the full typecheck + Vitest suite + tsdown
 * build, and cuts a bumped patch release when 100% green. If any real source
 * conflict or test regression occurs, `main` is left completely untouched and
 * a diagnostic report is written for the workflow to open an Issue.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const UPSTREAM_URL = 'https://github.com/molly-ovo/dsh-workbuddy-oauth.git'
const KEEP_OURS_ON_CONFLICT = new Set([
  'lib/index.js',
  'lib/index.d.ts',
  'lib/client.js',
  'README.md',
  'LICENSE',
  'cordis.patch.yml',
  'tsdown.config.ts',
])

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' })
  return {
    ok: res.status === 0,
    status: res.status ?? 1,
    output: `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim(),
  }
}

function setOutput(key, value) {
  const file = process.env['GITHUB_OUTPUT']
  if (file) appendFileSync(file, `${key}=${value}\n`)
  console.log(`[sync-upstream] ${key}=${value}`)
}

function bumpPatch(version) {
  const parts = version.split('.').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return `${version}.1`
  }
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`
}

function abortClean() {
  spawnSync('git', ['merge', '--abort'], { stdio: 'ignore' })
  spawnSync('git', ['reset', '--hard', 'HEAD'], { stdio: 'ignore' })
}

// 1. Ensure upstream remote exists and fetch latest main + tags.
const remotes = git('remote').split('\n').filter(Boolean)
if (!remotes.includes('upstream')) {
  git('remote', 'add', 'upstream', UPSTREAM_URL)
}
git('fetch', 'upstream', 'main', '--tags')

const aheadCount = Number(git('rev-list', '--count', 'HEAD..upstream/main'))
if (aheadCount === 0) {
  console.log('[sync-upstream] Already up to date with upstream/main.')
  setOutput('status', 'up-to-date')
  process.exit(0)
}

const commits = git('log', '--oneline', 'HEAD..upstream/main')
let upstreamRef = git('rev-parse', '--short', 'upstream/main')
try {
  const tag = git('describe', '--tags', '--exact-match', 'upstream/main')
  if (tag) upstreamRef = `${tag} (${upstreamRef})`
} catch {
  // No exact tag on HEAD; short SHA is fine.
}
setOutput('upstream_ref', upstreamRef)
console.log(`[sync-upstream] Found ${aheadCount} new upstream commit(s) at ${upstreamRef}:\n${commits}`)

// 2. Attempt non-fast-forward merge without committing yet.
const merge = run('git', ['merge', '--no-commit', '--no-ff', 'upstream/main'])
if (!merge.ok) {
  const conflicted = git('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean)
  const remaining = []
  for (const file of conflicted) {
    if (KEEP_OURS_ON_CONFLICT.has(file)) {
      git('checkout', '--ours', '--', file)
      git('add', '--', file)
    } else {
      remaining.push(file)
    }
  }
  if (remaining.length > 0) {
    abortClean()
    writeFileSync(
      '.sync-issue-body.md',
      [
        `Automated upstream sync from \`molly-ovo/dsh-workbuddy-oauth\` (${upstreamRef}) encountered source conflicts.`,
        '',
        '### Conflicting files',
        ...remaining.map((f) => `- \`${f}\``),
        '',
        '### Upstream commits',
        '```',
        commits,
        '```',
        '',
        '`main` was left untouched. Resolve locally with `git fetch upstream && git merge upstream/main`, rebuild `lib/`, and push.',
      ].join('\n'),
    )
    setOutput('status', 'conflict')
    process.exit(0)
  }
}

// 3. Install, typecheck, test, and build.
for (const [label, cmd, args] of [
  ['install', 'pnpm', ['install', '--no-frozen-lockfile']],
  ['typecheck', 'pnpm', ['typecheck']],
  ['test', 'pnpm', ['test']],
  ['build', 'pnpm', ['build']],
]) {
  console.log(`[sync-upstream] Running ${label}...`)
  const step = run(cmd, args)
  if (!step.ok) {
    abortClean()
    writeFileSync(
      '.sync-issue-body.md',
      [
        `Automated upstream sync from \`molly-ovo/dsh-workbuddy-oauth\` (${upstreamRef}) failed at step **${label}**.`,
        '',
        '### Upstream commits',
        '```',
        commits,
        '```',
        '',
        `### Failure output (${label})`,
        '```',
        step.output.slice(-3500),
        '```',
        '',
        '`main` was left untouched.',
      ].join('\n'),
    )
    setOutput('status', 'failed')
    process.exit(0)
  }
}

// 4. Bump patch version & rebuild so PLUGIN_VERSION in lib/ matches package.json.
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const nextVersion = bumpPatch(pkg.version)
pkg.version = nextVersion
writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`)

const finalBuild = run('pnpm', ['build'])
if (!finalBuild.ok) {
  abortClean()
  setOutput('status', 'failed')
  process.exit(1)
}

git('add', 'package.json', 'pnpm-lock.yaml', 'lib')
git('commit', '-m', `chore(sync): merge upstream ${upstreamRef} -> v${nextVersion}`)
git('tag', '-a', `v${nextVersion}`, '-m', `Release v${nextVersion} (upstream ${upstreamRef})`)

writeFileSync(
  '.sync-release-notes.md',
  [
    `## Upstream Sync (${upstreamRef})`,
    '',
    'Automatically merged upstream gateway & compatibility updates from [`molly-ovo/dsh-workbuddy-oauth`](https://github.com/molly-ovo/dsh-workbuddy-oauth) with all **DSH WorkBuddy Pro** enhancements preserved and verified.',
    '',
    '### Synced Upstream Commits',
    ...commits.split('\n').map((line) => `- ${line}`),
    '',
    '### Verification',
    '- `pnpm typecheck` passed',
    '- Full Vitest suite passed',
    '- Prebuilt `lib/` regenerated & verified',
    '',
    '### Upgrade',
    '```sh',
    'dsh plugin --profile web add github:mjyoke1111/dsh-workbuddy-pro',
    '```',
  ].join('\n'),
)

setOutput('status', 'synced')
setOutput('version', nextVersion)
console.log(`[sync-upstream] Ready to publish v${nextVersion}!`)
