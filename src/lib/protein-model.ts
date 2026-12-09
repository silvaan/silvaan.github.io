// A real protein structure, and a small model of a chain folding into it.
//
// The structures come from the Protein Data Bank (data in protein-data.json,
// fixed point and base64). Each amino acid is one bead at its alpha carbon.
// The beads are pulled by a structure-based ("Gō") force field: bonds, a
// preference for the local twist of the real chain, and an attraction between
// exactly the pairs that touch in the real structure, split into backbone
// hydrogen bonds and side chains packing. It knows the answer: it shows how a
// shape forms and falls apart, not how to predict one from a sequence.

export type ProteinData = {
  id: string;
  name: string;
  pdb: string;
  chains: number[][];
  seq: string;
  ss: string;
  ca: string;
  counts: string;
  atomXyz: string;
  atomEl: string;
  atomSide: string;
  ci: string;
  cj: string;
  ct: string;
  burial: string;
  groups: { kind: string; anchors: number[]; near: number[]; xyz: string; el: number[] }[];
};

function bytes(s: string) {
  const b = atob(s), out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}
const i16 = (s: string) => { const b = bytes(s); return new Int16Array(b.buffer, 0, b.length >> 1); };
const u16 = (s: string) => { const b = bytes(s); return new Uint16Array(b.buffer, 0, b.length >> 1); };

export type Protein = ReturnType<typeof decode>;

export function decode(d: ProteinData) {
  const n = d.seq.length;
  const fixed = i16(d.ca), native = new Float64Array(3 * n);
  for (let i = 0; i < 3 * n; i++) native[i] = fixed[i] / 100;
  const chainOf = new Int32Array(n);
  d.chains.forEach(([a, b], c) => { for (let i = a; i <= b; i++) chainOf[i] = c; });
  const ci = u16(d.ci), cj = u16(d.cj), ct = bytes(d.ct);
  const nc = ci.length, r0 = new Float64Array(nc);
  for (let c = 0; c < nc; c++) {
    const i = 3 * ci[c], j = 3 * cj[c];
    r0[c] = Math.hypot(native[i] - native[j], native[i + 1] - native[j + 1], native[i + 2] - native[j + 2]);
  }
  const counts = bytes(d.counts), burial = bytes(d.burial);
  const atomStart = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) atomStart[i + 1] = atomStart[i] + counts[i];
  const atomLocal = new Int8Array(bytes(d.atomXyz).buffer);
  const groups = d.groups.map((g) => ({
    kind: g.kind, anchors: g.anchors, near: g.near, el: g.el,
    local: Float64Array.from(i16(g.xyz), (v) => v / 100),
  }));
  return {
    id: d.id, name: d.name, pdb: d.pdb, n, seq: d.seq, chains: d.chains, chainOf,
    ss: Uint8Array.from(d.ss, (c) => +c), native, ci, cj, ct, nc, r0,
    atomStart, atomLocal, atomEl: bytes(d.atomEl), atomSide: bytes(d.atomSide),
    nAtoms: atomStart[n], burial, groups,
  };
}

/** Knobs of the force field, kept together so they can be tuned in one place. */
export const FF = {
  dt: 0.03, friction: 0.3,
  bond: 60, angle: 8,
  twist1: 2, twist3: 1,
  /** Depth and width of the well each contact sits in, and of the long pull towards it. */
  well: 1.0, width: 1.5, tail: 0.6, tailWidth: 10,
  /** Soft on purpose: a chain threaded the wrong way can slip free instead of staying stuck. */
  repel: 0.8, sigma: 4,
};

export class Chain {
  p: Protein;
  n: number;
  x: Float64Array;
  v: Float64Array;
  f: Float64Array;
  /** Temperature, and whether each kind of force is on. */
  T = 0.5;
  hbonds = true;
  packing = true;
  /** How strongly each contact pulls, evened out so proteins of any size melt at about the same heat. */
  scale = 1;
  /** Confines the chain to a ball, as a cell would, so it does not wander off. A stretched chain starts outside it and is let in slowly. */
  ball = 40;
  private ballNow = 40;
  private angle0: Float64Array;
  private twist0: Float64Array;
  private bond0: Float64Array;
  private nb = new Int32Array(0);
  private nbCount = 0;
  private sinceList = 1e9;
  private seed = 12345;
  /** The forces in `f` still match `x`. */
  private fresh = false;
  /** A spare from the last pair of normal deviates. */
  private spare = NaN;

