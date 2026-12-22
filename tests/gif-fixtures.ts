// GIFs for the GIF tools' tests. buildGif() writes the container by hand, so a
// test can ask for any delay, disposal, offset or interlacing it needs.
// photoGif() goes through sharp for realistic LZW data (full code table, colour
// table per frame, transparency-optimised patches).

import sharp from "sharp";

export interface FrameSpec {
  x?: number;
  y?: number;
  width: number;
  height: number;
  /** Palette indices, row by row from the top. A number fills the frame. */
  pixels: number | number[] | Uint8Array;
  /** Hundredths of a second. */
  delay?: number;
  disposal?: number;
  transparent?: number;
  interlaced?: boolean;
  /** Own colour table, as [r, g, b] entries. */
  palette?: number[][];
  /** Leave out the graphic control extension altogether. */
  noControl?: boolean;
}

export interface GifSpec {
  width: number;
  height: number;
  palette: number[][];
  /** undefined: no loop extension. 0: forever. */
  loop?: number;
  comment?: string;
  frames: FrameSpec[];
}

const u16 = (n: number) => [n & 255, (n >> 8) & 255];

function tableBits(palette: number[][]): number {
  let bits = 1;
  while (1 << bits < palette.length) bits++;
  return bits;
}

const table = (palette: number[][], bits: number) =>
  Array.from({ length: 1 << bits }, (_, i) => palette[i] ?? [0, 0, 0]).flat();

/** Valid LZW that never grows the code table: a clear code every few pixels. */
function lzw(pixels: ArrayLike<number>, minSize: number): number[] {
  const clear = 1 << minSize;
  const size = minSize + 1;
  const bytes: number[] = [];
  let acc = 0;
  let n = 0;
  const put = (code: number) => {
    acc |= code << n;
    n += size;
    while (n >= 8) {
      bytes.push(acc & 255);
      acc >>>= 8;
      n -= 8;
    }
  };
  const run = clear - 2;
  for (let i = 0; i < pixels.length; i++) {
    if (i % run === 0) put(clear);
    put(pixels[i]);
  }
  put(clear + 1);
  if (n) bytes.push(acc & 255);
  const out = [minSize];
  for (let i = 0; i < bytes.length; i += 255) {
    const chunk = bytes.slice(i, i + 255);
    out.push(chunk.length, ...chunk);
  }
  out.push(0);
  return out;
}

function interlace(p: ArrayLike<number>, w: number, h: number): number[] {
  const out: number[] = [];
  for (const [start, step] of [
    [0, 8],
    [4, 8],
    [2, 4],
    [1, 2],
  ])
    for (let y = start; y < h; y += step)
      for (let x = 0; x < w; x++) out.push(p[y * w + x]);
  return out;
}

export function buildGif(spec: GifSpec): Buffer {
  const bits = tableBits(spec.palette);
  const out: number[] = [
    ...Buffer.from("GIF89a"),
    ...u16(spec.width),
    ...u16(spec.height),
    0x80 | 0x70 | (bits - 1),
    0,
    0,
    ...table(spec.palette, bits),
  ];
  if (spec.loop !== undefined)
    out.push(0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0"), 3, 1, ...u16(spec.loop), 0);
  if (spec.comment)
    out.push(0x21, 0xfe, spec.comment.length, ...Buffer.from(spec.comment), 0);

  for (const f of spec.frames) {
    if (!f.noControl)
      out.push(
        0x21,
        0xf9,
        4,
        ((f.disposal ?? 0) << 2) | (f.transparent === undefined ? 0 : 1),
        ...u16(f.delay ?? 10),
        f.transparent ?? 0,
        0,
      );
    const localBits = f.palette ? tableBits(f.palette) : 0;
    out.push(
      0x2c,
      ...u16(f.x ?? 0),
      ...u16(f.y ?? 0),
      ...u16(f.width),
      ...u16(f.height),
      (f.palette ? 0x80 | (localBits - 1) : 0) | (f.interlaced ? 0x40 : 0),
    );
    if (f.palette) out.push(...table(f.palette, localBits));
    const px =
      typeof f.pixels === "number"
        ? new Uint8Array(f.width * f.height).fill(f.pixels)
        : f.pixels;
    const rows = f.interlaced ? interlace(px, f.width, f.height) : px;
    // Not a spread: a large frame would overflow the call stack.
    for (const byte of lzw(rows, Math.max(2, f.palette ? localBits : bits))) out.push(byte);
  }
  out.push(0x3b);
  return Buffer.from(out);
}

export const RGBW = [
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
  [255, 255, 255],
];

/** Red, green, blue full-canvas frames: 3 frames, looping forever. */
export const threeColourGif = (delay = 10, width = 64, height = 48) =>
  buildGif({
    width,
    height,
    palette: RGBW,
    loop: 0,
    frames: [0, 1, 2].map((pixels) => ({ width, height, pixels, delay })),
  });

/** A noisy moving gradient: photo-like, so it exercises real compression. */
export async function photoGif(
  frames = 6,
  width = 160,
  height = 120,
  delay = 80,
): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3 * frames);
  let seed = 7;
  const noise = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 24;
  let i = 0;
  for (let f = 0; f < frames; f++)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const inside = (x - 20 - f * 12) ** 2 + (y - 60) ** 2 < 400;
        raw[i++] = inside ? 240 : (x * 200) / width + noise();
        raw[i++] = inside ? 200 : (y * 200) / height + noise();
        raw[i++] = inside ? 40 : 120 + noise();
      }
  return sharp(raw, {
    raw: { width, height: height * frames, channels: 3, pageHeight: height },
  })
    .gif({ loop: 0, delay: Array(frames).fill(delay) })
    .toBuffer();
}
