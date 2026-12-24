import express, { type ErrorRequestHandler, type Request } from 'express';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { BUCKETS, upcomingOvers, type Bucket } from '../shared/cricket.ts';
import { seedMatches } from '../shared/teams.ts';
import type { Rng } from '../shared/simulate.ts';
import { answerQuery, routeQuestion, type AskQuery } from './ask.ts';
import { createAuth } from './auth.ts';
import { localBus, redisBus } from './bus.ts';
import { createCommentator } from './commentary.ts';
import type { Config } from './config.ts';
import { openDb } from './db.ts';
import { ApiError } from './errors.ts';
import { createHub } from './hub.ts';
import { createLlm } from './llm.ts';
import { isAllowed } from './moderation.ts';
import { createPush } from './push.ts';
import { memoryLimiter, redisLimiter } from './ratelimit.ts';
import { createSimulator } from './simulator.ts';
import { createStore, type MatchRow } from './store.ts';

const Signup = z.object({
  email: z.string().trim().max(200).pipe(z.email('Enter a valid email address.')),
  password: z.string().min(6, 'Use a password of at least 6 characters.').max(200),
  name: z.string().trim().min(1, 'Enter your name.').max(40, 'Use a name of 40 characters or fewer.'),
});
const Login = z.object({ email: z.string().trim().min(1, 'Enter your email.').max(200), password: z.string().min(1, 'Enter your password.').max(200) });
const Prediction = z.object({
  innings: z.number().int().min(1).max(2), over: z.number().int().min(1),
  bucket: z.enum(BUCKETS as [Bucket, ...Bucket[]], 'Pick 0-5, 6-10 or 11+.'),
});
const Chat = z.object({ text: z.string().trim().min(1, 'Write a message first.').max(300, 'Keep messages to 300 characters.') });
const Ask = z.object({ question: z.string().trim().min(1, 'Ask a question first.').max(300, 'Keep questions to 300 characters.') });
const Subscription = z.object({ endpoint: z.url().max(1000), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) });

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new ApiError(400, 'invalid_request', r.error.issues[0].message);
  return r.data;
}

