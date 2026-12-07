# agy-pulse

**English** | [简体中文](./README.zh-CN.md)

**Zero-dependency KV-Cache guard, batched MCP toolkit, and native frosted-glass Dynamic Island monitor for Google Antigravity.**

`agy-pulse` is a clean-room, open-source Antigravity plugin designed around three principles:

1. **Preserve Prompt / KV-Cache Hit Rates** — keeps session prefixes deterministic, blocks isolated cold-cache idle wake-ups at high context, and warns against multimodal cache busting in long main sessions.
2. **Stop Context Bloat Before It Enters the Window** — compacts verbose CLI output (`git diff`, test runners, builds), blocks blind reads on huge or generated files while returning free symbol outlines, deduplicates unchanged re-reads, and serves compact unified diffs when a previously read file changes.
3. **Make Cache Health & API Cost Visible at a Glance** — pairs a dark/light native popover side pane (with a two-row header toolbar, instant `EN / 中` language switch, live session API spend & savings in USD, and an interactive 20-turn cache hit spectrum) with a native macOS frosted-glass Dynamic Island (`NSVisualEffectView`) and Windows WPF floating bar.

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

- **Zero Third-Party Dependencies**: pure ESM running on Node.js built-in `node:sqlite` (`^22.16.0 || >=24.0.0`).
- **Bilingual UI (`EN / 中`)**: instant English / Chinese switching from the side pane toolbar or the floating island context menu, synced across both windows and persisted in `~/.agy-pulse/config.json` (defaults to `"auto"` based on system locale).
- **Estimated API Spend & Plugin Savings (USD)**: sums per-turn API spend across the full session (including turns before `/compact`, mid-session model switches, and child subagents) and estimates how much `agy-pulse` itself saved vs. running without it (direct first-turn input trimmed + avoided repeated cache reads across remaining turns in the same window, without claiming baseline cloud cache discounts). Known models resolve from the built-in pricing table with zero network delay; unrecognized new models trigger a non-blocking remote pricing lookup cached in `~/.agy-pulse/pricing-cache.json` (or override via `modelPricing` in `config.json`).
- **Interactive 20-Turn Cache Spectrum**: click any bar in the side pane to inspect step index, model, hit rate, idle gap, cached/uncached split, and exact bust attribution (`ttl_expired`, `model_switch`, `prefix_change`, `context_reset`).
- **Stable Multi-Session Following & Quick Switcher**: the floating island follows only genuine human-initiated activity (latest user message, side-pane activation, or manual selection) so parallel background tool loops never hijack the pill, and surfaces recent active sessions directly inside the hover card and context menu for one-click switching.
- **Native Cross-Platform Dynamic Island**:
  - **macOS**: sleek `278×34` non-activating floating `NSPanel` built with pure native AppKit (`NSVisualEffectView` + `NSBox`/`NSTextField`/`NSMenu`, zero `WKWebView`/WebKit XPC processes) with an exact rounded `maskImage` (zero corner artifacts), native `NSTrackingArea` hover auto-collapse, event-driven Antigravity-only visibility, and smooth drag persistence.
  - **Windows**: translucent WPF pill bar (`296px`) with hover detail drawer, drag persistence, and bilingual right-click controls.
- **4 Eager Batched MCP Tools (`pulse`)**:
  - `batch_search` — batch text/regex/glob/read-only git searches (`rg` accelerated with pure-Node fallback)
  - `read_slices` — cached symbol outlines and targeted multi-range line reads
  - `apply_edits` — atomic multi-file hunk edits / file creation with `dryRun`, `bestEffort`, and optional `verify`
  - `run_checks` — concurrent short shell checks with output compaction and secret redaction

## Quick Start

### Requirements

- Google Antigravity
- Node.js `^22.16.0 || >=24.0.0` (Node `24.x` recommended)
- Optional: `ripgrep` (`rg`) for faster `batch_search` (falls back to pure Node automatically)

### Install Locally

```bash
git clone https://github.com/Aaron20231013/agy-pulse.git
cd agy-pulse
npm run install:plugin
npm run doctor
```

Restart Google Antigravity after installation. Open the **agy-pulse** side pane in the auxiliary pane, or monitor context and KV-cache status directly from the floating Dynamic Island.

### Uninstall

```bash
npm run uninstall:plugin
# Also remove ~/.agy-pulse config & SQLite database:
node src/cli/install.mjs uninstall --purge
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
| `cacheTtlSec` | `null` | Fixed TTL in seconds (`>=30`), or `null` for automatic estimation (default baseline `900s` / 15 min, auto-calibrated from observed cache hits/misses). |
| `diagLog` | `true` | Write redacted JSONL diagnostic logs (`~/.agy-pulse/logs/runtime.jsonl`, auto-rotated at 2 MB) covering hook guardrails, CLI compaction, MCP calls, pricing fetches, and island session switches. |
| `pricingAutoFetch` | `true` | Auto-fetch latest official/LiteLLM pricing JSON in the background when encountering an unrecognized model (`~/.agy-pulse/pricing-cache.json`). |
| `modelPricing` | `{}` | Optional per-model USD/1M token overrides (`{ "model-key": { "in": 3, "out": 15, "cacheRead": 0.15 } }`). |
| `sensitiveFileGuard` | `"off"` | Protection on `.env` / private keys / credential paths: `"off"`, `"warn"`, or `"deny"`. |
| `idleWakeupGuard` | `"block"` | Guard against isolated cold-cache system wake-ups at `>=120k` tokens: `"off"`, `"warn"`, or `"block"`. |

Every key can also be overridden via `AGY_PULSE_*` environment variables (see [`src/core/config.mjs`](./src/core/config.mjs)).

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
│   ├── cli/install.mjs                          # Local installer, uninstaller & doctor
│   ├── core/                                    # Config, SQLite state, cache analyzer, hybrid pricing, outline, diff, CLI rules, security
│   ├── hooks/                                   # SessionStart, PreToolUse, PostToolUse, PreInvocation, CLI filter
│   └── mcp/                                     # Zero-dependency stdio MCP server + 4 batched tools
├── sidecars/dashboard/                          # Sidecar HTTP/SDK controller, bilingual UI, macOS JXA & Windows WPF islands
├── docs/images/                                 # README screenshots (excluded from local plugin install)
└── tests/agy-pulse.test.mjs                     # Isolated unit & integration test suite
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

## License

[MIT](./LICENSE)
