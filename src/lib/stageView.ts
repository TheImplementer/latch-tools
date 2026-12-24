// -----------------------------------------------------------------------
// Zoom and pan for a page shown in an editor.
//
// The page (a canvas, or a box holding one) sits in a scrolling window. Zooming
// changes the page's CSS width and nothing else, and panning is the window's
// own scrolling. So where the page is on screen always comes from one place,
// its bounding box: drawing, handles, hit testing and this module all read
// that, and there is no second transform to keep in step with it.
//
// Knows nothing about redaction. Whatever is drawn on the page belongs to the
// caller.
// -----------------------------------------------------------------------

export interface StageViewOptions {
  /** The scrolling window. Gets .is-zoomed while the page is enlarged. */
  viewport: HTMLElement;
  /**
   * The page inside it. Unzoomed, the stylesheet sizes it to show the whole
   * page; zoomed, its width is set here and its height follows from its shape.
   */
  surface: HTMLElement;
  zoomIn: HTMLButtonElement;
  zoomOut: HTMLButtonElement;
  /** Goes between the page's width and the whole page. */
  fit: HTMLButtonElement;
  /** What to call it: "page" or "image". */
  noun: string;
  /** Shows the zoom as a percentage. */
  level: HTMLElement;
  /** Does dragging with a mouse move the page just now? */
  panning(): boolean;
  /** What to zoom in on, if there is anything in particular. */
  focus?(): Area | undefined;
  /** The page's size on screen changed. */
  onZoom?(): void;
}

/** Part of a page, 0 to 1 from its top left. */
interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface StageView {
  /**
   * Measure again: the editor has just been shown, or (with `top`) there is
   * another page in it, which starts from its top.
   */
  refresh(top?: boolean): void;
  /** Scroll the page, and the window if need be, until `area` is on screen. */
  show(area: Area): void;
  /**
   * The part of the page that can be seen, 0 to 1. With `frame`, the part in
   * its window, whether or not the browser's shows all of that.
   */
  visible(frame?: boolean): Area;
  /** How many pixels the page needs along its longest side to look sharp. */
  pixels(): number;
  /** Back to the whole page. */
  reset(): void;
}

/** 1 is the whole page. */
const LEVELS = [1, 1.25, 1.5, 2, 2.5, 3, 4];
const MAX = LEVELS[LEVELS.length - 1];
// What the site's header and the editor's action bar can cover.
const HEADER = 76;
const BAR = 90;
const bound = (n: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, n));

