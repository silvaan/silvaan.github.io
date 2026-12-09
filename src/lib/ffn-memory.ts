// A toy transformer feed-forward layer, read as a key-value memory.
//
// The layer is FFN(x) = W_out ReLU(W_in x − b). Row i of W_in is a key k_i,
// column i of W_out is a value v_i, so
//   FFN(x) = Σ_i m_i v_i,   m_i = ReLU(k_i · x − b_i):
// each hidden unit is a memory that fires when the context vector x matches
// its key, and adds its value to the output. Here x has 2 numbers, so the
// keys can be drawn, and the output is the logits of 9 next tokens (the
// unembedding is folded into the values, as in Geva et al. 2021).

export const TOKENS = ['Paris', 'Tokyo', 'Rome', 'coffee', 'tea', 'water', 'Monday', 'Friday', 'the'] as const;
export type Token = (typeof TOKENS)[number];

export interface Memory {
  /** the pattern of the prefix its key responds to */
  pattern: string;
  /** direction of the key, degrees */
  angle: number;
  /** length of the key: how fast the activation grows once it matches */
  len: number;
  /** its threshold as a fraction of the shared one; below 1 it fires more broadly */
  reach: number;
  value: Partial<Record<Token, number>>;
}

export const MEMORIES: Memory[] = [
  { pattern: '…capital of France', angle: 20, len: 4, reach: 1, value: { Paris: 4, Rome: 0.8 } },
  { pattern: '…capital of Japan', angle: 70, len: 4, reach: 1, value: { Tokyo: 4 } },
  { pattern: '…capital of (any)', angle: 45, len: 2.5, reach: 0.7, value: { Paris: 1.5, Tokyo: 1.5, Rome: 1.5, the: -1 } },
  { pattern: '…a cup of', angle: 150, len: 4, reach: 1, value: { coffee: 3.5, tea: 3.2, water: -1 } },
  { pattern: '…a glass of', angle: 205, len: 4, reach: 1, value: { water: 4, tea: 0.5, coffee: -1 } },
  { pattern: '…see you on / next', angle: 300, len: 4, reach: 1, value: { Monday: 3.5, Friday: 3.2 } },
];

export interface Prompt {
  id: string;
  text: string;
  /** where the layers below have put its last token's context vector */
  angle: number;
  radius: number;
}

export const PROMPTS: Prompt[] = [
  { id: 'france', text: 'The capital of France is', angle: 18, radius: 1.02 },
  { id: 'japan', text: 'The capital of Japan is', angle: 68, radius: 1.0 },
  { id: 'country', text: 'The capital of this country is', angle: 45, radius: 1.0 },
  { id: 'cup', text: "I'd like a cup of", angle: 148, radius: 1.0 },
  { id: 'glass', text: 'He drank a glass of', angle: 207, radius: 1.0 },
  { id: 'see', text: 'See you on', angle: 297, radius: 1.0 },
  { id: 'meeting', text: 'The meeting moved to next', angle: 308, radius: 0.95 },
  { id: 'hello', text: 'Hello, how are', angle: 252, radius: 0.9 },
];

/** What reaches the layer from below, before it adds anything: a weak default guess. */
export const BASE: number[] = TOKENS.map((t) => (t === 'the' ? 1 : 0));

const rad = (d: number) => (d * Math.PI) / 180;
export const keyOf = (m: Memory): [number, number] => [m.len * Math.cos(rad(m.angle)), m.len * Math.sin(rad(m.angle))];
export const biasOf = (m: Memory, t: number) => m.len * t * m.reach;
export const valueOf = (m: Memory) => TOKENS.map((t) => m.value[t] ?? 0);
export const promptX = (p: Prompt): [number, number] => [p.radius * Math.cos(rad(p.angle)), p.radius * Math.sin(rad(p.angle))];

/** W_in (one key per row) and W_out (one value per column), as the matrices a framework stores. */
export function matrices(t: number) {
  return {
    Win: MEMORIES.map(keyOf),
    b: MEMORIES.map((m) => biasOf(m, t)),
    Wout: TOKENS.map((_, j) => MEMORIES.map((m) => valueOf(m)[j])),
  };
}

export interface Pass {
  /** k_i · x */
  match: number[];
  /** m_i = ReLU(k_i · x − b_i), zero for memories switched off */
  fire: number[];
  /** Σ m_i v_i */
  ffn: number[];
  logits: number[];
  probs: number[];
  /** probabilities with the layer's output left out */
  baseProbs: number[];
}

const softmax = (z: number[]) => {
  const m = Math.max(...z), e = z.map((v) => Math.exp(v - m)), s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
};

export function run(x: [number, number], t: number, off: Set<number>, ffnOn: boolean): Pass {
  const match = MEMORIES.map((m) => {
    const k = keyOf(m);
    return k[0] * x[0] + k[1] * x[1];
  });
  const fire = MEMORIES.map((m, i) => (off.has(i) ? 0 : Math.max(0, match[i] - biasOf(m, t))));
  const ffn = TOKENS.map((_, j) => MEMORIES.reduce((s, m, i) => s + fire[i] * valueOf(m)[j], 0));
  const logits = BASE.map((b, j) => b + (ffnOn ? ffn[j] : 0));
  return { match, fire, ffn, logits, probs: softmax(logits), baseProbs: softmax(BASE) };
}
