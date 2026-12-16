# Security Policy / 安全说明

## 报告安全问题

请通过仓库 Issues 或维护者 GitHub 账号私信报告（不要在公开 Issue 中附真实密钥、Token 或含 PII 的日志）。报告时请附：DSH 版本、插件版本、复现步骤、脱敏后的样例与预期/实际行为。我们会在确认后尽量修复并在变更记录中说明。

## 数据与网络边界

- 插件自身不发起网络请求、不创建子进程、不上传遥测。
- 工具结果原文会写入 `spillStore`（宿主注入）或本地 `spillDir`，以便回读原文。**原文可能包含 API Key、Token、内网地址、PII、堆栈路径等敏感信息**。
- 本地回退目录：`~/.dsh/tool-optimizer/spill/<session>/`，目录权限 `0700`、文件 `0600`（Windows 上以实际文件系统 ACL 为准）。
- 宿主 `spillStore` 是可替换服务；最终存储位置与持久化行为取决于宿主配置，插件无法保证其只在本机。
- 插件会跳过明显的密钥/凭据样式输出（私钥 PEM、`ghp_`/`sk-`/`AKIA`/`xox*`、长 Bearer、`api_key=...` 等）以及 `preservePatterns` 匹配的内容，不落盘、不替换。但这是启发式保护，**不能替代脱敏**。

## 回读工具与看板（0.4.0）

- `optimizer_expand` 只允许读取 `spillDir` 内（`path.relative` 校验）的本地 spill 文件；传入 `C:\Windows\...` 等外部路径会被拒绝；宿主 `spillStore` 的虚拟 locator 不会被插件直接读取，只返回宿主 retrieval hint。
- `optimizer_expand` 单次最多返回 1000 行 / 80,000 字符；`pattern` 为区分大小写子串搜索，不是正则，避免回溯风险。
- `dashboard.mjs` 只读取 `stats.json`、`calls.jsonl`、`batch-calls.jsonl` 中的元数据，不读取工具输出原文或 spill 文件；HTML 输出做转义，内联 CSS/JS 不依赖外部资源。

## 生命周期控制

默认配置：

- `spillRetentionMs`: 7 天
- `maxSpillTotalBytes`: 200 MB
- `spillCleanupIntervalMs`: 1 小时
- `maxSpillBytes`: 单条 4 MB（UTF-8 字节）

本地 spill 在启动时及写入时节流清理过期文件和超配额最旧文件。可通过缩短保留期、设置更小配额或把 `spillDir` 放到受控目录降低暴露面。删除 `~/.dsh/tool-optimizer/` 会同时删除统计、审计和本地原文，删除后不可恢复。

## 压缩策略安全默认

- 工具级白名单优先：默认只允许 `web_fetch`/`web_search`；`ops_bash` 和未知工具默认不压缩。
- 内置敏感工具名保护：`git*`、`test*`/`pytest`/`vitest`/`jest`、`schema`/`config`/`settings`、`security`/`audit`/`permissions`/`credentials`/`secrets` 等不自动压缩。
- 输出分类为 `strict`（代码/diff/patch/配置/测试输出）时不做任何变换；`structured`（JSON）只做 JSON 变换，不做纯文本窗口；`tabular`（CSV/TSV/pipe）走表格行号采样。
- 窗口只保留头尾、重要行与中部等距采样，属于**有损截断**，模型可能需要按头部行号/locator 用 `optimizer_expand` 回读原文；未采样关键信息仍可能缺失。
- 错误结果默认不压缩（`optimizeErrorResults: false`）；同一会话出错后 `failureBackoffMs`（默认 2 分钟）内跳过有损优化，降低排错阶段继续裁信息的风险。
- 多文本块不拼接；非文本/图片内容不处理。
- 落盘失败、估算不通过、比例不通过、任何异常都会返回未修改的原始 decision。

## 高风险配置

- `profile: aggressive`、`allowAllTools: true`、`maxSampleLines: 0`、`keepRatioMax` 过高、`budgetChars` 很小会显著增加丢失关键信息的风险。
- `batchAllowedTools: ['*']` 允许有副作用工具参与批处理；审批仍由宿主逐调用处理，但请确认宿主版本下的审批展示/取消语义符合预期。
- 不要把 `spillDir` 指向共享目录或会自动同步到云端的目录。

## 已知局限

- Token 收益为启发式估算（ASCII/3.6 + 非 ASCII×0.9），不是模型真实 tokenizer/账单 token；未计入回读开销。
- 当前未做真实模型任务正确性 A/B；请先在影子模式观察并保留原文回读能力。
- 尚未在 DSH `0.3.0-rc.3` 上完成完整回归。
- 插件无法识别所有敏感内容，也不能防止宿主自身把原文写入会话日志或远端 spillStore。
