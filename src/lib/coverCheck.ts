// -----------------------------------------------------------------------
// Is anything still there under the boxes? The engine behind
// /check-pdf-redaction/.
//
// It answers WHERE, never WHAT. Nothing in here returns, logs or stores the
// text it finds, and that's a rule rather than an omission: a page that prints
// what's under someone's bars is a tool for undoing redactions, and we don't
// make one. Callers get a kind, a page and a rectangle.
//
// How: draw the page the way a viewer shows it, then walk along every piece of
// text the file says is there and look at the pixels where it should be. Text
// you can read leaves ink. Where a stretch of it lands on one flat colour,
// something is hiding it.
//
// Why "a stretch within one run" can be trusted without knowing exactly where
// each character sits: pdf.js splits a run when there's a gap wider than about
// 0.6 em. So when a real redaction takes words out of a line, what's left comes
// back as two runs with the bar between them. A run that carries on straight
// through a bar still has characters in it.
// -----------------------------------------------------------------------

import { pageSize, renderPage, type PdfPage } from "./pdf";
import { releaseCanvas } from "./regions";

/**
 * text       text under a solid area that isn't the page's own background
 * field      a filled-in form field under a black box
 * unapplied  a redaction that was marked but never applied
 * image      a picture that carries on under a black box
 * unseen     text that doesn't show: whited out, invisible, or off the page
 */
export type CoverKind = "text" | "field" | "unapplied" | "image" | "unseen";

/** Normalised (0–1) to the page as displayed. */
export interface CoverRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CoverFinding {
  kind: CoverKind;
  rect: CoverRect;
}

export interface PageCheck {
  findings: CoverFinding[];
  /** False for a page that is only a picture (or blank). */
  hasText: boolean;
}

/** Findings that mean a redaction didn't work, as opposed to worth a look. */
export const isLeak = (k: CoverKind) => k !== "unseen";

/** 144 DPI: enough that 5 pt type is ten pixels tall. */
const SCALE = 2;
const MAX_SIDE = 2600;

/** Two colours closer than this, per channel, count as the same flat area. */
const FLAT = 26;

