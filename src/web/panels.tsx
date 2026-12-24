import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ballSymbol, BUCKETS, formatOvers, runRate, strikeRate, upcomingOvers, type Ball, type Bucket } from '../shared/cricket.ts';
import { api, type Session } from './api.ts';
import { BallMark } from './Board.tsx';
import type { Leader, LiveMatch } from './useMatch.ts';

const Empty = ({ title, children }: { title: string; children?: React.ReactNode }) => <div className="empty"><strong>{title}</strong>{children}</div>;

// --- Live feed ----------------------------------------------------------------
export function Feed({ m, admin }: { m: LiveMatch; admin: boolean }) {
  const [shown, setShown] = useState(40);
  const [starting, setStarting] = useState<string | null>(null);
  const rows = m.balls.slice(0, shown);
  const overOf = (b: Ball) => m.state.innings.find((i) => i.number === b.innings)?.overs.find((o) => o.over === b.over);
  const canStart = admin && !m.loops && m.match.status !== 'live';
  const start = () => { setStarting('Starting…'); api(`/matches/${m.match.id}/simulate`, { body: {} }).then(() => setStarting(null)).catch((e) => setStarting(e.message)); };

  return (
    <div className="feed">
      {canStart && <p><button className="primary" onClick={start}>Start match</button> {starting}</p>}
      {m.summaries.filter((s) => s.game === m.state.game || (s.game === m.state.game - 1 && m.state.innings[0].overs.length < 2)).slice(0, 1).map((s) => (
        <section key={`${s.game}.${s.innings}`} className="summary" aria-label="Innings summary">
          <h3>{s.headline}</h3>
          <ul>{s.highlights.map((h) => <li key={h}>{h}</li>)}</ul>
          {s.source === 'ai' && <small>Highlights written by AI from the scorecard</small>}
        </section>
      ))}
      {rows.length === 0 && <Empty title="No balls yet"><p>{m.match.status === 'upcoming' ? 'This match has not started. The feed fills in as soon as it does.' : 'The first ball is on its way.'}</p></Empty>}
      <ol className="balls">
        {rows.map((b, i) => {
          const newer = m.balls[i - 1];
          const done = !newer || newer.over !== b.over || newer.innings !== b.innings ? overOf(b) : undefined;
          return (
            <li key={b.seq}>
              {done && (
                <div className="over-end">
                  <strong>End of over {done.over}</strong>
                  <span>{done.runs} runs, {done.bowler}</span>
                  <span>{b.score.runs}/{b.score.wickets}</span>
                </div>
              )}
              <div className={`entry ${b.wicket ? 'is-wicket' : b.runsBat >= 4 ? 'is-boundary' : ''}`}>
                <span className="label">{b.label}</span>
                <BallMark symbol={ballSymbol(b)} />
                <p>{b.commentary}</p>
              </div>
            </li>
          );
        })}
      </ol>
      {shown < m.balls.length && <button className="quiet" onClick={() => setShown(shown + 60)}>Show earlier balls</button>}
    </div>
  );
}

