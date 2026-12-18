# dsh-tool-optimizer 0.6.2

> 我不太懂代码，查到现在占用token最多的行为是工具调用，查了一下GitHub库发现类似的插件比较少，所以让deep seek自行写了一个节约工具调用和优化chatcut？的小插件来剩token，经过少量任务监测来看，节约token的量还是挺可观的，具体还需要看到的大家自行测试，因为担心插件影响原模型工作效率和质量，所以也监测了，暂时没发现会导致效率和质量降低的迹象。

DeepSeek Harness（DSH）本地插件：在工具结果进入模型上下文前做**原文可恢复的工具结果瘦身**，带明确的有损/无损标签、行号回读工具、失败降级、可选的 `batch_tools`（0.5.0 起带任务调度）与本地统计看板（含净节省账本）。

> **准确说法**：插件压缩的是模型可见文本，可能是**无损重编码**、**有损规范化**或**有损截断**；被替换的完整原文会先写入 spillStore/本地 spill 目录（附 SHA-256 校验），可用 `optimizer_expand`（或 `read/grep`）按行号回读。回读会增加工具调用和上下文开销，不等于“任务一定零影响”。

- 版本：`0.6.2`（Tool Registry 作用域兼容性修复：三态校验 + 受控降级；修复 0.6.0 在真实受限工具视图下把 `pwsh/grep/glob` 误判为未注册、导致优化全部失效的问题）
- 语言/依赖：纯 JavaScript ESM（插件源码要求 Node ≥22），**零第三方依赖、零 `@deepseek-ai/*` import**
- 插件自身：无网络请求、无子进程、无遥测上传
- 许可：MIT（见 `LICENSE`）

## 0.6.2 Tool Registry 作用域兼容性修复（优先于下方所有历史说明）

0.6.0 上线后真实环境监测发现：`ctx.tools.getAll()` 返回的是**当前作用域视图**（无参时仅 unscoped/root 视图），不是全局注册表。在受限 root（如 PTC）下，`pwsh/grep/glob/web_fetch` 等白名单工具虽在实际执行、却不在该视图里，被 0.6.0 的「注册名 + schema 哈希」校验误判为 `missing_in_host` → 全部 `skippedUnregisteredTool`，优化失效（实测一次窗口内 28 次 `pwsh` 调用、0 优化）。

0.6.2 修复：

- **三态判定**：`verified`（观察到定义且 schema 哈希匹配）/ `rejected`（能确认不存在，或 schema 明确漂移——绝不降级）/ `unknown`（视图不足，不等于未注册）。核心原则：`ctx.tools.getAll()` 看不到 **不是** 工具不存在的证据。
- **证据优先级**：Hook 携带的 `exec.definition`（宿主已解析并实际派发的定义）> 视图正向存在 > 静态基线；`exec.definition` 是判定真实存在与 schema 的最强证据。
- **受控降级**：仅 `unknown` 分支可降级，且仍须通过 `allowTools` 白名单；**不授予**批处理/重试资格；schema 漂移一律拒绝；失败仍回退原输出。新增配置 `toolRegistryUnknownDowngrade`（默认 true）。
- **观测分列**：`stats.json` 新增互斥三态计数 `registryVerified / registryRejected / registryUnknown` 与 `registryVisibilityUnknown`（scope 不可见）、`skippedSchemaMismatch` 等原因字段；旧的 `skippedSchemaChanged` 兼容别名保留。
- **二次审查修复**：① 通配口径一致——`allowAllTools:true` / `allowTools:['*']` 现在在 adapter 层同样识别（仅作用于 unknown 降级分支，不放宽 schema 漂移边界）；② registry 不可用时先收集 `exec.definition` 再判可用性，避免最强证据被丢弃而使 schema 漂移被误降级。
- **测试**：全套 **125/125 通过**（原 102 + v9 12 + v10 11）；真实数据回放（受限 29 工具视图 + 从活跃会话抓取的真实 `pwsh/grep/glob` 输出）确认 `registryRejected=0`、三工具不再被误判未注册，`grep` 3,097→1,001 B、`glob` 4,003→2,192 B 正常进入优化。token 数均为估算，非账单节省。
- **发布说明**：`0.6.2` 为 bug 修复 minor 版本，配置与 0.6.0 兼容；从 0.6.0 升级只需替换插件包，无需改 `cordis.patch.yml`。

## 0.6.0 工具生态适配（优先于下方 0.5.1 历史说明）

