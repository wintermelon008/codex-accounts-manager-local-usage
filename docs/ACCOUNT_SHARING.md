# Manager 账号共享

## 好友设备直连

直连功能内置在 Manager 扩展中。每对好友交换凭据、用量和确认状态，账号由原主设备续期。A 和 B 配对一次就可以互相共享。A 给 B、C 共享时只监听一个端口。B 和 C 单独配对后，即使 A 离线也能继续同步。

1. 在参与共享的设备上安装带直连功能的 Manager VSIX。使用 Remote-SSH 时，扩展装在实际存放账号和运行 Manager 的扩展宿主。
2. 两台设备通过 Tailscale 或同一局域网连通。发起方点「账号共享 → 复制直连邀请」，Manager 使用已配置的地址或自动检测到的 Tailscale 地址，并将完整邀请复制到剪贴板。需要手填时，在同页的「本机监听设置」中输入对方可达的本机地址。默认端口为 `43121`，可在地址中更改。通过 Tailnet 连接时，好友设备需要能访问这个 TCP 端口。
3. 接收方点「粘贴并发送」。也可以在「好友邀请」框粘贴从消息里收到的 `manager-peer:` 邀请，再点「发送请求」。发起方在同页的「待处理请求」里接受，随后双方都可以在账号卡片里选择该好友共享。邀请只可使用一次，30 分钟后过期。

每对好友只需要一端监听，另一端向它发起连接。已配对设备更换监听地址后，可以把新的邀请发给对方更新地址。若同一设备开了多个 VS Code 窗口，请在运行直连的 Manager 窗口操作。

### 设备的备用地址

由发起连接的设备维护备用通道。SSH 可以用已有的对端 alias 转发到对端 Manager 正在监听的地址。以下命令在发起连接、运行 Manager 的设备上执行，`Vserver` 是该设备已有的 SSH alias。

```bash
ssh -NT -o BatchMode=yes -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -L 127.0.0.1:43122:100.114.125.9:43121 Vserver
```

在同一设备的 VS Code 设置中，将邀请里的主地址映射到本机备用地址。

```json
{
  "codexAccounts.sharingPeerBackupAddresses": {
    "http://100.114.125.9:43121": "http://127.0.0.1:43122"
  }
}
```

使用 Remote-SSH 时，在运行 Manager 的远端设置里填写该项。Manager 在主地址超时或断开后才尝试备用地址。一次成功切换后，后续请求先用备用，约 30 秒后重新试主地址。同一对设备的配对、凭据、借出和用量同步都用这个映射。SSH 连接与转发的生命周期由设备自己管理。

直连主地址和备用地址都绕过 Manager 的 API 代理，设备间的访问使用各自的网络路由或 SSH 转发。

### 把已有续期关系迁到直连

双方更新并打开 Manager 后，在任一端的「账号共享」点「一键迁移旧 Relay」。Manager 用旧 Relay 交换已互信好友的直连地址，自动建立连接，并在当前续期版本得到确认后迁移。原来的共享 ID、设备公钥、同步 ID 和版本继续使用。任一可达的主地址或设备备用地址都可以完成连接。

要单独迁移一条关系，也可以手动配对后在主设备的续期记录上点「迁到直连」。旧限时借出在原路径完成归还后，可以通过直连重新借出。待双方的旧关系都处理完，再清空各自的 `codexAccounts.sharingRelayUrl`。

## 旧 Relay 共享

使用旧版客户端或已有借出租约时，仍可通过原有 Relay 通信。同组设备使用同一个 Relay URL。

### 在一台设备上运行 Relay

独立的 `manager-sharing-relay` 运行在任一成员设备上，提供配对、续期快照、限时借出和用量同步。每个账号仍由持有 refresh token 的主设备续期。托管设备离线时，组内暂停同步，各设备可以继续用已收到且未过期的凭据。

使用 Node.js 22.5+，在托管设备的私有环境中设置 `MANAGER_GATEWAY_SHARING_BOOTSTRAP_TOKEN`。在 Linux 或 macOS 上通过 Tailscale 提供访问，可从仓库根目录启动。

```bash
MANAGER_GATEWAY_HOST="$(tailscale ip -4)" npm --prefix integrations/manager-gateway run start:sharing
```

从打包产物运行时，在同样的环境中执行以下命令。

