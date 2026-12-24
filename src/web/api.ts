export interface User { id: number; email: string; name: string; role: 'fan' | 'admin' }
export interface Session { token: string; user: User }

export class RequestError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

let token: string | null = null;
let onExpired = () => {};
export const setToken = (t: string | null) => { token = t; };
export const whenExpired = (f: () => void) => { onExpired = f; };

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T & { offlineCopy?: boolean }> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      headers: { ...(opts.body !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch { throw new RequestError(0, 'offline', 'You are offline. Check your connection and try again.'); }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && token) onExpired();
    throw new RequestError(res.status, data?.error?.code ?? 'unknown', data?.error?.message ?? 'The server did not respond properly. Try again.');
  }
  return res.headers.get('x-offline-copy') ? { ...data, offlineCopy: true } : data;
}

export const store = {
  get<T>(key: string): T | null { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } },
  set(key: string, value: unknown) { try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or blocked */ } },
};
