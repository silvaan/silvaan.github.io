// Next-token prediction in two dimensions. Every word is a point on a ring
// (its row of the unembedding matrix, u_w), the model's state for one context
// is a vector h, and the chances are softmax(h · u_w). The guess drawn on the
// stage is the expected point m = Σ p_w u_w: the balance of the words, each
// pulling with its chance. The gradient of the cost −ln p_y with respect to h
// is exactly m − u_y, the arrow from the guess to the word that came; with
// several words in the text it is m minus the average of what came, so
// training stops where the guess sits on that average.

export const WORDS = ['fish', 'meat', 'bone', 'bread', 'cake', 'juice', 'milk', 'water'] as const;
export type Word = (typeof WORDS)[number];
export const V = WORDS.length;

/** Unit vectors round the ring, the first at the top, going clockwise. */
export const U: [number, number][] = WORDS.map((_, k) => {
  const a = Math.PI / 2 - (k * 2 * Math.PI) / V;
  return [Math.cos(a), Math.sin(a)];
});
export const idx = (w: string) => WORDS.indexOf(w as Word);

export type Counts = Partial<Record<Word, number>>;
export type Context = { id: string; text: string; came: Counts };
export const CONTEXTS: Context[] = [
  { id: 'drinks', text: 'the cat drinks', came: { milk: 3, water: 1 } },
  { id: 'eats', text: 'the cat eats', came: { fish: 1 } },
  { id: 'dog', text: 'the dog eats', came: { meat: 1, bone: 1 } },
  { id: 'baby', text: 'the baby drinks', came: { milk: 2, juice: 1, water: 1 } },
];

export type P2 = [number, number];

export function probs(h: P2) {
  const z = U.map((u) => h[0] * u[0] + h[1] * u[1]);
  const mx = Math.max(...z);
  const e = z.map((v) => Math.exp(v - mx));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
}
export function meanOf(p: number[]): P2 {
  let x = 0, y = 0;
  p.forEach((q, k) => { x += q * U[k][0]; y += q * U[k][1]; });
  return [x, y];
}
export const total = (c: Counts) => Object.values(c).reduce((a, b) => a + (b ?? 0), 0);
/** Where the text pulls the guess: the average of the words that came. */
export function targetOf(c: Counts): P2 | null {
  const n = total(c);
  if (!n) return null;
  let x = 0, y = 0;
  for (const [w, k] of Object.entries(c)) {
    const u = U[idx(w)];
    x += ((k ?? 0) * u[0]) / n;
    y += ((k ?? 0) * u[1]) / n;
  }
  return inside([x, y]);
}
/** What the text costs the model: the average −ln p over the words that came. */
export function costOf(p: number[], c: Counts) {
  const n = total(c);
  if (!n) return 0;
  let s = 0;
  for (const [w, k] of Object.entries(c)) s += ((k ?? 0) / n) * -Math.log(Math.max(1e-12, p[idx(w)]));
  return s;
}

/** The ring's inside is the octagon of the word points; keep a guess a hair inside it. */
const EDGE = Math.cos(Math.PI / V);
export function inside(m: P2, keep = 0.998): P2 {
  let [x, y] = m;
  for (let it = 0; it < 3; it++) {
    for (let k = 0; k < V; k++) {
      const a = Math.PI / 2 - ((k + 0.5) * 2 * Math.PI) / V, nx = Math.cos(a), ny = Math.sin(a);
      const d = x * nx + y * ny - EDGE * keep;
      if (d > 0) { x -= d * nx; y -= d * ny; }
    }
  }
  return [x, y];
}

/**
 * The h whose guess is m (Newton on the convex log-sum-exp), warm-started
 * from h0. Every point inside the octagon is the guess of exactly one h.
 */
export function invert(m: P2, h0: P2 = [0, 0]): P2 {
  let h: P2 = [h0[0], h0[1]];
  for (let it = 0; it < 60; it++) {
    const p = probs(h);
    let ex = 0, ey = 0, cxx = 0, cxy = 0, cyy = 0;
    p.forEach((q, k) => {
      const [ux, uy] = U[k];
      ex += q * ux; ey += q * uy;
      cxx += q * ux * ux; cxy += q * ux * uy; cyy += q * uy * uy;
    });
    cxx -= ex * ex; cxy -= ex * ey; cyy -= ey * ey;
    const rx = m[0] - ex, ry = m[1] - ey;
    if (rx * rx + ry * ry < 1e-14) break;
    const det = cxx * cyy - cxy * cxy + 1e-14;
    let dx = (cyy * rx - cxy * ry) / det, dy = (-cxy * rx + cxx * ry) / det;
    const n = Math.hypot(dx, dy);
    if (n > 4) { dx *= 4 / n; dy *= 4 / n; }
    h = [h[0] + dx, h[1] + dy];
    const hn = Math.hypot(h[0], h[1]);
    if (hn > 60) h = [(h[0] * 60) / hn, (h[1] * 60) / hn];
  }
  return h;
}

/** The lowest cost a context can reach: at the guess that sits on its average. */
export function floorOf(c: Counts) {
  const t = targetOf(c);
  return t ? costOf(probs(invert(t)), c) : 0;
}
