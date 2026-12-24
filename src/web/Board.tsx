import { currentInnings, formatOvers, runRate, strikeRate } from '../shared/cricket.ts';
import type { LiveMatch } from './useMatch.ts';

/** A number on a hand-operated scoreboard: one tin plate per digit, and only the digits that change flip. */
export function Plates({ value, size = 'big' }: { value: string | number; size?: 'big' | 'small' }) {
  const digits = String(value).split('');
  return (
    <span className={`plates ${size}`} aria-hidden="true">
      {digits.map((d, i) => d === '.'
        ? <span key={`dot${i}`} className="plate-dot">.</span>
        : <span key={`${digits.length - i}:${d}`} className="plate">{d}</span>)}
    </span>
  );
}

export function BallMark({ symbol }: { symbol: string }) {
  const kind = symbol.includes('W') ? 'wicket' : symbol === '6' ? 'six' : symbol === '4' ? 'four' : /[a-z]/.test(symbol) ? 'extra' : symbol === '.' ? 'dot' : 'run';
  return <span className={`ball ${kind}`}>{symbol === '.' ? <><span aria-hidden="true">•</span><span className="sr">dot</span></> : symbol === 'W' ? <><span aria-hidden="true">W</span><span className="sr">wicket</span></> : symbol}</span>;
}

export function Board({ m, compact }: { m: LiveMatch; compact: boolean }) {
  const { state: s, config: c } = m;
  const inn = currentInnings(s);
  const batting = c.teams[inn.battingTeam], bowling = c.teams[1 - inn.battingTeam];
  const overs = formatOvers(inn.legalBalls);
  const need = s.target !== null ? s.target - inn.runs : null;
  const ballsLeft = c.overs * 6 - inn.legalBalls;
  const spoken = `${batting.name} ${inn.runs} for ${inn.wickets} after ${overs} overs, run rate ${runRate(inn.runs, inn.legalBalls)}`;

  const line = s.complete ? s.result
    : m.match.status === 'upcoming' ? 'Not started yet'
      : need !== null && need > 0 ? `${batting.short} need ${need} from ${ballsLeft} balls, ${runRate(need, ballsLeft).toFixed(2)} an over`
        : null;
  const rate = `Run rate ${runRate(inn.runs, inn.legalBalls).toFixed(2)}`;

  if (compact) {
    return (
      <section className="board compact" aria-label="Scoreboard">
        <p className="sr">{spoken}</p>
        <div className="compact-row" aria-hidden="true">
          <strong>{batting.short}</strong>
          <span className="compact-score">{inn.runs}/{inn.wickets}</span>
          <span>{overs} overs</span>
          <span className="rate">{rate}</span>
        </div>
        {line && <p className="line">{line}</p>}
      </section>
    );
  }

  const batters = s.complete ? [] : [inn.striker, inn.nonStriker].map((n) => inn.batters.find((b) => b.name === n)!)
    .sort((a, b) => inn.batters.indexOf(a) - inn.batters.indexOf(b));
  const bowlerName = s.current.bowler || s.lastBowler;
  const bowler = inn.bowlers.find((b) => b.name === bowlerName);
  const between = s.current.balls.length === 0;
  const over = between ? inn.overs.at(-1) : s.current;

  return (
    <section className="board" aria-label="Scoreboard">
      <p className="sr">{spoken}</p>
      <div className="board-team">
        <h2>{batting.name}</h2>
        <span>v {bowling.name}</span>
      </div>
      <div className="board-main" aria-hidden="true">
        <div className="slot"><Plates value={inn.runs} /><span>Total</span></div>
        <div className="slot"><Plates value={inn.wickets} /><span>Wickets</span></div>
        <div className="slot overs"><Plates value={overs} /><span>Overs of {c.overs}</span></div>
      </div>
      <p className="line"><span>{rate}</span>{line && <span>{line}</span>}</p>
      {!s.complete && (
        <table className="crease">
          <caption className="sr">At the crease</caption>
          <tbody>
            {batters.map((b) => (
              <tr key={b.name}>
                <th scope="row">{b.name}{b.name === inn.striker && <span className="strike" title="On strike"><span className="sr"> on strike</span></span>}</th>
                <td><Plates value={b.runs} size="small" /><span className="sr">{b.runs} runs</span></td>
                <td className="dim">{b.balls} ball{b.balls === 1 ? '' : 's'}, SR {strikeRate(b.runs, b.balls)}</td>
              </tr>
            ))}
            {bowler && (
              <tr className="bowler">
                <th scope="row">{bowler.name}</th>
                <td><span aria-label={`${bowler.wickets} wickets for ${bowler.runs} runs`} className="figures">{bowler.wickets}-{bowler.runs}</span></td>
                <td className="dim">{formatOvers(bowler.legalBalls)} overs, bowling</td>
              </tr>
            )}
          </tbody>
        </table>
      )}
      <div className="pitch">
        <span className="pitch-label">{over ? `Over ${over.over}` : 'Over 1'}</span>
        <span className="pitch-balls">
          {over?.balls.map((b, i) => <BallMark key={i} symbol={b} />)}
          {!between && Array.from({ length: Math.max(0, 6 - (inn.legalBalls % 6)) }, (_, i) => <span key={`e${i}`} className="ball empty" aria-hidden="true" />)}
        </span>
        <span className="pitch-runs">{over ? `${over.runs} run${over.runs === 1 ? '' : 's'}` : 'about to start'}</span>
      </div>
      {inn.number === 1 && inn.overs.length === 0 && s.previousResult && <p className="previous">Last match: {s.previousResult}</p>}
    </section>
  );
}
