# TOOL_ADAPTER_DESIGN — 0.6.0 工具生态适配架构

## 目标与边界

- 首要目标：提高**有效优化覆盖率**，不是提高压缩率；不扩大工具执行权限，不牺牲输出准确性。
- 只读观测 + 输出压缩；不注册宿主工具（除原有的 `batch_tools` / `optimizer_expand`）、不调用执行、不修改宿主权限/审批/守卫。
- 不自动把旧名映射成新名；`ops_*` 仅诊断。
- 允许候选 ≠ 强制压缩：仍走路由、质量、比例/最小节省/预算门。

## 模块结构

```
source/lib/
  host-tool-baseline.js     静态审计快照：58 个 name → parameters schema SHA-256
  tool-adapter.js           运行时 registry 读取、哈希验证、诊断摘要、保守验证结果
  tool-policies.js          真实工具名 → 专用策略映射 + 默认保护决策常量
  transforms/pwsh.js        pwsh 专用窗口（stderr/退出码/截断提示/全部强错误保留）
  transforms/grep-output.js grep 分组格式专用窗口（路径/行号/匹配/尾注保留）
  transforms/glob-output.js glob 路径窗口（精确路径/顺序/页脚保留）
  quality.js                增加 3 个工具专用校验，不削弱原有 JSON/错误/区间校验
  optimizer.js              hook 流程插入 adapter 验证、逐工具观测、专用 optimizeBody
  telemetry.js              stats v4：toolEcology + readbackByTool（兼容 v1–v3）
  spill.js / expand-tool.js 来源工具写入 ref/meta 并归因回读 token
  config.js                 默认准入迁移到真实名；新增 toolRegistryVerify / allowUnverifiedTools
  index.js                  装配 adapter、监听 tools/change、回读归因回调
  batch-tool.js             引导示例改用真实名（pwsh/grep/glob），不自动开放 shell 批处理
  cordis.patch.yml          bundle 默认层同步真实名与新默认值
```

## 数据流

```
host registry (ctx.tools.getAll())
   │ 只读读取 + parameters schema 规范化哈希
   ▼
tool-adapter ── verify(name) ──► verified / schema_changed / missing / unknown / registry_unavailable
   │
   ▼
optimizer.onPostExecute
   1) hook 计数 + noteHook(tool, outputBytes) + schemaStatus
   2) 原 policy 顺序：enabled/decision/subcall/error → skipTools/sensitive → override → allowTools
   3) adapter.verify（在 skip/sensitive/allowlist 之后；不绕过任何拒绝）
      - 失败返回明确 skip reason：skippedSchemaChanged / skippedUnregisteredTool / skippedUnverifiedTool
      - allowUnverifiedTools 仅显式允许已注册 unknown_host_tool
   4) 内容保护 → routeOutput → optimizeBody(text,cfg,toolName)
      - specialized transform 识别即不再回退通用 window，避免误伤
   5) quality.validateCandidate（含工具专用校验）
   6) ratio/minSaving/token/budget gate → spillOriginal（记 tool）→ 返回新 content
   7) 统计：byTool/skipByTool/toolEcology/readbackByTool（calls.jsonl 只记优化/去重）
```

## 验证策略细节

- `HOST_TOOL_BASELINE` 由 `evidence/build-baseline.mjs` 根据 `host-tool-list.raw.json` 的 `parameters` 生成（排序键后 SHA-256）；描述不参与哈希。
- `schema_changed`、`missing_in_host`、`unknown_host_tool` 保守跳过并计入全局与 `skipByTool[tool]`；`registry_unavailable`（宿主无 `getAll()` 或抛错）不增加门，但 `toolEcology.registry.available=false`/`error` 明确记录，避免假称已验证。
- `configuredMissingInHost` 列出配置中宿主不存在的名称（含 legacy ops_*），并附 `configuredMissingHints`（`autoMapped:false`）；`hostPresentNotConfigured` 列出宿主有但任何配置列表都未引用的工具；`matchRatePct` = 配置中已 verified 的比例。

## 观测字段（stats.json v4）

- `toolEcology.registry`：`available/observedAt/source/error/baselineObservedAt/baselineToolCount/hostRegisteredToolCount/verifiedToolCount/schemaChangedCount/unknownRegisteredCount/configuredToolCount/configuredVerifiedCount/configuredPresentCount/configuredMissingInHost/configuredMissingHints/hostPresentNotConfigured/schemaChangedTools/unknownHostTools/matchRatePct/note`
- `toolEcology.hookEncounteredToolCount` 与 `byTool[tool]`：
  - `hookCalls`、`outputBytesTotal`、`seen`、`candidates`、`candidateBytes`、`candidateAfterBytes`、`optimized`、`deduped`、`bytesBefore`、`bytesAfter`、`tokensSavedEst`、`readbackCalls`、`readbackTokensEst`、`netTokensEst`、`skipReasons`、`schemaStatus`
- `readbackByTool[tool]`：`calls/linesReturned/tokensEst`
- 兼容：`freshStats` 读取 v1/v2/v3 时保留旧 numeric 字段与对象，补 `seen:0`，创建空 `toolEcology/readbackByTool`；`version` 升为 4；`calls.jsonl` 只写优化/去重等既有 action，不写跳过事件。
- 回读归因上限：只归因本地 `optimizer_expand` 回读；宿主 spillStore locator 或模型用 `read/grep` 直接读原文件无法观测，不计入 `readbackByTool`。

## 失败/回滚

- 所有 adapter 读取/事件回调/统计/转换异常均被吞掉并返回原决策；工具调用永不因插件异常失败。
- 回滚：`backups/dsh-tool-optimizer-0.5.1-original` 保留原版；将 `source/` 或 profile 依赖恢复到该备份/旧 tarball，删除新增 `host-tool-baseline.js/tool-adapter.js/tool-policies.js/transforms/*-output.js` 即可回到 0.5.1 行为；不改宿主。
