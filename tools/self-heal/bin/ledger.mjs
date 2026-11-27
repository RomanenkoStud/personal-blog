#!/usr/bin/env node
// Outcome ledger, read from storage GitHub already keeps: the hidden marker in every self-heal
// PR comment. Healing runs post `auto | propose | diagnose | no-repro` markers carrying the
// route, class, agent cost, seconds and files changed; /heal commands post `applied | rejected |
// reverted`. Only the bot's own comments count, and the workflow writes the marker last, so
// neither a PR nor agent text can forge a record. Nothing new to store, protect or push.
//
// Input: the repo's issue comments (gh api "repos/<r>/issues/comments?since=…" --paginate --slurp).
//   ledger.mjs records <comments.json>                       → JSON lines
//   ledger.mjs stats   <comments.json> <route> [window-days]
//   ledger.mjs earn    <config.json> <route> <comments.json>  → {ceiling, reason}
//   ledger.mjs report  <comments.json> [window-days]         → markdown
import { existsSync, readFileSync } from 'node:fs';
import { parseMarkers } from './heal.mjs';

export const RUN_EVENTS = ['auto', 'propose', 'diagnose', 'no-repro'];
export const FEEDBACK_EVENTS = ['applied', 'rejected', 'reverted'];

const num = (v) => (v === undefined || v === null || v === '' || v === 'null' || !Number.isFinite(Number(v)) ? null : Number(v));

/** One record per self-heal marker in the bot's comments. */
export function records(comments) {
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
    }));
}

const readComments = (file) => (file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).flat() : []);
const median = (xs) => {
  const s = xs.filter((x) => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Per-route counts over a window. accepted = auto-applied + human-applied fixes. */
export function stats(rs, routeName, windowDays = 90, now = Date.now()) {
  const since = now - windowDays * 86400_000;
  const win = rs.filter((r) => (!routeName || r.route === routeName) && Date.parse(r.ts ?? 0) >= since);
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

export function report(rs, windowDays = 30, now = Date.now()) {
  const routes = [...new Set(rs.map((r) => r.route).filter(Boolean))].sort();
  const rows = [...routes, ''].map((r) => stats(rs, r, windowDays, now));
  return [
    `# Self-heal outcomes: last ${windowDays} days`,
    '',
    `Generated ${new Date(now).toISOString().slice(0, 10)} from the self-heal markers in PR comments.`,
    '',
    '| Route | Runs | Fix offered | Auto | Proposed | Applied | Rejected | Reverted | Median time | Median cost per fix | Total cost |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map((s) => `| ${s.route === 'all' ? '**all**' : `\`${s.route}\``} | ${s.runs} | ${pct(s.fix_rate)} | ${s.auto} | ${s.propose} | ${s.applied} | ${s.rejected} | ${s.reverted} | ${s.median_seconds === null ? '—' : `${Math.round(s.median_seconds)} s`} | ${s.median_cost_usd === null ? '—' : `$${s.median_cost_usd.toFixed(2)}`} | $${s.cost_usd.toFixed(2)}${s.cost_known_runs < s.runs ? ` (${s.cost_known_runs}/${s.runs} known)` : ''} |`),
    '',
    '_Fix offered = auto + proposed, over all runs. Accepted = auto + `/heal apply`. Reverted = `/heal revert` on the PR._',
    '',
  ].join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...a] = process.argv.slice(2);
  const print = (o) => process.stdout.write(typeof o === 'string' ? o : JSON.stringify(o) + '\n');
  if (cmd === 'records') for (const r of records(readComments(a[0]))) print(r);
  else if (cmd === 'stats') print(stats(records(readComments(a[0])), a[1], Number(a[2] ?? 90)));
  else if (cmd === 'earn') print(earn(JSON.parse(readFileSync(a[0], 'utf8')), a[1], records(readComments(a[2]))));
  else if (cmd === 'report') print(report(records(readComments(a[0])), Number(a[1] ?? 30)));
  else throw new Error('usage: ledger.mjs records|stats|earn|report …');
}
