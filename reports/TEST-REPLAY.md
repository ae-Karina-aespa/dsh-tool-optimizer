# `dsh-tool-optimizer` 测试记录（WorkBuddy 侧先测 + 重启后实机 A/B 方案）

更新时间：2026-12-16 02:40（UTC+8）
插件版本：`dsh-tool-optimizer` 0.1.1（已装入 profile，待完全退出重启 Harness 生效）

## 一、能不能先用 WorkBuddy 测？能，而且已经测了三层

WorkBuddy 不能替 DeepSeek Harness 跑它的插件宿主（我们的插件挂在 DSH 宿主的 `tools/post-execute` 钩子上），但可以直接读写本机文件、跑 Node 脚本、读 DSH 的会话日志和本地代理统计。所以不重启 Harness、不调真实模型，已经先做了：

1. **单元/集成测试**：`node test/optimize.test.mjs` → **15/15 通过**。覆盖去噪、JSON 无损表化、预算窗口保留报错行、强错误信号优先、原文落盘逐字节一致、重复输出折叠、跳过 read/混合内容/value 决策、落盘失败放行、优先 spillStore、stats 累计、**影子模式不改输出不落盘**。
2. **真实会话离线回放**（`F:\deepseek\token-audit\sweep-test.mjs`）：WorkBuddy 直接解压 `~/.dsh/sessions` 里 19 个会话的 `session.v4.jsonl.zstd`（处理了多帧拼接 zstd），抽出全部 `tool/call` + `tool/result`，按插件同一套 `optimizeBody` 与门限重放。
3. **合成样例基准**：`benchmark-results.json`，4 类典型大输出省 27.8%–88.8%。

## 二、真实会话回放结果（消费影响）

样本：**19 个 DSH 会话、10,185 条工具结果**，其中 9,219 条纯文本（估算 2,483,767 tokens）、966 条含非文本/图片（按设计跳过）。
输出长度分布：<1500 字符 7,997 条（83.4 万 tok）/ 1.5k–4k 931 条（75.8 万）/ 4k–8k 206 条（39.4 万）/ 8k–16k 56 条（20.7 万）/ 16k–32k 21 条（18.4 万）/ 32k–64k 8 条（10.7 万）。**绝大多数工具输出很小，大输出只占 0.8% 但占了不少 token。**

| 配置（budget / minChars / minSaving / keepRatio） | 优化条数 | 去重 | 省下估算 tokens | 占全部工具输出 tokens | 被优化条目平均降幅 | 强报错行保留 |
|---|---:|---:|---:|---:|---:|---:|
| 旧默认 12000 / 1500 / 600 / 0.75 | 42 | 1 | 230,935 | 9.3% | 68.3% | 32/32 |
| **新默认 8000 / 1500 / 300 / 0.80** | **73** | **1** | **312,832** | **12.6%** | **69.7%** | **50/50** |
| 6000 / 1200 / 350 / 0.82 | 112 | 1 | 379,130 | 15.3% | 69.4% | 63/64 |
| 5000 / 1000 / 250 / 0.85 | 152 | 1 | 432,256 | 17.4% | 70.1% | 88/90 |
| 3000 / 400 / 150 / 0.90 | 363 | 1 | 580,612 | 23.4% | 66.1% | 228/231 |

解读：
- 新默认档覆盖 73 条大输出，占全部工具输出 token 的 **12.6%**；被命中的条目平均缩小 69.7%。按 dsh-context 里"工具结果占上下文 29.2%"折算，相当于把当前上下文直接压掉约 **3.7%**（且这是每条输出只算一次；实际一个结果会随之后每轮请求反复回放，在未折叠/未命中缓存的轮次会继续放大节省）。
- 强报错行（ERROR/FATAL/PANIC/Traceback/Error:/Exception:/失败/异常 等）在新默认档 **50/50 全部保留**；更激进档也保持 ~98%。"弱匹配"（源码里出现 error 单词等）会被预算截断，但原文始终完整落盘可读回。
- 去重命中只有 **1 条**：真实会话里"同会话+同工具+同参数+逐字节同输出"的严格重复很少，不要指望去重贡献主要节省；主要收益来自大输出压缩。
- 局限：这是**离线估算**（token 用字符估算器，不是官方 tokenizer；也还没计入后续轮次回放放大、billion-context 折叠与缓存计价的交互），只覆盖现有 19 个会话，真实数字要以上线后 `stats.json` 为准。

