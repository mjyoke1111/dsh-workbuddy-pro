import { createRequire } from "node:module";
import z from "@deepseek-ai/schemastery";
import { resolveImageAttachmentAccess, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { withFileLock, writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
//#region src/identity.ts
/**
* Default desktop-app version claimed for the domestic region.
*
* A claim, not a measurement: the upstream has not been observed to branch on
* the specific value, only on the User-Agent being app-shaped rather than
* CLI-shaped. Kept equal to the reference implementation's constant so the
* outbound fingerprint matches what has been running in practice.
*/
const DEFAULT_CN_APP_VERSION = "5.5.6";
/** Default desktop-app version for the international region. */
const DEFAULT_GLOBAL_APP_VERSION = "5.5.2";
/**
* Whether a value is a version that may reach a header.
*
* Tolerates a prerelease suffix (`2.137.1-rc.1`); anything containing
* whitespace, CR or LF never passes, because the value is interpolated into an
* HTTP header and a newline there is a header-injection vector.
*/
function validVersion(value) {
	return typeof value === "string" && /^\d{1,6}(?:\.\d{1,6}){1,3}(?:-[0-9A-Za-z.]+)?$/u.test(value);
}
/**
* The version to claim for one region, honouring configuration and validating
* it.
*
* An invalid configured value is **rejected, not coerced** — silently sending
* the default when the user asked for something else would hide their typo
* behind a request that appears to work.
*
* @throws Error - the configured version is not header-safe.
*/
function resolveAppVersion(region, config = {}) {
	const configured = config.appVersion;
	if (configured !== void 0 && configured !== "") {
		if (!validVersion(configured)) throw new Error(`Configured appVersion is not header-safe: ${JSON.stringify(configured)} (expected e.g. 5.5.6)`);
		return configured;
	}
	return region === "global" ? DEFAULT_GLOBAL_APP_VERSION : DEFAULT_CN_APP_VERSION;
}
/**
* Resolve the full chat identity for one region.
*
* Never throws on a bad CLI version — an unusable optional token is dropped
* rather than failing the request, because the `CLI/…` segment is optional to
* the upstream while a failed message is not recoverable.
*
* @throws Error - the app version itself is unusable.
*/
function resolveChatIdentity(region, config = {}) {
	const clientVersion = resolveAppVersion(region, config);
	const cliVersion = config.cliVersion;
	if (cliVersion !== void 0 && cliVersion !== "" && validVersion(cliVersion)) return {
		clientVersion,
		cliVersion
	};
	return { clientVersion };
}
/**
* The identity every failure path converges on.
*
* Present so a caller missing its configuration still sends an app-shaped
* request rather than the CLI shape, which would fetch a different model
* roster.
*/
function fallbackChatIdentity(region) {
	return { clientVersion: region === "global" ? DEFAULT_GLOBAL_APP_VERSION : DEFAULT_CN_APP_VERSION };
}
/**
* Build the chat User-Agent for one region.
*
* @throws Error - either version is unusable; see {@link validVersion}.
*/
function chatUserAgent(identity, region) {
	if (!validVersion(identity.clientVersion)) throw new Error(`Invalid chat User-Agent version: ${JSON.stringify(identity.clientVersion)}`);
	if (identity.cliVersion !== void 0 && !validVersion(identity.cliVersion)) throw new Error(`Invalid chat User-Agent CLI version: ${JSON.stringify(identity.cliVersion)}`);
	const product = region === "global" ? "WorkBuddy AI" : "WorkBuddy";
	const parts = [`WorkBuddy/${identity.clientVersion}`, `${product}/${identity.clientVersion}`];
	if (identity.cliVersion !== void 0) parts.push(`CLI/${identity.cliVersion}`);
	return parts.join(" ");
}
function appUserAgent(version) {
	if (!validVersion(version)) throw new Error(`Invalid catalog User-Agent version: ${JSON.stringify(version)}`);
	return `WorkBuddyAI/${version}`;
}
//#endregion
//#region src/region.ts
/**
* Endpoint table.
*
* CN's `base` and `origin` are different domains on purpose — the upstream
* validates `Origin` against the web site while serving the API from the
* copilot host. Do not "tidy" these into one value. `loginBase` is a third host
* for the same reason; see {@link RegionEndpoints.loginBase}.
*/
function regionEndpoints(region, locale = "en") {
	return region === "global" ? {
		base: "https://www.workbuddy.ai",
		origin: "https://www.workbuddy.ai",
		loginBase: "https://www.workbuddy.ai",
		label: locale === "zh" ? "WorkBuddy Pro AI (国际版)" : "WorkBuddy Pro (Global)"
	} : {
		base: "https://copilot.tencent.com",
		origin: "https://www.codebuddy.cn",
		loginBase: "https://www.workbuddy.cn",
		label: locale === "zh" ? "WorkBuddy Pro (国内版)" : "WorkBuddy Pro (China)"
	};
}
/**
* Infer the region from a credential's `domain` field.
*
* The upstream returns a bare domain (e.g. `workbuddy.ai`), so this matches on
* the suffix rather than equality.
*
* @param domain - Domain reported by the upstream credential.
* @returns The region that domain belongs to; defaults to `cn`.
*/
function regionOfDomain(domain) {
	const normalized = domain.trim().toLowerCase();
	return normalized === "workbuddy.ai" || normalized.endsWith(".workbuddy.ai") ? "global" : "cn";
}
/** Both regions, for iteration in status output. */
const ALL_REGIONS = ["cn", "global"];
//#endregion
//#region src/probe.ts
/**
* The reasoning-effort probe: decide whether a model's `reasoning_effort`
* parameter is actually validated, and if so which canonical values it accepts.
*
* Implements `docs/reasoning-effort-probe-plan.md` §4. The order matters and is
* not an optimization:
*
* 1. **Baseline** (no `reasoning_effort`) proves the model, credential, and
*    request shape work at all, so a later rejection can be attributed.
* 2. **Sentinel** (a fresh random, impossible-to-collide value) answers the one
*    question a per-level sweep cannot: does the upstream validate the field?
*    A model that accepts the sentinel answers 200 to *everything*, so its
*    per-level results would be uniformly false positives.
* 3. **Levels**, only after the sentinel was refused.
*
* The result is an observation, never a capability claim. Even a fully
* successful sweep means "the upstream accepted these spellings", not "these
* spellings change how the model thinks".
*
* @module dsh-workbuddy-oauth/probe
*/
/**
* The canonical values a probe tests, in a fixed order.
*
* `minimal` is absent: it appears in no upstream vocabulary. `off` is absent
* by policy — disabling thinking is a separate capability the upstream must
* declare through `canDisableThinking`, never something probing may infer.
*/
const PROBE_EFFORT_CANDIDATES = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** Prompt body used by every probe request; carries nothing user-specific. */
const PROBE_PROMPT = "ping";
/** Default sentinel: unmistakably non-canonical, different on every call. */
function randomSentinel() {
	return `probe_sentinel_${randomBytes(12).toString("hex")}`;
}
/**
* The upstream's "this effort value is not supported" codes, per region, as
* measured on each live endpoint. The sets stay separate so a code only ever
* widens detection for the endpoint it was measured on.
*
* - `invalid_reasoning_effort` — the China endpoint, measured 2026-09-11
*   (plan §4.2). Kept for `global` too as the spelling already in the wild.
* - `model_param_invalid` — the global endpoint, measured 2026-10-01. A
*   non-canonical value is answered `400` / `11133` with this code, which names
*   no field (`extError.param` is empty) rather than naming the effort.
*
* A generic code is readable here only because the baseline step has already
* proved the *same* request without `reasoning_effort` succeeds, leaving the
* sentinel as the only difference between the two attempts. Both endpoints used
* to answer with a *specific* code and now answer with a generic one, so that
* baseline check is load-bearing rather than defensive.
*
* Neither is a permanent protocol promise: anything unrecognized still degrades
* to `unknown` rather than to a capability conclusion.
*/
const INVALID_EFFORT_CODES = {
	cn: /* @__PURE__ */ new Set([
		"invalid_reasoning_effort",
		"invalid_request_error",
		"invalid_parameter_value"
	]),
	global: /* @__PURE__ */ new Set([
		"invalid_reasoning_effort",
		"model_param_invalid",
		"invalid_request_error",
		"invalid_parameter_value"
	])
};
/** Whether an attempt is an attributable rejection of the effort value. */
function isEffortRejection(attempt, region) {
	const codes = INVALID_EFFORT_CODES[region];
	return attempt.status === 400 && attempt.errorCode !== void 0 && codes.has(attempt.errorCode);
}
/** Whether an attempt shows the upstream accepted the request and streamed. */
function isAcceptance(attempt) {
	return attempt.status === 200 && attempt.streamed;
}
/** Why an attempt ended in `unknown`, phrased for a log line. */
function unknownReason(stage, attempt) {
	const code = attempt.errorCode === void 0 ? "" : ` (${attempt.errorCode})`;
	const detail = attempt.detail === void 0 ? "" : `: ${attempt.detail}`;
	return `${stage} status ${attempt.status}${code}${detail}`;
}
/**
* Probe one model.
*
* `options.candidates` exists so tests can shorten the sweep; production always
* uses {@link PROBE_EFFORT_CANDIDATES}. `options.region` selects which
* endpoint's rejection vocabulary is read; it defaults to `cn`, matching the
* China app that was the first target.
*/
async function probeModel(options) {
	const sentinel = options.sentinel ?? randomSentinel;
	const candidates = options.candidates ?? PROBE_EFFORT_CANDIDATES;
	const timeoutMs = options.timeoutMs ?? 3e4;
	const region = options.region ?? "cn";
	let requests = 0;
	const attempt = async (effort) => {
		requests += 1;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			return await options.send(effort, controller.signal);
		} catch (error) {
			return {
				status: 0,
				streamed: false,
				detail: `transport error: ${String(error)}`
			};
		} finally {
			clearTimeout(timer);
		}
	};
	const baseline = await attempt(void 0);
	if (!isAcceptance(baseline)) return {
		validation: "unknown",
		efforts: [],
		requests,
		reason: unknownReason("baseline", baseline)
	};
	const sentinelAttempt = await attempt(sentinel());
	if (isAcceptance(sentinelAttempt)) return {
		validation: "non-validating",
		efforts: [],
		requests
	};
	if (!isEffortRejection(sentinelAttempt, region)) return {
		validation: "unknown",
		efforts: [],
		requests,
		reason: unknownReason("sentinel", sentinelAttempt)
	};
	const accepted = [];
	for (const effort of candidates) {
		const levelAttempt = await attempt(effort);
		if (isAcceptance(levelAttempt)) {
			accepted.push(effort);
			continue;
		}
		if (isEffortRejection(levelAttempt, region)) continue;
		return {
			validation: "unknown",
			efforts: [],
			requests,
			reason: unknownReason(`level ${effort}`, levelAttempt)
		};
	}
	return {
		validation: "validating",
		efforts: accepted,
		requests
	};
}
//#endregion
//#region src/upstream.ts
/**
* WorkBuddy (CodeBuddy / copilot.tencent.com) upstream client: chat streaming,
* model catalog, and credit balance.
*
* The wire behavior is ported from `dsh-workbuddy-connect` (MIT), itself ported
* from Sliverkiss/workbuddy2api (MIT), whose Go implementation is battle-tested
* against the real endpoint. The differences from connect are confined to the
* seams: this client takes its credential from {@link ./credentials.ts}
* (obtained by this plugin's own OAuth flow) and its outbound identity from
* configuration ({@link ./identity.ts}) rather than from an installed desktop
* app.
*
* @module dsh-workbuddy-oauth/upstream
*/
const CN_CHAT_BASE = "https://copilot.tencent.com";
const CN_BILLING_BASE = "https://www.codebuddy.cn";
const GLOBAL_BASE = "https://www.workbuddy.ai";
/**
* Display name for the single synthetic row the enterprise endpoint produces.
*
* The endpoint reports one cycle quota, not the personal endpoint's list of
* named packages, so the card's "by package" table has exactly one row.
*/
const enterprisePackageName = "enterprise";
/**
* Field names and value types of a response document, for diagnostics.
*
* Names and `typeof` only. This string ends up in the status route and then in
* the browser, and the response describes the account's own usage; the values
* themselves must never travel. Only the document and its `data` member are
* described, so the output stays small.
*/
function describeShape(document) {
	if (typeof document !== "object" || document === null || Array.isArray(document)) return typeof document;
	const record = document;
	const at = (source) => {
		const keys = Object.keys(source).slice(0, 24);
		return keys.length === 0 ? "(empty)" : keys.map((key) => `${key}:${typeof source[key]}`).join(", ");
	};
	const top = `top-level { ${at(record)} }`;
	const data = record["data"];
	if (typeof data !== "object" || data === null || Array.isArray(data)) return top;
	return `${top}; data { ${at(data)} }`;
}
/** Shared CLI-form User-Agent for refresh and the CN catalog; chat and probe present the configured identity (see ./identity.ts). */
const CLIENT_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
const JSON_TIMEOUT_MS = 3e4;
const ERROR_BODY_LIMIT = 4096;
/**
* Insufficient-credit markers, ASCII lowercase plus the original Chinese.
*
* Measured 2026-09-30 on a genuinely exhausted CN account: the upstream answers
* **HTTP 429** with `{"error":{"data":{"code":14018,"msg":"额度已用尽，…购买加量包…"}}}`
* — not a 402, and the wording is 「额度**已**用尽」, which the earlier list
* (「额度用尽」) did not match, so exhaustion was being classified as `soft_rate`
* (transient rate limiting) instead of `hard_credit` (out of credit). Both the
* marker set and the classification order account for that.
*/
const HARD_CREDIT_MARKERS = [
	"insufficient credit",
	"no credit",
	"credit exhausted",
	"credits exhausted",
	"out of credit",
	"quota exceeded",
	"quota exhaust",
	"payment required",
	"credit not enough",
	"not enough credit",
	"额度已用尽",
	"额度已用完",
	"额度用尽",
	"额度不足",
	"额度已不足",
	"积分不足",
	"积分已用完",
	"积分用完",
	"余额不足",
	"没有积分"
];
/**
* Upstream business codes that mean "out of credit" whatever the HTTP status.
*
* `14018` is the measured exhaustion code ("额度已用尽"). It travels inside a
* nested `error.data.code`, so it is matched against the body text like the
* markers rather than parsed out — the body is already the classifier's input.
*/
const HARD_CREDIT_CODES = ["14018"];
/** The concrete effort spellings WorkBuddy exposes on the wire. */
const EFFORT_VALUES = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** Promotional badge keys the upstream tags carry, minus their color suffix. */
const BADGE_PREFIX = "badge:";
/** Parse the upstream `reasoning` object into {@link WorkBuddyModelReasoning}. */
function resolveUpstreamReasoning(wrapped) {
	const supports = wrapped["supportsReasoning"] === true;
	const onlyReasoning = wrapped["onlyReasoning"] === true;
	const rawReasoning = wrapped["reasoning"];
	let supportedEfforts;
	let defaultEffort;
	let canDisableThinking = true;
	if (typeof rawReasoning === "object" && rawReasoning !== null && !Array.isArray(rawReasoning)) {
		const reasoning = rawReasoning;
		const rawEfforts = reasoning["supportedEfforts"];
		if (Array.isArray(rawEfforts)) {
			const efforts = rawEfforts.filter((value) => typeof value === "string" && EFFORT_VALUES.includes(value));
			if (efforts.length > 0) supportedEfforts = efforts;
		}
		if (typeof reasoning["defaultEffort"] === "string" && EFFORT_VALUES.includes(reasoning["defaultEffort"])) defaultEffort = reasoning["defaultEffort"];
		else if (typeof reasoning["effort"] === "string" && EFFORT_VALUES.includes(reasoning["effort"])) defaultEffort = reasoning["effort"];
		canDisableThinking = reasoning["canDisableThinking"] === true;
	}
	return { reasoning: {
		supports,
		onlyReasoning,
		...supportedEfforts === void 0 ? {} : { supportedEfforts },
		...defaultEffort === void 0 ? {} : { defaultEffort },
		canDisableThinking
	} };
}
/**
* Reduce an upstream credits string to its language-neutral display form.
*
* The host LLM seam carries this text to the browser, and the host has no
* locale service — whatever string is produced here is shown verbatim in every
* UI language. The upstream is inconsistent in a way that matters: some catalog
* rows report a bare multiplier (`x0.79`) and others append a unit word
* (`x0.79 credits`), and the unit word would pin the display to English.
* Dropping a trailing `credits` (case-insensitive, singular or plural) yields
* the one spelling that reads identically in every language.
*
* @param credits - raw upstream credits string, e.g. `"x0.79 credits"`.
* @returns the bare multiplier, or undefined when nothing displayable remains.
*/
function normalizeCredits(credits) {
	if (credits === void 0) return void 0;
	const trimmed = credits.trim();
	if (trimmed === "") return void 0;
	if (/^credits?$/iu.test(trimmed)) return void 0;
	const bare = trimmed.replace(/\s+credits?$/iu, "").trim();
	return bare === "" ? void 0 : bare;
}
/**
* Parse the upstream `tags` / `credits` fields into billing metadata.
*
* @param wrapped - one catalog row.
* @param extraTags - badge tags recovered from another document, merged in
* after the row's own. The `/v3/config` product document carries the roster
* but no `badge:*` tags; those live only in the console catalog, so the CN
* refresh reads both and joins them here (see `fetchPromoBadges`).
*/
function resolveUpstreamBilling(wrapped, extraTags) {
	const rawCredits = wrapped["credits"];
	const credits = typeof rawCredits === "string" && rawCredits.trim() !== "" ? rawCredits.trim() : void 0;
	const badges = [];
	const rawTags = [...Array.isArray(wrapped["tags"]) ? wrapped["tags"] : [], ...extraTags ?? []];
	for (const tag of rawTags) {
		if (typeof tag !== "string") continue;
		if (!tag.toLowerCase().startsWith(BADGE_PREFIX)) continue;
		const label = tag.slice(6).split(":")[0] ?? tag.slice(6);
		if (label !== "" && !badges.includes(label)) badges.push(label);
	}
	const multiplier = normalizeCredits(credits);
	const free = multiplier !== void 0 && /^x?0\.0+$/u.test(multiplier);
	return { billing: {
		...credits === void 0 ? {} : { credits },
		...badges.length === 0 ? {} : { badges },
		free
	} };
}
/** Session-invalidation markers that mean "sign in again in the WorkBuddy app". */
const SESSION_DEAD_MARKERS = ["Offline user session not found", "12153"];
/**
* Business code for "this account is restricted", answered as HTTP 403.
*
* Measured by a contributor against a restricted CN account (PR #3, 2026-10-27):
* `403` + `code 11140`. The account is not out of credit and its session is
* still valid — the upstream simply refuses to serve it. Nothing a retry can fix,
* but another signed-in account can serve the same request, so the class exists
* to let the shim fail over instead of leaving a conversation pinned to it.
*
* The message markers are a hedge for the day the code moves: the observable
* sentence is 「账号已被限制」 in the same body. They are deliberately few and
* narrow — a marker that also matches ordinary business errors would park a
* healthy account for half an hour.
*/
const ACCOUNT_RESTRICTED_CODE = "11140";
const ACCOUNT_RESTRICTED_MARKERS = [
	"账号已被限制",
	"账号被限制",
	"账号已被禁用",
	"account restricted"
];
/**
* The instant a rate window reopens, as stated by the upstream.
*
* A spent free daily window answers 429 with `{"data":{"resetAt":…}}` hours
* ahead. Accepts 9–10 digit seconds or 11–13 digit milliseconds.
*/
function dailyWindowResetAtMs(body) {
	const match = /"resetAt"\s*:\s*(\d{9,13})/.exec(body);
	if (match === null) return void 0;
	const raw = Number(match[1]);
	if (!Number.isFinite(raw) || raw <= 0) return void 0;
	return raw < 1e11 ? raw * 1e3 : raw;
}
/**
* Parse an upstream billing expiry timestamp (`DeductionEndTime` epoch ms/s or
* `"YYYY-MM-DD HH:MM:SS"` UTC+8 / ISO string).
*/
function parsePackExpiryMs(account) {
	for (const key of [
		"DeductionEndTime",
		"PackageEndTime",
		"CycleEndTime"
	]) {
		const raw = account[key];
		if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
			const ms = raw < 1e11 ? raw * 1e3 : raw;
			if (ms > 0xe8d4a51000 && ms < 41024448e5) return ms;
		}
		if (typeof raw === "string" && raw.trim() !== "" && !raw.startsWith("9999")) {
			const trimmed = raw.trim();
			const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed) ? `${trimmed.replace(" ", "T")}+08:00` : trimmed;
			const parsed = Date.parse(normalized);
			if (Number.isFinite(parsed) && parsed > 0xe8d4a51000 && parsed < 41024448e5) return parsed;
		}
	}
}
/**
* Derive a deterministic UUIDv4-shaped `X-Conversation-ID` for `(uid, sessionKey)`.
*
* Keeps multi-turn turns on the same account inside one logical conversation
* while giving failover to another account a distinct conversation id.
*/
function deriveConversationId(uid, sessionKey) {
	const bytes = createHash("sha256").update(`wbpro:conv:${uid}:${sessionKey}`, "utf8").digest();
	bytes[6] = (bytes[6] ?? 0) & 15 | 64;
	bytes[8] = (bytes[8] ?? 0) & 63 | 128;
	const hex = bytes.subarray(0, 16).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
/**
* Classify an upstream failure from its HTTP status and body excerpt.
*
* **Credit is checked before the status-code fallbacks, deliberately.** The
* upstream reports an exhausted account as HTTP 429 with code 14018, and 429
* otherwise means rate limiting — but "no credit" is permanent until the user
* pays, while "slow down" clears on its own. Treating the former as the latter
* makes the pool retry a dead account forever. The body markers are therefore
* consulted for every status, not only after 402.
*/
function classifyUpstreamError(status, body) {
	if (status === 402) return "hard_credit";
	if (status === 401) return "session_dead";
	const lower = body.toLowerCase();
	for (const marker of HARD_CREDIT_MARKERS) if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return "hard_credit";
	for (const code of HARD_CREDIT_CODES) if (body.includes(code)) return "hard_credit";
	for (const marker of SESSION_DEAD_MARKERS) if (body.includes(marker)) return "session_dead";
	if (status === 403 && (body.includes(ACCOUNT_RESTRICTED_CODE) || ACCOUNT_RESTRICTED_MARKERS.some((marker) => lower.includes(marker.toLowerCase())))) return "account_restricted";
	if (status === 429) return "soft_rate";
	if (status === 404) return "not_found";
	if (status >= 500) return "server";
	if (status >= 400) return "client";
	return "client";
}
/**
* Extract a user-facing error message from an upstream JSON response body.
* Prefers `displayMsg[preferLocale]` (`en` by default for international users),
* falling back to the alternate locale and then `msg`.
*/
function extractDisplayErrorMessage(body, preferLocale = "en") {
	const trimmed = body.trim();
	if (!trimmed.startsWith("{")) return void 0;
	try {
		const parsed = JSON.parse(trimmed);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
		const obj = parsed;
		const displayMsg = obj["displayMsg"];
		if (typeof displayMsg === "object" && displayMsg !== null && !Array.isArray(displayMsg)) {
			const localized = displayMsg;
			const order = preferLocale === "zh" ? ["zh", "en"] : ["en", "zh"];
			for (const lang of order) if (typeof localized[lang] === "string" && localized[lang].trim() !== "") return localized[lang].trim();
		}
		if (typeof obj["msg"] === "string" && obj["msg"].trim() !== "") return obj["msg"].trim();
	} catch {}
}
/**
* Region for a login domain.
*
* Kept as a thin local alias so the ported call sites stay unchanged; the
* definition lives in {@link ./region.ts} so the plugin has exactly one
* domain-to-region rule.
*/
function regionOf(domain) {
	return regionOfDomain(domain);
}
function chatBase(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_CHAT_BASE;
}
function billingBase(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}
function originReferer(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}
/** Headers every upstream request shares. */
function commonHeaders(credential) {
	return {
		"Accept": "application/json, text/plain, */*",
		"X-Requested-With": "XMLHttpRequest",
		"Origin": originReferer(credential),
		"Referer": `${originReferer(credential)}/`,
		"User-Agent": CLIENT_UA
	};
}
/**
* The conversation-channel trio the chat endpoint requires.
*
* Since 2026-10-16 the gateway answers a chat request that omits all three with
* `400` / `code 11128` / `msg: "conversation id missing"`. The official desktop
* client sends the trio on chat and speech alike, and the CN gateway was
* measured accepting it with and without — so both regions carry it and the two
* paths cannot drift.
*
* A fresh UUID per request is enough: the upstream keeps no history keyed by
* the id (measured by the upstream project — two calls sharing one id, the
* second carrying only `system` + `user`, still answered "I don't know"), so the
* trio marks the channel rather than carrying conversation state. Fresh ids also
* keep concurrent sub-agents off one shared conversation.
*/
function conversationHeaders(conversationId) {
	return {
		"X-Conversation-ID": conversationId !== void 0 && conversationId !== "" ? conversationId : randomUUID(),
		"X-Conversation-Request-ID": randomUUID(),
		"X-Conversation-Message-ID": randomUUID()
	};
}
/**
* Chat request headers, including the X-No-* conventions the official CLI uses.
*
* `userAgent` and `clientVersion` carry the same resolved desktop identity for
* chat and probe requests. Refresh shares `commonHeaders` but never this
* override, so the two paths cannot drift into each other.
*/
function chatHeaders(credential, userAgent, clientVersion, conversationId) {
	return {
		...commonHeaders(credential),
		"User-Agent": userAgent,
		"Content-Type": "application/json",
		...credential.uid === "" ? { "X-No-User-Id": "1" } : { "X-User-Id": credential.uid },
		...credential.enterpriseId === void 0 || credential.enterpriseId === "" ? { "X-No-Enterprise-Id": "1" } : { "X-Enterprise-Id": credential.enterpriseId },
		...credential.domain === "" ? { "X-No-Department-Info": "1" } : { "X-Domain": credential.domain },
		"X-IDE-Type": "WorkBuddy",
		"X-IDE-Name": "WorkBuddy",
		"X-IDE-Version": clientVersion,
		"X-Product": "SaaS",
		...conversationHeaders(conversationId)
	};
}
/** Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else. */
function refreshHeaders$1(credential) {
	const headers = {
		...commonHeaders(credential),
		"X-Refresh-Token": credential.refreshToken,
		"X-Auth-Refresh-Source": "workbuddy"
	};
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") headers["X-Enterprise-Id"] = credential.enterpriseId;
	return headers;
}
/** Billing request headers. */
function billingHeaders(credential) {
	const headers = {
		"Authorization": `Bearer ${credential.accessToken}`,
		"Accept": "application/json",
		"Content-Type": "application/json"
	};
	if (credential.uid !== "") headers["X-User-Id"] = credential.uid;
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") {
		headers["X-Enterprise-Id"] = credential.enterpriseId;
		headers["X-Tenant-Id"] = credential.enterpriseId;
	}
	if (credential.domain !== "") headers["X-Domain"] = credential.domain;
	return headers;
}
/**
* Whether a rejected body is the gateway's *channel* check rather than a
* malformed request.
*
* Measured 2026-11-13: the CN gateway answers `400` / `11128` /
* 「请求被拦截，请重新发送」 for a chat whose **system message** matches a
* literal blocklist of known third-party harness prompts — the sentence pair
* has to match, since each half alone is accepted. The same body sent to the
* international endpoint is answered `200`, and the identical text in a `user`
* message passes on CN as well, so this is a scan of the instruction message
* rather than of the request as a whole.
*
* `retry_policy.retry: false` in the body means the upstream does not want it
* retried as-is; callers recover by changing the shape instead.
*/
function isChannelBlock(body) {
	return body.includes("11128") || body.includes("Illegal API invocation") || body.includes("请求被拦截");
}
/**
* Re-issue the instruction message as a `user` message.
*
* The recovery for {@link isChannelBlock}: the blocklist only reads `system`,
* so the very same text is accepted one role over. Applied **only after the
* gateway has rejected the request**, never pre-emptively — a prompt that the
* gateway accepts keeps its system role, so instruction authority is untouched
* for everyone else.
*
* Content is moved verbatim, in place, so the model sees the same bytes in the
* same order; only the role changes. Returns the input unchanged when there is
* no instruction message to demote, or when the body is not a JSON object —
* the caller treats "unchanged" as "nothing more to try".
*
* @param source - the request body that was just rejected.
*/
function demoteInstructionMessage(source) {
	let body;
	try {
		body = JSON.parse(source);
	} catch {
		return source;
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return source;
	const messages = body["messages"];
	if (!Array.isArray(messages)) return source;
	let changed = false;
	for (const message of messages) {
		if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
		const wrapped = message;
		const content = wrapped["content"];
		if (!(content === void 0 || content === null || content === "" || Array.isArray(content) && content.length === 0) && (wrapped["role"] === "system" || wrapped["role"] === "developer")) {
			wrapped["role"] = "user";
			changed = true;
		}
	}
	return changed ? JSON.stringify(body) : source;
}
/**
* Normalize an OpenAI chat-completions body for the WorkBuddy upstream:
* force `stream: true` (the upstream rejects non-streaming), flatten
* `tool_choice` (the upstream's field is a string; object forms return 400),
* and rewrite `developer` messages as `system`.
*
* The `developer` rewrite is load-bearing: pi-ai emits the system prompt as
* `role: "developer"` (the OpenAI convention it adopted), but the WorkBuddy
* upstream rejects that role with HTTP 400 code 11128 ("Illegal API
* invocation from an unapproved channel"). Rewriting to `system` is the
* compatible spelling the upstream accepts.
*/
function prepareChatBody(source) {
	let body;
	try {
		body = JSON.parse(source);
	} catch {
		return source;
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return source;
	const obj = body;
	obj["stream"] = true;
	normalizeDeveloperRole(obj);
	normalizeToolChoice(obj);
	return JSON.stringify(obj);
}
/** Rewrite `role: "developer"` messages to `role: "system"` (upstream rejects developer). */
function normalizeDeveloperRole(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return;
	for (const message of messages) {
		if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
		const wrapped = message;
		if (wrapped["role"] === "developer") wrapped["role"] = "system";
	}
}
/** Rewrite OpenAI `tool_choice` spellings into the upstream's string form. */
function normalizeToolChoice(obj) {
	const suppress = () => {
		delete obj["tools"];
		delete obj["functions"];
	};
	if (!("tool_choice" in obj)) return;
	const choice = obj["tool_choice"];
	if (typeof choice === "string") {
		if (choice.trim().toLowerCase() === "none") {
			delete obj["tool_choice"];
			suppress();
		}
		return;
	}
	if (typeof choice === "object" && choice !== null && !Array.isArray(choice)) {
		const wrapped = choice;
		const type = typeof wrapped["type"] === "string" ? wrapped["type"].trim().toLowerCase() : "";
		if (type === "none") {
			delete obj["tool_choice"];
			suppress();
		} else if (type === "auto" || type === "required") obj["tool_choice"] = type;
		else if (type === "function") {
			const fn = typeof wrapped["function"] === "object" && wrapped["function"] !== null ? wrapped["function"] : void 0;
			let name = typeof fn?.["name"] === "string" ? fn["name"] : "";
			if (name === "" && typeof wrapped["name"] === "string") name = wrapped["name"];
			name = name.trim();
			obj["tool_choice"] = name !== "" ? name : "auto";
		} else delete obj["tool_choice"];
		return;
	}
	delete obj["tool_choice"];
}
async function readEnvelope(response) {
	const text = await response.text();
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`);
	const document = parsed;
	return {
		code: typeof document["code"] === "number" ? document["code"] : 0,
		msg: typeof document["msg"] === "string" ? document["msg"] : "",
		data: "data" in document ? document["data"] : void 0,
		document
	};
}
/** Fail an envelope whose business code is non-zero, classified like HTTP errors. */
function envelopeError(status, envelope) {
	const kind = classifyUpstreamError(status, envelope.msg);
	return /* @__PURE__ */ new Error(`workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`);
}
/**
* Upstream HTTP client. One instance serves the whole plugin; requests take
* the credential explicitly so token refreshes apply on the next call.
*
* One instance is *per variant*: the international provider needs its own
* catalog source, UA version, and probe differences, and keeping them on the
* instance avoids passing a variant through every call signature.
*/
var WorkBuddyUpstreamClient = class {
	/** Outbound identity configuration; see {@link ./identity.ts}. */
	identity;
	/**
	* Resolves the App-shaped UA version for international catalog requests.
	* Injectable so tests never read the real filesystem.
	*/
	resolveAppVersion;
	/** Chat-identity resolver; see {@link WorkBuddyUpstreamClientOptions.resolveChatIdentity}. */
	resolveChatIdentity;
	/** Provenance of the most recent successful catalog fetch, for the card. */
	lastCatalog;
	constructor(options = {}) {
		this.identity = options.identity ?? {};
		this.resolveAppVersion = options.resolveAppVersion ?? (async () => ({
			version: resolveChatIdentity("cn", this.identity).clientVersion,
			source: this.identity.appVersion !== void 0 && this.identity.appVersion !== "" ? "config" : "fallback"
		}));
		this.resolveChatIdentity = options.resolveChatIdentity ?? (async (region) => resolveChatIdentity(region, this.identity));
	}
	/** POST the chat endpoint; a successful answer is the raw SSE response. */
	async chatStream(credential, bodyJson, signal, options) {
		const region = regionOf(credential.domain);
		let identity;
		let userAgent;
		try {
			identity = await this.resolveChatIdentity(region);
			userAgent = chatUserAgent(identity, region);
		} catch {
			identity = fallbackChatIdentity(region);
			userAgent = chatUserAgent(identity, region);
		}
		let response;
		try {
			response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
				method: "POST",
				headers: {
					...chatHeaders(credential, userAgent, identity.clientVersion, options?.conversationId),
					"Authorization": `Bearer ${credential.accessToken}`
				},
				body: region === "global" ? prepareInternationalChatBody(bodyJson) : prepareCnChatBody(bodyJson),
				...signal === void 0 ? {} : { signal }
			});
		} catch (error) {
			return {
				ok: false,
				status: 0,
				kind: "server",
				message: `transport error: ${String(error)}`
			};
		}
		if (response.ok) return {
			ok: true,
			response
		};
		const text = (await response.text()).slice(0, ERROR_BODY_LIMIT);
		const resetAtMs = dailyWindowResetAtMs(text);
		return {
			ok: false,
			status: response.status,
			kind: classifyUpstreamError(response.status, text),
			message: text,
			...resetAtMs === void 0 ? {} : { resetAtMs }
		};
	}
	/** POST the token-refresh endpoint; the caller merges the outcome. */
	async refreshToken(credential) {
		const response = await fetch(`${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
			method: "POST",
			headers: refreshHeaders$1(credential),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
		if (accessToken === "") throw new Error("workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app");
		const outcome = { accessToken };
		if (typeof data["refreshToken"] === "string" && data["refreshToken"] !== "") outcome.refreshToken = data["refreshToken"];
		if (typeof data["expiresIn"] === "number" && data["expiresIn"] > 0) outcome.expiresInSec = data["expiresIn"];
		if (typeof data["domain"] === "string" && data["domain"] !== "") outcome.domain = data["domain"];
		return outcome;
	}
	/**
	* GET the personal model catalog.
	*
	* Both variants read `/v3/config`, the product document the desktop product
	* itself fetches. CN used to read `/console/enterprises/personal/models`
	* (the console catalog) instead, and that was why its model list drifted
	* from the desktop App's selector: the console document lags the product
	* one, and the product roster itself churns day to day (`auto`,
	* `kimi-k3-1`, `minimax-m3` have each appeared and disappeared within a
	* week).
	*
	* What distinguishes the two variants here is the User-Agent, not the path:
	* the gateway splits `/v3/config` by client identity, and the split is
	* load-bearing. A CLI-shaped UA yields the CLI's roster — the chat models
	* this plugin serves — while an App-shaped UA yields the App's internal
	* roster. CN keeps the CLI UA it sends for chat, so the catalog it
	* advertises is exactly the one its own requests can use. The international
	* variant has no CLI identity, so it keeps the App-shaped UA.
	*
	* Membership is the `cli` roster intersected with the usable rows (see
	* {@link parseModelCatalog}); the promo badges the product document does
	* not carry are merged in from a best-effort console read — see
	* {@link fetchPromoBadges}.
	*
	* Responses are unwrapped and classified the same way — `readEnvelope` plus
	* `envelopeError` — so an expired session or exhausted credit is reported as
	* such rather than as a generic catalog failure.
	*/
	async fetchModels(credential, signal) {
		const international = regionOf(credential.domain) === "global";
		const appVersion = international ? await this.resolveAppVersion() : void 0;
		const response = await fetch(`${chatBase(credential)}/v3/config`, {
			headers: {
				Authorization: `Bearer ${credential.accessToken}`,
				Accept: "application/json",
				Origin: originReferer(credential),
				Referer: `${originReferer(credential)}/`,
				...international ? {
					"X-Requested-With": "XMLHttpRequest",
					"X-Product": "SaaS"
				} : {},
				"User-Agent": appVersion === void 0 ? CLIENT_UA : appUserAgent(appVersion.version)
			},
			signal: signal === void 0 ? AbortSignal.timeout(JSON_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)])
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const models = parseModelCatalog(isObject(envelope.data) ? envelope.data : "models" in envelope.document || "agents" in envelope.document ? envelope.document : {}, international, international ? void 0 : await this.fetchPromoBadges(credential, signal));
		this.lastCatalog = {
			fetchedAtMs: Date.now(),
			source: international ? "workbuddy-ai:app" : "workbuddy:cli",
			...appVersion === void 0 ? {} : { appVersion }
		};
		return models;
	}
	/**
	* Read the console catalog's promotional tags, by model id.
	*
	* `/v3/config` carries no `badge:<label>:<color>` tags — the discount labels
	* the cards render (`限时免费`, `夜间折扣`, …) live only in
	* `/console/enterprises/personal/models`. Since the roster now comes from
	* the product document, those tags are read from the console one in a
	* second request and merged by id.
	*
	* Best-effort by construction: a badge is a label on a price, so failing to
	* read this document must not fail a catalog refresh. Every failure —
	* network, envelope, an unreadable body — returns undefined, and the models
	* simply ship without badges.
	*/
	async fetchPromoBadges(credential, signal) {
		try {
			const response = await fetch(`${chatBase(credential)}/console/enterprises/personal/models`, {
				headers: {
					Authorization: `Bearer ${credential.accessToken}`,
					Accept: "application/json",
					Origin: originReferer(credential),
					Referer: `${originReferer(credential)}/`,
					"User-Agent": CLIENT_UA
				},
				signal: signal === void 0 ? AbortSignal.timeout(JSON_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)])
			});
			if (!response.ok) return void 0;
			const envelope = await readEnvelope(response);
			const data = isObject(envelope.data) ? envelope.data : envelope.document;
			const rawModels = Array.isArray(data["models"]) ? data["models"] : [];
			const badges = /* @__PURE__ */ new Map();
			for (const model of rawModels) {
				if (!isObject(model)) continue;
				const id = typeof model["id"] === "string" ? model["id"] : "";
				if (id === "") continue;
				const tags = Array.isArray(model["tags"]) ? model["tags"].filter((tag) => typeof tag === "string" && tag.toLowerCase().startsWith(BADGE_PREFIX)) : [];
				if (tags.length > 0) badges.set(id, tags);
			}
			return badges.size === 0 ? void 0 : badges;
		} catch {
			return;
		}
	}
	/**
	* POST the billing endpoint for the aggregated remaining credit.
	*
	* Two upstream shapes, chosen by account type:
	*
	* - **CN enterprise** (`regionOf === 'cn'` and `enterpriseId` non-empty) asks
	*   `/v2/billing/meter/get-enterprise-user-usage`, which answers with a single
	*   cycle quota. The personal endpoint serves these accounts an empty
	*   `Accounts` list, which the card then renders as "0 credit" — a wrong
	*   number rather than a visible failure (issue #31).
	* - **Everyone else** keeps the personal endpoint unchanged.
	*
	* The region gate is load-bearing: the enterprise endpoint is unverified for
	* the global region, so an international credential that happens to carry an
	* `enterpriseId` must stay on the measured personal path instead of being
	* moved onto an unmeasured one.
	*/
	async fetchCredits(credential) {
		if (regionOf(credential.domain) === "cn" && credential.enterpriseId !== void 0 && credential.enterpriseId !== "") return await this.fetchEnterpriseCredits(credential);
		const now = /* @__PURE__ */ new Date();
		const format = (date) => [
			date.getFullYear().toString().padStart(4, "0"),
			(date.getMonth() + 1).toString().padStart(2, "0"),
			date.getDate().toString().padStart(2, "0")
		].join("-") + " " + [
			date.getHours().toString().padStart(2, "0"),
			date.getMinutes().toString().padStart(2, "0"),
			date.getSeconds().toString().padStart(2, "0")
		].join(":");
		const response = await fetch(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: JSON.stringify({
				PageNumber: 1,
				PageSize: 100,
				ProductCode: "p_tcaca",
				Status: [0, 3],
				PackageEndTimeRangeBegin: format(now),
				PackageEndTimeRangeEnd: format(new Date(now.getTime() + 3185136e6))
			}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const responseWrapper = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const data = typeof responseWrapper["Response"] === "object" && responseWrapper["Response"] !== null ? responseWrapper["Response"] : {};
		const inner = typeof data["Data"] === "object" && data["Data"] !== null ? data["Data"] : {};
		const rawAccounts = Array.isArray(inner["Accounts"]) ? inner["Accounts"] : [];
		const accounts = [];
		let total = 0;
		for (const raw of rawAccounts) {
			if (typeof raw !== "object" || raw === null) continue;
			const account = raw;
			const numberField = (key) => typeof account[key] === "number" ? account[key] : 0;
			const size = numberField("CycleCapacitySize");
			const cycleRemain = numberField("CycleCapacityRemain");
			const cycleUsed = numberField("CycleCapacityUsed");
			const capacityRemain = numberField("CapacityRemain");
			let remain;
			if (size > 0) remain = cycleRemain;
			else if (cycleRemain > 0 || cycleUsed > 0) remain = cycleRemain;
			else remain = capacityRemain;
			if (remain < 0) remain = 0;
			total += remain;
			const expiresAtMs = parsePackExpiryMs(account);
			accounts.push({
				packageName: typeof account["PackageName"] === "string" ? account["PackageName"] : "(unnamed)",
				remain,
				size: size > 0 ? size : numberField("CapacitySize"),
				...expiresAtMs === void 0 ? {} : { expiresAtMs }
			});
		}
		return {
			total,
			accounts
		};
	}
	/**
	* CN enterprise credit read: a single cycle quota instead of a package list.
	*
	* Verified against the WorkBuddy desktop app (`app.asar`,
	* `BackendProvider.getEnterpriseUsage` and `CloudAccountRepo.billing`): the
	* body is an empty object and the account identity travels only in the
	* headers. The two official call sites disagree on the field spelling
	* (`limitNum`/`credit` vs `limit_num`/`used_num`), so both are accepted.
	*
	* A body carrying no recognisable quota field is a hard error rather than a
	* zero. Rendering `0` for "we did not understand the answer" is exactly how
	* issue #31 stayed invisible while users saw a plausible wrong number.
	*
	* The error names fields and types only: it reaches the browser, and the
	* response body may describe the account's usage.
	*/
	async fetchEnterpriseCredits(credential) {
		const response = await fetch(`${CN_BILLING_BASE}/v2/billing/meter/get-enterprise-user-usage`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: JSON.stringify({}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const sources = [];
		for (const candidate of [envelope.data, envelope.document]) {
			if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) continue;
			const record = candidate;
			if (typeof record["data"] === "object" && record["data"] !== null && !Array.isArray(record["data"])) sources.push(record["data"]);
			sources.push(record);
		}
		const numberAt = (source, key) => typeof source[key] === "number" ? source[key] : void 0;
		let limit;
		let used;
		let resetTime;
		for (const source of sources) {
			const candidate = numberAt(source, "limitNum") ?? numberAt(source, "limit_num");
			if (candidate === void 0) continue;
			limit = candidate;
			used = numberAt(source, "credit") ?? numberAt(source, "used_num");
			if (typeof source["cycleResetTime"] === "string" && source["cycleResetTime"] !== "") resetTime = source["cycleResetTime"];
			break;
		}
		if (limit === void 0) throw new Error(`workbuddy enterprise billing response carried no recognised quota field (expected limitNum/limit_num + credit/used_num; received ${describeShape(envelope.document)})`);
		if (limit === -1) return {
			total: 0,
			accounts: [{
				packageName: enterprisePackageName,
				remain: 0,
				size: 0,
				unlimited: true
			}],
			unlimited: true,
			...resetTime === void 0 ? {} : { cycleResetTime: resetTime }
		};
		if (used === void 0) throw new Error(`workbuddy enterprise billing response carried a quota limit but no recognised usage field (expected credit/used_num alongside limitNum/limit_num; received ${describeShape(envelope.document)})`);
		let remain = limit - used;
		if (remain < 0) remain = 0;
		return {
			total: remain,
			accounts: [{
				packageName: enterprisePackageName,
				remain,
				size: limit
			}],
			...resetTime === void 0 ? {} : { cycleResetTime: resetTime }
		};
	}
	/**
	* One probe request: a real streaming chat call carrying the effort under
	* test.
	*
	* Shares `chatHeaders` with the normal chat path on purpose — the plan
	* forbids probing through anything but the plugin's own credential handling,
	* so a result describes what a real message would experience.
	*
	* The caller aborts as soon as a parseable event arrives; the body is never
	* assembled into an answer. `reasoning_effort` is omitted entirely (rather
	* than sent empty) when `effort` is undefined, so the baseline case is a
	* genuinely bare request.
	*
	* Two international differences, both measured on 2026-09-11:
	*
	* - The gateway requires a leading `system` message (400/11128 otherwise), so
	*   one is prepended for the global region only.
	* - `max_tokens: 1` is below some models' floor (the GPT-5.6 family rejects it
	*   with 400/11133 `integer_below_min_value`), so the international probe asks
	*   for a slightly larger minimum. This is a floor the plugin must clear, not
	*   evidence about any model's effort support: a model still refusing that
	*   minimum is reported as an incompatible request, never as "effort
	*   unsupported", and the ceiling is never raised further to force an answer.
	*/
	async probeEffort(credential, model, effort, signal) {
		const international = regionOf(credential.domain) === "global";
		let identity;
		let userAgent;
		try {
			identity = await this.resolveChatIdentity(international ? "global" : "cn");
			userAgent = chatUserAgent(identity, international ? "global" : "cn");
		} catch {
			identity = fallbackChatIdentity(international ? "global" : "cn");
			userAgent = chatUserAgent(identity, international ? "global" : "cn");
		}
		const payload = {
			model,
			stream: true,
			messages: [...international ? [{
				role: "system",
				content: INTERNATIONAL_SYSTEM_PROMPT
			}] : [], {
				role: "user",
				content: PROBE_PROMPT
			}],
			max_tokens: international ? INTERNATIONAL_PROBE_MAX_TOKENS : 1
		};
		if (effort !== void 0) payload["reasoning_effort"] = effort;
		let response;
		try {
			response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
				method: "POST",
				headers: {
					...chatHeaders(credential, userAgent, identity.clientVersion),
					"Authorization": `Bearer ${credential.accessToken}`
				},
				body: JSON.stringify(payload),
				signal
			});
		} catch (error) {
			return {
				status: 0,
				streamed: false,
				detail: `transport error: ${String(error)}`
			};
		}
		if (!response.ok) {
			const text = (await response.text()).slice(0, ERROR_BODY_LIMIT);
			return {
				status: response.status,
				streamed: false,
				...errorCodeOf(text)
			};
		}
		const streamed = await readFirstEvent(response);
		return {
			status: response.status,
			streamed
		};
	}
};
/** Pull `extError.code` out of an upstream error body, if it is shaped that way. */
function errorCodeOf(text) {
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			const extError = parsed["extError"];
			if (typeof extError === "object" && extError !== null && !Array.isArray(extError)) {
				const code = extError["code"];
				if (typeof code === "string") return {
					errorCode: code,
					detail: code
				};
			}
		}
	} catch {}
	return { detail: text.slice(0, 200) };
}
/**
* Consume just enough of a streaming response to know it really streams.
*
* Returns true on the first chunk containing a data line. Cancels the body
* afterwards; a stream that ends or errors before that counts as not streamed,
* because an empty 200 is not evidence the effort was accepted.
*/
async function readFirstEvent(response) {
	const body = response.body;
	if (body === null) return false;
	const reader = body.getReader();
	const decoder = new TextDecoder();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return false;
			if (decoder.decode(value, { stream: true }).includes("data:")) return true;
		}
	} catch {
		return false;
	} finally {
		await reader.cancel().catch(() => {});
	}
}
function isObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function positive(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}
/**
* Parse either response shape after its envelope has been checked.
*
* Membership is the `cli` agent's roster, intersected with the rows that are
* usable: the roster is what the client identity this plugin presents is
* allowed to chat with, and joining rather than trusting it outright drops
* both ids the roster has retired and rows the document lists but cannot
* serve (no row, `disabled: true`, or non-positive caps all drop out here —
* a published-but-unservable id must never reach the picker).
*
* @param data - the unwrapped catalog/product document.
* @param international - whether it is the international product document, whose
* rows carry window objects and promotions.
* @param promoBadges - badge tags by model id, read from the console document,
* which is the only one that carries them.
*/
function parseModelCatalog(data, international = false, promoBadges) {
	const rawModels = Array.isArray(data["models"]) ? data["models"] : [];
	const agents = Array.isArray(data["agents"]) ? data["agents"] : [];
	let cliIds;
	for (const agent of agents) if (typeof agent === "object" && agent !== null) {
		const wrapped = agent;
		if (wrapped["name"] === "cli" && Array.isArray(wrapped["models"])) {
			cliIds = wrapped["models"].filter((id) => typeof id === "string");
			break;
		}
	}
	if (cliIds === void 0 || cliIds.length === 0) throw new Error("workbuddy model catalog lists no cli agent models");
	const byId = /* @__PURE__ */ new Map();
	for (const model of rawModels) {
		if (typeof model !== "object" || model === null) continue;
		const wrapped = model;
		const id = typeof wrapped["id"] === "string" ? wrapped["id"] : "";
		if (id === "" || wrapped["disabled"] === true) continue;
		const input = typeof wrapped["maxInputTokens"] === "number" ? wrapped["maxInputTokens"] : 0;
		const output = typeof wrapped["maxOutputTokens"] === "number" ? wrapped["maxOutputTokens"] : 0;
		if (input <= 0 || output <= 0) continue;
		byId.set(id, {
			id,
			name: typeof wrapped["name"] === "string" && wrapped["name"] !== "" ? wrapped["name"] : id,
			contextWindow: international && isObject(wrapped["contextWindow"]) && positive(wrapped["contextWindow"]["defaultLength"]) ? wrapped["contextWindow"]["defaultLength"] : input,
			...international ? {
				...isObject(wrapped["contextWindow"]) && positive(wrapped["contextWindow"]["defaultLength"]) ? { defaultContextWindow: wrapped["contextWindow"]["defaultLength"] } : {},
				maxInputTokens: input,
				supportedContextWindows: isObject(wrapped["contextWindow"]) && Array.isArray(wrapped["contextWindow"]["supportedLengths"]) ? wrapped["contextWindow"]["supportedLengths"].filter(positive) : [],
				promotions: parsePromotions(data["modelPromotions"], id)
			} : {},
			maxTokens: output,
			supportsImages: wrapped["supportsImages"] === true && wrapped["disabledMultimodal"] !== true,
			...resolveUpstreamReasoning(wrapped),
			...resolveUpstreamBilling(wrapped, promoBadges?.get(id))
		});
	}
	const models = cliIds.map((id) => byId.get(id)).filter((model) => model !== void 0);
	if (models.length === 0) throw new Error("workbuddy model catalog resolved to an empty list");
	return models;
}
/** Extract the promotions covering `model` from the `modelPromotions` array. */
function parsePromotions(value, model) {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		if (!isObject(item) || item["enabled"] !== true) return [];
		const modelIds = item["modelIds"];
		if (!Array.isArray(modelIds) || !modelIds.includes(model)) return [];
		const schedule = item["schedule"];
		const discount = item["discount"];
		const badge = item["badge"];
		if (!isObject(schedule) || !isObject(discount) || !isObject(badge)) return [];
		if (discount["displayMode"] !== "replace") return [];
		const start = typeof schedule["validFrom"] === "string" ? Date.parse(schedule["validFrom"]) : NaN;
		const end = typeof schedule["validUntil"] === "string" ? Date.parse(schedule["validUntil"]) : NaN;
		const factor = discount["factor"];
		if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
		if (typeof factor !== "number" || !Number.isFinite(factor) || factor < 0) return [];
		return [{
			start,
			end,
			factor,
			label: typeof badge["label"] === "string" ? badge["label"] : "",
			priority: typeof item["priority"] === "number" && Number.isFinite(item["priority"]) ? item["priority"] : 0
		}];
	});
}
/**
* Re-evaluate a model's promotion against the current time.
*
* Promotions are time-boxed, and the catalog they arrive in is cached for the
* life of the process. Frozen at parse time, a cached "Free now" would keep
* claiming a discount after `validUntil` had passed, and would keep showing the
* pre-discount rate as the discounted one. Re-deriving on every read means the
* badge disappears on its own and the rate reverts, with no refresh needed.
*
* Non-destructive: the model's own `credits` and `badges` are the base, and the
* promotion is layered onto a copy. A model with no live promotion is returned
* as-is, so the common case allocates nothing.
*/
function modelWithCurrentPromotion(model, now = Date.now()) {
	if (model.promotions === void 0 || model.promotions.length === 0) return model;
	const promotion = [...model.promotions].sort((a, b) => b.priority - a.priority).find((candidate) => now >= candidate.start && now < candidate.end);
	if (promotion === void 0) {
		if (!(model.billing?.free === true || (model.billing?.badges?.length ?? 0) > 0 || model.promotions.some((candidate) => candidate.factor !== 1))) return model;
		return {
			...model,
			billing: {
				free: false,
				rateUnknown: true
			}
		};
	}
	const rate = normalizeCredits(model.billing?.credits);
	const original = rate !== void 0 && rate.startsWith("x") ? Number(rate.slice(1)) : NaN;
	if (promotion.factor !== 0 && !Number.isFinite(original)) return model;
	const value = promotion.factor === 0 ? 0 : original * promotion.factor;
	return {
		...model,
		billing: {
			...model.billing,
			credits: `x${value.toFixed(2)}`,
			free: value === 0,
			badges: [...model.billing?.badges ?? [], ...promotion.label === "" ? [] : [promotion.label]]
		}
	};
}
/**
* Prepare a body for the **CN** endpoint.
*
* Until #87 the CN wire was the caller's body verbatim. The only difference
* now is the shared {@link dropUnsupportedEffort} strip, whose region scope was
* lifted once measurements showed this endpoint rejects `off` too.
*
* Deliberately **not** routed through {@link prepareChatBody}: the shim already
* applies it before handing the body to {@link WorkBuddyUpstreamClient.chatStream},
* and re-running it would be a second `stream`/`developer`/`tool_choice`
* normalisation of an already-normalised body. Only the strip belongs here.
*
* A body that is not a JSON object is returned unchanged, so this is safe to
* run over an already-prepared-or-not body.
*/
function prepareCnChatBody(source) {
	let body;
	try {
		body = JSON.parse(source);
	} catch {
		return source;
	}
	if (!isObject(body)) return source;
	dropUnsupportedEffort(body);
	return JSON.stringify(body);
}
/**
* Apply the international endpoint's extra chat requirement: the first message
* must be a system prompt.
*
* The international gateway rejects a body whose first message is not `system`
* with HTTP 400 code 11128 ("first message is not system prompt"). Note that
* the *same* code means something else on the CN endpoint — there it reports a
* rejected `developer` role — so the two are never branched on by code alone.
*
* The added prompt is deliberately empty of user content and prepended, never
* merged: existing messages keep their order and wording. A body that is not a
* JSON object is returned unchanged, exactly as {@link prepareChatBody} does,
* so this is safe to run over an already-prepared-or-not body.
*/
function prepareInternationalChatBody(source) {
	const prepared = prepareChatBody(source);
	let body;
	try {
		body = JSON.parse(prepared);
	} catch {
		return prepared;
	}
	if (!isObject(body)) return prepared;
	dropUnsupportedEffort(body);
	const messages = body["messages"];
	if (!Array.isArray(messages)) return JSON.stringify(body);
	const first = messages[0];
	if (isObject(first) && first["role"] === "system") return JSON.stringify(body);
	messages.unshift({
		role: "system",
		content: INTERNATIONAL_SYSTEM_PROMPT
	});
	return JSON.stringify(body);
}
/**
* Remove the adapter's own `off` effort spelling from the wire, on every region.
*
* `thinkingLevelMap.off` is pinned to the literal `'off'` for models that
* declare `canDisableThinking`, so that the level stays selectable. pi-ai
* sends that value for any request carrying no explicit level — which is why
* this covers **Default and Off alike**: the two produce the same body, so a
* fix that only removed the menu entry would leave Default failing.
*
* Both endpoints reject it, which is why this is no longer region-scoped
* (#87): the international GPT family answers HTTP 400 `11133` /
* `extError.param === 'reasoning.effort'` (issue #49), and the CN endpoint
* rejects it on models that declare `onlyReasoning` — measured on
* `deepseek-v4.1-flash` with 400 / `11150`, while `low`/`high`/`max` pass
* (issue #87). Omission is the only form measured good on every such model; a
* literal `'none'` is *not* a safe substitute — accepted by the GPT-5.6 family
* and GLM, rejected by `gpt-6-astra`.
*
* Consequences, stated honestly: the picker still offers Off for models where
* the upstream declares `canDisableThinking`, but selecting it now means "the
* field is omitted" — the model's actual behaviour is decided upstream and is
* *not* guaranteed to disable thinking or to match the catalog's
* `defaultEffort`. Declared spellings (`low`/`medium`/`high`/`xhigh`/`max`)
* and an explicit `none` pass through untouched.
*
* The CN strip replaces a scope decision whose premise did not hold: the
* earlier note here said that endpoint "has accepted this spelling in every
* measurement so far". Measurements since (#87) show it rejects `off` on
* validating models — the earlier runs had simply not hit one.
*/
function dropUnsupportedEffort(obj) {
	if (obj["reasoning_effort"] === "off") delete obj["reasoning_effort"];
}
/**
* The system prompt injected when the international endpoint receives a body
* with none.
*
* Minimal on purpose: it exists to satisfy a gateway precondition, not to
* steer the model. The plugin is not the place to invent a persona, and the
* normal path never reaches this — pi-ai already sends the harness's system
* prompt, so this only covers a caller that omitted one.
*/
const INTERNATIONAL_SYSTEM_PROMPT = "You are a helpful assistant.";
/**
* Output ceiling for an international probe request.
*
* Above the smallest value that the strictest observed model accepts (the
* GPT-5.6 family rejects `1` with 11133), while still being far too small to
* produce a real answer. See {@link WorkBuddyUpstreamClient.probeEffort}.
*/
const INTERNATIONAL_PROBE_MAX_TOKENS = 16;
/** Provider idle ceiling while one stream read is outstanding. */
const WORKBUDDY_STREAM_IDLE_TIMEOUT_MS$1 = 3e5;
/**
* Image-request budgets at the dsh-llm-pi-ai defaults; the profile type made
* them required in 0.1.1-rc.2. They bound requests to models whose catalog
* entry declares `supportsImages`; text-only models never receive images.
*/
const REQUEST_IMAGE_BUDGETS = {
	maxRequestImageBytes: 20971520,
	requestImagePixelBudget: 4194304,
	requestImageMaxBytes: 1048576,
	maxRequestImages: 50,
	imageOffloadCountQuantum: 10,
	requestImageBudgetCount: 20
};
/**
* Inert pi-ai auth plane. The workbuddy route authenticates only through the
* shim shared secret resolved per request by `resolveApiKey`, so pi-ai's own
* credential lifecycle and ambient discovery must never manufacture a
* credential for it. `PiAiAdapterOptions.auth` is required since 0.1.1-rc.2;
* every ambient question here answers "nothing stored, nothing set".
*/
const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() {
			return [];
		},
		async modify() {
			throw new Error("dsh-workbuddy-oauth: the workbuddy route has no pi-ai credential lifecycle");
		},
		async delete() {}
	},
	authContext: {
		async env() {},
		async fileExists() {
			return false;
		}
	}
};
/** No per-token pricing is knowable for a subscription quota; report zero. */
const NO_COST = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0
};
/**
* Translate the request-image contract across the two attachment-service
* generations a link-installed plugin can straddle.
*
* A `link:` install resolves its platform imports from the *repository's*
* node_modules (Node follows the symlink's real path), so this adapter always
* runs against the pi-ai it was built with — while the attachment service
* comes from the host. Those two generations disagree on what
* `readImageRequest(ref, policyOrTarget)` receives:
*
* - dsh-attachment-local ≤0.1.5: a route policy `{ maxPixels, maxBytes }`,
*   and `validatePolicy` throws `Image request maxPixels must be a positive
*   integer.` when `maxPixels` is missing.
* - 0.1.6+: a per-image target `{ width, height, maxBytes }` with no
*   `maxPixels` at all, validated by `validateTarget`.
*
* A 0.1.6-built pi-ai on a 0.1.5 host therefore hands the old store a target
* the old store rejects, and every image-bearing request fails before it is
* sent. The wrapper below fills the route's own pixel budget into a target
* that lacks it: the 0.1.5 store then computes the same dimensions pi-ai's
* budget already chose, and a 0.1.6 store ignores the extra key.
*/
function withLegacyImageBudget(store) {
	return new Proxy(store, { get(target, property, receiver) {
		if (property === "imageHostPath") return target.imageHostPath.bind(target);
		if (property !== "readImageRequest") return Reflect.get(target, property, receiver);
		return (...args) => {
			const [ref, policy, signal] = args;
			const present = policy?.maxPixels;
			const withPixels = Number.isSafeInteger(present) && present > 0 ? policy : {
				...policy,
				maxPixels: REQUEST_IMAGE_BUDGETS.requestImagePixelBudget
			};
			return target.readImageRequest(ref, withPixels, signal);
		};
	} });
}
/**
* The suffix appended to a model's display name so its billing rate is visible
* wherever the name is shown.
*
* The separator is a middle dot rather than a hyphen or colon: model names
* already contain hyphens (`GLM-5.3-Flash`, `Deepseek-V4-Flash`), so a hyphen
* separator would be ambiguous about where the name ends and the rate begins.
*/
const RATE_SEPARATOR = " · ";
/**
* Append the billing rate to one model's display name.
*
* The rate AND the declared promo badges ride the *name* alone: since DSH
* 0.1.2 the composer's model seat (`ModelSelect`) renders `model.name` only —
* `description` is no longer read there at all (the 0.1.1-era client rendered
* it, which is why the badges used to be visible in the seat). The `/model`
* popup renders the name too, so a separate `description` copy would either
* duplicate (rate) or vanish (badges) depending on client generation.
*
* This is display-only and cannot affect routing: the wire request is built
* from `model.id` (pi-ai's completions API sets `model: model.id`), the
* selection a picker submits is `{provider, model: id, reasoningEffort}`, and
* `dsh-llm` validates `name` as a non-empty string without comparing its
* contents. Nothing in the host resolves a model *by* name.
*/
/**
* The catalog display suffix: the billing rate followed by the declared promo
* badges (`限时免费`, `夜间折扣`), or undefined when the row carries neither.
* The badge labels are the upstream's own spellings and the host seam has no
* locale service, so non-Chinese UIs see them verbatim — accepted until the
* picker grows a localized badge slot.
*/
function displaySuffix(info) {
	const parts = [normalizeCredits(info.billing?.credits), ...info.billing?.badges ?? []].filter((part) => part !== void 0 && part !== "");
	return parts.length === 0 ? void 0 : parts.join(" · ");
}
/** Append the catalog display suffix to one model's display name. */
function withCatalogDisplay(name, info) {
	const suffix = displaySuffix(info);
	return suffix === void 0 ? name : `${name}${RATE_SEPARATOR}${suffix}`;
}
/**
* Resolve a WorkBuddy model's reasoning capability into pi-ai's
* `thinkingLevelMap` (every level pinned to its wire spelling or `null` for
* unsupported), mirroring `dsh-llm-pi-ai`'s own `resolveModelReasoning`.
*
* Two sources, strictly ordered (`docs/reasoning-effort-probe-plan.md` §5):
*
* 1. **The declared set.** When the upstream declares a non-empty
*    `supportedEfforts`, exactly those values are offered and nothing else.
*    This always wins: an observation never widens or narrows a declared set.
* 2. **A local observation.** Rows without a declared set (the older
*    `{effort, summary}` shape) normally get no control at all — their
*    selectable set is client-side knowledge the catalog does not carry, and
*    the desktop app differs per model there. If the user authorized a probe
*    and it established that the upstream *validates* the parameter, the
*    verified spellings are offered.
*
* A `non-validating` observation deliberately yields no control: the upstream
* accepts values that cannot exist (measured on `glm-5.2`), so every per-level
* acceptance it produced would be a false positive.
*
* `off` is offered only when the upstream declares `canDisableThinking: true`.
* It is never probed — disabling thinking is a separate capability, and the
* per-model acceptance of `off` cannot be inferred from the row's shape.
*
* On the CN endpoint a second condition applies (#87): a row that also declares
* `onlyReasoning: true` is not offered `off` at all. The two declarations
* cannot both be true — the endpoint sides with `onlyReasoning` and rejects any
* body carrying the literal spelling (HTTP 400 / `11150`), so the level would
* only ever produce a failed request. The veto is CN-only because the
* international roster carries the same contradictory pair on rows that *do*
* accept `off`; the request-level strip covers both regions regardless.
*
* The offered set is described internally as "verified accepted", never as
* "verified effective": acceptance proves the upstream did not reject the
* spelling, not that it changes what the model does.
*/
function reasoningFields(info, observed, region = "cn") {
	const reasoning = info.reasoning;
	if (reasoning === void 0 || reasoning.supports !== true) return { reasoning: false };
	const declared = reasoning.supportedEfforts;
	if (declared !== void 0 && declared.length > 0) return {
		reasoning: true,
		thinkingLevelMap: thinkingLevelMap(declared, reasoning, true, region)
	};
	if (observed?.validation === "validating" && observed.efforts.length > 0) return {
		reasoning: true,
		thinkingLevelMap: thinkingLevelMap(observed.efforts, reasoning, false, region)
	};
	if (reasoning.defaultEffort !== void 0) return {
		reasoning: true,
		thinkingLevelMap: thinkingLevelMap([reasoning.defaultEffort], reasoning, false, region)
	};
	return { reasoning: false };
}
/**
* Build the pi-ai `thinkingLevelMap` for one model.
*
* Every level is written explicitly — `null` for unsupported — rather than left
* absent, because pi-ai reads an *absent* low/medium/high key as "use the
* provider default" and only filters a level when it maps to `null`. A partial
* map would therefore re-introduce the levels this function means to hide.
*/
function thinkingLevelMap(efforts, reasoning, declared, region) {
	return {
		off: declared && reasoning.canDisableThinking === true && (region !== "cn" || reasoning.onlyReasoning !== true) ? "off" : null,
		minimal: null,
		low: efforts.includes("low") ? "low" : null,
		medium: efforts.includes("medium") ? "medium" : null,
		high: efforts.includes("high") ? "high" : null,
		xhigh: efforts.includes("xhigh") ? "xhigh" : null,
		max: efforts.includes("max") ? "max" : null
	};
}
/** Build one pi-ai model descriptor pointing at the loopback shim. */
function toPiModel(info, baseUrl, observed, providerId, region) {
	return {
		id: info.id,
		name: info.name,
		api: "openai-completions",
		provider: providerId,
		baseUrl,
		input: info.supportsImages === true ? ["text", "image"] : ["text"],
		...reasoningFields(info, observed, region),
		cost: NO_COST,
		contextWindow: info.contextWindow,
		maxTokens: info.maxTokens,
		compat: {
			maxTokensField: "max_tokens",
			sendSessionAffinityHeaders: true,
			sessionAffinityFormat: "openrouter",
			supportsDeveloperRole: false
		}
	};
}
/**
* Assemble the adapter. The provider's `getModels` reads the live catalog,
* and every model's `baseUrl` is re-resolved per read so the shim's
* ephemeral port applies from the first snapshot after startup.
*
* The profile is constructed by hand rather than through dsh-llm-pi-ai's
* internal `resolveProfiles()`: that helper is not part of the package's
* public export surface (root entry, `lib/` deep imports blocked by the
* exports map, `src/` not shipped), so hand-assembly is the only supported
* path and every newly required field must be adopted here explicitly —
* `modelErrors` since 0.1.5-alpha.2 (#12).
*/
function createWorkBuddyAdapter(options) {
	const { shim, store, catalog, resolveAttachments, resolveImageAccess, observe, hidden } = options;
	const providerId = options.providerId ?? "workbuddy";
	const displayName = options.displayName ?? "WorkBuddy";
	const region = options.region ?? "cn";
	const buildModels = () => {
		const baseUrl = `${shim.baseUrl()}/v1`;
		return catalog.current().map((info) => toPiModel(info, baseUrl, observe?.(info.id), providerId, region));
	};
	const provider = {
		...createProvider({
			id: providerId,
			name: displayName,
			auth: { apiKey: {
				name: "WorkBuddy OAuth bearer token",
				async resolve({ credential }) {
					const apiKey = credential?.key;
					return apiKey === void 0 || apiKey.length === 0 ? void 0 : {
						auth: { apiKey },
						source: "WorkBuddy"
					};
				}
			} },
			models: buildModels(),
			api: openAICompletionsApi()
		}),
		getModels: () => buildModels()
	};
	const profile = {
		provider: providerId,
		displayName,
		streamIdleTimeoutMs: WORKBUDDY_STREAM_IDLE_TIMEOUT_MS$1,
		retryPolicy: resolveRetryPolicy(void 0, "dsh-workbuddy-oauth retryPolicy"),
		configuredMaxTokens: /* @__PURE__ */ new Map(),
		modelErrors: /* @__PURE__ */ new Map(),
		...REQUEST_IMAGE_BUDGETS,
		piProvider: provider
	};
	let profiles = /* @__PURE__ */ new Map([[providerId, profile]]);
	return {
		adapter: new WorkBuddyPiAiAdapter(catalog, hidden ?? (() => []), {
			profiles: () => profiles,
			auth: INERT_AUTH,
			resolveApiKey: async () => shim.token(),
			...resolveAttachments === void 0 ? {} : { resolveAttachments: () => {
				const store = resolveAttachments();
				return store === void 0 ? void 0 : withLegacyImageBudget(store);
			} },
			...resolveImageAccess === void 0 ? {} : { resolveImageAccess }
		}),
		invalidate: () => {
			profiles = /* @__PURE__ */ new Map([[providerId, profile]]);
		}
	};
}
/**
* The WorkBuddy route's adapter: `PiAiAdapter` with the billing rate folded
* into the catalog answers it returns to the DSH model pickers.
*
* `PiAiAdapter.listModels()` and `.resolveModel()` build their answers straight
* from the pi-ai descriptors, which carry no billing fact, so the rate is
* layered on here by looking the model up in the live catalog. Both overrides
* delegate to `super` and then rewrite only the display fields, so streaming,
* capability resolution, and effort mapping stay exactly as `dsh-llm-pi-ai`
* implements them.
*
* A model missing from the catalog (an id the shim would serve but the last
* upstream refresh did not list) falls through with its name untouched rather
* than being dropped: catalog membership is advisory, and the seam tolerates
* serving an unlisted id.
*/
var WorkBuddyPiAiAdapter = class extends PiAiAdapter {
	catalog;
	hidden;
	constructor(catalog, hidden, options) {
		super(options);
		this.catalog = catalog;
		this.hidden = hidden;
	}
	/** Catalog entry for one model id, or undefined when the catalog omits it. */
	infoFor(model) {
		return this.catalog.current().find((entry) => entry.id === model);
	}
	async listModels(provider) {
		const models = await super.listModels(provider);
		const hidden = new Set(this.hidden());
		return models.flatMap((model) => {
			if (hidden.has(model.id)) return [];
			const info = this.infoFor(model.id);
			if (info === void 0) return [model];
			return [{
				...model,
				name: withCatalogDisplay(model.name, info)
			}];
		});
	}
	async resolveModel(provider, model, signal) {
		const resolved = await super.resolveModel(provider, model, signal);
		const info = this.infoFor(model);
		if (info === void 0) return resolved;
		return {
			...resolved,
			name: withCatalogDisplay(resolved.name, info)
		};
	}
};
//#endregion
//#region src/catalog.ts
/**
* WorkBuddy model catalog: a static fallback list captured from the live
* endpoint, replaced by the upstream's dynamic answer once it loads.
*
* @module dsh-workbuddy-oauth/catalog
*/
/**
* Static CLI models observed on the CN endpoint (re-verified against the live
* `/v3/config` document 2026-09-23, including the thinking-effort and billing
* metadata). The upstream refresh replaces this list at startup; it exists so
* the provider registers with a usable catalog even while the first fetch is
* in flight or offline.
*
* The list tracks the `cli` agent's model roster exactly — the 16 models it
* offered that day. The roster churns quickly (`auto`, `kimi-k3-1`,
* `minimax-m3` each appeared or vanished within days, and a competing patch's
* 2026-09-22 snapshot named three ids that were gone a day later), so this
* table is a boot-time placeholder, never a promise: the live fetch
* intersects the day's roster with the document's usable rows, and
* `tests/upstream.spec.ts` pins this table to the same parse so the two
* cannot drift apart silently. Reasoning metadata is verbatim from the live
* document, and the `free` flag follows the normalized `x0.00` credits
* marker.
*
* Deliberately NOT baked in: promotional badges. `限时免费` and friends are
* dynamic console-side promotions with no reliable validity window, so a
* static table would keep them alive long after the offers end. The live
* refresh merges the day's badges best-effort from the console document (see
* `fetchPromoBadges` in upstream.ts); until then the rows simply ship
* without them.
*/
const FALLBACK_WORKBUDDY_MODELS = [
	{
		id: "hy4-preview",
		name: "Hy4 preview",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["high"],
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.29 credits",
			free: false
		}
	},
	{
		id: "hy3",
		name: "Hy3",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.00 credits",
			free: true
		}
	},
	{
		id: "hy3-x",
		name: "Hy3-X",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.05 credits",
			free: false
		}
	},
	{
		id: "deepseek-v4.1-flash",
		name: "Deepseek-V4.1-Flash",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.03 credits",
			free: false
		}
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.79 credits",
			free: false
		}
	},
	{
		id: "glm-5.3-flash",
		name: "GLM-5.3-Flash",
		contextWindow: 1e6,
		maxTokens: 131072,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"high",
				"max"
			],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.06 credits",
			free: false
		}
	},
	{
		id: "glm-5.2",
		name: "GLM-5.2",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.79 credits",
			free: false
		}
	},
	{
		id: "glm-5.1",
		name: "GLM-5.1",
		contextWindow: 2e5,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.79 credits",
			free: false
		}
	},
	{
		id: "glm-5v-turbo",
		name: "GLM-5v-Turbo",
		contextWindow: 2e5,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.71 credits",
			free: false
		}
	},
	{
		id: "minimax-m3",
		name: "MiniMax-M3",
		contextWindow: 512e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.25 credits",
			free: false
		}
	},
	{
		id: "minimax-m2.7",
		name: "MiniMax-M2.7",
		contextWindow: 2e5,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.19 credits",
			free: false
		}
	},
	{
		id: "kimi-k3-1",
		name: "Kimi-K3",
		contextWindow: 1e6,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.62 credits",
			free: false
		}
	},
	{
		id: "kimi-k2.8-preview",
		name: "Kimi-K2.8-Preview",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"high",
				"max"
			],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.77 credits",
			free: false
		}
	},
	{
		id: "kimi-k2.7",
		name: "Kimi-K2.7-Code",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.57 credits",
			free: false
		}
	},
	{
		id: "kimi-k2.6",
		name: "Kimi-K2.6",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.52 credits",
			free: false
		}
	},
	{
		id: "deepseek-v4-pro",
		name: "Deepseek-V4-Pro",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.51 credits",
			free: false
		}
	}
];
/**
* Static CLI models for the international endpoint, captured 2026-09-11 from
* the App-form `/v3/config` document (the 20 ids of its `cli` agent, in order).
*
* Same purpose and same discipline as {@link FALLBACK_WORKBUDDY_MODELS}: it
* covers the window before the first successful fetch and an offline start,
* and it is deliberately *not* a promise about the upstream's current state.
* Reasoning metadata is verbatim from that snapshot. No promo badge is baked
* in: promotions are time-boxed (`modelPromotions` carries `validFrom`/
* `validUntil`), so hard-coding a "Free now" label would keep claiming a
* discount the upstream may have already ended.
*/
const FALLBACK_WORKBUDDY_AI_MODELS = [
	{
		id: "default-model",
		name: "Auto",
		contextWindow: 176e3,
		maxTokens: 24e3,
		supportsImages: true,
		reasoning: {
			supports: false,
			onlyReasoning: false,
			canDisableThinking: true
		},
		billing: { free: false }
	},
	{
		id: "fast-model",
		name: "Fast",
		contextWindow: 2e5,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.34",
			free: false
		}
	},
	{
		id: "balanced-model",
		name: "Balanced",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.59",
			free: false
		}
	},
	{
		id: "primary-model",
		name: "Primary",
		contextWindow: 272e3,
		maxTokens: 72e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x3.31",
			free: false
		}
	},
	{
		id: "deep-model",
		name: "Deep",
		contextWindow: 176e3,
		maxTokens: 24e3,
		supportsImages: true,
		reasoning: {
			supports: false,
			onlyReasoning: false,
			canDisableThinking: true
		},
		billing: {
			credits: "x3.33",
			free: false
		}
	},
	{
		id: "hy4-preview-f",
		name: "Hy4 preview",
		contextWindow: 3e5,
		defaultContextWindow: 3e5,
		supportedContextWindows: [3e5, 1e6],
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["high"],
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			free: false,
			rateUnknown: true
		}
	},
	{
		id: "hy3",
		name: "Hy3",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["low", "high"],
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			free: false,
			rateUnknown: true
		}
	},
	{
		id: "deepseek-v4.1-flash",
		name: "Deepseek-V4.1-Flash",
		contextWindow: 3e5,
		defaultContextWindow: 3e5,
		supportedContextWindows: [3e5, 1e6],
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			free: false,
			rateUnknown: true
		}
	},
	{
		id: "gpt-6-astra",
		name: "GPT-6-Astra",
		contextWindow: 4e5,
		defaultContextWindow: 4e5,
		supportedContextWindows: [4e5, 1e6],
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x6.67",
			free: false
		}
	},
	{
		id: "gpt-5.6-sol",
		name: "GPT-5.6-Sol",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x3.47",
			free: false
		}
	},
	{
		id: "gpt-5.6-terra",
		name: "GPT-5.6-Terra",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x1.39",
			free: false
		}
	},
	{
		id: "gpt-5.6-luna",
		name: "GPT-5.6-Luna",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.14",
			free: false
		}
	},
	{
		id: "gpt-5.5",
		name: "GPT-5.5",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh"
			],
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x3.31",
			free: false
		}
	},
	{
		id: "gpt-5.4",
		name: "GPT-5.4",
		contextWindow: 272e3,
		maxTokens: 72e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh"
			],
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.65",
			free: false
		}
	},
	{
		id: "gpt-5.3-codex",
		name: "GPT-5.3-Codex",
		contextWindow: 272e3,
		maxTokens: 72e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.25",
			free: false
		}
	},
	{
		id: "gemini-3.5-flash",
		name: "Gemini-3.5-Flash",
		contextWindow: 1e6,
		maxTokens: 65536,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.99",
			free: false
		}
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3",
		contextWindow: 1e6,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"high",
				"max"
			],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.79",
			free: false
		}
	},
	{
		id: "glm-5.2",
		name: "GLM-5.2",
		contextWindow: 1e6,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["high", "xhigh"],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.79",
			free: false
		}
	},
	{
		id: "kimi-k3",
		name: "Kimi-K3",
		contextWindow: 1e6,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.62",
			free: false
		}
	},
	{
		id: "kimi-k2.6",
		name: "Kimi-K2.6",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.52",
			free: false
		}
	}
];
/**
* Mutable catalog shared by the shim's `/v1/models` and the adapter.
*
* Visibility is separate from content. A variant whose app has no credentials
* must expose *no* models rather than a fallback roster: the DSH model picker
* drops an empty group, so an empty catalog is exactly how a provider hides
* without touching registration. Serving the fallback to a signed-out user
* instead offers models that can only fail (`store.resolve()` throws on the
* first message), which is worse than showing nothing.
*
* The flag defaults to visible so a directly-constructed catalog behaves as it
* always has; the plugin runtime applies the credential gate.
*/
var WorkBuddyCatalog = class {
	models;
	visible = true;
	useMaximumContextWindow = false;
	hiddenModels = /* @__PURE__ */ new Set();
	constructor(initial = FALLBACK_WORKBUDDY_MODELS) {
		this.models = initial;
	}
	/**
	* Current selectable entries; empty while the variant has no usable
	* credential. Hidden ids are dropped, so this is what the adapter and the
	* model picker read.
	*/
	current() {
		if (!this.visible) return [];
		return this.roster().filter((model) => !this.hiddenModels.has(model.id));
	}
	/**
	* The full roster, without the hidden filter.
	*
	* Distinct from {@link current} so the settings card can render *every* model
	* — including the ones the user hid — with its checkbox un-ticked. Hiding a
	* model is only reversible if the card can still see the hidden row to
	* un-check it, and a roster already filtered down to the visible ids leaves
	* nothing to click. The adapter and picker keep reading `current()`; only the
	* card's visibility list uses this wider view.
	*
	* Empty while the variant has no usable credential, exactly like `current()`.
	*/
	roster() {
		if (!this.visible) return [];
		return this.models.map((model) => this.display(model));
	}
	/** One entry with promotion and context-window selection applied, for display. */
	display(model) {
		const current = modelWithCurrentPromotion(model);
		const maximum = current.supportedContextWindows === void 0 ? void 0 : Math.max(...current.supportedContextWindows);
		return this.useMaximumContextWindow && maximum !== void 0 && maximum > current.contextWindow ? {
			...current,
			defaultContextWindow: current.defaultContextWindow ?? current.contextWindow,
			contextWindow: maximum
		} : current;
	}
	/** Replace the list; callers invalidate their adapter snapshot after this. */
	set(models) {
		this.models = [...models];
	}
	/** Whether this variant's models are exposed at all. */
	isVisible() {
		return this.visible;
	}
	/**
	* Show or hide the whole catalog. Returns whether the value changed, so the
	* caller can skip an invalidation that would re-render an identical list.
	*/
	setVisible(visible) {
		if (this.visible === visible) return false;
		this.visible = visible;
		return true;
	}
	/** Whether the largest declared window is selected (see {@link setUseMaximumContextWindow}). */
	isUsingMaximumContextWindow() {
		return this.useMaximumContextWindow;
	}
	/** Select the largest declared international window where the upstream offers one. */
	setUseMaximumContextWindow(useMaximum) {
		if (this.useMaximumContextWindow === useMaximum) return false;
		this.useMaximumContextWindow = useMaximum;
		return true;
	}
	/**
	* Replace the hidden-model set for this region.
	*
	* Returns whether the set changed, so the caller can skip invalidating the
	* adapter when the toggle was a no-op. Hidden models stay hidden even when the
	* roster is later replaced by a catalog refresh: the rule is about ids, not
	* about the rows that happened to be present when it was set.
	*/
	setHiddenModels(ids) {
		const next = new Set(ids);
		if (next.size === this.hiddenModels.size && [...next].every((id) => this.hiddenModels.has(id))) return false;
		this.hiddenModels = next;
		return true;
	}
	/** The model ids currently hidden, for the status document. */
	hiddenModelIds() {
		return [...this.hiddenModels];
	}
	/** Models to fall back to when the upstream fetch fails; ignores visibility. */
	fallback() {
		return this.models;
	}
};
//#endregion
//#region src/loopback.ts
/**
* Shared loopback gates for the plugin's local HTTP surfaces: the loopback
* shim and the same-origin web-status route. Both are only ever meant to be
* addressed through the machine's loopback interface.
*
* @module dsh-workbuddy-oauth/loopback
*/
/** Loopback hostnames a local plugin surface may be addressed by. */
const LOOPBACK_HOSTS = /* @__PURE__ */ new Set([
	"127.0.0.1",
	"localhost",
	"[::1]"
]);
/** Strip the optional :port from a Host header value, IPv6-bracket aware. */
function hostnameOfHost(host) {
	let hostname = host.trim().toLowerCase();
	if (hostname.startsWith("[")) {
		const end = hostname.indexOf("]");
		return end === -1 ? hostname : hostname.slice(0, end + 1);
	}
	const colon = hostname.lastIndexOf(":");
	if (colon !== -1 && !hostname.slice(0, colon).includes(":") && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon);
	return hostname;
}
/**
* The request's Host header must name the loopback interface. A DNS-rebinding
* page (attacker domain re-resolved to 127.0.0.1) sends its own domain in
* Host, so this check drops those before any routing happens.
*/
function hostIsLoopback(host) {
	if (host === void 0 || host.trim() === "") return false;
	return LOOPBACK_HOSTS.has(hostnameOfHost(host));
}
/**
* A browser-sent Origin (present header) must be loopback. Non-browser
* clients (the plugin's own fetch calls) send no Origin at all and pass.
*/
function originIsLoopback(origin) {
	if (origin === void 0 || origin.trim() === "") return true;
	try {
		const { hostname } = new URL(origin);
		return LOOPBACK_HOSTS.has(hostname) || hostname === "::1";
	} catch {
		return false;
	}
}
//#endregion
//#region src/credentials.ts
/**
* Plugin-owned credential store.
*
* Replaces `dsh-workbuddy-connect`'s desktop-credential reader. Credentials
* come from this plugin's own OAuth flow ({@link ./oauth.ts}) and live in one
* file per account under `$DSH_HOME/workbuddy-oauth/`, so:
*
* - no desktop app is required, and none is read;
* - several accounts can coexist (the file name carries the uid);
* - token refresh writes only our own file.
*
* `expiresAtMs` is epoch **milliseconds** here. The upstream OAuth call returns
* `expiresIn` in seconds, so conversion happens once, at this boundary.
*
* @module dsh-workbuddy-oauth/credentials
*/
/** Directory under the Harness home that holds this plugin's state. */
const STATE_DIR_NAME = "workbuddy-oauth";
/** Prefix of each credential file; the remainder is the account uid. */
const CREDENTIAL_FILE_PREFIX = "workbuddy-";
/** On-disk format version. Readers reject anything else rather than guess. */
const FORMAT_VERSION$5 = 1;
/** Root directory for this plugin's state. */
function stateDir() {
	return join(resolveDshHome(), STATE_DIR_NAME);
}
/** Directory holding one file per account. */
function credentialsDir() {
	return join(stateDir(), "accounts");
}
/**
* Absolute path of one plugin-owned state file.
*
* Everything this plugin writes lives under {@link stateDir()}, so a single
* directory can be deleted to reset it and nothing is scattered across the
* Harness home.
*
* @param name - file name inside the state directory.
*/
function stateFilePath(name) {
	return join(stateDir(), name);
}
/**
* Path of one region's probe-record file.
*
* **Deliberately not the ported default.** `probe-store.ts`'s
* `workbuddyProbePath()` resolves to `$DSH_HOME/.workbuddy-probe.json`, which is
* exactly where `dsh-workbuddy-connect` keeps its own CN records. Sharing that
* file would make two plugins write one document, and while the records are
* account-keyed the *fingerprint basis* is each plugin's own — so a record
* written by one could be judged stale by the other and silently re-probed.
* Per region, because the two upstreams disagree about rates and effort sets
* for the same model ids, so a CN observation must never answer for a global
* row.
*/
function probePathFor(region) {
	return stateFilePath(`probe-${region}.json`);
}
/** Absolute path of one account's credential file. */
function credentialPath(uid) {
	return join(credentialsDir(), `${CREDENTIAL_FILE_PREFIX}${uid}.json`);
}
/** Whether a parsed value looks like a credential document we can trust. */
function isCredentialDocument(value) {
	if (typeof value !== "object" || value === null) return false;
	const document = value;
	if (document.version !== FORMAT_VERSION$5) return false;
	const credential = document.credential;
	if (typeof credential !== "object" || credential === null) return false;
	const candidate = credential;
	return typeof candidate.accessToken === "string" && candidate.accessToken !== "" && typeof candidate.uid === "string" && candidate.uid !== "" && typeof candidate.domain === "string" && typeof candidate.expiresAtMs === "number" && Number.isFinite(candidate.expiresAtMs);
}
/**
* Parse one credential file.
*
* @returns The credential, or `undefined` when the file is absent, malformed
*   or written by an incompatible version. A damaged file is reported as
*   "not signed in" rather than thrown, so one bad account cannot take down
*   the whole pool.
*/
async function readCredential(path) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return;
	}
	try {
		const parsed = JSON.parse(text);
		if (!isCredentialDocument(parsed)) return void 0;
		return normalizeCredential(parsed.credential);
	} catch {
		return;
	}
}
/**
* Fill in derived fields a stored document may predate.
*
* `region` is recomputed from `domain` rather than trusted from disk: it is a
* pure function of the domain, and a stale stored value would silently route
* requests at the wrong region.
*/
function normalizeCredential(stored) {
	return {
		...stored,
		region: regionOfDomain(stored.domain)
	};
}
/**
* Write one account's credential without taking the file lock.
*
* Only for callers that already hold it. `withFileLock` is not reentrant, so a
* caller holding the lock and then calling the locked {@link writeCredential}
* would deadlock against itself until the timeout.
*/
async function writeCredentialUnlocked(credential) {
	const path = credentialPath(credential.uid);
	const document = {
		version: FORMAT_VERSION$5,
		credential
	};
	await mkdir(credentialsDir(), { recursive: true });
	await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, {
		mode: 384,
		dirMode: 448
	});
	return path;
}
/** Write one account's credential atomically, under the file lock. */
async function writeCredential(credential) {
	const path = credentialPath(credential.uid);
	await mkdir(credentialsDir(), { recursive: true });
	return withFileLock(path, () => writeCredentialUnlocked(credential));
}
/** Remove one account's credential file. Returns whether a file was removed. */
async function deleteCredential(uid) {
	const path = credentialPath(uid);
	try {
		await rm(path, { force: false });
		return true;
	} catch {
		return false;
	}
}
/**
* List every stored credential.
*
* Unreadable or unparsable files are skipped rather than failing the listing:
* a single damaged account must not hide the healthy ones.
*/
async function listCredentials() {
	let names;
	try {
		names = await readdir(credentialsDir());
	} catch {
		return [];
	}
	const found = [];
	for (const name of names) {
		if (!name.startsWith("workbuddy-") || !name.endsWith(".json")) continue;
		const credential = await readCredential(join(credentialsDir(), name));
		if (credential !== void 0) found.push(credential);
	}
	return found.sort((a, b) => a.uid.localeCompare(b.uid));
}
/**
* Convert a completed login into a storable credential.
*
* `expiresIn` arrives in seconds and `now` in milliseconds, so the conversion
* happens exactly here.
*
* @param result - Output of {@link LoginClient.complete}.
* @param now - Current time in epoch milliseconds; injectable for tests.
*/
function credentialFromLogin(result, now = Date.now()) {
	return withAccountFields({
		accessToken: result.token.accessToken,
		refreshToken: result.token.refreshToken,
		expiresAtMs: now + result.token.expiresIn * 1e3,
		domain: result.token.domain,
		uid: result.account.uid,
		region: result.region
	}, result.account);
}
/** Attach the optional account fields only when they carry a value. */
function withAccountFields(credential, account) {
	return {
		...credential,
		...account.enterpriseId !== "" ? { enterpriseId: account.enterpriseId } : {},
		...account.nickname !== "" ? { nickname: account.nickname } : {}
	};
}
/** Whether a credential's access token is expired or about to expire. */
function isExpired(credential, marginMs = 6e4, now = Date.now()) {
	return credential.expiresAtMs - marginMs <= now;
}
/**
* A mainland-China mobile number, optionally carrying an `86` country code.
*
* The surrounding `(?<!\d)` / `(?!\d)` guards keep a longer digit run from being
* partially masked: in `113800138000` the inner digits are not a phone number,
* and masking them would mangle an id that merely contains those digits.
*/
const PHONE_PATTERN = /(?<!\d)(?:\+?86[-\s]?)?(1[3-9]\d{9})(?!\d)/gu;
/**
* How many leading and trailing digits stay readable; the rest become `*`.
*
* Two, not three. The first three digits of a mainland mobile number are the
* carrier prefix, not personal data — but the fourth is the first digit of the
* subscriber's own segment, and with three visible on each side only five
* digits are hidden out of eleven. Two leaves seven hidden and still tells two
* accounts apart at a glance.
*/
const PHONE_VISIBLE_DIGITS = 2;
/**
* Mask any mobile number inside a display name.
*
* Applied at the *display* boundary only: the credential file keeps the real
* nickname, so nothing is lost and a later feature can still use it. A name that
* merely contains a number — `张三 13800138000` — is masked in place, because
* redacting only exact matches would leak the common case.
*
* A country-code prefix the user typed is kept (`+86` is not personal data); only
* the number itself is redacted.
*
* @param text - the raw display name.
* @returns the name with every mobile number reduced to `2 digits + stars + 2`.
*/
function maskPhoneNumbers(text) {
	return text.replace(PHONE_PATTERN, (whole, digits) => {
		const stars = "*".repeat(Math.max(0, digits.length - 4));
		const masked = `${digits.slice(0, PHONE_VISIBLE_DIGITS)}${stars}${digits.slice(-2)}`;
		return whole.replace(digits, masked);
	});
}
/**
* An email address, as it commonly appears in a nickname.
*
* The local part is required to be non-empty and the domain to carry at least
* one dot, so a bare `user@host` (an internal id, not an address) is left alone.
* The leading guard keeps a match from starting mid-token.
*/
const EMAIL_PATTERN = /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/gu;
/** Leading/trailing characters of the local part kept when there is room. */
const EMAIL_VISIBLE_CHARS = 2;
/**
* Reduce a local part to a fixed, short form with the middle hidden.
*
* **Short by design.** The masked name is the account label in every list, so a
* faithful-looking mask is also a wide one: `2*********@gmail.com` is twenty
* characters and stretches the whole table it appears in. The middle collapses
* to a *single* star regardless of how much it hides, which is what keeps the
* label's width bounded rather than proportional to the address.
*
* At least one character is always hidden, including for short local parts —
* `ab` masks to `a*`, not to a form that reveals both characters.
*/
function maskLocalPart(local) {
	if (local.length <= 1) return "*";
	if (local.length >= 5) return `${local.slice(0, EMAIL_VISIBLE_CHARS)}*${local.slice(-2)}`;
	return local.length >= 3 ? `${local.slice(0, 1)}*${local.slice(-1)}` : `${local.slice(0, 1)}*`;
}
/**
* Drop the domain's last label (its TLD).
*
* `gmail.com` names a provider, but `.com` names nothing; keeping only the
* registrable part shortens every address by a constant amount. A multi-label
* domain keeps all but its final label, so `example.com.cn` becomes
* `example.com`.
*/
function shortenDomain(domain) {
	return domain.replace(/\.[A-Za-z0-9-]+$/, "");
}
/**
* Mask the local part of any email address inside a display name.
*
* Accounts are frequently named after the address they signed up with, and the
* local part is the identifying half — `alice1990` names a person, while
* `example` names only a provider. So the local part keeps its first and last
* {@link EMAIL_VISIBLE_CHARS} characters with one star between them, and the TLD
* is dropped: `alice1990@example.com` renders as `al*90@example`.
*
* Like {@link maskPhoneNumbers}, this is a *display* transform only: the stored
* nickname keeps the real value.
*
* @param text - the raw display name.
* @returns the name with every address shortened to `ab*cd@provider`.
*/
function maskEmailAddresses(text) {
	return text.replace(EMAIL_PATTERN, (whole, local, domain) => `${maskLocalPart(local)}@${shortenDomain(domain)}`);
}
/**
* Redact every personal identifier this plugin knows how to recognize.
*
* One entry point so a new identifier type cannot be added to one surface and
* forgotten on another: every caller that renders a name goes through here.
*/
function maskPersonalData(text) {
	return maskEmailAddresses(maskPhoneNumbers(text));
}
/**
* Human-readable account label for status output.
*
* The nickname is masked rather than returned raw: an account nicknamed with its
* own phone number or email address would otherwise be printed verbatim by every
* command, the settings card, and the status document.
*/
function displayNameOf(credential) {
	if (credential.nickname !== void 0 && credential.nickname !== "") return maskPersonalData(credential.nickname);
	return credential.uid.slice(0, 8);
}
//#endregion
//#region src/refresh.ts
/**
* Token refresh.
*
* Two properties here are account-safety properties, not conveniences.
*
* ## 1. One refresh at a time per account (single flight)
*
* The upstream **rotates** the refresh token: the response carries a new one
* and the old one is spent. Two concurrent refreshes for the same account
* therefore race — the second sends a token the first already consumed, which
* the upstream reads as replay of a used credential. That is the shape of a
* stolen-token attack, and it is exactly what risk control is looking for.
*
* In-process callers are de-duplicated through a shared promise, so N callers
* cause one request. The cross-process case is handled by serializing the
* whole read-refresh-write cycle under the credential file lock, so a second
* process re-reads the freshly committed token and skips its refresh.
*
* ## 2. Do not refresh on a timer
*
* Refreshing in the background "just in case" multiplies credential traffic
* for no benefit. Refresh lazily, only when a request actually needs a token
* that is at or near expiry, with a margin so a token cannot expire mid-flight.
*
* The shape of the request (POST, `X-Refresh-Token`, the `X-Auth-Refresh-Source`
* discriminator) follows the reference implementations, which are the ones
* observed working against the live upstream.
*
* @module dsh-workbuddy-oauth/refresh
*/
/** Endpoint that exchanges a refresh token for a new access token. */
const REFRESH_PATH = "/v2/plugin/auth/token/refresh";
/**
* Refresh this long before expiry.
*
* Five minutes matches the reference implementations and is comfortably longer
* than one chat turn, so a token cannot expire between being checked and being
* used.
*/
const REFRESH_MARGIN_MS = 3e5;
/** User agent for refresh calls. */
const REFRESH_USER_AGENT = "CLI/2.63.2 CodeBuddy/2.63.2";
/** Headers the refresh endpoint expects. */
function refreshHeaders(credential) {
	const { origin } = regionEndpoints(credential.region);
	const headers = {
		"Content-Type": "application/json",
		Accept: "application/json, text/plain, */*",
		"X-Requested-With": "XMLHttpRequest",
		"User-Agent": REFRESH_USER_AGENT,
		Origin: origin,
		Referer: `${origin}/`,
		"X-Refresh-Token": credential.refreshToken,
		"X-Auth-Refresh-Source": credential.region === "cn" ? "workbuddy" : "plugin",
		"X-User-Id": credential.uid,
		"X-CodeBuddy-Request": "1",
		"Accept-Language": credential.region === "global" ? "en-US" : "zh-CN"
	};
	if (credential.domain !== "") headers["X-Domain"] = credential.domain;
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") headers["X-Enterprise-Id"] = credential.enterpriseId;
	return headers;
}
/**
* Whether a credential needs refreshing.
*
* @param credential - The stored credential.
* @param now - Current epoch milliseconds.
* @param marginMs - Refresh when expiry is nearer than this.
*/
function needsRefresh(credential, now = Date.now(), marginMs = REFRESH_MARGIN_MS) {
	if (credential.refreshToken === "") return false;
	return credential.expiresAtMs - marginMs <= now;
}
/** Pull the new tokens out of the upstream envelope, tolerating its nesting. */
function extractTokens(payload) {
	if (typeof payload !== "object" || payload === null) return {};
	const first = payload["data"];
	const inner = typeof first === "object" && first !== null && "data" in first ? first["data"] : first;
	if (typeof inner !== "object" || inner === null) return {};
	const body = inner;
	const result = {};
	if (typeof body["accessToken"] === "string") result.accessToken = body["accessToken"];
	if (typeof body["refreshToken"] === "string") result.refreshToken = body["refreshToken"];
	if (typeof body["expiresIn"] === "number" && Number.isFinite(body["expiresIn"])) result.expiresIn = body["expiresIn"];
	return result;
}
/** In-process single-flight table, keyed by uid. */
const inFlight = /* @__PURE__ */ new Map();
/**
* Refresh one account's token if needed.
*
* Concurrent calls for the same uid share one request, and the cycle is
* serialized under the credential file lock so a second process re-reads the
* committed token instead of replaying a spent refresh token.
*
* If a `force: true` caller arrives while a non-forced refresh is in flight, it
* waits for the active flight and only skips forcing if the returned credential
* already carries a fresher token than `staleAccessToken`.
*
* @param uid - Account to refresh; its stored credential is the input.
* @param deps - Optional fetch/clock overrides.
*/
async function refreshCredential(uid, deps = {}) {
	const existing = inFlight.get(uid);
	if (existing !== void 0) {
		if (deps.force !== true || existing.forced) return existing.promise;
		const prior = await existing.promise;
		if (prior.status !== "failed" && deps.staleAccessToken !== void 0 && prior.credential.accessToken !== deps.staleAccessToken) return prior;
		const nextExisting = inFlight.get(uid);
		if (nextExisting !== void 0 && nextExisting.forced) return nextExisting.promise;
	}
	const run = (async () => {
		const path = credentialPath(uid);
		if (await readCredential(path) === void 0) return {
			status: "failed",
			reason: "Stored credential is missing or damaged; please sign in again."
		};
		return withFileLock(path, async () => {
			const stored = await readCredential(path);
			if (stored === void 0) return {
				status: "failed",
				reason: "Stored credential is missing or damaged; please sign in again."
			};
			const now = (deps.now ?? Date.now)();
			if (deps.force === true && deps.staleAccessToken !== void 0 && stored.accessToken !== deps.staleAccessToken) return {
				status: "not-needed",
				credential: stored
			};
			if (deps.force !== true && !needsRefresh(stored, now)) return {
				status: "not-needed",
				credential: stored
			};
			if (stored.refreshToken === "") return {
				status: "failed",
				reason: "No refresh token available; please sign in again.",
				permanent: true
			};
			const fetchImpl = deps.fetchImpl ?? fetch;
			const { base } = regionEndpoints(stored.region);
			let response;
			try {
				response = await fetchImpl(`${base}${REFRESH_PATH}`, {
					method: "POST",
					headers: refreshHeaders(stored),
					body: "{}",
					signal: AbortSignal.timeout(deps.timeoutMs ?? 3e4)
				});
			} catch (error) {
				return {
					status: "failed",
					reason: `Token refresh request failed: ${error instanceof Error ? error.message : String(error)}`
				};
			}
			const text = await response.text().catch(() => "");
			let payload;
			try {
				payload = JSON.parse(text);
			} catch {
				return {
					status: "failed",
					reason: `Token refresh returned non-JSON (HTTP ${response.status})`
				};
			}
			const tokens = extractTokens(payload);
			if (tokens.accessToken === void 0 || tokens.accessToken === "") return {
				status: "failed",
				reason: `Token refresh returned no new access token: ${typeof payload === "object" && payload !== null && "msg" in payload ? String(payload["msg"]) : `HTTP ${response.status}`}`,
				permanent: response.status === 401
			};
			const refreshed = {
				...stored,
				accessToken: tokens.accessToken,
				refreshToken: tokens.refreshToken ?? stored.refreshToken,
				expiresAtMs: tokens.expiresIn !== void 0 ? now + tokens.expiresIn * 1e3 : stored.expiresAtMs
			};
			await writeCredentialUnlocked(refreshed);
			return {
				status: "refreshed",
				credential: refreshed
			};
		}, { waitMs: 6e4 });
	})();
	const flight = {
		promise: run,
		forced: deps.force === true
	};
	inFlight.set(uid, flight);
	try {
		return await run;
	} finally {
		if (inFlight.get(uid) === flight) inFlight.delete(uid);
	}
}
//#endregion
//#region src/channel-rewrite.ts
/**
* Neutralize the CN gateway's content fingerprints in the instruction message.
*
* Measured 2026-11-13 on the live CN endpoint: the gateway answers
* `400` / `11128` ("Illegal API invocation from an unapproved channel") when the
* **system** message matches a literal blocklist of third-party harness
* prompts. The same bytes as a `user` message pass, and rewording a matched
* phrase also passes — so it is a string comparison, not a semantic one.
*
* The table below comes from `CARVIN94/dsh-router-codebuddy` (MIT), which
* measured the same wall on 2026-10-29 and documented why each row is shaped the
* way it is. Two of its findings were re-confirmed here independently: the
* `@`-paths paragraph is a *combined* fingerprint (each sentence alone is
* accepted, the paragraph together is not), and the smallest triggering span is
* the first ~112 characters of that paragraph. That is why the table works
* sentence by sentence instead of replacing whole paragraphs — a host rewording
* would break a paragraph-sized literal, while a sentence-sized one only needs
* its own row updated.
*
* Rewriting (rather than demoting the role) is the first-line recovery because
* it keeps the instructions in `system`, where their authority belongs. The role
* demotion in `./shim.ts` remains the fallback for a fingerprint this table has
* not learned yet.
*
* @module dsh-workbuddy-oauth/channel-rewrite
*/
/**
* Literal → paraphrase pairs, matched anywhere in the text.
*
* Each `to` differs from its `from` and does not contain any other `from`, so
* applying the table twice is a no-op. When nothing matches, the input is
* returned byte-for-byte unchanged — a request the gateway already accepts is
* never altered.
*/
const CHANNEL_GATE_PHRASES = [
	["You are an AI agent powered by DeepSeek Harness", "You are an AI agent running inside DeepSeek Harness"],
	["You are a coding agent powered by the ", "You are a coding agent running on the "],
	["You are interacting with the user through the DeepSeek Harness Web GUI", "You are working with the user inside the DeepSeek Harness Web GUI"],
	["Agent Teams is available in this session", "Agent Teams is enabled for this session"],
	["Tokens prefixed with @ are paths the user explicitly referenced.", "Paths that begin with @ are the ones the user explicitly referenced."],
	["Relative paths resolve from the workspace root", "Relative paths are resolved against the workspace root"],
	["absolute paths identify files or directories on the host.", "absolute paths point at files or directories on the host."],
	["A trailing slash marks a directory:", "A trailing slash indicates a directory:"],
	["list it when its contents matter.", "list it whenever its contents matter."],
	["Anything else is a file:", "Everything else is a file:"],
	["use the read tool when its contents are needed,", "use the read tool whenever you need its contents,"],
	["and do not claim to have inspected it before reading.", "and never claim to have inspected it before reading it."],
	["@\"...\" quotes a path containing spaces.", "A path containing spaces is quoted with @\"...\"."]
];
/** Rewrite every known fingerprint in one string. Idempotent. */
function rewriteChannelPhrases(text) {
	let out = text;
	for (const [from, to] of CHANNEL_GATE_PHRASES) if (out.includes(from)) out = out.replaceAll(from, to);
	return out;
}
/** Roles whose text the gateway scans. Tool payloads and user turns are left alone. */
const SCANNED_ROLES = /* @__PURE__ */ new Set([
	"system",
	"developer",
	"assistant"
]);
/**
* Apply {@link rewriteChannelPhrases} to the scanned messages of a chat body.
*
* Returns the input **unchanged** (same string, not a re-serialization) when
* nothing matched, so a passing request keeps its exact bytes — and when the
* body is not a JSON object, since there is nothing to edit.
*
* @param source - the serialized chat body.
*/
function rewriteChannelFingerprints(source) {
	let body;
	try {
		body = JSON.parse(source);
	} catch {
		return source;
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return source;
	const messages = body["messages"];
	if (!Array.isArray(messages)) return source;
	let changed = false;
	for (const message of messages) {
		if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
		const wrapped = message;
		const role = wrapped["role"];
		if (typeof role !== "string" || !SCANNED_ROLES.has(role)) continue;
		const content = wrapped["content"];
		if (typeof content === "string") {
			const rewritten = rewriteChannelPhrases(content);
			if (rewritten !== content) {
				wrapped["content"] = rewritten;
				changed = true;
			}
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
			const wrappedBlock = block;
			if (wrappedBlock["type"] !== "text" || typeof wrappedBlock["text"] !== "string") continue;
			const rewritten = rewriteChannelPhrases(wrappedBlock["text"]);
			if (rewritten !== wrappedBlock["text"]) {
				wrappedBlock["text"] = rewritten;
				changed = true;
			}
		}
	}
	return changed ? JSON.stringify(body) : source;
}
//#endregion
//#region src/brand.ts
/**
* Centralized branding & namespacing constants for DSH WorkBuddy Pro.
*
* Keeping every package/route/provider identifier in one Node-free module
* minimizes diff surface against upstream `molly-ovo/dsh-workbuddy-oauth` so
* automated upstream merges stay clean.
*
* @module dsh-workbuddy-pro/brand
*/
/** npm / DSH bundle package name. */
const PLUGIN_PACKAGE_NAME = "dsh-workbuddy-pro";
/** Host Cordis plugin name. */
const CORDIS_PLUGIN_NAME = "llm-workbuddy-pro";
/** Provider id for China (domestic) WorkBuddy accounts. */
const PROVIDER_CN = "workbuddy-pro";
/** Provider id for Global (international) WorkBuddy accounts. */
const PROVIDER_GLOBAL = "workbuddy-pro-ai";
/** Read-only status endpoint path. */
const STATUS_PATH = "/plugins/dsh-workbuddy-pro/status";
/** CN control endpoint path. */
const CONTROL_PATH_CN = "/plugins/dsh-workbuddy-pro/control";
/** Global control endpoint path. */
const CONTROL_PATH_GLOBAL = "/plugins/dsh-workbuddy-pro/ai/control";
/** Control authorization header name. */
const CONTROL_KEY_HEADER = "x-workbuddy-pro-key";
/** Native DSH-Go panel id (matches package.json dshGo.contributes.panels). */
const DSHGO_PANEL_ID = "wb-pro-console";
/** Native DSH-Go composer capsule id (matches package.json dshGo.contributes["composer.actions"]). */
const DSHGO_COMPOSER_ACTION_ID = "open-wb-pro";
/** Log line prefix. */
const LOG_PREFIX = "dsh-workbuddy-pro";
//#endregion
//#region src/scoped-cooldown.ts
/**
* Typed, scoped cooldown tracking for multi-account pools.
*
* Upstream `dsh-workbuddy-oauth` stores a single flat `uid → untilMs` map.
* That collapses three distinct failure domains into one:
*
* - `hard_credit` (429 / 14018) means the account has no paid credits, yet
*   free models (`x0.00`, e.g. `hy4flash-free`) still answer 200 OK.
* - `soft_rate` (429 / 6004 with `resetAt`) is a per-model window; other
*   models on the same account remain usable.
* - `account_restricted` (403 / 11140) and dead sessions (401) affect the
*   whole account across every model.
*
* Scoped cooldowns keep free models alive on zero-credit accounts, prevent
* a free-model daily window from blocking paid models, and carry the failure
* kind & detail so the UI and `/wb-status` can explain *why* an account is
* parked.
*
* @module dsh-workbuddy-pro/scoped-cooldown
*/
const FORMAT_VERSION$4 = 1;
/** Persisted file name under `$DSH_HOME/workbuddy-oauth/`. */
const SCOPED_COOLDOWN_FILENAME = "scoped-cooldowns.json";
/** Map a failure kind and optional model id to its proper cooldown scope. */
function scopeForKind(kind, modelId) {
	if (kind === "hard_credit") return { scope: "paid" };
	if (kind === "soft_rate" && modelId !== void 0 && modelId.trim() !== "") return {
		scope: "model",
		modelId: modelId.trim()
	};
	return { scope: "account" };
}
/** Stable deduplication key for one scoped entry. */
function scopedCooldownKey(entry) {
	return `${entry.uid}|${entry.scope}|${entry.scope === "model" ? entry.modelId ?? "" : ""}`;
}
/** Whether a single cooldown entry blocks `request` at `now`. */
function entryBlocksRequest(entry, request, now = Date.now()) {
	if (entry.untilMs <= now) return false;
	if (entry.scope === "account") return true;
	if (entry.scope === "paid") return request.isFreeModel !== true;
	if (entry.scope === "model") {
		if (request.modelId === void 0 || request.modelId === "") return false;
		return entry.modelId === request.modelId;
	}
	return false;
}
/**
* Longest active cooldown blocking `uid` for `request`, or `undefined` when
* the account is ready to serve it.
*/
function blockingCooldownFor(entries, uid, request = {}, now = Date.now()) {
	let longest;
	for (const entry of entries) {
		if (entry.uid !== uid) continue;
		if (!entryBlocksRequest(entry, request, now)) continue;
		if (longest === void 0 || entry.untilMs > longest.untilMs) longest = entry;
	}
	return longest;
}
/** Whether `uid` is blocked from serving `request` at `now`. */
function isBlockedForRequest(entries, uid, request = {}, now = Date.now()) {
	return blockingCooldownFor(entries, uid, request, now) !== void 0;
}
/** All unexpired cooldown entries belonging to `uid`, sorted soonest-first. */
function activeCooldownsForUid(entries, uid, now = Date.now()) {
	const result = [];
	for (const entry of entries) if (entry.uid === uid && entry.untilMs > now) result.push(entry);
	return result.sort((a, b) => a.untilMs - b.untilMs);
}
/**
* Earliest recovery timestamp when EVERY candidate uid is blocked for
* `request`, or `undefined` when at least one candidate is ready now.
*/
function earliestReadyAtForRequest(uids, entries, request = {}, now = Date.now()) {
	if (uids.length === 0) return void 0;
	const list = Array.isArray(entries) ? entries : [...entries];
	let soonest;
	for (const uid of uids) {
		const blocking = blockingCooldownFor(list, uid, request, now);
		if (blocking === void 0) return void 0;
		if (soonest === void 0 || blocking.untilMs < soonest) soonest = blocking.untilMs;
	}
	return soonest;
}
const VALID_SCOPES = /* @__PURE__ */ new Set([
	"account",
	"paid",
	"model"
]);
const VALID_KINDS = /* @__PURE__ */ new Set([
	"hard_credit",
	"soft_rate",
	"server",
	"account_restricted",
	"session_dead"
]);
function isEntry(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const e = value;
	if (typeof e["uid"] !== "string" || e["uid"] === "") return false;
	if (typeof e["scope"] !== "string" || !VALID_SCOPES.has(e["scope"])) return false;
	if (typeof e["kind"] !== "string" || !VALID_KINDS.has(e["kind"])) return false;
	if (typeof e["untilMs"] !== "number" || !Number.isFinite(e["untilMs"])) return false;
	if (typeof e["updatedAtMs"] !== "number" || !Number.isFinite(e["updatedAtMs"])) return false;
	if (e["modelId"] !== void 0 && typeof e["modelId"] !== "string") return false;
	if (e["detail"] !== void 0 && typeof e["detail"] !== "string") return false;
	return true;
}
function isDocument(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const doc = value;
	if (doc.version !== FORMAT_VERSION$4) return false;
	if (!Array.isArray(doc.entries)) return false;
	return doc.entries.every(isEntry);
}
function scopedCooldownPath() {
	return stateFilePath(SCOPED_COOLDOWN_FILENAME);
}
const pendingScopedWrites = /* @__PURE__ */ new Set();
/** Resolves when every fire-and-forget scoped cooldown write has settled. */
function awaitScopedCooldownWrites() {
	return Promise.allSettled([...pendingScopedWrites]);
}
/** Read unexpired scoped cooldowns keyed by {@link scopedCooldownKey}. */
async function readScopedCooldowns(now = Date.now()) {
	const path = scopedCooldownPath();
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return /* @__PURE__ */ new Map();
	}
	try {
		const parsed = JSON.parse(text);
		if (!isDocument(parsed)) return /* @__PURE__ */ new Map();
		const map = /* @__PURE__ */ new Map();
		for (const entry of parsed.entries) if (entry.untilMs > now) map.set(scopedCooldownKey(entry), entry);
		return map;
	} catch {
		return /* @__PURE__ */ new Map();
	}
}
async function readScopedCooldownsAtPath(path, now) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return /* @__PURE__ */ new Map();
	}
	try {
		const parsed = JSON.parse(text);
		if (!isDocument(parsed)) return /* @__PURE__ */ new Map();
		const map = /* @__PURE__ */ new Map();
		for (const entry of parsed.entries) if (entry.untilMs > now) map.set(scopedCooldownKey(entry), entry);
		return map;
	} catch {
		return /* @__PURE__ */ new Map();
	}
}
async function persistMapUnlocked(path, map) {
	const entries = [...map.values()].sort((a, b) => scopedCooldownKey(a).localeCompare(scopedCooldownKey(b)));
	await writeFileAtomic(path, `${JSON.stringify({
		version: FORMAT_VERSION$4,
		entries
	}, null, 2)}\n`, {
		mode: 384,
		dirMode: 448
	});
}
/** Merge one scoped cooldown entry into disk state atomically (full RMW under file lock). */
async function writeScopedCooldown(entry, now = Date.now()) {
	const path = scopedCooldownPath();
	const dir = stateFilePath(".");
	const task = (async () => {
		await mkdir(dir, { recursive: true });
		await withFileLock(path, async () => {
			const current = await readScopedCooldownsAtPath(path, now);
			current.set(scopedCooldownKey(entry), entry);
			await persistMapUnlocked(path, current);
		});
	})();
	pendingScopedWrites.add(task);
	task.catch(() => {}).finally(() => {
		pendingScopedWrites.delete(task);
	});
	return task;
}
/** Remove all scoped cooldowns for one uid (or all uids when omitted) under file lock. */
async function clearScopedCooldowns(uid, now = Date.now()) {
	const path = scopedCooldownPath();
	const dir = stateFilePath(".");
	await mkdir(dir, { recursive: true });
	return withFileLock(path, async () => {
		const current = await readScopedCooldownsAtPath(path, now);
		let removed = 0;
		if (uid === void 0) {
			removed = current.size;
			current.clear();
		} else for (const [key, entry] of current) if (entry.uid === uid) {
			current.delete(key);
			removed += 1;
		}
		if (removed === 0) return 0;
		await persistMapUnlocked(path, current);
		return removed;
	});
}
//#endregion
//#region src/native-accel.ts
/**
* Optional native Rust N-API accelerator (`rust/wbpro-fast`) for host-side
* multi-account candidate scoring, SSE stream telemetry parsing, and batch
* pool quota aggregation, with transparent pure-TypeScript fallback.
*
* Set `WBPRO_FORCE_JS=1` to force the pure-TypeScript fallback (used by parity tests).
*
* @module dsh-workbuddy-pro/native-accel
*/
const CREDIT_FLAG_MEASURED = 1;
const CREDIT_FLAG_UNLIMITED = 2;
const STRATEGY_CODE = {
	"expire-first": 0,
	"sequential": 1,
	"most-credits": 2,
	"round-robin": 3
};
const REASON_BY_CODE = [
	"none",
	"manual_pin",
	"session_affinity",
	"free_zero_credit",
	"strategy",
	"all_cooled_fallback"
];
const HEALTH_CODE = {
	ready: 0,
	low: 1,
	empty: 2,
	cooling: 3,
	restricted: 4,
	session_dead: 5,
	disabled: 6
};
const EXPIRY_BUCKET_MS$1 = 864e5;
let cachedAddon;
function loadAddon() {
	if (process.env["WBPRO_FORCE_JS"] === "1") return null;
	if (cachedAddon !== void 0) return cachedAddon;
	try {
		const dir = dirname(fileURLToPath(import.meta.url));
		const req = createRequire(import.meta.url);
		const candidates = [
			process.env["WBPRO_NATIVE_PATH"],
			join(dir, "..", "rust", "wbpro-fast", "wbpro-fast.node"),
			join(dir, "..", "rust", "wbpro-fast", `wbpro-fast.${process.platform}-${process.arch}.node`),
			join(dir, "..", "rust", "wbpro-fast", "target", "release", "wbpro_fast.node")
		].filter((p) => typeof p === "string" && p !== "");
		for (const candidate of candidates) {
			if (!existsSync(candidate)) continue;
			try {
				const mod = req(candidate);
				if (typeof mod.scoreCandidatesFast === "function" && typeof mod.parseSseTelemetryBuffer === "function" && typeof mod.aggregatePoolQuotaFast === "function") {
					cachedAddon = mod;
					return cachedAddon;
				}
			} catch {}
		}
	} catch {}
	cachedAddon = null;
	return null;
}
/** Reset cached addon state (used by parity tests). */
function resetNativeAccelCache() {
	cachedAddon = void 0;
}
/** Whether the compiled Rust `wbpro-fast` N-API addon is currently active. */
function isNativeAccelActive() {
	return loadAddon() !== null;
}
function effectiveCreditJs(total, flags) {
	if ((flags & 1) === 0) return void 0;
	if ((flags & 2) !== 0) return Number.POSITIVE_INFINITY;
	return Number.isFinite(total) ? Math.max(0, total) : 0;
}
function isKnownEmptyJs(total, flags) {
	const v = effectiveCreditJs(total, flags);
	return v !== void 0 && v <= 0;
}
function isKnownFundedJs(total, flags) {
	const v = effectiveCreditJs(total, flags);
	return v !== void 0 && v > 0;
}
function expiryBucketJs(soonestMs) {
	return Number.isFinite(soonestMs) && soonestMs > 0 ? Math.floor(soonestMs / EXPIRY_BUCKET_MS$1) : Number.POSITIVE_INFINITY;
}
/** Pure-TS multi-account candidate scorer (fallback & parity oracle). */
function scoreCandidatesJs(input) {
	const n = Math.min(input.expiresAtMs.length, input.creditsTotal.length, input.creditsFlags.length, input.soonestExpiryMs.length, input.blockedUntilMs.length);
	if (n === 0) return {
		winnerIdx: -1,
		nextCursor: input.cursor,
		reason: "none",
		readyCount: 0,
		viableCount: 0
	};
	const live = [];
	for (let i = 0; i < n; i++) if ((input.expiresAtMs[i] ?? 0) > input.nowMs) live.push(i);
	const base = live.length > 0 ? live : Array.from({ length: n }, (_, i) => i);
	const ready = [];
	for (let k = 0; k < base.length; k++) {
		const i = base[k];
		if ((input.blockedUntilMs[i] ?? 0) <= input.nowMs) ready.push(i);
	}
	if (ready.length === 0) {
		let best = base[0];
		let bestUntil = input.blockedUntilMs[best] ?? 0;
		for (let k = 1; k < base.length; k++) {
			const i = base[k];
			const u = input.blockedUntilMs[i] ?? 0;
			if (u < bestUntil) {
				bestUntil = u;
				best = i;
			}
		}
		return {
			winnerIdx: best,
			nextCursor: 0,
			reason: "all_cooled_fallback",
			readyCount: 0,
			viableCount: 0
		};
	}
	const pickRing = (arr) => {
		const pos = (input.cursor % arr.length + arr.length) % arr.length;
		return {
			idx: arr[pos],
			next: (pos + 1) % arr.length
		};
	};
	if (input.pinnedIdx >= 0 && ready.includes(input.pinnedIdx)) return {
		winnerIdx: input.pinnedIdx,
		nextCursor: input.cursor,
		reason: "manual_pin",
		readyCount: ready.length,
		viableCount: ready.length
	};
	if (input.isFreeModel) {
		const zero = ready.filter((i) => isKnownEmptyJs(input.creditsTotal[i] ?? 0, input.creditsFlags[i] ?? 0));
		const preferred = zero.length > 0 ? zero : ready;
		if (input.sessionIdx >= 0 && preferred.includes(input.sessionIdx)) return {
			winnerIdx: input.sessionIdx,
			nextCursor: input.cursor,
			reason: "session_affinity",
			readyCount: ready.length,
			viableCount: preferred.length
		};
		const r = pickRing(preferred);
		return {
			winnerIdx: r.idx,
			nextCursor: r.next,
			reason: zero.length > 0 ? "free_zero_credit" : "strategy",
			readyCount: ready.length,
			viableCount: preferred.length
		};
	}
	const viable = ready.filter((i) => !isKnownEmptyJs(input.creditsTotal[i] ?? 0, input.creditsFlags[i] ?? 0));
	const pool = viable.length > 0 ? viable : ready;
	if (input.sessionIdx >= 0 && pool.includes(input.sessionIdx)) return {
		winnerIdx: input.sessionIdx,
		nextCursor: input.cursor,
		reason: "session_affinity",
		readyCount: ready.length,
		viableCount: pool.length
	};
	if (input.strategy === "expire-first" || input.strategy === "most-credits") {
		const scoreOf = (i) => {
			const t = input.creditsTotal[i] ?? 0;
			const f = input.creditsFlags[i] ?? 0;
			const fundedRank = isKnownFundedJs(t, f) ? 0 : 1;
			const balRank = -(effectiveCreditJs(t, f) ?? -1);
			const expRank = expiryBucketJs(input.soonestExpiryMs[i] ?? 0);
			return input.strategy === "most-credits" ? [
				fundedRank,
				balRank,
				expRank
			] : [
				fundedRank,
				expRank,
				balRank
			];
		};
		const cmp = (a, b) => a[0] !== b[0] ? a[0] - b[0] : a[1] !== b[1] ? a[1] - b[1] : a[2] !== b[2] ? a[2] - b[2] : 0;
		let best = scoreOf(pool[0]);
		let tied = [pool[0]];
		for (let k = 1; k < pool.length; k++) {
			const i = pool[k];
			const sc = scoreOf(i);
			const d = cmp(sc, best);
			if (d < 0) {
				best = sc;
				tied = [i];
			} else if (d === 0) tied.push(i);
		}
		if (tied.length === 1) return {
			winnerIdx: tied[0],
			nextCursor: input.cursor,
			reason: "strategy",
			readyCount: ready.length,
			viableCount: pool.length
		};
		const r = pickRing(tied);
		return {
			winnerIdx: r.idx,
			nextCursor: r.next,
			reason: "strategy",
			readyCount: ready.length,
			viableCount: pool.length
		};
	}
	if (input.strategy === "sequential") {
		let winner = pool[0];
		if (!isKnownFundedJs(input.creditsTotal[winner] ?? 0, input.creditsFlags[winner] ?? 0)) for (let k = 1; k < pool.length; k++) {
			const i = pool[k];
			if (isKnownFundedJs(input.creditsTotal[i] ?? 0, input.creditsFlags[i] ?? 0)) {
				winner = i;
				break;
			}
		}
		return {
			winnerIdx: winner,
			nextCursor: input.cursor,
			reason: "strategy",
			readyCount: ready.length,
			viableCount: pool.length
		};
	}
	const r = pickRing(pool);
	return {
		winnerIdx: r.idx,
		nextCursor: r.next,
		reason: "strategy",
		readyCount: ready.length,
		viableCount: pool.length
	};
}
/** Score multi-account candidates via Rust `wbpro-fast` when built, else pure-TS fallback. */
function scoreCandidatesFast(input) {
	const addon = loadAddon();
	if (addon !== null) {
		const raw = addon.scoreCandidatesFast(STRATEGY_CODE[input.strategy], input.nowMs, Math.max(0, Math.trunc(input.cursor)), input.isFreeModel, input.pinnedIdx, input.sessionIdx, input.expiresAtMs, input.creditsTotal, input.creditsFlags, input.soonestExpiryMs, input.blockedUntilMs);
		return {
			winnerIdx: raw.winnerIdx,
			nextCursor: raw.nextCursor,
			reason: REASON_BY_CODE[raw.reasonCode] ?? "none",
			readyCount: raw.readyCount,
			viableCount: raw.viableCount
		};
	}
	return scoreCandidatesJs(input);
}
/** Pure-TS SSE stream telemetry parser (fallback & parity oracle). */
function parseSseTelemetryJs(buf) {
	const text = Buffer.isBuffer(buf) ? buf.toString("utf8") : buf;
	let eventCount = 0;
	let dataLines = 0;
	let sawDone = false;
	let hasError = false;
	let promptTokens = 0;
	let completionTokens = 0;
	let totalTokens = 0;
	let reasoningTokens = 0;
	let cachedTokens = 0;
	let contentBytes = 0;
	let reasoningBytes = 0;
	let finishReason;
	let modelId;
	let inEvent = false;
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const rawLine = lines[i];
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line === "") {
			if (inEvent) {
				eventCount++;
				inEvent = false;
			}
			continue;
		}
		if (line.startsWith(":")) continue;
		if (line.startsWith("data:")) {
			inEvent = true;
			dataLines++;
			const payload = line.slice(5).trim();
			if (payload === "[DONE]") {
				sawDone = true;
				continue;
			}
			if (!payload.startsWith("{")) continue;
			try {
				const obj = JSON.parse(payload);
				if (modelId === void 0 && typeof obj["model"] === "string" && obj["model"] !== "") modelId = obj["model"];
				if (obj["error"] !== void 0 && obj["error"] !== null) hasError = true;
				const choices = obj["choices"];
				if (Array.isArray(choices)) for (const ch of choices) {
					if (typeof ch !== "object" || ch === null) continue;
					const rec = ch;
					if (typeof rec["finish_reason"] === "string" && rec["finish_reason"] !== "") finishReason = rec["finish_reason"];
					const delta = rec["delta"];
					if (typeof delta === "object" && delta !== null) {
						const d = delta;
						if (typeof d["content"] === "string") contentBytes += Buffer.byteLength(d["content"], "utf8");
						if (typeof d["reasoning_content"] === "string") reasoningBytes += Buffer.byteLength(d["reasoning_content"], "utf8");
					}
				}
				const usage = obj["usage"];
				if (typeof usage === "object" && usage !== null) {
					const u = usage;
					if (typeof u["prompt_tokens"] === "number") promptTokens = Math.trunc(u["prompt_tokens"]);
					if (typeof u["completion_tokens"] === "number") completionTokens = Math.trunc(u["completion_tokens"]);
					if (typeof u["total_tokens"] === "number") totalTokens = Math.trunc(u["total_tokens"]);
					const cDetails = u["completion_tokens_details"];
					if (typeof cDetails === "object" && cDetails !== null) {
						const rt = cDetails["reasoning_tokens"];
						if (typeof rt === "number") reasoningTokens = Math.trunc(rt);
					}
					const pDetails = u["prompt_tokens_details"];
					if (typeof pDetails === "object" && pDetails !== null) {
						const ct = pDetails["cached_tokens"];
						if (typeof ct === "number") cachedTokens = Math.trunc(ct);
					}
				}
			} catch {}
		} else if (line.startsWith("event:")) inEvent = true;
	}
	if (inEvent) eventCount++;
	if (totalTokens === 0 && (promptTokens > 0 || completionTokens > 0)) totalTokens = promptTokens + completionTokens;
	return {
		eventCount,
		dataLines,
		sawDone,
		hasError,
		promptTokens,
		completionTokens,
		totalTokens,
		reasoningTokens,
		cachedTokens,
		contentBytes,
		reasoningBytes,
		...finishReason === void 0 ? {} : { finishReason },
		...modelId === void 0 ? {} : { modelId }
	};
}
/** Parse SSE chunk & usage telemetry via Rust `wbpro-fast` when built, else pure-TS fallback. */
function parseSseTelemetry(buf) {
	const addon = loadAddon();
	if (addon !== null) {
		const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8");
		const r = addon.parseSseTelemetryBuffer(rawBuf);
		return {
			eventCount: r.eventCount,
			dataLines: r.dataLines,
			sawDone: r.sawDone,
			hasError: r.hasError,
			promptTokens: r.promptTokens,
			completionTokens: r.completionTokens,
			totalTokens: r.totalTokens,
			reasoningTokens: r.reasoningTokens,
			cachedTokens: r.cachedTokens,
			contentBytes: r.contentBytes,
			reasoningBytes: r.reasoningBytes,
			...r.finishReason != null ? { finishReason: r.finishReason } : {},
			...r.modelId != null ? { modelId: r.modelId } : {}
		};
	}
	return parseSseTelemetryJs(buf);
}
/** Pure-TS Neumaier-compensated batch quota aggregator (fallback & parity oracle). */
function aggregatePoolQuotaJs(input) {
	const n = Math.min(input.enabled.length, input.healthCode.length, input.creditsTotal.length, input.creditsFlags.length, input.soonestExpiryMs.length, input.soonestCooldownMs.length);
	let enabledAccounts = 0;
	let readyAccounts = 0;
	let fundedAccounts = 0;
	let unlimitedAccounts = 0;
	let uSum = 0;
	let uComp = 0;
	let lSum = 0;
	let lComp = 0;
	let soonestExpiryMs;
	let soonestRecoveryMs;
	for (let i = 0; i < n; i++) {
		const isEn = (input.enabled[i] ?? 0) !== 0;
		const hc = input.healthCode[i] ?? HEALTH_CODE.disabled;
		if (isEn) enabledAccounts++;
		const isUsable = isEn && hc !== HEALTH_CODE.restricted && hc !== HEALTH_CODE.session_dead;
		if (hc === HEALTH_CODE.ready || hc === HEALTH_CODE.low) readyAccounts++;
		const flags = input.creditsFlags[i] ?? 0;
		if ((flags & 1) !== 0) {
			if ((flags & 2) !== 0) {
				if (isUsable) {
					unlimitedAccounts++;
					fundedAccounts++;
				}
			} else {
				const total = input.creditsTotal[i] ?? 0;
				if (Number.isFinite(total) && total > 0) {
					if (isUsable) {
						const t = uSum + total;
						uComp += Math.abs(uSum) >= Math.abs(total) ? uSum - t + total : total - t + uSum;
						uSum = t;
						fundedAccounts++;
						const exp = input.soonestExpiryMs[i] ?? 0;
						if (Number.isFinite(exp) && exp > 0 && (soonestExpiryMs === void 0 || exp < soonestExpiryMs)) soonestExpiryMs = exp;
					} else {
						const t = lSum + total;
						lComp += Math.abs(lSum) >= Math.abs(total) ? lSum - t + total : total - t + lSum;
						lSum = t;
					}
				}
			}
		}
		if (isEn) {
			const cd = input.soonestCooldownMs[i] ?? 0;
			if (Number.isFinite(cd) && cd > input.nowMs && (soonestRecoveryMs === void 0 || cd < soonestRecoveryMs)) soonestRecoveryMs = cd;
		}
	}
	return {
		totalAccounts: n,
		enabledAccounts,
		readyAccounts,
		fundedAccounts,
		usableCredits: Math.round((uSum + uComp) * 100) / 100,
		lockedCredits: Math.round((lSum + lComp) * 100) / 100,
		unlimitedAccounts,
		...soonestExpiryMs === void 0 ? {} : { soonestExpiryMs },
		...soonestRecoveryMs === void 0 ? {} : { soonestRecoveryMs }
	};
}
/** Aggregate batch pool quota stats via Rust `wbpro-fast` when built, else pure-TS fallback. */
function aggregatePoolQuotaFast(input) {
	const addon = loadAddon();
	if (addon !== null) {
		const r = addon.aggregatePoolQuotaFast(input.enabled, input.healthCode, input.creditsTotal, input.creditsFlags, input.soonestExpiryMs, input.soonestCooldownMs, input.nowMs);
		return {
			totalAccounts: r.totalAccounts,
			enabledAccounts: r.enabledAccounts,
			readyAccounts: r.readyAccounts,
			fundedAccounts: r.fundedAccounts,
			usableCredits: r.usableCredits,
			lockedCredits: r.lockedCredits,
			unlimitedAccounts: r.unlimitedAccounts,
			...r.hasSoonestExpiry ? { soonestExpiryMs: r.soonestExpiryMs } : {},
			...r.hasSoonestRecovery ? { soonestRecoveryMs: r.soonestRecoveryMs } : {}
		};
	}
	return aggregatePoolQuotaJs(input);
}
/**
* O(1)-memory incremental SSE `[DONE]` detector safe across arbitrary TCP chunk splits.
*/
function createSseDoneTracker() {
	let done = false;
	let tail = "";
	return {
		feed(chunk) {
			if (done) return true;
			const text = chunk.toString("utf8");
			if (text.includes("[DONE]") || (tail + text).includes("[DONE]")) {
				done = true;
				tail = "";
				return true;
			}
			tail = (tail + text).slice(-16);
			return false;
		},
		sawDone: () => done
	};
}
//#endregion
//#region src/shim.ts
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
const FAILURE_COOLDOWN_MS = {
	hard_credit: 36e5,
	soft_rate: 6e4,
	server: 1e4,
	account_restricted: 18e5
};
/** Longest park a single failure may impose, however far ahead `resetAt` claims. */
const QUOTA_COOLDOWN_MAX_MS = 936e5;
/** Format an epoch instant locally plus a human-readable relative countdown. */
function formatResetAt(untilMs, now = Date.now()) {
	const totalMinutes = Math.max(0, Math.round((untilMs - now) / 6e4));
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	const wait = hours === 0 ? `${minutes}m` : `${hours}h ${String(minutes).padStart(2, "0")}m`;
	return `${new Date(untilMs).toLocaleString("en-AU", {
		day: "2-digit",
		month: "short",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false
	})} (in ${wait})`;
}
/**
* The cooldown a failure class warrants, or `undefined` for classes that must
* not park an account (`session_dead` is "sign in again", `not_found`/`client`
* are request-shape problems that would fail identically on any account).
*
* When a `soft_rate` response carries `resetAtMs`, honours that instant bounded
* between `FAILURE_COOLDOWN_MS.soft_rate` and {@link QUOTA_COOLDOWN_MAX_MS}.
*/
function cooldownForKind(kind, now = Date.now(), resetAtMs) {
	if (kind === "soft_rate" && resetAtMs !== void 0 && resetAtMs > now) return Math.min(Math.max(resetAtMs, now + FAILURE_COOLDOWN_MS.soft_rate), now + QUOTA_COOLDOWN_MAX_MS);
	const ms = kind === "hard_credit" || kind === "soft_rate" || kind === "server" || kind === "account_restricted" ? FAILURE_COOLDOWN_MS[kind] : void 0;
	return ms === void 0 ? void 0 : now + ms;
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
const SESSION_DEAD_PARK_MS = 3e5;
/**
* How long a channel-check rejection is remembered.
*
* The check reads the prompt text, and DSH's prompt is identical from turn to
* turn, so re-sending the doomed attempt every message would double the upstream
* request count and add a round trip to each one. Ten minutes is long enough to
* cover an active conversation and short enough that a gateway change is picked
* up on the next break rather than at the next restart.
*/
const CHANNEL_BLOCK_MEMORY_MS = 6e5;
/**
* Environment variable that opts a *release* build into writing the failing
* request body to disk.
*
* Off by default: the body is the user's own conversation, and a plugin that
* silently archives prompts on every 400 would be doing something its user did
* not ask for. Set it to any non-empty value when diagnosing a new gateway rule
* (`DSH_WORKBUDDY_DUMP_REQUEST=1`), then unset it.
*/
const DUMP_REQUEST_ENV = "DSH_WORKBUDDY_DUMP_REQUEST";
/** Whether the operator asked for failing request bodies to be archived. */
function requestDumpEnabled() {
	const value = process.env[DUMP_REQUEST_ENV];
	return value !== void 0 && value.trim() !== "";
}
/** Whether a response body is the gateway's HTML page rather than JSON. */
function isHtmlBody(text) {
	return text.trimStart().startsWith("<");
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
function describeChatBody(bodyJson) {
	let parsed;
	try {
		parsed = JSON.parse(bodyJson);
	} catch {
		return `unparseable body, ${bodyJson.length} bytes`;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return `top-level ${Array.isArray(parsed) ? "array" : typeof parsed}`;
	const body = parsed;
	const messages = Array.isArray(body["messages"]) ? body["messages"] : [];
	const roles = messages.slice(0, 8).map((message) => {
		if (typeof message !== "object" || message === null || Array.isArray(message)) return "?";
		return String(message["role"]);
	});
	const tools = Array.isArray(body["tools"]) ? body["tools"].length : 0;
	const model = typeof body["model"] === "string" ? body["model"] : "(none)";
	return `${bodyJson.length} bytes, model=${model}, keys=[${Object.keys(body).sort().join(" ")}], messages=${messages.length} roles=[${roles.join(" ")}${messages.length > 8 ? " …" : ""}], tools=${tools}`;
}
const REQUEST_BODY_LIMIT = 67108864;
/** Chat-completion POSTs must carry a JSON body type (simple-request CSRF drops here). */
function isJsonContentType(req) {
	const type = req.headers["content-type"];
	return typeof type === "string" && type.trim().toLowerCase().startsWith("application/json");
}
/** HTTP status each upstream failure class surfaces as. */
const KIND_STATUS = {
	hard_credit: 402,
	soft_rate: 429,
	session_dead: 401,
	account_restricted: 403,
	not_found: 502,
	server: 502,
	client: 400
};
function writeJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
function writeOpenAIError(res, status, kind, message) {
	writeJson(res, status, { error: {
		message,
		type: kind,
		code: kind
	} });
}
/** Read a request body with a size cap; over-limit bodies fail the request. */
function readBody$1(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > REQUEST_BODY_LIMIT) {
				reject(/* @__PURE__ */ new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}
/**
* Start the loopback endpoint. Requests carry any bearer; the loopback bind
* is the boundary, and the upstream credential comes from the store alone.
*/
function createWorkBuddyShim(options) {
	const { store, client, catalog, onRequestComplete, useStableConversationId } = options;
	const logger = options.logger;
	const SHARED_SECRET = randomBytes(32).toString("base64url");
	/**
	* Until when the channel check is assumed to reject instruction messages.
	*
	* Set when the gateway answers `400` / `11128`, cleared by the TTL rather than
	* by a success (a demoted request succeeding proves nothing about the original
	* shape). In-process and per-instance, so a restart re-probes from scratch.
	*/
	let channelBlockedUntil = 0;
	/** Constant-time bearer check; absent or mismatched bearers are rejected. */
	function bearerOk(req) {
		const header = req.headers.authorization;
		if (typeof header !== "string") return false;
		const match = /^Bearer\s+(.+)$/i.exec(header.trim());
		if (match === null) return false;
		const presented = match[1];
		const expected = SHARED_SECRET;
		const a = Buffer.from(presented);
		const b = Buffer.from(expected);
		if (a.length !== b.length) return false;
		return timingSafeEqual(a, b);
	}
	const server = createServer((req, res) => {
		handle(req, res);
	});
	const ready = new Promise((resolve, reject) => {
		server.once("listening", () => resolve());
		server.once("error", reject);
	});
	server.listen(0, "127.0.0.1");
	const baseUrl = () => {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("workbuddy shim has no listening address");
		return `http://127.0.0.1:${address.port}`;
	};
	async function handle(req, res) {
		try {
			if (!hostIsLoopback(req.headers.host)) {
				writeOpenAIError(res, 403, "host_not_allowed", "Host header must name the loopback interface");
				return;
			}
			if (!originIsLoopback(req.headers.origin)) {
				writeOpenAIError(res, 403, "origin_not_allowed", "Origin must be a loopback origin");
				return;
			}
			if (!bearerOk(req)) {
				writeOpenAIError(res, 401, "unauthorized", "missing or invalid Authorization bearer");
				return;
			}
			const url = req.url ?? "/";
			if (req.method === "GET" && (url === "/healthz" || url === "/healthz/")) {
				writeJson(res, 200, { ok: true });
				return;
			}
			if (req.method === "GET" && (url === "/v1/models" || url === "/v1/models/")) {
				writeJson(res, 200, {
					object: "list",
					data: catalog.current().map((model) => ({
						id: model.id,
						object: "model",
						created: 0,
						owned_by: "workbuddy"
					}))
				});
				return;
			}
			if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/v1/chat/completions/")) {
				await chatCompletions(req, res);
				return;
			}
			writeOpenAIError(res, 404, "not_found", `no such route: ${req.method} ${url}`);
		} catch (error) {
			if (!res.headersSent) writeOpenAIError(res, 500, "internal", String(error));
			else res.end();
		}
	}
	/** Extract model id and free-tier flag from an outbound chat JSON body. */
	function routingContextFor(rawBody) {
		let modelId;
		try {
			const parsed = JSON.parse(rawBody);
			if (typeof parsed["model"] === "string" && parsed["model"].trim() !== "") modelId = parsed["model"].trim();
		} catch {}
		if (modelId === void 0) return {};
		const isFreeModel = (catalog.roster().find((m) => m.id === modelId) ?? catalog.fallback().find((m) => m.id === modelId))?.billing?.free === true;
		return {
			modelId,
			isFreeModel
		};
	}
	/** Record a failure using scoped cooldowns when available, else flat fallback. */
	function recordAccountFailure(uid, kind, untilMs, routing, detail) {
		if (kind === "hard_credit") store.noteCredits?.(uid, 0);
		if (store.noteScopedFailure !== void 0) {
			const target = scopeForKind(kind, routing.modelId);
			store.noteScopedFailure({
				uid,
				scope: target.scope,
				...target.modelId === void 0 ? {} : { modelId: target.modelId },
				kind,
				untilMs,
				...detail === void 0 ? {} : { detail }
			});
		} else store.noteFailure(uid, untilMs);
	}
	/** Build optional conversation id option when stable ids are enabled. */
	function chatOptionsFor(uid, sessionKey) {
		if (sessionKey === void 0 || useStableConversationId?.() !== true) return void 0;
		return { conversationId: deriveConversationId(uid, sessionKey) };
	}
	async function chatCompletions(req, res) {
		if (!isJsonContentType(req)) {
			writeOpenAIError(res, 415, "unsupported_media_type", "Content-Type must be application/json");
			return;
		}
		const affinityHeader = req.headers["x-session-id"];
		const sessionKey = typeof affinityHeader === "string" && affinityHeader !== "" ? affinityHeader : void 0;
		const raw = (await readBody$1(req)).toString("utf8");
		const routing = routingContextFor(raw);
		const prepared = prepareChatBody(raw);
		const poolParkedUntil = await store.earliestReadyAt?.(routing);
		if (poolParkedUntil !== void 0 && poolParkedUntil - Date.now() > 3e5) {
			writeOpenAIError(res, 429, "soft_rate", `workbuddy quota exhausted on every account; next window opens ${formatResetAt(poolParkedUntil)}`);
			return;
		}
		let credential;
		try {
			credential = await store.resolve(sessionKey, { request: routing });
		} catch (error) {
			writeOpenAIError(res, 401, "not_signed_in", String(error));
			return;
		}
		const controller = new AbortController();
		req.on("close", () => controller.abort());
		let outbound = credential.region === "cn" ? rewriteChannelFingerprints(prepared) : prepared;
		if (Date.now() < channelBlockedUntil) outbound = demoteInstructionMessage(outbound);
		const attempted = [credential.uid];
		const parked = /* @__PURE__ */ new Set();
		let sessionParked = false;
		let result = await client.chatStream(credential, outbound, controller.signal, chatOptionsFor(credential.uid, sessionKey));
		if (!result.ok && result.status === 401 && credential.refreshToken !== "") {
			const outcome = await refreshCredential(credential.uid, {
				force: true,
				staleAccessToken: credential.accessToken
			});
			if (outcome.status === "failed") {
				logger?.warn(`${LOG_PREFIX}: refresh failed for uid=${credential.uid.slice(0, 8)}: ${outcome.reason}`);
				if (outcome.permanent === true) {
					recordAccountFailure(credential.uid, "session_dead", Date.now() + SESSION_DEAD_PARK_MS, routing, outcome.reason);
					sessionParked = true;
				}
			} else {
				credential = outcome.credential;
				result = await client.chatStream(credential, outbound, controller.signal, chatOptionsFor(credential.uid, sessionKey));
			}
		}
		if (!result.ok && result.status === 400 && isChannelBlock(result.message)) {
			channelBlockedUntil = Date.now() + CHANNEL_BLOCK_MEMORY_MS;
			const demoted = demoteInstructionMessage(outbound);
			if (demoted !== outbound) {
				logger?.warn(`${LOG_PREFIX}: gateway blocked the system message (11128); retrying it as a user message`);
				outbound = demoted;
				result = await client.chatStream(credential, outbound, controller.signal, chatOptionsFor(credential.uid, sessionKey));
			}
		}
		while (!result.ok) {
			const kind = result.kind;
			if (!(kind === "hard_credit" || kind === "soft_rate" || kind === "server" || kind === "account_restricted" || kind === "session_dead" && sessionParked) || attempted.length >= 8) break;
			const until = cooldownForKind(kind, Date.now(), result.resetAtMs);
			if (until !== void 0 && kind !== "session_dead") {
				recordAccountFailure(credential.uid, kind, until, routing, extractDisplayErrorMessage(result.message)?.slice(0, 120));
				parked.add(credential.uid);
			}
			let next;
			try {
				next = await store.resolve(sessionKey, {
					exclude: [...attempted],
					request: routing
				});
			} catch {
				break;
			}
			if (attempted.includes(next.uid)) break;
			attempted.push(next.uid);
			logger?.warn(`${LOG_PREFIX}: uid=${credential.uid.slice(0, 8)} ${kind}; failing over to uid=${next.uid.slice(0, 8)} (attempt ${attempted.length}/8)`);
			credential = next;
			sessionParked = false;
			result = await client.chatStream(credential, outbound, controller.signal, chatOptionsFor(credential.uid, sessionKey));
		}
		logger?.info(`${LOG_PREFIX}: chat ${result.ok ? "ok" : result.kind} via uid=${credential.uid.slice(0, 8)}${routing.modelId === void 0 ? "" : ` model=${routing.modelId}`}${sessionKey === void 0 ? " (no session)" : ""}`);
		onRequestComplete?.({
			uid: credential.uid,
			label: displayNameOf(credential),
			region: credential.region,
			modelId: routing.modelId ?? "(unknown)",
			isFreeModel: routing.isFreeModel === true,
			ok: result.ok,
			...result.ok ? {} : { kind: result.kind },
			atMs: Date.now()
		});
		if (!result.ok) {
			logger?.warn(`${LOG_PREFIX}: upstream ${result.status} ${result.kind}: ${result.message.slice(0, 600)}`);
			logger?.warn(`${LOG_PREFIX}: request shape ${describeChatBody(outbound)}`);
			if (result.kind === "client" && requestDumpEnabled()) {
				const dumpPath = stateFilePath("last-failed-request.json");
				try {
					await mkdir(stateFilePath("."), { recursive: true });
					await writeFile(dumpPath, outbound, { mode: 384 });
					logger?.warn(`${LOG_PREFIX}: failed request body written to ${dumpPath}`);
				} catch {}
			}
			const until = cooldownForKind(result.kind, Date.now(), result.resetAtMs);
			if (until !== void 0 && !parked.has(credential.uid) && (result.kind === "hard_credit" || result.kind === "soft_rate" || result.kind === "server" || result.kind === "account_restricted")) recordAccountFailure(credential.uid, result.kind, until, routing, extractDisplayErrorMessage(result.message)?.slice(0, 120));
			const preferLocale = credential.region === "cn" ? "zh" : "en";
			const detail = result.kind === "soft_rate" && result.resetAtMs !== void 0 && result.resetAtMs > Date.now() ? `${extractDisplayErrorMessage(result.message, preferLocale) ?? "quota exceeded"} (resets ${formatResetAt(result.resetAtMs)})` : extractDisplayErrorMessage(result.message, preferLocale) ?? (result.kind === "session_dead" && isHtmlBody(result.message) ? "Session invalidated upstream (the account may have signed in elsewhere). Please run /wb-login again." : result.message.slice(0, 400));
			const statusNote = (result.status === 401 || result.status === 403) && result.kind !== "session_dead" ? "" : ` (http ${result.status})`;
			writeOpenAIError(res, KIND_STATUS[result.kind], result.kind, `workbuddy upstream ${result.kind}${statusNote}: ${detail}`);
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			"Connection": "keep-alive",
			"X-Accel-Buffering": "no"
		});
		const doneTracker = createSseDoneTracker();
		const body = Readable.fromWeb(result.response.body);
		const onClientClose = () => {
			if (!body.destroyed) body.destroy();
		};
		req.once("close", onClientClose);
		body.on("data", (chunk) => {
			doneTracker.feed(chunk);
		});
		body.on("end", () => {
			req.off("close", onClientClose);
		});
		body.on("error", (error) => {
			req.off("close", onClientClose);
			logger?.warn("dsh-workbuddy-oauth: upstream stream failed mid-flight", error);
			if (!doneTracker.sawDone() && res.writable && !res.writableEnded && !res.destroyed) res.end("data: [DONE]\n\n");
		});
		body.pipe(res);
	}
	return {
		ready,
		baseUrl,
		token: () => SHARED_SECRET,
		close: () => new Promise((resolve, reject) => {
			server.close(() => resolve());
			server.closeAllConnections();
			server.once("error", reject);
		})
	};
}
//#endregion
//#region src/account-state.ts
/**
* Per-account enable/disable state.
*
* A disabled account is still *stored* (its credential file stays on disk) but
* is excluded from credential selection, so its token is never spent until the
* user re-enables it. The state lives in its own file rather than inside the
* credential document: the credential format is written by the OAuth flow and
* read by the ported code, and widening it for an enable flag would force a
* format-version migration for a fact that is only about *selection*.
*
* @module dsh-workbuddy-oauth/account-state
*/
/** On-disk format version. Readers reject anything else rather than guess. */
const FORMAT_VERSION$3 = 1;
/** Name of the state file inside {@link stateDir}. */
const DISABLED_ACCOUNTS_FILENAME = "disabled-accounts.json";
/** Path of the disabled-accounts state file. */
function disabledPath() {
	return stateFilePath(DISABLED_ACCOUNTS_FILENAME);
}
/** Whether a parsed value is a disabled-accounts document we can trust. */
function isDisabledDocument(value) {
	if (typeof value !== "object" || value === null) return false;
	const document = value;
	if (document.version !== FORMAT_VERSION$3) return false;
	return Array.isArray(document.disabled) && document.disabled.every((uid) => typeof uid === "string");
}
/** Read the current disabled set; an absent or damaged file reads as empty. */
async function readDisabled() {
	let text;
	try {
		text = await readFile(disabledPath(), "utf8");
	} catch {
		return /* @__PURE__ */ new Set();
	}
	try {
		const parsed = JSON.parse(text);
		return isDisabledDocument(parsed) ? new Set(parsed.disabled) : /* @__PURE__ */ new Set();
	} catch {
		return /* @__PURE__ */ new Set();
	}
}
/** Write the disabled set atomically; a failed write is reported, never thrown. */
async function writeDisabled(disabled) {
	const document = {
		version: FORMAT_VERSION$3,
		disabled: [...disabled].sort()
	};
	await mkdir(stateFilePath("."), { recursive: true });
	await withFileLock(disabledPath(), () => writeFileAtomic(disabledPath(), `${JSON.stringify(document, null, 2)}\n`, {
		mode: 384,
		dirMode: 448
	}));
}
/**
* The set of disabled account uids.
*
* Read on demand so a `/wb-account` toggle in another DSH window is honoured on
* the next selection without a restart.
*/
async function disabledUids() {
	return readDisabled();
}
/**
* Forget one account's enable/disable state.
*
* Called when an account is removed. A disabled uid that outlives its
* credential is a stale identifier left on disk for no purpose, and if the same
* uid is ever re-added it would silently come back disabled.
*
* @returns whether the uid was present and therefore removed.
*/
async function forgetAccount(uid) {
	const current = await readDisabled();
	if (!current.delete(uid)) return false;
	await writeDisabled(current);
	return true;
}
/**
* Enable or disable one account.
*
* Idempotent: disabling an already-disabled account and enabling an already-
* enabled one both settle to the requested state.
*
* @returns the new disabled set, for callers that want to re-read selection.
*/
async function setAccountDisabled(uid, disabled) {
	const current = await readDisabled();
	if (disabled) current.add(uid);
	else current.delete(uid);
	await writeDisabled(current);
	return current;
}
//#endregion
//#region src/cooldown-state.ts
/**
* Persisted failure cooldowns.
*
* The cooldown map (`uid → cool-until epoch ms`) lives in memory while the
* process runs. This module adds a write-through disk copy so a DSH restart does
* not resurrect a cooled account: an account that exhausted its credit an hour
* ago must not be retried on the next start, because the failure it would hit is
* exactly the one the cooldown exists to avoid.
*
* Deliberately **not** persisted: the rotation cursor (restarting from account
* one is harmless) and session affinity (a 30-minute TTL that a restart exceeds
* anyway — conversations do not survive a host restart).
*
* The file is read when the store is built and on every write, so two DSH
* windows stay consistent the same way the disabled set is.
*
* @module dsh-workbuddy-oauth/cooldown-state
*/
/** On-disk format version. Readers reject anything else rather than guess. */
const FORMAT_VERSION$2 = 1;
/** Name of the state file inside the plugin state directory. */
const COOLDOWN_STATE_FILENAME = "cooldowns.json";
/** Path of the cooldown state file. */
function cooldownPath() {
	return stateFilePath(COOLDOWN_STATE_FILENAME);
}
/**
* Whether a parsed value is a cooldown document we can trust.
*
* Rejecting malformed entries outright (rather than skipping them) is what makes
* a damaged file read as empty: a single bad value would otherwise poison a map
* the selection loop trusts with account routing.
*/
function isCooldownDocument(value) {
	if (typeof value !== "object" || value === null) return false;
	const document = value;
	if (document.version !== FORMAT_VERSION$2) return false;
	const map = document.cooldowns;
	if (typeof map !== "object" || map === null || Array.isArray(map)) return false;
	return Object.entries(map).every(([uid, until]) => typeof uid === "string" && uid !== "" && typeof until === "number" && Number.isFinite(until));
}
/** Read the persisted map, dropping entries that have already expired. */
async function readCooldowns(now = Date.now()) {
	const path = cooldownPath();
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return /* @__PURE__ */ new Map();
	}
	try {
		const parsed = JSON.parse(text);
		if (!isCooldownDocument(parsed)) return /* @__PURE__ */ new Map();
		return new Map(Object.entries(parsed.cooldowns).filter(([, until]) => until > now));
	} catch {
		return /* @__PURE__ */ new Map();
	}
}
/**
* Writes still in flight, so tests can wait for persistence deterministically.
*
* `noteFailure` is fire-and-forget — a request must never wait on a state-file
* write — but a test that ends while its write is suspended would race the
* environment restore in the test harness and land the entry in the real home
* directory (observed: an entry written to `~/.dsh` by a temp-dir test).
*/
const pendingWrites$2 = /* @__PURE__ */ new Set();
/**
* Merge one entry into the persisted map atomically.
*
* Read-modify-write under a file lock so a toggle made in another DSH window is
* not lost, mirroring {@link ../account-state.ts!setAccountDisabled}. A failed
* write is reported to the caller's catch and never thrown: losing a
* persistence update must not break the request that produced it.
*
* All three paths are computed **before the first await**, for the same reason
* {@link readCooldowns} captures its path up front: this function is usually
* called fire-and-forget, so its later awaits routinely outlive the environment
* (and `DSH_HOME`) it was called under.
*/
async function readCooldownsAtPath(path, now) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return /* @__PURE__ */ new Map();
	}
	try {
		const parsed = JSON.parse(text);
		if (!isCooldownDocument(parsed)) return /* @__PURE__ */ new Map();
		return new Map(Object.entries(parsed.cooldowns).filter(([, until]) => until > now));
	} catch {
		return /* @__PURE__ */ new Map();
	}
}
async function writeCooldown(uid, untilMs, now = Date.now()) {
	const path = cooldownPath();
	const dir = stateFilePath(".");
	const task = (async () => {
		await mkdir(dir, { recursive: true });
		await withFileLock(path, async () => {
			const current = await readCooldownsAtPath(path, now);
			if (current.get(uid) === untilMs) return;
			current.set(uid, untilMs);
			const document = {
				version: FORMAT_VERSION$2,
				cooldowns: Object.fromEntries([...current].sort(([a], [b]) => a.localeCompare(b)))
			};
			await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, {
				mode: 384,
				dirMode: 448
			});
		});
	})();
	pendingWrites$2.add(task);
	task.catch(() => {}).finally(() => {
		pendingWrites$2.delete(task);
	});
	return task;
}
/**
* Drop one account's persisted cooldown entry.
*
* Called when an account is removed. Without this the uid outlives the
* credential it described: the file keeps naming an account that no longer
* exists, which is both a privacy leak (the uid is an account identifier) and a
* slow accumulation of dead entries.
*
* @returns whether an entry was actually removed.
*/
async function clearCooldown(uid, now = Date.now()) {
	const path = cooldownPath();
	const dir = stateFilePath(".");
	await mkdir(dir, { recursive: true });
	return withFileLock(path, async () => {
		const current = await readCooldownsAtPath(path, now);
		if (!current.delete(uid)) return false;
		const document = {
			version: FORMAT_VERSION$2,
			cooldowns: Object.fromEntries([...current].sort(([a], [b]) => a.localeCompare(b)))
		};
		await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, {
			mode: 384,
			dirMode: 448
		});
		return true;
	});
}
/**
* Drop every persisted entry.
*
* Used so a stale map does not outlive its process: the in-memory map is the
* truth at runtime, and a leftover file from a killed process could otherwise
* park accounts that are perfectly healthy now.
*/
async function clearCooldowns() {
	const path = cooldownPath();
	try {
		await withFileLock(path, () => writeFileAtomic(path, "", {
			mode: 384,
			dirMode: 448
		}));
	} catch {}
}
//#endregion
//#region src/pool-scheduler.ts
/** Ordered list of all valid strategies (for CLI/UI validation and display). */
const ALL_ROUTING_STRATEGIES = [
	"expire-first",
	"sequential",
	"most-credits",
	"round-robin"
];
/** Type guard for user-supplied routing strategy values. */
function isRoutingStrategy(value) {
	return typeof value === "string" && ALL_ROUTING_STRATEGIES.includes(value);
}
/**
* Effective numeric credit balance for sorting:
* - `unlimited: true` → `Infinity` (never misclassified as zero!)
* - unmeasured (`undefined`) → `undefined` (optimistically usable)
* - measured finite → `Math.max(0, total)`
*/
function effectiveCreditValue(snapshot) {
	if (snapshot === void 0) return void 0;
	if (snapshot.unlimited === true) return Number.POSITIVE_INFINITY;
	return Math.max(0, snapshot.total);
}
/** True only when we have measured this account to be at 0 credits (and not unlimited). */
function isKnownEmpty(snapshot) {
	const val = effectiveCreditValue(snapshot);
	return val !== void 0 && val <= 0;
}
/** True when we have measured positive or unlimited credits. */
function isKnownFunded(snapshot) {
	const val = effectiveCreditValue(snapshot);
	return val !== void 0 && val > 0;
}
/** Build an {@link AccountCreditSnapshot} from raw packs + flags. */
function buildCreditSnapshot(input, fetchedAtMs = Date.now()) {
	let soonestExpiryMs;
	for (const pack of input.accounts) {
		if (pack.remain <= 0 && pack.unlimited !== true) continue;
		if (pack.expiresAtMs !== void 0 && Number.isFinite(pack.expiresAtMs) && pack.expiresAtMs > 0) {
			if (soonestExpiryMs === void 0 || pack.expiresAtMs < soonestExpiryMs) soonestExpiryMs = pack.expiresAtMs;
		}
	}
	return {
		total: input.total,
		...input.unlimited === true ? { unlimited: true } : {},
		...soonestExpiryMs === void 0 ? {} : { soonestExpiryMs },
		packs: input.accounts,
		fetchedAtMs
	};
}
/**
* Expiry comparison bucket (1 calendar day) so two promo packs issued on the
* same day (e.g. minutes apart) tie and share load via ring rotation while
* packs expiring on earlier days always drain first.
*/
const EXPIRY_BUCKET_MS = 864e5;
function expiryBucket(snap) {
	const exp = snap?.soonestExpiryMs;
	if (exp === void 0 || !Number.isFinite(exp)) return Number.POSITIVE_INFINITY;
	return Math.floor(exp / EXPIRY_BUCKET_MS);
}
function scoreExpireFirst(cred, credits) {
	const s = credits.get(cred.uid);
	return [
		isKnownFunded(s) ? 0 : 1,
		expiryBucket(s),
		-(effectiveCreditValue(s) ?? -1)
	];
}
function scoreMostCredits(cred, credits) {
	const s = credits.get(cred.uid);
	return [
		isKnownFunded(s) ? 0 : 1,
		-(effectiveCreditValue(s) ?? -1),
		expiryBucket(s)
	];
}
function compareTuples(a, b) {
	if (a[0] !== b[0]) return a[0] - b[0];
	if (a[1] !== b[1]) return a[1] - b[1];
	if (a[2] !== b[2]) return a[2] - b[2];
	return 0;
}
function pickBestWithTieRotation(pool, cursor, scorer) {
	const scored = pool.map((cred) => ({
		cred,
		score: scorer(cred)
	}));
	scored.sort((a, b) => compareTuples(a.score, b.score) || a.cred.uid.localeCompare(b.cred.uid));
	const bestScore = scored[0].score;
	const tied = scored.filter((item) => compareTuples(item.score, bestScore) === 0).map((item) => item.cred);
	if (tied.length === 1) return {
		credential: tied[0],
		nextCursor: cursor
	};
	return pickRing(tied, cursor);
}
function pickRing(pool, cursor) {
	const index = (cursor % pool.length + pool.length) % pool.length;
	return {
		credential: pool[index],
		nextCursor: (index + 1) % pool.length
	};
}
/**
* Select the best account to serve one request given strategy, pins, scoped
* cooldowns, and credit snapshots.
*/
function selectFromPool(input) {
	const { credentials, strategy, pinnedUid, sessionPinnedUid, cursor, cooldowns, credits, request = {}, now = Date.now() } = input;
	if (credentials.length === 0) return void 0;
	const live = credentials.filter((c) => !isExpired(c, 0, now));
	const base = live.length > 0 ? live : credentials;
	const ready = base.filter((c) => !isBlockedForRequest(cooldowns, c.uid, request, now));
	if (ready.length === 0) {
		const soonest = [...base].sort((a, b) => {
			return (blockingCooldownFor(cooldowns, a.uid, request, now)?.untilMs ?? 0) - (blockingCooldownFor(cooldowns, b.uid, request, now)?.untilMs ?? 0);
		})[0];
		return soonest === void 0 ? void 0 : {
			credential: soonest,
			nextCursor: 0,
			reason: "all_cooled_fallback"
		};
	}
	if (pinnedUid !== void 0 && pinnedUid !== "") {
		const pinned = ready.find((c) => c.uid === pinnedUid);
		if (pinned !== void 0) return {
			credential: pinned,
			nextCursor: cursor,
			reason: "manual_pin"
		};
	}
	if (request.isFreeModel === true) {
		const zeroCredit = ready.filter((c) => isKnownEmpty(credits.get(c.uid)));
		const preferred = zeroCredit.length > 0 ? zeroCredit : ready;
		if (sessionPinnedUid !== void 0) {
			const sticky = preferred.find((c) => c.uid === sessionPinnedUid);
			if (sticky !== void 0) return {
				credential: sticky,
				nextCursor: cursor,
				reason: "session_affinity"
			};
		}
		const picked = pickRing(preferred, cursor);
		return {
			credential: picked.credential,
			nextCursor: picked.nextCursor,
			reason: zeroCredit.length > 0 ? "free_zero_credit" : "strategy"
		};
	}
	const viable = ready.filter((c) => !isKnownEmpty(credits.get(c.uid)));
	const pool = viable.length > 0 ? viable : ready;
	if (sessionPinnedUid !== void 0) {
		const sticky = pool.find((c) => c.uid === sessionPinnedUid);
		if (sticky !== void 0) return {
			credential: sticky,
			nextCursor: cursor,
			reason: "session_affinity"
		};
	}
	if (strategy === "expire-first") {
		const picked = pickBestWithTieRotation(pool, cursor, (c) => scoreExpireFirst(c, credits));
		return {
			credential: picked.credential,
			nextCursor: picked.nextCursor,
			reason: "strategy"
		};
	}
	if (strategy === "most-credits") {
		const picked = pickBestWithTieRotation(pool, cursor, (c) => scoreMostCredits(c, credits));
		return {
			credential: picked.credential,
			nextCursor: picked.nextCursor,
			reason: "strategy"
		};
	}
	if (strategy === "sequential") return {
		credential: [...pool].sort((a, b) => {
			const fa = isKnownFunded(credits.get(a.uid));
			if (fa !== isKnownFunded(credits.get(b.uid))) return fa ? -1 : 1;
			return a.uid.localeCompare(b.uid);
		})[0],
		nextCursor: cursor,
		reason: "strategy"
	};
	const picked = pickRing(pool, cursor);
	return {
		credential: picked.credential,
		nextCursor: picked.nextCursor,
		reason: "strategy"
	};
}
//#endregion
//#region src/store.ts
/**
* Credential resolution for the provider and shim.
*
* The ported shim and adapter were written against connect's
* `WorkBuddyCredentialStore`, which resolves a desktop-app credential and
* refreshes it. This module presents the same narrow surface — `resolve()` —
* on top of this plugin's own OAuth credentials ({@link ./credentials.ts}),
* so the ported code needed no changes to its credential handling.
*
* ## Why a thin adapter instead of changing the ported code
*
* Keeping the seam identical means the parts that were verified against the
* live upstream (header construction, chat body preparation, error
* classification) stay untouched, and only the *source of the credential*
* differs. That is the whole point of this plugin.
*
* ## Single account in Phase 1
*
* `resolve()` returns the account that should serve the next request. Phase 1
* has exactly one decision — when several credentials exist, prefer one whose
* token is still valid, and fall back to the lexicographically first so the
* choice is stable rather than arbitrary. Token selection *per conversation*
* (affinity) and health-based rotation are Phase 2 concerns; leaving them out
* here keeps this module honest about what it does.
*
* @module dsh-workbuddy-oauth/store
*/
/** Thrown when no usable credential exists; the shim maps this to HTTP 401. */
var NotSignedInError = class extends Error {
	constructor(message = "Not signed in to WorkBuddy. Run /wb-login to sign in.") {
		super(message);
		this.name = "NotSignedInError";
	}
};
/** How long a conversation keeps its pinned account without a request. */
const SESSION_AFFINITY_TTL_MS = 18e5;
/** Hard upper bound on session-affinity entries so long-running daemons never leak memory. */
const MAX_SESSION_AFFINITY_ENTRIES = 1024;
/**
* Rotating selection: pick the next ready account in ring order.
*
* The single-account rule is stable here because a one-account pool always
* answers that account; rotation only becomes visible with two or more. Order
* of preference within one call:
*
* 1. unexpired token: choosing an expired one would spend a refresh cycle (and
*    a rotation) on a request that another account could serve as-is;
* 2. not currently cooled out (a recently failed account stays parked);
* 3. ring order from `cursor`, so load spreads instead of always hitting the
*    lexicographically-first account.
*
* When *every* account is cooled out, the soonest-to-recover account is served
* anyway — refusing would leave the whole pool unusable until a timer fires,
* and for a personal install a short wait on the least-bad account is better
* than a hard failure.
*
* Pure, and exported so the rule is testable without touching the filesystem.
* `credentials` are already filtered to one region by the caller: a credential
* is only ever valid for its own upstream host, so presenting a domestic token
* to the international service (or vice versa) is an authentication failure,
* and the caller knows which endpoint it is about to call.
*
* @returns the chosen credential and the next cursor, or `undefined` when none.
*/
function chooseRotating(credentials, cursor, cooldownUntilMs, now = Date.now()) {
	if (credentials.length === 0) return void 0;
	const live = credentials.filter((credential) => !isExpired(credential, 0, now));
	const base = live.length > 0 ? live : credentials;
	const ready = base.filter((credential) => (cooldownUntilMs.get(credential.uid) ?? 0) <= now);
	if (ready.length > 0) {
		const index = (cursor % ready.length + ready.length) % ready.length;
		return {
			credential: ready[index],
			nextCursor: (index + 1) % ready.length
		};
	}
	const soonest = [...base].sort((a, b) => (cooldownUntilMs.get(a.uid) ?? 0) - (cooldownUntilMs.get(b.uid) ?? 0))[0];
	return soonest === void 0 ? void 0 : {
		credential: soonest,
		nextCursor: 0
	};
}
/**
* Build the credential store the ported shim and adapter consume.
*
* `resolve()` refreshes when the chosen token is at or near expiry, and
* reports {@link NotSignedInError} when nothing is stored — the shim turns that
* into a 401 carrying the message, so an unconfigured install reports "sign in"
* rather than an opaque failure.
*/
function createCredentialStore(options = {}) {
	const now = options.now ?? Date.now;
	const refresh = options.refresh ?? refreshCredential;
	const region = options.region;
	let cursor = 0;
	let strategy = options.strategy ?? "expire-first";
	let manualPinnedUid = options.pinnedUid;
	const cooldownUntilMs = /* @__PURE__ */ new Map();
	const scopedCooldowns = /* @__PURE__ */ new Map();
	const creditSnapshots = /* @__PURE__ */ new Map();
	const cooldownLoaded = Promise.all([readCooldowns(now()).then((loaded) => {
		for (const [uid, until] of loaded) cooldownUntilMs.set(uid, until);
	}).catch(() => {}), readScopedCooldowns(now()).then((loaded) => {
		for (const [key, entry] of loaded) scopedCooldowns.set(key, entry);
	}).catch(() => {})]).then(() => void 0);
	const affinity = /* @__PURE__ */ new Map();
	/** Merge legacy flat cooldowns + scoped cooldowns into one active list. */
	const allCooldownEntries = (nowMs) => {
		const merged = [];
		for (const [key, entry] of scopedCooldowns) if (entry.untilMs <= nowMs) scopedCooldowns.delete(key);
		else merged.push(entry);
		for (const [uid, until] of cooldownUntilMs) if (until <= nowMs) cooldownUntilMs.delete(uid);
		else merged.push({
			uid,
			scope: "account",
			kind: "soft_rate",
			untilMs: until,
			updatedAtMs: nowMs
		});
		return merged;
	};
	/** Credentials this store may serve: its own region's, when one is set. */
	const candidates = async () => {
		const all = await listCredentials();
		const byRegion = region === void 0 ? all : all.filter((credential) => credential.region === region);
		const disabled = await disabledUids();
		return byRegion.filter((credential) => !disabled.has(credential.uid));
	};
	/** The account pinned to a conversation, when the pin is still alive. */
	const pinnedSessionUid = (sessionKey) => {
		if (sessionKey === void 0) return void 0;
		const entry = affinity.get(sessionKey);
		if (entry === void 0) return void 0;
		if (entry.expiresAt <= now()) {
			affinity.delete(sessionKey);
			return;
		}
		affinity.delete(sessionKey);
		affinity.set(sessionKey, entry);
		return entry.uid;
	};
	const pinSession = (sessionKey, uid) => {
		if (sessionKey === void 0) return;
		const nowMs = now();
		if (affinity.has(sessionKey)) affinity.delete(sessionKey);
		affinity.set(sessionKey, {
			uid,
			expiresAt: nowMs + SESSION_AFFINITY_TTL_MS
		});
		if (affinity.size > 1024) {
			for (const [k, v] of affinity) if (v.expiresAt <= nowMs) affinity.delete(k);
			while (affinity.size > MAX_SESSION_AFFINITY_ENTRIES) {
				const oldest = affinity.keys().next().value;
				if (oldest === void 0) break;
				affinity.delete(oldest);
			}
		}
	};
	return {
		async current() {
			await cooldownLoaded;
			const creds = await candidates();
			const nowMs = now();
			const chosen = selectFromPool({
				credentials: creds,
				strategy,
				pinnedUid: manualPinnedUid,
				cursor,
				cooldowns: allCooldownEntries(nowMs),
				credits: creditSnapshots,
				now: nowMs
			});
			if (chosen === void 0) return void 0;
			cursor = chosen.nextCursor;
			return chosen.credential;
		},
		async resolve(sessionKey, options) {
			await cooldownLoaded;
			const excluded = new Set(options?.exclude ?? []);
			const creds = (await candidates()).filter((credential) => !excluded.has(credential.uid));
			const nowMs = now();
			const selected = selectFromPool({
				credentials: creds,
				strategy,
				pinnedUid: manualPinnedUid,
				sessionPinnedUid: pinnedSessionUid(sessionKey),
				cursor,
				cooldowns: allCooldownEntries(nowMs),
				credits: creditSnapshots,
				request: options?.request,
				now: nowMs
			});
			if (selected === void 0) throw new NotSignedInError();
			cursor = selected.nextCursor;
			const chosen = selected.credential;
			pinSession(sessionKey, chosen.uid);
			if (!needsRefresh(chosen, nowMs)) return chosen;
			const outcome = await refresh(chosen.uid);
			if (outcome.status === "failed") throw new NotSignedInError(`Session expired for ${displayNameOf(chosen)} — please run /wb-login again. Reason: ${outcome.reason}`);
			return await readCredential(credentialPath(chosen.uid)) ?? outcome.credential;
		},
		async earliestReadyAt(request) {
			await cooldownLoaded;
			const creds = await candidates();
			if (creds.length === 0) return void 0;
			const nowMs = now();
			return earliestReadyAtForRequest(creds.map((c) => c.uid), allCooldownEntries(nowMs), request, nowMs);
		},
		noteCredits(uid, snapshot) {
			if (snapshot === void 0) creditSnapshots.delete(uid);
			else if (typeof snapshot === "number") {
				const existing = creditSnapshots.get(uid);
				creditSnapshots.set(uid, {
					total: snapshot,
					packs: existing?.packs ?? [],
					...existing?.soonestExpiryMs === void 0 || snapshot <= 0 ? {} : { soonestExpiryMs: existing.soonestExpiryMs },
					fetchedAtMs: now()
				});
			} else creditSnapshots.set(uid, snapshot);
		},
		getCreditSnapshot(uid) {
			return creditSnapshots.get(uid);
		},
		noteScopedFailure(input) {
			const nowMs = now();
			const entry = {
				...input,
				updatedAtMs: nowMs
			};
			scopedCooldowns.set(scopedCooldownKey(entry), entry);
			writeScopedCooldown(entry, nowMs).catch(() => {});
			if (entry.scope === "account") {
				cooldownUntilMs.set(entry.uid, entry.untilMs);
				writeCooldown(entry.uid, entry.untilMs, nowMs).catch(() => {});
			}
		},
		getActiveCooldowns(uid, nowMs = now()) {
			const scoped = activeCooldownsForUid(scopedCooldowns.values(), uid, nowMs);
			const legacyUntil = cooldownUntilMs.get(uid);
			if (legacyUntil !== void 0 && legacyUntil > nowMs && !scoped.some((e) => e.scope === "account" && e.untilMs >= legacyUntil)) scoped.push({
				uid,
				scope: "account",
				kind: "soft_rate",
				untilMs: legacyUntil,
				updatedAtMs: nowMs
			});
			return scoped.sort((a, b) => a.untilMs - b.untilMs);
		},
		getAllActiveCooldowns(nowMs = now()) {
			return allCooldownEntries(nowMs);
		},
		noteFailure(uid, untilMs) {
			const nowMs = now();
			cooldownUntilMs.set(uid, untilMs);
			writeCooldown(uid, untilMs, nowMs).catch(() => {});
		},
		async clearFailure(uid) {
			const nowMs = now();
			cooldownUntilMs.delete(uid);
			for (const [key, entry] of scopedCooldowns) if (entry.uid === uid) scopedCooldowns.delete(key);
			await Promise.all([clearCooldown(uid, nowMs).catch(() => false), clearScopedCooldowns(uid, nowMs).catch(() => 0)]);
		},
		async clearAllFailures() {
			const nowMs = now();
			cooldownUntilMs.clear();
			scopedCooldowns.clear();
			await Promise.all([clearCooldowns().catch(() => {}), clearScopedCooldowns(void 0, nowMs).catch(() => 0)]);
		},
		getStrategy() {
			return strategy;
		},
		setStrategy(next) {
			strategy = next;
		},
		getPinnedUid() {
			return manualPinnedUid;
		},
		setPinnedUid(uid) {
			manualPinnedUid = uid === void 0 || uid.trim() === "" ? void 0 : uid.trim();
		}
	};
}
/** Persist a freshly signed-in account. */
async function saveAccount(credential) {
	return writeCredential(credential);
}
//#endregion
//#region src/legacy-task-state.ts
/**
* Cleanup for `task-state.json`, a file this plugin no longer writes.
*
* The P4 task-automation feature was removed (`src/task-state.ts` is gone), but
* the file it left behind is keyed by account uid and nothing deletes it. On an
* install that predates the removal it survives every sign-out, so a uid stays
* on disk after the account it names is gone — the same leak `account-purge.ts`
* exists to prevent, on a file that module cannot know about because no source
* file names it any more.
*
* ## Why this deletes the whole file rather than one entry
*
* The writer is gone, so nothing can add an entry: any file still present is
* entirely stale. Removing one uid at a time would leave the rest of the
* document behind for no purpose, and there is no reader to be consistent with.
* A whole-file delete is therefore both simpler and more complete.
*
* ## Why it is a separate module
*
* `credentials.ts` owns `stateFilePath` and is imported by everything; the purge
* orchestrator imports the uid-keyed stores. Neither should grow knowledge of a
* removed feature. Keeping the legacy filename and its reasoning here means the
* day this module is deleted, nothing else has to change.
*
* @module dsh-workbuddy-oauth/legacy-task-state
*/
/**
* Name of the removed feature's state file.
*
* Exported so a test can create one without restating the literal.
*/
const LEGACY_TASK_STATE_FILENAME = "task-state.json";
/**
* Delete the removed feature's state file, if an older install left one.
*
* @returns whether a file was actually removed.
*/
async function removeLegacyTaskState() {
	try {
		await rm(stateFilePath(LEGACY_TASK_STATE_FILENAME), { force: false });
		return true;
	} catch {
		return false;
	}
}
//#endregion
//#region src/account-purge.ts
/**
* Complete removal of one account.
*
* Deleting the credential file alone is not enough: several other stores are
* keyed by the account's uid, and each of them would keep naming an account that
* no longer exists. That is both a privacy problem (a uid identifies an account)
* and a correctness one — if the same uid signs in again, a leftover disabled
* flag or a stale probe observation would silently apply to it.
*
* This module exists so every removal path (the `/wb-logout` command, the
* settings card's sign-out, and the store's own `removeAccount`) erases the same
* set. A new uid-keyed store must be added here, which is the point: the list is
* in one place rather than repeated at each call site.
*
* It also removes `task-state.json`, left by a feature this plugin no longer
* ships. That file is uid-keyed and has no writer, so it would otherwise
* outlive every account it names; see ./legacy-task-state.ts.
*
* @module dsh-workbuddy-oauth/account-purge
*/
/**
* Remove one account and every trace of it this plugin keeps.
*
* Deliberately **not** transactional: each store is independent, and a failure
* in one must not leave the credential file in place, because the credential is
* the secret. The credential is therefore deleted first, and a later failure is
* reported to the caller rather than rolled back — a leftover cooldown entry is
* harmless compared with a token that should have been erased.
*
* @param uid - the account uid to remove.
* @param options - probe-store hooks; omitted when the caller has none.
* @returns what was erased.
*/
async function purgeAccount(uid, options = {}) {
	const credentialRemoved = await deleteCredential(uid);
	const cooldownCleared = await clearCooldown(uid) || await clearScopedCooldowns(uid) > 0;
	const enableStateForgotten = await forgetAccount(uid);
	const legacyTaskStateRemoved = await removeLegacyTaskState();
	let probeStoresPurged = 0;
	const { forgetProbeRecords, accountKey } = options;
	if (forgetProbeRecords !== void 0 && accountKey !== void 0 && accountKey !== "") probeStoresPurged = forgetProbeRecords(accountKey);
	return {
		credentialRemoved,
		cooldownCleared,
		enableStateForgotten,
		probeStoresPurged,
		legacyTaskStateRemoved
	};
}
//#endregion
//#region src/hidden-models.ts
/**
* Per-region hidden-model set.
*
* The user can hide a model from the DSH picker; the rule is about **model ids
* per region**, not about accounts — the CN and international rosters are
* different lists, and a hidden id survives a later catalog refresh because the
* set is keyed by id rather than by the row that was present when it was set.
* (Chats already using a hidden model keep working: the shim routes on the id,
* and only the picker's roster is filtered.)
*
* Persisted so a restart does not resurrect a model the user deliberately hid.
*
* @module dsh-workbuddy-oauth/hidden-models
*/
/** On-disk format version. Readers reject anything else rather than guess. */
const FORMAT_VERSION$1 = 1;
/** Name of the state file inside the plugin state directory. */
const HIDDEN_MODELS_FILENAME = "hidden-models.json";
/** Path of the hidden-models state file. */
function hiddenModelsPath() {
	return stateFilePath(HIDDEN_MODELS_FILENAME);
}
/** Whether a parsed value is a hidden-models document we can trust. */
function isHiddenModelsDocument(value) {
	if (typeof value !== "object" || value === null) return false;
	const document = value;
	if (document.version !== FORMAT_VERSION$1) return false;
	const hidden = document.hidden;
	if (typeof hidden !== "object" || hidden === null || Array.isArray(hidden)) return false;
	return ["cn", "global"].every((region) => Array.isArray(hidden[region]) && hidden[region].every((id) => typeof id === "string" && id !== ""));
}
/** Reads still in flight, so tests can wait deterministically (see cooldown-state). */
const pendingWrites$1 = /* @__PURE__ */ new Set();
/** Read the whole document; absent or damaged reads as both regions empty. */
async function readHiddenModels() {
	const path = hiddenModelsPath();
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return {
			cn: [],
			global: []
		};
	}
	try {
		const parsed = JSON.parse(text);
		return isHiddenModelsDocument(parsed) ? parsed.hidden : {
			cn: [],
			global: []
		};
	} catch {
		return {
			cn: [],
			global: []
		};
	}
}
/**
* Replace one region's hidden set atomically, preserving the other region's.
*
* Read-modify-write under a file lock (same discipline as `account-state.ts`),
* so two DSH windows toggling different regions do not erase each other.
*/
async function setRegionHiddenModels(region, ids) {
	const path = hiddenModelsPath();
	const dir = stateFilePath(".");
	const task = (async () => {
		const current = await readHiddenModels();
		const next = {
			cn: [...current.cn],
			global: [...current.global],
			[region]: [...ids].sort()
		};
		const document = {
			version: FORMAT_VERSION$1,
			hidden: next
		};
		await mkdir(dir, { recursive: true });
		await withFileLock(path, () => writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, {
			mode: 384,
			dirMode: 448
		}));
	})();
	pendingWrites$1.add(task);
	task.catch(() => {}).finally(() => {
		pendingWrites$1.delete(task);
	});
	return task;
}
//#endregion
//#region src/preferences.ts
/**
* A single persisted plugin preference: whether to use the upstream's largest
* declared context window.
*
* Only the international roster declares `supportedContextWindows`, so in
* practice this flag only changes international models; the CN catalog never
* carries a larger window and is unaffected. The flag is global rather than
* per-region because it is one user decision, not two.
*
* Persisted so a restart keeps the user's choice (same reason `hidden-models.ts`
* persists, and the same discipline: atomic write, file lock, versioned shape).
*
* @module dsh-workbuddy-oauth/preferences
*/
/** On-disk format version. Readers reject anything else rather than guess. */
const FORMAT_VERSION = 1;
/** Name of the state file inside the plugin state directory. */
const PREFERENCES_FILENAME = "preferences.json";
/** Path of the preferences state file. */
function preferencesPath() {
	return stateFilePath(PREFERENCES_FILENAME);
}
/** Reads still in flight, so tests can wait deterministically. */
const pendingWrites = /* @__PURE__ */ new Set();
/** Read the preference; absent or damaged reads as the default (`false`). */
async function readUseMaximumContextWindow() {
	let text;
	try {
		text = await readFile(preferencesPath(), "utf8");
	} catch {
		return false;
	}
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && parsed.version === FORMAT_VERSION && typeof parsed.useMaximumContextWindow === "boolean") return parsed.useMaximumContextWindow;
		return false;
	} catch {
		return false;
	}
}
/** Persist the preference atomically. */
async function writeUseMaximumContextWindow(useMaximum) {
	const path = preferencesPath();
	const dir = stateFilePath(".");
	const document = {
		version: FORMAT_VERSION,
		useMaximumContextWindow: useMaximum
	};
	const task = (async () => {
		await mkdir(dir, { recursive: true });
		await withFileLock(path, () => writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, {
			mode: 384,
			dirMode: 448
		}));
	})();
	pendingWrites.add(task);
	task.catch(() => {}).finally(() => {
		pendingWrites.delete(task);
	});
	return task;
}
//#endregion
//#region src/oauth.ts
/**
* OAuth device-code sign-in, owned by this plugin.
*
* This module is the structural difference from `dsh-workbuddy-connect`:
* connect reads (and decrypts) the WorkBuddy desktop app's credential file,
* which is why it ships ~50 KB of credential-protection code and breaks when
* the desktop app changes its at-rest format. Here the plugin obtains its own
* credential straight from the upstream OAuth endpoints, so no desktop app,
* no decryption and no file-format tracking is involved.
*
* The flow is deliberately non-interactive: `state` → hand the URL to the
* user → poll for the token. No TTY, no local callback port.
*
* Endpoints, headers and the `{code,msg,data}` envelope mirror the flow the
* official CLI performs. `expiresIn` is in **seconds**.
*
* @module dsh-workbuddy-oauth/oauth
*/
/** User agent the login endpoints expect. Do not substitute the plugin's own. */
const LOGIN_USER_AGENT = "CLI/2.63.2 CodeBuddy/2.63.2";
/**
* The `platform` value the sign-in request asks for.
*
* **Not `CLI`.** The desktop app's own authorization URL reports
* `platform=workbuddy`, and phone-number sign-in on the resulting page fails with
* `无效的token` (`sl_…`, a OneID token) when the page is opened for a
* `CLI`-scoped state — measured by comparing the two URLs. `CLI` is what both
* reference implementations send, so this diverges from them deliberately: they
* expose an OpenAI-compatible gateway where the CLI flow is the whole product,
* while this plugin is signing in on behalf of a desktop-app user.
*/
const AUTH_PLATFORM = "workbuddy";
/**
* Add the one query parameter the desktop app's authorization URL needs.
*
* The state endpoint echoes back only `platform` and `state`; the desktop app
* appends `loginSessionId` client-side (the endpoint ignores it on the request).
* It is a fresh UUID per attempt, so it is a correlation id rather than server
* state, and it is what lets the phone-login (OneID) path tie the page to the
* client that opened it — without it the page's phone flow rejects the token.
*
* **`version` is deliberately not sent.** The app's URL carries one, but it is
* not required: the page returns byte-identical HTML with and without it
* (`0.0.1`, `5.5.6`, `99.0.0` and absent all measured the same). Sending our own
* would mean *claiming* a client version that nothing in the plugin can keep
* current — the upstream publishes no queryable desktop-app version (no field in
* `/v3/config`, no update feed, no npm package; the only published official
* package is the CLI, which is a different product and a different numbering) —
* so the honest choice is to make no claim rather than a stale one. If the
* upstream ever starts requiring it, the desktop client will necessarily send it
* and the value can be copied from there.
*
* A malformed URL is returned unchanged rather than throwing: a login page that
* opens is strictly better than a hard failure, and the upstream is the authority
* on what it issued.
*
* @param authUrl - the URL the state endpoint returned.
* @returns the URL with `loginSessionId` present.
*/
function officialAuthUrl(authUrl) {
	let parsed;
	try {
		parsed = new URL(authUrl);
	} catch {
		return authUrl;
	}
	if (!parsed.searchParams.has("loginSessionId")) parsed.searchParams.set("loginSessionId", randomUUID());
	return parsed.href;
}
/**
* How long an issued `state` stays usable.
*
* Matches the 600 s window `workbuddy2api` puts on a pending login. Expiring
* locally means an abandoned sign-in cannot be resumed hours later with a
* state the upstream has long forgotten.
*/
const LOGIN_TTL_MS = 6e5;
/** Authorization has not completed yet — retryable, not a fault. */
var LoginPendingError = class extends Error {
	constructor(message = "Authorization pending: finish signing in via your browser and retry.") {
		super(message);
		this.name = "LoginPendingError";
	}
};
/** Sign-in has not started or the state expired — the caller must restart. */
var LoginExpiredError = class extends Error {
	constructor(message = "Authorization state expired. Please start sign-in again.") {
		super(message);
		this.name = "LoginExpiredError";
	}
};
/** Headers every login call sends. */
function loginHeaders(origin, token) {
	return {
		"Content-Type": "application/json",
		Accept: "application/json, text/plain, */*",
		"X-Requested-With": "XMLHttpRequest",
		Origin: origin,
		Referer: `${origin}/`,
		"User-Agent": LOGIN_USER_AGENT,
		...token !== void 0 && token !== "" ? { Authorization: `Bearer ${token}` } : {}
	};
}
/**
* Drives the device-code flow.
*
* The three calls are split rather than wrapped in one `login()` because the
* browser step happens between `begin` and `poll`, and a slash command must be
* able to print the URL, return, and poll on the user's next invocation.
*/
var LoginClient = class {
	fetchImpl;
	timeoutMs;
	now;
	minPollIntervalMs;
	loginTtlMs;
	/**
	* Live attempts, keyed by state.
	*
	* Tracking these locally is what makes the safety rules enforceable: the TTL
	* needs a creation time, the cadence floor needs a last-poll time, and
	* knowing the region a state belongs to is what stops a poll from being sent
	* to the wrong region's host (which the upstream would see as a token for one
	* service being redeemed at another).
	*/
	pending = /* @__PURE__ */ new Map();
	constructor(options = {}) {
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.timeoutMs = options.timeoutMs ?? 3e4;
		this.now = options.now ?? (() => Date.now());
		this.minPollIntervalMs = options.minPollIntervalMs ?? 3e3;
		this.loginTtlMs = options.loginTtlMs ?? 6e5;
	}
	/**
	* Perform one JSON call and unwrap the envelope.
	*
	* @throws LoginPendingError - upstream says the user has not authorized yet.
	* @throws Error - any other failure, including a malformed body.
	*/
	async call(url, region, init) {
		const { origin } = regionEndpoints(region);
		let response;
		try {
			response = await this.fetchImpl(url, {
				method: init.method,
				headers: loginHeaders(origin, init.token),
				...init.body !== void 0 ? { body: init.body } : {},
				signal: AbortSignal.timeout(this.timeoutMs)
			});
		} catch (error) {
			throw new Error(`Request to ${url} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		const text = await response.text().catch(() => "");
		let envelope;
		try {
			envelope = JSON.parse(text);
		} catch {
			throw new Error(`Upstream returned non-JSON response (HTTP ${response.status}): ${text.slice(0, 200)}`);
		}
		if (envelope.code !== void 0 && envelope.code !== 0) {
			const detail = `code=${envelope.code} msg=${envelope.msg ?? ""}`;
			const msg = envelope.msg ?? "";
			if (envelope.code === 11217 || msg.includes("login ing") || response.status >= 400 && response.status < 500) throw new LoginPendingError(`Authorization pending (${detail})`);
			throw new Error(detail);
		}
		if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
		if (envelope.data === void 0) throw new Error(`Upstream response missing data field: ${text.slice(0, 200)}`);
		return envelope.data;
	}
	/** Step 1 — ask the upstream for a `state` and the authorization URL. */
	async begin(region) {
		const { loginBase } = regionEndpoints(region);
		const data = await this.call(`${loginBase}/v2/plugin/auth/state?platform=${AUTH_PLATFORM}`, region, {
			method: "POST",
			body: "{}"
		});
		if (typeof data.state !== "string" || data.state === "") throw new Error("Upstream did not return a login state.");
		if (typeof data.authUrl !== "string" || data.authUrl === "") throw new Error("Upstream did not return an authUrl.");
		this.pending.set(data.state, {
			region,
			createdAt: this.now()
		});
		return {
			region,
			state: data.state,
			url: officialAuthUrl(data.authUrl)
		};
	}
	requirePending(state) {
		const entry = this.pending.get(state);
		if (entry === void 0) throw new LoginExpiredError("Unknown login state (may have expired). Please start sign-in again.");
		if (this.now() - entry.createdAt > this.loginTtlMs) {
			this.pending.delete(state);
			throw new LoginExpiredError("Login window timed out. Please start sign-in again.");
		}
		return entry;
	}
	async poll(state) {
		const entry = this.requirePending(state);
		const sinceLast = entry.lastPolledAt === void 0 ? void 0 : this.now() - entry.lastPolledAt;
		if (sinceLast !== void 0 && sinceLast < this.minPollIntervalMs) {
			const waitMs = this.minPollIntervalMs - sinceLast;
			throw new LoginPendingError(`Polling too frequently — wait ~${Math.ceil(waitMs / 1e3)}s before retrying.`);
		}
		entry.lastPolledAt = this.now();
		const region = entry.region;
		const { loginBase } = regionEndpoints(region);
		const data = await this.call(`${loginBase}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, region, { method: "GET" });
		if (typeof data.accessToken !== "string" || data.accessToken === "") throw new LoginPendingError("Authorization pending: token endpoint has not returned an accessToken yet.");
		return {
			accessToken: data.accessToken,
			refreshToken: typeof data.refreshToken === "string" ? data.refreshToken : "",
			expiresIn: typeof data.expiresIn === "number" && Number.isFinite(data.expiresIn) ? data.expiresIn : 0,
			domain: typeof data.domain === "string" ? data.domain : ""
		};
	}
	/** Step 3 — read the account identity bound to this authorization. */
	async account(state, accessToken) {
		const entry = this.requirePending(state);
		const { loginBase } = regionEndpoints(entry.region);
		const data = await this.call(`${loginBase}/v2/plugin/login/account?state=${encodeURIComponent(state)}`, entry.region, {
			method: "GET",
			token: accessToken
		});
		return {
			uid: typeof data.uid === "string" ? data.uid : "",
			enterpriseId: typeof data.enterpriseId === "string" ? data.enterpriseId : "",
			nickname: typeof data.nickname === "string" ? data.nickname : ""
		};
	}
	/**
	* Poll and read the account in one step, then retire the state.
	*
	* The state is deleted only on success: a pending result must leave it in
	* place so the user can come back and poll again after finishing in the
	* browser.
	*
	* @throws LoginExpiredError - unknown or timed-out state.
	* @throws LoginPendingError - authorization has not completed.
	* @throws Error - the token arrived but carries no `uid`, which makes the
	*   credential unusable (every upstream call needs it).
	*/
	async complete(state) {
		const entry = this.requirePending(state);
		const token = await this.poll(state);
		const account = await this.account(state, token.accessToken);
		if (account.uid === "") throw new Error("Upstream did not return a uid; cannot identify account.");
		this.pending.delete(state);
		return {
			region: entry.region,
			token,
			account
		};
	}
};
/** Normalize a user-supplied region argument (English or Chinese). */
function parseRegionInput(input) {
	switch (input.trim().toLowerCase()) {
		case "":
		case "1":
		case "cn":
		case "china":
		case "domestic":
		case "国内":
		case "国内版": return "cn";
		case "2":
		case "global":
		case "international":
		case "国际":
		case "国际版": return "global";
		default: return;
	}
}
//#endregion
//#region src/version.ts
/** Version of this plugin, as published in package.json. */
const PLUGIN_VERSION = "0.2.6";
//#endregion
//#region src/i18n.ts
/**
* Resolve a configured or ambient locale string to `'en'` or `'zh'`.
*
* Defaults to `'en'` when unspecified or unrecognized.
*/
function resolveHostLocale(configured, envLocale) {
	const norm = (val) => (val ?? "").trim().toLowerCase();
	const cfg = norm(configured);
	if (cfg === "zh" || cfg.startsWith("zh-") || cfg.startsWith("zh_")) return "zh";
	if (cfg === "en" || cfg.startsWith("en-") || cfg.startsWith("en_")) return "en";
	if (norm(envLocale ?? process.env["DSH_LOCALE"] ?? process.env["LC_ALL"] ?? process.env["LANG"]).startsWith("zh")) return "zh";
	return "en";
}
const EN = {
	cmdLoginDesc: "Sign in WorkBuddy account(s) via OAuth (supports region & batch links)",
	cmdStatusDesc: "Show WorkBuddy Pro pool status, credits, cooldowns, and routing strategy",
	cmdLogoutDesc: "Sign out an account (deletes local credential only)",
	cmdAccountDesc: "Manage WorkBuddy accounts (list / enable / disable)",
	cmdModeDesc: "View or switch routing strategy (expire-first / sequential / most-credits / round-robin)",
	cmdUseDesc: "Pin a specific active account or return to Auto Pool (/wb-use <uid|auto>)",
	cmdUnparkDesc: "Clear active cooldowns immediately (/wb-unpark [uid|all])",
	cmdCreditsDesc: "Refresh credit balances and pack expiry dates for all accounts",
	confirmLabel: "Authorized, continue",
	confirmDesc: "Saves the credential and refreshes the model catalog automatically",
	confirmQuestion: "Open the link in your browser to authorize, then select the option below:",
	confirmHeader: "Account Authorization",
	confirmDetailSuffix: "{region} · Official authorization link issued for this sign-in",
	cancelled: "Authorization cancelled. No credential was written.",
	fallbackOpenLink: "Open this link in your browser to authorize ({region}):",
	fallbackRerun: "Sign-in is auto-polling in the background (~10m); or re-run /wb-login after authorizing.",
	fallbackNoUi: "Interactive prompt is unavailable in this context.",
	fallbackOpenShort: "Open in browser: {url}",
	fallbackRerunShort: "Sign-in is auto-polling in the background; run /wb-status once done.",
	noAccounts: "No accounts signed in yet. Run /wb-login to sign in.",
	accountsHeader: "{count} account(s) signed in:",
	disabledSuffix: " (disabled)",
	expiryExpired: "expired (auto-refreshes on next use)",
	expiryMinutes: "refreshes in ~{minutes}m",
	expiryHours: "valid for ~{hours}h",
	loginSucceeded: "Signed in: {label}",
	loginModelsReady: "Model catalog refreshed. WorkBuddy Pro models are ready in the model picker.",
	loginBatchHeader: "Issued {count} {region} sign-in link(s) (auto-polling in background for ~10 min):",
	loginBatchFooter: "Open each link in your browser to sign in — accounts join the pool automatically. Run /wb-status to verify.",
	loginBatchRangeErr: "Batch count must be between 1 and 5 (got \"{raw}\"). Usage: /wb-login [global | cn] [1-5]",
	loginInvalidArg: "Unrecognized argument \"{raw}\". Usage: /wb-login [global | cn] [1-5]",
	loginBeginErr: "Failed to request authorization link: {reason}",
	loginBeginHost: "(Requires network access to {base})",
	loginTimeout: "Timed out waiting for authorization (~{seconds}s without upstream confirmation).",
	loginTimeoutHint: "Make sure browser authorization completed, then re-run /wb-login.",
	loginExpiredHint: "{message} Please re-run /wb-login.",
	loginFailed: "Sign-in failed: {reason}",
	logoutNeedSelector: "Multiple accounts exist — specify a uid prefix to sign out:",
	noMatchingAccount: "No account matching \"{selector}\".",
	logoutUsage: "Usage: /wb-logout <uid prefix>",
	logoutDone: "Signed out: {label}",
	logoutNoRemaining: "No signed-in accounts remain; model groups will hide on next refresh.",
	accountInvalidVerb: "Unknown action \"{verb}\". Usage: /wb-account [enable | disable] <uid prefix>",
	accountNeedSelector: "Multiple accounts exist — specify a uid prefix:",
	accountUsage: "Usage: /wb-account <enable | disable> <uid prefix>",
	accountEnabled: "Enabled: {label}",
	accountDisabled: "Disabled: {label}",
	modeCurrent: "Current routing strategy: {strategy}",
	modeOptions: "Available strategies: {list}",
	modeUsage: "Usage: /wb-mode <strategy>",
	modeUnknown: "Unknown strategy \"{raw}\". Available: {list}",
	modeUnsupported: "Switching strategy is not supported in this runtime.",
	modeUpdated: "WorkBuddy Pro routing strategy set to: {strategy}",
	useAutoStatus: "Routing mode: Auto Pool. Usage: /wb-use <uid prefix | auto>",
	usePinnedStatus: "Pinned active account: {uid}. Run /wb-use auto to return to Auto Pool.",
	useUnsupported: "Account pinning is not supported in this runtime.",
	useAutoDone: "Returned to Auto Pool routing.",
	usePinnedDone: "Pinned active account: {label} ({uid})",
	unparkUnsupported: "Clearing cooldowns is not supported in this runtime.",
	unparkAllDone: "Cleared cooldowns for all accounts.",
	unparkOneDone: "Cleared cooldowns for {label} ({uid}).",
	creditsUnsupported: "Batch credit refresh is not supported in this runtime.",
	goEmptyTitle: "No WorkBuddy accounts",
	goEmptyMessage: "Sign in with Global or China OAuth to start your smart credit pool.",
	goAddGlobal: "Add Global",
	goAddChina: "Add China",
	goPoolTitle: "WorkBuddy Pro Pool",
	goUsableCredits: "Usable Credits",
	goReadyPool: "Ready Pool",
	goNoExpiringPack: "No expiring pack",
	goLocked: "{count} locked",
	goCooldownPrefix: "Cooldown · ",
	goNextRecovery: "Next recovery in {wait}",
	goRoutingStrategy: "Routing Strategy",
	goActiveAccount: "Active Account",
	goAutoPool: "Auto Pool",
	goCreditsLabel: "Credits",
	goNotPolled: "Not polled",
	goUnlimited: "Unlimited",
	goRefreshTitle: "Refresh all credits",
	goRefreshSub: "Sync balances & pack expiry dates",
	goClearTitle: "Clear all cooldowns",
	goClearSub: "Unpark cooled accounts immediately",
	goLoginGlobalTitle: "Add account (Global)",
	goLoginGlobalSub: "Opens WorkBuddy AI login · auto-adds",
	goLoginCnTitle: "Add account (China)",
	goLoginCnSub: "Opens WorkBuddy CN login · auto-adds",
	goToastStrategy: "Strategy: {strategy}",
	goToastAuto: "Auto Pool enabled",
	goToastPinned: "Active account pinned",
	goToastUnparked: "Cooldowns cleared",
	goToastRefreshed: "Credits refreshed",
	goToastLoginOpen: "Sign in in browser (auto-adds)",
	goToastLoginErr: "Failed to create login link",
	goPendingRefresh: "Refreshing...",
	goShowComposerButton: "Show \"WB Pro\" composer button",
	goToastComposerOn: "WB Pro button shown",
	goToastComposerOff: "WB Pro button hidden",
	goTabRouting: "Routing",
	goTabAccounts: "Accounts",
	goTabCustomize: "Customize",
	goMetricExpiry: "Next Expiry",
	goChartCaption: "Credit balance by account",
	goDisplayTitle: "Display & style",
	goLayoutLabel: "Panel layout",
	goLayoutTabs: "Tabs",
	goLayoutCompact: "Compact",
	goAccentLabel: "Accent color",
	goShowCreditChart: "Show credit bar chart",
	goActionRefresh: "Refresh",
	goActionUnpark: "Unpark All",
	goOpenWebTitle: "Open full Web console",
	goOpenWebSub: "Detailed accounts, model matrix & logs",
	goToastOpenWeb: "Opening DSH Web"
};
const ZH = {
	cmdLoginDesc: "登录 WorkBuddy 账号（支持指定区域和批量链接，自动轮询完成）",
	cmdStatusDesc: "查看 WorkBuddy Pro 账号池、积分、冷却与路由策略状态",
	cmdLogoutDesc: "退出登录（仅删除本插件保存的凭据，不影响上游账号）",
	cmdAccountDesc: "管理 WorkBuddy 账号（列出 / 启用 / 停用）",
	cmdModeDesc: "查看或切换账号池调度策略（expire-first / sequential / most-credits / round-robin）",
	cmdUseDesc: "锁定指定账号或恢复自动调度（/wb-use <uid 前缀 | auto>）",
	cmdUnparkDesc: "立即清除账号冷却状态（/wb-unpark [uid 前缀 | all]）",
	cmdCreditsDesc: "实时刷新所有账号的积分余额与过期时间",
	confirmLabel: "已完成授权，继续",
	confirmDesc: "上游确认后凭证会自动保存并刷新模型列表",
	confirmQuestion: "请在浏览器中打开链接完成授权，完成后选择下方选项：",
	confirmHeader: "账号授权",
	confirmDetailSuffix: "{region} · 链接由上游签发，仅用于本次登录",
	cancelled: "已取消授权，未写入任何凭据。",
	fallbackOpenLink: "请在浏览器中打开以下链接完成 {region} 授权：",
	fallbackRerun: "后台正在自动轮询（约 10 分钟内有效），也可授权后重新执行 /wb-login。",
	fallbackNoUi: "无法弹出确认框（当前上下文没有可用的交互界面）。",
	fallbackOpenShort: "请在浏览器中打开：{url}",
	fallbackRerunShort: "后台正在自动轮询，授权完成后可用 /wb-status 查看。",
	noAccounts: "当前没有已登录的账号。执行 /wb-login 开始登录。",
	accountsHeader: "已登录 {count} 个账号：",
	disabledSuffix: "（已停用）",
	expiryExpired: "已过期（下次使用时会自动刷新）",
	expiryMinutes: "约 {minutes} 分钟后可刷新",
	expiryHours: "约 {hours} 小时内有效",
	loginSucceeded: "登录成功：{label}",
	loginModelsReady: "模型列表已刷新，可在模型选择器中选择 WorkBuddy Pro 模型。",
	loginBatchHeader: "已生成 {count} 个 {region} 登录链接（后台自动轮询中，约 10 分钟内有效）：",
	loginBatchFooter: "逐个在浏览器中完成登录即可自动加入账号池，无需再次确认。完成后可用 /wb-status 查看。",
	loginBatchRangeErr: "批量数量超出范围（1-5）：「{raw}」。用法：/wb-login [global | cn] [1-5]",
	loginInvalidArg: "无法识别参数「{raw}」。用法：/wb-login [global | cn] [1-5]",
	loginBeginErr: "无法向上游申请授权链接：{reason}",
	loginBeginHost: "（该步骤需要访问 {base}）",
	loginTimeout: "等待授权超时（约 {seconds} 秒内上游始终未确认）。",
	loginTimeoutHint: "请确认浏览器中已完成授权并看到成功提示，然后重新执行 /wb-login。",
	loginExpiredHint: "{message} 请重新执行 /wb-login。",
	loginFailed: "登录失败：{reason}",
	logoutNeedSelector: "存在多个账号，请指定要退出的 uid 前缀：",
	noMatchingAccount: "没有匹配「{selector}」的账号。",
	logoutUsage: "用法：/wb-logout <uid 前缀>",
	logoutDone: "已退出：{label}",
	logoutNoRemaining: "已无登录账号，模型分组将在下次刷新后消失。",
	accountInvalidVerb: "无法识别动作「{verb}」。用法：/wb-account [enable | disable] <uid 前缀>",
	accountNeedSelector: "存在多个账号，请指定要操作的 uid 前缀：",
	accountUsage: "用法：/wb-account <enable | disable> <uid 前缀>",
	accountEnabled: "已启用：{label}",
	accountDisabled: "已停用：{label}",
	modeCurrent: "当前调度策略：{strategy}",
	modeOptions: "可选策略：{list}",
	modeUsage: "用法：/wb-mode <策略名>",
	modeUnknown: "未知策略「{raw}」。可选：{list}",
	modeUnsupported: "当前运行环境不支持切换策略。",
	modeUpdated: "已将 WorkBuddy Pro 调度策略切换为：{strategy}",
	useAutoStatus: "当前为自动调度模式（Auto Pool）。用法：/wb-use <uid 前缀 | auto>",
	usePinnedStatus: "当前已锁定账号：{uid}。执行 /wb-use auto 可恢复自动调度。",
	useUnsupported: "当前运行环境不支持账号锁定。",
	useAutoDone: "已恢复自动调度（Auto Pool）。",
	usePinnedDone: "已锁定活跃账号：{label} ({uid})",
	unparkUnsupported: "当前运行环境不支持清除冷却。",
	unparkAllDone: "已清除所有账号的冷却状态。",
	unparkOneDone: "已清除账号 {label} ({uid}) 的冷却状态。",
	creditsUnsupported: "当前运行环境不支持批量刷新积分。",
	goEmptyTitle: "暂无 WorkBuddy 账号",
	goEmptyMessage: "使用国际版或国内版 OAuth 登录，开启智能多账号积分池。",
	goAddGlobal: "添加国际版",
	goAddChina: "添加国内版",
	goPoolTitle: "WorkBuddy Pro 账号池",
	goUsableCredits: "可用积分",
	goReadyPool: "就绪账号",
	goNoExpiringPack: "暂无临期积分包",
	goLocked: "{count} 已锁定",
	goCooldownPrefix: "冷却中 · ",
	goNextRecovery: "最快 {wait} 后恢复",
	goRoutingStrategy: "调度策略",
	goActiveAccount: "当前账号",
	goAutoPool: "自动调度",
	goCreditsLabel: "积分",
	goNotPolled: "待同步",
	goUnlimited: "不限量",
	goRefreshTitle: "刷新全部积分",
	goRefreshSub: "同步余额与积分包过期时间",
	goClearTitle: "清除全部冷却",
	goClearSub: "立即解除账号冷却状态",
	goLoginGlobalTitle: "添加账号（国际版）",
	goLoginGlobalSub: "打开 WorkBuddy AI 登录 · 自动入池",
	goLoginCnTitle: "添加账号（国内版）",
	goLoginCnSub: "打开 WorkBuddy 国内版登录 · 自动入池",
	goToastStrategy: "策略：{strategy}",
	goToastAuto: "已恢复自动调度",
	goToastPinned: "已锁定活跃账号",
	goToastUnparked: "已清除冷却",
	goToastRefreshed: "积分已刷新",
	goToastLoginOpen: "请在浏览器完成授权（自动入池）",
	goToastLoginErr: "获取登录链接失败",
	goPendingRefresh: "正在刷新…",
	goShowComposerButton: "在输入框上方显示「WB Pro」按钮",
	goToastComposerOn: "已显示 WB Pro 按钮",
	goToastComposerOff: "已隐藏 WB Pro 按钮",
	goTabRouting: "调度",
	goTabAccounts: "账号池",
	goTabCustomize: "自定义",
	goMetricExpiry: "最近到期",
	goChartCaption: "各账号可用积分分布",
	goDisplayTitle: "显示与外观",
	goLayoutLabel: "面板布局",
	goLayoutTabs: "分标签",
	goLayoutCompact: "精简单页",
	goAccentLabel: "主题强调色",
	goShowCreditChart: "显示积分分布柱状图",
	goActionRefresh: "刷新积分",
	goActionUnpark: "解除冷却",
	goOpenWebTitle: "打开完整网页控制台",
	goOpenWebSub: "查看完整账号池、模型探测与日志",
	goToastOpenWeb: "正在打开 DSH 网页版"
};
/** Format a localized host string with `{param}` substitution. */
function msg(locale, key, params) {
	let text = (locale === "zh" ? ZH : EN)[key];
	if (params !== void 0) for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
	return text;
}
/** Gap between polls. Matches the flow's observed pace and stays above the client's own floor. */
const POLL_INTERVAL_MS = 3e3;
/** Sleep, abortable so a cancelled command stops waiting promptly. */
function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted === true) {
			reject(/* @__PURE__ */ new Error("cancelled"));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(/* @__PURE__ */ new Error("cancelled"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
/** Format a token expiry for display, plus a coarse "time left" hint. */
function describeExpiry(credential, now = Date.now(), locale = "en") {
	const remainingMs = credential.expiresAtMs - now;
	if (remainingMs <= 0) return msg(locale, "expiryExpired");
	const minutes = Math.floor(remainingMs / 6e4);
	if (minutes < 60) return msg(locale, "expiryMinutes", { minutes });
	return msg(locale, "expiryHours", { hours: Math.floor(minutes / 60) });
}
/** Format a short future expiry date like `Dec 19` or `42m`. */
function formatShortFuture(ms, now) {
	const diff = ms - now;
	if (diff <= 0) return "now";
	const mins = Math.ceil(diff / 6e4);
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	if (hours < 48) return `${hours}h ${String(mins % 60).padStart(2, "0")}m`;
	const d = new Date(ms);
	return `${[
		"Jan",
		"Feb",
		"Mar",
		"Apr",
		"May",
		"Jun",
		"Jul",
		"Aug",
		"Sep",
		"Oct",
		"Nov",
		"Dec"
	][d.getMonth()]} ${d.getDate()}`;
}
/**
* Render the account list, shared by `/wb-status` and the post-login summary.
*
* When a live {@link PoolStateDocument} is supplied, enriches each line with
* health, credit balance, pack expiry, active pin, and cooldown countdown.
*/
function renderAccounts(credentials, disabled = /* @__PURE__ */ new Set(), now = Date.now(), pool, locale = "en") {
	if (credentials.length === 0) return msg(locale, "noAccounts");
	const byUid = new Map(pool?.accounts.map((acc) => [acc.uid, acc]) ?? []);
	const lines = credentials.map((credential, index) => {
		const label = displayNameOf(credential);
		const region = regionEndpoints(credential.region, locale).label;
		const state = disabled.has(credential.uid) ? msg(locale, "disabledSuffix") : "";
		const live = byUid.get(credential.uid);
		if (live === void 0) return `  ${index + 1}. ${label} · ${region} · ${describeExpiry(credential, now, locale)}${state}`;
		const tags = [];
		if (live.isPinned) tags.push("PINNED");
		if (live.isLastServed) tags.push("ACTIVE");
		if (live.credits !== void 0) {
			if (live.credits.unlimited === true) tags.push("unlimited");
			else {
				const exp = live.credits.soonestExpiryMs !== void 0 ? ` (ends ${formatShortFuture(live.credits.soonestExpiryMs, now)})` : "";
				tags.push(`${live.credits.total} credits${exp}`);
			}
		}
		const activeCd = live.cooldowns.find((cd) => cd.untilMs > now);
		if (activeCd !== void 0) tags.push(`${activeCd.kind}/${activeCd.scope} ${formatShortFuture(activeCd.untilMs, now)}`);
		else if (live.health !== "ready") tags.push(live.health);
		const extra = tags.length > 0 ? ` · [${tags.join(" | ")}]` : "";
		return `  ${index + 1}. ${label} (${credential.uid.slice(0, 8)}) · ${region} · ${describeExpiry(credential, now, locale)}${state}${extra}`;
	});
	const header = [msg(locale, "accountsHeader", { count: credentials.length })];
	if (pool !== void 0) {
		const { summary } = pool;
		const creditSummary = summary.unlimitedAccounts > 0 ? `${summary.usableCredits} + ${summary.unlimitedAccounts} unlimited` : `${summary.usableCredits} usable` + (summary.lockedCredits > 0 ? ` (${summary.lockedCredits} locked)` : "");
		const modeLine = pool.pinnedUid !== void 0 ? `mode=pinned (${pool.pinnedUid.slice(0, 8)})` : `mode=${pool.strategy}`;
		const activeLine = pool.lastServed !== void 0 ? ` · last=${pool.lastServed.label} (${pool.lastServed.modelId})` : "";
		header.push(`Pool: ${summary.readyAccounts}/${summary.totalAccounts} ready · ${creditSummary} · ${modeLine}${activeLine}`);
	}
	return [...header, ...lines].join("\n");
}
async function confirmAuthorization(url, region, agent, deps, locale) {
	const regionLabel = regionEndpoints(region, locale).label;
	const service = deps.userQuestions;
	if (service === void 0) return {
		confirmed: false,
		fallbackText: [
			msg(locale, "fallbackOpenLink", { region: regionLabel }),
			"",
			`  ${url}`,
			"",
			msg(locale, "fallbackRerun")
		].join("\n")
	};
	const confirmLabel = msg(locale, "confirmLabel");
	try {
		const selected = (await service.ask({
			questions: [{
				id: "workbuddy-authorize",
				question: msg(locale, "confirmQuestion"),
				header: msg(locale, "confirmHeader"),
				detail: `${url}\n\n(${msg(locale, "confirmDetailSuffix", { region: regionLabel })})`,
				options: [{
					label: confirmLabel,
					description: msg(locale, "confirmDesc")
				}]
			}],
			agent
		})).answers[0]?.selected[0];
		return { confirmed: selected === confirmLabel || selected === "已完成授权，继续" || selected === "Authorized, continue" };
	} catch (error) {
		deps.warn("Could not open interactive authorization dialog; falling back to text prompt", error);
		return {
			confirmed: false,
			fallbackText: [
				msg(locale, "fallbackNoUi"),
				"",
				msg(locale, "fallbackOpenShort", { url }),
				"",
				msg(locale, "fallbackRerunShort")
			].join("\n")
		};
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
function registerCommands(ctx, logins, deps) {
	const disposers = [];
	const commands = ctx.commands;
	const getLocale = () => deps.locale?.() ?? "en";
	const initLocale = getLocale();
	const registerSafe = (spec) => {
		try {
			disposers.push(commands.register(spec));
		} catch (error) {
			if (spec.name.startsWith("wb-")) {
				const fallbackName = `wbp-${spec.name.slice(3)}`;
				try {
					disposers.push(commands.register({
						...spec,
						name: fallbackName
					}));
					deps.warn(`Command /${spec.name} is already registered by another plugin; registered /${fallbackName} instead`);
					return;
				} catch {}
			}
			deps.warn(`Failed to register command /${spec.name}`, error);
		}
	};
	/** `/wb-login [global|cn] [count]` — begin and complete one or batch sign-ins. */
	registerSafe({
		name: "wb-login",
		description: msg(initLocale, "cmdLoginDesc"),
		input: { hint: "[global | cn] [1-5]" },
		handler: async ({ rawInput, agent, signal }) => {
			const locale = getLocale();
			const tokens = rawInput.trim().split(/\s+/).filter(Boolean);
			let regionArg;
			let count = 1;
			for (const token of tokens) {
				if (/^\d+$/.test(token)) {
					const parsedCount = Number(token);
					if (parsedCount < 1 || parsedCount > 5) return {
						kind: "error",
						text: msg(locale, "loginBatchRangeErr", { raw: token })
					};
					count = parsedCount;
					continue;
				}
				const parsedRegion = parseRegionInput(token);
				if (parsedRegion === void 0) return {
					kind: "error",
					text: msg(locale, "loginInvalidArg", { raw: rawInput.trim() })
				};
				regionArg = parsedRegion;
			}
			const target = regionArg ?? deps.defaultRegion?.() ?? "global";
			const targetInfo = regionEndpoints(target, locale);
			if (count > 1) {
				const issued = [];
				try {
					for (let i = 0; i < count; i += 1) {
						const req = await logins.begin(target);
						issued.push({
							url: req.url,
							state: req.state
						});
						deps.startBackgroundPoll?.(req.state);
					}
				} catch (error) {
					return {
						kind: "error",
						text: [msg(locale, "loginBeginErr", { reason: error instanceof Error ? error.message : String(error) }), msg(locale, "loginBeginHost", { base: targetInfo.base })].join("\n")
					};
				}
				const linkLines = issued.map((item, i) => `  ${i + 1}. ${item.url}`);
				return {
					kind: "success",
					text: [
						msg(locale, "loginBatchHeader", {
							count: issued.length,
							region: targetInfo.label
						}),
						"",
						...linkLines,
						"",
						msg(locale, "loginBatchFooter")
					].join("\n")
				};
			}
			let url;
			let state;
			try {
				const request = await logins.begin(target);
				url = request.url;
				state = request.state;
			} catch (error) {
				return {
					kind: "error",
					text: [msg(locale, "loginBeginErr", { reason: error instanceof Error ? error.message : String(error) }), msg(locale, "loginBeginHost", { base: targetInfo.base })].join("\n")
				};
			}
			const confirm = await confirmAuthorization(url, target, agent, deps, locale);
			if (confirm.fallbackText !== void 0) {
				deps.startBackgroundPoll?.(state);
				return {
					kind: "error",
					text: confirm.fallbackText
				};
			}
			if (!confirm.confirmed) return {
				kind: "success",
				text: msg(locale, "cancelled")
			};
			let lastError;
			for (let attempt = 1; attempt <= 20; attempt += 1) try {
				const result = await deps.complete(state);
				const accounts = await listCredentials();
				const disabled = await disabledUids();
				return {
					kind: "success",
					text: [
						msg(locale, "loginSucceeded", { label: result.label }),
						"",
						renderAccounts(accounts, disabled, Date.now(), deps.getPoolState?.(), locale),
						"",
						msg(locale, "loginModelsReady")
					].join("\n")
				};
			} catch (error) {
				lastError = error;
				if (!(error instanceof LoginPendingError)) break;
				if (attempt < 20) try {
					await sleep(POLL_INTERVAL_MS, signal);
				} catch {
					return {
						kind: "error",
						text: msg(locale, "cancelled")
					};
				}
			}
			if (lastError instanceof LoginPendingError) return {
				kind: "error",
				text: [msg(locale, "loginTimeout", { seconds: Math.round(POLL_INTERVAL_MS * 20 / 1e3) }), msg(locale, "loginTimeoutHint")].join("\n")
			};
			if (lastError instanceof LoginExpiredError) return {
				kind: "error",
				text: msg(locale, "loginExpiredHint", { message: lastError.message })
			};
			return {
				kind: "error",
				text: msg(locale, "loginFailed", { reason: lastError instanceof Error ? lastError.message : String(lastError) })
			};
		}
	});
	/** `/wb-status` — accounts, credits, strategy, and live pool state. */
	registerSafe({
		name: "wb-status",
		description: msg(initLocale, "cmdStatusDesc"),
		handler: async () => {
			const locale = getLocale();
			const credentials = await listCredentials();
			const disabled = await disabledUids();
			return {
				kind: "success",
				text: [
					`${PLUGIN_PACKAGE_NAME} v${PLUGIN_VERSION}`,
					"",
					renderAccounts(credentials, disabled, Date.now(), deps.getPoolState?.(), locale)
				].join("\n")
			};
		}
	});
	/** `/wb-logout [uid]` — remove a stored credential. */
	registerSafe({
		name: "wb-logout",
		description: msg(initLocale, "cmdLogoutDesc"),
		input: { hint: "[uid prefix]" },
		handler: async ({ rawInput }) => {
			const locale = getLocale();
			const credentials = await listCredentials();
			if (credentials.length === 0) return {
				kind: "success",
				text: msg(locale, "noAccounts")
			};
			const selector = rawInput.trim();
			const target = selector === "" ? credentials.length === 1 ? credentials[0] : void 0 : credentials.find((credential) => credential.uid.startsWith(selector));
			if (target === void 0) return {
				kind: "error",
				text: [
					selector === "" ? msg(locale, "logoutNeedSelector") : msg(locale, "noMatchingAccount", { selector }),
					"",
					renderAccounts(credentials, await disabledUids(), Date.now(), deps.getPoolState?.(), locale),
					"",
					msg(locale, "logoutUsage")
				].join("\n")
			};
			const label = displayNameOf(target);
			await deps.remove(target.uid);
			const remaining = await listCredentials();
			return {
				kind: "success",
				text: [
					msg(locale, "logoutDone", { label }),
					"",
					remaining.length === 0 ? msg(locale, "logoutNoRemaining") : renderAccounts(remaining, await disabledUids(), Date.now(), deps.getPoolState?.(), locale)
				].join("\n")
			};
		}
	});
	/** `/wb-account [enable|disable] [uid prefix]` — list and toggle accounts. */
	registerSafe({
		name: "wb-account",
		description: msg(initLocale, "cmdAccountDesc"),
		input: { hint: "[enable | disable] [uid prefix]" },
		handler: async ({ rawInput }) => {
			const locale = getLocale();
			const [verb, selectorRaw] = rawInput.trim().split(/\s+/);
			const selector = selectorRaw?.trim() ?? "";
			if (verb === void 0 || verb === "") return {
				kind: "success",
				text: renderAccounts(await listCredentials(), await disabledUids(), Date.now(), deps.getPoolState?.(), locale)
			};
			if (verb !== "enable" && verb !== "disable") return {
				kind: "error",
				text: msg(locale, "accountInvalidVerb", { verb })
			};
			const credentials = await listCredentials();
			if (credentials.length === 0) return {
				kind: "success",
				text: msg(locale, "noAccounts")
			};
			const target = selector === "" ? credentials.length === 1 ? credentials[0] : void 0 : credentials.find((credential) => credential.uid.startsWith(selector));
			if (target === void 0) return {
				kind: "error",
				text: [
					selector === "" ? msg(locale, "accountNeedSelector") : msg(locale, "noMatchingAccount", { selector }),
					"",
					renderAccounts(credentials, await disabledUids(), Date.now(), deps.getPoolState?.(), locale),
					"",
					msg(locale, "accountUsage")
				].join("\n")
			};
			const disabled = await setAccountDisabled(target.uid, verb === "disable");
			const label = displayNameOf(target);
			return {
				kind: "success",
				text: [
					msg(locale, verb === "disable" ? "accountDisabled" : "accountEnabled", { label }),
					"",
					renderAccounts(credentials, disabled, Date.now(), deps.getPoolState?.(), locale)
				].join("\n")
			};
		}
	});
	/** `/wb-mode [strategy]` — view or change pool scheduling strategy. */
	registerSafe({
		name: "wb-mode",
		description: msg(initLocale, "cmdModeDesc"),
		input: { hint: "[expire-first | sequential | most-credits | round-robin]" },
		handler: async ({ rawInput }) => {
			const locale = getLocale();
			const arg = rawInput.trim().toLowerCase();
			const list = ALL_ROUTING_STRATEGIES.join(" | ");
			if (arg === "") return {
				kind: "success",
				text: [
					msg(locale, "modeCurrent", { strategy: (deps.getPoolState?.())?.strategy ?? "expire-first" }),
					msg(locale, "modeOptions", { list }),
					msg(locale, "modeUsage")
				].join("\n")
			};
			if (!isRoutingStrategy(arg)) return {
				kind: "error",
				text: msg(locale, "modeUnknown", {
					raw: arg,
					list
				})
			};
			if (deps.setStrategy === void 0) return {
				kind: "error",
				text: msg(locale, "modeUnsupported")
			};
			await deps.setStrategy(arg);
			return {
				kind: "success",
				text: msg(locale, "modeUpdated", { strategy: arg })
			};
		}
	});
	/** `/wb-use [uid prefix | auto]` — pin an active account or return to Auto Pool. */
	registerSafe({
		name: "wb-use",
		description: msg(initLocale, "cmdUseDesc"),
		input: { hint: "[uid prefix | auto]" },
		handler: async ({ rawInput }) => {
			const locale = getLocale();
			const selector = rawInput.trim();
			if (selector === "") {
				const pinned = deps.getPoolState?.()?.pinnedUid;
				return {
					kind: "success",
					text: pinned === void 0 ? msg(locale, "useAutoStatus") : msg(locale, "usePinnedStatus", { uid: pinned.slice(0, 8) })
				};
			}
			if (deps.setPinnedAccount === void 0) return {
				kind: "error",
				text: msg(locale, "useUnsupported")
			};
			if (selector.toLowerCase() === "auto" || selector.toLowerCase() === "clear") {
				await deps.setPinnedAccount(null);
				return {
					kind: "success",
					text: msg(locale, "useAutoDone")
				};
			}
			const credentials = await listCredentials();
			const target = credentials.find((c) => c.uid.startsWith(selector) || displayNameOf(c).toLowerCase().includes(selector.toLowerCase()));
			if (target === void 0) return {
				kind: "error",
				text: `${msg(locale, "noMatchingAccount", { selector })}\n\n${renderAccounts(credentials, await disabledUids(), Date.now(), deps.getPoolState?.(), locale)}`
			};
			await deps.setPinnedAccount(target.uid);
			return {
				kind: "success",
				text: msg(locale, "usePinnedDone", {
					label: displayNameOf(target),
					uid: target.uid.slice(0, 8)
				})
			};
		}
	});
	/** `/wb-unpark [uid prefix | all]` — clear scoped cooldowns immediately. */
	registerSafe({
		name: "wb-unpark",
		description: msg(initLocale, "cmdUnparkDesc"),
		input: { hint: "[uid prefix | all]" },
		handler: async ({ rawInput }) => {
			const locale = getLocale();
			if (deps.clearCooldown === void 0) return {
				kind: "error",
				text: msg(locale, "unparkUnsupported")
			};
			const selector = rawInput.trim();
			if (selector === "" || selector.toLowerCase() === "all") {
				await deps.clearCooldown(void 0);
				return {
					kind: "success",
					text: msg(locale, "unparkAllDone")
				};
			}
			const target = (await listCredentials()).find((c) => c.uid.startsWith(selector));
			if (target === void 0) return {
				kind: "error",
				text: msg(locale, "noMatchingAccount", { selector })
			};
			await deps.clearCooldown(target.uid);
			return {
				kind: "success",
				text: msg(locale, "unparkOneDone", {
					label: displayNameOf(target),
					uid: target.uid.slice(0, 8)
				})
			};
		}
	});
	/** `/wb-credits` — live refresh all credit balances and pack expiries. */
	registerSafe({
		name: "wb-credits",
		description: msg(initLocale, "cmdCreditsDesc"),
		handler: async () => {
			const locale = getLocale();
			if (deps.refreshAllCredits === void 0) return {
				kind: "error",
				text: msg(locale, "creditsUnsupported")
			};
			const pool = await deps.refreshAllCredits();
			return {
				kind: "success",
				text: renderAccounts(await listCredentials(), await disabledUids(), Date.now(), pool, locale)
			};
		}
	});
	return disposers;
}
//#endregion
//#region src/probe-store.ts
/**
* Local record of reasoning-effort probes.
*
* What this stores is an *observation*, never a claim about the upstream: a
* model's row is only consulted when the catalog carries no explicit
* `supportedEfforts` set, and it always loses to a declared set. The plan this
* implements (`docs/reasoning-effort-probe-plan.md` §5) requires that a result
* is invalidated whenever the model's catalog row changes, so every record
* carries a fingerprint of the fields the probe depended on.
*
* The file lives beside the plugin's own credential copy under `$DSH_HOME`,
* never in the desktop app's files, and carries no token, prompt, or response
* body — only model ids, effort spellings, and timestamps.
*
* @module dsh-workbuddy-oauth/probe-store
*/
/** Basename of the probe record inside the Harness home. */
const WORKBUDDY_PROBE_FILENAME = ".workbuddy-probe.json";
/**
* On-disk format this reader accepts; other versions are discarded.
*
* Version 2 nested the records under the account that produced them
* (`records[account][modelId]`), so two accounts no longer overwrite each
* other's observations for the same model. Version 1 files (flat, one record
* per model) are deliberately not migrated: they read as empty and the
* affected models are re-probed on demand, which keeps the reader free of
* half-understood compatibility paths.
*/
const PROBE_FORMAT_VERSION = 2;
/**
* How long an observation stays usable. Conservative on purpose: the plan's
* whole argument is that upstream metadata moves fast, so a result that has
* outlived its fingerprint's usefulness should not quietly keep granting a
* picker entry.
*/
const DEFAULT_TTL_MS = 12096e5;
/**
* Plugin-owned probe record path inside the Harness home.
*
* One file per variant. Same-named models exist on both endpoints (the
* international catalog repeats `glm-5.3`, `glm-5.2`, `hy3`, `kimi-k2.6`), and
* {@link fingerprintModel} covers only `id`/`reasoning`/`supportsImages` —
* never the provider — so a single shared file would let one variant's
* observation answer for the other. The paths differ; the format does not.
*/
function workbuddyProbePath(filename = WORKBUDDY_PROBE_FILENAME) {
	return join(resolveDshHome(), filename);
}
/**
* Fingerprint the catalog fields a probe depends on.
*
* Deliberately excludes display-only fields (`name`, `billing`, `contextWindow`)
* so a rename or a promo badge does not throw away a valid observation, and
* deliberately includes the whole reasoning object so any change to the
* declared shape re-probes.
*/
function fingerprintModel(info) {
	const basis = JSON.stringify({
		id: info.id,
		reasoning: info.reasoning ?? null,
		supportsImages: info.supportsImages ?? null
	});
	return createHash("sha256").update(basis).digest("hex").slice(0, 16);
}
/** Read-and-validate the documents on disk; anything malformed reads as empty. */
function readDocument(path) {
	if (!existsSync(path)) return void 0;
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const wrapped = parsed;
	if (wrapped["version"] !== PROBE_FORMAT_VERSION) return void 0;
	const records = wrapped["records"];
	if (typeof records !== "object" || records === null || Array.isArray(records)) return void 0;
	return parsed;
}
/** One record's shape check; a bad row is dropped rather than trusted. */
function isRecord(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const wrapped = value;
	const validation = wrapped["validation"];
	if (validation !== "validating" && validation !== "non-validating" && validation !== "unknown") return false;
	if (typeof wrapped["fingerprint"] !== "string") return false;
	if (typeof wrapped["probedAtMs"] !== "number" || !Number.isFinite(wrapped["probedAtMs"])) return false;
	if (typeof wrapped["pluginVersion"] !== "string") return false;
	if (typeof wrapped["account"] !== "string" || wrapped["account"] === "") return false;
	const efforts = wrapped["efforts"];
	if (!Array.isArray(efforts) || efforts.some((effort) => typeof effort !== "string")) return false;
	return true;
}
/**
* The plugin's probe records: read once, written atomically, keyed by the
* account that produced each observation, and never trusted across a
* fingerprint change or past the TTL.
*/
var WorkBuddyProbeStore = class {
	path;
	ttlMs;
	pluginVersion;
	now;
	records;
	constructor(options) {
		const opts = typeof options === "string" ? {
			path: options,
			pluginVersion: "0.0.0"
		} : options;
		this.path = opts.path ?? workbuddyProbePath();
		this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
		this.pluginVersion = opts.pluginVersion;
		this.now = opts.now ?? (() => Date.now());
	}
	/** Resolved state-file path, for the CLI and tests. */
	filePath() {
		return this.path;
	}
	load() {
		if (this.records === void 0) {
			const document = readDocument(this.path);
			const records = {};
			for (const [account, bucket] of Object.entries(document?.records ?? {})) {
				if (typeof bucket !== "object" || bucket === null || Array.isArray(bucket)) continue;
				const parsed = {};
				for (const [modelId, record] of Object.entries(bucket)) if (isRecord(record)) parsed[modelId] = record;
				records[account] = parsed;
			}
			this.records = records;
		}
		return this.records;
	}
	/**
	* The usable record for one account and model, or `undefined` when there is
	* none, it is expired, it was taken against a different catalog row, or it
	* belongs to a different account.
	*
	* @param account - the account in effect, as `uid:enterpriseId`. Records are
	*   only returned for the account that produced them.
	*/
	get(modelId, fingerprint, account) {
		const record = this.load()[account]?.[modelId];
		if (record === void 0) return void 0;
		if (record.fingerprint !== fingerprint) return void 0;
		if (record.account !== account) return void 0;
		if (this.now() - record.probedAtMs > this.ttlMs) return void 0;
		return record;
	}
	/**
	* Store one observation under the account stamped on it. Only a decisive
	* answer (`validating` / `non-validating`) replaces an existing decisive
	* record *of the same account*: a transient `unknown` must not erase
	* knowledge the user already paid for.
	*/
	set(modelId, record) {
		const records = this.load();
		const bucket = records[record.account] ?? (records[record.account] = {});
		const existing = bucket[modelId];
		if (record.validation === "unknown" && existing !== void 0 && existing.fingerprint === record.fingerprint && existing.validation !== "unknown") return;
		bucket[modelId] = record;
		this.persist();
	}
	/** Drop every record of every account; used by the card's explicit "clear" action. */
	clear() {
		this.records = {};
		this.persist();
	}
	/**
	* Drop one account's records.
	*
	* Called when an account is removed. A record is keyed by `uid:enterpriseId`
	* and carries that identity inside itself, so leaving it behind would keep a
	* removed account's identifier on disk — and if the same account signed in
	* again, a stale observation could answer for it.
	*
	* @param account - the account key, as `uid:enterpriseId`.
	* @returns whether any record was removed.
	*/
	forget(account) {
		const records = this.load();
		if (records[account] === void 0) return false;
		delete records[account];
		this.persist();
		return true;
	}
	/** Every record currently held, grouped by account, for status display. */
	all() {
		const records = this.load();
		return Object.fromEntries(Object.entries(records).map(([account, bucket]) => [account, { ...bucket }]));
	}
	/** Build a record stamped with this store's clock, version, and account. */
	record(fingerprint, validation, efforts, account) {
		return {
			fingerprint,
			validation,
			efforts: validation === "validating" ? [...efforts] : [],
			probedAtMs: this.now(),
			pluginVersion: this.pluginVersion,
			account
		};
	}
	/**
	* Write through a temporary file and rename, so a crash mid-write cannot
	* leave a half-parsed document that reads as "no records" and silently drops
	* every observation.
	*/
	persist() {
		const directory = dirname(this.path);
		let temporary;
		try {
			if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
			const document = {
				version: PROBE_FORMAT_VERSION,
				records: this.load()
			};
			temporary = resolve(`${this.path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
			writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 384 });
			renameSync(temporary, this.path);
		} catch {
			if (temporary !== void 0) try {
				unlinkSync(temporary);
			} catch {}
		}
	}
};
//#endregion
//#region src/probe-service.ts
/**
* Serial probe runner. One instance is shared by the manual API and any
* future automatic trigger, so the two can never overlap.
*/
var WorkBuddyProbeService = class {
	options;
	queue = Promise.resolve();
	pending = /* @__PURE__ */ new Map();
	running = false;
	constructor(options) {
		this.options = options;
	}
	/** Whether a sweep is in flight right now. */
	isRunning() {
		return this.running;
	}
	/**
	* The record the adapter may use for this model, or `undefined`.
	*
	* Applies the plan's precedence: a declared set always wins, so a model that
	* declares `supportedEfforts` is never answered from an observation.
	*/
	recordFor(modelId) {
		const info = this.options.catalog.current().find((model) => model.id === modelId);
		if (info === void 0) return void 0;
		if (info.reasoning?.supportedEfforts !== void 0 && info.reasoning.supportedEfforts.length > 0) return;
		const account = this.options.account();
		if (account === void 0) return void 0;
		return this.options.store.get(modelId, fingerprintModel(info), account);
	}
	/**
	* Whether a model can be probed by hand: it reasons and the upstream
	* declares no effort set for it.
	*
	* Deliberately *not* filtered by whether a result already exists. Dropping a
	* model once it has been detected made the list shrink with use, so
	* re-detecting one model — after an upstream change, say — meant clearing
	* every other result first.
	*/
	isCandidate(modelId) {
		const info = this.options.catalog.current().find((model) => model.id === modelId);
		if (info === void 0) return false;
		if (info.reasoning?.supports !== true) return false;
		return (info.reasoning.supportedEfforts?.length ?? 0) === 0;
	}
	/**
	* Probe one model, serially.
	*
	* The authenticated manual route supplies one-request consent after UI
	* confirmation. Other callers must pass the configured consent gate.
	* Manual consent never changes the automatic-probing configuration.
	* Explicit requests bypass historical results, but share an ongoing run.
	*/
	async probe(modelId, manualConsent = false) {
		if (!manualConsent && !this.options.consent()) return {
			state: "unavailable",
			reason: "probing is not authorized"
		};
		if (this.options.catalog.current().find((model) => model.id === modelId) === void 0) return {
			state: "unavailable",
			reason: `unknown model: ${modelId}`
		};
		const account = this.options.account();
		if (account === void 0) return {
			state: "unavailable",
			reason: "no WorkBuddy credential"
		};
		const pendingKey = JSON.stringify([account, modelId]);
		const pending = this.pending.get(pendingKey);
		if (pending !== void 0) return pending;
		const run = this.queue.then(async () => {
			const current = this.options.catalog.current().find((model) => model.id === modelId);
			if (current === void 0) return {
				state: "unavailable",
				reason: `unknown model: ${modelId}`
			};
			if (!manualConsent && !this.options.consent()) return {
				state: "unavailable",
				reason: "probing is not authorized"
			};
			if (current.reasoning?.supports !== true || (current.reasoning.supportedEfforts?.length ?? 0) > 0) return {
				state: "unavailable",
				reason: "model does not need detection"
			};
			const cached = this.recordFor(modelId);
			if (!manualConsent && cached !== void 0 && cached.validation !== "unknown") return {
				state: "ok",
				validation: cached.validation,
				efforts: cached.efforts,
				requests: 0
			};
			if (this.options.account() !== account) return {
				state: "unavailable",
				reason: "account changed before detection"
			};
			const credential = await this.options.credentials.current();
			if (credential === void 0) return {
				state: "unavailable",
				reason: "no WorkBuddy credential"
			};
			const send = this.options.send === void 0 ? (effort, signal) => this.options.client.probeEffort(credential, modelId, effort, signal) : this.options.send(modelId);
			this.running = true;
			try {
				const outcome = await probeModel({
					send,
					region: this.options.region,
					...this.options.sentinel === void 0 ? {} : { sentinel: this.options.sentinel }
				});
				if (this.options.account() !== account) return {
					state: "unavailable",
					reason: "account changed during detection"
				};
				const record = this.options.store.record(fingerprintModel(current), outcome.validation, outcome.efforts, account);
				this.options.store.set(modelId, record);
				if (outcome.validation === "unknown") return {
					state: "unavailable",
					reason: outcome.reason
				};
				return {
					state: "ok",
					validation: outcome.validation,
					efforts: record.efforts,
					requests: outcome.requests
				};
			} finally {
				this.running = false;
			}
		});
		this.queue = run.catch(() => void 0);
		this.pending.set(pendingKey, run);
		try {
			return await run;
		} finally {
			this.pending.delete(pendingKey);
		}
	}
};
//#endregion
//#region src/status-paths.ts
/** Read-only status endpoint consumed by this plugin's browser half. */
const WORKBUDDY_STATUS_PATH = STATUS_PATH;
const WORKBUDDY_CONTROL_PATH = CONTROL_PATH_CN;
/** Control endpoint for the international region. */
const WORKBUDDY_AI_CONTROL_PATH = CONTROL_PATH_GLOBAL;
/** The control path for one region. */
function controlPathFor(region) {
	return region === "global" ? WORKBUDDY_AI_CONTROL_PATH : WORKBUDDY_CONTROL_PATH;
}
/** Header carrying the in-process control key on a control request. */
const WORKBUDDY_CONTROL_KEY_HEADER = CONTROL_KEY_HEADER;
//#endregion
//#region src/control-route.ts
/**
* The plugin's state-changing control route.
*
* Two guards, because they stop different things:
*
* 1. **Loopback Host + Origin**, shared with the status route. This drops
*    DNS-rebinding pages, whose requests arrive addressed to the attacker's
*    domain.
* 2. **An in-process random key**, minted per process and handed only to the
*    same-origin card through the status document. Loopback alone is *not*
*    authentication — any local process can write `Host: 127.0.0.1` — so a
*    route that spends the user's credit must prove the caller was told the
*    key.
*
* A probe request is never accepted with a prompt, a model id outside the live
* catalog, or a sentinel from the browser: it is assembled entirely host-side.
*
* Ported from `dsh-workbuddy-connect` (MIT), reduced to the actions this plugin
* actually offers — the visibility and context-window actions belong to phases
* this plugin has not reached, and carrying their branches would mean shipping
* routes that answer 404 by construction.
*
* @module dsh-workbuddy-oauth/control-route
*/
/** Largest control body accepted; these payloads are a few dozen bytes. */
const MAX_BODY_BYTES = 4096;
/** Mint the per-process control key. */
function createControlKey() {
	return randomBytes(24).toString("hex");
}
/** Constant-time key comparison; a length mismatch is a failure, not a crash. */
function keyMatches(expected, presented) {
	if (presented === void 0 || presented.length !== expected.length) return false;
	const a = Buffer.from(expected);
	const b = Buffer.from(presented);
	return a.length === b.length && timingSafeEqual(a, b);
}
function json$1(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
/** Read the request body with a hard ceiling. */
async function readBody(req) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buffer.length;
		if (total > MAX_BODY_BYTES) return void 0;
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}
/** Parse and shape-check an action; unknown fields are ignored, not trusted. */
function parseAction(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const wrapped = parsed;
	const action = wrapped["action"];
	if (action === "clear") return { action: "clear" };
	if (action === "refresh") return { action: "refresh" };
	if (action === "probe") {
		const model = wrapped["model"];
		if (typeof model !== "string" || model.trim() === "") return void 0;
		return {
			action: "probe",
			model: model.trim()
		};
	}
	if (action === "login-begin") {
		const region = wrapped["region"];
		if (region !== "cn" && region !== "global") return void 0;
		return {
			action: "login-begin",
			region
		};
	}
	if (action === "login-complete") {
		const state = wrapped["state"];
		if (typeof state !== "string" || state.trim() === "") return void 0;
		return {
			action: "login-complete",
			state: state.trim()
		};
	}
	if (action === "logout") {
		const uid = wrapped["uid"];
		if (typeof uid !== "string" || uid.trim() === "") return void 0;
		return {
			action: "logout",
			uid: uid.trim()
		};
	}
	if (action === "set-account-enabled") {
		const uid = wrapped["uid"];
		if (typeof uid !== "string" || uid.trim() === "") return void 0;
		const enabled = wrapped["enabled"];
		if (typeof enabled !== "boolean") return void 0;
		return {
			action: "set-account-enabled",
			uid: uid.trim(),
			enabled
		};
	}
	if (action === "set-model-visible") {
		const region = wrapped["region"];
		if (region !== "cn" && region !== "global") return void 0;
		const modelId = wrapped["modelId"];
		if (typeof modelId !== "string" || modelId.trim() === "") return void 0;
		const visible = wrapped["visible"];
		if (typeof visible !== "boolean") return void 0;
		return {
			action: "set-model-visible",
			region,
			modelId: modelId.trim(),
			visible
		};
	}
	if (action === "set-maximum-context-window") {
		const enabled = wrapped["enabled"];
		if (typeof enabled !== "boolean") return void 0;
		return {
			action: "set-maximum-context-window",
			enabled
		};
	}
	if (action === "refresh-credits") {
		const uid = wrapped["uid"];
		if (typeof uid !== "string" || uid.trim() === "") return void 0;
		return {
			action: "refresh-credits",
			uid: uid.trim()
		};
	}
	if (action === "refresh-all-credits") return { action: "refresh-all-credits" };
	if (action === "set-strategy") {
		const strategy = wrapped["strategy"];
		if (!isRoutingStrategy(strategy)) return void 0;
		return {
			action: "set-strategy",
			strategy
		};
	}
	if (action === "set-pinned-account") {
		const uid = wrapped["uid"];
		if (uid === null) return {
			action: "set-pinned-account",
			uid: null
		};
		if (typeof uid !== "string" || uid.trim() === "") return void 0;
		return {
			action: "set-pinned-account",
			uid: uid.trim()
		};
	}
	if (action === "clear-cooldown") {
		const uid = wrapped["uid"];
		if (uid === void 0 || uid === null || uid === "") return { action: "clear-cooldown" };
		if (typeof uid !== "string") return void 0;
		return {
			action: "clear-cooldown",
			uid: uid.trim()
		};
	}
	if (action === "set-show-composer-button") {
		const enabled = wrapped["enabled"];
		if (typeof enabled !== "boolean") return void 0;
		return {
			action: "set-show-composer-button",
			enabled
		};
	}
}
/**
* The control route's handler, extracted so tests can mount it on a bare server
* with a known key.
*/
function workBuddyControlHandler(deps, key) {
	return async (req, res) => {
		if (req.method !== "POST") {
			json$1(res, 405, { error: "method not allowed" });
			return;
		}
		if (!hostIsLoopback(req.headers.host) || !originIsLoopback(req.headers.origin)) {
			json$1(res, 403, { error: "request-not-trusted" });
			return;
		}
		if (!keyMatches(key, req.headers[WORKBUDDY_CONTROL_KEY_HEADER])) {
			json$1(res, 403, { error: "invalid-control-key" });
			return;
		}
		const body = await readBody(req);
		if (body === void 0) {
			json$1(res, 413, { error: "body too large" });
			return;
		}
		const action = parseAction(body);
		if (action === void 0) {
			json$1(res, 400, { error: "invalid action" });
			return;
		}
		try {
			if (action.action === "clear") {
				deps.clear();
				json$1(res, 200, { state: "cleared" });
				return;
			}
			if (action.action === "refresh") {
				if (deps.refresh === void 0) {
					json$1(res, 404, { error: "refresh-not-supported" });
					return;
				}
				json$1(res, 200, await deps.refresh());
				return;
			}
			if (action.action === "login-begin") {
				if (deps.loginBegin === void 0) {
					json$1(res, 404, { error: "login-not-supported" });
					return;
				}
				json$1(res, 200, await deps.loginBegin(action.region));
				return;
			}
			if (action.action === "login-complete") {
				if (deps.loginComplete === void 0) {
					json$1(res, 404, { error: "login-not-supported" });
					return;
				}
				json$1(res, 200, await deps.loginComplete(action.state));
				return;
			}
			if (action.action === "logout") {
				if (deps.logout === void 0) {
					json$1(res, 404, { error: "logout-not-supported" });
					return;
				}
				json$1(res, 200, await deps.logout(action.uid));
				return;
			}
			if (action.action === "set-account-enabled") {
				if (deps.setAccountEnabled === void 0) {
					json$1(res, 404, { error: "account-toggle-not-supported" });
					return;
				}
				json$1(res, 200, await deps.setAccountEnabled(action.uid, action.enabled));
				return;
			}
			if (action.action === "set-model-visible") {
				if (deps.setModelVisible === void 0) {
					json$1(res, 404, { error: "model-visibility-not-supported" });
					return;
				}
				json$1(res, 200, await deps.setModelVisible(action.region, action.modelId, action.visible));
				return;
			}
			if (action.action === "set-maximum-context-window") {
				if (deps.setMaximumContextWindow === void 0) {
					json$1(res, 404, { error: "context-window-not-supported" });
					return;
				}
				json$1(res, 200, await deps.setMaximumContextWindow(action.enabled));
				return;
			}
			if (action.action === "refresh-credits") {
				if (deps.refreshCredits === void 0) {
					json$1(res, 404, { error: "credits-not-supported" });
					return;
				}
				json$1(res, 200, await deps.refreshCredits(action.uid));
				return;
			}
			if (action.action === "refresh-all-credits") {
				if (deps.refreshAllCredits === void 0) {
					json$1(res, 404, { error: "refresh-all-credits-not-supported" });
					return;
				}
				json$1(res, 200, await deps.refreshAllCredits());
				return;
			}
			if (action.action === "set-strategy") {
				if (deps.setStrategy === void 0) {
					json$1(res, 404, { error: "strategy-not-supported" });
					return;
				}
				json$1(res, 200, await deps.setStrategy(action.strategy));
				return;
			}
			if (action.action === "set-pinned-account") {
				if (deps.setPinnedAccount === void 0) {
					json$1(res, 404, { error: "pin-not-supported" });
					return;
				}
				json$1(res, 200, await deps.setPinnedAccount(action.uid));
				return;
			}
			if (action.action === "clear-cooldown") {
				if (deps.clearCooldown === void 0) {
					json$1(res, 404, { error: "clear-cooldown-not-supported" });
					return;
				}
				json$1(res, 200, await deps.clearCooldown(action.uid));
				return;
			}
			if (action.action === "set-show-composer-button") {
				if (deps.setShowComposerButton === void 0) {
					json$1(res, 404, { error: "composer-button-toggle-not-supported" });
					return;
				}
				json$1(res, 200, await deps.setShowComposerButton(action.enabled));
				return;
			}
			json$1(res, 200, await deps.probe(action.model));
		} catch (error) {
			json$1(res, 500, { error: error instanceof Error ? error.message : String(error) });
		}
	};
}
/** Mount the POST control route on an optional webServer context. */
function registerWorkBuddyControlRoute(ctx, deps, key) {
	const path = deps.path ?? WORKBUDDY_CONTROL_PATH;
	ctx.effect(() => {
		const dispose = ctx.webServer.register({
			kind: "exact",
			path,
			handler: workBuddyControlHandler(deps, key)
		});
		return () => {
			dispose();
		};
	}, `${LOG_PREFIX}: control route`);
}
//#endregion
//#region src/web-status.ts
/** Accounts, grouped by region, as the card displays them. */
function accountViews(credentials, disabled, pool) {
	const byUid = new Map(pool?.accounts.map((acc) => [acc.uid, acc]) ?? []);
	return credentials.map((credential) => {
		const live = byUid.get(credential.uid);
		return {
			uid: credential.uid,
			label: displayNameOf(credential),
			region: credential.region,
			expiresAtMs: credential.expiresAtMs,
			enabled: !disabled.has(credential.uid),
			...live === void 0 ? {} : {
				health: live.health,
				...live.credits === void 0 ? {} : { credits: live.credits },
				cooldowns: live.cooldowns,
				...live.lastUsedAtMs === void 0 ? {} : { lastUsedAtMs: live.lastUsedAtMs },
				...live.lastModelId === void 0 ? {} : { lastModelId: live.lastModelId },
				requestsOk: live.requestsOk,
				requestsFailed: live.requestsFailed,
				isPinned: live.isPinned,
				isLastServed: live.isLastServed
			}
		};
	});
}
/** One model's display fields. */
function modelViews(models) {
	return models.map((model) => ({
		id: model.id,
		name: model.name,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		multiWindow: (model.supportedContextWindows?.length ?? 0) > 1
	}));
}
/** One region's slice of the document. */
function regionView(view, signedIn) {
	const models = view.models();
	const byId = new Map(models.map((model) => [model.id, model]));
	return {
		region: view.region,
		label: regionEndpoints(view.region).label,
		controlPath: controlPathFor(view.region),
		providerId: view.providerId,
		signedIn,
		models: modelViews(models),
		hiddenModels: [...view.hiddenModels()],
		useMaximumContextWindow: view.useMaximumContextWindow(),
		probeRunning: view.probeRunning(),
		probeCandidates: [...view.probeCandidates()],
		probeResults: view.probeResults().flatMap(({ id, record }) => {
			const info = byId.get(id);
			return info === void 0 ? [] : [{
				id,
				name: info.name,
				validation: record.validation,
				efforts: record.efforts,
				probedAt: record.probedAtMs
			}];
		}).sort((a, b) => b.probedAt - a.probedAt)
	};
}
/** Assemble the document. */
async function workBuddyWebStatus(options) {
	const credentials = await (options.credentials ?? listCredentials)();
	const disabled = await (options.disabled ?? disabledUids)();
	const signedInRegions = new Set(credentials.map((credential) => credential.region));
	const pool = options.pool?.();
	return {
		status: "ok",
		version: PLUGIN_VERSION,
		accounts: accountViews(credentials, disabled, pool),
		regions: options.regions.map((view) => regionView(view, signedInRegions.has(view.region))),
		controlKey: options.controlKey,
		...pool === void 0 ? {} : { pool }
	};
}
/** Write a JSON response. */
function json(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
/** The status route's request handler, extracted so tests can mount it on a bare server. */
function workBuddyStatusHandler(deps) {
	return async (req, res) => {
		if (req.method !== "GET") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!hostIsLoopback(req.headers.host)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		try {
			json(res, 200, await workBuddyWebStatus(deps));
		} catch (error) {
			json(res, 500, { error: error instanceof Error ? error.message : String(error) });
		}
	};
}
/** Mount the GET status route on an optional webServer context. */
function registerWorkBuddyStatusRoute(ctx, deps) {
	ctx.effect(() => {
		const dispose = ctx.webServer.register({
			kind: "exact",
			path: WORKBUDDY_STATUS_PATH,
			handler: workBuddyStatusHandler(deps)
		});
		return () => {
			dispose();
		};
	}, `${LOG_PREFIX}: status route`);
}
//#endregion
//#region src/pi-ai-guard.ts
/**
* Confirm the pi-ai copy this plugin actually loaded is the generation the DSH
* 0.2.2 host was built against.
*
* pi-ai is a peer dependency here, so the profile resolves the copy the host
* itself uses. #92's failure mode is what that arrangement has to survive: a
* pnpm profile with `nodeLinker: hoisted` and `autoInstallPeers: false` puts
* every package at the profile root, so a co-installed plugin's older pi-ai can
* win bare-specifier resolution. The host then adds a system message (pi-ai
* 0.87's `collapseSystemMessages`) and the older copy answers
* `estimateMessageTokens` by reading `.length` off a block it does not model —
* every request dies at `PI_AI_ERROR` before any upstream HTTP. Declaring pi-ai
* as a regular dependency would avoid that, but it also drags
* `@google/genai` and `protobufjs` into every profile, which makes pnpm raise
* its undecided-build-script prompt on install. The peer declaration is the
* deliberate trade; this module exists so the failure it risks reports *what*
* was loaded instead of that opaque crash.
*
* It is deliberately a warning, not a throw. The plugin is mid-load at this
* point, and a hard failure here would take down a host that may still be able
* to serve other providers. The message is the product; the operator decides.
*
* @module dsh-workbuddy-oauth/pi-ai-guard
*/
/** The pi-ai generation this plugin is built and tested against. */
const REQUIRED_PI_AI_VERSION = "1.10.0";
/**
* Read the version of the pi-ai copy Node resolves for *this* module.
*
* The package's exports map does not open `./package.json`, so the manifest
* cannot be imported. Instead the module's own specifier is resolved and the
* resulting file is walked up to the directory whose `package.json` names
* `@earendil-works/pi-ai`. That reads the copy actually loaded rather than a
* guess from the install tree.
*
* @returns The resolved version, or undefined when it cannot be determined.
*/
function resolvedPiAiVersion() {
	let entry;
	try {
		entry = import.meta.resolve("@earendil-works/pi-ai");
	} catch {
		return;
	}
	let dir = dirname(fileURLToPath(entry));
	for (let step = 0; step < 5; step += 1) {
		try {
			const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			if (manifest.name === "@earendil-works/pi-ai" && typeof manifest.version === "string") return manifest.version;
		} catch {}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
}
/**
* One line describing a pi-ai copy that is not the required generation, or
* undefined when the resolved version matches or cannot be read.
*
* The cause is left open on purpose. A hoisted profile root is the case #92
* measured, but an updater or installer can just as easily leave the wrong copy
* in place, and this diagnostic cannot tell them apart from a version string.
* Naming both versions and the remedy is what the reader can act on; naming only
* versions and the fix also keeps any filesystem path out of logs and reports.
*
* Carries no plugin prefix: callers log it under their own.
*
* @param resolved - Version to report on. Read from the live module graph when
* omitted; pass it explicitly to describe a hypothetical copy.
*/
function piAiVersionWarning(resolved) {
	const version = arguments.length === 0 ? resolvedPiAiVersion() : resolved;
	if (version === void 0) return void 0;
	if (version.split(".")[0] === "1") return void 0;
	return `loaded @earendil-works/pi-ai ${version}, but this plugin is built for ${REQUIRED_PI_AI_VERSION} (pi-ai 1.x). pi-ai is a peer dependency, so the profile decides which copy this plugin gets — check the profile's own pi-ai entry (a pnpm profile with nodeLinker "hoisted" and autoInstallPeers false can expose another package's copy from a different generation). Pinning a 1.x release there resolves it`;
}
//#endregion
//#region src/pool-state.ts
/**
* Persistent pool configuration (`pool-config.json`) and live read-model
* snapshot (`pool-state.json`) shared across the web UI, CLI commands, and the
* native DSH-Go mobile console.
*
* Security invariant: NO access tokens, refresh tokens, or raw prompts are
* ever written here — only masked labels, uids, credit numbers, cooldowns, and
* routing metadata (mode `0o600`).
*
* @module dsh-workbuddy-pro/pool-state
*/
const CONFIG_VERSION = 1;
const STATE_VERSION = 1;
const POOL_CONFIG_FILENAME = "pool-config.json";
const POOL_STATE_FILENAME = "pool-state.json";
const ALL_WB_PANEL_ACCENTS = [
	"indigo",
	"app",
	"violet",
	"blue",
	"teal",
	"amber",
	"pink"
];
function isWbPanelLayout(value) {
	return value === "tabs" || value === "compact";
}
function isWbPanelAccent(value) {
	return typeof value === "string" && ALL_WB_PANEL_ACCENTS.includes(value);
}
/** Default pool configuration. */
const DEFAULT_POOL_CONFIG = {
	version: CONFIG_VERSION,
	strategy: "expire-first",
	stableConversationId: true,
	showComposerButton: true
};
/** Compute the human-readable health state of one account. */
function computeAccountHealth(input) {
	if (!input.enabled) return "disabled";
	const now = input.now ?? Date.now();
	const active = input.cooldowns.filter((c) => c.untilMs > now);
	if (active.some((c) => c.kind === "account_restricted")) return "restricted";
	if (active.some((c) => c.kind === "session_dead")) return "session_dead";
	if (active.some((c) => c.scope === "account")) return "cooling";
	if (isKnownEmpty(input.credits)) return "empty";
	if (active.length > 0) return "cooling";
	if (input.credits !== void 0 && input.credits.unlimited !== true && input.credits.total > 0 && input.credits.total <= 10) return "low";
	return "ready";
}
/** Aggregate summary statistics across all account snapshots. */
function summarizePool(accounts, now = Date.now()) {
	let enabledAccounts = 0;
	let readyAccounts = 0;
	let fundedAccounts = 0;
	let usableCredits = 0;
	let lockedCredits = 0;
	let unlimitedAccounts = 0;
	let soonestExpiryMs;
	let soonestRecoveryMs;
	for (const acc of accounts) {
		if (acc.enabled) enabledAccounts += 1;
		const isUsable = acc.enabled && acc.health !== "restricted" && acc.health !== "session_dead";
		if (acc.health === "ready" || acc.health === "low") readyAccounts += 1;
		if (acc.credits !== void 0) {
			if (acc.credits.unlimited === true) {
				if (isUsable) {
					unlimitedAccounts += 1;
					fundedAccounts += 1;
				}
			} else if (acc.credits.total > 0) {
				if (isUsable) {
					usableCredits += acc.credits.total;
					fundedAccounts += 1;
					if (acc.credits.soonestExpiryMs !== void 0 && (soonestExpiryMs === void 0 || acc.credits.soonestExpiryMs < soonestExpiryMs)) soonestExpiryMs = acc.credits.soonestExpiryMs;
				} else lockedCredits += acc.credits.total;
			}
		}
		if (acc.enabled) {
			for (const cd of acc.cooldowns) if (cd.untilMs > now && (soonestRecoveryMs === void 0 || cd.untilMs < soonestRecoveryMs)) soonestRecoveryMs = cd.untilMs;
		}
	}
	return {
		totalAccounts: accounts.length,
		enabledAccounts,
		readyAccounts,
		fundedAccounts,
		usableCredits: Math.round(usableCredits * 100) / 100,
		lockedCredits: Math.round(lockedCredits * 100) / 100,
		unlimitedAccounts,
		...soonestExpiryMs === void 0 ? {} : { soonestExpiryMs },
		...soonestRecoveryMs === void 0 ? {} : { soonestRecoveryMs }
	};
}
function poolConfigPath() {
	return stateFilePath(POOL_CONFIG_FILENAME);
}
function poolStatePath() {
	return stateFilePath(POOL_STATE_FILENAME);
}
const pendingStateWrites = /* @__PURE__ */ new Set();
/** Resolves when every fire-and-forget pool state write has settled. */
function awaitPoolStateWrites() {
	return Promise.allSettled([...pendingStateWrites]);
}
/** Read persisted pool preferences, falling back to safe defaults. */
async function readPoolConfig() {
	const path = poolConfigPath();
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return { ...DEFAULT_POOL_CONFIG };
	}
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ...DEFAULT_POOL_CONFIG };
		const obj = parsed;
		const strategy = isRoutingStrategy(obj["strategy"]) ? obj["strategy"] : DEFAULT_POOL_CONFIG.strategy;
		const pinnedUid = typeof obj["pinnedUid"] === "string" && obj["pinnedUid"].trim() !== "" ? obj["pinnedUid"].trim() : void 0;
		const defaultRegion = obj["defaultRegion"] === "cn" || obj["defaultRegion"] === "global" ? obj["defaultRegion"] : void 0;
		const stableConversationId = typeof obj["stableConversationId"] === "boolean" ? obj["stableConversationId"] : DEFAULT_POOL_CONFIG.stableConversationId;
		const showComposerButton = typeof obj["showComposerButton"] === "boolean" ? obj["showComposerButton"] : DEFAULT_POOL_CONFIG.showComposerButton;
		const lastConfigShowComposerButton = typeof obj["lastConfigShowComposerButton"] === "boolean" ? obj["lastConfigShowComposerButton"] : void 0;
		const panelLayout = isWbPanelLayout(obj["panelLayout"]) ? obj["panelLayout"] : void 0;
		const panelAccent = isWbPanelAccent(obj["panelAccent"]) ? obj["panelAccent"] : void 0;
		const showCreditChart = typeof obj["showCreditChart"] === "boolean" ? obj["showCreditChart"] : void 0;
		return {
			version: CONFIG_VERSION,
			strategy,
			...pinnedUid === void 0 ? {} : { pinnedUid },
			...defaultRegion === void 0 ? {} : { defaultRegion },
			stableConversationId,
			showComposerButton,
			...lastConfigShowComposerButton === void 0 ? {} : { lastConfigShowComposerButton },
			...panelLayout === void 0 ? {} : { panelLayout },
			...panelAccent === void 0 ? {} : { panelAccent },
			...showCreditChart === void 0 ? {} : { showCreditChart }
		};
	} catch {
		return { ...DEFAULT_POOL_CONFIG };
	}
}
/** Patch and persist pool preferences atomically. */
async function readPoolConfigAtPath(path) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return { ...DEFAULT_POOL_CONFIG };
	}
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ...DEFAULT_POOL_CONFIG };
		const obj = parsed;
		const strategy = isRoutingStrategy(obj["strategy"]) ? obj["strategy"] : DEFAULT_POOL_CONFIG.strategy;
		const pinnedUid = typeof obj["pinnedUid"] === "string" && obj["pinnedUid"].trim() !== "" ? obj["pinnedUid"].trim() : void 0;
		const defaultRegion = obj["defaultRegion"] === "cn" || obj["defaultRegion"] === "global" ? obj["defaultRegion"] : void 0;
		const stableConversationId = typeof obj["stableConversationId"] === "boolean" ? obj["stableConversationId"] : DEFAULT_POOL_CONFIG.stableConversationId;
		const showComposerButton = typeof obj["showComposerButton"] === "boolean" ? obj["showComposerButton"] : DEFAULT_POOL_CONFIG.showComposerButton;
		const lastConfigShowComposerButton = typeof obj["lastConfigShowComposerButton"] === "boolean" ? obj["lastConfigShowComposerButton"] : void 0;
		const panelLayout = isWbPanelLayout(obj["panelLayout"]) ? obj["panelLayout"] : void 0;
		const panelAccent = isWbPanelAccent(obj["panelAccent"]) ? obj["panelAccent"] : void 0;
		const showCreditChart = typeof obj["showCreditChart"] === "boolean" ? obj["showCreditChart"] : void 0;
		return {
			version: CONFIG_VERSION,
			strategy,
			...pinnedUid === void 0 ? {} : { pinnedUid },
			...defaultRegion === void 0 ? {} : { defaultRegion },
			stableConversationId,
			showComposerButton,
			...lastConfigShowComposerButton === void 0 ? {} : { lastConfigShowComposerButton },
			...panelLayout === void 0 ? {} : { panelLayout },
			...panelAccent === void 0 ? {} : { panelAccent },
			...showCreditChart === void 0 ? {} : { showCreditChart }
		};
	} catch {
		return { ...DEFAULT_POOL_CONFIG };
	}
}
async function updatePoolConfig(patch) {
	const path = poolConfigPath();
	const dir = stateFilePath(".");
	await mkdir(dir, { recursive: true });
	return withFileLock(path, async () => {
		const current = await readPoolConfigAtPath(path);
		const next = {
			version: CONFIG_VERSION,
			strategy: patch.strategy ?? current.strategy,
			stableConversationId: patch.stableConversationId ?? current.stableConversationId,
			showComposerButton: patch.showComposerButton ?? current.showComposerButton
		};
		const nextPin = patch.pinnedUid === void 0 ? current.pinnedUid : patch.pinnedUid ?? void 0;
		if (nextPin !== void 0 && nextPin !== "") next.pinnedUid = nextPin;
		const nextRegion = patch.defaultRegion === void 0 ? current.defaultRegion : patch.defaultRegion ?? void 0;
		if (nextRegion !== void 0) next.defaultRegion = nextRegion;
		const nextLastCfg = patch.lastConfigShowComposerButton === void 0 ? current.lastConfigShowComposerButton : patch.lastConfigShowComposerButton;
		if (nextLastCfg !== void 0) next.lastConfigShowComposerButton = nextLastCfg;
		const nextLayout = patch.panelLayout ?? current.panelLayout;
		if (nextLayout !== void 0) next.panelLayout = nextLayout;
		const nextAccent = patch.panelAccent ?? current.panelAccent;
		if (nextAccent !== void 0) next.panelAccent = nextAccent;
		const nextChart = patch.showCreditChart ?? current.showCreditChart;
		if (nextChart !== void 0) next.showCreditChart = nextChart;
		await writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`, {
			mode: 384,
			dirMode: 448
		});
		return next;
	});
}
/** Persist the live pool read-model snapshot atomically (for DSH-Go & external tools). */
async function writePoolState(doc) {
	const path = poolStatePath();
	const dir = stateFilePath(".");
	const task = (async () => {
		await mkdir(dir, { recursive: true });
		await withFileLock(path, () => writeFileAtomic(path, `${JSON.stringify(doc, null, 2)}\n`, {
			mode: 384,
			dirMode: 448
		}));
	})();
	pendingStateWrites.add(task);
	task.catch(() => {}).finally(() => {
		pendingStateWrites.delete(task);
	});
	return task;
}
/** Read the last persisted pool state snapshot, if available. */
async function readPoolState() {
	const path = poolStatePath();
	try {
		const text = await readFile(path, "utf8");
		const parsed = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
		const obj = parsed;
		if (obj.version !== STATE_VERSION || !Array.isArray(obj.accounts)) return void 0;
		return obj;
	} catch {
		return;
	}
}
//#endregion
//#region src/dshgo-panel.ts
const MAX_ACCOUNT_CARDS = 8;
const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec"
];
const DEFAULT_PANEL_PREFS = {
	panelLayout: "tabs",
	panelAccent: "indigo",
	showCreditChart: true
};
function resolvePrefs(pool, explicit) {
	return {
		panelLayout: explicit?.panelLayout ?? pool?.panelLayout ?? DEFAULT_PANEL_PREFS.panelLayout,
		panelAccent: explicit?.panelAccent ?? pool?.panelAccent ?? DEFAULT_PANEL_PREFS.panelAccent,
		showCreditChart: explicit?.showCreditChart ?? pool?.showCreditChart ?? DEFAULT_PANEL_PREFS.showCreditChart
	};
}
function accentOptions(locale) {
	if (locale === "zh") return [
		{
			value: "indigo",
			label: "靛青蓝（默认）"
		},
		{
			value: "app",
			label: "跟随 App 主题色"
		},
		{
			value: "violet",
			label: "暮光紫"
		},
		{
			value: "blue",
			label: "雾海蓝"
		},
		{
			value: "teal",
			label: "松石青"
		},
		{
			value: "amber",
			label: "琥珀金"
		},
		{
			value: "pink",
			label: "玫红粉"
		}
	];
	return [
		{
			value: "indigo",
			label: "Indigo (Default)"
		},
		{
			value: "app",
			label: "Match App Theme"
		},
		{
			value: "violet",
			label: "Violet"
		},
		{
			value: "blue",
			label: "Blue"
		},
		{
			value: "teal",
			label: "Teal"
		},
		{
			value: "amber",
			label: "Amber"
		},
		{
			value: "pink",
			label: "Pink"
		}
	];
}
function panelLocale(caps, scope, event, fallback) {
	for (const candidate of [
		caps?.locale,
		event?.locale,
		scope?.locale
	]) if (typeof candidate === "string" && candidate.trim() !== "") return resolveHostLocale(candidate);
	return fallback?.() ?? "en";
}
function clamp(text, max) {
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}
function shortLabel(label, max = 18) {
	return clamp(label.includes("@") ? label.split("@")[0] ?? label : label, max);
}
function formatShortDate(ms) {
	const d = new Date(ms);
	return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}
function formatWait(untilMs, now) {
	const mins = Math.max(1, Math.ceil((untilMs - now) / 6e4));
	if (mins < 60) return `${mins}m`;
	const h = Math.floor(mins / 60);
	const m = mins % 60;
	return m === 0 ? `${h}h` : `${h}h ${String(m).padStart(2, "0")}m`;
}
function strategyDisplay(strategy) {
	switch (strategy) {
		case "expire-first": return "Expire-First";
		case "sequential": return "Sequential";
		case "most-credits": return "Most Credits";
		case "round-robin": return "Round-Robin";
	}
}
function strategyShortBadge(strategy) {
	switch (strategy) {
		case "expire-first": return "EXPIRE";
		case "sequential": return "SEQ";
		case "most-credits": return "MOST";
		case "round-robin": return "RR";
	}
}
function healthVisual(acc, now) {
	const cd = acc.cooldowns.find((c) => c.untilMs > now);
	const h = acc.health;
	if (h === "disabled") return {
		text: "OFF",
		color: "gray",
		bg: "gray",
		tone: "muted",
		icon: "pause"
	};
	if (h === "restricted") return {
		text: "11140",
		color: "red",
		bg: "red",
		tone: "bad",
		icon: "error"
	};
	if (h === "session_dead") return {
		text: "EXPIRED",
		color: "red",
		bg: "red",
		tone: "bad",
		icon: "error"
	};
	if (h === "cooling") return {
		text: `COOL${cd !== void 0 ? ` ${formatWait(cd.untilMs, now)}` : ""}`,
		color: "amber",
		bg: "amber",
		tone: "warn",
		icon: "clock"
	};
	if (h === "empty") return {
		text: "EMPTY",
		color: "gray",
		bg: "gray",
		tone: "muted",
		icon: "warning"
	};
	if (h === "low") return {
		text: "LOW",
		color: "amber",
		bg: "amber",
		tone: "warn",
		icon: "warning"
	};
	if (acc.isPinned) return {
		text: "PINNED",
		color: "teal",
		bg: "teal",
		tone: "good",
		icon: "pin"
	};
	if (acc.isLastServed) return {
		text: "ACTIVE",
		color: "green",
		bg: "green",
		tone: "good",
		icon: "bolt"
	};
	return {
		text: "READY",
		color: "green",
		bg: "green",
		tone: "good",
		icon: "check"
	};
}
/** Sort accounts so active / funded / healthy cards always appear at the top. */
function orderedAccounts(accounts) {
	const rank = (acc) => {
		if (acc.isPinned) return 0;
		if (acc.health === "ready") return 1;
		if (acc.health === "low") return 2;
		if (acc.health === "cooling") return 3;
		if (acc.health === "empty") return 4;
		if (acc.health === "restricted" || acc.health === "session_dead") return 5;
		return 6;
	};
	return [...accounts].sort((a, b) => {
		const r = rank(a) - rank(b);
		if (r !== 0) return r;
		const ca = a.credits?.unlimited === true ? Number.POSITIVE_INFINITY : a.credits?.total ?? -1;
		const cb = b.credits?.unlimited === true ? Number.POSITIVE_INFINITY : b.credits?.total ?? -1;
		if (ca !== cb) return cb - ca;
		return a.uid.localeCompare(b.uid);
	});
}
function hasChartableCredits(accounts) {
	const finite = accounts.filter((a) => a.enabled && a.credits !== void 0 && a.credits.unlimited !== true && Number.isFinite(a.credits.total));
	return finite.length >= 2 && finite.some((a) => (a.credits?.total ?? 0) > 0);
}
function buildSnapshot(pool, now = Date.now(), locale = "en", showComposerButton, explicitPrefs) {
	const prefs = resolvePrefs(pool, explicitPrefs);
	const accounts = orderedAccounts(pool?.accounts ?? []);
	const enabled = accounts.filter((a) => a.enabled);
	const summary = pool?.summary;
	const anyCooling = enabled.some((a) => a.health === "cooling" || a.health === "restricted" || a.cooldowns.some((c) => c.untilMs > now));
	const usableCredits = summary?.usableCredits ?? 0;
	const unlimitedCount = summary?.unlimitedAccounts ?? 0;
	const creditsMetricValue = unlimitedCount > 0 ? usableCredits > 0 ? `${usableCredits}+∞` : "∞" : `${usableCredits}`;
	const creditsMetricTone = unlimitedCount > 0 || usableCredits >= 50 ? "good" : usableCredits > 0 ? "warn" : "bad";
	const readyCount = summary?.readyAccounts ?? 0;
	const enabledCount = Math.max(enabled.length, summary?.enabledAccounts ?? 0);
	const readyMetricValue = `${readyCount}/${accounts.length}`;
	const readyMetricTone = readyCount > 0 ? "good" : enabledCount > 0 ? "warn" : "bad";
	const expiryMetricValue = summary?.soonestExpiryMs !== void 0 ? formatShortDate(summary.soonestExpiryMs) : summary !== void 0 && summary.lockedCredits > 0 ? `${summary.lockedCredits}` : "—";
	const expiryMetricTone = summary !== void 0 && summary.lockedCredits > 0 && summary.soonestExpiryMs === void 0 ? "warn" : "info";
	const lastServedLine = pool?.lastServed !== void 0 ? `${shortLabel(pool.lastServed.label, 14)} · ${pool.lastServed.modelId}` : summary !== void 0 && summary.lockedCredits > 0 ? msg(locale, "goLocked", { count: summary.lockedCredits }) : msg(locale, "goNoExpiringPack");
	const cooldownBanner = summary?.soonestRecoveryMs !== void 0 && summary.soonestRecoveryMs > now ? msg(locale, "goNextRecovery", { wait: formatWait(summary.soonestRecoveryMs, now) }) : "";
	const strategy = pool?.strategy ?? "expire-first";
	const strategyBadge = strategyShortBadge(strategy);
	const chartSources = accounts.filter((a) => a.enabled && a.credits !== void 0 && a.credits.unlimited !== true && Number.isFinite(a.credits.total)).slice(0, 6);
	const chartLabels = chartSources.map((a) => shortLabel(a.label, 12));
	const chartValues = chartSources.map((a) => Math.max(0, Math.round(a.credits?.total ?? 0)));
	const cardData = accounts.slice(0, MAX_ACCOUNT_CARDS).map((acc) => {
		const vis = healthVisual(acc, now);
		let barVal = null;
		let barCap = msg(locale, "goNotPolled");
		let barTone = vis.tone === "muted" ? "info" : vis.tone;
		let compactTrailing = vis.text;
		if (acc.credits !== void 0) {
			if (acc.credits.unlimited === true) {
				barVal = 100;
				barCap = msg(locale, "goUnlimited");
				barTone = "good";
				compactTrailing = "∞";
			} else {
				let cap = 0;
				for (const p of acc.credits.packs) if (p.size > 0) cap += p.size;
				const total = acc.credits.total;
				barVal = cap > 0 ? Math.round(Math.min(100, Math.max(0, total / cap * 100))) : total > 0 ? 100 : 0;
				const exp = acc.credits.soonestExpiryMs !== void 0 ? ` · exp ${formatShortDate(acc.credits.soonestExpiryMs)}` : "";
				barCap = cap > 0 ? `${total} / ${cap}${exp}` : `${total}${exp}`;
				barTone = vis.tone === "bad" || total <= 0 ? "bad" : total <= 10 ? "warn" : "good";
				compactTrailing = `${total}`;
			}
		}
		const activeCd = acc.cooldowns.find((c) => c.untilMs > now);
		const detailLine = activeCd !== void 0 ? `${activeCd.kind} (${activeCd.scope}) · ${formatWait(activeCd.untilMs, now)}` : acc.lastModelId !== void 0 ? `${locale === "zh" ? "最近" : "Last"}: ${acc.lastModelId} (${acc.requestsOk} ok)` : `${acc.region.toUpperCase()} · ${acc.uid.slice(0, 8)}`;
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
			compactTrailing
		};
	});
	const compactAccountRows = accounts.slice(0, MAX_ACCOUNT_CARDS).map((acc, idx) => {
		const vis = healthVisual(acc, now);
		const c = cardData[idx];
		return {
			icon: vis.icon,
			tone: vis.tone,
			title: c?.name ?? shortLabel(acc.label, 20),
			subtitle: `${vis.text} · ${c?.detailLine ?? ""}`,
			trailing: c?.compactTrailing ?? vis.text
		};
	});
	const utilityRows = [{
		icon: "refresh",
		title: msg(locale, "goRefreshTitle"),
		subtitle: msg(locale, "goRefreshSub"),
		action: "refreshCredits"
	}];
	if (anyCooling) utilityRows.push({
		icon: "clear",
		title: msg(locale, "goClearTitle"),
		subtitle: msg(locale, "goClearSub"),
		action: "clearCooldowns"
	});
	utilityRows.push({
		icon: "globe",
		title: msg(locale, "goLoginGlobalTitle"),
		subtitle: msg(locale, "goLoginGlobalSub"),
		action: "loginGlobal"
	}, {
		icon: "add",
		title: msg(locale, "goLoginCnTitle"),
		subtitle: msg(locale, "goLoginCnSub"),
		action: "loginCn"
	}, {
		icon: "web",
		title: msg(locale, "goOpenWebTitle"),
		subtitle: msg(locale, "goOpenWebSub"),
		action: "openWeb"
	});
	return {
		poolTitleFallback: `${msg(locale, "goPoolTitle")} · ${readyCount}/${accounts.length}`,
		poolBadge: `${readyCount} READY`,
		poolBadgeColor: readyCount > 0 ? "green" : "amber",
		poolBadgeBg: readyCount > 0 ? "green" : "amber",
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
		activePin: pool?.pinnedUid ?? "__auto__",
		showComposerButton: showComposerButton ?? pool?.showComposerButton ?? true,
		panelLayout: prefs.panelLayout,
		panelAccent: prefs.panelAccent,
		showCreditChart: prefs.showCreditChart,
		chartLabels,
		chartValues,
		acc: cardData,
		compactAccountRows,
		utilityRows
	};
}
function buildView(pool, now = Date.now(), locale = "en", explicitPrefs) {
	const prefs = resolvePrefs(pool, explicitPrefs);
	const accounts = orderedAccounts(pool?.accounts ?? []);
	if (accounts.length === 0) return {
		v: 2,
		accent: prefs.panelAccent,
		type: "stack",
		title: "WorkBuddy Pro",
		style: { gap: "M" },
		children: [
			{
				type: "emptyState",
				icon: "bolt",
				title: msg(locale, "goEmptyTitle"),
				message: msg(locale, "goEmptyMessage")
			},
			{
				type: "actions",
				items: [{
					label: msg(locale, "goAddGlobal"),
					action: "loginGlobal",
					icon: "globe"
				}, {
					label: msg(locale, "goAddChina"),
					action: "loginCn",
					icon: "add"
				}]
			},
			{
				type: "toggle",
				label: msg(locale, "goShowComposerButton"),
				bind: "data.showComposerButton",
				onChange: "setShowComposerButton"
			}
		]
	};
	const enabled = accounts.filter((a) => a.enabled);
	const anyCooling = enabled.some((a) => a.health === "cooling" || a.health === "restricted" || a.cooldowns.some((c) => c.untilMs > now));
	const heroChildren = [
		{
			type: "text",
			text: { $: "data.poolTitleFallback" },
			style: {
				size: "body",
				weight: "bold",
				maxLines: 1
			},
			spans: [
				{
					text: msg(locale, "goPoolTitle"),
					weight: "bold"
				},
				{ text: "  " },
				{
					text: { $: "data.poolBadge" },
					weight: "semibold",
					mono: true,
					color: { $: "data.poolBadgeColor" },
					background: { $: "data.poolBadgeBg" }
				},
				{ text: " " },
				{
					text: { $: "data.strategyBadge" },
					weight: "semibold",
					mono: true,
					color: "accent",
					background: "accent"
				}
			]
		},
		{
			type: "row",
			style: {
				columns: [
					1,
					1,
					1
				],
				gap: "S"
			},
			children: [
				{
					type: "metric",
					label: msg(locale, "goUsableCredits"),
					value: { $: "data.creditsMetricValue" },
					tone: { $: "data.creditsMetricTone" }
				},
				{
					type: "metric",
					label: msg(locale, "goReadyPool"),
					value: { $: "data.readyMetricValue" },
					tone: { $: "data.readyMetricTone" }
				},
				{
					type: "metric",
					label: msg(locale, "goMetricExpiry"),
					value: { $: "data.expiryMetricValue" },
					tone: { $: "data.expiryMetricTone" }
				}
			]
		},
		{
			type: "text",
			text: { $: "data.lastServedLine" },
			tone: "muted",
			style: {
				size: "caption",
				maxLines: 1
			}
		}
	];
	if (anyCooling && pool?.summary.soonestRecoveryMs !== void 0) heroChildren.push({
		type: "text",
		text: { $: "data.cooldownBanner" },
		style: {
			size: "caption",
			maxLines: 2
		},
		spans: [{
			text: msg(locale, "goCooldownPrefix"),
			weight: "bold",
			color: "amber"
		}, { text: { $: "data.cooldownBanner" } }]
	});
	const heroCard = {
		type: "stack",
		style: {
			card: "tinted",
			background: anyCooling ? "amber" : "accent",
			padding: "M",
			gap: "S"
		},
		children: heroChildren
	};
	const routingControlChildren = [{
		type: "segmented",
		label: msg(locale, "goRoutingStrategy"),
		bind: "data.strategy",
		options: locale === "zh" ? [
			{
				label: "过期优先",
				value: "expire-first"
			},
			{
				label: "顺序",
				value: "sequential"
			},
			{
				label: "余额优先",
				value: "most-credits"
			},
			{
				label: "轮询",
				value: "round-robin"
			}
		] : [
			{
				label: "Expire",
				value: "expire-first"
			},
			{
				label: "Seq",
				value: "sequential"
			},
			{
				label: "Most",
				value: "most-credits"
			},
			{
				label: "RR",
				value: "round-robin"
			}
		],
		onChange: "setStrategy"
	}];
	if (enabled.length >= 2) {
		const pinOptions = [{
			label: msg(locale, "goAutoPool"),
			value: "__auto__"
		}, ...enabled.slice(0, 20).map((acc) => ({
			label: acc.credits !== void 0 ? `${shortLabel(acc.label, 14)} (${acc.credits.unlimited === true ? "∞" : acc.credits.total})` : shortLabel(acc.label, 18),
			value: acc.uid
		}))];
		routingControlChildren.push({
			type: pinOptions.length <= 4 ? "segmented" : "select",
			label: msg(locale, "goActiveAccount"),
			bind: "data.activePin",
			options: pinOptions,
			onChange: "setPinnedAccount"
		});
	}
	const routingCard = {
		type: "stack",
		style: {
			card: "surface",
			padding: "M",
			gap: "S"
		},
		children: routingControlChildren
	};
	const quickActions = {
		type: "actions",
		items: anyCooling ? [{
			label: msg(locale, "goActionRefresh"),
			action: "refreshCredits",
			icon: "refresh"
		}, {
			label: msg(locale, "goActionUnpark"),
			action: "clearCooldowns",
			icon: "clear"
		}] : [{
			label: msg(locale, "goActionRefresh"),
			action: "refreshCredits",
			icon: "refresh"
		}, {
			label: msg(locale, "goAddGlobal"),
			action: "loginGlobal",
			icon: "globe"
		}]
	};
	const customizationInputs = [
		{
			type: "segmented",
			label: msg(locale, "goLayoutLabel"),
			bind: "data.panelLayout",
			options: [{
				value: "tabs",
				label: msg(locale, "goLayoutTabs")
			}, {
				value: "compact",
				label: msg(locale, "goLayoutCompact")
			}],
			onChange: "setPanelLayout"
		},
		{
			type: "select",
			label: msg(locale, "goAccentLabel"),
			bind: "data.panelAccent",
			options: accentOptions(locale),
			onChange: "setPanelAccent"
		},
		{
			type: "toggle",
			label: msg(locale, "goShowCreditChart"),
			bind: "data.showCreditChart",
			onChange: "setShowCreditChart"
		},
		{
			type: "toggle",
			label: msg(locale, "goShowComposerButton"),
			bind: "data.showComposerButton",
			onChange: "setShowComposerButton"
		}
	];
	if (prefs.panelLayout === "compact") return {
		v: 2,
		accent: prefs.panelAccent,
		type: "stack",
		title: "WorkBuddy Pro",
		style: { gap: "M" },
		children: [
			heroCard,
			routingCard,
			{
				type: "list",
				items: { $: "data.compactAccountRows" }
			},
			quickActions,
			{
				type: "collapsible",
				label: msg(locale, "goDisplayTitle"),
				expanded: false,
				children: [...customizationInputs, {
					type: "list",
					items: { $: "data.utilityRows" }
				}]
			}
		]
	};
	const routingTabChildren = [routingCard];
	if (prefs.showCreditChart && hasChartableCredits(accounts)) routingTabChildren.push({
		type: "stack",
		style: {
			card: "surface",
			padding: "M",
			gap: "S"
		},
		children: [{
			type: "chart",
			kind: "hbar",
			categories: { $: "data.chartLabels" },
			series: [{
				name: msg(locale, "goCreditsLabel"),
				values: { $: "data.chartValues" }
			}],
			caption: msg(locale, "goChartCaption")
		}]
	});
	else routingTabChildren.push({
		type: "list",
		items: { $: "data.compactAccountRows" }
	});
	routingTabChildren.push(quickActions);
	const accountCards = [];
	for (let idx = 0; idx < Math.min(accounts.length, MAX_ACCOUNT_CARDS); idx += 1) {
		const acc = accounts[idx];
		const p = `data.acc[${idx}]`;
		const cardStyle = acc.health === "cooling" || acc.health === "restricted" ? {
			card: "tinted",
			background: "amber",
			padding: "M",
			gap: "S"
		} : acc.isPinned || acc.isLastServed ? {
			card: "outlined",
			padding: "M",
			gap: "S"
		} : {
			card: "surface",
			padding: "M",
			gap: "S"
		};
		accountCards.push({
			type: "stack",
			style: cardStyle,
			children: [
				{
					type: "text",
					text: { $: `${p}.headerFallback` },
					style: {
						size: "body",
						weight: "bold",
						maxLines: 1
					},
					spans: [
						{
							text: { $: `${p}.name` },
							weight: "bold"
						},
						{ text: "  " },
						{
							text: { $: `${p}.statusText` },
							weight: "semibold",
							color: { $: `${p}.statusColor` },
							background: { $: `${p}.statusBg` }
						}
					]
				},
				{
					type: "progress",
					shape: "bar",
					value: { $: `${p}.barVal` },
					max: 100,
					label: msg(locale, "goCreditsLabel"),
					caption: { $: `${p}.barCap` },
					tone: { $: `${p}.barTone` }
				},
				{
					type: "text",
					text: { $: `${p}.detailLine` },
					tone: "muted",
					style: {
						size: "caption",
						maxLines: 1
					}
				}
			]
		});
	}
	accountCards.push({
		type: "actions",
		items: [{
			label: msg(locale, "goAddGlobal"),
			action: "loginGlobal",
			icon: "globe"
		}, {
			label: msg(locale, "goAddChina"),
			action: "loginCn",
			icon: "add"
		}]
	});
	const customizeTabChildren = [{
		type: "stack",
		style: {
			card: "surface",
			padding: "M",
			gap: "S"
		},
		children: [{
			type: "text",
			text: msg(locale, "goDisplayTitle"),
			style: {
				size: "body",
				weight: "semibold"
			}
		}, ...customizationInputs]
	}, {
		type: "list",
		items: { $: "data.utilityRows" }
	}];
	return {
		v: 2,
		accent: prefs.panelAccent,
		type: "stack",
		title: "WorkBuddy Pro",
		style: { gap: "M" },
		children: [heroCard, {
			type: "tabs",
			items: [
				{
					label: msg(locale, "goTabRouting"),
					children: routingTabChildren
				},
				{
					label: msg(locale, "goTabAccounts"),
					children: accountCards
				},
				{
					label: msg(locale, "goTabCustomize"),
					children: customizeTabChildren
				}
			]
		}]
	};
}
function viewFingerprint(pool, now, prefs) {
	const accounts = orderedAccounts(pool?.accounts ?? []);
	return JSON.stringify({
		count: accounts.length,
		pinnedUid: pool?.pinnedUid ?? "",
		anyCooling: accounts.some((a) => a.enabled && (a.health === "cooling" || a.health === "restricted" || a.cooldowns.some((c) => c.untilMs > now))),
		chartable: hasChartableCredits(accounts),
		layout: prefs.panelLayout,
		accent: prefs.panelAccent,
		chart: prefs.showCreditChart,
		cards: accounts.slice(0, MAX_ACCOUNT_CARDS).map((a) => `${a.uid}:${a.health}:${a.isPinned}:${a.isLastServed}`)
	});
}
/** Register the native DSH-Go console panel when the host exposes `dshGo`. */
function registerDshGoPanel(ctx, deps) {
	ctx.inject(["dshGo"], (goCtx) => {
		const dshGo = goCtx.dshGo;
		if (typeof dshGo?.panel !== "function") return;
		const wantComposerButton = () => deps.getShowComposerButton?.() ?? deps.getPoolState()?.showComposerButton ?? true;
		const currentPrefs = () => resolvePrefs(deps.getPoolState(), deps.getPanelPrefs?.());
		let disposeComposerButton;
		const syncComposerButton = () => {
			if (typeof dshGo.on !== "function") return;
			const show = wantComposerButton();
			if (show && disposeComposerButton === void 0) {
				const disposer = dshGo.on(DSHGO_COMPOSER_ACTION_ID, () => ({ open: `panel:${DSHGO_PANEL_ID}` }));
				disposeComposerButton = typeof disposer === "function" ? disposer : () => {};
			} else if (!show && disposeComposerButton !== void 0) {
				const release = disposeComposerButton;
				disposeComposerButton = void 0;
				release();
			}
		};
		syncComposerButton();
		const unsubComposer = deps.subscribe(syncComposerButton);
		const registerEffect = goCtx.effect;
		registerEffect?.(() => () => {
			unsubComposer();
		});
		dshGo.panel(DSHGO_PANEL_ID, {
			view: (scope, caps) => buildView(deps.getPoolState(), Date.now(), panelLocale(caps, scope, void 0, deps.getLocale), currentPrefs()),
			data: (scope, emit, caps) => {
				let alive = true;
				const locale = panelLocale(caps, scope, void 0, deps.getLocale);
				let lastFp = viewFingerprint(deps.getPoolState(), Date.now(), currentPrefs());
				const push = () => {
					if (!alive) return;
					const now = Date.now();
					const pool = deps.getPoolState();
					const prefs = currentPrefs();
					emit(buildSnapshot(pool, now, locale, wantComposerButton(), prefs));
					const nextFp = viewFingerprint(pool, now, prefs);
					if (nextFp !== lastFp) {
						lastFp = nextFp;
						try {
							dshGo.refresh?.(DSHGO_PANEL_ID, scope);
						} catch {}
					}
				};
				emit(buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()));
				const unsub = deps.subscribe(push);
				const timer = setInterval(push, 15e3);
				timer.unref?.();
				return () => {
					alive = false;
					clearInterval(timer);
					unsub();
				};
			},
			actions: {
				setStrategy: async (scope, event) => {
					const locale = panelLocale(void 0, scope, event, deps.getLocale);
					const val = event?.value?.["value"];
					if (!isRoutingStrategy(val)) return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) };
					await deps.setStrategy(val);
					return {
						refresh: true,
						patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
						toast: clamp(msg(locale, "goToastStrategy", { strategy: strategyDisplay(val) }), 40)
					};
				},
				setPinnedAccount: async (scope, event) => {
					const locale = panelLocale(void 0, scope, event, deps.getLocale);
					const val = event?.value?.["value"];
					if (typeof val !== "string" || val === "") return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) };
					const nextPin = val === "__auto__" ? null : val;
					await deps.setPinnedAccount(nextPin);
					return {
						refresh: true,
						patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
						toast: msg(locale, nextPin === null ? "goToastAuto" : "goToastPinned")
					};
				},
				setShowComposerButton: async (scope, event) => {
					const locale = panelLocale(void 0, scope, event, deps.getLocale);
					const val = event?.value?.["value"];
					if (typeof val !== "boolean" || deps.setShowComposerButton === void 0) return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) };
					await deps.setShowComposerButton(val);
					syncComposerButton();
					return {
						patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
						toast: msg(locale, val ? "goToastComposerOn" : "goToastComposerOff")
					};
				},
				setPanelLayout: async (scope, event) => {
					const locale = panelLocale(void 0, scope, event, deps.getLocale);
					const val = event?.value?.["value"];
					if (!isWbPanelLayout(val) || deps.setPanelPrefs === void 0) return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) };
					await deps.setPanelPrefs({ panelLayout: val });
					return {
						refresh: true,
						patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs())
					};
				},
				setPanelAccent: async (scope, event) => {
					const locale = panelLocale(void 0, scope, event, deps.getLocale);
					const val = event?.value?.["value"];
					if (!isWbPanelAccent(val) || deps.setPanelPrefs === void 0) return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) };
					await deps.setPanelPrefs({ panelAccent: val });
					return {
						refresh: true,
						patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs())
					};
				},
				setShowCreditChart: async (scope, event) => {
					const locale = panelLocale(void 0, scope, event, deps.getLocale);
					const val = event?.value?.["value"];
					if (typeof val !== "boolean" || deps.setPanelPrefs === void 0) return { patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()) };
					await deps.setPanelPrefs({ showCreditChart: val });
					return {
						refresh: true,
						patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs())
					};
				},
				clearCooldowns: async (scope, event) => {
					const locale = panelLocale(void 0, scope, event, deps.getLocale);
					await deps.clearCooldowns();
					return {
						refresh: true,
						patch: buildSnapshot(deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
						toast: msg(locale, "goToastUnparked")
					};
				},
				refreshCredits: (scope, event) => {
					const locale = panelLocale(void 0, scope, event, deps.getLocale);
					return {
						pending: {
							label: msg(locale, "goPendingRefresh"),
							timeoutMs: 3e4
						},
						result: async () => {
							return {
								patch: buildSnapshot(await deps.refreshAllCredits() ?? deps.getPoolState(), Date.now(), locale, wantComposerButton(), currentPrefs()),
								toast: msg(locale, "goToastRefreshed")
							};
						}
					};
				},
				loginGlobal: async (scope, event) => {
					const locale = panelLocale(void 0, scope, event, deps.getLocale);
					try {
						return {
							link: (await deps.beginLoginWithAutoPoll("global")).url,
							toast: msg(locale, "goToastLoginOpen")
						};
					} catch {
						return { toast: msg(locale, "goToastLoginErr") };
					}
				},
				loginCn: async (scope, event) => {
					const locale = panelLocale(void 0, scope, event, deps.getLocale);
					try {
						return {
							link: (await deps.beginLoginWithAutoPoll("cn")).url,
							toast: msg(locale, "goToastLoginOpen")
						};
					} catch {
						return { toast: msg(locale, "goToastLoginErr") };
					}
				},
				openWeb: (scope, event) => ({
					open: "web",
					toast: msg(panelLocale(void 0, scope, event, deps.getLocale), "goToastOpenWeb")
				})
			}
		});
	});
}
//#endregion
//#region src/fingerprint.ts
/**
* Stable device fingerprint derivation.
*
* ## Why this exists
*
* The upstream treats requests as coming from a physical device. A client that
* invents a fresh machine id per process, or that sends none at all, looks like
* a new device every launch — the pattern upstream risk control is built to
* flag, and the one that gets multi-account setups correlated and blocked.
*
* The fix every mature project in this space converged on is the same:
* **derive the id deterministically from the account uid**, so each account
* always presents as one fixed device and different accounts present as
* different devices. Same uid plus same purpose yields the same id forever,
* across restarts and machines.
*
* ## Provenance
*
* The scheme (`md5("<salt>:<uid>")` truncated to 36 hex chars, with distinct
* salts per purpose) matches the reference implementations this plugin is
* modelled on — `workbuddy2api`'s `derive_id`, as carried by
* `ardeyouxipianyi/workbuddy2api-hub` and rebuilt for Rust in
* `NextAgentX/trae-workbuddy-switch`. Reusing the established derivation is
* deliberate: it is what upstream has been serving without issue.
*
* ## Scope: fingerprints are NOT for the login flow
*
* Checked against all three reference implementations: the OAuth calls
* (`auth/state`, `auth/token`, `login/account`) carry **only** the CLI user
* agent and the region's `Origin`/`Referer`. No `X-Machine-ID`, no
* `X-Session-ID`. Device headers appear on chat, billing and task endpoints.
*
* So this module is applied to outbound API calls and *not* to sign-in, which
* also keeps a sign-in from being tied to a device identity it does not need.
*
* @module dsh-workbuddy-oauth/fingerprint
*/
/**
* Namespace prefix for derived ids. Changing it would change every id, which
* upstream would read as every account moving to a new device — leave it alone.
*/
const ID_NAMESPACE = "wb2a";
/**
* Length in hex characters of a derived id.
*
* MD5 yields 16 bytes, i.e. 32 hex characters. The reference project this
* follows writes `md5(...).hexdigest()[:36]`, whose `[:36]` is a no-op on a
* 32-character string — the whole digest is used, and that is what upstream
* has been served. (A sibling Rust implementation uses SHA-256 truncated to
* 18 bytes, also producing 36; the two differ, and this plugin follows the
* MD5 line because the values observed working upstream come from it.)
*
* The value is asserted in tests, so this constant cannot drift unnoticed.
*/
const DERIVED_ID_HEX_LENGTH = 32;
/**
* Derive a stable identifier for one account and purpose.
*
* The uid is required: without one there is no stable basis, and returning a
* constant would make every account share a device. Callers must therefore
* skip the header entirely when the uid is empty, which is why this returns
* `undefined` rather than a placeholder.
*
* @param purpose - What the id is for; `machine` and `session` are sent
*   upstream. Distinct purposes must not collide, so the value is part of the
*   hash input.
* @param uid - The account's uid from the OAuth account endpoint.
* @returns Hex characters of {@link DERIVED_ID_HEX_LENGTH}, or `undefined` when
*   there is no uid.
*/
function deriveId(purpose, uid) {
	if (uid === "") return void 0;
	return createHash("md5").update(`${ID_NAMESPACE}:${purpose}:${uid}`, "utf8").digest("hex").slice(0, DERIVED_ID_HEX_LENGTH);
}
/**
* Build the device identity headers for one account.
*
* @returns The headers, or an empty object when `uid` is empty — sending a
*   blank header is worse than sending none, because upstream would record a
*   device with no identity.
*/
function deviceHeaders(uid) {
	const machine = deriveId("machine", uid);
	const session = deriveId("session", uid);
	if (machine === void 0 || session === void 0) return {};
	return {
		"X-Machine-ID": machine,
		"X-Session-ID": session
	};
}
/**
* Derive a stable prefix for request ids.
*
* Upstream aggregates a conversation turn by request id. A random id per call
* fragments one turn into many, which is visible in billing and is the symptom
* the reference projects fixed with a stable prefix.
*/
function requestIdPrefix(uid) {
	return deriveId("req", uid) ?? "wb2a-anonymous";
}
/**
* A request id carrying a stable per-account prefix plus a unique suffix.
*
* @param uid - Account uid; an empty uid yields a shared `anonymous` prefix,
*   which is acceptable here because the id still has to be unique per call.
* @param now - Current epoch milliseconds, injectable for tests.
*/
function requestId(uid, now = Date.now()) {
	const suffix = String(now % 1e6).padStart(6, "0");
	return `${requestIdPrefix(uid)}-${suffix}`;
}
//#endregion
//#region src/index.ts
/** Stable Cordis plugin name. */
const name = CORDIS_PLUGIN_NAME;
/** The model registry required before the provider can register. */
const inject = ["llm", "commands"];
/** Provider id for the China (domestic) region. */
const WORKBUDDY_PROVIDER = PROVIDER_CN;
/** Provider id for the international region. */
const WORKBUDDY_AI_PROVIDER = PROVIDER_GLOBAL;
/**
* Provider id for one region.
*
* Two ids, not one: the upstreams advertise overlapping model ids, and a single
* provider id would make the descriptor for a model depend on which region
* happened to register last.
*/
function providerIdFor(region) {
	return region === "global" ? WORKBUDDY_AI_PROVIDER : WORKBUDDY_PROVIDER;
}
/** Stream idle timeout, matching the ported client's expectations. */
const WORKBUDDY_STREAM_IDLE_TIMEOUT_MS = 3e5;
/**
* Whether *automatic* reasoning-effort probing is authorized.
*
* **Permanently `false`, and that is a deliberate policy rather than an
* unfinished setting.** A probe spends the user's credit, so the upstream
* project's own design rule is that a sweep runs only when the user asks for it.
* The control route therefore calls `probe(modelId, true)` — per-click manual
* consent — and this gate exists so that any *future* automatic trigger has to
* come through a deliberate decision instead of inheriting permission by
* default.
*
* Do not wire a settings toggle to this without revisiting that rule.
*/
const AUTOMATIC_PROBING_AUTHORIZED = false;
/** How often to re-read credentials to notice a sign-in that happened while running, in ms. */
const CREDENTIAL_POLL_MS = 15e3;
/** How often each account's credit balance is refreshed in the background. */
const CREDIT_POLL_MS = 6e5;
/** Minimum interval between debounced post-turn credit refreshes for one uid. */
const POST_TURN_CREDIT_MIN_GAP_MS = 6e4;
/** Refresh one account's credits after this many successful paid turns. */
const POST_TURN_CREDIT_EVERY_N = 5;
/** Background auto-poll cadence for pending OAuth logins (above 3s upstream floor). */
const BG_LOGIN_POLL_MS = 3500;
const Config = z.object({
	appVersion: z.string().default("").description("Optional desktop app version for outbound User-Agent (leave empty for built-in default)."),
	cliVersion: z.string().default("").description("Optional CLI version token for outbound User-Agent (leave empty to omit)."),
	region: z.string().default("global").description("Default region for /wb-login when omitted: global or cn."),
	locale: z.string().default("auto").description("Host CLI & DSH-Go console language: auto, en, or zh."),
	showComposerButton: z.boolean().default(true).description("Show the \"WB Pro\" quick-launch button above the chat composer in DSH-Go.")
});
/**
* The stable identity key for a credential, or `undefined` when it has no uid.
*
* `enterpriseId` joins the uid because the same user id can exist in two
* enterprises, and a probe observation (an entitlement fact) must not cross
* between them. A uid-less credential yields `undefined` rather than a
* `":enterpriseId"` key that every uid-less account would silently share.
*/
function accountIdentityOf(credential) {
	if (credential === void 0 || credential.uid === "") return void 0;
	return `${credential.uid}:${credential.enterpriseId ?? ""}`;
}
/**
* Pick the fallback roster for a region.
*
* Used only until the first successful fetch; the live catalog replaces it.
*/
function fallbackFor(region) {
	return region === "global" ? FALLBACK_WORKBUDDY_AI_MODELS : FALLBACK_WORKBUDDY_MODELS;
}
/** Build one region's runtime. */
function createRegionRuntime(region, identity, consent) {
	const client = new WorkBuddyUpstreamClient({ identity });
	const catalog = new WorkBuddyCatalog(fallbackFor(region));
	const store = createCredentialStore({ region });
	const probeStore = new WorkBuddyProbeStore({
		pluginVersion: PLUGIN_VERSION,
		path: probePathFor(region)
	});
	let account;
	return {
		region,
		client,
		catalog,
		store,
		probeStore,
		probeService: new WorkBuddyProbeService({
			store: probeStore,
			catalog,
			credentials: store,
			client,
			region,
			consent,
			account: () => account
		}),
		account: () => account,
		setAccount: (credential) => {
			account = accountIdentityOf(credential);
		},
		invalidate: () => {}
	};
}
/**
* Refresh one region's catalog from the upstream, if an account exists.
*
* Failures are swallowed into a log line: a network problem must not stop the
* provider from registering, and the fallback roster keeps working meanwhile.
*
* @param reason - Why the refresh is happening. A periodic poll passes
*   `'poll'` and stays quiet when nothing changed, so the log does not fill
*   with one identical line every interval; a user-triggered refresh (after a
*   sign-in) passes `'login'` and always reports, because the user is waiting
*   for exactly that confirmation.
* @returns whether the catalog changed (callers emit an adapter update then).
*/
async function refreshCatalog(ctx, runtime, log, reason = "poll") {
	const label = regionEndpoints(runtime.region).label;
	const credential = await runtime.store.current();
	runtime.setAccount(credential);
	if (credential === void 0) {
		const changed = runtime.catalog.setVisible(false);
		if (changed && reason !== "poll") log(`${label}: no signed-in account; model group hidden.`);
		return changed;
	}
	const becameVisible = runtime.catalog.setVisible(true);
	try {
		const models = await runtime.client.fetchModels(credential);
		if (models.length === 0) {
			if (reason !== "poll") log(`${label}: upstream returned empty model list; keeping fallback catalog.`);
			return becameVisible;
		}
		const before = runtime.catalog.current().map((model) => model.id).join(",");
		runtime.catalog.set(models);
		const changed = before !== runtime.catalog.current().map((model) => model.id).join(",");
		if (changed || reason !== "poll") log(`${label}: synced ${models.length} models.`);
		return changed || becameVisible;
	} catch (error) {
		log(`${label}: model catalog fetch failed; keeping fallback catalog (${error instanceof Error ? error.message : String(error)}).`);
		return becameVisible;
	}
}
/**
* Plugin entry point.
*
* Wires one provider, its loopback shim, and the credential-driven catalog
* lifecycle. Nothing here reads the WorkBuddy desktop app.
*/
function apply(ctx, config) {
	const log = (message) => {
		ctx.logger.info(`${LOG_PREFIX}: ${message}`);
	};
	const piAiWarning = piAiVersionWarning();
	if (piAiWarning !== void 0) ctx.logger.warn(`${LOG_PREFIX}: ${piAiWarning}`);
	const identity = {
		...config.appVersion !== void 0 && config.appVersion !== "" ? { appVersion: config.appVersion } : {},
		...config.cliVersion !== void 0 && config.cliVersion !== "" ? { cliVersion: config.cliVersion } : {}
	};
	const runtimes = [createRegionRuntime("cn", identity, () => false), createRegionRuntime("global", identity, () => false)];
	const runtimeForRegion = (region) => runtimes.find((r) => r.region === region) ?? runtimes[0];
	const configuredShowComposerButton = config.showComposerButton ?? true;
	let poolConfig = {
		...DEFAULT_POOL_CONFIG,
		showComposerButton: configuredShowComposerButton
	};
	const configuredRegion = parseRegionInput(config.region ?? "");
	const resolvedLocale = () => resolveHostLocale(config.locale);
	const resolvedDefaultRegion = () => poolConfig.defaultRegion ?? configuredRegion ?? "global";
	const accountStats = /* @__PURE__ */ new Map();
	let lastServed;
	let cachedPoolState;
	const poolListeners = /* @__PURE__ */ new Set();
	const activeBgPolls = /* @__PURE__ */ new Set();
	const notifyPoolListeners = () => {
		for (const listener of poolListeners) try {
			listener();
		} catch {}
	};
	const rebuildPoolState = async (persist = true) => {
		const nowMs = Date.now();
		const [credentials, disabled] = await Promise.all([listCredentials().catch(() => []), disabledUids().catch(() => /* @__PURE__ */ new Set())]);
		const liveUids = new Set(credentials.map((c) => c.uid));
		for (const uid of accountStats.keys()) if (!liveUids.has(uid)) accountStats.delete(uid);
		const accounts = credentials.map((cred) => {
			const rt = runtimeForRegion(cred.region);
			const credits = rt.store.getCreditSnapshot?.(cred.uid);
			const cooldowns = rt.store.getActiveCooldowns?.(cred.uid, nowMs) ?? [];
			const enabled = !disabled.has(cred.uid);
			const stats = accountStats.get(cred.uid);
			return {
				uid: cred.uid,
				label: displayNameOf(cred),
				region: cred.region,
				enabled,
				expiresAtMs: cred.expiresAtMs,
				health: computeAccountHealth({
					enabled,
					cooldowns,
					...credits === void 0 ? {} : { credits },
					now: nowMs
				}),
				...credits === void 0 ? {} : { credits },
				cooldowns,
				...stats?.lastUsedAtMs === void 0 ? {} : { lastUsedAtMs: stats.lastUsedAtMs },
				...stats?.lastModelId === void 0 ? {} : { lastModelId: stats.lastModelId },
				requestsOk: stats?.requestsOk ?? 0,
				requestsFailed: stats?.requestsFailed ?? 0,
				isPinned: poolConfig.pinnedUid === cred.uid,
				isLastServed: lastServed?.uid === cred.uid
			};
		});
		const doc = {
			version: 1,
			updatedAtMs: nowMs,
			strategy: poolConfig.strategy,
			...poolConfig.pinnedUid === void 0 ? {} : { pinnedUid: poolConfig.pinnedUid },
			...poolConfig.defaultRegion === void 0 ? {} : { defaultRegion: poolConfig.defaultRegion },
			stableConversationId: poolConfig.stableConversationId,
			showComposerButton: poolConfig.showComposerButton,
			...poolConfig.panelLayout === void 0 ? {} : { panelLayout: poolConfig.panelLayout },
			...poolConfig.panelAccent === void 0 ? {} : { panelAccent: poolConfig.panelAccent },
			...poolConfig.showCreditChart === void 0 ? {} : { showCreditChart: poolConfig.showCreditChart },
			...lastServed === void 0 ? {} : { lastServed },
			summary: summarizePool(accounts, nowMs),
			accounts
		};
		cachedPoolState = doc;
		if (persist && !stopped && accounts.length > 0) writePoolState(doc).catch(() => {});
		notifyPoolListeners();
		return doc;
	};
	const syncAccountCredits = async (credential) => {
		if (stopped) return;
		const rt = runtimeForRegion(credential.region);
		try {
			const snapshot = buildCreditSnapshot(await rt.client.fetchCredits(credential), Date.now());
			rt.store.noteCredits?.(credential.uid, snapshot);
			const stats = accountStats.get(credential.uid) ?? {
				requestsOk: 0,
				requestsFailed: 0,
				paidSinceCreditSync: 0,
				lastCreditSyncAtMs: 0
			};
			stats.paidSinceCreditSync = 0;
			stats.lastCreditSyncAtMs = Date.now();
			accountStats.set(credential.uid, stats);
		} catch {}
	};
	const syncAllCredits = async () => {
		if (stopped) return cachedPoolState;
		let credentials;
		try {
			credentials = await listCredentials();
		} catch {
			return cachedPoolState;
		}
		if (credentials.length === 0) return await rebuildPoolState(false);
		await Promise.allSettled(credentials.map((cred) => syncAccountCredits(cred)));
		return await rebuildPoolState(true);
	};
	readPoolConfig().then(async (loaded) => {
		if (stopped) return;
		const effectiveShowButton = loaded.lastConfigShowComposerButton === void 0 ? configuredShowComposerButton : configuredShowComposerButton !== loaded.lastConfigShowComposerButton ? configuredShowComposerButton : loaded.showComposerButton;
		poolConfig = {
			...loaded,
			showComposerButton: effectiveShowButton
		};
		if (loaded.lastConfigShowComposerButton !== void 0 && configuredShowComposerButton !== loaded.lastConfigShowComposerButton) poolConfig = await updatePoolConfig({
			showComposerButton: effectiveShowButton,
			lastConfigShowComposerButton: configuredShowComposerButton
		});
		for (const rt of runtimes) {
			rt.store.setStrategy?.(poolConfig.strategy);
			rt.store.setPinnedUid?.(poolConfig.pinnedUid);
		}
		rebuildPoolState(false);
	}).catch(() => {});
	/**
	* Apply the persisted hidden-model rule to each catalog.
	*
	* Loaded once at startup; the catalog's `setHiddenModels` is separate from the
	* roster (`set`), so a later catalog refresh cannot resurrect a hidden model.
	* The read is fire-and-forget — until it lands, the catalog simply shows the
	* full roster, which is the harmless default.
	*/
	readHiddenModels().then((hidden) => {
		for (const runtime of runtimes) runtime.catalog.setHiddenModels(new Set(hidden[runtime.region]));
	});
	/**
	* Apply the persisted maximum-context-window preference to every catalog.
	*
	* One flag shared across both regions (only the international roster declares
	* a larger window, so in practice only it changes); loaded once at startup,
	* fire-and-forget like the hidden set.
	*/
	readUseMaximumContextWindow().then((useMaximum) => {
		if (!useMaximum) return;
		let changed = false;
		for (const runtime of runtimes) if (runtime.catalog.setUseMaximumContextWindow(true)) changed = true;
		if (changed) ctx.emit("llm/adapters-updated");
	});
	/**
	* Live login attempts, keyed by state.
	*
	* Held here rather than in a module global so a profile reload cannot leave a
	* stale pending login behind.
	*/
	const logins = new LoginClient();
	/** Schedules outstanding, cleared on disposal. */
	const timers = [];
	let stopped = false;
	const shims = [];
	/**
	* Start one region's loopback endpoint, then register its provider.
	*
	* **Order matters**: the adapter reads the shim's origin while it is being
	* constructed, so the listener must already hold a port. Constructing first
	* throws `workbuddy shim has no listening address` and the whole entry fails
	* to activate. (Connect documents this at its own call site, which is why it
	* awaits `shim.ready` before building the adapter.)
	*/
	const startRegion = async (runtime) => {
		const { region } = runtime;
		const label = regionEndpoints(region).label;
		const shim = createWorkBuddyShim({
			store: runtime.store,
			client: runtime.client,
			catalog: runtime.catalog,
			logger: ctx.logger,
			useStableConversationId: () => poolConfig.stableConversationId,
			onRequestComplete: (event) => {
				const stats = accountStats.get(event.uid) ?? {
					requestsOk: 0,
					requestsFailed: 0,
					paidSinceCreditSync: 0,
					lastCreditSyncAtMs: 0
				};
				if (event.ok) {
					stats.requestsOk += 1;
					if (!event.isFreeModel) stats.paidSinceCreditSync += 1;
				} else stats.requestsFailed += 1;
				stats.lastUsedAtMs = event.atMs;
				stats.lastModelId = event.modelId;
				accountStats.set(event.uid, stats);
				lastServed = {
					uid: event.uid,
					label: event.label,
					region: event.region,
					modelId: event.modelId,
					atMs: event.atMs,
					ok: event.ok,
					...event.kind === void 0 ? {} : { kind: event.kind }
				};
				rebuildPoolState(true).catch(() => {});
				if (!event.isFreeModel && stats.paidSinceCreditSync >= POST_TURN_CREDIT_EVERY_N && event.atMs - stats.lastCreditSyncAtMs >= POST_TURN_CREDIT_MIN_GAP_MS && !stopped) listCredentials().then((all) => all.find((c) => c.uid === event.uid)).then((cred) => cred === void 0 ? void 0 : syncAccountCredits(cred)).then(() => rebuildPoolState(true)).catch(() => {});
			}
		});
		shims.push(() => shim.close());
		try {
			await shim.ready;
		} catch (error) {
			ctx.logger.error(`${LOG_PREFIX}: ${label} loopback shim failed to start`, error);
			return;
		}
		try {
			const result = createWorkBuddyAdapter({
				providerId: providerIdFor(region),
				displayName: regionEndpoints(region).label,
				region,
				shim,
				store: runtime.store,
				catalog: runtime.catalog,
				resolveAttachments: () => ctx.get("attachments"),
				resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments, (hostPath) => ctx.get("fs")?.processPathFromHostPath(hostPath), ref),
				observe: (modelId) => runtime.probeService.recordFor(modelId)
			});
			const release = ctx.llm.registerAdapter([providerIdFor(region)], result.adapter);
			runtime.invalidate = () => {
				result.invalidate();
				ctx.emit("llm/adapters-updated");
			};
			try {
				ctx.effect(() => () => {
					release();
					shim.close();
				});
			} catch {
				release();
				shim.close();
			}
			if (await refreshCatalog(ctx, runtime, log, "startup")) result.invalidate();
			ctx.emit("llm/adapters-updated");
		} catch (error) {
			ctx.logger.error(`${LOG_PREFIX}: ${label} provider registration failed`, error);
			shim.close();
		}
	};
	for (const runtime of runtimes) startRegion(runtime);
	const startupCreditTimer = setTimeout(() => {
		if (!stopped) syncAllCredits().catch(() => {});
	}, 400);
	startupCreditTimer.unref?.();
	const creditPoll = setInterval(() => {
		if (!stopped) syncAllCredits().catch(() => {});
	}, CREDIT_POLL_MS);
	creditPoll.unref?.();
	timers.push(creditPoll);
	/**
	* Notice sign-ins that happen while DSH keeps running.
	*
	* Without this the model group would only appear after a restart, because the
	* initial fetch happens once at startup.
	*
	* The catalog is re-fetched only when there is something new to fetch: while a
	* region has no account, polling the upstream would be a wasted request every
	* interval (and the upstream is the last place to spend gratuitous traffic).
	* A region that already has a catalog is left alone — model rosters change on
	* the order of days, and `refreshCatalog` re-fetches on the next sign-in
	* anyway. This keeps the interval cheap and the log quiet.
	*/
	const poll = setInterval(() => {
		if (stopped) return;
		for (const runtime of runtimes) runtime.store.current().then(async (credential) => {
			if (credential === void 0) {
				if (runtime.catalog.setVisible(false)) ctx.emit("llm/adapters-updated");
				return;
			}
			if (!runtime.catalog.isVisible()) {
				if (await refreshCatalog(ctx, runtime, log, "login")) ctx.emit("llm/adapters-updated");
			}
		}).catch((error) => {
			ctx.logger.warn(`${LOG_PREFIX}: account poll failed`, error);
		});
	}, CREDENTIAL_POLL_MS);
	poll.unref?.();
	timers.push(poll);
	const applyStrategy = async (strategy) => {
		poolConfig = await updatePoolConfig({ strategy });
		for (const rt of runtimes) rt.store.setStrategy?.(strategy);
		await rebuildPoolState(true);
	};
	const applyPinnedAccount = async (uid) => {
		poolConfig = await updatePoolConfig({ pinnedUid: uid });
		for (const rt of runtimes) rt.store.setPinnedUid?.(poolConfig.pinnedUid);
		await rebuildPoolState(true);
	};
	const clearPoolCooldowns = async (uid) => {
		if (uid === void 0) await Promise.all(runtimes.map((rt) => rt.store.clearAllFailures?.()));
		else await Promise.all(runtimes.map((rt) => rt.store.clearFailure(uid)));
		await rebuildPoolState(true);
	};
	const applyShowComposerButton = async (enabled) => {
		poolConfig = await updatePoolConfig({
			showComposerButton: enabled,
			lastConfigShowComposerButton: configuredShowComposerButton
		});
		await rebuildPoolState(true);
	};
	const applyPanelPrefs = async (patch) => {
		poolConfig = await updatePoolConfig(patch);
		await rebuildPoolState(true);
	};
	/**
	* Complete a sign-in: redeem the authorization, persist the credential,
	* refresh catalogs, and immediately sync the new account's credit balance.
	*/
	const completeLogin = async (state) => {
		const credential = credentialFromLogin(await logins.complete(state));
		await saveAccount(credential);
		await forgetAccount(credential.uid);
		await Promise.all(runtimes.map((runtime) => runtime.store.clearFailure(credential.uid)));
		await Promise.all(runtimes.map((runtime) => refreshCatalog(ctx, runtime, log, "login")));
		ctx.emit("llm/adapters-updated");
		syncAccountCredits(credential).then(() => stopped ? void 0 : rebuildPoolState(true)).catch(() => {});
		return {
			uid: credential.uid,
			label: displayNameOf(credential)
		};
	};
	/**
	* Silently auto-poll a pending OAuth state in the background until approved,
	* expired, or plugin disposal (respecting the 3s upstream floor).
	*/
	const startBackgroundPoll = (state) => {
		if (stopped || activeBgPolls.has(state)) return;
		activeBgPolls.add(state);
		const deadline = Date.now() + LOGIN_TTL_MS;
		const handle = setInterval(() => {
			if (stopped || Date.now() > deadline) {
				clearInterval(handle);
				activeBgPolls.delete(state);
				return;
			}
			completeLogin(state).then((done) => {
				clearInterval(handle);
				activeBgPolls.delete(state);
				log(`Background authorization completed: ${done.label} (${done.uid.slice(0, 8)})`);
			}).catch((error) => {
				if (error instanceof LoginPendingError) return;
				clearInterval(handle);
				activeBgPolls.delete(state);
				if (!(error instanceof LoginExpiredError)) ctx.logger.warn(`${LOG_PREFIX}: background login poll stopped`, error);
			});
		}, BG_LOGIN_POLL_MS);
		handle.unref?.();
		timers.push(handle);
	};
	const removeAccountCompletely = async (uid) => {
		const accountKey = accountIdentityOf((await listCredentials()).find((credential) => credential.uid === uid));
		await purgeAccount(uid, {
			...accountKey === void 0 ? {} : { accountKey },
			forgetProbeRecords: (key) => runtimes.reduce((count, runtime) => count + (runtime.probeStore.forget(key) ? 1 : 0), 0)
		});
		for (const rt of runtimes) {
			rt.store.noteCredits?.(uid, void 0);
			if (rt.store.getPinnedUid?.() === uid) await applyPinnedAccount(null);
		}
		await Promise.all(runtimes.map((runtime) => refreshCatalog(ctx, runtime, log, "login")));
		ctx.emit("llm/adapters-updated");
		await rebuildPoolState(true);
	};
	const commandDisposers = registerCommands(ctx, logins, {
		complete: completeLogin,
		remove: removeAccountCompletely,
		userQuestions: ctx.get("userQuestions"),
		warn: (message, error) => {
			ctx.logger.warn(`${LOG_PREFIX}: ${message}`, error);
		},
		locale: resolvedLocale,
		defaultRegion: resolvedDefaultRegion,
		startBackgroundPoll,
		getPoolState: () => cachedPoolState,
		setStrategy: applyStrategy,
		setPinnedAccount: applyPinnedAccount,
		clearCooldown: clearPoolCooldowns,
		refreshAllCredits: syncAllCredits
	});
	registerDshGoPanel(ctx, {
		getPoolState: () => cachedPoolState,
		getLocale: resolvedLocale,
		getShowComposerButton: () => poolConfig.showComposerButton,
		setShowComposerButton: applyShowComposerButton,
		getPanelPrefs: () => ({
			panelLayout: poolConfig.panelLayout ?? "tabs",
			panelAccent: poolConfig.panelAccent ?? "indigo",
			showCreditChart: poolConfig.showCreditChart ?? true
		}),
		setPanelPrefs: applyPanelPrefs,
		subscribe: (listener) => {
			poolListeners.add(listener);
			return () => {
				poolListeners.delete(listener);
			};
		},
		setStrategy: applyStrategy,
		setPinnedAccount: applyPinnedAccount,
		clearCooldowns: () => clearPoolCooldowns(void 0),
		refreshAllCredits: syncAllCredits,
		beginLoginWithAutoPoll: async (region) => {
			const req = await logins.begin(region);
			startBackgroundPoll(req.state);
			return {
				url: req.url,
				state: req.state
			};
		}
	});
	const controlKey = createControlKey();
	ctx.inject(["webServer"], (webCtx) => {
		registerWorkBuddyStatusRoute(webCtx, {
			regions: runtimes.map((runtime) => ({
				region: runtime.region,
				providerId: providerIdFor(runtime.region),
				models: () => runtime.catalog.roster(),
				probeRunning: () => runtime.probeService.isRunning(),
				probeCandidates: () => runtime.catalog.current().filter((info) => runtime.probeService.isCandidate(info.id)).map((info) => info.id),
				probeResults: () => runtime.catalog.current().flatMap((info) => {
					const record = runtime.probeService.recordFor(info.id);
					return record === void 0 ? [] : [{
						id: info.id,
						record
					}];
				}),
				hiddenModels: () => runtime.catalog.hiddenModelIds(),
				useMaximumContextWindow: () => runtime.catalog.isUsingMaximumContextWindow()
			})),
			controlKey,
			pool: () => cachedPoolState
		});
		for (const runtime of runtimes) registerWorkBuddyControlRoute(webCtx, {
			path: controlPathFor(runtime.region),
			probe: async (modelId) => {
				const result = await runtime.probeService.probe(modelId, true);
				if (result.state === "ok") runtime.invalidate();
				return result;
			},
			clear: () => {
				runtime.probeStore.clear();
				runtime.invalidate();
			},
			refresh: async () => {
				if (stopped) return {
					state: "failed",
					reason: "plugin is stopping"
				};
				if (await refreshCatalog(ctx, runtime, log, "login")) runtime.invalidate();
				return runtime.catalog.isVisible() ? {
					state: "refreshed",
					reason: `${runtime.catalog.current().length} models`
				} : { state: "signed-out" };
			},
			/**
			* The card's sign-in flow.
			*
			* `begin` is region-specific because the authorization URL is issued by
			* one upstream, but `complete` is not: the state carries its own region
			* (see `LoginClient`), so the card cannot redeem a state against the
			* wrong host. Both regions therefore share one `complete`.
			*/
			loginBegin: async (region) => {
				const target = region === "global" ? "global" : "cn";
				const request = await logins.begin(target);
				return {
					state: "pending",
					url: request.url,
					loginState: request.state
				};
			},
			loginComplete: async (state) => {
				try {
					return {
						state: "ok",
						reason: (await completeLogin(state)).label
					};
				} catch (error) {
					if (error instanceof LoginPendingError) return { state: "pending" };
					return {
						state: "failed",
						reason: error instanceof Error ? error.message : String(error)
					};
				}
			},
			/**
			* The card's counterpart to `/wb-logout`.
			*
			* Erases every trace of the account — the credential file, its persisted
			* cooldown, its enable/disable state, and its probe records — via the
			* same path the command uses, so the two surfaces cannot drift. The
			* upstream account is untouched. The catalog is refreshed so a group that
			* is now empty disappears instead of offering models that can only fail.
			*/
			logout: async (uid) => {
				const target = (await listCredentials()).find((credential) => credential.uid === uid);
				if (target === void 0) return {
					state: "failed",
					reason: "no such account"
				};
				const label = displayNameOf(target);
				await removeAccountCompletely(uid);
				return {
					state: "ok",
					reason: label
				};
			},
			/**
			* The card's counterpart to `/wb-account enable|disable`.
			*
			* Reversible, unlike {@link logout}: the credential file stays, so the
			* account keeps its tokens and only leaves selection. The catalog is
			* refreshed because disabling the account in use must drop the group
			* rather than leave it serving requests that will now fail.
			*/
			setAccountEnabled: async (uid, enabled) => {
				if (!(await listCredentials()).some((credential) => credential.uid === uid)) return {
					state: "failed",
					reason: "no such account"
				};
				await setAccountDisabled(uid, !enabled);
				await Promise.all(runtimes.map((runtime) => refreshCatalog(ctx, runtime, log, "login")));
				ctx.emit("llm/adapters-updated");
				await rebuildPoolState(true);
				return {
					state: "ok",
					reason: enabled ? "enabled" : "disabled"
				};
			},
			/**
			* The card's counterpart to hiding a model.
			*
			* The host owns both the catalog filter and the persisted rule, so the
			* picker and the checkbox cannot disagree. The loop's `runtime` is the
			* region this route serves; the body's region is checked rather than
			* trusted, since a route posting to the wrong region would hide the wrong
			* roster.
			*/
			setModelVisible: async (region, modelId, visible) => {
				if (region !== runtime.region) return {
					state: "failed",
					reason: `region mismatch: ${region}`
				};
				const next = new Set(runtime.catalog.hiddenModelIds());
				if (visible) next.delete(modelId);
				else next.add(modelId);
				const changed = runtime.catalog.setHiddenModels(next);
				await setRegionHiddenModels(runtime.region, [...next]);
				if (changed) runtime.invalidate();
				return {
					state: "ok",
					reason: visible ? "visible" : "hidden"
				};
			},
			/**
			* The card's counterpart to the maximum-context-window preference.
			*
			* One flag shared across regions; the host owns the catalog flag and the
			* persistence, so the picker and the checkbox cannot disagree. Invalidates
			* the adapter only when the flag actually changed.
			*/
			setMaximumContextWindow: async (enabled) => {
				await writeUseMaximumContextWindow(enabled);
				let changed = false;
				for (const region of runtimes) if (region.catalog.setUseMaximumContextWindow(enabled)) changed = true;
				if (changed) ctx.emit("llm/adapters-updated");
				return {
					state: "ok",
					reason: enabled ? "maximum" : "default"
				};
			},
			/**
			* The card's counterpart to P5.1: fetch one account's balance.
			*
			* Reads the stored credential by uid and asks the upstream for its
			* balance, returning it in `credits` for immediate display.
			*/
			refreshCredits: async (uid) => {
				const credential = (await listCredentials()).find((item) => item.uid === uid);
				if (credential === void 0) return {
					state: "failed",
					reason: "no such account"
				};
				try {
					const rt = runtimeForRegion(credential.region);
					const credits = await rt.client.fetchCredits(credential);
					rt.store.noteCredits?.(credential.uid, buildCreditSnapshot(credits, Date.now()));
					await rebuildPoolState(true);
					return {
						state: "ok",
						reason: "credits",
						credits
					};
				} catch (error) {
					return {
						state: "failed",
						reason: error instanceof Error ? error.message : String(error)
					};
				}
			},
			refreshAllCredits: async () => {
				await syncAllCredits();
				return {
					state: "ok",
					reason: "refreshed"
				};
			},
			setStrategy: async (strategy) => {
				await applyStrategy(strategy);
				return {
					state: "ok",
					reason: strategy,
					strategy
				};
			},
			setPinnedAccount: async (uid) => {
				if (uid !== null) {
					if (!(await listCredentials()).some((c) => c.uid === uid)) return {
						state: "failed",
						reason: "no such account"
					};
				}
				await applyPinnedAccount(uid);
				return {
					state: "ok",
					reason: uid ?? "auto",
					pinnedUid: uid
				};
			},
			clearCooldown: async (uid) => {
				await clearPoolCooldowns(uid);
				return {
					state: "ok",
					reason: uid === void 0 ? "cleared-all" : `cleared-${uid.slice(0, 8)}`
				};
			},
			setShowComposerButton: async (enabled) => {
				await applyShowComposerButton(enabled);
				return {
					state: "ok",
					reason: enabled ? "shown" : "hidden"
				};
			}
		}, controlKey);
	});
	ctx.effect(() => () => {
		stopped = true;
		clearTimeout(startupCreditTimer);
		for (const timer of timers) clearInterval(timer);
		for (const dispose of commandDisposers) dispose();
		for (const close of shims) close();
	});
	log(`loaded v${PLUGIN_VERSION} (DSH WorkBuddy Pro smart multi-account pool)`);
}
//#endregion
export { ALL_REGIONS, ALL_ROUTING_STRATEGIES, AUTOMATIC_PROBING_AUTHORIZED, COOLDOWN_STATE_FILENAME, CREDIT_FLAG_MEASURED, CREDIT_FLAG_UNLIMITED, Config, FALLBACK_WORKBUDDY_AI_MODELS, FALLBACK_WORKBUDDY_MODELS, HEALTH_CODE, LoginClient, LoginExpiredError, LoginPendingError, NotSignedInError, PLUGIN_VERSION, PROBE_EFFORT_CANDIDATES, WORKBUDDY_AI_CONTROL_PATH, WORKBUDDY_AI_PROVIDER, WORKBUDDY_CONTROL_KEY_HEADER, WORKBUDDY_CONTROL_PATH, WORKBUDDY_PROVIDER, WORKBUDDY_STATUS_PATH, WORKBUDDY_STREAM_IDLE_TIMEOUT_MS, WorkBuddyCatalog, WorkBuddyProbeService, WorkBuddyProbeStore, accountIdentityOf, aggregatePoolQuotaFast, aggregatePoolQuotaJs, apply, awaitPoolStateWrites, awaitScopedCooldownWrites, buildCreditSnapshot, buildSnapshot as buildDshGoSnapshot, buildView as buildDshGoView, chooseRotating, clearScopedCooldowns, computeAccountHealth, controlPathFor, createControlKey, createCredentialStore, createSseDoneTracker, createWorkBuddyAdapter, createWorkBuddyShim, credentialFromLogin, deriveId, deviceHeaders, displayNameOf, earliestReadyAtForRequest, effectiveCreditValue, fingerprintModel, inject, isBlockedForRequest, isNativeAccelActive, isRoutingStrategy, listCredentials, maskPhoneNumbers, msg, name, parseRegionInput, parseSseTelemetry, parseSseTelemetryJs, probeModel, providerIdFor, readCooldowns, readPoolConfig, readPoolState, readScopedCooldowns, regionEndpoints, regionOfDomain, registerDshGoPanel, requestId, resetNativeAccelCache, resolveHostLocale, scopeForKind, scoreCandidatesFast, scoreCandidatesJs, selectFromPool, summarizePool, updatePoolConfig, workBuddyControlHandler, workBuddyStatusHandler, workBuddyWebStatus, workbuddyProbePath, writeCooldown, writePoolState, writeScopedCooldown };
