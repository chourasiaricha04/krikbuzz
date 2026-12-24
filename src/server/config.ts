import 'dotenv/config';
import { homedir } from 'node:os';
import path from 'node:path';

const env = process.env;
const int = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : fallback;
};

/** All of these speak the OpenAI chat-completions format, so one client covers them. */
const PROVIDERS: Record<string, { url: string; model: string }> = {
  groq: { url: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-20b' },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash-lite' },
  openrouter: { url: 'https://openrouter.ai/api/v1', model: 'openai/gpt-oss-20b' },
  openai: { url: 'https://api.openai.com/v1', model: 'gpt-5-nano' },
};

export function loadConfig() {
  const production = env.NODE_ENV === 'production';
  const provider = PROVIDERS[env.LLM_PROVIDER ?? 'groq'] ?? PROVIDERS.groq;
  const jwtSecret = env.JWT_SECRET ?? '';
  if (production && jwtSecret.length < 16) throw new Error('Set JWT_SECRET to a random string of at least 16 characters.');
  if (env.REDIS_URL && !env.DATABASE_URL) throw new Error('REDIS_URL needs DATABASE_URL: instances must share one Postgres.');
  return {
    production,
    port: int(env.PORT, 4000),
    databaseUrl: env.DATABASE_URL || null,
    /** In the home folder, because sync tools such as OneDrive can damage a live database. */
    dataDir: env.DATA_DIR || path.join(homedir(), '.krikbuzz-live', 'pg'),
    redisUrl: env.REDIS_URL || null,
    jwtSecret: jwtSecret || 'local-development-only-secret',
    adminEmail: env.ADMIN_EMAIL || null,
    adminPassword: env.ADMIN_PASSWORD || null,
    /** The brief asks for at least one ball every 3 seconds, so anything slower is capped. */
    ballIntervalMs: Math.min(2900, Math.max(50, int(env.BALL_INTERVAL_MS, 2500))),
    demoOvers: Math.min(50, Math.max(1, int(env.DEMO_OVERS, 10))),
    /** 0 keeps every ball ever bowled. A number keeps only that many games of the demo. */
    keepGames: Math.max(0, int(env.KEEP_GAMES, 0)),
    llm: {
      apiKey: env.LLM_API_KEY || null,
      baseUrl: (env.LLM_BASE_URL || provider.url).replace(/\/$/, ''),
      model: env.LLM_MODEL || provider.model,
      /** Smallest gap between commentary calls. Balls that arrive in between share one call. */
      commentaryGapMs: int(env.COMMENTARY_GAP_MS, 5000),
      /** Every ball gets an AI line. Set to false to write them only while somebody is watching. */
      commentaryAlways: env.COMMENTARY_ALWAYS !== 'false',
      /** Providers often count limits per model, so commentary can have its own. */
      commentaryModel: env.COMMENTARY_MODEL || env.LLM_MODEL || provider.model,
    },
  };
}
export type Config = ReturnType<typeof loadConfig>;
