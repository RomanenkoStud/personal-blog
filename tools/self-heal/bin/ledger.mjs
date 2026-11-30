#!/usr/bin/env node
// Outcome ledger, read from storage GitHub already keeps: the hidden marker in every self-heal
// PR comment. Healing runs post `auto | propose | diagnose | no-repro` markers carrying the
// record (fields below); /heal commands post `applied | rejected | reverted`, with a reason code.
// Only the bot's own comments count, and the workflow writes the marker last, so neither a PR
// nor agent text can forge a record. Nothing new to store, protect or push.
//
// Healing-run marker fields (every value is a token: [a-z0-9.-], `none`/`na`/`null` when unknown):
//   class    triage/fixer class          cost     agent total_cost_usd     seconds  wall time
//   files    files in the fix            policy   policy commit (12 hex)   model    fixer model
//   sig      failure signature (12 hex)  red      stale-test: updated tests fail on base? 1|0|na
//   tests    test cases added − removed  stop     stage that ended a run with no fix (none = fix)
//   recipe   Predefined Fix id used (validated against the policy context files)
//
// Input: the repo's issue comments (gh api "repos/<r>/issues/comments?since=…" --paginate --slurp).
//   ledger.mjs records <comments.json>                                  → JSON lines
//   ledger.mjs stats   <comments.json> <route> [window-days]
//   ledger.mjs earn    <config.json> <route> <comments.json>            → {ceiling, reason}
//   ledger.mjs report  <comments.json> [window-days] [context-file…]    → markdown
//   ledger.mjs fields  <config.json> <heal-dir> <context-file…>         → marker fields (env STARTED, POLICY_SHA, STOP)
//   ledger.mjs signature <config.json> <failure.log>                    → {sig, line}
//   ledger.mjs reason  <config.json>                                    → reason=… / note=… (env TEXT)
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parseMarkers, STOPS } from './heal.mjs';

export const RUN_EVENTS = ['auto', 'propose', 'diagnose', 'no-repro'];
export const FEEDBACK_EVENTS = ['applied', 'rejected', 'reverted'];
export const REJECT_REASONS = ['wrong-fix', 'weakened-test', 'out-of-scope', 'not-a-bug', 'style', 'other'];
const SIG_PATTERN = '\\b(error|errors|fail|failed|failure|assertionerror|exception|cannot|unexpected)\\b|✗|×';
const TEST_CASE_PATTERN = '^\\s*(it|test)(\\.each\\b.*?)?\\s*[(`]';

const num = (v) => (v === undefined || v === null || v === '' || v === 'null' || v === 'na' || !Number.isFinite(Number(v)) ? null : Number(v));
/** A marker value: lowercase [a-z0-9.-], never empty (markers are split on spaces and '='). */
export const tok = (v, fallback = 'none', max = 40) => String(v ?? '').toLowerCase().replace(/[^a-z0-9.-]/g, '').slice(0, max) || fallback;
const known = (v) => (v === undefined || v === null || v === '' || v === 'none' || v === 'na' ? null : v);
const oneLine = (s, max = 200) => String(s ?? '').replace(/<!--/g, '&lt;!--').replace(/[\r\n]+/g, ' ').trim().slice(0, max);

// ── fields computed when a marker is written ───────────────────────────────

/**
 * Failure signature: the first error-looking line of the failing run, normalised (no ANSI,
 * workspace paths, numbers or hashes) and hashed, so the same failure groups across PRs.
 * Deterministic: computed from the log by the workflow, never from an agent's wording.
 */
