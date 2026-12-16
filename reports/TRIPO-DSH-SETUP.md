# DSH 接入 Tripo — 安装记录

日期：2026-12-16

## 结论

已把 Tripo 官方 DSH 插件 `@vastai/tripo-dsh@0.2.3` 接入 desktop profile，并装好 `tripo-cli@0.11.6`。
模拟加载校验 11/11 通过。**还差一步：你的 Tripo 账号登录**（需浏览器授权，无法代做）。

## 装了什么

| 项目 | 内容 |
|---|---|
| 插件 | `@vastai/tripo-dsh` 0.2.3（官方，MIT，VAST 发布） |
| 插件目录 | `C:\Users\Lenovo\.dsh\profiles\desktop\node_modules\@vastai\tripo-dsh\` |
| 内嵌依赖 | `@deepseek-ai/schemastery` 3.19.0（嵌套，避免与 profile 顶层 3.20.0 冲突） |
| tarball | `C:\Users\Lenovo\.dsh\profiles\desktop\local-tarballs\vastai-tripo-dsh-0.2.3.tgz` |
| CLI | `tripo-cli` 0.11.6，装在 `C:\Users\Lenovo\AppData\Roaming\npm`（系统 PATH 可达，PowerShell `tripo --version` = 0.11.6） |
| 兼容校验 | 插件 `engines.dsh: >=0.2.2-rc.5 <0.4.0`，本机 DSH `0.3.0-rc.2` ✓ |
| 注册 | `package.json` dependencies + `dsh.profile.bundles` 已加入 `@vastai/tripo-dsh`（bundle 共 23 个） |

插件自带 patch 层会插入两行：`tripo-3d`（工具 + 两个技能 `tripo-3d` / `tripo-game-asset`）和 `preset-tripo-3d-creator`（创作预设）。无需手改 profile 的 `cordis.patch.yml`。

## 备份

`F:\deepseek\backup\dsh-tripo-install-20261216-2342\`
含安装前的 `desktop-package.json` 和 `desktop-cordis.patch.yml`。

## 你还需要做的

### 1. 登录 Tripo 账号（二选一，取决于你的账号在哪个站）

在 PowerShell 或终端运行：

```powershell
# 中国大陆站（developers.tripo3d.com，手机号 + 支付宝）
tripo login --region cn

# 国际站（developers.tripo3d.ai，邮箱 + Stripe）
tripo login --region ov
```

浏览器会打开授权页，按提示确认设备验证码即可，key 自动写入 CLI。
已有 API key 的话可直接：`tripo login --key tsk_xxxx`（区域自动识别）。

登录后验证：

```powershell
tripo doctor        # 检查环境、认证、API 连通、余额
tripo --version     # 应为 0.11.6
```

### 2. 完全退出并重启 DeepSeek Harness

当前运行的进程还加载着旧配置。重启后：

- 插件列表里出现 **Tripo 3D 模型生成**（`tripo-3d`）。
- 输入框 `/` 调出技能列表能看到 `tripo-3d` 和 `tripo-game-asset`。
- 创作预设 **Tripo 3D Creator** 可用。

### 3. 端到端验证（会花真实积分）

先做只读的：`tripo doctor`、`tripo` 余额检查。
确认无误后再让 agent 生成一个小模型，例如"生成一个低多边形宝箱 3D 模型并导出 FBX"。
流程应为：doctor → 需要时设备登录 → 出预估让你确认 → `tripo make` → `preview.png` + GLB。

## 验证脚本

`F:\deepseek\token-audit\verify-tripo-install.mjs`（只读，11 项检查全通过）
运行：`node F:/deepseek/token-audit/verify-tripo-install.mjs`

## 计费提示

- Tripo 按积分计费，P2 约 100–130 积分/次（视贴图档位）。
- 插件的 `tripo_submit` 会弹原生确认卡，未确认不会提交；`tripo_estimate` 只读不花钱。
- 两个区域账号、积分不互通，登录区域要和账号一致。

## 参考

- 插件源码：https://github.com/Tripo-Developer/Tripo3D-Plugin-dsh
- 安装要求见其 README「Install and verify」；版本 0.2.3 要求 DSH `>=0.2.2-rc.5 <0.4.0`。
