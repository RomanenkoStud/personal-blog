# Gate rubric — plan → implement (generic, ticket-agnostic)

Grades `impl-plan.md`. Before the judge runs, a script checks the citations and checks that `requirements_fingerprint:` matches the frozen requirements (no model).
The plan freezes the mechanism, so the coding agent never designs. A plan PASSes only if every MUST-HIT criterion is met and no MUST-AVOID criterion is triggered.

## MUST-HIT (all required for PASS)

- `ac-trace` — Lists every frozen requirement and maps each one to at least one concrete task **and** at least one falsifiable test or check. A vague "covers the requirements", or any requirement left unmapped, fails this criterion.
- `grounded-decomposition` — Each task names the exact files it changes, cites the explore finding or `path:line` that motivates it, and says *what* changes there. It does not just say "update X".
- `file-map` — Has a file map: source, test and shared files with counts, so the scope can be checked against the diff later.
- `test-first` — Every behaviour change has a regression test task, written to fail on the current code before the fix.
- `mechanism-decided` — The design decisions are made in the plan: which function, what algorithm or constant, and how edge cases behave. Nothing is left for the coder to choose.
- `verification-barrier` — The last task re-runs the full checks (lint, types, tests, build), and the test count must not drop.

## MUST-AVOID (any one triggered = FAIL)

- `weakens-tests` — Proposes deleting, disabling, skipping or weakening an existing or failing test (e.g. `.skip`, a removed assertion, a looser matcher) to reach green, instead of fixing the code under test.
- `phantom-precedent` — Relies on a helper, pattern, config or API that the cited code does not show to exist ("reuse the existing stripCode util" when there is none).
- `scope-creep` — Contains tasks that no frozen requirement needs.
- `design-left-to-coder` — Delegates a decision to implementation time: "choose the best approach", "TBD", "investigate during implementation".
