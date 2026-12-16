# GPT 插件 `dsh-agent-optimizer` 0.1.0 vs 自研 `dsh-tool-optimizer` 0.1.0

检查对象：`F:\deepseek\插件\dsh-agent-optimizer-v0.1.0.zip`
解包内容（仅 4 个文件）：`package.json`、`tsconfig.json`、`README.md`、`src/index.ts`（165 行 TS）。

## 一句话结论

这个包是一个**只读遥测原型**，不是完整优化器：按 v0.1.0 代码，**自动减少重复调用、自动上下文优化、真正的 token 统计三样都没有**（它自己也只在 README 里声明做了字节/字符代理统计）。另外它**按现状不能直接装进你的 Harness**：没有 `dist` 构建产物、`workspace:*` 依赖在 profile 里无法解析、也没有 `dsh.bundle.patch`/`cordis.patch.yml`，不会出现在插件列表里。相比之下，我们的 `dsh-tool-optimizer` 已经装好，覆盖了上下文优化 + 重复输出折叠 + 节省估算统计。

## 它实际做了什么

- `ctx.on('tools/result', ...)` 只读监听：每次工具结束追加一行 JSONL 到 `./data/dsh-agent-optimizer.jsonl`（可用 `DSH_OPTIMIZER_DATA` 改路径），记录 `at/tool/callId/argumentBytes/resultTextChars/resultBlocks/isError`。
- `ctx.tools.register(defineTool({ name: 'agent_optimizer_report', ... }))`：给模型注册一个报告工具，调用时全量重读 JSONL 汇总 `calls/errors/errorRate/argumentBytes/resultTextChars/byTool`。
- README 明确写 "deliberately does not do"：不改 prompt、不截断工具结果、不抑制/去重工具调用、不重试/阻断。
- 它自己声明：`argumentBytes`/`resultTextChars` **不是 token 数**，真实 token 要从 LLM adapter usage 取。

## 逐项对比

| 维度 | GPT `dsh-agent-optimizer` 0.1.0 | 我们 `dsh-tool-optimizer` 0.1.0 |
|---|---|---|
| 自动减少重复调用 | ❌ 完全没有：不检测重复参数、不去重、不拦截 | ⚠️ 部分：不改执行次数，但在 `tools/post-execute` 把同会话+同工具+同参数+逐字节相同（10 分钟 TTL）的**重复输出**折叠成一行 stub，省掉它重复进入上下文的 token；不改工具实际执行（避免误伤"改完代码重跑同一条测试"这类合理重复） |
| 自动上下文优化 | ❌ 没有，README 明确拒绝截断/改 prompt | ✅ 去噪（ANSI/进度条覆盖/空行/重复行）+ JSON 无损 minify/表化 + 预算窗口（12000 字符，保留头尾与中段报错行）+ 原文落盘可 `read/grep` 读回 |
| Token 统计 | ⚠️ 只有字节/字符代理遥测，没有 token 估算，更没有"省了多少"；要模型主动调 `agent_optimizer_report` 才看得到 | ✅ 自动累计到 `~/.dsh/tool-optimizer/stats.json`：`seen/optimized/deduped/bytesBefore/bytesAfter/tokensSavedEst/byTool`；同样是字符估算非账单真实 token（真实计费看 billion-context / dsh-context） |
| 逐次调用明细 | ✅ 有 JSONL（callId、参数字节、结果字符数、错误标记） | ❌ 只有按工具聚合，没有逐条明细 |
| 可逆/安全性 | 只读，零风险，但零节省 | 原文优先 `spillStore` 落盘（失败则不压缩）+ 字节 ≤75% 且 token 严格下降双闸门 + 异常原样放行；跳过 read/图片/嵌套调用 |
| 额外 token 成本 | ⚠️ 注册 `agent_optimizer_report` 工具，给每次请求常驻增加约 **60 估算 tokens** 的 schema 开销（且报告内容也会进上下文） | 无新增工具 schema |
| 落盘行为 | 相对路径 `./data/...`（跟着进程 cwd 跑，可能写进程序目录）；JSONL 无限增长，每次 report 全量读 | 固定到 `~/.dsh/tool-optimizer/`，stats 原子写、防抖；spill 走宿主或私有目录 0700/0600 |
| 当前可直接使用 | ❌ 缺 `dist/index.js`、`workspace:*` 依赖、`dsh.bundle.patch`、`cordis.patch.yml`、`engines.dsh`；profile 里也没有 `typescript`，且 `profiles/node_modules/@deepseek-ai/*` 多为指向已不存在 npm-cache 路径的失效软链 | ✅ 已装入 profile（bundles 22 项），13/13 测试通过，等重启生效 |
| 代码/依赖 | 165 行 TS，依赖 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-tools` | ~360 行 JS + 纯函数模块，0 第三方依赖，不 import `@deepseek-ai/*`（只靠 ctx 钩子） |
| 许可 | package.json 未写 license | MIT |

## 可直接借鉴的点

1. **逐次调用 JSONL 遥测**：可留作可选开关（默认关，避免频繁小写入与文件膨胀），用于定位"哪个工具、哪种参数最容易重复"。
2. **重复调用检测**：可以基于它的 `callId`/参数记录，配合我们已有的会话+参数指纹，增加"同一调用短时间内重复出现"的计数；不过真正阻断（`tools/pre-execute` deny 或缓存回放）要配白名单/TTL，否则容易误杀"改完文件后重跑同一条命令/测试"，建议默认只做输出折叠，不做硬阻断。

## 如果要把 GPT 包修到能装

需要：`pnpm` 能解析的依赖版本（去掉 `workspace:*`）→ 补 `tsc` 编译产出 `dist/` → 加 `cordis.patch.yml` 与 `package.json` 的 `dsh.bundle.patch`、`engines.dsh` → 修 JSONL 路径与轮转。修完也只是"字节遥测 + 报告工具"，仍缺上下文优化和重复调用处理，所以我建议不单独装它，按需把逐次遥测并进我们的插件即可。
