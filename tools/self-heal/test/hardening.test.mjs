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
import { parse, stats, earn, report, mainReverts } from '../bin/ledger.mjs';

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

// ── ledger ──────────────────────────────────────────────────────────────────

const NOW = Date.parse('2026-11-27T12:00:00Z');
const rec = (action, route = 'tests', daysAgo = 1, extra = {}) => ({ v: 1, ts: new Date(NOW - daysAgo * 86400_000).toISOString(), action, route, ...extra });

test('ledger: parse skips junk lines', () => {
  assert.equal(parse('{"action":"auto"}\nnot json\n\n{"x":1}\n').length, 1);
});

test('ledger: stats count accepted fixes, reverts, cost and time within the window', () => {
  const rs = [rec('auto', 'tests', 1, { cost_usd: 0.4, seconds: 100 }), rec('propose', 'tests', 2, { cost_usd: 0.6, seconds: 200 }),
    rec('applied'), rec('diagnose', 'tests', 3, { cost_usd: 0.2, seconds: 50 }), rec('reverted-on-main'), rec('auto', 'tests', 200), rec('auto', 'build')];
  const s = stats(rs, 'tests', 90, NOW);
  assert.equal(s.runs, 3);
  assert.equal(s.accepted, 2);
  assert.equal(s.reverted_on_main, 1);
  assert.equal(s.cost_usd, 1.2);
  assert.equal(s.median_seconds, 100);
  assert.equal(s.median_cost_usd, 0.5);
  assert.ok(Math.abs(s.fix_rate - 2 / 3) < 1e-9);
});

test('earn: auto waits for accepted fixes and drops on any revert; off by default', () => {
  const c = cfg({ routes: { tests: { apply: 'auto', earn: { min_accepted: 2 } } } });
  assert.deepEqual(earn(cfg(), 'tests', [], NOW), { ceiling: 'auto', reason: '' });
  assert.match(earn(c, 'tests', [rec('auto')], NOW).reason, /1\/2 accepted/);
  assert.equal(earn(c, 'tests', [rec('auto'), rec('applied')], NOW).ceiling, 'auto');
  assert.equal(earn(c, 'tests', [rec('auto'), rec('applied'), rec('reverted')], NOW).ceiling, 'propose');
  assert.equal(earn(c, 'tests', [rec('auto'), rec('applied'), rec('reverted', 'tests', 200)], NOW).ceiling, 'auto', 'old reverts age out');
});

test('ledger: report renders a row per route plus a total', () => {
  const md = report([rec('auto', 'tests', 1, { cost_usd: 0.3 }), rec('propose', 'build')], 30, NOW);
  assert.match(md, /\| `build` \|/);
  assert.match(md, /\| `tests` \|/);
  assert.match(md, /\| \*\*all\*\* \| 2 \|/);
});

test('ledger: main-reverts finds reverts of self-heal fix commits, once', () => {
  const fix = 'f'.repeat(40), feat = 'e'.repeat(40), r1 = '1'.repeat(40), r2 = '2'.repeat(40);
  const git = (args) => {
    if (args[0] === 'log' && args[1] !== '-1')
      return `${r1}\0 2026-11-20T00:00:00Z\0Revert "fix: self-heal tests"\n\nThis reverts commit ${fix}.\n\x1e\n${r2}\0 2026-11-21T00:00:00Z\0Revert "feat: x"\n\nThis reverts commit ${feat}.\n\x1e`;
    const target = args.at(-1);
    if (target === fix) return 'fix: self-heal tests (code-regression)\n\nSelf-Heal: tests\nRun: x\n';
    return 'feat: x\n\n* fix: self-heal tests\n\nSelf-Heal: tests\n'; // a squash: not attributable
  };
  const found = mainReverts([], '30 days ago', 'HEAD', git);
  assert.equal(found.length, 1);
  assert.equal(found[0].route, 'tests');
  assert.equal(found[0].target_sha, fix);
  assert.equal(mainReverts(found, '30 days ago', 'HEAD', git).length, 0, 'deduped by revert sha');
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
