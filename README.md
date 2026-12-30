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

`armorantigravity policy list|view|add|remove|reset|default|template|confirm|cancel` manages the local policy in `~/.armoriq/armorantigravity/policy.json`. In Antigravity, `/armor <command>` asks the agent to run it. Changes are only staged: you apply one by running `armorantigravity policy confirm <id>` in your own terminal and clicking Apply in the system dialog it opens, which shows the full change. That dialog is the control: nothing is written until you click Apply, so cancel any dialog you did not ask for. ArmorIQ also tries to stop the agent from running confirm, but that check reads shell commands and is best effort. A rule names an Antigravity tool, `*`, an `mcp_` or `browser_` tool, or a program that `run_command` runs (for example `deny git`, which also matches `/usr/bin/git`, `env git` and `sh -c 'git ...'`); other names are refused, and a tool name wins over a program of the same name, so `deny Bash` covers every shell command. Program rules are best effort: they follow common wrappers and nested shells, but not aliases, copies of a program or code that builds a command at runtime. A command whose program cannot be read is denied or held when a deny or hold rule exists. Names may contain only letters, digits and `_ . * : -`. If `policy.json` is broken, `policy reset` or `policy template <name>` replaces it and keeps the old file as `policy.json.broken-<time>`, readable only by you. When you are signed in and your workspace has a policy, its intent plan setting applies; a local `policy.json` can only turn intent plans on, by setting `intentRequired: true` itself. Your workspace policy from the ArmorIQ console still applies, and for each tool call the stricter of the two decisions wins.

### Antigravity plugin

Each release also attaches `armoriq-antigravity-plugin.zip`, the same guard packaged as an Antigravity plugin. Unzip it and run `agy plugin install <folder>`, then sign in with `npx -y @armoriq/sdk login --product armorantigravity --backend https://api.armoriq.ai`. It needs node 22 or newer. Use the plugin or the installer, not both: with the installer's install present, the plugin passes every call to it. The plugin does not update itself; install the newer release's plugin to upgrade.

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
