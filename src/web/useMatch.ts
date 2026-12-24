import { useCallback, useEffect, useReducer, useRef } from 'react';
import { applyBall, type Ball, type MatchConfig, type MatchState, type Team } from '../shared/cricket.ts';
import { api, RequestError, store } from './api.ts';

export interface MatchInfo {
  id: string; title: string; venue: string; overs: number; status: 'upcoming' | 'live' | 'completed'; game: number; lastSeq: number; fans: number;
  teams: { name: string; short: string }[]; batting: string; score: { innings: number; runs: number; wickets: number; overs: string }; result: string | null;
}
export interface Summary { game: number; innings: number; headline: string; highlights: string[]; source: string }
export interface Leader { rank: number; userId: number; name: string; points: number; predictions: number; correct: number }
export interface ChatMessage { id: number; userId: number; name: string; text: string; ts: string }
interface Snapshot { match: MatchInfo; teams: [Team, Team]; state: MatchState; balls: Ball[]; summaries: Summary[]; loops: boolean }

export type Connection = 'connecting' | 'live' | 'reconnecting' | 'offline';
export interface LiveMatch extends Snapshot {
  config: MatchConfig; seq: number; connection: Connection; savedAt: number | null;
  chat: ChatMessage[] | null; chatError: string | null; leaders: Leader[] | null;
}
interface State { data: LiveMatch | null; error: string | null }
type Action =
  | { type: 'reset' } | { type: 'error'; message: string }
  | { type: 'snapshot'; snap: Snapshot; savedAt: number | null }
  | { type: 'balls'; balls: Ball[] } | { type: 'connection'; value: Connection }
  | { type: 'chat'; messages: ChatMessage[]; replace?: boolean } | { type: 'chatError'; message: string }
  | { type: 'message'; msg: any };

function reducer(s: State, a: Action): State {
  if (a.type === 'reset') return { data: null, error: null };
  if (a.type === 'error') return { ...s, error: a.message };
  if (a.type === 'snapshot') {
    const { snap } = a, old = s.data;
    return { error: null, data: {
      ...snap, config: { id: snap.match.id, teams: snap.teams, overs: snap.match.overs }, seq: snap.match.lastSeq,
      connection: a.savedAt ? 'offline' : old?.connection ?? 'connecting', savedAt: a.savedAt, chat: old?.chat ?? null, chatError: null, leaders: null,
    } };
  }
  if (!s.data) return s;
  const d = s.data;
  const next = (x: Partial<LiveMatch>): State => ({ ...s, data: { ...d, ...x } });
  switch (a.type) {
    case 'connection': return next({ connection: a.value, savedAt: a.value === 'live' ? null : d.savedAt });
    case 'balls': {
      // The same engine as the server: the scoreboard is computed from the balls, not sent separately.
      let { state, seq, balls } = d;
      for (const b of a.balls) {
        if (b.seq !== seq + 1) continue;
        if (b.game !== state.game) balls = [];
        state = applyBall(d.config, state, b).state;
        balls = [b, ...balls];
        seq = b.seq;
      }
      return next({ state, seq, balls, leaders: state.game !== d.state.game ? null : d.leaders,
        match: { ...d.match, status: state.complete && !d.loops ? 'completed' : 'live', game: state.game } });
    }
    case 'chat': {
      const seen = new Set(a.messages.map((m) => m.id));
      return next({ chat: [...(d.chat ?? []).filter((m) => !seen.has(m.id)), ...a.messages].sort((x, y) => x.id - y.id).slice(-200), chatError: null });
    }
    case 'chatError': return next({ chatError: a.message });
    case 'message': {
      const m = a.msg;
      if (m.type === 'hello' || m.type === 'presence') return next({ match: { ...d.match, fans: m.fans } });
      if (m.type === 'commentary') return next({ balls: d.balls.map((b) => (b.seq === m.ballSeq ? { ...b, commentary: m.text, commentarySource: 'ai' } : b)) });
      if (m.type === 'over') return next({ leaders: m.leaderboard });
      if (m.type === 'summary') return next({ summaries: [m.summary, ...d.summaries.filter((x) => x.game !== m.summary.game || x.innings !== m.summary.innings)].slice(0, 2) });
      return s;
    }
  }
}

const SILENCE_MS = 12_000; // the server says something at least every 5 seconds

