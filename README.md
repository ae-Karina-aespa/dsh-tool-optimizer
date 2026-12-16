# dsh-tool-optimizer 0.2.1

我不太懂代码，查到现在占用token最多的行为是工具调用，查了一下GitHub库发现类似的插件比较少，所以让deep seek自行写了一个节约工具调用和优化chatcut？的小插件来剩token，经过少量任务监测来看，节约token的量还是挺可观的，具体还需要看到的大家自行测试，因为担心插件影响原模型工作效率和质量，所以也监测了，暂时没发现会导致效率和质量降低的迹象。

DeepSeek Harness（DSH）本地插件：在工具结果进入模型上下文前做**可逆瘦身**，并提供可选的**批量调用工具**、分档预设、逐工具覆盖、影子测试与逐次审计日志。

- 适用运行时：DSH `0.3.0-rc.2`（`engines.dsh: ^0.3.0-rc.2`）
- 语言/依赖：**纯 JavaScript ESM（Node ≥22），零第三方依赖、零 `@deepseek-ai/*` import**
- 无网络、无子进程、无遥测上传

## 架构（v2，按层拆分）

```
lib/
  index.js       Cordis 入口：装配各层、注册 post-execute 钩子与 batch_tools、注册 flush
  config.js      默认值 + 三档预设 + 配置归一化 + 逐工具覆盖 configForTool()
  optimize.js    纯函数：去噪 / JSON 表化 / 预算窗口 / token 估算
  spill.js       可逆落盘：优先宿主 spillStore.saveText()，失败退回私有目录
  optimizer.js   tools/post-execute 处理器：去重、双闸门压缩、影子模式、逐工具覆盖
  batch-tool.js  自包含 raw ToolDefinition：batch_tools 批量调用工具
  telemetry.js   聚合 stats 原子写 + 可选逐次调用 JSONL 审计日志（1MB 轮转）
```

依赖方向严格单向：`index → {config, telemetry, spill, optimizer, batch-tool}`，纯函数模块不依赖 Cordis；便于单测与后续扩展。

## 功能

### 1. 工具输出可逆压缩（`tools/post-execute` 前置钩子）

对纯文本工具输出依次尝试：

1. **去噪**：ANSI 转义、`\r` 进度覆盖、连续空行、长段重复行折叠
2. **JSON**：lossless minify；≥12 行同构对象数组转 `#json-table`（表头 + TAB 分隔 JSON 值，键名只出现一次）
3. **自适应预算窗口（0.2.1 修复）**：超过 `minChars` 的文本按 `keepRatioMax` 动态下调窗口预算（而不是等超过 `budgetChars` 才处理），保留头尾；中段按预算捞回报错行（强信号优先：`ERROR/FATAL/Traceback/Error:/失败…`，附带上下文行，弱匹配兜底）。修复了此前 1.5k–8k 字符“死区”里只能去噪/JSON、几乎永不触发的问题
4. **重复输出折叠**：同会话+同工具+同参数+逐字节相同且 TTL 内（默认 10 分钟）→ 一行 stub；错误结果不去重

安全不变量：
- **可逆优先**：替换前先把完整原文写入 `spillStore`（失败则私有目录 0700/0600），落盘失败则原样放行
- **绝不更差双闸门**：最终字节 ≤ 原文×`keepRatioMax` 且至少少 `minSavingChars`，估算 token 严格下降
- **只改模型可见文本**：跳过 `skipTools`（默认 `read/write/edit/apply_patch/read_image/compress`；`compress` 是 billion-context 压紧动作，避免二次截断）、图片/非文本块、`decision.value` 替换、嵌套调用
- 异常全部吞掉并原样返回原 decision

### 2. `batch_tools` 批量调用工具（`batchTool`，默认开）

模型一次调用执行多个互不依赖的工具调用（`{"calls":[{"tool":"read","arguments":{...}}]}`，最多 `batchMaxCalls`=8）：

