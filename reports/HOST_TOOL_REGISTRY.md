# HOST_TOOL_REGISTRY — 宿主工具注册表快照与校验基线

## 观测事实

| 项目 | 值 |
|---|---|
| 观测时间 | `2026-12-17T20:14:29.120Z`（Asia/Shanghai `2026-12-18 04:14:29`） |
| 观测方式 | `cordis_inspect`，`platform=host`、`provider=Tool`、`method=listTools` |
| 原始证据 | `evidence/host-tool-list.raw.json`（80 KB） |
| 汇总证据 | `evidence/host-tool-summary.json`、`evidence/host-tool-names.txt` |
| 注册工具总数 | **58**（该时刻快照，包含已加载插件工具 `batch_tools`、`optimizer_expand`；不是永久固定列表） |
| 宿主版本（上下文记录） | DSH `0.3.0-rc.4`；本快照未独立解析 `package.json` version，属上下文记录，标为“未独立复核” |
| 静态基线文件 | `source/lib/host-tool-baseline.js`（由 `evidence/build-baseline.mjs` 生成，58 个 name→SHA-256） |

## 快照内全部工具名（58）

`modlens_read_image, create_skill, tripo_connection, remotion_health, remotion_project, remotion_render, load_workspace_dependencies, batch_tools, optimizer_expand, list_mcp_resources, list_mcp_resource_templates, read_mcp_resource, tripo_estimate, tripo_submit, tripo_batch_estimate, tripo_batch_submit, tripo_task, tripo_batch, compress, decompress, search_context, acp_status, acp_cache, acp_read_original_image, job_output, job_list, job_kill, plugin_manager, skill, cordis_inspect, present, pwsh, glob, grep, read, write, edit, apply_patch, ask_user_question, read_image, get_goal, create_goal, update_goal, todo_write, workflow, list_agents, wait_agent, send_message, list_subagent_models, subagent, subagent_fork, schedule_create, schedule_list, schedule_view, schedule_edit, web_search, web_fetch, cua_run_code`

## 用户点名 11 个工具的注册状态

| 工具 | 当前快照 | 证据文件 | 说明 |
|---|---|---|---|
| `pwsh` | 存在 | `evidence/tools/pwsh.json` | 实际主要 Shell；parameters 含 `description`、`command`、`timeoutMs`、`workdir`、`run_in_background`、`sandbox_permissions`、`justification` 等 |
| `grep` | 存在 | `evidence/tools/grep.json` | ripgrep 内容搜索；`pattern` 必填，另有 `path`、`include` |
| `glob` | 存在 | `evidence/tools/glob.json` | 文件路径搜索（非目录）；`pattern` 必填，另有 `path` |
| `read` | 存在 | `evidence/tools/read.json` | 行号文本读取；0.5.1 默认在 `skipTools` |
| `apply_patch` | 存在 | `evidence/tools/apply_patch.json` | 文件修改；默认保护 |
| `compress` | 存在 | `evidence/tools/compress.json` | 上下文摘要工具；默认保护 |
| `search_context` | 存在 | `evidence/tools/search_context.json` | 压缩块摘要检索；`query` 必填、`limit` 可选；默认不进入 allowTools，显式 opt-in 才可评估 |
| `send_message` | 存在 | `evidence/tools/send_message.json` | 发送消息；默认加入 `skipTools` 保护 |
| `ops_bash` | **不存在** | `evidence/tools/ops_bash.json` | 占位 `{name, presentInThisSnapshot:false}`，不是工具 schema；旧名 |
| `ops_grep` | **不存在** | `evidence/tools/ops_grep.json` | 同上 |
| `ops_glob` | **不存在** | `evidence/tools/ops_glob.json` | 同上 |

## 校验规则（0.6.0 实现）

1. **运行时来源优先**：`source/lib/tool-adapter.js` 调用 `ctx.tools.getAll()` 读取当前根注册表（宿主源码：`evidence/host-source/dsh-tools/src/registry.ts` `getAll()` 接口；`index.ts:387-389` 实现）。
2. **规范化 schema 哈希**：对 `definition.parameters` 做递归键排序后 `JSON.stringify` 再 SHA-256；与 `HOST_TOOL_BASELINE[name]` 完全相等才为 `verified`。描述文本不参与哈希，参数 schema 变化会产生 `schema_changed`。
3. **状态分类**：`verified` / `schema_changed` / `missing_in_host` / `unknown_host_tool` / `registry_unavailable`。
4. **保守失效**：`unknown_host_tool` 默认跳过（`skippedUnverifiedTool`），`schema_changed` 跳过（`skippedSchemaChanged`），配置名称在宿主不存在跳过（`skippedUnregisteredTool`）；仅在显式 `allowUnverifiedTools: true` 时允许 `unknown_host_tool` 进入后续策略，仍不豁免 skip/sensitive/白名单。
5. **静态快照不是权限表**：`host-tool-baseline.js` 只用于校验，不授权；工具执行权限仍由宿主审批与守卫负责，插件不改宿主权限。
6. **兼容降级**：宿主若没有 `ctx.tools.getAll()` 或调用抛错，adapter 记为 `registry_unavailable` 并给出错误文本；此时不增加额外验证门（沿用原 allowlist 行为），报告明确标记未验证。

## 未验证 / 局限

- 58 个工具的完整 `output` schema、presentation、内部行为未逐一审计；只采集了 `listTools` 暴露的 name/description/parameters。
- 快照是某一时刻运行中插件的状态；插件增删、profile 改写会改变注册表，因此运行时不把 58 硬编码为权限或永久列表，只用于哈希验证，并监听 `tools/change` 刷新。
- 宿主版本号未在本次交接中独立读取，仅沿用前段记录。