const BLOCKS = /[▀-▟■-▬]/;
const WIDE_PUNCT =
  /[\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/;
const ALNUM = /[\p{L}\p{N}]/u;

interface Pixels {
  d: Uint8ClampedArray;
  w: number;
  h: number;
}

type RGB = [number, number, number];

const near = (a: RGB, b: RGB) =>
  Math.abs(a[0] - b[0]) <= FLAT &&
  Math.abs(a[1] - b[1]) <= FLAT &&
  Math.abs(a[2] - b[2]) <= FLAT;

function pixelsOf(canvas: HTMLCanvasElement): Pixels {
  const { data } = canvas
    .getContext("2d")!
    .getImageData(0, 0, canvas.width, canvas.height);
  return { d: data, w: canvas.width, h: canvas.height };
}

/** The colour most of the page is: white paper, usually. */
function paperOf({ d }: Pixels): RGB {
  const tally = new Map<number, number>();
  let best = 0xfff;
  let most = 0;
  for (let i = 0; i < d.length; i += 4 * 37) {
    const k = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
    const n = (tally.get(k) ?? 0) + 1;
    tally.set(k, n);
    if (n > most) {
      most = n;
      best = k;
    }
  }
  const up = (v: number) => (v & 15) * 17;
  return [up(best >> 8), up(best >> 4), up(best)];
}

/**
 * The colour of one column across a line of text, if it is a single flat
 * colour from `lo` to `hi` (pixels above the baseline), or null.
 */
function flatColumn(
  px: Pixels,
  x: number,
  y: number,
  up: [number, number],
  lo: number,
  hi: number,
): RGB | null {
  const n = Math.max(6, Math.min(24, Math.ceil(hi - lo)));
  let min: RGB | null = null;
  let max: RGB | null = null;
  for (let k = 0; k <= n; k++) {
    const s = lo + ((hi - lo) * k) / n;
    const ix = Math.round(x + up[0] * s);
    const iy = Math.round(y + up[1] * s);
    if (ix < 0 || iy < 0 || ix >= px.w || iy >= px.h) return null;
    const i = (iy * px.w + ix) * 4;
    const c: RGB = [px.d[i], px.d[i + 1], px.d[i + 2]];
    if (!min || !max) {
      min = [...c];
      max = [...c];
      continue;
    }
    for (let j = 0; j < 3; j++) {
      if (c[j] < min[j]) min[j] = c[j];
      if (c[j] > max[j]) max[j] = c[j];
      if (max[j] - min[j] > FLAT) return null;
    }
  }
  return min && max
    ? [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]
    : null;
}

const mul = (m: number[], t: number[]) => [
  m[0] * t[0] + m[2] * t[1],
  m[1] * t[0] + m[3] * t[1],
  m[0] * t[2] + m[2] * t[3],
  m[1] * t[2] + m[3] * t[3],
  m[0] * t[4] + m[2] * t[5] + m[4],
  m[1] * t[4] + m[3] * t[5] + m[5],
];

/** Look at every piece of text on a page and where its pixels should be. */
export async function checkPage(page: PdfPage): Promise<PageCheck> {
  const { ptW, ptH } = pageSize(page);
  const scale = Math.min(SCALE, MAX_SIDE / Math.max(ptW, ptH));
  const canvas = await renderPage(page, scale);
  const px = pixelsOf(canvas);
  releaseCanvas(canvas);
  const paper = paperOf(px);
  const view = page.getViewport({ scale });

  const findings: CoverFinding[] = [];
  const add = (kind: CoverKind, pts: [number, number][]) => {
    const xs = pts.map((p) => Math.min(px.w, Math.max(0, p[0])));
    const ys = pts.map((p) => Math.min(px.h, Math.max(0, p[1])));
    const x = Math.min(...xs) / px.w;
    const y = Math.min(...ys) / px.h;
    findings.push({
      kind,
      rect: {
        x,
        y,
        w: Math.max(...xs) / px.w - x,
        h: Math.max(...ys) / px.h - y,
      },
    });
  };

  // ---- Text ----
  const tc = await page.getTextContent();
  let hasText = false;
  for (const item of tc.items) {
    if (!("str" in item) || !ALNUM.test(item.str)) continue;
    hasText = true;
    if (tc.styles[item.fontName]?.vertical) continue;
    const m = mul(view.transform, item.transform);
    const em = Math.hypot(m[2], m[3]);
    const along = Math.hypot(m[0], m[1]);
    const len = item.width * scale;
    if (em < 3 || !along || len < 1) continue;
    const u: [number, number] = [m[0] / along, m[1] / along];
    const v: [number, number] = [m[2] / em, m[3] / em];
    const at = (t: number, s: number): [number, number] => [
      m[4] + u[0] * t + v[0] * s,
      m[5] + u[1] * t + v[1] * s,
    ];
    const quad = (a: number, b: number) => [
      at(a, -0.2 * em),
      at(b, -0.2 * em),
      at(a, 0.8 * em),
      at(b, 0.8 * em),
    ];

    const mid = at(len / 2, 0.3 * em);
    const ends = [at(0, 0.3 * em), mid, at(len, 0.3 * em)];
    if (ends.every(([x, y]) => x < 0 || y < 0 || x >= px.w || y >= px.h)) {
      add("unseen", quad(0, len));
      continue;
    }

    // Every stretch of one flat colour along the line.
    const str = item.str;
    // Full-width brackets and commas carry half a character of space each, so
    // two together leave a gap in ordinary Chinese or Japanese text.
    const shortest = WIDE_PUNCT.test(str) ? 1.6 : 0.9;
    const cols = Math.max(1, Math.round(len));
    let start = -1;
    let colour: RGB | null = null;
    const close = (end: number) => {
      if (start < 0 || !colour) return;
      const t0 = (start / cols) * len;
      const t1 = (end / cols) * len;
      const span = t1 - t0;
      const whole = span >= len * 0.85;
      if (span < shortest * em && !whole) return;
      // A small I or l on its own is a solid dark stroke from side to side: the
      // letter itself, not something over it.
      if (span < 0.5 * em) return;
      // Which characters sit there, roughly, so that leaders, rules and a
      // run of spaces aren't taken for hidden words.
      const pad = whole ? 0 : 0.35 * em;
      const c0 = Math.floor(((t0 + pad) / len) * str.length);
      const c1 = Math.ceil(((t1 - pad) / len) * str.length);
      const under = str.slice(c0, c1);
      if (BLOCKS.test(under)) return;
      const words = [...under].filter((c) => ALNUM.test(c)).length;
      if (words < (whole ? 1 : 2)) return;
      add(near(colour, paper) ? "unseen" : "text", quad(t0, t1));
    };
    for (let i = 0; i <= cols; i++) {
      const t = (i / cols) * len;
      let c: RGB | null = null;
      if (i < cols) {
        const [x, y] = at(t, 0);
        // A bar is often cut close, so only the middle of the letters has to
        // be covered. Plain paper gets the full height, or a row of dots
        // along the baseline would look like nothing at all.
        c = flatColumn(px, x, y, v, 0.08 * em, 0.6 * em);
        if (c && near(c, paper))
          c = flatColumn(px, x, y, v, -0.22 * em, 0.8 * em);
      }
      if (c && colour && near(c, colour)) continue;
      close(i);
      start = c ? i : -1;
      colour = c;
    }
  }

  // ---- Form fields, and redactions nobody applied ----
  // Not caught here: a page whose fields and marks can't be read hasn't been
  // checked, and the caller says so.
  const annots = (await page.getAnnotations({
    intent: "display",
  })) as Array<Record<string, any>>;
  const fields: [number, number][][] = [];
  for (const a of annots) {
    if (!Array.isArray(a.rect)) continue;
    const [x0, y0] = view.convertToViewportPoint(a.rect[0], a.rect[1]);
    const [x1, y1] = view.convertToViewportPoint(a.rect[2], a.rect[3]);
    const corners: [number, number][] = [
      [x0, y0],
      [x1, y1],
    ];
    if (a.subtype === "Redact") {
      add("unapplied", corners);
      continue;
    }
    const filled =
      a.annotationType === 20 &&
      typeof a.fieldValue === "string" &&
      a.fieldType !== "Btn" &&
      ALNUM.test(a.fieldValue);
    if (!filled) continue;
    hasText = true;
    fields.push(corners);
  }
  if (fields.length) {
    // pdf.js paints form fields last, whatever order the file puts them in, so
    // a box laid over one never covers it in our picture of the page though it
    // does in other viewers. Draw the page without its fields and look at what
    // is in each one's place. Near-black only: a pale panel behind a field is
    // how most forms are drawn.
    const bare = await renderBare(page, scale);
    const without = pixelsOf(bare);
    releaseCanvas(bare);
    for (const corners of fields) {
      const [[x0, y0], [x1, y1]] = corners;
      const c = flatArea(without, x0, y0, x1, y1);
      if (c && Math.max(...c) <= 60) add("field", corners);
    }
  }

  // ---- Pictures ----
  const black = blackCells(px);
  if (black.some) {
    const pics = await renderPictures(page, scale);
    const under = pixelsOf(pics);
    releaseCanvas(pics);
    for (const r of coveredPictures(black, under)) {
      add("image", [
        [r.x0, r.y0],
        [r.x1, r.y1],
      ]);
    }
  }

  return { findings: merge(findings), hasText };
}

/** The page with its form fields left out. */
async function renderBare(
  page: PdfPage,
  scale: number,
): Promise<HTMLCanvasElement> {
  const { AnnotationMode } = await import("pdfjs-dist");
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  await page.render({
    canvas,
    viewport,
    annotationMode: AnnotationMode.ENABLE_FORMS,
  }).promise;
  return canvas;
}

/** The colour of a rectangle whose middle is one flat colour, or null. */
function flatArea(
  px: Pixels,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): RGB | null {
  const l = Math.min(x0, x1);
  const t = Math.min(y0, y1);
  const w = Math.abs(x1 - x0);
  const h = Math.abs(y1 - y0);
  let first: RGB | null = null;
  // Inset past the field's own border.
  for (let y = t + h * 0.15; y <= t + h * 0.85; y += 1) {
    for (let x = l + w * 0.04; x <= l + w * 0.96; x += 1) {
      const ix = Math.round(x);
      const iy = Math.round(y);
      if (ix < 0 || iy < 0 || ix >= px.w || iy >= px.h) return null;
      const i = (iy * px.w + ix) * 4;
      const c: RGB = [px.d[i], px.d[i + 1], px.d[i + 2]];
      if (!first) first = c;
      else if (!near(first, c)) return null;
    }
  }
  return first;
}

// ---- Pictures under black boxes ----
//
// A scan with a bar drawn over it keeps the whole scan. To see that, the page
// is drawn a second time with pictures only, and the two are compared in small
// squares: black on the page, but with detail in the picture underneath.
//
// Near-black boxes only. A coloured panel over a photo is ordinary design, and
// flagging every brochure would teach people to ignore the result.

const CELL = 8;

interface Cells {
  cw: number;
  ch: number;
  on: Uint8Array;
  some: boolean;
}

function blackCells(px: Pixels): Cells {
  const cw = Math.floor(px.w / CELL);
  const ch = Math.floor(px.h / CELL);
  const on = new Uint8Array(cw * ch);
  let count = 0;
  for (let cy = 0; cy < ch; cy++) {
    for (let cx = 0; cx < cw; cx++) {
      let ok = true;
      for (let y = cy * CELL; ok && y < (cy + 1) * CELL; y++) {
        for (let x = cx * CELL; x < (cx + 1) * CELL; x++) {
          const i = (y * px.w + x) * 4;
          if (px.d[i] > 40 || px.d[i + 1] > 40 || px.d[i + 2] > 40) {
            ok = false;
            break;
          }
        }
      }
      if (ok) {
        on[cy * cw + cx] = 1;
        count++;
      }
    }
  }
  return { cw, ch, on, some: count >= 4 };
}

/**
 * Draw only the page's pictures, on a transparent background.
 *
 * pdf.js paints pictures with drawImage and everything else with fills and
 * strokes, so a context whose fills and strokes do nothing is a pictures-only
 * view. A page that draws through a transparency group paints the group on a
 * canvas of its own first, bars included; that case comes back looking the
 * same as the page and is missed, not misreported.
 */
async function renderPictures(
  page: PdfPage,
  scale: number,
): Promise<HTMLCanvasElement> {
  const { AnnotationMode } = await import("pdfjs-dist");
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  const ctx = canvas.getContext("2d")!;
  const nothing = () => {};
  ctx.fill = nothing;
  ctx.stroke = nothing;
  ctx.fillText = nothing;
  ctx.strokeText = nothing;
  await page.render({
    canvas: null,
    canvasContext: ctx,
    viewport,
    background: "rgba(0,0,0,0)",
    annotationMode: AnnotationMode.DISABLE,
  }).promise;
  return canvas;
}

function coveredPictures(black: Cells, under: Pixels) {
  const { cw, ch, on } = black;
  const hit = new Uint8Array(cw * ch);
  for (let cy = 0; cy < ch; cy++) {
    for (let cx = 0; cx < cw; cx++) {
      if (!on[cy * cw + cx]) continue;
      let lo = 255;
      let hi = 0;
      let opaque = true;
      for (let y = cy * CELL; opaque && y < (cy + 1) * CELL; y++) {
        for (let x = cx * CELL; x < (cx + 1) * CELL; x++) {
          const i = (y * under.w + x) * 4;
          if (under.d[i + 3] < 250) {
            opaque = false;
            break;
          }
          const l =
            (under.d[i] * 77 + under.d[i + 1] * 150 + under.d[i + 2] * 29) >> 8;
          if (l < lo) lo = l;
          if (l > hi) hi = l;
        }
      }
      if (opaque && hi - lo > 70) hit[cy * cw + cx] = 1;
    }
  }
  // Group by the black box they're under.
  const seen = new Uint8Array(cw * ch);
  const out: { x0: number; y0: number; x1: number; y1: number }[] = [];
  for (let s = 0; s < on.length; s++) {
    if (!on[s] || seen[s]) continue;
    const stack = [s];
    seen[s] = 1;
    let hits = 0;
    let x0 = cw;
    let y0 = ch;
    let x1 = 0;
    let y1 = 0;
    while (stack.length) {
      const c = stack.pop()!;
      const cx = c % cw;
      const cy = (c - cx) / cw;
      hits += hit[c];
      x0 = Math.min(x0, cx);
      y0 = Math.min(y0, cy);
      x1 = Math.max(x1, cx);
      y1 = Math.max(y1, cy);
      for (const [nx, ny] of [
        [cx - 1, cy],
        [cx + 1, cy],
        [cx, cy - 1],
        [cx, cy + 1],
      ]) {
        if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
        const k = ny * cw + nx;
        if (on[k] && !seen[k]) {
          seen[k] = 1;
          stack.push(k);
        }
      }
    }
    if (hits >= 3) {
      out.push({
        x0: x0 * CELL,
        y0: y0 * CELL,
        x1: (x1 + 1) * CELL,
        y1: (y1 + 1) * CELL,
      });
    }
  }
  return out;
}

/**
 * Join findings of one kind that touch, so a bar over several runs counts as
 * one place. The gap allowed is small: two bars on neighbouring lines stay two.
 */
function merge(found: CoverFinding[]): CoverFinding[] {
  const out: CoverFinding[] = [];
  for (const f of found) {
    let cur = { kind: f.kind, rect: { ...f.rect } };
    for (let i = 0; i < out.length; ) {
      const o = out[i];
      const a = cur.rect;
      const b = o.rect;
      const touch =
        a.x <= b.x + b.w + 0.008 &&
        b.x <= a.x + a.w + 0.008 &&
        Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) >
          0.5 * Math.min(a.h, b.h);
      if (o.kind !== cur.kind || !touch) {
        i++;
        continue;
      }
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      cur = {
        kind: cur.kind,
        rect: {
          x,
          y,
          w: Math.max(a.x + a.w, b.x + b.w) - x,
          h: Math.max(a.y + a.h, b.y + b.h) - y,
        },
      };
      out.splice(i, 1);
      i = 0;
    }
    out.push(cur);
  }
  return out;
}
