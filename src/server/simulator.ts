import { randomUUID } from 'node:crypto';
import { nextDelivery, type Rng } from '../shared/simulate.ts';
import type { Bus } from './bus.ts';
import type { createCommentator } from './commentary.ts';
import type { Llm } from './llm.ts';
import type { Push } from './push.ts';
import { LeaseLost, type Store } from './store.ts';
import { summarise } from './summary.ts';

/**
 * Bowls the balls. Every instance runs this, but a match is bowled only by the instance that
 * holds its lease in the database; if that one dies, another takes over within a few seconds
 * and carries on from the stored state.
 */
export function createSimulator(deps: {
  store: Store; bus: Bus; llm: Llm; hasAudience: (matchId: string) => boolean; push: Push | null; commentator: ReturnType<typeof createCommentator>;
  intervalMs: number; keepGames: number; rng?: Rng;
}) {
  const { store, bus, llm, hasAudience, push, commentator, intervalMs, keepGames, rng = Math.random } = deps;
  const id = randomUUID();
  const timers = new Map<string, NodeJS.Timeout>();
  let stopped = false;
  const background = (name: string, p: Promise<unknown>) => { p.catch((e) => console.error(`[${name}]`, e.message)); };

  async function bowl(matchId: string) {
    const { ball, state, effects, match } = await store.recordBall(matchId, id, (m) => nextDelivery(m, m.state, rng));
    bus.publish({ matchId, msg: ball as any });
    // From here on nothing can delay the feed.
    commentator.enqueue(ball, match.teams.flatMap((t) => t.players));
    if (ball.wicket && push) background('push', push.wicket(ball));
    if (effects.overEnded) {
      background('leaderboard', store.leaderboard(matchId, state.game, 20).then((leaderboard) =>
        bus.publish({ matchId, msg: { type: 'over', ...effects.overEnded, leaderboard } })));
    }
    if (effects.inningsEnded) {
      background('summary', summarise(hasAudience(matchId) ? llm : null, match, state, effects.inningsEnded.innings).then(async (summary) => {
        await store.saveSummary(matchId, summary);
        bus.publish({ matchId, msg: { type: 'summary', summary } });
      }));
    }
    if (effects.matchEnded && match.loops) background('prune', store.prune(matchId, state.game, keepGames));
    return !(effects.matchEnded && !match.loops);
  }

  function run(matchId: string, due: number) {
    timers.set(matchId, setTimeout(async () => {
      let more = true;
      try { more = await bowl(matchId); } catch (e) {
        if (e instanceof LeaseLost) more = false;
        else console.error('[simulator]', (e as Error).message);
      }
      if (!more || stopped) { timers.delete(matchId); return; }
      // Schedule from when the ball was due, not when it finished, so slow writes do not add up.
      run(matchId, Math.max(due + intervalMs, Date.now()));
    }, Math.max(0, due - Date.now())));
  }

  async function claim() {
    try {
      for (const matchId of await store.claimMatches(id)) if (!timers.has(matchId) && !stopped) run(matchId, Date.now() + Math.min(intervalMs, 500));
    } catch (e) { console.error('[simulator] claim failed:', (e as Error).message); }
  }
  const poll = setInterval(claim, 1000);
  void claim();

  return {
    claim,
    async stop() {
      stopped = true;
      clearInterval(poll);
      timers.forEach(clearTimeout);
      await store.releaseMatches(id).catch(() => {});
    },
  };
}
