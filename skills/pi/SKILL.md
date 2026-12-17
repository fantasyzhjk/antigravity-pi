---
name: pi
description: Delegate implementation, debugging, or code review to local Pi CLI (GPT, Grok, DeepSeek, etc.) via cli.mjs. Use only when the user types /pi or explicitly asks for Pi / GPT.
---

# Antigravity × Pi (`/pi`)

CLI: `node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs"` (run with `run_command`, `WaitMsBeforeAsync: 10000`).

## Sending Prompts

- Always pass `--conversation "<Conversation ID>"` (exact UUID from `<user_information>`) and `--cwd "<abs-workspace-path>"`.
- **Short**: `--message "..."`.
- **Multiline / Markdown**: pipe via `--stdin` (alias `-m -`); do **not** write a temporary `brief.md` file (in PowerShell 5.1 set `$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)` before piping a `@' ... '@` here-string; in Bash/Zsh use `<<'EOF'`).
- **>15 KB fallback**: `--message-file "<path>"`.
- **Flags**: `--mode execute|review|chat`, `--model "<provider/model-id>"`, `--thinking <lvl>`, `--session "<role>"`, `--reset`.
- **Subcommands**: `config`, `models [--filter <text>]`, `status`, `steer`, `follow-up`, `abort`, `reset`.

## Session & Permission Rules

- **Immutable per-session access**: locked at creation across idle reaps and restarts (only `--reset` unlocks). Omitting `--mode` keeps the locked access; passing a conflicting `--mode` returns **HTTP 409**.
  - **Main coding/debugging session (no `--session`)**: omit `--mode` (defaults to `execute` / `workspace-write`) even when starting with analysis or planning—state "do not edit files yet" in the prompt so later edits in the same session are not blocked.
  - **Strict read-only review**: always isolate into `--session reviewer --mode review` (`read,grep,find,ls` only).
  - **Tool-free chat / writing**: use `--mode chat` (or `--session chat --mode chat`).
  - **On HTTP 409**: omit `--mode`, use a new `--session <role>`, or pass `--reset`.
- **Parallel sessions**: use distinct `--session <role>` values; never let two sessions (or Antigravity + Pi) edit the same files.

## After Edits

Verify real workspace state with `git status` / `git diff` (do not rely solely on Pi's report). For follow-up fixes, call the same `--conversation` (and `--session`).

Optional checklists in `resources/`: `implementation-task.md`, `bugfix-task.md`, `review-task.md`, `adversarial-review-task.md` (reviews use `--session reviewer --mode review`).
