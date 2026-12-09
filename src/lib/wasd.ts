// Keyboard flying for the 3D sims: W/S forward and back, A/D left and right,
// Q/E down and up, Shift to go three times faster. Held keys move smoothly:
// while any is down, `onMove` is called once per animation frame with the
// axes (each −1, 0 or 1, times 3 with Shift) and the seconds since the last
// call. What "forward" means is the sim's choice: an orbiting camera dollies
// in, a free camera flies along its view.
//
// Keys are physical positions (KeyboardEvent.code), so the cluster works on
// any layout. They are ignored while typing in a field or with Ctrl/Cmd/Alt.
// Registering marks the page (data-wasd on <html>), so the shared shortcut
// handler stops treating s as "step".

export interface Move {
  /** + forward (W), − back (S) */
  forward: number;
  /** + right (D), − left (A) */
  right: number;
  /** + up (E), − down (Q) */
  up: number;
}

const AXES: Record<string, [keyof Move, number]> = {
  KeyW: ['forward', 1],
  KeyS: ['forward', -1],
  KeyD: ['right', 1],
  KeyA: ['right', -1],
  KeyE: ['up', 1],
  KeyQ: ['up', -1],
};

const typing = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
};

export function wasd(onMove: (m: Move, dt: number) => void) {
  document.documentElement.dataset.wasd = '1';
  const held = new Set<string>();
  let fast = false, raf = 0, last = 0;

  const tick = (now: number) => {
    raf = 0;
    if (!held.size) return;
    const dt = Math.min(0.1, last ? (now - last) / 1000 : 1 / 60);
    last = now;
    const m: Move = { forward: 0, right: 0, up: 0 };
    for (const code of held) {
      const [axis, s] = AXES[code];
      m[axis] += s;
    }
    if (fast) (Object.keys(m) as (keyof Move)[]).forEach((k) => (m[k] *= 3));
    if (m.forward || m.right || m.up) onMove(m, dt);
    raf = requestAnimationFrame(tick);
  };

  document.addEventListener('keydown', (e) => {
    fast = e.shiftKey;
    if (!(e.code in AXES) || typing(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    if (!held.size) last = 0;
    held.add(e.code);
    if (!raf) raf = requestAnimationFrame(tick);
  });
  document.addEventListener('keyup', (e) => {
    fast = e.shiftKey;
    held.delete(e.code);
  });
  const clear = () => held.clear();
  window.addEventListener('blur', clear);
  document.addEventListener('visibilitychange', clear);
}
