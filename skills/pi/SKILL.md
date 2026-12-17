---
name: pi
description: Delegate implementation, debugging, or code review to local Pi CLI (GPT, Grok, DeepSeek, etc.) via cli.mjs. Use only when the user types /pi or explicitly asks for Pi / GPT.
---

# Antigravity × Pi (`/pi`)

CLI: `node "$HOME/.gemini/config/plugins/antigravity-pi/src/cli.mjs"` (run with `run_command`, `WaitMsBeforeAsync: 10000`).

## Usage

- Pass `--conversation "<Conversation ID>"` (exact UUID from `<user_information>`) and `--cwd "<abs-workspace-path>"`.
- **Input**: `--message "..."`, `--stdin` (alias `-m -`; in PowerShell 5.1 set `$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)` before piping), or `--message-file "<path>"`.
- **Flags**: `--mode execute|review|chat`, `--model "<provider/model-id>"`, `--thinking <lvl>`, `--session "<role>"`, `--reset`.
- **Subcommands**: `config`, `models [--filter <text>]`, `status`, `steer`, `follow-up`, `abort`, `reset`.

## Session & Permissions

- Each session's `access` is locked at creation (survives idle reaps and restarts; `--reset` unlocks). Omitting `--mode` keeps the locked access; a conflicting `--mode` returns **HTTP 409**.
  - **Main session (no `--session`)**: omit `--mode` (defaults to `execute` / `workspace-write`) even when starting with analysis or planning, so later edits stay in the same session.
  - **Strict read-only review**: use a separate session, e.g. `--session reviewer --mode review` (`read,grep,find,ls` only).
  - **Tool-free chat / writing**: `--mode chat`.
- **Parallel sessions**: use distinct `--session <role>` and avoid editing the same files concurrently.

## After Edits

Verify changes with `git status` / `git diff`.

Optional checklists in `resources/`: `implementation-task.md`, `bugfix-task.md`, `review-task.md`, `adversarial-review-task.md`.