  constructor(p: Protein) {
    this.p = p;
    this.n = p.n;
    const n = p.n;
    this.x = Float64Array.from(p.native);
    this.v = new Float64Array(3 * n);
    this.f = new Float64Array(3 * n);
    this.bond0 = new Float64Array(n);
    this.angle0 = new Float64Array(n);
    this.twist0 = new Float64Array(n);
    const N = p.native;
    const d = (i: number, j: number) => Math.hypot(N[3 * i] - N[3 * j], N[3 * i + 1] - N[3 * j + 1], N[3 * i + 2] - N[3 * j + 2]);
    for (let i = 0; i < n; i++) {
      if (this.linked(i, 1)) this.bond0[i] = d(i, i + 1);
      if (this.linked(i, 2)) this.angle0[i] = d(i, i + 2);
      if (this.linked(i, 3)) this.twist0[i] = dihedral(N, i);
    }
    let rg = 0;
    for (let i = 0; i < 3 * n; i++) rg += N[i] * N[i];
    rg = Math.sqrt(rg / n);
    this.scale = (2.6 * n) / p.nc;
    this.ball = rg * 3.2 + 14;
    this.ballNow = this.ball;
  }

  /** Beads i and i + k lie on one chain. */
  linked(i: number, k: number) {
    return i + k < this.n && this.p.chainOf[i] === this.p.chainOf[i + k];
  }

  rand() {
    // xorshift, seeded so that a run is reproducible
    let s = this.seed;
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    this.seed = s | 0;
    return (s >>> 0) / 4294967296;
  }
  gauss() {
    if (this.spare === this.spare) { const g = this.spare; this.spare = NaN; return g; }
    const r = Math.sqrt(-2 * Math.log(this.rand() + 1e-12)), a = 2 * Math.PI * this.rand();
    this.spare = r * Math.sin(a);
    return r * Math.cos(a);
  }
  reseed(s: number) { this.seed = (s * 2654435761) | 1; }

  /** Back to the real structure. */
  toNative() {
    this.x.set(this.p.native);
    this.v.fill(0);
    this.ballNow = this.ball;
    this.sinceList = 1e9;
    this.fresh = false;
  }

  /** A loose, stretched chain, as it might leave the ribosome: each one laid out along a gently wandering line. */
  stretch() {
    const { x, v, p } = this;
    v.fill(0);
    let far = 0;
    p.chains.forEach(([a, b], c) => {
      const L = (b - a) * 3.8;
      // the chains of a complex start out towards where each belongs
      let cx = 0, cy = 0, cz = 0;
      for (let i = a; i <= b; i++) { cx += p.native[3 * i]; cy += p.native[3 * i + 1]; cz += p.native[3 * i + 2]; }
      const m = b - a + 1, push = p.chains.length > 1 ? 2.4 : 0;
      cx *= push / m; cy *= push / m; cz *= push / m;
      for (let i = a; i <= b; i++) {
        const t = (i - a) * 3.8 - L / 2;
        const w = (i - a) * 0.45;
        x[3 * i] = cx + t * 0.92;
        x[3 * i + 1] = cy + 2.6 * Math.sin(w) + 1.2 * Math.sin(w * 2.3 + c);
        x[3 * i + 2] = cz + 2.6 * Math.cos(w) + 1.2 * Math.cos(w * 1.7 + c);
        far = Math.max(far, Math.hypot(x[3 * i], x[3 * i + 1], x[3 * i + 2]));
      }
    });
    this.ballNow = far + 5;
    this.sinceList = 1e9;
    this.fresh = false;
  }

