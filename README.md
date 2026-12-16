# dsh-tool-optimizer 0.3.0

> 我不太懂代码，查到现在占用token最多的行为是工具调用，查了一下GitHub库发现类似的插件比较少，所以让deep seek自行写了一个节约工具调用和优化chatcut？的小插件来剩token，经过少量任务监测来看，节约token的量还是挺可观的，具体还需要看到的大家自行测试，因为担心插件影响原模型工作效率和质量，所以也监测了，暂时没发现会导致效率和质量降低的迹象。

DeepSeek Harness（DSH）本地插件：在工具结果进入模型上下文前做**原文可恢复的工具结果瘦身**，并提供可选的 `batch_tools` 批量调用工具。

> **准确说法**：插件压缩的是模型可见文本，可能是**无损重编码**、**有损规范化**或**有损截断**；被替换的完整原文会先写入 spillStore/本地 spill 目录，因此可以按定位回读，但这不等于“模型看到的内容一定无损”，也不等于“任务一定不需要回读”。回读会增加一轮工具调用和上下文开销。

- 版本：`0.3.0`
- 语言/依赖：纯 JavaScript ESM（插件源码要求 Node ≥22），**零第三方依赖、零 `@deepseek-ai/*` import**
- 插件自身：无网络请求、无子进程、无遥测上传
- 许可：MIT（见 `LICENSE`）

## 兼容性矩阵

| 项目 | 要求 / 实测 |
|---|---|
| 插件源码 Node | `>=22`（`package.json` 声明） |
| DSH 版本 | 本机实测 `0.3.0-rc.2`；`engines.dsh` 声明 `>=0.3.0-rc.2 <0.4.0` |
| DSH 官方主分支参考 | 评审时官方主分支 `package.json` 已是 `0.3.0-rc.3`，并声明 Node `^24.22.3 || >=26.13.1`；安装前请以宿主自身要求为准。**本版本未在 rc.3 上做完整回归** |

## 架构（v3，按层拆分）

```
lib/
  index.js              Cordis 入口：装配各层、注册 post-execute 钩子与 batch_tools、清理与 flush
  config.js             默认值 + 三档预设 + 配置归一化 + 逐工具覆盖 configForTool()
  policy.js             allowlist 准入门禁、敏感工具/密钥识别、输出类型分类
  tokens.js             UTF-8 字节数 + 启发式 token 估算（不是模型分词器）
  optimize.js           策略编排门面，保留纯函数导出兼容
  transforms/
    denoise.js          ANSI/CR/空行/重复行规范化，显式标注 lossiness
    json.js             原始空白剥离（保留大整数/重复键/-0）+ 受约束的 JSON 表化
    window.js           日志/文本窗口：头尾 + 重要行(带上下文) + 状态行 + 中部等距采样
  spill.js              原文落盘（宿主 spillStore 优先）+ 保留期/全局配额清理
  optimizer.js          tools/post-execute 处理器：策略门禁、去重、压缩、影子模式
  batch-tool.js         batch_tools 定义：安全默认白名单、部分异常恢复、批次审计
  telemetry.js          stats.json + calls.jsonl + batch-calls.jsonl
```

依赖方向：`index → {config, telemetry, spill, optimizer, batch-tool}`；`optimize → {policy, tokens, transforms}`；`policy/tokens/transforms` 为纯函数，不依赖 Cordis，便于单测与复用。

## 功能与安全边界

### 1. 工具输出瘦身：白名单准入优先

默认不再“除 `skipTools` 外全部可压缩”。准入顺序：

1. 硬跳过：`skipTools`（默认 `read/write/edit/apply_patch/read_image/compress/batch_tools`）与 `sensitiveTools`
2. 内置敏感命名保护：`git*`、`test*`、`pytest/vitest/jest`、`schema/config/settings`、`security/audit/permissions/credentials/secrets` 等按前缀/段名跳过
3. 显式关闭：`toolOverrides.<tool>.enabled: false`
4. 显式开启：`toolOverrides.<tool>.enabled: true`（例如想对 `ops_bash` 开启）
5. 白名单：`allowAllTools: true`、`allowTools` 含 `*` 或含工具名
6. 默认 `allowTools: ["web_fetch", "web_search"]`；`ops_bash` 与未知自定义工具**默认不压缩**，需明确开启

