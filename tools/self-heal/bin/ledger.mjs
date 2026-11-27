#!/usr/bin/env node
// Cross-PR outcome ledger: one JSON line per self-heal event, kept on a branch only the
// trusted publish/command/ledger jobs write (default `self-heal-ledger`). It is the data for
// earned autonomy, the weekly report, and the numbers nobody else publishes: how often a fix
// is accepted, and how often it is reverted.
//
//   ledger.mjs stats  <ledger.jsonl> <route> [window-days]
//   ledger.mjs earn   <config.json> <route> <ledger.jsonl>      → {ceiling, reason}
//   ledger.mjs report <ledger.jsonl> [window-days]              → markdown
//   ledger.mjs main-reverts <ledger.jsonl> <since> [ref]        → JSON lines of new reverted-on-main records
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

/** Run outcomes a healing run records, and the human/branch feedback that follows them. */
export const RUN_EVENTS = ['auto', 'propose', 'diagnose', 'no-repro'];
export const FEEDBACK_EVENTS = ['applied', 'rejected', 'reverted', 'reverted-on-main'];

export function parse(text = '') {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).flatMap((l) => {
    try {
      const r = JSON.parse(l);
      return r && typeof r === 'object' && typeof r.action === 'string' ? [r] : [];
    } catch {
      return [];
    }
  });
}

const read = (file) => (file && existsSync(file) ? parse(readFileSync(file, 'utf8')) : []);
const median = (xs) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Per-route counts over a window. accepted = auto-applied + human-applied fixes. */
export function stats(records, routeName, windowDays = 90, now = Date.now()) {
  const since = now - windowDays * 86400_000;
  const rs = records.filter((r) => (!routeName || r.route === routeName) && Date.parse(r.ts ?? 0) >= since);
  const n = (a) => rs.filter((r) => r.action === a).length;
  const runs = rs.filter((r) => RUN_EVENTS.includes(r.action));
  const fixes = runs.filter((r) => r.action === 'auto' || r.action === 'propose');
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
    reverted_on_main: n('reverted-on-main'),
    accepted: n('auto') + n('applied'),
    fix_rate: runs.length ? fixes.length / runs.length : null,
    cost_usd: Number(runs.reduce((a, r) => a + (Number(r.cost_usd) || 0), 0).toFixed(2)),
    median_seconds: median(runs.map((r) => Number(r.seconds))),
    median_cost_usd: median(fixes.map((r) => Number(r.cost_usd))),
  };
}

/**
 * Earned autonomy: a route configured `apply: auto` only auto-applies after `earn.min_accepted`
 * accepted fixes and no revert in the window. It can only LOWER the outcome (auto → propose).
 */
export function earn(cfg, routeName, records, now = Date.now()) {
  const e = cfg.routes?.[routeName]?.earn ?? {};
  const min = Number(e.min_accepted ?? 0);
  if (!min) return { ceiling: 'auto', reason: '' };
  const s = stats(records, routeName, Number(e.window_days ?? 90), now);
  const reverts = s.reverted + s.reverted_on_main;
  if (reverts > 0) return { ceiling: 'propose', reason: `earned autonomy: ${reverts} revert(s) of ${routeName} fixes in ${s.window_days} days` };
  if (s.accepted < min) return { ceiling: 'propose', reason: `earned autonomy: ${s.accepted}/${min} accepted ${routeName} fixes so far` };
  return { ceiling: 'auto', reason: '' };
}

const pct = (x) => (x === null ? '—' : `${Math.round(x * 100)}%`);

export function report(records, windowDays = 30, now = Date.now()) {
  const routes = [...new Set(records.map((r) => r.route).filter(Boolean))].sort();
  const rows = [...routes, ''].map((r) => stats(records, r, windowDays, now));
  const lines = [
    `# Self-heal ledger: last ${windowDays} days`,
    '',
    `Generated ${new Date(now).toISOString().slice(0, 10)} from ${records.length} records.`,
    '',
    '| Route | Runs | Fix offered | Auto | Proposed | Applied | Rejected | Reverted (PR / main) | Median time | Median cost per fix | Total cost |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map((s) => `| ${s.route === 'all' ? '**all**' : `\`${s.route}\``} | ${s.runs} | ${pct(s.fix_rate)} | ${s.auto} | ${s.propose} | ${s.applied} | ${s.rejected} | ${s.reverted} / ${s.reverted_on_main} | ${s.median_seconds === null ? '—' : `${Math.round(s.median_seconds)} s`} | ${s.median_cost_usd === null ? '—' : `$${s.median_cost_usd.toFixed(2)}`} | $${s.cost_usd.toFixed(2)} |`),
    '',
    '_Fix offered = auto + proposed, over all runs. Accepted = auto + applied. Reverted on main = a self-heal commit reverted after merge._',
  ];
  return lines.join('\n') + '\n';
}

/**
 * Commits on `ref` since `since` that revert a self-heal fix commit itself (subject `fix: self-heal …`
 * with a `Self-Heal: <route>` trailer). That needs merge or rebase merges: after a squash merge the fix
 * is part of the feature commit, and reverting that commit says nothing about the fix, so it is not
 * counted. Returns records not already in the ledger.
 */
export function mainReverts(records, since, ref = 'HEAD', git = (args) => execFileSync('git', args, { encoding: 'utf8' })) {
  const known = new Set(records.filter((r) => r.action === 'reverted-on-main').map((r) => r.revert_sha));
  const log = git(['log', ref, `--since=${since}`, '--format=%H%x00%cI%x00%B%x1e']);
  const out = [];
  for (const entry of log.split('\x1e')) {
    const [sha, date, body = ''] = entry.replace(/^\n/, '').split('\0');
    if (!sha || known.has(sha)) continue;
    for (const [, target] of body.matchAll(/This reverts commit ([0-9a-f]{40})/g)) {
      let msg;
      try {
        msg = git(['log', '-1', '--format=%B', target]);
      } catch {
        continue;
      }
      const route = /^Self-Heal: ([a-z0-9_-]+)\s*$/m.exec(msg)?.[1];
      if (/^fix: self-heal /.test(msg) && route && route !== 'migrations') {
        out.push({ v: 1, ts: date, action: 'reverted-on-main', route, revert_sha: sha, target_sha: target });
        break;
      }
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...a] = process.argv.slice(2);
  const print = (o) => process.stdout.write(typeof o === 'string' ? o : JSON.stringify(o) + '\n');
  if (cmd === 'stats') print(stats(read(a[0]), a[1], Number(a[2] ?? 90)));
  else if (cmd === 'earn') print(earn(JSON.parse(readFileSync(a[0], 'utf8')), a[1], read(a[2])));
  else if (cmd === 'report') print(report(read(a[0]), Number(a[1] ?? 30)));
  else if (cmd === 'main-reverts') for (const r of mainReverts(read(a[0]), a[1], a[2] ?? 'HEAD')) print(r);
  else throw new Error('usage: ledger.mjs stats|earn|report|main-reverts …');
}