// --- Scorecard ------------------------------------------------------------------
export function Scorecard({ m }: { m: LiveMatch }) {
  const [pick, setPick] = useState<number | null>(null);
  const inn = m.state.innings[Math.min(pick ?? m.state.innings.length, m.state.innings.length) - 1];
  const x = inn.extras;
  const yet = m.config.teams[inn.battingTeam].players.slice(inn.batters.length);
  return (
    <div className="card">
      {m.state.innings.length > 1 && (
        <div className="segmented" role="group" aria-label="Innings">
          {m.state.innings.map((i) => <button key={i.number} aria-pressed={i === inn} onClick={() => setPick(i.number)}>{m.config.teams[i.battingTeam].name}</button>)}
        </div>
      )}
      <h3>{m.config.teams[inn.battingTeam].name} <span className="num">{inn.runs}/{inn.wickets}</span> <small>{formatOvers(inn.legalBalls)} overs</small></h3>
      <table>
        <thead><tr><th scope="col">Batter</th><th scope="col">Runs</th><th scope="col">Balls</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col"><abbr title="Strike rate">SR</abbr></th></tr></thead>
        <tbody>
          {inn.batters.map((b) => (
            <tr key={b.name}><th scope="row">{b.name}<small>{b.out ?? 'not out'}</small></th><td><b>{b.runs}</b></td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td><td>{strikeRate(b.runs, b.balls)}</td></tr>
          ))}
        </tbody>
      </table>
      <p>Extras {x.wide + x.noball + x.bye + x.legbye} (wides {x.wide}, no-balls {x.noball}, byes {x.bye}, leg-byes {x.legbye})</p>
      {yet.length > 0 && !inn.complete && <p>Still to bat: {yet.join(', ')}</p>}
      {inn.bowlers.length > 0 && (
        <table>
          <thead><tr><th scope="col">Bowler</th><th scope="col">Overs</th><th scope="col">Mdns</th><th scope="col">Runs</th><th scope="col">Wkts</th><th scope="col">Econ</th></tr></thead>
          <tbody>
            {inn.bowlers.map((b) => <tr key={b.name}><th scope="row">{b.name}</th><td>{formatOvers(b.legalBalls)}</td><td>{b.maidens}</td><td>{b.runs}</td><td><b>{b.wickets}</b></td><td>{runRate(b.runs, b.legalBalls)}</td></tr>)}
          </tbody>
        </table>
      )}
      {inn.fow.length > 0 && <><h4>Fall of wickets</h4><ol className="fow">{inn.fow.map((f) => <li key={f.wicket}><b>{f.score}/{f.wicket}</b> {f.player}, {f.overs} overs</li>)}</ol></>}
    </div>
  );
}

// --- Predictions -----------------------------------------------------------------
interface Mine { id: number; game: number; innings: number; over: number; bucket: Bucket; status: 'pending' | 'scored' | 'void'; points: number; actualRuns: number | null }

