import pg from 'pg';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

export interface Queryable { query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> }
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, value text NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS matches (
  id text PRIMARY KEY,
  title text NOT NULL,
  venue text NOT NULL,
  overs integer NOT NULL,
  teams jsonb NOT NULL,
  loops boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming','live','completed')),
  state jsonb NOT NULL,
  last_seq integer NOT NULL DEFAULT 0,
  sim_running boolean NOT NULL DEFAULT false,
  sim_owner text,
  sim_expires timestamptz
);
CREATE TABLE IF NOT EXISTS balls (
  match_id text NOT NULL REFERENCES matches(id),
  seq integer NOT NULL,
  game integer NOT NULL,
  innings integer NOT NULL,
  over_no integer NOT NULL,
  runs integer NOT NULL,
  is_wicket boolean NOT NULL,
  payload jsonb NOT NULL,
  commentary text NOT NULL,
  commentary_source text NOT NULL DEFAULT 'template',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq)
);
CREATE INDEX IF NOT EXISTS balls_by_game ON balls (match_id, game);
CREATE TABLE IF NOT EXISTS predictions (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id),
  game integer NOT NULL,
  innings integer NOT NULL,
  over_no integer NOT NULL,
  user_id integer NOT NULL REFERENCES users(id),
  bucket text NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','scored','void')),
  actual_runs integer,
  points integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (match_id, game, innings, over_no, user_id)
);
CREATE INDEX IF NOT EXISTS predictions_by_user ON predictions (match_id, user_id);
CREATE TABLE IF NOT EXISTS chat_messages (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id),
  user_id integer NOT NULL REFERENCES users(id),
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_by_match ON chat_messages (match_id, id);
CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id text NOT NULL REFERENCES matches(id),
  game integer NOT NULL,
  innings integer NOT NULL,
  headline text NOT NULL,
  highlights jsonb NOT NULL,
  source text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, game, innings)
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint text PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id),
  p256dh text NOT NULL,
  auth text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

/**
 * Opens the local development database. A server that is stopped abruptly can leave a damaged lock
 * file or data folder behind; that must never stop the app from starting, so recover in steps.
 */
async function openLite(dataDir: string) {
  const { PGlite } = await import('@electric-sql/pglite');
  const open = async (dir: string) => { const lite = await PGlite.create(dir); await lite.exec(SCHEMA); return lite; };
  if (dataDir === 'memory://') return open(dataDir);
  mkdirSync(dataDir, { recursive: true });
  try {
    rmSync(path.join(dataDir, 'postmaster.pid'), { force: true }); // left over from the last run
    return await open(dataDir);
  } catch (e) {
    console.warn(`[db] The local database could not be opened (${String((e as Error)?.message ?? e).slice(0, 120)}).`);
  }
  const aside = `${dataDir}-damaged-${Date.now()}`;
  try {
    renameSync(dataDir, aside);
    mkdirSync(dataDir, { recursive: true });
    const lite = await open(dataDir);
    console.warn(`[db] Started a new one. The old files are in ${aside}`);
    return lite;
  } catch {
    console.warn('[db] Using a temporary database: accounts and scores will be lost when the server stops.');
    return open('memory://');
  }
}

/** Real Postgres when DATABASE_URL is set; otherwise an embedded Postgres so the app runs with no setup. */
export async function openDb(url: string | null, dataDir: string): Promise<Db> {
  if (!url) {
    const lite = await openLite(dataDir);
    return {
      query: (sql, params) => lite.query(sql, params as any[]) as any,
      tx: (fn) => lite.transaction((t) => fn({ query: (sql, params) => t.query(sql, params as any[]) as any })) as any,
      close: () => lite.close(),
    };
  }
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  pool.on('error', (e) => console.error('[db] idle connection error:', e.message));
  // Advisory lock: two instances starting together must not run the DDL at the same time.
  const boot = await pool.connect();
  try {
    await boot.query('BEGIN');
    await boot.query('SELECT pg_advisory_xact_lock(774411)');
    await boot.query(SCHEMA);
    await boot.query('COMMIT');
  } catch (e) { await boot.query('ROLLBACK'); throw e; } finally { boot.release(); }
  return {
    query: (sql, params) => pool.query(sql, params as any[]) as any,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ query: (sql, params) => client.query(sql, params as any[]) as any });
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally { client.release(); }
    },
    close: () => pool.end(),
  };
}
