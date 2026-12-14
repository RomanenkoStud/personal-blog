import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLockfile, LOCKFILE_FIX, LOCKFILE_OK, NPM_CI_ARGS } from './check-lockfile.mjs';

const SCRIPT = fileURLToPath(new URL('./check-lockfile.mjs', import.meta.url));

describe('lockfile-check', () => {
  it('passes when npm ci accepts the lockfile', () => {
    const calls: string[] = [];
    const r = checkLockfile('/repo', (cwd) => {
      calls.push(cwd);
      return { status: 0, output: 'up to date' };
    });
    expect(r).toEqual({ ok: true, output: 'up to date', message: LOCKFILE_OK });
    expect(calls).toEqual(['/repo']);
  });

  it('fails with the Linux fix when npm ci reports drift', () => {
    const r = checkLockfile('/repo', () => ({
      status: 1,
      output:
        'npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.\nnpm error Missing: left-pad@1.3.0 from lock file',
    }));
    expect(r.ok).toBe(false);
    expect(r.message).toBe(LOCKFILE_FIX);
    expect(r.output).toContain('Missing: left-pad@1.3.0');
    expect(LOCKFILE_FIX).toContain('Linux');
    expect(LOCKFILE_FIX).toContain('npm install');
    expect(LOCKFILE_FIX).toContain('package-lock.json');
  });

  it('uses npm ci semantics', () => {
    expect(NPM_CI_ARGS).toEqual(['ci', '--dry-run', '--ignore-scripts', '--no-audit', '--no-fund']);
  });

  it('CLI exits 1 and prints the fix when there is no lockfile', { timeout: 60_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'lockfile-check-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
      const r = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('Linux');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
