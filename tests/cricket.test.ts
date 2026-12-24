import { describe, expect, it } from 'vitest';
import { applyBall, bucketFor, buildBall, currentInnings, newGame, scorePrediction, upcomingOvers, type Delivery, type MatchState } from '../src/shared/cricket.ts';
import { nextDelivery, seededRng } from '../src/shared/simulate.ts';
import { seedMatches } from '../src/shared/teams.ts';

const c = seedMatches(5)[0];
const [A, B] = c.teams;
const bowler = B.players[10], other = B.players[9];
const d = (x: Partial<Delivery> = {}): Delivery => ({ bowler, runsBat: 0, extras: 0, extraType: null, wicket: null, ...x });
function play(ds: Delivery[], from: MatchState = newGame(c, 1)) {
  let s = from; const effects = [];
  for (const [i, x] of ds.entries()) { const r = applyBall(c, s, buildBall(c, s, x, i + 1, '', true)); s = r.state; effects.push(r.effects); }
  return { s, effects, inn: s.innings[0] };
}

describe('scoring', () => {
  it('counts only legal balls towards overs', () => {
    const { inn } = play([d(), d({ extraType: 'wide', extras: 1 }), d({ extraType: 'noball', extras: 1, runsBat: 4 }), d({ runsBat: 1 })]);
    expect(inn.legalBalls).toBe(2);
    expect(inn.runs).toBe(7);
    expect(inn.extras).toEqual({ wide: 1, noball: 1, bye: 0, legbye: 0 });
  });
  it('credits a no-ball four to the batter, and does not count a wide as a ball faced', () => {
    const { inn } = play([d({ extraType: 'wide', extras: 1 }), d({ extraType: 'noball', extras: 1, runsBat: 4 })]);
    expect(inn.batters[0]).toMatchObject({ runs: 4, balls: 1, fours: 1 });
  });
  it('does not charge byes and leg-byes to the bowler, but does charge wides and no-balls', () => {
    const { inn } = play([d({ extraType: 'bye', extras: 4 }), d({ extraType: 'legbye', extras: 1 }), d({ extraType: 'wide', extras: 2 }), d({ extraType: 'noball', extras: 1 })]);
    expect(inn.bowlers[0].runs).toBe(3);
    expect(inn.runs).toBe(8);
  });
  it('rotates strike on odd runs and at the end of an over', () => {
    expect(play([d({ runsBat: 1 })]).inn.striker).toBe(A.players[1]);
    expect(play([d({ runsBat: 2 })]).inn.striker).toBe(A.players[0]);
    expect(play([d({ extraType: 'wide', extras: 1 })]).inn.striker).toBe(A.players[0]);
    expect(play(Array(6).fill(d())).inn.striker).toBe(A.players[1]);
    expect(play([...Array(5).fill(d()), d({ runsBat: 1 })]).inn.striker).toBe(A.players[0]);
  });
  it('credits wickets to the bowler except run-outs', () => {
    const w = (kind: 'bowled' | 'runout', playerOut: string) => d({ wicket: { kind, playerOut, fielder: kind === 'runout' ? other : null } });
    const { inn } = play([w('bowled', A.players[0]), w('runout', A.players[1])]);
    expect(inn.wickets).toBe(2);
    expect(inn.bowlers[0].wickets).toBe(1);
    expect([inn.striker, inn.nonStriker]).toEqual([A.players[2], A.players[3]]);
  });
  it('counts a maiden with leg-byes but not one with a wide', () => {
    expect(play([...Array(5).fill(d()), d({ extraType: 'legbye', extras: 1 })]).inn.bowlers[0].maidens).toBe(1);
    expect(play([d({ extraType: 'wide', extras: 1 }), ...Array(6).fill(d())]).inn.bowlers[0].maidens).toBe(0);
  });
  it('ends the innings at the over limit, then ends the match when the target is passed', () => {
    const first = play([...Array(29).fill(d()), d({ runsBat: 4 })]);
    expect(first.s.target).toBe(5);
    expect(first.effects.at(-1)!.inningsEnded).toEqual({ game: 1, innings: 1 });
    const chase = play([d({ bowler: A.players[10], runsBat: 6 })], first.s);
    expect(chase.s.complete).toBe(true);
    expect(chase.s.result).toBe(`${B.name} won by 10 wickets`);
    expect(chase.effects[0].overEnded).toMatchObject({ innings: 2, over: 1, runs: 6 });
  });
  it('all out after ten wickets, and a tie is a tie', () => {
    let s = newGame(c, 1);
    for (let i = 0; i < 10; i++) s = play([d({ wicket: { kind: 'bowled', playerOut: currentInnings(s).striker, fielder: null } })], s).s;
    expect(s.innings).toHaveLength(2);
    expect(s.innings[0].wickets).toBe(10);
    s = play(Array(30).fill(d()), s).s;
    expect(s.result).toBe('Match tied');
  });
});

