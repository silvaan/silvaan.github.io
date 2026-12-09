// Shared helpers for the interactive simulations.
//
// Every simulator draws to a <canvas> with a fixed logical size given by its
// width/height attributes. These helpers keep that logical coordinate system
// intact while making rendering crisp on HiDPI screens and projectors, and add
// the common "chrome" (fullscreen, keyboard shortcuts, shareable links) once so
// each sim page stays focused on its own maths.

import { holdLayout } from './stable';

export interface CanvasSetup {
  ctx: CanvasRenderingContext2D;
  /** Logical drawing width, unchanged by device pixel ratio. */
  W: number;
  /** Logical drawing height, unchanged by device pixel ratio. */
  H: number;
}

/**
 * Prepare a canvas for crisp rendering. The returned `W`/`H` are the logical
 * dimensions the drawing code should use; the backing store is scaled by the
 * device pixel ratio behind the scenes. Pass `redraw` for sims that only paint
 * on demand so they repaint after a fullscreen change.
 */
export function setupCanvas(
  canvas: HTMLCanvasElement,
  redraw?: () => void
): CanvasSetup {
  const W = canvas.width;
  const H = canvas.height;
  const ctx = canvas.getContext('2d')!;
  // remembered so text helpers can tell how big a logical pixel is on screen
  canvas.dataset.logicalW = String(W);

  function applyDPR() {
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  applyDPR();

  const repaint = () => {
    applyDPR();
    redraw?.();
  };
  document.addEventListener('fullscreenchange', repaint);
  window.addEventListener('themechange', () => redraw?.());
  // the box can change size without a fullscreen change (classroom mode, a
  // rotated phone); sims that size text from the screen need a repaint then
  if (redraw) {
    let shown = canvas.clientWidth;
    let raf = 0;
    new ResizeObserver(() => {
      if (canvas.clientWidth === shown) return;
      shown = canvas.clientWidth;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => redraw());
    }).observe(canvas);
  }

  return { ctx, W, H };
}

/* ---------- text that stays readable at any size ----------
   A canvas is drawn in its own logical pixels and then scaled to fit its box,
   so a 10px label on a 1000-wide canvas shows at 8px in a 800px column and at
   3px on a phone. These helpers let a sim size text by what it shows as. */

/** Screen pixels per logical pixel for this canvas, right now. */
export function screenScale(canvas: HTMLCanvasElement) {
  const W = Number(canvas.dataset.logicalW) || canvas.width;
  return canvas.clientWidth > 0 ? canvas.clientWidth / W : 1;
}

/**
 * A logical font size that shows at no less than `min` screen pixels. It never
 * grows past `grow` times the size the sim asked for, so a label that would
 * need to be huge on a phone is better left out (see `isCompact`).
 */
export function textPx(canvas: HTMLCanvasElement, size: number, min = 11, grow = 2) {
  return Math.round(Math.min(size * grow, Math.max(size, min / screenScale(canvas))));
}

/** True when the canvas is shown so small (a phone) that secondary labels
 *  should be dropped rather than shrunk. It looks only at this canvas's width,
 *  so a small inset canvas on a desktop page counts as compact too: ask the
 *  page's main canvas when the question is "am I on a phone?". */
export function isCompact(canvas: HTMLCanvasElement) {
  return canvas.clientWidth > 0 && canvas.clientWidth < 560;
}

/**
 * Read a CSS custom property. Sims read their palette from inside `.sim-stage`
 * (which pins a fixed dark scale) so the drawing looks identical whether the
 * surrounding page is in light or dark mode.
 */
export function palette(el: Element) {
  const cs = getComputedStyle(el);
  return (name: string, fallback = '') =>
    cs.getPropertyValue(name).trim() || fallback;
}

/**
 * Canvas text with real subscripts and superscripts: `"V_CE 2.5 V"` draws V, a
 * small lowered CE, then the rest, and `"a^[1]_1"` draws a with a raised [1]
 * and a lowered 1. After `_` or `^` the script is either a braced group, a
 * bracketed layer index, or a run of letters and digits, so a sim can write
 * `z^[2]` in a plain string and never show a stray caret.
 *
 * `ink(alpha)` supplies the default fill, normally the theme-aware stage ink.
 */
