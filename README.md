# dsh-tool-optimizer 0.4.1

> 我不太懂代码，查到现在占用token最多的行为是工具调用，查了一下GitHub库发现类似的插件比较少，所以让deep seek自行写了一个节约工具调用和优化chatcut？的小插件来剩token，经过少量任务监测来看，节约token的量还是挺可观的，具体还需要看到的大家自行测试，因为担心插件影响原模型工作效率和质量，所以也监测了，暂时没发现会导致效率和质量降低的迹象。

DeepSeek Harness（DSH）本地插件：在工具结果进入模型上下文前做**原文可恢复的工具结果瘦身**，带明确的有损/无损标签、行号回读工具、失败降级、可选的 `batch_tools` 与本地统计看板。

> **准确说法**：插件压缩的是模型可见文本，可能是**无损重编码**、**有损规范化**或**有损截断**；被替换的完整原文会先写入 spillStore/本地 spill 目录，可用 `optimizer_expand`（或 `read/grep`）按行号回读。回读会增加工具调用和上下文开销，不等于“任务一定零影响”。

- 版本：`0.4.1`
- 语言/依赖：纯 JavaScript ESM（插件源码要求 Node ≥22），**零第三方依赖、零 `@deepseek-ai/*` import**
- 插件自身：无网络请求、无子进程、无遥测上传
- 许可：MIT（见 `LICENSE`）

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
| DSH 版本 | 本机实测 `0.3.0-rc.2`；`engines.dsh` 声明 `>=0.3.0-rc.2 <0.4.0` |
| DSH 官方主分支参考 | 评审时官方主分支 `package.json` 已是 `0.3.0-rc.3`，并声明 Node `^24.22.3 || >=26.13.1`；安装前请以宿主自身要求为准。**本版本未在 rc.3 上做完整回归** |

## 架构（v4，按层拆分）

```
lib/
  index.js              Cordis 入口：装配各层、注册 post-execute / batch_tools / optimizer_expand、清理与 flush
  config.js             默认值 + 三档预设 + 配置归一化 + 逐工具覆盖 configForTool()
  policy.js             allowlist 准入、敏感工具/密钥识别、输出类型分类（strict/structured/tabular/log/text）
  tokens.js             UTF-8 字节数 + 启发式 token 估算（不是模型分词器）
  optimize.js           策略编排门面，保留纯函数导出兼容
  transforms/
    denoise.js          ANSI/CR/空行/重复行规范化，显式标注 lossiness
    json.js             原始空白剥离（保留大整数/重复键/-0）+ 受约束的 JSON 表化
    table.js            分隔符表格（CSV/TSV/pipe）行号采样窗口
    window.js           日志/文本窗口：头尾 + 重要行(带上下文) + 状态行 + 中部等距采样
  spill.js              原文落盘（宿主 spillStore 优先）+ id→locator 映射 + 保留期/配额清理
  expand-tool.js        optimizer_expand：按 id/locator + 行号/模式精确回读（仅限本地 spillDir）
  optimizer.js          tools/post-execute 处理器：策略门禁、去重、压缩、影子模式、失败退避
  batch-tool.js         batch_tools 定义：安全默认白名单、部分异常恢复、批次审计
  telemetry.js          stats.json + calls.jsonl + batch-calls.jsonl
scripts/
  dashboard.mjs         读取运行时元数据生成本地 HTML 看板
  demo.mjs              可复现合成演示，生成 demo/DEMO-OUTPUT.md 与 demo/dashboard.html
```

依赖方向：`index → {config, telemetry, spill, optimizer, batch-tool, expand-tool}`；`optimize → {policy, tokens, transforms}`；`policy → {transforms/table}`（仅表格检测）；纯函数不依赖 Cordis。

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

### 2. 输出分类与策略

`policy.classifyOutput` 先判断输出类型：

| 输出类型 | 策略 | 行为 |
|---|---|---|
| 代码 / diff / patch / 配置 / 测试器输出 | `strict` | **不做任何变换**，不窗口、不去噪、不去重 |
| JSON 结构（`{...}` / `[...]`） | `structured` | 仅做 JSON 变换；**绝不使用纯文本窗口裁剪** |
| 分隔符表格（CSV/TSV/pipe） | `tabular` | 表头 + 头尾 + 行号采样，专用 table 窗口 |
| 带时间戳/日志级别的日志 | `log` | 头尾 + 重点行 + 中部等距采样 |
| 其他长文本 | `text` | 保守窗口（头尾 + 重点行 + 中部采样） |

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
- 落盘失败或超限：原样放行，不替换输出
- `maxSpillBytes` 按 **UTF-8 字节数**判断
- 自动清理：`spillRetentionMs`（默认 7 天）过期删除；`maxSpillTotalBytes`（默认 200MB）超限按 mtime 从旧到新删除；`spillCleanupIntervalMs` 默认 1 小时节流（启动时会触发一次）
- 内存维护最多 2000 个 `id → locator` 映射，`optimizer_expand` 可用 id；重启后仍可用头部 locator 路径
- **宿主 `spillStore` 是可替换服务**：插件自身不发网络请求，但原文最终存哪里取决于宿主配置；本地回退目录才是明确的本机私有目录
- 敏感提示：原文落盘可能包含 API Key、Token、内网地址、PII、堆栈路径等明文；本插件只跳过明显的密钥样式输出，不能替代脱敏。详见 `SECURITY.md`

