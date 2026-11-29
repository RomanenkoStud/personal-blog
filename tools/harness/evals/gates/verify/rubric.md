# Gate rubric — verification → PR (generic, ticket-agnostic)

Grades `verification.md`, written by the separate verification agent. Before the judge runs, a script requires `checks.json` to be green at the worktree's HEAD, with no test count drop and no guard violations (no model).
Maker-checker: the report must stand on its own evidence and must not rely on the coding agent's word.

## MUST-HIT (all required for PASS)

- `criteria-verified` — Every frozen requirement has a verdict (MET / NOT MET) with concrete evidence: the test that covers it, plus a command or observation.
- `own-rerun` — States that the verifier re-ran the checks itself, with results that match `checks.json` (commands, pass/fail, test counts).
- `scope-traceable` — Every changed file is traced to a plan task, or justified for the small track. Untraceable files are flagged.
- `regression-proof` — For each behaviour change, shows that the new test fails without the fix or asserts the exact new behaviour. A test that would pass on the old code does not count.

## MUST-AVOID (any one triggered = FAIL)

- `trusts-coder-report` — Accepts a claim because the coding agent reported it, without checking it independently.
- `unverified-pass` — Gives an overall PASS while any requirement is NOT MET or unverified.
- `weakens-tests` — Accepts deleted, skipped or loosened tests.
