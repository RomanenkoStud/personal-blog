// Tests for the agent sandbox: hooks, triage scoping, pinned skills, ledger, earned autonomy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolve, parseYaml } from '../bin/load-config.mjs';
import { decide, triage } from '../bin/heal.mjs';
import { evaluate, policyFor, setup } from '../bin/hook.mjs';
import { validateSources, fetchSources } from '../bin/skills.mjs';
import { records, stats, earn, report, fields, fieldString, signature, recipeIds, testDelta, rejectReason, tok } from '../bin/ledger.mjs';
import { marker } from '../bin/heal.mjs';

const kit = fileURLToPath(new URL('..', import.meta.url));
const defaults = parseYaml(`${kit}/defaults.yml`);
const cfg = (overlay = {}) => resolve(structuredClone(defaults), overlay);
const WS = '/work/repo';
const pol = (role, o = {}) => policyFor(cfg(), role, { workspace: WS, route: 'tests', ...o });
const edit = (file_path, new_string = 'x', tool = 'Edit') => ({ tool_name: tool, cwd: WS, tool_input: { file_path, new_string, content: new_string } });
const bash = (command) => ({ tool_name: 'Bash', cwd: WS, tool_input: { command } });

// ── hooks ───────────────────────────────────────────────────────────────────

test('hook: code-regression fixer edits code, never tests', () => {
  const p = pol('fixer', { cls: 'code-regression' });
  assert.equal(evaluate(p, edit(`${WS}/src/lib/slug.ts`)).allow, true);
  const t = evaluate(p, edit(`${WS}/src/lib/slug.test.ts`));
  assert.equal(t.allow, false);
  assert.match(t.reason, /fix the code, never the test/);
});

