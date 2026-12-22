// -----------------------------------------------------------------------
// GIF compressor: reads an animated GIF and writes a smaller one. No DOM, so it
// runs in gifCompress.worker.ts and in Node.
//
// Where the savings come from, in the order they are applied:
//   1. Fewer pixels: scaling down, or leaving frames out (their time is added to
//      the frame before, so the animation lasts exactly as long).
//   2. Only what changed: each frame is cut down to the rectangle that differs
//      from what is already on screen, and pixels inside it that can stay are
//      marked transparent.
//   3. Fewer colours, from a palette shared between frames.
//   4. Lossy LZW: GIF stores runs of pixels it has seen before. If a pixel may be
//      a slightly different colour, longer runs match.
//
// The tolerance in 2 and 4 is always measured against the source pixel, never
// against the last output, so errors are bounded and can't build up over time.
//
// Written from the GIF89a and LZW descriptions. gifsicle does related things but
// is GPL, and none of its code is used here.
// -----------------------------------------------------------------------

import { composeFrames, parseGif, playbackMs, type Gif } from "./gif";

export interface CompressOptions {
  /** 0 leaves colours alone; 100 is the most the matcher may bend them. */
  strength: number;
  /** Most colours in a palette, 2 to 256. */
  colours: number;
  /** Output width in pixels. Never larger than the source. */
  width?: number;
  /** Leave out every nth frame: 2, 3, or 0 to keep them all. */
  skip: 0 | 2 | 3;
}

export interface CompressResult {
  bytes: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  frames: number;
  /** True when every pixel of every frame is the same colour as in the source. */
  exact: boolean;
}

const MAX_DELAY = 65535;
/** Entries an LZW dictionary can hold. */
const FULL = 4096;

// The numbers below were set by measuring size against error on photo, screen
// recording, gradient and sticker GIFs.

/** Codes to write with a full dictionary before starting a new one. */
const RUN_ON = 512;
/**
 * What one more code is worth, as a share of the squared tolerance. Higher makes
 * the matcher accept more error for a longer run.
 */
const PRICE = 0.2;
/** This many equal pixels in a line make a plain area. */
const PLAIN_RUN = 16;
/** Frames a pixel must have stood still before a redraw has to match exactly. */
const STILL = 3;
/** How different two frames' colours must be, 0 to 1, to count as two scenes. */
const SCENE = 0.5;
const MAX_SCENES = 64;
/** Drop in mean squared error that makes a scene worth its own colour table. */
const OWN_TABLE_GAIN = 4;

/** Colour distance allowed at a given strength, on the 0-255 scale of weigh(). */
const tolerance = (strength: number) => (Math.min(100, Math.max(0, strength)) / 100) * 48;

// Squared colour distance, green counted most and red least, because that is how
// much a change in each shows. Scaled so grey levels d apart are d² apart.
const weigh = (dr: number, dg: number, db: number) =>
  (2 * dr * dr + 4 * dg * dg + 3 * db * db) / 9;