```bash
MANAGER_GATEWAY_HOST="$(tailscale ip -4)" \
  npm exec --yes --package=./codex-accounts-manager-gateway-0.1.0.tgz -- manager-sharing-relay
```

默认监听 `127.0.0.1:43120`，状态保存在 `~/.local/state/codex-accounts-manager/sharing-relay`。可用 `MANAGER_GATEWAY_PORT` 和 `MANAGER_GATEWAY_SHARING_STATE_DIR` 覆盖。通过 Tailnet ACL 将共享端口开放给组内设备。已在运行完整 Gateway 的设备也可使用其 `/v1/sharing/*` 路由。

在各设备的 VS Code 用户设置里填入同一个地址。

```json
{
  "codexAccounts.sharingRelayUrl": "http://<relay-tailscale-host>:43120"
}
```

Windows 和 macOS 的 Manager 会先尝试直连 Relay，再尝试 Manager 配置的代理和 VS Code 的系统代理路径。成功后沿用该路径，连接失败时为读取请求切换路径。注册、共享和确认等写入会使用已验证的路径，断线后由原有共享流程处理结果。

如果 Relay 只允许从本机网络或 Tailnet 访问，可以把主机名或 IP 加入 VS Code 的 `http.noProxy`，或扩展宿主的 `NO_PROXY`/`no_proxy`，让 Manager 始终直连。

首次注册时，扩展宿主需要设置：

```dotenv
CODEX_ACCOUNTS_SHARING_RELAY_BOOTSTRAP_TOKEN=<private-enrollment-token>
```

注册成功后，Manager 会把本机独立的身份、密钥、mailbox token 和好友/租约状态保存到扩展宿主的私有 `sharing-local-state-v1.json`。如果从旧版 VS Code 全局存储迁移设备身份，Manager 会生成新的共享 ID，需要重新配对。

Docker 必须为每个 Manager 实例使用独立且持久的扩展状态卷。不要把两个设备的 VS Code 扩展状态目录挂载到同一个卷；复制整个卷会复制共享身份，从而使两个设备显示相同 ID。

### 迁移已有 Relay

1. 暂停整组对旧入口的请求，等在途写入结束。复制旧 Relay 的 `sharing-relay-v1.json` 到新服务的 `MANAGER_GATEWAY_SHARING_STATE_DIR`，再启动新服务。该文件包含设备注册、好友、租约、凭据版本和待处理的用量消息。新服务的注册令牌可以重新设定，只供新的设备注册使用。
2. 各设备直接在 VS Code 用户设置中改 `codexAccounts.sharingRelayUrl`，然后在 Manager 中立即同步。这个路径会沿用已有设备令牌。共享弹窗的地址设置会清除令牌并走重新注册。若启用了指向旧主机的 SSH fallback，切换前先停用该 fallback。
3. 用新地址继续处理更新和归还。每组只由一份 Relay 状态接收写入。

## 好友端配置（Windows / macOS / Ubuntu）

好友端安装核心 Manager VSIX 即可使用共享协议。有多个好友时，各自连接托管设备上的同一入口。

### 1. 先让好友设备能访问 Relay

当前这套部署的 Relay 通过 Tailscale 提供，示例地址为：

```text
http://100.114.125.9:43120
```

实际配置应使用 Relay 所在设备当前的 Tailscale IP、MagicDNS 名称或管理员提供的 HTTPS 域名。Tailscale IP 可能变化，不要把历史 IP 当作永久配置。

好友设备都必须满足以下条件：

1. 加入 owner 的 Tailnet，或通过 Tailscale 的设备共享功能获得对 Relay 主机的访问权限；只注册一个完全独立、没有访问 owner Tailnet 的 Tailscale 账号是不够的。
2. Tailnet ACL 允许好友设备访问 Relay 主机的 TCP `43120` 端口。
3. 在 Manager 所在的实际扩展宿主中确认 Relay 健康检查成功。

Ubuntu 示例：

```bash
# 按 Tailscale 官方方式安装后执行登录；安装过程通常需要本机管理员权限
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
tailscale ping vserver
curl --max-time 5 http://100.114.125.9:43120/healthz
```

Windows 安装 Tailscale 官方客户端并使用 owner 的邀请/设备共享完成登录，然后在 PowerShell 中测试：

```powershell
tailscale ping vserver
curl.exe --max-time 5 http://100.114.125.9:43120/healthz
```

