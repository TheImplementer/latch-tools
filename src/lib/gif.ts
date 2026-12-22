// -----------------------------------------------------------------------
// GIF reader shared by the GIF tools: container parsing, LZW decoding and
// frame compositing. No dependencies and no DOM, so it runs in a worker or
// in Node as well as on the page.
//
// Why not ImageDecoder: Safari support is recent and partial, and the tools
// need things it doesn't expose (byte offsets, disposal, palettes).
//
// Files in the wild are often cut short or slightly wrong. Browsers show what
// they can, so this does too: a file that ends early keeps the frames that
// were complete enough to draw and sets `truncated`.
// -----------------------------------------------------------------------

export type GifErrorCode = "NOT_GIF" | "NO_FRAMES" | "TOO_BIG";

export class GifError extends Error {
  code: GifErrorCode;
  constructor(code: GifErrorCode) {
    super(code);
    this.name = "GifError";
    this.code = code;
  }
}

export interface GifFrame {
  /** Position and size of this frame's own rectangle on the canvas. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Delay exactly as stored, in hundredths of a second. See playbackMs(). */
  delay: number;
  /** 0/1 leave in place, 2 clear the rectangle, 3 put back what was there. */
  disposal: number;
  /** Palette index that means "draw nothing", or null. */
  transparent: number | null;
  interlaced: boolean;
  /** RGB triplets: the frame's own colour table, or the global one. */
  palette: Uint8Array;
  /** True when `palette` is a table stored with this frame. */
  localPalette: boolean;
  /**
   * Offset of the graphic control extension's 0x21 byte, or null if the frame
   * has none. The delay is the little-endian uint16 at gceOffset + 4.
   */
  gceOffset: number | null;
  /** Offset of the image descriptor's 0x2C byte. */
  descriptorOffset: number;
  /** Offset of the LZW minimum code size byte; the sub-blocks follow it. */
  dataOffset: number;
  /** First byte after this frame's image data. */
  end: number;
}

export interface Gif {
  width: number;
  height: number;
  /** null: no loop extension, so it plays once. 0: forever. n: n repeats. */
  loop: number | null;
  frames: GifFrame[];
  /** Offset of the first block after the header and global colour table. */
  bodyOffset: number;
  /** The file ended, or stopped making sense, before its trailer. */
  truncated: boolean;
}

/** Canvases past this can't be held as RGBA in every browser. */
const MAX_PIXELS = 64_000_000;

const EMPTY_PALETTE: Uint8Array = new Uint8Array(0);

export function isGif(bytes: Uint8Array): boolean {
  // GIF87a or GIF89a
  return (
    bytes.length >= 13 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  );
}

/**
 * How long a browser actually shows a frame, in milliseconds. Chrome, Firefox
 * and Safari all play a stored delay of 0 or 1 as a tenth of a second.
 */
export function playbackMs(delay: number): number {
  return delay <= 1 ? 100 : delay * 10;
}

/** Length of one pass through the animation, as a browser plays it. */
export function durationMs(gif: Gif): number {
  return gif.frames.reduce((sum, f) => sum + playbackMs(f.delay), 0);
}

/** Offset just past a run of sub-blocks, or -1 if the file ends first. */
function skipSubBlocks(b: Uint8Array, pos: number): number {
  while (pos < b.length) {
    const size = b[pos++];
    if (size === 0) return pos;
    pos += size;
  }
  return -1;
}

