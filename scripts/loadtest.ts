/**
 * The brief's realtime test, runnable against any deployment:
 *   npm run loadtest -- https://your-app.example.com [clients] [seconds]
 * Several URLs separated by commas spread the clients across instances.
 */
import WebSocket from 'ws';

const urls = (process.argv[2] ?? 'http://localhost:4000').split(',').map((u) => u.replace(/\/$/, ''));
const count = Number(process.argv[3] ?? 50), seconds = Number(process.argv[4] ?? 30);
const wsUrl = (u: string, q: string) => `${u.replace(/^http/, 'ws')}/ws?matchId=demo${q}`;

interface C { seqs: number[]; at: Map<number, number>; ws: WebSocket }
const open = (u: string, q = '') => new Promise<C>((resolve, reject) => {
  const c: C = { seqs: [], at: new Map(), ws: new WebSocket(wsUrl(u, q)) };
  c.ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'ball') { c.seqs.push(m.seq); c.at.set(m.seq, Date.now()); } if (m.type === 'hello') resolve(c); });
  c.ws.on('error', reject);
});

const clients = await Promise.all(Array.from({ length: count }, (_, i) => open(urls[i % urls.length])));
console.log(`${count} clients connected to ${urls.join(', ')}. Watching for ${seconds}s…`);

// Half-way, one client drops off and comes back with its last seq
setTimeout(() => clients[0].ws.close(), seconds * 200);
await new Promise((r) => setTimeout(r, seconds * 500));
const lastSeen = clients[0].seqs.at(-1) ?? 0;
const back = await open(urls.at(-1)!, `&since=${lastSeen}`);
await new Promise((r) => setTimeout(r, seconds * 500));

const steady = clients.slice(1);
const from = Math.max(...steady.map((c) => c.seqs[0])), to = Math.min(...steady.map((c) => c.seqs.at(-1)!));
const spreads: number[] = [];
let missing = 0;
for (let s = from; s <= to; s++) {
  const times = steady.map((c) => c.at.get(s)).filter((t) => t !== undefined);
  missing += steady.length - times.length;
  spreads.push(Math.max(...times) - Math.min(...times));
}
const ordered = [...steady, back].every((c) => c.seqs.every((s, i) => i === 0 || s === c.seqs[i - 1] + 1));
const firsts = [...Array(to - from).keys()].map((i) => steady[0].at.get(from + i + 1)! - steady[0].at.get(from + i)!);
const replayOk = back.seqs[0] === lastSeen + 1;
console.log(`Balls ${from}–${to}: ${missing} missed deliveries`);
console.log(`Slowest spread from first client to last: ${Math.max(...spreads)} ms`);
console.log(`Longest gap between balls: ${Math.max(...firsts)} ms`);
console.log(`Order: ${ordered ? 'ok' : 'BROKEN'} | Reconnect from ${lastSeen}: ${replayOk ? `ok, ${back.seqs.filter((s) => s <= to).length} balls caught up` : 'BROKEN'}`);
const pass = missing === 0 && ordered && replayOk && Math.max(...spreads) < 1000 && Math.max(...firsts) <= 3000;
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
