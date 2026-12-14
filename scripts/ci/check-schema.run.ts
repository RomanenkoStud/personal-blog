import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import * as schema from '@/server/db/schema';
import { declaredShape, diffShapes, formatSchemaReport, migratedShape, readMigrations } from './check-schema';

it('src/server/db/schema.ts matches the database built from migrations/*.sql', () => {
  const dir = fileURLToPath(new URL('../../migrations', import.meta.url));
  const mismatches = diffShapes(declaredShape(schema), migratedShape(readMigrations(dir).map((m) => m.sql)));
  const report = formatSchemaReport(mismatches);
  console.log(report);
  expect(mismatches, report).toEqual([]);
});
