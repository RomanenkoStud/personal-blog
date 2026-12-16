import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkWorkerTypes, compareWorkerTypes, WORKER_TYPES_FIX, wranglerTypesArgs } from './check-worker-types.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempTypesFile(content?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'worker-types-check-'));
  dirs.push(dir);
  const file = join(dir, 'worker-configuration.d.ts');
  if (content !== undefined) writeFileSync(file, content);
  return file;
}

describe('worker-types-check', () => {
  it('compareWorkerTypes passes on identical content', () => {
    expect(compareWorkerTypes('a\nb\n', 'a\nb\n').ok).toBe(true);
  });

  it('compareWorkerTypes fails and points at the first differing line', () => {
    const r = compareWorkerTypes('a\nSESSION: KVNamespace;\n', 'a\nSESSIONX: KVNamespace;\n');
    expect(r.ok).toBe(false);
    expect(r.message).toContain('first difference at line 2');
    expect(r.message).toContain(WORKER_TYPES_FIX);
    expect(r.message).toContain('npx wrangler types');
    expect(r.message).toContain('commit worker-configuration.d.ts');
  });

  it('fails without running wrangler when the file does not exist', () => {
    const file = tempTypesFile();
    const r = checkWorkerTypes(file, () => {
      throw new Error('generator must not run');
    });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('does not exist');
    expect(r.message).toContain(`commit ${file}`);
  });

  it('passes when the regenerated temp file is identical', () => {
    const file = tempTypesFile('a\nb\n');
    const seen: string[] = [];
    const r = checkWorkerTypes(file, (f) => {
      seen.push(f);
      writeFileSync(f, 'a\nb\n');
      return { status: 0 };
    });
    expect(r.ok).toBe(true);
    expect(seen).toEqual([file]);
  });

  it('fails when the regenerated temp file differs', () => {
    const file = tempTypesFile('a\nSESSION: KVNamespace;\n');
    const r = checkWorkerTypes(file, (f) => {
      writeFileSync(f, 'a\nSESSIONX: KVNamespace;\n');
      return { status: 0 };
    });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('first difference at line 2');
    expect(r.message).toContain('npx wrangler types');
    expect(r.message).toContain(`commit ${file}`);
  });

  it('fails with the fix when wrangler types exits non-zero', () => {
    const file = tempTypesFile('a\n');
    const r = checkWorkerTypes(file, () => ({ status: 1 }));
    expect(r.ok).toBe(false);
    expect(r.message).toContain('exited with 1');
    expect(r.message).toContain(`commit ${file}`);
  });

  it('regenerates at the given path with the matching wrangler command', () => {
    expect(wranglerTypesArgs('worker-configuration.d.ts', '/repo')).toEqual(['wrangler', 'types']);
    expect(wranglerTypesArgs('/repo/worker-configuration.d.ts', '/repo')).toEqual(['wrangler', 'types']);
    expect(wranglerTypesArgs('types/env.d.ts', '/repo')).toEqual(['wrangler', 'types', 'types/env.d.ts']);
  });
});
