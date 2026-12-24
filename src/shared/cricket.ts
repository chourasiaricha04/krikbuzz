/**
 * The scoring engine. Pure functions, no I/O, used by BOTH the server and the web app.
 *
 * The ball log is the source of truth: `applyBall` folds one delivery into a match state,
 * so replaying the same balls always gives the same scorecard.
 */

export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye';
export type WicketKind = 'bowled' | 'caught' | 'lbw' | 'stumped' | 'runout';
export type Bucket = '0-5' | '6-10' | '11+';
export const BUCKETS: Bucket[] = ['0-5', '6-10', '11+'];

export interface Team { name: string; short: string; players: string[] }

export interface MatchConfig {
  id: string;
  teams: [Team, Team];
  overs: number;
}

export interface Wicket { kind: WicketKind; playerOut: string; fielder: string | null }

/** What the simulator decides. Everything else about a ball is derived from the state. */
export interface Delivery {
  bowler: string;
  runsBat: number;
  extras: number;
  extraType: ExtraType | null;
  wicket: Wicket | null;
}

export interface Ball extends Delivery {
  type: 'ball';
  seq: number;
  matchId: string;
  /** The demo match loops forever; `game` says which run-through this ball belongs to. */
  game: number;
  innings: number;
  /** 1-based over number, the same number fans use in predictions. */
  over: number;
  /** Scorecard label, e.g. "3.2". Wides and no-balls carry the label of the ball being re-bowled. */
  label: string;
  legal: boolean;
  striker: string;
  nonStriker: string;
  battingTeam: string;
  bowlingTeam: string;
  /** Total runs from this ball, extras included. */
  runs: number;
  score: { runs: number; wickets: number; legalBalls: number; overs: string; runRate: number };
  commentary: string;
  commentarySource: 'template' | 'ai';
  ts: string;
}

export interface BatterLine {
  name: string; runs: number; balls: number; fours: number; sixes: number;
  out: string | null;
}
export interface BowlerLine {
  name: string; legalBalls: number; runs: number; wickets: number; maidens: number; dots: number;
  wides: number; noballs: number;
}
export interface FallOfWicket { wicket: number; score: number; player: string; overs: string }
export interface OverLine { over: number; runs: number; wickets: number; bowler: string; balls: string[] }

export interface InningsState {
  number: number;
  battingTeam: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  extras: { wide: number; noball: number; bye: number; legbye: number };
  batters: BatterLine[];
  bowlers: BowlerLine[];
  fow: FallOfWicket[];
  /** Completed overs, plus the over that was cut short if the innings ended mid-over. */
  overs: OverLine[];
  striker: string;
  nonStriker: string;
  partnership: { runs: number; balls: number };
  complete: boolean;
}

export interface MatchState {
  game: number;
  innings: InningsState[];
  /** The over in progress. `balls` is empty until its first delivery: that is when predictions lock. */
  current: OverLine;
  lastBowler: string | null;
  freeHit: boolean;
  target: number | null;
  complete: boolean;
  result: string | null;
  previousResult: string | null;
}

export interface OverRef { game: number; innings: number; over: number }

export interface BallEffects {
  overEnded: (OverRef & { runs: number }) | null;
  inningsEnded: { game: number; innings: number } | null;
  matchEnded: boolean;
}

