// -----------------------------------------------------------------------
// GIF to frames: one finished image file per frame.
//
// Memory is the constraint. 300 frames of 800x600 is 576 MB as raw pixels, so
// only one frame is ever held uncompressed: each is composed, encoded to a
// Blob, shrunk to a thumbnail, and then overwritten by the next.
//
// PNGs are written here and not read back from a canvas. A canvas stores
// premultiplied pixels, and some browsers' anti-fingerprinting modes alter what
// is read out of one, so "lossless" would depend on settings we can't see.
// Writing the file directly makes it exact by construction, and lets a frame
// with 256 colours or fewer (nearly all of them) be stored as a palette PNG,
// which is much smaller than the 32-bit PNG a canvas produces.
//
// No DOM needed, so this runs in gifFrames.worker.ts. The page also calls it
// directly when the browser can't do the work in a worker.
// -----------------------------------------------------------------------

import {
  composeFrames,
  decodeFrame,
  GifError,
  parseGif,
  playbackMs,
  type Gif,
} from "./gif";

export type FrameFormat = "png" | "jpg";

export interface SplitOptions {
  format: FrameFormat;
  /** #rrggbb painted behind transparent areas. JPG only. */
  background: string;
}

export interface SplitFrame {
  index: number;
  blob: Blob;
  /** null when the picture is small enough to be its own thumbnail. */
  thumb: Blob | null;
}

export interface GifSummary {
  gif: Gif;
  /** How long a browser shows each frame, in milliseconds. */
  lengths: number[];
  /** The file stops before its end, so there may have been more frames. */
  cutShort: boolean;
  /** ...and the last frame we do have is missing some of its rows. */
  lastIsPartial: boolean;
}

/** Longest side of a thumbnail, in pixels. */
const THUMB = 180;
const JPEG_QUALITY = 0.92;

/**
 * Parse, and settle which frames are really there. A file cut off mid-frame
 * lists that frame even if none of its pixels arrived; saving it would only
 * repeat the one before.
 */
export function inspectGif(bytes: Uint8Array): GifSummary {
  const gif = parseGif(bytes);
  let lastIsPartial = false;
  if (gif.truncated || gif.frames.length === 1) {
    const last = gif.frames[gif.frames.length - 1];
    const { count } = decodeFrame(bytes, last);
    if (count === 0) {
      if (gif.frames.length === 1) throw new GifError("NO_FRAMES");
      gif.frames.pop();
    } else {
      lastIsPartial = count < last.width * last.height;
    }
  }
  return {
    gif,
    lengths: gif.frames.map((f) => playbackMs(f.delay)),
    cutShort: gif.truncated,
    lastIsPartial,
  };
}

/** Whether this thread has what splitFrames() needs for the format. */
export function canSplitHere(format: FrameFormat): boolean {
  const canvas = typeof OffscreenCanvas !== "undefined" || typeof document !== "undefined";
  return canvas || (format === "png" && typeof CompressionStream !== "undefined");
}

export async function* splitFrames(
  bytes: Uint8Array,
  gif: Gif,
  opts: SplitOptions,
): AsyncGenerator<SplitFrame, void, void> {
  const { width, height } = gif;
  // composeFrames draws the next frame on top of this one's pixels, so the
  // background has to go into a copy.
  const flat = opts.format === "jpg" ? new Uint8ClampedArray(width * height * 4) : null;

  for (const { index, rgba } of composeFrames(bytes, gif)) {
    let picture = rgba;
    if (flat) {
      flatten(rgba, flat, opts.background);
      picture = flat;
    }
    const blob = flat
      ? await canvasBlob(picture, width, height, "image/jpeg", JPEG_QUALITY)
      : await encodePng(picture, width, height);

    let thumb: Blob | null = null;
    if (Math.max(width, height) > THUMB) {
      const small = shrink(picture, width, height, THUMB);
      thumb = await encodePng(small.rgba, small.width, small.height, true);
    }
    yield { index, blob, thumb };
  }
}

/** "cat.gif", frame 1 of 24 -> "cat-frame-001.png". A still GIF: "cat.png". */
export function frameName(source: string, index: number, total: number, format: FrameFormat): string {
  const stem = source.replace(/\.gif$/i, "") || "gif";
  if (total === 1) return `${stem}.${format}`;
  // Zero-padded so that file managers sort frame 10 after frame 9.
  const digits = Math.max(3, String(total).length);
  return `${stem}-frame-${String(index + 1).padStart(digits, "0")}.${format}`;
}

function flatten(
  src: Uint8ClampedArray<ArrayBuffer>,
  dst: Uint8ClampedArray<ArrayBuffer>,
  background: string,
): void {
  const n = parseInt(background.slice(1), 16);
  dst.set(src);
  // GIF pixels are either fully opaque or fully clear, so there is no blending.
  for (let i = 0; i < dst.length; i += 4) {
    if (dst[i + 3] !== 0) continue;
    dst[i] = n >> 16;
    dst[i + 1] = (n >> 8) & 255;
    dst[i + 2] = n & 255;
    dst[i + 3] = 255;
  }
}

