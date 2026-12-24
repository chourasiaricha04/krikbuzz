import { randomUUID } from 'node:crypto';
import pg from 'pg';
import WebSocket from 'ws';
import { createServer } from 'node:http';
import { startServer } from '../src/server/app.ts';
import type { Config } from '../src/server/config.ts';
import { seededRng } from '../src/shared/simulate.ts';

export const config = (over: Partial<Config> = {}, llm: Partial<Config['llm']> = {}): Config => ({
  production: false, port: 0, databaseUrl: null, dataDir: 'memory://', redisUrl: null, jwtSecret: 'test-secret-test-secret',
  adminEmail: 'admin@test.in', adminPassword: 'admin-password', ballIntervalMs: 60, demoOvers: 5, keepGames: 0, ...over,
  llm: { apiKey: null, baseUrl: '', model: 'fake', commentaryGapMs: 0, commentaryAlways: true, commentaryModel: 'fake', ...llm },
});
/** Set TEST_DATABASE_URL to run the same tests on a real Postgres; each server gets its own empty schema. */
export async function start(cfg: Config, simulate = true) {
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    const schema = `t_${randomUUID().replaceAll('-', '')}`;
    const c = new pg.Client(url);
    await c.connect(); await c.query(`CREATE SCHEMA ${schema}`); await c.end();
    cfg = { ...cfg, databaseUrl: `${url}${url.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}` };
  }
  return startServer(cfg, { rng: seededRng(7), simulate });
}

export function client(port: number) {
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any, headers: res.headers };
  };
  let n = 0;
  return {
    get: (p: string, t?: string) => call('GET', p, undefined, t),
    post: (p: string, b: unknown, t?: string) => call('POST', p, b, t),
    async fan(name = 'Fan') {
      const r = await call('POST', '/auth/signup', { email: `${name.toLowerCase()}${++n}-${Date.now()}@test.in`, password: 'secret123', name });
      return { token: r.body.token as string, id: r.body.user.id as number };
    },
  };
}

export function connect(port: number, query: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  const messages: any[] = [];
  let closeCode = 0;
  ws.on('message', (d) => messages.push(JSON.parse(String(d))));
  ws.on('close', (c) => { closeCode = c; });
  ws.on('error', () => {});
  return { ws, messages, balls: () => messages.filter((m) => m.type === 'ball'), closeCode: () => closeCode };
}

export async function until<T>(f: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${f}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
export const isConsecutive = (seqs: number[]) => seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1);

/** Stands in for any OpenAI-compatible provider. `reply` gets the system prompt and the parsed input. */
export async function fakeLlm(reply: (system: string, input: any) => unknown | Promise<unknown>) {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', async () => {
      const { messages } = JSON.parse(raw);
      const out = await reply(messages[0].content, JSON.parse(messages[1].content));
      if (out === undefined) { res.writeHead(500).end('{}'); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as { port: number };
  return { llm: { apiKey: 'k', baseUrl: `http://127.0.0.1:${port}` }, close: () => { server.closeAllConnections(); server.close(); } };
}
