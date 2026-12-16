# 为什么 dsh-tool-optimizer 之前没触发：根因、修复与模拟验证

时间：2026-12-16 04:20（GMT+8）
版本：`dsh-tool-optimizer` 0.2.0 → **0.2.1**

## 结论先说

- 插件**已经加载**：`tools/post-execute` 钩子注册正常，`batch_tools` 也在请求 schema 里出现（turn 42 有 `hasBatch: true`）。
- 没触发是**两个真实缺陷叠加**，不是没装上：
  1. **算法死区**：`minChars=1500`，但预算窗口只有 `text.length > budgetChars(8000)` 才启用。1500–8000 字符的输出只能走去噪/JSON；本轮 10 条过阈值的输出里，5 条去噪省不够（ratio-gate 0.80）、5 条没有可压缩候选。
  2. **遥测失明**：`stats.json`/`calls.jsonl` 只在真正压缩或去重后才写；`hookCalls`/跳过原因根本没记，导致“钩子没跑”和“跑了但没结果达标”看起来一样——都是文件不存在。
- 另有两个次要问题：
  3. `skipTools` 默认没排除 `compress`（billion-context 的压紧结果，含摘要正文，不应被二次截断）。
  4. 本轮 36/36 条 `ops_bash` 输出里 26 条不足 1500 字符（turn 41 的 `ops_bash` 最大才 1418 字符），本来就进不了旧阈值。

## 修复前逐条重放（真实日志）

用 `F:\deepseek\token-audit\check-trigger.mjs` 把 turn 41/42 每个工具结果按插件闸门重放：

| 闸门 | turn 42（88 条） | turn 41（64 条） |
|---|---:|---:|
| `skipTools`（read_image/read/write/edit 等） | 42 | 30 |
| `below-minChars`（< 1500 字符） | 36 | 31 |
| `no-candidate`（去噪/JSON 无变化） | 5 | 3 |
| `ratio-gate`（去噪后仍超 0.80） | 5 | 0 |
| **实际优化** | **0** | **0** |

turn 42 过 1500 字符的只有 10 条：`ops_bash` 5 条（最大 6872，输出窗口预算 8000 反而永不启用）、`ops_inspect_local_file` 2 条、`compress` 2 条、`job_output` 1 条。

## 0.2.1 改了什么

1. **`lib/optimize.js` — 自适应预算窗口**
   - 不再等 `length > budgetChars`；只要 `length > max(700, min(minChars,1500))`，就按 `keepRatioMax` 动态算窗口预算：
     `windowBudget = min(budgetChars, max(600, floor(length * keepRatioMax) - 360))`
   - `windowLines` / `windowChars` 的地板从 1200/600 下调到 600/300，并调整 marker/error 预算，让 1.5k–8k 输出也能保留头尾+强报错行，且仍受“≤0.80 原文、至少省 300 字符、估算 token 严格下降”三道闸门约束。
   - 实际压缩中段报错行、保留 `完整原文：` 落盘定位；落盘失败仍原样放行。
2. **`lib/telemetry.js` + `lib/index.js` — 可观测性**
   - 加载即写 `stats.json`：`loads`、`lastLoadAt`；启用与否一目了然。
   - 每次进入钩子先累加 `hookCalls`、`lastHookAt` 并 `scheduleSave()`；新增跳过原因计数：`skippedDisabled / skippedDecision / skippedSubcall / skippedTool / skippedNonText / skippedEmpty / skippedTooLarge / belowMinChars / noCandidate / ratioRejected / minSavingRejected / tokenRejected`，以及 `lastActionAt`。
   - 这样即使一次都没优化，`stats.json` 也会存在并显示 `hookCalls=88, seen=8, optimized=...`。
