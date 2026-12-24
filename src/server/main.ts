import { loadConfig } from './config.ts';
import { startServer } from './app.ts';

const cfg = loadConfig();
const app = await startServer(cfg);
console.log(`Krikbuzz Live on http://localhost:${app.port}`);
console.log(`  database: ${cfg.databaseUrl ? 'Postgres' : 'embedded (no DATABASE_URL)'} | redis: ${cfg.redisUrl ? 'on' : 'off'} | AI: ${cfg.llm.apiKey ? cfg.llm.model : 'off (no LLM_API_KEY), using built-in fallbacks'}`);

let closing = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(1), 8000).unref();
    await app.close();
    process.exit(0);
  });
}
