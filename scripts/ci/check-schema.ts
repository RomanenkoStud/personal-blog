import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { is } from 'drizzle-orm';
import { SQLiteTable, getTableConfig } from 'drizzle-orm/sqlite-core';

// Schema-vs-migrations check. Run: npx vitest run --config scripts/ci/vitest.schema-check.config.ts

/** table name -> column name -> NOT NULL. Tables, columns and nullability only (no types, no indexes). */
export type Shape = Map<string, Map<string, boolean>>;

export const SCHEMA_FIX = [
  'How to fix: add a NEW migration (npx wrangler d1 migrations create blog-db <name>) so the migrated database matches src/server/db/schema.ts, or correct schema.ts if it is the wrong side.',
  'Never edit an existing migration. Re-run locally: npx vitest run --config scripts/ci/vitest.schema-check.config.ts',
].join('\n');

export function readMigrations(dir: string): { file: string; sql: string }[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((file) => ({ file, sql: readFileSync(join(dir, file), 'utf8') }));
}

export function migratedShape(migrations: string[]): Shape {
  const db = new DatabaseSync(':memory:');
  try {
    for (const sql of migrations) db.exec(sql);
    const shape: Shape = new Map();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    for (const row of tables) {
      const table = String(row.name);
      // sqlite_sequence is created by AUTOINCREMENT
      if (table.startsWith('sqlite_')) continue;
      const cols = db.prepare('SELECT name, "notnull" AS not_null, pk FROM pragma_table_info(?)').all(table);
      // SQLite reports notnull=0 for INTEGER PRIMARY KEY; a PK is treated as NOT NULL
      shape.set(table, new Map(cols.map((c) => [String(c.name), Number(c.not_null) === 1 || Number(c.pk) > 0])));
    }
    return shape;
  } finally {
    db.close();
  }
}

export function declaredShape(schema: object): Shape {
  const shape: Shape = new Map();
  for (const value of Object.values(schema)) {
    if (!is(value, SQLiteTable)) continue;
    const { name, columns } = getTableConfig(value);
    shape.set(name, new Map(columns.map((c) => [c.name, c.notNull || c.primary])));
  }
  return shape;
}

export function diffShapes(declared: Shape, migrated: Shape): string[] {
  const out: string[] = [];
  const tables = [...new Set([...declared.keys(), ...migrated.keys()])].sort();
  for (const t of tables) {
    const d = declared.get(t);
    const m = migrated.get(t);
    if (!m) {
      out.push(`table "${t}": declared in src/server/db/schema.ts but not created by migrations/`);
      continue;
    }
    if (!d) {
      out.push(`table "${t}": created by migrations/ but not declared in src/server/db/schema.ts`);
      continue;
    }
    const cols = [...new Set([...d.keys(), ...m.keys()])].sort();
    for (const c of cols) {
      const dn = d.get(c);
      const mn = m.get(c);
      if (dn === undefined) {
        out.push(`column "${t}.${c}": created by migrations/ but not declared in src/server/db/schema.ts`);
      } else if (mn === undefined) {
        out.push(`column "${t}.${c}": declared in src/server/db/schema.ts but missing after migrations/`);
      } else if (dn !== mn) {
        out.push(
          `column "${t}.${c}": nullability differs (schema.ts ${dn ? 'NOT NULL' : 'NULL'}, migrations/ ${mn ? 'NOT NULL' : 'NULL'})`,
        );
      }
    }
  }
  return out;
}

export function formatSchemaReport(mismatches: string[]): string {
  if (mismatches.length === 0) {
    return 'schema-check: src/server/db/schema.ts matches migrations/*.sql (tables, columns, nullability)';
  }
  return (
    `schema-check FAILED: ${mismatches.length} mismatch(es) between src/server/db/schema.ts and migrations/*.sql:` +
    '\n' +
    mismatches.map((m) => `  - ${m}`).join('\n') +
    '\n' +
    SCHEMA_FIX
  );
}
