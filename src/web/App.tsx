import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, setToken, store, whenExpired, type Session } from './api.ts';
import { Board } from './Board.tsx';
import { Ask, Chat, Feed, Predict, Scorecard } from './panels.tsx';
import { useMatch, type MatchInfo } from './useMatch.ts';

const useWide = () => {
  const q = '(min-width: 960px)';
  const [wide, set] = useState(() => matchMedia(q).matches);
  useEffect(() => { const m = matchMedia(q), f = () => set(m.matches); m.addEventListener('change', f); return () => m.removeEventListener('change', f); }, []);
  return wide;
};

type TabId = 'live' | 'card' | 'predict' | 'chat' | 'ask';
const LABELS: Record<TabId, string> = { live: 'Live', card: 'Scorecard', predict: 'Predict', chat: 'Chat', ask: 'Ask' };

function Tabs({ ids, value, onChange, label, children, className = '' }: { ids: TabId[]; value: TabId; onChange: (t: TabId) => void; label: string; children: React.ReactNode; className?: string }) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const move = (e: React.KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const next = ids[(ids.indexOf(value) + step + ids.length) % ids.length];
    onChange(next); refs.current[next]?.focus();
  };
  return (
    <div className={`tabs ${className}`}>
      <div role="tablist" aria-label={label} onKeyDown={move}>
        {ids.map((id) => <button key={id} ref={(el) => { refs.current[id] = el; }} role="tab" id={`tab-${id}`} aria-selected={id === value} aria-controls={`panel-${id}`} tabIndex={id === value ? 0 : -1} onClick={() => onChange(id)}>{LABELS[id]}</button>)}
      </div>
      <div role="tabpanel" tabIndex={0} id={`panel-${value}`} aria-labelledby={`tab-${value}`} className={`panel panel-${value}`} key={value}>{children}</div>
    </div>
  );
}

function AuthDialog({ open, close, done }: { open: boolean; close: () => void; done: (s: Session) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<'signup' | 'login'>('signup');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setError(null); ref.current?.showModal(); } else ref.current?.close(); }, [open]);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true); setError(null);
    try { done(await api<Session>(`/auth/${mode}`, { body: Object.fromEntries(new FormData(e.currentTarget)) })); } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  const up = mode === 'signup';
  return (
    <dialog ref={ref} onClose={close} aria-labelledby="auth-title">
      <form onSubmit={submit}>
        <h2 id="auth-title">{up ? 'Create an account' : 'Log in'}</h2>
        <p>Predict overs, climb the leaderboard and join the chat.</p>
        {up && <label>Name<input name="name" required maxLength={40} autoComplete="nickname" /></label>}
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={up ? 6 : 1} autoComplete={up ? 'new-password' : 'current-password'} />{up && <small>At least 6 characters</small>}</label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary wide" disabled={busy}>{busy ? 'One moment…' : up ? 'Create account' : 'Log in'}</button>
        <button type="button" className="link" onClick={() => { setMode(up ? 'login' : 'signup'); setError(null); }}>{up ? 'I already have an account' : 'Create an account instead'}</button>
        <button type="button" className="close" aria-label="Close" onClick={close}>×</button>
      </form>
    </dialog>
  );
}

function Alerts({ matchId, say }: { matchId: string; say: (t: string) => void }) {
  const supported = 'serviceWorker' in navigator && 'PushManager' in globalThis && import.meta.env.PROD;
  const [on, setOn] = useState(false);
  useEffect(() => { if (supported) navigator.serviceWorker.ready.then((r) => r.pushManager.getSubscription()).then((s) => setOn(!!s)).catch(() => {}); }, [supported]);
  if (!supported) return null;
  async function toggle() {
    try {
      const reg = await navigator.serviceWorker.ready;
      const current = await reg.pushManager.getSubscription();
      if (current) { await api('/push', { method: 'DELETE', body: { endpoint: current.endpoint } }); await current.unsubscribe(); setOn(false); say('Wicket alerts are off'); return; }
      if ((await Notification.requestPermission()) !== 'granted') { say('Notifications are blocked. Allow them in your browser settings to get wicket alerts.'); return; }
      const { key } = await api('/push/key');
      const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
      await api(`/matches/${matchId}/push`, { body: sub.toJSON() });
      setOn(true); say('Wicket alerts are on');
    } catch { say('Wicket alerts could not be turned on in this browser.'); }
  }
  return (
    <button className="icon" aria-pressed={on} aria-label="Wicket alerts" title="Wicket alerts" onClick={toggle}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" d="M6 10a6 6 0 1 1 12 0c0 5 2 6 2 7H4c0-1 2-2 2-7Zm4 10h4" /></svg>
    </button>
  );
}

