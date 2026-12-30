# Codex Accounts Manager · Local Build

本机 VS Code 和 ChatGPT 桌面端始终分开保存登录和会话。VS Code 内的账号级环境隔离默认关闭。安装后请重载已有的本机窗口。

[English](README.en.md) · 简体中文

面向 VS Code 的多 Codex 账号管理扩展：导入或 OAuth 添加账号、查看配额、切换当前 `auth.json`，并提供本机用量、实验性无感切号和可选的本地集成。

> 这是本仓库的独立本地版本。本文说明的是 `0.1.22-l5` 本地稳定版。

### 账号级环境隔离与单条对话分享

在 Dashboard → 设置 → 账号切换中操作。也可在本机 VS Code 用户设置中调整 `codexAccounts.accountIsolationEnabled`。

- 默认关闭时，个人账号和从账号共用 `ide-home` 的会话、记忆和配置。开启后，个人账号仍共用该目录，每个从账号使用 `follower-homes` 下原有的独立目录。切号或修改设置后按提示重载所有使用 Codex 的本机窗口。隔离开关不合并、拆分或删除旧记录。
- 点击“分享单条对话”，或从命令面板运行“Codex Accounts: 分享单条对话到其他账号环境”。选择来源环境，搜索标题、项目路径或对话 ID，再勾选目标环境。按 Enter 或点右上角的 ✓，在弹窗中选择“保存分享”。设置页的分享按钮旁会显示结果。关闭隔离后也可从旧的独立环境分享。选择共用环境时，所有使用该环境的账号均可看到对话。
- 插件保留同一对话 ID，在启动、切换环境时以及运行期间每 15 秒检查一次变化。请一次只在一个环境续写，目标窗口已打开时可能需要重开对话或重载窗口。出现分歧时暂停同步，保留双方内容。重新选择该对话并取消勾选可停止后续同步。已经同步的内容会保留。
- 仅同步本机所选 VS Code 对话及其后续消息，不包括独立子任务、其他对话、账号凭据或桌面历史。需要支持 `node:sqlite` 的 VS Code。远程窗口、WSL 和云端记录不在范围内。

### 从端升级