  private buildList() {
    const { x, n } = this, cut = (FF.sigma + 3) ** 2;
    let k = 0;
    if (this.nb.length < 2 * n * 24) this.nb = new Int32Array(2 * n * 24);
    const nb = this.nb;
    for (let i = 0; i < n; i++) {
      const xi = x[3 * i], yi = x[3 * i + 1], zi = x[3 * i + 2];
      for (let j = i + 3; j < n; j++) {
        const dx = xi - x[3 * j];
        if (dx > 7 || dx < -7) continue;
        const dy = yi - x[3 * j + 1], dz = zi - x[3 * j + 2];
        if (dx * dx + dy * dy + dz * dz < cut && k + 2 <= nb.length) { nb[k++] = i; nb[k++] = j; }
      }
    }
    this.nbCount = k;
    this.sinceList = 0;
  }

  private forces() {
    const { x, f, n, p } = this;
    f.fill(0);
    const pull = (i: number, j: number, k: number, r0: number) => {
      const dx = x[j] - x[i], dy = x[j + 1] - x[i + 1], dz = x[j + 2] - x[i + 2];
      const r = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
      const m = (2 * k * (r - r0)) / r;
      f[i] += m * dx; f[i + 1] += m * dy; f[i + 2] += m * dz;
      f[j] -= m * dx; f[j + 1] -= m * dy; f[j + 2] -= m * dz;
    };
    for (let i = 0; i < n; i++) {
      if (!this.linked(i, 1)) continue;
      pull(3 * i, 3 * (i + 1), FF.bond, this.bond0[i]);
      if (!this.linked(i, 2)) continue;
      if (this.hbonds) pull(3 * i, 3 * (i + 2), FF.angle, this.angle0[i]);
      else {
        // without the bonds that fix a local shape, only keep the chain from folding back on itself
        const a = 3 * i, b = 3 * (i + 2);
        const r = Math.hypot(x[a] - x[b], x[a + 1] - x[b + 1], x[a + 2] - x[b + 2]);
        if (r < 5) pull(a, b, FF.angle, 5);
        else if (r > 7.2) pull(a, b, FF.angle, 7.2);
      }
      if (this.hbonds && this.linked(i, 3)) this.twist(i);
    }
    // contacts
    const w2 = 2 * FF.width * FF.width, t2 = 2 * FF.tailWidth * FF.tailWidth;
    for (let c = 0; c < p.nc; c++) {
      const hb = p.ct[c] === 1;
      if (hb ? !this.hbonds : !this.packing) continue;
      const i = 3 * p.ci[c], j = 3 * p.cj[c], r0 = p.r0[c];
      const dx = x[j] - x[i], dy = x[j + 1] - x[i + 1], dz = x[j + 2] - x[i + 2];
      const r = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6, u = r - r0;
      const g = this.scale * (((FF.well * 2 * u) / w2) * Math.exp((-u * u) / w2) + ((FF.tail * 2 * u) / t2) * Math.exp((-u * u) / t2));
      const m = g / r;
      f[i] += m * dx; f[i + 1] += m * dy; f[i + 2] += m * dz;
      f[j] -= m * dx; f[j + 1] -= m * dy; f[j + 2] -= m * dz;
    }
    // beads cannot overlap
    const nb = this.nb, s = FF.sigma, s2 = s * s;
    for (let k = 0; k < this.nbCount; k += 2) {
      const i = 3 * nb[k], j = 3 * nb[k + 1];
      const dx = x[j] - x[i], dy = x[j + 1] - x[i + 1], dz = x[j + 2] - x[i + 2];
      const r2 = dx * dx + dy * dy + dz * dz;
      if (r2 >= s2) continue;
      const r = Math.sqrt(r2) || 1e-6, m = (2 * FF.repel * (r - s)) / r;
      f[i] += m * dx; f[i + 1] += m * dy; f[i + 2] += m * dz;
      f[j] -= m * dx; f[j + 1] -= m * dy; f[j + 2] -= m * dz;
    }
    // the ball
    if (this.ballNow > this.ball) this.ballNow -= 0.03;
    const B = Math.max(this.ball, this.ballNow);
    for (let i = 0; i < 3 * n; i += 3) {
      const r = Math.hypot(x[i], x[i + 1], x[i + 2]);
      if (r > B) {
        const m = (-1.5 * (r - B)) / r;
        f[i] += m * x[i]; f[i + 1] += m * x[i + 1]; f[i + 2] += m * x[i + 2];
      }
    }
  }

