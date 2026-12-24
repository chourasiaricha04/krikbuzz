import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

/** Returns 0 when allowed, otherwise the number of ms to wait. */
export type Limiter = (key: string, limit: number, windowMs: number) => Promise<number>;

export function memoryLimiter(now: () => number = Date.now): Limiter {
  const hits = new Map<string, number[]>();
  return async (key, limit, windowMs) => {
    const t = now();
    const recent = (hits.get(key) ?? []).filter((x) => x > t - windowMs);
    const wait = recent.length >= limit ? recent[0] + windowMs - t : 0;
    if (!wait) recent.push(t);
    hits.set(key, recent);
    if (hits.size > 20_000) for (const [k, v] of hits) if ((v.at(-1) ?? 0) < t - 900_000) hits.delete(k);
    return wait;
  };
}

// One script, so the check and the write are atomic across instances.
const SCRIPT = `
local now, win, lim = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - win)
if redis.call('ZCARD', KEYS[1]) >= lim then
  return math.max(1, tonumber(redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')[2]) + win - now)
end
redis.call('ZADD', KEYS[1], now, ARGV[4])
redis.call('PEXPIRE', KEYS[1], win)
return 0`;

export function redisLimiter(redis: Redis): Limiter {
  const fallback = memoryLimiter();
  return async (key, limit, windowMs) => {
    try {
      return Number(await redis.eval(SCRIPT, 1, `rl:${key}`, Date.now(), windowMs, limit, randomUUID()));
    } catch { return fallback(key, limit, windowMs); }
  };
}