export async function startServer(cfg: Config, opts: { rng?: Rng; simulate?: boolean } = {}) {
  const db = await openDb(cfg.databaseUrl, cfg.dataDir);
  const store = createStore(db);
  await store.seed(seedMatches(cfg.demoOvers));
  const redis = cfg.redisUrl ? redisBus(cfg.redisUrl) : null;
  const bus = redis ?? localBus();
  const limiter = redis ? redisLimiter(redis.redis) : memoryLimiter();
  const auth = createAuth(db, cfg.jwtSecret);
  if (cfg.adminEmail && cfg.adminPassword) await auth.ensureAdmin(cfg.adminEmail, cfg.adminPassword);
  const llm = createLlm(cfg.llm);
  // Commentary and summaries use their own client, so their limits never pause Ask or moderation.
  const commentaryLlm = createLlm({ ...cfg.llm, model: cfg.llm.commentaryModel });
  const push = await createPush(store);
  const hub = createHub({ store, bus });
  const commentator = createCommentator({ llm: commentaryLlm, store, bus, cfg: cfg.llm, hasViewers: (id) => hub.fans(id) > 0 });
  const simulator = opts.simulate === false ? null
    : createSimulator({ store, bus, llm: commentaryLlm, hasAudience: (id) => cfg.llm.commentaryAlways || hub.fans(id) > 0, push, commentator, intervalMs: cfg.ballIntervalMs, keepGames: cfg.keepGames, rng: opts.rng });

  const limit = async (key: string, max: number, windowMs: number, message: string) => {
    const wait = await limiter(key, max, windowMs);
    if (wait > 0) throw new ApiError(429, 'rate_limited', message, { 'Retry-After': String(Math.ceil(wait / 1000)) });
  };
  const summaryOf = (m: MatchRow) => {
    const inn = m.state.innings[m.state.innings.length - 1];
    return {
      id: m.id, title: m.title, venue: m.venue, overs: m.overs, status: m.status, game: m.state.game, lastSeq: m.last_seq,
      teams: m.teams.map((t) => ({ name: t.name, short: t.short })), batting: m.teams[inn.battingTeam].name,
      score: { innings: inn.number, runs: inn.runs, wickets: inn.wickets, overs: `${Math.floor(inn.legalBalls / 6)}.${inn.legalBalls % 6}` },
      target: m.state.target, result: m.state.result, fans: hub.fans(m.id),
    };
  };

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; frame-ancestors 'none'",
    });
    next();
  });
  app.use(express.json({ limit: '16kb' }));

  const api = express.Router();
  api.get('/health', (_req, res) => { res.json({ status: 'ok' }); });

  api.post('/auth/signup', async (req, res) => {
    const b = parse(Signup, req.body);
    res.status(201).json(await auth.signup(b.email, b.password, b.name));
  });
  const failures = memoryLimiter();
  api.post('/auth/login', async (req, res) => {
    const b = parse(Login, req.body);
    const out = await auth.login(b.email, b.password);
    if (!out) {
      // Only failures count, so a busy shared network never blocks people who know their password.
      const wait = await failures(`${req.ip}:${b.email.toLowerCase()}`, 10, 15 * 60_000);
      if (wait) throw new ApiError(429, 'rate_limited', 'Too many failed attempts. Try again in a few minutes.', { 'Retry-After': String(Math.ceil(wait / 1000)) });
      throw new ApiError(401, 'bad_credentials', 'That email and password do not match.');
    }
    res.json(out);
  });
  api.get('/auth/me', auth.required, (req, res) => { res.json({ user: req.user }); });

  api.get('/matches', async (_req, res) => { res.json({ matches: (await store.listMatches()).map(summaryOf) }); });
  api.get('/matches/:id', async (req, res) => {
    const m = await store.getMatch(req.params.id);
    const [balls, summaries] = await Promise.all([
      store.recentBalls(m.id, m.state.game, 400), store.summaries(m.id),
    ]);
    // The balls are read after the state. Drop any that are newer, so the snapshot is one moment in time.
    res.json({ match: summaryOf(m), teams: m.teams, state: m.state, balls: balls.filter((b) => b.seq <= m.last_seq), summaries, nextOver: upcomingOvers(m, m.state, 1, m.loops)[0] ?? null, loops: m.loops });
  });
  api.get('/matches/:id/balls', async (req, res) => {
    const since = Number(req.query.since ?? 0);
    if (!Number.isInteger(since) || since < 0) throw new ApiError(400, 'invalid_request', 'since must be a whole number.');
    const m = await store.getMatch(req.params.id);
    // Sent page by page: the log keeps every ball, so it can be too long to hold in memory at once.
    res.type('json').write('{"balls":[');
    let last = since, sent = 0;
    while (last < m.last_seq && !res.destroyed) {
      const page = await store.ballsSince(m.id, last, 1000);
      if (!page.length) break;
      const chunk = page.map((b) => JSON.stringify(b)).join(',');
      last = page[page.length - 1].seq;
      if (!res.write((sent ? ',' : '') + chunk)) await new Promise<void>((r) => { const go = () => { res.off('drain', go); res.off('close', go); r(); }; res.on('drain', go); res.on('close', go); });
      sent += page.length;
    }
    res.end(']}');
  });

  api.post('/matches/:id/predictions', auth.required, async (req: Request<{ id: string }>, res) => {
    const prediction = await store.predict(req.params.id, req.user!.id, parse(Prediction, req.body));
    res.status(201).json({ prediction });
  });
  api.get('/matches/:id/predictions/me', auth.required, async (req: Request<{ id: string }>, res) => {
    res.json({ predictions: await store.myPredictions(req.params.id, req.user!.id) });
  });
  api.get('/matches/:id/leaderboard', async (req, res) => {
    const m = await store.getMatch(req.params.id);
    const all = req.query.scope === 'all';
    res.json({ scope: all ? 'all' : 'match', game: m.state.game, leaderboard: await store.leaderboard(m.id, all ? null : m.state.game) });
  });

  api.get('/matches/:id/chat', async (req, res) => {
    const m = await store.getMatch(req.params.id);
    res.json({ messages: await store.chatHistory(m.id) });
  });
  api.post('/matches/:id/chat', auth.required, async (req: Request<{ id: string }>, res) => {
    const { text } = parse(Chat, req.body);
    const m = await store.getMatch(req.params.id);
    await limit(`chat:${m.id}:${req.user!.id}`, 5, 10_000, 'You are sending messages too fast. Wait a few seconds.');
    if (!(await isAllowed(llm, text))) throw new ApiError(422, 'message_blocked', 'That message was blocked because it looks abusive. Edit it and try again.');
    const message = await store.addChat(m.id, req.user!, text);
    bus.publish({ matchId: m.id, msg: { type: 'chat', message } });
    res.status(201).json({ message });
  });

  // The model only decides which query a question means, so that decision can be reused for every
  // fan who asks the same thing; the numbers are read fresh each time.
  const routes = new Map<string, AskQuery>();
  api.post('/matches/:id/ask', auth.optional, async (req: Request<{ id: string }>, res) => {
    const { question } = parse(Ask, req.body);
    const id = req.params.id;
    await store.getMatch(id);
    await limit(`ask:${req.user?.id ?? req.ip}`, 20, 60_000, 'That is a lot of questions. Wait a minute and ask again.');
    const key = `${id}:${question.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()}`;
    let query = routes.get(key);
    if (!query) {
      const m = await store.getMatch(id);
      const before = llm.status().failed;
      query = await routeQuestion(llm, m, question);
      if (llm.status().failed === before) routes.set(key, query); // do not remember a fallback
      if (routes.size > 2000) routes.delete(routes.keys().next().value!);
    }
    const m = await store.getMatch(id); // after routing, so the answer uses the latest ball
    const [last] = await store.recentBalls(id, m.state.game, 1);
    const leaders = query.intent === 'leaderboard' ? await store.leaderboard(id, m.state.game, 10) : [];
    res.json({ ...answerQuery(query, { config: m, state: m.state, lastBall: last ?? null, leaders }), intent: query.intent, asOfSeq: m.last_seq });
  });

  api.post('/matches/:id/simulate', auth.required, auth.admin, async (req: Request<{ id: string }>, res) => {
    const out = await store.startSimulation(req.params.id);
    if (!out.alreadyRunning) void simulator?.claim();
    res.json({ status: 'running', ...out });
  });

  api.get('/push/key', (_req, res) => { res.json({ key: push.publicKey }); });
  api.post('/matches/:id/push', async (req, res) => {
    const m = await store.getMatch(req.params.id);
    await limit(`push:${req.ip}`, 10, 60_000, 'Too many requests. Wait a minute.');
    await push.subscribe(m.id, parse(Subscription, req.body));
    res.status(201).json({ subscribed: true });
  });
  api.delete('/push', async (req, res) => {
    await push.unsubscribe(parse(z.object({ endpoint: z.string().max(1000) }), req.body).endpoint);
    res.json({ subscribed: false });
  });
  api.get('/ai/status', auth.required, auth.admin, (_req, res) => { res.json({ ...llm.status(), commentary: commentaryLlm.status() }); });
  api.use(() => { throw new ApiError(404, 'not_found', 'There is nothing at this address.'); });
  app.use('/api', api);

  const web = path.resolve('dist/web');
  if (existsSync(web)) {
    app.use(express.static(web, { index: false, setHeaders: (res, file) => {
      res.setHeader('Cache-Control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
    } }));
    app.get(/^(?!\/ws).*/, (_req, res) => { res.set('Cache-Control', 'no-cache').sendFile(path.join(web, 'index.html')); });
  }

  const onError: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof ApiError) { res.status(err.status).set(err.headers).json({ error: { code: err.code, message: err.message } }); return; }
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      res.status(err.status).json({ error: { code: 'invalid_request', message: 'The request body could not be read.' } }); return;
    }
    console.error('[api]', err);
    res.status(500).json({ error: { code: 'internal', message: 'Something went wrong on the server. Try again.' } });
  };
  app.use(onError);

  const server = createServer(app);
  hub.attach(server);
  await new Promise<void>((resolve) => server.listen(cfg.port, resolve));
  const port = (server.address() as { port: number }).port;

  return {
    port, store, llm,
    async close() {
      commentator.stop();
      await simulator?.stop();
      hub.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await bus.close();
      await db.close();
    },
  };
}
