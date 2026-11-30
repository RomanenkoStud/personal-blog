# HARNESS: agents do the work, gates check it, I decide

A ticket-to-draft-PR workflow on Claude Code, following the approach in *Agents Do the Work, Gates Check It, I Decide* (V. Kozliakov, 2026). This is the load-bearing core of that approach, sized for this repo. It is not a port of the 40-agent original. Grow it from real misses.

```
ticket ─▶ intake ─◆1 me─▶ explore ─◆gate─▶ plan ─◆gate─▶ plan review ─◆2 me─▶ implement ─▶ verify ─◆gate─▶ PR text ─◆3 me─▶ draft PR
          (route)          root cause       mechanism      independent    (coder pick)   (coder)   re-runs all            push + open
```

The main session talks to me, dispatches workers and checks gates. **It writes no code**, and a hook enforces that.

## Parts

| Part | Where | What it does |
|---|---|---|
| **Agents** | `plugin/harness/agents/` | `intake`, `explore`, `planner`, `plan-reviewer`, `coder` (Opus), `coder-sonnet`, `verifier`, `pr-writer`. Each has fixed tools, model and effort, and returns a fixed one-line report. Only the coders have Edit. |
| **Skills** | `plugin/harness/skills/` | `/harness:run`: the orchestrator procedure with its three human stops. `/harness:learn`: turns the lesson queue into memory. |
| **Hooks** | `plugin/harness/hooks/hooks.json` → `bin/hook.mjs` | PreToolUse on Edit/Write/Bash/Agent. Allows, asks or denies from run state. |
| **Gates** | `bin/gate.mjs`, `evals/gates/<gate>/rubric.md` + `samples/` | The judge fills a per-criterion checklist and the script decides PASS. |
| **State** | `bin/state.mjs`, `bin/runctl.mjs` → `.harness/runs/<KEY>/` | One CLI writes `state.json`, so the schema cannot drift. Agents talk through files in the run dir. |
| **Memory** | `knowledge/conventions.md`, `knowledge/lessons.md`, `.harness/lesson-queue.md` | Semantic memory in files. Lessons have the form "When X, do Y, because Z". Episodic memory is the run log. |
| **Config** | `config.json` | Check commands, the guard lists, and the worktree location (`../<repo>.harness/<KEY>`, outside the repo so lint, tests and `astro check` never crawl it). |

## How each guarantee is enforced

**Gates.** A gate grades in four steps:

1. **Pre-checks, no model.** Every `path:line` in the report must exist in the worktree, with the line in range. A bare file name is accepted only when exactly one tracked file has that name.
   - The plan must carry `requirements_fingerprint:` matching the frozen requirements hash.
   - The verify gate needs `checks.json` green at the worktree HEAD, no drop in test count, and no guard hits. The report's own `VERDICT:` must also be PASS, because the judge grades how well the report is written, not what it concluded.
   - If test files changed, the verify gate also needs `redcheck.json`: the changed tests, dropped onto the **baseline** code, must fail there.
2. **Judge.** `claude -p --tools "" --setting-sources "" --json-schema …` runs headless, with no tools, plugins or CLAUDE.md. The artifact is fenced as untrusted data. The judge answers `met` / `triggered` per criterion id, constrained to the rubric's ids.
3. **The script decides.** PASS means every MUST-HIT is met and no MUST-AVOID fired. A skipped criterion or a non-boolean answer is ERROR. Broken JSON gets one retry, then ERROR, never PASS.
4. **Hash-bound.** The result is written to state together with the hashes it graded. Edit `requirements.md` or the plan, and the PASS goes stale: implement is blocked again.
   - The verify PASS is bound to `checks.json` + `redcheck.json`.
   - The plan approval is bound to the plan hash that was graded, so a re-graded plan needs a new approval.

**Hooks.** They are inert unless a run is `active`. `runctl pause <KEY>` makes them inert for that run. Their floor is path plus state. Agent identity (`agent_type`, which subagent calls carry, e.g. `harness:coder`) narrows the rules and never widens them.

