# DeepSeek Harness 插件 Token 审计 + 工具调用优化插件

审计时间：2026-12-16 02:10–02:30（UTC+8）
运行环境：DeepSeek Harness 0.3.0-rc.2（`G:\新建文件夹 (2)\DeepSeek Harness.exe`），profile `desktop`

---

## 一、结论摘要

1. **现有插件里真正大幅省 token 的只有一个：`billion-context` 0.1.219**，且正在运行（本地代理 `127.0.0.1:18787`，node PID 28108）。
   - 累计总账（1086 个会话 / 12024 次请求 / 607 次折叠）：实际输入 **25.233 亿** tokens，净省 **68.113 亿** tokens（压缩前基线约 93.347 亿，**省 72.97%**）。
   - 金额口径（插件自己的费率模型，USD）：花费 **$9.36**，省下 **$19.09**（基线成本约 $28.45，**省 67.1%**）。
   - 缓存命中率 99%（cached 24.94 亿 / 输入 25.23 亿 = 98.84%）；压缩自身成本（重付 881 万 tokens + 摘要 15.4 万 tokens）仅占毛节省的 **0.13%**。
   - 有 4 个会话因折叠重付/摘要成本出现小额负收益，合计约 **-$0.049**，整体可忽略。
2. **dsh-ops 的 spill 只记录了 1 次**：180,215 B stdout 落盘（约 4.5 万 tokens 的单次大输出被截断为预览），量级很小；它主要价值是工具调用更快、更稳，不是省 token。
3. **ModLens 目前等于没生效**：状态文件显示 5 个可复用 CLI 全部 `cliFound: false`，没有配置视觉引擎，也没有任何调用/节省记录；图片仍通过 `read_image` 进入上下文（`: `缓存会话里 images 计数最高 109 张/会话`）。
4. **`dsh-pet` 是净消耗**：后台"碎碎念"累计 655 次请求、288,151 输入 tokens + 6,276 输出 tokens，缓存命中 0%，插件估算成本 **$0.047**（约 ¥0.34）。金额很小，但方向是"花钱"。
5. 其余插件（dsh-context、whale-widget、effort-slider、dshmarket、skills-manager、better-sidebar、skill-explorer、wallpaper、remotion）都不直接省 token：`dsh-context`/`whale-widget` 是观测面板，其余是 UI/工具。
6. **自研插件 `dsh-tool-optimizer` 0.1.0 已完成并装入 profile**（`bundles` 22 项，含新插件），重启 Harness 后在「设置 → 插件 → 已安装」应可见。它只挂一个 `tools/post-execute` 前置钩子，对超大工具输出做可逆压缩，**零网络、零子进程、零第三方依赖、不新增任何工具 schema**。13 项测试全过；合成样例省 **27.8%–88.8%**。

---

## 二、现有插件逐个审计

| 插件 | 版本 | 类型 | 对 token 用量的作用 | 实测量化 |
|---|---|---|---|---|
| **billion-context** | 0.1.219 | 上下文压缩/代理 | **大幅节省（核心）** | 净省 68.113 亿 tokens（-72.97%），省 $19.09 vs 花 $9.36；607 次折叠；命中率 99%；自身开销 0.13% |
| dsh-ops | 0.5.8（GitHub tgz） | 原生 bash/文件工具 | 少量节省 + 提速 | spill 台账仅 1 条：180,215 B（约 4.5 万 tokens 单次） |
| @liustack/modlens | 3.28.1 | 外部视觉 OCR | 理论可省图片 tokens，**实测未生效** | `~/.modlens/auto-cache.json`：5 个 CLI 全部 `cliFound:false`，无用量记录 |
| dsh-pet / @linxin666/dsh-pet | 0.4.14 / 0.4.26 | 桌宠/碎碎念 | **净消耗** | 655 次 LLM 请求，288,151 输入 + 6,276 输出，0% 缓存命中，$0.047 |
| dsh-context | 0.95.2 | 上下文透视面板 | 0（纯观测，反而给了本次审计数据） | 只写本地缓存 shard，不调模型 |
| dsh-whale-widget | 0.4.2 | 余额/消费挂件 | 0（只读余额） | 45 个活跃日累计 ¥166.25；12-15 ¥16.62；12-16 截至 02:13 ¥2.06 |
| dsh-codex-effort-slider | 2.0.5 | 推理档位滑条 | 0（但它是"降档省 token"的执行口） | profile 默认仍是 `reasoningEffort: max` |
| dshmarket / skills-manager / skill-explorer / better-sidebar / wallpaper-engine / dsh-remotion | — | UI / 管理 / 媒体 | 0 | 无 LLM 调用记录 |

> 金额口径说明：billion-context 的 `costUsd/savedUsd` 按它内置费率模型估算，`savedUsd` 是"假如没有压缩、按缓存计价本应多付的钱"，不是账单退款；鲸鱼挂件记录的是账户余额实际扣减（CNY）。两套口径不要直接相加。

### billion-context 细节（`GET http://127.0.0.1:18787/__bili/overview`）

