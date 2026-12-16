---
name: pi
description: >-
  On-demand collaboration with local Pi CLI (GPT, Grok, DeepSeek, etc.) via `/pi`.
  Activate only when the user types `/pi` or explicitly asks to collaborate with Pi / GPT.
  Zero-MCP architecture: Antigravity runs `cli.mjs` via `run_command` (native background task
  with no 180s timeout and automatic wakeup), handles scoping and final `git diff` review,
  while Pi handles implementation, self-testing, or independent code review with live Pi Console UI.
---

# Antigravity × Pi Collaboration (`/pi`)

## Division of Labor

- **Antigravity (Gemini)**: Clarify goals and edge cases, scope tasks, verify real `git diff` after Pi edits, and report results plainly.
- **Pi (`cli.mjs` over `pi --mode rpc`)**: Execute focused code changes + run build/tests (`--mode execute`), perform independent read-only review (`--mode review`), or brainstorm (`--mode chat`).

## Phase 1: Task Tiering (Fast-Track vs. Structured)

1. **Lightweight / Follow-up (Fast-Track)**: Single-point fixes, quick questions, short follow-up tweaks, or reviewing a specific diff/file.
   - Pass `--message "..."` directly to `cli.mjs` without writing a brief file.
2. **Structured Feature / Refactor / Multi-File Bugfix**: Cross-file changes, architecture changes, or long briefs.
   - Quickly inspect the relevant files first, write a concise brief (using the matching template in `resources/`) into the conversation's scratch folder, and pass `--message-file "<path>"` to `cli.mjs`.

## Phase 2: Execution & Isolation Rules

CLI path: `"$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs"`

```sh
# Standard invocation (works in bash/zsh/PowerShell; inherits proxy, model, thinking, and default access from Pi Console):
node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" --conversation "<Conversation ID>" --cwd "<abs-workspace-path>" --mode review|execute|chat --message "..."

# Optional overrides:
#   --model "openai-codex/gpt-6.3-astra"
#   --thinking high
#   --session "<role>"          # parallel sub-session isolated inside this conversation
#   --message-file "<brief.md>" # for long/multiline briefs
#   --reset                     # wipe this session's persisted memory and start fresh

# Utility & mid-flight control subcommands:
#   node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" config
#   node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" models --filter gpt
#   node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" status --conversation "<Conversation ID>"
#   node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" steer --conversation "<Conversation ID>" --message "Change direction..."
#   node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" follow-up --conversation "<Conversation ID>" --message "After finishing, also..."
#   node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" abort --conversation "<Conversation ID>"
#   node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" reset --conversation "<Conversation ID>"
```

1. **Strict per-conversation isolation**: Always pass `--conversation "<Conversation ID>"` (the exact UUID from `<user_information>`). Pi persists session memory under `~/.gemini/config/antigravity-pi-sessions/`, so follow-up calls resume seamlessly across turns and Antigravity restarts while remaining completely isolated from other conversations.
2. **Zero polling — rely on native background wakeup**: Call `run_command` with `WaitMsBeforeAsync: 10000`. If Pi runs longer than 10s, Antigravity promotes it to a native Background Task with **no 180s timeout** and wakes you up automatically when it finishes. Do NOT poll in a loop; end your turn or continue independent local work while waiting.
3. **Parallel sessions when tasks split cleanly**: Launch multiple `run_command` calls in parallel with distinct `--session <role>` values (e.g., `--session backend`, `--session reviewer`). Never let Antigravity and an `execute` Pi task—or two concurrent `execute` Pi tasks—edit the same files.
4. **Permissions**: Use `--mode review` (read-only: `read,grep,find,ls`) for code review, bug triage, and architecture critique; `--mode execute` for code edits and test runs; `--mode chat` for tool-free discussion.

## Phase 3: Independent Final Review, Fix Loop & Plain Report

After Pi finishes any `--mode execute` task:

1. **Verify against real workspace state**: Run `git status` / `git diff` (do not rely solely on Pi's self-report) to check that edits match scope, have no unintended changes, and pass the requested build/test checks.
2. **Fix loop if needed**: If you find bugs, missing edge cases, or failing checks, send concise fix instructions back via `cli.mjs` with the **same `--conversation` (and `--session`)** so Pi fixes them with full memory, then re-check the diff.
3. **Plain-language summary for the user**: Report clearly what changed (clickable file links), what was verified (exact commands + results), and any remaining risks.

## Task Templates (`resources/`)

- `resources/implementation-task.md` — feature implementation & refactor (`--mode execute`)
- `resources/bugfix-task.md` — root-cause diagnosis & fix (`--mode execute`)
- `resources/review-task.md` — standard read-only code review (`--mode review`)
- `resources/adversarial-review-task.md` — strict edge-case / security / regression hunt (`--mode review`)