成功时健康检查应返回 HTTP 200。若好友不能加入 owner 的 Tailnet，应改为给 Relay 配置公开 HTTPS 域名和反向代理；不要把未经 HTTPS/认证保护的 Gateway 端口直接暴露到公网。

macOS 安装 Tailscale 客户端并登录后，可以在终端运行 `curl --max-time 5 https://<Relay 域名>/healthz`。如果 Relay 配置了 URL 前缀，在前缀后加上 `/healthz`。

### 2. 安装最新核心 Manager

Windows 和 macOS 可以安装同一份通用 VSIX。以下命令用 `0.1.22` 文件名举例，安装时使用你下载的版本：

```text
codex-account-manager-0.1.22.vsix
```

macOS 和 Ubuntu：

```bash
code --install-extension ./codex-account-manager-0.1.22.vsix --force
```

Windows PowerShell：

```powershell
code --install-extension .\codex-account-manager-0.1.22.vsix --force
```

也可以在 VS Code 中执行 **Extensions: Install from VSIX…**。安装后必须 reload；如果使用 Remote-SSH，VSIX 必须安装在真正运行 Manager、Codex `auth.json` 和扩展状态的远端扩展宿主，而不是只安装在本地窗口。

不要用 Marketplace 上游版本替代本地 VSIX，也不要把 owner 的整个 VS Code 用户目录或 Manager 扩展状态目录复制给好友。

### 3. 配置 Relay URL 和首次注册令牌

在好友端 VS Code `settings.json` 中配置与 owner 完全相同的 Relay URL：

```json
{
  "codexAccounts.sharingRelayUrl": "http://100.114.125.9:43120"
}
```

首次注册需要临时提供 Relay bootstrap token。令牌不要写入 `settings.json`、VSIX、仓库或共享账号凭据中；它只用于首次向 Relay 注册该设备的公钥身份。

macOS、Ubuntu 和 Remote-SSH 可以使用 Manager 私有目录下的环境文件：

```bash
mkdir -p /absolute/path/to/manager/private
chmod 700 /absolute/path/to/manager/private
cat > /absolute/path/to/manager/private/manager-control.env <<'EOF'
CODEX_ACCOUNTS_SHARING_RELAY_BOOTSTRAP_TOKEN=<owner-提供的首次注册令牌>
# Relay 只允许直连时填写
NO_PROXY=100.114.125.9,localhost,127.0.0.1
EOF
chmod 600 /absolute/path/to/manager/private/manager-control.env
```

Windows 可以在启动 VS Code 前用 PowerShell 临时注入：

```powershell
$env:CODEX_ACCOUNTS_SHARING_RELAY_BOOTSTRAP_TOKEN = "<owner-提供的首次注册令牌>"
$env:NO_PROXY = "100.114.125.9,localhost,127.0.0.1"
code
```

也可以把变量配置为好友本人 Windows 用户的环境变量，然后完全退出并重新启动 VS Code。已经打开的 VS Code 窗口不会自动获得后来新增的环境变量。`NO_PROXY` 仅在 Relay 必须直连时需要设置。

首次注册成功后，Manager 会在好友自己的扩展状态目录保存独立的共享 ID、密钥和 Relay mailbox token。此后不需要持续保留 bootstrap token，但不要删除或复制 `sharing-local-state-v1.json`；重新生成 ID 或丢失该文件会导致好友关系需要重新建立。

### 4. 建立好友关系并完成第一次共享

1. 好友 reload 后打开 **账号共享**，复制好友设备自己的共享 ID。
2. owner 在共享弹窗中搜索并添加该 ID。
3. 好友在自己的 Manager 中接受好友请求。
4. owner 给好友添加备注，例如 `Alice-Ubuntu` 或 `Alice-Windows`，然后先共享一个测试账号，期限选 `10 分钟`。
5. 接收端 Manager 在线时会自动解密并导入已保存账号池，不需要二次确认。
6. 归还时翻转借入账号卡片，在左下角点击归还；借端会等待 owner 写回最新凭据并自动确认，确认后自动移除本地账号。

### 主设备续期同步

在共享弹窗中选择 **主设备续期同步**。主设备保留账号可见、可用和无感池状态，不会因发起同步而切出账号；主设备仍是唯一持有并使用 refresh token 的设备。从设备可以继续使用收到的 access/id token，但不保存 refresh token，也不会自行续期。