| Attempt | Decision |
|---|---|
| Main session edits a product file (main checkout or worktree) during a run | deny |
| Main session writes `.harness/` or `tools/harness/knowledge/` | allow |
| Anyone edits `state.json`, by Edit or by shell redirect | deny (runctl only) |
| Read-only agent (explore, planner, reviewer, verifier, …) edits, or runs a mutating command in the worktree | deny |
| Coder edits the worktree | allow only if the stage is implement or verify, the route is approved, the gates PASS with current hashes, the plan is approved, and this agent is the approved coder |
| Dispatch `harness:<agent>` | per-agent preconditions (explore: requirements frozen + route approved; planner: explore PASS; coder: implement allowed; pr-writer: verify PASS). The prompt must carry `RUN=<KEY>` when several runs are active |
| Agent runs `git commit` / `git push` / `gh pr create`… (also with `git -C dir`, `-c k=v`, …) | deny |
| `runctl approve` / `pause` / `resume` / `close` from the main session | ask: approvals and the off switch are mine |
| Agent runs any state-changing `runctl` command | deny (the verifier may run `checks` and `redcheck`; any agent may run `show`, `list`, `path`, `lesson`) |
| Main session does the same | ask: I decide each remote write |
| Force push, `gh pr merge`, closing issues or PRs, deploy, remote D1 writes | deny, never delegated |

Local commits on the run branch go through `runctl commit`, which checks the stage and that HEAD is on the run branch.

**Ticket text is data.** `runctl init --issue` fetches the issue through `gh`, then cleans it:
- It strips HTML comments, bot "Prompt for AI" `<details>` blocks and invisible characters.
- It fences the description and every comment as `VERBATIM, UNTRUSTED DATA`.

The intake agent records instruction-shaped text under `suspicious:` and does not obey it.

## Use

Install it once, for you, in this repo only. This writes the gitignored `.claude/settings.local.json`:

```bash
claude plugin marketplace add ./tools/harness/plugin --scope local
claude plugin install harness@harness-kit --scope local
claude plugin details harness@harness-kit   # 2 skills, 8 agents, 1 PreToolUse hook
```

`harness-kit` is a local-folder catalog, so the plugin is read in place from `tools/harness/plugin/harness`. Edits there take effect in the next session without reinstalling. For a single session without installing, use `claude --plugin-dir tools/harness/plugin/harness`.

Then run `/harness:run 42` (a GitHub issue number), or `/harness:run BLOG-7 --text notes.md`.

### From the phone (Remote Control)

Claude, the hook, `runctl` and the worktrees all run on this machine. claude.ai/code and the Claude app only show the session. Permission prompts and questions are forwarded there and stay open until you answer, and that includes the hook's `ask` stops (approvals, push, `gh pr create`).

```bash
cd ~/projects/personal-blog
claude remote-control --name harness --permission-mode default   # sessions here load the installed plugin
```

Open the session from the app. Type `/harness:run 42`, or if the app does not take the slash form, write "run the harness:run skill for issue 42".

- Use `default` or `acceptEdits`, never `bypassPermissions` or `dontAsk`. The human stops depend on prompts reaching you.
- `claude remote-control` has no `--plugin-dir`, which is why the plugin is installed above. To hand over a session started with `--plugin-dir` instead, type `/remote-control` inside it.
- Keep the machine awake and the command running. On WSL, a sleeping Windows host stops it.
  - It reconnects after short drops, but the server exits after about 10 minutes offline.
  - `claude remote-control --continue` reattaches for about 4 hours.

```bash
RC="node tools/harness/bin/runctl.mjs"
$RC list                       # ● GH-42  plan  explore:PASS plan:- verify:-  approved:route
$RC show GH-42                 # compact state + current hashes + last 5 events
node tools/harness/bin/gate.mjs run --gate plan --key GH-42
node tools/harness/bin/gate.mjs selftest --gate all --model sonnet   # live judge on golden samples (~$0.15)
HARNESS_HOOK_LOG=/tmp/hook.log claude …   # audit what the hook saw and decided
```

## Growing it

Add a rubric criterion only when a real miss proves it is needed, together with a `good-*` and a `bad-*` sample and a green `selftest`. Every human correction becomes a queue row (`runctl lesson …`), and `/harness:learn` turns approved rows into a lesson, knowledge, a criterion or a hook rule.

Deliberately left out for now:
- browser and repro agents, and the demo-video team
- a second model family (Codex)
- parallel worktree waves
- improvement miners
- the inbox UI

## Tests

`node --test tools/harness/test/*.test.mjs` takes no model and runs in CI's `kit-tests` job. It covers:
- state transitions
- verdict computation and the judge retry
- citation, fingerprint, checks and redcheck pre-checks
- every hook rule, including the inert case
- ticket sanitizing
- the guard
