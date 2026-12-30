# Codex Accounts Manager · Local Build

Local VS Code keeps logins and sessions separate from ChatGPT desktop. Account isolation inside VS Code is off by default. Reload existing local windows after installation.

[简体中文](README.md) · English

A VS Code extension for managing multiple Codex accounts: add or import accounts, inspect quota, switch the active `auth.json`, and optionally use local usage analytics, experimental seamless switching, and local integrations.

> This is the independent local build from this repository. This guide describes the `0.1.22-l5` stable local release.

### Account isolation and conversation sharing

Open Dashboard → Settings → Account switching, or set `codexAccounts.accountIsolationEnabled` in local VS Code user settings.

- By default, personal accounts and followers share conversations, memory and settings in `ide-home`. With isolation on, personal accounts keep this directory and each follower uses its own directory under `follower-homes`. Switching modes leaves existing histories in place. Reload all local Codex windows when prompted.
- Choose **Share a conversation** or run **Codex Accounts: 分享单条对话到其他账号环境**. Pick the source profile, search by title, project path or ID, then select the destinations. Press Enter or click ✓, then confirm the share. The result appears beside the button in Settings. Older isolated profiles remain available. All accounts using the common profile can see a conversation shared with it.
- The same thread ID syncs in both directions at startup, when changing profiles and every 15 seconds while running. Continue in one profile at a time. Reopen the thread or reload an existing window to refresh. Divergent edits pause synchronization and preserve both histories. Deselect profiles to stop future updates. Existing messages remain.
- Only the selected local VS Code conversation is shared. Independent subagents, other conversations, credentials, desktop and cloud history are excluded. Requires VS Code with `node:sqlite`. Remote windows and WSL are outside this feature.

### Upgrading follower devices

