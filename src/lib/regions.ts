// -----------------------------------------------------------------------
// Region editing — the drag-a-box-over-it layer, shared by the image
// redaction tools (src/lib/redact.ts) and the PDF one (src/lib/pdfRedact.ts).
//
// This module owns two things and deliberately nothing else:
//
//   1. processRegion — turning a rectangle of source pixels into an obscured
//      tile. Pure canvas maths, no DOM state, no knowledge of what it is
//      obscuring.
//   2. createRegionEditor — pointer/touch/keyboard editing of a Rect[] on top
//      of a canvas.
//
// It knows nothing about files, pages, queues or export. That split is what
// lets one image and one PDF controller share the interaction model without
// either of them having to pretend a PDF page is a File, or vice versa.
//
// Coordinates are normalised (0–1, relative to the surface, top-left origin)
// so a region maps cleanly onto both the scaled preview and the full-
// resolution export, independent of device-pixel-ratio or display size — and
// so a set of boxes can be copied across similarly-framed images or across the
// pages of a document.
// -----------------------------------------------------------------------

export type Effect = "blur" | "pixelate" | "blackout";

/** A redaction region in normalised surface space (x,y = top-left, 0–1). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
  /**
   * Set on a box that /redact-pdf/'s find placed: the match's group key (see
   * findPatterns.groupKey). Survives moving and resizing, so removing a group
   * from the results list also removes a found box the user adjusted.
   */
  found?: string;
  /**
   * Which occurrence of its group a found box belongs to. A match that wraps
   * onto a second line has two boxes and is still one occurrence.
   */
  hit?: number;
  /** A found box the person moved or resized. A repeat search leaves it be. */
  adjusted?: boolean;
  /** Stable identity, so a later copy can recognise its own earlier copies. */
  id?: string;
  /**
   * Set on a box that copyRegions placed: the ids of the boxes it copies. Taken
   * off as soon as the person moves or resizes the copy, because from then on
   * it is their own box and no bulk action may remove it.
   */
  copyOf?: string[];
}

type Mode = "idle" | "creating" | "moving" | "resizing";
type Corner = "nw" | "ne" | "se" | "sw";

/** Per-effect labels, kept in one place so hint/filename stay in sync. */
export const EFFECT_VERB: Record<Effect, string> = {
  blur: "blurred",
  pixelate: "pixelated",
  blackout: "blacked out",
};
export const EFFECT_SUFFIX: Record<Effect, string> = {
  blur: "blurred",
  pixelate: "pixelated",
  blackout: "redacted",
};

export const MAX_STAGE = 1400; // longest-side backing resolution for the preview
export const THUMB = 96; // filmstrip thumbnail longest side
export const HANDLE_CSS = 11; // resize-handle hit size, in CSS pixels
const TOUCH_HANDLE_CSS = 22; // the same for a finger
export const MIN_REGION = 0.012; // discard drags smaller than this (normalised)
const MIN_DRAG_CSS = 6; // or than this on screen, if that is less: zoomed in
/** The smallest a box can be made, on either side. */
export const MIN_SIDE = 0.002;
/** One press of an arrow key. Held down, it repeats at the larger step. */
const NUDGE = 0.0025;
const NUDGE_HELD = 0.01;
const EFFECT_PREVIEW_MAX = 16; // above this, skip the effect pass mid-drag
const ACCENT = "#55c28b";

export const clamp = (v: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, v));

/** Yield a frame, so a progress meter actually paints before the next encode. */
export const raf = () =>
  new Promise((r) => requestAnimationFrame(() => r(null)));

export function makeCanvas(
  w: number,
  h: number,
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(h));
  const ctx = canvas.getContext("2d")!;
  return { canvas, ctx };
}

/**
 * Drop a canvas's backing store immediately rather than waiting for GC.
 *
 * At 300 DPI an A4 page is a ~33 MB surface; a long document walks through
 * hundreds of them, and Safari in particular is slow to reclaim them.
 */
export function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/** Normalise a rect so width/height are positive (top-left origin). */
export function normalise(r: Rect): Rect {
  return {
    ...r,
    x: r.w < 0 ? r.x + r.w : r.x,
    y: r.h < 0 ? r.y + r.h : r.y,
    w: Math.abs(r.w),
    h: Math.abs(r.h),
  };
}

