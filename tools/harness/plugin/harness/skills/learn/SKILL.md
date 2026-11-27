---
name: learn
description: Review the HARNESS lesson queue (.harness/lesson-queue.md) with the human and turn approved rows into lessons, knowledge, a rubric criterion with samples, or a hook. Use on "/harness:learn" or when asked to review harness lessons.
disable-model-invocation: true
---
# HARNESS learn: mistakes become memory

1. Read `.harness/lesson-queue.md`, then `tools/harness/knowledge/lessons.md` and `conventions.md`.
2. Merge duplicates. Drop rows that are signal without a pattern: a one-off, or something already covered. Propose at most 5 rows. For each, give a target:
   - **lesson**: a line in `knowledge/lessons.md`, in the form "When X, do Y, because Z (incident: KEY)".
   - **knowledge**: a fact or convention in `knowledge/conventions.md`.
   - **rubric**: a new criterion in `evals/gates/<gate>/rubric.md`, with a `good-*` and a `bad-*` sample that proves it. Then `node tools/harness/bin/gate.mjs selftest --gate <gate>`. Add a criterion only when a real miss proves it is needed.
   - **hook**: a rule in `bin/hook.mjs` plus a test in `test/harness.test.mjs`. Use this when a prompt rule was ignored and code must enforce it.
3. **◆ The human approves each row.** Apply only the approved ones and tick them in the queue: `- [x]` with the target.
4. Run `node --test tools/harness/test/*.test.mjs`.