export function useMatch(matchId: string) {
  const [state, dispatch] = useReducer(reducer, { data: null, error: null });
  const seq = useRef(0);
  const key = `kb:match:${matchId}`;

  // Keep the last scorecard for offline use
  useEffect(() => {
    if (!state.data) return;
    const { match, teams, state: st, balls, summaries, loops, seq: lastSeq, savedAt } = state.data;
    if (savedAt) return;
    const t = setTimeout(() => store.set(key, { at: Date.now(), snap: { match: { ...match, lastSeq }, teams, state: st, balls: balls.slice(0, 80), summaries, loops } }), 300);
    return () => clearTimeout(t);
  }, [state.data?.seq, state.data?.summaries, key]);

  const loadChat = useCallback(() => {
    api<{ messages: ChatMessage[] }>(`/matches/${matchId}/chat`)
      .then((r) => dispatch({ type: 'chat', messages: r.messages })).catch((e) => dispatch({ type: 'chatError', message: e.message }));
  }, [matchId]);

  const restart = useRef(() => {});
  useEffect(() => {
    let ws: WebSocket | null = null, retry: ReturnType<typeof setTimeout>, watchdog: ReturnType<typeof setTimeout>;
    let attempts = 0, closed = false, loaded = false, busy = false;
    let queue: Ball[] = [], frame = 0;
    dispatch({ type: 'reset' });

    const flush = () => { frame = 0; const balls = queue; queue = []; if (balls.length) dispatch({ type: 'balls', balls }); };
    const later = () => {
      clearTimeout(retry);
      if (closed) return;
      dispatch({ type: 'connection', value: navigator.onLine ? 'reconnecting' : 'offline' });
      // Random spread, so a server restart does not bring every fan back in the same instant.
      retry = setTimeout(open, Math.min(8000, 400 * 2 ** attempts++) * (0.5 + Math.random()));
    };

    async function open() {
      if (closed || busy) return;
      if (ws && ws.readyState <= WebSocket.OPEN) return;
      busy = true;
      if (!loaded) {
        try {
          const snap = await api<Snapshot>(`/matches/${matchId}`);
          if (closed) return;
          if (snap.offlineCopy) throw new RequestError(0, 'offline', '');
          seq.current = snap.match.lastSeq;
          dispatch({ type: 'snapshot', snap, savedAt: null });
          loaded = true;
          loadChat();
        } catch (e) {
          busy = false;
          if (closed) return;
          const saved = store.get<{ at: number; snap: Snapshot }>(key);
          if ((e as RequestError).status === 0 && saved) dispatch({ type: 'snapshot', snap: saved.snap, savedAt: saved.at });
          else dispatch({ type: 'error', message: (e as Error).message });
          if ((e as RequestError).status !== 404) later();
          return;
        }
      }
      busy = false;
      const sock = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${seq.current}`);
      const alive = () => { clearTimeout(watchdog); watchdog = setTimeout(() => { sock.onclose = null; sock.close(); ws = null; later(); }, SILENCE_MS); };
      alive();
      sock.onmessage = (e) => {
        alive();
        const m = JSON.parse(e.data);
        if (m.type === 'ball') {
          if (m.seq <= seq.current) return;
          if (m.seq !== seq.current + 1) { loaded = false; sock.close(); return; } // away longer than the server keeps: start fresh
          seq.current = m.seq;
          queue.push(m);
          frame ||= window.setTimeout(flush, 16);
          return;
        }
        if (m.type === 'hello') {
          if (m.lastSeq < seq.current) { loaded = false; sock.close(); return; } // server data was reset
          if (attempts > 0) loadChat();
          attempts = 0;
          dispatch({ type: 'connection', value: 'live' });
        }
        if (m.type === 'chat') dispatch({ type: 'chat', messages: [m.message] });
        else { if (frame) { clearTimeout(frame); flush(); } dispatch({ type: 'message', msg: m }); }
      };
      sock.onclose = () => { clearTimeout(watchdog); if (ws === sock) { ws = null; later(); } };
    }

    const now = () => { attempts = Math.max(attempts, 1); clearTimeout(retry); void open(); };
    const lost = () => { dispatch({ type: 'connection', value: 'offline' }); if (ws) { ws.onclose = null; ws.close(); ws = null; } later(); };
    const visible = () => { if (document.visibilityState === 'visible') now(); };
    restart.current = now;
    addEventListener('online', now); addEventListener('offline', lost); document.addEventListener('visibilitychange', visible);
    void open();
    return () => {
      closed = true;
      clearTimeout(retry); clearTimeout(watchdog); clearTimeout(frame);
      removeEventListener('online', now); removeEventListener('offline', lost); document.removeEventListener('visibilitychange', visible);
      if (ws) { ws.onclose = null; ws.close(); }
    };
  }, [matchId, key, loadChat]);

  return { ...state, retry: () => restart.current(), loadChat };
}
