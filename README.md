<p align="center">
  <img src="docs/assets/banner.png" alt="DSH WorkBuddy Pro" width="100%">
</p>

<p align="center">
  <img src="docs/assets/logo.svg" alt="DSH WorkBuddy Pro logo" width="64" height="64">
</p>

<p align="center">
  <a href="https://mjyoke1111.github.io/dsh-workbuddy-pro/"><img src="docs/assets/btn-homepage.svg" alt="Live Homepage"></a>
  <a href="#installation"><img src="docs/assets/btn-install.svg" alt="Quick Install"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/releases"><img src="https://img.shields.io/github/downloads/mjyoke1111/dsh-workbuddy-pro/total?style=for-the-badge&color=22C55E&label=Total%20Downloads" alt="Total Downloads"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/releases/latest"><img src="docs/assets/btn-releases.svg" alt="Releases"></a>
  <a href="CHANGELOG.md"><img src="docs/assets/btn-changelog.svg" alt="Changelog"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> · <a href="https://mjyoke1111.github.io/dsh-workbuddy-pro/">Interactive Homepage</a>
</p>

<p align="center">
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/actions/workflows/ci.yml"><img src="https://github.com/mjyoke1111/dsh-workbuddy-pro/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/actions/workflows/codeql.yml"><img src="https://github.com/mjyoke1111/dsh-workbuddy-pro/actions/workflows/codeql.yml/badge.svg" alt="CodeQL"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/releases/latest"><img src="https://img.shields.io/github/v/release/mjyoke1111/dsh-workbuddy-pro?style=flat-square&color=10b981" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-151b26?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/stargazers"><img src="https://img.shields.io/github/stars/mjyoke1111/dsh-workbuddy-pro?style=for-the-badge&color=FBBF24&label=Stars" alt="GitHub Stars"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/network/members"><img src="https://img.shields.io/github/forks/mjyoke1111/dsh-workbuddy-pro?style=for-the-badge&color=38BDF8&label=Forks" alt="GitHub Forks"></a>
  <a href="https://buymeacoffee.com/mjyoke1111"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Support-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=071222&labelColor=0B192E" alt="Buy Me a Coffee"></a>
</p>

# DSH WorkBuddy Pro

**Smart multi-account WorkBuddy / CodeBuddy provider for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness): Desktop, `dsh web`, CLI/headless, and DSH-Go.**

Pure OAuth device-code login for both **Global (`workbuddy.ai`)** and **China (`codebuddy.cn` / `workbuddy.cn`)** accounts, upgraded with credit and expiry-aware routing, scoped cooldowns, live pool telemetry, batch auto-polling login, English + Simplified Chinese localization, and an optional native **DSH-Go mobile console**.

<p align="center">
  <img src="docs/assets/poster.png" alt="DSH WorkBuddy Pro architecture overview" width="100%">
</p>

## Works Everywhere DSH Runs

`dsh-workbuddy-pro` is a standard DSH bundle plugin. The DSH-Go console is strictly optional (`ctx.inject(['dshGo'], ...)`) and never required by Desktop, Web, or CLI profiles:

| Host / Client | Support | What You Get |
|---|---|---|
| **DSH Desktop** (macOS / Windows / Linux) | Full | Smart multi-account pool, Settings card (pool banner, strategy/pin dropdowns, accounts, models, credits), composer reasoning-level probe, slash commands |
| **`dsh web`** (Browser / Server) | Full | Same full React Settings card, smart pool routing, auto-polling OAuth login, slash commands |
| **`dsh` CLI / Headless** | Full | Pure host runtime with zero UI dependencies  -  smart routing, scoped cooldowns, `/wb-*` slash commands, live `pool-state.json` |
| **DSH-Go Mobile (`>=1.3.0`)** | Full Native | Native View v2 pool console (`WorkBuddy Pro`), optional toggleable `WB Pro` composer button, native plugin settings form |

## Why DSH WorkBuddy Pro?