/** Average each block of source pixels, so thin lines don't drop out. */
function shrink(src: Uint8ClampedArray, w: number, h: number, longest: number) {
  const scale = longest / Math.max(w, h);
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * h) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * w) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / width));
      let r = 0;
      let g = 0;
      let b = 0;
      let solid = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let i = (sy * w + x0) * 4, end = (sy * w + x1) * 4; i < end; i += 4) {
          if (src[i + 3] === 0) continue;
          r += src[i];
          g += src[i + 1];
          b += src[i + 2];
          solid++;
        }
      }
      if (solid === 0) continue;
      const o = (y * width + x) * 4;
      rgba[o] = r / solid;
      rgba[o + 1] = g / solid;
      rgba[o + 2] = b / solid;
      rgba[o + 3] = (255 * solid) / ((y1 - y0) * (x1 - x0));
    }
  }
  return { rgba, width, height };
}

async function canvasBlob(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  type: string,
  quality?: number,
): Promise<Blob> {
  const image = new ImageData(rgba, width, height);
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d")!.putImageData(image, 0, 0);
    return canvas.convertToBlob({ type, quality });
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")!.putImageData(image, 0, 0);
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob"))), type, quality),
  );
}

// ---- PNG -----------------------------------------------------------------

const CRC = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC[n] = c;
}

function chunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < data.length + 8; i++) crc = CRC[(crc ^ out[i]) & 255] ^ (crc >>> 8);
  view.setUint32(data.length + 8, ~crc >>> 0);
  return out;
}

async function encodePng(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  smooth = false,
): Promise<Blob> {
  if (typeof CompressionStream === "undefined") {
    return canvasBlob(rgba, width, height, "image/png");
  }
  const { colourType, rows, extra } =
    paletteRows(rgba, width, height) ?? trueColourRows(rgba, width, height, smooth);

  // PNG wants the zlib wrapper, which is what CompressionStream calls "deflate".
  const packed = await new Response(
    new Blob([rows]).stream().pipeThrough(new CompressionStream("deflate")),
  ).arrayBuffer();

  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // bits per sample
  header[9] = colourType;
  return new Blob(
    [
      Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10),
      chunk("IHDR", header),
      ...extra,
      chunk("IDAT", new Uint8Array(packed)),
      chunk("IEND", new Uint8Array(0)),
    ],
    { type: "image/png" },
  );
}

interface PngRows {
  colourType: 2 | 3 | 6;
  /** Each row is a filter byte followed by its samples. */
  rows: Uint8Array<ArrayBuffer>;
  extra: Uint8Array<ArrayBuffer>[];
}

/** One byte per pixel plus a palette, or null if there are over 256 colours. */
function paletteRows(rgba: Uint8ClampedArray, width: number, height: number): PngRows | null {
  const pixels = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
  const rows = new Uint8Array((width + 1) * height);
  // Open-addressed hash table. A Map does the same job several times slower,
  // and this runs once per pixel per frame.
  const keys = new Uint32Array(1024);
  const slots = new Int16Array(1024).fill(-1);
  const colours: number[] = [];

  let last = ~pixels[0] >>> 0;
  let lastIndex = 0;
  for (let y = 0, p = 0, o = 0; y < height; y++) {
    o++; // filter byte 0: filters rarely help palette images
    for (let x = 0; x < width; x++, p++) {
      const c = pixels[p];
      if (c !== last) {
        let h = Math.imul(c, 0x9e3779b1) >>> 22;
        while (slots[h] >= 0 && keys[h] !== c) h = (h + 1) & 1023;
        if (slots[h] < 0) {
          if (colours.length === 256) return null;
          keys[h] = c;
          slots[h] = colours.length;
          colours.push(p * 4);
        }
        last = c;
        lastIndex = slots[h];
      }
      rows[o++] = lastIndex;
    }
  }

  const plte = new Uint8Array(colours.length * 3);
  const trns = new Uint8Array(colours.length);
  colours.forEach((at, i) => {
    plte.set(rgba.subarray(at, at + 3), i * 3);
    trns[i] = rgba[at + 3];
  });
  const extra = [chunk("PLTE", plte)];
  if (trns.some((a) => a < 255)) extra.push(chunk("tRNS", trns));
  return { colourType: 3, rows, extra };
}

/**
 * For frames built from patches with different palettes, and for thumbnails.
 * GIF frames are usually dithered, and dithered pixels compress about 30%
 * better left alone. Averaging removes the dither, so a thumbnail does better
 * stored as differences from the pixel to the left (filter 1).
 */
function trueColourRows(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  smooth: boolean,
): PngRows {
  let opaque = true;
  for (let i = 3; i < rgba.length && opaque; i += 4) opaque = rgba[i] === 255;
  const samples = opaque ? 3 : 4;
  const rows = new Uint8Array((width * samples + 1) * height);
  for (let y = 0, s = 0, o = 0; y < height; y++) {
    rows[o++] = smooth ? 1 : 0;
    for (let x = 0; x < width; x++, s += 4) {
      for (let c = 0; c < samples; c++) {
        rows[o++] = rgba[s + c] - (smooth && x > 0 ? rgba[s + c - 4] : 0);
      }
    }
  }
  return { colourType: opaque ? 2 : 6, rows, extra: [] };
}
