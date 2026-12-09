// A tiny embedding layer: 12 words, each looked up as a row of E (2 numbers),
// trained to predict the word that follows it. The corpus is summed up as
// p(next | word): each word follows the habits of its group, a little
// unevenly, so words with the same habits are pushed to the same place.
export const WORDS = ['cat', 'dog', 'horse', 'king', 'queen', 'prince', 'car', 'bus', 'truck', 'apple', 'bread', 'cheese'];
export const GROUP = [0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3];
export const NEXT = ['runs', 'sleeps', 'eats', 'rules', 'reigns', 'drives', 'parks', 'tastes', 'rots'];
const BY_GROUP: Record<number, [number, number][]> = {
  0: [[0, 3], [1, 3], [2, 4]],
  1: [[3, 4], [4, 3], [1, 3]],
  2: [[5, 4], [6, 3], [0, 3]],
  3: [[7, 5], [8, 3]],
};
export const V = WORDS.length, K = NEXT.length, D = 2;
function rand(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
/** p(next | word): each word follows its group's habits, with a little of its own. */
export const P: number[][] = WORDS.map((_, w) => {
  const r = rand(97 + w * 31), row = new Array(K).fill(0);
  for (const [k, c] of BY_GROUP[GROUP[w]]) row[k] = c * (0.4 + 1.2 * r());
  const s = row.reduce((a, b) => a + b, 0);
  return row.map((v) => v / s);
});
export class Layer {
  E: number[][]; C: number[][]; b: number[]; step = 0; loss = 0;
  m: number[]; v: number[];
  constructor(seed = 1) {
    const r = rand(seed), g = () => { const u = Math.max(1e-9, r()), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    this.E = WORDS.map(() => [g() * 0.8, g() * 0.8]);
    this.C = [0, 1].map(() => NEXT.map(() => g() * 0.5));
    this.b = NEXT.map(() => 0);
    const n = V * D + D * K + K;
    this.m = new Array(n).fill(0); this.v = new Array(n).fill(0);
  }
  probs(w: number) {
    const z = NEXT.map((_, k) => this.E[w][0] * this.C[0][k] + this.E[w][1] * this.C[1][k] + this.b[k]);
    const mx = Math.max(...z), e = z.map((x) => Math.exp(x - mx)), s = e.reduce((a, b) => a + b, 0);
    return e.map((x) => x / s);
  }
  learn(lr = 0.03) {
    const gE = WORDS.map(() => [0, 0]), gC = [0, 1].map(() => NEXT.map(() => 0)), gb = NEXT.map(() => 0);
    let L = 0;
    for (let w = 0; w < V; w++) {
      const q = this.probs(w);
      for (let k = 0; k < K; k++) {
        if (P[w][k] > 0) L -= P[w][k] * Math.log(q[k] + 1e-12);
        const d = (q[k] - P[w][k]) / V;
        gb[k] += d;
        for (let j = 0; j < D; j++) { gE[w][j] += d * this.C[j][k]; gC[j][k] += d * this.E[w][j]; }
      }
    }
    this.loss = L / V;
    // Adam over every parameter
    const flat: [number[], number, number][] = [];
    for (let w = 0; w < V; w++) for (let j = 0; j < D; j++) flat.push([this.E[w], j, gE[w][j]]);
    for (let j = 0; j < D; j++) for (let k = 0; k < K; k++) flat.push([this.C[j], k, gC[j][k]]);
    for (let k = 0; k < K; k++) flat.push([this.b, k, gb[k]]);
    this.step++;
    const b1 = 0.9, b2 = 0.999, t = this.step;
    flat.forEach(([arr, i, g], n) => {
      this.m[n] = b1 * this.m[n] + (1 - b1) * g;
      this.v[n] = b2 * this.v[n] + (1 - b2) * g * g;
      const mh = this.m[n] / (1 - b1 ** t), vh = this.v[n] / (1 - b2 ** t);
      arr[i] -= (lr * mh) / (Math.sqrt(vh) + 1e-8);
    });
  }
}