export function App() {
  const [session, setSession] = useState<Session | null>(() => { const s = store.get<Session>('kb:session'); setToken(s?.token ?? null); return s; });
  const [matchId, setMatchId] = useState(() => new URLSearchParams(location.search).get('match') ?? 'demo');
  const [matches, setMatches] = useState<MatchInfo[]>([]);
  const [authOpen, setAuthOpen] = useState(false);
  const [left, setLeft] = useState<TabId>('live');
  const [right, setRight] = useState<TabId>('predict');
  const [toast, setToast] = useState<string | null>(null);
  const wide = useWide();
  const { data: m, error, retry, loadChat } = useMatch(matchId);

  const save = (s: Session | null) => { setToken(s?.token ?? null); store.set('kb:session', s); setSession(s); };
  useEffect(() => whenExpired(() => { save(null); setToast('You have been logged out. Log in again to continue.'); }), []);
  useEffect(() => { api('/matches').then((r) => setMatches(r.matches)).catch(() => {}); }, [matchId]);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 4000); return () => clearTimeout(t); }, [toast]);

  const open = (id: string) => { setMatchId(id); history.replaceState(null, '', id === 'demo' ? '/' : `/?match=${id}`); };
  const login = () => setAuthOpen(true);

  // Screen readers hear wickets, boundaries and over ends, not every dot ball.
  const newest = m?.balls[0];
  const spoken = newest && (newest.wicket || newest.runsBat >= 4 || (newest.legal && newest.score.legalBalls % 6 === 0))
    ? `${newest.commentary} ${newest.battingTeam} ${newest.score.runs} for ${newest.score.wickets}.` : '';

  const panel = (id: TabId) => {
    if (!m) return null;
    switch (id) {
      case 'live': return <Feed m={m} admin={session?.user.role === 'admin'} />;
      case 'card': return <Scorecard m={m} />;
      case 'predict': return <Predict m={m} session={session} login={login} />;
      case 'chat': return <Chat m={m} session={session} login={login} retry={loadChat} />;
      case 'ask': return <Ask m={m} />;
    }
  };

  const status = !m ? null : m.connection === 'live' ? `Live, ${m.match.fans} ${m.match.fans === 1 ? 'fan' : 'fans'} watching`
    : m.connection === 'offline' ? 'Offline' : m.connection === 'reconnecting' ? 'Reconnecting…' : 'Connecting…';

  return (
    <div className={`app ${wide ? 'wide' : 'narrow'}`}>
      <header>
        <h1>Krikbuzz <span>Live</span></h1>
        <label className="sr" htmlFor="match">Match</label>
        <select id="match" value={matchId} onChange={(e) => open(e.target.value)}>
          {(matches.length ? matches : [{ id: matchId, title: 'Demo match', teams: [] as { short: string }[] }]).map((x) => <option key={x.id} value={x.id}>{x.teams.length ? `${x.teams[0].short} v ${x.teams[1].short}` : x.title}</option>)}
        </select>
        <Alerts matchId={matchId} say={setToast} />
        {session ? <button className="account" onClick={() => { save(null); setToast('Logged out'); }}>Log out</button> : <button className="account" onClick={login}>Log in</button>}
      </header>
      {status && <p className={`status ${m!.connection}`} role="status">
        <span>{status}{m!.savedAt ? `. This scorecard is from ${new Date(m!.savedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` : m!.connection === 'reconnecting' || m!.connection === 'offline' ? '. Missed balls will be filled in.' : ''}</span>
        {m!.connection === 'live' && <span className="venue">{m!.match.venue}</span>}
      </p>}
      <p className="sr" aria-live="polite">{spoken}</p>

      {error && !m ? (
        <main className="fallback"><h2>The match did not load</h2><p>{error}</p><button className="primary" onClick={() => (error.includes('no match') ? open('demo') : retry())}>{error.includes('no match') ? 'Open the demo match' : 'Try again'}</button></main>
      ) : !m ? (
        <main className="fallback" aria-busy="true"><p className="sr" role="status">Loading the match</p><div className="skeleton tall" /><div className="skeleton lines" /></main>
      ) : wide ? (
        <main>
          <div className="col"><Board m={m} compact={false} /><Tabs ids={['live', 'card']} value={left === 'card' ? 'card' : 'live'} onChange={setLeft} label="Match">{panel(left === 'card' ? 'card' : 'live')}</Tabs></div>
          <Tabs className="side" ids={['predict', 'chat', 'ask']} value={right} onChange={setRight} label="Join in">{panel(right)}</Tabs>
        </main>
      ) : (
        <main>
          <Board m={m} compact={left !== 'live'} />
          <Tabs ids={['live', 'card', 'predict', 'chat', 'ask']} value={left} onChange={setLeft} label="Match centre">{panel(left)}</Tabs>
        </main>
      )}
      <AuthDialog open={authOpen} close={() => setAuthOpen(false)} done={(s) => { save(s); setAuthOpen(false); setToast(`Welcome, ${s.user.name}`); }} />
      <div className="toast" role="status">{toast && <span>{toast}</span>}</div>
    </div>
  );
}
