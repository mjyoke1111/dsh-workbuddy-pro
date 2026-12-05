# Changelog

All notable changes to DSH WorkBuddy Pro are documented in this file.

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