export function createStageView(opts: StageViewOptions): StageView {
  const { viewport, surface, zoomIn, zoomOut, fit, level } = opts;

  // "width" rather than the number it works out to, so the next page, which
  // may be another shape, fills the width as well.
  let want: number | "width" = 1;
  let zoom = 1;
  /** What filling the window's width comes to, for the page on show. */
  let wide = 1;

  function inside() {
    const s = getComputedStyle(viewport);
    const pad = (side: string) => parseFloat(s.getPropertyValue(side)) || 0;
    const b = viewport.getBoundingClientRect();
    const left = b.left + viewport.clientLeft + pad("padding-left");
    const top = b.top + viewport.clientTop + pad("padding-top");
    return new DOMRect(
      left,
      top,
      viewport.clientWidth - pad("padding-left") - pad("padding-right"),
      viewport.clientHeight - pad("padding-top") - pad("padding-bottom"),
    );
  }

  /** Size the page, keeping what is at (cx, cy) on screen where it is. */
  function apply(cx?: number, cy?: number) {
    const was = surface.getBoundingClientRect();
    const seen = inside();
    cx ??= seen.left + seen.width / 2;
    cy ??= seen.top + seen.height / 2;
    const at = { x: (cx - was.left) / was.width, y: (cy - was.top) / was.height };

    viewport.classList.remove("is-zoomed");
    surface.style.width = "";
    const whole = surface.getBoundingClientRect().width;
    if (!whole) return; // not on screen
    // As it will be once zoomed: a scrollbar that takes up room takes it now.
    viewport.classList.add("is-zoomed");
    wide = bound(inside().width / whole, 1, MAX);
    zoom = bound(want === "width" ? wide : want, 1, MAX);
    if (zoom > 1.001) {
      surface.style.width = `${whole * zoom}px`;
      const now = surface.getBoundingClientRect();
      viewport.scrollLeft += now.left + at.x * now.width - cx;
      viewport.scrollTop += now.top + at.y * now.height - cy;
    } else {
      zoom = 1;
      viewport.classList.remove("is-zoomed");
    }

    level.textContent = `${Math.round(zoom * 100)}%`;
    zoomOut.setAttribute("aria-disabled", String(zoom <= 1));
    zoomIn.setAttribute("aria-disabled", String(zoom >= MAX));
    fit.textContent = zoom > 1 ? `Whole ${opts.noun}` : "Fit width";
    // A page as wide as the window already has nothing to fit.
    fit.setAttribute("aria-disabled", String(zoom === 1 && wide < 1.02));
    opts.onZoom?.();
  }

  function setZoom(to: number | "width", cx?: number, cy?: number) {
    want = to;
    apply(cx, cy);
  }

  /** Scroll the page inside its window until `area` can be seen. */
  function panTo(area: Area) {
    if (zoom <= 1) return;
    const page = surface.getBoundingClientRect();
    const seen = inside();
    const left = page.left + area.x * page.width;
    const top = page.top + area.y * page.height;
    const w = area.w * page.width;
    const h = area.h * page.height;
    // Something too big to fit is lined up with its start instead.
    if (left < seen.left || left + w > seen.right)
      viewport.scrollLeft += left - seen.left - Math.max(0, (seen.width - w) / 2);
    if (top < seen.top || top + h > seen.bottom)
      viewport.scrollTop += top - seen.top - Math.max(0, (seen.height - h) / 2);
  }

  /** From a button, which points at nothing on the page. */
  function press(to: number | "width") {
    const fromTop = to === "width";
    setZoom(to);
    if (fromTop) viewport.scrollTop = 0;
    const area = opts.focus?.();
    if (area) panTo(area);
  }
  zoomIn.addEventListener("click", () =>
    press(LEVELS.find((l) => l > zoom + 0.01) ?? MAX),
  );
  zoomOut.addEventListener("click", () =>
    press([...LEVELS].reverse().find((l) => l < zoom - 0.01) ?? 1),
  );
  fit.addEventListener("click", () => {
    if (zoom > 1) press(1);
    else if (wide >= 1.02) press("width");
  });

  // Ctrl and the wheel, which is also what a trackpad pinch arrives as. Left
  // alone it would enlarge the whole site.
  viewport.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setZoom(
        bound(zoom * Math.exp(-bound(e.deltaY, -50, 50) / 100), 1, MAX),
        e.clientX,
        e.clientY,
      );
    },
    { passive: false },
  );

  // Fingers scroll the window without any help. A mouse has to be given it.
  let grab: { id: number; x: number; y: number } | null = null;
  viewport.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "mouse" || e.button !== 0 || !opts.panning()) return;
    grab = { id: e.pointerId, x: e.clientX, y: e.clientY };
  });
  window.addEventListener("pointermove", (e) => {
    if (e.pointerId !== grab?.id) return;
    if (!(e.buttons & 1)) {
      grab = null;
      return;
    }
    viewport.scrollLeft -= e.clientX - grab.x;
    viewport.scrollTop -= e.clientY - grab.y;
    grab = { id: grab.id, x: e.clientX, y: e.clientY };
  });
  for (const ev of ["pointerup", "pointercancel"] as const)
    window.addEventListener(ev, () => (grab = null));

  // Width only: a phone's address bar coming and going changes the height all
  // the time, and measuring again would move the page under the reader.
  let lastWidth = window.innerWidth;
  window.addEventListener("resize", () => {
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    apply();
  });

  return {
    refresh(top = false) {
      apply();
      if (top) viewport.scrollTop = 0;
    },
    reset: () => setZoom(1),

    show(area) {
      panTo(area);
      const page = surface.getBoundingClientRect();
      const top = page.top + area.y * page.height;
      const bottom = top + area.h * page.height;
      // Clear of the sticky header, and of an action bar along the bottom,
      // with some of what's around it.
      const [least, most] = [HEADER + 60, window.innerHeight - BAR - 40];
      const by =
        top < HEADER
          ? top - least
          : bottom > window.innerHeight - BAR
            ? Math.min(bottom - most, top - least)
            : 0;
      if (by) window.scrollBy({ top: by, behavior: "instant" });
    },

    visible(frame = false) {
      const page = surface.getBoundingClientRect();
      const seen = inside();
      const x0 = bound((seen.left - page.left) / page.width, 0, 1);
      const y0 = bound(
        (Math.max(seen.top, frame ? -Infinity : 0) - page.top) / page.height,
        0,
        1,
      );
      const x1 = bound((seen.right - page.left) / page.width, x0, 1);
      const y1 = bound(
        (Math.min(seen.bottom, frame ? Infinity : window.innerHeight) - page.top) / page.height,
        y0,
        1,
      );
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    },

    pixels() {
      const page = surface.getBoundingClientRect();
      return Math.max(page.width, page.height) * window.devicePixelRatio;
    },
  };
}
