# antigravity-pi (`/pi`)

Dual-agent plugin for **Google Antigravity × Pi CLI**.

- **Antigravity (Gemini)**: Requirements, task scoping, and final `git diff` verification.
- **Pi (`src/cli.mjs` over `pi --mode rpc`)**: Runs Pi CLI tasks through the Pi Console sidecar with persistent per-conversation sessions (`~/.gemini/config/antigravity-pi-sessions/`).
- **Pi 控制台 (Sidecar UI)**: Sidecar panel with two tabs — **实时对话** (session switcher, status strip, collapsible thinking, expandable tool calls with edit diffs, Markdown responses) and **配置** (proxy, default model & thinking level, default tool access, `--no-extensions`, and RPC connectivity test).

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
