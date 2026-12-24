/** Checks that generated text says nothing the data does not. Used on commentary and summaries. */

const WORDS: Record<string, number> = {
  zero: 0, two: 2, three: 3, five: 5, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100,
  half: -1, century: -1, double: -1, hat: -1, // "half-century", "hat-trick": claims, not ball data
};

export const numbersIn = (text: string): string[] => text.match(/\d+(?:\.\d+)?/g) ?? [];

/** Every number, in digits or words, must appear in `facts`. "four" and "six" are handled by the caller. */
export function numbersGrounded(text: string, facts: string): boolean {
  const allowed = new Set(numbersIn(facts));
  if (!numbersIn(text).every((n) => allowed.has(n))) return false;
  return (text.toLowerCase().match(/[a-z]+/g) ?? []).every((w) => !(w in WORDS) || allowed.has(String(WORDS[w])));
}

/** No player may be named who is not in `allowed`. Matches on first or last name. */
export function namesGrounded(text: string, squad: string[], allowed: string[]): boolean {
  const ok = new Set(allowed.flatMap((n) => n.toLowerCase().split(' ')));
  const words = new Set(text.toLowerCase().match(/[a-z]+/g) ?? []);
  return squad.every((n) => n.toLowerCase().split(' ').every((part) => ok.has(part) || !words.has(part)));
}
