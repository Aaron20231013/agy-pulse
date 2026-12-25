# TODO

> 面向后续版本的已知问题与改进待办（通用技术记录，不含本机环境信息）。

## 轻量化优先（以 `v1.4.4` 为基线）

目标是在保持任务结果正确、信息完整的前提下，减少整项任务的上下文消耗。下一阶段暂停功能扩张，优先精简现有实现，保持零第三方 npm 依赖。

- **重点保留** 批量搜索、命令输出压缩、按需切片、大文件与噪声文件守卫、输出预算。保持批量编辑、缓存保护和敏感文件保护稳定。
- **按需使用** 侧边栏、灵动岛、价格查询与缓存分析。核心工具和守卫应能脱离监控界面独立工作。
- **暂停扩展** 更细的费用归因、逐字节统计补偿和仅为低频场景增加的专用状态。节省量允许有合理估算误差。数据安全、编辑正确性和错误报告仍优先修复。

### 下一步

- [ ] **减少上下文开销**　精简插件规则和 MCP 工具描述。检查 `read_slices` 截断后的补读，保留关键结果和续读位置，避免同一内容反复返回。
- [ ] **减少运行开销**　优先检查 Windows 灵动岛的常驻内存和空闲 CPU。对比普通文件读取的扫描次数、SQLite 写事务和 Hook 耗时，去掉无效工作。
- [ ] **减少维护成本**　复核 `read_dedup`、`diff_read`、文件快照和节省量记账的实际收益。先验证简化方案能否保持读取正确、避免重复输出，再合并或移除低收益逻辑。

### 如何判断改动值得保留

用相同任务、输入和模型对比改动前后，先核对结果和错误提示，再比较包含规则、工具定义、工具返回、补读与重试在内的总上下文消耗。只有字节估算时标明口径，不能直接当作净节省的 token 数。优先复用现有日志和隔离测试，并列出新增的常驻进程、读写和维护成本。收益不明确时，优先保留更简单的实现。

## Fork 会话体验与边界修复（2026-12-11）

### P1 · 已修复

- [x] **修复 fork 首轮冷启动被误判为缓存失效（`prefix_change`）且拉低命中率**
  - **位置**：`src/core/cache-analyzer.mjs:652-656`、`L724-739`、`L818-831`
  - **现象**：实机验证新 fork 会话的首条 post-fork 回复通常为冷启动或仅系统前缀低命中；当前逻辑假定 fork 首轮已热命中，导致 `isColdStart = false`、`classifyBusts` 将其误记为 `isBust: true (prefix_change)`，`hasCacheSample` 强置 `true` 且 `rateTurns` 未排除首轮，面板与灵动岛显示 `0.0%` 与「失效 1 次」，并持续拉低整段加权命中率。
  - **修复方向**：
    - 将 fork 后首轮（`!isInherited && prev?.isInherited`）低命中（如 `cachedTokens === 0 || hitRate < 0.7`）归类为冷启动（参考 `afterCompaction` 语义），不计为 bust；
    - 仅当 fork 首轮实际热命中时才纳入 `rateTurns`，否则沿用普通会话首轮排除规则（仅 1 轮冷启动时 `hasCacheSample = false`，展示 `--`）。

- [x] **灵动岛芯片、右键菜单与面板补充 fork 区分标识**
  - **位置**：`src/core/summary-meta.mjs:868-909`、`src/core/transcript-state.mjs:175-219`、`sidecars/dashboard/island-mac.js:841-861, 1162-1176`、`sidecars/dashboard/island-win.ps1`、`sidecars/dashboard/ui/app.js:298-303`
  - **现象**：fork 会话默认继承父会话标题和工作区，`listRecentMainConversations` 未读取 `raw_summary`，`recentSessions` 不含 fork 标记；灵动岛芯片仅做了同 workspace 回退显示 `title`，未对同 `title` 去重，导致父/子会话在芯片和右键菜单中完全重名。
  - **修复方向**：
    - `listRecentMainConversations` 对候选记录补充解析 `raw_summary`（或透出 `isFork` / `forkedFromConversationId`）；
    - `summarizeConversationBrief` 透传 fork 标识，双端灵动岛芯片/菜单在同工作区且同标题时展示 fork 标记（或短会话 ID），侧边栏与灵动岛标题同步体现 fork 身份。