内容级保护：`preservePatterns`（正则数组）、明显密钥/凭据样式的输出（私钥、`ghp_`、`sk-`、`AKIA`、Bearer 长串、`token=...` 等）直接跳过，不落盘、不替换。错误结果 `isError: true` 默认保留（`optimizeErrorResults: false`），避免排错时丢失信息。

### 2. 输出分类与三套策略

`policy.classifyOutput` 先判断输出类型：

| 输出类型 | 策略 | 行为 |
|---|---|---|
| 代码 / diff / patch / 配置 / 测试器输出 | `strict` | **不做任何变换**，不窗口、不去噪、不去重 |
| JSON 结构（`{...}` / `[...]`） | `structured` | 仅做 JSON 变换；**绝不使用纯文本窗口裁剪** |
| 带时间戳/日志级别的日志 | `log` | 头尾 + 重点行 + 中部等距采样窗口 |
| 其他长文本 | `text` | 保守窗口（头尾 + 重点行 + 中部采样） |

窗口（`transforms/window.js`）预算大致为：头部约 50%、尾部约 22%、重要行约 16%、中部采样约 12%；重要行包括强报错行（带上一行/后续上下文）、`exit code/status/result/summary/passed/failed/...` 状态行、弱错误行；中部在未选中行中**等距采样**（默认 balanced 12 行，`maxSampleLines` 可调）。输出中明确写出：

- 省略的**原始行号区间**：`[... omitted L31-L77 (...)]`
- 头部的可执行回读提示：`已省略原文 L31-L77 ... 回读：从 L31 起读取（read offset=31 limit=...）`
- 完整原文 locator 与宿主 retrieval hint

局限：任何窗口/采样都不能证明关键事实不会落在未采样行；如果模型需要精确信息，应按 locator + 行号回读原文。需要最大安全性时关闭窗口：把 `maxSampleLines`/`maxErrorLines` 调低不会减少风险，真正零截断请对相应工具 `enabled: false`。

### 3. 无损/有损标签（0.3.0 修复）

`denoise` 即使没有折叠重复行，也可能移除 ANSI、`\r` 进度和空行，因此不再误标“无损”。现在每项变换返回：

- `lossless`：只做无空白剥离等不改变 JSON token 的重编码
- `lossy_normalization`：ANSI/CR/空行等规范化（无内容折叠）
- `lossy_truncation`：窗口裁剪、采样、重复行折叠

标题栏与 `calls.jsonl` 的 `lossiness` 字段会明确记录类别。

### 4. JSON 正确性（0.3.0 修复）

- `json-min` 采用**字符串外原始空白剥离**，不经过 `JSON.parse` 再 `JSON.stringify`，因此保留超安全整数（如 `9007199254740993`）、`-0`、`1.0`/`1e2`、重复键与原始转义
- `json-table` 只在高置信条件下使用：先经元数据扫描，发现重复键、非安全整数、超精度浮点或 `-0` 时跳过表化，仅保留无损 raw minify
- 多文本块不再 `join('')` 拼接：`flattenPlainText` 仅接受**单个** text block（或字符串），多块直接跳过

### 5. 原文存储（spill）与生命周期

- 优先 `ctx.get('spillStore').saveText()`；失败退回本地 `spillDir/session/tool-*.txt`（目录 `0700`、文件 `0600`）
- 落盘失败或超限：原样放行，不替换输出
- `maxSpillBytes` 现在按 **UTF-8 字节数**判断（`Buffer.byteLength`），不是 JS 字符串长度
- 自动清理：`spillRetentionMs`（默认 7 天）过期删除；`maxSpillTotalBytes`（默认 200MB）超限按 mtime 从旧到新删除；`spillCleanupIntervalMs` 默认 1 小时节流（启动时会触发一次）
- **宿主 `spillStore` 是可替换服务**：插件自身不发网络请求，但原文最终存哪里取决于宿主配置；本地回退目录才是明确的本机私有目录
- 敏感提示：原文落盘可能包含 API Key、Token、内网地址、PII、堆栈路径等明文；本插件只跳过明显的密钥样式输出，不能替代脱敏。不要在高敏感环境启用对含密输出的压缩，或把 `spillDir` 限制到受控目录并缩短 `spillRetentionMs`。详见 `SECURITY.md`