3. **`lib/optimizer.js`** — 每个分支都记对应计数；优化/去重/影子命中时更新 `lastActionAt`。
4. **`lib/config.js` + `cordis.patch.yml` + README** — `skipTools` 默认加入 `compress`。
5. **`test/workload.test.mjs`** — 新增 5 项回归测试：加载即写 stats、1.5k–8k 中段压缩并原样落盘、无触发也落盘并分类计数、shadow 不注册 batch_tools、10 条混合结果的端到端模拟。

测试总数：**28/28 通过**（`optimize.test.mjs` 18 + `v2.test.mjs` 5 + `workload.test.mjs` 5）。

## 模拟测试结果（真实会话结果 + 真实钩子 + 落盘/遥测）

用 `F:\deepseek\token-audit\simulate-replay.mjs --plugin installed` 对已安装的 0.2.1 副本做端到端模拟（假 Cordis ctx，真 `apply()` → `tools/post-execute` → spill → stats.json/calls.jsonl），不是只测纯函数：

| 场景 | hookCalls | seen | optimized | bytesBefore → bytesAfter | tokensSavedEst | 落盘精确校验 |
|---|---:|---:|---:|---:|---:|---|
| turn 42 正常模式 | 88 | 8 | **8** | 26,955 → 16,545 | **2,892** | 抽查 5/5 全等 |
| turn 41 正常模式 | 64 | 3 | **3** | 31,006 → 17,811 | **3,929** | 抽查 3/3 全等 |
| turn 42 影子模式 | 88 | 8 | shadowOptimized **8** | 0（不改输出） | shadow **2,845** | 不落盘 |

- 注册：正常模式注册 `batch_tools`；影子模式不注册。
- 跳过分类（turn 42 正常）：`belowMinChars=36`、`skippedTool=44`（含 read_image 37 + read/write 等 + compress 2）、其他 0。
- 说明：`tokensSavedEst` 是插件自身的粗估，不是账单实测；按本轮 55.4M 总 token 算，工具输出压缩本身只占很小比例（上下文 cache 占绝对大头），主要意义是覆盖 26–39% 的“合格工具输出”token。

## 文件位置

- 源码：`F:\deepseek\local-plugins\dsh-tool-optimizer\`（0.2.1）
- 已安装：`C:\Users\Lenovo\.dsh\profiles\desktop\node_modules\dsh-tool-optimizer\`
- tarball：`F:\deepseek\local-plugins\dsh-tool-optimizer\dsh-tool-optimizer-0.2.1.tgz`（profile `local-tarballs` 已同步）
- 备份：`F:\deepseek\backup\dsh-tool-optimizer-0.2.1-install-20261216-0420\`（含 0.2.0 安装目录、profile package.json、cordis.patch.yml）
- 模拟输出：`F:\deepseek\token-audit\data\sim-installed-turn42\`、`sim-installed-turn41\`、`sim-installed-turn42-shadow\`
- 诊断脚本：`F:\deepseek\token-audit\check-trigger.mjs`、`simulate-replay.mjs`、`verify-install.mjs`

## 生效状态与睡前说明

插件的改动已安装到 profile，`verify-install` 显示：`version 0.2.1`、`engines.dsh` 满足、`in bundles: true`、`shadowMode: false`、`skipTools` 含 `compress`。

但**正在运行的 DeepSeek Harness 进程仍加载着旧的 0.2.0 模块**，Cordis 不会自动替换已加载代码。重启后（完全退出再打开）：

1. 无需任何配置，默认就是 `enabled: true, shadowMode: false, profile: balanced`。
2. 启动约 1 秒后检查 `C:\Users\Lenovo\.dsh\tool-optimizer\stats.json`，应出现 `"loads": 1` 和 `lastLoadAt`。
3. 做任意一次带工具调用的任务后再看该文件：`hookCalls` 应 > 0；`optimized`/`seen`/跳过原因会显示这次到底有没有合格输出。
4. 若压缩触发，`calls.jsonl` 会多出 `action: "optimized"` 行，`完整原文：` 指向的 spill 文件就是逐字节原文。