Built on top of [`molly-ovo/dsh-workbuddy-oauth`](https://github.com/molly-ovo/dsh-workbuddy-oauth) (MIT) and **automatically synced** with upstream gateway & `pi-ai` fixes via GitHub Actions, WorkBuddy Pro solves the real bottlenecks of running a multi-account WorkBuddy pool:

| Capability | `dsh-workbuddy-oauth` (upstream) | **DSH WorkBuddy Pro** |
|---|---|---|
| **Multi-account routing** | Blind round-robin; reactive only | **4 strategies**: `expire-first` (drains expiring promo packs first), `sequential`, `most-credits`, `round-robin` + manual pin |
| **Credit & pack expiry sync** | Manual per-card query only | **Startup + periodic + post-turn** balance sync with **pack expiry parsing** (`DeductionEndTime` / `CycleEndTime`) & unlimited enterprise support |
| **Free vs. Paid isolation** | `14018` (no credits) blocks free models too; `6004` daily window blocks paid models too | **Scoped cooldowns** (`account` / `paid` / `model`); routes `x0.00` free models (e.g. `hy4flash-free`) to zero-credit accounts first |
| **Daily window `resetAt` & fail-fast** | Generic 60s park | Honours exact `resetAt` instant (up to 26h) and fails fast per model tier when the pool is parked |
| **Live pool visibility** | Cannot see active account or cooldown reasons | Live `pool-state.json` + enriched Web card & `/wb-status`: usable vs locked credits, active account, health pills (`READY` / `LOW` / `EMPTY` / `11140` / `COOL`), 1-click Unpark |
| **DSH-Go Mobile Console** | Web-only | **Native DSH-Go View v2 panel** + toggleable `WB Pro` composer button with capacity rings, fuel bars, 1-tap strategy/account switchers & click-to-add login |
| **Multi-account login UX** | Hardcodes `cn` default, manual confirm click | Defaults to `global`, honours configured region, **auto-polls** browser approval, batch links (`/wb-login global 2`) |
| **Multilingual (EN + 中文)** | Chinese-only CLI/docs/errors | **Full EN + 中文 support** across Web UI, DSH-Go console, CLI commands, docs, and localized upstream error extraction (`locale: auto \| en \| zh`, English default) |
| **Upstream freshness** | Manual upgrades | **Auto-sync CI** checks upstream every 6h, runs full tests, rebuilds `lib/`, and publishes verified Releases |

> **Honest note on credits:** WorkBuddy credits are account-bound upstream  -  no plugin can merge two accounts' credits into one request. WorkBuddy Pro maximizes your pool by draining expiring packs first, steering free models to zero-credit accounts, isolating restricted/empty accounts, and failing over cleanly before any bytes stream.

## Installation

Requires **Node.js `^22.19.0 || >=24.0.0`**, **DSH `>=0.2.2-rc.1`**, and `pnpm` on `PATH`.

### From GitHub (Recommended)

```sh
# Web / Desktop / DSH-Go profile
dsh plugin --profile web add github:mjyoke1111/dsh-workbuddy-pro

# Or headless / CLI profile
dsh plugin add github:mjyoke1111/dsh-workbuddy-pro
```

Prebuilt `lib/` is committed to this repository  -  no local build step needed.

### Zero-ReLogin Migration from `dsh-workbuddy-oauth`

WorkBuddy Pro shares the existing `$DSH_HOME/workbuddy-oauth/accounts/` credential directory (and stores its Pro config/telemetry alongside in additive files). Every account you already signed into works immediately with **no re-login**.

You can install `dsh-workbuddy-pro` side-by-side with `dsh-workbuddy-oauth` to compare them first:
- Distinct provider IDs: `workbuddy-pro` (China) & `workbuddy-pro-ai` (Global)
- Distinct web routes: `/plugins/dsh-workbuddy-pro/*`
- Safe command coexistence: if another plugin already claimed `/wb-*`, WorkBuddy Pro automatically falls back to `/wbp-*` without crashing.

When ready to switch completely:

```sh
dsh plugin --profile web remove dsh-workbuddy-oauth
```

### Upgrading

```sh
dsh plugin --profile web add github:mjyoke1111/dsh-workbuddy-pro
```

## Configuration

All options work in **DSH-Go Plugin Settings** (*Settings → Plugins → DSH WorkBuddy Pro → Settings*), **DSH Web / Desktop**, and `cordis.yml`:

| Option | Type | Default | Description |
|---|---|---|---|
| `region` | `'global' \| 'cn'` | `'global'` | Default region when `/wb-login` is run without an explicit region argument |
| `locale` | `'auto' \| 'en' \| 'zh'` | `'auto'` | Host CLI & DSH-Go console language (`auto` follows system/app locale, defaulting to English) |
| `showComposerButton` | `boolean` | `true` | Show or hide the `WB Pro` quick-launch button above the chat composer in DSH-Go |
| `appVersion` | `string` | `''` | Optional desktop app version for outbound User-Agent (empty uses built-in default) |
| `cliVersion` | `string` | `''` | Optional CLI version token for outbound User-Agent (empty omits `CLI/…`) |

### Toggling the `WB Pro` Composer Button in DSH-Go

You can turn the `WB Pro` composer button ON or OFF anytime from **any** of these places  -  even while hidden, the full **WorkBuddy Pro** console stays accessible under **Features** and **Chat Details → Plugins**:

1. **DSH-Go Plugin Settings (all devices):** *Settings → Plugins → DSH WorkBuddy Pro → Settings → `showComposerButton`*
2. **Inside the WorkBuddy Pro Console (instant, no reload):** toggle *Show "WB Pro" composer button*
3. **DSH Web / Desktop Settings (instant, no reload):** *Settings → WorkBuddy Pro → Show "WB Pro" quick button in DSH-Go*
4. **DSH-Go Per-Device Surface Switch:** *Settings → Plugins → DSH WorkBuddy Pro → Composer buttons*

## Routing Strategies

Switch anytime via `/wb-mode <strategy>`, the Web/Desktop Settings banner, or the DSH-Go console:

- **`expire-first`** *(default)*  -  Drains funded accounts whose credit packs expire soonest (e.g., 14-day promo grants before 6-month packs), rotating evenly among packs expiring on the same day.
- **`sequential`**  -  Deterministic single-account drain: keeps traffic on one healthy funded account until depleted or cooled, maximizing prompt-cache locality.
- **`most-credits`**  -  Prefers the highest remaining credit balance (unlimited accounts first), ideal for high-multiplier models.
- **`round-robin`**  -  Spreads requests evenly across all funded accounts, ideal for concurrent subagent swarms.
- **Manual Pin (`/wb-use <uid>`)**  -  Locks traffic to a specific account while it is ready, still failing over automatically if it hits a cooldown or credit wall.
- **Automatic Free-Model Routing (`x0.00`)**  -  Requests to free models like `hy4flash-free` automatically prefer healthy **zero-credit** accounts first so funded accounts stay cool and untouched.

## Slash Commands

| Command | Description |
|---|---|
| `/wb-login [cn \| global] [1-5]` | Sign in 1–5 accounts; generates clickable OAuth link(s) with background auto-polling |
| `/wb-status` | Live pool overview: usable/locked credits, active account, strategy, pack expiries & cooldown countdowns |
| `/wb-mode [expire-first \| sequential \| most-credits \| round-robin]` | View or switch pool routing strategy |
| `/wb-use [uid-prefix \| auto]` | Pin a specific active account or return to Auto Pool |
| `/wb-unpark [uid-prefix \| all]` | Clear active cooldowns immediately |
| `/wb-credits` | Force a live credit & pack-expiry sync across all accounts |
| `/wb-account [enable \| disable] [uid-prefix]` | Enable or disable an account without deleting credentials |
| `/wb-logout [uid-prefix]` | Remove a stored credential and purge all local state for that account |

## Native DSH-Go Mobile Console

On **DSH-Go (`>=1.3.0`)**, tap the **WB Pro** button above the composer (if enabled) or open **WorkBuddy Pro** from **Features** or **Chat Details → Plugins**:

- **Pool Capacity Rings:** Usable credits vs total pack capacity + Ready account ratio + next pack expiry.
- **One-Tap Switchers:** Change routing strategy (`Expire` / `Seq` / `Most` / `RR`) or pin an active account (`Auto Pool` or any enabled account).
- **Account Fuel Cards:** Health badges (`READY`, `LOW`, `EMPTY`, `COOL`, `11140`, `OFF`), credit bars, pack expiry dates, and scoped cooldown timers.
- **Composer Button Toggle:** Turn the `WB Pro` quick-launch pill ON/OFF right from the console.
- **Quick Actions:** Refresh All Credits, Clear All Cooldowns, and **Add Account (Global / China)**  -  opens the official login URL and automatically adds the account once approved.

## Automated Upstream Sync

This repository runs [`.github/workflows/sync-upstream.yml`](.github/workflows/sync-upstream.yml) every 6 hours:
1. Fetches new commits from [`molly-ovo/dsh-workbuddy-oauth`](https://github.com/molly-ovo/dsh-workbuddy-oauth).
2. Merges upstream gateway/protocol updates cleanly while regenerating `lib/`.
3. Runs `pnpm typecheck`, the full Vitest suite, and `pnpm build`.
4. Only when **100% green**, bumps the patch version, pushes `main`, and publishes a new GitHub Release.
5. If a source conflict or test failure ever occurs, `main` is never touched and a diagnostic Issue is opened automatically.

## Native Rust Accelerator (`rust/wbpro-fast`) & Reliability Audit

`dsh-workbuddy-pro` ships an optional Rust N-API accelerator (`rust/wbpro-fast`, release LTO build: `opt-level = 3`, `lto = "fat"`, `codegen-units = 1`, `strip = "symbols"`) with a transparent, bit-compatible pure-TypeScript fallback (`WBPRO_FORCE_JS=1`):

- **Zero-allocation candidate scoring (`scoreCandidatesFast`)**: Evaluates credit-pack expiry buckets, scoped cooldowns, free-vs-paid tiers, and pin precedence over zero-copy typed arrays without per-call heap allocations.
- **Single-pass SSE chunk & usage telemetry parser (`parseSseTelemetry`)**: Scans raw SSE `Buffer`s in a single linear byte pass (~650 MB/s), extracting `prompt_tokens`, `completion_tokens`, `reasoning_tokens`, `cached_tokens`, `finish_reason`, `model`, error frames, and `[DONE]`.
- **Neumaier-compensated batch quota aggregation (`aggregatePoolQuotaFast`)**: Summarizes usable vs locked credits, unlimited accounts, soonest pack expiry, and soonest cooldown recovery across large pools.
- **Reliability & concurrency audit fixes**:
  - Full read-modify-write file locking inside `withFileLock` for `scoped-cooldowns.json`, `cooldowns.json`, and `pool-config.json` (eliminates concurrent lost updates).
  - Unique PID+random temp filenames in `WorkBuddyProbeStore.persist()` with orphan cleanup on failure.
  - Bounded LRU `session affinity` map (`MAX_SESSION_AFFINITY_ENTRIES = 1024`) and live-credential `accountStats` pruning to guarantee O(1)-bounded daemon memory.
  - Single-flight `refreshCredential` race fix so a concurrent non-forced check never suppresses a `force: true` refresh for a revoked access token.
  - Split-chunk-safe SSE `[DONE]` tracker and client-abort upstream stream teardown in `src/shim.ts`.

### Reproducible Benchmark (`pnpm run bench`)

Measured on Linux x86_64 (Node 22, Rust `rustc 1.100.1` release LTO build, median of 9–11 runs):

| Workload | Pure TS (Before) | Rust N-API (After) | Speedup |
| --- | ---: | ---: | ---: |
| Candidate scoring (2,000 accts × 500 routes, `expire-first`) | 28.09 ms | **10.23 ms** | **2.75×** |
| SSE telemetry & usage parse (5,000 events, 0.90 MB) | 6.95 ms | **1.38 ms** | **5.03×** |
| Batch pool quota aggregation (50,000 accounts, Neumaier) | 0.48 ms | **0.26 ms** | **1.81×** |

Build the optional native addon locally (transparently falls back to pure TS if omitted):

```sh
pnpm run build:rust
pnpm test        # 382 tests with Rust N-API active
pnpm run test:js # 382 tests verifying pure-TS fallback parity
pnpm run bench   # reproduces benchmark table above
```

## Security & Privacy

- Loopback shim binds `127.0.0.1` only, enforces loopback `Host`/`Origin` + per-process random bearer secret.
- Credentials stored one file per account (`0600`) with atomic writes and cross-process file locks.
- `pool-state.json` never writes tokens, refresh tokens, or conversation text.
- Deterministic per-UID device fingerprints (`wb2a` derivation) keep accounts isolated and stable across restarts.

## Credits & Attribution

**MIT License**  -  see [LICENSE](LICENSE).

DSH WorkBuddy Pro stands on the shoulders of the open-source DSH and WorkBuddy community. Full credit goes to these upstream projects and authors:

| Project | Author(s) | License | Contribution / What We Build Upon |
|---|---|---|---|
| [`molly-ovo/dsh-workbuddy-oauth`](https://github.com/molly-ovo/dsh-workbuddy-oauth) | molly-ovo | MIT | Upstream OAuth provider base continuously tracked and auto-synced by this repository |
| [`corrinehu/dsh-workbuddy-connect`](https://github.com/corrinehu/dsh-workbuddy-connect) | Corrine Hu | MIT | Core `dsh-llm` adapter, loopback shim, upstream client, settings card & reasoning probe architecture |
| [`CARVIN94/dsh-router-codebuddy`](https://github.com/CARVIN94/dsh-router-codebuddy) | CARVIN | MIT | CN gateway content fingerprint rewrite table (`src/channel-rewrite.ts`) |
| `workbuddy2api` *(archived/removed upstream)* | Sliverkiss | MIT | Original WorkBuddy OAuth device-code exchange, refresh flow & device fingerprint derivation |
| `workbuddy2api-hub` | ardeyouxipianyi | MIT | Upstream OAuth / gateway interoperability research |
| `workbuddy2api-panel` | Sliverkiss, linguo2625469 | MIT | Multi-account management & credit billing API conventions |
| [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) & DSH-Go | DeepSeek AI / DSH Community |  -  | Cordis host runtime, `dsh-llm` provider seam, and DSH-Go View v2 native plugin protocol |

## Support

<p align="center">
  If <strong>DSH WorkBuddy Pro</strong> saves you time, consider supporting ongoing development:
</p>
<p align="center">
  <a href="https://buymeacoffee.com/mjyoke1111" target="_blank" rel="noopener noreferrer">
    <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="48">
  </a>
</p>
