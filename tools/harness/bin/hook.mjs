#!/usr/bin/env node
// PreToolUse hook: prompts ask, code enforces. Reads run state and allows, asks or denies each
// Edit/Write/Bash/Agent call. Inert unless a harness run is active (status "active"), so ordinary
// sessions are untouched; `runctl pause <KEY>` turns it off for a run.
//
// The floor is path + state (main checkout vs run worktree, gated on state.json). Agent identity
// (`agent_type`, present only inside subagents) narrows it further, never widens it.
import { readFileSync, realpathSync, existsSync, appendFileSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep, dirname, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeRuns, canDispatch, canImplement, currentHashes } from './state.mjs';

export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
export const SPAWN_TOOLS = new Set(['Agent', 'Task']);
export const CODERS = new Set(['coder', 'coder-sonnet']);
const MAIN_WRITABLE = ['.harness/', 'tools/harness/knowledge/'];

const real = (p) => {
  // Resolve symlinks of the longest existing prefix, so ../ and links can't escape the check.
  let cur = resolve(p);
  const tail = [];
  while (!existsSync(cur) && dirname(cur) !== cur) {
    tail.unshift(basename(cur));
    cur = dirname(cur);
  }
  try {
    return join(realpathSync(cur), ...tail);
  } catch {
    return resolve(p);
  }
};
const inside = (p, dir) => {
  if (!dir) return false;
  const r = relative(real(dir), real(p));
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};
/** "harness:coder" → "coder"; main session → "". */
export const agentName = (payload) => (payload.agent_type ? String(payload.agent_type).split(':').pop() : '');
const isSubagent = (payload) => !!(payload.agent_id || payload.agent_type);

const allow = () => ({ decision: 'allow' });
const deny = (reason) => ({ decision: 'deny', reason: `harness: ${reason}` });
const ask = (reason) => ({ decision: 'ask', reason: `harness: ${reason}` });

// ── Bash classification (heuristic; tools frontmatter is the first line of defence) ──

const NEVER = [
  [/\bgit\s+push\b[^;&|]*\s(--force\b|-f\b|--force-with-lease\b)/, 'force push is never delegated'],
  [/\bgh\s+pr\s+merge\b/, 'merging is never delegated'],
  [/\bgh\s+(issue|pr)\s+close\b/, 'closing tickets/PRs is never delegated'],
  [/\b(wrangler\s+(pages\s+)?deploy|npm\s+run\s+deploy)\b/, 'deploy is never delegated'],
  [/\b(d1\s+\S+.*--remote|db:\w+:remote)\b/, 'remote database writes are never delegated'],
];
const REMOTE = /\b(git\s+push|gh\s+pr\s+(create|comment|edit|review)|gh\s+issue\s+(comment|edit|create)|gh\s+api\b[^;&|]*-X\s*(POST|PATCH|PUT|DELETE))\b/;
const COMMIT = /\bgit\s+(commit|merge|rebase|cherry-pick|reset\s+--hard|tag)\b/;
const MUTATE = /(\bsed\s+(-[a-zA-Z]*i|--in-place)|\btee\b|\b(rm|mv|cp|touch|mkdir|truncate|chmod|patch)\s|\bgit\s+(apply|checkout|restore|stash|switch|clean|add)\b|\bnpm\s+(i|install|ci|uninstall)\b|\bnpx\s+(eslint|prettier)\b[^;&|]*--(fix|write)\b|\bperl\s+-[a-z]*i)/;
const REDIRECT = /(?<![0-9&>])>>?\s*([^\s&|;)]+)/g;

/** Drop git's global options (-C dir, -c k=v, --git-dir, --work-tree, --no-pager, -P) so the subcommand follows `git`. */
export function normalizeGit(cmd) {
  return cmd.replace(/\bgit((?:\s+(?:-C\s+\S+|-c\s+\S+|--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+|--namespace(?:=|\s+)\S+|--no-pager|--no-optional-locks|-P|--bare|--literal-pathspecs))+)(?=\s)/g, 'git');
}