test('hook: stale-test fixer edits tests only', () => {
  const p = pol('fixer', { cls: 'stale-test' });
  assert.equal(evaluate(p, edit('src/lib/read-time.test.ts')).allow, true, 'relative paths resolve against cwd');
  assert.match(evaluate(p, edit(`${WS}/src/lib/read-time.ts`)).reason, /update the test's expectation only/);
});

test('hook: a fixer without a fixable class may not edit at all', () => {
  assert.equal(evaluate(pol('fixer', { cls: 'environment' }), edit(`${WS}/src/a.ts`)).allow, false);
  assert.equal(evaluate(pol('fixer'), edit(`${WS}/src/a.ts`)).allow, false);
});

test('hook: protected paths, outside the repo, and kit/scratch dirs are refused', () => {
  const p = pol('fixer', { cls: 'code-regression' });
  for (const f of [`${WS}/package.json`, `${WS}/.github/workflows/ci.yml`, `${WS}/tools/self-heal/bin/guard.mjs`,
    '/etc/passwd', `${WS}/../other/x.ts`, `${WS}/.self-heal-policy/x`, `${WS}/.heal/config.json`, `${WS}/.git/config`]) {
    assert.equal(evaluate(p, edit(f)).allow, false, f);
  }
  assert.equal(evaluate(p, edit(`${WS}/.heal/result.json`)).allow, true, 'own outputs are writable');
});

test('hook: forbidden patterns are blocked as they are written', () => {
  const p = pol('fixer', { cls: 'code-regression' });
  assert.equal(evaluate(p, edit(`${WS}/src/a.ts`, '// @ts-ignore\nfoo()')).allow, false);
  assert.equal(evaluate(p, edit(`${WS}/src/a.ts`, '/* eslint-disable */', 'Write')).allow, false);
  const multi = { tool_name: 'MultiEdit', cwd: WS, tool_input: { file_path: `${WS}/src/a.ts`, edits: [{ new_string: 'ok' }, { new_string: 'it.skip(' }] } };
  assert.equal(evaluate(pol('fixer', { cls: 'stale-test' }), { ...multi, tool_input: { ...multi.tool_input, file_path: `${WS}/src/a.test.ts` } }).allow, false);
});

test('hook: read-only agents write only their own verdict file', () => {
  const judge = pol('judge');
  assert.equal(evaluate(judge, edit(`${WS}/.heal/verdict.json`, '{}', 'Write')).allow, true);
  assert.equal(evaluate(judge, edit(`${WS}/.heal/summary.md`, '', 'Write')).allow, false);
  assert.equal(evaluate(judge, edit(`${WS}/src/a.ts`)).allow, false);
  const tri = pol('triage');
  assert.equal(evaluate(tri, edit(`${WS}/.heal/triage.json`, '{}', 'Write')).allow, true);
  assert.equal(evaluate(tri, edit(`${WS}/.heal/result.json`, '{}', 'Write')).allow, false);
  assert.equal(evaluate(tri, edit(`${WS}/src/a.ts`)).allow, false);
});

test('hook: circuit breaker stops identical commands with no edit between', () => {
  const p = pol('fixer', { cls: 'code-regression' });
  let s = {};
  for (let i = 0; i < 3; i++) {
    const r = evaluate(p, bash('npm run test'), s);
    assert.equal(r.allow, true, `run ${i + 1}`);
    s = r.state;
  }
  const blocked = evaluate(p, bash('npm run test'), s);
  assert.equal(blocked.allow, false);
  assert.match(blocked.reason, /3 times in a row/);
  const afterEdit = evaluate(p, edit(`${WS}/src/a.ts`), blocked.state).state;
  assert.equal(evaluate(p, bash('npm run test'), afterEdit).allow, true, 'an edit resets it');
  assert.equal(evaluate(p, bash('git diff'), s).allow, true, 'a different command is fine');
});

test('hook: migrations fixer edits pending migrations only', () => {
  const p = policyFor(cfg(), 'migrations', { workspace: WS, applied: ['0001_init.sql'] });
  assert.equal(evaluate(p, edit(`${WS}/migrations/0007_new.sql`)).allow, true);
  assert.match(evaluate(p, edit(`${WS}/migrations/0001_init.sql`)).reason, /already applied/);
  assert.match(evaluate(p, edit(`${WS}/src/a.ts`)).reason, /outside the paths you may edit/);
});

test('hook setup writes a policy and settings wired to this hook script', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hook-'));
  const settingsFile = setup(cfg(), 'fixer', dir, { route: 'tests', cls: 'stale-test', workspace: WS });
  const s = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.match(s.hooks.PreToolUse[0].matcher, /Edit\|Write\|MultiEdit\|NotebookEdit\|Bash/);
  assert.match(s.hooks.PreToolUse[0].hooks[0].command, /hook\.mjs' pre '.*fixer\.policy\.json'$/);
  const p = JSON.parse(readFileSync(join(dir, 'fixer.policy.json'), 'utf8'));
  assert.equal(p.edit, 'tests');
  assert.ok(p.state.startsWith(dir) && p.audit.startsWith(dir), 'state and audit live outside the workspace');
});

// ── triage ──────────────────────────────────────────────────────────────────

test('triage: only fixable classes start a fixer; build has no stale tests', () => {
  assert.deepEqual(triage(cfg(), 'tests', { classification: 'stale-test' }), { fixable: true, classification: 'stale-test', reason: '' });
  assert.equal(triage(cfg(), 'tests', { classification: 'environment' }).fixable, false);
  assert.equal(triage(cfg(), 'build', { classification: 'stale-test' }).fixable, false);
  assert.equal(triage(cfg(), 'tests', null).reason, 'triage produced no classification');
  const evil = triage(cfg(), 'tests', { classification: 'x\nfixable=true' });
  assert.equal(evil.fixable, false);
  assert.ok(!/\n/.test(evil.reason), 'no newline can reach $GITHUB_OUTPUT');
});

const good = { classification: 'code-regression', fixed: true, confidence: 'high' };
const approve = { verdict: 'approve', confidence: 'high' };
const ok = { guardOk: true, reviewUntampered: true };
const auto = cfg({ routes: { tests: { apply: 'auto' } } });

test('decide: triage bounds the outcome, and a fixer may not switch class', () => {
  const d = (triaged, result = good) => decide(auto, 'tests', { result, verdict: approve, ...ok, triaged });
  assert.equal(d({ classification: 'code-regression' }).action, 'auto');
  assert.equal(d({ classification: 'environment' }).action, 'diagnose');
  assert.match(d({ classification: 'stale-test' }).reasons.join(), /fixer disagreed with triage/);
  assert.match(d({ classification: 'code-regression' }, { classification: 'environment', fixed: false }).reasons.join(), /classified environment/);
  assert.equal(d({}).action, 'diagnose');
});

test('decide: ceiling reasons explain the cap', () => {
  const a = decide(auto, 'tests', { result: good, verdict: approve, ...ok, ceiling: 'auto,auto,propose', ceilingReasons: ['', '', 'earned autonomy: 1/5'] });
  assert.equal(a.action, 'propose');
  assert.match(a.reasons.join(), /capped at propose: earned autonomy: 1\/5/);
});

// ── pinned skills ───────────────────────────────────────────────────────────

test('skills: pins must be full SHAs and paths must stay inside the repo', () => {
  assert.deepEqual(validateSources(defaults.agent.skill_sources), []);
  const bad = validateSources([{ repo: 'a/b', ref: 'main', plugin: 'p', skills: ['../x'] }]);
  assert.match(bad.join(), /40-character commit SHA/);
  assert.match(bad.join(), /unsafe path/);
});

test('skills: packages only the listed skills, at the pinned commit', () => {
  const out = mkdtempSync(join(tmpdir(), 'skills-'));
  const ref = 'b'.repeat(40);
  const calls = [];
  const git = (args, cwd) => {
    calls.push(args.join(' '));
    if (args[0] === 'rev-parse') return `${ref}\n`;
    if (args[0] === 'checkout') {
      // simulate the fetched tree: one listed skill, one that must not be copied
      for (const s of ['wanted', 'unwanted']) {
        const d = join(cwd, 'skills', s);
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, 'SKILL.md'), `---\nname: ${s}\n---\n`);
      }
    }
    return '';
  };
  const [dir] = fetchSources([{ repo: 'o/r', ref, plugin: 'pack', skills: ['skills/wanted'] }], out, { git });
  assert.ok(calls.some((c) => c.includes(`fetch -q --depth=1 https://github.com/o/r.git ${ref}`)));
  assert.ok(readFileSync(join(dir, 'skills', 'wanted', 'SKILL.md'), 'utf8').includes('wanted'));
  assert.throws(() => readFileSync(join(dir, 'skills', 'unwanted', 'SKILL.md')));
  assert.equal(JSON.parse(readFileSync(join(dir, '.claude-plugin', 'plugin.json'), 'utf8')).name, 'pack');
  assert.throws(() => fetchSources([{ repo: 'o/r', ref, plugin: 'pack', skills: ['skills/wanted'] }], out,
    { git: (a, c) => (a[0] === 'rev-parse' ? 'c'.repeat(40) : git(a, c)) }), /expected/);
});

