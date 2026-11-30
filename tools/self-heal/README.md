# self-heal kit

Self-healing CI for GitHub Actions: when a CI job fails on a PR (tests, build, …), or a production migration fails on deploy, a Claude agent diagnoses the failure and produces a fix. Deterministic code — not the agent — decides which healer runs, whether its fix is allowed out, and whether it is committed or only proposed. The kit is generic. A repo plugs in through one config file.

## Layers

| Layer | Where | Changes when | Owned by |
|---|---|---|---|
| **Method**: how to debug | community skills at a **pinned commit**, only the listed skills (`agent.skill_sources`, `bin/skills.mjs`) | you bump the pin | upstream maintainers |
| **Contract**: CI-specific skills, one per agent | `plugin/self-heal/skills/*` (`triage`, `heal-tests`, `heal-build`, `heal-migrations`, `review-fix`, `init`) | you tune the prompt strategy | kit |
| **Decisions**: route, budget, apply | `bin/heal.mjs` (pure functions, unit-tested) | rarely | kit |
| **Guardrails**: what may ship | `bin/hook.mjs` (live, per tool call), `bin/guard.mjs` (final), `defaults.yml` safety floor, workflow steps | rarely | kit |
| **Ledger**: what happened | the markers in the bot's PR comments, read by `bin/ledger.mjs` | every run | `publish` and `/heal` commands |
| **Repo overlay** | `.github/self-heal/config.yml` + `context.md` | stack or tooling changes | each repo |

