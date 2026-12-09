// Draws a spinning (Kerr) black hole the way a camera would film it, in WebGL2.
//
// Every pixel's ray is followed backwards through the curved spacetime round
// the hole by integrating the photon's geodesic (Hamilton's equations in
// Kerr–Schild coordinates, see the tracer). Where it crosses the disk the gas
// is shaded: thin hot filaments, a smooth bed, dark dust lanes and two hot
// spots, all carried round at the local orbital speed and glowing as
// blackbodies, their colour and brightness set by the Doppler and
// gravitational shift g (colour follows g·T, brightness g⁴; a "beaming"
// setting scales how much of the shift is shown). Rays that get away pick up a
// procedural galaxy baked once into a cube map, plus stars that brighten where
// lensing magnifies them.
//
// The tracer writes linear light into a float target at a fraction of the
// screen's resolution, jittered each frame; a resolve pass folds the samples
// into a full-resolution history, so a still view sharpens to every pixel.
// A bloom pyramid, an AgX display transform and a gentle automatic exposure
// turn that into the image.

export type V3 = [number, number, number];

/** The camera, in the page's frame: units of r_s, y along the spin axis. */
export interface BHView {
  eye: V3;
  fwd: V3;
  right: V3;
  up: V3;
  /** tan of half the vertical field of view */
  tanY: number;
}

export interface BHScene {
  /** a/M, 0 to 0.999 */
  spin: number;
  disk: boolean;
  grid: boolean;
  /** light goes straight and the gas orbits as Newton says */
  flat: boolean;
  /** disk clock, in r_s/c */
  time: number;
  /** is the disk turning (history is trusted less, so it does not smear) */
  running: boolean;
  /** how much of the Doppler and gravitational shift to show, 0 to 1 */
  beam: number;
  /** hottest gas round a hole without spin, in kelvin, before shifts */
  temp: number;
  spots: boolean;
  /** stops of exposure on top of the automatic one */
  exposure?: number;
  /** the point on the sky the grid is centred on (page frame) */
  target: V3;
  steps: number;
}

export interface BHRenderer {
  /**
   * Draw into the canvas at outW × outH device pixels, tracing at `scale` of
   * that. Returns whether the view changed since the last frame (the history
   * was dropped).
   */
  render(outW: number, outH: number, scale: number, view: BHView, scene: BHScene): boolean;
  readonly hdr: boolean;
}

export interface BHOptions {
  /** where the opening camera looks (page frame): the galaxy's band is laid behind the hole */
  facing: V3;
  /** cube-map face size for the galaxy; smaller on phones */
  skyRes?: number;
  /** texels round the disk's gas map */
  gasRes?: number;
}

const TAU = Math.PI * 2;
const NB = 256; // rings the gas map is cut into, each turning at its own rate
const PV = Math.PI; // the gas map spans ln(r/M) from 0 to π, so r from M to 23 M

/* ───────────────────────── colour of a blackbody ───────────────────────── */

/** Planck's law seen through the CIE 1931 observer (Wyman, Sloan & Shirley's fit), as linear sRGB with its largest channel 1. */
function blackbody(T: number): V3 {
  const lobe = (l: number, mu: number, s1: number, s2: number) => {
    const t = (l - mu) / (l < mu ? s1 : s2);
    return Math.exp(-0.5 * t * t);
  };
  let X = 0, Y = 0, Z = 0;
  for (let l = 380; l <= 780; l += 5) {
    const B = Math.pow(l * 1e-3, -5) / Math.expm1(1.4388e7 / (l * T));
    X += B * (1.056 * lobe(l, 599.8, 37.9, 31.0) + 0.362 * lobe(l, 442.0, 16.0, 26.7) - 0.065 * lobe(l, 501.1, 20.4, 26.2));
    Y += B * (0.821 * lobe(l, 568.8, 46.9, 40.5) + 0.286 * lobe(l, 530.9, 16.3, 31.1));
    Z += B * (1.217 * lobe(l, 437.0, 11.8, 36.0) + 0.681 * lobe(l, 459.0, 26.0, 13.8));
  }
  const c: V3 = [
    Math.max(0, 3.2406 * X - 1.5372 * Y - 0.4986 * Z),
    Math.max(0, -0.9689 * X + 1.8758 * Y + 0.0415 * Z),
    Math.max(0, 0.0557 * X - 0.204 * Y + 1.057 * Z),
  ];
  const m = Math.max(c[0], c[1], c[2]) || 1;
  return [c[0] / m, c[1] / m, c[2] / m];
}
const BB_LO = 800, BB_SPAN = 50; // the table runs from 800 K to 40 000 K, log-spaced

/* ───────────────────────────── shaders ───────────────────────────── */

const VS = `#version 300 es
in vec2 aP;
void main() { gl_Position = vec4(aP, 0.0, 1.0); }`;

/** Integer hashes and gradient noise shared by the bakes. */
const NOISE = `
uint hsh(uint x) { x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; x ^= x >> 16; return x; }
float u01(uint h) { return float(h & 0xffffffu) / 16777215.0; }
`;

/*
 * The disk's gas, baked once into a map over (azimuth, ln r) that tiles both
 * ways. R: thin hot filaments; G: the diffuse bed they lie in; B: cool dusty
 * lanes; A: rare bright knots. It is sheared into trailing spirals (two turns
 * across the map), and the streaks are cells far longer than they are wide,
 * as differential rotation leaves them.
 */
const FS_GAS = (head: string) => head + NOISE + `
uniform vec2 uSize;
out vec4 o;
vec2 grad(ivec2 i, ivec2 per, uint seed) {
  i = ((i % per) + per) % per;
  float a = u01(hsh(uint(i.x) + hsh(uint(i.y) + hsh(seed)))) * TAU;
  return vec2(cos(a), sin(a));
}
float gnoise(vec2 p, ivec2 per, uint seed) {
  vec2 f0 = floor(p), f = p - f0; ivec2 i = ivec2(f0);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(grad(i, per, seed), f);
  float b = dot(grad(i + ivec2(1, 0), per, seed), f - vec2(1, 0));
  float c = dot(grad(i + ivec2(0, 1), per, seed), f - vec2(0, 1));
  float d = dot(grad(i + ivec2(1, 1), per, seed), f - vec2(1, 1));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
// p in the unit square; per = cells across it in the first octave
float fbm(vec2 p, ivec2 per, uint seed) {
  float s = 0.0, a = 0.5;
  for (int k = 0; k < 4; k++) { s += a * gnoise(p * vec2(per), per, seed + uint(k) * 101u); a *= 0.5; per *= 2; }
  return clamp(0.5 + 1.25 * s, 0.0, 1.0);
}
// bright where a noise crosses zero: thin ridges. Two copies half a cell apart,
// or the ridges would string along the lattice, where gradient noise is always zero
float ridges(vec2 p, ivec2 per, uint seed) {
  float s = 0.0, a = 0.5;
  for (int k = 0; k < 4; k++) {
    vec2 P = p * vec2(per);
    uint sd = seed + uint(k) * 53u;
    float n = gnoise(P, per, sd) + 0.7 * gnoise(P + 0.5, per, sd + 7u);
    n = max(1.0 - abs(n) * 2.2, 0.0);
    s += a * n * n; a *= 0.5; per *= 2;
  }
  return s;
}
void main() {
  vec2 p = gl_FragCoord.xy / uSize;
  vec2 q = vec2(p.x + 2.0 * p.y, p.y);
  float m1 = fbm(q, ivec2(3, 5), 31u) - 0.5, m2 = fbm(q, ivec2(9, 14), 37u) - 0.5;
  vec2 qs = q + vec2(0.0, 0.014 * m1 + 0.004 * m2);     // the streaks meander a little
  float s1 = fbm(qs, ivec2(2, 36), 3u), s4 = fbm(qs, ivec2(4, 84), 7u), s5 = fbm(qs, ivec2(2, 14), 13u);
  float r1 = ridges(qs, ivec2(3, 60), 97u), r2 = ridges(qs, ivec2(5, 88), 101u);
  // turbulence not yet sheared out
  float t1 = fbm(q, ivec2(5, 8), 211u), t2 = fbm(q, ivec2(11, 16), 223u), t3 = fbm(q, ivec2(26, 40), 227u);
  float bundle = smoothstep(0.30, 0.66, 0.55 * t1 + 0.45 * t2);
  float thin = smoothstep(0.22, 0.62, 0.62 * r1 + 0.48 * r2);
  float band = smoothstep(0.50, 0.78, 0.7 * s1 + 0.3 * s4);
  o = vec4(
    max(thin * (0.30 + 0.70 * bundle), 0.75 * band * band),
    smoothstep(0.22, 0.78, 0.45 * s1 + 0.30 * t1 + 0.25 * s4),
    smoothstep(0.56, 0.70, 0.50 * s5 + 0.30 * t2 + 0.20 * s4),
    smoothstep(0.60, 0.76, 0.45 * t2 + 0.35 * t3 + 0.20 * s4) * smoothstep(0.10, 0.45, r1));
}`;