## 三、任务影响判断

已做的"不降智"保障（机制级）：
- **强错误行优先保留**：日志中段里的强失败行先用预算，弱匹配/源码噪声排后面；测试 `strong failure lines win...` 验证。
- **可逆**：所有被压缩输出都带 `[tool-optimizer #id] … 完整原文：<路径>`；原文逐字节一致（单测断言 `readFile(spilled) === original`）；模型可以 `read offset/limit` 或 `grep` 读回中段。
- **绝不更差**：字节 ≤ 原文×0.8 且至少省 300 B、估算 token 严格下降，否则原样放行；小输出（<1500 字符）、`read`、图片/混合块、value 替换都不动。
- **失败放行**：落盘失败、解析异常都原样返回结果，不会制造工具错误。
- **未验证的部分**：模型是否会因为少看了中段而漏掉非报错类的关键细节（需要靠提示里的原文路径回读）；只能通过真实模型 A/B 任务来测（见下）。

## 四、如何继续测：影子模式 → 实机 A/B

### 第 1 步：影子模式（零风险，建议先跑 1–3 天）

重启前在 `C:\Users\Lenovo\.dsh\profiles\desktop\cordis.patch.yml` 末尾加一段（按 id 覆盖 bundle 里的默认值）：

```yaml
- id: tool-optimizer
  name: dsh-tool-optimizer
  config:
    shadowMode: true
```

完全退出并重启 DeepSeek Harness。此时：
- 所有工具结果**原样进入上下文**（对任务零影响、不写 spill），插件只计算"如果启用会优化多少"；
- 统计写到 `C:\Users\Lenovo\.dsh\tool-optimizer\stats.json` 的 `shadowOptimized / shadowDeduped / shadowTokensSavedEst / shadowByTool`（真实 `optimized/deduped` 应为 0）。
- 正常用几天后看影子数字，确认命中频率与节省量符合预期，再删掉 `shadowMode: true`（或设 false）重启转入真实生效。

### 第 2 步：实机 A/B（验证任务质量 + 真实消费）

挑 3–5 个固定任务做对照（每个任务开新会话，避免历史干扰）：
1. 大日志排错：把一份 5000+ 行日志（错误在中段）存文件，让模型找根因并给行号（测中间报错行 + 回读原文路径）。
2. 大 JSON 问答：200+ 条对象数组，问某条记录字段或统计（测 json-table 无损）。
3. 代码编辑 + 跑测试：改一个文件里的 bug，重跑同一条测试（验证重复输出折叠不会误伤合理重跑）。
4. 读图/混合内容：确认 `read_image`/图片结果完全不被改写。

每次测试前先快照，测试后对比：
```powershell
# WorkBuddy 里可直接跑：测试前
node F:\deepseek\token-audit\snapshot-usage.mjs F:\deepseek\token-audit\before-task1-off.json
# 用 Harness 跑任务1（关闭插件：cordis.patch.yml 里给 tool-optimizer 加 enabled: false，或 shadowMode 不设）
node F:\deepseek\token-audit\snapshot-usage.mjs F:\deepseek\token-audit\after-task1-off.json
# 开启插件重启，同一任务再跑一次
node F:\deepseek\token-audit\snapshot-usage.mjs F:\deepseek\token-audit\after-task1-on.json
```

对比指标（都在快照/统计里）：
- **任务质量**：答案是否正确/完整、报错行号是否一致、有没有漏关键字段（人工打分 0/1）；两种模式各跑 2–3 次减少模型随机性。
- **真实消费**：`bili.netSavedTotal / grossSavedTotal / costUsdTotal / savedUsdTotal` 的 delta（同一任务同一模型下对比；billion-context 的缓存命中率会波动，最好交替跑 off/on/off/on 取均值）；鲸鱼 `whale.todayUsage` 账户扣费 delta。
- **插件命中**：`pluginStats.optimized / deduped / tokensSavedEst` 的 delta 与 `byTool` 分布，核对离线预估是否合理（真实 stats 只在成功替换后累加）。
- 判定标准建议：任务得分无下降；债务/耗时不变或更好；`pluginStats.tokensSavedEst` 明显 > 0 且 `bili` 同任务花费/输入 token 下降。

## 五、本次改动