  /** The torsion of four beads prefers the value it has in the real chain; this is what sets the handedness of a helix. */
  private twist(i: number) {
    const { x, f } = this;
    const a = 3 * i, b = a + 3, c = a + 6, d = a + 9;
    const b1x = x[b] - x[a], b1y = x[b + 1] - x[a + 1], b1z = x[b + 2] - x[a + 2];
    const b2x = x[c] - x[b], b2y = x[c + 1] - x[b + 1], b2z = x[c + 2] - x[b + 2];
    const b3x = x[d] - x[c], b3y = x[d + 1] - x[c + 1], b3z = x[d + 2] - x[c + 2];
    const nx = b1y * b2z - b1z * b2y, ny = b1z * b2x - b1x * b2z, nz = b1x * b2y - b1y * b2x;
    const mx = b2y * b3z - b2z * b3y, my = b2z * b3x - b2x * b3z, mz = b2x * b3y - b2y * b3x;
    const n2 = nx * nx + ny * ny + nz * nz, m2 = mx * mx + my * my + mz * mz;
    if (n2 < 1e-6 || m2 < 1e-6) return;
    const lb = Math.sqrt(b2x * b2x + b2y * b2y + b2z * b2z);
    const y = lb * (b1x * mx + b1y * my + b1z * mz), xx = nx * mx + ny * my + nz * mz;
    const phi = Math.atan2(y, xx), dphi = phi - this.twist0[i];
    const dU = FF.twist1 * Math.sin(dphi) + 3 * FF.twist3 * Math.sin(3 * dphi);
    const fa = (-dU * -lb) / n2, fd = (-dU * lb) / m2;
    const s = (b1x * b2x + b1y * b2y + b1z * b2z) / (lb * lb), t = (b3x * b2x + b3y * b2y + b3z * b2z) / (lb * lb);
    const Fax = fa * nx, Fay = fa * ny, Faz = fa * nz, Fdx = fd * mx, Fdy = fd * my, Fdz = fd * mz;
    const Gx = s * Fax - t * Fdx, Gy = s * Fay - t * Fdy, Gz = s * Faz - t * Fdz;
    f[a] += Fax; f[a + 1] += Fay; f[a + 2] += Faz;
    f[b] += -Fax + Gx; f[b + 1] += -Fay + Gy; f[b + 2] += -Faz + Gz;
    f[c] += -Fdx - Gx; f[c + 1] += -Fdy - Gy; f[c + 2] += -Fdz - Gz;
    f[d] += Fdx; f[d + 1] += Fdy; f[d + 2] += Fdz;
  }

  /** One Langevin step (BAOAB). The forces from the end of one step start the next. */
  step() {
    const { x, v, f, n } = this, dt = FF.dt;
    if (this.sinceList >= 1e8) { this.buildList(); this.fresh = false; }
    this.sinceList++;
    if (!this.fresh) this.forces();
    const c1 = Math.exp(-FF.friction * dt), c2 = Math.sqrt(this.T * (1 - c1 * c1));
    for (let i = 0; i < 3 * n; i++) {
      v[i] += 0.5 * dt * f[i];
      x[i] += 0.5 * dt * v[i];
      v[i] = c1 * v[i] + c2 * this.gauss();
      x[i] += 0.5 * dt * v[i];
    }
    if (this.sinceList >= 8) { this.buildList(); }
    this.forces();
    this.fresh = true;
    let mx = 0, my = 0, mz = 0;
    for (let i = 0; i < 3 * n; i += 3) {
      v[i] += 0.5 * dt * f[i]; v[i + 1] += 0.5 * dt * f[i + 1]; v[i + 2] += 0.5 * dt * f[i + 2];
      // a hard speed limit keeps a bad start from blowing up
      const s = Math.hypot(v[i], v[i + 1], v[i + 2]);
      if (s > 12) { v[i] *= 12 / s; v[i + 1] *= 12 / s; v[i + 2] *= 12 / s; }
      mx += x[i]; my += x[i + 1]; mz += x[i + 2];
    }
    // hold the centre still, so the camera does not have to chase it
    mx /= n; my /= n; mz /= n;
    for (let i = 0; i < 3 * n; i += 3) { x[i] -= mx; x[i + 1] -= my; x[i + 2] -= mz; }
  }