- **运行时工具适配层**：新增 `lib/tool-adapter.js` + `lib/host-tool-baseline.js`，通过 `ctx.tools.getAll()` 读取真实注册列表，并以「注册名 + 规范化 parameters schema SHA-256」与审计快照比对；未知工具、schema 变化、配置了但宿主不存在的工具均保守跳过并记录明确原因。
- **默认准入迁移到真实工具名**：默认 `allowTools` 为 `web_fetch / web_search / pwsh / grep / glob`；`skipTools` 额外默认保护 `send_message`；`search_context` 默认不进入 allowTools（显式 opt-in 才可评估）。旧 `ops_bash / ops_glob / ops_grep / ops_status / ops_inspect_local_file / list_dir` **不自动映射**，只作为诊断提示。
- **专用输出策略**：`pwsh` 保留完整 stderr、退出/超时/信号/截断标记、全部强错误行和代码/异常上下文；`grep` 保留表头、文件路径、行号、匹配文本、尾注与缺失块中的强错误匹配；`glob` 保留精确路径、原始顺序和宿主页脚。三者均有独立质量校验，不削弱原有强错误/JSON 校验。
- **批处理/重试仍独立**：默认 `batchAllowedTools` / `batchRetryTools` 只使用真实只读工具名，**不含 `pwsh`**；把 `pwsh` 加入压缩白名单不会自动获得批处理或重试资格。
- **观测扩展**：`stats.json` 升至 v4（兼容 v1–v3 读取），新增 `toolEcology`（宿主注册数、遇到的工具数、配置缺失/未配置工具、匹配率、逐工具输出/候选/实际压缩字节、跳过原因、净估算 token）与 `readbackByTool`（回读归因到来源工具）。保留 `calls.jsonl` 只记优化/去重事件的旧语义。
- **测试**：原 90 项 + 新增 v8 12 项 = **102/102 通过**；模拟宿主实跑记录在 `validation/simulated-host/result.json`。真实 DSH 重启任务实跑尚未执行，不宣称已完成运行验证。
- **发布说明**：`0.6.0` 为功能/默认策略变更的 minor 版本（相对 0.5.1）：默认准入从旧 `ops_*` 迁移到真实 `pwsh/grep/glob`，并新增兼容/观测层；升级前请按 `reports/MIGRATION_ROLLBACK.md` 迁移配置并重启 DSH。
- **下方历史章节中关于 `ops_*` 默认值、旧 `allowTools`/`batchAllowedTools` 的描述已被本节覆盖**（保留用于追溯 0.5.1 历史）。

## 实测数据（第二次 Blender 建模任务，0.2.x 期间监测）

分三个口径看，不要混成一个数字：

| 统计口径 | 数值 | 能确认到哪一步 |
|---|---:|---|
| 工具输出字节 | 740,610 → 379,298 字节（减少 361,312） | ✅ **可以确认**：减少了 **48.8%** 的工具输出体积（实测） |
| 字节减少比例 | 48.8% | ✅ 同上 |
| 插件估算 Token | 约 100,348 Token | ⚠️ **可以估算**：原文输入规模约减少 10 万 Token（启发式估算，**不是真实 tokenizer / 账单 token**） |
| 实际 API 费用 | 尚无法确定 | ❌ **不能确认**：实际省了多少钱、真实 API usage 减少了多少 |

- 模型有 **4 次回读原文**，回读成本还没有扣除。
- 因此**不能直接换算成人民币节省金额**。最诚实的说法是：**48.8% 工具输出体积减少（实测）+ ≈100,348 估算压缩 Token（非已验证的账单节省量）**。
- 该数据来自 0.2.x 运行期间的真实任务监测；0.3.0 起默认更保守，不把旧数字当作新版本的账单承诺。

![demo](assets/demo.svg)

## 兼容性矩阵

| 项目 | 要求 / 实测 |
|---|---|
| 插件源码 Node | `>=22`（`package.json` 声明） |
| DSH 版本 | 本机开发实测基于 `0.3.0-rc.2`；`engines.dsh` 声明 `>=0.3.0-rc.2 <0.4.0`，覆盖 rc.2 / rc.3 / **rc.4** |
| DSH 最新正式预发布 | `0.3.0-rc.4`（2026-12-17）；相对 rc.3 仅做 Bash `description` 可选化的运行时/UI 修正与版本号更新，未改 post-execute、ToolDefinition.guidance、ctx.tools.execute 等插件依赖的 API |
| DSH 官方主分支参考 | 官方主分支 Node 要求 `^24.22.3 || >=26.13.1`；安装前以宿主自身要求为准。**rc.3 / rc.4 未做完整任务级回归**，但已做差异审阅与 rc.4 参数透传测试 |

### DSH 0.3.0-rc.4 兼容性（2026-12-17）

- rc.4 相对 rc.3 的功能差异仅一项：Bash 工具执行时允许省略 `description` 参数；其余约 300 个变更文件是各包版本号同步，另有 4 个 UI/tool-card 文件。经审阅，**插件依赖的三个契约均未变化**：`ctx.on('tools/post-execute')`、`ctx.tools.execute()`、`ToolDefinition.guidance`。
- 因此插件代码与 `engines.dsh` 范围无需修改；`batch_tools` 对子工具 `arguments` 始终原样透传，不会强制注入 `description`，rc.4 下 `{ cmd: "..." }` 可直接运行。测试 `test/v7.test.mjs` 新增 rc.4 兼容性断言（无 description 的 ops_bash 调用原样转发）。
- 这项更新只改善与新版 Bash 参数的兼容，**不改变默认白名单**：包默认仍不对 `ops_bash` 做压缩/批量准入，本机需 profile 显式开启。

## 架构（v5，按层拆分）