Relay 为每个同步关系保留一个端到端加密的最新凭据快照和单调版本号。从设备按 10 秒轮询接收新版本并确认；断线期间主设备会保留待发送更新，恢复连接后发送最新快照。重复确认和旧版本会被忽略，不会为每轮轮询创建新 transfer。同一主设备可以为同一个账号建立多个独立同步关系，每个关系对应一个从设备；停止某个关系不会影响其它从设备。账号卡片或共享弹窗中的 **停止同步/归还账号** 会结束该关系，从设备会删除该关系导入的账号和本地凭证，后续需要重新共享才能恢复使用。

在 Linux 上，已接管共享服务的 Manager daemon 同时负责主账号续期和发布。独立运行时沿用配对、凭据版本和用量缓存。其他宿主使用扩展内的共享服务。使用 Relay 时需要支持 `credential-syncs` API 的服务端。主设备离线期间，从设备可继续使用尚未过期的 access token；过期后需等待主设备恢复或重新认证。

### 主设备查看从设备用量

同一个共享账号的额度属于同一工作区，各台设备独立向服务端查询。卡片刷新会同时请求主设备查询配额和从设备重新统计。从设备先查询自己的配额，再按记录实际发生的时间计算本机用量。统计包含本轮开始时刻，不包含重置时刻。账号同时有两种有效周期时，优先显示短周期。凭据续期不会重设用量周期。

「周期不一致」表示这份统计和当前已知周期不匹配。「配额查询失败」表示设备未能取得有效的配额结果。两种情况下，旧用量都不会当作本轮用量展示。请在参与共享的各台设备上更新 Manager，待设备联网后刷新账号卡片。各设备读取时间不同，期间发生的用量可能造成短暂的剩余比例差异。

续期同步账号的卡片用量会按来源分行显示：主设备显示“主设备（本机）”和每个从设备，从设备只显示“从设备（本机）”。卡片背面同样按来源显示累计用量，不会把来源相加成一个无法区分的数字。

从设备独立保存每个账号的累计用量。主设备整轮离线时，只要共享关系仍在，重连后收到的最新累计就包含从设备在这段时间内记下的用量。首次升级会补扫仍可读取的会话和归档。缺少配额周期信息的记录只要能确定账号归属，也会计入累计。已删除且未被缓存的记录、无法确定账号归属的记录无法补回。

### 续期共享的更新提醒与停用

从 l5 起，用量报表会携带运行中的 Manager 版本。主设备按同一基础版本的 l 编号比较，落后至少三个版本就停止向该从设备共享。例如主端是 l8 时，l5 会被停用，l6 可以继续使用。版本号由从端上报，报表通过配对身份验证，不能据此证明安装包没有被修改。

l1 至 l4 不上报版本。主设备从首次收到缺少版本号的新报表起计时，重启和重复报表不重置 24 小时的期限。主端会弹窗告知期限。请在从端安装新包并重载使用该账号的 VS Code 窗口，确保新报表在期限内送达。到期仍缺少版本号时，主端停止共享。旧端通用公告需先发布到公告源，旧端打开面板并拉取公告后才会弹出，计时不依赖公告是否已读。

周期不同会触发主端重新查询及从端重新统计。只在同一轮内再次收到新报表且差异仍存在时停用相应账号。比较重置时间和起点时容许最多 60 秒的倒计时误差。离线旧报表、换轮前的统计、配额查询失败不会单独触发周期停用。只共享一个账号时，主设备结束这条共享。一次共享多个账号时，从后续凭据中移除异常账号，其他账号继续同步。

停用后主端停止下发新凭据。从端下次同步时处理撤回，尚未同步或无法单独撤回账号的旧客户端仍可能使用已发放的凭据直至失效。新版从端能显示定向弹窗，后台收到的消息会在 VS Code 窗口获得焦点时补弹。旧中继无法传递停用原因时显示通用停止提示。关闭提示不会恢复授权。

### 升级后自动恢复

主设备安装支持自动恢复的 l5 更新包后，如果因从端版本过旧，或 24 小时宽限期结束仍未收到版本号而停止共享，可在「账号共享 → 续期同步」中看到「等待从端升级 · 自动恢复」。等待期间主端不向这台设备下发这些账号的新凭据。主端可点「取消自动恢复」终止等待。

