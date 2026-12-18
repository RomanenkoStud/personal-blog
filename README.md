# personal-blog

Personal blog built with [Astro](https://astro.build), deployed on [Cloudflare Pages](https://pages.cloudflare.com) with D1 as the database.

## Stack

- **Astro** — static + SSR hybrid
- **Cloudflare Pages / Workers** — hosting and edge runtime
- **D1** — SQLite database at the edge
- **Drizzle ORM** — type-safe queries
- **Tailwind CSS v4** — styling
- **Lit** — web components (search, theme toggle, newsletter)
- **Fuse.js** — client-side search

## Commands

| Command                    | Action                                    |
| :------------------------- | :---------------------------------------- |
| `npm install`              | Install dependencies                      |
| `npm run dev`              | Start local dev server at `localhost:4321` |
| `npm run build`            | Build production site to `./dist/`        |
| `npm run preview`          | Preview build via Wrangler                |
| `npm run deploy`           | Build and deploy to Cloudflare Pages      |
| `npm run db:migrate:local` | Run D1 migrations locally                 |
| `npm run db:seed:local`    | Seed local D1 database                    |

## Self-healing CI

When a CI job fails on a pull request, [`tools/self-heal`](tools/self-heal/README.md) has a Claude agent diagnose the failure and fix it. Code, not the agent, decides which healer runs. It also decides whether a fix gets committed, proposed or only diagnosed.

| Failed job | Route | What happens |
| :--------- | :---- | :----------- |
| `lint` | `lint` | `npm run lint:fix` only, no agent. The fix is committed; whatever remains is diagnosed |
| `unit-tests` | `tests` | Triage, then a fixer scoped to code or to tests. Confident regression fixes are committed; the rest are proposed |
| `build` | `build` | Agent fix, always proposed. `astro.config.*` is off-limits |
| D1 migration on deploy | `migrations` | Fix from a credential-free schema snapshot, shipped as a PR |

- **Wiring:** the `heal` job in [`ci.yml`](.github/workflows/ci.yml) and the migrations job in [`deploy.yml`](.github/workflows/deploy.yml) call the reusable `self-heal*.yml` workflows.
- **Repo config:** [`.github/self-heal/config.yml`](.github/self-heal/config.yml) defines the routes, commands and protected paths. [`.github/self-heal/context.md`](.github/self-heal/context.md) holds the agent's instructions, rules and predefined fixes.
- **On a PR:** reply `/heal apply` to commit a proposal. Reply `/heal reject <reason>` to decline it, or `/heal revert` to undo a committed fix.
- **Outcomes:** each one is recorded in the bot's PR comments. A weekly job (`self-heal-ledger-report.yml`, Mondays) reports them.
- **Pushes that re-run CI:** these need the self-heal GitHub App (`vars.SELF_HEAL_APP_ID`, `secrets.SELF_HEAL_APP_PRIVATE_KEY`).
- **Kit tests:** `node --test tools/self-heal/test/*.test.mjs`.

Policy is read from the default branch, so changes to the kit or its config take effect only after they are merged. For the pipeline, trust model and every config key, see the [kit README](tools/self-heal/README.md).
