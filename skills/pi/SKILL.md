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
- **Pi (`cli.mjs` over `pi --mode rpc`)**: Execute focused code changes + run build/tests (`--mode execute`, default `workspace-write`), perform isolated read-only review (`--session reviewer --mode review`), or brainstorm (`--mode chat`).

## Phase 1: Passing Messages (No Temp Files Needed)

1. **Short / Single-Line Prompt**: Pass `--message "..."` directly.
2. **Long / Multiline / Markdown Prompt**: Pipe directly via `--stdin` (or `-m -`) in a single `run_command` call—do **not** write a temporary `brief.md` file first:
   - **PowerShell 5.1 (Windows)** — set UTF-8 output encoding so Chinese text is not mangled:
     ```powershell
     $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
     @'
     <multiline prompt or brief>
     '@ | node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" --conversation "<Conversation ID>" --cwd "<abs-workspace-path>" --stdin
     ```
   - **Bash / Zsh (macOS / Linux)**:
     ```sh
     node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" --conversation "<Conversation ID>" --cwd "<abs-workspace-path>" --stdin <<'EOF'
     <multiline prompt or brief>
     EOF
     ```
3. **Fallback (`--message-file`)**: Only use `--message-file "<path>"` when a prompt is unusually large (>15 KB) or already exists on disk. Optional task structure checklists live in `resources/`.

## Phase 2: Execution & Isolation Rules

CLI path: `"$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs"`

```sh
# Standard invocation (inherits proxy, model, thinking, and session's locked access; defaults to execute/workspace-write on new sessions):
node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs" --conversation "<Conversation ID>" --cwd "<abs-workspace-path>" --message "..."

# Optional overrides:
#   --mode execute|review|chat  # only needed when creating a session with a non-default mode
#   --model "provider/model-id"
#   --thinking high
#   --session "<role>"          # parallel sub-session isolated inside this conversation
#   --stdin                     # read prompt from stdin (preferred for multiline prompts; alias: -m -)
#   --message-file "<brief.md>" # fallback for very large prompts (>15 KB)
#   --reset                     # wipe this session's persisted memory & unlock access to start fresh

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
4. **Immutable per-session permissions (HTTP 409 on mismatch)**: Every session's `access` is **locked when created** and preserved across 15-minute idle reaps and sidecar restarts (only `--reset` unlocks it). Omitting `--mode` automatically keeps the session's locked access; passing a conflicting `--mode` returns **HTTP 409** instead of silently restarting/downgrading.
   - **Main coding/debugging session (no `--session`)**: Omit `--mode` (defaults to `execute` / `workspace-write`) even if the first turn is only code analysis or planning—state "do not edit files yet" in the prompt so later edits in the same session are never blocked.
   - **Strict read-only review**: Always isolate into a separate session, e.g. `--session reviewer --mode review` (tools restricted to `read,grep,find,ls`).
   - **Tool-free discussion / writing**: Use `--mode chat` (or `--session chat --mode chat`).
   - **On HTTP 409**: Omit `--mode` to stay on the locked access, pick a distinct `--session <role>`, or pass `--reset` to recreate.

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
