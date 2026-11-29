#!/usr/bin/env node
// Claude Code hooks for every self-heal agent: block bad actions as they happen, and keep an
// audit trail. The prompt asks, the hook blocks, the guard verifies at the end, and only the
// guard is the security boundary: an agent that can edit code and run the test runner can run
// arbitrary code, so these hooks are early, self-correcting feedback rather than containment.
//
//   hook.mjs setup <config.json> <role> <out-dir> [route] [class] [applied.txt]
//       writes <out-dir>/<role>.policy.json and <role>.settings.json, prints the settings path
//       (pass it to claude-code-action's `settings` input)
//   hook.mjs pre  <policy.json>   PreToolUse:  exit 2 + reason on stderr blocks the call
//   hook.mjs post <policy.json>   PostToolUse: append to the audit log
//
// Roles: triage (read-only, writes its verdict), fixer (edits scoped by the triage class),
// judge (read-only, writes its verdict), migrations (edits pending migrations only).
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, relative, resolve as resolvePath, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

/** What each role may write under .heal/, and how far it may edit the repo. */
const ROLES = {
  triage: { outputs: ['.heal/triage.json', '.heal/summary.md'], edit: 'none' },
  fixer: { outputs: ['.heal/result.json', '.heal/summary.md'], edit: 'any' },
  judge: { outputs: ['.heal/verdict.json'], edit: 'none' },
  migrations: { outputs: ['.heal/result.json', '.heal/summary.md'], edit: 'any' },
};
// A triage class narrows the fixer: a code regression is fixed in code, a stale test in tests.
const CLASS_SCOPE = { 'code-regression': 'code', 'stale-test': 'tests' };

export function policyFor(cfg, role, { route = '', cls = '', applied = [], workspace = process.cwd(), dir = '' } = {}) {
  const r = ROLES[role];
  if (!r) throw new Error(`unknown hook role '${role}'`);
  const routeCfg = cfg.routes?.[route];
  const deny = role === 'migrations'
    ? [...(cfg.migrations.protected_paths ?? [])]
    : [...cfg.guard.protected_paths, ...(routeCfg?.protected_paths ?? [])];
  const mdir = (cfg.migrations?.dir ?? 'migrations').replace(/\/$/, '');
  return {
    role,
    route,
    class: cls,
    workspace,
    outputs: r.outputs,
    edit: role === 'fixer' ? (CLASS_SCOPE[cls] ?? 'none') : r.edit,
    allow: role === 'migrations' ? [`^${mdir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`] : [],
    deny_exact: role === 'migrations' ? applied.map((n) => `${mdir}/${n}`) : [],
    deny,
    test_patterns: cfg.guard.test_file_patterns,
    forbidden: cfg.guard.forbidden_patterns,
    bash_direct: cfg.agent.base_tools.map((t) => /^Bash\((.+?)(?::\*)?\)$/.exec(t)?.[1]).filter(Boolean),
    max_repeats: cfg.agent.hooks?.max_repeats ?? 3,
    state: dir ? join(dir, `${role}.state.json`) : '',
    audit: dir ? join(dir, 'audit.jsonl') : '',
  };
}

const any = (pats, s) => (pats ?? []).find((p) => new RegExp(p).test(s));

function addedText(tool, input) {
  if (tool === 'Write') return input.content ?? '';
  if (tool === 'Edit') return input.new_string ?? '';
  if (tool === 'MultiEdit') return (input.edits ?? []).map((e) => e.new_string ?? '').join('\n');
  if (tool === 'NotebookEdit') return input.new_source ?? '';
  return '';
}

/**
 * Decide one tool call. Pure: returns { allow, reason, state } and never touches disk.
 * state = { last: <bash command>, repeats: n } — the circuit breaker.
 */
