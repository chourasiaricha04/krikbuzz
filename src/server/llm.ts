import { z } from 'zod';
import type { Config } from './config.ts';

export interface Llm {
  enabled: boolean;
  /** Ask for JSON and validate it. Returns null on any failure, so callers always have a fallback path. */
  json<T>(schema: z.ZodType<T>, system: string, input: unknown, opts?: { timeoutMs?: number; maxTokens?: number }): Promise<T | null>;
  status(): { enabled: boolean; model: string; ok: number; failed: number; lastError: string | null };
}

/**
 * `model` can be a comma-separated list. Providers count limits per model, so when one is over its
 * limit or fails, the next is tried. A model that hits a limit is left alone until it may be used again.
 */
export function createLlm(cfg: Pick<Config['llm'], 'apiKey' | 'baseUrl' | 'model'>): Llm {
  const models = cfg.model.split(',').map((m) => m.trim()).filter(Boolean);
  const pausedUntil = new Map<string, number>();
  let ok = 0, failed = 0, lastError: string | null = null;

  async function call(model: string, system: string, input: unknown, timeoutMs: number, maxTokens: number): Promise<unknown> {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model,
        // Reasoning models spend tokens before answering; these tasks do not need it.
        ...(/gpt-oss|gpt-5/.test(model) ? { reasoning_effort: 'low' } : { temperature: 0.4 }),
        ...(/gpt-5/.test(model) ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: JSON.stringify(input) },
        ],
      }),
    });
    if (!res.ok) {
      // Over the limit or a bad key: stop calling this model for a while instead of failing every time.
      if (res.status === 429 || res.status === 401 || res.status === 403) {
        pausedUntil.set(model, Date.now() + Math.min(1800, Number(res.headers.get('retry-after')) || 20) * 1000);
      }
      throw new Error(`${model}: HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const body: any = await res.json();
    const text: string = body.choices?.[0]?.message?.content ?? '';
    return JSON.parse(text.replace(/<think>[\s\S]*?<\/think>/g, '').trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  }

  return {
    enabled: !!cfg.apiKey,
    status: () => ({ enabled: !!cfg.apiKey, model: cfg.model, ok, failed, lastError }),
    async json(schema, system, input, { timeoutMs = 4000, maxTokens = 700 } = {}) {
      if (!cfg.apiKey) return null;
      const deadline = Date.now() + timeoutMs; // shared, so a fallback never makes a fan wait longer
      for (const model of models) {
        const left = deadline - Date.now();
        if (left < 300 || Date.now() < (pausedUntil.get(model) ?? 0)) continue;
        try {
          const out = schema.parse(await call(model, system, input, left, maxTokens));
          ok++;
          return out;
        } catch (e) {
          lastError = e instanceof Error ? e.message.slice(0, 300) : String(e);
          console.warn('[llm]', lastError);
        }
      }
      failed++;
      return null;
    },
  };
}
