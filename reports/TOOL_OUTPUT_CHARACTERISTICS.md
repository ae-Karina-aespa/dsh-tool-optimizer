# TOOL_OUTPUT_CHARACTERISTICS — 工具输出格式与保真策略

来源：`evidence/host-source/` 提取的宿主源码。以下格式以源码为准；**尚未在真实 DSH 重启任务中做 live 采样**（本会话只做了模拟宿主集成预演）。

## 1. `pwsh`（`dsh-tool-pwsh/src/render.ts`）

渲染器 `renderPwshResult()`（`:48-86`）构造：

```
<stdout text>                  // 空时为 "(no output)"
[stderr]
<stderr text>                  // 有 stderr 才追加
[timed out after <ms>ms]       // 可选
[stopped: <reason>]            // 可选
[killed by signal: <signal>]   // 可选
[exit code: <n>]               // 非 0 且无 signal 时追加，位于最后
```

- 流截断提示：`streamText()`（`:20-23`）在输出被截断时追加 `[output truncated; full output: <spillPath>]`（无路径则 `(unavailable)`）。
- 后台/作业提示：`[still running after ...; moved to background job ...]`、`[some output was dropped from memory; full output: ...]`、sandbox denial/runner failure 提示。
- 非零退出通常**不是 `isError` 结果**（`render.ts:4-8` 注释：只有基础设施失败是 isError）；因此插件必须保护退出码/错误块，不能只看 `isError`。

### 0.6.0 专用策略（`source/lib/transforms/pwsh.js`）

- 路由为 `strict`（代码/diff/配置/测试/不确定）时跳过，不做有损窗口；
- 拆分并**原样保留**：`[stderr]` 整段、尾部全部状态 marker、所有 `[output truncated; full output: ...]` 提示；
- 只对 stdout 中部做头尾窗口；**所有强错误行**（共享 `isStrongErrorLine`）以及异常类型/堆栈上下文行全部保留，不受 `maxErrorLines` 丢弃上限影响；
- 保留状态/汇总行 best-effort、少量中部样本；省略区间标记 `[... omitted Lx-Ly ...]`；原文仍由 `spillOriginal` 保存（SHA-256 校验）；
- 质量校验（`lib/quality.js:verifyPwshCandidate`）额外检查 marker suffix、stderr 段落、截断提示未被改写，且通用强错误行检查必须通过。

## 2. `grep`（`dsh-tool-fs-search/src/grep.ts`）

- 格式（`:196-240`）：
  - 表头：`Found N matches` 或截断时 `Found K of N matches`；
  - 空行后每文件块：路径行 + 每行匹配 `Line <n>: <text>`，文件块间空行；
  - 截断尾注：`\n\n(Full grep result stored at: <locator>. <retrievalHint>)` 或无法保存提示；
  - 部分失败：`withPartialDiagnostics()`（`search-core.ts:193-196`）追加 stderr 诊断及 `(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)`。
- 0.6.0 专用策略（`source/lib/transforms/grep-output.js`）：
  - 严格解析表头/块/尾注；**带 `Incomplete result` 或格式不匹配直接跳过**；
  - 保留完整文件块（路径、`Line N: text` 均原样、不 clamp 行文本、不改行号）；按预算保留前面的完整块；
  - 省略块给出 `[... omitted Lx-Ly (files/matches/chars) ...]`；省略块中匹配强错误词的行原样列入 `important grep matches`；
  - 表头/尾注原样保留；质量校验（`verifyGrepCandidate`）拒绝表头改写、匹配行篡改、路径篡改、尾注丢失。

## 3. `glob`（`dsh-tool-fs-search/src/glob.ts`）

- 格式（`:194-263`）：
  - 结果在 cap 内：路径逐行 `paths.join('\n')`，顺序即 ripgrep modification-time 顺序；
  - 空：`No files found`；
  - 超出 cap：路径页 + `\n\n(Showing K of N paths<可选 basis> <recovery>)`，recovery 为 `Full sorted result stored at: ...` 或无法保存提示；
  - 部分失败同 grep 追加 `(Incomplete result: ...)`。
- 0.6.0 专用策略（`source/lib/transforms/glob-output.js`）：
  - 校验路径行不含空行/伪 marker；页脚必须匹配 `^\(Showing ...\)$`；带 `Incomplete result` 或格式错误跳过；
  - 保留 head + tail 精确路径、原始顺序、原页脚；中间标记 `[... omitted Lx-Ly (N paths / chars) ...]`；不重写、不拼错路径；
  - 质量校验（`verifyGlobCandidate`）拒绝非法路径、顺序改变、页脚丢失。

## 4. 默认保护工具

| 工具 | 默认策略 | 依据 |
|---|---|---|
| `read` | `skipTools` 硬跳过 | 行号内容与文件读取语义；用户要求默认保护 |
| `apply_patch` | `skipTools` 硬跳过 | 文件修改/补丁上下文需要完整保真 |
| `compress` | `skipTools` 硬跳过 | 上下文摘要工具，不应二次摘要 |
| `send_message` | `skipTools` 硬跳过 | 消息发送语义/确认文本 |
| `search_context` | 默认不在 `allowTools` | 需显式 opt-in 后评估；不自动压缩 |
| `batch_tools` / `optimizer_expand` | `skipTools` / 默认不处理 | 避免递归压缩插件自身工具输出 |

## 5. 通用策略与质量门（保留 0.5.1 行为）

- 路由（`lib/router.js`）：JSON→无损 `jsonCompact`/`jsonTable`；日志/文本→头尾+重要行+采样窗口；搜索→按排名；表格→tableWindow；代码/diff/config/测试/不确定→严格透传。
- 质量门（`lib/quality.js`）：JSON 无损校验、省略区间/标记校验、强错误行不得静默丢失（默认 `allowOmittedErrors:false` 即拒绝）、工具专用校验不削弱通用校验。
- 回读：`spillOriginal` 写本地文件 + `.meta.json`（`id/tool/sha256/bytes/ts`）；`optimizer_expand` 只读 `spillDir` 内文件并校验 SHA-256；0.6.0 把来源工具写入 spill map/meta，使回读 token 可归因到 `readbackByTool`。宿主 spillStore 的 locator 与后续 read/grep 回读插件观察不到，报告注明归因上限。

## 6. 未验证项

- 真实宿主 `pwsh`/`grep`/`glob` 输出在 0.3.0-rc.4 上的实际样本未采集（仅依据提取源码与合成样本测试）。
- `renderPwshResult` 的 sandbox denial/escalation marker 具体文本来自 `dsh-sandbox`，未在快照源码中提取完整字符串；转换器按通用 `[... sandbox/denied/escalation ...]` 模式保留，需 live 样本复核。
- 非文本/媒体块、超大输出和宿主 `spillStore` 回读路径未做真实任务验证。
