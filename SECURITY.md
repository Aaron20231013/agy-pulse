# Security Policy

## Supported Versions

Only the latest `1.x` release line is actively supported with security fixes.

| Version | Supported |
| --- | --- |
| `1.5.x` (latest) | Yes |
| `< 1.5.0` | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, use GitHub's **Private Vulnerability Reporting** feature on this repository:

- Open the **Security** tab -> **Advisories** -> **Report a vulnerability** (https://github.com/Aaron20231013/agy-pulse/security/advisories/new).

Please include:

- Affected `agy-pulse` version (`agy-pulse doctor`), OS, and Node.js version.
- Minimal reproduction steps and impact description.
- No personal API keys, session transcripts, or private credentials.

## Security Boundaries

`agy-pulse` is designed as a local-only, zero-dependency plugin:

- **Loopback-only local bridges**: Dashboard HTTP bridge and standalone preview bind to loopback and validate `Host`, `Origin`, `Sec-Fetch-Site`, `Content-Type`, and constant-time session tokens.
- **Explicit, verified updates**: Update checks and downloads only contact strict allowlisted GitHub HTTPS hosts with streaming size caps, pre-extraction path-traversal and symlink rejection, manifest verification, and automatic rollback. Updates are never applied silently.
- **Hardened local tooling**: Read-only `git` queries disable hooks/fsmonitor/external diff and block high-risk flags; built-in redaction filters secrets, tokens, private keys, and sensitive paths.