```
lib/
  index.js              Cordis 入口：装配各层、注册 post-execute / batch_tools / optimizer_expand、清理与 flush
  config.js             默认值 + 三档预设 + 配置归一化 + 逐工具覆盖 configForTool()
  policy.js             allowlist 准入、敏感工具/密钥识别、输出类型分类（strict/structured/search/tabular/log/text）+ 媒体块识别
  router.js             策略路由：输出类型 → strategy / 风险等级 / 是否允许有损
  tokens.js             UTF-8 字节数 + 启发式 token 估算（不是模型分词器）
  net-savings.js        净节省账本：measured / estimated / pluginOverhead / billing(unavailable) / unattributable
  quality.js            质量保护层：JSON 字段覆盖、省略区间与标记一致性、强错误行保留校验
  budget.js             Token 预算：单轮累计、重复工具计数、turnKey 推导
  optimize.js           策略编排门面，保留纯函数导出兼容
  transforms/
    denoise.js          ANSI/CR/空行/重复行规范化，显式标注 lossiness
    json.js             原始空白剥离（保留大整数/重复键/-0）+ 受约束的 JSON 表化
    table.js            分隔符表格（CSV/TSV/pipe）行号采样窗口
    search.js           搜索结果：按排名保留前 N 条 + 采样 + 省略行号区间
    window.js           日志/文本窗口：头尾 + 重要行(带上下文) + 状态行 + 中部等距采样 + 长文本结构索引 + 丢弃错误行计数
  spill.js              原文落盘（宿主 spillStore 优先）+ SHA-256 校验 + id→locator 映射 + 保留期/配额清理
  expand-tool.js        optimizer_expand：按 id/locator + 行号/模式精确回读（仅限本地 spillDir）+ 哈希校验 + 回读 token 计量
  optimizer.js          tools/post-execute 处理器：策略门禁、去重、压缩、影子模式、失败退避、预算 stub、质量门禁、strict 模式
  batch-tool.js         batch_tools 定义：dependsOn 波次调度、重复检测、失败重试、部分异常恢复、批次审计
  telemetry.js          stats.json（v3）+ calls.jsonl + batch-calls.jsonl
scripts/
  dashboard.mjs         读取运行时元数据生成本地 HTML 看板（含 Net Savings 账本）
  demo.mjs              可复现合成演示，生成 demo/DEMO-OUTPUT.md 与 demo/dashboard.html
```

依赖方向：`index → {config, telemetry, spill, optimizer, batch-tool, expand-tool, net-savings}`；`optimize → {router, tokens, transforms}`；`router → policy`；`optimizer → {router, quality, budget}`；`quality → transforms`；纯函数不依赖 Cordis。

## 0.5.0 新增（五个方向）

1. **净节省统计系统（Net Savings Engine）** — `lib/net-savings.js`，`stats.json` 升到 v3 并分账：`tokensBeforeEst` / `tokensAfterEst` 记录压缩前后估算 token，`optimizer_expand` 每次返回都累计 `readbackTokensEst`，`schemaOverheadTokensEst` 按注册的插件工具 schema + guidance 计算单请求开销估算。账本严格分开 **measured**（字节/调用数）、**estimated**（启发式 token，含 readback 扣减后的净估算）、**billing**（provider 用量/费用，`status: "unavailable"`，本插件看不到）与 **unattributable**（缓存命中变化等不可归因项），不合成一个金额数字。dashboard 新增 Net Savings 表格。
2. **智能策略路由** — 新增 `lib/router.js` 与 `lib/transforms/search.js`。先识别输出类型再按风险路由：JSON→结构化（无损）；日志→错误优先窗口；搜索→按排名保留前 N 条 + 采样；普通文本→去噪 + 保守窗口；代码/Diff/配置/测试输出→`strict` 不动；图片/媒体块→完全透传（引用与元数据保留，不再尝试拼接文本）；超长文本→窗口之外再附**行号结构索引**便于按需回读；分类不确定（如带代码围栏、代码特征分数介于 0.22–0.30）→宁可不压缩（`uncertainSkip`，默认开）。
3. **Token 预算管理** — `maxResultTokens`（单次结果上限，0=关）与 `maxTurnOutputTokens`（同一 session+turn 的累计工具输出上限，0=关）：超预算时不返回正文，改为 spill 原文 + 行号索引 stub，指引用 `optimizer_expand` 按行回读，`calls.jsonl` 记 `action: "budget-stub"`。`repeatToolWarnAfter`（默认 5 次）在同一会话重复调用同一工具时在结果头部提示合并/复用。turn 身份优先取 `exec.toolStep.turn/turnId/turnIndex`，缺失时退化为 session 级预算。
4. **批处理升级为任务调度** — `batch_tools` 每条调用可带 `dependsOn: [1-based indices]`，按拓扑波次执行（无依赖同波，宿主调度器对并发安全工具并行、独占工具作 barrier；`batchMaxParallel` 可透传 `maxParallelToolCalls`）；重复的 (tool + 规范化 arguments) 只执行一次、后续标记 `DUPLICATE of [n]`；失败/缺失的只读工具可独立重试（`batchMaxRetries` 默认 **0=关**，`batchRetrySideEffects` 默认 false，副作用工具不自动重试）；依赖失败则跳过并标记 `SKIPPED`；环依赖/非法 dependsOn 预检查整批拒绝、零执行；批次审计与 stats 记录 `waves / retries / duplicates / skipped / savedRoundTrips / outputBytes / outputTokensEst / durationMs`。所有子调用仍经宿主审批、守卫与取消管线。
5. **任务质量保护层** — `lib/quality.js` 在任何候选替换输出前校验：无损 JSON（`json-min` 逐字节等于原文去空白；`json-table` 行数/列覆盖/单元格可解析）、省略区间合法且正文含对应 `[... omitted Lx-Ly` 标记、强错误行要么保留要么被计数并显式标记（默认 `allowOmittedErrors: false` 时只要有强错误行被丢就退回原文）。spill 落盘写 `.meta.json`（SHA-256/字节/工具/时间），`optimizer_expand` 回读前校验，哈希不符拒绝返回内容。`strictTools`（按工具）与 `strictMode`（全局）只允许无损重编码且禁用去重。窗口错误预算优先给主错误行再分配上下文行，避免上下文挤掉真正的报错。