/*
 * The galaxy behind the hole, baked once into a cube map: a thin bluish disk
 * of stars and a thicker haze, a warm bulge at the centre, ragged dust lanes
 * along the plane that redden what they cover, and a few glowing nebulae.
 * uGal turns a direction into galactic axes: x to the centre, z to the pole.
 */
const FS_SKY = (head: string) => head + NOISE + `
uniform int uFace;
uniform float uSize;
uniform mat3 uGal;
out vec4 o;
vec3 g3(ivec3 i, uint seed) {
  uint h = hsh(uint(i.x) + hsh(uint(i.y) + hsh(uint(i.z) + hsh(seed))));
  float z = u01(h) * 2.0 - 1.0, t = u01(hsh(h)) * TAU, s = sqrt(max(1.0 - z * z, 0.0));
  return vec3(s * cos(t), s * sin(t), z);
}
float gn(vec3 p, uint seed) {
  vec3 f0 = floor(p), f = p - f0; ivec3 i = ivec3(f0);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(g3(i, seed), f), b = dot(g3(i + ivec3(1, 0, 0), seed), f - vec3(1, 0, 0));
  float c = dot(g3(i + ivec3(0, 1, 0), seed), f - vec3(0, 1, 0)), d = dot(g3(i + ivec3(1, 1, 0), seed), f - vec3(1, 1, 0));
  float e = dot(g3(i + ivec3(0, 0, 1), seed), f - vec3(0, 0, 1)), g = dot(g3(i + ivec3(1, 0, 1), seed), f - vec3(1, 0, 1));
  float h = dot(g3(i + ivec3(0, 1, 1), seed), f - vec3(0, 1, 1)), k = dot(g3(i + ivec3(1, 1, 1), seed), f - vec3(1, 1, 1));
  return mix(mix(mix(a, b, u.x), mix(c, d, u.x), u.y), mix(mix(e, g, u.x), mix(h, k, u.x), u.y), u.z);
}
float fbm(vec3 p, uint seed, int oct) {
  float s = 0.0, a = 0.5;
  for (int k = 0; k < 8; k++) { if (k >= oct) break; s += a * gn(p, seed + uint(k) * 13u); p = p * 2.03 + vec3(1.7, 9.2, 4.1); a *= 0.5; }
  return s;
}
void main() {
  vec2 st = gl_FragCoord.xy / uSize * 2.0 - 1.0;
  float s = st.x, t = st.y;
  vec3 d;
  if (uFace == 0) d = vec3(1.0, -t, -s);
  else if (uFace == 1) d = vec3(-1.0, -t, s);
  else if (uFace == 2) d = vec3(s, 1.0, t);
  else if (uFace == 3) d = vec3(s, -1.0, -t);
  else if (uFace == 4) d = vec3(s, -t, 1.0);
  else d = vec3(-s, -t, -1.0);
  vec3 g = uGal * normalize(d);
  float lon = atan(g.y, g.x);
  vec3 w = g + 0.10 * vec3(fbm(g * 2.1 + 7.0, 11u, 4), fbm(g * 2.1 + 19.0, 12u, 4), fbm(g * 2.1 + 31.0, 13u, 4));
  float n1 = fbm(w * 2.4 + 3.0, 1u, 5), n2 = fbm(w * 6.0 + 11.0, 2u, 6), n3 = fbm(w * 15.0 + 5.0, 3u, 6);
  float n4 = fbm(w * 38.0 + 2.0, 4u, 5), n5 = fbm(g * 120.0, 5u, 4);
  float z = g.z + 0.07 * n1 + 0.02 * n2;               // the plane, warped
  float along = 0.22 + 0.78 * exp(-lon * lon / 1.9);    // brighter towards the centre
  float bulge = exp(-(lon * lon / 0.22 + z * z / 0.030));
  float thin = exp(-abs(z) / (0.050 + 0.035 * along)), thick = exp(-z * z / 0.075);
  float grain = max(1.0 + 0.9 * n3 + 0.7 * n4 + 0.9 * n5, 0.15);
  vec3 c = mix(vec3(0.66, 0.76, 1.0), vec3(1.0, 0.80, 0.56), clamp(0.45 * along + 1.4 * bulge, 0.0, 1.0))
         * (0.17 * thin + 0.036 * thick) * along * grain;
  c += vec3(1.0, 0.80, 0.55) * bulge * 0.36 * max(0.7 + 0.8 * n3 + 0.5 * n4, 0.2);
  // dust: soft ridged filaments hugging the plane
  float l1 = smoothstep(0.35, 1.0, 1.0 - abs(2.6 * n2 + 1.4 * n3 + 0.8 * n1 + 0.05));
  float l2 = smoothstep(0.45, 1.0, 1.0 - abs(2.8 * n3 + 1.6 * n4 - 0.08));
  float dust = (2.6 * l1 * l1 + 1.1 * l2 * l2) * exp(-pow(abs(z + 0.008) / (0.045 + 0.05 * bulge), 1.5)) * (0.55 + 0.45 * along);
  c *= exp(-dust * vec3(1.25, 1.75, 2.5));
  // glowing gas strung along the lanes: red hydrogen, a little teal oxygen
  float neb = smoothstep(0.20, 0.45, n3 + 0.5 * n4) * smoothstep(0.1, 0.5, l1) * thin;
  c += vec3(1.0, 0.16, 0.26) * neb * 0.030 + vec3(0.14, 0.55, 0.58) * smoothstep(0.22, 0.5, n4 + 0.3 * n2) * thin * 0.008;
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = max(mix(vec3(lum), c, 1.5), 0.0);
  c += vec3(0.0016, 0.0020, 0.0032) * (1.0 + 1.5 * thick);
  o = vec4(ENC(c), 1.0);
}`;

/*
 * The ray tracer. Units M = G = c = 1, Kerr–Schild Cartesian coordinates with
 * the spin along +z. The metric is g = η + f l⊗l with
 *   f = 2r³/(r⁴ + a²z²),  l = (1, −(rx − ay)/(r² + a²), −(ry + ax)/(r² + a²), −z/r),
 * the chart that is smooth across the past horizon, so a ray followed
 * backwards in time that came out of the hole runs straight into it. A photon
 * obeys Hamilton's equations for H = ½ g^μν p_μ p_ν = ½(|p|² − p_t² − f w²),
 * w = l·p − p_t:
 *   dx/dλ = p − f w l,   dp/dλ = ½ w² ∇f + f w ∇(l·p).
 * The camera is a hovering observer; its frame turns each pixel's direction
 * into the photon's momentum, normalised to energy 1 for the camera, so the
 * shift g = 1 / (energy the gas sees) includes the camera's own blueshift.
 */
