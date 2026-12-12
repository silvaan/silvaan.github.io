// A toy transformer feed-forward layer, drawn as the small network it is.
//
// The layer is FFN(x) = W_out ReLU(W_in x − b). Row i of W_in is a key k_i,
// column i of W_out is a value v_i, so
//   FFN(x) = Σ_i m_i v_i,   m_i = max(0, k_i · x − b_i)
// (Geva et al. 2021). Here x is six named features of the text so far, each
// hidden neuron's key is 1 on the features it needs and 0 elsewhere, and its
// threshold is half a step short of the whole list: it fires only when every
// one is there. The values are pushes on the logits of a small vocabulary
// (the unembedding is folded into them).
//
// The three lists are ordered so that the network draws without a single
// crossing edge: France, capital, Japan feed the neurons for Paris, for any
// capital, and for Tokyo, which raise Paris, Rome, Tokyo.

export const FEATURES = ['France', 'capital', 'Japan', 'cup', 'glass', 'day'] as const;
export type Feature = (typeof FEATURES)[number];

export const TOKENS = ['Paris', 'Rome', 'Tokyo', 'coffee', 'tea', 'water', 'Monday', 'Friday'] as const;
export type Token = (typeof TOKENS)[number];

export interface Neuron {
  /** its key: the features it looks for */
  needs: Feature[];
  /** its value: how hard it pushes each word */
  raises: Partial<Record<Token, number>>;
}

export const NEURONS: Neuron[] = [
  { needs: ['France', 'capital'], raises: { Paris: 8 } },
  { needs: ['capital'], raises: { Paris: 4, Rome: 4, Tokyo: 4 } },
  { needs: ['capital', 'Japan'], raises: { Tokyo: 8 } },
  { needs: ['cup'], raises: { coffee: 6, tea: 5 } },
  { needs: ['glass'], raises: { water: 6 } },
  { needs: ['day'], raises: { Monday: 6, Friday: 5 } },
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
export const keyOf = (n: Neuron) => FEATURES.map((f) => (n.needs.includes(f) ? 1 : 0));
/** Half a step short of everything it needs. */
export const biasOf = (n: Neuron) => n.needs.length - 0.5;
export const valueOf = (n: Neuron) => TOKENS.map((t) => n.raises[t] ?? 0);

export interface Pass {
  /** k_i · x: how many of the features it needs are in the text */
  dot: number[];
  /** m_i = max(0, k_i · x − b_i), scaled by `gain` */
  m: number[];
  /** what each neuron adds to each word: push[i][j] = m_i · v_ij */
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
 * One pass through the layer. `gain` scales each neuron's activation: 1 is
 * the real layer, 0 a neuron taken out, anything between a neuron on its way
 * in or out.
 */
export function run(x: number[], gain: number[]): Pass {
  const dot = NEURONS.map((n) => keyOf(n).reduce((s, k, f) => s + k * x[f], 0));
  const m = NEURONS.map((n, i) => Math.max(0, dot[i] - biasOf(n)) * gain[i]);
  const push = NEURONS.map((n, i) => valueOf(n).map((v) => m[i] * v));
  const logits = TOKENS.map((_, j) => push.reduce((s, p) => s + p[j], 0));
  return { dot, m, push, logits, probs: softmax(logits) };
}