### 6. `batch_tools` 语义契约（0.3.0 加固）

- **默认只允许安全只读/低副作用工具**：`read, glob, grep, list_dir, web_fetch, web_search`；`ops_bash/write/edit/send_message` 等**默认拒绝**，需显式加入 `batchAllowedTools` 或设 `['*']`（不推荐）
- **审批与取消由宿主负责**：内部调用通过宿主 `ctx.tools.execute()` 发出，透传 `signal`、`agent`、`toolStep`；插件不合并审批，不绕过宿主策略/守卫
- **执行顺序/并发由宿主决定**；插件不假设并行或串行，不维护共享可变状态
- **预检查失败 = 整批不执行**（空、超数量、黑名单、不在白名单、参数不可序列化）
- **宿主执行阶段失败**：按宿主返回的逐项结果展示；每项明确 `OK / ERROR / MISSING RESULT / NON-TEXT`
- **宿主抛出部分异常**：若异常携带 committed/partial results 或 additionalContexts（兼容 `results`、`partialResults`、`committedResults`、`result.results`、`cause` 等结构），插件会恢复已提交结果并转发上下文，同时把批次标为 `partial_error`，不再只返回一句 `execution failed`
- **非文本/多模态结果**：不会伪造文本内容；显示 `NON-TEXT` 并提示直接调用该工具
- **不重复压缩**：`batch_tools` 外层输出及嵌套/子调用输出不会被本插件再次窗口压缩（默认 `skipTools` 含 `batch_tools`，`exec.parent` 子调用跳过）
- **批次审计**：`batch-calls.jsonl`（默认 `~/.dsh/tool-optimizer/batch-calls.jsonl`，1MB 轮转）记录 `batchId`、每条 `callId`、工具名、`status/approval/error 摘要`、开始/结束时间；**不记录工具输出内容**
- **宿主会话日志**：调用 `ctx.tools.execute` 时不传 `log`，仅外层 `batch_tools` 进入会话日志；内层调用不单独写会话记录（这是刻意设计，代价是会话日志追溯粒度较粗，需查批次审计）
- 代价：`batch_tools` schema 常驻约 210–230 估算 tokens/请求；`batchToolCalls` 长期为 0 时建议 `batchTool: false`

### 7. 指标口径（必须一起读）

| 指标 | 含义 | 可信度 |
|---|---|---|
| `bytesBefore/bytesAfter`、`-xx%` 字节 | 实际文本 UTF-8 字节变化 | 高（本地实测） |
| `tokensSavedEst`、`shadowTokensSavedEst` | 启发式估算：ASCII 字符/3.6 + 非 ASCII×0.9，向上取整 | 中低，**不是账单 token、不是模型真实 tokenizer** |
| 完整上下文实际 token | 需要宿主 usage/API 计数或真实 tokenizer 对照 | 本版本未内置测量 |

补充说明：

- 节省数字**没有计入**模型因信息不足回读 spill 的额外 tool call、占位/头部的 token、重试/步数变化；净收益可能低于静态输出缩减
- 工具输出只是整个请求上下文的一部分；早期 0.2.1 离线回放中工具输出估算减少 12.6% 对应完整上下文只约 3.7%，不要只引用 48.8% 字节降幅宣传整体效果
- `stats.json` 中 `tokensSavedEst` 的名字刻意保留 `Est` 后缀；如需对外发布，请同时提供估算公式、档位、测试集范围与回读/任务成功率指标
- 本版本尚未做真实模型 A/B 任务正确性回归；当前只有 46 项单元/模拟宿主测试（见下）

## 配置项（profile `cordis.patch.yml` 按 id `tool-optimizer` 覆盖）

