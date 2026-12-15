#!/usr/bin/env node
// Reproducible BEFORE (pure TS/JS) vs AFTER (Rust N-API `wbpro-fast`) benchmark.
import { performance } from 'node:perf_hooks'
import {
  CREDIT_FLAG_MEASURED,
  CREDIT_FLAG_UNLIMITED,
  HEALTH_CODE,
  aggregatePoolQuotaFast,
  aggregatePoolQuotaJs,
  isNativeAccelActive,
  parseSseTelemetry,
  parseSseTelemetryJs,
  scoreCandidatesFast,
  scoreCandidatesJs,
} from '../lib/index.js'

if (!isNativeAccelActive()) {
  console.error('Native wbpro-fast addon not built. Run `pnpm run build:rust` first.')
  process.exit(1)
}

function bench(iters, fn) {
  fn()
  const times = []
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now()
    fn()
    times.push(performance.now() - t0)
  }
  times.sort((a, b) => a - b)
  return times[Math.floor(times.length / 2)]
}

const now = Date.UTC(2026, 11, 15, 12, 0, 0)
const day = 24 * 3_600_000

// 1. Multi-account candidate scoring: 2,000 accounts x 500 routing decisions (1,000,000 candidate evals)
const N_ACC = 2_000
const expiresAtMs = new Float64Array(N_ACC)
const creditsTotal = new Float64Array(N_ACC)
const creditsFlags = new Uint8Array(N_ACC)
const soonestExpiryMs = new Float64Array(N_ACC)
const blockedUntilMs = new Float64Array(N_ACC)
for (let i = 0; i < N_ACC; i++) {
  expiresAtMs[i] = now + 7 * day
  creditsTotal[i] = i % 9 === 0 ? 0 : 10 + (i % 500)
  creditsFlags[i] = i % 25 === 0 ? (CREDIT_FLAG_MEASURED | CREDIT_FLAG_UNLIMITED) : CREDIT_FLAG_MEASURED
  soonestExpiryMs[i] = now + (1 + (i % 30)) * day
  blockedUntilMs[i] = i % 5 === 0 ? now + 60_000 : 0
}
const scoreInput = {
  strategy: 'expire-first',
  nowMs: now,
  cursor: 0,
  isFreeModel: false,
  pinnedIdx: -1,
  sessionIdx: -1,
  expiresAtMs,
  creditsTotal,
  creditsFlags,
  soonestExpiryMs,
  blockedUntilMs,
}
const tScoreJs = bench(9, () => {
  for (let k = 0; k < 500; k++) {
    scoreInput.cursor = k
    scoreCandidatesJs(scoreInput)
  }
})
const tScoreRust = bench(9, () => {
  for (let k = 0; k < 500; k++) {
    scoreInput.cursor = k
    scoreCandidatesFast(scoreInput)
  }
})

// 2. SSE chunk & usage telemetry parsing (5,000 events, ~0.85 MB realistic response stream)
const sseLines = []
for (let i = 0; i < 4_998; i++) {
  const field = i % 3 === 0 ? 'reasoning_content' : 'content'
  sseLines.push(`data: {"id":"chatcmpl-bench","object":"chat.completion.chunk","model":"deepseek-v4.1","choices":[{"index":0,"delta":{"${field}":"token_${i} payload chunk text "},"finish_reason":null}]}\n`)
}
sseLines.push('data: {"id":"chatcmpl-bench","model":"deepseek-v4.1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":8192,"completion_tokens":3412,"total_tokens":11604,"completion_tokens_details":{"reasoning_tokens":1200},"prompt_tokens_details":{"cached_tokens":4096}}}\n')
sseLines.push('data: [DONE]\n')
const sseBuf = Buffer.from(sseLines.join('\n'), 'utf8')
const sseMb = (sseBuf.byteLength / (1024 * 1024)).toFixed(2)

const tSseJs = bench(11, () => parseSseTelemetryJs(sseBuf))
const tSseRust = bench(11, () => parseSseTelemetry(sseBuf))

// 3. Batch pool quota aggregation (50,000 account snapshots, Neumaier-compensated)
const N_Q = 50_000
const qEnabled = new Uint8Array(N_Q)
const qHealth = new Uint8Array(N_Q)
const qTotal = new Float64Array(N_Q)
const qFlags = new Uint8Array(N_Q)
const qExp = new Float64Array(N_Q)
const qCd = new Float64Array(N_Q)
for (let i = 0; i < N_Q; i++) {
  qEnabled[i] = i % 10 === 0 ? 0 : 1
  qHealth[i] = i % 10 === 0 ? HEALTH_CODE.disabled : i % 7 === 0 ? HEALTH_CODE.restricted : HEALTH_CODE.ready
  qTotal[i] = (i % 1000) * 0.37 + 1.25
  qFlags[i] = i % 50 === 0 ? (CREDIT_FLAG_MEASURED | CREDIT_FLAG_UNLIMITED) : CREDIT_FLAG_MEASURED
  qExp[i] = now + (1 + (i % 60)) * day
  qCd[i] = i % 4 === 0 ? now + 30_000 + i : 0
}
const qInput = { enabled: qEnabled, healthCode: qHealth, creditsTotal: qTotal, creditsFlags: qFlags, soonestExpiryMs: qExp, soonestCooldownMs: qCd, nowMs: now }
const tQuotaJs = bench(11, () => aggregatePoolQuotaJs(qInput))
const tQuotaRust = bench(11, () => aggregatePoolQuotaFast(qInput))

const rows = [
  { name: 'Candidate scoring (2,000 accts × 500 routes, expire-first)', before: tScoreJs, after: tScoreRust },
  { name: `SSE telemetry & usage parse (5,000 events, ${sseMb} MB)`, before: tSseJs, after: tSseRust },
  { name: 'Batch pool quota aggregation (50,000 accounts, Neumaier)', before: tQuotaJs, after: tQuotaRust },
]

console.log('\n=== dsh-workbuddy-pro Benchmark (Median ms, BEFORE Pure TS vs AFTER Rust N-API) ===')
for (const r of rows) {
  const speedup = r.before / r.after
  console.log(`${r.name}: BEFORE ${r.before.toFixed(2)} ms -> AFTER ${r.after.toFixed(2)} ms (${speedup.toFixed(2)}x)`)
}