## 0.4.1 修复：让 batch_tools 真正被模型使用（清单式批量工作流）

- **系统提示注入**：通过 DSH 官方 `ToolDefinition.guidance` 注册 `tool:batch_tools` 系统提示段（order `TOOL_WORKFLOW`），明确要求模型「先写清单 → 每轮把独立调用放进一个 batch_tools 批次 → 逐条核对 OK/ERROR/MISSING 后继续」；`batchWorkflowGuidance: false` 可关闭。此前只有一段工具 description，模型根本没调用。
- **默认批量白名单改为真实 DSH 工具名**：旧默认 `read/glob/grep/list_dir` 在 DSH 里并不存在（实际是 ops_*），等于默认白名单几乎全废；现为 `ops_glob / ops_grep / ops_inspect_local_file / ops_status / job_list / job_output / list_agents / read / glob / grep / list_dir / web_fetch / web_search`（仍不含 ops_bash/write/edit，需显式 opt-in）。
- **description 强化**：首句改为 "PREFER THIS over separate calls..."，并动态列出可批量工具；支持用 `batchAllowedTools: ["ops_bash", ...]` 对本机显式开启 bash 批量。
- 测试：新增 `v5.test.mjs` 6 项（guidance 结构、真实工具名白名单、opt-in、注册、批量执行、非白名单拒绝），共 60 项。

## 0.4.0 新增

1. **`optimizer_expand` 回读工具**（`expandTool: true`，影子模式不注册）
   - 参数：`id`（头部 `[tool-optimizer #id]`）或 `locator`（完整原文路径）；`offset`（1-based 行号）、`limit`（默认 200、最大 1000）、`pattern`（区分大小写的子串搜索，带 `context` 上下文行）。
   - **安全边界**：只允许读取本地 `spillDir` 内的文件，拒绝任意路径读取；宿主 `spillStore` 的虚拟 locator 会明确提示改用宿主 retrieval hint。
   - 代价：常驻工具 schema 约 120–180 估算 tokens/请求；可设 `expandTool: false` 关闭（不影响压缩能力，模型仍可用 `read/grep` 按头部路径回读）。
2. **表格结构化压缩（`tabular` 模式）**：识别 CSV/TSV/pipe 等一致分隔符表格，保留表头 + 头尾行 + 带原始行号的中部等距采样；不做盲目头尾截断，也不与普通日志报错行启发式混用。
3. **失败退避（`failureBackoffMs`，默认 120000ms）**：同一会话出现错误结果后，接下来 2 分钟内跳过有损优化（仍保留错误结果原文），避免调试/排错阶段继续裁信息；可设 `0` 关闭。
4. **本地统计看板**：`dashboard.mjs` 读取 `stats.json`/`calls.jsonl`/`batch-calls.jsonl` 生成无外部资源的 HTML；显示优化、字节、估算 token、lossiness、跳过原因、回读调用/近似回读率、逐工具与批次审计，**只读元数据，不读原文**。
5. **可复现演示**：`npm run demo` 跑合成样例并生成 `demo/DEMO-OUTPUT.md`、`demo/dashboard.html`；仓库另附 `assets/demo.svg` 对比图。
6. **发行信息补齐**：`package.json` 增加 `repository/homepage/bugs/keywords`；README 增加一行安装命令；新增市场收录声明。

## 功能与安全边界

### 1. 工具输出瘦身：白名单准入优先

默认不再“除 `skipTools` 外全部可压缩”。准入顺序：

1. 硬跳过：`skipTools`（默认 `read/write/edit/apply_patch/read_image/compress/batch_tools`）与 `sensitiveTools`
2. 内置敏感命名保护：`git*`、`test*`、`pytest/vitest/jest`、`schema/config/settings`、`security/audit/permissions/credentials/secrets` 等按前缀/段名跳过
3. 显式关闭：`toolOverrides.<tool>.enabled: false`
4. 显式开启：`toolOverrides.<tool>.enabled: true`（例如想对 `ops_bash` 开启）
5. 白名单：`allowAllTools: true`、`allowTools` 含 `*` 或含工具名
6. 默认 `allowTools: ["web_fetch", "web_search"]`；`ops_bash` 与未知工具**默认不压缩**，需明确开启

内容级保护：`preservePatterns`（正则数组）、明显密钥/凭据样式的输出（私钥、`ghp_`、`sk-`、`AKIA`、Bearer 长串、`token=...` 等）直接跳过，不落盘、不替换。错误结果 `isError: true` 默认保留（`optimizeErrorResults: false`）。

### 2. 输出分类与策略路由

`policy.classifyOutput` 识别输出类型，`router.routeOutput` 按风险等级路由策略：

| 输出类型 | 路由策略 | 行为 |
|---|---|---|
| 代码 / diff / patch / 配置 / 测试器输出 | `strict-passthrough` | **不做任何变换**，不窗口、不去噪、不去重 |
| 分类不确定（代码围栏、0.22–0.30 代码特征分数） | `strict-passthrough` | `uncertainSkip: true` 时宁可不压缩；置 false 才降级为文本策略 |
| JSON 结构（`{...}` / `[...]`） | `structured-json` | 仅做 JSON 变换；**绝不使用纯文本窗口裁剪** |
| 分隔符表格（CSV/TSV/pipe） | `table-window` | 表头 + 头尾 + 行号采样，专用 table 窗口 |
| 搜索结果（多 URL + 编号/标签块） | `search-window` | 按排名保留前 `searchTopResults` 条，其余采样并标省略行号 |
| 带时间戳/日志级别的日志 | `log-window` | 头尾 + 重点行 + 中部等距采样 |
| 其他长文本 | `text-denoise-window` | 去噪 + 保守窗口（头尾 + 重点行 + 中部采样） |
| 图片/媒体块（含 `image` 等非 text block） | 透传 | 不拼接、不改写，媒体引用与元数据保留；计入 `skippedMedia`/`skippedNonText` |
| 超长文本（≥ `indexThresholdChars`） | 窗口 + 结构索引 | 头部附加行号化标题索引（最多 12 条）便于 `optimizer_expand` 定位 |