export function parseGif(b: Uint8Array): Gif {
  if (!isGif(b)) throw new GifError("NOT_GIF");
  const u16 = (p: number) => b[p] | (b[p + 1] << 8);

  let width = u16(6);
  let height = u16(8);
  const packed = b[10];
  let pos = 13;
  let globalPalette = EMPTY_PALETTE;
  if (packed & 0x80) {
    const size = 3 * (2 << (packed & 7));
    globalPalette = b.subarray(pos, pos + size);
    pos += size;
  }
  const bodyOffset = pos;

  const frames: GifFrame[] = [];
  let loop: number | null = null;
  let truncated = true;
  let gce: Pick<GifFrame, "delay" | "disposal" | "transparent"> | null = null;
  let gceOffset: number | null = null;

  while (pos < b.length) {
    const block = b[pos];

    if (block === 0x3b) {
      truncated = false;
      break;
    }

    if (block === 0x21) {
      const label = b[pos + 1];
      if (label === 0xf9 && b[pos + 2] >= 4 && pos + 7 < b.length) {
        const flags = b[pos + 3];
        gce = {
          delay: u16(pos + 4),
          disposal: (flags >> 2) & 7,
          transparent: flags & 1 ? b[pos + 6] : null,
        };
        gceOffset = pos;
      } else if (label === 0xff && b[pos + 2] === 11) {
        const id = String.fromCharCode(...b.subarray(pos + 3, pos + 14));
        if (
          (id === "NETSCAPE2.0" || id === "ANIMEXTS1.0") &&
          b[pos + 14] >= 3 &&
          b[pos + 15] === 1
        ) {
          loop = u16(pos + 16);
        }
      } else if (label === 0x01) {
        // A plain-text block uses up the control extension before it.
        gce = null;
        gceOffset = null;
      }
      const next = skipSubBlocks(b, pos + 2);
      if (next < 0) break;
      pos = next;
      continue;
    }

    if (block === 0x2c) {
      if (pos + 10 >= b.length) break;
      const descriptorOffset = pos;
      const flags = b[pos + 9];
      let p = pos + 10;
      let palette = globalPalette;
      if (flags & 0x80) {
        const size = 3 * (2 << (flags & 7));
        palette = b.subarray(p, p + size);
        p += size;
      }
      if (p + 1 >= b.length) break;
      const end = skipSubBlocks(b, p + 1);
      frames.push({
        x: u16(pos + 1),
        y: u16(pos + 3),
        width: u16(pos + 5),
        height: u16(pos + 7),
        delay: gce?.delay ?? 0,
        disposal: gce?.disposal ?? 0,
        transparent: gce?.transparent ?? null,
        interlaced: (flags & 0x40) !== 0,
        palette,
        localPalette: (flags & 0x80) !== 0,
        gceOffset,
        descriptorOffset,
        dataOffset: p,
        end: end < 0 ? b.length : end,
      });
      gce = null;
      gceOffset = null;
      if (end < 0) break;
      pos = end;
      continue;
    }

    // Stray zero bytes between blocks are common and harmless.
    if (block === 0) {
      pos++;
      continue;
    }
    break;
  }

  if (frames.length === 0) throw new GifError("NO_FRAMES");

  // Browsers grow the canvas to fit a first frame that is bigger than it.
  width = Math.max(width, frames[0].x + frames[0].width);
  height = Math.max(height, frames[0].y + frames[0].height);
  if (width === 0 || height === 0) throw new GifError("NO_FRAMES");
  if (width * height > MAX_PIXELS) throw new GifError("TOO_BIG");

  return { width, height, loop, frames, bodyOffset, truncated };
}

/**
 * LZW-decode one frame to palette indices, in stored row order (so interlaced
 * frames are still interlaced). `count` is how many pixels the data held; the
 * rest of `pixels` is unset when the file was cut short.
 */
export function decodeFrame(
  b: Uint8Array,
  frame: GifFrame,
): { pixels: Uint8Array; count: number } {
  const total = frame.width * frame.height;
  const pixels = new Uint8Array(total);
  const minSize = b[frame.dataOffset];
  if (minSize < 1 || minSize > 11) return { pixels, count: 0 };

  const clear = 1 << minSize;
  const eoi = clear + 1;
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);
  for (let i = 0; i < clear; i++) suffix[i] = i;

  let codeSize = minSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let next = eoi + 1;
  let prev = -1;
  let first = 0;
  let bits = 0;
  let bitCount = 0;
  let out = 0;

  let pos = frame.dataOffset + 1;
  while (pos < b.length && out < total) {
    const blockEnd = pos + 1 + b[pos];
    if (b[pos] === 0) break;
    pos++;
    const stop = Math.min(blockEnd, b.length);
    while (pos < stop) {
      bits |= b[pos++] << bitCount;
      bitCount += 8;
      while (bitCount >= codeSize) {
        let code = bits & codeMask;
        bits >>>= codeSize;
        bitCount -= codeSize;

        if (code === clear) {
          codeSize = minSize + 1;
          codeMask = (1 << codeSize) - 1;
          next = eoi + 1;
          prev = -1;
          continue;
        }
        if (code === eoi) return { pixels, count: out };
        if (prev === -1) {
          if (code >= clear) return { pixels, count: out };
          pixels[out++] = first = code;
          prev = code;
          if (out === total) return { pixels, count: out };
          continue;
        }
        if (code > next) return { pixels, count: out };

        const incoming = code;
        let depth = 0;
        if (code === next) {
          stack[depth++] = first;
          code = prev;
        }
        while (code >= clear) {
          stack[depth++] = suffix[code];
          code = prefix[code];
        }
        first = code;
        stack[depth++] = first;

        if (next < 4096) {
          prefix[next] = prev;
          suffix[next] = first;
          next++;
          if (next > codeMask && codeSize < 12) {
            codeSize++;
            codeMask = (1 << codeSize) - 1;
          }
        }
        prev = incoming;
        while (depth > 0 && out < total) pixels[out++] = stack[--depth];
        if (out === total) return { pixels, count: out };
      }
    }
    pos = blockEnd;
  }
  return { pixels, count: out };
}