const FS_TRACE = (head: string) => head + NOISE + `
uniform vec2 uRes, uJit;
uniform vec3 uCam, uTarget, uGalN;
uniform vec4 uE0, uE1, uE2, uE3;       // the camera's frame, covariant: time, forward, right, up
uniform float uTanY, uAspect, uPx, uStarGain, uStarScale, uTpk, uSkyRes;
uniform float uA, uF, uRh, uRin, uRout, uResc, uBeam;
uniform int uDisk, uGrid, uSteps;
uniform vec4 uSpot[2];                 // r, azimuth, strength, size
uniform samplerCube uSky;
uniform sampler2D uGas, uBB;
uniform vec4 uTurn[${NB / 4}];         // how far each ring of the gas map has turned, in turns
out vec4 o;

const float PI = 3.14159265, NB = ${NB}.0, PV = ${PV.toFixed(8)};

vec3 bb(float T) {
  float f = clamp(log(T / ${BB_LO}.0) / log(${BB_SPAN}.0), 0.0, 1.0);
  return textureLod(uBB, vec2((f * 255.0 + 0.5) / 256.0, 0.5), 0.0).rgb;
}
float turnOf(int b) { return uTurn[b >> 2][b & 3]; }
float wrapPi(float a) { return a - TAU * floor(a / TAU + 0.5); }

void rhs(vec3 x, vec3 p, float pt, out vec3 dx, out vec3 dp, out float r) {
  float a = uA, a2 = a * a, z = x.z;
  float k = 0.5 * (dot(x, x) - a2), s = max(sqrt(k * k + a2 * z * z), 1e-9);
  float r2 = max(k + s, 1e-9);
  r = sqrt(r2);
  float ra = r2 + a2, q = r2 * r2 + a2 * z * z;
  vec2 m = vec2(r * x.x - a * x.y, r * x.y + a * x.x);
  vec3 l = -vec3(m / ra, z / r);
  float f = uF * 2.0 * r2 * r / q;
  vec3 gr = vec3(r * x.xy, ra * z / r) / (2.0 * s);            // ∇r
  float w = dot(l, p) - pt;
  dx = p - f * w * l;
  vec3 gf = f * ((3.0 / r - 4.0 * r2 * r / q) * gr - vec3(0.0, 0.0, 2.0 * a2 * z / q));
  float cg = dot(x.xy, p.xy) / ra - 2.0 * r * dot(m, p.xy) / (ra * ra) - z * p.z / r2;
  vec3 glp = -(cg * gr + vec3((r * p.x + a * p.y) / ra, (r * p.y - a * p.x) / ra, p.z / r));
  dp = 0.5 * w * w * gf + f * w * glp;
}

// The map turns with the gas: it is cut into NB rings in ln r, each carried
// round rigidly at its own orbital rate, so nothing winds up. Neighbouring
// rings blend across a thin strip; the streaks run along the rings, so the
// joins do not show. Rings 2^l times wider are used where one pixel spans many.
vec4 rings(float U, float V, float vb, int l, vec2 gA, vec2 gB) {
  int wdt = 1 << l, half_ = wdt >> 1;
  float vc = vb / float(wdt), f = smoothstep(0.8, 1.0, fract(vc));
  int c = int(vc);
  int b = min(c * wdt + half_, int(NB) - 1);
  vec4 G = textureGrad(uGas, vec2(U - turnOf(b), V), gA, gB);
  if (f > 0.0) {
    int d = min((c + 1) * wdt + half_, int(NB) - 1);
    G = mix(G, textureGrad(uGas, vec2(U - turnOf(d), V), gA, gB), f);
  }
  return G;
}
// the gas at P (radius r), seen through a footprint with axes fa, fb in the disk plane
vec4 gasAt(vec2 P, float r, vec2 fa, vec2 fb) {
  float rc = length(P);
  vec2 er = P / rc, et = vec2(-er.y, er.x);
  vec2 sc = vec2(1.0 / (rc * TAU), 1.0 / (r * PV));
  vec2 gA = vec2(dot(fa, et), dot(fa, er)) * sc, gB = vec2(dot(fb, et), dot(fb, er)) * sc;
  float U = atan(P.y, P.x) / TAU, V = log(r) / PV, vb = clamp(V * NB, 0.0, NB - 0.001);
  float lv = clamp(log2(max((abs(gA.y) + abs(gB.y)) * NB, 1.0)), 0.0, 5.0), l0 = floor(lv), wl = smoothstep(0.7, 1.0, lv - l0);
  vec4 G = rings(U, V, vb, int(l0), gA, gB);
  if (wl > 0.0) G = mix(G, rings(U, V, vb, int(l0) + 1, gA, gB), wl);
  return G;
}
// the dust lanes alone, blurred, turning in rings 16 times wider: the dust is a thick soft layer
float laneAt(vec2 P, float r, float lod) {
  float U = atan(P.y, P.x) / TAU, V = log(r) / PV, vc = max(clamp(V * NB, 0.0, NB - 0.001) / 16.0 - 0.5, 0.0);
  int b = int(vc) * 16 + 8, c = min(b + 16, int(NB) - 8);
  return mix(textureLod(uGas, vec2(U - turnOf(b), V), lod).b, textureLod(uGas, vec2(U - turnOf(c), V), lod).b, fract(vc));
}
// orbiting hot spots, each with a trailing tail
float spots(vec2 P, float r) {
  float phi = atan(P.y, P.x), boost = 0.0;
  for (int i = 0; i < 2; i++) {
    vec4 sp = uSpot[i];
    float dr = r - sp.x;
    if (sp.z > 0.0 && abs(dr) < 3.6 * sp.w) {
      float dp = wrapPi(phi - sp.y) * r;
      boost += sp.z * exp(-0.5 * (dr * dr + dp * dp / (dp < 0.0 ? 9.0 : 1.6)) / (sp.w * sp.w));
    }
  }
  return boost;
}

// Gas on a circular prograde orbit through x: g = observed over emitted frequency.
bool shift(vec3 x, vec3 p, float pt, float r, out float g) {
  float a = uA, a2 = a * a;
  float Om = 1.0 / (r * sqrt(r) + a * uF);
  float ra = r * r + a2;
  vec3 l = -vec3((r * x.x - a * x.y) / ra, (r * x.y + a * x.x) / ra, 0.0);
  float f = uF * 2.0 / r;
  float lu = 1.0 + Om * (x.x * l.y - x.y * l.x);
  float nrm = 1.0 - Om * Om * dot(x.xy, x.xy) - f * lu * lu;
  if (nrm < 1e-4) return false;
  float E = -(pt + Om * (x.x * p.y - x.y * p.x)) * inversesqrt(nrm);
  if (E < 1e-4) return false;
  g = 1.0 / E;
  return true;
}

// One crossing of the disk at x (Boyer–Lindquist radius r). cd: the ray's
// direction there. px: a pixel's width there. spread > 1 for images bent right
// round the hole, which squeeze the disk radially.
void shadeDisk(vec3 x, vec3 p, float pt, float r, vec3 cd, float px, float spread, inout vec3 col, inout vec3 tr) {
  float g;
  if (!shift(x, p, pt, r, g)) return;
  vec2 P = x.xy;
  float mu = max(abs(cd.z), 0.03), cl = length(cd.xy);
  vec2 sd = spread > 1.0 ? normalize(P) : (cl > 1e-4 ? cd.xy / cl : vec2(1.0, 0.0));
  vec2 fa = sd * px * min(max(1.0 / mu, spread), 16.0), fb = vec2(-sd.y, sd.x) * px;
  vec4 G = gasAt(P, r, fa, fb);
  float fil = G.r, bed = G.g, lane = G.b, knot = G.a;
  float boost = spots(P, r);
  // inner edge at the last stable orbit; outer edge ragged, the smooth gas thinning first
  float rout = uRout * (0.80 + 0.20 * bed);
  float edge = smoothstep(uRin, uRin * 1.3 + 0.1, r) * (1.0 - smoothstep(0.62 * rout, rout, r));
  float bedLeft = 1.0 - smoothstep(0.30 * rout, 0.80 * rout, r);
  // dust above and below the glowing layer: half in front of it, half behind
  float dm = (1.0 - smoothstep(0.55 * uRout, uRout, r)) * smoothstep(0.9 * uRin + 1.5, 2.2 * uRin + 5.0, r);
  vec3 half_ = vec3(1.0);
  if (dm > 0.004) {
    float lod = max(log2(4.0 * px * float(textureSize(uGas, 0).y) / (r * PV)), 0.0);
    half_ = exp(-0.5 * min(2.2 * laneAt(P, r, lod) * dm * (0.1 * r + 0.1) / max(mu, 0.08), 6.0) * vec3(0.72, 1.0, 1.38));
  }
  tr *= half_;
  float al = 1.0 - exp(-3.0 * edge * ((0.45 + 0.35 * bed) * bedLeft + 1.8 * fil + 1.5 * knot + 3.0 * boost) / mu);
  float heat = (0.20 + 0.24 * bed + 3.0 * fil + 7.0 * knot) * (1.0 - 0.45 * lane) + 2.2 * boost;
  float hot = 0.62 + 0.16 * bed + 0.42 * fil + 0.55 * knot + 0.85 * boost;
  // a thin disk's temperature, zero at the inner edge and peaking just outside it
  float xr = uRin / r, Tn = max(sqrt(sqrt(xr * xr * xr * max(1.0 - sqrt(xr), 0.0))) * 2.049, 0.02);
  float gb = pow(g, uBeam), gb2 = gb * gb;
  vec3 c = bb(uTpk * Tn * hot * gb) * pow(Tn, 1.9) * gb2 * gb2 * heat * (1.0 + 4.0 * boost) * 2.4;
  col += tr * al * c;
  tr *= (1.0 - al) * half_;
}

// Where a step's path meets the mid-plane: the cubic through both ends with
// their velocities, and two Newton steps on z. A plain chord would put streaks
// a pixel off, differently in neighbouring pixels.
vec3 crossing(vec3 x, vec3 dd, vec3 va, vec3 vb, inout float s) {
  vec3 c2 = 3.0 * dd - 2.0 * va - vb, c3 = va + vb - 2.0 * dd;
  for (int i = 0; i < 2; i++) {
    float f = x.z + s * (va.z + s * (c2.z + s * c3.z)), df = va.z + s * (2.0 * c2.z + 3.0 * s * c3.z);
    if (abs(df) > 1e-6) s = clamp(s - f / df, 0.0, 1.0);
  }
  return x + s * (va + s * (c2 + s * c3));
}

// stars, one per cell of a grid on the cube's faces (where the density allows)
vec3 starLayer(vec3 d, float pxs, float mag, float N, uint seed, float dens, float flux) {
  vec3 ad = abs(d); vec2 uv; int ax;
  if (ad.x >= ad.y && ad.x >= ad.z) { uv = d.yz / ad.x; ax = 0; }
  else if (ad.y >= ad.z) { uv = d.xz / ad.y; ax = 1; }
  else { uv = d.xy / ad.z; ax = 2; }
  float sg = ax == 0 ? sign(d.x) : (ax == 1 ? sign(d.y) : sign(d.z));
  vec2 cell = floor((uv * 0.5 + 0.5) * N);
  uint face = uint(ax * 2 + (sg > 0.0 ? 0 : 1));
  uint h = hsh(uint(int(cell.x) + 4096) + hsh(uint(int(cell.y) + 4096) + hsh(face + seed * 7u)));
  vec2 sp = (cell + 0.2 + 0.6 * vec2(u01(h), u01(hsh(h + 1u)))) / N * 2.0 - 1.0;
  vec3 S = normalize(ax == 0 ? vec3(sg, sp) : (ax == 1 ? vec3(sp.x, sg, sp.y) : vec3(sp, sg)));
  float gz = dot(S, uGalN);
  if (u01(hsh(h + 2u)) > dens * (0.30 + 0.70 * exp(-gz * gz * 14.0))) return vec3(0.0);
  float b1 = u01(hsh(h + 3u)), b2 = u01(hsh(h + 4u)), b3 = u01(hsh(h + 5u));
  float giant = pow(b2, 48.0) * 14.0;
  float s2 = max(pxs * 0.55 * uStarScale, 1e-7); s2 *= s2;   // about half a screen pixel, whatever the tracing resolution
  vec3 dl = d - S;
  float e = dot(dl, dl) / s2;
  float fl = flux * ((0.010 + pow(b1, 7.0) * 0.9 + giant) * exp(-e) + (seed < 2u ? giant * 0.035 * exp(-e * 0.09) : 0.0));
  return bb(mix(2600.0, 22000.0, b3 * b3)) * fl * mag;
}

void main() {
  // this sample sits at (pixel + jitter) in the traced image
  vec2 ndc = (gl_FragCoord.xy - 0.5 + uJit) / uRes * 2.0 - 1.0;
  vec3 n = normalize(vec3(1.0, ndc.x * uTanY * uAspect, ndc.y * uTanY));
  vec4 pc = uE0 - n.x * uE1 - n.y * uE2 - n.z * uE3;   // the photon that arrives from n
  vec3 x = uCam, p = pc.yzw;
  float pt = pc.x;

  vec3 col = vec3(0.0), tr = vec3(1.0), dir = vec3(0.0), v0 = vec3(0.0);
  float lam = 0.0, bend = 0.0;
  int fate = 0; // 0 still going, 1 escaped, 2 fell in, 3 stopped by the disk
  for (int i = 0; i < 900; i++) {
    if (i >= uSteps) break;
    vec3 k1x, k1p, k2x, k2p, k3x, k3p, k4x, k4p;
    float r, rr;
    rhs(x, p, pt, k1x, k1p, r);
    float len = length(k1x);
    vec3 vb = -k1x / len;                                  // the way the ray goes, followed backwards
    if (i == 0) v0 = vb;
    dir = vb;
    if (r < uRh * 0.985) { fate = 2; break; }
    if (r > uResc && dot(x, vb) > 0.0) {
      // far out and leaving: the bending still to come, in the weak field
      vec3 xh = normalize(x);
      float c = dot(xh, vb);
      dir = normalize(vb - uF * 2.0 * (xh - c * vb) / (r * (1.0 + c)));
      fate = 1;
      break;
    }
    // step: a fraction of r, shortened when about to cross the disk's plane
    float rc = length(x.xy);
    float hs = r * min(0.45, 0.05 + 0.02 * r);
    float toward = -sign(x.z) * vb.z;
    if (uDisk == 1 && toward > 0.0 && rc < uRout * 1.6 + 4.0) hs = min(hs, (abs(x.z) + 0.05 * rc + 0.1) / toward);
    float h = -hs / len;
    rhs(x + 0.5 * h * k1x, p + 0.5 * h * k1p, pt, k2x, k2p, rr);
    rhs(x + 0.5 * h * k2x, p + 0.5 * h * k2p, pt, k3x, k3p, rr);
    rhs(x + h * k3x, p + h * k3p, pt, k4x, k4p, rr);
    vec3 xn = x + h / 6.0 * (k1x + 2.0 * k2x + 2.0 * k3x + k4x);
    vec3 pn = p + h / 6.0 * (k1p + 2.0 * k2p + 2.0 * k3p + k4p);
    if (uDisk == 1 && x.z * xn.z <= 0.0 && x.z != xn.z) {
      float s = x.z / (x.z - xn.z);
      vec3 xc = crossing(x, xn - x, h * k1x, h * k4x, s);
      float rd = sqrt(max(dot(xc.xy, xc.xy) - uA * uA, 0.0));  // Boyer–Lindquist r on the plane
      if (rd > uRin && rd < uRout) {
        vec3 cd = -normalize(mix(k1x, k4x, s));
        bend = acos(clamp(dot(cd, v0), -1.0, 1.0));
        shadeDisk(xc, mix(p, pn, s), pt, rd, cd, uPx * (lam + s * hs), 1.0 + 11.0 * smoothstep(1.6, 2.8, bend), col, tr);
        if (max(tr.r, max(tr.g, tr.b)) < 0.004) { tr = vec3(0.0); fate = 3; break; }
      }
    }
    lam += hs;
    x = xn;
    p = pn;
  }
  bend = acos(clamp(dot(dir, v0), -1.0, 1.0));

  // derivatives only in uniform control flow, so the sky is looked up for every pixel
  float pxs = max(length(fwidth(dir)), 1e-6);
  float lod = clamp(log2(pxs * uSkyRes * 0.6366) + 0.5, 0.0, 9.0);
  vec3 skyc = DEC(textureLod(uSky, dir, lod).rgb);
  // a point source is magnified as much as lensing stretches the sky under the
  // pixel; rays wound right round the hole no longer give a usable stretch
  float mag = clamp(uPx * uPx / (pxs * pxs), 0.0, 24.0) * uStarGain * (1.0 - smoothstep(2.6, 3.4, bend));
  if (mag > 0.02) {
    skyc += starLayer(dir, pxs, mag, 56.0, 1u, 0.26, 1.5);
    skyc += starLayer(dir, pxs, mag, 150.0, 2u, 0.34, 0.45);
    skyc += starLayer(dir, pxs, mag, 340.0, 3u, 0.40, 0.16);
    skyc += starLayer(dir, pxs, mag, 790.0, 4u, 0.55, 0.055);
  }
  // the sky grid: a target painted round the point straight behind the hole
  // (as seen from the starting camera), rings every 10 deg, spokes every 30 deg
  float th = acos(clamp(dot(dir, uTarget), -1.0, 1.0));
  vec3 ax = normalize(cross(uTarget, vec3(0.0, 0.0, 1.0)));
  vec3 ay = cross(ax, uTarget);
  float az = atan(dot(dir, ay), dot(dir, ax)), az2 = atan(-dot(dir, ay), -dot(dir, ax));
  float fTh = fwidth(th), fAz = min(fwidth(az), fwidth(az2)) * sin(th);
  if (uGrid == 1) {
    skyc *= 0.35;
    float spR = PI / 18.0, spS = PI / 6.0;
    float dR = abs(fract(th / spR + 0.5) - 0.5) * spR;
    float dS = abs(fract(az / spS + 0.5) - 0.5) * spS * sin(th);
    float gR = (1.0 - smoothstep(0.0, max(fTh * 1.4, 0.004), dR)) * clamp(1.0 - fTh / (spR * 0.3), 0.0, 1.0);
    float gS = (1.0 - smoothstep(0.0, max(fAz * 1.4, 0.004), dS)) * clamp(1.0 - fAz / (spS * 0.3), 0.0, 1.0)
      * smoothstep(0.6 * spR, spR, th) * smoothstep(0.6 * spR, spR, PI - th);
    // far hemisphere (behind the hole) teal, near hemisphere (behind you) violet
    vec3 gc = th < 0.5 * PI ? vec3(0.10, 0.78, 0.70) : vec3(0.62, 0.42, 1.0);
    if (abs(th - 0.5 * PI) < 0.5 * spR) gc = vec3(0.85, 0.85, 0.9);
    skyc += 0.5 * gc * max(gR, gS);
    // the gold spot dead behind the hole, and a rose one dead behind you
    float cap = 0.035;
    skyc += vec3(1.6, 1.0, 0.25) * (1.0 - smoothstep(cap - fTh, cap + fTh, th));
    skyc += vec3(1.5, 0.35, 0.55) * (1.0 - smoothstep(cap - fTh, cap + fTh, PI - th));
  }
  if (fate == 1) col += tr * skyc;
  if (any(isnan(col)) || any(isinf(col))) col = vec3(0.0);
  o = vec4(ENC(clamp(col, 0.0, 3e4)), 1.0);
}`;

