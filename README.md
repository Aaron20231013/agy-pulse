# agy-pulse

**English** | [简体中文](./README.zh-CN.md)

**Zero-dependency KV-Cache guard, batched MCP toolkit, and native frosted-glass Dynamic Island monitor for Google Antigravity.**

`agy-pulse` is a clean-room, open-source Antigravity plugin designed around three principles:

1. **Preserve Prompt / KV-Cache Hit Rates** — keeps session prefixes deterministic, blocks isolated cold-cache idle wake-ups at high context, and warns against multimodal cache busting in long main sessions.
2. **Stop Context Bloat Before It Enters the Window** — compacts verbose CLI output (`git diff`, test runners, builds), blocks blind reads on huge or generated files while returning free symbol outlines, deduplicates unchanged re-reads, and serves compact unified diffs when a previously read file changes.
3. **Make Cache Health Visible at a Glance** — pairs a dark/light native popover side pane (with a two-row header toolbar, instant `EN / 中` language switch, and interactive 12-turn cache hit spectrum) with a native macOS frosted-glass Dynamic Island (`NSVisualEffectView`) and Windows WPF floating bar.

## Highlights

- **Zero Third-Party Dependencies**: pure ESM running on Node.js built-in `node:sqlite` (`^22.16.0 || >=24.0.0`).
- **Bilingual UI (`EN / 中`)**: instant English / Chinese switching from the side pane toolbar or the floating island context menu, synced across both windows and persisted in `~/.agy-pulse/config.json` (defaults to `"auto"` based on system locale).
- **Interactive 12-Turn Cache Spectrum**: click any bar in the side pane to inspect step index, hit rate, idle gap, cached/uncached split, and exact bust attribution (`ttl_expired`, `model_switch`, `prefix_change`, `context_reset`).
- **Synced Session Lock**: lock the active conversation from either the side pane toolbar or the floating island right-click menu so parallel background sessions never hijack the monitor.
- **Native Cross-Platform Dynamic Island**:
  - **macOS**: sleek `278×34` non-activating floating `NSPanel` backed by native `NSVisualEffectView` (`HUDWindow` dark glass & `Popover` light glass) with an exact rounded `maskImage` (zero corner artifacts), pointer-capture dragging, native hover auto-collapse, and optional Antigravity-only visibility.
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
| `cacheTtlSec` | `null` | Fixed TTL in seconds (`>=30`), or `null` for automatic estimation from model profile & observed hits. |
| `sensitiveFileGuard` | `"off"` | Protection on `.env` / private keys / credential paths: `"off"`, `"warn"`, or `"deny"`. |
| `idleWakeupGuard` | `"block"` | Guard against isolated cold-cache system wake-ups at `>=120k` tokens: `"off"`, `"warn"`, or `"block"`. |

Every key can also be overridden via `AGY_PULSE_*` environment variables (see [`src/core/config.mjs`](./src/core/config.mjs)).

## Project Layout

```text
agy-pulse/
├── plugin.json / hooks.json / mcp_config.json   # Antigravity plugin manifests
├── rules/AGENTS.md                              # Concise tool-routing & cache hygiene rules
├── src/
│   ├── cli/install.mjs                          # Local installer, uninstaller & doctor
│   ├── core/                                    # Config, SQLite state, cache analyzer, outline, diff, CLI rules, security
│   ├── hooks/                                   # SessionStart, PreToolUse, PostToolUse, PreInvocation, CLI filter
│   └── mcp/                                     # Zero-dependency stdio MCP server + 4 batched tools
├── sidecars/dashboard/                          # Sidecar HTTP/SDK controller, bilingual UI, macOS JXA & Windows WPF islands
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
