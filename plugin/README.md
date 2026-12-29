# ArmorIQ for Antigravity

ArmorIQ checks every tool call the agent makes in the Antigravity App, the Antigravity IDE and the `agy` CLI against your workspace policy and the intent plan the agent registered, and records each call for audit in ArmorIQ Tools.

## Requirements

- macOS or Linux.
- Node.js 22 or newer on your PATH.
- An ArmorIQ account. Sign in with `npx -y @armoriq/sdk login --product armorantigravity --backend https://api.armoriq.ai`. Until you sign in, the plugin enforces only its built-in protections and any local policy.

## What it adds

- Hooks on every tool call, which a local `armoriq-agd` service answers.
- An `armoriq` MCP server with `register_intent_plan`, `policy_read` and the trust tools.
- A rule that asks the agent for an intent plan when your workspace is set to Block.

Your workspace picks the mode on the Monitor page of ArmorIQ Tools: Quiet (the default) and Show in chat record what Block would have stopped, and Block enforces. If you already installed ArmorAntigravity with the curl installer, this plugin leaves the calls to that install.

Source and issues: https://github.com/armoriq/armorAntigravity
