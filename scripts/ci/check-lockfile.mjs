// Lockfile sync check (npm ci semantics). Run: node scripts/ci/check-lockfile.mjs  (needs no node_modules)
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** `npm ci` semantics without installing: npm validates package.json against package-lock.json. */
export const NPM_CI_ARGS = ['ci', '--dry-run', '--ignore-scripts', '--no-audit', '--no-fund'];

export const LOCKFILE_OK = 'lockfile-check: package-lock.json is in sync with package.json';

export const LOCKFILE_FIX = [
  'lockfile-check FAILED: package-lock.json is out of sync with package.json, so `npm ci` refuses to install (npm output above).',
  'How to fix:',
  '  1. Regenerate the lockfile on Linux, like the ubuntu-latest CI runners (use WSL, or from macOS/Windows:',
  '     docker run --rm -it -v "$PWD":/app -w /app node:22 npm install), by running: npm install',
  '  2. Check it: npm ci --dry-run --ignore-scripts',
  '  3. Commit package-lock.json together with package.json.',
].join('\n');

/** @typedef {{ status: number | null, output: string }} NpmResult */

/**
 * Runs `npm ci --dry-run` in cwd. Lower-case `npm_*` variables are dropped so a nested run
 * (e.g. under `npm test`) does not inherit the parent npm script's config.
 * @param {string} cwd
 * @returns {NpmResult}
 */
export function runNpmCi(cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('npm_')));
  const r = spawnSync('npm', NPM_CI_ARGS, { cwd, env, encoding: 'utf8' });
  return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}` };
}

/**
 * @param {string} cwd
 * @param {(cwd: string) => NpmResult} [run]
 * @returns {{ ok: boolean, output: string, message: string }}
 */
export function checkLockfile(cwd, run = runNpmCi) {
  const { status, output } = run(cwd);
  return status === 0 ? { ok: true, output, message: LOCKFILE_OK } : { ok: false, output, message: LOCKFILE_FIX };
}

function main() {
  const r = checkLockfile(process.cwd());
  if (r.ok) {
    console.log(r.message);
    return;
  }
  console.error(r.output);
  console.error(r.message);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
