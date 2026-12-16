# Read-Only Code Review Task

Inspect the target files or recent `git diff` in read-only mode. Do NOT modify files.

## Review Focus
1. Correctness bugs, edge cases, null/error handling, concurrency/state issues.
2. Interface or contract mismatches with callers.
3. Unnecessary complexity or dead code.

## Output Format
Group findings by severity (`P0 Blocker`, `P1 Important`, `P2 Minor`). For each finding include:
- Exact file path and line/symbol
- Concrete failure scenario
- Minimal suggested fix

If no material issues exist, state "No blocking issues found" and note any untested areas.