// runctl subcommands: who may run what. Approvals and the off switch are the human's.
const RUNCTL_READ = new Set(['list', 'show', 'path', 'lesson']);
const RUNCTL_VERIFIER = new Set(['checks', 'redcheck']);
const RUNCTL_HUMAN = new Set(['approve', 'pause', 'resume', 'close']);
/** First runctl subcommand in a command line, or null. */
export const runctlCmd = (cmd) => cmd.match(/\brunctl(?:\.mjs)?((?:\s+--\S+(?:\s+[^-\s]\S*)?)*)\s+([a-z]+)/)?.[2] ?? null;

/** Where does this command write? 'none' | 'safe' (only .harness / tmp / /dev/null) | 'product'. */
export function bashWrites(cmd) {
  const targets = [...cmd.matchAll(REDIRECT)].map((m) => m[1]);
  const safeTarget = (t) => t === '/dev/null' || /^&?\d$/.test(t) || /(^|\/)\.harness\//.test(t) || /^\/tmp\//.test(t) || /^\$\{?(TMPDIR|HARNESS_TMP)/.test(t);
  const unsafeRedirect = targets.some((t) => !safeTarget(t));
  if (MUTATE.test(cmd) || unsafeRedirect) {
    // Mutating verbs aimed only at .harness/ (reports) are fine.
    const onlyHarness = /\.harness\//.test(cmd) && !/\b(src|migrations|public|tools|\.github)\//.test(cmd) && !/\bgit\s/.test(cmd);
    return onlyHarness && !unsafeRedirect ? 'safe' : 'product';
  }
  return targets.length ? 'safe' : 'none';
}

// ── decision ───────────────────────────────────────────────────────────────

/**
 * Pure decision. ctx = { root, runs: [state...], hashes: (key) => {requirements, plan} }.
 * Returns {decision: 'allow'|'ask'|'deny', reason?}.
 */
