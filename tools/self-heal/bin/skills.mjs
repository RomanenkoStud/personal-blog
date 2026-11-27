#!/usr/bin/env node
// Fetch third-party method skills at a pinned commit and package ONLY the listed skills as a
// local plugin, so each agent sees exactly the skills its config names, nothing else from a
// pack, and nothing that changed upstream since the pin.
//
//   skills.mjs fetch <config.json> <out-dir>   prints one plugin directory per line
//
// config: agent.skill_sources: [{ repo: owner/name, ref: <40-hex sha>, plugin: <name>, skills: [path, …] }]
// A skill is then invoked as <plugin>:<basename of its path>, e.g. mattpocock-skills:diagnosing-bugs.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const SHA = /^[0-9a-f]{40}$/;
const NAME = /^[a-z0-9][a-z0-9._-]*$/i;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9_./-]+$/;

/** Validate sources; returns a list of problems (empty = ok). Pins must be full commit SHAs. */
export function validateSources(sources = []) {
  const v = [];
  sources.forEach((s, i) => {
    const at = `agent.skill_sources[${i}]`;
    if (!REPO.test(s?.repo ?? '')) v.push(`${at}.repo must be owner/name`);
    if (!SHA.test(s?.ref ?? '')) v.push(`${at}.ref must be a full 40-character commit SHA (branches and tags can move)`);
    if (!NAME.test(s?.plugin ?? '')) v.push(`${at}.plugin must be a plain name`);
    if (!Array.isArray(s?.skills) || s.skills.length === 0) v.push(`${at}.skills must list at least one skill path`);
    for (const p of s?.skills ?? []) if (!SAFE_PATH.test(p)) v.push(`${at}.skills: unsafe path ${p}`);
  });
  return v;
}

export function fetchSources(sources, outDir, { git = (args, cwd) => execFileSync('git', args, { cwd, stdio: 'pipe' }) } = {}) {
  const problems = validateSources(sources);
  if (problems.length) throw new Error(problems.join('; '));
  const dirs = [];
  for (const s of sources) {
    const src = join(outDir, '.src', s.plugin);
    rmSync(src, { recursive: true, force: true });
    mkdirSync(src, { recursive: true });
    git(['init', '-q'], src);
    git(['fetch', '-q', '--depth=1', `https://github.com/${s.repo}.git`, s.ref], src);
    git(['checkout', '-q', 'FETCH_HEAD'], src);
    const head = String(git(['rev-parse', 'HEAD'], src)).trim();
    if (head !== s.ref) throw new Error(`${s.repo}: fetched ${head}, expected ${s.ref}`);
    const plugin = join(outDir, s.plugin);
    rmSync(plugin, { recursive: true, force: true });
    mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
    for (const p of s.skills) {
      const from = join(src, p);
      if (!existsSync(join(from, 'SKILL.md'))) throw new Error(`${s.repo}@${s.ref.slice(0, 7)}: no SKILL.md at ${p}`);
      cpSync(from, join(plugin, 'skills', basename(p)), { recursive: true });
    }
    writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: s.plugin,
      version: `0.0.0-${s.ref.slice(0, 12)}`,
      description: `Pinned subset of ${s.repo}@${s.ref.slice(0, 12)}: ${s.skills.map((p) => basename(p)).join(', ')}`,
    }, null, 2));
    dirs.push(plugin);
  }
  return dirs;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, cfgFile, outDir] = process.argv.slice(2);
  if (cmd !== 'fetch') throw new Error('usage: skills.mjs fetch <config.json> <out-dir>');
  const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
  for (const d of fetchSources(cfg.agent.skill_sources ?? [], outDir)) console.log(d);
}
