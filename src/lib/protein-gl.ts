// Draws a protein with WebGL2: a ribbon meshed every frame from the moving
// alpha carbons, and atoms as sphere impostors, which are round at any size and
// write their true depth so they meet the ribbon and each other properly.

import { compile, fitCanvas, View } from './gl3d';
import type { Program } from './gl3d';

const LIGHTING = `
uniform vec3 uBg;
uniform float uFogNear, uFogFar;
vec3 shade(vec3 base, vec3 n, vec3 toEye, float z, float glow) {
  vec3 key = normalize(vec3(-0.45, 0.7, 0.6));
  vec3 fill = normalize(vec3(0.7, -0.25, 0.35));
  float d = max(0.0, dot(n, key)), f = max(0.0, dot(n, fill));
  vec3 h = normalize(key + toEye);
  float s = pow(max(0.0, dot(n, h)), 40.0);
  // edges darken a little, which separates things that overlap
  float edge = pow(max(0.0, dot(n, toEye)), 0.55);
  vec3 c = base * (0.46 + 0.68 * d + 0.18 * f) * mix(0.72, 1.0, edge) + vec3(0.3) * s;
  c = mix(c, base, glow);
  float fog = clamp((z - uFogNear) / (uFogFar - uFogNear), 0.0, 1.0);
  return mix(c, uBg, fog * fog * 0.5);
}
`;

const CAMERA = `
uniform vec3 uEye, uRight, uUp, uFwd;
uniform float uTanY, uAspect, uNear, uFar;
vec4 toClip(vec3 rel) {
  float z = dot(rel, uFwd);
  float a = (uFar + uNear) / (uFar - uNear), b = -2.0 * uFar * uNear / (uFar - uNear);
  return vec4(dot(rel, uRight) / (uTanY * uAspect), dot(rel, uUp) / uTanY, a * z + b, z);
}
`;

const MESH_VS = `#version 300 es
in vec3 aPos, aNormal, aColour;
${CAMERA}
out vec3 vN, vC, vRel;
void main() {
  vRel = aPos - uEye;
  vN = aNormal;
  vC = aColour;
  gl_Position = toClip(vRel);
}`;

const MESH_FS = `#version 300 es
precision highp float;
in vec3 vN, vC, vRel;
uniform vec3 uFwdF;
out vec4 o;
${LIGHTING}
uniform mat3 uToView;
void main() {
  vec3 toEye = normalize(-vRel);
  vec3 n = normalize(vN);
  if (dot(n, toEye) < 0.0) n = -n;
  // the lights are fixed to the viewer, so the protein turns under them
  vec3 nv = uToView * n, ev = uToView * toEye;
  o = vec4(shade(vC, nv, ev, dot(vRel, uFwdF), 0.0), 1.0);
}`;

const ATOM_VS = `#version 300 es
in vec2 aCorner;
in vec3 iPos, iColour;
in vec2 iRadGlow;
${CAMERA}
uniform float uCut;
out vec3 vRel, vCentre, vC;
out float vR, vG;
void main() {
  vec3 c = iPos - uEye;
  float z = dot(c, uFwd);
  vCentre = c; vC = iColour; vR = iRadGlow.x; vG = iRadGlow.y;
  if (iRadGlow.x <= 0.0 || z < uCut) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vRel = c; return; }
  // a square a little larger than the sphere, so perspective cannot clip it
  float s = iRadGlow.x * 1.3;
  vRel = c + uRight * aCorner.x * s + uUp * aCorner.y * s;
  gl_Position = toClip(vRel);
}`;

const ATOM_FS = `#version 300 es
precision highp float;
in vec3 vRel, vCentre, vC;
in float vR, vG;
uniform vec3 uFwdF;
uniform float uNearF, uFarF;
uniform mat3 uToView;
out vec4 o;
${LIGHTING}
void main() {
  vec3 ray = normalize(vRel);
  float b = dot(ray, vCentre);
  float det = b * b - dot(vCentre, vCentre) + vR * vR;
  if (det < 0.0) discard;
  float t = b - sqrt(det);
  vec3 hit = ray * t;
  vec3 n = normalize(hit - vCentre);
  float z = dot(hit, uFwdF);
  float a = (uFarF + uNearF) / (uFarF - uNearF), bb = -2.0 * uFarF * uNearF / (uFarF - uNearF);
  gl_FragDepth = 0.5 * (a * z + bb) / z + 0.5;
  // soft silhouettes through multisampling
  float cover = clamp(det / (vR * vR) * vR * 18.0, 0.0, 1.0);
  o = vec4(shade(vC, uToView * n, uToView * (-ray), z, vG), cover);
}`;

export function hexRgb(c: string): [number, number, number] {
  if (c.startsWith('rgb')) {
    const m = c.match(/[\d.]+/g)!;
    return [+m[0] / 255, +m[1] / 255, +m[2] / 255];
  }
  const h = c.replace('#', '');
  return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
}

export type Scene = {
  view: View;
  bg: [number, number, number];
  /** Depth range of what is on stage, for the fog. */
  fogNear: number;
  fogFar: number;
  /** Atoms nearer than this distance from the eye are cut away. */
  cut: number;
};