// Pixels are handled as 32-bit words. These read a word's bytes in memory order
// (R, G, B, A) on little-endian machines, which is every one browsers run on.
const rOf = (w: number) => w & 255;
const gOf = (w: number) => (w >>> 8) & 255;
const bOf = (w: number) => (w >>> 16) & 255;
const wordOf = (r: number, g: number, b: number) =>
  (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;

// ---- Output ------------------------------------------------------------

class Sink {
  bytes = new Uint8Array(1 << 16);
  length = 0;
  put(b: number) {
    if (this.length === this.bytes.length) {
      const bigger = new Uint8Array(this.bytes.length * 2);
      bigger.set(this.bytes);
      this.bytes = bigger;
    }
    this.bytes[this.length++] = b;
  }
  all(list: ArrayLike<number>) {
    for (let i = 0; i < list.length; i++) this.put(list[i]);
  }
  u16(n: number) {
    this.put(n & 255);
    this.put((n >> 8) & 255);
  }
}

// ---- Which frames ------------------------------------------------------

interface Step {
  /** Frame of the source to show. */
  index: number;
  /** Hundredths of a second. */
  delay: number;
}

/**
 * The frames to keep and how long each is shown. A frame that absorbs another
 * is given both playing times, so stored delays of 0 and 1, which browsers play
 * as 10, are counted as 10. One that absorbs nothing keeps its delay untouched.
 */
export function planSteps(gif: Gif, skip: number): Step[] {
  const steps: Step[] = [];
  gif.frames.forEach((f, index) => {
    const last = steps[steps.length - 1];
    if (skip && last && index % skip === skip - 1) {
      const sum = playbackMs(last.delay) / 10 + playbackMs(f.delay) / 10;
      if (sum <= MAX_DELAY) {
        last.delay = sum;
        return;
      }
    }
    steps.push({ index, delay: f.delay });
  });
  return steps;
}

// ---- Scaling -----------------------------------------------------------

/** Average each block of source pixels. Alpha ends up on or off, as GIF needs. */
function makeScaler(sw: number, sh: number, dw: number, dh: number) {
  const cols = spans(sw, dw);
  const rows = spans(sh, dh);
  const line = new Float32Array(dw * 4);
  return (src: Uint32Array, dst: Uint32Array) => {
    for (let y = 0; y < dh; y++) {
      line.fill(0);
      for (let ry = rows.from[y]; ry < rows.to[y]; ry++) {
        const wy = rows.weight(y, ry);
        const at = ry * sw;
        for (let x = 0; x < dw; x++) {
          for (let rx = cols.from[x]; rx < cols.to[x]; rx++) {
            const p = src[at + rx];
            if (p === 0) continue;
            const w = wy * cols.weight(x, rx);
            const o = x * 4;
            line[o] += w * rOf(p);
            line[o + 1] += w * gOf(p);
            line[o + 2] += w * bOf(p);
            line[o + 3] += w;
          }
        }
      }
      const area = (sw / dw) * (sh / dh);
      for (let x = 0; x < dw; x++) {
        const a = line[x * 4 + 3];
        dst[y * dw + x] =
          a < area / 2
            ? 0
            : wordOf(
                Math.round(line[x * 4] / a),
                Math.round(line[x * 4 + 1] / a),
                Math.round(line[x * 4 + 2] / a),
              );
      }
    }
  };
}

function spans(from: number, to: number) {
  const step = from / to;
  const a = new Int32Array(to);
  const b = new Int32Array(to);
  for (let i = 0; i < to; i++) {
    a[i] = Math.floor(i * step + 1e-6);
    b[i] = Math.min(from, Math.ceil((i + 1) * step - 1e-6));
  }
  // How much of source cell `s` falls inside output cell `i`.
  const weight = (i: number, s: number) =>
    Math.min(s + 1, (i + 1) * step) - Math.max(s, i * step);
  return { from: a, to: b, weight };
}

// ---- Palettes ----------------------------------------------------------

/** Colours of a stretch of frames, in 65,536 bins. */
class Histogram {
  count = new Uint32Array(65536);
  r = new Float64Array(65536);
  g = new Float64Array(65536);
  b = new Float64Array(65536);
  /** The exact colour most of a bin's pixels share, if one does. */
  major = new Uint32Array(65536);
  votes = new Uint32Array(65536);

  add(w: number) {
    const k = ((w & 0xf8) << 8) | ((w >>> 5) & 0x7e0) | ((w >>> 19) & 0x1f);
    this.count[k]++;
    this.r[k] += rOf(w);
    this.g[k] += gOf(w);
    this.b[k] += bOf(w);
    if (this.major[k] === w) this.votes[k]++;
    else if (this.votes[k] === 0) {
      this.major[k] = w;
      this.votes[k] = 1;
    } else this.votes[k]--;
  }

  /** The bins in use, as [r, g, b, count, major, votes] columns. */
  pack(): Bins {
    let n = 0;
    for (let k = 0; k < 65536; k++) if (this.count[k]) n++;
    const out: Bins = {
      n,
      r: new Float32Array(n),
      g: new Float32Array(n),
      b: new Float32Array(n),
      count: new Float64Array(n),
      major: new Uint32Array(n),
      votes: new Float64Array(n),
    };
    let i = 0;
    for (let k = 0; k < 65536; k++) {
      const c = this.count[k];
      if (!c) continue;
      out.r[i] = this.r[k] / c;
      out.g[i] = this.g[k] / c;
      out.b[i] = this.b[k] / c;
      out.count[i] = c;
      out.major[i] = this.major[k];
      out.votes[i++] = this.votes[k];
    }
    return out;
  }
}

interface Bins {
  n: number;
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  count: Float64Array;
  major: Uint32Array;
  votes: Float64Array;
}

/**
 * Pick up to `max` colours for these bins, as pixel words. Starts from one group
 * and keeps splitting the one with the most total error, so a colour that fills
 * much of the picture soon has a group to itself.
 */
function choosePalette(bins: Bins, max: number): Uint32Array {
  if (bins.n === 0) return new Uint32Array([wordOf(0, 0, 0)]);
  const order = Uint32Array.from({ length: bins.n }, (_, i) => i);
  const axes = [bins.r, bins.g, bins.b];
  const scale = [2 / 9, 4 / 9, 3 / 9]; // as weigh()

  interface Group {
    from: number;
    to: number;
    error: number;
    axis: number;
    mean: number[];
  }
  const measure = (from: number, to: number): Group => {
    let n = 0;
    const sum = [0, 0, 0];
    const squares = [0, 0, 0];
    for (let i = from; i < to; i++) {
      const at = order[i];
      const w = bins.count[at];
      n += w;
      for (let c = 0; c < 3; c++) {
        const v = axes[c][at];
        sum[c] += v * w;
        squares[c] += v * v * w;
      }
    }
    const spread = sum.map((v, c) => scale[c] * Math.max(0, squares[c] - (v * v) / n));
    return {
      from,
      to,
      error: to - from > 1 ? spread[0] + spread[1] + spread[2] : 0,
      axis: spread.indexOf(Math.max(...spread)),
      mean: sum.map((v) => v / n),
    };
  };

  const groups = [measure(0, bins.n)];
  while (groups.length < max) {
    let worst = 0;
    for (let i = 1; i < groups.length; i++)
      if (groups[i].error > groups[worst].error) worst = i;
    const { from, to, error, axis } = groups[worst];
    if (error <= 0) break;
    const values = axes[axis];
    order.subarray(from, to).sort((a, b) => values[a] - values[b]);
    // Cut where the two halves end up tightest around their own averages.
    let total = 0;
    let sum = 0;
    for (let i = from; i < to; i++) {
      total += bins.count[order[i]];
      sum += values[order[i]] * bins.count[order[i]];
    }
    let n = 0;
    let part = 0;
    let best = -1;
    let cut = from + 1;
    for (let i = from; i < to - 1; i++) {
      n += bins.count[order[i]];
      part += values[order[i]] * bins.count[order[i]];
      const score = (part * part) / n + ((sum - part) * (sum - part)) / (total - n);
      if (score > best) {
        best = score;
        cut = i + 1;
      }
    }
    groups[worst] = measure(from, cut);
    groups.push(measure(cut, to));
  }
  const k = groups.length;
  const cr = Float64Array.from(groups, (g) => g.mean[0]);
  const cg = Float64Array.from(groups, (g) => g.mean[1]);
  const cb = Float64Array.from(groups, (g) => g.mean[2]);

  // A few rounds of k-means move each colour to the middle of what it stands for.
  const owner = new Uint16Array(bins.n);
  for (let round = 0; round < 4; round++) {
    const sum = new Float64Array(k * 4);
    for (let i = 0; i < bins.n; i++) {
      let best = Infinity;
      let at = 0;
      for (let c = 0; c < k; c++) {
        const d = weigh(bins.r[i] - cr[c], bins.g[i] - cg[c], bins.b[i] - cb[c]);
        if (d < best) {
          best = d;
          at = c;
        }
      }
      owner[i] = at;
      const w = bins.count[i];
      sum[at * 4] += bins.r[i] * w;
      sum[at * 4 + 1] += bins.g[i] * w;
      sum[at * 4 + 2] += bins.b[i] * w;
      sum[at * 4 + 3] += w;
    }
    for (let c = 0; c < k; c++) {
      const w = sum[c * 4 + 3];
      if (!w) continue;
      cr[c] = sum[c * 4] / w;
      cg[c] = sum[c * 4 + 1] / w;
      cb[c] = sum[c * 4 + 2] / w;
    }
  }

  // Averages drift: a white page with a little anti-aliasing comes out as 254,
  // 254, 254. Where one exact colour makes up most of a group, use that instead.
  const weight = new Float64Array(k);
  const top = new Float64Array(k);
  const exact = new Uint32Array(k);
  for (let i = 0; i < bins.n; i++) {
    weight[owner[i]] += bins.count[i];
    if (bins.votes[i] > top[owner[i]]) {
      top[owner[i]] = bins.votes[i];
      exact[owner[i]] = bins.major[i];
    }
  }
  const words = new Set<number>();
  for (let c = 0; c < k; c++) {
    if (!weight[c]) continue;
    words.add(
      top[c] * 2 > weight[c]
        ? exact[c]
        : wordOf(Math.round(cr[c]), Math.round(cg[c]), Math.round(cb[c])),
    );
  }
  return Uint32Array.from(words);
}

/** Mean squared distance from the bins to their nearest colour. */
function paletteError(bins: Bins, palette: Uint32Array): number {
  let sum = 0;
  let total = 0;
  for (let i = 0; i < bins.n; i++) {
    let best = Infinity;
    for (let c = 0; c < palette.length; c++) {
      const p = palette[c];
      const d = weigh(bins.r[i] - rOf(p), bins.g[i] - gOf(p), bins.b[i] - bOf(p));
      if (d < best) best = d;
    }
    sum += best * bins.count[i];
    total += bins.count[i];
  }
  return total ? sum / total : 0;
}

/** A palette ready for encoding. The transparent entry sits after the colours. */
class Table {
  words: Uint32Array;
  size: number;
  /** Index that means "leave this pixel alone". */
  clear: number;
  r: Int32Array;
  g: Int32Array;
  b: Int32Array;
  /** Bits needed to index the colours and the transparent entry. */
  bits: number;
  /** For each colour, the ones close enough to stand in for it. */
  near: Uint8Array[];
  private index = new Map<number, number>();
  private seen = new Uint32Array(65536);
  private hit = new Uint8Array(65536);

  /** @param opaque leave out the transparent entry, to fit 256 colours. */
  constructor(words: Uint32Array, limit: number, opaque = false) {
    this.words = words;
    this.size = words.length;
    this.clear = opaque ? 256 : words.length;
    this.r = Int32Array.from(words, rOf);
    this.g = Int32Array.from(words, gOf);
    this.b = Int32Array.from(words, bOf);
    this.bits = 1;
    while (1 << this.bits < this.size + (opaque ? 0 : 1)) this.bits++;
    words.forEach((w, i) => this.index.set(w, i));
    // A pixel can sit up to `limit` from its nearest colour and from a stand-in.
    const reach = 4 * limit * limit;
    this.near = Array.from(words, (_, a) => {
      const list: number[] = [];
      if (limit === 0) return Uint8Array.from(list);
      for (let c = 0; c < this.size; c++) {
        if (c === a) continue;
        if (weigh(this.r[a] - this.r[c], this.g[a] - this.g[c], this.b[a] - this.b[c]) <= reach)
          list.push(c);
      }
      return Uint8Array.from(list);
    });
  }

  /** Index of exactly this colour, or -1. */
  find(w: number): number {
    return this.index.get(w) ?? -1;
  }

  /** Index of the nearest colour. Answers are cached, since colours repeat. */
  nearest(w: number): number {
    const slot = Math.imul(w, 0x9e3779b1) >>> 16;
    if (this.seen[slot] === w) return this.hit[slot];
    const r = rOf(w);
    const g = gOf(w);
    const b = bOf(w);
    let best = Infinity;
    let at = 0;
    for (let c = 0; c < this.size; c++) {
      const d = weigh(r - this.r[c], g - this.g[c], b - this.b[c]);
      if (d < best) {
        best = d;
        at = c;
      }
    }
    this.seen[slot] = w;
    this.hit[slot] = at;
    return at;
  }

  /** The colour table as stored: RGB triplets, padded to a power of two. */
  bytes(): Uint8Array {
    const out = new Uint8Array(3 << this.bits);
    for (let i = 0; i < this.size; i++) {
      out[i * 3] = this.r[i];
      out[i * 3 + 1] = this.g[i];
      out[i * 3 + 2] = this.b[i];
    }
    return out;
  }
}

// ---- LZW ---------------------------------------------------------------

/**
 * LZW encoder that may choose between several colours for a pixel.
 *
 * The dictionary is a tree: following a branch from the root spells out a run of
 * palette indices. Ordinary LZW walks the one branch that matches the pixels.
 * This one walks every branch the pixels would accept, level by level, and takes
 * the run with the lowest cost per pixel: the price of a code plus the error it
 * brings in. Always taking the longest run looks worse for the same file size.
 */
class Encoder {
  private child = new Uint16Array(FULL + 1);
  private sibling = new Uint16Array(FULL + 1);
  private suffix = new Uint8Array(FULL + 1);
  private prefix = new Uint16Array(FULL + 1);
  /** First index of the run each entry spells. */
  private first = new Uint8Array(FULL + 1);
  private nodes = new Uint16Array(FULL + 256);
  private costs = new Float64Array(FULL + 256);

  /**
   * @param source   the true colour of each pixel
   * @param want     the palette index closest to it
   * @param keep     1 where the pixel may be left as it is on screen. Those take
   *                 only the transparent index or `want`, never a third colour:
   *                 repainting a still area with a near miss is what flickers.
   * @param room     largest squared distance a stand-in may have, per pixel
   * @param price    squared error worth accepting to save one code
   * @param chosen   receives the index used for each pixel
   */
  encode(
    out: Sink,
    table: Table,
    count: number,
    source: Uint32Array,
    want: Uint8Array,
    keep: Uint8Array,
    room: Float32Array,
    price: number,
    chosen: Uint8Array,
  ) {
    const { child, sibling, suffix, prefix, first, nodes, costs } = this;
    const { r: pr, g: pg, b: pb, near, clear: see } = table;
    const minSize = Math.max(2, table.bits);
    const clear = 1 << minSize;
    let codeSize = minSize + 1;
    let next = clear + 2;
    /** Entry whose last index isn't settled until the following run is. */
    let pending = 0;

    out.put(minSize);
    let block = out.length;
    out.put(0);
    let acc = 0;
    let bits = 0;
    const byte = (b: number) => {
      if (out.length - block === 256) {
        out.bytes[block] = 255;
        block = out.length;
        out.put(0);
      }
      out.put(b);
    };
    const emit = (code: number) => {
      acc |= code << bits;
      bits += codeSize;
      while (bits >= 8) {
        byte(acc & 255);
        acc >>>= 8;
        bits -= 8;
      }
    };
    const reset = () => {
      child.fill(0);
      for (let i = 0; i < clear; i++) {
        suffix[i] = i;
        first[i] = i;
      }
      codeSize = minSize + 1;
      next = clear + 2;
      pending = 0;
    };

    emit(clear);
    reset();

    /** Codes written since the dictionary filled up. */
    let extra = 0;

    let at = 0;
    while (at < count) {
      // Level one: every index the first pixel accepts.
      let from = 0;
      let to = 0;
      const w0 = want[at];
      if (keep[at]) {
        nodes[to] = see;
        costs[to++] = 0;
        if (w0 !== see) {
          nodes[to] = w0;
          costs[to++] = 0;
        }
      } else {
        nodes[to] = w0;
        costs[to++] = 0;
        const limit = room[at];
        if (limit > 0) {
          const s = source[at];
          const r = s & 255;
          const g = (s >>> 8) & 255;
          const b = (s >>> 16) & 255;
          const list = near[w0];
          for (let i = 0; i < list.length; i++) {
            const c = list[i];
            const dr = r - pr[c];
            const dg = g - pg[c];
            const db = b - pb[c];
            const d = (2 * dr * dr + 4 * dg * dg + 3 * db * db) / 9;
            if (d <= limit) {
              nodes[to] = c;
              costs[to++] = d;
            }
          }
        }
      }

      // Deeper levels: the children of the last level that the next pixel accepts.
      // Each entry is on exactly one level, so this visits at most all 4,096.
      let length = 1;
      let code = nodes[0];
      let best = Infinity;
      let bestLength = 1;
      for (let n = 0; n < to; n++) {
        if (price + costs[n] < best) {
          best = price + costs[n];
          code = nodes[n];
        }
      }
      while (at + length < count) {
        const p = at + length;
        const limit = room[p];
        const w = want[p];
        const k = keep[p];
        const s = source[p];
        const r = s & 255;
        const g = (s >>> 8) & 255;
        const b = (s >>> 16) & 255;
        let end = to;
        for (let n = from; n < to; n++) {
          for (let e = child[nodes[n]]; e !== 0; e = sibling[e]) {
            const c = suffix[e];
            let d = 0;
            if (c !== w) {
              if (k) {
                if (c !== see) continue;
              } else {
                if (limit === 0 || c === see) continue;
                const dr = r - pr[c];
                const dg = g - pg[c];
                const db = b - pb[c];
                d = (2 * dr * dr + 4 * dg * dg + 3 * db * db) / 9;
                if (d > limit) continue;
              }
            }
            nodes[end] = e;
            costs[end++] = costs[n] + d;
          }
        }
        if (end === to) break;
        from = to;
        to = end;
        length++;
        for (let n = from; n < to; n++) {
          const value = (price + costs[n]) / length;
          if (value < best) {
            best = value;
            code = nodes[n];
            bestLength = length;
          }
        }
      }
      length = bestLength;

      // A decoder completes the previous entry with the first index of this run.
      // While searching, that last index stood at the entry's own first index: a
      // run that goes through the entry has to start with it, so it was right.
      if (pending) suffix[pending] = first[code];
      for (let e = code, p = at + length - 1; ; p--) {
        chosen[p] = suffix[e];
        if (p === at) break;
        e = prefix[e];
      }

      emit(code);
      at += length;

      if (next < FULL) {
        if (next === 1 << codeSize) codeSize++;
        pending = next++;
        prefix[pending] = code;
        first[pending] = first[code];
        suffix[pending] = first[code];
        child[pending] = 0;
        sibling[pending] = child[code];
        child[code] = pending;
      } else {
        // Full. It is at its most useful now, so run on it for a little while,
        // then start again so that it follows the picture.
        pending = 0;
        if (++extra >= RUN_ON) {
          emit(clear);
          reset();
          extra = 0;
        }
      }
    }

    emit(clear + 1);
    if (bits > 0) byte(acc & 255);
    out.bytes[block] = out.length - block - 1;
    if (out.bytes[block] !== 0) out.put(0);
  }
}

interface Box {
  left: number;
  top: number;
  w: number;
  h: number;
}

// ---- The whole job -----------------------------------------------------

export function compressGif(
  input: Uint8Array,
  options: CompressOptions,
  onProgress: (fraction: number) => void = () => {},
): CompressResult {
  const gif = parseGif(input);
  const steps = planSteps(gif, options.skip);
  const width = Math.max(1, Math.min(gif.width, Math.round(options.width ?? gif.width)));
  const scaled = width !== gif.width;
  const height = scaled ? Math.max(1, Math.round((gif.height * width) / gif.width)) : gif.height;
  const size = width * height;
  const limit = tolerance(options.strength);
  const maxColours = Math.max(2, Math.min(256, options.colours));

  /** Each kept frame at its final size. The array is reused between frames. */
  function* pictures(): Generator<Uint32Array, void, void> {
    const scale = scaled ? makeScaler(gif.width, gif.height, width, height) : null;
    const small = scale ? new Uint32Array(size) : null;
    let want = 0;
    for (const frame of composeFrames(input, gif)) {
      if (want >= steps.length) return;
      if (frame.index !== steps[want].index) continue;
      want++;
      const full = new Uint32Array(frame.rgba.buffer);
      if (scale && small) {
        scale(full, small);
        yield small;
      } else yield full;
    }
  }

  // First pass: count colours, and split the animation where its colours change.
  const seen = new Set<number>();
  const exactLimit = Math.min(maxColours, 255);
  const segments: { start: number; bins: Bins }[] = [];
  {
    let hist = new Histogram();
    let start = 0;
    let base: Float32Array | null = null;
    const before = new Uint32Array(size);
    let n = 0;
    for (const cur of pictures()) {
      const look = coarse(cur);
      if (base && differ(base, look) > SCENE && segments.length < MAX_SCENES - 1) {
        segments.push({ start, bins: hist.pack() });
        hist = new Histogram();
        start = n;
        base = look;
      }
      base ??= look;
      let last = 0;
      for (let i = 0; i < size; i++) {
        const w = cur[i];
        // Pixels that didn't change won't be drawn again, so don't count again.
        if (w === 0 || (w === before[i] && n !== start)) continue;
        hist.add(w);
        if (w !== last && seen.size <= 255) seen.add(w);
        last = w;
      }
      before.set(cur);
      onProgress((++n / steps.length) * 0.25);
    }
    segments.push({ start, bins: hist.pack() });
  }

  // Which palette each stretch uses.
  //  - Few enough colours in all: one shared table, nothing lost.
  //  - Colours to be left alone: a table per frame holding exactly what it draws.
  //  - Otherwise one shared table, and a separate one for any scene it suits badly.
  const allExact = seen.size <= exactLimit;
  const perFrame = !allExact && options.strength === 0 && maxColours === 256 && !scaled;
  const tables: (Table | null)[] = [];
  let shared: Table | null = null;
  if (allExact) {
    shared = new Table(Uint32Array.from(seen.size ? seen : [wordOf(0, 0, 0)]), limit);
    for (const _ of segments) tables.push(shared);
  } else if (!perFrame) {
    const whole = choosePalette(merge(segments.map((s) => s.bins)), exactLimit);
    shared = new Table(whole, limit);
    for (const s of segments) {
      let table = shared;
      if (segments.length > 1) {
        const own = choosePalette(s.bins, exactLimit);
        const gain = paletteError(s.bins, whole) - paletteError(s.bins, own);
        if (gain > OWN_TABLE_GAIN) table = new Table(own, limit);
      }
      tables.push(table);
    }
  }

  const out = new Sink();
  out.all([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]); // GIF89a
  out.u16(width);
  out.u16(height);
  out.put(shared ? 0x80 | 0x70 | (shared.bits - 1) : 0x70);
  out.put(0);
  out.put(0);
  if (shared) out.all(shared.bytes());
  if (gif.loop !== null) {
    out.all([0x21, 0xff, 11]);
    out.all(Array.from("NETSCAPE2.0", (c) => c.charCodeAt(0)));
    out.all([3, 1]);
    out.u16(gif.loop);
    out.put(0);
  }

  // Second pass: draw. `screen` is what a viewer has in front of them before each
  // frame, 0 being transparent.
  const encoder = new Encoder();
  const screen = new Uint32Array(size);
  const source = new Uint32Array(size);
  const want = new Uint8Array(size);
  const keep = new Uint8Array(size);
  const chosen = new Uint8Array(size);
  const stay = new Uint8Array(size);
  const room = new Float32Array(size);
  /** What was last visible at each pixel, before any wipe. */
  const shown = new Uint32Array(size);
  /** For how many frames the source pixel has been the same, up to 255. */
  const still = new Uint8Array(size);
  const previous = new Uint32Array(size);
  let current = new Uint32Array(size);
  let upcoming = new Uint32Array(size);
  /** Allowed squared distance for each pixel of the current frame. */
  const allowed = new Float32Array(size);
  const price = Math.max(1, PRICE * limit * limit);
  let exact = true;
  let frames = 0;
  /** Where the last written frame's delay is, and what it says. */
  let delayAt = 0;
  let delay = 0;
  let cleared = false;
  let segment = 0;

  const reader = pictures();
  let read = reader.next();
  if (read.value) current.set(read.value);

  for (let n = 0; n < steps.length; n++) {
    read = reader.next();
    const more = !read.done && n + 1 < steps.length;
    if (more) upcoming.set(read.value as Uint32Array);
    while (segment + 1 < segments.length && segments[segment + 1].start <= n) segment++;

    // What has to be drawn, and whether anything has to be wiped afterwards. GIF
    // can't draw transparency over a colour: the frame before has to clear it.
    let left = width;
    let right = -1;
    let top = height;
    let bottom = -1;
    let wipe = false;
    if (limit > 0) allow(current, width, limit, allowed);
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        const w = current[i];
        const s = screen[i];
        if (n > 0 && w === previous[i]) {
          if (still[i] < 255) still[i]++;
        } else still[i] = 0;
        let mustDraw = false;
        if (w === s) stay[i] = 1;
        else if (s === 0) {
          stay[i] = 0;
          mustDraw = true;
        } else if (
          still[i] > 0 ||
          (limit > 0 &&
            weigh(rOf(w) - rOf(s), gOf(w) - gOf(s), bOf(w) - bOf(s)) <= allowed[i])
        ) {
          stay[i] = 1;
          exact = false;
        } else {
          stay[i] = 0;
          mustDraw = true;
        }
        const mustWipe = more && w !== 0 && upcoming[i] === 0;
        if (mustWipe) wipe = true;
        if (mustDraw || mustWipe) {
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          bottom = y;
        }
      }
    }

    const step = steps[n];
    if (right < 0 && frames > 0 && !cleared) {
      // Nothing to draw: hold the frame before for longer instead.
      const sum = playbackMs(delay) / 10 + playbackMs(step.delay) / 10;
      if (sum <= MAX_DELAY) {
        delay = sum;
        out.bytes[delayAt] = sum & 255;
        out.bytes[delayAt + 1] = sum >> 8;
        advance();
        continue;
      }
    }
    if (n === 0) {
      left = top = 0;
      right = width - 1;
      bottom = height - 1;
    } else if (right < 0) {
      left = right = top = bottom = 0;
    }

    const box: Box = { left, top, w: right - left + 1, h: bottom - top + 1 };
    delay = step.delay;
    delayAt = out.length + 4;
    const planned = tables[segment];
    let table: Table;
    if (planned) {
      table = planned;
      write(table, box, wipe);
    } else {
      // Lossless. Marking unchanged pixels transparent usually helps, but in a busy
      // picture it can break up runs that would have matched. Try both.
      const start = out.length;
      const drawn = coloursIn(box, true, 256);
      table =
        drawn.size < 256
          ? new Table(Uint32Array.from(drawn.size ? drawn : [wordOf(0, 0, 0)]), limit)
          : new Table(choosePalette(binsIn(box), 255), limit);
      write(table, box, wipe);
      const all = coloursIn(box, false, 257);
      if (all.size <= 256 && !all.has(0)) {
        const first = out.bytes.slice(start, out.length);
        out.length = start;
        for (let y = top; y <= bottom; y++)
          stay.fill(0, y * width + left, y * width + right + 1);
        const whole = new Table(Uint32Array.from(all), limit, true);
        write(whole, box, wipe);
        if (drawn.size < 256 && first.length <= out.length - start) {
          out.length = start;
          out.all(first);
        }
        // Either way the picture is exact, so `chosen` describes both.
        table = whole;
      }
    }
    frames++;
    cleared = wipe;

    // Bring the screen up to date with what was really written.
    let count = 0;
    for (let y = top; y <= bottom; y++) {
      for (let i = y * width + left, e = i + box.w; i < e; i++, count++) {
        if (chosen[count] !== table.clear) screen[i] = table.words[chosen[count]];
        shown[i] = screen[i];
        if (screen[i] !== current[i]) exact = false;
        if (wipe) screen[i] = 0;
      }
    }
    advance();
    onProgress(0.25 + ((n + 1) / steps.length) * 0.75);
  }
  out.put(0x3b);

  function advance() {
    previous.set(current);
    [current, upcoming] = [upcoming, current];
  }

  /** Encode the part of the current frame inside `box`. */
  function write(table: Table, box: Box, wipe: boolean) {
    let count = 0;
    for (let y = box.top; y < box.top + box.h; y++) {
      for (let i = y * width + box.left, e = i + box.w; i < e; i++, count++) {
        const c = current[i];
        source[count] = c;
        keep[count] = stay[i];
        room[count] = 0;
        if (stay[i]) {
          // Redrawing it in the colour it already has is as good as skipping it.
          const same = screen[i] === 0 ? -1 : table.find(screen[i]);
          want[count] = same < 0 ? table.clear : same;
          continue;
        }
        // A pixel that only needs redrawing because it was wiped gets the colour
        // it had, so that still parts of a sticker don't shimmer.
        const again = still[i] >= STILL ? table.find(shown[i]) : -1;
        if (again >= 0) want[count] = again;
        else {
          want[count] = table.nearest(c);
          room[count] = allowed[i];
        }
      }
    }
    const local = table !== shared;
    const seeThrough = table.clear < 256;
    // Graphic control: leave the frame in place (1) or clear its rectangle (2).
    out.all([0x21, 0xf9, 4, ((wipe ? 2 : 1) << 2) | (seeThrough ? 1 : 0)]);
    out.u16(delay);
    out.put(seeThrough ? table.clear : 0);
    out.put(0);
    out.put(0x2c);
    out.u16(box.left);
    out.u16(box.top);
    out.u16(box.w);
    out.u16(box.h);
    out.put(local ? 0x80 | (table.bits - 1) : 0);
    if (local) out.all(table.bytes());
    encoder.encode(out, table, count, source, want, keep, room, price, chosen);
  }

  /** The colours in a rectangle, or in the part to be drawn, up to `most`. */
  function coloursIn(box: Box, drawnOnly: boolean, most: number): Set<number> {
    const found = new Set<number>();
    let last = -1;
    for (let y = box.top; y < box.top + box.h; y++) {
      for (let i = y * width + box.left, e = i + box.w; i < e; i++) {
        if (current[i] === last || (drawnOnly && stay[i])) continue;
        last = current[i];
        found.add(last);
        if (found.size >= most) return found;
      }
    }
    return found;
  }

  function binsIn(box: Box): Bins {
    const hist = new Histogram();
    for (let y = box.top; y < box.top + box.h; y++)
      for (let i = y * width + box.left, e = i + box.w; i < e; i++)
        if (!stay[i]) hist.add(current[i]);
    return hist.pack();
  }

  return {
    bytes: out.bytes.slice(0, out.length),
    width,
    height,
    frames,
    exact: exact && !scaled && steps.length === gif.frames.length,
  };
}

