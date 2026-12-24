import { createServer } from 'node:http';
import { z } from 'zod';
import { createLlm } from '../src/server/llm.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyBall, buildBall, newGame, type Ball, type Delivery } from '../src/shared/cricket.ts';
import { client, config, connect, fakeLlm, isConsecutive, start, until } from './helpers.ts';

type App = Awaited<ReturnType<typeof start>>;

describe('contract', () => {
  let app: App, api: ReturnType<typeof client>;
  beforeAll(async () => { app = await start(config()); api = client(app.port); });
  afterAll(() => app.close());

  it('health', async () => expect((await api.get('/health')).body).toEqual({ status: 'ok' }));

  it('signs up, logs in, rejects bad credentials and duplicates', async () => {
    const creds = { email: 'Asha@Test.in', password: 'secret123' };
    const up = await api.post('/auth/signup', { ...creds, name: 'Asha', role: 'admin' });
    expect(up.status).toBe(201);
    expect(up.body.user).toMatchObject({ email: 'asha@test.in', name: 'Asha', role: 'fan' }); // role in the body is ignored
    expect(JSON.stringify(up.body)).not.toMatch(/hash/);
    expect((await api.post('/auth/signup', { ...creds, name: 'Asha' })).status).toBe(409);
    expect((await api.post('/auth/login', creds)).body.token).toBeTruthy();
    expect((await api.post('/auth/login', { ...creds, password: 'nope' })).status).toBe(401);
    expect((await api.post('/auth/signup', { email: 'bad', password: 'secret123', name: 'x' })).status).toBe(400);
  });

  it('simulate is admin only', async () => {
    const { token } = await api.fan();
    expect((await api.post('/matches/kol-del/simulate', {})).status).toBe(401);
    expect((await api.post('/matches/kol-del/simulate', {}, token)).status).toBe(403);
    const admin = (await api.post('/auth/login', { email: 'admin@test.in', password: 'admin-password' })).body.token;
    expect((await api.post('/matches/kol-del/simulate', {}, admin)).status).toBe(200);
    await until(async () => (await api.get('/matches/kol-del/balls?since=0')).body.balls.length > 2);
    expect((await api.post('/matches/demo/simulate', {}, admin)).body.alreadyRunning).toBe(true);
  });

  it('lists matches and returns every ball after since', async () => {
    const { matches } = (await api.get('/matches')).body;
    expect(matches[0]).toMatchObject({ id: 'demo', status: 'live' });
    await until(async () => (await api.get('/matches/demo/balls?since=10')).body.balls.length >= 5);
    const { balls } = (await api.get('/matches/demo/balls?since=5')).body;
    expect(balls[0].seq).toBe(6);
    expect(isConsecutive(balls.map((b: Ball) => b.seq))).toBe(true);
    expect((await api.get('/matches/nope/balls')).status).toBe(404);
    expect((await api.get('/matches/demo/balls?since=abc')).status).toBe(400);
  });

  it('the stored scorecard equals a replay of the stored balls', async () => {
    const m = await app.store.getMatch('demo');
    let s = newGame(m, 1);
    for (const b of await app.store.ballsSince('demo', 0)) if (b.seq <= m.last_seq) s = applyBall(m, s, b).state;
    expect(s).toEqual(m.state);
  });

  it('chat: needs login, blocks abuse with 422, allows 5 per 10 seconds, and is broadcast', async () => {
    const { token } = await api.fan('Chatty');
    const ws = connect(app.port, 'matchId=demo');
    await until(() => ws.messages.some((m) => m.type === 'hello'));
    expect((await api.post('/matches/demo/chat', { text: 'hi' })).status).toBe(401);
    expect((await api.post('/matches/demo/chat', { text: 'you are an idiot' }, token)).status).toBe(422);
    for (let i = 0; i < 4; i++) expect((await api.post('/matches/demo/chat', { text: `Come on ${i}` }, token)).status).toBe(201);
    const over = await api.post('/matches/demo/chat', { text: 'one more' }, token);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    await until(() => ws.messages.filter((m) => m.type === 'chat').length === 4);
    expect((await api.get('/matches/demo/chat')).body.messages.at(-1).text).toBe('Come on 3');
    ws.ws.close();
  });

  it('ask answers from the data and refuses the rest', async () => {
    const a = await api.post('/matches/demo/ask', { question: 'What is the score?' });
    expect(a.status).toBe(200);
    expect(a.body.answer).toMatch(/\d+\/\d+/);
    expect((await api.post('/matches/demo/ask', { question: 'Who is the prime minister?' })).body.refused).toBe(true);
    expect((await api.post('/matches/demo/ask', {})).status).toBe(400);
  });

  it('50 clients all get every ball in order, within a second', async () => {
    const clients = Array.from({ length: 50 }, () => {
      const c = connect(app.port, 'matchId=demo'); const lag: number[] = [];
      c.ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'ball') lag.push(Date.now() - Date.parse(m.ts)); });
      return { ...c, lag };
    });
    await until(() => clients.every((c) => c.balls().length >= 30));
    for (const c of clients) {
      expect(isConsecutive(c.balls().map((b) => b.seq))).toBe(true);
      expect(Math.max(...c.lag)).toBeLessThan(1000);
      c.ws.close();
    }
  });

  it('reconnecting with since replays what was missed, in order, then goes live with no gap or repeat', async () => {
    const first = connect(app.port, 'matchId=demo');
    await until(() => first.balls().length >= 3);
    const last = first.balls().at(-1).seq;
    first.ws.close();
    await new Promise((r) => setTimeout(r, 600));
    const again = connect(app.port, `matchId=demo&since=${last}`);
    await until(() => again.balls().length >= 20);
    const seqs = again.balls().map((b) => b.seq);
    expect(seqs[0]).toBe(last + 1);
    expect(isConsecutive(seqs)).toBe(true);
    again.ws.close();
    const all = connect(app.port, 'matchId=demo&since=0');
    await until(() => all.balls().length >= 60);
    expect(all.balls()[0].seq).toBe(1);
    expect(isConsecutive(all.balls().map((b) => b.seq))).toBe(true);
    all.ws.close();
  });

  it('closes a socket for an unknown match', async () => {
    const c = connect(app.port, 'matchId=nope');
    await until(() => c.closeCode() === 4404);
  });
});

