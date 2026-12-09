// The numbers behind the RNN story: a 4-number embedding per word and two
// small recurrent cells, encoder and decoder, each
//   h_t = tanh(W x_t + U h_{t-1} + b).
// The weights are fixed random numbers, not trained, so every strip on the
// stage is a real result of the formula; what the decoder writes is scripted.

export const D = 4;
export type Vec = number[];

function rand(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function gauss(r: () => number) {
  const u = Math.max(1e-9, r()), v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const matrix = (r: () => number, sd: number) => Array.from({ length: D }, () => Array.from({ length: D }, () => gauss(r) * sd));

/** The embedding of a word: the same word always gets the same numbers. */
export function embed(word: string): Vec {
  const r = rand(hash(word) + 11);
  return Array.from({ length: D }, () => Math.max(-1, Math.min(1, gauss(r) * 0.6)));
}

export type Cell = { W: number[][]; U: number[][]; b: Vec };
function cell(seed: number, sdW: number, sdU: number): Cell {
  const r = rand(seed);
  return { W: matrix(r, sdW), U: matrix(r, sdU), b: Array.from({ length: D }, () => gauss(r) * 0.1) };
}
export const ENCODER = cell(5, 0.9, 0.45);
export const DECODER = cell(23, 0.9, 0.45);

/** One step: the word and the previous state in, the new state out. */
export function step(c: Cell, x: Vec, h: Vec): Vec {
  return Array.from({ length: D }, (_, i) => {
    let s = c.b[i];
    for (let j = 0; j < D; j++) s += c.W[i][j] * x[j] + c.U[i][j] * h[j];
    return Math.tanh(s);
  });
}

export const zeros = (): Vec => new Array(D).fill(0);

/** Every hidden state while reading `xs`: hs[0] is the empty start, hs[t] after word t. */
export function run(c: Cell, xs: Vec[], h0: Vec = zeros()): Vec[] {
  const hs = [h0];
  for (const x of xs) hs.push(step(c, x, hs[hs.length - 1]));
  return hs;
}

/**
 * How much the state after each word still depends on the first word: nudge
 * the first embedding a little in every direction and see how far h_t moves,
 * relative to how far h_1 moved.
 */
export function memoryOfFirst(c: Cell, xs: Vec[]): number[] {
  const base = run(c, xs), eps = 1e-3;
  const out = new Array(xs.length).fill(0);
  for (let d = 0; d < D; d++) {
    const ys = xs.map((x) => [...x]);
    ys[0][d] += eps;
    const hs = run(c, ys);
    for (let t = 1; t <= xs.length; t++) {
      let s = 0;
      for (let i = 0; i < D; i++) s += (hs[t][i] - base[t][i]) ** 2;
      out[t - 1] += Math.sqrt(s) / eps;
    }
  }
  return out.map((v) => v / out[0]);
}

/** A weighted mix of vectors: what attention reads. */
export function mixOf(vs: Vec[], w: number[]): Vec {
  return Array.from({ length: D }, (_, i) => vs.reduce((s, v, k) => s + w[k] * v[i], 0));
}
