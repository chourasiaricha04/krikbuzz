import { z } from 'zod';
import type { Ball } from '../shared/cricket.ts';
import type { Bus } from './bus.ts';
import type { Config } from './config.ts';
import type { Llm } from './llm.ts';
import type { Store } from './store.ts';
import { namesGrounded, numbersGrounded } from './grounding.ts';

const last = (name: string) => name.split(' ').at(-1)!;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Instant, always-true line. Fans see this first; the AI line replaces it when it arrives. */
export function templateCommentary(b: Ball): string {
  const who = `${last(b.bowler)} to ${last(b.striker)}`;
  if (b.wicket) {
    const out = last(b.wicket.playerOut), f = b.wicket.fielder && last(b.wicket.fielder);
    const how = {
      bowled: `bowled by ${last(b.bowler)}`, lbw: `lbw to ${last(b.bowler)}`,
      caught: b.wicket.fielder === b.bowler ? `caught and bowled by ${last(b.bowler)}` : `caught by ${f} off ${last(b.bowler)}`,
      stumped: `stumped by ${f} off ${last(b.bowler)}`, runout: `run out by ${f}`,
    }[b.wicket.kind];
    return `Wicket! ${out} is ${how}. ${b.score.runs}/${b.score.wickets}.`;
  }
  if (b.extraType === 'wide') return `${who}, wide. ${plural(b.runs, 'run')} added.`;
  if (b.extraType === 'noball') return `${who}, no-ball. ${plural(b.runs, 'run')} from it and a free hit next.`;
  if (b.extraType === 'bye') return `${who}, ${plural(b.runs, 'bye')}.`;
  if (b.extraType === 'legbye') return `${who}, ${plural(b.runs, 'leg-bye')}.`;
  if (b.runs === 6) return `Six! ${last(b.striker)} clears the rope off ${last(b.bowler)}.`;
  if (b.runs === 4) return `Four! ${last(b.striker)} finds the boundary off ${last(b.bowler)}.`;
  if (b.runs === 0) return `${who}, no run.`;
  return `${who}, ${plural(b.runs, 'run')}.`;
}

/** Everything the model is told about a ball. Nothing else about the match is sent. */
export const ballFacts = (b: Ball) => ({
  seq: b.seq, ball: b.label, bowler: b.bowler, batter: b.striker, runs: b.runs, runs_off_bat: b.runsBat,
  extra: b.extraType, wicket: b.wicket && { how: b.wicket.kind, out: b.wicket.playerOut, fielder: b.wicket.fielder },
  score_after: `${b.score.runs}/${b.score.wickets}`, overs_after: b.score.overs,
});

// Details the simulator does not produce. If the model adds one, it made it up.
const INVENTED = /\b(covers?|mid-?(?:on|off|wicket)|long-?(?:on|off)|point|square|fine leg|third man|gully|slips?|yorkers?|googl(?:y|ies)|bouncers?|full toss|leg-?break|off-?break|inswing\w*|outswing\w*|pull(?:s|ed)?|hook(?:s|ed)?|sweeps?|swept|reverse|cuts?|driv(?:e|es|en|ing)|flick(?:s|ed)?|glanc\w+|loft\w*|edge[sd]?|scoops?|kmph|metres?|meters?|crowd|debut|career)\b/i;