export function signature(log, cfg = {}) {
  const re = new RegExp(cfg.ledger?.signature_pattern || SIG_PATTERN, 'i');
  const line = String(log ?? '')
    .split('\n')
    // eslint-disable-next-line no-control-regex -- stripping ANSI colour codes is the point
    .map((l) => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim())
    .find((l) => l && !l.startsWith('$ ') && !l.startsWith('self-heal:') && re.test(l));
  if (!line) return { sig: 'none', line: '' };
  const norm = line
    .replace(/\/home\/runner\/work\/[^/\s]+\/[^/\s]+\//g, '')
    .replace(/\b[0-9a-f]{7,}\b/gi, 'H')
    .replace(/\d+(\.\d+)?/g, 'N')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .slice(0, 300);
  return { sig: createHash('sha256').update(norm).digest('hex').slice(0, 12), line: norm };
}

/** Predefined Fix ids: `- [id] …` bullets under `## Predefined Fixes` in the context files. */
export function recipeIds(text) {
  const ids = [];
  let inSection = false;
  for (const l of String(text ?? '').split('\n')) {
    if (/^##\s/.test(l)) inSection = /^##\s+Predefined Fixes\b/i.test(l);
    const m = inSection && /^\s*-\s*\[([a-z0-9][a-z0-9-]{0,39})\]/.exec(l);
    if (m) ids.push(m[1]);
  }
  return [...new Set(ids)];
}

/** Test cases added minus removed in test files of a unified diff (null without a patch). */
export function testDelta(patch, cfg = {}) {
  if (!patch) return null;
  const testRe = (cfg.guard?.test_file_patterns ?? []).map((p) => new RegExp(p));
  const caseRe = new RegExp(cfg.ledger?.test_case_pattern || TEST_CASE_PATTERN);
  let file = '';
  let n = 0;
  for (const l of patch.split('\n')) {
    if (l.startsWith('+++ ')) { file = l.replace(/^\+\+\+ (b\/)?/, ''); continue; }
    if (l.startsWith('--- ')) { if (l !== '--- /dev/null') file = l.replace(/^--- (a\/)?/, ''); continue; }
    if (!testRe.some((r) => r.test(file))) continue;
    if (l.startsWith('+') && caseRe.test(l.slice(1))) n++;
    else if (l.startsWith('-') && caseRe.test(l.slice(1))) n--;
  }
  return n;
}

/** `/heal reject|revert <reason> [note]`: the first word is a reason code if it is a known one. */
export function rejectReason(text, cfg = {}) {
  const codes = cfg.ledger?.reject_reasons ?? REJECT_REASONS;
  const t = String(text ?? '').trim();
  const first = (t.split(/\s+/)[0] ?? '').toLowerCase().replace(/[:,.]$/, '');
  if (codes.includes(first)) return { reason: first, note: oneLine(t.slice(t.split(/\s+/)[0].length).replace(/^[\s:—-]+/, '')) };
  return { reason: codes.includes('other') ? 'other' : tok(codes.at(-1)), note: oneLine(t) };
}

/**
 * The record a healing-run marker carries. Every input is untrusted (the heal job's artifact),
 * so each value is validated or sanitised; anything unexpected becomes `none` / `na`.
 */
export function fields({ cfg, result, triage, costs, signals, decision, changed = '', patch = '', policySha = '', contextText = '', started, now = Date.now() / 1000, stop = '' }) {
  const cls = tok(result?.classification || triage?.classification);
  const cost = typeof costs?.total_cost_usd === 'number' && Number.isFinite(costs.total_cost_usd) ? String(Math.round(costs.total_cost_usd * 10000) / 10000) : 'null';
  const seconds = Number.isFinite(Number(started)) && Number(started) > 0 ? Math.max(0, Math.round(now - Number(started))) : 'null';
  const files = String(changed).split('\n').filter(Boolean).length;
  const agentRan = signals?.triage_ran === true && signals?.autofixed !== true;
  const red = signals?.red === true ? '1' : signals?.red === false ? '0' : 'na';
  const delta = testDelta(patch, cfg);
  const ids = recipeIds(contextText);
  const claimed = tok(result?.recipe || triage?.recipe);
  const st = STOPS.includes(stop) ? stop : STOPS.includes(decision?.stop) ? decision.stop : 'none';
  return {
    class: cls,
    cost,
    seconds: String(seconds),
    files: String(files),
    policy: /^[0-9a-f]{40}$/.test(policySha) ? policySha.slice(0, 12) : 'none',
    model: agentRan ? tok(cfg?.agent?.model) : 'none',
    sig: /^[0-9a-f]{12}$/.test(signals?.sig ?? '') ? signals.sig : 'none',
    red,
    tests: delta === null ? 'na' : String(delta),
    stop: st,
    recipe: ids.includes(claimed) ? claimed : 'none',
  };
}

export const fieldString = (f) => Object.entries(f).map(([k, v]) => `${k}=${/^[a-z0-9.-]+$/.test(v) ? v : 'none'}`).join(' ');

// ── reading the ledger back ────────────────────────────────────────────────

/** One record per self-heal marker in the bot's comments. Older markers read as null for newer fields. */
export function records(comments) {
  const bodies = new Map(comments.map((c) => [c?.id, c?.body ?? '']));
  return parseMarkers(comments)
    .filter((m) => [...RUN_EVENTS, ...FEEDBACK_EVENTS].includes(m.action))
    .map((m) => ({
      ts: m.at ?? null,
      pr: m.issue ?? null,
      run: m.run ?? null,
      route: m.route,
      action: m.action,
      classification: m.class ?? null,
      cost_usd: num(m.cost),
      seconds: num(m.seconds),
      files: num(m.files),
      policy: known(m.policy),
      model: known(m.model),
      sig: known(m.sig),
      red: m.red === '1' ? true : m.red === '0' ? false : null,
      tests: num(m.tests),
      stop: known(m.stop),
      recipe: known(m.recipe),
      reason: FEEDBACK_EVENTS.includes(m.action) && m.action !== 'applied' ? known(m.reason) ?? 'other' : null,
      // The human's note, as the bot quoted it (`Note: …` line); only for feedback events.
      note: FEEDBACK_EVENTS.includes(m.action) ? oneLine(/^Note: (.*)$/m.exec(bodies.get(m.id) ?? '')?.[1] ?? '') || null : null,
    }));
}

const readComments = (file) => (file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).flat() : []);
const median = (xs) => {
  const s = xs.filter((x) => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const inWindow = (rs, windowDays, now) => rs.filter((r) => Date.parse(r.ts ?? 0) >= now - windowDays * 86400_000);
const tally = (xs) => xs.reduce((t, x) => ({ ...t, [x]: (t[x] ?? 0) + 1 }), {});

/** Hours from each proposal to the human's apply/reject of it (joined by run). */
function decisionHours(rs) {
  const proposed = new Map(rs.filter((r) => r.action === 'propose' && r.run).map((r) => [r.run, Date.parse(r.ts)]));
  return rs
    .filter((r) => ['applied', 'rejected'].includes(r.action) && proposed.has(r.run))
    .map((r) => (Date.parse(r.ts) - proposed.get(r.run)) / 3600_000)
    .filter((h) => Number.isFinite(h) && h >= 0);
}

/** Per-route counts over a window. accepted = auto-applied + human-applied fixes. */
export function stats(rs, routeName, windowDays = 90, now = Date.now()) {
  const win = inWindow(rs, windowDays, now).filter((r) => !routeName || r.route === routeName);
  const n = (a) => win.filter((r) => r.action === a).length;
  const runs = win.filter((r) => RUN_EVENTS.includes(r.action));
  const fixes = runs.filter((r) => r.action === 'auto' || r.action === 'propose');
  const costs = runs.map((r) => r.cost_usd);
  return {
    route: routeName || 'all',
    window_days: windowDays,
    runs: runs.length,
    auto: n('auto'),
    propose: n('propose'),
    diagnose: n('diagnose'),
    no_repro: n('no-repro'),
    applied: n('applied'),
    rejected: n('rejected'),
    reverted: n('reverted'),
    accepted: n('auto') + n('applied'),
    fix_rate: runs.length ? fixes.length / runs.length : null,
    // Unknown costs (older markers, a crashed agent) are left out rather than counted as $0.
    cost_usd: Number(costs.reduce((a, c) => a + (c ?? 0), 0).toFixed(2)),
    cost_known_runs: costs.filter((c) => c !== null).length,
    median_seconds: median(runs.map((r) => r.seconds)),
    median_cost_usd: median(fixes.map((r) => r.cost_usd)),
    median_decision_hours: median(decisionHours(win)),
    stops: tally(runs.filter((r) => r.action === 'diagnose' && r.stop).map((r) => r.stop)),
    reasons: tally(win.filter((r) => r.reason).map((r) => r.reason)),
    red: { yes: fixes.filter((r) => r.red === true).length, no: fixes.filter((r) => r.red === false).length },
    tests_removed: fixes.filter((r) => r.tests !== null && r.tests < 0).length,
  };
}

/**
 * Earned autonomy: a route configured `apply: auto` only auto-applies after `earn.min_accepted`
 * accepted fixes and no revert in the window. It can only LOWER the outcome (auto → propose).
 */
export function earn(cfg, routeName, rs, now = Date.now()) {
  const e = cfg.routes?.[routeName]?.earn ?? {};
  const min = Number(e.min_accepted ?? 0);
  if (!min) return { ceiling: 'auto', reason: '' };
  const s = stats(rs, routeName, Number(e.window_days ?? 90), now);
  if (s.reverted > 0) return { ceiling: 'propose', reason: `earned autonomy: ${s.reverted} revert(s) of ${routeName} fixes in ${s.window_days} days` };
  if (s.accepted < min) return { ceiling: 'propose', reason: `earned autonomy: ${s.accepted}/${min} accepted ${routeName} fixes so far` };
  return { ceiling: 'auto', reason: '' };
}

const pct = (x) => (x === null ? '—' : `${Math.round(x * 100)}%`);
const code = (s) => `\`${s}\``;
const prs = (xs) => [...new Set(xs.map((r) => r.pr).filter(Boolean))].sort((a, b) => a - b).map((p) => `#${p}`).join(' ');
const hours = (h) => (h === null ? '—' : h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} h`);
const counts = (t) => Object.entries(t).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || '—';

export function report(rs, windowDays = 30, now = Date.now(), { recipes = [] } = {}) {
  const win = inWindow(rs, windowDays, now);
  const runs = win.filter((r) => RUN_EVENTS.includes(r.action));
  const routes = [...new Set(win.map((r) => r.route).filter(Boolean))].sort();
  const rows = [...routes, ''].map((r) => stats(rs, r, windowDays, now));
  const label = (s) => (s.route === 'all' ? '**all**' : code(s.route));
  const fate = (rr) => {
    const t = tally(rr.map((r) => r.action));
    const runIds = new Set(rr.map((r) => r.run));
    for (const f of win.filter((x) => FEEDBACK_EVENTS.includes(x.action) && runIds.has(x.run))) t[f.action] = (t[f.action] ?? 0) + 1;
    return counts(t);
  };
  const out = [
    `# Self-heal outcomes: last ${windowDays} days`,
    '',
    `Generated ${new Date(now).toISOString().slice(0, 10)} from the self-heal markers in PR comments.`,
    '',
    '| Route | Runs | Fix offered | Auto | Proposed | Applied | Rejected | Reverted | Median time | Median cost per fix | Time to decision | Total cost |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map((s) => `| ${label(s)} | ${s.runs} | ${pct(s.fix_rate)} | ${s.auto} | ${s.propose} | ${s.applied} | ${s.rejected} | ${s.reverted} | ${s.median_seconds === null ? '—' : `${Math.round(s.median_seconds)} s`} | ${s.median_cost_usd === null ? '—' : `$${s.median_cost_usd.toFixed(2)}`} | ${hours(s.median_decision_hours)} | $${s.cost_usd.toFixed(2)}${s.cost_known_runs < s.runs ? ` (${s.cost_known_runs}/${s.runs} known)` : ''} |`),
    '',
    '_Fix offered = auto + proposed, over all runs. Accepted = auto + `/heal apply`. Reverted = `/heal revert` on the PR. Time to decision = median from a proposal to its `/heal apply` or `/heal reject`._',
    '',
    '## Where runs without a fix stopped',
    '',
    '| Route | Stopped at | Rejected because | Stale-test fixes red on base | Fixes that removed test cases |',
    '|---|---|---|---|---|',
    ...rows.map((s) => `| ${label(s)} | ${counts(s.stops)} | ${counts(s.reasons)} | ${s.red.yes + s.red.no ? `${s.red.yes}/${s.red.yes + s.red.no}` : '—'} | ${s.tests_removed} |`),
    '',
    '_Red on base: the updated tests fail on the base branch code, so they describe the PR\'s new behaviour; a stale-test fix whose tests also pass on base may have loosened them._',
    '',
  ];

  const versions = new Map();
  for (const r of runs.filter((x) => x.policy)) {
    const k = `${r.route} ${r.policy} ${r.model ?? 'none'}`;
    versions.set(k, [...(versions.get(k) ?? []), r]);
  }
  if (versions.size) {
    out.push('## By kit version', '', 'One row per route, policy commit and fixer model, so a skill, prompt, config or model change shows up as a new row.', '',
      '| Route | Policy | Model | First run | Runs | Fix offered | Outcomes |', '|---|---|---|---|---|---|---|');
    for (const [k, rr] of [...versions].sort((a, b) => Date.parse(a[1][0].ts) - Date.parse(b[1][0].ts))) {
      const [route, policy, model] = k.split(' ');
      const offered = rr.filter((r) => r.action === 'auto' || r.action === 'propose').length;
      out.push(`| ${code(route)} | ${code(policy)} | ${model} | ${String(rr[0].ts).slice(0, 10)} | ${rr.length} | ${pct(offered / rr.length)} | ${fate(rr)} |`);
    }
    out.push('');
  }

  const bySig = new Map();
  for (const r of runs.filter((x) => x.sig)) bySig.set(r.sig, [...(bySig.get(r.sig) ?? []), r]);
  const repeats = [...bySig].filter(([, rr]) => rr.length > 1).sort((a, b) => b[1].length - a[1].length);
  if (repeats.length) {
    out.push('## Recurring failures', '', 'The same failure signature more than once. One without a Predefined Fix is a candidate for one in `context.md`, or for the route\'s deterministic `autofix`.', '',
      '| Signature | Route | Runs | PRs | Outcomes | Predefined Fix |', '|---|---|---|---|---|---|');
    for (const [sig, rr] of repeats)
      out.push(`| ${code(sig)} | ${[...new Set(rr.map((r) => r.route))].map(code).join(' ')} | ${rr.length} | ${prs(rr)} | ${fate(rr)} | ${[...new Set(rr.map((r) => r.recipe).filter(Boolean))].map(code).join(' ') || '**none yet**'} |`);
    out.push('', '_Each run\'s normalised error line is in its `self-heal-patch` artifact (`signature.json`)._', '');
  }

  const used = tally(runs.filter((r) => r.recipe).map((r) => r.recipe));
  if (recipes.length || Object.keys(used).length) {
    out.push('## Predefined Fixes', '', '| Fix | Runs that used it | Outcomes |', '|---|---|---|');
    for (const id of [...new Set([...recipes, ...Object.keys(used)])]) {
      const rr = runs.filter((r) => r.recipe === id);
      out.push(`| ${code(id)} | ${rr.length} | ${rr.length ? fate(rr) : '_unused in this window_'} |`);
    }
    out.push('');
  }

  const lessons = win.filter((r) => r.action === 'rejected' || r.action === 'reverted');
  out.push('## Lessons to write', '');
  if (!lessons.length) out.push('_No rejects or reverts in this window._', '');
  else {
    out.push('Every reject and revert is a human correction. Turn the ones that repeat into a rule in `.github/self-heal/context.md` (Off-Limits, Confidence Rules, Fix Preferences or Predefined Fixes), written as "When X, do Y, because Z".', '');
    for (const r of lessons) out.push(`- [ ] PR #${r.pr ?? '?'} · ${code(r.route)} · ${r.action} (${r.reason ?? 'other'})${r.note ? `: ${r.note.replace(/[|<>`]/g, ' ').replace(/\s+/g, ' ').trim()}` : ''}`);
    out.push('');
  }
  return out.join('\n');
}

const readJson = (f) => {
  try {
    return f && existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
  } catch {
    return null;
  }
};
const readText = (f) => (f && existsSync(f) ? readFileSync(f, 'utf8') : '');

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...a] = process.argv.slice(2);
  const print = (o) => process.stdout.write(typeof o === 'string' ? o : JSON.stringify(o) + '\n');
  if (cmd === 'records') for (const r of records(readComments(a[0]))) print(r);
  else if (cmd === 'stats') print(stats(records(readComments(a[0])), a[1], Number(a[2] ?? 90)));
  else if (cmd === 'earn') print(earn(JSON.parse(readFileSync(a[0], 'utf8')), a[1], records(readComments(a[2]))));
  else if (cmd === 'report') print(report(records(readComments(a[0])), Number(a[1] ?? 30), Date.now(), { recipes: recipeIds(a.slice(2).map(readText).join('\n')) }));
  else if (cmd === 'signature') print(signature(readText(a[1]), JSON.parse(readFileSync(a[0], 'utf8'))));
  else if (cmd === 'reason') {
    const r = rejectReason(process.env.TEXT ?? '', JSON.parse(readFileSync(a[0], 'utf8')));
    print(`reason=${r.reason}\nnote=${r.note}\n`);
  } else if (cmd === 'fields') {
    const [cfgFile, dir, ...ctx] = a;
    print(fieldString(fields({
      cfg: JSON.parse(readFileSync(cfgFile, 'utf8')),
      result: readJson(`${dir}/result.json`),
      triage: readJson(`${dir}/triage.json`),
      costs: readJson(`${dir}/costs.json`),
      signals: readJson(`${dir}/signals.json`),
      decision: readJson(`${dir}/decision.json`),
      changed: readText(`${dir}/changed.txt`),
      patch: readText(`${dir}/fix.patch`),
      contextText: ctx.map(readText).join('\n'),
      policySha: process.env.POLICY_SHA ?? '',
      started: process.env.STARTED,
      stop: process.env.STOP ?? '',
    })) + '\n');
  } else throw new Error('usage: ledger.mjs records|stats|earn|report|fields|signature|reason …');
}