export function makeText(
  ctx: CanvasRenderingContext2D,
  ink: (alpha: number) => string,
  scale = 1.42,
  font = 'ui-monospace, SFMono-Regular, Menlo, monospace',
  /** When set, no label shows smaller than this many screen pixels. */
  minPx = 0
) {
  // the logical pixel size of a label: what the sim asked for, raised to the
  // floor on screen when there is one
  const sizeOf = (size: number) => {
    const px = Math.round(size * scale);
    return minPx ? textPx(ctx.canvas as HTMLCanvasElement, px, minPx) : px;
  };
  // sub- and superscripts are smaller, but never under the same floor
  const scriptOf = (px: number) => {
    const sp = Math.round(px * 0.72);
    return minPx ? Math.max(sp, textPx(ctx.canvas as HTMLCanvasElement, sp, minPx)) : sp;
  };
  /** lift: 0 on the line, -1 lowered, +1 raised. */
  type Part = { t: string; lift: -1 | 0 | 1 };

  function parts(text: string): Part[] {
    const out: Part[] = [];
    let i = 0,
      plain = '';
    const flush = () => {
      if (plain) out.push({ t: plain, lift: 0 });
      plain = '';
    };
    while (i < text.length) {
      const c = text[i];
      if ((c === '_' || c === '^') && i + 1 < text.length) {
        const lift = c === '_' ? -1 : 1;
        const next = text[i + 1];
        if (next === '{' || next === '[') {
          const close = next === '{' ? '}' : ']';
          const end = text.indexOf(close, i + 2);
          if (end > 0) {
            flush();
            out.push({ t: next === '[' ? text.slice(i + 1, end + 1) : text.slice(i + 2, end), lift });
            i = end + 1;
            continue;
          }
        } else if (/[A-Za-z0-9]/.test(next)) {
          flush();
          let j = i + 1;
          while (j < text.length && /[A-Za-z0-9]/.test(text[j])) j++;
          out.push({ t: text.slice(i + 1, j), lift });
          i = j;
          continue;
        }
      }
      plain += text[i++];
    }
    flush();
    return out;
  }

  // The logical width of the canvas, refreshed only when the backing store is
  // resized, so a label can be kept inside it without measuring the transform
  // on every call.
  let bitmap = 0, dpr = 1;
  function logicalWidth() {
    if (ctx.canvas.width !== bitmap) {
      bitmap = ctx.canvas.width;
      dpr = ctx.getTransform().a || 1;
    }
    return bitmap / dpr;
  }
  /**
   * Keep a run of text inside the canvas rather than letting it be cut off.
   * Only the canvas's own frame is nudged: a sim that has rotated or moved the
   * context is placing text in its own coordinates and is left alone.
   */
  function fit(x: number, width: number) {
    const W = logicalWidth();
    if (!W || width >= W - 4) return x;
    const want = Math.max(2, Math.min(x, W - width - 2));
    if (want === x) return x;
    const t = ctx.getTransform();
    return t.b || t.c || t.e || t.f ? x : want;
  }

  /** Width the same text would occupy, for laying out legends by hand. */
  function textWidth(text: string, size: number) {
    const px = sizeOf(size);
    const sp = scriptOf(px);
    let w = 0;
    for (const p of parts(text)) {
      ctx.font = `${p.lift ? sp : px}px ${font}`;
      w += ctx.measureText(p.t).width;
    }
    return w;
  }

  function label(
    text: string,
    x: number,
    y: number,
    alpha = 0.55,
    align: CanvasTextAlign = 'left',
    size = 11,
    colour?: string
  ) {
    const px = sizeOf(size);
    const sp = scriptOf(px);
    const ps = parts(text);
    ctx.fillStyle = colour ?? ink(alpha);
    ctx.textAlign = 'left';
    if (ps.length === 1 && !ps[0].lift) {
      ctx.font = `${px}px ${font}`;
      const w = ctx.measureText(text).width;
      const left = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
      ctx.fillText(text, fit(left, w), y);
      return;
    }
    let total = 0;
    for (const p of ps) {
      ctx.font = `${p.lift ? sp : px}px ${font}`;
      total += ctx.measureText(p.t).width;
    }
    let cx = fit(align === 'right' ? x - total : align === 'center' ? x - total / 2 : x, total);
    for (const p of ps) {
      ctx.font = `${p.lift ? sp : px}px ${font}`;
      ctx.fillText(p.t, cx, y + (p.lift === -1 ? Math.round(px * 0.2) : p.lift === 1 ? -Math.round(px * 0.36) : 0));
      cx += ctx.measureText(p.t).width;
    }
  }

  return { label, textWidth };
}

