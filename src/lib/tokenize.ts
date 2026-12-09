// Three ways to cut text into tokens, each learning its vocabulary from a
// corpus: single characters, whole words, and subwords learned by byte pair
// encoding (here on characters, with ▁ marking a space, as SentencePiece
// writes it). Every vocabulary starts with [UNK] at ID 0 for anything it
// cannot spell.

export type Method = 'char' | 'word' | 'sub';
export const UNK = '[UNK]';
export const SPACE = '▁';

/** A word or a punctuation mark, and whether a space came before it. */
export type Unit = { s: string; space: boolean };

const UNIT = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}]+)*|[^\s\p{L}\p{M}\p{N}]/gu;

/** Words and punctuation, in order, each knowing if it followed a space. */
export function units(text: string): Unit[] {
  const out: Unit[] = [];
  for (const m of text.matchAll(UNIT)) {
    const i = m.index ?? 0;
    out.push({ s: m[0], space: i === 0 || /\s/.test(text[i - 1]) });
  }
  return out;
}

export type Entry = {
  piece: string;
  /** How often it occurs in the corpus (for a merge: how often when it was learned). */
  count: number;
  /** For a learned subword: the two pieces it was glued from, and which merge it was. */
  parts?: [number, number];
  merge?: number;
};

/** A token of some text: where it sits in the vocabulary, and what it spells. */
export type Tok = { id: number; text: string; unit: number };

const byCount = <K>(m: Map<K, number>) =>
  [...m].sort((a, b) => b[1] - a[1]); // Map keeps first-seen order, so ties stay in reading order

/** Every distinct character, by frequency. Spaces and line breaks are tokens too. */
export function charVocab(corpus: string): Entry[] {
  const f = new Map<string, number>();
  for (const c of corpus) f.set(c, (f.get(c) ?? 0) + 1);
  return [{ piece: UNK, count: 0 }, ...byCount(f).map(([piece, count]) => ({ piece, count }))];
}

/** Every distinct word or punctuation mark, by frequency. */
export function wordVocab(us: Unit[]): Entry[] {
  const f = new Map<string, number>();
  for (const u of us) f.set(u.s, (f.get(u.s) ?? 0) + 1);
  return [{ piece: UNK, count: 0 }, ...byCount(f).map(([piece, count]) => ({ piece, count }))];
}

export type Bpe = {
  /** [UNK], then the alphabet by frequency, then one entry per merge, in the order learned. */
  vocab: Entry[];
  /** Size of [UNK] plus the alphabet: the smallest this vocabulary can be. */
  base: number;
  /** Rank of each merge, keyed by its two parts. */
  rank: Map<number, number>;
  /** Distinct symbol sequences of the corpus with their counts (for costing the whole corpus). */
  types: { syms: number[]; f: number }[];
};

const KEY = 1 << 14;
const key = (a: number, b: number) => a * KEY + b;

/** The symbols a unit starts as: ▁ if a space came before, then its letters. */
const spell = (u: Unit) => (u.space ? SPACE : '') + u.s;

/**
 * Byte pair encoding: count every pair of neighbouring symbols over the
 * corpus, glue the commonest into a new symbol, repeat. A max-heap with lazy
 * deletion finds the commonest pair, and only the words that contain it are
 * rewritten, so a book trains in a blink.
 */
export function trainBpe(us: Unit[], maxMerges = 6000): Bpe {
  const tf = new Map<string, number>();
  for (const u of us) {
    const w = spell(u);
    tf.set(w, (tf.get(w) ?? 0) + 1);
  }
  const cf = new Map<string, number>();
  for (const [w, f] of tf) for (const c of w) cf.set(c, (cf.get(c) ?? 0) + f);
  const vocab: Entry[] = [{ piece: UNK, count: 0 }, ...byCount(cf).map(([piece, count]) => ({ piece, count }))];
  const base = vocab.length;
  const idOf = new Map(vocab.map((e, i) => [e.piece, i]));
  const words = [...tf].map(([w, f]) => ({ syms: [...w].map((c) => idOf.get(c)!), f }));

  const counts = new Map<number, number>();
  const where = new Map<number, Set<number>>();
  const heap: [number, number][] = [];
  const push = (k: number) => {
    heap.push([counts.get(k) ?? 0, k]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!better(heap[i], heap[p])) break;
      [heap[i], heap[p]] = [heap[p], heap[i]];
      i = p;
    }
  };
  // more often first; on a tie the pair of older symbols, so training is reproducible
  const better = (a: [number, number], b: [number, number]) => a[0] > b[0] || (a[0] === b[0] && a[1] < b[1]);
  const pop = () => {
    const top = heap[0], last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && better(heap[l], heap[m])) m = l;
        if (r < heap.length && better(heap[r], heap[m])) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m], heap[i]];
        i = m;
      }
    }
    return top;
  };
  const add = (s: number[], f: number, wi: number, sign: number, touched: Set<number>) => {
    for (let j = 0; j + 1 < s.length; j++) {
      const k = key(s[j], s[j + 1]);
      counts.set(k, (counts.get(k) ?? 0) + sign * f);
      touched.add(k);
      if (sign > 0) {
        let set = where.get(k);
        if (!set) where.set(k, (set = new Set()));
        set.add(wi);
      }
    }
  };
  const touched0 = new Set<number>();
  words.forEach((w, i) => add(w.syms, w.f, i, 1, touched0));
  touched0.forEach(push);

  const rank = new Map<number, number>();
  while (rank.size < maxMerges && heap.length && vocab.length < KEY) {
    const [c, k] = pop();
    if (c !== (counts.get(k) ?? 0)) continue; // stale
    if (c < 2) break; // a pair seen once would only rename one word
    const a = Math.floor(k / KEY), b = k % KEY, id = vocab.length;
    vocab.push({ piece: vocab[a].piece + vocab[b].piece, count: c, parts: [a, b], merge: rank.size });
    rank.set(k, rank.size);
    const touched = new Set<number>();
    for (const wi of where.get(k) ?? []) {
      const w = words[wi], s = w.syms;
      let hit = false;
      for (let j = 0; j + 1 < s.length; j++) if (s[j] === a && s[j + 1] === b) { hit = true; break; }
      if (!hit) continue;
      add(s, w.f, wi, -1, touched);
      const t: number[] = [];
      for (let j = 0; j < s.length; j++) {
        if (j + 1 < s.length && s[j] === a && s[j + 1] === b) { t.push(id); j++; }
        else t.push(s[j]);
      }
      w.syms = t;
      add(t, w.f, wi, 1, touched);
    }
    where.delete(k);
    touched.forEach((t) => { if ((counts.get(t) ?? 0) > 0) push(t); });
  }
  const types = [...tf].map(([w, f]) => ({ syms: [...w].map((c) => idOf.get(c) ?? 0), f }));
  return { vocab, base, rank, types };
}