  /** Fraction of real contacts formed: of all of them, or only one kind. */
  Q(kind?: number) {
    const { x, p } = this;
    let on = 0, all = 0;
    for (let c = 0; c < p.nc; c++) {
      if (kind !== undefined && p.ct[c] !== kind) continue;
      const i = 3 * p.ci[c], j = 3 * p.cj[c];
      all++;
      if (Math.hypot(x[i] - x[j], x[i + 1] - x[j + 1], x[i + 2] - x[j + 2]) < p.r0[c] * 1.25) on++;
    }
    return all ? on / all : 0;
  }

  /** Root-mean-square distance to the real structure, best fit, in Å. */
  rmsd(x: Float64Array = this.x) {
    return kabsch(x, this.p.native, this.n);
  }
}

/** The torsion angle of beads i..i+3. */
export function dihedral(x: ArrayLike<number>, i: number) {
  const a = 3 * i, b = a + 3, c = a + 6, d = a + 9;
  const b1 = [x[b] - x[a], x[b + 1] - x[a + 1], x[b + 2] - x[a + 2]];
  const b2 = [x[c] - x[b], x[c + 1] - x[b + 1], x[c + 2] - x[b + 2]];
  const b3 = [x[d] - x[c], x[d + 1] - x[c + 1], x[d + 2] - x[c + 2]];
  const n = [b1[1] * b2[2] - b1[2] * b2[1], b1[2] * b2[0] - b1[0] * b2[2], b1[0] * b2[1] - b1[1] * b2[0]];
  const m = [b2[1] * b3[2] - b2[2] * b3[1], b2[2] * b3[0] - b2[0] * b3[2], b2[0] * b3[1] - b2[1] * b3[0]];
  const lb = Math.hypot(b2[0], b2[1], b2[2]);
  return Math.atan2(lb * (b1[0] * m[0] + b1[1] * m[1] + b1[2] * m[2]), n[0] * m[0] + n[1] * m[1] + n[2] * m[2]);
}

/** RMSD after the best rotation, from the eigenvalues of the correlation matrix (no reflection allowed). */
export function kabsch(a: Float64Array, b: Float64Array, n: number) {
  const ca = [0, 0, 0], cb = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { ca[k] += a[3 * i + k] / n; cb[k] += b[3 * i + k] / n; }
  const R = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  let e0 = 0;
  for (let i = 0; i < n; i++) {
    const u = [a[3 * i] - ca[0], a[3 * i + 1] - ca[1], a[3 * i + 2] - ca[2]];
    const w = [b[3 * i] - cb[0], b[3 * i + 1] - cb[1], b[3 * i + 2] - cb[2]];
    e0 += u[0] * u[0] + u[1] * u[1] + u[2] * u[2] + w[0] * w[0] + w[1] * w[1] + w[2] * w[2];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) R[3 * r + c] += u[r] * w[c];
  }
  // the largest eigenvalue of Horn's 4×4 quaternion matrix, by power iteration
  const [xx, xy, xz, yx, yy, yz, zx, zy, zz] = R;
  const F = [
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, -xx + yy - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, -xx - yy + zz],
  ];
  const shift = e0;
  let q = [1, 0.3, 0.2, 0.1], lambda = 0;
  for (let it = 0; it < 200; it++) {
    const o = [0, 0, 0, 0];
    for (let r = 0; r < 4; r++) { for (let c = 0; c < 4; c++) o[r] += F[r][c] * q[c]; o[r] += shift * q[r]; }
    const l = Math.hypot(o[0], o[1], o[2], o[3]) || 1;
    q = o.map((v) => v / l);
    lambda = l - shift;
  }
  return Math.sqrt(Math.max(0, (e0 - 2 * lambda) / n));
}
