// A two-layer, attention-only transformer with hand-set weights that holds
// exactly one circuit: an induction head. Everything is computed from real
// matrices acting on a residual stream, nothing is looked up.
//
// The residual stream of each position is one vector with five parts:
//   [ const | start | token (V) | position (P) | note (V) | copy (V) ]
// - const is 1 everywhere, start is 1 only at the start-of-text position 0;
// - token is the one-hot word, position the one-hot place;
// - head 1 (layer 1) writes into "note" the word that came before;
// - head 2 (layer 2) writes into "copy" the word it chose to copy, and the
//   unembedding reads only "copy".

export const NONSENSE = ['zk', '7q', 'mo', 'ff', 'wu', 'rb', 'ix', 'ta', 'pe', 'gl', 'yo', 'dn', 'vu', 'kc'];
export const NAMES = ['Ada', 'Vell', 'met', 'Bo', 'at', 'noon', '.', 'Then'];
export const VOCAB = [...NONSENSE, ...NAMES];
export const V = VOCAB.length;
/** The longest sequence, not counting the start position. */
export const MAXLEN = 12;
const P = MAXLEN + 1;

export type Seq = { id: string; label: string; words: string[] };
export const SEQS: Seq[] = [
  { id: 'twice', label: 'zk 7q mo ff wu, twice', words: ['zk', '7q', 'mo', 'ff', 'wu', 'zk', '7q', 'mo', 'ff', 'wu'] },
  { id: 'name', label: 'Ada Vell met Bo … Ada', words: ['Ada', 'Vell', 'met', 'Bo', 'at', 'noon', '.', 'Then', 'Ada'] },
  { id: 'thrice', label: 'rb ix ta, three times', words: ['rb', 'ix', 'ta', 'rb', 'ix', 'ta', 'rb', 'ix', 'ta'] },
  { id: 'none', label: 'no repeats', words: ['zk', '7q', 'mo', 'ff', 'wu', 'rb', 'ix', 'ta', 'pe'] },
];

/** How sharply each head picks its target, and how loud the copy is. */
export const BETA1 = 5.5, BETA2 = 6, SINK = 3, GAMMA = 7;

// ---------- the residual stream layout ----------
const C = 0, S0 = 1, TOK = 2, POS = TOK + V, NOTE = POS + P, COPY = NOTE + V, D = COPY + V;
type Mat = number[][];
const zeros = (r: number, c: number): Mat => Array.from({ length: r }, () => new Array(c).fill(0));
const mul = (M: Mat, x: number[]) => M.map((row) => row.reduce((s, m, k) => s + m * x[k], 0));
const dot = (a: number[], b: number[]) => a.reduce((s, v, k) => s + v * b[k], 0);
function softmax(z: number[]) {
  const m = Math.max(...z), e = z.map((v) => Math.exp(v - m)), s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
}

// ---------- the weights ----------
// Head 1, the previous-token head: the query at place i asks for place i − 1,
// the key of place j says "I am place j". The value is the word, and the
// output writes it into the note part.
const Q1 = zeros(P, D), K1 = zeros(P, D), V1 = zeros(V, D), O1 = zeros(D, V);
for (let r = 0; r < P - 1; r++) Q1[r][POS + r + 1] = BETA1;
for (let r = 0; r < P; r++) K1[r][POS + r] = 1;
for (let v = 0; v < V; v++) { V1[v][TOK + v] = 1; O1[NOTE + v][v] = 1; }
// Head 2, the induction head: the query is the current word, the key is the
// note (the word before), plus a fixed pull towards the start position so a
// word that finds no match rests there. The value is the word itself, written
// into the copy part.
const Q2 = zeros(V + 1, D), K2 = zeros(V + 1, D), V2 = zeros(V, D), O2 = zeros(D, V);
for (let v = 0; v < V; v++) { Q2[v][TOK + v] = BETA2; K2[v][NOTE + v] = 1; V2[v][TOK + v] = 1; O2[COPY + v][v] = 1; }
Q2[V][C] = SINK;
K2[V][S0] = 1;
/** The unembedding reads the copy part only: without a copy, every word is as likely. */
const U = zeros(V, D);
for (let v = 0; v < V; v++) U[v][COPY + v] = GAMMA;

function head(xs: number[][], Q: Mat, K: Mat, Vm: Mat, O: Mat, gain: number) {
  const q = xs.map((x) => mul(Q, x)), k = xs.map((x) => mul(K, x)), v = xs.map((x) => mul(Vm, x));
  const att: number[][] = [];
  const out = xs.map((_, i) => {
    const a = softmax(k.slice(0, i + 1).map((kj) => dot(q[i], kj)));
    att.push(a);
    const mixed = new Array(V).fill(0);
    a.forEach((w, j) => v[j].forEach((val, c) => (mixed[c] += w * val)));
    return mul(O, mixed).map((y) => y * gain);
  });
  return { att, out };
}

export type Pass = {
  n: number;
  /** att1[i][j]: how much word i (0-based) attends to word j; j = −1 is the start */
  att1: number[][];
  att2: number[][];
  /** the note each word holds: a weight for every vocabulary word */
  note: number[][];
  /** the next-word guess after each word */
  probs: number[][];
  /** how likely the model found each word before it came (the first against the start) */
  sure: number[];
};

/**
 * Runs the model on `words`. `h1` and `h2` scale what each head writes, 1 on
 * and 0 off, so switching a head off can be animated.
 */
export function run(words: string[], h1 = 1, h2 = 1): Pass {
  const n = Math.min(words.length, MAXLEN);
  const xs: number[][] = [];
  for (let i = 0; i <= n; i++) {
    const x = new Array(D).fill(0);
    x[C] = 1;
    if (i === 0) x[S0] = 1;
    else {
      const t = VOCAB.indexOf(words[i - 1]);
      if (t >= 0) x[TOK + t] = 1;
    }
    x[POS + i] = 1;
    xs.push(x);
  }
  const l1 = head(xs, Q1, K1, V1, O1, h1);
  const x1 = xs.map((x, i) => x.map((v, c) => v + l1.out[i][c]));
  const l2 = head(x1, Q2, K2, V2, O2, h2);
  const x2 = x1.map((x, i) => x.map((v, c) => v + l2.out[i][c]));
  const probs = x2.map((x) => softmax(mul(U, x)));
  // drop the start position from the per-word lists; attention keeps it at index 0
  const sure = words.slice(0, n).map((w, i) => probs[i][VOCAB.indexOf(w)] ?? 1 / V);
  return {
    n,
    att1: l1.att.slice(1),
    att2: l2.att.slice(1),
    note: x1.slice(1).map((x) => x.slice(NOTE, NOTE + V)),
    probs: probs.slice(1),
    sure,
  };
}

/** The likeliest next word after word i, and how likely. */
export function guessAt(p: Pass, i: number) {
  const pr = p.probs[i];
  let best = 0;
  for (let v = 1; v < V; v++) if (pr[v] > pr[best]) best = v;
  return { word: VOCAB[best], p: pr[best] };
}

/** Five different nonsense words, said twice. */
export function randomSeq(len = 5) {
  const pool = NONSENSE.slice();
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const half = pool.slice(0, len);
  return [...half, ...half];
}