窗口（`transforms/window.js`）预算大致为：头部约 50%、尾部约 22%、重要行约 16%、中部采样约 12%；重要行包括强报错行（带上一行/后续上下文）、`exit code/status/result/summary/passed/failed/...` 状态行、弱错误行；中部在未选中行中**等距采样**（默认 balanced 12 行，`maxSampleLines` 可调）。输出中明确写出：

- 省略的**原始行号区间**：`[... omitted L31-L77 (...)]`
- 头部的可执行回读提示：`已省略原文 L31-L77 ... 回读：从 L31 起读取（read offset=31 limit=...）` 或 `optimizer_expand`
- 完整原文 locator 与宿主 retrieval hint

局限：任何窗口/采样都不能证明关键事实不会落在未采样行；模型需要精确信息时，应按 locator + 行号用 `optimizer_expand` 或 `read/grep` 回读原文。真正零截断请对相应工具 `enabled: false`。

### 3. 无损/有损标签

- `lossless`：JSON 原始空白剥离/受约束表化，不改变 token 语义
- `lossy_normalization`：ANSI/CR/空行等规范化（无内容折叠）
- `lossy_truncation`：窗口/表格采样、重复行折叠、去重 stub

标题栏与 `calls.jsonl` 的 `lossiness` 字段会明确记录类别。

### 4. JSON 正确性

- `json-min` 采用**字符串外原始空白剥离**，不经过 `JSON.parse` 再 `JSON.stringify`，因此保留超安全整数（如 `9007199254740993`）、`-0`、`1.0`/`1e2`、重复键与原始转义
- `json-table` 只在高置信条件下使用：先经元数据扫描，发现重复键、非安全整数、超精度浮点或 `-0` 时跳过表化，仅保留无损 raw minify
- 多文本块不再 `join('')` 拼接：`flattenPlainText` 仅接受**单个** text block（或字符串），多块直接跳过

### 5. 原文存储（spill）、回读与生命周期

- 优先 `ctx.get('spillStore').saveText()`；失败退回本地 `spillDir/session/tool-*.txt`（目录 `0700`、文件 `0600`）
- 0.5.0：本地 spill 文件旁写 `<file>.meta.json`（`sha256`、`bytes`、`tool`、`ts`）；`optimizer_expand` 回读前用内存哈希或 sidecar 校验 SHA-256，不符直接拒绝返回内容并报 `integrity check failed`；没有基线哈希时只返回计算出的哈希并标注 `unverified`
- `optimizer_expand` 的每次响应（含错误/无匹配）都按启发式估算累计 `readbackTokensEst`，净节省账本会用毛节省减去它
- 落盘失败或超限：原样放行，不替换输出
- `maxSpillBytes` 按 **UTF-8 字节数**判断
- 自动清理：`spillRetentionMs`（默认 7 天）过期删除；`maxSpillTotalBytes`（默认 200MB）超限按 mtime 从旧到新删除；`spillCleanupIntervalMs` 默认 1 小时节流（启动时会触发一次）；sidecar 与正文一同参与清理统计
- 内存维护最多 2000 个 `id → locator` 映射，`optimizer_expand` 可用 id；重启后仍可用头部 locator 路径（sidecar 仍可做哈希校验）
- **宿主 `spillStore` 是可替换服务**：插件自身不发网络请求，但原文最终存哪里取决于宿主配置；本地回退目录才是明确的本机私有目录
- 敏感提示：原文落盘可能包含 API Key、Token、内网地址、PII、堆栈路径等明文；本插件只跳过明显的密钥样式输出，不能替代脱敏。详见 `SECURITY.md`

### 6. `batch_tools` 语义契约

