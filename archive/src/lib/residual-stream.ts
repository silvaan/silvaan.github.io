// The residual stream of GPT-2 small, read at the last word of a few prompts.
// The numbers come from running the real model (scripts/build-residual-data.py):
// how much each attention and feed-forward writes into the stream, what the
// stream would guess if it were read off at each point (the logit lens), and
// the same readings with one write replaced by its average over ordinary text.

import data from './residual-data.json';

/** A word and its share, as the stream would guess it. */
export type Guess = { word: string; p: number };
export type Reading = {
  top: Guess[];
  /** the share of the model's final answer */
  ans: number;
  /** its place in the list of all 50,257 tokens, when known */
  rank?: number;
};

type RawTop = [number, number][];
type RawPrompt = {
  id: string;
  text: string;
  tokens: string[];
  answer: number;
  size: number[];
  writes: [number, number][];
  reads: { top: RawTop; ans: number; rank: number }[];
  ablate: [RawTop, number][][][];
};
const D = data as unknown as { layers: number; d: number; vocab: string[]; prompts: RawPrompt[] };

export const LAYERS = D.layers;
export const WIDTH = D.d;
/** Readings along the stream: the word itself, then after each attention and each feed-forward. */
export const STATIONS = 2 * LAYERS + 1;

/** One attention (k = 0) or feed-forward (k = 1) of one layer; it writes into station 2l + 1 + k. */
export type Node = { l: number; k: 0 | 1 };
export const stationOf = (n: Node) => 2 * n.l + 1 + n.k;
export const sameNode = (a: Node | null, b: Node | null) => !!a && !!b && a.l === b.l && a.k === b.k;

/** A token as text: the leading space GPT-2 keeps on most words goes. */
export const clean = (w: string) => w.replace(/^ /, '').replace(/\n/g, '⏎') || '␣';

const word = (i: number) => D.vocab[i];
/** The guesses, with tokens that differ only by GPT-2's leading space (" etc" and "etc") counted as one word. */
function guesses(t: RawTop): Guess[] {
  const out: Guess[] = [];
  for (const [w, p] of t) {
    const same = out.find((g) => clean(g.word) === clean(word(w)));
    if (same) same.p += p;
    else out.push({ word: word(w), p });
  }
  return out.sort((a, b) => b.p - a.p);
}

export type Prompt = {
  id: string;
  text: string;
  tokens: string[];
  answer: string;
  /** size of the stream (its length as a vector) at each station */
  size: number[];
  /** how much each node writes: [attention, feed-forward] per layer */
  writes: [number, number][];
  /** what the stream says at each station, with nothing removed */
  reads: Reading[];
  /** what it says at station s with node n removed */
  read: (s: number, off: Node | null) => Reading;
};

export const PROMPTS: Prompt[] = D.prompts.map((p) => {
  const reads: Reading[] = p.reads.map((r) => ({ top: guesses(r.top), ans: r.ans, rank: r.rank }));
  return {
    id: p.id,
    text: p.text,
    tokens: p.tokens,
    answer: word(p.answer),
    size: p.size,
    writes: p.writes,
    reads,
    read(s, off) {
      if (!off || s < stationOf(off)) return reads[s];
      const [top, ans] = p.ablate[off.l][off.k][s - stationOf(off)];
      return { top: guesses(top), ans };
    },
  };
});

export const promptById = (id: string) => PROMPTS.find((p) => p.id === id) ?? PROMPTS[0];

/** The first station where the final answer is the top guess and stays there. */
export function settlesAt(p: Prompt, off: Node | null = null) {
  let s = STATIONS - 1;
  const final = clean(p.read(STATIONS - 1, off).top[0].word);
  while (s > 0 && clean(p.read(s - 1, off).top[0].word) === final) s--;
  return s;
}

/** "the word itself", "attention 7", "feed-forward 7". */
export function stationName(s: number) {
  if (s <= 0) return 'the word itself';
  const l = Math.floor((s - 1) / 2) + 1;
  return (s - 1) % 2 === 0 ? `attention ${l}` : `feed-forward ${l}`;
}
