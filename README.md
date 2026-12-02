# ArmorAntigravity

ArmorIQ intent assurance for Google Antigravity: the Antigravity 2.0 desktop app, the Antigravity IDE and its extensions, and the `agy` CLI.

Status: pre-implementation. The spec is [docs/PRD.md](docs/PRD.md); work is tracked in issues by phase milestone (P0 to P5).

## Install

```sh
curl -fsSL https://armoriq.ai/install_armorantigravity.sh | bash
```

This installs the newest release for macOS or Linux, signs you in with ArmorIQ, adds the `armoriq` hooks, MCP server and rule to `~/.gemini/config`, and starts the `armoriq-agd` daemon. It needs **node 22 or newer** on your PATH, which the installer checks before it downloads anything: the CLI and the daemon are node bundles, and the download is under a megabyte rather than the 60 MB of compiled binaries it used to be. The hook that runs on every tool call is a native binary and needs no runtime. Re-run it to upgrade. `install_armorantigravity_dev.sh` installs the `dev-latest` build against staging.

```sh
curl -fsSL https://armoriq.ai/install_armorantigravity.sh | bash -s -- --uninstall           # keeps your data and login
curl -fsSL https://armoriq.ai/install_armorantigravity.sh | bash -s -- --uninstall --purge   # also deletes ~/.armoriq/armorantigravity
```

`~/.armoriq/armorantigravity/bin/armorantigravity status` shows the login, the daemon, the update state and which Antigravity surfaces were found.

To sign in later, use the command for your backend:

```sh
# Production
~/.armoriq/armorantigravity/bin/armorantigravity login --backend https://api.armoriq.ai
# Staging
~/.armoriq/armorantigravity/bin/armorantigravity login --backend https://staging-api.armoriq.ai
```

If you installed with a different backend, replace the origin after `--backend` with that origin. `armorantigravity status` also prints the command when you are not signed in.

## Privacy

On the first session or hook event of each UTC day, ArmorAntigravity makes at most one anonymous usage ping attempt, whether you are signed in or not. It sends a random install id, the plugin and its version, the host agent and its version when available, your OS, whether you are signed in, the production or staging environment, and daily counts of plans, blocked actions and actions held for approval from up to seven previous days. Local counts are collected only while you are not signed in. The install id is separate from sign in and the device id, and is never sent with signed in activity. Only the listed ArmorIQ production and staging backends receive the ping.

The ping never includes prompts, plan contents, tool names or arguments, file paths, repository names, hostnames, emails, keys, device ids or IP addresses. Google Cloud's request logs record the sender's IP address at the infrastructure level, although ArmorIQ's app never stores it.

Any of these switches turns the ping off:

* `DO_NOT_TRACK=1` or `true`.
* `ARMORIQ_USAGE_PING_DISABLED=1`, `true` or `yes`.
* `"usagePing": false` in `~/.armoriq/settings.json` or `~/.armoriq/armorantigravity/config.json`.

Environment values ignore case and surrounding spaces. A malformed or unreadable shared settings file also disables the ping. A present `usagePing` value in that file must be a boolean.

When you are not signed in, the first session of a UTC day may show a desktop notification with the sign in command, at most once that day per environment. When the ping is enabled, the first session also shows the usage notice once per ArmorIQ home. Each message is saved as one entry in `~/.armoriq/armorantigravity/logs/agd.log`. Notifications use macOS notifications or Linux `notify-send` when it is on PATH and `DISPLAY` or `WAYLAND_DISPLAY` is set. Without a working desktop notifier, the log and the command in `armorantigravity status` remain available.

To hide the reminder, set `ARMORIQ_SIGNIN_REMINDER_DISABLED=1`, `true` or `yes`, or set `"signInReminder": false` in either settings file above. A malformed or unreadable shared file, or a non boolean `signInReminder` value in that file, suppresses the reminder. The reminder makes no network request and never creates an install id. Ping switches, including `DO_NOT_TRACK`, do not hide the reminder.

A daemon started by launchd or systemd does not see variables from your shell. The reliable switches are the shared settings file, the plugin's `config.json`, or running the installer again with the variable set. The CLI installer saves recognised opt outs as `usagePing: false` or `signInReminder: false` in `config.json`, keeps other keys, and restarts the service. Running it later without those variables keeps your saved opt outs.

## Workspace mode

Signed in, ArmorAntigravity follows the mode your workspace picks under **Tool calls in the chat** on the Monitor page of ArmorIQ Tools. The daemon reads it with the workspace policy at every session start and every five minutes, and keeps the last answer in `~/.armoriq/armorantigravity/org-mode.json`. Until the backend has confirmed the mode once, only read calls run. The same holds while the backend rejects the device's key (sign in again to clear it) and while the policy bundle does not list this agent. The installed agy rule follows the workspace mode and asks for an intent plan only in Block.

| Mode | A call your policy, the file guard or the MCP gate would stop | What Antigravity shows |
|---|---|---|
| Quiet (the default) | Runs, and is listed under Would have blocked on the Monitor page | Nothing from ArmorIQ |
| Show in chat | Runs, and is listed on the Monitor page | Nothing yet: Antigravity's hooks have no way to show the user a message on a call that runs, so this works like Quiet here |
| Block | Is blocked, a held call waits for a workspace approval, an unapproved MCP server asks | The block reason |

In Quiet and Show in chat no approval request is filed and an unreachable backend blocks nothing; the audit row of each call records what Block would have done (`would_be`, `would_be_code`, `would_be_reason`). `ARMORIQ_ORG_MODE=enforce` in the daemon's environment makes one machine block whatever the workspace says.

The daemon runs as a login service, so a shell `export` does not reach it. Set the variable on the service, then restart it:

- macOS: in `~/Library/LaunchAgents/ai.armoriq.armorantigravity.agd.plist`, add `<key>ARMORIQ_ORG_MODE</key><string>enforce</string>` under `EnvironmentVariables`, then run `launchctl bootout gui/$(id -u)/ai.armoriq.armorantigravity.agd; launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.armoriq.armorantigravity.agd.plist`. Running the installer again rewrites this file, so add the key again after it.
- Linux: run `systemctl --user edit armoriq-agd`, add `[Service]` and `Environment=ARMORIQ_ORG_MODE=enforce`, then `systemctl --user restart armoriq-agd`. The drop-in survives a new install.

## Updates

`armoriq-agd` updates itself. Every six hours it asks GitHub for the newest release on its channel:
stable installs follow `releases/latest`, dev installs follow the rolling `dev-latest` prerelease. A
newer archive is verified against that release's `SHA256SUMS` and staged. The daemon applies it once
no Antigravity session is open, or at its next start, and exits so launchd or systemd starts the new
binaries. A failed or unreachable check is never fatal and never interrupts a session.

Only an install made by the installer (it leaves `~/.armoriq/armorantigravity/release.sha256`) is
updated. Set `ARMORANTIGRAVITY_NO_AUTO_UPDATE=1` to keep updates manual; the daemon then makes no
network call for updates and applies nothing that is already staged. Re-running the installer still
upgrades. `ARMORANTIGRAVITY_UPDATE_API_URL` points the check at a mirror of the repository releases API.
