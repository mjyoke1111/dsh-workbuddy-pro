# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| 0.2.x | Yes |
| < 0.2.0 | No |

## Security Architecture

- Local status and control routes validate loopback `Host` and `Origin` headers to prevent DNS rebinding.
- State-changing control calls require a per-process 32-byte random header token compared in constant time.
- OAuth tokens and account state stay strictly local inside `$DSH_HOME/workbuddy-oauth/` and are never sent to third-party servers.
- CI runs automated TypeScript typechecks, Vitest regression suites, bundle parity checks, and CodeQL static analysis.

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories at:
https://github.com/mjyoke1111/dsh-workbuddy-pro/security/advisories/new

Do not open public issues for credential handling, auth bypass, or remote execution flaws.