/*
 * Temporal reconstruction. The tracer draws fewer samples than the screen has
 * pixels, at points that shift a little every frame. This pass keeps a
 * full-resolution image: every traced sample updates the screen pixels it
 * landed near (weight falling off with distance), the rest keep what they had,
 * so a still view fills in to full resolution. Nothing is reprojected; when
 * the view moves, history is dropped and the newest frame shows, enlarged.
 * Alpha holds each pixel's accumulated weight.
 */
const FS_RESOLVE = (head: string) => head + `
uniform sampler2D uCur, uHist;
uniform vec2 uCurRes, uOutRes, uJit;
uniform float uKeep, uWmin, uMove;
out vec4 o;
const float WCAP = 14.0;
void main() {
  vec2 k = uCurRes / uOutRes;
  vec2 Q = gl_FragCoord.xy * k - uJit;                  // this pixel, in units where sample i sits at i
  vec2 i = clamp(floor(Q + 0.5), vec2(0.0), uCurRes - 1.0);
  vec2 d = (Q - i) / k;                                  // to the nearest sample, in screen pixels
  // a sample's reach: under half a pixel at full resolution, wider when the samples are sparse
  float sg = max(0.42, 0.35 / min(k.x, k.y));
  float g = exp(-dot(d, d) / (2.0 * sg * sg)) * (1.0 - uMove);
  vec3 near = DEC(texelFetch(uCur, ivec2(i), 0).rgb), smooth_ = DEC(texture(uCur, (Q + 0.5) / uCurRes).rgb);
  vec3 c = mix(smooth_, near, g);
  float w = g + uWmin;
  vec4 h = texelFetch(uHist, ivec2(gl_FragCoord.xy), 0);
  float W = h.a * WCAP * uKeep;
  o = vec4(ENC((DEC(h.rgb) * W + c * w) / (W + w)), min(W + w, WCAP) / WCAP);
}`;