export function evaluate(policy, event, state = {}) {
  const tool = event.tool_name;
  const input = event.tool_input ?? {};
  const deny = (reason) => ({ allow: false, reason: `self-heal ${policy.role} hook: ${reason}`, state });

  if (EDIT_TOOLS.includes(tool)) {
    const target = input.file_path ?? input.notebook_path ?? '';
    const abs = isAbsolute(target) ? target : resolvePath(event.cwd ?? policy.workspace, target);
    const rel = relative(policy.workspace, abs).split('\\').join('/');
    const next = { ...state, last: '', repeats: 0 }; // an edit resets the circuit breaker
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return deny(`${target} is outside the repository`);
    if (policy.outputs.includes(rel)) return { allow: true, reason: '', state: next };
    if (/^(\.heal|\.self-heal-policy|\.git|\.claude-pr)(\/|$)/.test(rel))
      return deny(`${rel} is not yours to write; your outputs are ${policy.outputs.join(', ')}`);
    if (policy.edit === 'none')
      return deny(`the ${policy.role} does not edit the repository; write only ${policy.outputs.join(', ')}`);
    const hit = any(policy.deny, rel);
    if (hit) return deny(`${rel} is a protected path (${hit}); if the fix needs it, classify environment and explain`);
    if (policy.deny_exact.includes(rel)) return deny(`${rel} is already applied in production; add a new migration instead`);
    if (policy.allow.length && !any(policy.allow, rel)) return deny(`${rel} is outside the paths you may edit (${policy.allow.join(', ')})`);
    const isTest = Boolean(any(policy.test_patterns, rel));
    if (policy.edit === 'code' && isTest)
      return deny(`${rel} is a test, and this is a code-regression: fix the code, never the test`);
    if (policy.edit === 'tests' && !isTest)
      return deny(`${rel} is not a test, and this is a stale-test: update the test's expectation only`);
    const pat = any(policy.forbidden, addedText(tool, input));
    if (pat) return deny(`the new text matches /${pat}/ (a way to fake a green check)`);
    return { allow: true, reason: '', state: next };
  }

  if (tool === 'Bash') {
    const cmd = String(input.command ?? '').trim();
    const repeats = cmd === state.last ? (state.repeats ?? 0) + 1 : 1;
    const next = { ...state, last: cmd, repeats };
    if (repeats > policy.max_repeats)
      return { ...deny(`you ran \`${cmd.slice(0, 80)}\` ${repeats - 1} times in a row without changing anything; change your approach, or write your result and stop`), state: next };
    return { allow: true, reason: '', state: next };
  }
  return { allow: true, reason: '', state };
}

function readJson(file, fallback) {
  try {
    return file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback;
  } catch {
    return fallback;
  }
}

function audit(policy, entry) {
  if (!policy.audit) return;
  try {
    appendFileSync(policy.audit, JSON.stringify({ ts: new Date().toISOString(), role: policy.role, ...entry }) + '\n');
  } catch {
    // auditing must never break the agent
  }
}

const summarize = (tool, input = {}) =>
  String(input.file_path ?? input.notebook_path ?? input.command ?? input.pattern ?? input.skill ?? '').slice(0, 300);

export function setup(cfg, role, outDir, { route = '', cls = '', applied = [], workspace = process.cwd() } = {}) {
  mkdirSync(outDir, { recursive: true });
  const policy = policyFor(cfg, role, { route, cls, applied, workspace, dir: outDir });
  const policyFile = join(outDir, `${role}.policy.json`);
  writeFileSync(policyFile, JSON.stringify(policy, null, 2));
  const self = fileURLToPath(import.meta.url);
  const cmd = (phase) => `node '${self}' ${phase} '${policyFile}'`;
  const settings = {
    hooks: {
      PreToolUse: [{ matcher: [...EDIT_TOOLS, 'Bash'].join('|'), hooks: [{ type: 'command', command: cmd('pre') }] }],
      PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd('post') }] }],
    },
    env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  };
  const settingsFile = join(outDir, `${role}.settings.json`);
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  return settingsFile;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [phase, ...args] = process.argv.slice(2);
  if (phase === 'setup') {
    const [cfgFile, role, outDir, route = '', cls = '', appliedFile = ''] = args;
    const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
    const applied = appliedFile && existsSync(appliedFile)
      ? readFileSync(appliedFile, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)
      : [];
    process.stdout.write(setup(cfg, role, outDir, { route, cls, applied }));
  } else {
    const policy = readJson(args[0], null);
    let event = {};
    try {
      event = JSON.parse(readFileSync(0, 'utf8') || '{}');
    } catch {
      // malformed input: fall through with an empty event (allowed, audited)
    }
    if (!policy) {
      // A missing policy must not silently allow edits.
      process.stderr.write('self-heal hook: policy file missing; refusing tool call\n');
      process.exit(2);
    }
    if (phase === 'pre') {
      // Fail CLOSED: any error here (bad regex, odd input, unwritable state) must block the call,
      // because a non-2 exit lets Claude Code proceed.
      try {
        const state = readJson(policy.state, {});
        const { allow, reason, state: next } = evaluate(policy, event, state);
        if (!allow) {
          audit(policy, { event: 'denied', tool: event.tool_name, target: summarize(event.tool_name, event.tool_input), reason });
          process.stderr.write(reason + '\n');
          process.exit(2);
        }
        if (policy.state) writeFileSync(policy.state, JSON.stringify(next));
      } catch (e) {
        process.stderr.write(`self-heal hook: internal error (${String(e?.message ?? e).slice(0, 200)}); refusing tool call\n`);
        process.exit(2);
      }
    } else if (phase === 'post') {
      audit(policy, { event: 'used', tool: event.tool_name, target: summarize(event.tool_name, event.tool_input) });
    }
  }
}