describe('predictions, one ball at a time', () => {
  let app: App, api: ReturnType<typeof client>;
  beforeAll(async () => { app = await start(config(), false); api = client(app.port); });
  afterAll(() => app.close());
  const bowl = (runsBat = 0, x: Partial<Delivery> = {}) => app.store.recordBall('demo', null, (m) => ({
    bowler: m.teams[1].players[10], runsBat, extras: 0, extraType: null, wicket: null, ...x,
  }));

  it('locks at the first ball, allows one per over, scores 10 / 3 / 0', async () => {
    const [a, b, z] = [await api.fan('Right'), await api.fan('Near'), await api.fan('Late')];
    const predict = (t: string, over: number, bucket: string, innings = 1) => api.post('/matches/demo/predictions', { innings, over, bucket }, t);
    expect((await api.post('/matches/demo/predictions', { innings: 1, over: 1, bucket: '0-5' })).status).toBe(401);
    expect((await predict(a.token, 1, '7')).status).toBe(400);
    expect((await predict(a.token, 6, '0-5')).status).toBe(400);
    expect((await predict(a.token, 2, '0-5')).status).toBe(409); // only the next over is open
    expect((await predict(a.token, 1, '6-10')).status).toBe(201);
    expect((await predict(a.token, 1, '11+')).body.error.code).toBe('already_predicted');
    // Ten at once from one fan: exactly one is kept
    const burst = await Promise.all(Array.from({ length: 10 }, () => predict(b.token, 1, '0-5')));
    expect(burst.filter((r) => r.status === 201)).toHaveLength(1);

    await bowl(0, { extraType: 'wide', extras: 1 });
    expect((await predict(z.token, 1, '6-10')).body.error.code).toBe('prediction_locked');
    for (const r of [4, 0, 0, 2, 0]) await bowl(r);
    expect((await api.get('/matches/demo/leaderboard')).body.leaderboard.every((l: any) => l.points === 0)).toBe(true);
    await bowl(0); // 7 runs
    const { leaderboard } = (await api.get('/matches/demo/leaderboard')).body;
    expect(leaderboard).toMatchObject([{ rank: 1, name: 'Right', points: 10, correct: 1 }, { rank: 2, name: 'Near', points: 3 }]);
    expect((await api.get('/matches/demo/predictions/me', a.token)).body.predictions[0]).toMatchObject({ over: 1, actualRuns: 7, points: 10, status: 'scored' });
  });

  it('a prediction racing the first ball either beats it or is refused, never both', async () => {
    const fans = await Promise.all(Array.from({ length: 12 }, (_, i) => api.fan(`Racer${i}`)));
    const results = await Promise.all([
      ...fans.slice(0, 6).map((f) => api.post('/matches/demo/predictions', { innings: 1, over: 2, bucket: '0-5' }, f.token)),
      bowl(1).then(() => null),
      ...fans.slice(6).map((f) => api.post('/matches/demo/predictions', { innings: 1, over: 2, bucket: '0-5' }, f.token)),
    ]);
    const { rows } = await app.store.db.query(
      `SELECT count(*)::int AS late FROM predictions p JOIN LATERAL (SELECT min(created_at) AS t FROM balls WHERE game = 1 AND innings = 1 AND over_no = 2) f ON true
       WHERE p.over_no = 2 AND p.created_at > f.t`);
    expect(rows[0].late).toBe(0);
    expect(results.filter((r) => r && ![201, 409].includes(r.status))).toHaveLength(0);
  });

  it('voids predictions for overs that are never bowled', async () => {
    const f = await api.fan('Void');
    expect((await api.post('/matches/demo/predictions', { innings: 1, over: 3, bucket: '0-5' }, f.token)).status).toBe(201);
    for (let i = 0; i < 10; i++) await app.store.recordBall('demo', null, (m) => ({
      bowler: m.teams[1].players[9], runsBat: 0, extras: 1, extraType: 'noball' as const,
      wicket: { kind: 'runout', playerOut: m.state.innings.at(-1)!.striker, fielder: m.teams[1].players[0] },
    }));
    expect((await app.store.getMatch('demo')).state.innings).toHaveLength(2);
    expect((await api.get('/matches/demo/predictions/me', f.token)).body.predictions[0].status).toBe('void');
  });
});