/*
 * Bloom: a pyramid of 13-tap downsamples (the first one thresholded with a
 * soft knee and a Karis average, so lone bright pixels do not flicker), then
 * tent-filtered back up. Alpha carries the plain mean luminance down the
 * pyramid; the last level drives the exposure.
 */
const FS_DOWN = (head: string) => head + `
uniform sampler2D uT;
uniform vec2 uTx;
uniform float uFirst;
out vec4 o;
const vec3 LW = vec3(0.2126, 0.7152, 0.0722);
vec4 S(vec2 uv) {
  vec4 t = texture(uT, uv); vec3 c = DEC(t.rgb);
  return vec4(c, uFirst > 0.5 ? dot(c, LW) : t.a / max(1.0 - t.a, 0.004));
}
float kw(vec4 c) { return 1.0 / (1.0 + dot(c.rgb, LW)); }
void main() {
  vec2 t = uTx, uv = gl_FragCoord.xy * t * 2.0;
  vec4 a = S(uv + t * vec2(-2, 2)), b = S(uv + t * vec2(0, 2)), c = S(uv + t * vec2(2, 2));
  vec4 d = S(uv + t * vec2(-2, 0)), e = S(uv), f = S(uv + t * vec2(2, 0));
  vec4 g = S(uv + t * vec2(-2, -2)), h = S(uv + t * vec2(0, -2)), i = S(uv + t * vec2(2, -2));
  vec4 j = S(uv + t * vec2(-1, 1)), k = S(uv + t * vec2(1, 1)), l = S(uv + t * vec2(-1, -1)), m = S(uv + t * vec2(1, -1));
  vec4 r;
  if (uFirst > 0.5) {
    vec4 q0 = (j + k + l + m) * 0.25, q1 = (a + b + d + e) * 0.25, q2 = (b + c + e + f) * 0.25, q3 = (d + e + g + h) * 0.25, q4 = (e + f + h + i) * 0.25;
    float w0 = kw(q0) * 0.5, w1 = kw(q1) * 0.125, w2 = kw(q2) * 0.125, w3 = kw(q3) * 0.125, w4 = kw(q4) * 0.125;
    r = (q0 * w0 + q1 * w1 + q2 * w2 + q3 * w3 + q4 * w4) / (w0 + w1 + w2 + w3 + w4);
    r.a = q0.a * 0.5 + (q1.a + q2.a + q3.a + q4.a) * 0.125;
    // soft-knee threshold at 1
    float br = max(r.r, max(r.g, r.b)), kn = 0.45, s = clamp(br - 1.0 + kn, 0.0, 2.0 * kn);
    s = s * s / (4.0 * kn + 1e-5);
    r.rgb *= max(s, br - 1.0) / max(br, 1e-4);
  } else {
    r = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  }
  o = vec4(ENC(r.rgb), r.a / (1.0 + r.a));
}`;

