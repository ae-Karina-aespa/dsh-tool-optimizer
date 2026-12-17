# VALIDATION_REPORT — 隔离验证与模拟宿主预演

## 已完成

### 1. 隔离 profile 骨架

- 脚本：`validation/build-isolated-profile.mjs`
- 目录：`validation/isolated-profile/`
  - `package.json`：继承 desktop profile 的依赖/bundle 清单，仅将 `dsh-tool-optimizer` 指向 `file:../../source`；
  - `cordis.yml` / `cordis.patch.yml`：隔离 profile 空根/空 patch（使用 source bundle 默认配置）；
  - `node_modules/*`：118 个只读目录 junction 指向既有 desktop profile 的 node_modules（不修改目标），仅 `node_modules/dsh-tool-optimizer` 是 `source/` 的新副本；
  - `ISOLATED-README.md`：给出后续用户启动隔离 profile 所需环境变量（`DSH_PROFILE_DIR=...`）。
- 正式 desktop profile **未修改**。

### 2. 模拟宿主集成预演（真实 `apply()` 入口）

脚本：`validation/simulated-host.mjs`；结果：`validation/simulated-host/result.json`；日志：`validation/simulated-host-run.log`。

环境：Node + 从 `evidence/host-tool-list.raw.json` 构建 58 个已注册工具定义的模拟宿主，加载真实 `source/lib/index.js` 的 `apply()`，模拟 `tools/post-execute` 调用，配置 `minChars=500`、`budgetChars=2200`，`batchTool/expandTool=true`。

| 工具 | 输入字节 | 输出字节 | 是否改写 | 保真/结果 |
|---|---:|---:|---|---|
| `pwsh` | 17,313 | 2,251 | 是 | ERROR 行/异常上下文/stderr/exit code/truncation notice 保留；`optimizer_expand` 按 pattern 回读成功 |
| `grep` | 7,628 | 2,439 | 是 | 240 matches、表头/尾注/路径/行号/匹配保留；省略块中的 `ERROR broken match` 保留；expand 命中 |
| `glob` | 5,189 | 2,148 | 是 | 300 精确路径（head+tail）+ 原顺序；质量门通过 |
| `read` | 4,000 | 4,000 | 否 | 默认 `skipTools` → `skippedTool`（1 次） |

模拟结果统计（`validation/simulated-host/result.json`）：

- `stats.version=4`，`hookCalls=4`，`seen=3`，`optimized=3`；
- `bytesBefore=30,130` → `bytesAfter=6,838`（本地实测字节）；
- `tokensSavedEst=6,460`（启发式估算，**非账单/真实 tokenizer**）；
- `readbackTokensEst=161`（两次 expand 回读的启发式估算；`readbackByTool` 归因到 pwsh/grep）；
- `skippedTool=1`、`skippedNotAllowed=0`；
- registry 诊断：`available=true`、`hostRegisteredToolCount=58`、`verifiedToolCount=58`、`matchRatePct=100`、`configuredMissingInHost=[]`（因默认已迁移真实名）。

### 3. 包级测试

见 `reports/TEST_REPORT.md`：102/102 通过（原 90 + 新增 v8 12）。

## 未完成（必须如实标注）

1. **真实 DSH 重启/实跑未执行**：当前 `DeepSeek Harness.exe` GUI 仍在运行，且正式 desktop profile 禁止被用于实验。本会话没有停止/重启用户 GUI，也没有通过隔离 profile 启动新 DSH 实例，因此不能宣称“真实宿主已加载并实跑成功”。
2. **真实任务数据未采集**：未获得 0.3.0-rc.4 上 `pwsh`/`grep`/`glob` 的真实输出样本；转换器按提取的宿主源码格式与合成样本验证，实跑时需先观察 `toolEcology`/`skipByTool` 确认识别。
3. **真实模型 A/B/账单**：未做；所有 token 数为启发式估算，billing 仍 unavailable。
4. **宿主 spillStore 回读**：插件不可见；`readbackByTool` 只归因本地 `optimizer_expand` 回读。

## 后续用户在环境中的实跑步骤

1. 确认已获得许可后，停止当前 DSH；
2. 用隔离 profile 启动（见 `validation/isolated-profile/ISOLATED-README.md`），做一次简单工具调用与一次 `pwsh`/`grep`/`glob` 任务；
3. 查看隔离目录的 `stats.json`（`toolEcology`、`skipByTool`、`byTool`、`readbackByTool`）与 `calls.jsonl`；
4. 确认 `toolEcology.registry.hostRegisteredToolCount=58`、`verifiedToolCount` 符合预期、`skippedNotAllowed` 不再由 `pwsh/grep/glob` 贡献；
5. 真实任务后再进行正式 profile 迁移决策（0.6.0 已推送 GitHub，但正式 profile 未迁移；真实 DSH 实跑仍待执行）。