| 分组 | 关键项 | 默认 |
|---|---|---|
| 总开关 | `enabled` / `shadowMode` / `profile` | `true` / `false` / `balanced` |
| 准入 | `allowTools` / `allowAllTools` / `sensitiveTools` / `skipTools` / `preservePatterns` | `["web_fetch","web_search"]` / `false` / `[]` / 见 yml / `[]` |
| 错误结果 | `optimizeErrorResults` | `false` |
| 压缩 | `minChars` / `errorMinChars` / `budgetChars` / `headLines` / `tailLines` / `maxErrorLines` / `maxLineChars` / `maxSampleLines` / `minSavingChars` / `keepRatioMax` | 1500 / 4000 / 8000 / 80 / 35 / 30 / 320 / 12 / 300 / 0.80 |
| 变换开关 | `dedupe` / `dedupeTtlMs` / `denoise` / `jsonCompact` / `jsonTable` | true / 600000 / true / true / true |
| 原文存储 | `maxSpillBytes` / `spillRetentionMs` / `maxSpillTotalBytes` / `spillCleanupIntervalMs` / `spillDir` | 4000000 / 7 天 / 200MB / 1 小时 / 默认 `~/.dsh/tool-optimizer/spill` |
| 逐工具 | `toolOverrides` | `{}` |
| 批量 | `batchTool` / `batchMaxCalls` / `batchBlockedTools` / `batchAllowedTools` / `batchWorkflowGuidance` | true / 8 / 见 yml / `["read","glob","grep","list_dir","web_fetch","web_search"]` / true |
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

## 测试

```powershell
cd F:\deepseek\local-plugins\dsh-tool-optimizer
npm test
# 等价于：node --test "test/*.test.mjs"
```

当前 46 项全部通过：

- `test/optimize.test.mjs` 18 项：估算/去噪/JSON/窗口/落盘/影子/批量基础
- `test/v2.test.mjs` 5 项：预设/逐工具覆盖/审计/批量描述
- `test/workload.test.mjs` 5 项：加载可观测性/中段输出/跳过原因/影子注册/模拟宿主
- `test/v3.test.mjs` 18 项：白名单/敏感工具/输出分类 strict/JSON 大整数/重复键/denoise 标签/多文本块/字节限额/错误结果保留/中部采样与回读/保留策略/部分异常恢复/非文本/批次审计

已知未覆盖：真实 DSH 0.3.0-rc.3 安装回归、真实模型 tokenizer/任务正确性 A/B、宿主 `spillStore` 远程实现行为、磁盘满/权限错误专项。旧 0.2.1 的历史回放数据（19 会话/9219 条、估算 31.3 万 tokens）不再作为 0.3.0 的宣传数据，需重跑后再引用。

## 安装 / 升级 / 卸载 / 回滚

```powershell
cd F:\deepseek\local-plugins\dsh-tool-optimizer
npm pack
# 产物 dsh-tool-optimizer-0.3.0.tgz
# 复制到 profile 的 local-tarballs，更新 profile/package.json 依赖为 file:./local-tarballs/dsh-tool-optimizer-0.3.0.tgz
# 解包到 C:\Users\Lenovo\.dsh\profiles\desktop\node_modules\dsh-tool-optimizer
# 完全退出并重启 DeepSeek Harness
```

- **卸载**：从 profile 的 `cordis.patch.yml` 移除 `tool-optimizer` 配置行/依赖，安装回旧版 tgz 或删除 `node_modules/dsh-tool-optimizer`、`local-tarballs/dsh-tool-optimizer-*.tgz`，重启宿主
- **回滚**：保留旧版 tgz（如 `dsh-tool-optimizer-0.2.1.tgz`），把依赖改回旧版本 tgz 重新解包并重启；`stats.json`/`calls.jsonl` 为兼容格式，旧版遇到新增字段会忽略
- **数据清理**：删除 `~/.dsh/tool-optimizer/` 可清理统计、审计与本地 spill（不可恢复，请先确认）
- 建议首次启用先设 `shadowMode: true`，观察 `stats.json` 的 `shadowOptimized`/`skippedNotAllowed`/`skippedPolicy`/`lossyTruncated` 后再切 `false`
- 更保守：`allowTools: []` + 逐工具 `toolOverrides.<tool>.enabled: true`；或 `profile: conservative`

## 许可

MIT，见 `LICENSE`。