- 折叠贡献最大的是 2 个超长会话：`session-77b06311…`（4398 次请求、254 折、净省 49.6 亿 tokens、省 $14.51 / 花 $3.38）与 `session-26b28b69…`（1500 次请求、125 折、净省 7.41 亿 tokens、省 $1.80 / 花 $0.56）。
- 有 13 个会话发生了折叠，合计毛节省 68.20 亿 tokens；`grossSavedTotal 6,820,312,174`、`netSavedTotal 6,811,347,545`、`repayTotal 8,810,371`、`summaryCostTotal 154,258`。
- 另有一个"实时"口径 `tokensSaved = 5,274,904`（各会话当前上下文估算之和），与累计折叠总账不是同一个指标；本报告主用累计总账。

---

## 三、还有哪些地方可以优化（按影响排序）

数据来自 `dsh-context` 缓存（17 个会话的当前上下文快照，合计 4,799,609 tokens；仅代表缓存到的会话）：

| 组成 | tokens | 占比 |
|---|---:|---:|
| 工具结果 `tool` | 1,399,268 | **29.2%** |
| 推理 `assistantReasoning` | 1,489,343 | **31.0%** |
| 工具 schema `tools` | 646,882 | **13.5%** |
| 其他（system/inject/skill/调用参数等） | 1,264,116 | 26.3% |

1. **推理档位过高（最大杠杆）**
   `cordis.patch.yml` 默认 `reasoningEffort: max`；17 个会话推理占当前上下文 31%，最高单会话 52%（`session-3893e7bc`：245,344 / 473,699）。日常任务降到 high/medium（用 effort-slider 记忆档位）可直接砍掉一大块重复上下文；难题再拉满。
2. **超大工具输出（本插件主攻方向）**
   工具结果占 29.2%，单会话最高 312,837 tokens（`e2f26876`，占该会话 33%）。高频大户是 `ops_bash`（1048 次/会话）、`pwsh`、`read_image`、`web_fetch`。建议除插件外，养成"长日志先重定向到文件，再 grep/read offset"的习惯。
3. **工具 schema 固定开销异常高（6/17 个会话）**
   `c50c7d73`/`9a3950b9`/`04567f9e`/`d87433f7`/`0a440b62`/`de2f6fbd` 这 6 个会话的 `tools` 约 **93,711–95,022 tokens**，占当期上下文 **21%–61%**；其余会话只有约 11,100–11,900。这是每次请求都要带上的固定前缀（即使缓存命中仍占窗口/影响注意力）。建议排查这些会话使用的 agent preset / 模式，裁剪该 preset 可见工具或减少同时启用的 MCP/团队工具。注：缓存里只存了 token 数没存工具清单，具体是哪个 preset 需要进一步确认。
4. **超长会话不换新**
   `session-77b06311` 4398 次请求、输入 12.34 亿 tokens；长会话即使 99% 命中缓存，单次 miss 也很贵，且会话文件越大越慢。billion-context 已把宿主自带自动压缩关掉，建议阶段性重开新会话做新任务。
5. **桌宠后台调用**
   `dsh-pet` 的碎碎念（`whisperEnabled: true`）持续产生 0% 缓存的短请求；不使用可关掉 `whisperEnabled`，或降低触发频率。
6. **ModLens 视觉链路**
   目前未配置引擎 = 图片照常走 `read_image` 计费。若经常读图，配置一个免费视觉引擎（如 Gemini API key）才能真正省下图片 token；不配则建议卸载/禁用少一个加载项。