/** Replay the first `m` merges on one spelled word, lowest rank first, as BPE encoders do. */
export function applyMerges(syms: number[], bpe: Bpe, m: number): number[] {
  let s = syms;
  for (;;) {
    let best = -1, at = -1;
    for (let j = 0; j + 1 < s.length; j++) {
      const r = bpe.rank.get(key(s[j], s[j + 1]));
      if (r !== undefined && r < m && (best < 0 || r < best)) { best = r; at = j; }
    }
    if (best < 0) return s;
    const id = bpe.base + best, a = s[at], b = s[at + 1], t: number[] = [];
    for (let j = 0; j < s.length; j++) {
      if (j + 1 < s.length && s[j] === a && s[j + 1] === b) { t.push(id); j++; }
      else t.push(s[j]);
    }
    s = t;
  }
}

/** Everything one corpus teaches the three tokenizers. */
export type Trained = {
  corpus: string;
  units: Unit[];
  chars: Entry[];
  words: Entry[];
  bpe: Bpe;
  charId: Map<string, number>;
  wordId: Map<string, number>;
  subId: Map<string, number>;
};

export function trainAll(corpus: string): Trained {
  const us = units(corpus);
  const chars = charVocab(corpus), words = wordVocab(us), bpe = trainBpe(us);
  const ids = (v: Entry[]) => new Map(v.map((e, i) => [e.piece, i]));
  return { corpus, units: us, chars, words, bpe, charId: ids(chars), wordId: ids(words), subId: ids(bpe.vocab.slice(0, bpe.base)) };
}

/** The size a method's vocabulary really has when `V` is asked for. */
export function sizeOf(T: Trained, method: Method, V: number) {
  if (method === 'char') return T.chars.length;
  if (method === 'word') return Math.max(1, Math.min(V, T.words.length));
  return Math.max(T.bpe.base, Math.min(V, T.bpe.vocab.length));
}

/** Cut `text` into tokens with a vocabulary of (about) `V` entries. */
export function encode(T: Trained, method: Method, V: number, text: string): Tok[] {
  const size = sizeOf(T, method, V);
  if (method === 'char') {
    return [...text].map((c, i) => ({ id: T.charId.get(c) ?? 0, text: c, unit: i }));
  }
  const us = units(text);
  if (method === 'word') {
    return us.map((u, i) => {
      const id = T.wordId.get(u.s) ?? 0;
      return { id: id < size ? id : 0, text: u.s, unit: i };
    });
  }
  const out: Tok[] = [];
  us.forEach((u, i) => {
    const w = [...spell(u)];
    const syms = w.map((c) => T.subId.get(c) ?? -1);
    // a character the corpus never had cannot be glued to anything
    const runs: number[][] = [];
    let cur: number[] = [];
    syms.forEach((s, j) => {
      if (s < 0) { if (cur.length) runs.push(cur); runs.push([-1 - j]); cur = []; }
      else cur.push(s);
    });
    if (cur.length) runs.push(cur);
    for (const r of runs) {
      if (r.length === 1 && r[0] < 0) out.push({ id: 0, text: w[-1 - r[0]], unit: i });
      else for (const id of applyMerges(r, T.bpe, size - T.bpe.base)) out.push({ id, text: T.bpe.vocab[id].piece, unit: i });
    }
  });
  return out;
}

/** How many tokens the whole corpus takes, and how many of them are [UNK]. */
export function corpusCost(T: Trained, method: Method, V: number) {
  const size = sizeOf(T, method, V);
  if (method === 'char') return { n: [...T.corpus].length, unk: 0 };
  if (method === 'word') {
    let unk = 0;
    for (const e of T.words.slice(size)) unk += e.count;
    return { n: T.units.length, unk };
  }
  let n = 0;
  for (const t of T.bpe.types) n += applyMerges(t.syms, T.bpe, size - T.bpe.base).length * t.f;
  return { n, unk: 0 };
}
