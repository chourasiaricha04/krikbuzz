/** Checks a deployment against the brief's API contract: npm run contract -- https://your-app.example.com */
const base = (process.argv[2] ?? 'http://localhost:4000').replace(/\/$/, '');
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() as any };
};
let failed = 0;
const check = (name: string, ok: boolean, got?: unknown) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` — got ${JSON.stringify(got)}`}`); if (!ok) failed++; };

const h = await call('GET', '/health'); check('health', h.body.status === 'ok', h);
const creds = { email: `check${Date.now()}@example.com`, password: 'secret123' };
const s = await call('POST', '/auth/signup', { ...creds, name: 'Contract check' }); check('signup', !!s.body.token && s.body.user.role === 'fan', s);
const l = await call('POST', '/auth/login', creds); check('login', !!l.body.token, l);
const t = l.body.token;
const m = await call('GET', '/matches'); check('matches include demo', m.body.matches.some((x: any) => x.id === 'demo'), m);
const all = (await call('GET', '/matches/demo/balls?since=0')).body.balls;
check('balls have type and increasing seq', all.length > 0 && all.every((b: any, i: number) => b.type === 'ball' && (i === 0 || b.seq === all[i - 1].seq + 1)));
const lines = all.slice(-60), ai = lines.filter((b: any) => b.commentarySource === 'ai').length;
check('every ball has commentary', lines.every((b: any) => b.commentary)); console.log(`      ${ai} of the last ${lines.length} balls have an AI line${ai ? '' : ' (is LLM_API_KEY set?)'}`);
const { nextOver } = (await call('GET', '/matches/demo')).body;
const guess = { innings: nextOver.innings, over: nextOver.over, bucket: '6-10' };
let p = await call('POST', '/matches/demo/predictions', guess, t);
check('prediction accepted (or over just started)', [201, 409].includes(p.status), p);
if (p.status === 201) { p = await call('POST', '/matches/demo/predictions', guess, t); check('second prediction refused', p.status === 409, p); }
check('prediction needs a token', (await call('POST', '/matches/demo/predictions', guess)).status === 401);
check('leaderboard', Array.isArray((await call('GET', '/matches/demo/leaderboard')).body.leaderboard));
check('abusive chat gets 422', (await call('POST', '/matches/demo/chat', { text: 'you are an idiot' }, t)).status === 422);
const codes = []; for (let i = 0; i < 6; i++) codes.push((await call('POST', '/matches/demo/chat', { text: `Good over, number ${i}` }, t)).status);
check('chat works, then is rate limited', codes[0] === 201 && codes.at(-1) === 429, codes);
const a = await call('POST', '/matches/demo/ask', { question: 'Who is the top scorer?' }, t); check('ask', typeof a.body.answer === 'string', a); console.log('     ', a.body.answer);
const r = await call('POST', '/matches/demo/ask', { question: "What is Virat Kohli's career average?" }, t); check('ask refuses what the data cannot answer', r.body.refused === true, r); console.log('     ', r.body.answer);
check('simulate refused for a fan', (await call('POST', '/matches/demo/simulate', {}, t)).status === 403);
process.exit(failed ? 1 : 0);
export {};