/** Same script convention as `makeText`, for HTML panel labels. */
export function subHtml(text: string) {
  return text
    .replace(/\^\[([A-Za-z0-9]+)\]/g, '<sup>[$1]</sup>')
    .replace(/([A-Za-zΩβμ])_([A-Za-z0-9]+)/g, '$1<sub>$2</sub>');
}

// ---------------------------------------------------------------------------
// Stage chrome: fullscreen, keyboard shortcuts, shareable URL state.
// Called once per sim page from SimLayout.
// ---------------------------------------------------------------------------

/** Fullscreen takes the whole experiment, control panel included. */
function toggleFullscreen(stage: Element) {
  if (document.fullscreenElement) document.exitFullscreen();
  else ((stage.closest('.sim') ?? stage) as HTMLElement).requestFullscreen?.();
}

function clickIfPresent(id: string): boolean {
  const el = document.getElementById(id);
  if (el) {
    (el as HTMLElement).click();
    return true;
  }
  return false;
}

/** space = run/pause, s = step, r = reset, f = fullscreen. */
function installKeyboard(stage: Element) {
  document.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    if (
      t &&
      (t.tagName === 'INPUT' ||
        t.tagName === 'TEXTAREA' ||
        t.tagName === 'SELECT' ||
        t.isContentEditable)
    )
      return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === ' ' || e.key === 'Spacebar') {
      if (clickIfPresent('run') || clickIfPresent('play')) e.preventDefault();
    } else if (e.key === 's' || e.key === 'S') {
      // a sim that flies its camera with WASD keeps s for moving back
      if (!document.documentElement.dataset.wasd) clickIfPresent('step');
    } else if (e.key === 'r' || e.key === 'R') {
      clickIfPresent('reset');
    } else if (e.key === 'f' || e.key === 'F') {
      toggleFullscreen(stage);
    }
  });
}

// --- shareable state -------------------------------------------------------
// Best-effort: serialise the standard panel controls (ranges, segmented
// buttons, selects, checkboxes) into the URL so a prepared setup can be shared
// as a link. Camera angle and other bespoke state are not captured.

function panelControls() {
  const panel = document.querySelector('.sim-panel');
  return {
    ranges: Array.from(
      panel?.querySelectorAll<HTMLInputElement>('input[type=range][id]') ?? []
    ),
    checks: Array.from(
      panel?.querySelectorAll<HTMLInputElement>('input[type=checkbox][id]') ?? []
    ),
    selects: Array.from(
      panel?.querySelectorAll<HTMLSelectElement>('select[id]') ?? []
    ),
    segs: Array.from(panel?.querySelectorAll<HTMLElement>('.seg[id]') ?? []),
  };
}

function encodeState(): string {
  const p = new URLSearchParams();
  try {
    const { ranges, checks, selects, segs } = panelControls();
    for (const r of ranges) p.set(r.id, r.value);
    for (const c of checks) p.set(c.id, c.checked ? '1' : '0');
    for (const s of selects) p.set(s.id, s.value);
    for (const seg of segs) {
      const btns = Array.from(seg.querySelectorAll('button'));
      const active = btns.findIndex((b) => b.classList.contains('active'));
      if (active >= 0) p.set('seg_' + seg.id, String(active));
    }
  } catch {
    /* never let sharing break the page */
  }
  return p.toString();
}