### 6. `batch_tools` 语义契约

- **默认只允许安全只读/低副作用工具**：`ops_glob, ops_grep, ops_inspect_local_file, ops_status, job_list, job_output, list_agents, read, glob, grep, list_dir, web_fetch, web_search`；`ops_bash/write/edit/send_message` 等**默认拒绝**，需显式加入 `batchAllowedTools` 或设 `['*']`（不推荐）
- **审批与取消由宿主负责**：内部调用通过宿主 `ctx.tools.execute()` 发出，透传 `signal`、`agent`、`toolStep`；插件不合并审批，不绕过宿主策略/守卫
- **执行顺序/并发由宿主决定**；插件不假设并行或串行，不维护共享可变状态
- **预检查失败 = 整批不执行**（空、超数量、黑名单、不在白名单、参数不可序列化）
- **宿主执行阶段失败**：按宿主返回的逐项结果展示；每项明确 `OK / ERROR / MISSING RESULT / NON-TEXT`
- **宿主抛出部分异常**：若异常携带 committed/partial results 或 additionalContexts（兼容 `results`、`partialResults`、`committedResults`、`result.results`、`cause` 等结构），插件会恢复已提交结果并转发上下文，同时把批次标为 `partial_error`
- **非文本/多模态结果**：不会伪造文本内容；显示 `NON-TEXT` 并提示直接调用该工具
- **不重复压缩**：`batch_tools` 外层输出及嵌套/子调用输出不会被本插件再次窗口压缩（默认 `skipTools` 含 `batch_tools`，`exec.parent` 子调用跳过）
- **批次审计**：`batch-calls.jsonl`（默认 `~/.dsh/tool-optimizer/batch-calls.jsonl`，1MB 轮转）记录 `batchId`、每条 `callId`、工具名、`status/approval/error 摘要`、开始/结束时间；**不记录工具输出内容**
- **宿主会话日志**：调用 `ctx.tools.execute` 时不传 `log`，仅外层 `batch_tools` 进入会话日志；内层调用不单独写会话记录（这是刻意设计，代价是会话日志追溯粒度较粗，需查批次审计）
- 代价：`batch_tools` schema 常驻约 210–230 估算 tokens/请求；`batchToolCalls` 长期为 0 时建议 `batchTool: false`

### 7. 缓存安全与指标口径

- **缓存安全**：插件只改写“刚产生的工具结果进入上下文前”的那一条新消息，不改写历史消息、系统提示、工具 schema 或模型请求前缀；去重 stub、回读提示都是新结果。影子模式零修改。
- 指标口径：

| 指标 | 含义 | 可信度 |
|---|---|---|
| `bytesBefore/bytesAfter`、`-xx%` 字节 | 实际文本 UTF-8 字节变化 | 高（本地实测） |
| `tokensSavedEst`、`shadowTokensSavedEst` | 启发式估算：ASCII 字符/3.6 + 非 ASCII×0.9，向上取整 | 中低，**不是账单 token、不是模型真实 tokenizer** |
| `expandCalls` / `expandLinesReturned` | 回读工具调用次数与返回行数；`expandCalls/optimized` 仅为近似回读率，不等于真实成本 | 中（本地元数据） |
| 完整上下文实际 token | 需要宿主 usage/API 计数或真实 tokenizer 对照 | 本版本未内置测量 |

- 节省数字**没有计入**模型回读 spill 的额外 tool call、占位/头部的 token、重试/步数变化；净收益可能低于静态输出缩减
- 工具输出只是整个请求上下文的一部分；不要只引用字节降幅宣传整体效果
- 本版本仍未做真实模型 A/B 任务正确性回归；只有 60 项单元/模拟宿主测试（见下）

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
| 审计 | `callLog` / `callLogFile` / `callLogMaxBytes` / `batchLog` / `batchLogFile` / `batchLogMaxBytes` / `statsFile` | true / `calls.jsonl` / 1000000 / true / `batch-calls.jsonl` / 1000000 / `stats.json` |

