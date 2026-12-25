# agy-pulse

[![CI](https://github.com/Aaron20231013/agy-pulse/actions/workflows/ci.yml/badge.svg)](https://github.com/Aaron20231013/agy-pulse/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/agy-pulse)](https://www.npmjs.com/package/agy-pulse)
![Node.js](https://img.shields.io/badge/node-%5E22.16%20%7C%7C%20%3E%3D24-339933)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-blue)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文**

**agy-pulse 是一款轻量化、零依赖的 Google Antigravity（`agy`）插件，集 KV-Cache 守卫、批处理 MCP Server 与原生灵动岛上下文窗口监控于一体，以极低本地开销帮 Agent 节省上下文与 Token。**

1. **轻量化优先设计。** 零第三方 npm 依赖，仅用 Node.js 内置能力（`node:sqlite`）与纯原生 AppKit / WPF 灵动岛（**0 个 WebKit XPC 进程**），安装体积约 440 KB、空闲 CPU 约 0.1%，支持 `--no-sidecar` 无头模式（关闭灵动岛约 48.5 MB）。
2. **减少工具输出。** 批量搜索、精简命令结果，按需返回文件大纲和代码片段。遇到大文件或冗长日志，优先保留关键结果和续读位置。
3. **保护缓存。** 保持会话前缀稳定，减少重复读取。长会话的缓存过期后，拦截无关的后台唤醒。
4. **按需监控与安全更新。** 侧边栏和灵动岛展示缓存状态、费用估算，并支持在面板内按需检查和一键更新正式版。只需核心工具和守卫时可运行 `npm run install:plugin -- --no-sidecar`，或设置 `"islandAutoLaunch": false` 关闭灵动岛自启动。

评估节省效果时，要把插件规则、工具定义、截断后的补读和重试都算进去。面板显示的是估算值。后续优先降低这些开销和常驻资源占用，详见[轻量化计划](./docs/TODO.md)。

## 效果预览

### 辅助侧边栏（暗黑 / 浅色 · 一键 `EN / 中` 切换）

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/images/pane-dark-zh.jpg" alt="agy-pulse 侧边栏暗黑主题（中文）" width="330" /><br />
      <sub>暗黑原生浮层（简体中文）</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/images/pane-light-zh.jpg" alt="agy-pulse 侧边栏浅色主题（中文）" width="330" /><br />
      <sub>浅色原生浮层（简体中文）</sub>
    </td>
  </tr>
</table>

### 桌面原生毛玻璃灵动岛（折叠药丸 & 悬停多会话切换卡片）

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/images/island-dark-collapsed.png" alt="暗黑毛玻璃灵动岛折叠态" width="300" /><br /><br />
      <img src="./docs/images/island-dark-expanded.png" alt="暗黑毛玻璃灵动岛展开态与多会话切换" width="300" /><br />
      <sub>暗黑毛玻璃（HUDWindow）</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/images/island-light-collapsed.png" alt="浅色毛玻璃灵动岛折叠态" width="300" /><br /><br />
      <img src="./docs/images/island-light-expanded.png" alt="浅色毛玻璃灵动岛展开态与多会话切换" width="300" /><br />
      <sub>浅色毛玻璃（Popover）</sub>
    </td>
  </tr>
</table>

## 核心特性

- **轻量化零依赖内核**：纯 ESM + Node.js 内置 `node:sqlite`（支持 `^22.16.0 || >=24.0.0`），安装目录约 440 KB，`mtimeMs + size` 增量 LRU 缓存、256 KB 分块流式扫描，生命周期 Hooks 零常驻进程。
- **面板内与命令行安全更新**：点击侧边栏顶部版本号（或运行 `npm run update:plugin` / `agy-pulse update --check`）可检查最新 GitHub Release 并显式一键更新（官方域名白名单、解压前路径穿越与软链校验、清单核对、保留最近 2 份备份与失败回滚，绝不静默自动更新）。
- **英中双语实时切换（`EN / 中`）**：可在侧边栏第二行控制栏或灵动岛右键菜单一键切换英文 / 中文，侧边栏与桌面浮窗实时同步并持久化至 `~/.agy-pulse/config.json`（默认 `"auto"` 跟随系统语言）。
- **全会话 API 费用与插件已省估算（USD）**：跨 `/compact` 与中途模型切换逐轮累计总花费（自动并入子代理消耗），并单独估算**装了 `agy-pulse` 对比没装大概省了多少美元**（拦截首轮新增输入 + 同窗口后续轮次少重传的缓存读复利，不把云端自带的缓存折扣算作插件功劳）。项目内已收录模型零网络延迟直接命中内置价目表；遇到未收录新模型时后台异步查询最新公开价目表并缓存至 `~/.agy-pulse/pricing-cache.json`（亦可在 `config.json` 用 `modelPricing` 自定义覆盖）。
- **交互式 20 轮缓存检视谱**：点击任意轮次柱条即可固定检视步号、模型、命中率、间隔秒数、命中/新增拆分及精确失效归因（`ttl_expired`、`model_switch`、`prefix_change`、`upstream_miss`、`context_reset`）。
- **稳定多会话跟随与灵动岛快速切换**：灵动岛仅跟随人类主动动作（最新发送消息、侧边栏切换或灵动岛点选），并行后台工具循环绝不抢占焦点；并在灵动岛内提供最近活跃会话一键切换（macOS 与 Windows 均支持悬停卡片与右键菜单）。
- **跨平台原生灵动岛**：
  - **macOS**：精致 `278×34` 非抢焦点浮动 `NSPanel`，基于纯原生 AppKit 控件绘制（`NSVisualEffectView` + `NSBox`/`NSTextField`/`NSMenu`，零 `WKWebView` / 零 WebKit XPC 进程），通过精确圆角 `maskImage` 消除四角残影，配合原生 `NSTrackingArea` 悬停自动折叠、事件驱动的“仅在 Antigravity 内显示”、进程身份校验单实例锁与平滑拖拽位置记忆。
  - **Windows**：非抢焦点（`WS_EX_NOACTIVATE`）半透明 WPF 悬浮药丸（`286px`），具备单实例 `Mutex` 平滑交接、完整暗黑/浅色/跟随系统主题、隐藏态自动暂停轮询、多屏拖拽位置记忆、悬停详情抽屉与双语右键菜单。
- **4 个精简批处理 MCP 工具（`pulse`）**：
  - `batch_search` — 批量文本 / 正则 / glob / 加固只读 git 搜索（优先调用 `rg`，无 `rg` 自动回退纯 Node，支持 `sensitiveFileGuard` 过滤）
  - `read_slices` — 缓存符号大纲，多段行切片按 UTF-8 字节分配预算，截断时在分段开头标明续读行号。
  - `apply_edits` — 原子化多文件编辑，保留未修改区域的换行。每个 hunk 必须提供字符串 `target` 和 `replacement`，删除文本时显式传 `replacement: ""`。支持 `dryRun` 和 `bestEffort`。写入失败时尝试回滚，写入后的 `verify` 失败会保留修改并报告已写入文件数。
  - `run_checks` — 并发执行短命令，首行汇总通过、失败和超时数。Windows 子进程使用 UTF-8，同时检查 PowerShell 错误和进程退出码。
- **输出预算** — 搜索及命令检查单项默认 8,800 字节，切片单项默认 9,800 字节，多项自动上限 10,000 字节。显式 `maxChars` 按 UTF-8 字节计，范围为 512–16,000，调大后宿主可能再次截断。日志中 `tool_call.truncated` 记录插件截断，`exceedsAutoBudget` 表示超出自动上限，`host_output_truncated` 记录首次同步后新观察到的宿主截断提示，覆盖各类工具。
- **读取和节省统计** — 以带行号的输出计算 45 KiB 分页，仅完整返回的行参与去重。显式范围因超时或文件变动无法测量时，大文件和噪声文件仍按请求行数执行限制，本次不记录已读范围或节省量。超长行按相同行范围和宿主提示的 `ByteOffset` 续读。读取预算按会话、压缩窗口和文件版本隔离，补读累计量在局部节省归零后继续保留。首次打开旧库会自动升级到 SQLite schema 3，旧事件保留为历史，新读取单独记账。
- **本地安全与可靠性加固**：
  - Sidecar 桥接与独立预览服务均仅监听本机回环并强制校验 `Host`/`Origin`/`Sec-Fetch-Site`、恒定时间令牌比对与 JSON `Content-Type`；桌面灵动岛仅向 loopback 桥接地址发送令牌。
  - `batch_search(type: "git")` 强制禁用 `core.fsmonitor`/`core.hooksPath`/`diff.external` 并封禁 `--no-index`/`--git-dir`/`--config` 等高危参数；远程查价拦截私网/云元数据 IP、禁用重定向并采用流式体积上限。
  - 内置密钥/私钥/JWT/凭据 URL 脱敏、软链与 Windows NTFS ADS 敏感文件识别、会话 ID/UNC 路径穿越防护，以及安装/卸载目录安全边界校验与 Windows 原地热更新。

## 快速安装

### 环境要求

- Google Antigravity
- Node.js `^22.16.0 || >=24.0.0`（推荐 `24.x`）
- 可选：`ripgrep`（`rg`，未安装时自动回退到纯 Node 搜索）

### 通过 npm 一键安装（推荐）

```bash
npx -y agy-pulse@latest install
npx -y agy-pulse@latest doctor
```

或从本地 Git 仓库安装：

```bash
git clone https://github.com/Aaron20231013/agy-pulse.git
cd agy-pulse
npm run install:plugin
npm run doctor
```

安装完成后重启 Google Antigravity，即可在辅助侧边栏打开 **agy-pulse** 面板，桌面同步浮出毛玻璃灵动岛。

- **Linux / 无头 `antigravity-cli` 适配**：在 Linux 下默认跳过侧边栏与桌面灵动岛安装（并写入 `"islandAutoLaunch": false`），同时在不存在 `~/.gemini/antigravity` 时自动识别 `~/.gemini/antigravity-cli` 数据目录。Linux 桌面 IDE 如需网页侧边栏可传 `--with-sidecar`，macOS/Windows 纯 CLI 模式可传 `--no-sidecar`（`npx -y agy-pulse@latest install --no-sidecar`）。
- **SSH 命令行统计与排查日志**：支持 `npx -y agy-pulse@latest stats [--recent 30] [--days N] [--json]` 查看护栏拦截、缓存命中与省 token 统计，支持 `npx -y agy-pulse@latest logs [--tail 40] [--level warn|error] [--comp hook|mcp|cli]` 筛选查看 `~/.agy-pulse/logs/runtime.jsonl`。

### 更新

- **面板内更新**：点击侧边栏顶部的版本号徽标（如 `v1.5`）即可检查最新 GitHub Release，发现新版后点击**更新**完成自动备份与覆盖，重启 Google Antigravity 生效。
- **通过 npm 一键更新（无需保留本地 git 仓库）**：
  ```bash
  npx -y agy-pulse@latest install
  ```
- **从本地 git 仓库更新**：
  ```bash
  cd agy-pulse
  git pull
  npm run install:plugin
  npm run doctor
  ```

更新会保留现有的 `~/.agy-pulse/config.json` 与 `pulse.db`，并自动备份旧版插件目录（最多保留最近 2 份备份）。更新完成后重启 Google Antigravity 即可生效。

### 卸载

```bash
npx -y agy-pulse@latest uninstall
# 如需一并清理 ~/.agy-pulse 下的配置与 SQLite 数据库：
npx -y agy-pulse@latest uninstall --purge
```

## 配置说明

配置文件（`config.json`）、SQLite 状态库（`pulse.db`）和脱敏运行日志（`logs/runtime.jsonl`）统一存放在 `~/.agy-pulse/`。

`~/.agy-pulse/config.json` 示例：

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

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `locale` | `"auto"` | 侧边栏与灵动岛界面语言：`"auto"`（跟随系统）、`"en"`、`"zh"`。 |
| `themeMode` | `"dark"` | 毛玻璃主题：`"dark"`（暗黑）、`"light"`（浅色）、`"auto"`。 |
| `islandAutoLaunch` | `true` | 是否随侧边栏自动启动桌面灵动岛。 |
| `islandHostOnly` | `true` | 是否仅在 Google Antigravity 处于前台时显示灵动岛。 |
| `cacheTtlSec` | `null` | 固定 TTL 秒数（`>=30`），或设为 `null` 按实测命中样本自动估算（默认基线 `900s` / 15 分钟，并识别空闲 `>= 4 分钟` 且超过已知暖命中上限的 `cr === 0` 提前回收）。 |
| `diagLog` | `true` | 是否输出脱敏 JSONL 排查日志（`~/.agy-pulse/logs/runtime.jsonl`，单文件 2 MB 自动轮转），记录护栏拦截/改写、CLI 压缩、MCP 工具调用、远程查价及灵动岛会话切换。 |
| `pricingAutoFetch` | `true` | 遇到项目内未收录的新模型时，是否后台自动查询最新公开价目表并缓存到 `~/.agy-pulse/pricing-cache.json`。 |
| `updateAutoCheck` | `true` | 是否每 24 小时后台低开销检查一次最新 GitHub Release（缓存于 `~/.agy-pulse/update-cache.json`）以点亮侧边栏版本号提醒；绝不未经点击自动更新。 |
| `modelPricing` | `{}` | 可选的自定义单价覆盖（每百万 Token 美元，如 `{ "model-key": { "in": 3, "out": 15, "cacheRead": 0.15 } }`）。 |
| `modelWindows` | `{}` | 可选的自定义上下文窗口覆盖（数字简写或 `{ windowTokens, warnTokens, criticalTokens, defaultTtlSec }`）；未收录/旧模型默认按估算 `512k` 窗口计算。 |
| `sensitiveFileGuard` | `"off"` | 对 `.env`、私钥与凭据路径的保护，覆盖 `read_file`、shell 整文件输出与 MCP 工具（兼容软链与 Windows NTFS ADS）：`"off"`、`"warn"`、`"deny"`。 |
| `idleWakeupGuard` | `"block"` | 高上下文（`>=120k`）冷缓存状态下的孤立系统空闲提醒保护（不误拦子代理回报与后台任务完成通知）：`"off"`、`"warn"`、`"block"`。 |

标量配置项均支持通过 `AGY_PULSE_*` 环境变量覆盖（`modelPricing`、`modelWindows`、`exemptExtensions`、`exemptPaths` 等对象/数组配置项通过 `config.json` 设置），详见 [`src/core/config.mjs`](./src/core/config.mjs)。

## 资源占用（实测）

基于 macOS Apple Silicon（`arm64`，Node `v24.18.0`，Antigravity 活跃会话）在引入 `mtimeMs + size` 增量缓存、256 KB 分块流式扫描、SQLite 1 MB 页缓存上限、前后台自适应轮询与纯原生 AppKit 灵动岛后的实测数据：

| 组件 | 进程 | 物理内存足迹 | 均值 / 空闲 CPU | 说明 |
| --- | --- | --- | --- | --- |
| 仪表盘 Sidecar | `Antigravity Helper ... server.mjs` | **~32 MB**（峰值 40 MB） | ~0.5% / 0.0% | Antigravity 空载 Sidecar 基线约 27 MB，插件自身增量仅约 5 MB |
| macOS 灵动岛 | `osascript ... island-mac.js` | **~41 MB**（活跃 RSS ~33 MB） | ~0.6% / 0.1% | 纯原生 AppKit（**0 个 WebKit XPC 进程**），后台隐藏时暂停拉取；关闭灵动岛则为 **0 MB** |
| MCP 服务 | `node .../src/mcp/server.mjs` | **~16.6 MB** | ~0.04% / 0.0% | Node.js 进程基线底噪，仅工具调用时工作 |
| 生命周期 Hooks | `PreInvocation` / `PreToolUse` / `PostToolUse` / `SessionStart` | **0 常驻** | 按事件触发 | 短命 `node` 子进程，每次执行数十毫秒即退出 |
| **常驻合计** | — | **~89 MB**（关闭灵动岛约 **48.5 MB**） | **~1.1%** 均值 / **~0.1%** 空闲 | 较优化前（~226 MB / ~5.5% CPU）内存直降约 60%，CPU 降约 80% |

- **磁盘占用**：插件本体约 **440 KB**（`~/.gemini/config/plugins/agy-pulse`）；运行库 `pulse.db`（含 WAL）约 **800 KB**（按天自动清理过期缓存）；诊断日志单文件上限 2 MB 自动轮转。

## 项目结构

```text
agy-pulse/
├── plugin.json / hooks.json / mcp_config.json   # Antigravity 插件清单
├── rules/AGENTS.md                              # 精简工具路由与缓存卫生规则
├── src/
│   ├── cli/                                     # 本地安装、卸载、doctor、stats 与 logs 命令
│   ├── core/                                    # 配置、SQLite 状态库、缓存分析、混合模型定价、符号大纲、差异读、CLI 压缩、安全脱敏
│   ├── hooks/                                   # SessionStart、PreToolUse、PostToolUse、PreInvocation、CLI 过滤包装器
│   └── mcp/                                     # 零依赖 stdio MCP 服务与 4 个批处理工具
├── sidecars/dashboard/                          # 侧边栏控制器、英中双语界面、macOS JXA 与 Windows WPF 灵动岛
├── docs/images/                                 # README 效果截图（不打进本地插件安装目录）
└── tests/*.test.mjs                             # 隔离沙盒单元与集成测试
```

## 开发与验证

```bash
npm test
npm run doctor
```

单独启动浏览器预览（不依赖 Antigravity 宿主）：

```bash
node sidecars/dashboard/server.mjs --standalone --no-island
```

## 开源协议与安全策略

[MIT](./LICENSE) · [Security Policy](./SECURITY.md)