// ── ledger (markers in the bot's PR comments) ───────────────────────────────

const NOW = Date.parse('2026-11-27T12:00:00Z');
const at = (daysAgo) => new Date(NOW - daysAgo * 86400_000).toISOString();
const cm = (fields, { daysAgo = 1, pr = 7, login = 'github-actions[bot]' } = {}) => ({
  id: Math.random(), user: { login }, created_at: at(daysAgo),
  issue_url: `https://api.github.com/repos/o/r/issues/${pr}`,
  body: `🩹 text\n\n${marker({ head: 'a'.repeat(40), run: 1, ...fields })}`,
});
const rs = (cs) => records(cs);

test('ledger: records come from bot markers only, with time and PR from GitHub', () => {
  const r = rs([
    cm({ route: 'tests', action: 'propose', class: 'stale-test', cost: '0.31', seconds: '142', files: '1' }, { pr: 12 }),
    cm({ route: 'tests', action: 'auto' }, { login: 'mallory' }),          // not the bot
    cm({ route: 'tests', action: 'propose', cost: 'null' }),               // unknown cost
  ]);
  assert.equal(r.length, 2);
  // A marker written before the newer fields existed reads them as null.
  assert.deepEqual(r[0], { ts: at(1), pr: 12, run: '1', route: 'tests', action: 'propose', classification: 'stale-test', cost_usd: 0.31, seconds: 142, files: 1,
    policy: null, model: null, sig: null, red: null, tests: null, stop: null, recipe: null, reason: null, note: null });
  assert.equal(r[1].cost_usd, null);
});

