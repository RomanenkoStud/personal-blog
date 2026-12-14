// Worker types check. Run: node scripts/ci/check-worker-types.mjs [file]   (default: worker-configuration.d.ts)
// Regenerates the file in place with `npx wrangler types` and fails if the bytes changed.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const WORKER_TYPES_FILE = 'worker-configuration.d.ts';

/**
 * wrangler records its command line in the header and appends the path only when it is not the default.
 * @param {string} file
 * @param {string} [cwd]
 * @returns {string[]}
 */
export function wranglerTypesArgs(file, cwd = process.cwd()) {
  return resolve(cwd, file) === resolve(cwd, WORKER_TYPES_FILE) ? ['wrangler', 'types'] : ['wrangler', 'types', file];
}

/** @param {string} file @returns {string} */
export function workerTypesFix(file) {
  return [
    `How to fix: run \`npx ${wranglerTypesArgs(file).join(' ')}\` (for the default file, \`npm run typecheck\` runs it too) and commit ${file}.`,
    'Never hand-edit it: it is generated from wrangler.toml and the installed wrangler/workerd versions, so a wrangler upgrade (e.g. a Dependabot PR) also needs a regenerate + commit.',
  ].join('\n');
}

export const WORKER_TYPES_FIX = workerTypesFix(WORKER_TYPES_FILE);

/**
 * @param {string | null} committed  content before regeneration (null: the file does not exist)
 * @param {string} generated         content after `wrangler types`
 * @param {string} [file]
 * @returns {{ ok: boolean, message: string }}
 */
export function compareWorkerTypes(committed, generated, file = WORKER_TYPES_FILE) {
  if (committed === null) {
    return { ok: false, message: `worker-types-check FAILED: ${file} does not exist (it must be committed).\n${workerTypesFix(file)}` };
  }
  if (committed === generated) {
    return { ok: true, message: `worker-types-check: ${file} matches \`wrangler types\` output` };
  }
  const a = committed.split('\n');
  const b = generated.split('\n');
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return {
    ok: false,
    message: `worker-types-check FAILED: ${file} differs from \`wrangler types\` output (first difference at line ${i + 1}).\n${workerTypesFix(file)}`,
  };
}

/** @typedef {{ status: number | null, error?: Error }} GenerateResult */

/** @param {string} file @returns {GenerateResult} */
export function runWranglerTypes(file) {
  const r = spawnSync('npx', wranglerTypesArgs(file), { stdio: 'inherit' });
  return { status: r.status, error: r.error };
}

/**
 * @param {string} file
 * @param {(file: string) => GenerateResult} [generate]
 * @returns {{ ok: boolean, message: string }}
 */
export function checkWorkerTypes(file, generate = runWranglerTypes) {
  if (!existsSync(file)) return compareWorkerTypes(null, '', file);
  const committed = readFileSync(file, 'utf8');
  const gen = generate(file);
  if (gen.status !== 0) {
    return { ok: false, message: `worker-types-check FAILED: \`npx wrangler types\` exited with ${gen.status ?? String(gen.error)}.\n${workerTypesFix(file)}` };
  }
  return compareWorkerTypes(committed, readFileSync(file, 'utf8'), file);
}

function main() {
  const r = checkWorkerTypes(process.argv[2] ?? WORKER_TYPES_FILE);
  if (r.ok) console.log(r.message);
  else {
    console.error(r.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
