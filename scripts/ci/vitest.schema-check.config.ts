import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Schema-vs-migrations check only. Kept out of vitest.config.ts (npm test) so schema drift
// fails its own CI job and is not routed to the unit-tests healer.
export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  resolve: { alias: { '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
  test: { include: ['scripts/ci/check-schema.run.ts'], environment: 'node' },
});