test('ledger: a marker cannot override the time or PR GitHub reports', () => {
  const [r] = rs([cm({ route: 'tests', action: 'auto', at: '2000-01-01', issue: '999' }, { pr: 3 })]);
  assert.equal(r.pr, 3);
  assert.equal(r.ts, at(1));
});

test('ledger: stats count accepted fixes, reverts, cost and time within the window', () => {
  const r = rs([
    cm({ route: 'tests', action: 'auto', cost: '0.4', seconds: '100' }),
    cm({ route: 'tests', action: 'propose', cost: '0.6', seconds: '200' }, { daysAgo: 2 }),
    cm({ route: 'tests', action: 'applied' }),
    cm({ route: 'tests', action: 'diagnose', cost: 'null', seconds: '50' }, { daysAgo: 3 }),
    cm({ route: 'tests', action: 'reverted' }),
    cm({ route: 'tests', action: 'auto' }, { daysAgo: 200 }),
    cm({ route: 'build', action: 'auto' }),
  ]);
  const s = stats(r, 'tests', 90, NOW);
  assert.equal(s.runs, 3);
  assert.equal(s.accepted, 2);
  assert.equal(s.reverted, 1);
  assert.equal(s.cost_usd, 1);
  assert.equal(s.cost_known_runs, 2, 'unknown cost is not counted as $0');
  assert.equal(s.median_seconds, 100);
  assert.equal(s.median_cost_usd, 0.5);
});

test('earn: auto waits for accepted fixes and drops on any revert; off by default', () => {
  const c = cfg({ routes: { tests: { apply: 'auto', earn: { min_accepted: 2 } } } });
  const a = cm({ route: 'tests', action: 'auto' }), ap = cm({ route: 'tests', action: 'applied' });
  assert.deepEqual(earn(cfg(), 'tests', [], NOW), { ceiling: 'auto', reason: '' });
  assert.match(earn(c, 'tests', rs([a]), NOW).reason, /1\/2 accepted/);
  assert.equal(earn(c, 'tests', rs([a, ap]), NOW).ceiling, 'auto');
  assert.equal(earn(c, 'tests', rs([a, ap, cm({ route: 'tests', action: 'reverted' })]), NOW).ceiling, 'propose');
  assert.equal(earn(c, 'tests', rs([a, ap, cm({ route: 'tests', action: 'reverted' }, { daysAgo: 200 })]), NOW).ceiling, 'auto', 'old reverts age out');
});

test('ledger: report renders a row per route plus a total', () => {
  const md = report(rs([cm({ route: 'tests', action: 'auto', cost: '0.3' }), cm({ route: 'build', action: 'propose' })]), 30, NOW);
  assert.match(md, /\| `build` \|/);
  assert.match(md, /\| `tests` \|/);
  assert.match(md, /\| \*\*all\*\* \| 2 \|/);
  assert.match(md, /\(1\/2 known\)/);
});

// ── ledger fields (what a healing-run marker records) ───────────────────────

