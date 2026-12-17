# CHANGES — 0.6.0 工具生态适配修改清单

原始备份：`backups/dsh-tool-optimizer-0.5.1-original/`；修改前 `source/` 与备份 41 文件哈希完全一致（见 `backups/0.5.1-original.sha256.json`）。

## 新增文件

| 文件 | 原因 |
|---|---|
| `source/lib/host-tool-baseline.js` | 由 `evidence/host-tool-list.raw.json` 生成的 58 工具 name→schema SHA-256 校验基线 |
| `source/lib/tool-adapter.js` | 运行时 `ctx.tools.getAll()` 读取、规范化 schema 哈希验证、诊断摘要、保守验证结果；无别名功能映射 |
| `source/lib/tool-policies.js` | 真实工具名→专用策略映射；默认保护/`search_context` 决策说明 |
| `source/lib/transforms/pwsh.js` | pwsh 专用窗口：stderr/marker/截断提示全保留，全部强错误行保留 |
| `source/lib/transforms/grep-output.js` | grep 分组格式专用窗口：路径/行号/匹配文本/尾注保留，错误匹配保留 |
| `source/lib/transforms/glob-output.js` | glob 路径窗口：精确路径/原始顺序/页脚保留 |
| `source/test/v8.test.mjs` | 12 项新增测试：adapter/旧名诊断/工具输出/质量篡改/配置隔离/生态统计/兼容与降级 |
| `evidence/build-baseline.mjs` | 可重复生成基线的脚本 |
| `validation/simulated-host.mjs` + `validation/simulated-host/result.json` | 模拟宿主入口预演（非真实 DSH 重启） |
| `validation/build-isolated-profile.mjs` + `validation/isolated-profile/` | 隔离验证 profile 骨架（正式 profile 未改） |

## 修改文件

| 文件 | 变更 |
|---|---|
| `source/lib/config.js` | 默认 `allowTools` 改为真实名 `web_fetch/web_search/pwsh/grep/glob`；`skipTools` 增 `send_message`；`DEFAULT_BATCH_ALLOWED_TOOLS` 清理旧 `ops_*`/`list_dir` 为真实只读名；新增 `toolRegistryVerify`/`allowUnverifiedTools` |
| `source/lib/optimizer.js` | hook 接入 `noteHook`/`schemaStatus`/`bumpSeen`/`noteCandidate`；在 skip/sensitive/override/allowlist 之后做 adapter 验证；`optimizeBody(..., toolName)` |
| `source/lib/optimize.js` | 支持 toolName；structured JSON 分支优先；识别到专用策略即仅走专用转换，不回退通用窗口 |
| `source/lib/quality.js` | 增加 `verifyPwshCandidate`/`verifyGrepCandidate`/`verifyGlobCandidate`，不削弱原有 JSON/错误/区间校验 |
| `source/lib/telemetry.js` | stats 升为 v4（兼容 v1–v3）；新增 `toolEcology`、`readbackByTool`、3 个 adapter skip 计数；`bumpSeen/noteHook/noteCandidate/noteReadback/setRegistrySnapshot`；保留 `calls.jsonl` 旧语义 |
| `source/lib/spill.js` | remember 存来源工具名，spill 返回 tool；meta 已有 tool 字段 |
| `source/lib/expand-tool.js` | 回读回调带来源工具/行数元数据，支持 `readbackByTool` 归因；integrity/行为不变 |
| `source/lib/index.js` | 装配 adapter、注册 `tools/change` 刷新、回读归因回调、返回 adapter/refreshRegistry |
| `source/lib/batch-tool.js` | 引导示例改用真实 `pwsh`/`glob`/`grep`（仅当实际在 batchAllowedTools 中才推荐）；不再提旧 `ops_*` 示例 |
| `source/cordis.patch.yml` | bundle 默认配置同步真实工具名与新增配置默认值；不含 pwsh 批处理/重试 |
| `source/package.json` | 版本升至 `0.6.0`；描述更新为 0.6.0 工具生态适配；exports 增加 tool-adapter/tool-policies；test 脚本包含 v8 |
| `source/README.md` | 顶部增加 0.6.0 工具生态适配覆盖说明；历史章节保留追溯 |
| `source/test/{v3,v5,v6,v7}.test.mjs` | 显式更新与新默认策略冲突的旧断言（allowTools 新列表、真实批处理名、默认不含 shell 批处理/重试） |

## 未修改（保护范围）

- `C:\Users\Lenovo\.dsh\profiles\desktop` 正式 profile 未改；
- 0.6.0 已生成 `dsh-tool-optimizer-0.6.0.tgz` 并推送 GitHub；未改官方讨论帖；
- 未改宿主执行权限/守卫/审批；未改人格/记忆/模型调度等无关系统；
- `backups/`、`evidence/` 原始证据未改（仅新增 `evidence/build-baseline.mjs` 生成脚本）。