---

## 四、GitHub 候选调研与安全评估

| 仓库 | 星标/许可 | 做法 | 安全/适配评估 |
|---|---|---|---|
| [vibe-any/dsh-plugin-save-token](https://github.com/vibe-any/dsh-plugin-save-token) | 99★ / MIT，2026-10-24 停更 | `tools/post-execute` 前置 + `llm/stream` + `agent/pre-step`，结构感知压缩/TOON 表化/落盘/去重，带 Web dashboard 与 client bundle | 代码成熟、有单测和 A/B 基准；但体量大（含浏览器端 UI 与 HTTP 路由），发布早于 0.3.0-rc.2，未在该版本验证；暂不整包引入 |
| [MuTao106/dsh-token-squeeze](https://github.com/MuTao106/dsh-token-squeeze) | 0★ / MIT，2026-11-27 | 同一 `tools/post-execute`：去噪/JSON/预算截断/去重，直接写 `~/.dsh/token-squeeze/spill` | 代码短、思路清晰；但星标 0、无社区验证，依赖 `@deepseek-ai/schemastery` 与 `zod` 风格的 Config 导出 |
| [nalou1/dsh-token-slimmer](https://github.com/nalou1/dsh-token-slimmer) | 1★ / MIT，2026-12-13 | 同款可逆压缩 + 去重 + `save_token_expand` | `cordis.patch.yml` 里写死 `name: "@local/dsh-token-slimmer"`，与包名 `@nalou1dev/dsh-token-slimmer` 不一致，安装易踩坑 |
| [kipozannaki/DSH-Headroom-Plugin](https://github.com/kipozannaki/DSH-Headroom-Plugin) | 0★ / Apache-2.0 | MCP 引入 Headroom（`uvx --from headroom-ai[mcp]`） | 需要 uv + Python 运行时、经由外部代理/MCP，攻击面与依赖链最大，不选 |

**结论**：没有发现"高星 + 明确适配 0.3.0-rc.2 + 极简可审计"三者兼备的现成包，因此自研。设计只保留被多个项目验证过的安全模式（可逆落盘、双闸门、按会话去重），去掉网络、子进程、UI 与服务注册。

---

## 五、自研插件：`dsh-tool-optimizer` 0.1.0

位置：
- 源码/包：`F:\deepseek\local-plugins\dsh-tool-optimizer\`
- 已安装：`C:\Users\Lenovo\.dsh\profiles\desktop\node_modules\dsh-tool-optimizer\`；tarball 副本在 `…\profiles\desktop\local-tarballs\`
- profile 备份：`F:\deepseek\backup\dsh-tool-optimizer-install-20261216-0221\`

### 工作方式

只注册 `ctx.on('tools/post-execute', handler, { prepend: true })`：

1. **去噪**：ANSI 转义、`\r` 进度覆盖、连续空行、长段完全相同的连续行（折叠并注明重复次数）。
2. **JSON**：minified 无损压缩；≥12 行同构对象数组转 `#json-table`（表头列名 + 每行 TAB 分隔 JSON 值，键名只出现一次，无损可逆解析）。
3. **预算窗口**：超过 `budgetChars`（默认 12000 字符）时保留头/尾，按预算从被省略中段挑出 error/fail/exception/timeout/报错 等关键行并标注原行号；长度也按预算收紧。
4. **重复折叠**：同会话、同工具、同参数、逐字节相同且 10 分钟内重复出现的非错误输出 → 一行 stub 指向前次；错误结果不去重。

### 安全保证（针对这台机器踩过的坑）

- `engines.dsh: ^0.3.0-rc.2`，已用 profile 的 semver 以 `includePrerelease:true` 校验通过；`cordis.patch.yml` 已用 js-yaml 解析通过。
- 不 import 任何 `@deepseek-ai/*`，只用 Node 内置模块；即使宿主 API 变动也不会因缺包炸启动。
- 所有异常在监听器内吞掉并原样 `return decision`；`ctx.effect` 也包了 try/catch。
- 原文落盘优先用宿主 `spillStore.saveText()`（rc.2 已确认存在该服务，`dsh-spill-policy` 同款调用），没有则写私有目录（0700/0600/`wx`）；**落盘失败直接放行不压缩**。
- 双闸门：最终字节 ≤ 原文 × 0.75 且至少少 600 B，并且估算 token 严格下降，才替换；通知头里的定位路径算在最终字节内。
- 跳过 `read`/`write`/`edit`/`apply_patch`/`read_image`、图片等非纯文本块、`decision.value` 替换、嵌套（PTC/子代理）调用。
- 不提供 dashboard/client 前端：避免多余的 Web 路由与加载风险，也**不新增工具 schema**（不花额外 prompt token）。
- 统计写 `~/.dsh/tool-optimizer/stats.json`（800ms 防抖、原子写、失败不影响调用），字段含 `optimized/deduped/bytesBefore/bytesAfter/tokensSavedEst/byTool`。

### 验证结果

- 测试：`node --test` → **13/13 通过**（去噪/JSON 表无损/窗口保留 ERROR/落盘原文逐字节一致/重复折叠/跳过 read/落盘失败放行/spillStore 优先/stats 累计）。
- 安装校验：模块导出 `apply,name`；`engines.dsh` 命中 0.3.0-rc.2；YAML patch 正常；profile `bundles` 含 `dsh-tool-optimizer`；`dependencies` 为 `file:./local-tarballs/dsh-tool-optimizer-0.1.0.tgz`。
- 合成基准（`F:\deepseek\token-audit\benchmark-results.json`）：

| 样例 | 前 | 后（正文） | 估计省 |
|---|---:|---:|---:|
| 1200 行 ANSI 构建日志 | 93,250 B / 25,903 tok | 10,451 B / 2,904 tok | **88.8%** |
| 300 条对象 JSON（pretty） | 36,002 B / 10,001 tok | 6,598 B / 1,833 tok | **81.7%** |
| 700 行进程表 | 35,144 B / 9,763 tok | 8,048 B / 2,236 tok | **77.1%** |
| 400 行 ANSI 测试输出（带空行） | 15,189 B / 4,246 tok | 11,189 B / 3,135 tok | **27.8%**（去噪无损，未触发截断） |

说明：上限 88.8% 含窗口截断；实际节省取决于真实输出大小，**上线后看 `stats.json` 的 `tokensSavedEst` 才是真实值**（估算器按 ASCII/3.6 + 非 ASCII×0.9 计，非官方 tokenizer）。

### 安装状态 / 下一步

- 已写入 profile `package.json`（dependencies + bundles）并复制进 `node_modules`。**需要完全退出并重启 DeepSeek Harness 后生效**。
- `pnpm-lock.yaml` 未能用 pnpm 重新生成：profile 里 `dsh-ops` 是 GitHub URL 依赖，pnpm 离线模式找不到它的缓存包（不是本插件的问题）；当前 `package.json` 与 `node_modules` 已是可用状态。以后在联网环境跑一次 `pnpm install` 会自动把本地 tarball 记入 lockfile。
- 回滚：用备份目录里的 `package.json.bak` 覆盖，删除 `node_modules\dsh-tool-optimizer` 重启即可。
- 卸载/清理：从 bundles/dependencies 移除；手动清理 `~/.dsh/tool-optimizer\`（spill 与 stats）；宿主 spillStore 的落盘文件由 DSH 自带 30 天清理策略处理。

---

## 六、工作区文件与清理建议

保留（有用的产物/证据）：
- `F:\deepseek\local-plugins\dsh-tool-optimizer\` —— 插件源码、测试、README、tgz
- `F:\deepseek\token-audit\REPORT.md` —— 本报告
- `F:\deepseek\token-audit\data\bili-overview.json`、`bili-sessions.json`、`context-summary.json` —— 审计原始数据快照
- `F:\deepseek\token-audit\benchmark.mjs`、`benchmark-results.json`、`verify-install.mjs` —— 可复现脚本
- `F:\deepseek\backup\dsh-tool-optimizer-install-20261216-0221\` —— 安装前 profile 备份

已清理中间文件（本次已删除）：
- `F:\deepseek\token-audit\research\`（从 app.asar 抽出的参考源码、候选仓库文件，约 1.4 MB）
- `F:\deepseek\token-audit\data\bili-cache-report.json`（147 KB 逐请求缓存报告）、`tree-save-token.json`（GitHub 文件树）
- 插件单测在系统临时目录生成的 `toolopt-*` 目录