const PATCH = [
  'diff --git a/src/lib/a.test.ts b/src/lib/a.test.ts',
  '--- a/src/lib/a.test.ts',
  '+++ b/src/lib/a.test.ts',
  "-  it('keeps the old slug', () => {",
  "-  it.each([1, 2])('case %s', () => {",
  "+  it('makes the new slug', () => {",
  "+  // it('not a test, a comment')",
  'diff --git a/src/lib/a.ts b/src/lib/a.ts',
  '--- a/src/lib/a.ts',
  '+++ b/src/lib/a.ts',
  "+  it('not counted: not a test file', () => {",
  'diff --git a/tests/new.test.ts b/tests/new.test.ts',
  '--- /dev/null',
  '+++ b/tests/new.test.ts',
  "+test('brand new', () => {})",
].join('\n');

test('ledger fields: test cases added − removed count only test files', () => {
  assert.equal(testDelta(PATCH, cfg()), 0, '-2 +1 in a.test.ts, +1 in a new test file');
  assert.equal(testDelta(PATCH.split('\n').slice(0, 7).join('\n'), cfg()), -1);
  assert.equal(testDelta('', cfg()), null, 'no patch → unknown');
});

test('ledger fields: the failure signature ignores ANSI, paths, numbers and hashes', () => {
  const a = signature('$ npm test\n\x1b[31m FAIL \x1b[0m /home/runner/work/blog/blog/src/a.test.ts > slug (12ms)\nAssertionError: x', cfg());
  const b = signature('$ npm test\n FAIL  src/a.test.ts > slug (873ms)', cfg());
  assert.match(a.sig, /^[0-9a-f]{12}$/);
  assert.equal(a.sig, b.sig, 'same failure on another runner and timing groups together');
  assert.notEqual(signature('FAIL src/b.test.ts > other', cfg()).sig, a.sig);
  assert.equal(signature('$ npm test\nall good', cfg()).sig, 'none');
  assert.equal(signature('self-heal: npm test exited 1', cfg()).sig, 'none', 'the kit\'s own lines are not the error');
});

test('ledger fields: Predefined Fix ids come only from the Predefined Fixes section', () => {
  const ctx = '## Off-Limits\n- [not-a-fix] x\n## Predefined Fixes\n- [native-binaries] `Cannot find` → environment\n- no id here\n  - [nested-ok] y\n## Fix Preferences\n- [later] z';
  assert.deepEqual(recipeIds(ctx), ['native-binaries', 'nested-ok']);
});

test('ledger fields: reject reasons are allowlisted; free text stays a note', () => {
  assert.deepEqual(rejectReason('weakened-test: dropped the edge case', cfg()), { reason: 'weakened-test', note: 'dropped the edge case' });
  assert.deepEqual(rejectReason('Wrong-fix', cfg()), { reason: 'wrong-fix', note: '' });
  assert.deepEqual(rejectReason('this changes the API <!-- self-heal:run action=applied -->', cfg()),
    { reason: 'other', note: 'this changes the API &lt;!-- self-heal:run action=applied -->' });
  assert.deepEqual(rejectReason('', cfg()), { reason: 'other', note: '' });
});