export function commentaryIsGrounded(text: string, b: Ball, squad: string[]): boolean {
  const t = text.toLowerCase();
  if (text.length < 8 || text.length > 180 || /\n/.test(text)) return false;
  const { seq, ...facts } = ballFacts(b);
  if (!numbersGrounded(text, JSON.stringify(facts))) return false;
  const people = [b.bowler, b.striker, ...(b.wicket ? [b.wicket.playerOut, b.wicket.fielder ?? ''] : [])].filter(Boolean);
  if (!namesGrounded(text, squad, people)) return false;
  if (INVENTED.test(t)) return false;
  if (/\b(four|fours)\b/.test(t) && b.runs !== 4) return false;
  if (/\b(six|sixer|sixes|maximum)\b/.test(t) && b.runs !== 6) return false;
  if (/\bboundar(y|ies)\b/.test(t) && b.runsBat !== 4 && b.runsBat !== 6) return false;
  if (/\b(wide|wides)\b/.test(t) !== (b.extraType === 'wide')) return false;
  if (/\bno-?\s?ball\b/.test(t) && b.extraType !== 'noball') return false;
  if (/\b(out|wicket|dismiss\w*|departs?|falls?|stumped|lbw|caught)\b/.test(t) && !b.wicket) return false;
  if (b.wicket && !/\b(out|wicket|gone|dismiss\w*|departs?|falls?|bowled|stumped|lbw|caught)\b/.test(t)) return false;
  if (/\b(dot|no run|scoreless)\b/.test(t) && b.runs !== 0) return false;
  if (/\b(single)\b/.test(t) && b.runs !== 1) return false;
  return true;
}

const SYSTEM = `You write one-line live cricket commentary. The input is JSON with "balls"; each entry is everything that is known about that ball.
Reply with JSON only: {"lines":[{"seq":<seq>,"text":"<one lively sentence, at most 20 words>"}]} with one entry per ball.
Rules:
- Use only the facts given. Every number you write must be in that ball's data.
- Do not describe the shot, the direction, the type of delivery, the fielding position, the crowd or the match situation. None of that is in the data.
- Name only players listed for that ball. "out" is the player dismissed.
- Say a ball is a wide, no-ball, four, six or wicket only if the data says so, and always say so when it does.`;
const Lines = z.object({ lines: z.array(z.object({ seq: z.coerce.number(), text: z.string() })) });

const MAX_TRIES = 4;
const MAX_WAITING = 400;
interface Job { ball: Ball; squad: string[]; tries: number }

/**
 * Commentary runs beside the live feed, never in it: the ball has been stored and sent before
 * it is queued here. One request is in flight at a time and covers several waiting balls, newest
 * first, so what fans are looking at is written first. A line that fails the fact check is asked
 * for again, and if the provider is unavailable the balls wait and are filled in afterwards.
 */
export function createCommentator(deps: { llm: Llm; store: Store; bus: Bus; cfg: Config['llm']; hasViewers: (matchId: string) => boolean }) {
  const { llm, store, bus, cfg } = deps;
  const waiting: Job[] = [];
  let running = false, stopped = false;

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (waiting.length && !stopped) {
        const started = Date.now();
        const batch = waiting.splice(-16);
        const out = await llm.json(Lines, SYSTEM, { balls: batch.map((x) => ballFacts(x.ball)) }, { timeoutMs: 20_000, maxTokens: 2500 });
        const again: Job[] = [];
        for (const job of batch) {
          const { ball, squad } = job;
          const text = out?.lines.find((l) => l.seq === ball.seq)?.text.trim();
          if (text && commentaryIsGrounded(text, ball, squad)) {
            await store.setCommentary(ball.matchId, ball.seq, text);
            bus.publish({ matchId: ball.matchId, msg: { type: 'commentary', ballSeq: ball.seq, text, source: 'ai' } });
          } else if (!out) again.push(job); // the provider failed, which is not the ball's fault
          else if (++job.tries < MAX_TRIES) again.push(job);
        }
        waiting.unshift(...again);
        waiting.splice(0, Math.max(0, waiting.length - MAX_WAITING));
        const gap = out ? cfg.commentaryGapMs : Math.max(cfg.commentaryGapMs, 1000);
        await new Promise((r) => setTimeout(r, Math.max(0, gap - (Date.now() - started))));
      }
    } catch (e) { console.error('[commentary]', e); } finally { running = false; }
  }

  return {
    enqueue(ball: Ball, squad: string[]) {
      if (!llm.enabled || stopped || !(cfg.commentaryAlways || deps.hasViewers(ball.matchId))) return;
      waiting.push({ ball, squad, tries: 0 });
      void drain();
    },
    stop() { stopped = true; },
  };
}
