// A toy transformer feed-forward layer, read as a wall of notes.
//
// The layer is FFN(x) = W_out ReLU(W_in x − b). Row i of W_in is a key k_i,
// column i of W_out is a value v_i, so
//   FFN(x) = Σ_i m_i v_i,   m_i = max(0, k_i · x − b_i)
// (Geva et al. 2021). Here x is six named features of the text so far, each
// note's key is 1 on the features on its checklist and 0 elsewhere, and its
// threshold is half a tick short of the whole list: it fires only when every
// item is there. The values are pushes on the logits of a small vocabulary
// (the unembedding is folded into them).

export const FEATURES = ['capital', 'France', 'Japan', 'cup', 'glass', 'day'] as const;
export type Feature = (typeof FEATURES)[number];

export const TOKENS = ['Paris', 'Tokyo', 'Rome', 'coffee', 'tea', 'water', 'Monday', 'Friday'] as const;
export type Token = (typeof TOKENS)[number];

export interface Note {
  /** its checklist: the features its key looks for */
  sees: Feature[];
  /** its value: how hard it pushes each word */
  says: Partial<Record<Token, number>>;
}

export const NOTES: Note[] = [
  { sees: ['capital', 'France'], says: { Paris: 8 } },
  { sees: ['capital', 'Japan'], says: { Tokyo: 8 } },
  { sees: ['capital'], says: { Paris: 4, Tokyo: 4, Rome: 4 } },
  { sees: ['cup'], says: { coffee: 6, tea: 5 } },
  { sees: ['glass'], says: { water: 6 } },
  { sees: ['day'], says: { Monday: 6, Friday: 5 } },
];

export interface Sentence {
  id: string;
  text: string;
  /** its words, each with the feature it carries into the last position (if any) */
  words: { w: string; f?: Feature }[];
}

const S = (id: string, ws: (string | [string, Feature])[]): Sentence => {
  const words = ws.map((w) => (typeof w === 'string' ? { w } : { w: w[0], f: w[1] }));
  return { id, text: words.map((w) => w.w).join(' '), words };
};

export const SENTENCES: Sentence[] = [
  S('france', ['The', ['capital', 'capital'], 'of', ['France', 'France'], 'is']),
  S('japan', ['The', ['capital', 'capital'], 'of', ['Japan', 'Japan'], 'is']),
  S('country', ['The', ['capital', 'capital'], 'of', 'this', 'country', 'is']),
  S('cup', ["I'd", 'like', 'a', ['cup', 'cup'], 'of']),
  S('hello', ['Hello,', 'how', 'are']),
];

/** The text so far as the layer gets it: one number per feature. */
export const xOf = (s: Sentence) => FEATURES.map((f) => (s.words.some((w) => w.f === f) ? 1 : 0));
export const keyOf = (n: Note) => FEATURES.map((f) => (n.sees.includes(f) ? 1 : 0));
/** Half a tick short of the whole checklist. */
export const biasOf = (n: Note) => n.sees.length - 0.5;
export const valueOf = (n: Note) => TOKENS.map((t) => n.says[t] ?? 0);

/** W_in (one key per row), b, and W_out (one value per column), as a framework stores them. */
export function matrices() {
  return {
    Win: NOTES.map(keyOf),
    b: NOTES.map(biasOf),
    Wout: TOKENS.map((_, j) => NOTES.map((n) => valueOf(n)[j])),
  };
}

export interface Pass {
  /** k_i · x: how many items of its checklist the text has */
  dot: number[];
  /** max(0, k_i · x − b_i), as if every note were on the wall */
  raw: number[];
  /** m_i: zero for a note torn off, scaled by `gain` while the story plays */
  m: number[];
  /** what each note adds to each word: push[i][j] = m_i · v_ij */
  push: number[][];
  /** Σ m_i v_i, the logits (nothing else reaches them here) */
  logits: number[];
  probs: number[];
}

const softmax = (z: number[]) => {
  const top = Math.max(...z), e = z.map((v) => Math.exp(v - top)), s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
};

/**
 * One pass through the layer. `gain` scales each note's activation: 1 is the
 * real layer, 0 a note torn off or not on the wall yet, anything between a
 * note still lighting up while the story plays.
 */
export function run(x: number[], gain: number[]): Pass {
  const dot = NOTES.map((n) => keyOf(n).reduce((s, k, f) => s + k * x[f], 0));
  const raw = NOTES.map((n, i) => Math.max(0, dot[i] - biasOf(n)));
  const m = raw.map((r, i) => r * gain[i]);
  const push = NOTES.map((n, i) => valueOf(n).map((v) => m[i] * v));
  const logits = TOKENS.map((_, j) => push.reduce((s, p) => s + p[j], 0));
  return { dot, raw, m, push, logits, probs: softmax(logits) };
}
