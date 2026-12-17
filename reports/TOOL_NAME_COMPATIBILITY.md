# TOOL_NAME_COMPATIBILITY — 名称兼容性、错配事实与迁移策略

## 1. 现场错配事实（来自用户给定基线与证据）

基线（来自 `HANDOFF.md` 第 2 节，用户给定，不重算、不改写）：

- Hook 调用 1,837；进入 `seen` 0；实际优化 0；节省字节 0 B；估算节省 Token 0；回读 0；`batch_tools` 调用 0；`skippedNotAllowed` 1,111；`skippedTool` 726。
- 工具调用分布：`pwsh` 818、`read` 487、`apply_patch` 151、`grep` 140、`compress` 80、`send_message` 42、`glob` 18、`ops_bash` 4。
- `pwsh` 是主要 Shell；`ops_bash` 在当前宿主返回 `unknown tool`；没有结果进入压缩器，零收益不能归因于压缩算法、质量门禁或 `batch_tools` 准入。

原 desktop profile 的 `tool-optimizer` 配置（`evidence/original-profile-cordis.patch.yml:77-93`；本次未修改正式 profile）：

- `allowTools: ["web_fetch", "web_search", "ops_bash"]`
- `batchAllowedTools: ["ops_bash", "ops_glob", "ops_grep", "ops_inspect_local_file", "ops_status", "job_list", "job_output", "list_agents", "web_fetch", "web_search"]`

对照快照（`HOST_TOOL_REGISTRY.md`）：

- 只有 `web_fetch`、`web_search`、`job_list`、`job_output`、`list_agents` 真实存在；
- `ops_bash`、`ops_glob`、`ops_grep`、`ops_inspect_local_file`、`ops_status`、`list_dir` **不存在**于当前快照；
- 真实主力 `pwsh`、`grep`、`glob` 没有被旧配置正确纳入。

## 2. 新旧名称对照（诊断信息，不是自动映射）

| 旧配置名 | 当前快照 | 处理策略 |
|---|---|---|
| `ops_bash` | 不存在；当前真实 Shell 为 `pwsh` | **不自动映射**；诊断提示 `LEGACY_TOOL_NAME_HINTS.ops_bash`，需显式改为 `pwsh` 并走白名单/验证 |
| `ops_grep` | 不存在；当前为 `grep` | 不自动映射；诊断提示 |
| `ops_glob` | 不存在；当前为 `glob` | 不自动映射；诊断提示 |
| `ops_inspect_local_file` | 不存在；无已验证对等工具 | 不映射 |
| `ops_status` | 不存在；无已验证对等工具 | 不映射 |
| `list_dir` | 不存在；可考虑 `glob` 但非一一对应 | 不映射（仅 portable fallback 历史名） |
| `pwsh` | 存在，已审计哈希 | 真实名；0.6.0 默认加入压缩 allowTools，**不加入批处理/重试默认** |
| `grep` | 存在，已审计哈希 | 真实名；默认加入压缩 allowTools；在默认批处理/重试白名单中 |
| `glob` | 存在，已审计哈希 | 真实名；默认加入压缩 allowTools；在默认批处理/重试白名单中 |
| `read` | 存在 | 默认 `skipTools` 保护；批处理默认允许但重试需独立 `batchRetryTools` |
| `apply_patch` / `compress` / `send_message` | 存在 | 默认保护；`send_message` 额外加入 `skipTools` |
| `search_context` | 存在 | 默认不进入 `allowTools`（显式 opt-in 才可评估）；不自动压缩 |

## 3. 为什么不做自动别名映射

- 同名/近似名不代表相同输出结构或副作用；`ops_bash → pwsh` 的映射必须经过显式配置，否则会绕过旧的 skip/sensitive/override 顺序。
- `source/lib/policy.js:isToolAllowed` 顺序保持：`skipTools` → `sensitiveTools` → `toolOverrides.enabled=false` → `enabled=true` → `allowAllTools` → `allowTools`。
- 0.6.0 适配层只读识别和诊断，不调用、不注册、不改执行权限；`ops_*` 只是诊断提示，不参与任何准入判定。
- 测试覆盖：`source/test/v8.test.mjs`（旧名不被映射、不能绕过允许/跳过规则，`isToolAllowed('pwsh', {allowTools:['ops_bash']}) === false`）。

## 4. 0.6.0 默认策略决策

| 配置 | 默认值 | 说明 |
|---|---|---|
| `allowTools` | `["web_fetch","web_search","pwsh","grep","glob"]` | 真实注册名；允许候选仍走路由/质量/收益/预算门 |
| `skipTools` | `["read","write","edit","apply_patch","read_image","compress","batch_tools","send_message"]` | 默认硬保护 |
| `batchAllowedTools` | `["glob","grep","read","job_list","job_output","list_agents","web_fetch","web_search"]` | 不含 `pwsh`，也不含旧 `ops_*`；独立于压缩白名单 |
| `batchRetryTools` | 同默认只读工具集合（不含 `pwsh`） | 重试资格独立；扩展 `batchAllowedTools` 不自动授予重试 |
| `search_context` | 不在默认 `allowTools` | 显式 opt-in 后再观察评估，不默认压缩 |
| `toolRegistryVerify` | `true` | 运行时验证；无 `getAll()` 时降级 `registry_unavailable` |
| `allowUnverifiedTools` | `false` | 仅显式开启时允许已注册但未审计的 `unknown_host_tool`；不豁免 schema 变化/缺失 |

## 5. 配置迁移说明（正式 profile 未自动修改）

建议在用户确认后，把正式 profile 的 `tool-optimizer` 段从旧名单迁移为：

```yaml
allowTools: ["web_fetch", "web_search", "pwsh", "grep", "glob"]
batchAllowedTools: ["glob", "grep", "read", "job_list", "job_output", "list_agents", "web_fetch", "web_search"]
batchRetryTools: ["glob", "grep", "read", "job_list", "job_output", "list_agents", "web_fetch", "web_search"]
```

说明：

- 若希望把 `pwsh` 放进批处理，需另行显式加入 `batchAllowedTools`，并单独决定是否加入 `batchRetryTools`；默认不开放 Shell 批处理/重试。
- `search_context`、`read`、`apply_patch`、`compress`、`send_message` 保持默认保护；确需开启时显式配置并观察。
- 旧 `ops_*` 名称应删除或保留为诊断（会被 `configuredMissingInHost` 报告；不会自动迁移）。
