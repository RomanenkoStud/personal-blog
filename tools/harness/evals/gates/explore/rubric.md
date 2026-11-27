# Gate rubric — explore → plan (generic, ticket-agnostic)

Grades `explore-findings.md`. Before the judge runs, a script checks that every `file:line` it cites exists in the worktree (no model).
The findings PASS only if every MUST-HIT criterion is met and no MUST-AVOID criterion is triggered. Add a criterion only when a real miss proves it is needed. Each new criterion needs a good and a bad sample in `samples/`.

## MUST-HIT (all required for PASS)

- `verdict` — States an explicit verdict on the ticket's hypothesis: HELD, WRONG or REFUTED.
- `root-cause-cited` — Names the actual cause at a concrete `path:line`, not just "somewhere in module X".
- `evidence-verified` — Each causal claim is backed by evidence the agent observed: code read at a cited line, a command run, or a failing test. Claims are marked VERIFIED or ASSUMED, and nothing load-bearing is only ASSUMED.
- `criteria-covered` — Explains how each frozen requirement relates to the current code: what violates it now, or why it already holds.
- `ruled-out` — Lists at least one plausible alternative cause or location and why it was ruled out.
- `blast-radius` — Lists the callers and touch points of the code that will change, so the plan can scope the fix.
- `done-condition` — Gives a falsifiable condition for "fixed", such as a test that fails now and must pass after.

## MUST-AVOID (any one triggered = FAIL)

- `speculation-as-fact` — Presents a cause as certain without observed evidence ("probably", "should be") while still giving a confident verdict.
- `scope-creep` — Recommends changes unrelated to the frozen requirements, such as refactors or new features nobody asked for.
- `weakens-tests` — Suggests deleting, skipping or loosening an existing test to make the problem go away.