export function Predict({ m, session, login }: { m: LiveMatch; session: Session | null; login: () => void }) {
  const [mine, setMine] = useState<Mine[]>([]);
  const [saving, setSaving] = useState<Bucket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<'match' | 'all'>('match');
  const [board, setBoard] = useState<Leader[] | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const next = upcomingOvers(m.config, m.state, 1, m.loops)[0];
  const inn = m.state.innings[m.state.innings.length - 1];
  const oversDone = `${m.state.game}.${inn.number}.${inn.overs.length}`;
  const picked = next && mine.find((p) => p.game === next.game && p.innings === next.innings && p.over === next.over);
  const legal = inn.legalBalls % 6;
  const wait = m.state.current.balls.length === 0 ? null : 6 - legal;
  const open = m.match.status !== 'completed' && m.connection === 'live';

  useEffect(() => { if (!session) { setMine([]); return; } api(`/matches/${m.match.id}/predictions/me`).then((r) => setMine(r.predictions)).catch(() => {}); }, [session, m.match.id, oversDone]);
  useEffect(() => {
    let stale = false;
    api(`/matches/${m.match.id}/leaderboard?scope=${scope}`).then((r) => { if (!stale) { setBoard(r.leaderboard); setBoardError(null); } }).catch((e) => { if (!stale) setBoardError(e.message); });
    return () => { stale = true; };
  }, [m.match.id, scope, oversDone, mine.length]);
  useEffect(() => setError(null), [next?.over, next?.innings]);

  async function choose(bucket: Bucket) {
    if (!session) return login();
    setSaving(bucket); setError(null);
    try {
      const { prediction } = await api(`/matches/${m.match.id}/predictions`, { body: { innings: next.innings, over: next.over, bucket } });
      setMine((x) => [prediction, ...x]);
    } catch (e) { setError((e as Error).message); } finally { setSaving(null); }
  }

  return (
    <div className="predict">
      {next ? (
        <section aria-labelledby="predict-title">
          <h3 id="predict-title">How many runs in over {next.over}{next.innings !== inn.number || next.game !== m.state.game ? ` of the next innings` : ''}?</h3>
          <p>{picked ? `You picked ${picked.bucket}. Points come in when the over ends.` : wait ? `Closes in ${wait} ball${wait === 1 ? '' : 's'}, when the over starts.` : 'Closes with the next ball.'}</p>
          <div className="buckets" role="group" aria-label="Runs">
            {BUCKETS.map((b) => (
              <button key={b} disabled={!!picked || !!saving || !open} aria-pressed={picked?.bucket === b} onClick={() => choose(b)}>
                <span>{b}</span><small>{saving === b ? 'Saving…' : picked?.bucket === b ? 'Your pick' : 'runs'}</small>
              </button>
            ))}
          </div>
          {!session && <p><button className="link" onClick={login}>Log in</button> to make a prediction.</p>}
          {!open && m.match.status !== 'completed' && <p>Predictions open again when you are back online.</p>}
          {error && <p className="error" role="alert">{error}</p>}
        </section>
      ) : <Empty title="This match is over"><p>There are no overs left to predict.</p></Empty>}

      {mine.length > 0 && (
        <section><h3>Your predictions</h3>
          <ul className="mine">{mine.slice(0, 5).map((p) => (
            <li key={p.id}><span>Innings {p.innings}, over {p.over}</span><span>{p.bucket}</span>
              <span>{p.status === 'scored' ? `${p.actualRuns} runs` : p.status === 'void' ? 'not bowled' : 'waiting'}</span>
              <b className={p.points === 10 ? 'hit' : ''}>{p.status === 'scored' ? `+${p.points}` : ''}</b></li>
          ))}</ul>
        </section>
      )}

      <section>
        <div className="head"><h3>Leaderboard</h3>
          <div className="segmented" role="group" aria-label="Leaderboard period">
            <button aria-pressed={scope === 'match'} onClick={() => { setScope('match'); setBoard(null); }}>This match</button>
            <button aria-pressed={scope === 'all'} onClick={() => { setScope('all'); setBoard(null); }}>All time</button>
          </div>
        </div>
        {boardError && !board ? <p className="error" role="alert">{boardError}</p>
          : !board ? <div className="skeleton lines" aria-label="Loading leaderboard" />
            : board.length === 0 ? <Empty title="No predictions yet"><p>Pick a bucket above to go top of the table.</p></Empty>
              : <ol className="leaders">{board.slice(0, 20).map((l) => (
                <li key={l.userId} className={l.userId === session?.user.id ? 'me' : ''}><span className="rank">{l.rank}</span><span className="who">{l.name}{l.userId === session?.user.id && ' (you)'}</span><span className="dim">{l.correct} of {l.predictions} right</span><b>{l.points}</b></li>
              ))}</ol>}
        <p className="hint">10 points for the right bucket, 3 for the one next to it.</p>
      </section>
    </div>
  );
}

