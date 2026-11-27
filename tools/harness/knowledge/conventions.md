# personal-blog: conventions (semantic memory, loaded by every HARNESS worker)

- Stack: Astro 6 (SSR on Cloudflare Pages/Workers), D1 via drizzle-orm, Tailwind v4, Lit web components. Node ≥ 22.12.
- Pure logic lives in `src/lib/*.ts`, with a sibling `*.test.ts` (Vitest, node env, no Astro boot). Server code is in `src/server/{repositories,services,db,email}`, and API routes are in `src/pages/api/**`.
- D1 results: affected rows are `result.meta.changes`. drizzle-D1 has **no** `rowsAffected` (a real bug in this repo, fixed in d852a40).
- Gates for "done": `npm run lint`, `npm run typecheck` (wrangler types + strict astro check), `npm test`, `npm run build`. Run the kit tests with `node --test tools/self-heal/test/*.test.mjs tools/harness/test/*.test.mjs`.
- Never edit `.github/`, `tools/self-heal/`, `tools/harness/`, lockfiles or `migrations/` as part of a ticket fix unless the plan explicitly says so and the human approved it. The guard enforces this.
- Commits are conventional (`feat:`, `fix(scope):`, `chore(lint):` …).
