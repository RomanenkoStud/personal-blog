// Run state: the single schema for .harness/runs/<key>/state.json.
// Pure functions only (plus thin fs helpers at the bottom). runctl.mjs is the only writer;
// hooks and gates read it. Nothing here calls a model.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, readdirSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export const STAGES = ['intake', 'explore', 'plan', 'implement', 'verify', 'pr', 'done'];
export const GATES = ['explore', 'plan', 'verify'];
export const APPROVALS = ['route', 'plan', 'pr'];
export const TRACKS = ['standard', 'small'];
export const CODER_TIERS = ['coder', 'coder-sonnet'];
export const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Gate artifacts, relative to the run dir. The plan gate binds both hashes. */
export const ARTIFACTS = {
  ticket: 'ticket-raw.md',
  packet: 'ticket-packet.md',
  requirements: 'requirements.md',
  explore: 'explore-findings.md',
  plan: 'impl-plan.md',
  planReview: 'plan-review.md',
  checks: 'checks.json',
  redcheck: 'redcheck.json',
  verify: 'verification.md',
  pr: 'pr-draft.md',
};

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
/** The verify PASS binds the script's own check reports, so re-running checks voids it. */
export const checksHash = (checks, red) => sha256(`${checks}\n--redcheck--\n${red}`);

export function newState({ key, track = 'standard', base = 'main', now = new Date().toISOString() }) {
  if (!KEY_RE.test(key)) throw new Error(`bad run key: ${key}`);
  if (!TRACKS.includes(track)) throw new Error(`bad track: ${track} (${TRACKS.join('|')})`);
  return {
    schema: 1,
    key,
    track,
    status: 'active',
    stage: 'intake',
    base,
    branch: `harness/${key}`,
    worktree: '',
    baseline: null,
    hashes: { requirements: '', plan: '' },
    gates: Object.fromEntries(GATES.map((g) => [g, { result: '', at: '', hashes: {} }])),
    approvals: Object.fromEntries(APPROVALS.map((a) => [a, null])),
    coder: '',
    attempts: { explore: 0, plan: 0, verify: 0 },
    created: now,
    updated: now,
    log: [],
  };
}

const stageIdx = (s) => STAGES.indexOf(s);

/** Gates a track must pass before implement. The small track has no plan, but still a verify gate. */
export const requiredBeforeImplement = (track) => (track === 'small' ? [] : ['explore', 'plan']);

/**
 * Is the gate PASS still valid? A PASS is bound to the artifact hashes it graded:
 * edit requirements or the plan afterwards, and it goes stale.
 * `current` = { requirements, plan } hashes of the files on disk now.
 */
export function gateValid(state, gate, current) {
  const g = state.gates[gate];
  if (!g || g.result !== 'PASS') return { ok: false, why: `${gate} gate is ${g?.result || 'not run'}` };
  for (const [k, h] of Object.entries(g.hashes ?? {})) {
    if (h && current[k] !== h) return { ok: false, why: `${gate} PASS is stale: ${k} changed since it was graded` };
  }
  return { ok: true };
}

/** May the coding agent edit the worktree? Code, not the prompt, decides. */
export function canImplement(state, current) {
  if (state.status !== 'active') return { ok: false, why: `run is ${state.status}` };
  if (!['implement', 'verify'].includes(state.stage)) return { ok: false, why: `stage is ${state.stage}, not implement` };
  if (!state.approvals.route) return { ok: false, why: 'route not approved' };
  if (state.hashes.requirements && current.requirements !== state.hashes.requirements)
    return { ok: false, why: 'requirements.md changed after it was frozen' };
  for (const g of requiredBeforeImplement(state.track)) {
    const v = gateValid(state, g, current);
    if (!v.ok) return v;
  }
  if (!state.approvals.plan) return { ok: false, why: 'plan not approved by a human' };
  if (state.track !== 'small' && state.approvals.plan.plan_hash !== state.gates.plan.hashes?.plan)
    return { ok: false, why: 'plan was re-graded after approval: approve it again' };
  return { ok: true };
}

/** Preconditions to dispatch each worker agent. Returns {ok, why}. */
export function canDispatch(state, agent, current) {
  const ok = { ok: true };
  if (state.status !== 'active') return { ok: false, why: `run is ${state.status}` };
  switch (agent) {
    case 'intake':
      return ok;
    case 'explore':
      if (!state.hashes.requirements) return { ok: false, why: 'requirements not frozen (runctl freeze)' };
      if (!state.approvals.route) return { ok: false, why: 'route not approved by a human' };
      return ok;
    case 'planner':
      if (state.track === 'small') return { ok: false, why: 'small track has no plan stage' };
      return gateValid(state, 'explore', current);
    case 'plan-reviewer':
      return gateValid(state, 'plan', current);
    case 'coder':
    case 'coder-sonnet':
      if (state.coder && state.coder !== agent) return { ok: false, why: `approved coder is ${state.coder}, not ${agent}` };
      return canImplement(state, current);
    case 'verifier':
      if (stageIdx(state.stage) < stageIdx('verify')) return { ok: false, why: `stage is ${state.stage}; run checks first` };
      return ok;
    case 'pr-writer': {
      const v = gateValid(state, 'verify', current);
      if (!v.ok) return v;
      return ok;
    }
    default:
      return ok; // unknown/non-harness agents are not this module's business
  }
}