export function decide(payload, ctx) {
  const runs = ctx.runs;
  if (!runs.length) return allow(); // inert outside harness runs
  const tool = payload.tool_name;
  const input = payload.tool_input ?? {};
  const who = agentName(payload);
  const sub = isSubagent(payload);
  const runOf = (p) => runs.find((s) => s.worktree && inside(p, s.worktree));

  if (EDIT_TOOLS.has(tool)) {
    const p = input.file_path ?? input.notebook_path;
    if (!p) return deny('edit without a file path');
    const abs = isAbsolute(p) ? p : resolve(payload.cwd ?? ctx.root, p);
    if (/(^|[\\/])\.harness[\\/]runs[\\/][^\\/]+[\\/]state\.json$/.test(abs))
      return deny('state.json is written only by runctl (one schema owner)');
    const run = runOf(abs);
    if (run) {
      if (!sub) return deny(`main session writes no code; dispatch harness:${run.coder || 'coder'} for ${run.key}`);
      if (!CODERS.has(who)) return deny(`${who || 'this agent'} is read-only; only the approved coding agent edits the worktree`);
      if (run.coder && run.coder !== who) return deny(`approved coder for ${run.key} is ${run.coder}`);
      const v = canImplement(run, ctx.hashes(run.key));
      return v.ok ? allow() : deny(`implement blocked for ${run.key}: ${v.why}`);
    }
    if (inside(abs, ctx.root)) {
      const rel = relative(real(ctx.root), real(abs)).split(sep).join('/');
      if (MAIN_WRITABLE.some((w) => rel.startsWith(w))) return allow();
      return deny(`product edits in the main checkout are blocked while run(s) ${runs.map((r) => r.key).join(', ')} are active; only the human can pause a run`);
    }
    return allow(); // scratch dirs etc.
  }

  if (tool === 'Bash') {
    const cmd = normalizeGit(String(input.command ?? ''));
    const rc = runctlCmd(cmd);
    if (rc) {
      if (sub) {
        if (RUNCTL_READ.has(rc) || (RUNCTL_VERIFIER.has(rc) && who === 'verifier')) return allow();
        return deny(`agents may not run \`runctl ${rc}\`: state changes belong to the main session and approvals to the human`);
      }
      if (RUNCTL_HUMAN.has(rc)) return ask(`\`runctl ${rc}\` is a human decision: confirm it yourself`);
    }
    for (const [re, why] of NEVER) if (re.test(cmd)) return deny(why);
    if (/state\.json/.test(cmd) && bashWrites(cmd) !== 'none' && !/\brunctl(\.mjs)?\b/.test(cmd))
      return deny('state.json is written only by runctl');
    if (REMOTE.test(cmd) || COMMIT.test(cmd)) {
      if (sub) return deny('agents cannot commit, push or write to GitHub; the main session asks the human');
      return ask(REMOTE.test(cmd) ? 'remote write: the human decides each one' : 'commit: the human decides');
    }
    const writes = bashWrites(cmd);
    if (writes !== 'product') return allow();
    const cwd = payload.cwd ?? ctx.root;
    const run = runOf(cwd) ?? runs.find((s) => s.worktree && cmd.includes(s.worktree));
    if (run) {
      if (!sub) return deny(`main session writes no code (mutating command in ${run.key} worktree)`);
      if (!CODERS.has(who)) return deny(`${who || 'this agent'} is read-only`);
      const v = canImplement(run, ctx.hashes(run.key));
      return v.ok ? allow() : deny(`implement blocked for ${run.key}: ${v.why}`);
    }
    if (sub) return deny(CODERS.has(who) ? 'the coder may only modify its run worktree (cd there first)' : `${who || 'this agent'} is read-only`);
    if (inside(cwd, ctx.root)) return ask('this command may modify the main checkout during an active run');
    return allow();
  }

  if (SPAWN_TOOLS.has(tool)) {
    const type = String(input.subagent_type ?? '');
    if (!type.startsWith('harness:')) return allow();
    const name = type.split(':').pop();
    const keyed = String(input.prompt ?? '').match(/\bRUN[=:]\s*([A-Za-z0-9][A-Za-z0-9_-]*)/)?.[1];
    const run = keyed ? runs.find((s) => s.key === keyed) : runs.length === 1 ? runs[0] : null;
    if (!run) return deny(keyed ? `no active run ${keyed}` : 'several runs are active: put "RUN=<KEY>" in the agent prompt');
    const v = canDispatch(run, name, ctx.hashes(run.key));
    return v.ok ? allow() : deny(`cannot dispatch ${name} for ${run.key}: ${v.why}`);
  }

  return allow();
}

export function toHookOutput(d) {
  if (d.decision === 'allow') return '';
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.decision, permissionDecisionReason: d.reason },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    process.exit(0); // not a hook payload; nothing to enforce
  }
  const root = resolve(process.env.CLAUDE_PROJECT_DIR ?? payload.cwd ?? '.');
  let out;
  try {
    const runs = activeRuns(root);
    out = toHookOutput(decide(payload, { root, runs, hashes: (k) => currentHashes(root, k) }));
  } catch (e) {
    // Fail closed only when a run is active; a broken hook must not lock ordinary sessions.
    let active = false;
    try {
      active = activeRuns(root).length > 0;
    } catch {
      /* unreadable state counts as inactive */
    }
    out = active ? toHookOutput(deny(`hook error, failing closed: ${e.message}`)) : '';
  }
  if (process.env.HARNESS_HOOK_LOG) {
    // Opt-in audit trail: what the hook saw and decided (no tool contents beyond the path/command head).
    const i = payload.tool_input ?? {};
    const what = i.file_path ?? i.notebook_path ?? i.subagent_type ?? String(i.command ?? '').slice(0, 120);
    appendFileSync(process.env.HARNESS_HOOK_LOG, JSON.stringify({ at: new Date().toISOString(), tool: payload.tool_name, agent_type: payload.agent_type ?? null, what, out: out ? JSON.parse(out).hookSpecificOutput : 'allow' }) + '\n');
  }
  if (out) process.stdout.write(out);
  process.exit(0);
}