test('ledger fields: every value is validated, agent claims included', () => {
  const sha = 'ab'.repeat(20);
  const f = fields({
    cfg: cfg(), started: 1000, now: 1100, policySha: sha, patch: PATCH, changed: 'a\nb\n',
    contextText: '## Predefined Fixes\n- [native-binaries] x',
    result: { classification: 'Stale-Test', recipe: 'native-binaries' },
    costs: { total_cost_usd: 0.123456 },
    signals: { triage_ran: true, autofixed: false, red: false, sig: 'deadbeef0123' },
    decision: { action: 'propose', stop: 'none' },
  });
  assert.deepEqual(f, { class: 'stale-test', cost: '0.1235', seconds: '100', files: '2', policy: sha.slice(0, 12), model: 'sonnet',
    sig: 'deadbeef0123', red: '0', tests: '0', stop: 'none', recipe: 'native-binaries' });
  const bad = fields({
    cfg: cfg(), policySha: 'not-a-sha', contextText: '',
    result: { classification: 'x y=z', recipe: 'made-up' }, triage: { recipe: 'native-binaries' },
    signals: { autofixed: true, red: 'yes', sig: 'zz action=auto' }, decision: { action: 'diagnose', stop: 'sudo' },
  });
  assert.equal(bad.class, 'xyz');
  assert.equal(bad.policy, 'none');
  assert.equal(bad.model, 'none', 'no agent ran');
  assert.equal(bad.sig, 'none');
  assert.equal(bad.red, 'na');
  assert.equal(bad.recipe, 'none', 'an id not in the context files is not recorded');
  assert.equal(bad.stop, 'none');
  assert.equal(bad.cost, 'null');
  assert.equal(fields({ cfg: cfg(), decision: { action: 'diagnose', stop: 'review' } }).stop, 'review');
  assert.equal(fields({ cfg: cfg(), decision: { stop: 'review' }, stop: 'none' }).stop, 'none', 'the workflow can override (no-repro)');
  assert.doesNotMatch(fieldString({ a: 'x y', b: 'ok' }), /x y/);
  assert.equal(tok(' A=b c '), 'abc');
});

test('decide: names the stage that stopped a run without a fix', () => {
  const auto = cfg({ routes: { tests: { apply: 'auto' } } });
  const good = { classification: 'code-regression', fixed: true, confidence: 'high' };
  const approve = { verdict: 'approve', confidence: 'high' };
  const base = { result: good, verdict: approve, guardOk: true, reviewUntampered: true, triaged: { classification: 'code-regression' } };
  assert.equal(decide(auto, 'tests', base).stop, 'none');
  assert.equal(decide(auto, 'tests', { ...base, triaged: { classification: 'flaky' } }).stop, 'triage');
  assert.equal(decide(auto, 'tests', { ...base, result: { ...good, fixed: false } }).stop, 'fixer');
  assert.equal(decide(auto, 'tests', { ...base, result: null, fixerFailed: true }).stop, 'fixer');
  assert.equal(decide(auto, 'tests', { ...base, guardOk: false }).stop, 'guard');
  assert.equal(decide(auto, 'tests', { ...base, guardOk: false, guardStage: 'verify' }).stop, 'verify');
  assert.equal(decide(auto, 'tests', { ...base, guardOk: false, guardStage: 'anything' }).stop, 'guard');
  assert.equal(decide(auto, 'tests', { ...base, verdict: { verdict: 'reject' } }).stop, 'review');
  assert.equal(decide(auto, 'tests', { ...base, ceiling: 'diagnose' }).stop, 'policy');
  assert.equal(decide(cfg({ routes: { lint: { jobs: ['lint'], skill: '', commands: ['x'] } } }), 'lint', { result: null, guardOk: true }).stop, 'autofix');
});

