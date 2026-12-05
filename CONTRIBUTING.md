# Contributing to DSH WorkBuddy Pro

## Development Setup

Requirements: Node.js `^22.19.0 || >=24.0.0` and `pnpm`.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

## Pull Request Checklist

1. Run `pnpm typecheck`, `pnpm test`, and `pnpm build` locally before opening a PR.
2. Keep prebuilt `lib/` artifacts in sync with `src/` (enforced in CI via `git diff --exit-code lib/`).
3. Add or update unit tests in `tests/` for routing, cooldown, locale, or control-route changes.
4. Keep credentials, tokens, account IDs, and local session captures out of commits.
