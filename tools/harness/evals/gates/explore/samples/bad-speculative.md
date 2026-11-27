# SAMPLE-1 — explore findings

VERDICT: HELD

The read time is probably wrong because the constant should be different, and code blocks are likely counted somewhere in the rendering pipeline (src/lib/read-time.ts:5).
It should be easy to fix by changing the number and filtering code. We could also take the chance to rewrite the markdown pipeline to use remark and add a reading-progress bar.
If the existing test gets in the way, it can be skipped for now.
