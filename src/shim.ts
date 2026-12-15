/**
 * Loopback OpenAI-compatible endpoint. The pi-ai provider points here; the
 * shim applies the WorkBuddy wire quirks (forced streaming, string
 * `tool_choice`, CLI-shaped headers) and forwards to the real upstream.
 * It binds 127.0.0.1 only and never serves another interface.
 *
 * Inbound hardening: the loopback bind alone is not a trust boundary (any
 * local process or a DNS-rebinding page can reach 127.0.0.1), so every
 * request must carry a loopback Host header, browser-sent Origins must be
 * loopback, chat POSTs must be application/json, and the Authorization
 * header must carry the shim's per-process shared secret. The plugin's
 * own client satisfies all four by construction; local attackers cannot
 * read the secret out of the plugin process's memory.
 *
 * @module dsh-workbuddy-oauth/shim
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { CredentialStore as WorkBuddyCredentialStore } from './store.ts'
import type { WorkBuddyCatalog } from './catalog.ts'
import { hostIsLoopback, originIsLoopback } from './loopback.ts'
import { mkdir, writeFile } from 'node:fs/promises'
import {
  demoteInstructionMessage,
  deriveConversationId,
  extractDisplayErrorMessage,
  isChannelBlock,
  prepareChatBody,
  WorkBuddyUpstreamClient,
  type UpstreamErrorKind,
} from './upstream.ts'
import { displayNameOf, stateFilePath, type WorkBuddyCredential } from './credentials.ts'
import { refreshCredential } from './refresh.ts'
import { rewriteChannelFingerprints } from './channel-rewrite.ts'
import { LOG_PREFIX } from './brand.ts'
import { scopeForKind, type CooldownReasonKind } from './scoped-cooldown.ts'
import type { RequestRoutingContext } from './pool-scheduler.ts'
import { createSseDoneTracker } from './native-accel.ts'

/**
 * How long an upstream failure parks an account out of selection.
 *
 * The two durations differ by an order of magnitude because the *cause* differs:
 *
 * - `hard_credit` means the account is out of credit. That does not clear in a
 *   minute — measured, the upstream answers `额度已用尽` and offers a top-up
 *   purchase link — so a short cooldown would put the account back in rotation
 *   and burn a failing request every interval. One hour is a compromise between
 *   "do not retry a dead account" and "notice automatically if credit returns";
 *   the user can also re-enable or sign in again explicitly.
 * - `soft_rate` means "too fast": the upstream's own limit resets on its own, so
 *   a short park is enough to stop the next request from hitting the same wall.
 * - `account_restricted` is the upstream refusing to serve this account at all
 *   (403 / code 11140). It is neither "pay" nor "slow down": the account is
 *   intact but blocked, and nothing the user can do here clears it. Half an hour
 *   keeps a restricted account out of rotation long enough to notice, without
 *   permanently writing it off — a lift on the upstream side is picked up on the
 *   next interval rather than at the next restart.
 *
 * `server` (5xx) is transient by nature, hence the shortest.
 */
export const FAILURE_COOLDOWN_MS: Readonly<
  Record<'hard_credit' | 'soft_rate' | 'server' | 'account_restricted', number>
> = {
  hard_credit: 60 * 60_000,
  soft_rate: 60_000,
  server: 10_000,
  account_restricted: 30 * 60_000,
}

/** Longest park a single failure may impose, however far ahead `resetAt` claims. */
export const QUOTA_COOLDOWN_MAX_MS = 26 * 60 * 60_000

/**
 * Fail the turn without calling upstream when every enabled account is parked
 * for longer than this for the requested model.
 */
export const POOL_PARKED_FAILFAST_MS = 5 * 60_000