const FS_UP = (head: string) => head + `
uniform sampler2D uT, uB;   // uT the coarser level, uB this level's downsample
uniform vec2 uTx;
uniform float uW;
out vec4 o;
vec3 S(vec2 uv) { return DEC(texture(uT, uv).rgb); }
void main() {
  vec2 uv = gl_FragCoord.xy / vec2(textureSize(uB, 0)), t = uTx;
  vec3 r = S(uv) * 4.0 + (S(uv + t * vec2(1, 0)) + S(uv - t * vec2(1, 0)) + S(uv + t * vec2(0, 1)) + S(uv - t * vec2(0, 1))) * 2.0
         + S(uv + t) + S(uv - t) + S(uv + t * vec2(1, -1)) + S(uv + t * vec2(-1, 1));
  o = vec4(ENC(mix(DEC(texture(uB, uv).rgb), r * 0.0625, uW)), 1.0);
}`;

/*
 * The final image: the traced frame enlarged to the screen (lightly sharpened
 * while it is coarse), bloom added, exposure set from the frame's mean light,
 * then AgX: a log encoding over 16.5 stops, a sigmoid, and a gamut inset and
 * outset so very bright colours drift to white instead of clipping to a primary.
 */
const FS_FINAL = (head: string) => head + `
uniform sampler2D uT, uB, uAvg;
uniform vec2 uOut, uSrc;
uniform float uBloom, uSharp, uFrame, uExp;
out vec4 o;
vec3 agx(vec3 c) {
  const mat3 inset = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
                          0.0784335999999992, 0.878468636469772, 0.0784336,
                          0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  const mat3 outset = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
                           -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
                           -0.0989611768448433, -0.0989104747993051, 1.15107367264116);
  c = inset * max(c, 0.0);
  c = clamp((log2(max(c, 1e-10)) + 12.47393) / 16.5, 0.0, 1.0);
  vec3 c2 = c * c, c4 = c2 * c2;
  c = 15.5 * c4 * c2 - 40.14 * c4 * c + 31.96 * c4 - 6.868 * c2 * c + 0.4298 * c2 + 0.1191 * c - 0.00232;
  c = pow(max(c, 0.0), vec3(1.45));                       // the look: more contrast,
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = l + 1.15 * (c - l);                                  // a little more colour
  return clamp(outset * c, 0.0, 1.0);
}
float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
vec3 S(vec2 uv) { return DEC(texture(uT, uv).rgb); }
void main() {
  vec2 uv = gl_FragCoord.xy / uOut, t = 1.0 / uSrc;
  vec3 c = S(uv);
  vec3 nb = (S(uv + vec2(t.x, 0.0)) + S(uv - vec2(t.x, 0.0)) + S(uv + vec2(0.0, t.y)) + S(uv - vec2(0.0, t.y))) * 0.25;
  c = max(c + (c - nb) * uSharp, 0.0);
  c += DEC(texture(uB, uv).rgb) * uBloom;
  vec2 v = uv - 0.5;
  c *= 1.0 - dot(v, v) * 0.42;
  // gentle automatic exposure from the frame's mean light
  float av = (2.0 * texture(uAvg, vec2(0.5)).a + texture(uAvg, vec2(0.3, 0.4)).a + texture(uAvg, vec2(0.7, 0.4)).a
            + texture(uAvg, vec2(0.3, 0.6)).a + texture(uAvg, vec2(0.7, 0.6)).a) / 6.0;
  av /= max(1.0 - av, 0.004);
  float key = clamp(pow(0.2 / max(av, 1e-3), 0.85), 0.02, 1.2);
  c *= uExp * key;
  c /= 1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722)) * 0.2;   // roll the brightest gas off, so its streaks survive
  c = agx(c);
  float n = hash(gl_FragCoord.xy + uFrame * 17.13) + hash(gl_FragCoord.yx + uFrame * 7.31) - 1.0;
  c += n * (1.2 / 255.0) + n * 0.012 * sqrt(max(c, 0.0)) * (1.0 - c);
  o = vec4(c, 1.0);
}`;

/* ───────────────────────────── Kerr on the CPU ───────────────────────────── */

/** Horizon, prograde photon orbit and innermost stable circular orbit (M = 1). */
export const kerr = {
  horizon: (a: number) => 1 + Math.sqrt(Math.max(0, 1 - a * a)),
  photon: (a: number, retro = false) => 2 * (1 + Math.cos((2 / 3) * Math.acos(retro ? a : -a))),
  isco(a: number) {
    const z1 = 1 + Math.cbrt(1 - a * a) * (Math.cbrt(1 + a) + Math.cbrt(1 - a));
    const z2 = Math.sqrt(3 * a * a + z1 * z1);
    return 3 + z2 - Math.sqrt((3 - z1) * (3 + z1 + 2 * z2));
  },
  /**
   * The edge of the shadow as a far observer at inclination `inc` (from the
   * spin axis) sees it: Bardeen's critical curve, in units of M, x along the
   * screen's right (the side the hole turns towards you), y up.
   */
  shadow(a: number, inc: number, n = 160): [number, number][] {
    a = Math.max(a, 1e-3);
    const si = Math.max(Math.sin(inc), 1e-3), ci = Math.cos(inc);
    const r1 = kerr.photon(a), r2 = kerr.photon(a, true);
    const top: [number, number][] = [];
    for (let i = 0; i <= n; i++) {
      const r = r1 + ((r2 - r1) * i) / n;
      const xi = -(r * r * r - 3 * r * r + a * a * r + a * a) / (a * (r - 1));
      const eta = (r * r * r * (4 * a * a - r * (r - 3) * (r - 3))) / (a * a * (r - 1) * (r - 1));
      const b2 = eta + a * a * ci * ci - (xi * xi * ci * ci) / (si * si);
      if (b2 >= 0) top.push([-xi / si, Math.sqrt(b2)]);
    }
    return [...top, ...top.slice().reverse().map(([x, y]) => [x, -y] as [number, number])];
  },
};

/** Kerr–Schild metric g = η + f l⊗l at x, in the chart the tracer uses. F = 0 for flat space. */
function metric(x: V3, a: number, F: number) {
  const a2 = a * a, z = x[2];
  const k = 0.5 * (x[0] * x[0] + x[1] * x[1] + z * z - a2);
  const r2 = k + Math.sqrt(k * k + a2 * z * z), r = Math.sqrt(r2), ra = r2 + a2;
  const l = [1, -(r * x[0] - a * x[1]) / ra, -(r * x[1] + a * x[0]) / ra, -z / r];
  const f = (F * 2 * r2 * r) / (r2 * r2 + a2 * z * z);
  const g: number[][] = [];
  for (let i = 0; i < 4; i++) {
    g.push([]);
    for (let j = 0; j < 4; j++) g[i].push((i === j ? (i ? 1 : -1) : 0) + f * l[i] * l[j]);
  }
  return g;
}
const dot4 = (g: number[][], u: number[], v: number[]) => {
  let s = 0;
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) s += g[i][j] * u[i] * v[j];
  return s;
};
const lower = (g: number[][], u: number[]) => [0, 1, 2, 3].map((i) => g[i][0] * u[0] + g[i][1] * u[1] + g[i][2] * u[2] + g[i][3] * u[3]);

/**
 * The frame of an observer hovering at x: its four-velocity, then the given
 * spatial axes made orthonormal to it and to each other (Gram–Schmidt), all
 * returned with lowered indices. Also the rate of its clock against far time.
 */
function tetrad(x: V3, a: number, F: number, axes: V3[]) {
  const g = metric(x, a, F);
  const lapse = Math.sqrt(Math.max(1e-6, -g[0][0]));
  const e0 = [1 / lapse, 0, 0, 0];
  const es: number[][] = [];
  for (const ax of axes) {
    let v = [0, ax[0], ax[1], ax[2]];
    const c = dot4(g, v, e0);
    v = v.map((q, i) => q + c * e0[i]);
    for (const e of es) {
      const d = dot4(g, v, e);
      v = v.map((q, i) => q - d * e[i]);
    }
    const n = Math.sqrt(dot4(g, v, v));
    es.push(v.map((q) => q / n));
  }
  return { E: [lower(g, e0), ...es.map((e) => lower(g, e))], clock: lapse };
}

