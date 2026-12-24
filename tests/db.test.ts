import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { openDb } from '../src/server/db.ts';

it('the local database survives a damaged lock file, and replaces a damaged data folder', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'krik-')), dir = path.join(root, 'pg');
  let db = await openDb(null, dir);
  await db.query(`INSERT INTO settings VALUES ('a', '1')`);
  await db.close();

  writeFileSync(path.join(dir, 'postmaster.pid'), '');
  db = await openDb(null, dir);
  expect((await db.query('SELECT value FROM settings')).rows).toEqual([{ value: '1' }]); // nothing lost
  await db.close();

  rmSync(path.join(dir, 'global'), { recursive: true });
  db = await openDb(null, dir);
  expect((await db.query('SELECT * FROM settings')).rows).toEqual([]);
  expect(readdirSync(root).some((f) => f.includes('damaged'))).toBe(true);
  await db.close();
  rmSync(root, { recursive: true });
});