export class ProteinRenderer {
  gl: WebGL2RenderingContext;
  private mesh: Program;
  private atoms: Program;
  private meshVao: WebGLVertexArrayObject;
  private meshBuf: WebGLBuffer;
  private meshIdx: WebGLBuffer;
  private atomVao: WebGLVertexArrayObject;
  private atomBuf: WebGLBuffer;
  private indexCount = 0;

  constructor(private canvas: HTMLCanvasElement, private W: number, private H: number) {
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('no webgl2');
    this.gl = gl;
    this.mesh = compile(gl, MESH_VS, MESH_FS, 'protein mesh')!;
    this.atoms = compile(gl, ATOM_VS, ATOM_FS, 'protein atoms')!;

    this.meshVao = gl.createVertexArray()!;
    this.meshBuf = gl.createBuffer()!;
    this.meshIdx = gl.createBuffer()!;
    gl.bindVertexArray(this.meshVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.meshBuf);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.meshIdx);
    [['aPos', 0], ['aNormal', 3], ['aColour', 6]].forEach(([name, off]) => {
      const loc = gl.getAttribLocation(this.mesh.prog, name as string);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 36, (off as number) * 4);
    });

    this.atomVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.atomVao);
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const c = gl.getAttribLocation(this.atoms.prog, 'aCorner');
    gl.enableVertexAttribArray(c);
    gl.vertexAttribPointer(c, 2, gl.FLOAT, false, 0, 0);
    this.atomBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.atomBuf);
    ([['iPos', 3, 0], ['iColour', 3, 3], ['iRadGlow', 2, 6]] as [string, number, number][]).forEach(([name, k, off]) => {
      const loc = gl.getAttribLocation(this.atoms.prog, name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, k, gl.FLOAT, false, 32, off * 4);
      gl.vertexAttribDivisor(loc, 1);
    });
    gl.bindVertexArray(null);
    gl.enable(gl.DEPTH_TEST);
  }

  /** The triangle list of a ribbon whose rings of `ring` vertices run in chains of the given lengths. */
  setRibbonTopology(lengths: number[], ring: number) {
    const gl = this.gl;
    let quads = 0;
    for (const l of lengths) quads += (l - 1) * ring;
    const idx = new Uint32Array(quads * 6);
    let k = 0, base = 0;
    for (const l of lengths) {
      for (let s = 0; s < l - 1; s++) {
        for (let r = 0; r < ring; r++) {
          const a = base + s * ring + r, b = base + s * ring + ((r + 1) % ring);
          const c = a + ring, d = b + ring;
          idx[k++] = a; idx[k++] = c; idx[k++] = b;
          idx[k++] = b; idx[k++] = c; idx[k++] = d;
        }
      }
      base += l * ring;
    }
    gl.bindVertexArray(this.meshVao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.meshIdx);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.indexCount = idx.length;
  }

  private camera(p: Program, s: Scene, near: number, far: number) {
    const gl = this.gl, v = s.view;
    gl.uniform3f(p.u('uEye'), v.eye[0], v.eye[1], v.eye[2]);
    gl.uniform3f(p.u('uRight'), ...v.right);
    gl.uniform3f(p.u('uUp'), ...v.up);
    gl.uniform3f(p.u('uFwd'), ...v.fwd);
    gl.uniform3f(p.u('uFwdF'), ...v.fwd);
    gl.uniform1f(p.u('uTanY'), v.tanY);
    gl.uniform1f(p.u('uAspect'), v.aspect);
    gl.uniform1f(p.u('uNear'), near);
    gl.uniform1f(p.u('uFar'), far);
    gl.uniform3f(p.u('uBg'), ...s.bg);
    gl.uniform1f(p.u('uFogNear'), s.fogNear);
    gl.uniform1f(p.u('uFogFar'), s.fogFar);
    // world to viewer: x right, y up, z towards the eye
    gl.uniformMatrix3fv(p.u('uToView'), false, new Float32Array([
      v.right[0], v.up[0], -v.fwd[0],
      v.right[1], v.up[1], -v.fwd[1],
      v.right[2], v.up[2], -v.fwd[2],
    ]));
  }

  draw(s: Scene, ribbon: Float32Array | null, atoms: Float32Array, atomCount: number) {
    const gl = this.gl;
    fitCanvas(this.canvas, this.W, this.H, 1);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(s.bg[0], s.bg[1], s.bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const near = Math.max(1, s.fogNear * 0.3), far = s.fogFar * 2 + 50;

    if (ribbon) {
      gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
      gl.useProgram(this.mesh.prog);
      this.camera(this.mesh, s, near, far);
      gl.bindVertexArray(this.meshVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.meshBuf);
      gl.bufferData(gl.ARRAY_BUFFER, ribbon, gl.DYNAMIC_DRAW);
      gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_INT, 0);
    }
    if (atomCount > 0) {
      gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE);
      gl.useProgram(this.atoms.prog);
      this.camera(this.atoms, s, near, far);
      gl.uniform1f(this.atoms.u('uNearF'), near);
      gl.uniform1f(this.atoms.u('uFarF'), far);
      gl.uniform1f(this.atoms.u('uCut'), s.cut);
      gl.bindVertexArray(this.atomVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.atomBuf);
      gl.bufferData(gl.ARRAY_BUFFER, atoms.subarray(0, atomCount * 8), gl.DYNAMIC_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, atomCount);
      gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    }
    gl.bindVertexArray(null);
  }
}
