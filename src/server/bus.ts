import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';

export interface BusEvent { matchId: string; msg: { type: string; [k: string]: any } }
type Handler = (e: BusEvent) => void;

export interface Bus {
  publish(e: BusEvent): void;
  subscribe(h: Handler): void;
  close(): Promise<void>;
}

export function localBus(): Bus {
  const handlers: Handler[] = [];
  return {
    publish: (e) => handlers.forEach((h) => h(e)),
    subscribe: (h) => { handlers.push(h); },
    close: async () => {},
  };
}

/**
 * Local clients are served directly and Redis carries the event to the other instances,
 * so a Redis outage never stops fans on the instance that produced the ball.
 */
export function redisBus(url: string): Bus & { redis: Redis } {
  const local = localBus();
  const origin = randomUUID();
  const pub = new Redis(url, { maxRetriesPerRequest: 1 });
  const sub = new Redis(url, { maxRetriesPerRequest: null });
  for (const [name, c] of [['pub', pub], ['sub', sub]] as const) {
    c.on('error', (e: Error) => console.error(`[redis ${name}]`, e.message));
  }
  sub.subscribe('krikbuzz').catch(() => {});
  sub.on('message', (_ch: string, raw: string) => {
    const { from, e } = JSON.parse(raw);
    if (from !== origin) local.publish(e);
  });
  return {
    redis: pub,
    publish(e) {
      local.publish(e);
      pub.publish('krikbuzz', JSON.stringify({ from: origin, e })).catch(() => {});
    },
    subscribe: local.subscribe,
    async close() { pub.disconnect(); sub.disconnect(); },
  };
}