在原从设备上安装同一份 l5 更新包，重载 VS Code 窗口并保留原配对。双方联网后，主端通过现有好友连接核对设备身份和版本。双方需使用同一基础版本，从端最多落后两个 l 版本。通过检查后，主端自动为原来共享的账号建立新的同步关系。直连与中继均支持，无需升级中继。

早期 l5 安装包能上报版本，无法处理自动恢复请求。手动停止共享、主动归还、取消自动恢复或因配额周期不一致被停用的账号，需由主端手动重新共享。旧主端已撤销且未留下等待记录的共享，升级后也需手动重新建立。

### 从端用量上报

使用 Relay 时，从设备的 Manager 连接成功后会自动统计并上传共享账号用量，随后每 5 分钟重算并上传加密快照。Windows 和 macOS 均支持。Relay 保留最新一份待接收快照，从设备离线后主设备仍可接收它。

直连从设备会在缓存缺失或过期时后台扫描各从账号的当前和归档会话，再按同步关系向对应主设备上报汇总。上报的最小间隔默认 10 分钟，可在设置面板调整为 10–60 分钟。本机用量面板的 **刷新本机用量** 重算本机统计。

从设备的 Manager 在线即可处理请求，统计完成后立即回传。主设备由 daemon 执行共享时，卡片上的刷新指令会按同步关系保存在本机，断线和重启后持续投递，直到收到结果。等待期间保留上次用量。走 Relay 时，服务端需要支持重新统计请求。

**限时借出** 保留原有归还期限与 owner 隐藏/移出无感池的行为，适合把账号临时交给其他设备使用。

如果同一个好友同时使用 Ubuntu 和 Windows，两台设备必须分别注册、分别生成 ID、分别添加好友。两台设备显示相同 ID 通常意味着复制了同一个 `sharing-local-state-v1.json`；不要这样修复，应在没有活动租约时为其中一台重新生成 ID 并重新建立好友关系。

## 好友端故障排查

| 现象 | 优先检查 | 处理方式 |
| --- | --- | --- |
| `healthz` 超时或连接拒绝 | Tailscale 登录、ACL、Relay 主机端口 `43120`、Relay 服务 | 先执行 `tailscale ping vserver`，再执行 `curl .../healthz`；确认好友访问的是当前 Tailscale 地址 |
| `sharing relay enrollment token is invalid` | bootstrap token 没有传给实际 Extension Host，或 VS Code 未重启 | 关闭并重新启动 VS Code；Ubuntu/Remote-SSH 检查 `manager-control.env`，Windows 检查启动 VS Code 的 PowerShell 环境；不要把 token 放进 settings.json |
| `Relay connection failed (...)` | 尝试过的连接路径都失败了 | 查看错误中各路径的结果，检查 Relay 地址、VPN/Tailscale 权限和代理设置。两台 Manager 必须使用同一个 Relay URL |
| 能看到好友但收不到共享 | 好友请求是否已接受、接收端 Manager 是否在线、双方是否使用同一 Relay | 在双方共享弹窗中手动执行一次同步，并确认好友关系为已接受；共享包会在接收端下一次轮询处理 |
| 共享导入提示本地已有账号 | 邮箱或 `accountId` 与好友端已有记录冲突 | Manager 默认拒绝覆盖，先确认好友端是否已有该账号，不要直接删除未备份的本地账号 |
| 主设备仍显示已共享 | owner 尚未写回最新凭据或网络暂时中断 | 保持双方 Manager 在线等待自动确认；从设备侧已删除本地共享账号，不要重复归还 |
| 额度耗尽后没有切号 | 先区分 quota batch 与模型容量恢复 | 查看 runtime 状态中的 `usageLimitExhaustionReady`、`pendingSwitch`、`switching`；若日志持续出现 `model-capacity` recovery，说明是模型容量自动 Continue，不是额度耗尽批次，见下方诊断说明 |

### 额度耗尽/后台活动 turn 的诊断边界

`runtime/status` 中的 `activeTurns` 是当前 shim 实际持有的活动 turn 数，不是共享 Relay 的账号数，也不是 VS Code 卡片数。旧的 `/tmp/codex-accounts-manager-*/<extensionHostPid>.sock` 文件可能残留，但只有被当前 shim 进程监听的 socket 才代表运行实例；可用 `ss -xlpn` 检查 socket 的进程归属。

真正的额度耗尽批次应同时满足：