- **默认只允许安全只读/低副作用工具**：`ops_glob, ops_grep, ops_inspect_local_file, ops_status, job_list, job_output, list_agents, read, glob, grep, list_dir, web_fetch, web_search`；`ops_bash/write/edit/send_message` 等**默认拒绝**，需显式加入 `batchAllowedTools` 或设 `['*']`（不推荐）
- **审批与取消由宿主负责**：内部调用通过宿主 `ctx.tools.execute()` 发出，透传 `signal`、`agent`、`toolStep`；插件不合并审批，不绕过宿主策略/守卫
- **调度（0.5.0）**：每条调用可选 `dependsOn: [1-based indices]`，按拓扑波次执行（同波调用交给宿主 `executeToolBatch`：并发安全工具并行、独占工具 barrier；`batchMaxParallel > 0` 时透传 `maxParallelToolCalls`）；不假设宿主一定并行
- **重复检测**：同一批内 `(tool, 规范化 arguments)` 相同只执行一次，后续标记 `DUPLICATE of [n]` 且不返回重复内容（`batchDedupe: false` 可关）
- **失败重试**：失败/缺失的工具可按 `batchMaxRetries`（默认 **0=关**）或单条 `retries` 独立重试；重试资格来自**独立的** `batchRetryTools`（默认与已知只读白名单相同），`batchRetrySideEffects` 默认 false，`ops_bash` 等副作用工具不会自动重试。**把自定义工具加入 `batchAllowedTools` 只授予批量调用资格，不授予重试资格**；需要重试请同时加入 `batchRetryTools`。被策略拒绝的重试计入 `batchRetryPolicyDenied`。
- **依赖失败传播**：某调用依赖的前置结果为 ERROR/MISSING/SKIPPED 时，该调用不执行并标记 `SKIPPED (dependency #n failed; not executed)`
- **预检查失败 = 整批不执行**（空、超数量、黑名单、不在白名单、参数不可序列化、非法 `dependsOn`、依赖环）
- **宿主执行阶段失败**：按宿主返回的逐项结果展示；每项明确 `OK / ERROR / MISSING RESULT / NON-TEXT / DUPLICATE / SKIPPED`
- **宿主抛出部分异常**：若异常携带 committed/partial results 或 additionalContexts（兼容 `results`、`partialResults`、`committedResults`、`result.results`、`cause` 等结构），插件会恢复已提交结果并转发上下文，同时把批次标为 `partial_error`
- **非文本/多模态结果**：不会伪造文本内容；显示 `NON-TEXT` 并提示直接调用该工具
- **不重复压缩**：`batch_tools` 外层输出及嵌套/子调用输出不会被本插件再次窗口压缩（默认 `skipTools` 含 `batch_tools`，`exec.parent` 子调用跳过）
- **批次审计与成本统计**：`batch-calls.jsonl`（默认 `~/.dsh/tool-optimizer/batch-calls.jsonl`，1MB 轮转）记录 `batchId`、每条 `callId`、工具名、`status/approval/error 摘要`、`duplicateOf/skippedDependency/retries`，以及 `waves/retries/duplicates/skipped/savedRoundTrips/outputBytes/outputTokensEst/durationMs`；**不记录工具输出内容**
- **宿主会话日志**：调用 `ctx.tools.execute` 时不传 `log`，仅外层 `batch_tools` 进入会话日志；内层调用不单独写会话记录（这是刻意设计，代价是会话日志追溯粒度较粗，需查批次审计）
- 代价：`batch_tools` + `optimizer_expand` 的 schema/guidance 常驻开销由 `schemaOverheadTokensEst` 按定义估算并写入 stats（schema 约 500 估算 tokens/请求，宿主提示缓存可能吸收一部分）；`batchToolCalls` 长期为 0 时建议 `batchTool: false`

### 7. 净节省口径（0.5.0）、缓存安全与指标边界

- **缓存安全**：插件只改写“刚产生的工具结果进入上下文前”的那一条新消息，不改写历史消息、系统提示、工具 schema 或模型请求前缀；去重 stub、回读提示都是新结果。影子模式零修改。
- 净节省账本分三本账，不混成一个数字：

| 账本 | 内容 | 可信度 |
|---|---|---|
| `measured` | `bytesBefore/bytesAfter/bytesSaved`、优化/去重调用数 | 高（本地实测） |
| `estimated` | `tokensBeforeEst`、`tokensAfterEst`、`grossSavedTokensEst`、`readbackTokensEst`、`netSavedTokensEst = gross - readback` | 中低，启发式估算（ASCII/3.6 + 非 ASCII×0.9），**不是账单 token、不是模型真实 tokenizer** |
| `pluginOverhead` | `schemaOverheadTokensEstPerRequest`（注册的 `batch_tools`/`optimizer_expand` 定义 + guidance 的估算，单请求） | 估算；宿主提示缓存可能吸收，未折入 net |
| `billing` | 实际 API 用量/费用：`status: "unavailable"`，`apiMeteredTokens: null`，`apiCost: null` | **不可得**：插件看不到 provider billing，任何金额都必须另行核对账单 |
| `unattributable` | 提示缓存命中变化、系统提示变化、模型行为变化 | 不可归因 |

- `tokensSavedEst` 保留为旧字段（与 `tokensBeforeEst - tokensAfterEst` 一致）；`netSavedTokensEst` 可能为负（回读很多时），不强行截断
- `expandCalls` / `expandLinesReturned` 仍为本地元数据；`expandCalls/optimized` 仅为近似回读率，回读 token 估算已用于扣减 net
- 节省数字**没有计入**模型因回读 spill 产生的额外 tool call 轮次、重试/步数变化、真实 tokenizer 差异与宿主缓存变化；净收益可能低于静态输出缩减
- 工具输出只是整个请求上下文的一部分；不要只引用字节降幅宣传整体效果
- 本版本仍未做真实模型 A/B 任务正确性回归；已发布包 84 项测试，工作区未发布改动后为 89 项（新增 5 项，见下）

## 0.5.1 修复：batch_tools 引导与默认白名单一致

0.5.0 的 `batch_tools` 描述/system guidance **硬编码**了 "e.g. several ops_bash checks"，但包默认 `batchAllowedTools` 不含 `ops_bash`（安全设计：副作用工具需显式开启）。结果是默认配置下模型被引导"把多个 bash 放进批次"，执行前却被准入检查拒绝——引导与准入自相矛盾。

