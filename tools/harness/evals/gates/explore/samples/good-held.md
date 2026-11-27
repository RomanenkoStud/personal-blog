# SAMPLE-1 — explore findings

VERDICT: HELD. The ticket's hypothesis (wrong constant, code counted as prose) is correct.

actual_cause: src/lib/read-time.ts:3 and src/lib/read-time.ts:6-8

## Evidence
- VERIFIED src/lib/read-time.ts:3 defines `WORDS_PER_MINUTE = 200`. This violates req 1.
- VERIFIED src/lib/read-time.ts:6-8 renders the whole markdown body with `marked.parse` and counts every word left after stripping tags, so the contents of `<pre><code>` count as prose. This violates req 2. Observed: `calcReadTime('```\n' + 'x '.repeat(400) + '\n```')` returns 2 today.
- VERIFIED src/lib/read-time.ts:9 clamps with `Math.max(1, …)`. Req 3 already holds and must not regress.

## Ruled out
- Stored `read_time` column (src/server/db/schema.ts:12): it only stores the value and computes nothing.
- Rendering pages (src/pages/writing/[slug].astro:54) display `post.readTime` as is, with no math.

## Blast radius
Callers: src/pages/api/admin/posts/index.ts:26 and src/pages/api/admin/posts/[id].ts:52. Both call `calcReadTime(data.body)` on save, so existing posts keep their old value until they are re-saved.

## Done condition
New cases in src/lib/read-time.test.ts fail on the current code: 238 words → 1 min, 239 → 2, a 400-word fenced block alone → 1. All three pass after the fix, and the existing cases at src/lib/read-time.test.ts:5-13 stay unchanged.