- `usageLimitExhaustionReady: true`；
- `pendingSwitch` 或 `switching` 在切号事务期间短暂变为 `true`；
- 日志出现 `scope=current-exhaustion-batch` 和 `kind=usage-limit-switch`。

如果看到的是 `kind=model-capacity`，这是“Selected model is at capacity”后的容量恢复路径，会按 thread 自动发送 `Continue`，可能在界面看起来像不可见后台会话；它不证明 quota switch 失败。若 `usageLimitExhaustionReady=false`、`batchId=0`、`pendingSwitch=false`，则当前没有卡住的额度耗尽切号批次。不要仅凭 `activeTurns > 0` 终止 runtime；先确认对应 thread 是否正在正常产出或应由用户显式停止。

## 统一的部署适配

下面三种方式对客户端完全等价，差别只在端口映射和进程托管：

| 部署 | Relay 进程 | 对外地址示例 | 必须持久化 |
| --- | --- | --- | --- |
| Linux 裸机 | `manager-sharing-relay` 或 Gateway 用户服务 | `http://100.x.y.z:43120` 或 HTTPS | Relay 状态目录、各扩展状态目录 |
| Docker | 同一个 `manager-gateway` Node 进程，发布 `43120:43118` | `http://<tailscale-name>:43120` | Gateway state volume、每个 Manager 的扩展状态卷 |
| Windows/macOS | `manager-sharing-relay` 或 Gateway，由 Task Scheduler、launchd 或启动项托管 | HTTPS 或 Tailscale 可达地址 | Relay 状态目录、各扩展状态目录 |

Docker 只需要把容器内 Gateway 端口映射到宿主机，并让 Tailscale 运行在宿主机或同一容器网络命名空间；不要为 Docker 客户端另写共享协议：

```yaml
services:
  manager-gateway:
    build: ./integrations/manager-gateway
    environment:
      MANAGER_GATEWAY_HOST: 0.0.0.0
      MANAGER_GATEWAY_PORT: 43118
      MANAGER_GATEWAY_STATE_DIR: /var/lib/manager-gateway
      MANAGER_GATEWAY_TOKEN: ${MANAGER_GATEWAY_TOKEN}
      MANAGER_GATEWAY_SHARING_BOOTSTRAP_TOKEN: ${MANAGER_GATEWAY_SHARING_BOOTSTRAP_TOKEN}
      MANAGER_GATEWAY_SHARING_STATE_DIR: /var/lib/manager-gateway/sharing
    ports:
      - "43120:43118"
    volumes:
      - manager-gateway-state:/var/lib/manager-gateway

volumes:
  manager-gateway-state:
```

生产环境应在 Tailscale ACL、HTTPS 或反向代理层限制访问；非回环 Gateway 必须设置 `MANAGER_GATEWAY_TOKEN`。如果只把 `/v1/sharing/*` 放到专用反向代理，也必须保留 mailbox token 认证和 Relay 状态目录权限。

## 使用流程

1. 顶部的“账号共享”按钮打开共享弹窗，显示本机唯一用户 ID，也可以复制 ID；弹窗还支持立即同步、Relay 配置和好友备注。
2. 搜索并添加对方 ID；对方必须在自己的 Manager 中接受好友请求。
3. 选中账号后点击“共享账号”，或翻转账号卡片后点击左下角快捷共享。
4. 选择好友和共享方式。**主设备续期同步** 是默认方式；**限时借出** 保留原有归还期限流程。
5. 限时借出创建后进入 1 分钟握手期；接收方 Manager 自动解密并导入账号后才确认。握手超时会撤销待处理 transfer 并恢复 owner 共享前的隐藏/无感状态。
6. 限时借出到期、配额耗尽或接收方主动归还时，接收方 Manager 会删除本地共享账号并回报归还状态；借入账号卡片背面可单独提前归还。

共享筛选使用青绿色表示“借入”、靛青色表示“已共享”；选择“已共享”筛选时会自动显示被共享后隐藏的账号。

知道用户 ID 不会获得账号列表、凭据、切号或修改权限。Relay 只保存公开用户资料、请求状态和端到端加密的共享包；OAuth token 不在 Relay 中解密。

当前版本没有实现 provider 级强制撤销。owner 侧可以看到期限和归还状态，但不能仅靠本地刷新保证对方手里的旧 OAuth 凭据立即失效；租约到期只能保证 Manager 本地状态按约清理，不能替代 OpenAI provider 的 token revoke。
