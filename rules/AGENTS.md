# `/pi` Trigger Rule

- Ignore this rule unless the user sends `/pi` or explicitly asks to use Pi / GPT.
- Once triggered, keep using Pi for subsequent turns in this conversation until the user asks to exit Pi mode.
- Bare `/pi`: run `node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" config`, display active settings, and include `[Pi 控制台](sidecar://antigravity-pi/pi-console/)`.
- `/pi <task>`: read `$HOME/.gemini/config/plugins/antigravity-pi/skills/pi/SKILL.md` and run Pi via `run_command`.
