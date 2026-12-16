# `/pi` Dual-Agent Trigger Rule

> **Strict boundary**:
> - In ordinary conversations where the user has **not** invoked `/pi` (or explicitly asked to hand off to Pi / GPT), completely ignore this rule and handle everything natively in Antigravity.
> - Once the user invokes `/pi` in a conversation, lock `/pi` collaboration mode for this conversation (subsequent messages continue using Pi without repeating `/pi`) until the user explicitly asks to exit Pi mode.
> - When the user asks to exit Pi mode, confirm returning to native Antigravity mode (no long-running MCP process needs teardown).

When the user sends bare `/pi` (with no task):
- Run `node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" config` to display the active default model, thinking level, access mode, and proxy status, and attach the console link `[Pi 控制台](sidecar://antigravity-pi/pi-console/)`.

When the user sends `/pi <task>` (or asks Pi to review / implement / debug):
- Read `<USER_HOME>/.gemini/config/plugins/antigravity-pi/skills/pi/SKILL.md` and run Pi via `run_command` calling `cli.mjs` (zero MCP, automatic Antigravity background task & wakeup, live Pi Console UI).