/** Was this page opened on something that is worked with a finger? */
export const isTouch = () =>
  matchMedia("(hover: none) and (pointer: coarse)").matches;

/** "3", "1 and 3", "1, 2 and 3". */
export function listNumbers(ns: number[]): string {
  if (ns.length < 2) return ns.join("");
  return `${ns.slice(0, -1).join(", ")} and ${ns[ns.length - 1]}`;
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// ---- Copying boxes across pages or images ------------------------------

let lastId = 0;

/** Give every box an identity. Boxes come from drags, search and detection. */
export function ensureIds(regions: Rect[]): void {
  for (const r of regions) r.id ??= `r${++lastId}`;
}

/** Same place, same size. Copies are exact, so no tolerance is needed. */
export function sameBox(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/** Does `outer` cover all of `inner`? */
export function contains(outer: Rect, inner: Rect): boolean {
  return (
    outer.x <= inner.x &&
    outer.y <= inner.y &&
    outer.x + outer.w >= inner.x + inner.w &&
    outer.y + outer.h >= inner.y + inner.h
  );
}

/**
 * Mark a box as changed by hand. A copy stops being a copy (see Rect.copyOf);
 * a match stays in its group but is no longer the search's to replace.
 */
function madeOwn(r: Rect): Rect {
  const { copyOf: _copyOf, ...own } = r;
  return own.found ? { ...own, adjusted: true } : own;
}

/**
 * Copy every box on `source` onto each of `targets`, leaving what is already
 * there alone.
 *
 * The one thing it takes away is its own earlier work: an untouched copy of a
 * box that has since been moved, which would otherwise be left behind at the
 * old position. A box someone drew, a search match and a copy they adjusted
 * all stay. Covering too much is safe here; uncovering something is not.
 *
 * Returns how many targets changed, so pressing the button twice can say that
 * nothing happened.
 */
export function copyRegions(
  source: { regions: Rect[] },
  targets: { regions: Rect[] }[],
): number {
  ensureIds(source.regions);
  const byId = new Map(source.regions.map((r) => [r.id!, r]));
  let changed = 0;

  for (const target of targets) {
    if (target === source) continue;
    let touched = false;
    const next: Rect[] = [];

    for (const r of target.regions) {
      if (!r.copyOf) {
        next.push(r);
        continue;
      }
      // Keep the copy while any box it stands for is still where the copy is,
      // or isn't on this page to ask: only this page's boxes are being copied.
      const owners = r.copyOf.filter((id) => {
        const from = byId.get(id);
        return !from || sameBox(from, r);
      });
      if (owners.length === r.copyOf.length) next.push(r);
      else {
        touched = true;
        if (owners.length) next.push({ ...r, copyOf: owners });
      }
    }

    for (const from of source.regions) {
      // A search match in the same place doesn't count as already covered: it
      // goes when its group is removed, and this box has to outlive that.
      const at = next.findIndex((r) => !r.found && sameBox(r, from));
      if (at < 0) {
        next.push({
          x: from.x,
          y: from.y,
          w: from.w,
          h: from.h,
          copyOf: [from.id!],
        });
        touched = true;
      } else if (next[at].copyOf && !next[at].copyOf.includes(from.id!)) {
        // Another page's box put a copy here first. Record that this one needs
        // it too, or moving that other box would take this copy with it.
        next[at] = { ...next[at], copyOf: [...next[at].copyOf, from.id!] };
      }
    }

    ensureIds(next);
    target.regions = next;
    if (touched) changed++;
  }
  return changed;
}

/**
 * Toggle the widget's focused editing layout (styles in RedactWidget.astro).
 * `scroll` brings it to the top of the screen — only on the way in from the
 * drop zone, never when returning to the editor from a detect or export
 * pass, where the user is already looking at it.
 *
 * Instant, not smooth: the layout already jumps when the widget widens, and a
 * smooth scroll keeps moving the canvas under a drag that starts during it, so
 * the first box lands somewhere other than where it was drawn.
 */
export function setFocus(root: HTMLElement, on: boolean, scroll = false): void {
  root.classList.toggle("is-focus", on);
  if (on && scroll) root.scrollIntoView({ block: "start" });
}

/**
 * Bring the widget back into view, if it isn't already, as far down as
 * `until`. Leaving the editor makes the page shorter by a screen or more, so
 * whatever replaces it can end up above the window.
 */
export function reveal(root: HTMLElement, until: HTMLElement): void {
  // What the sticky header covers, as the stylesheet has it.
  const top =
    parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) ||
    0;
  if (
    root.getBoundingClientRect().top < top ||
    until.getBoundingClientRect().bottom > window.innerHeight
  )
    root.scrollIntoView({ block: "start", behavior: "instant" });
}

// ---- Effect maths (resolution-independent: scaled to region size) ----
function blurRadius(minSidePx: number, strength: number): number {
  const frac = 0.045 * strength + 0.035; // strength 1 → 0.08 … 5 → 0.26 of the shorter side
  return Math.max(3, Math.round(minSidePx * frac));
}
function blockSize(minSidePx: number, strength: number): number {
  const blocksAcross = [16, 12, 9, 6, 4][strength - 1] ?? 9; // higher strength → coarser
  return Math.max(4, Math.round(minSidePx / blocksAcross));
}

/**
 * Produce the obscured tile for one region, sampled from `src` at the given
 * pixel rect. Returns the inner region canvas plus where to paste it.
 *
 * The same function runs at preview resolution and at export resolution —
 * that is what makes "what you see is what gets baked in" true rather than
 * aspirational.
 */
export function processRegion(
  src: HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number,
  effect: Effect,
  strength: number,
): { canvas: HTMLCanvasElement; dx: number; dy: number } | null {
  if (w < 2 || h < 2) return null;
  const minSide = Math.min(w, h);

  if (effect === "blackout") {
    // Solid fill — the strongest redaction: the underlying pixels are
    // replaced outright, so nothing remains to recover. Ignores strength.
    const inner = makeCanvas(w, h);
    inner.ctx.fillStyle = "#000000";
    inner.ctx.fillRect(0, 0, w, h);
    return { canvas: inner.canvas, dx: x, dy: y };
  }

  if (effect === "blur") {
    // Blur by averaging: shrink the region down, then scale it back up with
    // smoothing on. We deliberately avoid ctx.filter='blur()' — it is a
    // silent no-op in Safari/WebKit. Downscale in halving steps: a single
    // large downscale aliases high-frequency detail in WebKit (leaving the
    // region only half-blurred), whereas repeated 2× averaging is clean and
    // consistent across engines.
    const r = blurRadius(minSide, strength);
    const dsW = Math.max(1, Math.round(w / r));
    const dsH = Math.max(1, Math.round(h / r));
    let curW = w;
    let curH = h;
    let cur = makeCanvas(curW, curH);
    cur.ctx.imageSmoothingEnabled = true;
    cur.ctx.imageSmoothingQuality = "high";
    cur.ctx.drawImage(src, x, y, w, h, 0, 0, curW, curH);
    while (curW > dsW * 2 || curH > dsH * 2) {
      const nW = Math.max(dsW, Math.floor(curW / 2));
      const nH = Math.max(dsH, Math.floor(curH / 2));
      const next = makeCanvas(nW, nH);
      next.ctx.imageSmoothingEnabled = true;
      next.ctx.imageSmoothingQuality = "high";
      next.ctx.drawImage(cur.canvas, 0, 0, curW, curH, 0, 0, nW, nH);
      cur = next;
      curW = nW;
      curH = nH;
    }
    // Final clean downscale to the exact target size, then upscale back.
    const small = makeCanvas(dsW, dsH);
    small.ctx.imageSmoothingEnabled = true;
    small.ctx.imageSmoothingQuality = "high";
    small.ctx.drawImage(cur.canvas, 0, 0, curW, curH, 0, 0, dsW, dsH);
    const inner = makeCanvas(w, h);
    inner.ctx.imageSmoothingEnabled = true;
    inner.ctx.imageSmoothingQuality = "high";
    inner.ctx.drawImage(small.canvas, 0, 0, dsW, dsH, 0, 0, w, h);
    return { canvas: inner.canvas, dx: x, dy: y };
  }

  // Pixelate: average down, then scale back up with smoothing off (blocks).
  const block = blockSize(minSide, strength);
  const smallW = Math.max(1, Math.round(w / block));
  const smallH = Math.max(1, Math.round(h / block));
  const small = makeCanvas(smallW, smallH);
  small.ctx.imageSmoothingEnabled = true;
  small.ctx.drawImage(src, x, y, w, h, 0, 0, smallW, smallH);
  const inner = makeCanvas(w, h);
  inner.ctx.imageSmoothingEnabled = false;
  inner.ctx.drawImage(small.canvas, 0, 0, smallW, smallH, 0, 0, w, h);
  return { canvas: inner.canvas, dx: x, dy: y };
}

/**
 * The whole pixels a box touches. Rounded outwards: rounding to the nearest
 * could leave the edge of what was covered showing.
 */
function pixelRect(rc: Rect, w: number, h: number) {
  const x = Math.floor(rc.x * w);
  const y = Math.floor(rc.y * h);
  return [
    x,
    y,
    Math.min(w, Math.ceil((rc.x + rc.w) * w)) - x,
    Math.min(h, Math.ceil((rc.y + rc.h) * h)) - y,
  ] as const;
}

/**
 * Bake every region into a full-resolution copy of `source`.
 *
 * Two canvases on purpose: regions always sample from the untouched original,
 * so overlapping boxes can't feed each other's output back in.
 */
export function bakeRegions(
  source: CanvasImageSource,
  w: number,
  h: number,
  regions: Rect[],
  effect: Effect,
  strength: number,
): HTMLCanvasElement {
  const base = makeCanvas(w, h);
  base.ctx.drawImage(source, 0, 0, w, h);
  const out = makeCanvas(w, h);
  out.ctx.drawImage(base.canvas, 0, 0);
  for (const rc of regions) {
    const tile = processRegion(
      base.canvas,
      ...pixelRect(rc, w, h),
      effect,
      strength,
    );
    if (tile) out.ctx.drawImage(tile.canvas, tile.dx, tile.dy);
  }
  releaseCanvas(base.canvas);
  return out.canvas;
}

// ---- The editor --------------------------------------------------------

export interface RegionEditorOptions {
  /** The visible canvas the user draws on. */
  stage: HTMLCanvasElement;
  /** The region array of whatever is currently on the stage. Mutated in place. */
  getRegions: () => Rect[];
  /** Clean pixels for the current surface, at stage resolution. */
  getStageImg: () => HTMLCanvasElement | null;
  getEffect: () => Effect;
  getStrength: () => number;
  /**
   * "move" leaves the page to be scrolled: a drag changes nothing, and a click
   * only selects. Everything else goes on working. Defaults to "draw".
   */
  getTool?: () => "draw" | "move";
  /**
   * The host should re-sync its own UI.
   *
   * "select" — only the selection moved; refresh the hint line.
   * "step" — the same, but by keyboard or button, so nobody has pointed at the
   *            box: say which one it is and bring it into view.
   * "commit" — the region set changed; refresh the hint line *and* anything
   *            that counts regions, such as a filmstrip badge.
   *
   * A commit names what was done. It can still turn out to have changed
   * nothing (a click on a box is a move of no distance), which is for the
   * host's history to notice.
   *
   * The editor repaints the stage itself immediately afterwards, so a host
   * must not call draw() from here.
   */
  onEdit: (kind: "select" | "step" | "commit", action?: EditAction) => void;
}

export type EditAction =
  | "draw"
  | "add"
  | "move"
  | "resize"
  | "nudge"
  | "stretch"
  | "delete";

/** Small steps that follow each other quickly count as one, for undo. */
export const isGradual = (a: EditAction) => a === "nudge" || a === "stretch";

/** Each action, worded to follow "Undid". */
export const ACTION_LABEL: Record<EditAction, string> = {
  draw: "drawing a box",
  add: "adding a box",
  move: "moving a box",
  resize: "resizing a box",
  nudge: "moving a box",
  stretch: "resizing a box",
  delete: "deleting a box",
};

export interface RegionEditor {
  /** Repaint the stage: clean pixels, baked-look regions, then UI chrome. */
  draw(): void;
  selected(): number;
  setSelected(i: number): void;
  /** Add a box in the middle of `area` (0 to 1) and select it. */
  add(area?: Rect): void;
  /** Select the next box on the page, or the previous one, going round. */
  step(by: 1 | -1): void;
  /** Put the selected box somewhere else, or change its size. */
  place(to: Rect): void;
  /** Delete the selected box. */
  remove(): void;
  /** False while a drag is in flight — mutating regions then corrupts indices. */
  isIdle(): boolean;
  destroy(): void;
}

/**
 * Bind region editing to a canvas.
 *
 * All interaction is Pointer Events, so mouse, pen and touch take the same
 * path; the canvas needs `touch-action: none` in CSS for touch drags to draw
 * instead of scrolling the page. Keyboard editing needs it focusable
 * (`tabindex="0"`).
 */
export function createRegionEditor(opts: RegionEditorOptions): RegionEditor {
  const { stage, getRegions, getStageImg, getEffect, getStrength, onEdit } =
    opts;
  const moving = () => opts.getTool?.() === "move";

  let selected = -1;
  let mode: Mode = "idle";
  // The finger or mouse that owns the drag. A second one landing mid-drag used
  // to start another box and leave the first unfinished, drawn on screen as an
  // outline but skipped by the export.
  let pointer: number | null = null;
  let activeCorner: Corner | null = null;
  let dragStart = { x: 0, y: 0 };
  let dragOrigin: Rect = { x: 0, y: 0, w: 0, h: 0 };

  /**
   * Where the canvas bitmap is actually painted inside the element's box.
   *
   * The stage is styled `object-fit: contain` with a `max-height`, so a tall
   * image is letterboxed: the element can be 552×460 while the picture inside
   * it is only 368×460, with 92px of dead space each side. Mapping a pointer
   * against the element box instead of the painted area puts every drawn box
   * in the wrong place — badly wrong for portrait photos and for PDF pages,
   * which are portrait essentially always.
   */
  function contentRect() {
    const r = stage.getBoundingClientRect();
    const bitmapAR = stage.width / stage.height;
    if (!isFinite(bitmapAR) || bitmapAR <= 0 || !r.width || !r.height) return r;
    const boxAR = r.width / r.height;
    if (boxAR > bitmapAR) {
      // Pillarboxed: full height, narrower than the box.
      const w = r.height * bitmapAR;
      return new DOMRect(r.left + (r.width - w) / 2, r.top, w, r.height);
    }
    // Letterboxed: full width, shorter than the box.
    const h = r.width / bitmapAR;
    return new DOMRect(r.left, r.top + (r.height - h) / 2, r.width, h);
  }

  function stageToNorm(clientX: number, clientY: number) {
    const rect = contentRect();
    return {
      x: clamp((clientX - rect.left) / rect.width, 0, 1),
      y: clamp((clientY - rect.top) / rect.height, 0, 1),
    };
  }

  function cornerPoints(r: Rect): Record<Corner, { x: number; y: number }> {
    return {
      nw: { x: r.x, y: r.y },
      ne: { x: r.x + r.w, y: r.y },
      se: { x: r.x + r.w, y: r.y + r.h },
      sw: { x: r.x, y: r.y + r.h },
    };
  }

  function draw() {
    const stageImg = getStageImg();
    if (!stageImg) return;
    const ctx = stage.getContext("2d")!;
    const W = stage.width;
    const H = stage.height;
    const effect = getEffect();
    const strength = getStrength();
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(stageImg, 0, 0, W, H);

    const rs = getRegions();

    // Baked-look preview: each region drawn with the real effect.
    //
    // processRegion is expensive (blur runs a halving-downscale chain) and this
    // function fires on every pointermove. Hand-drawn counts stay in the low
    // single digits, but auto-detect can put 40+ boxes on a crowd shot, so
    // while a drag is in flight we skip the effect pass and let the outlines
    // below carry the interaction. Releasing the pointer repaints in full.
    const liveDrag = mode !== "idle" && rs.length > EFFECT_PREVIEW_MAX;
    if (!liveDrag) {
      for (const rc of rs) {
        const tile = processRegion(
          stageImg,
          ...pixelRect(rc, W, H),
          effect,
          strength,
        );
        if (tile) ctx.drawImage(tile.canvas, tile.dx, tile.dy);
      }
    }

    // UI chrome (outlines + handles) — not baked into the export.
    const cssW = contentRect().width || W;
    const ratio = W / cssW;
    const handle = HANDLE_CSS * ratio;
    rs.forEach((rc, i) => {
      const x = rc.x * W;
      const y = rc.y * H;
      const w = rc.w * W;
      const h = rc.h * H;
      const isSel = i === selected;
      ctx.lineWidth = Math.max(1.5, ratio * 1.5);
      ctx.strokeStyle = isSel ? ACCENT : "rgba(255,255,255,0.9)";
      ctx.setLineDash(isSel ? [] : [ratio * 5, ratio * 4]);
      ctx.strokeRect(x, y, w, h);
      ctx.setLineDash([]);
      if (isSel) {
        const pts = cornerPoints({ x, y, w, h });
        // Smaller on a small box, or they hide the words it is there to cover.
        const dot = Math.max(
          handle * 0.27,
          Math.min(handle * 0.55, Math.min(w, h) * 0.3),
        );
        ctx.fillStyle = ACCENT;
        for (const key of Object.keys(pts) as Corner[]) {
          const p = pts[key];
          ctx.beginPath();
          ctx.arc(p.x, p.y, dot, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = "#fff";
          ctx.lineWidth = ratio;
          ctx.stroke();
        }
      }
    });
  }

  // ---- Hit testing ----
  function hitCorner(
    rc: Rect,
    p: { x: number; y: number },
    touch = false,
  ): Corner | null {
    const rect = contentRect();
    const reach = touch ? TOUCH_HANDLE_CSS : HANDLE_CSS;
    let tolX = reach / (rect.width || 1);
    let tolY = reach / (rect.height || 1);
    // A finger's reach from four corners would leave none of a small box to
    // move it by, so inside the box it stops a third of the way in.
    if (touch && insideRect(rc, p)) {
      tolX = Math.min(tolX, rc.w / 3);
      tolY = Math.min(tolY, rc.h / 3);
    }
    const pts = cornerPoints(rc);
    for (const key of Object.keys(pts) as Corner[]) {
      const c = pts[key];
      if (Math.abs(p.x - c.x) <= tolX && Math.abs(p.y - c.y) <= tolY)
        return key;
    }
    return null;
  }
  function insideRect(rc: Rect, p: { x: number; y: number }): boolean {
    return (
      p.x >= rc.x && p.x <= rc.x + rc.w && p.y >= rc.y && p.y <= rc.y + rc.h
    );
  }
  // Topmost region under the point (regions drawn in order → last wins).
  function regionAt(p: { x: number; y: number }): number {
    const rs = getRegions();
    for (let i = rs.length - 1; i >= 0; i--) if (insideRect(rs[i], p)) return i;
    return -1;
  }

  // ---- Pointer interaction ----
  /** Where a press began while the page was being moved, not drawn on. */
  let pressed: { x: number; y: number } | null = null;

  /** While moving the page, a click on a box selects it. A drag is a scroll. */
  function onClick(e: MouseEvent) {
    const from = pressed;
    pressed = null;
    if (!moving() || !getStageImg() || !from) return;
    if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > 5) return;
    select(regionAt(stageToNorm(e.clientX, e.clientY)));
  }

  function select(i: number) {
    selected = i;
    onEdit("select");
    draw();
  }

  function onPointerDown(e: PointerEvent) {
    pressed = { x: e.clientX, y: e.clientY };
    if (moving()) return;
    if (!getStageImg() || mode !== "idle") return;
    const rs = getRegions();
    pointer = e.pointerId;
    stage.setPointerCapture(e.pointerId);
    // Zoomed in, focusing would scroll the page under the drag that has begun.
    stage.focus({ preventScroll: true });
    const p = stageToNorm(e.clientX, e.clientY);
    dragStart = p;

    // Resize handle of the selected region takes priority.
    if (selected >= 0 && rs[selected]) {
      const corner = hitCorner(rs[selected], p, e.pointerType === "touch");
      if (corner) {
        mode = "resizing";
        activeCorner = corner;
        dragOrigin = { ...rs[selected] };
        return;
      }
    }
    const hit = regionAt(p);
    if (hit >= 0) {
      selected = hit;
      mode = "moving";
      dragOrigin = { ...rs[hit] };
      onEdit("select");
      draw();
      return;
    }
    // Empty space → start a new region. It stays zero-sized until pointerup
    // decides whether the drag was big enough to keep, so no commit yet.
    selected = rs.length;
    rs.push({ x: p.x, y: p.y, w: 0, h: 0 });
    mode = "creating";
    dragOrigin = { x: p.x, y: p.y, w: 0, h: 0 };
    draw();
  }

  function onPointerMove(e: PointerEvent) {
    const p = stageToNorm(e.clientX, e.clientY);

    if (mode === "idle") {
      updateCursor(p);
      return;
    }
    if (e.pointerId !== pointer) return;
    const rs = getRegions();
    if (selected < 0 || !rs[selected]) return;

    if (mode === "creating") {
      rs[selected] = {
        x: dragOrigin.x,
        y: dragOrigin.y,
        w: p.x - dragOrigin.x,
        h: p.y - dragOrigin.y,
      };
    } else if (mode === "moving") {
      const dx = p.x - dragStart.x;
      const dy = p.y - dragStart.y;
      rs[selected] = {
        ...dragOrigin,
        x: clamp(dragOrigin.x + dx, 0, 1 - dragOrigin.w),
        y: clamp(dragOrigin.y + dy, 0, 1 - dragOrigin.h),
        w: dragOrigin.w,
        h: dragOrigin.h,
      };
    } else if (mode === "resizing" && activeCorner) {
      const { x, y, w, h } = dragOrigin;
      const right = x + w;
      const bottom = y + h;
      if (activeCorner === "nw")
        rs[selected] = normalise({
          ...dragOrigin,
          x: p.x,
          y: p.y,
          w: right - p.x,
          h: bottom - p.y,
        });
      else if (activeCorner === "ne")
        rs[selected] = normalise({ ...dragOrigin, y: p.y, w: p.x - x, h: bottom - p.y });
      else if (activeCorner === "se")
        rs[selected] = normalise({ ...dragOrigin, w: p.x - x, h: p.y - y });
      else rs[selected] = normalise({ ...dragOrigin, x: p.x, w: right - p.x, h: p.y - y });
    }
    draw();
  }

  function onPointerUp(e: PointerEvent) {
    if (stage.hasPointerCapture(e.pointerId))
      stage.releasePointerCapture(e.pointerId);
    if (mode === "idle" || e.pointerId !== pointer) return;
    const rs = getRegions();
    const action: EditAction =
      mode === "creating" ? "draw" : mode === "moving" ? "move" : "resize";
    if (mode === "creating" && selected >= 0 && rs[selected]) {
      const rc = normalise(rs[selected]);
      const on = contentRect();
      const least = (side: number) =>
        Math.max(MIN_SIDE, Math.min(MIN_REGION, MIN_DRAG_CSS / (side || 1)));
      if (rc.w < least(on.width) || rc.h < least(on.height)) {
        rs.splice(selected, 1); // too small — treat as a click, discard
        selected = -1;
      } else {
        rs[selected] = rc;
      }
    } else if (selected >= 0 && rs[selected]) {
      const rc = normalise(rs[selected]);
      rs[selected] = sameBox(rc, dragOrigin) ? rc : madeOwn(rc);
    }
    mode = "idle";
    pointer = null;
    activeCorner = null;
    onEdit("commit", action);
    draw();
  }

  /**
   * The browser took the drag over, to zoom the page with two fingers or to
   * scroll it. It wasn't meant as an edit, so leave things as they were.
   */
  function onPointerCancel(e: PointerEvent) {
    pressed = null;
    if (mode === "idle" || e.pointerId !== pointer) return;
    const rs = getRegions();
    if (mode === "creating") {
      rs.splice(selected, 1);
      selected = -1;
    } else if (rs[selected]) rs[selected] = { ...dragOrigin };
    mode = "idle";
    pointer = null;
    activeCorner = null;
    onEdit("select");
    draw();
  }

  function updateCursor(p: { x: number; y: number }) {
    if (moving()) {
      stage.style.cursor = ""; // the stylesheet's
      return;
    }
    const rs = getRegions();
    let cursor = "crosshair";
    if (selected >= 0 && rs[selected]) {
      const corner = hitCorner(rs[selected], p);
      if (corner === "nw" || corner === "se") cursor = "nwse-resize";
      else if (corner === "ne" || corner === "sw") cursor = "nesw-resize";
      else if (regionAt(p) >= 0) cursor = "move";
    } else if (regionAt(p) >= 0) {
      cursor = "move";
    }
    stage.style.cursor = cursor;
  }

  // ---- Editing without a pointer ----
  function add(area: Rect = { x: 0, y: 0, w: 1, h: 1 }) {
    if (!getStageImg() || mode !== "idle") return;
    const rs = getRegions();
    // About a line of text on a page, and in view however far it's zoomed in.
    const w = Math.max(MIN_SIDE, Math.min(0.3, area.w * 0.6));
    const h = Math.max(MIN_SIDE, Math.min(0.04, area.h * 0.3));
    const box = {
      x: clamp(area.x + (area.w - w) / 2, 0, 1 - w),
      y: clamp(area.y + (area.h - h) / 2, 0, 1 - h),
      w,
      h,
    };
    // Don't hide a new box exactly under the last one.
    while (rs.some((r) => sameBox(r, box)) && box.y + h * 1.5 + h <= 1)
      box.y += h * 1.5;
    rs.push(box);
    selected = rs.length - 1;
    onEdit("commit", "add");
    draw();
  }

  function step(by: 1 | -1) {
    const n = getRegions().length;
    if (mode !== "idle" || !n) return;
    selected = selected < 0 ? (by > 0 ? 0 : n - 1) : (selected + by + n) % n;
    onEdit("step");
    draw();
  }

  function place(to: Rect) {
    const rs = getRegions();
    const was = rs[selected];
    if (mode !== "idle" || !was || sameBox(was, to)) return;
    const stretched = to.w !== was.w || to.h !== was.h;
    rs[selected] = madeOwn({ ...was, x: to.x, y: to.y, w: to.w, h: to.h });
    onEdit("commit", stretched ? "stretch" : "nudge");
    draw();
  }

  function remove() {
    const rs = getRegions();
    if (mode !== "idle" || !rs[selected]) return;
    rs.splice(selected, 1);
    selected = -1;
    onEdit("commit", "delete");
    draw();
  }

  const ARROWS: Record<string, [number, number]> = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
  };

  function onKeyDown(e: KeyboardEvent) {
    if (mode !== "idle" || e.ctrlKey || e.metaKey || e.altKey) return;
    const box = getRegions()[selected];
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (key === "n" || key === "p") step(key === "n" ? 1 : -1);
    else if (!box) return;
    else if (key === "Delete" || key === "Backspace") remove();
    else if (key === "Escape") select(-1);
    else if (key in ARROWS) {
      const by = e.repeat ? NUDGE_HELD : NUDGE;
      const [dx, dy] = ARROWS[key].map((d) => d * by);
      if (e.shiftKey)
        // The top left corner stays put, as when dragging the bottom right.
        place({
          x: box.x,
          y: box.y,
          w: clamp(box.w + dx, MIN_SIDE, 1 - box.x),
          h: clamp(box.h + dy, MIN_SIDE, 1 - box.y),
        });
      else
        place({
          x: clamp(box.x + dx, 0, 1 - box.w),
          y: clamp(box.y + dy, 0, 1 - box.h),
          w: box.w,
          h: box.h,
        });
    } else return;
    e.preventDefault();
  }

  const onResize = () => {
    if (getStageImg()) draw();
  };

  stage.addEventListener("pointerdown", onPointerDown);
  stage.addEventListener("pointermove", onPointerMove);
  stage.addEventListener("pointerup", onPointerUp);
  stage.addEventListener("pointercancel", onPointerCancel);
  stage.addEventListener("click", onClick);
  stage.addEventListener("keydown", onKeyDown);
  window.addEventListener("resize", onResize);

  return {
    draw,
    selected: () => selected,
    setSelected: (i: number) => {
      selected = i;
    },
    add,
    step,
    place,
    remove,
    isIdle: () => mode === "idle",
    destroy() {
      stage.removeEventListener("pointerdown", onPointerDown);
      stage.removeEventListener("pointermove", onPointerMove);
      stage.removeEventListener("pointerup", onPointerUp);
      stage.removeEventListener("pointercancel", onPointerCancel);
      stage.removeEventListener("click", onClick);
      stage.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    },
  };
}
