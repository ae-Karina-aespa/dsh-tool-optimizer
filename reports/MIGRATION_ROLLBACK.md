# MIGRATION_ROLLBACK — 配置迁移、回滚与保护

## 配置迁移

正式 profile（`C:\Users\Lenovo\.dsh\profiles\desktop`）**本次未修改**。在用户确认后，按以下表迁移 `cordis.patch.yml` 中 `id: tool-optimizer` 的配置：

| 配置项 | 旧值（evidence/original-profile-cordis.patch.yml） | 建议新值 |
|---|---|---|
| `allowTools` | `["web_fetch","web_search","ops_bash"]` | `["web_fetch","web_search","pwsh","grep","glob"]` |
| `batchAllowedTools` | 含 `ops_bash/ops_glob/ops_grep/ops_inspect_local_file/ops_status/...` | `["glob","grep","read","job_list","job_output","list_agents","web_fetch","web_search"]` |
| `batchRetryTools` | 未显式配置/旧默认 | 同上真实只读工具集合（**不含 `pwsh`**） |
| `skipTools` | 原默认 | 原默认 + `send_message`（bundle 默认已含） |
| `toolRegistryVerify` | 无 | `true`（默认开） |
| `allowUnverifiedTools` | 无 | `false`（默认关；仅显式 opt-in 自定义未审计工具） |

注意事项：

1. **不要**把 `ops_bash` 自动替换为 `pwsh` 后同时保留旧名；迁移是显式配置变更，旧名应删除。插件只诊断 `configuredMissingInHost`，不会自动映射。
2. `pwsh` 只在压缩白名单中默认开放；**批处理/重试仍不爱默认开放**，若要批处理 `pwsh` 需同时显式加入 `batchAllowedTools` 并单独决定 `batchRetryTools`。
3. `search_context`、`read`、`apply_patch`、`compress`、`send_message` 默认保护；确需开启需显式配置并观察。
4. 隔离验证 profile 位于 `validation/isolated-profile/`（依赖为只读 junction，只有 `dsh-tool-optimizer` 是新源码副本）；正式 profile 未被脚本写入。
5. 配置变更后需用户**完全退出并重启 DSH**；本会话未重启 live GUI，不宣称已完成真实重启验证。

## 回滚

- 原始 0.5.1 备份：`backups/dsh-tool-optimizer-0.5.1-original/`（文件级）与 `backups/stage-00-audit-baseline/`；哈希见 `backups/0.5.1-original.sha256.json`。
- 回滚代码：
  - 将 `source/` 恢复为 `backups/dsh-tool-optimizer-0.5.1-original/`（或重新解包 `source/dsh-tool-optimizer-0.5.1.tgz`）；
  - 删除新增文件（`lib/tool-adapter.js`、`lib/tool-policies.js`、`lib/host-tool-baseline.js`、`lib/transforms/{pwsh,grep-output,glob-output}.js`、`test/v8.test.mjs`）并恢复修改文件；重新以原版 90 项测试校验。
- 回滚隔离 profile：删除 `validation/isolated-profile` 即可，正式 profile 未被改。
- 宿主侧：插件从未修改执行权限、注册（除自身既有 batch_tools/optimizer_expand 外）或审批配置，无需宿主回滚。
- 若仅回滚配置：把 `allowTools/batchAllowedTools/batchRetryTools/skipTools` 恢复为旧名单即可回到 0.5.1 的 0 覆盖状态；插件仍可加载但因旧名不匹配产生诊断，不会崩溃。
- 数据/统计：新 stats 为 v4；旧版读取 v4 时未知字段被忽略（旧代码 freshStats 只保留 v1–v3 判定，需同时回滚代码才能完整读取新 stats；0.6.0 代码可读取 v1–v4）。回滚后若需避免混淆，可保留 `stats.json` 作为历史元数据或备份后重建。