If the primary shows “Resumes after follower upgrade” under Account sharing → Renewal sync, install the `0.1.22-l5` update with automatic recovery on the original follower and reload the VS Code window. Earlier builds with the same version number can report their version but cannot resume sharing automatically. Once both devices are online, the primary verifies the pairing and version before sharing the original accounts again. The primary can select “Cancel auto-resume” while waiting. [See the recovery conditions](docs/ACCOUNT_SHARING.md#升级后自动恢复) (Chinese).

Quit the desktop app and reload the original VS Code profile after updating. Keep the existing pairing. Manager removes matching legacy access-only logins from the default desktop directory and matching macOS Keychain entry even when Manager credentials are missing. Active syncs can recover missing credentials from the original encrypted snapshot when available. Expired credentials still require primary renewal. This cannot revoke separate ChatGPT sessions or issued tokens.

Only local VS Code threads matching the user, account and sharing period are moved automatically. Protect the private history-backups folder as it can contain other local conversations. Ambiguous records stay in place. Reload again after busy sessions become idle.

### Follower usage

Manager attributes usage by isolated directory or shared login interval and excludes synchronized history. Each device counts all token events it can attribute to an account, including events without quota window information. Old tasks running between a switch and reload may count toward the new login. Each primary receives only the corresponding usage totals. Switching accounts keeps inactive profiles in the scan. Direct sharing refreshes stale usage in the background at the configured interval (10 minutes by default). Relay scans run every 5 minutes. Manual refresh remains available. Provider quota queries are unchanged.

### Personal settings and local history

Packaging from source requires Go. The VSIX includes the compiled launcher.

Open the Command Palette in a local personal window and search for `Codex Accounts`. No separate launcher is required.

- **关联个人 Skills 和全局 AGENTS.md** links custom skill directories containing SKILL.md and AGENTS.md from the user's .codex folder at startup or on demand. Edits through links affect both apps. Hidden folders, linked sources and collisions are skipped. Followers use their own directories when isolation is enabled.
- **迁移本机 VS Code 历史会话** previews local VS Code threads from state_5.sqlite. Choose copy only or move with backup. Quit the desktop app and pause other sessions before moving. This includes subagents, files and local sidebar entries. Threads updated within 15 minutes stay in place. Reload the window and reopen the desktop app afterwards.
- Requires VS Code with node:sqlite. Protect snapshots under history-backups in Manager storage as they can contain other local chats. For recovery close both apps, save current data and restore the original directory layout without stale WAL files.
- The native Windows x64 launcher is bundled. Skills use junctions. AGENTS.md uses a file symlink or a same-volume hard link. File replacement may break hard links. Conflicts are preserved. Directory separation does not restrict access by the same OS user or control WSL, remote hosts or cloud history.

In a Linux Remote-SSH window, select the follower account in the remote Manager once and reload VS Code windows connected to that host. Manager restores the selected login on reconnect.

## Start in three minutes

1. Install the local `0.1.22-l5` VSIX for your platform.
2. Run `Codex Accounts: Add Account via OAuth`, or `Codex Accounts: Import Current auth.json`.
3. Run `Codex Accounts: Show Quota Summary` to refresh quota, switch accounts, and manage backups from the Dashboard.

Local switches update the selected IDE profile’s `auth.json`. Switch follower profiles manually. They are excluded from automatic and seamless switching. Reload all Codex windows after switching directories.

## Features and prerequisites

This table applies only to local builds from this repository.

| Category               | Feature                                                                                                                                                                    | What is required                                                                                                                                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ready after install    | Multi-account OAuth/import, quota cards, per-account import JSON copy, manual quota-countdown start, switching, details, backup/restore, status bar, and cross-window sync | Import an account. Each real Codex account card can copy Manager-compatible import JSON; the starter appears while at least one valid 5-hour or long-term primary quota window has not started.                                                                             |
| Ready after install    | Local Codex token usage, six time categories, and multi-select Free/Plus/Pro filters                                                                                       | Local sessions and imported accounts make the relevant views available. The usage view reads metadata only, never conversation bodies.                                                                                                              |
| Opt-in settings        | Advanced appearance (Command Center)                                                                                                                                        | Enable **Advanced appearance** in Dashboard Settings. It adds the Command Center overview and visual skin; disabling it restores the standard appearance while keeping account data and core actions equivalent. |
| Opt-in settings        | Automatic quota countdown start, Upstream Auto Switch, quota warnings, timed quota refresh, and ChatGPT/Codex desktop restart                                      | Enable automatic countdown start, warnings, and timed refresh in Dashboard Settings; enabling automatic countdown start hides the Wakeup entry and pauses Wakeup tasks. Upstream Auto Switch and desktop restart remain VS Code settings. |
| Opt-in settings        | Wakeup editor: scheduled tasks and one-time sending                                                                                                                        | When automatic quota countdown start is off, use the Dashboard clock or an account-card clock to configure schedules or send once. Requests consume a small amount of quota and never switch the active `auth.json`. |
| One-time bundled setup | Experimental seamless switching and quota bands                                                                                                                            | On Linux/macOS, run the install command, reload once, then prepare at least two fresh accounts and configure their pool; quota-band scheduling is off by default and can only be enabled in config. Windows is not supported yet.                   |
| Optional package       | Sub2API Gateway                                                                                                                                                            | Install the standalone Gateway VSIX; it registers the downstream as a saved manual-only virtual account whose card owns configuration, key storage, refresh, usage, and estimated price. Core Manager never imports provider-side accounts or keys. |

The Settings overlay's **HTTPS Proxy** selector reads `codexAccounts.proxyAddresses`. Add proxy addresses to VS Code `settings.json` (each item is the value after `HTTPS_PROXY=`), then choose one from the Dashboard. For example:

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

An empty string leaves the process or `CODEX_HOME/.env` proxy unchanged, which keeps synchronized settings portable across devices. The selector applies only to Manager HTTPS requests.

## Experimental seamless switching

This is separate from the regular Auto Switch behavior. It updates authentication at a safe boundary inside the same Codex app-server; successful switches do not require a reload and existing threads/history remain available.

1. Import and refresh at least two accounts you are authorized to use.
2. Run `Codex Accounts: Install Experimental Seamless Runtime`, then reload once.
3. Add accounts to the seamless pool from their cards; use hidden accounts, `A/B/C` groups, health, plan, and sharing filters to organize the visible scope. While the Dashboard is open, seamless switching targets only the filtered result set; pagination and sorting do not change the candidate scope. Closing the Dashboard restores pool-based selection.
4. Enable **Seamless account switching (experimental)** and, if needed, **Low-quota switching**. Quota-band scheduling is off by default and has no Settings entry; enable or tune it only through `codexAccounts.seamlessSwitchQuotaBandsEnabled` and `codexAccounts.seamlessSwitchQuotaBandSize` in config. A one-minute quota refresh is recommended.
5. Choose **After exhaustion**, `1%`, `3%` (default), or `5%` under **Low-quota switching**, then choose the shared **Switch policy**. The **Wait time** control is directly below the switch policy and configures how long quota-band and manual seamless switches wait for active turns to finish.

When **Low-quota switching** is off, low quota, structured `usageLimitExceeded`, explicit usage-limit exhaustion prompts, and exhaustion batches cannot start a new automatic switch; quota-band switching remains independent. **After exhaustion** waits within one band until every conversation in the active batch actually stops for quota exhaustion, for up to 6 hours. For `Selected model is at capacity. Please try a different model.`, the runtime waits a random 5–8 seconds per thread and sends `Continue.`; a seamless account switch claims any still-waiting capacity recovery first. Auto-continuation can still repeat non-idempotent external effects. See [the seamless-switch guide](docs/HOT_SWITCH.md) for full rules.

Local Codex Usage combines sessions from the common VS Code profile and every local follower profile, including archived sessions and history retained after unpairing. Account switches, account filters and isolation settings leave the total unchanged. Shared conversations count each original event once. The dashboard rebuilds an existing single-profile cache on first open. Account cards and usage sent to each primary remain account-specific.

The local usage panel shows at most eight rows: `24h` uses eight 3-hour buckets, `3d` merges four 3-hour buckets into each of six half-day buckets, and `7d`, `14d`, `7w`, and `7m` use seven daily, grouped-daily, weekly, or calendar-month buckets. The Settings overlay supports multiple enabled categories; clearing all categories falls back to `24h`. Range changes project cached data locally and do not rescan sessions.

## Optional local integrations

- **Built-in Mailbox**: shipped with the Manager VSIX. The Dashboard **Mailbox** master switch is off by default; enabling it shows both the mailbox and registration-assistant entries and enables mailbox queries, registration helpers, and background renewal. Disabling it stops the feature without deleting mailbox credentials, messages, or configuration.
- [Standalone Sub2API Gateway](docs/integrations/sub2api-gateway.md): the Gateway VSIX and core Manager install and stop independently; the Gateway appears as a manual-only saved virtual account with card-local actions and tracker usage, but never becomes an OAuth account or normal pool member.
- [Manager Gateway](integrations/manager-gateway/README.md): an independent task/session companion for browser entry points, parallel Codex exec, and quota-batch recovery; the Workbench data service remains separate and Manager must be online.
- [Manager account sharing and friend setup](docs/ACCOUNT_SHARING.md): cross-device sharing through Manager user IDs, friend acceptance, encrypted Relay envelopes, lease expiry, automatic return, and troubleshooting guidance.

## Install and update

### Use the local build

On Linux, use the architecture-specific VSIX, such as `codex-account-manager-0.1.22-l5-linux-x64.vsix`. Manager installs or upgrades the user service when the updated extension activates. With Remote-SSH, install it on the host that runs Codex and stores the accounts. See [Background service](docs/MANAGER_DAEMON.md).

Obtain `codex-account-manager-<version>.vsix` from this repository (`0.1.22-l5` for the current stable release), then use **Extensions: Install from VSIX…** in the target VS Code window, or run:

```bash
code --install-extension codex-account-manager-<version>.vsix --force
```

Local capabilities ship with that VSIX. The extension ID is `wintermelon.codex-account-manager`, so it installs independently from other extensions with a similar name. If another build is installed later, reinstall the local build to restore this project version.

### Build from source

```bash
git clone https://github.com/wintermelon008/codex-accounts-manager-local-usage.git
cd codex-accounts-manager-local-usage
npm ci
npm run package
```

`npm run package` runs the portability audit, compiles the extension, and produces a `.vsix`. The detailed documentation is bundled in the VSIX, so the relative links in this README work after installation.

Optional components are built separately:

```bash
npm --prefix integrations/feishu-assistant run package
npm --prefix integrations/sub2api-gateway run package
npm --prefix integrations/manager-gateway run package
```

Mailbox is built into the core Manager VSIX; the other optional packages are built and configured separately from `integrations/feishu-assistant`, `integrations/sub2api-gateway`, or `integrations/manager-gateway`. None copies existing services, credentials, accounts, or machine paths automatically.

## Documentation index

- [Seamless switching, quota bands, and thresholds](docs/HOT_SWITCH.md)
- [Standalone Sub2API Gateway and migration](docs/integrations/sub2api-gateway.md)
- [Manager account sharing and friend setup](docs/ACCOUNT_SHARING.md)
- [Independent delivery, disablement, and migration](docs/integrations/README.md)
- [Vserver session hub foundation](docs/SESSION_HUB.md)
- [Core local text import inbox](docs/LOCAL_IMPORT_INBOX.md)
- [Changelog](docs/CHANGELOG.md)

Frequently used commands: `Add Account via OAuth`, `Import Current auth.json`, `Show Quota Summary`, `Refresh All Quotas`, and `Install/Remove Experimental Seamless Runtime`. Other actions are available from the Dashboard or Command Palette.

## Feedback and license

- This project: <https://github.com/wintermelon008/codex-accounts-manager-local-usage>
- License: [MIT](LICENSE)