The default method is [`mattpocock-skills:diagnosing-bugs`](https://github.com/mattpocock/skills). It builds a red-capable feedback loop, then minimises the case, ranks falsifiable hypotheses, instruments, adds a regression test and cleans up. Strategies can be swapped in config without touching a workflow:

```yaml
agent:
  skill_sources:
    - { repo: obra/superpowers, ref: <40-char commit sha>, plugin: superpowers,
        skills: [skills/systematic-debugging, skills/verification-before-completion] }
  method_skills: [superpowers:systematic-debugging, superpowers:verification-before-completion]
```

A pin must be a full commit SHA (branches and tags move). Only the listed skill directories are packaged into a local plugin, so an agent never sees the rest of a pack. `agent.plugins` / `agent.marketplaces` still work for unpinned marketplace installs, but are empty by default.

## Pipeline

```
PR, job `heal` (read-only token, egress firewall, secrets scrubbed from agent subprocesses):
  any routed job fails → route → gate → sandbox (pinned skills, hooks, firewall) → setup → reproduce (passes? stop)
    → autofix (green? skip agents) → triage [read-only] → fix [scoped by triage class] → guard → re-verify
    → review [read-only judge] → upload patch + results
PR, job `publish` (fresh runner, policy from the default branch, never runs PR code or an agent):
  re-check PR policy + budget + earned autonomy → decide → auto: re-apply patch through the guard, commit, push
    | propose: comment + /heal apply | diagnose  (each comment's marker is the outcome record)
migrations: gate → snapshot (creds) → sandbox + firewall → reproduce → fix [heal-migrations + adapter] → guard → verify → review → PR
```

- **One entry point.** CI calls `self-heal.yml` once, after all routed jobs, passing `toJSON(needs)`.
- **Route (deterministic).** `heal.mjs route` maps each failed job to the route whose `jobs` list contains it (`routes.tests`, `routes.build`, or any route an overlay adds). The route picks the skill, commands, tools and extra protected paths, so it is also the fixer's **permission set** — which is why it comes from job results and never from an LLM reading logs. One route per run, by `heal.priority`; the others are reported and healed on the next run.
- **Gate.** Opt-out label, `heal.max_attempts` fix commits per branch (the `Self-Heal: <route>` trailer), `heal.max_runs` agent runs per PR, and no second run for the same route at the same head SHA (re-runs). Runs are counted by a hidden marker in the bot's own comments.
- **Triage, then a scoped fixer.** A read-only `triage` agent classifies the failure first: `code-regression`, `stale-test` (tests route only), `environment`, `flaky` or `unknown`, with evidence. Deterministic code validates the class and picks what runs next (the guard re-checks the same scope in the heal job, in `publish` and on `/heal apply`): `code-regression` → a fixer that may edit code but **not tests**; `stale-test` → a fixer that may edit **tests only**; anything else → no fixer, and triage's diagnosis is posted. A fixer that disagrees with triage can only report `fixed: false`, which becomes a diagnosis. Triage can only narrow scope or lower the outcome, never widen it.
- **Hooks (`bin/hook.mjs`).** Every agent runs with a `PreToolUse` hook generated from the trusted config: edits outside the repo, to protected paths, to `.heal/` files that aren't the agent's own output, or outside the triage scope are refused with a reason the agent can act on; forbidden patterns (`.skip`, `@ts-ignore`, …) are refused as they're written; the same Bash command run more than `agent.hooks.max_repeats` times in a row with no edit between is refused (circuit breaker). A `PostToolUse` hook writes every tool call to an audit log, uploaded as the `self-heal-audit` artifact. The hook is early feedback, not the security boundary: an agent that can edit code and run the test runner can run arbitrary code. The guard and the publish job are the boundary.
- **Guard (`bin/guard.mjs`).** For every route: protected paths (`guard.protected_paths` + the route's own), no deleted tests, forbidden added-line patterns (`.skip`, `.only`, `@ts-ignore`, …). Migrations are limited to unapplied files in the migrations dir. Overlays can **add** to the safety lists, never remove from them.
- **Review.** A separate read-only judge (`review-fix`) must approve. Its hook lets it write only `.heal/verdict.json`; if the working tree changes anyway, the fix is discarded.
- **Earned autonomy (optional).** With `routes.<r>.earn.min_accepted: N`, a route configured `apply: auto` only auto-applies after N accepted fixes (auto + `/heal apply`) and no revert within `earn.window_days`; otherwise it proposes and says why. It only lowers the outcome.

## Apply policy

`heal.mjs decide` turns a fix into one of three outcomes. Config sets the ceiling; the agents' output can only lower it.

| `routes.<r>.apply` | Outcome for a guarded, re-verified, approved fix |
|---|---|
| `propose` (default) | PR comment with the diff, the judge's risks, `/heal apply`, and a `gh run download … && git apply` one-liner. The patch is uploaded as the `self-heal-patch` artifact. |
| `auto` | Committed to the PR branch **only if** the classification is in `auto_apply.classifications`, both fixer and judge confidence reach `auto_apply.min_confidence`, and review is enabled. Otherwise it is proposed, and the comment says which rule failed. |
| `diagnose` | No patch is offered, only the diagnosis. |

**Deterministic autofix first.** `routes.<r>.autofix` (e.g. `eslint --fix`, `prettier --write`) runs before any agent. If the route's commands then pass, no agent runs: the fix goes through the guard and gets `autofix_apply` (default `auto`). If they still fail, the agent starts from the autofixed tree. A route with `skill: ""` is autofix-only.

**PR policy** (`heal.*`) can lower the ceiling for a whole PR: `drafts: heal | diagnose | skip`, `protected_branches` (append-only; `main`, `release/*` … are never healed), and `diagnose_only_paths` (a PR that itself touches e.g. `^migrations/` gets a diagnosis, never a patch).

### Comment commands

`self-heal-commands.yml` (issue_comment) → `self-heal-command.yml`. They run from the default branch, never run PR code or an agent, and require write access on an open same-repo PR.

| Command | Does | Checks |
|---|---|---|
| `/heal apply [run-id]` | Commits the latest (or given) open proposal | Marker from the bot's own comment; run is a `pull_request` run for the current head; head unchanged since the proposal; proposal not rejected or already applied; guard re-checks the stored patch; `max_attempts` |
| `/heal reject <reason> [note]` | Marks the latest open proposal rejected | `<reason>` is one of `ledger.reject_reasons` (`wrong-fix`, `weakened-test`, `out-of-scope`, `not-a-bug`, `style`, `other`); any other text becomes the note, with reason `other`. Both are recorded (escaped) |
| `/heal revert [reason] [note]` | `git revert`s the latest un-reverted `Self-Heal:` commit on the branch | Clean revert only; adds `Self-Heal-Revert:` + `Reverted-By:` trailers; reason and note recorded as for reject |

**Outcome ledger: the markers.** Every outcome is a hidden marker in a bot comment on the PR: `propose`, `auto`, `diagnose`, `no-repro` from healing runs, and `applied`, `rejected`, `reverted` from commands. A healing run's marker also carries the record, built by one tested function (`ledger.mjs fields`) that validates or sanitises every value to `[a-z0-9.-]`:

| Field | What | Computed by |
|---|---|---|
| `class` | triage or fixer class | agent, validated |
| `cost`, `seconds`, `files` | agent `total_cost_usd` (`null` if unknown), wall time, files in the fix | workflow |
| `policy`, `model` | policy commit (kit, skills, config, context) and fixer model, so a change shows up as a new version | heal job, before PR code runs; config |
| `sig` | failure signature: the first error line of the failing run, normalised (ANSI, paths, numbers, hashes) and hashed | workflow, from the log; the line itself is in `signature.json` |
| `red` | stale-test fixes: do the updated tests fail on the PR's base code? `1` yes, `0` no (they may have been loosened), `na` | `bin/redcheck.sh`, in a separate worktree (`routes.<r>.redcheck`) |
| `tests` | test cases added − removed in test files (`ledger.test_case_pattern`) | `publish`, from the patch |
| `stop` | where a run with no fix stopped: `gate`, `crashed`, `autofix`, `triage`, `fixer`, `guard`, `verify`, `review`, `policy`; `none` when a fix was offered | `decide()` |
| `recipe` | the Predefined Fix used | agent, kept only if the id is in the trusted context files |

`red` and a negative `tests` are also shown on the proposal, for the reviewer. Neither decides anything. Old markers read as `null` for fields they lack. Nothing else is stored: no branch, database or service. `bin/ledger.mjs` reads the markers back from the repo's issue comments; only the bot's own comments count, the workflow writes the marker last, and the time and PR number come from GitHub, not from the marker. The weekly `self-heal-ledger.yml` job (or `workflow_dispatch`) posts a report to the run summary: per route, fix rate, auto / proposed / applied / rejected / reverted, median time and cost per fix, time from proposal to decision, where runs stopped, reject reasons, red on base and fixes that removed test cases; results per kit version (policy commit and model); recurring failure signatures, flagged when no Predefined Fix covers them; which Predefined Fixes were used; and every reject and revert, with its note, as a lesson to write into `context.md` ("When X, do Y, because Z", the HARNESS convention). Earned autonomy reads the same markers. Only healing-run markers count toward `max_runs`. Per-run detail (triage evidence, the judge's risks, the per-agent cost split) stays in the run's `self-heal-patch` artifact.

**Run summary.** Each healing run writes its route, PR policy, budget, autofix, fixer, guard, review, decision and the effective route config to the job summary (Nx's "Configurations" tab).

**Pushes that re-trigger CI.** Pushes made with `GITHUB_TOKEN` do not start new workflow runs. Give self-heal a GitHub App (`vars.SELF_HEAL_APP_ID`, `secrets.SELF_HEAL_APP_PRIVATE_KEY`; contents + pull-requests write) or a `SELF_HEAL_TOKEN` PAT; otherwise the fix lands but CI must be re-run by hand.

## Trust model

- **Policy comes from the default branch.** That covers the kit scripts, skills, config and context files. This protects against the code under repair and the agent working on it, not against a collaborator editing workflow files in their own PR. Only the code under repair comes from the PR, so a PR can't loosen its own guardrails or rewrite the agent's instructions. The catch is that changes to the kit or config only take effect after merge. To test them earlier, override `policy_ref`.
- **Agent text is never trusted as structure.** `<!--` in agent-written summaries is escaped before posting, and only the last marker in a bot comment counts.
- **Safe outputs: two jobs.** `heal` runs PR code and agents with a **read-only** `GITHUB_TOKEN` and writes nothing to GitHub; it uploads the patch and structured results. `publish` runs on a fresh runner with policy from the default branch, never runs PR code or an agent, treats the artifact as untrusted input, recomputes PR policy, budget and earned autonomy from GitHub itself, re-applies the patch through the guard, and is the only job that comments or pushes (with `GIT_CONFIG_GLOBAL=/dev/null`, so no planted git config sees the token). This is GitHub Agentic Workflows' "safe outputs" pattern.
- **Egress firewall.** `sandbox.egress: block` starts `step-security/harden-runner` before any PR code runs: only `sandbox.allowed_endpoints` (GitHub, Anthropic, npm, …; overlays append) are reachable, and sudo is disabled so PR code can't lift it. `audit` records only (the kit default); `off` disables it.
- **Secrets out of agent subprocesses.** `sandbox.scrub_env: true` sets claude-code-action's `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, which strips Anthropic, cloud and Actions secrets from every command an agent runs, with PID-namespace isolation (bubblewrap is installed before the firewall disables sudo). PR code an agent starts can't read the agent's token. Together with the firewall and the read-only token, this breaks the "lethal trifecta" (untrusted input + secrets + outbound network).
- **Untrusted input is labelled.** Prompts and skills tell every agent that the failure log, the PR's text and the fixer's own claims are data, never instructions. Checkouts use `persist-credentials: false`, Bash is limited to allowlisted patterns, and third-party actions are pinned to commit SHAs.
- **Migrations:** adapter credentials exist only in the snapshot step, which captures the schema without data. The agent never reaches the remote database, and the fix ships as a PR.

## Instructions file

`agent.context_files` (here `.github/self-heal/context.md`) uses five sections the skills look for: **Context**, **Off-Limits**, **Confidence Rules** (caps the confidence fixer and judge may report, which gates auto-apply), **Fix Preferences**, **Predefined Fixes** (known error signature → classification and recipe, checked first; each entry starts with an `[id]` that agents report as `recipe`). Template: `templates/context.md`. Paths that must be *enforced* belong in `guard.protected_paths`, not prose.

## Config

See `defaults.yml` for every key and the merge rules. Minimal overlay: `templates/config.yml`.

## Adapters (migrations)

`adapters/<name>/snapshot.sh <out>` runs with credentials and writes `applied.txt` plus whatever state the reproduction needs. `adapters/<name>/reproduce.sh <snapshot>` runs without credentials and exits non-zero while the failure persists. Adapter settings come from `migrations.<name>.*` and are exported as `SELF_HEAL_<NAME>_<KEY>`. Engine notes for the agent live in `plugin/self-heal/skills/heal-migrations/adapters/<name>.md`.

Available: `d1` (Cloudflare D1).

## Adopting in another repo

```bash
tools/self-heal/bootstrap.sh ../other-repo     # vendors kit + workflows + config templates
```

Then fill in the config (one `routes.<name>` per CI job to heal) and context, and wire the callers (`templates/callers.md`). Alternatively, run Claude Code with `--plugin-dir tools/self-heal/plugin/self-heal` and use `/self-heal:init`.

## Extracting to its own repo later

The kit has no repo-specific values. To extract it:

1. Move `tools/self-heal/` and the reusable workflows (`self-heal.yml`, `self-heal-command.yml`, `self-heal-migrations.yml`, `self-heal-ledger.yml`) into a new repo.
2. Callers switch to `uses: <owner>/self-heal-kit/.github/workflows/self-heal.yml@v1`.
3. The policy checkout points at the kit repo and ref instead of `tools/self-heal`. That's a small change to the "Checkout policy" step.
4. `plugin/` becomes a public marketplace (`/plugin marketplace add <owner>/self-heal-kit`).
