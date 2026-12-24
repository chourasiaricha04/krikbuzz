import {
  currentInnings, bowlingTeam, newGame,
  type Delivery, type MatchConfig, type MatchState, type WicketKind,
} from './cricket.ts';

export type Rng = () => number;

/** Small seedable generator so tests can replay the same match. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: Rng, table: [T, number][]): T {
  const total = table.reduce((n, [, w]) => n + w, 0);
  let r = rng() * total;
  for (const [value, w] of table) { r -= w; if (r < 0) return value; }
  return table[table.length - 1][0];
}

/** The last six in the order bowl. No one bowls twice in a row or more than a fifth of the overs. */
function chooseBowler(config: MatchConfig, s: MatchState, rng: Rng): string {
  if (s.current.balls.length > 0) return s.current.bowler;
  const inn = currentInnings(s);
  const pool = bowlingTeam(config, s).players.slice(-6);
  const limit = Math.max(1, Math.ceil(config.overs / 5)) * 6;
  const bowled = (name: string) => inn.bowlers.find((b) => b.name === name)?.legalBalls ?? 0;
  const free = pool.filter((n) => n !== s.lastBowler && bowled(n) < limit);
  return free[Math.floor(rng() * free.length)];
}

export function nextDelivery(config: MatchConfig, prev: MatchState, rng: Rng): Delivery {
  const s = prev.complete ? newGame(config, prev.game + 1) : prev;
  const inn = currentInnings(s);
  const bowler = chooseBowler(config, s, rng);
  const fielders = bowlingTeam(config, s).players;
  const base: Delivery = { bowler, runsBat: 0, extras: 0, extraType: null, wicket: null };

  // Top order scores faster and gets out less; the last overs are hit harder.
  const position = config.teams[inn.battingTeam].players.indexOf(inn.striker);
  const tail = position >= 7;
  const death = inn.legalBalls >= config.overs * 6 * 0.75;

  const kind = pick(rng, [['bat', 100], ['wide', 4.5], ['noball', 0.9], ['bye', 0.8], ['legbye', 1.8]] as [string, number][]);
  if (kind === 'wide') return { ...base, extraType: 'wide', extras: pick(rng, [[1, 92], [2, 5], [5, 3]]) };
  if (kind === 'noball') return { ...base, extraType: 'noball', extras: 1, runsBat: pick(rng, [[0, 40], [1, 30], [4, 18], [6, 12]]) };
  if (kind === 'bye') return { ...base, extraType: 'bye', extras: pick(rng, [[1, 75], [4, 25]]) };
  if (kind === 'legbye') return { ...base, extraType: 'legbye', extras: pick(rng, [[1, 88], [2, 6], [4, 6]]) };

  const outcome = pick(rng, [
    [0, tail ? 40 : 30], [1, 37], [2, 7], [3, 0.6], [4, tail ? 7 : 13], [6, (tail ? 3 : 6) + (death ? 4 : 0)],
    ['W', (tail ? 9 : 4.8) + (death ? 2 : 0)],
  ] as [number | 'W', number][]);
  if (outcome !== 'W') return { ...base, runsBat: outcome };

  let wicket = pick<WicketKind>(rng, [['caught', 58], ['bowled', 20], ['lbw', 11], ['runout', 7], ['stumped', 4]]);
  // On a free hit only a run-out counts.
  if (s.freeHit && wicket !== 'runout') return { ...base, runsBat: 1 };
  const keeper = fielders[4];
  const fielder = wicket === 'caught' ? fielders[Math.floor(rng() * fielders.length)]
    : wicket === 'stumped' ? keeper
      : wicket === 'runout' ? fielders[Math.floor(rng() * 6)] : null;
  const playerOut = wicket === 'runout' && rng() < 0.5 ? inn.nonStriker : inn.striker;
  return { ...base, wicket: { kind: wicket, playerOut, fielder } };
}
