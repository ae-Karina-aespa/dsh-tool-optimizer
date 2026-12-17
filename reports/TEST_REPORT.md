# TEST_REPORT — 测试与覆盖逐项记录

## 执行环境

- 工作目录：`F:/deepseek/tool-optimizer-ecosystem-20261218/source`
- Node：`v22.23.4`
- 测试框架：Node 内置 `node --test`
- 完整命令：
  ```bash
  node --test test/optimize.test.mjs test/v2.test.mjs test/workload.test.mjs test/v3.test.mjs test/v4.test.mjs test/v5.test.mjs test/v6.test.mjs test/v7.test.mjs test/v8.test.mjs
  ```

## 结果汇总

| 阶段 | 测试数 | 结果 | 记录 |
|---|---:|---|---|
| 原始 0.5.1 基线（交接前已跑） | 90 | 90/90 通过 | `HANDOFF.md` 第 7 节（原版行为，非修改后） |
| 初始实现后首次运行 | 90 | 86 通过 / 4 失败（仅旧默认配置断言冲突） | `validation/test-output-initial.txt` |
| 显式更新冲突旧断言后 | 90 | 90/90 通过 | `validation/test-output-after-config-updates.txt` |
| 新增 v8 后全量 | **102** | **102/102 通过**（`# pass 102`、`# fail 0`，duration 约 5.4s） | `validation/full-test-output.txt` |

> 说明：4 个原失败不是放宽测试迎合代码，而是按交接文档第 7 节要求，更新与新默认策略冲突的旧断言：v3 默认 allowTools、v5 默认 batch 名单/示例、v6 batch 引导示例、v7 默认 batchRetryTools。更新内容同时加强了“默认不含 shell 批处理/重试、旧 ops_* 被清理”的断言。

## 交接文档第 5 节要求 → 覆盖矩阵

| 要求 | 测试位置 | 结果 |
|---|---|---|
| pwsh 正确识别 | `test/v8.test.mjs` pwsh transform 测试（模拟宿主 call + 专用窗口 + 质量门） | 通过 |
| grep 正确识别 | v8 grep transform 测试（120 个文件块、表头/尾注/路径/行号/匹配） | 通过 |
| glob 正确识别 | v8 glob transform 测试（300 路径 + 页脚） | 通过 |
| ops_* 不存在的明确诊断 | v8 adapter 测试：`configuredMissingInHost`、`configuredMissingHints(autoMapped:false)`、`verify` 返回 `missing_in_host/skippedUnregisteredTool` | 通过 |
| 新旧名不误匹配 | v8 legacy 测试：`isToolAllowed('pwsh',{allowTools:['ops_bash']})===false`，ops_bash 调用不被转发到 pwsh | 通过 |
| 未知工具默认不优化 | v8 runtime verification：`custom_unknown` → `skippedUnverifiedTool`；显式 `allowUnverifiedTools:true` 才可进入后续策略 | 通过 |
| 压缩白名单不自动开批处理 | v8 配置隔离测试：默认/batch 列表无 pwsh；`normalizeConfig({allowTools:['pwsh']})` 的 batchAllowedTools 仍不含 pwsh | 通过 |
| 批处理白名单不自动开重试 | v8 配置隔离测试：`batchAllowedTools:['pwsh']` 的 batchRetryTools 仍不含 pwsh；v7 自定义只读工具需同时列 `batchRetryTools` | 通过 |
| 显式授权的自定义只读工具可重试 | `test/v7.test.mjs` 既有 2 项测试（custom_read + batchRetryTools）+ v8 配置断言 | 通过 |
| 别名不绕权限 | v8 adapter/legacy 测试；`skipTools`/sensitive/override 顺序不变 | 通过 |
| pwsh 代码保真 | v8 pwsh strict code/fenced 测试：`optimizeBody` 返回 null，不压缩 | 通过 |
| pwsh 错误保真 | v8 pwsh 测试：`ERROR` 行、`System.InvalidOperationException` 上下文、stderr 整段、`[exit code: 1]`、truncated 提示全部保留；质量篡改 3 项被拒 | 通过 |
| JSON/路径/数字/结构安全 | 既有 v6 JSON 无损/表格测试全部通过 + v8 grep/glob 路径/行号/顺序篡改被拒 | 通过 |
| spill/expand 原文恢复 | v8 pwsh 测试：`optimizer_expand` 按 mode 命中错误行，按 offset/limit 读回含 stderr 的原原文；`readbackByTool` 归因与净节省一致；既有 v6 readback 测试通过 | 通过 |
| 旧 stats 脚本兼容 | v8 `freshStats` v3→v4 迁移测试：保留 hookCalls/optimized/byTool/skipByTool/schemaByTool，补 seen=0；v4→v4 保留 toolEcology/readbackByTool；既有 v7 stats 兼容测试通过 | 通过 |
| Hook 事件格式变化安全降级 | v8 degradation 测试：`getAll` 抛错/缺失时 `registry_unavailable` 且仍可优化；`decision` 带 `value` 原样返回；`tools/change` 重复触发不崩；既有 v2/v3 非文本/空 content/异常决策测试通过 | 通过 |
| 工具生态统计字段 | v8 telemetry 测试：host 注册数 58、hook 遇到工具数、missing/unconfigured、输出/候选/实际字节、跳过原因、净估算 token、readback 归因、calls.jsonl 不含 skip | 通过 |
| stats 不伪造历史 | `freshStats` 用旧 v3 数据迁移测试；旧 `ops_bash` byTool 保留但 seen=0；不生成历史 skip 事件 | 通过 |

## 未完成/限制

- 现有与新增测试都是**模拟宿主/单元测试**，不是真实模型 A/B，也不是真实 DSH 重启后的实跑；
- 真实 DSH 隔离 profile 已生成（`validation/isolated-profile/`），但本会话未启动/重启正运行的 GUI，实际任务验证待用户环境执行；
- 尚无真实 tokenizer/账单数据；所有 `tokensSavedEst` 仅为启发式估算。
