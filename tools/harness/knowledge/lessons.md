# HARNESS lessons (approved via /harness:learn)

Format: `- When X, do Y, because Z (incident: KEY)`. Workers read this before they start. A lesson that applied is cited under "Lessons used".

- When a requirement says "no rows affected → 404" on D1, assert on `meta.changes`, because drizzle-D1 has no `rowsAffected` (incident: PR #9).