export const formatOvers = (legalBalls: number) => `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
export const runRate = (runs: number, legalBalls: number) =>
  legalBalls === 0 ? 0 : Math.round((runs * 600) / legalBalls) / 100;
export const strikeRate = (runs: number, balls: number) =>
  balls === 0 ? 0 : Math.round((runs * 1000) / balls) / 10;

export const bucketFor = (runs: number): Bucket => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');

/** 10 for the right bucket, 3 for the bucket next to it, otherwise 0. */
export function scorePrediction(bucket: Bucket, actual: Bucket): number {
  const distance = Math.abs(BUCKETS.indexOf(bucket) - BUCKETS.indexOf(actual));
  return distance === 0 ? 10 : distance === 1 ? 3 : 0;
}

const newOver = (over: number): OverLine => ({ over, runs: 0, wickets: 0, bowler: '', balls: [] });
const newBatter = (name: string): BatterLine => ({ name, runs: 0, balls: 0, fours: 0, sixes: 0, out: null });

function newInnings(config: MatchConfig, number: number, battingTeam: number): InningsState {
  const [a, b] = config.teams[battingTeam].players;
  return {
    number, battingTeam, runs: 0, wickets: 0, legalBalls: 0,
    extras: { wide: 0, noball: 0, bye: 0, legbye: 0 },
    batters: [newBatter(a), newBatter(b)], bowlers: [], fow: [], overs: [],
    striker: a, nonStriker: b, partnership: { runs: 0, balls: 0 }, complete: false,
  };
}

/** Teams alternate who bats first from one game to the next. */
export function newGame(config: MatchConfig, game: number, previousResult: string | null = null): MatchState {
  return {
    game, innings: [newInnings(config, 1, (game - 1) % 2)], current: newOver(1),
    lastBowler: null, freeHit: false, target: null, complete: false, result: null, previousResult,
  };
}

export const currentInnings = (s: MatchState) => s.innings[s.innings.length - 1];
export const battingTeam = (c: MatchConfig, s: MatchState) => c.teams[currentInnings(s).battingTeam];
export const bowlingTeam = (c: MatchConfig, s: MatchState) => c.teams[1 - currentInnings(s).battingTeam];

/** Compact symbol for the over strip: "4", "W", "1wd", "2nb", "1lb", "." */
export function ballSymbol(b: Pick<Ball, 'runs' | 'extraType' | 'wicket'>): string {
  if (b.wicket) return b.runs > 0 ? `${b.runs}W` : 'W';
  const suffix = { wide: 'wd', noball: 'nb', bye: 'b', legbye: 'lb' };
  if (b.extraType) return `${b.runs}${suffix[b.extraType]}`;
  return b.runs === 0 ? '.' : String(b.runs);
}

function dismissal(b: Ball): string {
  const w = b.wicket!;
  switch (w.kind) {
    case 'bowled': return `b ${b.bowler}`;
    case 'lbw': return `lbw b ${b.bowler}`;
    case 'caught': return w.fielder === b.bowler ? `c and b ${b.bowler}` : `c ${w.fielder} b ${b.bowler}`;
    case 'stumped': return `st ${w.fielder} b ${b.bowler}`;
    case 'runout': return `run out (${w.fielder})`;
  }
}

/** Fold one ball into the state. Returns a new state; the input is not changed. */
export function applyBall(config: MatchConfig, prev: MatchState, ball: Ball): { state: MatchState; effects: BallEffects } {
  let s: MatchState = structuredClone(prev);
  if (ball.game !== s.game) s = newGame(config, ball.game, s.result ?? s.previousResult);
  const inn = currentInnings(s);
  const effects: BallEffects = { overEnded: null, inningsEnded: null, matchEnded: false };
  const { extraType, runsBat, extras } = ball;
  const legal = extraType !== 'wide' && extraType !== 'noball';

  // Team
  inn.runs += runsBat + extras;
  if (legal) inn.legalBalls++;
  // A no-ball is one penalty run; anything the batters add off the bat is credited to the striker.
  if (extraType) inn.extras[extraType] += extras;

  // Striker: a wide is not a ball faced, a no-ball is
  const striker = inn.batters.find((x) => x.name === inn.striker)!;
  striker.runs += runsBat;
  if (extraType !== 'wide') striker.balls++;
  if (runsBat === 4) striker.fours++;
  if (runsBat === 6) striker.sixes++;
  inn.partnership.runs += runsBat + extras;
  if (legal) inn.partnership.balls++;

  // Bowler: byes and leg-byes are not charged to the bowler
  let bowler = inn.bowlers.find((x) => x.name === ball.bowler);
  if (!bowler) {
    bowler = { name: ball.bowler, legalBalls: 0, runs: 0, wickets: 0, maidens: 0, dots: 0, wides: 0, noballs: 0 };
    inn.bowlers.push(bowler);
  }
  const charged = runsBat + (legal ? 0 : extras);
  bowler.runs += charged;
  if (legal) bowler.legalBalls++;
  if (legal && charged === 0) bowler.dots++;
  if (extraType === 'wide') bowler.wides += extras;
  if (extraType === 'noball') bowler.noballs++;

  // Over
  s.current.bowler = ball.bowler;
  s.current.runs += runsBat + extras;
  s.current.balls.push(ballSymbol(ball));

  // Wicket
  if (ball.wicket) {
    inn.wickets++;
    s.current.wickets++;
    if (ball.wicket.kind !== 'runout') bowler.wickets++;
    const out = ball.wicket.playerOut;
    inn.batters.find((x) => x.name === out)!.out = dismissal(ball);
    inn.fow.push({ wicket: inn.wickets, score: inn.runs, player: out, overs: formatOvers(inn.legalBalls) });
    if (inn.wickets < 10) {
      const next = config.teams[inn.battingTeam].players[inn.batters.length];
      inn.batters.push(newBatter(next));
      if (inn.striker === out) inn.striker = next; else inn.nonStriker = next;
      inn.partnership = { runs: 0, balls: 0 };
    }
  }

  // Batters cross on odd completed runs. The one-run penalty of a wide or no-ball is not run.
  const ran = runsBat + (legal ? extras : extras - 1);
  if (ran % 2 === 1) [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];

  s.freeHit = extraType === 'noball' || (s.freeHit && extraType === 'wide');

  const overDone = legal && inn.legalBalls % 6 === 0;
  const chased = s.target !== null && inn.runs >= s.target;
  const inningsDone = inn.wickets >= 10 || inn.legalBalls >= config.overs * 6 || chased;

  if (overDone || inningsDone) {
    effects.overEnded = { game: s.game, innings: inn.number, over: s.current.over, runs: s.current.runs };
    // Maiden: six legal balls and nothing charged to the bowler
    if (overDone && s.current.balls.every((x) => x === '.' || x === 'W' || /^\d+l?b$/.test(x))) bowler.maidens++;
    inn.overs.push(s.current);
    s.lastBowler = ball.bowler;
    s.current = newOver(s.current.over + 1);
    if (overDone) [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];
  }

  if (inningsDone) {
    inn.complete = true;
    effects.inningsEnded = { game: s.game, innings: inn.number };
    s.freeHit = false;
    if (inn.number === 1) {
      s.target = inn.runs + 1;
      s.innings.push(newInnings(config, 2, 1 - inn.battingTeam));
      s.current = newOver(1);
      s.lastBowler = null;
    } else {
      s.complete = true;
      effects.matchEnded = true;
      s.result = matchResult(config, s);
    }
  }
  return { state: s, effects };
}

function matchResult(config: MatchConfig, s: MatchState): string {
  const [first, second] = s.innings;
  if (second.runs === first.runs) return 'Match tied';
  if (second.runs > first.runs) {
    const left = 10 - second.wickets;
    return `${config.teams[second.battingTeam].name} won by ${left} wicket${left === 1 ? '' : 's'}`;
  }
  const by = first.runs - second.runs;
  return `${config.teams[first.battingTeam].name} won by ${by} run${by === 1 ? '' : 's'}`;
}

/** Turn a delivery into a complete ball record for the given state. */
export function buildBall(config: MatchConfig, prev: MatchState, d: Delivery, seq: number, ts: string, loops: boolean): Ball {
  let s = prev;
  if (s.complete) {
    if (!loops) throw new Error('match is complete');
    s = newGame(config, s.game + 1, s.result);
  }
  const inn = currentInnings(s);
  const legal = d.extraType !== 'wide' && d.extraType !== 'noball';
  const runs = d.runsBat + d.extras;
  const legalBalls = inn.legalBalls + (legal ? 1 : 0);
  return {
    type: 'ball', seq, matchId: config.id, game: s.game, innings: inn.number, over: s.current.over,
    label: `${Math.floor(inn.legalBalls / 6)}.${(inn.legalBalls % 6) + 1}`, legal,
    striker: inn.striker, nonStriker: inn.nonStriker, ...d,
    battingTeam: battingTeam(config, s).name, bowlingTeam: bowlingTeam(config, s).name, runs,
    score: {
      runs: inn.runs + runs, wickets: inn.wickets + (d.wicket ? 1 : 0), legalBalls,
      overs: formatOvers(legalBalls), runRate: runRate(inn.runs + runs, legalBalls),
    },
    commentary: '', commentarySource: 'template', ts,
  };
}

/**
 * Overs that have not started yet, soonest first. An over has started once its first
 * delivery (even a wide) is bowled. After the last over of a game the list continues
 * into the next innings, and into the next game when the match loops.
 */
export function upcomingOvers(config: MatchConfig, s: MatchState, count: number, loops: boolean): OverRef[] {
  const out: OverRef[] = [];
  let ref: OverRef | null;
  if (s.complete) ref = loops ? { game: s.game + 1, innings: 1, over: 1 } : null;
  else {
    ref = { game: s.game, innings: currentInnings(s).number, over: s.current.over };
    if (s.current.balls.length > 0) ref = after(ref);
  }
  while (ref && out.length < count) { out.push(ref); ref = after(ref); }
  return out;

  function after(r: OverRef): OverRef | null {
    if (r.over < config.overs) return { ...r, over: r.over + 1 };
    if (r.innings === 1) return { game: r.game, innings: 2, over: 1 };
    return loops ? { game: r.game + 1, innings: 1, over: 1 } : null;
  }
}
