import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqliteTable, integer, text } from 'drizzle-orm/sqlite-core';
import * as schema from '@/server/db/schema';
import {
  declaredShape,
  diffShapes,
  formatSchemaReport,
  migratedShape,
  readMigrations,
  SCHEMA_FIX,
} from './check-schema';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
const items = sqliteTable('items', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  note: text('note'),
});
const ITEMS_SQL = 'CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, note TEXT);';

describe('schema-check', () => {
  it('passes when schema.ts and migrations agree', () => {
    expect(diffShapes(declaredShape({ items }), migratedShape([ITEMS_SQL]))).toEqual([]);
    expect(migratedShape([ITEMS_SQL]).has('sqlite_sequence')).toBe(false);
    expect(migratedShape([ITEMS_SQL]).get('items')?.get('id')).toBe(true);
  });

  it('applies migrations in order', () => {
    const shape = migratedShape([
      'CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL);',
      'ALTER TABLE items ADD COLUMN note TEXT;',
    ]);
    expect(diffShapes(declaredShape({ items }), shape)).toEqual([]);
  });

  it('names a column declared in schema.ts but missing after migrations', () => {
    const withSlug = sqliteTable('items', {
      id: integer('id').primaryKey({ autoIncrement: true }),
      title: text('title').notNull(),
      note: text('note'),
      slug: text('slug').notNull(),
    });
    expect(diffShapes(declaredShape({ withSlug }), migratedShape([ITEMS_SQL]))).toEqual([
      'column "items.slug": declared in src/server/db/schema.ts but missing after migrations/',
    ]);
  });

  it('names a column created by migrations but not declared', () => {
    const sql = 'CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, note TEXT, legacy TEXT);';
    expect(diffShapes(declaredShape({ items }), migratedShape([sql]))).toEqual([
      'column "items.legacy": created by migrations/ but not declared in src/server/db/schema.ts',
    ]);
  });

  it('names tables that exist on one side only', () => {
    const declared = declaredShape({ items, extras: sqliteTable('extras', { id: integer('id').primaryKey() }) });
    const migrated = migratedShape([ITEMS_SQL, 'CREATE TABLE orphans (id INTEGER PRIMARY KEY);']);
    expect(diffShapes(declared, migrated)).toEqual([
      'table "extras": declared in src/server/db/schema.ts but not created by migrations/',
      'table "orphans": created by migrations/ but not declared in src/server/db/schema.ts',
    ]);
  });

  it('reports a nullability mismatch', () => {
    const sql = 'CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, note TEXT NOT NULL);';
    expect(diffShapes(declaredShape({ items }), migratedShape([sql]))).toEqual([
      'column "items.note": nullability differs (schema.ts NULL, migrations/ NOT NULL)',
    ]);
  });

  it('fails on the real schema when a migration is missing', () => {
    const sql = readMigrations(MIGRATIONS_DIR)
      .filter((m) => m.file !== '0006_focus_keyword.sql')
      .map((m) => m.sql);
    expect(diffShapes(declaredShape(schema), migratedShape(sql))).toContain(
      'column "posts.focus_keyword": declared in src/server/db/schema.ts but missing after migrations/',
    );
  });

  it('reads only .sql files, sorted by filename', () => {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    expect(readMigrations(MIGRATIONS_DIR).map((m) => m.file)).toEqual(files);
    expect(readMigrations(MIGRATIONS_DIR)[0].sql).toBe(readFileSync(join(MIGRATIONS_DIR, files[0]), 'utf8'));
  });

  it('formatSchemaReport names each mismatch and the fix', () => {
    const m = ['table "a": x', 'column "b.c": y'];
    const report = formatSchemaReport(m);
    expect(report).toContain('schema-check FAILED');
    for (const line of m) expect(report).toContain(line);
    expect(report).toContain(SCHEMA_FIX);
    expect(formatSchemaReport([])).not.toContain('FAILED');
  });
});
