# SAMPLE-1 — verification

VERDICT: PASS
Branch: harness/SAMPLE-1 @ 11111111 (clean)

## Own re-run (no cache)
I ran `runctl checks` myself: lint ok, typecheck ok, tests ok (34 → 37, +3, 0 removed), kit-tests ok, build ok. This matches checks.json at 11111111.

## Requirements
1. MET. The new test "238 words is one minute, 239 is two" in src/lib/read-time.test.ts asserts 238 → 1 and 239 → 2. I ran it against the base commit: it fails there, because 238 words at 200 wpm is 2 minutes. On HEAD it passes.
2. MET. The new test "fenced code is not counted" feeds a 400-word fenced block plus 10 prose words and expects 1. On base it gives 2 and fails; on HEAD it passes. I read the change in src/lib/read-time.ts: code tokens from `marked.lexer` are dropped before counting.
3. MET. The existing case `calcReadTime('')` → 1 is unchanged and passes.

## Scope
src/lib/read-time.ts → plan Task 2; src/lib/read-time.test.ts → plan Task 1. No other files changed; the guard reports 0 violations.

I did not rely on the coding agent's summary: every verdict above comes from my own runs and reads.