0.5.1 改为**按实际白名单动态生成举例**：只有 `ops_bash` 真在 `batchAllowedTools`（或 `*`）里，才在引导中推荐它；否则只举白名单里真实存在的只读工具。**仅改引导文本，不改准入逻辑、不放宽默认白名单**，副作用/bash 仍需用户显式开启（见 `batchAllowedTools` / `batchRetrySideEffects`）。本机此前已通过 profile patch 开启 ops_bash，行为不受影响。

### 0.5.1 之后的源码改动（仍标 0.5.1，暂未打新 tgz）

两处来自源码复核的改进已在 GitHub 源码中提供，但**未升版本、未发官方帖、未重打 0.5.1 tgz**：

1. **重试授权与批量授权分离**：`retryAllowed()` 不再引用硬编码的 `DEFAULT_BATCH_ALLOWED_TOOLS`，改为读取显式 `batchRetryTools`；自定义只读工具加入 `batchAllowedTools` 后，还需加入 `batchRetryTools` 才会自动重试。策略拒绝计数 `batchRetryPolicyDenied`。
2. **三层归因数据**：`stats.skipByTool[tool][reason]` 按工具记录每一种跳过原因（`skippedNotAllowed`、`belowMinChars`、`qualityRejected` 等），并补齐 `spillFailed` / `finalRatioRejected` / `finalMinSavingRejected` / `finalTokenRejected`。`calls.jsonl` 语义不变，仍只记录实际优化/去重，不混入跳过记录。

三层分别看哪里：

| 层 | 问题 | 数据来源 |
|---|---|---|
| ① 模型选择 | 模型是否调用 Bash / batch_tools | DSH 会话日志的 tool call 轨迹（插件不决定模型选择） |
| ② 批量准入 | batch_tools 是否接受该工具 | `stats.batchRejectedCalls` + `batch-calls.jsonl` 的 `rejected_precheck` 与逐条 `error: not in batchAllowedTools` |
| ③ 压缩准入 | 工具结果是否进入压缩器 | `stats.skipByTool`、`stats.byTool`、`calls.jsonl` |

默认包仍不把 `ops_bash` 放进 `allowTools` / `batchAllowedTools`；本机 profile 可显式开启。未做真实模型 A/B 前，不把任何一层的变化归因成费用节省。

## 配置项（profile `cordis.patch.yml` 按 id `tool-optimizer` 覆盖）

| 分组 | 关键项 | 默认 |
|---|---|---|
| 总开关 | `enabled` / `shadowMode` / `profile` | `true` / `false` / `balanced` |
| 准入 | `allowTools` / `allowAllTools` / `sensitiveTools` / `skipTools` / `preservePatterns` | `["web_fetch","web_search"]` / `false` / `[]` / 见 yml / `[]` |
| 错误与退避 | `optimizeErrorResults` / `failureBackoffMs` | `false` / `120000` |
| 压缩 | `minChars` / `errorMinChars` / `budgetChars` / `headLines` / `tailLines` / `maxErrorLines` / `maxLineChars` / `maxSampleLines` / `minSavingChars` / `keepRatioMax` | 1500 / 4000 / 8000 / 80 / 35 / 30 / 320 / 12 / 300 / 0.80 |
| 变换开关 | `dedupe` / `dedupeTtlMs` / `denoise` / `jsonCompact` / `jsonTable` | true / 600000 / true / true / true |
| 回读工具 | `expandTool` | `true` |
| 原文存储 | `maxSpillBytes` / `spillRetentionMs` / `maxSpillTotalBytes` / `spillCleanupIntervalMs` / `spillDir` | 4000000 / 7 天 / 200MB / 1 小时 / 默认 `~/.dsh/tool-optimizer/spill` |
| 逐工具 | `toolOverrides` | `{}` |
| 批量 | `batchTool` / `batchMaxCalls` / `batchBlockedTools` / `batchAllowedTools` / `batchWorkflowGuidance` | true / 8 / 见 yml / `["ops_glob","ops_grep","ops_inspect_local_file","ops_status","job_list","job_output","list_agents","read","glob","grep","list_dir","web_fetch","web_search"]` / true |
| 批量调度（0.5.0） | `batchScheduling` / `batchMaxRetries` / `batchRetrySideEffects` / `batchRetryTools` / `batchDedupe` / `batchMaxParallel` | true / 0（关） / false / 同默认批量只读白名单 / true / 0（宿主默认） |
| 策略路由（0.5.0） | `strategyRouter` / `uncertainSkip` / `searchWindow` / `searchTopResults` / `sectionIndex` / `indexThresholdChars` | true / true / true / 5 / true / 6000 |
| Token 预算（0.5.0） | `maxResultTokens` / `maxTurnOutputTokens` / `repeatToolWarnAfter` | 0（关） / 0（关） / 5 |
| 质量保护（0.5.0） | `qualityProtect` / `allowOmittedErrors` / `strictMode` / `strictTools` | true / false / false / `[]` |
| 审计 | `callLog` / `callLogFile` / `callLogMaxBytes` / `batchLog` / `batchLogFile` / `batchLogMaxBytes` / `statsFile` | true / `calls.jsonl` / 1000000 / true / `batch-calls.jsonl` / 1000000 / `stats.json` |

`toolOverrides` 支持键：`enabled, minChars, errorMinChars, budgetChars, headLines, tailLines, maxErrorLines, maxLineChars, maxSampleLines, minSavingChars, keepRatioMax, maxSpillBytes, denoise, jsonCompact, jsonTable, dedupe, dedupeTtlMs, optimizeErrorResults, maxResultTokens, maxTurnOutputTokens, strict`。

示例：只对 `ops_bash` 开启且使用更严格预算，并让该工具永不走有损：