describe('predictions', () => {
  it.each([[0, '0-5'], [5, '0-5'], [6, '6-10'], [10, '6-10'], [11, '11+'], [36, '11+']])('%i runs is bucket %s', (r, b) => expect(bucketFor(r)).toBe(b));
  it('gives 10, 3 or 0', () => {
    expect(scorePrediction('6-10', '6-10')).toBe(10);
    expect(scorePrediction('0-5', '6-10')).toBe(3);
    expect(scorePrediction('11+', '6-10')).toBe(3);
    expect(scorePrediction('0-5', '11+')).toBe(0);
  });
  it('closes an over on its first delivery, even a wide', () => {
    const next = (s: MatchState) => upcomingOvers(c, s, 1, true)[0];
    expect(next(newGame(c, 1))).toEqual({ game: 1, innings: 1, over: 1 });
    expect(next(play([d({ extraType: 'wide', extras: 1 })]).s).over).toBe(2);
    expect(next(play(Array(6).fill(d())).s).over).toBe(2);
    expect(next(play(Array(25).fill(d())).s)).toEqual({ game: 1, innings: 2, over: 1 });
  });
});

it('300 simulated matches obey the laws and always add up', () => {
  const rng = seededRng(42);
  let s = newGame(c, 1), seq = 0, games = 0, runs = 0;
  let extrasRuns = 0;
  while (games < 300) {
    const ball = buildBall(c, s, nextDelivery(c, s, rng), ++seq, '', true);
    if (s.freeHit && ball.wicket) expect(ball.wicket.kind).toBe('runout');
    const r = applyBall(c, s, ball);
    s = r.state;
    const inn = s.innings[ball.innings - 1];
    if (r.effects.inningsEnded) {
      extrasRuns = Object.values(inn.extras).reduce((a, b) => a + b);
      expect(inn.batters.reduce((t, b) => t + b.runs, 0) + extrasRuns).toBe(inn.runs);
      expect(inn.overs.reduce((t, o) => t + o.runs, 0)).toBe(inn.runs);
      expect(inn.bowlers.reduce((t, b) => t + b.legalBalls, 0)).toBe(inn.legalBalls);
      expect(inn.bowlers.every((b) => b.legalBalls <= 6)).toBe(true);
      expect(inn.overs.every((o, i) => i === 0 || o.bowler !== inn.overs[i - 1].bowler)).toBe(true);
      expect(inn.legalBalls).toBeLessThanOrEqual(30);
      expect(inn.wickets).toBeLessThanOrEqual(10);
      runs += inn.runs;
    }
    expect(ball.score).toMatchObject({ runs: inn.runs, wickets: inn.wickets, legalBalls: inn.legalBalls });
    if (r.effects.matchEnded) games++;
  }
  expect(runs / 600).toBeGreaterThan(35); // believable five-over totals
  expect(runs / 600).toBeLessThan(65);
});
