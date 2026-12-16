# Changelog

All notable changes to DSH WorkBuddy Pro are documented in this file.

## [0.2.6] - 2026-12-16

### Release
- Verified clean build, typecheck, and all 382 tests against DSH `0.3.0-rc.2` and `@earendil-works/pi-ai@1.10.0`, packaging all `wbpro-fast` and Ponytail reliability fixes into a tagged release for DSH / DSH Go `2.0`.

## [0.2.5] - 2026-12-15

### Added
- **Optional Rust N-API accelerator (`rust/wbpro-fast`)** with transparent pure-TypeScript fallback (`WBPRO_FORCE_JS=1`): zero-allocation multi-account candidate scoring (**2.75×** faster), single-pass SSE telemetry & usage parser (**5.03×** faster, ~650 MB/s), and Neumaier-compensated batch quota aggregation (**1.81×** faster).
- Reproducible benchmark script (`scripts/bench.mjs`) and Ponytail + Rust parity test suite (`tests/ponytail-and-rust.spec.ts`, raising suite to 382 passing tests).

### Fixed
- **Atomic RMW lock races**: moved full read-modify-write inside `withFileLock` for `writeScopedCooldown`/`clearScopedCooldowns`, `writeCooldown`/`clearCooldown`, and `updatePoolConfig`, eliminating concurrent lost updates.
- **Probe store persistence**: replaced fixed `.tmp` filename with unique PID + random-hex atomic temp files with failure cleanup.
- **Daemon memory bounds**: bounded session affinity LRU (`MAX_SESSION_AFFINITY_ENTRIES = 1024`) in `src/store.ts` and pruned stale UIDs from `accountStats` in `src/index.ts`.
- **Token refresh race**: fixed single-flight `refreshCredential` so a concurrent non-forced check never suppresses a `force: true` refresh on a revoked access token.
- **SSE streaming safety**: fixed split-chunk `[DONE]` detection via rolling tail tracker and added clean upstream stream destruction on client abort in `src/shim.ts`.
- **DSH 0.3.0-rc.2 typecheck & lockfile alignment**: aligned `@earendil-works/pi-ai` devDependency (`1.10.0`) and `pnpm-lock.yaml` so `pnpm install --frozen-lockfile` and `pnpm typecheck` pass cleanly.

## [0.2.2] - 2026-12-05

### Added
- Native DSH-Go console layout (`standard` / `compact`), accent color, and credit-chart display preferences persisted atomically in pool config.
- Interactive GitHub Pages homepage and DSH Format-1 Market Index (`docs/index.html` + `docs/market.json`).
- `SECURITY.md`, `CONTRIBUTING.md`, `THIRD_PARTY_NOTICES.md`, CodeQL security workflow, and Dependabot configuration.
- Complete visual brand kit (logo, banner, architecture poster, and action buttons).

### Fixed
- Restored standard SPDX `MIT` license detection on GitHub by moving extended upstream notices into `THIRD_PARTY_NOTICES.md`.
- Hardened CI workflow permissions and concurrency controls.

## [0.2.1] - 2026-12-05

### Added
- Custom plugin icon and responsive Web/Desktop Settings card.
- `github-actions[bot]` git identity for automated upstream sync commits.

## [0.2.0] - 2026-12-05

### Added
- Credit-pack expiry-aware routing (`expire-first`, `sequential`, `most-credits`, `round-robin`) with manual account pinning.
- Scoped cooldowns (`account`, `paid`, `model`) separating free-tier `x0.00` models from paid credit pools.
- Live `pool-state.json` telemetry, English and Simplified Chinese localization, and native DSH-Go View v2 console.