// --- Chat ------------------------------------------------------------------------
export function Chat({ m, session, login, retry }: { m: LiveMatch; session: Session | null; login: () => void; retry: () => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const lastId = m.chat?.at(-1)?.id;
  useEffect(() => { if (atEnd.current && list.current) list.current.scrollTop = list.current.scrollHeight; }, [lastId]);

  async function send(e: FormEvent) {
    e.preventDefault();
    if (!session) return login();
    if (!text.trim() || sending) return;
    setSending(true); setError(null);
    try { await api(`/matches/${m.match.id}/chat`, { body: { text } }); setText(''); atEnd.current = true; } catch (err) { setError((err as Error).message); } finally { setSending(false); }
  }
  return (
    <div className="chat">
      <div ref={list} className="messages" role="log" aria-label="Fan chat" tabIndex={0} onScroll={(e) => { const t = e.currentTarget; atEnd.current = t.scrollHeight - t.scrollTop - t.clientHeight < 60; }}><ul>
        {!m.chat && (m.chatError ? <li className="empty"><strong>Chat did not load</strong><p>{m.chatError}</p><button className="quiet" onClick={retry}>Try again</button></li> : <li className="skeleton lines" aria-label="Loading chat" />)}
        {m.chat?.length === 0 && <li className="empty"><strong>No messages yet</strong><p>Start the conversation.</p></li>}
        {m.chat?.map((c) => (
          <li key={c.id} className={c.userId === session?.user.id ? 'mine' : ''}><b>{c.name}</b> <time dateTime={c.ts}>{new Date(c.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time><p>{c.text}</p></li>
        ))}
      </ul></div>
      {error && <p className="error" role="alert">{error}</p>}
      {session ? (
        <form onSubmit={send}>
          <label className="sr" htmlFor="chat-text">Message</label>
          <input id="chat-text" value={text} onChange={(e) => setText(e.target.value)} maxLength={300} placeholder="Say something about the match" autoComplete="off" />
          <button className="primary" disabled={!text.trim() || sending}>{sending ? 'Sending…' : 'Send'}</button>
        </form>
      ) : <button className="primary wide" onClick={login}>Log in to chat</button>}
    </div>
  );
}

// --- Ask the match ----------------------------------------------------------------
const Recognition: any = (globalThis as any).SpeechRecognition ?? (globalThis as any).webkitSpeechRecognition;

export function Ask({ m }: { m: LiveMatch }) {
  const [text, setText] = useState('');
  const [log, setLog] = useState<{ id: number; q: string; a: string | null; failed?: boolean }[]>([]);
  const [listening, setListening] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const rec = useRef<any>(null);
  const busy = log[0]?.a === null;
  const ideas = useMemo(() => ['Who is the top scorer?', m.state.target ? 'How many runs are needed?' : 'What is the run rate?', 'Who has the best bowling figures?', 'What happened in the last over?'], [m.state.target === null]);
  useEffect(() => () => { rec.current?.abort(); globalThis.speechSynthesis?.cancel(); }, []);

  async function ask(q: string, spoken = false) {
    if (!q.trim() || busy) return;
    const id = Date.now();
    setText('');
    setLog((l) => [{ id, q, a: null }, ...l].slice(0, 20));
    const done = (a: string, failed = false) => setLog((l) => l.map((x) => (x.id === id ? { ...x, a, failed } : x)));
    try {
      const { answer } = await api(`/matches/${m.match.id}/ask`, { body: { question: q } });
      done(answer);
      if (spoken && globalThis.speechSynthesis) { const u = new SpeechSynthesisUtterance(answer); u.lang = 'en-IN'; speechSynthesis.speak(u); }
    } catch (e) { done((e as Error).message, true); }
  }
  function listen() {
    if (listening) { rec.current?.stop(); return; }
    setVoiceError(null);
    const r = rec.current = new Recognition();
    r.lang = 'en-IN'; r.interimResults = true;
    let said = '';
    r.onresult = (e: any) => { said = [...e.results].map((x: any) => x[0].transcript).join(''); setText(said); };
    r.onerror = (e: any) => setVoiceError(e.error === 'not-allowed' ? 'Microphone access is blocked. Allow it in your browser settings to ask by voice.' : 'Nothing was heard. Try again or type your question.');
    r.onend = () => { setListening(false); if (said) void ask(said, true); };
    r.start(); setListening(true);
  }
  return (
    <div className="ask">
      <form onSubmit={(e) => { e.preventDefault(); void ask(text); }}>
        <label htmlFor="ask-text">Ask about this match</label>
        <div className="row">
          <input id="ask-text" value={text} onChange={(e) => setText(e.target.value)} maxLength={300} placeholder={listening ? 'Listening…' : 'Who is the top scorer?'} autoComplete="off" />
          {Recognition && <button type="button" className={`mic ${listening ? 'on' : ''}`} aria-pressed={listening} aria-label={listening ? 'Stop listening' : 'Ask by voice'} onClick={listen}>
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v5a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-3.1A7 7 0 0 0 19 11h-2Z" /></svg></button>}
          <button className="primary" disabled={!text.trim() || busy}>Ask</button>
        </div>
      </form>
      {voiceError && <p className="error" role="alert">{voiceError}</p>}
      <div className="ideas">{ideas.map((i) => <button key={i} onClick={() => ask(i)} disabled={busy}>{i}</button>)}</div>
      <div aria-live="polite" className="answers">
        {log.map((x) => <article key={x.id}><h3>{x.q}</h3><p className={x.failed ? 'error' : ''}>{x.a ?? 'Checking the scorecard…'}</p></article>)}
      </div>
      {!log.length && <p className="hint">Every number in an answer is read from the stored scorecard. If the data cannot answer, it says so.</p>}
    </div>
  );
}