/**
 * How far each pixel may move. A tint shows most in plain areas, and those
 * compress well as they are, so a pixel in a long run of one colour keeps it.
 */
function allow(pixels: Uint32Array, width: number, limit: number, out: Float32Array) {
  out.fill(limit * limit);
  for (let row = 0; row < pixels.length; row += width) {
    let from = row;
    for (let i = row + 1; i <= row + width; i++) {
      if (i < row + width && pixels[i] === pixels[from]) continue;
      if (i - from >= PLAIN_RUN) out.fill(0, from, i);
      from = i;
    }
  }
  // Down the columns too, so the narrow gap beside a panel counts as plain.
  const runs = new Uint16Array(width);
  for (let i = width; i <= pixels.length + width - 1; i++) {
    const x = i % width;
    if (i < pixels.length && pixels[i] === pixels[i - width]) {
      runs[x]++;
      continue;
    }
    if (runs[x] + 1 >= PLAIN_RUN)
      for (let k = 1; k <= runs[x] + 1; k++) out[i - k * width] = 0;
    runs[x] = 0;
  }
}

/** Share of a picture in each of 512 broad colour groups. */
function coarse(pixels: Uint32Array): Float32Array {
  const bins = new Float32Array(513);
  const step = Math.max(1, Math.floor(pixels.length / 40_000));
  let n = 0;
  for (let i = 0; i < pixels.length; i += step, n++) {
    const w = pixels[i];
    bins[w === 0 ? 512 : ((w & 0xe0) << 1) | ((w >>> 10) & 0x38) | ((w >>> 21) & 7)]++;
  }
  return bins.map((b) => b / n);
}

function differ(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / 2;
}

function merge(list: Bins[]): Bins {
  if (list.length === 1) return list[0];
  const join = <K extends "r" | "g" | "b">(k: K) => {
    const out = new Float32Array(list.reduce((s, b) => s + b.n, 0));
    let at = 0;
    for (const b of list) {
      out.set(b[k], at);
      at += b.n;
    }
    return out;
  };
  const n = list.reduce((s, b) => s + b.n, 0);
  const count = new Float64Array(n);
  const major = new Uint32Array(n);
  const votes = new Float64Array(n);
  let at = 0;
  for (const b of list) {
    count.set(b.count, at);
    major.set(b.major, at);
    votes.set(b.votes, at);
    at += b.n;
  }
  return { n, r: join("r"), g: join("g"), b: join("b"), count, major, votes };
}
