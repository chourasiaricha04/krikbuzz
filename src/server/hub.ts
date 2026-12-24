import { WebSocketServer, WebSocket } from 'ws';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Ball } from '../shared/cricket.ts';
import type { Bus } from './bus.ts';
import type { Store } from './store.ts';

interface Client {
  ws: WebSocket;
  matchId: string;
  /** Highest seq this client has been sent. */
  lastSeq: number;
  /** While catching up from the database, live balls are not sent directly: the catch-up loop will reach them. */
  syncing: boolean;
  newestSeen: number;
  alive: boolean;
}
interface Recent { seq: number; json: string; ball: Ball }

const RING = 300;
const PAGE = 500;
const MAX_BUFFERED = 1_000_000;

/**
 * Sends every ball to every fan of a match, in order and exactly once.
 *
 * The rule is per client: ball N is sent only when N-1 was the last one sent. Anything else is a
 * gap, and a gap is always filled from the stored ball log. Reconnects, a dropped Redis message
 * and a late join all go through that same path.
 */
export function createHub(deps: { store: Store; bus: Bus }) {
  const { store, bus } = deps;
  const rooms = new Map<string, Set<Client>>();
  const recent = new Map<string, Recent[]>();
  const fansByInstance = new Map<string, { counts: Record<string, number>; at: number }>();
  const lastBallAt = new Map<string, number>();
  const me = randomUUID();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });

  function send(c: Client, json: string) {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    // A client that cannot keep up is dropped; it reconnects with its last seq and loses nothing.
    if (c.ws.bufferedAmount > MAX_BUFFERED) return c.ws.terminate();
    c.ws.send(json);
  }

  async function catchUp(c: Client) {
    if (c.syncing) return;
    c.syncing = true;
    try {
      while (c.ws.readyState === WebSocket.OPEN) {
        // Recent balls come from memory, so thousands of fans reconnecting at once cost no queries.
        const ring = recent.get(c.matchId);
        if (ring?.length && ring[0].seq <= c.lastSeq + 1) {
          for (const r of ring) if (r.seq > c.lastSeq) { send(c, r.json); c.lastSeq = r.seq; }
          if (c.newestSeen <= c.lastSeq) return;
        }
        const page = await store.ballsSince(c.matchId, c.lastSeq, PAGE);
        for (const b of page) if (b.seq > c.lastSeq) { send(c, JSON.stringify(b)); c.lastSeq = b.seq; }
        // A ball is committed before it is announced, so an empty page plus nothing newer means up to date.
        if (page.length < PAGE && c.newestSeen <= c.lastSeq) return;
        if (page.length === PAGE) while (c.ws.bufferedAmount > MAX_BUFFERED / 2 && c.ws.readyState === WebSocket.OPEN) await new Promise((r) => setTimeout(r, 20));
      }
    } catch (e) {
      console.error('[hub] catch-up failed:', (e as Error).message);
      c.ws.close(1011, 'catch-up failed'); // the client reconnects and tries again
    } finally { c.syncing = false; }
  }

  function onBall(matchId: string, ball: Ball) {
    const json = JSON.stringify(ball);
    let ring = recent.get(matchId) ?? [];
    if (ring.length && ball.seq !== ring[ring.length - 1].seq + 1) ring = ball.seq <= ring[ring.length - 1].seq ? ring : [];
    if (!ring.length || ball.seq === ring[ring.length - 1].seq + 1) ring.push({ seq: ball.seq, json, ball });
    if (ring.length > RING) ring.shift();
    recent.set(matchId, ring);
    lastBallAt.set(matchId, Date.now());
    for (const c of rooms.get(matchId) ?? []) {
      c.newestSeen = Math.max(c.newestSeen, ball.seq);
      if (c.syncing || ball.seq <= c.lastSeq) continue;
      if (ball.seq === c.lastSeq + 1) { send(c, json); c.lastSeq = ball.seq; } else void catchUp(c);
    }
  }

  bus.subscribe(({ matchId, msg }) => {
    if (msg.type === 'ball') return onBall(matchId, msg as unknown as Ball);
    if (msg.type === 'instance') { fansByInstance.set(msg.id, { counts: msg.counts, at: Date.now() }); return; }
    if (msg.type === 'commentary') {
      const r = recent.get(matchId)?.find((x) => x.seq === msg.ballSeq);
      if (r) { r.ball = { ...r.ball, commentary: msg.text, commentarySource: 'ai' }; r.json = JSON.stringify(r.ball); }
    }
    const json = JSON.stringify(msg);
    for (const c of rooms.get(matchId) ?? []) send(c, json);
  });

  const fans = (matchId: string) => {
    let total = rooms.get(matchId)?.size ?? 0;
    for (const [id, x] of fansByInstance) if (id !== me && Date.now() - x.at < 15_000) total += x.counts[matchId] ?? 0;
    return total;
  };

  const timers = [
    setInterval(() => {
      const counts = Object.fromEntries([...rooms].map(([id, set]) => [id, set.size]));
      bus.publish({ matchId: '', msg: { type: 'instance', id: me, counts } });
      // Doubles as a heartbeat the browser can see, so a dead connection is noticed.
      for (const [id, set] of rooms) { const json = JSON.stringify({ type: 'presence', fans: fans(id) }); for (const c of set) send(c, json); }
    }, 5000),
    setInterval(() => {
      for (const set of rooms.values()) for (const c of set) {
        if (!c.alive) { c.ws.terminate(); continue; }
        c.alive = false;
        c.ws.ping();
      }
    }, 25_000),
    // Safety net: if announcements stop reaching this instance (Redis down), read the ball log instead.
    setInterval(async () => {
      for (const [id, set] of rooms) {
        if (!set.size || Date.now() - (lastBallAt.get(id) ?? 0) < 3500) continue;
        const from = Math.max(0, ...[...set].map((c) => c.lastSeq));
        const missed = await store.ballsSince(id, from, PAGE).catch(() => []);
        for (const b of missed) onBall(id, b);
      }
    }, 1000),
  ];

  async function join(ws: WebSocket, url: URL) {
    const matchId = url.searchParams.get('matchId') ?? '';
    const sinceRaw = url.searchParams.get('since');
    const match = await store.getMatch(matchId).catch(() => null);
    if (!match) return ws.close(4404, 'unknown match');
    const since = sinceRaw === null || sinceRaw === '' ? null : Number(sinceRaw);
    if (since !== null && (!Number.isInteger(since) || since < 0)) return ws.close(4400, 'since must be a whole number');
    const c: Client = {
      ws, matchId, syncing: false, alive: true, newestSeen: match.last_seq,
      // No `since` means "from now on". A `since` beyond the log (after a data reset) is brought back into range.
      lastSeq: since === null ? match.last_seq : Math.min(since, match.last_seq),
    };
    ws.on('pong', () => { c.alive = true; });
    const room = rooms.get(matchId) ?? new Set();
    rooms.set(matchId, room.add(c));
    ws.on('close', () => room.delete(c));
    if (ws.readyState !== WebSocket.OPEN) { room.delete(c); return; }
    send(c, JSON.stringify({ type: 'hello', matchId, lastSeq: match.last_seq, fans: fans(matchId) }));
    if (c.lastSeq < c.newestSeen) await catchUp(c);
  }

  return {
    fans,
    attach(server: Server) {
      server.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url ?? '/', 'http://x');
        if (url.pathname !== '/ws') { socket.destroy(); return; }
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.on('error', () => ws.terminate());
          join(ws, url).catch((e) => { console.error('[hub]', e); ws.close(1011); });
        });
      });
    },
    close() { timers.forEach(clearInterval); for (const c of wss.clients) c.close(1001, 'server restarting'); },
  };
}
export type Hub = ReturnType<typeof createHub>;