```yaml
toolOverrides:
  ops_bash:
    enabled: true
    budgetChars: 5000
    maxSampleLines: 20
```

## 测试、演示与看板

```powershell
cd F:\deepseek\local-plugins\dsh-tool-optimizer
npm test          # 84 项
npm run demo      # 生成 demo/DEMO-OUTPUT.md + demo/dashboard.html
npm run dashboard -- --dir C:\Users\Lenovo\.dsh\tool-optimizer --out .\tool-optimizer-dashboard.html
```

当前 84 项全部通过：`optimize.test.mjs` 18、`v2.test.mjs` 5、`workload.test.mjs` 5、`v3.test.mjs` 18、`v4.test.mjs` 8（expand 回读、宿主 spill 降级、失败退避、表格压缩、括号文本误判、dashboard 转义/渲染）、`v5.test.mjs` 6（batch guidance 注入、真实 DSH 工具白名单、opt-in 批量执行）、`v6.test.mjs` 24（净节省分账与回读扣减、schema 开销、策略路由表、搜索窗口、媒体透传、长文本结构索引、单结果/单轮预算 stub、重复工具提醒、dependsOn 波次、环拒绝、重复检测、只读重试、副作用不重试、依赖失败跳过、strictTools/strictMode、质量门禁、spill SHA-256 与篡改拒绝、JSON 无损字段校验、batch 引导按白名单动态生成 3 项）。

已知未覆盖：真实模型 tokenizer/任务正确性 A/B、DSH 0.3.0-rc.3 / rc.4 完整任务级回归（仅做差异审阅与参数透传测试）、宿主 `spillStore` 远程实现行为、真实 provider 账单计量（本插件看不到，`billing.status` 恒为 `unavailable`）、宿主提示缓存对插件 schema 开销的实际吸收比例、磁盘满/权限错误专项（host spill 抛错回退本地已有测试）。

### 真实会话回放（0.4.0 数据，0.4.1/0.5.0 未改变默认压缩策略回放）

- 默认安全配置：88 次 hook 调用中 44 次 `skippedNotAllowed`，0 次优化（本轮主要工具是 `ops_bash`/`write`，不在默认白名单；这是安全默认的预期结果）。
- opt-in `allowAllTools: true` + `failureBackoffMs: 0`：8 条达到 minChars，7 条优化，字节 25,303 → 16,890（-33.2%），估算省 2,330 tokens；spill 回读校验 `exact=true`。旧 0.2.1 installed 版本同轮回放为 8 条/26,955→16,545/估算 2,892 tokens；0.4.0 更保守（跳过 compress/代码/敏感等）所以略低。
- 以上为离线单轮回放 + 启发式估算，不是完整任务 A/B，也未计入回读开销。

## 安装 / 升级 / 卸载 / 回滚

### 一行安装（GitHub）

```powershell
dsh plugin --profile web add github:ae-Karina-aespa/dsh-tool-optimizer
# 桌面 profile 请替换 --profile desktop
```

> 也可以手动使用仓库内 `dsh-tool-optimizer-0.5.0.tgz`。npm 包尚未发布（本环境无 npm 登录态）；仓库 package.json 已补齐 `repository/homepage/bugs/keywords`，便于后续 `npm publish` 与市场索引。

手动步骤：

```powershell
cd F:\deepseek\local-plugins\dsh-tool-optimizer
npm pack
# 产物 dsh-tool-optimizer-0.5.0.tgz
# 复制到 profile 的 local-tarballs，更新 profile/package.json 依赖为 file:./local-tarballs/dsh-tool-optimizer-0.5.0.tgz
# 解包到 C:\Users\Lenovo\.dsh\profiles\desktop\node_modules\dsh-tool-optimizer
# 完全退出重启 DeepSeek Harness
```

- **卸载**：从 profile 的 `cordis.patch.yml` 移除 `tool-optimizer` 配置行/依赖，安装回旧版 tgz 或删除 `node_modules/dsh-tool-optimizer`、`local-tarballs/dsh-tool-optimizer-*.tgz`，重启宿主
- **回滚**：保留旧版 tgz，把依赖改回旧版本 tgz 重新解包并重启；`stats.json` v1/v2/v3 字段兼容迁移（新增字段置 0），`calls.jsonl` 只增字段不删旧字段
- **数据清理**：删除 `~/.dsh/tool-optimizer/` 可清理统计、审计与本地 spill（不可恢复，请先确认）
- 建议首次启用先设 `shadowMode: true`，观察 `stats.json` 的 `shadowOptimized`/`skippedNotAllowed`/`skippedPolicy`/`qualityRejected`/`strictSkipped`/`budgetStubbed`/`lossyTruncated`/`expandCalls` 后再切 `false`

## 收录声明 / Marketplace

欢迎将本插件收录到 DSH Plugin Hub（https://dsh-plugin.org/）及社区插件目录。本仓库为社区维护的第三方插件，与 DeepSeek 官方无隶属关系。

- 仓库 topics：`dsh-plugin`、`deepseek-harness`、`token-optimization`
- 社区目录：`support@deepseekharnessai.com`、https://deepseekharnessai.com/
- 官方展示帖：https://github.com/deepseek-ai/deepseek-harness/discussions/15867
- 差异点：**安全默认（白名单/严格分类/错误退避）+ 可回读行号与 `optimizer_expand` + 元数据看板**；不追求最激进的压缩率。

## 许可

MIT，见 `LICENSE`。