- 内部通过宿主 `ctx.tools.execute()` 执行，仍走完整 `pre-execute` 策略/审批/守卫/`post-execute`，沿用同一 `agent`/`toolStep`；内层调用不单独写会话日志，`additionalContexts`/`concludesTurn` 转交外层
- 默认拒绝：`batch_tools` 自身（防递归）、`ask_user_question`、`present`、`send_message`、`read_image`；超限或任一项非法 → 整批拒绝、不执行
- `batchWorkflowGuidance: true` 时描述附带清单工作流提示（先列清单→每轮批量独立项→同轮核对→下一批）
- 影子模式自动跳过注册 `batch_tools`（保证零影响）
- 代价：常驻工具 schema 约 210–230 估算 tokens/请求；长期 `batchToolCalls=0` 时建议 `batchTool: false`

### 3. 新功能（0.2.0）

- **压缩档位预设 `profile`**：`conservative`（12000/1500/600/.75）/ `balanced`（默认，8000/1500/300/.80）/ `aggressive`（5000/1000/250/.85）；显式配置项可覆盖预设
- **逐工具覆盖 `toolOverrides`**：如 `{"web_fetch":{"budgetChars":4000},"ops_bash":{"enabled":false}}`，仅影响指定工具
- **逐次调用审计日志 `callLog`**（默认开）：`~/.dsh/tool-optimizer/calls.jsonl`，每条一行 `{ts,tool,action,kind,bytesBefore,bytesAfter,tokensSaved}`，超过 `callLogMaxBytes`（默认 1MB）轮转为 `.1`；只记元数据不记内容，可设 `callLog: false` 关闭
- **工作流指引**：`batchWorkflowGuidance` 默认开；关掉可省一点 schema token
- 其余：`shadowMode` 影子模式、`stats.json` 聚合统计（含 `shadow*`、`batch*`、`byTool`）
- **0.2.1 可观测性修复**：插件加载即写 `stats.json`（`loads/lastLoadAt`）；每次进入 `tools/post-execute` 都累计 `hookCalls/lastHookAt` 并落盘，未触发时也记录跳过原因（`skippedTool/skippedNonText/belowMinChars/noCandidate/ratioRejected/minSavingRejected/tokenRejected`），不再把“没触发”误判成“没加载”

## 配置项（profile `cordis.patch.yml` 里按 id `tool-optimizer` 覆盖）

| 分组 | 关键项 | 默认 |
|---|---|---|
| 总开关 | `enabled` / `shadowMode` / `profile` | `true` / `false` / `balanced` |
| 压缩 | `budgetChars` / `minChars` / `minSavingChars` / `keepRatioMax` / `headLines` / `tailLines` / `maxErrorLines` / `maxLineChars` / `maxSpillBytes` | 8000 / 1500 / 300 / 0.80 / 80 / 35 / 30 / 320 / 4000000 |
| 开关 | `dedupe` / `dedupeTtlMs` / `denoise` / `jsonCompact` / `jsonTable` / `skipTools` | true / 600000 / true / true / true / `["read","write","edit","apply_patch","read_image","compress"]` |
| 逐工具 | `toolOverrides` | `{}` |
| 批量 | `batchTool` / `batchMaxCalls` / `batchBlockedTools` / `batchAllowedTools` / `batchWorkflowGuidance` | true / 8 / 见 yml / `[]` / true |
| 遥测 | `callLog` / `callLogFile` / `callLogMaxBytes` / `statsFile` / `spillDir` | true / `~/.dsh/tool-optimizer/calls.jsonl` / 1000000 / 空=默认 / 空=默认 |

## 测试与基准

```powershell
node test/optimize.test.mjs && node test/v2.test.mjs && node test/workload.test.mjs   # 28 项测试
node ..\..\token-audit\benchmark.mjs                  # 合成样例基准
```

真实会话离线回放见 `F:\deepseek\token-audit\TEST-REPLAY.md`：19 个会话、9219 条文本工具结果（248.4 万估算 tokens）中默认档优化 73 条+去重 1 条，直接省 31.3 万估算 tokens（12.6% 工具输出、约 3.7% 上下文），强报错行 50/50 保留。

## 安装/升级（当前机器）

```powershell
cd F:\deepseek\local-plugins\dsh-tool-optimizer
npm pack
# 复制到 profile 的 local-tarballs，更新 package.json 依赖为 file:./local-tarballs/dsh-tool-optimizer-0.2.1.tgz
# 解包到 C:\Users\Lenovo\.dsh\profiles\desktop\node_modules\dsh-tool-optimizer
# 完全退出重启 DeepSeek Harness
```

## 许可

MIT。