`toolOverrides` 支持键：`enabled, minChars, errorMinChars, budgetChars, headLines, tailLines, maxErrorLines, maxLineChars, maxSampleLines, minSavingChars, keepRatioMax, maxSpillBytes, denoise, jsonCompact, jsonTable, dedupe, dedupeTtlMs, optimizeErrorResults`。

示例：只对 `ops_bash` 开启且使用更严格预算：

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
npm test          # 60 项
npm run demo      # 生成 demo/DEMO-OUTPUT.md + demo/dashboard.html
npm run dashboard -- --dir C:\Users\Lenovo\.dsh\tool-optimizer --out .\tool-optimizer-dashboard.html
```

当前 60 项全部通过：`optimize.test.mjs` 18、`v2.test.mjs` 5、`workload.test.mjs` 5、`v3.test.mjs` 18、`v4.test.mjs` 8（expand 回读、宿主 spill 降级、失败退避、表格压缩、括号文本误判、dashboard 转义/渲染）、`v5.test.mjs` 6（batch guidance 注入、真实 DSH 工具白名单、opt-in 批量执行）。

已知未覆盖：真实模型 tokenizer/任务正确性 A/B、DSH 0.3.0-rc.3 完整回归、宿主 `spillStore` 远程实现行为、磁盘满/权限错误专项（host spill 抛错回退本地已有测试）。

### 真实会话回放（0.4.0 数据，0.4.1 未改变压缩策略）

- 默认安全配置：88 次 hook 调用中 44 次 `skippedNotAllowed`，0 次优化（本轮主要工具是 `ops_bash`/`write`，不在默认白名单；这是安全默认的预期结果）。
- opt-in `allowAllTools: true` + `failureBackoffMs: 0`：8 条达到 minChars，7 条优化，字节 25,303 → 16,890（-33.2%），估算省 2,330 tokens；spill 回读校验 `exact=true`。旧 0.2.1 installed 版本同轮回放为 8 条/26,955→16,545/估算 2,892 tokens；0.4.0 更保守（跳过 compress/代码/敏感等）所以略低。
- 以上为离线单轮回放 + 启发式估算，不是完整任务 A/B，也未计入回读开销。

## 安装 / 升级 / 卸载 / 回滚

### 一行安装（GitHub）

```powershell
dsh plugin --profile web add github:ae-Karina-aespa/dsh-tool-optimizer
# 桌面 profile 请替换 --profile desktop
```

> 也可以手动使用仓库内 `dsh-tool-optimizer-0.4.1.tgz`。npm 包尚未发布（本环境无 npm 登录态）；仓库 package.json 已补齐 `repository/homepage/bugs/keywords`，便于后续 `npm publish` 与市场索引。

手动步骤：

```powershell
cd F:\deepseek\local-plugins\dsh-tool-optimizer
npm pack
# 产物 dsh-tool-optimizer-0.4.1.tgz
# 复制到 profile 的 local-tarballs，更新 profile/package.json 依赖为 file:./local-tarballs/dsh-tool-optimizer-0.4.1.tgz
# 解包到 C:\Users\Lenovo\.dsh\profiles\desktop\node_modules\dsh-tool-optimizer
# 完全退出重启 DeepSeek Harness
```

- **卸载**：从 profile 的 `cordis.patch.yml` 移除 `tool-optimizer` 配置行/依赖，安装回旧版 tgz 或删除 `node_modules/dsh-tool-optimizer`、`local-tarballs/dsh-tool-optimizer-*.tgz`，重启宿主
- **回滚**：保留旧版 tgz（如 0.2.1/0.3.0），把依赖改回旧版本 tgz 重新解包并重启；`stats.json`/`calls.jsonl` 新旧字段互相兼容
- **数据清理**：删除 `~/.dsh/tool-optimizer/` 可清理统计、审计与本地 spill（不可恢复，请先确认）
- 建议首次启用先设 `shadowMode: true`，观察 `stats.json` 的 `shadowOptimized`/`skippedNotAllowed`/`skippedPolicy`/`lossyTruncated`/`expandCalls` 后再切 `false`

## 收录声明 / Marketplace

欢迎将本插件收录到 DSH Plugin Hub（https://dsh-plugin.org/）及社区插件目录。本仓库为社区维护的第三方插件，与 DeepSeek 官方无隶属关系。

- 仓库 topics：`dsh-plugin`、`deepseek-harness`、`token-optimization`
- 社区目录：`support@deepseekharnessai.com`、https://deepseekharnessai.com/
- 官方展示帖：https://github.com/deepseek-ai/deepseek-harness/discussions/15867
- 差异点：**安全默认（白名单/严格分类/错误退避）+ 可回读行号与 `optimizer_expand` + 元数据看板**；不追求最激进的压缩率。

## 许可

MIT，见 `LICENSE`。
