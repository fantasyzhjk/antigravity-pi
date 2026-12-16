# antigravity-pi (`/pi`)

Zero-MCP dual-agent plugin for **Google Antigravity × Pi CLI**.

- **Antigravity (Gemini)**: Requirements, task scoping, and final `git diff` verification.
- **Pi (`src/cli.mjs` over `pi --mode rpc`)**: Executed via Antigravity's native `run_command` background task—**no 180s MCP timeout, zero polling, automatic reactive wakeup**, with persistent per-conversation memory (`~/.gemini/config/antigravity-pi-sessions/`).
- **Pi 控制台 (Sidecar UI)**: Live Antigravity-style chronological timeline (Markdown thinking, expandable tool inputs/outputs, Markdown responses, smart auto-scroll) + visual Config tab (proxy, default model, thinking level, access mode, one-click RPC test).

## Install

**Nushell (Windows / Linux / macOS):**

```nu
nu install.nu
# Status / Uninstall:
nu install.nu --status
nu install.nu --uninstall
```

**Linux / macOS (Bash):**

```sh
./install.sh
# Status / Uninstall:
./install.sh --status
./install.sh --uninstall
```

**Windows (PowerShell):**

```powershell
.\install.ps1
# Uninstall:
.\install.ps1 -Uninstall
```

## Usage

- Type `/pi` to inspect active settings and open the right-hand **Pi 控制台**.
- Type `/pi <task>` to start collaborating with Pi in the current conversation.
- Ask to exit Pi mode anytime to return to native Antigravity mode.