/* ───────────────────────────── GL plumbing ───────────────────────────── */

type Prog = { p: WebGLProgram; u: Map<string, WebGLUniformLocation | null> };
type Target = { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number };

/** The page works in r_s with y up; the tracer in M with the spin along z. */
const toKS = (v: V3, s = 1): V3 => [v[0] * s, -v[2] * s, v[1] * s];

export function blackHoleRenderer(canvas: HTMLCanvasElement, opts: BHOptions): BHRenderer | null {
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false, preserveDrawingBuffer: false });
  if (!gl) return null;

  const renderable = (fmt: number) => {
    const t = gl.createTexture(), f = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, 4, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(f);
    gl.deleteTexture(t);
    return ok;
  };
  const F32 = !!gl.getExtension('EXT_color_buffer_float');
  const HDR = (F32 || !!gl.getExtension('EXT_color_buffer_half_float')) && renderable(gl.RGBA16F);
  const IFMT = HDR ? gl.RGBA16F : gl.RGBA8;
  const AF = gl.getExtension('EXT_texture_filter_anisotropic');
  // without float targets, light is stored as c / (1 + c) in 8 bits
  const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp samplerCube;
${HDR ? '#define ENC(c) (c)\n#define DEC(c) (c)' : '#define ENC(c) ((c) / (1.0 + (c)))\n#define DEC(c) ((c) / max(1.0 - (c), 0.004))'}
const float TAU = 6.28318530718;
`;

  const program = (fs: string, label: string): Prog | null => {
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        console.error(`black-hole ${label}: shader failed to compile`, gl.getShaderInfoLog(s));
        return null;
      }
      return s;
    };
    const v = sh(gl.VERTEX_SHADER, VS), f = sh(gl.FRAGMENT_SHADER, fs);
    if (!v || !f) return null;
    const p = gl.createProgram()!;
    gl.attachShader(p, v);
    gl.attachShader(p, f);
    gl.bindAttribLocation(p, 0, 'aP');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.error(`black-hole ${label}: shader failed to link`, gl.getProgramInfoLog(p));
      return null;
    }
    return { p, u: new Map() };
  };
  const P = {
    gas: program(FS_GAS(HEAD), 'gas'),
    sky: program(FS_SKY(HEAD), 'sky'),
    trace: program(FS_TRACE(HEAD), 'trace'),
    resolve: program(FS_RESOLVE(HEAD), 'resolve'),
    down: program(FS_DOWN(HEAD), 'down'),
    up: program(FS_UP(HEAD), 'up'),
    fin: program(FS_FINAL(HEAD), 'final'),
  };
  if (Object.values(P).some((p) => !p)) return null;
  const progs = P as { [K in keyof typeof P]: Prog };
  const U = (p: Prog, n: string) => {
    if (!p.u.has(n)) p.u.set(n, gl.getUniformLocation(p.p, n));
    return p.u.get(n)!;
  };

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const draw = () => gl.drawArrays(gl.TRIANGLES, 0, 3);

  const target = (w: number, h: number): Target => {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, IFMT, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo, w, h };
  };
  const free = (t: Target | null) => {
    if (!t) return;
    gl.deleteTexture(t.tex);
    gl.deleteFramebuffer(t.fbo);
  };

  /* ── one-time bakes ── */
  const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
  const SKY_RES = opts.skyRes ?? 1024;
  const GAS_RES = Math.min(opts.gasRes ?? 2048, maxTex);

  // blackbody colours
  const bbTex = gl.createTexture()!;
  {
    const N = 256, data = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
      const c = blackbody(BB_LO * Math.pow(BB_SPAN, i / (N - 1)));
      data.set([c[0], c[1], c[2], 1], i * 4);
    }
    gl.bindTexture(gl.TEXTURE_2D, bbTex);
    if (HDR) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, N, 1, 0, gl.RGBA, gl.FLOAT, data);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, N, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.from(data, (v) => Math.round(v * 255)));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  const bakeFbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, bakeFbo);

  // the gas map, mip-mapped after the thresholds, so a distant disk shows true coverage
  const gasTex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, gasTex);
  gl.texStorage2D(gl.TEXTURE_2D, Math.log2(GAS_RES) + 1, gl.RGBA8, GAS_RES, GAS_RES / 2);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, gasTex, 0);
  gl.useProgram(progs.gas.p);
  gl.viewport(0, 0, GAS_RES, GAS_RES / 2);
  gl.uniform2f(U(progs.gas, 'uSize'), GAS_RES, GAS_RES / 2);
  draw();
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  if (AF) gl.texParameterf(gl.TEXTURE_2D, AF.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(AF.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));

  // the galaxy: its band runs behind the hole in the opening view, its bright centre off to one side
  const norm = (a: V3): V3 => {
    const m = Math.hypot(a[0], a[1], a[2]) || 1;
    return [a[0] / m, a[1] / m, a[2] / m];
  };
  const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const f = norm(toKS(opts.facing));
  const rt = norm(cross(f, [0, 0, 1])), upv = cross(rt, f);
  const core = norm([0, 1, 2].map((i) => f[i] + 1.5 * rt[i] + 0.62 * upv[i]) as V3);
  const along = norm([0, 1, 2].map((i) => f[i] - 0.62 * rt[i] - 0.45 * upv[i]) as V3);
  const galN = norm(cross(core, along)), gy = cross(galN, core);
  const skyTex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, skyTex);
  gl.texStorage2D(gl.TEXTURE_CUBE_MAP, Math.log2(SKY_RES) + 1, IFMT, SKY_RES, SKY_RES);
  gl.useProgram(progs.sky.p);
  gl.viewport(0, 0, SKY_RES, SKY_RES);
  gl.uniform1f(U(progs.sky, 'uSize'), SKY_RES);
  // rows of the matrix are the galactic axes; GLSL reads it column by column
  gl.uniformMatrix3fv(U(progs.sky, 'uGal'), false, [core[0], gy[0], galN[0], core[1], gy[1], galN[1], core[2], gy[2], galN[2]]);
  for (let i = 0; i < 6; i++) {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + i, skyTex, 0);
    gl.uniform1i(U(progs.sky, 'uFace'), i);
    draw();
  }
  gl.generateMipmap(gl.TEXTURE_CUBE_MAP);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(bakeFbo);

  /* ── per-size targets ── */
  let trace: Target | null = null;
  let hist: (Target | null)[] = [null, null];
  let mips: { d: Target; u: Target }[] = [];
  let fresh = true;
  const ensure = (w: number, h: number, outW: number, outH: number) => {
    if (!hist[0] || hist[0].w !== outW || hist[0].h !== outH) {
      hist.forEach(free);
      hist = [target(outW, outH), target(outW, outH)];
      mips.forEach((m) => { free(m.d); free(m.u); });
      mips = [];
      let mw = outW, mh = outH;
      for (let i = 0; i < 7; i++) {
        mw = Math.max(1, mw >> 1);
        mh = Math.max(1, mh >> 1);
        if (Math.min(mw, mh) < 4) break;
        mips.push({ d: target(mw, mh), u: target(mw, mh) });
      }
      fresh = true;
    }
    if (!trace || trace.w !== w || trace.h !== h) {
      free(trace);
      trace = target(w, h);
    }
  };

  /* ── the disk's rings: each turns at the orbital rate of its middle ── */
  const ringR = Array.from({ length: NB }, (_, b) => Math.exp((PV * (b + 0.5)) / NB)); // in M
  // each ring also starts at its own angle, or rings a whole number of turns apart would line up
  const ringPhase = Array.from({ length: NB }, (_, b) => {
    const x = Math.sin((b + 1) * 91.7) * 43758.5453;
    return x - Math.floor(x);
  });
  const turns = new Float32Array(NB);
  const spots = new Float32Array(8);

  const halton = (i: number, b: number) => {
    let f = 1, r = 0;
    while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); }
    return r;
  };
  let frameNo = 0, cur = 0, lastKey = '';

  return {
    hdr: HDR,
    render(outW, outH, scale, view, scene) {
      if (canvas.width !== outW || canvas.height !== outH) {
        canvas.width = outW;
        canvas.height = outH;
      }
      const w = Math.max(16, Math.round(outW * scale)), h = Math.max(16, Math.round(outH * scale));
      ensure(w, h, outW, outH);
      frameNo++;
      // anything but the disk's own clock changing means the picture moved
      const key = [view.eye, view.fwd, view.tanY, scene.spin, scene.flat, scene.grid, scene.disk, scene.beam, scene.temp, scene.spots].join();
      const moved = key !== lastKey || fresh;
      lastKey = key;

      const a = scene.flat ? 0 : Math.min(0.999, Math.max(0, scene.spin));
      const F = scene.flat ? 0 : 1;
      const rin = scene.flat ? 6 : kerr.isco(a), rout = 22;
      const tM = scene.time * 2; // r_s/c to M
      for (let b = 0; b < NB; b++) {
        const r = ringR[b];
        const t = ringPhase[b] + tM / (r * Math.sqrt(r) + a * F) / TAU;
        turns[b] = t - Math.floor(t);
      }
      const spot = (i: number, r: number, phi0: number, s: number, size: number) => {
        spots.set([r, phi0 + tM / (r * Math.sqrt(r) + a * F), scene.spots ? s : 0, size], i * 4);
      };
      spot(0, rin * 1.45 + 0.6, 0.4, 1.1, 0.55);
      spot(1, rin * 2.4 + 1.5, 3.1, 0.7, 0.8);

      const eye = toKS(view.eye, 2), fwd = toKS(view.fwd), right = toKS(view.right), up = toKS(view.up);
      const { E } = tetrad(eye, a, F, [fwd, right, up]);
      const jit: [number, number] = moved ? [0.5, 0.5] : [halton((frameNo % 64) + 1, 2), halton((frameNo % 64) + 1, 3)];

      // trace
      const t = progs.trace;
      gl.useProgram(t.p);
      gl.bindFramebuffer(gl.FRAMEBUFFER, trace!.fbo);
      gl.viewport(0, 0, w, h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, skyTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, gasTex);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, bbTex);
      gl.uniform1i(U(t, 'uSky'), 0);
      gl.uniform1i(U(t, 'uGas'), 1);
      gl.uniform1i(U(t, 'uBB'), 2);
      gl.uniform2f(U(t, 'uRes'), w, h);
      gl.uniform2f(U(t, 'uJit'), jit[0], jit[1]);
      gl.uniform3f(U(t, 'uCam'), ...eye);
      gl.uniform4fv(U(t, 'uE0'), E[0]);
      gl.uniform4fv(U(t, 'uE1'), E[1]);
      gl.uniform4fv(U(t, 'uE2'), E[2]);
      gl.uniform4fv(U(t, 'uE3'), E[3]);
      gl.uniform3f(U(t, 'uTarget'), ...toKS(scene.target));
      gl.uniform3f(U(t, 'uGalN'), ...galN);
      gl.uniform1f(U(t, 'uTanY'), view.tanY);
      gl.uniform1f(U(t, 'uAspect'), outW / outH);
      gl.uniform1f(U(t, 'uPx'), (2 * view.tanY) / h);
      gl.uniform1f(U(t, 'uStarGain'), 1);
      gl.uniform1f(U(t, 'uStarScale'), Math.min(1, scale));
      gl.uniform1f(U(t, 'uTpk'), scene.temp * Math.pow(rin / 6, -0.3));
      gl.uniform1f(U(t, 'uSkyRes'), SKY_RES);
      gl.uniform1f(U(t, 'uA'), a);
      gl.uniform1f(U(t, 'uF'), F);
      gl.uniform1f(U(t, 'uRh'), kerr.horizon(a));
      gl.uniform1f(U(t, 'uRin'), rin);
      gl.uniform1f(U(t, 'uRout'), rout);
      gl.uniform1f(U(t, 'uResc'), Math.max(60, 1.15 * Math.hypot(...eye)));
      gl.uniform1f(U(t, 'uBeam'), scene.beam);
      gl.uniform1i(U(t, 'uDisk'), scene.disk ? 1 : 0);
      gl.uniform1i(U(t, 'uGrid'), scene.grid ? 1 : 0);
      gl.uniform1i(U(t, 'uSteps'), scene.steps);
      gl.uniform4fv(U(t, 'uSpot'), spots);
      gl.uniform4fv(U(t, 'uTurn'), turns);
      draw();

      // fold it into the full-resolution history
      const rs = progs.resolve, src = hist[cur]!, dst = hist[1 - cur]!;
      gl.useProgram(rs.p);
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.viewport(0, 0, outW, outH);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, trace!.tex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, src.tex);
      gl.uniform1i(U(rs, 'uCur'), 0);
      gl.uniform1i(U(rs, 'uHist'), 1);
      gl.uniform2f(U(rs, 'uCurRes'), w, h);
      gl.uniform2f(U(rs, 'uOutRes'), outW, outH);
      gl.uniform2f(U(rs, 'uJit'), jit[0], jit[1]);
      // still: keep most of the history (less while the gas turns, so it does not smear)
      gl.uniform1f(U(rs, 'uKeep'), moved ? 0 : scene.running ? 0.8 : 0.97);
      gl.uniform1f(U(rs, 'uWmin'), moved ? 1 : 0.02);
      gl.uniform1f(U(rs, 'uMove'), moved ? 1 : 0);
      draw();
      cur = 1 - cur;
      fresh = false;
      const img = dst;

      // bloom down
      const dn = progs.down;
      gl.useProgram(dn.p);
      gl.uniform1i(U(dn, 'uT'), 0);
      gl.activeTexture(gl.TEXTURE0);
      let from: Target = img;
      mips.forEach((m, i) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, m.d.fbo);
        gl.viewport(0, 0, m.d.w, m.d.h);
        gl.bindTexture(gl.TEXTURE_2D, from.tex);
        gl.uniform2f(U(dn, 'uTx'), 1 / from.w, 1 / from.h);
        gl.uniform1f(U(dn, 'uFirst'), i === 0 ? 1 : 0);
        draw();
        from = m.d;
      });
      // and up
      const upp = progs.up;
      gl.useProgram(upp.p);
      gl.uniform1i(U(upp, 'uT'), 0);
      gl.uniform1i(U(upp, 'uB'), 1);
      gl.uniform1f(U(upp, 'uW'), 0.72);
      let coarse: Target = mips[mips.length - 1].d;
      for (let i = mips.length - 2; i >= 0; i--) {
        const m = mips[i];
        gl.bindFramebuffer(gl.FRAMEBUFFER, m.u.fbo);
        gl.viewport(0, 0, m.u.w, m.u.h);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, coarse.tex);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, m.d.tex);
        gl.uniform2f(U(upp, 'uTx'), 1 / coarse.w, 1 / coarse.h);
        draw();
        coarse = m.u;
      }

      // to the screen
      const fp = progs.fin;
      gl.useProgram(fp.p);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, outW, outH);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, img.tex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, coarse.tex);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, mips[mips.length - 1].d.tex);
      gl.uniform1i(U(fp, 'uT'), 0);
      gl.uniform1i(U(fp, 'uB'), 1);
      gl.uniform1i(U(fp, 'uAvg'), 2);
      gl.uniform2f(U(fp, 'uOut'), outW, outH);
      gl.uniform2f(U(fp, 'uSrc'), outW, outH);
      gl.uniform1f(U(fp, 'uBloom'), 1.7);
      gl.uniform1f(U(fp, 'uSharp'), moved && scale < 0.95 ? 0.3 : 0);
      gl.uniform1f(U(fp, 'uExp'), Math.pow(2, scene.exposure ?? 0));
      gl.uniform1f(U(fp, 'uFrame'), frameNo % 256);
      draw();
      return moved;
    },
  };
}
