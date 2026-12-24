import { z } from 'zod';
import { strikeRate, type MatchConfig, type MatchState } from '../shared/cricket.ts';
import type { Llm } from './llm.ts';
import type { Summary } from './store.ts';
import { namesGrounded, numbersGrounded } from './grounding.ts';

/** True sentences about an innings, most important first. The AI may only choose from and reword these. */
export function inningsFacts(c: MatchConfig, s: MatchState, innings: number): { headline: string; facts: string[] } {
  const inn = s.innings[innings - 1];
  const team = c.teams[inn.battingTeam], other = c.teams[1 - inn.battingTeam];
  const overs = `${Math.floor(inn.legalBalls / 6)}.${inn.legalBalls % 6}`;
  const facts: string[] = [];
  const bat = [...inn.batters].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  const line = (b: typeof bat[0]) => `${b.name} made ${b.runs} from ${b.balls} balls, with ${b.fours} fours and ${b.sixes} sixes, at a strike rate of ${strikeRate(b.runs, b.balls)}.`;
  facts.push(line(bat[0]));
  const bowl = [...inn.bowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
  if (bowl?.wickets) facts.push(`${bowl.name} took ${bowl.wickets} for ${bowl.runs} in ${Math.floor(bowl.legalBalls / 6)}.${bowl.legalBalls % 6} overs.`);
  const big = [...inn.overs].sort((a, b) => b.runs - a.runs)[0];
  facts.push(`Over ${big.over}, bowled by ${big.bowler}, went for ${big.runs} runs, the most in the innings.`);
  if (bat[1]) facts.push(line(bat[1]));
  const x = inn.extras;
  facts.push(`${other.name} gave away ${x.wide + x.noball + x.bye + x.legbye} extras.`);
  const headline = innings === 1
    ? `${team.name} finish on ${inn.runs}/${inn.wickets} in ${overs} overs. ${other.name} need ${inn.runs + 1} to win.`
    : `${s.result}. ${team.name} finish on ${inn.runs}/${inn.wickets} in ${overs} overs.`;
  return { headline, facts };
}

const SYSTEM = `You write a short cricket innings summary. The input is JSON: "result" and a numbered list of "facts".
Reply with JSON only: {"highlights":[{"fact":<number>,"text":"<one lively sentence, at most 25 words>"} x3]}.
Choose the 3 most interesting facts. Reword each one using only what that fact says: same numbers, same names, nothing added.`;
const Out = z.object({ highlights: z.array(z.object({ fact: z.coerce.number().int(), text: z.string() })) });

export async function summarise(llm: Llm | null, c: MatchConfig, s: MatchState, innings: number): Promise<Summary> {
  const { headline, facts } = inningsFacts(c, s, innings);
  const squad = c.teams.flatMap((t) => t.players);
  const out = llm && await llm.json(Out, SYSTEM, { result: headline, facts: facts.map((text, i) => ({ fact: i + 1, text })) }, { timeoutMs: 15000, maxTokens: 900 });
  const chosen: string[] = [];
  const used = new Set<number>();
  for (const h of out?.highlights ?? []) {
    const fact = facts[h.fact - 1];
    if (!fact || used.has(h.fact) || chosen.length === 3) continue;
    used.add(h.fact);
    const people = squad.filter((p) => fact.includes(p));
    const good = h.text.length < 200 && numbersGrounded(h.text, fact) && namesGrounded(h.text, squad, people);
    chosen.push(good ? h.text : fact);
  }
  const source = chosen.length ? 'ai' : 'template';
  facts.forEach((f, i) => { if (chosen.length < 3 && !used.has(i + 1)) chosen.push(f); });
  return { game: s.game, innings, headline, highlights: chosen, source };
}