- [x] **修复灵动岛手动切换会话后，在 IDE 切回原会话 tab 的死锁问题**
  - **位置**：`sidecars/dashboard/session-selector.mjs:156-173`、`L249-278`
  - **现象**：在会话 P 上手动点击灵动岛芯片切换到会话 F 时，`selectConversation` 会将 `manual.baseViewConv` 记录为 P；随后用户在 IDE 中真实切回 P tab 刷新 `last_user_view_time` 时，因命中 `isSameTabManualHeartbeatFor(P)` 被过滤，灵动岛无法自动跟回 P（除非发新消息或切到第三个会话）。
  - **修复方向**：重构同 tab 心跳抑制条件，区分「停留原 tab 的周期心跳」与「切走后再切回原 tab 的真实切换」，消除双向切换死锁。

### P2 · 已完成

- [x] **`analysisCache` 阻止写入 `hadDbError` 脏结果**
  - **位置**：`src/core/cache-analyzer.mjs:986-988`
  - **现象**：`readConversationMeta` 遇到 `SQLITE_BUSY` 会返回 `hadDbError: true` 且 `forkCreatedAtMs = 0`，但 `analyzeTranscriptCache` 未检查该标志就直接写入 `analysisCache`，锁释放后若 `summariesStamp` 未变会持续命中未切分 fork 的脏缓存。
  - **修复方向**：在 `analysisCache.set` 前增加 `!meta?.hadDbError` 判断。

- [x] **统一刚 fork 且尚无 post-fork 回复（0 轮）时的统计口径**
  - **位置**：`src/core/cache-analyzer.mjs:798-822`、`L943-945`、`src/cli/report.mjs`
  - **现象**：post-fork 轮次为 0 时，`turnCount`、检视谱与命中率回退展示父会话历史轮次，但费用显示 `$0.00`、压缩 `0 次`，待首轮回复后轮数突变为 `1`；同时 `stats` 汇总可能重复计入继承轮次。
  - **修复方向**：明确 fork 后 0 轮的空态口径（`turnCount = 0`、跳过 `report.mjs` 重复累计），与成本/压缩口径保持一致。

### 暂不处理 / 观察项

- **fork 继承父会话 `file_reads` / `file_snapshots`**：跨分支共享读缓存容易在文件改动或压缩边界下误拦合理重读（`src/hooks/guards/read-guard.mjs:173-203`），当前保持按 `session_id` 隔离，不主动拷贝。
- **父/子会话同目录并发时的 MCP 归因串话**：`src/mcp/attribution.mjs:403-415` 在同分时按 `mtimeMs` 决胜，根治依赖宿主向 MCP 透传 `conversation_id`；日常并发命中率低，暂不做复杂启发式改造（`read_slices` 对 `lineRanges` / `outlines` 的截断参数匹配已于 `v1.4.0` 补全）。
- **短空闲（`< 4 min`）`cr=0` 失效归因**：部分新模型在短空闲用户输入后偶发整轮 `cr=0`，需更多样本区分瞬时隐式驱逐与云端副本漂移；当前暂维持 `IMPLICIT_TTL_MIN_GAP_SEC = 240` 保守阈值，继续归为 `prefix_change`。
- **压缩后 0 轮统计分支待自然样本验证**：`src/cli/report.mjs` 的 `isPostCompactZeroTurn` 已有单测覆盖，待日常命中真实刚压缩且未发新轮次的会话后再做实机核对。

## `v1.4.1`（2026-12-21）