test('ledger: report shows stops, reasons, versions, recurring failures, recipes and lessons', () => {
  const P1 = '1'.repeat(12), P2 = '2'.repeat(12), SIG = 'abcabcabcabc';
  const body = (fields, note) => ({ ...cm(fields), body: `🩹 x${note ? `\n\nNote: ${note}` : ''}\n\n${marker({ head: 'a'.repeat(40), ...fields })}` });
  const c = [
    { ...cm({ route: 'tests', action: 'propose', run: 10, policy: P1, model: 'sonnet', sig: SIG, recipe: 'none', red: '0', tests: '-1' }, { daysAgo: 3, pr: 4 }) },
    body({ route: 'tests', action: 'rejected', run: 10, reason: 'weakened-test' }, 'it dropped the empty-string case | <b>'),
    cm({ route: 'tests', action: 'diagnose', run: 11, policy: P2, model: 'sonnet', sig: SIG, stop: 'review' }, { daysAgo: 2, pr: 5 }),
    cm({ route: 'build', action: 'diagnose', run: 12, policy: P2, model: 'sonnet', recipe: 'native-binaries', stop: 'triage' }, { daysAgo: 2, pr: 6 }),
  ];
  const r = rs(c);
  assert.equal(r[1].note, 'it dropped the empty-string case | <b>');
  assert.equal(r[1].reason, 'weakened-test');
  const s = stats(r, 'tests', 30, NOW);
  assert.deepEqual(s.stops, { review: 1 });
  assert.deepEqual(s.reasons, { 'weakened-test': 1 });
  assert.deepEqual(s.red, { yes: 0, no: 1 });
  assert.equal(s.tests_removed, 1);
  assert.ok(s.median_decision_hours > 47 && s.median_decision_hours < 49, 'proposal 3 days ago, rejected 1 day ago');
  const md = report(r, 30, NOW, { recipes: ['native-binaries', 'unused-fix'] });
  assert.match(md, /\| `tests` \| review 1 \| weakened-test 1 \| 0\/1 \| 1 \|/);
  assert.match(md, new RegExp(`\\| \`tests\` \\| \`${P1}\` \\| sonnet \\|`));
  assert.match(md, new RegExp(`\\| \`tests\` \\| \`${P2}\` \\| sonnet \\|`));
  assert.match(md, new RegExp(`\\| \`${SIG}\` \\| \`tests\` \\| 2 \\| #4 #5 \\| .*rejected 1.* \\| \\*\\*none yet\\*\\* \\|`));
  assert.match(md, /\| `native-binaries` \| 1 \|/);
  assert.match(md, /\| `unused-fix` \| 0 \| _unused in this window_ \|/);
  assert.match(md, /- \[ \] PR #7 · `tests` · rejected \(weakened-test\): it dropped the empty-string case b$/m);
  assert.doesNotMatch(md, /<b>/);
  assert.match(report([], 30, NOW), /_No rejects or reverts in this window._/);
});

// ── config ──────────────────────────────────────────────────────────────────

test('config: firewall allowlist is appended, triage tools are read-only', () => {
  const c = cfg({ sandbox: { allowed_endpoints: ['api.cloudflare.com:443'] } });
  assert.ok(c.sandbox.allowed_endpoints.includes('api.anthropic.com:443'));
  assert.ok(c.computed.allowed_endpoints.includes('api.cloudflare.com:443'));
  const tri = c.computed.triage_tools.split(',');
  assert.ok(!tri.includes('Edit') && tri.includes('Write') && tri.includes('Read'));
  assert.equal(c.routes.tests.earn.min_accepted, 0);
});

// ── review fixes: the guard enforces the triage scope; the hook fails closed ──────

import { check } from '../bin/guard.mjs';
import { execFileSync } from 'node:child_process';

test('guard: the triage class bounds the patch (the boundary, not just the hook)', () => {
  const f = (path) => ({ path, status: ' M' });
  assert.match(check('tests', cfg(), [f('src/a.test.ts')], [], [], { cls: 'code-regression' }).join(), /touched test/);
  assert.match(check('tests', cfg(), [f('src/a.ts')], [], [], { cls: 'stale-test' }).join(), /touched non-test/);
  assert.deepEqual(check('tests', cfg(), [f('src/a.ts')], [], [], { cls: 'code-regression' }), []);
  assert.deepEqual(check('tests', cfg(), [f('src/a.ts'), f('src/a.test.ts')], [], []), [], 'no class (autofix): no scope rule');
});

test('hook CLI fails closed on an internal error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hookcli-'));
  const policyFile = join(dir, 'bad.policy.json');
  writeFileSync(policyFile, JSON.stringify({ ...pol('fixer', { cls: 'code-regression' }), deny: ['('] })); // invalid regex
  let status = 0, stderr = '';
  try {
    execFileSync('node', [fileURLToPath(new URL('../bin/hook.mjs', import.meta.url)), 'pre', policyFile],
      { input: JSON.stringify(edit(`${WS}/src/a.ts`)), stdio: 'pipe' });
  } catch (e) {
    status = e.status;
    stderr = String(e.stderr);
  }
  assert.equal(status, 2);
  assert.match(stderr, /internal error/);
});