如果主设备在「账号共享 → 续期同步」中显示「等待从端升级 · 自动恢复」，请在原从设备安装支持自动恢复的 `0.1.22-l5` 更新包并重载 VS Code 窗口。较早的同版本安装包只支持上报版本。双方联网后，主设备确认原配对和版本符合要求，就会自动恢复原账号的共享。主设备可随时点「取消自动恢复」。[查看自动恢复条件](docs/ACCOUNT_SHARING.md#升级后自动恢复)

在原 VS Code 用户配置中升级，完全退出桌面客户端并重载 VS Code。无需取消共享或重新配对。Manager 清理默认桌面目录内可确认的旧版从账号登录，并在 macOS 核对对应钥匙串项。旧进程写回同一文件时会重新检查。此功能不撤销 ChatGPT 独立登录、云端会话或已发放的访问令牌。

升级时只迁移创建者用户、账号和共享时间范围均匹配的旧 VS Code 会话，先备份到 Manager 私有目录的 `history-backups`。备份可能包含本机其他会话，请勿分享。无法确定归属的记录留在原处。占用中的会话等空闲后重载再试。缺少 Manager 登录时，仍然清理匹配的桌面登录。原配对有效、同步服务可达时可从原加密快照恢复。过期凭据需等待主设备续期。

### 从端用量监控

同一设备使用多个从账号时，Manager 按独立目录或共用环境的登录时间段识别每条 Token 记录所属的账号，跳过同步进来的历史片段。能确定归属的记录都计入该设备的累计用量，包括缺少配额周期信息的记录。切换后至重载前继续运行的旧任务可能归入新账号。每个主端只接收对应共享账号的用量统计。切换账号无需打开旧会话。直连默认每 10 分钟同步，缓存过期时后台补扫。中继仍按 5 分钟间隔扫描。主端可手动请求刷新。统计依赖本机可读的记录，官方剩余额度仍由原接口查询。

### 个人配置与历史迁移

从源码打包需要 Go。安装 VSIX 无需安装 Go。

在本机个人窗口打开命令面板，搜索 `Codex Accounts`。无需单独启动器。

- **关联个人 Skills 和全局 AGENTS.md** 在启动时自动执行，也可手动补齐。来源为用户主目录下的 `.codex/skills/*/SKILL.md` 所在目录和 `.codex/AGENTS.md`。跳过隐藏目录、链接来源和同名冲突。通过链接编辑会同时影响两端。开启账号级隔离后，从账号使用自己的目录。
- **迁移本机 VS Code 历史会话** 先预览。仅复制保留桌面记录。备份后移出会清理对应的本地历史、子任务、文件和侧栏索引。请先退出桌面端并暂停其他会话，再操作。最近 15 分钟有更新的会话暂留。冲突或数据库结构不兼容时停止。完成后重载插件窗口并重新打开桌面端。
- 仅处理本地 `state_5.sqlite` 中明确标记为 VS Code 的记录及其子任务。需要 VS Code 内置 Node 支持 `node:sqlite`。移出前的数据库快照和相关文件保存在 Manager 私有目录的 `history-backups` 下。备份可能含其他本机会话，请妥善保管。恢复前关闭两端、另存现状，再按原目录结构还原快照，避免混用旧 WAL 文件。
- Windows 原生 x64 直接使用包内程序。Skills 使用目录联接，指令文件优先使用符号链接，权限不足时回退到同卷硬链接。跨卷或编辑器替换文件导致冲突时保留现有文件并提示。该功能不覆盖 WSL、远程宿主、云端记录或同一系统用户主动读取其他目录。切换目录后需重载窗口。

在 Linux Remote-SSH 窗口中，首次使用时请在远端 Manager 手动选择从账号，再重载连接该主机的 VS Code 窗口。后续重连会恢复已选账号。

## 三分钟开始

1. 安装适用于当前平台的 `0.1.22-l5` 本地 VSIX。
2. 从命令面板运行 `Codex Accounts: Add Account via OAuth`，或 `Codex Accounts: Import Current auth.json`。
3. 运行 `Codex Accounts: Show Quota Summary`，在 Dashboard 中刷新配额、切换账号和管理备份。

本机切换账号时，Manager 更新对应插件目录的 `auth.json`。从账号需手动切换，不参与自动或无感切号。跨目录切换后请重载所有使用 Codex 的窗口。

## 功能与前置条件

下表只适用于本仓库打包的本地版本。

| 类别       | 功能                                                                                                           | 需要做什么                                                                                                                                                |
| ---------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 直接可用   | 多账号 OAuth/导入、配额卡片、单账号导入凭据复制、手动启动额度倒计时、隐藏账号到期自动查询、切换、详情、备份/恢复、状态栏、跨窗口同步 | 安装后导入账号即可使用；真实 Codex 账号可从卡片直接复制 Manager 可识别的导入 JSON；只要任一有效 5h/长期主额度窗口尚未启动，倒计时启动按钮就会显示。                 |
| 直接可用   | 本机 Codex token 用量、六类时间范围、Free/Plus/Pro 多选筛选                                                    | 读取已缓存的本机元数据；首次使用或需要最新值时点击“刷新用量”，不读取会话正文。                                                                            |
| 设置后启用 | 高级外观（Command Center）                                                                                     | 在 Dashboard 设置的“高级外观”中打开；开启后显示 Command Center 总览和增强视觉皮肤，关闭后恢复标准外观，账号数据与核心操作保持等价。                         |
| 设置后启用 | 自动启动额度倒计时、官方自动切号、低额度提醒、配额定时刷新、ChatGPT/Codex 桌面应用重启                    | 自动启动额度倒计时、提醒和定时刷新在 Dashboard 设置中显式打开；开启自动倒计时后会隐藏唤醒入口并暂停唤醒任务；官方自动切号和桌面应用重启策略保留为 VS Code 配置项。 |
| 设置后启用 | 唤醒界面：定时任务与单次发送                                                                                | 关闭自动启动额度倒计时后，可从 Dashboard 右上角时钟或账号卡片时钟配置定时任务，或在任务编辑器中单次发送；执行会消耗少量额度但不会切换当前 `auth.json`。 |
| 一次性安装 | 实验性无感切号与额度分档                                                                                       | Linux/macOS 运行安装命令、按提示 reload 一次、准备至少两个新鲜账号并在 Dashboard 配置账号池；分档调度默认关闭，仅可在 config 层开启。Windows 目前不支持。 |
| 可选包     | Sub2API Gateway                                                                                                | 单独安装 Gateway VSIX；它会把下游注册为已保存账号中的虚拟账号，配置、保存密钥和刷新动作都在账号卡片内。核心 Manager 没有该供应商的 SecretStorage 访问。   |

设置页的“HTTPS 代理”下拉框读取 `codexAccounts.proxyAddresses`。在 VS Code `settings.json` 中填入代理地址列表（每项填写 `HTTPS_PROXY=` 等号后面的值），再从 Dashboard 选择；例如：

```json
{
  "codexAccounts.proxyAddresses": [
    "",
    "http://proxy-a.example:8080",
    "https://proxy-b.example:8443"
  ],
  "codexAccounts.proxyAddress": ""
}
```

空字符串表示不覆盖当前进程或 `CODEX_HOME/.env` 的代理配置，适合跨设备同步设置；代理地址仅用于 Manager 的 HTTPS 请求。

## 无感切号（实验性）

它与常规“自动切号”分开：无感模式在同一个 Codex app-server 的安全边界上更新认证，成功后不需要 reload，现有 thread/history 保持可见。

1. 导入并刷新至少两个有权限使用的账号。
2. 运行 `Codex Accounts: Install Experimental Seamless Runtime`，然后 reload 一次。
3. 在账号卡片中加入无感池；按需使用隐藏、`A/B/C` 分组、健康状态、套餐和共享筛选整理可见范围。Dashboard 打开时，无感切号只从当前筛选结果中选择，分页和排序不影响候选；关闭 Dashboard 后恢复按无感池选择。
4. 在 Dashboard 打开“无感切号（实验性）”和“低额度切号”（按需）；分档调度默认关闭，设置页不提供入口，如需开启或调整分档粒度，仅在 config 层设置 `codexAccounts.seamlessSwitchQuotaBandsEnabled` 与 `codexAccounts.seamlessSwitchQuotaBandSize`。
5. “低额度切号”下选择“耗尽后切换”、`1%`、`3%`（默认）或 `5%`，再选择通用的“切换策略”；“等待时间”位于切换策略下方，用于配置额度分档和手动无感切号等待活动会话自然结束的时间。

关闭“低额度切号”后，低额度、结构化 `usageLimitExceeded`、明确的额度耗尽提示和耗尽批次都不会发起新的自动切换，分档切号保持独立。选择“耗尽后切换”时，同一档位会等待当前活跃会话全部实际因额度耗尽终止，最长 6 小时。对 `Selected model is at capacity. Please try a different model.`，runtime 会按会话独立随机等待 5–8 秒后自动发送 `Continue.`；无感切号会优先领取等待中的容量恢复。自动继续仍可能重复非幂等外部操作。完整规则见 [无感切号说明](docs/HOT_SWITCH.md)。

“本机 Codex 用量”合计本机 VS Code 共用环境和所有独立环境中的会话，包括已归档和停止配对后仍保留在本机的记录。切换账号、筛选账号或开关隔离均不改变统计范围。分享对话时只计原始用量，每次续聊的新增用量也只计一次。首次打开面板时会自动重算旧版本的单环境缓存。账号卡片和发给主端的用量仍按账号计算。

本机用量面板最多显示 8 行：`24h` 使用 8 个 3 小时桶，`3d` 将 4 个 3 小时桶合并为 1 个半天桶并显示 6 行，`7d`、`14d`、`7w`、`7m` 分别显示 7 个日/合并日/周/自然月桶。设置中的“启用的用量范围”支持多选；全部取消时自动回到 `24h`。范围切换只在缓存中投影，不会重复扫描会话。

## 可选本地集成

- **内置 Mailbox**：随 Manager VSIX 提供，Dashboard 设置中的“邮箱管理”总开关默认关闭；开启后同时显示邮箱管理和注册助手入口，并启用邮箱查询、注册辅助与后台续期。关闭只停用功能，不删除邮箱凭据、邮件记录或配置。
- [独立 Sub2API Gateway](docs/integrations/sub2api-gateway.md)：Gateway VSIX 与核心 Manager 可独立安装/停用；Gateway 默认隐藏已保存账号中的“手动 / Gateway”虚拟账号卡片，开启后可在卡片内显示 tracker 用量/估算价格和配置动作，但不伪造 OAuth 账号或进入任何自动账号池。
- [Manager Gateway](integrations/manager-gateway/README.md)：独立 task/session companion，承载浏览器入口、并行 Codex exec 和额度批次恢复；Workbench 数据由独立数据服务负责；需要 Manager extension 在线。
- [Manager 账号共享与好友端配置](docs/ACCOUNT_SHARING.md)：基于 Manager 用户 ID、好友接受、加密 Relay、租约期限和自动归还的跨网络共享；包含 Windows、macOS 和 Ubuntu 的配置、首次注册令牌和故障排查流程。

## 安装与更新

### 使用本地版本

Linux 主机使用带架构后缀的 VSIX，例如 `codex-account-manager-0.1.22-l5-linux-x64.vsix`。新版激活后会安装或升级当前用户的后台服务。使用 Remote-SSH 时，在运行 Codex 和保存账号的远端安装。具体见 [后台服务](docs/MANAGER_DAEMON.md#随-linux-manager-安装)。

从本仓库获得 `codex-account-manager-<version>.vsix`（本地稳定版使用 `0.1.22-l5`），然后在目标 VS Code 窗口执行 **Extensions: Install from VSIX…**，或运行：

```bash
code --install-extension codex-account-manager-<version>.vsix --force
```

本地能力随这份 VSIX 一起提供；扩展 ID 是 `wintermelon.codex-account-manager`，与其他同名扩展独立安装。如果安装了其他来源的版本，重新安装本地构建即可恢复本项目版本。

### 从源码构建

```bash
git clone https://github.com/wintermelon008/codex-accounts-manager-local-usage.git
cd codex-accounts-manager-local-usage
npm ci
npm run package
```

`npm run package` 会执行可移植性审计、编译并生成 `.vsix`。详细文档会一并打进该 VSIX，安装后 README 中的相对链接仍可用。

可选组件需要单独构建：

```bash
npm --prefix integrations/feishu-assistant run package
npm --prefix integrations/sub2api-gateway run package
npm --prefix integrations/manager-gateway run package
```

Mailbox 已随核心 Manager VSIX 构建；其他可选包仍需分别进入 `integrations/feishu-assistant`、`integrations/sub2api-gateway` 或 `integrations/manager-gateway` 按各自 README 构建和配置。它们不会自动复制旧服务、凭据、账号或设备路径。

## 文档索引

- [账号可用性与续期状态机、界面映射](docs/account-state-machine.md)
- [无感切号、额度分档与阈值](docs/HOT_SWITCH.md)
- [独立 Sub2API Gateway 与迁移](docs/integrations/sub2api-gateway.md)
- [核心与可选组件的独立交付、停用和迁移](docs/integrations/README.md)
- [Vserver 会话中心基础结构](docs/SESSION_HUB.md)
- [核心本地文本导入收件箱](docs/LOCAL_IMPORT_INBOX.md)
- [运行时 private 状态目录与迁移](docs/PRIVATE_STATE.md)
- [变更日志](docs/CHANGELOG.md)

常用命令：`Add Account via OAuth`、`Import Current auth.json`、`Show Quota Summary`、`Refresh All Quotas`、`Install/Remove Experimental Seamless Runtime`。其余操作可从 Dashboard 或命令面板进入。

## 反馈与许可

- 本项目：<https://github.com/wintermelon008/codex-accounts-manager-local-usage>
- 许可证：[MIT](LICENSE)
