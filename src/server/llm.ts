import { z } from 'zod';
import type { Config } from './config.ts';

export interface Llm {
  enabled: boolean;
  /** Ask for JSON and validate it. Returns null on any failure, so callers always have a fallback path. */
  json<T>(schema: z.ZodType<T>, system: string, input: unknown, opts?: { timeoutMs?: number; maxTokens?: number }): Promise<T | null>;
  status(): { enabled: boolean; model: string; ok: number; failed: number; lastError: string | null };
}

export function createLlm(cfg: Config['llm']): Llm {
  let ok = 0, failed = 0, lastError: string | null = null;
  let pausedUntil = 0;
  return {
    enabled: !!cfg.apiKey,
    status: () => ({ enabled: !!cfg.apiKey, model: cfg.model, ok, failed, lastError }),
    async json(schema, system, input, { timeoutMs = 4000, maxTokens = 700 } = {}) {
      if (!cfg.apiKey || Date.now() < pausedUntil) return null;
      try {
        const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
          signal: AbortSignal.timeout(timeoutMs),
          body: JSON.stringify({
            model: cfg.model,
            // Reasoning models spend tokens before answering; these tasks do not need it.
            ...(/gpt-oss|gpt-5/.test(cfg.model) ? { reasoning_effort: 'low' } : { temperature: 0.4 }),
            ...(/gpt-5/.test(cfg.model) ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: JSON.stringify(input) },
            ],
          }),
        });
        if (!res.ok) {
          // Over quota or a bad key: stop calling for a while instead of failing on every ball.
          if (res.status === 429 || res.status === 401 || res.status === 403) {
            pausedUntil = Date.now() + Math.min(120, Number(res.headers.get('retry-after')) || 20) * 1000;
          }
          throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        }
        const body: any = await res.json();
        const text: string = body.choices?.[0]?.message?.content ?? '';
        const out = schema.parse(JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')));
        ok++;
        return out;
      } catch (e) {
        failed++;
        lastError = e instanceof Error ? e.message.slice(0, 300) : String(e);
        console.warn('[llm]', lastError);
        return null;
      }
    },
  };
}
