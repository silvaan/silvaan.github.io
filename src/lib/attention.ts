// A toy attention step, seen from one word: "apple".
//
// Apple's query q asks for certain kinds of word. Every word j carries a key
// k_j saying what kind of word it is, over the same five named places, so the
// score is the plain dot product s_j = q · k_j (a real model also divides by
// √d; here that factor is folded into q). Softmax turns the scores into shares
// a_j that add up to 1. Every word also carries a value v_j: what it hands
// over, here how much it says "fruit" and how much "gadget". Apple takes in
// the shares of the values on top of its own meaning:
//   apple' = apple + Σ_j a_j v_j.
// In a real model q, k and v come from each word's vector through three
// learned matrices; here they are written down by hand so they can be read.

export const ROLES = ['action', 'describes', 'place', 'thing', 'small word'] as const;
export type Role = (typeof ROLES)[number];

/** Apple's question at "picky" 1: which kinds of word it wants to hear from. */
export const QUESTION = [3, 3, 2, 0, -1];

/** Apple's own meaning before attention: [fruit, gadget]. */
export const APPLE: [number, number] = [0.5, 0.5];

export interface WordInfo {
  /** its key: the kinds of word it is (1 where it is that kind) */
  is: Role[];
  /** its value: [fruit, gadget], what it hands over */
  value: [number, number];
}

const SMALL: WordInfo = { is: ['small word'], value: [0, 0] };
export const VOCAB: Record<string, WordInfo> = {
  I: SMALL, an: SMALL, my: SMALL, a: SMALL, from: SMALL, the: SMALL, on: SMALL,
  apple: { is: ['thing'], value: [0.5, 0.5] },
  ate: { is: ['action'], value: [1, 0] },
  charged: { is: ['action'], value: [0, 1] },
  ripe: { is: ['describes'], value: [1, 0] },
  tree: { is: ['place'], value: [0.8, 0] },
  phone: { is: ['place'], value: [0, 1] },
};

export const SENTENCES: { id: string; words: string[] }[] = [
  { id: 'alone', words: ['apple'] },
  { id: 'ate', words: ['I', 'ate', 'an', 'apple'] },
  { id: 'charged', words: ['I', 'charged', 'my', 'apple'] },
  { id: 'ripe', words: ['a', 'ripe', 'apple', 'from', 'the', 'tree'] },
  { id: 'mixed', words: ['I', 'ate', 'an', 'apple', 'on', 'my', 'phone'] },
];

export const queryOf = (picky: number) => QUESTION.map((x) => x * picky);
export const keyOf = (word: string) => ROLES.map((r) => (VOCAB[word].is.includes(r) ? 1 : 0));
export const valueOf = (word: string) => VOCAB[word].value;
export const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

export interface Pass {
  q: number[];
  keys: number[][];
  /** q · k_j */
  scores: number[];
  /** softmax of the scores over the words not hidden; 0 for a hidden word */
  shares: number[];
  /** apple + Σ a_j v_j, as [fruit, gadget] */
  after: [number, number];
}

/** Apple's look at the sentence. `hidden[j]` takes word j out of the softmax. */
export function attend(words: string[], hidden: boolean[], picky: number): Pass {
  const q = queryOf(picky);
  const keys = words.map(keyOf);
  const scores = keys.map((k) => dot(q, k));
  const live = scores.map((s, j) => (hidden[j] ? -Infinity : s));
  const m = Math.max(...live);
  const e = live.map((s) => (isFinite(s) ? Math.exp(s - m) : 0));
  const Z = e.reduce((s, v) => s + v, 0);
  const shares = e.map((v) => v / Z);
  return { q, keys, scores, shares, after: mixIn(words, shares) };
}

/** apple + Σ a_j v_j for any shares (the page also draws it part way). */
export function mixIn(words: string[], shares: number[]): [number, number] {
  const h: [number, number] = [APPLE[0], APPLE[1]];
  words.forEach((w, j) => {
    const v = valueOf(w);
    h[0] += shares[j] * v[0];
    h[1] += shares[j] * v[1];
  });
  return h;
}