describe('with a model', () => {
  it('moves to the next model when one is over its daily limit, and leaves the first alone', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      let raw = ''; req.on('data', (d) => (raw += d)).on('end', () => {
        const { model } = JSON.parse(raw); seen.push(model);
        if (model === 'a') { res.writeHead(429, { 'retry-after': '600' }).end('{}'); return; }
        res.end(JSON.stringify({ choices: [{ message: { content: '<think>hm</think>{"n":1}' } }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, r));
    const llm = createLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${(server.address() as any).port}`, model: 'a, b' });
    const schema = z.object({ n: z.number() });
    expect(await llm.json(schema, '', {})).toEqual({ n: 1 });
    expect(await llm.json(schema, '', {})).toEqual({ n: 1 });
    expect(seen).toEqual(['a', 'b', 'b']);
    server.close();
  });
  it('spends nothing on AI while nobody is watching, when told to', async () => {
    let calls = 0;
    const fake = await fakeLlm(() => { calls++; return undefined; });
    const app = await start(config({ demoOvers: 1 }, { ...fake.llm, commentaryAlways: false }));
    await until(async () => (await app.store.summaries('demo')).length === 2);
    expect(calls).toBe(0);
    expect((await app.store.summaries('demo'))[0].highlights).toHaveLength(3);
    await app.close(); fake.close();
  });

  it('every ball ends up with an AI line, with nobody watching, a provider outage and a wrong first draft', async () => {
    let calls = 0;
    const drafted = new Set<number>();
    const fake = await fakeLlm((system, input) => {
      if (!system.startsWith('You write one-line')) return undefined;
      if (++calls <= 2) return undefined; // provider down at first
      return { lines: input.balls.map((b: any) => {
        const first = !drafted.has(b.seq); drafted.add(b.seq);
        if (first && b.seq % 3 === 0) return { seq: b.seq, text: 'He moves on to 9999 runs!' };
        return { seq: b.seq, text: `${b.bowler} to ${b.batter}: ${b.wicket ? `${b.wicket.out} is out` : b.extra === 'wide' ? 'wide' : 'play goes on'}, ${b.score_after}.` };
      }) };
    });
    const app = await start(config({}, fake.llm));
    const api = client(app.port);
    const first30 = await until(async () => {
      const balls = (await api.get('/matches/demo/balls?since=0')).body.balls.slice(0, 30) as Ball[];
      return balls.length === 30 && balls.every((b) => b.commentarySource === 'ai') ? balls : null;
    }, 15_000);
    expect(JSON.stringify(first30)).not.toContain('9999');
    await app.close(); fake.close();
  });

  it('a slow or lying model never delays the feed or reaches fans', async () => {
    const fake = await fakeLlm(async (system, input) => {
      if (system.startsWith('You moderate')) return { allow: !/sneaky/.test(input.message) };
      if (system.startsWith('You route')) return { intent: 'score' };
      if (system.startsWith('You write one-line')) {
        await new Promise((r) => setTimeout(r, 400));
        return { lines: input.balls.map((b: any, i: number) => ({ seq: b.seq, text: i % 2 ? 'What a hit, 9999 runs!' : `${b.bowler} to ${b.batter}: ${b.wicket ? `${b.wicket.out} is out` : b.extra === 'wide' ? 'wide' : 'play goes on'}, ${b.score_after}.` })) };
      }
      return undefined; // summaries fail: the built-in ones are used
    });
    const app = await start(config({}, fake.llm));
    const api = client(app.port);
    const ws = connect(app.port, 'matchId=demo&since=0');
    await until(() => ws.messages.filter((m) => m.type === 'commentary').length >= 5);
    const gaps = ws.balls().map((b, i, all) => (i ? Date.parse(b.ts) - Date.parse(all[i - 1].ts) : 0));
    expect(Math.max(...gaps)).toBeLessThan(400);
    const stored = (await api.get('/matches/demo/balls?since=0')).body.balls as Ball[];
    expect(stored.every((b) => b.commentary.length > 5)).toBe(true);
    expect(stored.some((b) => b.commentarySource === 'ai')).toBe(true);
    expect(JSON.stringify(stored) + JSON.stringify(ws.messages)).not.toContain('9999');
    const { token } = await api.fan();
    expect((await api.post('/matches/demo/chat', { text: 'sneaky insult' }, token)).status).toBe(422);
    expect((await api.post('/matches/demo/chat', { text: 'great over' }, token)).status).toBe(201);
    const summary = await until(() => ws.messages.find((m) => m.type === 'summary'));
    expect(summary.summary.highlights).toHaveLength(3);
    ws.ws.close(); await app.close(); fake.close();
  });
});
