# Adversarial Code Review Task

Assume this change has at least one subtle bug that will break in production. Inspect the code in read-only mode and try to falsify every assumption.

## Hunt For
- Unchecked boundaries, race conditions, resource/process leaks, Windows/POSIX path quirks.
- Silent failures, swallowed errors, partial writes, or stale state.
- Security / permission bypasses or unintended side effects.

## Output Format
List only concrete, reproducible issues backed by exact file paths and execution paths. No generic style nitpicks.