- [x] **修复 `formatToolCallLabel` 将 `run_command` 命令行按路径切分并输出转义碎片的问题**（`src/core/cache-analyzer.mjs`）：路径缩短仅作用于 `Path` / `path` / `AbsolutePath` / `FilePath` / `TargetFile`，非路径命令优先展示 `toolSummary` 并安全跳过空引号回退，清理截断导致的尾随转义引号 `\"`、残缺 `\uXXXX` / 孤立 `\` 并解码合法 `\uXXXX` 与换行。

## `v1.4.2`（2026-12-21）

- [x] **修复大文件/噪声文件显式范围守卫未按实际总行数钳制 `EndLine` 导致误拦截**（`src/hooks/guards/read-guard.mjs`）：新增流式换行计数 `countFileLinesUpTo`（按 `reqEnd` 提前截止、单次扫描上限 4 MiB），按 `min(reqEnd, totalLines)` 计算真实跨度后再决定放行、`401..500` 软截断或拒绝，消除小行数大字节文件与文件尾段读取误拒及提示行数自相矛盾。
- [x] **修复放行的后续 `read_file` 分片读取未扣减前序守卫节省量**（`src/hooks/guards/read-guard.mjs`、`src/core/state-db.mjs`）：新增索引查询 `hasActiveFileReadSaving` 与精确字节统计 `measureAllowedReadBytes`（兼容 LF/CRLF 及 `StartLine`/`ByteOffset` 续读），在当前压缩窗口内存在活跃同文件守卫记录时按实际读取字节调用 `recordFileReadSaving(..., { deductOnly: true, sliceRawBytes: 0 })` 扣减，避免读完全文仍虚计节省。
- [x] **修复同窗口内先局部 `deductOnly` 切片、后整文件基线守卫产生双行记录**（`src/core/state-db.mjs`）：`recordFileReadSaving` 按同窗口最新同文件记录原地合并，非 `deductOnly` 路径按 `max(existing.raw_bytes, raw)` 升级基线并累加 `returned_bytes`，避免单文件 `raw_bytes` 超出基线上限。

## `v1.4.3`（2026-12-21）

- [x] **编辑与验证**　补齐 hunk 参数、重叠匹配、混合换行保护。Windows 子进程以 UTF-8 输出，识别 PowerShell 错误并保留原生命令退出码。区分写入前中止、部分成功和写入后验证失败，验证节省量沿用单命令 64 KiB 基线。
- [x] **分页与去重**　共用分块扫描器，按真实 EOF 和带行号的 UTF-8 输出计算覆盖范围与 ByteOffset。只缓存完整行，扫描超时或文件变化时放行。续读先同步压缩状态。
- [x] **读取节省统计**　schema 3 新增 `file_read_budgets`，单独保存累计返回量，同一版本补读后提升基线不会重复计入已返回字节。编辑和压缩时结束活跃预算，保留旧库历史事件。
- [x] **MCP 输出和诊断**　自动预算上限 10,000 字节，显式上限仍为 16,000 字节。前置检查汇总和续读位置，区分插件截断、超出自动预算和宿主截断提示。

## `v1.5.1`（2026-12-25）

- [x] **npm 一键安装与 OIDC 自动发布**（`README.md`、`README.zh-CN.md`、`src/core/updater.mjs`、`sidecars/dashboard/ui/app.js`、`.github/workflows/publish.yml`、`.github/workflows/ci.yml`）：补充 npm 徽章与 `npx -y agy-pulse@latest install` 安装/更新指引，更新面板默认复制命令；新增 GitHub Release 触发的 npm OIDC Trusted Publishing 工作流并精简 macOS CI 矩阵减少排队冲突。

## `v1.5.0`（2026-12-25）

- [x] **面板内检查与一键安全更新**（`src/core/updater.mjs`、`src/cli/install.mjs`、`sidecars/dashboard/server.mjs`、`sidecars/dashboard/ui/*`）：点击侧边栏顶部版本号弹出轻量原生 Popover 卡片，支持 24 小时低开销更新检查（`updateAutoCheck`）、手动检查与显式一键下载安装官方 GitHub Release（域名白名单、解压前路径穿越/软链拦截、清单校验、自动备份回滚与重启提示），同步新增 `agy-pulse update [--check]` CLI 命令。
- [x] **CI 与文档强化**：CI 任务增加 `timeout-minutes: 15` 防止 runner 长时间挂起；双语 README、`package.json`、`plugin.json` 与仓库 Topics 突出轻量化与零依赖定位。

## `v1.4.4`（2026-12-21）

- [x] **读取守卫**　显式范围无法测量时按请求跨度判断，保留普通大文件 401–500 行软截断和噪声文件限制，跳过未经确认的范围缓存与节省记账。
- [x] **SQLite**　无预算且不会产生新节省的补读只执行预算查询。首次切片节省仍能入账，预算耗尽后继续累计后续读取字节。
- [x] **MCP 与日志**　首行超预算时显示实际请求行号及分页提示。混合换行按匹配位置选择换行符。识别带参数改写前缀的宿主截断通知，保留首次同步基线。
