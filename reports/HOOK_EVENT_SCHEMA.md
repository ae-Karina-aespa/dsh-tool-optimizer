# HOOK_EVENT_SCHEMA — `tools/post-execute` 契约与安全降级

来源：`evidence/host-source/dsh-tools/src/{events,contracts,pipeline,index}.ts` 与 `dsh-agent-loop/src/agent.ts`；以下行号来自该提取快照，未做运行时 live probe 的条目标“未实测”。

## 1. Hook 契约（宿主源码）

`dsh-tools/src/events.ts`：

- `:18` `tools/pre-execute(exec: ToolExecution, next: () => Promise<PreToolDecision>)`
- `:29` `tools/execute(exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>)`
- `:41` `tools/post-execute(exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>)`
- `:49` `tools/result(exec, result)`（只读观察，listener 失败被隔离）
- `:64` `tools/change()`（注册/卸载/限制变化通知）

本插件只订阅 `tools/post-execute`（`source/lib/index.js`），并只读监听 `tools/change` 刷新适配层。

### `exec` 关键字段（`contracts.ts:311`）

- `name: string`、`arguments: unknown`、`callId: ToolCallId`
- `agent?: Agent`（session id 通过 `exec.agent.session.header.id` 兼容读取）
- `parent?: ToolCallParent`（PTC/program 子调用标记；插件对 `parent !== undefined` 跳过）
- `definition?: ToolDefinition`（解析到的定义）
- `signal: AbortSignal`（请求级取消）

### `result` 形状（`contracts.ts:446-470`）

- 成功：`{ isError: false, content: ContentBlock[], value: JsonValue, meta?: JsonValue, additionalContexts?: UserMessage[] }`
- 失败：`{ isError: true, content: ContentBlock[], error: ToolFailure, ... }`
- 文本块：`{type:'text', text:string}`（`dsh-llm/src/types.ts:69`）；非 text 可能是图片/reasoning/file 等块。插件只处理单 text block 的纯文本；媒体/非文本原样透传。

### `next()` 与决策（`contracts.ts:492-496`）

```ts
type PostToolDecision =
  | { kind: 'accept'; content?: ContentBlock[]; value?: never; additionalContexts?: UserMessage[] }
  | { kind: 'accept'; value: JsonValue; content?: never; additionalContexts?: UserMessage[] }
  | { kind: 'block'; feedback: ContentBlock[]; info?: ToolErrorInfo; additionalContexts?: UserMessage[] }
```

`pipeline.ts:612-664` 的 `postExecute()` 行为（已从源码核对）：

- `next()` 返回 `accept` 时可替换 `content`，`additionalContexts` 追加在结果上；
- 同时带 `content` 与 `value` → 抛 `TypeError('... cannot replace both value and content')`；
- 对失败结果替换 `value` → 抛 `TypeError('... cannot replace the value of a failed result')`；
- `block` 会转成 `isError: true` 并只保留 `feedback` 与显式 `additionalContexts`；
- listener 抛错会被外层转为 error result（因此插件必须捕获所有自身异常并返回原决策）。

## 2. 插件处理器的契约与降级

`source/lib/optimizer.js` 的 `onPostExecute(exec, result, next)`：

1. 计数 hook + 读取 `decision = await next()`；只在 `decision.kind === 'accept'` 且不带 `value` 时才尝试修改 `content`。
2. 若 `decision` 带 `value`（替换规范值）→ 原样返回，不触碰（返回 `skippedDecision`）。
3. 若 `exec.parent !== undefined` → 子调用跳过（`skippedSubcall`）。
4. 工具准入顺序：`skipTools`/sensitive → `toolOverrides` → `allowTools` → 适配层验证（`toolRegistryVerify`）。
5. 内容保护：媒体/非文本 → `skippedMedia`/`skippedNonText`；空文本/过大/错误结果/低于最小长度/失败退避 → 对应 skip。
6. 策略路由 → 专用工具策略或通用策略 → 质量门 → 比例/最小节省/token/预算门 → spill 原文（带 SHA-256）→ 返回 `accept` + 新 `content`。
7. 任意异常被 `try/catch` 吞掉并返回原 `decision`，绝不会因插件抛错中断工具调用。

### 已知边界/未实测

- `exec.agent.session.header.id` 为当前日志兼容读取方式；宿主若改 session 结构，会退化为 `global` 会话键，不影响单次结果不替换原则。
- `result.content` 如果未来新增非 text、多 text block 或 content 变变革契约，插件按 `flattenPlainText` 只处理单 text；其他返回原决策（安全退化）。
另外在 `source/test/v8.test.mjs` 覆盖：`decision` 带 `value` 原样保留、`ctx.tools.getAll()` 抛错/缺失时不崩、`tools/change` listener 重复触发不抛错。

## 3. 会话日志事件（观测用，不是 hook 契约）

`dsh-agent-loop/src/agent.ts`：

- `turn/start`（`:324`）、`step/start`、`step/end`
- `tool/call` 与 `tool/result`（`:364` 附近；`tool/result` 含 `data.message.isError`，工具调用形如 `{name, arguments, callId}`）
- `assistant/message`（`:487,558`；usage 位于 `data.usage`：`inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens/totalTokens`）
- `request/header`（`:659-672`；含 `header.tools` 的 name/description/guidance 投影）

监测脚本读取这些事件时按 `time`（毫秒）过滤基线后事件；过滤基于数值时间戳而非假设字符串格式。若宿主未来改变日志字段，监测脚本只作为观测工具失效，不影响插件 hook 行为。
