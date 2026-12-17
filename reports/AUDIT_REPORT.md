# AUDIT_REPORT — dsh-tool-optimizer 工具生态适配审计与实施总报告

## 0. 范围与用户基线（未改写）

任务：对本地 `dsh-tool-optimizer 0.5.1` 做“先审计、后修改”的 DSH 工具生态适配、输出优化、观测、测试与隔离验证；首要目标是提高有效优化覆盖率，不扩大工具执行权限、不牺牲输出准确性。

用户给定基线（`HANDOFF.md` 第 2 节，原样保留，不重新解释）：

| 指标 | 基线值 |
|---|---:|
| Hook 调用 | 1,837 |
| 进入 seen | 0 |
| 实际优化 | 0 |
| 节省字节 | 0 B |
| 估算节省 Token | 0 |
| 回读次数 | 0 |
| batch_tools 调用 | 0 |
| skippedNotAllowed | 1,111 |
| skippedTool | 726 |

工具分布：`pwsh 818 / read 487 / apply_patch 151 / grep 140 / compress 80 / send_message 42 / glob 18 / ops_bash 4`（用户给定）。`ops_bash` 返回 `unknown tool`；零收益不能归因于压缩算法、质量门或批处理准入。

注：`evidence/original-stats.first-observed.json` 是现场采集证据（含生命周期累计值），与用户给定窗口基线不同，未拿来覆盖基线。核对：该文件 `since=2026-12-15T19:17:24.317Z`、`updatedAt=2026-12-17T20:14:17.302Z`（本地 04:14:17，晚于 03:44 中期快照），记录 `hookCalls=3112 / seen=241 / optimized=177 / bytesBefore=925663 / bytesAfter=481560`，是自 12-15 起的生命周期累计；`evidence/original-calls.jsonl` 共 177 行，首条 `2026-12-16T15:43:37.497Z skill optimized`、末条 `2026-12-17T10:10:38.736Z ops_bash optimized`，对应同一生命周期历史优化，不是 1,837 窗口新增。二者时间窗与口径不同，避免混写。

## 1. 审计结论

1. **真实注册快照**：2026-12-17T20:14:29.120Z 通过 `cordis_inspect Tool.listTools` 观测到 58 个已注册工具；真实 Shell 为 `pwsh`，文件搜索为 `grep`/`glob`；`ops_bash`、`ops_glob`、`ops_grep`、`ops_inspect_local_file`、`ops_status` 均不存在（占位证据为 `presentInThisSnapshot:false`）。
2. **错配根因**：旧 profile 的 `allowTools` 只含 `web_fetch/web_search/ops_bash`，而主力 `pwsh/grep/glob` 未在压缩白名单；`read/apply_patch/compress/send_message` 默认保护 → 1,837 次 hook 全部在压缩前被 skip，0 次进入 `seen`。
3. **批处理**：`batch_tools` 调用 0，不能把零收益归因于批处理准入；旧 `batchAllowedTools` 仍写 `ops_*` 旧名。
4. **契约稳定**：`tools/post-execute` 仍为 waterfall `(exec,result,next) → PostToolDecision`；`ctx.tools.getAll()` 提供运行时注册表；`ToolDefinition.guidance` 仍存在。source 与提取的 rc.4 源码一致（证据见 `HOOK_EVENT_SCHEMA.md`）。

## 2. 实施内容（详见 `CHANGES.md` / `TOOL_ADAPTER_DESIGN.md`）

- 新增运行时工具适配层：静态基线 58 个 schema 哈希 + `ctx.tools.getAll()` 验证；未知/变化/缺失工具明确 skip；旧名仅诊断不自动映射。
- 默认准入迁移：`allowTools = web_fetch, web_search, pwsh, grep, glob`；`send_message` 加入默认 `skipTools`；`search_context` 默认不进入 allowTools；`batchAllowedTools/batchRetryTools` 清理旧名并保持独立、默认不含 `pwsh`。
- 新增 pwsh/grep/glob 专用转换器与质量校验：保护 stderr/exit/truncation/marker/全强错误行（pwsh），路径/行号/匹配文本/尾注（grep），精确路径/顺序/页脚（glob）；partial/malformed 保守跳过。
- 扩展 stats v4：`toolEcology` + `readbackByTool`，逐工具输出/候选/实际压缩字节、跳过原因、净估算 token、回读归因；兼容 v1–v3；`calls.jsonl` 仍只记优化/去重事件。
- 配置与文档同步：`source/cordis.patch.yml` 默认层同步；README 顶部增加 0.6.0 说明；发布时打包 `dsh-tool-optimizer-0.6.0.tgz` 并推送 GitHub（未改正式 desktop profile）。

## 3. 验证结果

- 全量测试：**102/102 通过**（原 90 + 新增 v8 12；`validation/full-test-output.txt`）。
- 模拟宿主预演（真实 `apply()` 入口，非 live DSH）：pwsh 17,313→2,251 B、grep 7,628→2,439 B、glob 5,189→2,148 B，`read` 默认跳过；实测字节 30,130→6,838，估算 token 6,460（启发式非账单），回读 161；元素保真与 expand 恢复通过（`validation/simulated-host/result.json`）。
- 隔离 profile 骨架已生成：`validation/isolated-profile/`（正式 profile 未动）。
- **未做**：真实 DSH 重启加载、真实任务实跑、真实模型 A/B、账单数据。详见 `VALIDATION_REPORT.md`。

## 4. 剩余风险/开放问题

- 真实 0.3.0-rc.4 的 pwsh/grep/glob 输出需 live 采样复核转换器格式假设（尤其 sandbox marker、超长单行、partial 诊断组合）。
- 宿主 spillStore 回读无法观测，`readbackByTool` 仅归因本地 expand。
- `search_context` 默认保护，是否允许需后续显式评估/opt-in。
- 正式 profile 迁移（0.6.0 tarball/README 历史章节清理）待用户确认和实跑后执行；0.6.0 已打包并推送 GitHub，官方讨论帖未发。