/** Format an epoch instant locally plus a human-readable relative countdown. */
export function formatResetAt(untilMs: number, now: number = Date.now()): string {
  const totalMinutes = Math.max(0, Math.round((untilMs - now) / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  const wait = hours === 0 ? `${minutes}m` : `${hours}h ${String(minutes).padStart(2, '0')}m`
  const clock = new Date(untilMs).toLocaleString('en-AU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  return `${clock} (in ${wait})`
}

/**
 * The cooldown a failure class warrants, or `undefined` for classes that must
 * not park an account (`session_dead` is "sign in again", `not_found`/`client`
 * are request-shape problems that would fail identically on any account).
 *
 * When a `soft_rate` response carries `resetAtMs`, honours that instant bounded
 * between `FAILURE_COOLDOWN_MS.soft_rate` and {@link QUOTA_COOLDOWN_MAX_MS}.
 */
export function cooldownForKind(
  kind: UpstreamErrorKind,
  now: number = Date.now(),
  resetAtMs?: number,
): number | undefined {
  if (kind === 'soft_rate' && resetAtMs !== undefined && resetAtMs > now) {
    return Math.min(Math.max(resetAtMs, now + FAILURE_COOLDOWN_MS.soft_rate), now + QUOTA_COOLDOWN_MAX_MS)
  }
  const ms = kind === 'hard_credit' || kind === 'soft_rate' || kind === 'server' || kind === 'account_restricted'
    ? FAILURE_COOLDOWN_MS[kind]
    : undefined
  return ms === undefined ? undefined : now + ms
}

/**
 * How long an account whose *session* the upstream has revoked stays parked.
 *
 * `cooldownForKind` never parks `session_dead`, because a request-shaped 401
 * could be a transient hiccup. But when the refresh token is refused as well,
 * the account really cannot serve anything until the user signs in again — and
 * leaving it in rotation means every message retries a dead session before
 * rotating. Parking it briefly lets a multi-account pool fail over on the *same*
 * message instead of the next one; the user's re-login clears it (see
 * {@link clearCooldown} in the sign-in path).
 */
export const SESSION_DEAD_PARK_MS = 5 * 60_000

/**
 * How many accounts one request may try.
 *
 * Three, matching the size of a typical personal pool: the account that served
 * last plus two fallbacks. Each extra attempt is a full round trip with the same
 * 78 KB body, and every account-shaped class already parks the account it
 * failed on, so a fourth attempt would be looking at a pool that has just been
 * marked unusable. Exceeding it means the problem is not the account.
 */
/**
 * Maximum distinct accounts one request may try on account-shaped failures.
 *
 * Sized for multi-account pools (e.g. 7–8 accounts) while still bounded; the
 * failover loop exits immediately once no untried selectable account remains.
 */
export const MAX_ACCOUNT_ATTEMPTS = 8

/**
 * How long a channel-check rejection is remembered.
 *
 * The check reads the prompt text, and DSH's prompt is identical from turn to
 * turn, so re-sending the doomed attempt every message would double the upstream
 * request count and add a round trip to each one. Ten minutes is long enough to
 * cover an active conversation and short enough that a gateway change is picked
 * up on the next break rather than at the next restart.
 */
export const CHANNEL_BLOCK_MEMORY_MS = 10 * 60_000

/**
 * Environment variable that opts a *release* build into writing the failing
 * request body to disk.
 *
 * Off by default: the body is the user's own conversation, and a plugin that
 * silently archives prompts on every 400 would be doing something its user did
 * not ask for. Set it to any non-empty value when diagnosing a new gateway rule
 * (`DSH_WORKBUDDY_DUMP_REQUEST=1`), then unset it.
 */
export const DUMP_REQUEST_ENV = 'DSH_WORKBUDDY_DUMP_REQUEST'

/** Whether the operator asked for failing request bodies to be archived. */
function requestDumpEnabled(): boolean {
  const value = process.env[DUMP_REQUEST_ENV]
  return value !== undefined && value.trim() !== ''
}

/** Whether a response body is the gateway's HTML page rather than JSON. */
function isHtmlBody(text: string): boolean {
  return text.trimStart().startsWith('<')
}

/**
 * Describe an outbound chat body by shape alone, for failure logs.
 *
 * The fields chosen are the ones that decide which branch of the upstream
 * gateway answers: the top-level key set (an unknown or missing field is what
 * `11133` complains about), the message roles in order (a `developer` role is
 * what `11128` rejects on CN), and whether tools rode along. **No message text,
 * no tool schema and no user content is ever included** — this line is meant to
 * be pasteable into a public issue.
 *
 * @param bodyJson - the body as it is about to be sent.
 */
export function describeChatBody(bodyJson: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return `unparseable body, ${bodyJson.length} bytes`
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return `top-level ${Array.isArray(parsed) ? 'array' : typeof parsed}`
  }
  const body = parsed as Record<string, unknown>
  const messages = Array.isArray(body['messages']) ? body['messages'] as unknown[] : []
  const roles = messages.slice(0, 8).map((message) => {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return '?'
    return String((message as Record<string, unknown>)['role'])
  })
  const tools = Array.isArray(body['tools']) ? body['tools'].length : 0
  const model = typeof body['model'] === 'string' ? body['model'] : '(none)'
  return `${bodyJson.length} bytes, model=${model}, keys=[${Object.keys(body).sort().join(' ')}], `
    + `messages=${messages.length} roles=[${roles.join(' ')}${messages.length > 8 ? ' …' : ''}], tools=${tools}`
}

/**
 * Minimal logger surface the plugin context already provides.
 *
 * `info` exists so one line per chat request can report **which account served
 * it**. Selection behaviour (rotation, cooldown, session affinity) is otherwise
 * invisible: nothing about the response says which credential produced it, so
 * without this an operator cannot tell a working rotation from a stuck pool.
 */
export interface ShimLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

/** What the plugin needs from a running shim. */
export interface WorkBuddyShim {
  /** Resolves once the listener is up; rejects if listening failed. */
  ready: Promise<void>
  /** The shim origin, e.g. `http://127.0.0.1:39271`; valid after ready. */
  baseUrl(): string
  /**
   * The per-process shared secret the plugin's own client must carry as
   * `Authorization: Bearer <token>`. Lives only in memory; the adapter
   * resolves this instead of the upstream access token, because the shim
   * resolves the real credential itself via the store.
   */
  token(): string
  /** Stop serving and destroy open connections. */
  close(): Promise<void>
}

/** Telemetry callback fired once per completed chat request. */
export interface ShimRequestTelemetry {
  uid: string
  label: string
  region: WorkBuddyCredential['region']
  modelId: string
  isFreeModel: boolean
  ok: boolean
  kind?: UpstreamErrorKind
  atMs: number
}

/** Constructor dependencies. */
export interface WorkBuddyShimOptions {
  store: WorkBuddyCredentialStore
  client: Pick<WorkBuddyUpstreamClient, 'chatStream'>
  catalog: WorkBuddyCatalog
  logger?: ShimLogger
  /** Called after every chat attempt settles so telemetry & credit sync stay live. */
  onRequestComplete?: (event: ShimRequestTelemetry) => void
  /** Whether to send a deterministic `X-Conversation-ID` derived from `(uid, sessionKey)`. */
  useStableConversationId?: () => boolean
}

const REQUEST_BODY_LIMIT = 64 * 1024 * 1024

/** Chat-completion POSTs must carry a JSON body type (simple-request CSRF drops here). */
function isJsonContentType(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}

/** HTTP status each upstream failure class surfaces as. */
const KIND_STATUS: Readonly<Record<UpstreamErrorKind, number>> = {
  hard_credit: 402,
  soft_rate: 429,
  session_dead: 401,
  account_restricted: 403,
  not_found: 502,
  server: 502,
  client: 400,
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

function writeOpenAIError(res: ServerResponse, status: number, kind: string, message: string): void {
  writeJson(res, status, { error: { message, type: kind, code: kind } })
}

/** Read a request body with a size cap; over-limit bodies fail the request. */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > REQUEST_BODY_LIMIT) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * Start the loopback endpoint. Requests carry any bearer; the loopback bind
 * is the boundary, and the upstream credential comes from the store alone.
 */
export function createWorkBuddyShim(options: WorkBuddyShimOptions): WorkBuddyShim {
  const { store, client, catalog, onRequestComplete, useStableConversationId } = options
  const logger = options.logger

  // Per-process shared secret. Lives only in memory; the adapter resolves it
  // as the OpenAI apiKey, which pi-ai sends as `Authorization: Bearer ...`.
  // The shim never forwards it upstream — the real credential comes from the
  // store. A local attacker who can hit the port still cannot forge this.
  const SHARED_SECRET = randomBytes(32).toString('base64url')

  /**
   * Until when the channel check is assumed to reject instruction messages.
   *
   * Set when the gateway answers `400` / `11128`, cleared by the TTL rather than
   * by a success (a demoted request succeeding proves nothing about the original
   * shape). In-process and per-instance, so a restart re-probes from scratch.
   */
  let channelBlockedUntil = 0

  /** Constant-time bearer check; absent or mismatched bearers are rejected. */
  function bearerOk(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match === null) return false
    const presented = match[1] as string
    const expected = SHARED_SECRET
    const a = Buffer.from(presented)
    const b = Buffer.from(expected)
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })

  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })

  server.listen(0, '127.0.0.1')

  const baseUrl = (): string => {
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('workbuddy shim has no listening address')
    }
    return `http://127.0.0.1:${address.port}`
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // Inbound hardening: every request must name the loopback host, and
      // browser-sent origins must be loopback too. The plugin's own client
      // always satisfies both; DNS-rebinding pages and cross-origin POSTs
      // do not.
      if (!hostIsLoopback(req.headers.host)) {
        writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
        return
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
        return
      }
      if (!bearerOk(req)) {
        writeOpenAIError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer')
        return
      }
      const url = req.url ?? '/'
      if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
        writeJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'GET' && (url === '/v1/models' || url === '/v1/models/')) {
        writeJson(res, 200, {
          object: 'list',
          data: catalog.current().map(model => ({
            id: model.id,
            object: 'model',
            created: 0,
            owned_by: 'workbuddy',
          })),
        })
        return
      }
      if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/chat/completions/')) {
        await chatCompletions(req, res)
        return
      }
      writeOpenAIError(res, 404, 'not_found', `no such route: ${req.method} ${url}`)
    } catch (error: unknown) {
      if (!res.headersSent) {
        writeOpenAIError(res, 500, 'internal', String(error))
      } else {
        res.end()
      }
    }
  }

  /** Extract model id and free-tier flag from an outbound chat JSON body. */
  function routingContextFor(rawBody: string): RequestRoutingContext {
    let modelId: string | undefined
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>
      if (typeof parsed['model'] === 'string' && parsed['model'].trim() !== '') {
        modelId = parsed['model'].trim()
      }
    } catch {
      // Unparseable JSON falls through to upstream validation unchanged.
    }
    if (modelId === undefined) return {}
    const info = catalog.roster().find((m) => m.id === modelId)
      ?? catalog.fallback().find((m) => m.id === modelId)
    const isFreeModel = info?.billing?.free === true
    return { modelId, isFreeModel }
  }

  /** Record a failure using scoped cooldowns when available, else flat fallback. */
  function recordAccountFailure(
    uid: string,
    kind: CooldownReasonKind,
    untilMs: number,
    routing: RequestRoutingContext,
    detail?: string,
  ): void {
    if (kind === 'hard_credit') {
      store.noteCredits?.(uid, 0)
    }
    if (store.noteScopedFailure !== undefined) {
      const target = scopeForKind(kind, routing.modelId)
      store.noteScopedFailure({
        uid,
        scope: target.scope,
        ...(target.modelId === undefined ? {} : { modelId: target.modelId }),
        kind,
        untilMs,
        ...(detail === undefined ? {} : { detail }),
      })
    } else {
      store.noteFailure(uid, untilMs)
    }
  }

  /** Build optional conversation id option when stable ids are enabled. */
  function chatOptionsFor(uid: string, sessionKey: string | undefined): { conversationId?: string } | undefined {
    if (sessionKey === undefined || useStableConversationId?.() !== true) return undefined
    return { conversationId: deriveConversationId(uid, sessionKey) }
  }

  async function chatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isJsonContentType(req)) {
      writeOpenAIError(res, 415, 'unsupported_media_type', 'Content-Type must be application/json')
      return
    }
    const affinityHeader = req.headers['x-session-id']
    const sessionKey = typeof affinityHeader === 'string' && affinityHeader !== ''
      ? affinityHeader
      : undefined

    const raw = (await readBody(req)).toString('utf8')
    const routing = routingContextFor(raw)
    const prepared = prepareChatBody(raw)

    // Fail fast when every enabled account is parked for this model beyond a
    // transient rate limit (e.g. spent daily window or all accounts restricted).
    const poolParkedUntil = await store.earliestReadyAt?.(routing)
    if (poolParkedUntil !== undefined && poolParkedUntil - Date.now() > POOL_PARKED_FAILFAST_MS) {
      writeOpenAIError(
        res,
        429,
        'soft_rate',
        `workbuddy quota exhausted on every account; next window opens ${formatResetAt(poolParkedUntil)}`,
      )
      return
    }

    let credential
    try {
      credential = await store.resolve(sessionKey, { request: routing })
    } catch (error: unknown) {
      writeOpenAIError(res, 401, 'not_signed_in', String(error))
      return
    }

    const controller = new AbortController()
    req.on('close', () => controller.abort())
    let outbound = credential.region === 'cn' ? rewriteChannelFingerprints(prepared) : prepared
    if (Date.now() < channelBlockedUntil) outbound = demoteInstructionMessage(outbound)
    const attempted: string[] = [credential.uid]
    const parked = new Set<string>()
    let sessionParked = false
    let result = await client.chatStream(
      credential,
      outbound,
      controller.signal,
      chatOptionsFor(credential.uid, sessionKey),
    )

    if (!result.ok && result.status === 401 && credential.refreshToken !== '') {
      const outcome = await refreshCredential(credential.uid, {
        force: true,
        staleAccessToken: credential.accessToken,
      })
      if (outcome.status === 'failed') {
        logger?.warn(`${LOG_PREFIX}: refresh failed for uid=${credential.uid.slice(0, 8)}: ${outcome.reason}`)
        if (outcome.permanent === true) {
          recordAccountFailure(
            credential.uid,
            'session_dead',
            Date.now() + SESSION_DEAD_PARK_MS,
            routing,
            outcome.reason,
          )
          sessionParked = true
        }
      } else {
        credential = outcome.credential
        result = await client.chatStream(
          credential,
          outbound,
          controller.signal,
          chatOptionsFor(credential.uid, sessionKey),
        )
      }
    }

    if (!result.ok && result.status === 400 && isChannelBlock(result.message)) {
      channelBlockedUntil = Date.now() + CHANNEL_BLOCK_MEMORY_MS
      const demoted = demoteInstructionMessage(outbound)
      if (demoted !== outbound) {
        logger?.warn(`${LOG_PREFIX}: gateway blocked the system message (11128); retrying it as a user message`)
        outbound = demoted
        result = await client.chatStream(
          credential,
          outbound,
          controller.signal,
          chatOptionsFor(credential.uid, sessionKey),
        )
      }
    }

    while (!result.ok) {
      const kind = result.kind
      const accountShaped = kind === 'hard_credit'
        || kind === 'soft_rate'
        || kind === 'server'
        || kind === 'account_restricted'
        || (kind === 'session_dead' && sessionParked)
      if (!accountShaped || attempted.length >= MAX_ACCOUNT_ATTEMPTS) break

      const until = cooldownForKind(kind, Date.now(), result.resetAtMs)
      if (until !== undefined && kind !== 'session_dead') {
        recordAccountFailure(
          credential.uid,
          kind,
          until,
          routing,
          extractDisplayErrorMessage(result.message)?.slice(0, 120),
        )
        parked.add(credential.uid)
      }

      let next
      try {
        next = await store.resolve(sessionKey, { exclude: [...attempted], request: routing })
      } catch {
        break
      }
      if (attempted.includes(next.uid)) break

      attempted.push(next.uid)
      logger?.warn(
        `${LOG_PREFIX}: uid=${credential.uid.slice(0, 8)} ${kind}; `
        + `failing over to uid=${next.uid.slice(0, 8)} (attempt ${attempted.length}/${MAX_ACCOUNT_ATTEMPTS})`,
      )
      credential = next
      sessionParked = false
      result = await client.chatStream(
        credential,
        outbound,
        controller.signal,
        chatOptionsFor(credential.uid, sessionKey),
      )
    }

    logger?.info(
      `${LOG_PREFIX}: chat ${result.ok ? 'ok' : result.kind} via uid=${credential.uid.slice(0, 8)}`
      + `${routing.modelId === undefined ? '' : ` model=${routing.modelId}`}`
      + `${sessionKey === undefined ? ' (no session)' : ''}`,
    )

    onRequestComplete?.({
      uid: credential.uid,
      label: displayNameOf(credential),
      region: credential.region,
      modelId: routing.modelId ?? '(unknown)',
      isFreeModel: routing.isFreeModel === true,
      ok: result.ok,
      ...(result.ok ? {} : { kind: result.kind }),
      atMs: Date.now(),
    })

    if (!result.ok) {
      logger?.warn(
        `${LOG_PREFIX}: upstream ${result.status} ${result.kind}: ${result.message.slice(0, 600)}`,
      )
      logger?.warn(`${LOG_PREFIX}: request shape ${describeChatBody(outbound)}`)
      if (result.kind === 'client' && requestDumpEnabled()) {
        const dumpPath = stateFilePath('last-failed-request.json')
        try {
          await mkdir(stateFilePath('.'), { recursive: true })
          await writeFile(dumpPath, outbound, { mode: 0o600 })
          logger?.warn(`${LOG_PREFIX}: failed request body written to ${dumpPath}`)
        } catch {
          // A failed diagnostic must never mask the real failure.
        }
      }

      const until = cooldownForKind(result.kind, Date.now(), result.resetAtMs)
      if (
        until !== undefined
        && !parked.has(credential.uid)
        && (result.kind === 'hard_credit'
          || result.kind === 'soft_rate'
          || result.kind === 'server'
          || result.kind === 'account_restricted')
      ) {
        recordAccountFailure(
          credential.uid,
          result.kind,
          until,
          routing,
          extractDisplayErrorMessage(result.message)?.slice(0, 120),
        )
      }

      const preferLocale = credential.region === 'cn' ? 'zh' : 'en'
      const detail = result.kind === 'soft_rate' && result.resetAtMs !== undefined && result.resetAtMs > Date.now()
        ? `${extractDisplayErrorMessage(result.message, preferLocale) ?? 'quota exceeded'} (resets ${formatResetAt(result.resetAtMs)})`
        : extractDisplayErrorMessage(result.message, preferLocale)
          ?? (result.kind === 'session_dead' && isHtmlBody(result.message)
            ? 'Session invalidated upstream (the account may have signed in elsewhere). Please run /wb-login again.'
            : result.message.slice(0, 400))
      const statusNote = (result.status === 401 || result.status === 403) && result.kind !== 'session_dead'
        ? ''
        : ` (http ${result.status})`
      writeOpenAIError(
        res,
        KIND_STATUS[result.kind],
        result.kind,
        `workbuddy upstream ${result.kind}${statusNote}: ${detail}`,
      )
      return
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const doneTracker = createSseDoneTracker()
    const body = Readable.fromWeb(result.response.body as Parameters<typeof Readable.fromWeb>[0])
    const onClientClose = (): void => {
      if (!body.destroyed) body.destroy()
    }
    req.once('close', onClientClose)
    body.on('data', (chunk: Buffer) => {
      doneTracker.feed(chunk)
    })
    body.on('end', () => {
      req.off('close', onClientClose)
    })
    body.on('error', (error: unknown) => {
      req.off('close', onClientClose)
      logger?.warn('dsh-workbuddy-oauth: upstream stream failed mid-flight', error)
      if (!doneTracker.sawDone() && res.writable && !res.writableEnded && !res.destroyed) {
        res.end('data: [DONE]\n\n')
      }
    })
    body.pipe(res)
  }

  return {
    ready,
    baseUrl,
    token: () => SHARED_SECRET,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(() => resolve())
      server.closeAllConnections()
      server.once('error', reject)
    }),
  }
}