function applyState(search: string) {
  try {
    const p = new URLSearchParams(search);
    if ([...p.keys()].length === 0) return;
    const { ranges, checks, selects, segs } = panelControls();
    for (const r of ranges) {
      const v = p.get(r.id);
      if (v !== null) {
        r.value = v;
        r.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    for (const c of checks) {
      const v = p.get(c.id);
      if (v !== null) {
        const want = v === '1';
        if (c.checked !== want) {
          c.checked = want;
          c.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
    }
    for (const s of selects) {
      const v = p.get(s.id);
      if (v !== null) {
        s.value = v;
        s.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    for (const seg of segs) {
      const v = p.get('seg_' + seg.id);
      if (v !== null) {
        const btns = Array.from(seg.querySelectorAll('button'));
        const btn = btns[+v];
        if (btn && !btn.classList.contains('active'))
          (btn as HTMLElement).click();
      }
    }
  } catch {
    /* ignore malformed links */
  }
}

function installShareButton(stage: Element) {
  const btn = stage.querySelector('[data-share]') as HTMLButtonElement | null;
  if (!btn) return;
  const label = btn.querySelector('.share-label');
  btn.addEventListener('click', async () => {
    const qs = encodeState();
    const url =
      location.origin + location.pathname + (qs ? '?' + qs : '');
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // Fallback: put it in the address bar so it can be copied manually.
      history.replaceState(null, '', url);
    }
    if (label) {
      const prev = label.textContent;
      label.textContent = 'Copied!';
      setTimeout(() => (label.textContent = prev), 1400);
    }
  });
}

const FULLSCREEN_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V5a1 1 0 0 1 1-1h4 M20 9V5a1 1 0 0 0-1-1h-4 M4 15v4a1 1 0 0 0 1 1h4 M20 15v4a1 1 0 0 0-1 1h-4"/></svg>';
const SHARE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 15l6-6 M11 6l.5-.5a3.5 3.5 0 0 1 5 5l-1.5 1.5 M13 18l-.5.5a3.5 3.5 0 0 1-5-5L9 12"/></svg>';

function buildToolbar(stage: Element) {
  // SimLayout builds the header before first paint, so nothing moves when
  // this script arrives; only pages outside it get one built here.
  if (stage.querySelector(':scope > .stage-head > .stage-tools, :scope > .stage-tools')) {
    const head = stage.querySelector<HTMLElement>(':scope > .stage-head');
    const bar = stage.querySelector<HTMLElement>('.stage-tools');
    const eq = head?.querySelector('.stage-eq');
    if (head && bar && eq) {
      const mirror = () => head.style.setProperty('--tools-w', `${bar.getBoundingClientRect().width}px`);
      mirror();
      new ResizeObserver(mirror).observe(bar);
      stage.querySelectorAll(':scope > .sim-eq').forEach((b) => eq.appendChild(b));
    }
    return;
  }
  const bar = document.createElement('div');
  bar.className = 'stage-tools';
  bar.innerHTML =
    `<button type="button" data-share aria-label="Copy shareable link" title="Copy link to this setup">${SHARE_ICON}<span class="share-label">Link</span></button>` +
    `<button type="button" data-fullscreen aria-label="Toggle fullscreen" title="Fullscreen (f)">${FULLSCREEN_ICON}</button>`;

  // The standard format puts the tools in a header row above the canvas, with
  // the equation on the left; the older format floats them over the corner.
  const standard = (stage.closest('[data-sim-format]') as HTMLElement | null)?.dataset.simFormat === 'standard';
  if (!standard) {
    stage.appendChild(bar);
    return;
  }
  const head = document.createElement('div');
  head.className = 'stage-head';
  const eq = document.createElement('div');
  eq.className = 'stage-eq';
  head.append(eq, bar);
  stage.insertBefore(head, stage.firstChild);
  // mirror the toolbar's width on the left so the equation sits on the centre
  const mirror = () => head.style.setProperty('--tools-w', `${bar.getBoundingClientRect().width}px`);
  mirror();
  new ResizeObserver(mirror).observe(bar);
  // an equation bar that mounted before the header existed moves into it
  stage.querySelectorAll(':scope > .sim-eq').forEach((b) => eq.appendChild(b));
}

/** Wire up fullscreen button, keyboard shortcuts and link sharing. */
export function initStageChrome() {
  const stage = document.querySelector('.sim-stage');
  if (!stage) return;

  buildToolbar(stage);

  // Every canvas is a picture; name it after the page unless the sim already did.
  const title = document.querySelector('h1')?.textContent?.trim();
  (stage.closest('.sim') ?? stage).querySelectorAll('canvas:not([aria-label])').forEach((c) => {
    c.setAttribute('role', 'img');
    if (title) c.setAttribute('aria-label', `${title} simulation`);
  });

  const fsBtn = stage.querySelector('[data-fullscreen]') as HTMLButtonElement | null;
  fsBtn?.addEventListener('click', () => toggleFullscreen(stage));

  installKeyboard(stage);
  installShareButton(stage);
  holdLayout();

  // Restore shared state after the sim's own script has initialised.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      applyState(location.search);
      // Asked for less motion: start paused, one click on Run away.
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const run = document.getElementById('run');
        if (run?.getAttribute('aria-pressed') === 'true') run.click();
      }
    })
  );
}
