# agy-pulse

[![CI](https://github.com/Aaron20231013/agy-pulse/actions/workflows/ci.yml/badge.svg)](https://github.com/Aaron20231013/agy-pulse/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/agy-pulse)](https://www.npmjs.com/package/agy-pulse)
![Node.js](https://img.shields.io/badge/node-%5E22.16%20%7C%7C%20%3E%3D24-339933)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-blue)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

**agy-pulse is a lightweight, zero-dependency Google Antigravity (`agy`) plugin — combining a KV-Cache guard, batched MCP server, and native Dynamic Island context window monitor to act as a low-overhead token saver.**

1. **Lightweight by design.** Zero third-party npm dependencies, pure Node.js built-ins (`node:sqlite`), pure native AppKit/WPF floating island (**0 WebKit XPC processes**), ~440 KB installed on disk, ~0.1% idle CPU, and optional `--no-sidecar` headless mode (~48.5 MB without island).
2. **Reduce tool output.** Batch searches, condense command results, and request outlines or code slices as needed. For large files and verbose logs, keep key results and show where to resume.
3. **Protect the cache.** Keep the session prefix stable, avoid redundant reads, and block isolated background wake-ups when a large session's cache is cold.
4. **Optional monitoring & safe updates.** The side pane and Dynamic Island show cache health, estimated costs, and on-demand GitHub Release updates. Run `npm run install:plugin -- --no-sidecar` for the core tools and hooks alone, or set `"islandAutoLaunch": false` to keep the side pane without auto-launching the island.

The dashboard estimates savings. Assessing net savings also requires counting plugin rules, tool definitions, follow-up reads after truncation, and retries. The [roadmap (Chinese)](./docs/TODO.md) prioritizes reducing these costs and the plugin's memory and CPU use.

## Preview

### Side Pane (Dark & Light · Instant `EN / 中` Switch)

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/images/pane-dark-en.jpg" alt="agy-pulse side pane dark theme (EN)" width="330" /><br />
      <sub>Dark Native Popover (EN)</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/images/pane-light-en.jpg" alt="agy-pulse side pane light theme (EN)" width="330" /><br />
      <sub>Light Native Popover (EN)</sub>
    </td>
  </tr>
</table>

### Frosted-Glass Dynamic Island (Collapsed Pill & Hover Multi-Session Card)

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/images/island-dark-collapsed.png" alt="Dark frosted-glass island collapsed" width="300" /><br /><br />
      <img src="./docs/images/island-dark-expanded.png" alt="Dark frosted-glass island expanded with session switcher" width="300" /><br />
      <sub>Dark Glass (HUDWindow)</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/images/island-light-collapsed.png" alt="Light frosted-glass island collapsed" width="300" /><br /><br />
      <img src="./docs/images/island-light-expanded.png" alt="Light frosted-glass island expanded with session switcher" width="300" /><br />
      <sub>Light Glass (Popover)</sub>
    </td>
  </tr>
</table>

## Highlights

- **Lightweight, Zero-Dependency Core**: pure ESM running on Node.js built-in `node:sqlite` (`^22.16.0 || >=24.0.0`) with ~440 KB installed disk footprint, `mtimeMs + size` incremental LRU caches, 256 KB chunked scanning, and 0 resident hook processes.
- **In-Panel & CLI Safe Updates**: click the version badge in the side pane (or run `npm run update:plugin` / `agy-pulse update --check`) to check official GitHub Releases and explicitly trigger a verified tarball update (URL allowlist, pre-extraction path-traversal & symlink rejection, manifest check, automatic 2-backup retention, and rollback). Never auto-applies updates silently.
- **Bilingual UI (`EN / 中`)**: instant English / Chinese switching from the side pane toolbar or the floating island context menu, synced across both windows and persisted in `~/.agy-pulse/config.json` (defaults to `"auto"` based on system locale).
- **Estimated API Spend & Plugin Savings (USD)**: sums per-turn API spend across the full session (including turns before `/compact`, mid-session model switches, and child subagents) and estimates how much `agy-pulse` itself saved vs. running without it (direct first-turn input trimmed + avoided repeated cache reads across remaining turns in the same window, without claiming baseline cloud cache discounts). Known models resolve from the built-in pricing table with zero network delay; unrecognized new models trigger a non-blocking remote pricing lookup cached in `~/.agy-pulse/pricing-cache.json` (or override via `modelPricing` in `config.json`).
- **Interactive 20-Turn Cache Spectrum**: click any bar in the side pane to inspect step index, model, hit rate, idle gap, cached/uncached split, and exact bust attribution (`ttl_expired`, `model_switch`, `prefix_change`, `upstream_miss`, `context_reset`).
- **Stable Multi-Session Following & Quick Switcher**: the floating island follows only genuine human-initiated activity (latest user message, side-pane activation, or manual selection) so parallel background tool loops never hijack the pill, and surfaces recent active sessions for one-click switching (hover card + context menu on both macOS and Windows).
- **Native Cross-Platform Dynamic Island**:
  - **macOS**: sleek `278×34` non-activating floating `NSPanel` built with pure native AppKit (`NSVisualEffectView` + `NSBox`/`NSTextField`/`NSMenu`, zero `WKWebView`/WebKit XPC processes) with an exact rounded `maskImage` (zero corner artifacts), native `NSTrackingArea` hover auto-collapse, event-driven Antigravity-only visibility, PID-verified single-instance locking, and smooth drag persistence.
  - **Windows**: non-activating (`WS_EX_NOACTIVATE`) translucent WPF pill bar (`286px`) with single-instance `Mutex` handoff, full dark/light/system-auto themes, idle-pause when hidden, multi-monitor drag persistence, hover detail drawer, and bilingual right-click controls.
- **4 Eager Batched MCP Tools (`pulse`)**:
  - `batch_search` — batch text/regex/glob/hardened read-only git searches (`rg` accelerated with pure-Node fallback and `sensitiveFileGuard` filtering)
  - `read_slices` — cached symbol outlines and targeted multi-range reads. Clipped sections show the next requested line near the top.
  - `apply_edits` — atomic multi-file edits with `dryRun` and `bestEffort`. Each hunk requires string `target` and `replacement` fields. Use `replacement: ""` to delete text. Untouched line endings stay intact. A write failure triggers rollback. A failed post-write `verify` leaves the edits on disk and reports the file count.
  - `run_checks` — concurrent shell checks with a summary of passes, failures and timeouts. Windows child processes use UTF-8 and report both PowerShell errors and native exit codes.
- **Output budgets** — Single searches and checks default to 8,800 bytes and single reads to 9,800 bytes. Automatic batches stop at 10,000 bytes. Explicit `maxChars` accepts 512–16,000 UTF-8 bytes. Larger results may trigger host truncation. Logs distinguish plugin clipping (`tool_call.truncated`), exceeding the automatic cap (`exceedsAutoBudget`) and new host notices observed across all tools after the initial transcript sync (`host_output_truncated`).
- **Read coverage and savings** — The 45 KiB page budget includes line numbers. Only complete lines count toward deduplication. If a scan times out or the file changes, large and noisy files still enforce the requested line limit. Unmeasured ranges contribute no coverage or savings. For very long lines, reuse the same range with the host-provided `ByteOffset`. Read budgets track cumulative output per session, compaction window and file version, even after a slice exhausts its savings. SQLite schema 3 preserves earlier events as history and starts fresh budgets for new reads.
- **Hardened Local Security**:
  - Loopback-only HTTP bridge & standalone preview enforcing `Host`/`Origin`/`Sec-Fetch-Site`, constant-time token comparison, and JSON `Content-Type` checks; desktop islands verify loopback bridge URLs and single-instance ownership.
  - Read-only git searches disable `core.fsmonitor`/`core.hooksPath`/`diff.external` and block `--no-index`/`--git-dir`/`--config`; remote pricing fetches block private/metadata IPs and redirects with streaming size caps.
  - Built-in secret redaction (API keys, private keys, JWT, Bearer/URL credentials), symlink & Windows NTFS ADS sensitive-file checks, conversation ID / UNC path traversal guards, and safe installer directory assertions with Windows in-place update fallback.

## Quick Start

### Requirements

- Google Antigravity
- Node.js `^22.16.0 || >=24.0.0` (Node `24.x` recommended)
- Optional: `ripgrep` (`rg`) for faster `batch_search` (falls back to pure Node automatically)

### Install via npm (Recommended)

```bash
npx -y agy-pulse@latest install
npx -y agy-pulse@latest doctor
```

Or install from a local git clone:

```bash
git clone https://github.com/Aaron20231013/agy-pulse.git
cd agy-pulse
npm run install:plugin
npm run doctor
```

Restart Google Antigravity after installation. Open the **agy-pulse** side pane in the auxiliary pane, or monitor context and KV-cache status directly from the floating Dynamic Island.

- **Linux / headless `antigravity-cli`**: `install` automatically skips the UI sidecar and Dynamic Island scripts on Linux (`islandAutoLaunch: false`), and auto-detects `~/.gemini/antigravity-cli` when `~/.gemini/antigravity` is absent. Pass `--with-sidecar` on Linux desktop IDE to include the web side pane, or `--no-sidecar` on macOS/Windows for headless CLI mode (`npx -y agy-pulse@latest install --no-sidecar`).
- **CLI diagnostics (headless SSH)**: run `npx -y agy-pulse@latest stats [--recent 30] [--days N] [--json]` for guardrails/cache/savings summaries, or `npx -y agy-pulse@latest logs [--tail 40] [--level warn|error] [--comp hook|mcp|cli]` to inspect `~/.agy-pulse/logs/runtime.jsonl`.

### Update

- **In the side pane**: click the version badge (e.g. `v1.5`) in the header to check for the latest GitHub Release and click **Update** when available, then restart Google Antigravity.
- **Via npm / CLI (one command, no git repo required)**:
  ```bash
  npx -y agy-pulse@latest install
  ```
- **From a local git checkout**:
  ```bash
  cd agy-pulse
  git pull
  npm run install:plugin
  npm run doctor
  ```

Updates keep existing `~/.agy-pulse/config.json` and `pulse.db` intact and back up the previous plugin directory (retaining the latest 2 backups). Restart Google Antigravity after updating.

### Uninstall

```bash
npx -y agy-pulse@latest uninstall
# Also remove ~/.agy-pulse config & SQLite database:
npx -y agy-pulse@latest uninstall --purge
```

## Configuration

Runtime data, SQLite state (`pulse.db`), redacted logs (`logs/runtime.jsonl`), and config (`config.json`) live under `~/.agy-pulse/`.

Example `~/.agy-pulse/config.json`:

```json
{
  "locale": "auto",
  "themeMode": "dark",
  "islandAutoLaunch": true,
  "islandHostOnly": true,
  "cacheTtlSec": null,
  "sensitiveFileGuard": "off",
  "idleWakeupGuard": "block"
}
```

| Key | Default | Description |
| --- | --- | --- |
| `locale` | `"auto"` | UI language for side pane & floating island: `"auto"`, `"en"`, or `"zh"`. |
| `themeMode` | `"dark"` | Frosted glass theme: `"dark"`, `"light"`, or `"auto"`. |
| `islandAutoLaunch` | `true` | Auto-launch native floating Dynamic Island with the sidecar. |
| `islandHostOnly` | `true` | Show the floating island only while Google Antigravity is frontmost. |
| `cacheTtlSec` | `null` | Fixed TTL in seconds (`>=30`), or `null` for automatic estimation (default baseline `900s` / 15 min, auto-calibrated from observed cache hits/misses, including `cr === 0` evictions after `>= 4 min` exceeding observed warm gaps). |
| `diagLog` | `true` | Write redacted JSONL diagnostic logs (`~/.agy-pulse/logs/runtime.jsonl`, auto-rotated at 2 MB) covering hook guardrails, CLI compaction, MCP calls, pricing fetches, and island session switches. |
| `pricingAutoFetch` | `true` | Auto-fetch latest official/LiteLLM pricing JSON in the background when encountering an unrecognized model (`~/.agy-pulse/pricing-cache.json`). |
| `updateAutoCheck` | `true` | Non-blocking daily check (24h cache in `~/.agy-pulse/update-cache.json`) for newer GitHub Releases to light up the side-pane version badge; never auto-installs without explicit click. |
| `modelPricing` | `{}` | Optional per-model USD/1M token overrides (`{ "model-key": { "in": 3, "out": 15, "cacheRead": 0.15 } }`). |
| `modelWindows` | `{}` | Optional per-model context window overrides (numeric shorthand or `{ windowTokens, warnTokens, criticalTokens, defaultTtlSec }`); unknown/legacy models default to an estimated `512k` window. |
| `sensitiveFileGuard` | `"off"` | Protection on `.env` / private keys / credential paths across `read_file`, shell dumps, and MCP tools (symlink & NTFS ADS aware): `"off"`, `"warn"`, or `"deny"`. |
| `idleWakeupGuard` | `"block"` | Guard against isolated cold-cache system idle notices at `>=120k` tokens (never blocks subagent replies or background task completions): `"off"`, `"warn"`, or `"block"`. |

Scalar keys can also be overridden via `AGY_PULSE_*` environment variables (object/array keys such as `modelPricing`, `modelWindows`, `exemptExtensions`, and `exemptPaths` are configured via `config.json`; see [`src/core/config.mjs`](./src/core/config.mjs)).

## Resource Footprint

Measured on macOS Apple Silicon (`arm64`, Node `v24.18.0`, active Antigravity session) with `mtimeMs + size` incremental LRU caches, 256 KB chunked UTF-8 transcript scanning, 1 MB SQLite page-cache caps, adaptive polling, and the pure native AppKit island:

| Component | Process | Physical Footprint | Avg / Idle CPU | Notes |
| --- | --- | --- | --- | --- |
| Dashboard Sidecar | `Antigravity Helper ... server.mjs` | **~32 MB** (peak 40 MB) | ~0.5% / 0.0% | Bare Antigravity sidecar baseline is ~27 MB; incremental `agy-pulse` overhead is ~5 MB |
| macOS Dynamic Island | `osascript ... island-mac.js` | **~41 MB** (active RSS ~33 MB) | ~0.6% / 0.1% | Pure AppKit (**0 WebKit XPC processes**); pauses polling when hidden; **0 MB** if disabled |
| MCP Server | `node .../src/mcp/server.mjs` | **~16.6 MB** | ~0.04% / 0.0% | Node.js runtime baseline; active only during tool calls |
| Lifecycle Hooks | `PreInvocation` / `PreToolUse` / `PostToolUse` / `SessionStart` | **0 MB resident** | Event-driven | Ephemeral short-lived Node processes (tens of ms per event) |
| **Total Resident** | — | **~89 MB** (**~48.5 MB** without island) | **~1.1%** avg / **~0.1%** idle | Down from ~226 MB / ~5.5% CPU prior to incremental caching and WebKit removal |

- **Disk**: installed plugin **~440 KB** (`~/.gemini/config/plugins/agy-pulse`); runtime SQLite (`pulse.db` + WAL) **~800 KB** (daily auto-prune for stale read cache); diagnostic log auto-rotated at 2 MB.

## Project Layout

```text
agy-pulse/
├── plugin.json / hooks.json / mcp_config.json   # Antigravity plugin manifests
├── rules/AGENTS.md                              # Concise tool-routing & cache hygiene rules
├── src/
│   ├── cli/                                     # Local installer, uninstaller, doctor, stats & logs
│   ├── core/                                    # Config, SQLite state, cache analyzer, hybrid pricing, outline, diff, CLI rules, security
│   ├── hooks/                                   # SessionStart, PreToolUse, PostToolUse, PreInvocation, CLI filter
│   └── mcp/                                     # Zero-dependency stdio MCP server + 4 batched tools
├── sidecars/dashboard/                          # Sidecar HTTP/SDK controller, bilingual UI, macOS JXA & Windows WPF islands
├── docs/images/                                 # README screenshots (excluded from local plugin install)
└── tests/*.test.mjs                             # Isolated unit & integration test suites
```

## Development & Testing

```bash
npm test
npm run doctor
```

Standalone browser preview (without launching Antigravity):

```bash
node sidecars/dashboard/server.mjs --standalone --no-island
```

## License & Security

[MIT](./LICENSE) · [Security Policy](./SECURITY.md)