/** Advance to a stage. Only forward one step, or back to an earlier stage (retry). */
export function setStage(state, to, current, now = new Date().toISOString()) {
  if (!STAGES.includes(to)) throw new Error(`bad stage: ${to}`);
  const from = state.stage;
  const fwd = stageIdx(to) - stageIdx(from);
  if (fwd > 1 && !(state.track === 'small' && from === 'explore' && to === 'implement'))
    throw new Error(`cannot skip from ${from} to ${to}`);
  const need = {
    explore: () => canDispatch(state, 'explore', current),
    plan: () => gateValid(state, 'explore', current),
    implement: () => canImplement({ ...state, stage: 'implement' }, current),
    verify: () => ({ ok: !!state.worktree, why: 'no worktree' }),
    pr: () => gateValid(state, 'verify', current),
    done: () => ({ ok: !!state.approvals.pr, why: 'PR not approved by a human' }),
  }[to];
  if (fwd > 0 && need) {
    const v = need();
    if (!v.ok) throw new Error(`cannot enter ${to}: ${v.why}`);
  }
  return log({ ...state, stage: to }, `stage ${from} -> ${to}`, now);
}

export function approve(state, what, note = '', now = new Date().toISOString()) {
  if (!APPROVALS.includes(what)) throw new Error(`bad approval: ${what} (${APPROVALS.join('|')})`);
  const s = structuredClone(state);
  if (what === 'plan') {
    const coder = note.match(/\b(coder-sonnet|coder)\b/)?.[1];
    if (!coder) throw new Error(`plan approval must name the coding agent (${CODER_TIERS.join('|')})`);
    if (s.track !== 'small' && s.gates.plan.result !== 'PASS') throw new Error('plan gate has not passed');
    s.coder = coder;
    s.approvals.plan = { at: now, note, plan_hash: s.gates.plan.hashes?.plan ?? '' };
    return log(s, `approval plan: ${note}`, now);
  }
  if (what === 'pr' && s.gates.verify.result !== 'PASS') throw new Error('verify gate has not passed');
  s.approvals[what] = { at: now, note };
  return log(s, `approval ${what}${note ? `: ${note}` : ''}`, now);
}

export function recordGate(state, gate, result, hashes, now = new Date().toISOString()) {
  if (!GATES.includes(gate)) throw new Error(`bad gate: ${gate}`);
  if (!['PASS', 'FAIL', 'ERROR'].includes(result)) throw new Error(`bad gate result: ${result}`);
  const s = structuredClone(state);
  s.gates[gate] = { result, at: now, hashes };
  s.attempts[gate] = (s.attempts[gate] ?? 0) + 1;
  if (gate === 'plan' && result === 'PASS') s.hashes.plan = hashes.plan;
  return log(s, `gate ${gate} = ${result}`, now);
}

export function log(state, event, now = new Date().toISOString()) {
  return { ...state, updated: now, log: [...state.log, { at: now, event }] };
}

// ── fs helpers ─────────────────────────────────────────────────────────────

export const harnessDir = (root) => join(root, '.harness');
export const runsDir = (root) => join(harnessDir(root), 'runs');
export const runDir = (root, key) => join(runsDir(root), key);

export function readState(root, key) {
  const p = join(runDir(root, key), 'state.json');
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
}

export function writeState(root, state) {
  const dir = runDir(root, state.key);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, 'state.json');
  writeFileSync(`${p}.tmp`, JSON.stringify(state, null, 2) + '\n');
  renameSync(`${p}.tmp`, p);
}

export function activeRuns(root) {
  const dir = runsDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((k) => {
      try {
        return readState(root, k);
      } catch {
        return null;
      }
    })
    .filter((s) => s?.status === 'active');
}

const fileHash = (p) => (existsSync(p) ? sha256(readFileSync(p, 'utf8')) : '');

/** Hashes of the bound artifacts as they are on disk now. */
export function currentHashes(root, key) {
  const d = runDir(root, key);
  const txt = (f) => (existsSync(join(d, f)) ? readFileSync(join(d, f), 'utf8') : '');
  return {
    requirements: fileHash(join(d, ARTIFACTS.requirements)),
    plan: fileHash(join(d, ARTIFACTS.plan)),
    checks: checksHash(txt(ARTIFACTS.checks), txt(ARTIFACTS.redcheck)),
  };
}