- 插件升级到 **0.1.1**：新增 `shadowMode`；默认配置从旧保守档调到 8000/1500/300/0.80（依据上表真实回放）；报错行选择改为"强错误信号优先 + 上下文行 + 弱匹配兜底"。
- 测试从 13 项扩到 **15 项**，全部通过；profile 中已替换为 0.1.1（`local-tarballs\dsh-tool-optimizer-0.1.1.tgz`）。
- 复现脚本：`sweep-test.mjs`（真实会话回放/配置对比）、`replay-test.mjs`（逐会话明细）、`snapshot-usage.mjs`（实机快照）。

## 六、补充：`batch_tools` 批量调用工具（0.1.2）

依据 GPT 建议"能一次执行多个独立检查就不要拆成多轮"与真实会话数据（19 个会话、10,185 次工具调用分布在 9,715 个工具步骤里：**9,308 步只有 1 次调用（95.8%），仅 407 步是 2–5 次并行调用**），给插件加了可关闭的 `batch_tools` 工具（`batchTool`，默认开，`batchMaxCalls: 8`）：

- 模型一次调用：`{"calls":[{"tool":"read","arguments":{...}},{"tool":"web_fetch","arguments":{...}}]}`；插件在内部调用宿主 `ctx.tools.execute()` 批量执行，仍走策略/审批/守卫/`tools/post-execute`（内层结果照常被压缩），沿用同一 `agent`/`toolStep`，内层调用不单独写会话日志，只记外层 `batch_tools`；`additionalContexts`/`concludesTurn` 转交外层。
- 默认拒绝 `batch_tools` 自身（防递归）、`ask_user_question`/`present`/`send_message`/`read_image`（交互/非文本），超 8 条或任一条非法 → 整批拒绝、不执行。
- 实现为自包含 raw `ToolDefinition`（标准 JSON Schema 子集），**不 import 任何 `@deepseek-ai/*`**；测试 18/18 通过。
- 代价：多一个常驻工具 schema，约 **208 估算 tokens/请求** 的固定输入（缓存命中时按缓存价计）；上线后看 `stats.json` 的 `batchToolCalls / batchExecutedCalls`，长期为 0 就设 `batchTool: false` 关掉。
- 边界：批处理只减少**模型往返轮次**（每次往返会重发提示并生成推理），不会缩小结果本身（结果大小仍由窗口优化/去重处理）；依赖上一步结果的操作不能批量；若模型本身不调用它，收益为 0 且多付 schema。建议先在影子/实机 A/B 里观察 `batchToolCalls` 与每任务模型轮次/花费变化。

## 六、补充：`batch_tools` 批量调用工具（0.1.2）

依据 GPT 建议"能一次执行多个独立检查就不要拆成多轮"与真实会话数据（19 个会话、10,185 次工具调用分布在 9,715 个工具步骤里：**9,308 步只有 1 次调用（95.8%），仅 407 步是 2–5 次并行调用**），给插件加了可关闭的 `batch_tools` 工具（`batchTool`，默认开，`batchMaxCalls: 8`）：

- 模型一次调用：`{"calls":[{"tool":"read","arguments":{...}},{"tool":"web_fetch","arguments":{...}}]}`；插件在内部调用宿主 `ctx.tools.execute()` 批量执行，仍走策略/审批/守卫/`tools/post-execute`（内层结果照常被压缩），沿用同一 `agent`/`toolStep`，内层调用不单独写会话日志，只记外层 `batch_tools`；`additionalContexts`/`concludesTurn` 转交外层。
- 默认拒绝 `batch_tools` 自身（防递归）、`ask_user_question`/`present`/`send_message`/`read_image`（交互/非文本），超 8 条或任一条非法 → 整批拒绝、不执行。
- 实现为自包含 raw `ToolDefinition`（标准 JSON Schema 子集），**不 import 任何 `@deepseek-ai/*`**；测试 18/18 通过。
- 代价：多一个常驻工具 schema，约 **208 估算 tokens/请求** 的固定输入（缓存命中时按缓存价计）；上线后看 `stats.json` 的 `batchToolCalls / batchExecutedCalls`，长期为 0 就设 `batchTool: false` 关掉。
- 边界：批处理只减少**模型往返轮次**（每次往返会重发提示并生成推理），不会缩小结果本身（结果大小仍由窗口优化/去重处理）；依赖上一步结果的操作不能批量；若模型本身不调用它，收益为 0 且多付 schema。建议先在影子/实机 A/B 里观察 `batchToolCalls` 与每任务模型轮次/花费变化。