/** Rows of an interlaced frame in the order the file stores them. */
export function rowOrder(height: number, interlaced: boolean): Uint32Array {
  const rows = new Uint32Array(height);
  let i = 0;
  if (!interlaced) {
    for (; i < height; i++) rows[i] = i;
    return rows;
  }
  for (const [start, step] of [
    [0, 8],
    [4, 8],
    [2, 4],
    [1, 2],
  ]) {
    for (let y = start; y < height; y += step) rows[i++] = y;
  }
  return rows;
}

export interface ComposedFrame {
  index: number;
  /**
   * The whole canvas as a viewer sees it, RGBA. This buffer is REUSED for the
   * next frame: copy it (`rgba.slice()`) to keep it past this iteration.
   */
  rgba: Uint8ClampedArray<ArrayBuffer>;
  /** How long a browser shows it, in milliseconds. */
  ms: number;
}

/**
 * Draw the frames in order, applying transparency and disposal, and yield the
 * full picture for each. Frames can only be drawn in sequence, since each one
 * may be a patch on the last. Memory stays at one or two canvases however long
 * the animation is.
 */
export function* composeFrames(
  b: Uint8Array,
  gif: Gif,
): Generator<ComposedFrame, void, void> {
  const { width, height } = gif;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const canvas = new Uint32Array(rgba.buffer);
  // Build colours through a byte view so this holds on any endianness.
  const word = new Uint32Array(1);
  const wordBytes = new Uint8Array(word.buffer);
  const table = new Uint32Array(256);

  for (let index = 0; index < gif.frames.length; index++) {
    const f = gif.frames[index];
    const backup = f.disposal === 3 ? canvas.slice() : null;

    const colours = Math.floor(f.palette.length / 3);
    for (let i = 0; i < 256; i++) {
      const known = i < colours;
      wordBytes[0] = known ? f.palette[i * 3] : 0;
      wordBytes[1] = known ? f.palette[i * 3 + 1] : 0;
      wordBytes[2] = known ? f.palette[i * 3 + 2] : 0;
      wordBytes[3] = 255;
      table[i] = word[0];
    }

    const { pixels, count } = decodeFrame(b, f);
    const rows = rowOrder(f.height, f.interlaced);
    const drawWidth = Math.min(f.width, width - f.x);
    for (let r = 0; r < f.height && r * f.width < count; r++) {
      const y = f.y + rows[r];
      if (y >= height) continue;
      const src = r * f.width;
      const dst = y * width + f.x;
      const n = Math.min(drawWidth, count - src);
      for (let i = 0; i < n; i++) {
        const c = pixels[src + i];
        if (c !== f.transparent) canvas[dst + i] = table[c];
      }
    }

    yield { index, rgba, ms: playbackMs(f.delay) };

    if (backup) {
      canvas.set(backup);
    } else if (f.disposal === 2) {
      const right = Math.min(f.x + f.width, width);
      const bottom = Math.min(f.y + f.height, height);
      for (let y = f.y; y < bottom && f.x < right; y++) {
        canvas.fill(0, y * width + f.x, y * width + right);
      }
    }
  }
}
