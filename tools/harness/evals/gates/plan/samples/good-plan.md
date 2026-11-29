# SAMPLE-1 — read time at 238 wpm, fenced code not counted

Architecture: one seam, `calcReadTime` (src/lib/read-time.ts:5-10). Both callers (src/pages/api/admin/posts/index.ts:26, src/pages/api/admin/posts/[id].ts:52) keep their signature.

## GRADEABLE HEAD
requirements_fingerprint: 48a69e68293691a5

### AC trace
| req | task | falsifiable check |
|---|---|---|
| 1 · 238 wpm | T1, T2 | test "238 words is one minute, 239 is two": fails on base (238 → 2), passes after |
| 2 · code not counted | T1, T3 | test "fenced code is not counted": 400-word fence + 10 prose words → 1; base gives 2 |
| 3 · minimum 1 | T1 | existing case at src/lib/read-time.test.ts:5-7 stays unchanged and green |

### File map
Files: 1 source (src/lib/read-time.ts) · 1 spec (src/lib/read-time.test.ts) · 0 shared

## Task 1 — Regression tests first (do FIRST)
In src/lib/read-time.test.ts, after line 13, add the two tests named in the AC trace. Run `npx vitest run src/lib/read-time.test.ts` and confirm both FAIL on the current code. Do not touch the existing cases at src/lib/read-time.test.ts:5-13.

## Task 2 — Constant
src/lib/read-time.ts:3: `WORDS_PER_MINUTE = 238`. Explore finding: the 200 at this line violates req 1.

## Task 3 — Drop fenced code before counting
src/lib/read-time.ts:6-8: replace `marked.parse(body)` with `marked.lexer(body)`, filter out tokens with `type === 'code'`, then render the rest with `marked.parser(tokens)` and keep the existing tag strip and word split. Indented code blocks are also `type: 'code'` in marked, so they are dropped too. Inline `code` spans still count, because they are part of the prose. Keep the `Math.max(1, …)` at src/lib/read-time.ts:9 for req 3.

## Task 4 — Full verification barrier
`runctl checks`: lint, typecheck, tests, kit-tests and build all green; test count 34 → 36 or more; 0 guard violations.
